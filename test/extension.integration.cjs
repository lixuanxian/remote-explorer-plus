const assert = require('node:assert/strict');
const fs = require('node:fs');
const vscode = require('vscode');
const { setTimeout: delay } = require('node:timers/promises');

async function waitFor(event) {
  for (let i = 0; i < 150; ++i) {
    if (fs.readFileSync(process.env.REP_TEST_EVENTS, 'utf8').includes(event)) return;
    await delay(200);
  }
  throw new Error('No ' + event + ' session reached the local test server.');
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension('kgraph-ai.remote-explorer-plus');
  assert.ok(extension, 'Expected the Marketplace extension ID');
  const { explorer } = await extension.activate();
  const run = (name, ...args) => vscode.commands.executeCommand('remoteExplorerPlus.' + name, ...args);
  const official = process.env.REP_TEST_OFFICIAL === '1';
  assert.equal(explorer.integrated, official);
  if (official) {
    assert.deepEqual(await explorer.getChildren(), []);
    await require('./official-ui.cjs').exercise(waitFor);
  } else {
    await run('hosts.focus');
    await standalone(explorer, run);
  }
  const [connected] = await explorer.getChildren();
  assert.equal(connected.contextValue, 'connected');
  assert.equal(connected.session.root, process.env.REP_FOLDER || '/home');
  const [file] = await explorer.getChildren(connected);
  assert.equal(file.label, 'sample.txt');
  const doc = await vscode.workspace.openTextDocument(file.resourceUri);
  assert.equal(doc.getText(), 'Remote Explorer Plus\n');
  if (process.env.REP_TEST_BROWSER === '1') await require('./browser-ui.cjs').exercise(explorer, connected, run);
  await run('disconnect', connected);
  assert.equal(explorer.files.active.size, 0);
  assert.equal((await explorer.getChildren())[0]?.contextValue, official ? undefined : 'host');
  await delay(500);
  console.log('Verified SFTP tree, document read and disconnect');
  for (const terminal of vscode.window.terminals) terminal.dispose();
};

async function standalone(explorer, run) {
  const [host] = await explorer.getChildren();
  assert.equal(host.host, 'fixture');
  for (const mode of ['terminal', 'sftp']) {
    await run(mode, host);
    await waitFor(mode === 'terminal' ? 'shell' : 'sftp');
    console.log('Verified native ' + mode + ' connection');
  }
  await Promise.race([run('browse', host), delay(30000).then(() => { throw new Error('Browser command timed out'); })]);
}
