import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { Sftp, SftpError, type Transfer } from './sftp';
import { connection, type Settings } from './ssh';

export const scheme = 'rep-sftp';
export interface Session {
  label: string;
  id: string;
  root: string;
  client: Sftp;
}

export function resource(session: Session, path: string) {
  return vscode.Uri.from({ scheme, authority: session.id, path });
}

export class RemoteFiles implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly sessions = new Map<string, Session>();
  private readonly opening = new Map<string, Promise<void>>();
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;
  private disposed = false;

  constructor(private readonly refresh: () => void) {}

  get active() { return this.sessions; }

  async connect(label: string, settings: Settings, directory?: string) {
    const previous = this.opening.get(label);
    const operation = (previous ?? Promise.resolve()).then(() => this.open(label, settings, directory));
    this.opening.set(label, operation);
    try { await operation; }
    finally { if (this.opening.get(label) === operation) this.opening.delete(label); }
  }

  private async open(label: string, settings: Settings, directory?: string) {
    if (this.disposed) return;
    const existing = this.sessions.get(label);
    if (existing) {
      if (directory) {
        existing.root = await existing.client.directory(directory);
        this.refresh();
      }
      return;
    }
    const { command, args } = connection(label, 'browse', settings);
    let client: Sftp | undefined;
    try {
      client = await Sftp.connect(command, args, () => {
        if (client && this.sessions.get(label)?.client === client) {
          this.sessions.delete(label);
          this.refresh();
        }
      });
      const root = await client.directory(directory ?? '.');
      if (this.disposed) { client.dispose(); return; }
      const id = createHash('sha256').update(JSON.stringify([label, settings.configFile])).digest('hex');
      this.sessions.set(label, { label, id, client, root });
      this.refresh();
    } catch (error) {
      client?.dispose();
      throw error;
    }
  }

  private async use<T>(uri: vscode.Uri, action: (client: Sftp) => Promise<T>) {
    const session = [...this.sessions.values()].find(item => item.id === uri.authority);
    if (!session) throw vscode.FileSystemError.Unavailable('Reconnect using Browse Files with SFTP.');
    try { return await action(session.client); }
    catch (error) {
      if (error instanceof SftpError) {
        if (error.code === 2) throw vscode.FileSystemError.FileNotFound(uri);
        if (error.code === 3) throw vscode.FileSystemError.NoPermissions(uri);
      }
      throw error;
    }
  }

  stat(uri: vscode.Uri) {
    return this.use(uri, async client => {
      const { file, directory, mtime, size } = await client.stat(uri.path);
      const type = directory ? vscode.FileType.Directory : file ? vscode.FileType.File : vscode.FileType.Unknown;
      return { type, mtime, size, ctime: 0 };
    });
  }

  readDirectory(uri: vscode.Uri) {
    return this.use(uri, async client => {
      const items = await client.list(uri.path);
      return items.filter(e => e.file || e.directory).map((e): [string, vscode.FileType] =>
        [e.name, e.directory ? vscode.FileType.Directory : vscode.FileType.File]);
    });
  }

  readFile(uri: vscode.Uri) { return this.use(uri, client => client.read(uri.path)); }

  async upload(uri: vscode.Uri, local: string, overwrite: boolean, progress: Transfer) {
    await this.use(uri, client => client.upload(local, uri.path, overwrite, progress));
    this.changes.fire([{ type: overwrite ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }]);
    this.refresh();
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }) {
    await this.use(uri, client => client.write(uri.path, content, options.create, options.overwrite));
    this.changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    this.refresh();
  }

  // Avoid background polling on small hosts. The view exposes manual refresh.
  watch() { return new vscode.Disposable(() => {}); }
  createDirectory(): never { throw vscode.FileSystemError.NoPermissions('Use Connect with SFTP to create directories.'); }
  delete(): never { throw vscode.FileSystemError.NoPermissions('Use Connect with SFTP to remove files.'); }
  rename(): never { throw vscode.FileSystemError.NoPermissions('Use Connect with SFTP to rename files.'); }

  dispose() {
    this.disposed = true;
    for (const session of this.sessions.values()) session.client.dispose();
    this.changes.dispose();
  }
}
