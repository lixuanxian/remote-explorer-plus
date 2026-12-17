const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');
const { workbench } = require('./official-ui.cjs');

async function waitFor(condition, description) {
  for (let i = 0; i < 60; i++) {
    if (await condition()) return;
    await delay(150);
  }
  throw new Error('Timed out waiting for ' + description);
}

// Dispatch the same sequence to the workbench list for external and internal drags.
function drag(source, destination, uris) {
  const rows = [...document.querySelectorAll('.monaco-list-row')];
  const row = name => rows.find(r => r.textContent.includes(name));
  const target = row(destination);
  if (!target || (source && !row(source))) return false;
  const dataTransfer = new DataTransfer();
  const send = (item, type) => {
    const bounds = item.getBoundingClientRect();
    item.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true,
      clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2 }));
  };
  if (source) send(row(source), 'dragstart');
  else dataTransfer.setData('text/uri-list', uris.join('\r\n'));
  send(target, 'dragenter');
  send(target, 'dragover');
  send(target, 'drop');
  if (source) send(row(source), 'dragend');
  return true;
}

exports.exercise = async (explorer, connected, run) => {
  const server = [process.env.SFTP_SERVER, 'D:/msys2/usr/lib/ssh/sftp-server.exe',
    '/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/libexec/sftp-server'].find(p => p && fs.existsSync(p));
  assert.ok(server, 'Set SFTP_SERVER to an OpenSSH sftp-server executable');
  if (process.platform === 'win32') process.env.PATH = path.resolve(path.dirname(server), '../../bin') + ';' + process.env.PATH;
  const base = path.dirname(process.env.REP_TEST_EVENTS);
  const remote = path.join(base, 'remote');
  fs.mkdirSync(remote);
  const { evaluate, close } = await workbench();
  const session = connected.session;
  const original = { ...session };
  // Use a real SFTP subsystem with a disposable working directory for writes.
  const client = await session.client.constructor.connect(server, [], () => {}, remote);
  async function input(command, item, name) {
    const action = run(command, item);
    await waitFor(() => evaluate(value => {
      const input = document.activeElement;
      if (!input.closest('.quick-input-widget') || input.tagName !== 'INPUT') return false;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }, name), command);
    await delay(300);
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await Promise.race([action, delay(5000).then(() => { throw new Error(command + ' timed out'); })]);
  }
  async function confirm(label) {
    await waitFor(() => evaluate(text => {
      const button = [...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(b => b.textContent === text);
      button?.click();
      return !!button;
    }, label), label);
  }
  try {
    session.client = client;
    session.root = await client.realpath('.');
    explorer.refresh();
    await vscode.commands.executeCommand('workbench.action.closePanel');
    await run('hosts.focus');
    await input('newFolder', connected, 'destination');
    await input('newFile', connected, 'notes.txt');
    const file = (await explorer.getChildren(connected)).find(item => item.label === 'notes.txt');
    assert.ok(file);
    await input('rename', file, 'renamed.txt');
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.path.endsWith('/renamed.txt'), 'renamed editor');
    const editor = vscode.window.activeTextEditor;
    await editor.edit(edit => edit.insert(new vscode.Position(0, 0), 'saved'));
    assert.ok(await editor.document.save());
    assert.equal(fs.readFileSync(path.join(remote, 'renamed.txt'), 'utf8'), 'saved');
    console.log('Verified New Folder, New File, Rename and saving the renamed document');

    const local = path.join(base, 'nested');
    fs.mkdirSync(path.join(local, 'empty'), { recursive: true });
    fs.writeFileSync(path.join(local, 'data.txt'), 'upload');
    const extra = path.join(base, 'extra.txt');
    fs.writeFileSync(extra, 'extra');
    await run('hosts.focus');
    await waitFor(() => evaluate(drag, null, 'fixture', [local, extra].map(p => vscode.Uri.file(p).toString())), 'host');
    await confirm('Upload');
    await waitFor(() => fs.existsSync(path.join(remote, 'extra.txt')), 'upload');
    assert.ok(fs.existsSync(path.join(remote, 'nested/empty')));
    console.log('Verified dropping a local file and a folder on the host');
    for (const name of ['nested', 'renamed.txt']) {
      await waitFor(() => evaluate(drag, name, 'destination'), 'drag ' + name);
      await confirm('Move');
      await waitFor(() => fs.existsSync(path.join(remote, 'destination', name)), 'move ' + name);
    }
    assert.equal(fs.readFileSync(path.join(remote, 'destination/nested/data.txt'), 'utf8'), 'upload');
    assert.equal(fs.readFileSync(path.join(remote, 'destination/renamed.txt'), 'utf8'), 'saved');
    const items = await explorer.getChildren(connected);
    const deletion = run('delete', items[0], items);
    await confirm('Delete');
    await deletion;
    assert.deepEqual(fs.readdirSync(remote), []);
    console.log('Verified dragging a remote folder and file, then deleting the selection');
  } catch (error) {
    console.log(await evaluate(() => document.body.innerText.slice(-1500)));
    throw error;
  } finally {
    Object.assign(session, original);
    client.dispose();
    close();
  }
};
