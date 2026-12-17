const { runTests, downloadAndUnzipVSCode } = require('@vscode/test-electron');
const { spawn } = require('node:child_process');
const { Server, utils } = require('ssh2');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { homedir } = require('node:os');
const folders = process.argv.includes('--folders');
const browser = process.argv.includes('--browser');
const official = folders || process.argv.includes('--official');
const directory = '/home/fixture/graph xr';

// This loopback fixture serves a single in-memory file and never executes commands.
async function main() {
  const project = path.resolve(__dirname, '..');
  const base = path.join(project, '.local', 'test-runs');
  fs.mkdirSync(base, { recursive: true });
  const run = fs.mkdtempSync(path.join(base, 'extension-'));
  const key = utils.generateKeyPairSync('ed25519');
  const user = 'test-' + randomUUID();
  const clients = new Set();
  const events = path.join(run, 'events');
  fs.writeFileSync(events, '');
  const server = new Server({ hostKeys: [key.private] }, client => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', err => {
      if (err.code !== 'ECONNRESET') console.error(err.message);
    });
    client.on('authentication', ctx => ctx.username === user ? ctx.accept() : ctx.reject());
    client.on('ready', () => client.on('session', accept => {
      const session = accept();
      session.on('pty', ok => ok());
      session.on('exec', (ok, reject, info) => {
        if (info.command !== 'cd \'' + directory + '\' && exec "$SHELL" -i') {
          console.error('Unexpected command', info.command);
          return reject();
        }
        ok().write('Folder fixture ready\r\n');
        fs.appendFileSync(events, 'folder-shell\n');
      });
      session.on('shell', ok => {
        const channel = ok();
        channel.write('SSH fixture ready\r\n');
        fs.appendFileSync(events, 'shell\n');
      });
      session.on('sftp', ok => {
        const sftp = ok();
        const data = Buffer.from('Remote Explorer Plus\n');
        const attrs = { mode: 0o100644, size: data.length, uid: 1, gid: 1, atime: 100, mtime: 100 };
        const dir = { ...attrs, mode: 0o040755 };
        let nextHandle = 0;
        const unread = new Set();
        sftp.on('REALPATH', (id, input) => {
          const folder = input.replace(/\/+$/, '') === directory ? directory : '/home';
          fs.appendFileSync(events, folder === directory ? 'folder-sftp\n' : 'sftp\n');
          sftp.name(id, [{ filename: folder, longname: folder, attrs: dir }]);
        });
        sftp.on('OPENDIR', id => {
          unread.add(++nextHandle);
          sftp.handle(id, Buffer.of(nextHandle));
        });
        sftp.on('READDIR', (id, handle) => {
          if (!unread.delete(handle[0])) return sftp.status(id, 1);
          sftp.name(id, [{ filename: 'sample.txt', longname: 'sample.txt', attrs }]);
        });
        for (const event of ['STAT', 'LSTAT']) {
          sftp.on(event, (id, name) => {
            const folder = name.replace(/\/+$/, '');
            if (folder === directory) fs.appendFileSync(events, 'folder-stat\n');
            sftp.attrs(id, folder === '/home' || folder === directory ? dir : attrs);
          });
        }
        sftp.on('OPEN', id => sftp.handle(id, Buffer.of(2)));
        sftp.on('READ', (id, handle, offset, length) => sftp.data(id, data.subarray(offset, offset + length)));
        sftp.on('CLOSE', id => sftp.status(id, 0));
      });
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = server.address().port;
    const hostFile = path.join(run, 'known_hosts');
    const configFile = path.join(run, 'config');
    fs.writeFileSync(hostFile, '[127.0.0.1]:' + port + ' ' + key.public + '\n');
    fs.writeFileSync(configFile, [
      'Host fixture', '  HostName 127.0.0.1', '  Port ' + port, '  User ' + user,
      '  UserKnownHostsFile "' + hostFile.replaceAll('\\', '/') + '"',
      '  StrictHostKeyChecking yes', '  IdentityAgent none', '  IdentityFile none', '  BatchMode yes', ''
    ].join('\n'), { mode: 0o600 });
    const profile = path.join(run, 'profile');
    const extensions = path.join(run, 'extensions');
    if (official) {
      const source = process.env.REP_OFFICIAL_EXTENSIONS || path.join(homedir(), '.vscode', 'extensions');
      fs.mkdirSync(extensions);
      for (const id of ['ms-vscode.remote-explorer', 'ms-vscode-remote.remote-ssh', 'ms-vscode-remote.remote-ssh-edit', 'ms-vscode.remote-server']) {
        if (folders && id !== 'ms-vscode.remote-explorer') continue;
        const folder = fs.readdirSync(source).filter(name => name.startsWith(id + '-') &&
          /^\d/.test(name.slice(id.length + 1))).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
        if (folder) fs.symlinkSync(path.join(source, folder), path.join(extensions, folder), 'junction');
      }
      // Use the real Remote Explorer UI with isolated SSH history. No remote
      // workspace or VS Code Server is needed to populate its folder rows.
      if (folders) {
        const fixture = path.join(extensions, 'fixture-ssh');
        fs.mkdirSync(fixture);
        fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({
          publisher: 'ms-vscode-remote', name: 'remote-ssh', version: '0.0.1', main: './fixture.cjs',
          engines: { vscode: '^1.101.0' }, activationEvents: ['*']
        }));
        fs.writeFileSync(path.join(fixture, 'fixture.cjs'), [
          "const vscode = require('vscode');",
          "exports.activate = () => {",
          "  const commands = { getConfiguredHostnames: { fixture: 'fixture' }, getActiveSshRemote: undefined,",
          "    getSshFoldersHistory: [{ remote: Buffer.from(JSON.stringify({hostName:'fixture'})).toString('hex'), folder: " + JSON.stringify(directory) + " }] };",
          "  for (const [name, value] of Object.entries(commands)) vscode.commands.registerCommand('remote-internal.' + name, () => value);",
          "};"
        ].join('\n'));
      }
    }
    fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'User/settings.json'), JSON.stringify({
      [official && !folders ? 'remote.SSH.configFile' : 'remoteExplorerPlus.configFile']: configFile,
      'telemetry.telemetryLevel': 'off', 'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false,
      'workbench.startupEditor': 'none', 'update.mode': 'none', 'chat.disableAIFeatures': true,
      'window.dialogStyle': 'custom',
      'terminal.integrated.enablePersistentSessions': false
    }));
    const executable = [process.env.VSCODE_EXECUTABLE_PATH, 'D:/Microsoft VS Code/Code.exe',
      'C:/Program Files/Microsoft VS Code/Code.exe'].find(p => p && fs.existsSync(p));
    delete process.env.ELECTRON_RUN_AS_NODE;
    if (browser) {
      // VS Code refuses all modal dialogs in extension test mode. Run the same
      // suite from a disposable helper extension in an isolated normal window.
      const helper = path.join(extensions, 'browser-test');
      fs.mkdirSync(helper, { recursive: true });
      fs.writeFileSync(path.join(helper, 'package.json'), JSON.stringify({
        publisher: 'fixture', name: 'browser-test', version: '0.0.1', main: './test.cjs',
        engines: { vscode: '^1.101.0' }, activationEvents: ['onStartupFinished']
      }));
      fs.writeFileSync(path.join(helper, 'test.cjs'), [
        'exports.activate = async () => {',
        '  try { await require(' + JSON.stringify(path.join(__dirname, 'extension.integration.cjs')) + ').run();',
        '    require("fs").appendFileSync(process.env.REP_TEST_EVENTS, "passed\\n");',
        '  } catch (error) { console.error(error); require("fs").appendFileSync(process.env.REP_TEST_EVENTS, error.stack); }',
        '  finally { await require("vscode").commands.executeCommand("workbench.action.quit"); }',
        '};'
      ].join('\n'));
      const code = executable || await downloadAndUnzipVSCode({ cachePath: path.join(project, '.local/vscode-test') });
      if (process.env.REP_EXTENSION_PATH) {
        fs.symlinkSync(path.resolve(process.env.REP_EXTENSION_PATH), path.join(extensions, 'remote-explorer-plus'), 'junction');
      }
      const app = spawn(code, [
        '--new-window', '--hidden-window', '--disable-workspace-trust', '--remote-debugging-port=0',
        '--user-data-dir', profile, '--shared-data-dir', path.join(run, 'shared'), '--extensions-dir', extensions,
        '--skip-welcome', '--skip-release-notes', ...(process.env.REP_EXTENSION_PATH ? [] : ['--extensionDevelopmentPath=' + project])
      ], { windowsHide: true, stdio: 'inherit', timeout: 90000, env: { ...process.env,
        REP_TEST_EVENTS: events, REP_TEST_OFFICIAL: '0', REP_TEST_BROWSER: '1', REP_FOLDER: '' } });
      await once(app, 'exit');
      const result = fs.readFileSync(events, 'utf8');
      if (!result.endsWith('passed\n')) throw new Error('Browser tests failed: ' + result);
      console.log('Verified file operations and drag and drop in VS Code.');
      return;
    }
    await runTests({
      ...(executable ? { vscodeExecutablePath: executable } : { cachePath: path.join(project, '.local/vscode-test') }),
      extensionDevelopmentPath: process.env.REP_EXTENSION_PATH || project,
      extensionTestsPath: path.join(__dirname, 'extension.integration.cjs'),
      extensionTestsEnv: { REP_TEST_EVENTS: events, REP_TEST_OFFICIAL: official ? '1' : '0',
        REP_TEST_BROWSER: '0', REP_FOLDER: folders ? directory : '' },
      launchArgs: ['--new-window', '--hidden-window', '--disable-workspace-trust',
        ...(official ? ['--remote-debugging-port=0'] : ['--disable-extensions']),
        '--skip-welcome', '--skip-release-notes', '--user-data-dir', profile,
        '--extensions-dir', extensions]
    });
  } finally {
    for (const client of clients) client.end();
    server.close();
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
