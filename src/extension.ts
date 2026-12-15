import * as vscode from 'vscode';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { configPath, connection, parseTarget, recentFolder } from './ssh';
import { resource, scheme } from './files';
import { Entry, Explorer, Host, type Item, settings } from './tree';
import type { Transfer } from './sftp';

function formatSize(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (bytes / 1024 ** index).toFixed(index ? 1 : 0) + ' ' + units[index];
}

function withTransfer(title: string, run: (transfer: Transfer) => Promise<void>) {
  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title, cancellable: true
  }, async (progress, token) => {
    let last = 0;
    let reported = 0;
    await run({
      checkCancelled() {
        if (token.isCancellationRequested) throw new vscode.CancellationError();
      },
      progress(done, total) {
        const now = Date.now();
        if (done && done < total && now - last < 100) return;
        last = now;
        const percent = total ? Math.floor(100 * done / total) : 100;
        progress.report({ increment: percent - reported,
          message: percent + '% · ' + formatSize(done) + ' / ' + formatSize(total) });
        reported = percent;
      }
    });
  });
}

const prefix = 'remoteExplorerPlus.';
const viewId = prefix + 'hosts';

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function chooseHost(explorer: Explorer, item?: Item) {
  if (item instanceof Host) return item.host;
  const labels = await explorer.hosts();
  if (labels.length) {
    const pick = await vscode.window.showQuickPick(
      [...labels.map(label => ({ label, manual: false })), { label: '$(edit) Enter SSH Destination…', manual: true }],
      { placeHolder: 'Select an SSH host or enter a destination' }
    );
    if (!pick || !pick.manual) return pick?.label;
  }
  return (await vscode.window.showInputBox({
    prompt: 'Enter an SSH alias or [user@]host[:port]',
    placeHolder: 'user@host.example:2222',
    validateInput(value) {
      try { parseTarget(value); return undefined; }
      catch (error) { return message(error); }
    }
  }))?.trim();
}

async function editConfig(add: boolean) {
  const path = configPath(settings());
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try { await writeFile(path, '', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
  const editor = await vscode.window.showTextDocument(document, { preview: false });
  if (add) {
    const snippet = new vscode.SnippetString();
    if (document.getText().trim()) snippet.appendText('\n\n');
    snippet.appendText('Host ').appendPlaceholder('my-server')
      .appendText('\n  HostName ').appendPlaceholder('server.example.com')
      .appendText('\n  User ').appendPlaceholder('username')
      .appendText('\n  Port ').appendPlaceholder('22').appendText('\n');
    await editor.insertSnippet(snippet, document.lineAt(document.lineCount - 1).range.end);
  }
}

function current(item?: Item) {
  if (!item?.session) throw new Error('Select a connected SFTP host.');
  return { session: item.session, path: item instanceof Entry ? item.path : item.session.root };
}

// Remote Explorer currently supplies the SSH alias as hostName. Only accept
// configured targets here. Unknown item shapes fall back to the host picker.
async function resolveItem(explorer: Explorer, value: unknown): Promise<Item | undefined> {
  if (value instanceof Host || value instanceof Entry) return value;
  const folder = recentFolder(value);
  if (folder) {
    if (!(await explorer.hosts()).includes(folder.host)) {
      throw new Error('This folder belongs to an unknown SSH host. Check your SSH configuration.');
    }
    return new Host(folder.host, undefined, folder.directory);
  }
  if (!value || typeof value !== 'object' || !('hostName' in value)) return;
  const alias = value.hostName;
  if (typeof alias === 'string' && (await explorer.hosts()).includes(alias)) return new Host(alias);
}

export async function activate(context: vscode.ExtensionContext) {
  const explorer = new Explorer();
  const view = vscode.window.createTreeView(viewId, { treeDataProvider: explorer, showCollapseAll: true });
  context.subscriptions.push(explorer, view,
    vscode.workspace.registerFileSystemProvider(scheme, explorer.files, { isCaseSensitive: true }),
    vscode.workspace.onDidSaveTextDocument(doc => {
      if (doc.uri.scheme === 'file' && doc.uri.fsPath === configPath(settings())) explorer.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('remoteExplorerPlus') || e.affectsConfiguration('remote.SSH')) explorer.refresh();
    }),
    vscode.extensions.onDidChange(() => explorer.refresh()),
    view.onDidChangeVisibility(e => { if (e.visible) explorer.refresh(); })
  );

  function register(name: string, run: (item?: Item) => unknown) {
    context.subscriptions.push(vscode.commands.registerCommand(prefix + name, async (value: unknown) => {
      try { await run(await resolveItem(explorer, value)); }
      catch (error) {
        if (!(error instanceof vscode.CancellationError)) void vscode.window.showErrorMessage('Remote Explorer Plus — ' + message(error));
      }
    }));
  }

  register('refresh', () => explorer.refresh());
  register('config', () => editConfig(false));
  register('add', () => editConfig(true));
  for (const mode of ['terminal', 'sftp'] as const) {
    register(mode, async item => {
      const label = await chooseHost(explorer, item);
      if (!label) return;
      const directory = item instanceof Host ? item.directory : undefined;
      const { command, args } = connection(label, mode, settings(), directory);
      const terminal = vscode.window.createTerminal({
        name: (mode === 'terminal' ? 'SSH' : 'SFTP') + ' • ' + label + (directory ? ':' + directory : ''),
        shellPath: command, shellArgs: args, cwd: vscode.Uri.file(homedir()),
        iconPath: {
          light: vscode.Uri.joinPath(context.extensionUri, 'media', mode + '-light.svg'),
          dark: vscode.Uri.joinPath(context.extensionUri, 'media', mode + '-dark.svg')
        }
      });
      terminal.show();
    });
  }

  register('browse', async item => {
    const label = await chooseHost(explorer, item);
    if (!label) return;
    try {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title: 'Opening SFTP on ' + label
      }, () => explorer.files.connect(label, settings(), item instanceof Host ? item.directory : undefined));
      await explorer.syncVisibility();
      await vscode.commands.executeCommand(viewId + '.focus');
    } catch (error) {
      const action = 'Connect with SFTP';
      const choice = await vscode.window.showErrorMessage(
        message(error) + ' The browser requires a trusted host and non-interactive authentication.', action);
      if (choice === action) await vscode.commands.executeCommand(prefix + 'sftp', item ?? new Host(label));
    }
  });

  register('disconnect', item => current(item).session.client.dispose());
  register('copyPath', item => vscode.env.clipboard.writeText(current(item).path));
  register('goTo', async item => {
    const { session } = current(item);
    const input = await vscode.window.showInputBox({ prompt: 'Remote directory', value: session.root });
    if (!input) return;
    session.root = await session.client.directory(posix.resolve(session.root, input));
    explorer.refresh();
  });
  register('download', async item => {
    const { session, path } = current(item);
    const name = posix.basename(path);
    const safe = basename(name) === name && !/[\\:\x00-\x1f]/.test(name) ? name : 'download';
    const destination = await vscode.window.showSaveDialog({
      title: 'Download File', defaultUri: vscode.Uri.file(join(homedir(), safe))
    });
    if (!destination) return;
    if (destination.scheme !== 'file') throw new Error('Choose a local destination.');
    await withTransfer('Downloading ' + name, progress => session.client.download(path, destination.fsPath, progress));
  });
  register('upload', async item => {
    const { session, path } = current(item);
    const selected = await vscode.window.showOpenDialog({
      title: 'Upload File', canSelectMany: false, canSelectFiles: true, defaultUri: vscode.Uri.file(homedir())
    });
    if (!selected?.length) return;
    const source = selected[0];
    if (source.scheme !== 'file') throw new Error('Choose a local source file.');
    const target = posix.join(path, posix.basename(source.path));
    const uri = resource(session, target);
    const exists = await explorer.files.stat(uri).catch(error => {
      if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) throw error;
    });
    if (exists && await vscode.window.showWarningMessage(
      'Replace ' + target + ' on ' + session.label + '?', { modal: true }, 'Replace') !== 'Replace') return;
    await withTransfer('Uploading ' + posix.basename(target), progress =>
      explorer.files.upload(uri, source.fsPath, !!exists, progress));
  });
  await explorer.syncVisibility();
  return { explorer };
}
