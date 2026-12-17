import * as vscode from 'vscode';
import { homedir } from 'node:os';
import { posix, isAbsolute } from 'node:path';
import { configPath, discoverHosts, expandHome, type Settings } from './ssh';
import { RemoteFiles, resource, type Session } from './files';

export function settings(): Settings {
  const config = vscode.workspace.getConfiguration('remoteExplorerPlus');
  const ssh = vscode.workspace.getConfiguration('remote.SSH');
  // Only inherit user-level paths. A workspace must not choose a local executable.
  const inherited = (key: string) => ssh.inspect<string>(key)?.globalValue?.trim() || '';
  const configFile = expandHome(config.get('configFile', '').trim() || inherited('configFile'));
  if (configFile && !isAbsolute(configFile)) throw new Error('Choose an absolute SSH config path or a path starting with ~/.');
  return {
    configFile, sshPath: expandHome(config.get('sshPath', '').trim() || inherited('path') || 'ssh'),
    sftpPath: expandHome(config.get('sftpPath', 'sftp').trim() || 'sftp')
  };
}

export class Host extends vscode.TreeItem {
  constructor(readonly host: string, readonly session?: Session, readonly directory?: string) {
    super(host, session ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    this.contextValue = session ? 'connected' : 'host';
    this.id = this.contextValue + ':' + host;
    this.iconPath = new vscode.ThemeIcon(session ? 'remote' : 'vm');
    this.description = session ? 'SFTP  ' + session.root : undefined;
    this.tooltip = session ? host + '  •  ' + session.root : 'SSH host ' + host;
  }
}

export class Entry extends vscode.TreeItem {
  constructor(readonly session: Session, readonly path: string, readonly directory: boolean, parent: Host | Entry) {
    super(posix.basename(path), directory ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.resourceUri = resource(session, path);
    this.id = parent.id + '/' + posix.basename(path);
    this.contextValue = directory ? 'directory' : 'file';
    this.iconPath = directory ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    this.tooltip = session.label + ':' + path;
    if (!directory) this.command = { command: 'vscode.open', title: 'Open File', arguments: [this.resourceUri] };
  }
}

export type Item = Host | Entry;

export class Explorer implements vscode.TreeDataProvider<Item>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly files = new RemoteFiles(() => this.refresh());

  get integrated() {
    return !!vscode.extensions.getExtension('ms-vscode.remote-explorer') &&
      !!vscode.extensions.getExtension('ms-vscode-remote.remote-ssh');
  }

  async syncVisibility() {
    await vscode.commands.executeCommand('setContext', 'remoteExplorerPlus.showBrowser',
      !this.integrated || this.files.active.size > 0);
  }

  refresh() {
    void this.syncVisibility();
    this.changed.fire();
  }
  getTreeItem(item: Item) { return item; }

  async hosts() {
    const labels = await discoverHosts(configPath(settings()), homedir());
    return [...new Set([...labels, ...this.files.active.keys()])];
  }

  async getChildren(item?: Item): Promise<Item[]> {
    if (!item) {
      const labels = this.integrated ? [...this.files.active.keys()] : await this.hosts();
      return labels.map(label => new Host(label, this.files.active.get(label)));
    }
    if (!item.session) return [];
    const session = item.session;
    const path = item instanceof Host ? session.root : item.path;
    const items = await session.client.list(path);
    return items.filter(entry => entry.directory || entry.file)
      .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, undefined, { numeric: true }))
      .map(entry => new Entry(session, posix.join(path, entry.name), entry.directory, item));
  }

  dispose() {
    this.files.dispose();
    this.changed.dispose();
  }
}
