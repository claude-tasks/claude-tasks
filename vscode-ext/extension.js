// Claude Tasks bridge loader. The logic lives in bridge.js; the copy in the data
// folder's vscode-ext/ ($CLAUDE_TASKS_HOME, else ~/.claude-tasks) wins over the
// bundled one and is reloaded when it changes, so updates need no VS Code restart.
// VS Code, Cursor and Windsurf all run it the same way.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = process.env.CLAUDE_TASKS_HOME || path.join(os.homedir(), '.claude-tasks');
const LIVE = path.join(HOME, 'vscode-ext', 'bridge.js');
const BUNDLED = path.join(__dirname, 'bridge.js');
let current = null, sub = null, file = null, stamp = 0;

function load() {
  file = fs.existsSync(LIVE) ? LIVE : BUNDLED;
  try { stamp = fs.statSync(file).mtimeMs; } catch (e) { stamp = 0; }
  delete require.cache[require.resolve(file)];
  current = require(file);
  sub = { subscriptions: [] };
  current.activate(sub);
}

function unload(keepRegistry) {
  if (!current) return;
  try { current.deactivate(keepRegistry); } catch (e) { /* ignore */ }
  for (const d of sub.subscriptions) { try { d.dispose(); } catch (e) { /* ignore */ } }
  current = null;
}

let watcher = null;
function activate() {
  try { load(); } catch (e) { console.error('claude-tasks bridge', e); }
  watcher = setInterval(() => {
    let m = 0;
    try { m = fs.statSync(fs.existsSync(LIVE) ? LIVE : BUNDLED).mtimeMs; } catch (e) { return; }
    if (m !== stamp) {
      unload(true);
      try { load(); } catch (e) { console.error('claude-tasks bridge reload', e); }
    }
  }, 2000);
}

function deactivate() {
  clearInterval(watcher);
  unload(false);
}

module.exports = { activate, deactivate };
