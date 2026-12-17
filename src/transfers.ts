import { lstat, mkdir, opendir } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { validName, type Sftp, type Transfer } from './sftp';

export interface Batch extends Transfer {
  startFile: (name: string) => void;
  replace: (path: string) => Promise<boolean>;
  skipped: (path: string) => void;
}

export function localName(name: string) {
  if (!validName(name) || basename(name) !== name) return false;
  return process.platform !== 'win32' || !(/[<>:"|?*\x00-\x1f]|[. ]$/.test(name) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(name));
}

// Walk one directory at a time. Only the current file has chunks in flight.
export async function uploadPaths(client: Sftp, paths: string[], destination: string, batch: Batch,
  changed: (path: string, replaced: boolean) => void) {
  async function visit(local: string, parent: string) {
    batch.checkCancelled();
    const name = basename(local);
    if (!validName(name)) throw new Error('Invalid upload name: ' + local);
    const remote = posix.join(parent, name);
    const source = await lstat(local);
    if (!source.isDirectory() && !source.isFile()) return batch.skipped(local);
    const existing = await client.lookup(remote);
    batch.checkCancelled();
    if (source.isDirectory()) {
      if (existing && !existing.directory) throw new Error('Not a remote folder: ' + remote);
      if (!existing) {
        await client.mkdir(remote);
        changed(remote, false);
      }
      for await (const child of await opendir(local)) {
        await visit(join(local, child.name), remote);
      }
    } else {
      if (existing && !existing.file) throw new Error('Not a regular remote file: ' + remote);
      if (existing && !await batch.replace(remote)) return batch.skipped(remote);
      batch.checkCancelled();
      batch.startFile(remote);
      await client.upload(local, remote, !!existing, batch);
      changed(remote, !!existing);
    }
  }
  for (const local of paths) await visit(local, destination);
}

export async function downloadPaths(client: Sftp, paths: string[], destination: string, batch: Batch) {
  async function visit(remote: string, parent: string) {
    batch.checkCancelled();
    const name = posix.basename(remote);
    if (!localName(name)) throw new Error('Invalid local filename: ' + name);
    const local = join(parent, name);
    const source = await client.stat(remote);
    if (!source.directory && !source.file) return batch.skipped(remote);
    const existing = await lstat(local).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    batch.checkCancelled();
    if (source.directory) {
      if (existing && !existing.isDirectory()) throw new Error('Not a local folder: ' + local);
      if (!existing) await mkdir(local, { mode: 0o700 });
      for (const child of await client.list(remote)) {
        await visit(posix.join(remote, child.name), local);
      }
    } else {
      if (existing && !existing.isFile()) throw new Error('Not a regular local file: ' + local);
      if (existing && !await batch.replace(local)) return batch.skipped(local);
      batch.checkCancelled();
      batch.startFile(remote);
      await client.download(remote, local, batch);
    }
  }
  for (const remote of paths) await visit(remote, destination);
}
