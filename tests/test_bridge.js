// Tests for the VS Code bridge (vscode-ext/bridge.js), with a fake `vscode` module.
// Run: node tests/test_bridge.js
// The data folder is a fresh temporary one (CLAUDE_TASKS_HOME, and HOME too, so nothing
// can reach the real ~/.claude-tasks).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const Module = require('module');

const TMP = fs.mkdtempSync(path.join(process.env.CT_TEST_TMP || os.tmpdir(), 'ct-bridge-'));
process.env.HOME = TMP;
process.env.CLAUDE_TASKS_HOME = path.join(TMP, 'data');
const CMD = path.join(process.env.CLAUDE_TASKS_HOME, 'vscode', 'commands');
const WIN = path.join(process.env.CLAUDE_TASKS_HOME, 'vscode', 'windows');

const created = [];
// pid: a number, 'hang' (VS Code never gives it) or [pid, ms] (it comes after ms)
function term(name, pid, env) {
  const t = {
    name, sent: [], shown: 0, disposed: false, creationOptions: { env: env || {} },
    processId: pid === 'hang' ? new Promise(() => {})
      : Array.isArray(pid) ? new Promise((r) => setTimeout(() => r(pid[0]), pid[1])) : Promise.resolve(pid),
    sendText(x, nl) { t.sent.push(nl ? x + '\n' : x); },
    show() { t.shown++; },
    dispose() { t.disposed = true; },
  };
  return t;
}
const nop = () => ({ dispose() {} });
const vscode = {
  window: {
    terminals: [], state: { focused: true },
    createTerminal(o) { const t = term(o.name, 900 + created.length, o.env); t.creationOptions = o; vscode.window.terminals.push(t); created.push(t); return t; },
    onDidOpenTerminal: nop, onDidCloseTerminal: nop, onDidChangeWindowState: nop,
  },
  workspace: { workspaceFolders: [], onDidChangeWorkspaceFolders: nop },
  commands: { registerCommand: nop },
  env: { appName: 'Cursor' },
};
const load = Module._load;
Module._load = function (req, ...rest) { return req === 'vscode' ? vscode : load.call(this, req, ...rest); };

const logs = [];
const log = console.log;
console.log = (...a) => { logs.push(a.join(' ')); };

const bridge = require(path.join(__dirname, '..', 'vscode-ext', 'bridge.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
function cmd(o) {
  fs.mkdirSync(CMD, { recursive: true });
  // names in no particular order, like the app's UUIDs
  const name = Math.random().toString(16).slice(2) + '-' + (n++) + '.json';
  fs.writeFileSync(path.join(CMD, name), JSON.stringify(o));
}
const left = () => { try { return fs.readdirSync(CMD).filter((x) => x.endsWith('.json')).length; } catch (e) { return 0; } };
async function until(cond, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (cond()) return true;
  return cond();
}

// Types lines into real interactive shells through a pty, the way VS Code's sendText does
// (50-byte chunks, reading the echo meanwhile), and reports what the fake "claude" got.
const DRIVE = `
import json, os, pty, select, sys, time
res = []
for j in json.load(sys.stdin):
    out = j["out"]
    if os.path.exists(out):
        os.remove(out)
    pid, fd = pty.fork()
    if pid == 0:
        os.execve(j["argv"][0], j["argv"], j["env"])
    buf = [b""]
    def drain(t):
        end = time.time() + t
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.02)
            if r:
                try:
                    buf[0] += os.read(fd, 65536)
                except OSError:
                    return
    os.set_blocking(fd, False)
    data, i, end = j["typed"].encode("utf-8"), 0, time.time() + 5
    while i < len(data) and time.time() < end:
        try:
            i += os.write(fd, data[i:i + 50])
        except BlockingIOError:
            pass
        drain(0.01)
    end = time.time() + 5
    while not os.path.exists(out) and time.time() < end:
        drain(0.05)
    drain(0.1)
    try:
        os.kill(pid, 9)
    except OSError:
        pass
    os.waitpid(pid, 0)
    got = None
    if os.path.exists(out):
        with open(out, "rb") as f:
            got = [a.decode("utf-8", "replace") for a in f.read().split(b"\\0")[:-1]]
    res.append({"got": got, "tail": buf[0][-300:].decode("utf-8", "replace")})
json.dump(res, sys.stdout)
`;

let failed = 0;
function check(cond, what, got) {
  log((cond ? '  ok    ' : '  FAIL  ') + what + (cond ? '' : `\n        got: ${got}`));
  if (!cond) failed++;
}

(async () => {
  const ctx = { subscriptions: [] };
  const a = term('zsh', 77);
  vscode.window.terminals.push(a);
  bridge.activate(ctx);
  const now = () => Date.now() / 1000;

  // C2: the commands run in the order the app wrote them, whatever their file names
  const t0 = now();
  const order = [6, 4, 0, 7, 1, 5, 3, 2];
  for (const i of order) cmd({ action: 'send', shellPid: 77, keys: [String(i)], t: t0 - 1 + i * 0.01 });
  await until(() => a.sent.length >= 8, 4000);
  check(a.sent.join('') === '01234567', 'commands run sorted by their time, not by file name', a.sent.join(''));

  // C2: a command older than 5 s is dropped with a log line, never typed
  a.sent.length = 0;
  logs.length = 0;
  cmd({ action: 'send', shellPid: 77, keys: ['1'], t: now() - 8 });
  cmd({ action: 'send', shellPid: 77, keys: ['fresh'], t: now() });
  await until(() => a.sent.length >= 1 && left() === 0, 3000);
  await sleep(400);
  check(a.sent.join('|') === 'fresh', 'a command older than 5 s is not typed', a.sent.join('|'));
  check(left() === 0, 'the old command file is removed', left());
  check(logs.some((l) => /dropped/.test(l)), 'dropping it is logged', JSON.stringify(logs));

  // a terminal whose shell pid never comes does not hold up the others
  const slow = term('starting', 'hang');
  const b = term('zsh', 88);
  vscode.window.terminals.unshift(slow);
  vscode.window.terminals.push(b);
  cmd({ action: 'send', shellPid: 88, keys: ['hello'], t: now() });
  const ran = await until(() => b.sent.length > 0, 4000);
  check(ran, 'a slow terminal does not stall the command loop', JSON.stringify(b.sent));
  cmd({ action: 'send', shellPid: 77, keys: ['again'], t: now() });
  await until(() => a.sent.includes('again'), 3000);
  check(a.sent.includes('again'), 'later commands still run', JSON.stringify(a.sent));

  // the clock was set back: a command dated more than 5 s ahead is dropped, not kept for
  // later (where it would run after newer ones, or into a new shell that reuses the pid)
  a.sent.length = 0;
  logs.length = 0;
  cmd({ action: 'send', shellPid: 77, keys: ['first'], t: now() + 10 });
  cmd({ action: 'send', shellPid: 77, keys: ['second'], t: now() });
  cmd({ action: 'send', shellPid: 4242, keys: ['1'], t: now() + 3600 });
  await until(() => a.sent.length >= 1 && left() === 0, 3000);
  await sleep(400);
  check(a.sent.join('|') === 'second', 'a command dated 10 s ahead is not typed, the next one is', a.sent.join('|'));
  check(left() === 0, 'commands dated ahead are removed at once, also for a terminal no window has', left());
  check(logs.filter((l) => /dropped.*ahead/.test(l)).length === 2, 'dropping them is logged', JSON.stringify(logs));
  const reused = term('new shell, same pid', 4242);
  vscode.window.terminals.push(reused);
  await sleep(700);
  check(reused.sent.length === 0, 'a new shell that gets the pid later receives nothing', JSON.stringify(reused.sent));
  // a clock a little off still runs
  cmd({ action: 'send', shellPid: 77, keys: ['skew'], t: now() + 3 });
  await until(() => a.sent.includes('skew'), 3000);
  check(a.sent.includes('skew'), 'a command dated 3 s ahead still runs', a.sent.join('|'));

  // the age is checked again after finding the terminal, which can take up to 1.5 s: a
  // command 4.2 s old whose terminal VS Code names after 1.4 s is 5.6 s old by then
  bridge.deactivate(true);                 // the test drives poll() itself, nothing else looks first
  await sleep(400);                        // a poll still running ends
  logs.length = 0;
  const late = term('zsh', [66, 1400]);
  vscode.window.terminals.push(late);
  cmd({ action: 'send', shellPid: 66, keys: ['late'], t: now() - 4.2 });
  await bridge._test.poll();
  check(late.sent.length === 0, 'a command that grew too old while its terminal was looked up is not typed', JSON.stringify(late.sent));
  check(left() === 0 && logs.some((l) => /dropped.*waited/.test(l)), 'it is dropped with a log line', JSON.stringify(logs));
  bridge.activate(ctx);

  // bug 27: the prompt goes after "--", so one that starts with "-" is not an option.
  // The prompt itself is never typed: it goes in the terminal's environment, so a Tab in it
  // is not taken by the shell's completion and a new line does not run the line early.
  const win = global.__claudeTasksWindowId;
  const start = async (o) => {
    const k = created.length;
    cmd(Object.assign({ action: 'start', target: win, cwd: TMP, name: 'T', t: now() }, o));
    await until(() => created.length > k, 3000);
    const t = created[k];
    return t ? { line: t.sent.join(''), env: t.creationOptions.env || {} } : { line: '(no terminal)', env: {} };
  };
  const LINE = 'claude -- "$CLAUDE_TASKS_PROMPT"\n';
  let st = await start({ prompt: '- fix the flaky test' });
  check(st.line === LINE && st.env.CLAUDE_TASKS_PROMPT === '- fix the flaky test', 'a prompt starting with "-" comes after --, from the environment', JSON.stringify(st));
  st = await start({ prompt: "it's --help" });
  check(st.line === LINE && st.env.CLAUDE_TASKS_PROMPT === "it's --help", 'quotes reach Claude as they are', JSON.stringify(st));
  st = await start({ prompt: 'doctor' });
  check(st.line === LINE && st.env.CLAUDE_TASKS_PROMPT === 'doctor ', 'a one-word prompt cannot name a subcommand', JSON.stringify(st));
  st = await start({ prompt: 'tab\there\nand a new line' });
  check(st.line === LINE && st.env.CLAUDE_TASKS_PROMPT === 'tab\there\nand a new line', 'a Tab and a new line are never typed', JSON.stringify(st));
  st = await start({ resume: 'abc-123' });
  check(st.line === "claude --resume 'abc-123'\n" && !('CLAUDE_TASKS_PROMPT' in st.env), 'resume is unchanged', JSON.stringify(st));
  st = await start({});
  check(st.line === 'claude\n' && !('CLAUDE_TASKS_PROMPT' in st.env), 'no prompt: plain claude', JSON.stringify(st));
  check(st.env.CLAUDE_TASKS_BRIDGE === '1', 'the terminal is marked as the bridge\'s', JSON.stringify(st.env));

  // The same start in real interactive shells (zsh, and macOS's bash 3.2), typed as VS Code
  // types (chunks of 50 bytes, at once, before the prompt is drawn): a fake "claude" records
  // the arguments it got.
  const SHELLS = [['/bin/zsh', '-f', '-i'], ['/bin/bash', '--noprofile', '--norc', '-i']].filter((a) => fs.existsSync(a[0]));
  const PY = '/usr/bin/python3';
  if (!SHELLS.length || !fs.existsSync(PY)) {
    log('  skip  real shells: no zsh, bash or /usr/bin/python3');
  } else {
    const prompts = ['tab\there', 'line1\nline2', "it's $(whoami) `id` $HOME --help", 'doctor', '-rf',
      'a!b !! !$ ^x^y', 'Привіт 👋 ✓', '%s ~ *.js {a,b} [x] #c ;ls & |cat', 'ends with backslash \\'];
    const SH = path.join(TMP, 'sh');
    fs.mkdirSync(path.join(SH, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(SH, 'home'), { recursive: true });
    fs.writeFileSync(path.join(SH, 'bin', 'claude'), '#!/bin/sh\nfor a in "$@"; do printf "%s\\0" "$a"; done > "$CT_OUT"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(SH, 'drive.py'), DRIVE);
    const jobs = [], want = [];
    for (const p of prompts) {
      const got = await start({ prompt: p });
      // VS Code's sendText(text, true): each new line is Enter, and one more Enter at the end
      const typed = got.line.replace(/\r?\n/g, '\r');
      for (const argv of SHELLS) {
        jobs.push({ argv, typed, out: path.join(SH, 'out'), env: Object.assign({ PATH: path.join(SH, 'bin') + ':/usr/bin:/bin',
          HOME: path.join(SH, 'home'), TERM: 'xterm-256color', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
          BASH_SILENCE_DEPRECATION_WARNING: '1', CT_OUT: path.join(SH, 'out') }, got.env) });
        want.push({ shell: path.basename(argv[0]), p });
      }
    }
    let res = [];
    try {
      res = JSON.parse(cp.execFileSync(PY, ['-I', path.join(SH, 'drive.py')], { input: JSON.stringify(jobs), timeout: 120000 }).toString());
    } catch (e) { check(false, 'the shells ran', String(e)); }
    res.forEach((r, i) => {
      const w = want[i], args = ['--', /\s/.test(w.p) ? w.p : w.p + ' '];
      check(JSON.stringify(r.got) === JSON.stringify(args), `${w.shell}: Claude gets ${JSON.stringify(w.p)} as it is`, JSON.stringify(r.got) + ' screen: ' + JSON.stringify(r.tail));
    });
  }

  // C5: each window entry says which app it is; C6: it is written under CLAUDE_TASKS_HOME
  await sleep(300);
  let reg = null;
  try { reg = JSON.parse(fs.readFileSync(path.join(WIN, fs.readdirSync(WIN).find((f) => f.endsWith('.json'))), 'utf8')); } catch (e) { /* none */ }
  check(reg && reg.app === 'Cursor', 'the window entry carries app = vscode.env.appName', JSON.stringify(reg));
  check(reg && reg.terminals.some((t) => t.pid === 77), 'the window entry lists its terminals', JSON.stringify(reg && reg.terminals));
  check(!fs.existsSync(path.join(TMP, '.claude-tasks')), 'nothing is written outside CLAUDE_TASKS_HOME', fs.readdirSync(TMP).join(','));

  bridge.deactivate(false);
  Module._load = load;
  fs.rmSync(TMP, { recursive: true, force: true });
  log(failed ? `\nFAILED: ${failed}` : '\nALL PASSED');
  process.exit(failed ? 1 : 0);
})();
