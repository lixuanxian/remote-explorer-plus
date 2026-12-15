import { glob, readFile } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, posix, resolve } from 'node:path';

export interface Settings {
  configFile: string;
  sshPath: string;
  sftpPath: string;
}

export interface Target {
  host: string;
  user?: string;
  port?: number;
}

export function parseTarget(input: string): Target {
  const [address, ...extra] = input.trim().split('@').reverse();
  const user = extra[0];
  if (extra.length > 1 || (user !== undefined && !/^[\w.][\w.$\\-]*$/u.test(user))) {
    throw new Error('Enter a valid SSH username.');
  }
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(address);
  const host = match ? match[1].replace(/^\[|\]$/g, '') : address;
  if (!isIPv6(host) && !/^[\p{L}\p{N}_][\p{L}\p{N}_.+-]*$/u.test(host)) {
    throw new Error('Enter an SSH alias or [user@]host[:port]. Use brackets for IPv6 with a port.');
  }
  const port = match?.[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Port must be between 1 and 65535.');
  }
  return { host, user, port };
}

export function destination(target: Target, brackets = true): string {
  const { host, user } = target;
  return (user ? user + '@' : '') + (brackets && isIPv6(host) ? '[' + host + ']' : host);
}

export function recentFolder(value: unknown) {
  if (!value || typeof value !== 'object' || !('fd' in value)) return;
  if (!('protocol' in value) || value.protocol !== 'ssh-remote') {
    throw new Error('These actions require an SSH folder. Use the original connection actions for tunnels.');
  }
  const fd = value.fd;
  if (!fd || typeof fd !== 'object' || !('remote' in fd) || typeof fd.remote !== 'string' ||
      !('folder' in fd) || typeof fd.folder !== 'string' || !fd.folder.startsWith('/') || /[\0\r\n]/.test(fd.folder)) {
    throw new Error('Expected an SSH host and an absolute remote folder.');
  }
  const directory = fd.folder.endsWith('.code-workspace') ? posix.dirname(fd.folder) : fd.folder;
  // Remote - SSH can store the authority as a hex-encoded JSON object.
  // Return only the alias for lookup against the user's configured hosts.
  let host = fd.remote;
  if (/^7b(?:[a-f\d]{2})+7d$/i.test(host)) {
    const authority = JSON.parse(Buffer.from(host, 'hex').toString('utf8'));
    if (typeof authority?.hostName !== 'string') throw new Error('Unknown SSH authority.');
    host = authority.hostName;
  }
  return { host, directory };
}

export function connection(label: string, mode: 'terminal' | 'sftp' | 'browse', settings: Settings, directory?: string) {
  const target = parseTarget(label);
  if (directory !== undefined && (!directory.startsWith('/') || /[\0\r\n]/.test(directory))) {
    throw new Error('Expected an absolute remote folder.');
  }
  const sftp = mode === 'sftp';
  const args: string[] = [];
  if (settings.configFile) args.push('-F', settings.configFile);
  if (sftp && settings.sshPath !== 'ssh') args.push('-S', settings.sshPath);
  if (target.port) args.push(sftp ? '-P' : '-p', String(target.port));
  if (mode === 'browse') {
    args.push('-T', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes',
      '-o', 'ConnectTimeout=15', '-o', 'RemoteCommand=none', '-s', destination(target, false), 'sftp');
  } else if (directory && !sftp) {
    // The SSH server runs this command through the user's login shell.
    const literal = "'" + directory.replaceAll("'", "'\\''") + "'";
    args.push('-t', '-o', 'RemoteCommand=none', destination(target, false),
      'cd ' + literal + ' && exec "$SHELL" -i');
  } else if (directory) {
    // A trailing slash prevents sftp from treating a missing directory as a file to fetch.
    args.push(destination(target) + ':' + directory.replace(/\/+$/, '') + '/');
  } else {
    args.push(destination(target, sftp));
  }
  return { command: sftp ? settings.sftpPath : settings.sshPath, args };
}

export function expandHome(path: string, home = homedir()): string {
  return path.replace(/^~(?=[\\/]|$)/, () => home);
}

export function configPath(settings: Settings) {
  return settings.configFile || join(homedir(), '.ssh', 'config');
}

// Only discover explicit aliases. OpenSSH evaluates HostName, Match, ProxyJump,
// identity files and other options itself when the user connects.
export async function discoverHosts(file: string, home = homedir()) {
  const hosts = new Set<string>();
  const seen = new Set<string>();
  const sshDir = join(home, '.ssh');
  async function visit(name: string, depth: number) {
    if (seen.has(name) || depth > 16) return;
    seen.add(name);
    let data: string;
    try {
      data = await readFile(name, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const line of data.split(/\r?\n/)) {
      const directive = /^\s*(Host|Include)(?:\s*=\s*|\s+)(.*)$/i.exec(line);
      if (!directive) continue;
      const words = directive[2].match(/"[^"]*"|'[^']*'|#[^\n]*|[^\s#]+/g) ?? [];
      for (const word of words) {
        if (word.startsWith('#')) break;
        const value = word.replace(/^(['"])(.*)\1$/, '$2');
        if (directive[1].toLowerCase() === 'host') {
          try {
            const target = parseTarget(value);
            if (!target.user && !target.port) hosts.add(value);
          } catch { /* Skip wildcards, negation and unsupported aliases. */ }
        } else if (value) {
          const expanded = expandHome(value, home);
          const pattern = isAbsolute(expanded) ? normalize(expanded) : resolve(sshDir, expanded);
          if (!/[*?[]/.test(pattern)) {
            await visit(pattern, depth + 1);
          } else {
            const paths = [];
            for await (const path of glob(pattern.replaceAll('\\', '/'))) paths.push(path);
            for (const path of paths.sort()) await visit(path, depth + 1);
          }
        }
      }
    }
  }
  await visit(resolve(file), 0);
  return [...hosts];
}
