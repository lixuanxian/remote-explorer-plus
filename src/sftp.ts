import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, join, posix } from 'node:path';
import { open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';

// OpenSSH's SFTP v3 subsystem. Each request has an ID, so a directory read
// and an editor's stat/read requests can share a single SSH connection.
enum Op {
  Init = 1, Version, Open, Close, Read, Write, Lstat, Fstat, Setstat, Fsetstat,
  Opendir, Readdir, Remove, Mkdir, Rmdir, Realpath, Stat, Rename,
  Status = 101, Handle, Data, Name, Attrs, Extended = 200
}
const chunk = 32 * 1024;
const editorReadLimit = 32 * 1024 * 1024;
export interface Transfer {
  progress: (completed: number, total: number) => void;
  checkCancelled: () => void;
}

export function validName(name: string) {
  return !!name.trim() && name !== '.' && name !== '..' && !/[\\/\0\r\n]/.test(name);
}

function checkPath(path: string) {
  if (!path.startsWith('/') || !path.slice(1).split('/').every(validName)) {
    throw new Error('Invalid remote path: ' + path);
  }
}

export function fileOffset(value: number) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(value));
  return buf;
}
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function uint(value: number) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value);
  return buf;
}

function field(value: string | Uint8Array) {
  const buf = Buffer.from(value);
  return Buffer.concat([uint(buf.length), buf]);
}

class Reader {
  private cursor = 0;
  constructor(private data: Buffer) {}
  get remaining() { return this.data.length - this.cursor; }
  take(n: number) {
    if (n > this.remaining) throw new Error('Incomplete SFTP response.');
    this.cursor += n;
    return this.data.subarray(this.cursor - n, this.cursor);
  }
  uint() { return this.take(4).readUInt32BE(); }
  bytes() { return this.take(this.uint()); }
  text() { return utf8.decode(this.bytes()); }
  attrs() {
    const flags = this.uint();
    const size = flags & 1 ? Number(this.take(8).readBigUInt64BE()) : 0;
    if (flags & 2) this.take(8);
    const mode = flags & 4 ? this.uint() : 0;
    const mtime = flags & 8 ? this.take(8).readUInt32BE(4) * 1000 : 0;
    if (flags & 0x80000000) {
      for (let i = this.uint(); i > 0; --i) { this.bytes(); this.bytes(); }
    }
    const type = mode & 0o170000;
    return { size, mode, mtime, directory: type === 0o040000, file: type === 0o100000 };
  }
  names() {
    const results = [];
    for (let i = this.uint(); i > 0; --i) {
      const name = this.text();
      this.bytes(); // Ignore the server-formatted long listing.
      results.push({ name, ...this.attrs() });
    }
    return results;
  }
}

export class SftpError extends Error {
  constructor(readonly code: number, message: string) { super(message || 'SFTP error ' + code); }
}

interface Pending {
  expected: Op;
  resolve: (body: Reader) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export class Sftp {
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private incoming: Buffer = Buffer.alloc(0);
  private closed?: Error;
  private stderr = '';
  private atomicRename = false;
  private constructor(private child: ChildProcessWithoutNullStreams, private onClose: () => void) {
    child.stderr.on('data', data => { this.stderr = (this.stderr + data).slice(-4096); });
    child.stdout.on('data', data => {
      try { this.receive(data); }
      catch (error) { this.dispose(error as Error); }
    });
    child.once('close', () => this.dispose(new Error(this.stderr.trim() || 'SSH connection closed.')));
    for (const emitter of [child, child.stdin, child.stdout, child.stderr]) {
      emitter.on('error', (error: Error) => this.dispose(error));
    }
  }

  static async connect(command: string, args: string[], onClose = () => {}, cwd = homedir()) {
    const client = new Sftp(spawn(command, args, { windowsHide: true, cwd }), onClose);
    try {
      const reply = await client.request(Op.Init, Op.Version, uint(3));
      if (reply.uint() !== 3) throw new Error('The file browser requires SFTP v3.');
      while (reply.remaining) {
        const name = reply.text();
        const version = reply.bytes();
        if (name === 'posix-rename@openssh.com' && version.toString() === '1') client.atomicRename = true;
      }
      return client;
    } catch (error) {
      client.dispose();
      throw error;
    }
  }

  dispose(reason = new Error('SFTP disconnected.')) {
    if (this.closed) return;
    this.closed = reason;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    this.pending.clear();
    this.child.kill();
    this.onClose();
  }

  private receive(data: Buffer) {
    this.incoming = Buffer.concat([this.incoming, data]);
    while (this.incoming.length >= 4) {
      const length = this.incoming.readUInt32BE();
      if (length < 5 || length > 1024 * 1024) throw new Error('Unexpected SFTP packet length.');
      if (this.incoming.length < 4 + length) break;
      const response = new Reader(this.incoming.subarray(4, 4 + length));
      this.incoming = this.incoming.subarray(4 + length);
      const type = response.take(1)[0];
      const id = type === Op.Version ? 0 : response.uint();
      const request = this.pending.get(id);
      if (!request) throw new Error('Unknown SFTP request ID.');
      clearTimeout(request.timer);
      this.pending.delete(id);
      try {
        if (type === Op.Status) {
          const code = response.uint();
          if (code !== 0) throw new SftpError(code, response.text());
        }
        if (type !== request.expected) throw new Error('Unexpected SFTP response type.');
        request.resolve(response);
      } catch (error) { request.reject(error as Error); }
    }
  }

  private async request(type: Op, expected: Op, ...parts: Buffer[]) {
    if (this.closed) throw this.closed;
    const id = type === Op.Init ? 0 : ++this.nextId;
    const packet = Buffer.concat([Buffer.from([type]), ...(id ? [uint(id)] : []), ...parts]);
    return new Promise<Reader>((resolve, reject) => {
      const timer = setTimeout(() => this.dispose(new Error('SFTP request timed out.')), 30000);
      this.pending.set(id, { expected, resolve, reject, timer });
      this.child.stdin.write(Buffer.concat([uint(packet.length), packet]));
    });
  }

  async realpath(path: string) {
    const name = (await this.request(Op.Realpath, Op.Name, field(path))).names()[0]?.name;
    if (!name?.startsWith('/') || name.includes('\0')) throw new Error('Invalid remote directory.');
    return name;
  }

  async stat(path: string) {
    return (await this.request(Op.Lstat, Op.Attrs, field(path))).attrs();
  }

  async lookup(path: string) {
    try { return await this.stat(path); }
    catch (error) {
      if (!(error instanceof SftpError && error.code === 2)) throw error;
    }
  }

  async mkdir(path: string) {
    checkPath(path);
    await this.request(Op.Mkdir, Op.Status, field(path), uint(4), uint(0o755));
  }

  async rename(from: string, to: string, overwrite = false) {
    checkPath(from);
    checkPath(to);
    if (from === to) return;
    if (to.startsWith(from + '/')) throw new Error('Cannot move a folder into itself.');
    const existing = await this.lookup(to);
    if (existing) {
      if (!overwrite) throw new SftpError(11, 'Already exists: ' + to);
      if (!existing.file || !this.atomicRename || !(await this.stat(from)).file) {
        throw new Error('Cannot safely replace ' + to);
      }
      await this.request(Op.Extended, Op.Status, field('posix-rename@openssh.com'), field(from), field(to));
    } else {
      await this.request(Op.Rename, Op.Status, field(from), field(to));
    }
  }

  async remove(path: string, recursive: boolean, checkCancelled = () => {}) {
    checkPath(path);
    checkCancelled();
    // LSTAT each child before descending. REMOVE unlinks a symlink, never its target.
    const { directory } = await this.stat(path);
    if (directory && recursive) {
      for (const { name } of await this.list(path)) {
        await this.remove(path + '/' + name, true, checkCancelled);
      }
    }
    checkCancelled();
    await this.request(directory ? Op.Rmdir : Op.Remove, Op.Status, field(path));
  }

  async directory(path: string) {
    const root = await this.realpath(path);
    if (!(await this.stat(root)).directory) throw new Error('Not a directory: ' + path);
    return root;
  }

  async list(path: string) {
    const handle = field((await this.request(Op.Opendir, Op.Handle, field(path))).bytes());
    const entries = [];
    try {
      while (true) {
        const page = (await this.request(Op.Readdir, Op.Name, handle)).names();
        if (!page.length) break;
        for (const entry of page) {
          if (entry.name && entry.name !== '.' && entry.name !== '..' && !/[\/\0]/.test(entry.name)) {
            entries.push(entry);
          }
        }
      }
    } catch (error) {
      if (!(error instanceof SftpError && error.code === 1)) throw error;
    } finally {
      await this.request(Op.Close, Op.Status, handle);
    }
    return entries;
  }

  async read(path: string) {
    const info = await this.stat(path);
    if (!info.file || info.size > editorReadLimit) throw new Error('Use Download for files above 32 MiB. Only regular files can be opened.');
    const data = Buffer.alloc(info.size);
    await this.readChunks(path, info, async (bytes, offset) => { bytes.copy(data, offset); });
    return data;
  }

  async download(path: string, local: string, transfer: Transfer) {
    const info = await this.stat(path);
    if (!info.file) throw new Error('Select a regular file to download.');
    const temp = join(dirname(local), '.rep-' + randomUUID());
    const output = await open(temp, 'wx', 0o600);
    try {
      try {
        await this.readChunks(path, info, async (bytes, offset) => {
          for (let done = 0; done < bytes.length;) {
            const { bytesWritten } = await output.write(bytes, done, bytes.length - done, offset + done);
            if (!bytesWritten) throw new Error('Local write failed.');
            done += bytesWritten;
          }
        }, transfer);
      } finally { await output.close(); }
      transfer.checkCancelled();
      await rename(temp, local);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  private async readChunks(path: string, info: { size: number; mtime: number },
    consume: (bytes: Buffer, offset: number) => Promise<void>, progress?: Transfer) {
    const handle = field((await this.request(Op.Open, Op.Handle, field(path), uint(1), uint(0))).bytes());
    try {
      await transfer(info.size, async (offset, length) => {
        while (length) {
          const reply = await this.request(Op.Read, Op.Data, handle, fileOffset(offset), uint(length));
          const bytes = reply.bytes();
          if (!bytes.length || bytes.length > length) throw new Error('Unexpected SFTP read size.');
          await consume(bytes, offset);
          offset += bytes.length;
          length -= bytes.length;
        }
      }, progress);
      const after = await this.stat(path);
      if (after.size !== info.size || after.mtime !== info.mtime) throw new Error('Remote file changed during read.');
    } finally {
      await this.request(Op.Close, Op.Status, handle);
    }
  }

  async write(path: string, data: Uint8Array, create: boolean, overwrite: boolean) {
    await this.writeChunks(path, data.length, create, overwrite,
      async (offset, length) => data.subarray(offset, offset + length));
  }

  async upload(local: string, path: string, overwrite: boolean, progress: Transfer) {
    const input = await open(local, 'r');
    try {
      const info = await input.stat();
      if (!info.isFile()) throw new Error('Select a regular file to upload.');
      await this.writeChunks(path, info.size, true, overwrite, async (offset, length) => {
        const data = Buffer.allocUnsafe(length);
        for (let done = 0; done < length;) {
          const { bytesRead } = await input.read(data, done, length - done, offset + done);
          if (!bytesRead) throw new Error('Unexpected end of the local file.');
          done += bytesRead;
        }
        return data;
      }, progress, async () => {
        const after = await input.stat();
        if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error('Local file changed during upload.');
      });
    } finally { await input.close(); }
  }

  private async writeChunks(path: string, size: number, create: boolean, overwrite: boolean,
    source: (offset: number, length: number) => Promise<Uint8Array>, progress?: Transfer, verify?: () => Promise<void>) {
    checkPath(path);
    const old = await this.lookup(path);
    if (!old && !create) throw new SftpError(2, 'File not found.');
    if (old && !overwrite) throw new SftpError(11, 'File already exists: ' + path);
    if (old && (!old.file || !this.atomicRename)) throw new Error('Cannot safely replace this file. Use Connect with SFTP.');
    // Stage in the same directory. A failed transfer never truncates the destination.
    const temp = posix.join(posix.dirname(path), '.rep-' + randomUUID());
    const handle = field((await this.request(Op.Open, Op.Handle, field(temp),
      uint(2 | 8 | 32), uint(4), uint(0o600))).bytes());
    try {
      try {
        await transfer(size, async (offset, length) => {
          const data = await source(offset, length);
          await this.request(Op.Write, Op.Status, handle, fileOffset(offset), field(data));
        }, progress);
        await verify?.();
        if (old) await this.request(Op.Fsetstat, Op.Status, handle, uint(4), uint(old.mode & 0o777));
      } finally {
        await this.request(Op.Close, Op.Status, handle);
      }
      if (old) {
        const current = await this.stat(path);
        if (current.size !== old.size || current.mtime !== old.mtime || current.mode !== old.mode) {
          throw new Error('Remote file changed during upload.');
        }
        progress?.checkCancelled();
        await this.request(Op.Extended, Op.Status, field('posix-rename@openssh.com'), field(temp), field(path));
      } else {
        progress?.checkCancelled();
        await this.request(Op.Rename, Op.Status, field(temp), field(path));
      }
    } catch (error) {
      await this.request(Op.Remove, Op.Status, field(temp)).catch(() => {});
      throw error;
    }
  }
}

// Bound in-flight data to 256 KiB per transfer, even over a slow network.
async function transfer(size: number, run: (offset: number, length: number) => Promise<void>, progress?: Transfer) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid file size.');
  progress?.checkCancelled();
  progress?.progress(0, size);
  for (let offset = 0; offset < size;) {
    const requests = [];
    for (let i = 0; i < 8 && offset < size; ++i, offset += chunk) {
      requests.push(run(offset, Math.min(chunk, size - offset)));
    }
    // Wait for outstanding local writes before closing or removing a partial file.
    const results = await Promise.allSettled(requests);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    progress?.progress(Math.min(offset, size), size);
    progress?.checkCancelled();
  }
}
