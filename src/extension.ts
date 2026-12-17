import * as vscode from 'vscode';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, posix } from 'node:path';
import { configPath, connection, parseTarget, recentFolder } from './ssh';
import { scheme } from './files';
import { Entry, Explorer, Host, type Item, settings } from './tree';
import { create, current, download, dragAndDrop, remove, rename, selectUpload, showError } from './actions';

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
  const view = vscode.window.createTreeView(viewId, {
    treeDataProvider: explorer, showCollapseAll: true, canSelectMany: true, dragAndDropController: dragAndDrop(explorer)
  });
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

  function register(name: string, run: (item: Item | undefined, selected: readonly Item[]) => unknown) {
    context.subscriptions.push(vscode.commands.registerCommand(prefix + name, async (value: unknown, selection?: Item[]) => {
      try {
        const item = await resolveItem(explorer, value);
        const items = item && Array.isArray(selection) && selection.includes(item) ? selection : item ? [item] : [];
        await run(item, items);
      } catch (error) { showError(error); }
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
  register('newFile', item => create(explorer, item, false));
  register('newFolder', item => create(explorer, item, true));
  register('rename', item => rename(item ?? view.selection[0]));
  register('delete', (_, items) => remove(explorer, items.length ? items : view.selection));
  register('download', (_, items) => download(items));
  register('upload', item => selectUpload(explorer, item, false));
  register('uploadFolder', item => selectUpload(explorer, item, true));
  await explorer.syncVisibility();
  return { explorer };
}
