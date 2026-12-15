const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { existsSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { connection, discoverHosts, parseTarget, recentFolder } = require('../dist/ssh');
const { Sftp, fileOffset } = require('../dist/sftp');

test('ships the official providers and augments host and recent folder actions', () => {
  const manifest = require('../package.json');
  assert.deepEqual(new Set(manifest.extensionPack), new Set([
    'ms-vscode.remote-explorer', 'ms-vscode-remote.remote-ssh', 'ms-vscode.remote-server'
  ]));
  assert.equal(manifest.contributes.viewsContainers, undefined);
  const items = manifest.contributes.menus['view/item/context']
    .filter(item => item.when.includes('remoteTargets'));
  assert.equal(items.length, 12);
  for (const kind of ['sshRemoteTarget', 'remoteFolder']) {
    for (const name of ['terminal', 'sftp', 'browse']) {
      const actions = items.filter(item => item.command === 'remoteExplorerPlus.' + name &&
        item.when === 'view == remoteTargets && viewItem == remote-explorer.' + kind);
      assert.equal(actions.length, 2);
      assert.equal(actions.filter(item => item.group.startsWith('inline@')).length, 1);
    }
  }
});

test('recent SSH folders keep the selected directory literal and reject tunnel targets', () => {
  const directory = "/home/fixture/graph xr's $x;more";
  const fd = { folder: directory, remote: 'fixture' };
  assert.deepEqual(recentFolder({ protocol: 'ssh-remote', fd }), { host: 'fixture', directory });
  const remote = Buffer.from(JSON.stringify({ hostName: 'fixture' })).toString('hex');
  assert.deepEqual(recentFolder({ protocol: 'ssh-remote', fd: { remote, folder: directory } }), { host: 'fixture', directory });
  assert.throws(() => recentFolder({ protocol: 'tunnel', fd }));
  assert.throws(() => connection('fixture', 'terminal', defaults, 'relative'));
  assert.throws(() => connection('fixture', 'terminal', defaults, '/x\ncd /'));
  assert.deepEqual(connection('fixture', 'sftp', defaults, directory).args, ['fixture:' + directory + '/']);
  assert.deepEqual(connection('fixture', 'terminal', defaults, directory).args,
    ['-t', '-o', 'RemoteCommand=none', 'fixture', "cd '/home/fixture/graph xr'\\''s $x;more' && exec \"$SHELL\" -i"]);
});

test('file offsets use the full SFTP uint64 field', () => {
  assert.equal(fileOffset(2 ** 32 + 123).toString('hex'), '000000010000007b');
});

async function fixture(t) {
  const parent = path.resolve(__dirname, '../.local/test-runs');
  await fs.mkdir(parent, { recursive: true });
  const dir = await fs.mkdtemp(path.join(parent, 'fixture-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }));
  return dir;
}

const defaults = { sshPath: 'ssh', sftpPath: 'sftp', configFile: '' };
test('native clients use distinct arguments and preserve OpenSSH defaults', () => {
  assert.deepEqual(connection('server', 'terminal', defaults), { command: 'ssh', args: ['server'] });
  assert.deepEqual(connection('user@server:2222', 'sftp', defaults), {
    command: 'sftp', args: ['-P', '2222', 'user@server']
  });
  const custom = { ...defaults, sshPath: 'D:/ssh tools/ssh.exe', configFile: 'C:/My Config' };
  assert.deepEqual(connection('u@[::1]:22', 'terminal', custom), {
    command: custom.sshPath, args: ['-F', custom.configFile, '-p', '22', 'u@::1']
  });
  assert.deepEqual(connection('::1', 'sftp', custom).args,
    ['-F', custom.configFile, '-S', custom.sshPath, '[::1]']);
  const args = connection('host', 'browse', defaults).args;
  assert.ok(args.includes('BatchMode=yes'));
  assert.deepEqual(args.slice(-3), ['-s', 'host', 'sftp']);
});

test('rejects options, paths, commands and invalid ports', () => {
  for (const label of ['', '-oProxyCommand=bad', 'x && echo test', 'a;echo', 'u@-i',
      'host:/etc', 'ssh user@host', 'x:0', 'x:65536', 'x:2.3', 'a@b@c', 'u@host\ncommand']) {
    assert.throws(() => parseTarget(label), label);
  }
});

test('discovers aliases across Include patterns, cycles, spaces and multiple names', async t => {
  const home = await fixture(t);
  const dir = path.join(home, '.ssh');
  await fs.mkdir(path.join(dir, 'conf d'), { recursive: true });
  const root = path.join(dir, 'config');
  await fs.writeFile(root, 'Host=one two !excluded *.example # end\r\nInclude "conf d/*.conf"\r\nMatch all\n Host three');
  await fs.writeFile(path.join(dir, 'conf d', 'ab.conf'), 'Host two "quoted"\nInclude ~/.ssh/config\nHost *\n');
  assert.deepEqual(await discoverHosts(root, home), ['one', 'two', 'quoted', 'three']);
  assert.deepEqual(await discoverHosts(path.join(home, 'missing')), []);
});

const server = [process.env.SFTP_SERVER, 'D:/msys2/usr/lib/ssh/sftp-server.exe',
  '/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/libexec/sftp-server']
  .find(p => p && existsSync(p));

test('OpenSSH SFTP v3 file operations and safe replacement', { skip: !server }, async t => {
  const dir = await fixture(t);
  if (process.platform === 'win32') {
    const previous = process.env.PATH;
    process.env.PATH = path.resolve(path.dirname(server), '../../bin') + ';' + previous;
    t.after(() => { process.env.PATH = previous; });
  }
  const client = await Sftp.connect(server, [], () => {}, dir);
  t.after(() => client.dispose());
  const root = await client.realpath('.');
  const name = 'notes # 你好.txt';
  const file = path.posix.join(root, name);
  const bytes = randomBytes(577123);
  await client.write(file, bytes, true, false);
  assert.deepEqual(await fs.readFile(path.join(dir, name)), bytes);
  assert.deepEqual(await client.read(file), bytes);
  assert.ok((await client.list(root)).some(entry => entry.file && entry.name === name));
  await assert.rejects(client.write(file, Buffer.of(1), true, false), /exists/);
  await assert.rejects(client.write(root, Buffer.of(1), true, true), /replace/);
  assert.deepEqual(await client.read(file), bytes);
  await client.write(file, Buffer.alloc(0), false, true);
  assert.deepEqual(await client.read(file), Buffer.alloc(0));
  assert.deepEqual(await fs.readdir(dir), [name]);
  await assert.rejects(client.read(file + '.missing'), { code: 2 });
  const large = path.join(dir, 'large.bin');
  const result = path.join(dir, 'result.bin');
  const remote = path.posix.join(root, 'remote.bin');
  const big = randomBytes(33 * 1024 * 1024 + 17);
  await fs.writeFile(large, big);
  const events = [];
  const progress = { progress: (done, total) => events.push([done, total]), checkCancelled() {} };
  await client.upload(large, remote, false, progress);
  assert.deepEqual(events.at(-1), [big.length, big.length]);
  assert.ok(events.length > 10);
  events.length = 0;
  await client.download(remote, result, progress);
  assert.ok(big.equals(await fs.readFile(result)));
  assert.deepEqual(events.at(-1), [big.length, big.length]);
  assert.ok(events.every(([done, total], i) => total === big.length && (!i || done > events[i-1][0])));
  let cancelled = false;
  const cancel = {
    progress: done => { if (done > 0) cancelled = true; },
    checkCancelled() { if (cancelled) throw new Error('Cancelled'); }
  };
  await assert.rejects(client.upload(large, file, true, cancel), /Cancelled/);
  assert.equal((await client.stat(file)).size, 0);
  cancelled = false;
  await fs.writeFile(result, 'original');
  await assert.rejects(client.download(remote, result, cancel), /Cancelled/);
  assert.equal(await fs.readFile(result, 'utf8'), 'original');
  assert.equal((await fs.readdir(dir)).some(name => name.startsWith('.rep-')), false);
  client.dispose();
  await assert.rejects(client.stat(file), /disconnected/);
});

test('missing SSH executable reports an actionable failure', async () => {
  await assert.rejects(Sftp.connect('rep-missing-ssh-executable', []), /ENOENT/);
});
