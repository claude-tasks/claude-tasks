// Claude Tasks bridge logic, loaded (and reloaded on change) by extension.js.
// Each VS Code window (Cursor and Windsurf run the same extension) writes which
// terminals it holds to <data>/vscode/windows/<id>.json and carries out the app's
// commands from <data>/vscode/commands/: show a terminal, type into it, interrupt
// or end a Claude session, start a new one. <data> is $CLAUDE_TASKS_HOME, else
// ~/.claude-tasks.
'use strict';
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const HOME = process.env.CLAUDE_TASKS_HOME || path.join(os.homedir(), '.claude-tasks');
const BASE = path.join(HOME, 'vscode');
const WIN_DIR = path.join(BASE, 'windows');
const CMD_DIR = path.join(BASE, 'commands');
// A command waits at most this long: an answer typed later could land on another prompt.
// One dated as far ahead (the clock was set back since the app wrote it) is dropped too.
const MAX_AGE = 5;
// How long the first look at a terminal's shell may take before the commands go on without it.
const PID_WAIT = 1500;
// one id per window: kept across reloads of this file
const windowId = global.__claudeTasksWindowId || (global.__claudeTasksWindowId = `${process.pid}-${Date.now().toString(36)}`);
const regFile = path.join(WIN_DIR, windowId + '.json');
const pids = new Map();      // terminal -> its shell's pid
const asking = new Map();    // terminal -> the pid VS Code has not given yet
let focusedAt = 0;
let busy = false;
const timers = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

// The shell's pid of a terminal. VS Code can take long to answer, or never answer for a
// terminal that is still starting: the first look waits PID_WAIT at most, later looks do
// not wait while that answer is still on its way, so one slow terminal never holds up
// the commands of the others.
async function pidOf(term) {
  if (pids.has(term)) return pids.get(term);
  if (asking.has(term)) return 0;
  const p = Promise.resolve(term.processId).then(
    (pid) => { asking.delete(term); if (pid) pids.set(term, pid); return pid || 0; },
    () => { asking.delete(term); return 0; });
  asking.set(term, p);
  return Promise.race([p, sleep(PID_WAIT).then(() => 0)]);
}

const taskOf = (t) => {
  const env = (t.creationOptions && t.creationOptions.env) || {};
  return env.CLAUDE_TASKS_BRIDGE ? (env.CLAUDE_TASK_ID || '') : null;
};

async function writeRegistry() {
  try {
    fs.mkdirSync(WIN_DIR, { recursive: true });
    const list = vscode.window.terminals.slice();
    const found = await Promise.all(list.map(pidOf));
    const terminals = list.map((t, i) => {
      const task = taskOf(t);
      return task === null ? { pid: found[i], name: t.name } : { pid: found[i], name: t.name, taskId: task };
    });
    const data = {
      windowId, hostPid: process.pid, focusedAt, t: Date.now() / 1000,
      app: (vscode.env && vscode.env.appName) || 'Visual Studio Code',
      folders: (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
      terminals,
    };
    const tmp = regFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, regFile);
  } catch (e) { /* the app copes without this window */ }
}

async function findTerminal(cmd) {
  const list = vscode.window.terminals.slice();
  if (cmd.shellPid) {
    const found = await Promise.all(list.map(pidOf));
    const i = found.indexOf(cmd.shellPid);
    if (i >= 0) return list[i];
  }
  if (cmd.taskId) {
    for (const t of list) if (taskOf(t) === cmd.taskId) return t;
  }
  return null;
}

async function type(term, keys) {
  for (const k of keys) {
    if (typeof k === 'number') await sleep(Math.min(k, 5000));
    else term.sendText(String(k), false);
  }
}

// How Claude starts in a new terminal: the line typed into its shell, and what goes into
// the terminal's environment. The prompt travels in CLAUDE_TASKS_PROMPT, never typed: a Tab
// in it would be taken by the shell's completion, a new line would run the line early, and
// every shell (zsh, bash, fish) reads "$CLAUDE_TASKS_PROMPT" the same way. "--" ends the
// options, so a prompt that starts with "-" is the prompt and not an option. A one-word
// prompt gets a space after it, so it can never be taken for a subcommand ("doctor",
// "update", "purge"...).
function startSpec(cmd) {
  if (cmd.resume) return { line: `claude --resume ${q(cmd.resume)}`, env: {} };
  if (!cmd.prompt) return { line: 'claude', env: {} };
  const p = String(cmd.prompt);
  return { line: 'claude -- "$CLAUDE_TASKS_PROMPT"', env: { CLAUDE_TASKS_PROMPT: /\s/.test(p) ? p : p + ' ' } };
}
const startLine = (cmd) => startSpec(cmd).line;

async function handle(cmd, term) {
  switch (cmd.action) {
    case 'focus':
      term.show(false);
      break;
    case 'send':
      await type(term, Array.isArray(cmd.keys) ? cmd.keys : [String(cmd.text || ''), 250, '\r']);
      break;
    case 'interrupt':
      await type(term, ['\x1b']);
      break;
    case 'kill':
      // stop what it is doing and leave Claude Code; a terminal the app opened
      // for a task closes too, any other keeps its shell
      await type(term, ['\x1b', 700, '/exit', 300, '\r']);
      if (taskOf(term) !== null) { await sleep(2500); term.dispose(); }
      break;
    case 'start': {
      const cwd = cmd.cwd && fs.existsSync(cmd.cwd) ? cmd.cwd : os.homedir();
      const spec = startSpec(cmd);
      const t = vscode.window.createTerminal({
        name: cmd.name || 'Claude', cwd,
        env: Object.assign({}, cmd.env || {}, spec.env, { CLAUDE_TASK_ID: cmd.taskId || '', CLAUDE_TASKS_BRIDGE: '1' }),
      });
      t.show(false);
      t.sendText(spec.line, true);
      setTimeout(writeRegistry, 1500);
      break;
    }
  }
}

// The commands waiting in the folder, oldest first (by "t", the time the app wrote them).
function pending() {
  let names = [];
  try { names = fs.readdirSync(CMD_DIR); } catch (e) { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json') || n.startsWith('.')) continue;
    const file = path.join(CMD_DIR, n);
    let cmd;
    try { cmd = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { continue; }
    if (!cmd || typeof cmd !== 'object') continue;
    out.push({ file, cmd });
  }
  const tOf = (x) => (typeof x.cmd.t === 'number' ? x.cmd.t : -Infinity);
  return out.sort((a, b) => tOf(a) - tOf(b));
}

function drop(file, cmd, why) {
  console.log(`claude-tasks: dropped a "${cmd.action}" command: ${why}`);
  try { fs.unlinkSync(file); } catch (e) { /* another window took it */ }
}

// Why a command is too old (or dated ahead) to run now, or null when it may run. The age
// counts when the command would run: the ones before it may have taken a while.
function tooOld(cmd) {
  if (typeof cmd.t !== 'number' || !isFinite(cmd.t)) return 'it has no time';
  const age = Date.now() / 1000 - cmd.t;
  if (age > MAX_AGE) return `it waited ${age.toFixed(1)} s`;
  if (age < -MAX_AGE) return `it is dated ${(-age).toFixed(1)} s ahead (the clock was set back)`;
  return null;
}

async function poll() {
  if (busy) return;
  busy = true;
  try {
    for (const { file, cmd } of pending()) {
      let why = tooOld(cmd);
      if (why) { drop(file, cmd, why); continue; }
      let term = null;
      if (cmd.action === 'start') {
        if (cmd.target !== windowId) continue;
      } else {
        term = await findTerminal(cmd);
        if (!term) continue;              // another window holds that terminal
      }
      // finding the terminal can take a while (a shell's pid VS Code is slow to give)
      why = tooOld(cmd);
      if (why) { drop(file, cmd, why); continue; }
      try { fs.unlinkSync(file); } catch (e) { continue; }   // someone else took it
      try { await handle(cmd, term); } catch (e) { console.error('claude-tasks', e); }
    }
  } finally {
    busy = false;
  }
}

function activate(context) {
  timers.length = 0;
  try { fs.mkdirSync(CMD_DIR, { recursive: true }); } catch (e) { /* ignore */ }
  focusedAt = vscode.window.state.focused ? Date.now() / 1000 : 0;
  context.subscriptions.push(
    vscode.window.onDidOpenTerminal(() => setTimeout(writeRegistry, 300)),
    vscode.window.onDidCloseTerminal((t) => { pids.delete(t); asking.delete(t); writeRegistry(); }),
    vscode.window.onDidChangeWindowState((s) => { if (s.focused) { focusedAt = Date.now() / 1000; writeRegistry(); } }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => writeRegistry()),
    vscode.commands.registerCommand('claudeTasks.openApp', () => {
      cp.execFile('/usr/bin/open', ['-a', 'Claude Tasks']);
    }),
  );
  timers.push(setInterval(poll, 300), setInterval(writeRegistry, 5000));
  writeRegistry();
}

function deactivate(keepRegistry) {
  for (const t of timers) clearInterval(t);
  timers.length = 0;
  if (!keepRegistry) { try { fs.unlinkSync(regFile); } catch (e) { /* already gone */ } }
}

module.exports = { activate, deactivate, _test: { poll, pidOf, writeRegistry, startLine, startSpec, windowId, regFile } };
