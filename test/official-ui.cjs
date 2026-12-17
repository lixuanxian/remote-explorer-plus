const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');

// Exercise the actual contributed buttons in this test's isolated workbench.
function clickAction(title, folder) {
  const rows = [...document.querySelectorAll('.monaco-list-row')];
  const host = rows.find(row => row.textContent.includes(folder || 'fixture'));
  if (!host) {
    const group = rows.find(row => row.textContent.trim() === 'SSH');
    if (group?.getAttribute('aria-expanded') === 'false') group.querySelector('.monaco-tl-twistie')?.click();
    return { visible: rows.map(r => r.textContent).join('|').slice(0, 200) };
  }
  const actions = [...host.querySelectorAll('.action-label')];
  const titles = actions.map(a => a.getAttribute('aria-label') || a.title);
  const action = actions.find((_, i) => titles[i].includes(title));
  action?.click();
  return { clicked: !!action, titles };
}

exports.workbench = async () => {
  const profile = path.join(path.dirname(process.env.REP_TEST_EVENTS), 'profile');
  const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const page = targets.find(t => t.type === 'page' && t.url.includes('workbench'));
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open');
  let id = 0;
  async function evaluate(fn, ...args) {
    const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
    const response = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
    socket.send(JSON.stringify({ id: ++id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    const [message] = await response;
    const result = JSON.parse(message.data).result.result;
    if (result.subtype === 'error') throw new Error(result.description);
    return result.value;
  }
  return { evaluate, close: () => socket.close() };
};

exports.exercise = async waitFor => {
  await vscode.commands.executeCommand('remoteTargets.focus');
  const { evaluate, close } = await exports.workbench();
  try {
    const folder = !!process.env.REP_FOLDER;
    for (const [title, event] of [
      ['Connect with Terminal', folder ? 'folder-shell' : 'shell'],
      ['Connect with SFTP', folder ? 'folder-stat' : 'sftp'],
      ['Browse Files with SFTP', folder ? 'folder-sftp\nfolder-stat' : 'sftp\nsftp']
    ]) {
      let result;
      for (let i = 0; i < 50; ++i) {
        result = await evaluate(clickAction, title, process.env.REP_FOLDER || '');
        if (result.clicked) break;
        await delay(300);
      }
      assert.ok(result.clicked, JSON.stringify(result));
      assert.ok(result.titles.length >= 5, 'Expected the two original actions alongside the three new ones');
      await waitFor(event);
      console.log(folder ? 'Verified SSH folder action:' : 'Verified SSH host action:', title);
    }
    await delay(600);
  } finally { close(); }
};
