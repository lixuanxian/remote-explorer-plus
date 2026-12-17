import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import { resource, scheme, type Session } from './files';
import { validName } from './sftp';
import { downloadPaths, localName, type Batch } from './transfers';
import { Entry, type Explorer, type Item } from './tree';

export function current(item?: Item) {
  if (!item?.session) throw new Error('Select a connected SFTP host.');
  return { session: item.session, path: item instanceof Entry ? item.path : item.session.root };
}

function folder(item?: Item) {
  const { session, path } = current(item);
  return { session, path: item instanceof Entry && !item.directory ? posix.dirname(path) : path };
}

function entries(items: readonly Item[]) {
  const selected = items.filter((item): item is Entry => item instanceof Entry);
  if (!selected.length || selected.length !== items.length || selected.some(e => e.session !== selected[0].session)) {
    throw new Error('Select files or folders on one connected SFTP host.');
  }
  // Selecting a folder already includes everything below it.
  return selected.filter(e => !selected.some(parent => e.path.startsWith(parent.path + '/')));
}

export function showError(error: unknown) {
  if (!(error instanceof vscode.CancellationError)) {
    void vscode.window.showErrorMessage('Remote Explorer Plus — ' + (error instanceof Error ? error.message : String(error)));
  }
}

function formatSize(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (bytes / 1024 ** index).toFixed(index ? 1 : 0) + ' ' + units[index];
}

function withTransfer(title: string, run: (batch: Batch) => Promise<void>, drop?: vscode.CancellationToken) {
  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title, cancellable: true
  }, async (progress, token) => {
    let name = '';
    let last = 0;
    let skipped = 0;
    let replaceAll = false;
    await run({
      checkCancelled() {
        if (token.isCancellationRequested || drop?.isCancellationRequested) throw new vscode.CancellationError();
      },
      async replace(path) {
        if (replaceAll) return true;
        const choice = await vscode.window.showWarningMessage('Replace ' + path + '?',
          { modal: true, detail: title }, 'Replace', 'Replace All', 'Skip');
        if (!choice) throw new vscode.CancellationError();
        replaceAll = choice === 'Replace All';
        return choice !== 'Skip';
      },
      skipped() { ++skipped; },
      startFile(path) { name = posix.basename(path) + ' · '; },
      progress(done, total) {
        const now = Date.now();
        if (done && done < total && now - last < 100) return;
        last = now;
        const percent = total ? Math.floor(100 * done / total) : 100;
        progress.report({ message: name + percent + '% · ' + formatSize(done) + ' / ' + formatSize(total) });
      }
    });
    if (skipped) void vscode.window.showInformationMessage(title + ' — skipped ' + skipped + ' item(s).');
  });
}

function askName(prompt: string, value = '') {
  return vscode.window.showInputBox({
    prompt, value, valueSelection: [0, value.length],
    validateInput: name => validName(name) ? undefined : 'Enter one name without path separators, "." or "..".'
  });
}

export async function create(explorer: Explorer, item: Item | undefined, directory: boolean) {
  const { session, path } = folder(item);
  const name = await askName((directory ? 'New folder in ' : 'New file in ') + session.label + ':' + path);
  if (!name) return;
  const uri = resource(session, posix.join(path, name));
  if (directory) await explorer.files.createDirectory(uri);
  else {
    await explorer.files.writeFile(uri, new Uint8Array(), { create: true, overwrite: false });
    await vscode.commands.executeCommand('vscode.open', uri);
  }
}

async function move(changes: { entry: Entry; target: string }[]) {
  const edit = new vscode.WorkspaceEdit();
  const targets = new Set<string>();
  for (const { entry, target } of changes) {
    if (target.startsWith(entry.path + '/')) throw new Error('Cannot move a folder into itself.');
    if (targets.has(target) || await entry.session.client.lookup(target)) throw new Error('Already exists: ' + target);
    targets.add(target);
    edit.renameFile(resource(entry.session, entry.path), resource(entry.session, target), { overwrite: false });
  }
  // Let VS Code move open editors along with the remote resources.
  if (!await vscode.workspace.applyEdit(edit)) throw new Error('Could not move the selected items. Refresh and check permissions.');
}

export async function rename(item?: Item) {
  if (!(item instanceof Entry)) throw new Error('Select a remote file or folder.');
  const previous = posix.basename(item.path);
  const name = await askName('Rename ' + previous, previous);
  if (!name || name === previous) return;
  await move([{ entry: item, target: posix.join(posix.dirname(item.path), name) }]);
}

export async function remove(explorer: Explorer, items: readonly Item[]) {
  const selected = entries(items);
  const session = selected[0].session;
  const choice = await vscode.window.showWarningMessage('Permanently delete from ' + session.label + '?', {
    modal: true, detail: selected.map(e => e.path).join('\n') +
      '\n\nThis includes all folder contents, including hidden entries. This cannot be undone.'
  }, 'Delete');
  if (choice !== 'Delete') return;
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.isDirty && doc.uri.scheme === scheme && doc.uri.authority === session.id &&
        selected.some(e => doc.uri.path === e.path || doc.uri.path.startsWith(e.path + '/'))) {
      throw new Error('Save or discard changes before deleting ' + doc.uri.path);
    }
  }
  await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: 'Deleting from ' + session.label, cancellable: true
  }, async (progress, token) => {
    for (const entry of selected) {
      progress.report({ message: entry.path });
      await explorer.files.delete(resource(session, entry.path), { recursive: entry.directory }, () => {
        if (token.isCancellationRequested) throw new vscode.CancellationError();
      });
    }
  });
}

export async function download(items: readonly Item[]) {
  const selected = entries(items);
  const { session, path, directory } = selected[0];
  const name = posix.basename(path);
  const single = selected.length === 1 && !directory;
  const destination = single ? await vscode.window.showSaveDialog({
    title: 'Download File', defaultUri: vscode.Uri.file(join(homedir(), localName(name) ? name : 'download'))
  }) : (await vscode.window.showOpenDialog({
    title: 'Download Into Folder', canSelectFolders: true, canSelectFiles: false, defaultUri: vscode.Uri.file(homedir())
  }))?.[0];
  if (!destination) return;
  if (destination.scheme !== 'file') throw new Error('Choose a local destination.');
  await withTransfer('Downloading from ' + session.label, batch => {
    if (single) {
      batch.startFile(name);
      return session.client.download(path, destination.fsPath, batch);
    }
    return downloadPaths(session.client, selected.map(e => e.path), destination.fsPath, batch);
  });
}

function upload(explorer: Explorer, target: { session: Session; path: string }, sources: readonly vscode.Uri[],
  token?: vscode.CancellationToken) {
  if (!sources.length || sources.some(uri => uri.scheme !== 'file' || !isAbsolute(uri.fsPath))) {
    throw new Error('Choose local files or folders to upload.');
  }
  const paths = [...new Set(sources.map(uri => uri.fsPath))];
  return withTransfer('Uploading to ' + target.session.label + ':' + target.path,
    batch => explorer.files.upload(target.session, target.path, paths, batch), token);
}

export async function selectUpload(explorer: Explorer, item: Item | undefined, folders: boolean) {
  const target = folder(item);
  const sources = await vscode.window.showOpenDialog({
    title: folders ? 'Upload Folders' : 'Upload Files', canSelectMany: true,
    canSelectFiles: !folders, canSelectFolders: folders, defaultUri: vscode.Uri.file(homedir())
  });
  if (sources?.length) await upload(explorer, target, sources);
}

const treeMime = 'application/vnd.code.tree.remoteexplorerplus.hosts';
const moveMime = 'application/vnd.remoteexplorerplus.move';

async function localSources(data: vscode.DataTransfer) {
  const files: vscode.Uri[] = [];
  for (const [, item] of data) {
    const file = item.asFile();
    if (file?.uri) files.push(file.uri);
  }
  if (files.length) return files;
  const list = await data.get('text/uri-list')?.asString();
  return (list ?? '').split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => vscode.Uri.parse(line, true));
}

export function dragAndDrop(explorer: Explorer): vscode.TreeDragAndDropController<Item> {
  // Keep live SSH sessions out of the serialized drag data.
  let drag: { id: string; items: readonly Item[] } | undefined;
  return {
    dragMimeTypes: [moveMime],
    dropMimeTypes: [treeMime, moveMime, 'files', 'text/uri-list'],
    handleDrag(source, data) {
      drag = { id: randomUUID(), items: source };
      data.set(moveMime, new vscode.DataTransferItem(drag.id));
    },
    async handleDrop(item, data, token) {
      try {
        if (token.isCancellationRequested) return;
        const target = folder(item);
        const source = data.get(moveMime);
        if (source) {
          if (!drag || source.value !== drag.id) throw new Error('Drag the items again from SSH & SFTP.');
          const selected = entries(drag.items);
          drag = undefined;
          if (selected[0].session !== target.session) throw new Error('Move items within the same SFTP connection.');
          const changes = selected.map(entry => ({ entry, target: posix.join(target.path, posix.basename(entry.path)) }))
            .filter(change => change.entry.path !== change.target);
          if (!changes.length) return;
          if (selected.some(e => target.path === e.path || target.path.startsWith(e.path + '/'))) {
            throw new Error('Cannot move a folder into itself.');
          }
          const choice = await vscode.window.showWarningMessage('Move to ' + target.session.label + ':' + target.path + '?',
            { modal: true, detail: changes.map(c => c.entry.path).join('\n') }, 'Move');
          if (choice === 'Move' && !token.isCancellationRequested) await move(changes);
        } else {
          const sources = await localSources(data);
          if (!sources.length || sources.some(uri => uri.scheme !== 'file')) throw new Error('Drag local files or folders here.');
          const choice = await vscode.window.showInformationMessage('Upload to ' + target.session.label + ':' + target.path + '?',
            { modal: true, detail: sources.map(uri => uri.fsPath).join('\n') }, 'Upload');
          if (choice === 'Upload' && !token.isCancellationRequested) await upload(explorer, target, sources, token);
        }
      } catch (error) { showError(error); }
    }
  };
}
