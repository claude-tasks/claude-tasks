// Page tests: the board (ui/) in headless Chrome against a fake Mac. The Mac's window is
// mac.html with a fake native bridge that records every post; the iPhone's page is
// index.html as app/remote.swift serves it, talking to a fake /api/poll and /api/msg.
// Run: node tests/test_page.js [part of a test name]
// Needs Google Chrome (CHROME=<path> to use another). Chrome's profile and screenshots
// go to a new folder under CT_TEST_TMP (default: the system's temp folder); nothing
// touches the real app, its data or its port.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const cp = require('child_process');

const UI = path.join(__dirname, '..', 'ui');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!fs.existsSync(CHROME)) { console.log('SKIP: Google Chrome not found'); process.exit(0); }
const TMP = fs.mkdtempSync(path.join(process.env.CT_TEST_TMP || os.tmpdir(), 'ct-page-'));
const ONLY = process.argv[2] || '';
const KEY = 'abcdefghijklmnopqrstuvwxyz0123';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the fake Mac
const srv = { state: null, ver: 1, seq: 0, events: [], mode: { msg: 200, poll: 'ok' }, msgs: [], polls: 0 };
function reset() { Object.assign(srv, { state: null, ver: srv.ver + 1, events: [], mode: { msg: 200, poll: 'ok' }, msgs: [], polls: 0 }); }
function setState(st) { srv.state = JSON.stringify(st); srv.ver++; }
function pushEvent(fn, data) { srv.seq++; srv.events.push({ seq: srv.seq, fn, data }); }
// before the page's scripts: ?nav=uk-UA stands in for the system language
const NAV = "(function(){var q=new URLSearchParams(location.search).get('nav');" +
  "if(q)Object.defineProperty(Navigator.prototype,'language',{get:function(){return q;},configurable:true});})();";
const LIB = `window.__T = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  card: (k) => document.querySelector('.card[data-key="' + (k.includes(':') ? k : 'sess:' + k) + '"]'),
  type(el, text) { el.focus(); el.value = text; el.dispatchEvent(new InputEvent('input', { bubbles: true })); },
  enter(el) { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); },
  posts: (a) => (window.__posts || []).filter((p) => !a || p.action === a),
  toast: () => (document.querySelector('.toast') || {}).textContent || null,
};`;
const MAC = `<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><div id="app"></div>
<script>${NAV}${LIB}window.__posts=[];window.webkit={messageHandlers:{ct:{postMessage:function(m){window.__posts.push(JSON.parse(JSON.stringify(m)));}}}};</script>
<script src="i18n.js"></script><script src="app.js"></script></body></html>`;
function phonePage() {
  // as app/remote.swift serves it: index.html with the phone's viewport and phone.css
  let h = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
  h = h.replace('<meta name="viewport" content="width=device-width">', '');
  return h.replace('</head>', '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">\n' +
    `<link rel="stylesheet" href="phone.css">\n<script>${NAV}${LIB}</script>\n</head>`);
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (code, body) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(body); };
  if (u.pathname === '/api/poll') {
    srv.polls++;
    if (srv.mode.poll === 'hang') return;                  // the Mac never answers
    if (req.headers['x-ct-key'] !== KEY) return json(403, '{}');
    const v = +u.searchParams.get('v'), e = +u.searchParams.get('e');
    let ver = srv.ver, st = v === srv.ver || !srv.state ? 'null' : srv.state;
    if (srv.mode.poll === 'stale' && v !== -1) { ver = v; st = 'null'; }   // the phone keeps its old copy
    const evs = e < 0 ? [] : srv.events.filter((x) => x.seq > e).map((x) => ({ fn: x.fn, data: x.data }));
    return json(200, `{"v":${ver},"e":${srv.seq},"state":${st},"events":${JSON.stringify(evs)}}`);
  }
  if (u.pathname === '/api/msg') {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      if (req.headers['x-ct-key'] !== KEY) return json(403, '{}');
      try { srv.msgs.push(JSON.parse(b)); } catch (_) { /* not JSON */ }
      json(srv.mode.msg, srv.mode.msg === 200 ? '{"ok":true}' : '{"ok":false}');
    });
    return;
  }
  const name = u.pathname.replace(/^\/ui\//, '');
  let body = null;
  if (name === 'mac.html') body = MAC;
  else if (name === 'phone.html') body = phonePage();
  // the page inside the iPhone app: the phone's own bridge records what the page asks of it
  else if (name === 'phonen.html') body = phonePage().replace('</head>', '<script>window.__phone=[];window.webkit={messageHandlers:{ctPhone:' +
    '{postMessage:function(m){window.__phone.push(JSON.parse(JSON.stringify(m)));}}}};</script></head>');
  else if (/^[a-z0-9-]+\.(js|css|png)$/.test(name) && fs.existsSync(path.join(UI, name))) body = fs.readFileSync(path.join(UI, name));
  if (body == null) { res.statusCode = 404; return res.end(); }
  res.setHeader('Content-Type', name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.js') ? 'text/javascript; charset=utf-8'
    : name.endsWith('.css') ? 'text/css' : 'image/png');
  res.end(body);
});

// ------------------------------------------------------------------ Chrome over the DevTools protocol
let cdp, chrome, BASE;
class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0; this.cb = new Map(); this.listeners = [];
    this.ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id) { const c = this.cb.get(d.id); this.cb.delete(d.id); if (d.error) c.rej(new Error(d.error.message)); else c.res(d.result); }
      else for (const l of this.listeners.slice()) l(d);
    };
  }
  open() { return new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; }); }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((res, rej) => this.cb.set(id, { res, rej }));
  }
  wait(method, sessionId, ms = 15000) {
    return new Promise((res, rej) => {
      const off = () => { this.listeners = this.listeners.filter((x) => x !== l); };
      const timer = setTimeout(() => { off(); rej(new Error('timeout waiting for ' + method)); }, ms);
      const l = (d) => { if (d.method === method && d.sessionId === sessionId) { off(); clearTimeout(timer); res(d.params); } };
      this.listeners.push(l);
    });
  }
}
async function startChrome() {
  const prof = path.join(TMP, 'chrome');
  chrome = cp.spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${prof}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--mute-audio', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
  const port = path.join(prof, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(port); i++) await sleep(100);
  const [p, wsPath] = fs.readFileSync(port, 'utf8').trim().split('\n');
  cdp = new CDP(`ws://127.0.0.1:${p}${wsPath}`);
  await cdp.open();
}
async function open(file, { query = '', width = 600, height = 900, mobile = false, scale = 1 } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];
  const l = (d) => {
    if (d.sessionId !== sessionId || d.method !== 'Runtime.exceptionThrown') return;
    const x = d.params.exceptionDetails;
    errors.push((x.exception && x.exception.description) || x.text);
  };
  cdp.listeners.push(l);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile }, sessionId);
  const loaded = cdp.wait('Page.loadEventFired', sessionId);
  await cdp.send('Page.navigate', { url: `${BASE}/ui/${file}${query}` }, sessionId);
  await loaded;
  return {
    errors,
    async run(fn, ...args) {
      const r = await cdp.send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error('in the page: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
      return r.result.value;
    },
    async shot(name, dir = TMP) {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      fs.writeFileSync(path.join(dir, name + '.png'), Buffer.from(data, 'base64'));
    },
    async close() {
      cdp.listeners = cdp.listeners.filter((x) => x !== l);
      if (errors.length) check(false, `${file}: the page threw no errors`, errors.join('\n'));
      await cdp.send('Target.closeTarget', { targetId });
    },
  };
}

// ------------------------------------------------------------------ data
const NOW = () => Date.now() / 1000;
function sess(o) {
  const now = NOW();
  return Object.assign({ alive: true, host: 'vscode', shell_pid: 77, updated: now, status_at: now - 5, created: now - 100 }, o);
}
function board(sessions, o) {
  return Object.assign({ sessions, tasks: { tasks: [], sessions: {} }, settings: { lang: 'en' }, projects: {}, limits: null,
    vscode: { windows: [{ windowId: 'w', hostPid: 1, app: 'Visual Studio Code', folders: [],
      terminals: sessions.filter((s) => s.shell_pid).map((s) => ({ pid: s.shell_pid })) }] } }, o || {});
}
const perm = (o) => sess(Object.assign({ session_id: 'p', status: 'needs_input', shell_pid: 88,
  reason: { k: 'permission', v: 'git push --force', tool: 'Bash', cmd: 'git push --force' } }, o));

// ------------------------------------------------------------------ the tests
let failed = 0, ran = 0;
function check(cond, what, got) {
  console.log((cond ? '  ok    ' : '  FAIL  ') + what + (cond ? '' : `\n        got: ${typeof got === 'string' ? got : JSON.stringify(got)}`));
  if (!cond) failed++;
}
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('bug 9: only the Mac starts a task whose dependencies are done; the phone saves nothing by itself', async () => {
  const now = NOW();
  const st = board([], { tasks: { tasks: [
    { id: 'T0', title: 'build', status: 'done', created: now - 100, finished: now - 1 },
    { id: 'T1', title: 'deploy', status: 'queued', autostart: true, prompt: 'deploy it', deps: ['T0'], created: now - 50 }], sessions: {} } });
  setState(st);
  const phone = await open('phone.html', { query: `?k=${KEY}` });
  const mac = await open('mac.html');
  await mac.run((s) => window.ct.update(s), st);
  await sleep(2500);
  const macStarts = await mac.run(() => __T.posts('start').map((p) => p.task.id));
  check(JSON.stringify(macStarts) === '["T1"]', 'the Mac starts T1 once', macStarts);
  check(!srv.msgs.some((m) => m.action === 'start'), 'the phone starts nothing', srv.msgs);
  check(!srv.msgs.some((m) => m.action === 'saveTasks'), 'the phone does not write tasks.json on its own', srv.msgs.map((m) => m.action));
  check(srv.polls > 0, 'the phone polled the Mac', srv.polls);
  await phone.close(); await mac.close();
});

test('bug 9: a change made on the phone goes onto the Mac\'s current list, not its own older copy', async () => {
  const now = NOW();
  const tasks = (bStatus) => ({ tasks: [
    { id: 'A', title: 'write docs', status: 'queued', created: now - 20 },
    { id: 'B', title: 'run tests', status: bStatus, created: now - 10 }], sessions: { s1: { title: 'old', planOpen: false } } });
  setState(board([], { tasks: tasks('running') }));
  const phone = await open('phone.html', { query: `?k=${KEY}` });
  await sleep(1500);
  // the Mac moves on (B is done) while the phone keeps showing its copy
  srv.mode.poll = 'stale';
  setState(board([], { tasks: Object.assign(tasks('done'), { sessions: { s1: { title: 'old', planOpen: false, replyOpen: true } } }) }));
  await sleep(1200);
  await phone.run(async () => {
    document.querySelector('.card[data-key="task:A"] [data-a=rename]').click();
    const rn = document.querySelector('.card[data-key="task:A"] .rn');
    rn.value = 'write the docs';
    rn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await sleep(1200);
  const saves = srv.msgs.filter((m) => m.action === 'saveTasks');
  const d = saves.length ? saves[saves.length - 1].data : null;
  const byId = (id) => d && d.tasks.find((x) => x.id === id);
  check(saves.length === 1, 'one save', saves.length);
  check(byId('A') && byId('A').title === 'write the docs', 'the rename is saved', d);
  check(byId('B') && byId('B').status === 'done', 'the Mac\'s newer status of B is kept', d);
  check(d && d.sessions.s1 && d.sessions.s1.replyOpen === true, 'the Mac\'s newer card settings are kept', d && d.sessions);
  await phone.close();
});

test('bug 5: after "Other…" or "No, but…" the box sends words, never a menu pick', async () => {
  const mac = await open('mac.html');
  const out = await mac.run(async (st) => {
    window.ct.update(st);
    const run = (sid, btn, text) => {
      __T.card(sid).querySelector(`[data-a=${btn}]`).click();
      const box = __T.card(sid).querySelector('.say');
      const ph = box.placeholder;
      __T.type(box, text); __T.enter(box);
      return ph;
    };
    const ph = [run('q', 'decother', '2'), run('p', 'decnobut', 'ok')];
    return { ph, sent: __T.posts('send').map((p) => [p.sid, p.keys]) };
  }, board([sess({ session_id: 'q', status: 'needs_input', shell_pid: 77, reason: { k: 'question', v: 'retries?',
    qs: [{ q: 'How many retries?', h: 'Retries', multi: false, o: [{ l: '3' }, { l: '5' }] }] } }), perm()]));
  check(out.ph[0] === 'Your own answer…' && out.ph[1] === 'No: what should Claude do instead?', 'the box says what it is for', out.ph);
  check(JSON.stringify(out.sent[0]) === JSON.stringify(['q', ['3', 400, '2', 300, '\r']]), '"2" after Other… is typed as the answer', out.sent[0]);
  check(JSON.stringify(out.sent[1]) === JSON.stringify(['p', ['\x1b', 700, 'ok', 250, '\r']]), '"ok" after No, but… is an instruction, not Yes', out.sent[1]);
  await mac.close();
});

test('bug 4 (C1): an answer carries the prompt\'s status_at; the stale event warns and leaves decision mode', async () => {
  const mac = await open('mac.html');
  const p = perm();
  const out = await mac.run(async (st, at) => {
    window.ct.update(st);
    __T.card('p').querySelector('[data-a=decyes]').click();
    const yes = __T.posts('send')[0];
    const sentShown = __T.card('p').querySelector('.dechost').textContent.trim();
    window.ct.event({ type: 'stale', sid: 'p', mid: yes.mid });
    const toast = __T.toast();
    const buttonsBack = !!__T.card('p').querySelector('[data-a=decyes]');
    // "No, but…", words typed, Enter: the words go with at; the Mac drops them as stale
    __T.card('p').querySelector('[data-a=decnobut]').click();
    const box = __T.card('p').querySelector('.say');
    __T.type(box, 'use the staging branch'); __T.enter(box);
    const text = __T.posts('send')[1];
    const boxAfterSend = box.value;
    window.ct.event({ type: 'stale', sid: 'p', mid: text.mid });
    return { yes, at, sentShown, toast, buttonsBack, text, boxAfterSend, boxAfterStale: box.value, ph: box.placeholder,
      noBut: __T.posts('send').length };
  }, board([p]), p.status_at);
  check(out.yes && JSON.stringify(out.yes.keys) === '["1"]' && out.yes.at === out.at, 'Yes sends at = the status_at the card showed', out.yes);
  check(out.sentShown === 'Answer sent: Yes', 'the card says the answer was sent', out.sentShown);
  check(out.toast === 'The prompt changed, check the card', 'the stale event shows the toast', out.toast);
  check(out.buttonsBack, 'the buttons are back after the stale event', out);
  check(out.text && out.text.at === out.at && out.text.keys[0] === '\x1b', 'typed words to a prompt carry at too', out.text);
  check(out.boxAfterSend === '' && out.boxAfterStale === 'use the staging branch', 'a stale event puts the words back in the box', out);
  check(out.ph === 'Or write what to do instead…', 'and the card left "No, but…" mode', out.ph);
  // ordinary messages carry no at
  const plain = await mac.run(async (st) => {
    window.__posts.length = 0;
    window.ct.update(st);
    const box = __T.card('d').querySelector('.say');
    __T.type(box, 'also update the readme'); __T.enter(box);
    return __T.posts('send')[0];
  }, board([sess({ session_id: 'd', status: 'done', shell_pid: 99 })]));
  check(plain && !('at' in plain) && plain.keys[0] === 'also update the readme', 'an ordinary message has no at', plain);
  // the phone sends at as well
  setState(board([p]));
  const phone = await open('phone.html', { query: `?k=${KEY}` });
  await sleep(1500);
  await phone.run(() => __T.card('p').querySelector('[data-a=decyes]').click());
  await sleep(800);
  const m = srv.msgs.find((x) => x.action === 'send');
  check(m && m.at === p.status_at, 'the phone\'s answer carries at', m);
  pushEvent('event', { type: 'stale', sid: 'p', mid: m && m.mid });
  await sleep(1600);
  check(await phone.run(() => __T.toast()) === 'The prompt changed, check the card', 'the phone gets the stale event', await phone.run(() => __T.toast()));
  await phone.close(); await mac.close();
});

test('C1: an option picked, several answers submitted and a yes/no reply (its buttons shown) carry at as well', async () => {
  const mac = await open('mac.html');
  const one = sess({ session_id: 'q1', status: 'needs_input', shell_pid: 77, reason: { k: 'question', v: 'db?',
    qs: [{ q: 'Which database?', h: 'Database', multi: false, o: [{ l: 'Postgres' }, { l: 'SQLite' }] }] } });
  const two = sess({ session_id: 'q2', status: 'needs_input', shell_pid: 88, status_at: NOW() - 7, reason: { k: 'question', v: 'both?',
    qs: [{ q: 'Which database?', h: 'Database', multi: false, o: [{ l: 'Postgres' }, { l: 'SQLite' }] },
      { q: 'Which checks?', h: 'Checks', multi: true, o: [{ l: 'lint' }, { l: 'tests' }] }] } });
  const yn = sess({ session_id: 'r1', status: 'needs_input', shell_pid: 99, status_at: NOW() - 9, reason: { k: 'reply', v: 'Shall I push?' } });
  const out = await mac.run(async (st) => {
    window.ct.update(st);
    __T.card('q1').querySelector('[data-a=decopt][data-o="2"]').click();
    const c2 = () => __T.card('q2');
    c2().querySelector('[data-a=decopt][data-q="0"][data-o="1"]').click();
    c2().querySelector('[data-a=decopt][data-q="1"][data-o="1"]').click();
    c2().querySelector('[data-a=decopt][data-q="1"][data-o="2"]').click();
    c2().querySelector('[data-a=decsubmit]').click();
    __T.card('r1').querySelector('[data-a=decsay]').click();
    return __T.posts('send').map((p) => ({ sid: p.sid, keys: p.keys, at: p.at }));
  }, board([one, two, yn]));
  const by = (sid) => out.find((x) => x.sid === sid) || {};
  check(JSON.stringify(by('q1').keys) === '["2"]' && by('q1').at === one.status_at, 'a single choice sends its number and at', by('q1'));
  check(by('q2').at === two.status_at && Array.isArray(by('q2').keys) && by('q2').keys.length > 1, 'several answers go together with at', by('q2'));
  check(by('r1').at === yn.status_at && by('r1').keys && by('r1').keys[0] === 'Yes', 'a yes/no reply carries at', by('r1'));
  await mac.close();
});

test('a draft written for one prompt is not sent to the next one', async () => {
  const mac = await open('mac.html');
  const now = NOW();
  const A = perm({ status_at: now - 20 });
  const B = perm({ status_at: now - 2, reason: { k: 'permission', v: 'rm -rf build', tool: 'Bash', cmd: 'rm -rf build' } });
  const out = await mac.run(async (a, b) => {
    window.ct.update(a);
    const box = __T.card('p').querySelector('.say');
    __T.type(box, 'use the staging db instead');
    window.ct.update(b);                         // a new prompt arrives while the words are typed
    __T.enter(box);
    const first = { sends: __T.posts('send').length, box: box.value, toast: __T.toast() };
    __T.enter(box);                              // now the user has seen it
    return { first, second: __T.posts('send')[0] || null, at: b.sessions[0].status_at };
  }, board([A]), board([B]));
  check(out.first.sends === 0, 'Enter does not send the old draft to the new prompt', out.first);
  check(out.first.box === 'use the staging db instead', 'the words stay in the box', out.first.box);
  check(out.first.toast === 'The prompt changed, check the card', 'and the card says the prompt changed', out.first.toast);
  check(out.second && out.second.at === out.at && out.second.keys[2] === 'use the staging db instead', 'a second Enter sends them to the prompt shown', out.second);
  // a draft begun while the session worked does not answer the prompt that came after
  const w = await mac.run(async (a, b) => {
    window.__posts.length = 0;
    window.ct.update(a);
    const box = __T.card('w').querySelector('.say');
    __T.type(box, 'ok');
    window.ct.update(b);
    __T.enter(box);
    return { sends: __T.posts('send').length, box: box.value };
  }, board([sess({ session_id: 'w', status: 'working', status_at: now - 30, turn_start: now - 30 })]),
  board([sess({ session_id: 'w', status: 'needs_input', status_at: now - 1, reason: { k: 'permission', v: 'deploy', tool: 'Bash', cmd: 'deploy' } })]));
  check(w.sends === 0 && w.box === 'ok', '"ok" typed while it worked does not approve the prompt that came', w);
  await mac.close();
});

test('C8 (review 1): an answered prompt shows "Answer sent" and no buttons, and the box writes plain text', async () => {
  const mac = await open('mac.html');
  const p = perm();
  const out = await mac.run(async (st) => {
    window.ct.update(st);
    __T.card('p').querySelector('[data-a=decyes]').click();
    window.ct.update(st);                       // the next second: the tool runs, status_at unchanged
    const box = __T.card('p').querySelector('.say');
    const view = { buttons: __T.card('p').querySelectorAll('.dechost button').length,
      dec: __T.card('p').querySelector('.dechost').textContent.trim(), ph: box.placeholder };
    for (const w of ['then commit it', 'ok', '2']) { __T.type(box, w); __T.enter(box); }
    return { view, sends: __T.posts('send').map((x) => ({ keys: x.keys, at: 'at' in x })) };
  }, board([p]));
  check(out.view.buttons === 0 && out.view.dec === 'Answer sent: Yes', 'after Yes: no buttons, the note says the answer was sent', out.view);
  check(out.view.ph === 'Write to Claude…', 'the box asks for a message again', out.view.ph);
  const plain = (w) => JSON.stringify({ keys: [w, 250, '\r'], at: false });
  check(JSON.stringify(out.sends[1]) === plain('then commit it'), 'words after Yes go as they are: no Esc that would stop the tool', out.sends[1]);
  check(JSON.stringify(out.sends[2]) === plain('ok') && JSON.stringify(out.sends[3]) === plain('2'), '"ok" and "2" are words now, not a menu key', out.sends.slice(2));

  // answered elsewhere (the Mac's answered_at, C8c): this window and the phone show it too
  const now = NOW();
  const ans = perm({ session_id: 'a', status_at: now - 4 });
  ans.answered_at = ans.status_at + 0.0004;    // as the Mac wrote it back
  const other = await mac.run(async (st, lst) => {
    window.__posts.length = 0;
    window.ct.update(st);
    const c = __T.card('a'), box = c.querySelector('.say');
    const r = { buttons: c.querySelectorAll('.dechost button').length, dec: c.querySelector('.dechost').textContent.trim(), ph: box.placeholder };
    __T.type(box, 'ok'); __T.enter(box);
    r.send = __T.posts('send')[0];
    window.ct.update(lst);
    r.uk = __T.card('a').querySelector('.dechost').textContent.trim();
    return r;
  }, board([ans]), board([ans], { settings: { lang: 'uk' } }));
  check(other.buttons === 0 && other.dec === 'Answer sent' && other.ph === 'Write to Claude…', 'answered_at = status_at: no buttons, "Answer sent", the usual box', other);
  check(other.send && JSON.stringify(other.send.keys) === '["ok",250,"\\r"]' && !('at' in other.send), 'and "ok" there is a message, not Yes', other.send);
  check(other.uk === 'Відповідь надіслано', 'in Ukrainian: "Відповідь надіслано"', other.uk);
  // the next prompt (status_at moves on) brings its buttons
  const next = await mac.run(async (st) => {
    window.ct.update(st);
    return __T.card('a').querySelectorAll('.dechost [data-a=decyes]').length;
  }, board([perm({ session_id: 'a', status_at: now - 1, answered_at: ans.answered_at })]));
  check(next === 1, 'a new prompt shows its buttons again', next);

  // words begun as an answer to a prompt another device answered since are not sent at once
  const drift = await mac.run(async (open, answered) => {
    window.__posts.length = 0;
    window.ct.update(open);
    __T.card('e').querySelector('[data-a=decnobut]').click();
    const box = __T.card('e').querySelector('.say');
    __T.type(box, 'use pnpm');
    window.ct.update(answered);                // the phone pressed Yes meanwhile
    __T.enter(box);
    const first = { sends: __T.posts('send').length, box: box.value, toast: __T.toast() };
    __T.enter(box);
    return { first, second: __T.posts('send')[0] || null };
  }, board([perm({ session_id: 'e', status_at: now - 6 })]), board([perm({ session_id: 'e', status_at: now - 6, answered_at: now - 6 })]));
  check(drift.first.sends === 0 && drift.first.box === 'use pnpm' && drift.first.toast === 'The prompt changed, check the card',
    'a "No, but…" draft is held when the prompt was answered elsewhere', drift.first);
  check(drift.second && JSON.stringify(drift.second.keys) === '["use pnpm",250,"\\r"]' && !('at' in drift.second), 'the next Enter sends it as a message', drift.second);
  await mac.close();

  setState(board([ans]));
  const phone = await open('phone.html', { query: `?k=${KEY}` });
  await sleep(1500);
  const ph = await phone.run(() => {
    const c = __T.card('a'), box = c.querySelector('.say');
    const r = { buttons: c.querySelectorAll('.dechost button').length, dec: c.querySelector('.dechost').textContent.trim() };
    __T.type(box, 'так'); __T.enter(box);
    return r;
  });
  await sleep(800);
  const pm = srv.msgs.find((x) => x.action === 'send');
  check(ph.buttons === 0 && ph.dec === 'Answer sent', 'the phone shows the answer too, no live buttons', ph);
  check(pm && JSON.stringify(pm.keys) === '["так",250,"\\r"]' && !('at' in pm), 'and "так" from the phone is a message', pm);
  await phone.close();
});

test('C9 (review 2): every typing action carries a mid, and a stale event puts back exactly the words it dropped', async () => {
  const mac = await open('mac.html');
  const now = NOW();
  const all = await mac.run(async (st) => {
    window.ct.update(st);
    const box = (k) => __T.card(k).querySelector('.say');
    __T.type(box('d'), 'also update the readme'); __T.enter(box('d'));
    __T.card('p').querySelector('[data-a=decyes]').click();
    __T.card('r').querySelector('[data-a=decsay]').click();
    __T.card('i').querySelector('[data-a=go]').click();
    __T.card('w').querySelector('[data-a=pause]').click();
    __T.card('d').querySelector('[data-a=rename]').click();
    const rn = __T.card('d').querySelector('.rn');
    rn.value = 'v2 release';
    rn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return window.__posts.filter((p) => ['send', 'interrupt'].includes(p.action)).map((p) => ({ sid: p.sid, k: p.keys && p.keys[0], mid: p.mid }));
  }, board([sess({ session_id: 'd', status: 'done', shell_pid: 71, turn_start: now - 30, turn_end: now - 3 }), perm(),
    sess({ session_id: 'r', status: 'needs_input', shell_pid: 72, reason: { k: 'reply', v: 'Shall I push?' } }),
    sess({ session_id: 'i', status: 'done', shell_pid: 73, turn_start: now - 50, turn_end: now - 5 }),
    sess({ session_id: 'w', status: 'working', shell_pid: 74, turn_start: now - 9 })]));
  const what = all.map((x) => `${x.sid}:${x.k}`).join(' ');
  check(what === 'd:also update the readme p:1 r:Yes i:continue w:undefined d:/rename v2 release', 'send, a button, a reply, continue, pause and rename all went', what);
  check(all.every((x) => typeof x.mid === 'string' && /^[A-Za-z0-9_-]{4,16}$/.test(x.mid)) && new Set(all.map((x) => x.mid)).size === all.length,
    'each carries its own short mid', all.map((x) => x.mid));

  // review P2: an answer sent, then a message the Mac drops: that message comes back, not the answer
  const A = perm({ session_id: 'q', shell_pid: 81, status_at: now - 20 });
  const W = sess({ session_id: 'q', status: 'working', shell_pid: 81, status_at: now - 3, turn_start: now - 3 });
  const p2 = await mac.run(async (a, w) => {
    window.__posts.length = 0;
    window.ct.update(a);
    __T.card('q').querySelector('[data-a=decnobut]').click();
    const box = __T.card('q').querySelector('.say');
    __T.type(box, 'use pnpm instead'); __T.enter(box);
    window.ct.update(w);
    __T.type(box, 'also run lint'); __T.enter(box);
    const [first, second] = __T.posts('send');
    window.ct.event({ type: 'stale', sid: 'q', mid: second.mid });
    const r = { box: box.value, toast: __T.toast() };
    // the older one's stale event, late: its own words, before what is in the box now
    box.value = 'new words';
    window.ct.event({ type: 'stale', sid: 'q', mid: first.mid });
    r.late = box.value;
    // the same event again, and one with an id the page never made: nothing happens
    box.value = '';
    document.querySelector('.toast') && document.querySelector('.toast').remove();
    window.ct.event({ type: 'stale', sid: 'q', mid: first.mid });
    window.ct.event({ type: 'stale', sid: 'q', mid: 'mnotmine1' });
    r.again = { box: box.value, toast: __T.toast() };
    return r;
  }, board([A]), board([W]));
  check(p2.box === 'also run lint' && p2.toast === 'The prompt changed, check the card', 'the dropped message is back in the box, with the toast', p2);
  check(p2.late === 'use pnpm instead new words', 'a late event puts back its own words, keeping what was typed since', p2.late);
  check(p2.again.box === '' && p2.again.toast === null, 'an id used up or unknown changes nothing', p2.again);

  // review P2b: a fresh page, a plain message the Mac drops: the words come back
  const p2b = await mac.run(async (w) => {
    window.__posts.length = 0;
    const s2 = JSON.parse(JSON.stringify(w)); s2.sessions[0].session_id = 'f';
    window.ct.update(s2);
    const box = __T.card('f').querySelector('.say');
    __T.type(box, 'also run lint'); __T.enter(box);
    const sent = box.value;
    window.ct.event({ type: 'stale', sid: 'f', mid: __T.posts('send')[0].mid });
    return { sent, box: box.value, toast: __T.toast(), note: __T.card('f').querySelector('.note').textContent };
  }, board([W]));
  check(p2b.sent === '' && p2b.box === 'also run lint' && p2b.toast === 'The prompt changed, check the card', 'a dropped message is never lost silently', p2b);
  check(p2b.note === '', 'and the card does not say it was sent', p2b.note);
  await mac.close();
});

test('C9 (review 3): a button\'s word never comes back into the box, so one Enter cannot approve the next prompt', async () => {
  const mac = await open('mac.html');
  const now = NOW();
  const R = sess({ session_id: 'p', status: 'needs_input', shell_pid: 88, status_at: now - 9, reason: { k: 'reply', v: 'Shall I push?' } });
  const P = perm({ status_at: now - 1 });
  const out = await mac.run(async (r, p) => {
    window.ct.update(r);
    __T.card('p').querySelector('[data-a=decsay]').click();
    window.ct.event({ type: 'stale', sid: 'p', mid: __T.posts('send')[0].mid });
    const box = __T.card('p').querySelector('.say');
    const res = { restored: box.value, toast: __T.toast() };
    window.ct.update(p);                        // a permission prompt comes next
    __T.enter(box);
    res.afterEnter = __T.posts('send').map((x) => x.keys);
    const yes = __T.card('p').querySelector('[data-a=decyes]');
    res.yesShown = !!yes;
    if (yes) { yes.click(); window.ct.event({ type: 'stale', sid: 'p', mid: __T.posts('send').slice(-1)[0].mid }); }
    res.afterYes = box.value;
    return res;
  }, board([R]), board([P]));
  check(out.restored === '' && out.toast === 'The prompt changed, check the card', 'a dropped "Yes" reply leaves the box empty and says why', out);
  check(out.afterEnter.length === 1, 'so Enter approves nothing', out.afterEnter);
  check(out.yesShown && out.afterYes === '', 'a dropped Yes button puts nothing back either', out);
  await mac.close();
});

test('review 4: phone voice clears the box and says "Sent by voice" only once the Mac took the words', async () => {
  const now = NOW();
  setState(board([sess({ session_id: 'v', status: 'done', turn_start: now - 60, turn_end: now - 5, shell_pid: 77 })]));
  srv.mode.msg = 500;
  const phone = await open('phonen.html', { query: `?k=${KEY}`, width: 390, height: 844, mobile: true });
  await sleep(1500);
  const speak = (words) => phone.run((w) => {
    const mic = __T.card('v').querySelector('[data-a=mic]');
    mic.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }));
    window.ct.voice({ phase: 'listening', text: w });
    mic.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
    window.ct.voice({ phase: 'done', text: w });
  }, words);
  const look = () => phone.run(() => ({ box: __T.card('v').querySelector('.say').value, note: __T.card('v').querySelector('.note').textContent, toast: __T.toast() }));
  await speak('run the tests');
  await sleep(1200);
  const failedSend = await look();
  check(srv.msgs.some((m) => m.action === 'send' && m.keys[0] === 'run the tests' && m.mid), 'the words went to the Mac, with a mid', srv.msgs);
  check(failedSend.box === 'run the tests' && failedSend.note !== 'Sent by voice' && failedSend.toast === 'The Mac did not accept that',
    'the Mac refused: the words stay in the box, no "Sent by voice"', failedSend);
  srv.mode.msg = 200;
  await phone.run(() => { __T.card('v').querySelector('.say').value = ''; });
  await speak('run the tests again');
  await sleep(1200);
  const ok = await look();
  check(ok.box === '' && ok.note === 'Sent by voice', 'the Mac took them: the box clears and says so', ok);
  await phone.close();
});

test('C10 (review 8): a message prompt has buttons only when it is a permission; a form is answered in the terminal', async () => {
  const msg = (sid, pid, sub) => sess({ session_id: sid, status: 'needs_input', shell_pid: pid,
    reason: Object.assign({ k: 'message', v: sub === 'elicitation' ? 'The GitHub server asks for a repository' : 'Claude needs your permission to use Bash' }, sub ? { sub } : {}) });
  const st = board([msg('mp', 71, 'permission'), msg('me', 72, 'elicitation'), msg('mx', 73)]);
  const run = async (s) => {
    const mac = await open('mac.html');
    const r = await mac.run(async (b) => {
      window.ct.update(b);
      const v = (k) => {
        const c = __T.card(k);
        return { buttons: [...c.querySelectorAll('.dechost button')].map((x) => x.dataset.a), dec: c.querySelector('.dechost').textContent.trim(),
          open: (c.querySelector('[data-a=review]') || {}).textContent || null };
      };
      const res = { mp: v('mp'), me: v('me'), mx: v('mx') };
      const box = __T.card('me').querySelector('.say');
      __T.type(box, 'yes'); __T.enter(box);
      res.typed = { sends: __T.posts('send').length, box: box.value, toast: __T.toast() };
      return res;
    }, s);
    await mac.close();
    return r;
  };
  const en = await run(st);
  check(JSON.stringify(en.mp.buttons) === '["decyes","decno","decnobut"]', 'sub "permission": Yes / No / No, and…', en.mp.buttons);
  check(en.me.buttons.length === 0 && /Answer in this session's terminal/.test(en.me.dec) && en.me.open && en.me.open.trim() === 'Review',
    'sub "elicitation": no buttons, "answer in the terminal", and the Open button', en.me);
  check(en.mx.buttons.length === 0 && /Answer in this session's terminal/.test(en.mx.dec), 'a message that does not say which: no buttons either', en.mx);
  check(en.typed.sends === 0 && en.typed.box === 'yes' && en.typed.toast === "Answer in this session's terminal", 'words typed for a form are not sent to it', en.typed);
  const uk = await run(Object.assign({}, st, { settings: { lang: 'uk' } }));
  check(uk.me.buttons.length === 0 && /Відповідайте в терміналі цієї сесії/.test(uk.me.dec) && uk.me.open.trim() === 'Відкрити', 'and in Ukrainian', uk.me);
});

test('review 9: one multiple-choice question is submitted with the right arrow, then Enter (keys unchanged)', async () => {
  const mac = await open('mac.html');
  const q = sess({ session_id: 'm', status: 'needs_input', shell_pid: 77, reason: { k: 'question', v: 'checks?',
    qs: [{ q: 'Which checks?', h: 'Checks', multi: true, o: [{ l: 'lint' }, { l: 'tests' }, { l: 'types' }] }] } });
  const out = await mac.run(async (st) => {
    window.ct.update(st);
    __T.card('m').querySelector('[data-a=decopt][data-o="3"]').click();
    __T.card('m').querySelector('[data-a=decopt][data-o="1"]').click();
    __T.card('m').querySelector('[data-a=decsubmit]').click();
    return __T.posts('send')[0];
  }, board([q]));
  check(out && JSON.stringify(out.keys) === JSON.stringify(['1', 150, '3', 150, '\x1b[C', 400, '\r']) && out.at === q.status_at,
    'picks, right arrow to the submit tab, Enter', out);
  await mac.close();
});

test('bug 10: a double click on ▶ or Retry sends once', async () => {
  const mac = await open('mac.html');
  const now = NOW();
  const out = await mac.run(async (st) => {
    window.ct.update(st);
    const dbl = (sel) => { for (let i = 1; i <= 2; i++) { const b = document.querySelector(sel); if (b && !b.disabled) b.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: i })); } };
    dbl('.card[data-key="sess:closed1"] [data-a=go]');
    dbl('.card[data-key="sess:err1"] [data-a=retry]');
    dbl('.card[data-key="sess:idle1"] [data-a=go]');
    dbl('.card[data-key="task:T9"] [data-a=go]');
    return window.__posts.filter((p) => ['start', 'send'].includes(p.action))
      .map((p) => (p.action === 'start' ? 'start ' + (p.task.resume || p.task.id) : 'send ' + p.sid + ' ' + p.keys[0]));
  }, board([sess({ session_id: 'closed1', status: 'ended', ended: now - 30, prompt: 'old work', cwd: '/tmp', alive: false }),
    sess({ session_id: 'err1', status: 'error', reason: { k: 'error', v: 'overloaded' }, shell_pid: 88 }),
    sess({ session_id: 'idle1', status: 'done', turn_start: now - 50, turn_end: now - 5, shell_pid: 99 })],
  { settings: { lang: 'en', showClosed: true }, tasks: { tasks: [{ id: 'T9', title: 'new task', status: 'queued', prompt: 'do it', created: now - 5 }], sessions: {} } }));
  check(JSON.stringify(out) === JSON.stringify(['start closed1', 'send err1 continue', 'send idle1 continue', 'start T9']), 'each action once', out);
  await mac.close();
});

test('bug 18: a send the Mac refuses keeps the text and the buttons on the phone', async () => {
  const now = NOW();
  setState(board([perm({ session_id: 'p1', shell_pid: 77 }), sess({ session_id: 'p2', status: 'done', turn_start: now - 60, turn_end: now - 5, created: now - 200 })]));
  srv.mode.msg = 500;
  const phone = await open('phone.html', { query: `?k=${KEY}` });
  await sleep(1500);
  await phone.run(() => {
    __T.card('p1').querySelector('[data-a=decyes]').click();
    const box = __T.card('p2').querySelector('.say');
    __T.type(box, 'also cover the error path'); __T.enter(box);
  });
  await sleep(1500);
  const out = await phone.run(() => ({ yes: !!__T.card('p1').querySelector('[data-a=decyes]'), dec: __T.card('p1').querySelector('.dechost').textContent.trim(),
    box: __T.card('p2').querySelector('.say').value, note: __T.card('p2').querySelector('.note').textContent, toast: __T.toast() }));
  check(srv.msgs.filter((m) => m.action === 'send').length === 2, 'both reached the Mac (which refused them)', srv.msgs);
  check(out.yes && !/sent/i.test(out.dec), 'the Yes button stays, no "Sent"', out);
  check(out.box === 'also cover the error path' && !/Sent/.test(out.note), 'the text stays in the box, no "Sent"', out);
  check(out.toast === 'The Mac did not accept that', 'the phone says the Mac refused', out.toast);
  srv.mode.msg = 200;
  await phone.run(() => { const box = __T.card('p2').querySelector('.say'); __T.enter(box); });
  await sleep(800);
  check(await phone.run(() => __T.card('p2').querySelector('.say').value) === '', 'sent again when the Mac takes it: the box clears', '');
  await phone.close();
});

test('bug 19: cards moving around keep the focus, the typed words and a half-done rename', async () => {
  const mac = await open('mac.html');
  const now = NOW();
  const mk = (aStatus) => board([
    sess({ session_id: 'A', status: aStatus, prompt: 'refactor api', created: now - 10, turn_start: now - 30, ended: aStatus === 'ended' ? now - 1 : undefined, shell_pid: 88 }),
    sess({ session_id: 'B', status: 'idle', prompt: 'write docs', created: now - 100 }),
    sess({ session_id: 'C', status: 'idle', prompt: 'tests', created: now - 200, shell_pid: 99 })], { settings: { lang: 'en', showClosed: true } });
  const out = await mac.run(async (w, e) => {
    const order = () => [...document.querySelectorAll('.card')].map((x) => x.dataset.key.slice(5)).join('');
    window.ct.update(w);
    const o1 = order();
    const box = __T.card('B').querySelector('.say');
    __T.type(box, 'half a sentence');
    window.ct.update(e);                       // A ends: its card drops below B
    const o2 = order();
    const kept = document.activeElement === box && box.value === 'half a sentence';
    window.ct.update(w);
    const o3 = order();
    const kept2 = document.activeElement === box;
    __T.card('B').querySelector('[data-a=rename]').click();
    const rn = __T.card('B').querySelector('.rn');
    rn.value = 'Docs for v';
    window.ct.update(e);
    await __T.sleep(200);
    return { o1, o2, o3, kept, kept2, rnOpen: !!document.querySelector('.rn'), rnFocus: document.activeElement === document.querySelector('.rn'),
      sends: __T.posts('send').map((p) => p.keys[0]) };
  }, mk('working'), mk('ended'));
  check(out.o1 === 'ABC' && out.o2 === 'BCA' && out.o3 === 'ABC', 'the cards did move', out);
  check(out.kept && out.kept2, 'the box keeps the focus and the words', out);
  check(out.rnOpen && out.rnFocus, 'the rename stays open and focused', out);
  check(out.sends.length === 0, 'nothing is sent to the terminal', out.sends);
  await mac.close();
});

test('bug 20: the phone gives up on a poll after 5 s and says the Mac is away', async () => {
  setState(board([sess({ session_id: 'h1', status: 'working', turn_start: NOW() - 5, prompt: 'first state' })]));
  const phone = await open('phone.html', { query: `?k=${KEY}` });
  await sleep(1500);
  srv.mode.poll = 'hang';
  const p0 = srv.polls;
  await sleep(7500);
  const off = await phone.run(() => (document.querySelector('.offbar') || {}).textContent || null);
  check(off === 'No connection to the Mac. Is it awake and on the same Wi-Fi?', 'the offline bar shows', off);
  check(srv.polls - p0 >= 2, 'and it keeps trying', srv.polls - p0);
  srv.mode.poll = 'ok';
  await sleep(6500);
  check(await phone.run(() => !document.querySelector('.offbar')), 'back when the Mac answers', '');
  await phone.close();
});

test('bug 7: nothing dropped on the board can open in its place', async () => {
  const mac = await open('mac.html');
  const out = await mac.run(async (st) => {
    window.ct.update(st);
    const fire = (el, type) => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'photo.png', { type: 'image/png' }));
      dt.setData('text/uri-list', 'https://example.com/');
      const e = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const card = __T.card('d');
    return [fire(card, 'dragover'), fire(card, 'drop'), fire(document.body, 'dragover'), fire(document.body, 'drop'),
      fire(card.querySelector('.say'), 'drop')];
  }, board([sess({ session_id: 'd', status: 'done' })]));
  check(out.every(Boolean), 'dragover and drop are stopped on cards, the page and the text box', out);
  await mac.close();
});

test('bug 33: the QR code is only ever a data: image', async () => {
  const mac = await open('mac.html');
  const out = await mac.run(async (st) => {
    window.ct.update(st);
    document.querySelector('[data-a=settings]').click();
    window.ct.remote({ enabled: true, url: 'http://mac.local:8787/?k=x', qr: 'data:image/png;base64,AAAA" onerror="window.__x=1' });
    await __T.sleep(50);
    const bad = { imgs: document.querySelectorAll('.remotebox img').length, x: window.__x || null };
    window.ct.remote({ enabled: true, url: 'http://mac.local:8787/?k=x', qr: 'data:image/png;base64,iVBORw0KGgo=' });
    return { bad, good: (document.querySelector('.remotebox img') || {}).getAttribute ? document.querySelector('.remotebox img').getAttribute('src') : null };
  }, board([], { settings: { lang: 'en', remote: true } }));
  check(out.bad.imgs === 0 && out.bad.x === null, 'an image source that is not a plain data: image is not used', out.bad);
  check(out.good === 'data:image/png;base64,iVBORw0KGgo=', 'a data: image is shown', out.good);
  await mac.close();
});

test('switching the language elsewhere keeps what is typed in every box', async () => {
  const mac = await open('mac.html');
  const out = await mac.run(async (en, uk) => {
    window.ct.update(en);
    const a = __T.card('a').querySelector('.say'), b = __T.card('b').querySelector('.say');
    __T.type(a, 'first draft'); __T.type(b, 'second draft');
    window.ct.update(uk);                  // the phone switched to Ukrainian
    const chip = document.querySelector('.chip.c-run').textContent;
    const tip = __T.card('b').querySelector('[data-a=send]').title;
    return { a: __T.card('a').querySelector('.say').value, b: __T.card('b').querySelector('.say').value,
      focus: document.activeElement === __T.card('b').querySelector('.say'), chip, tip, lang: document.documentElement.lang };
  }, board([sess({ session_id: 'a', status: 'done' }), sess({ session_id: 'b', status: 'done', shell_pid: 88 })]),
  board([sess({ session_id: 'a', status: 'done' }), sess({ session_id: 'b', status: 'done', shell_pid: 88 })], { settings: { lang: 'uk' } }));
  check(out.a === 'first draft' && out.b === 'second draft' && out.focus, 'the drafts and the focus stay', out);
  check(/В роботі/.test(out.chip) && out.tip === 'Надіслати в сесію' && out.lang === 'uk', 'and the board is in Ukrainian', out);
  await mac.close();
});

test('language: "auto" (and no choice) follows the system; the EN/UA button still switches', async () => {
  const st = (lang) => board([sess({ session_id: 'a', status: 'done' })], { settings: lang ? { lang } : {} });
  for (const [nav, lang, want] of [['uk-UA', undefined, 'uk'], ['en-US', undefined, 'en'], ['uk', 'auto', 'uk'], ['de-DE', 'auto', 'en'], ['uk-UA', 'en', 'en'], ['en-US', 'uk', 'uk']]) {
    const mac = await open('mac.html', { query: `?nav=${nav}` });
    const got = await mac.run((s) => { window.ct.update(s); return document.documentElement.lang; }, st(lang));
    check(got === want, `system ${nav}, setting ${lang}: ${want}`, got);
    await mac.close();
  }
  const mac = await open('mac.html', { query: '?nav=uk-UA' });
  const out = await mac.run(async (s) => {
    window.ct.update(s);
    document.querySelector('[data-a=lang]').click();
    const after = document.documentElement.lang;
    document.querySelector('[data-a=settings]').click();
    const seg = [...document.querySelectorAll('[data-lang]')].map((b) => b.dataset.lang + (b.classList.contains('on') ? '*' : ''));
    document.querySelector('[data-lang=auto]').click();
    return { after, seg, saves: __T.posts('saveSettings').map((p) => p.data.lang), now: document.documentElement.lang };
  }, st());
  check(out.after === 'en' && out.saves[0] === 'en', 'the UA button switches to English and saves "en"', out);
  check(JSON.stringify(out.seg) === '["auto","uk","en*"]', 'Settings offer Auto, Українська, English', out.seg);
  check(out.saves[1] === 'auto' && out.now === 'uk', 'Auto saves "auto" and follows the system again', out);
  await mac.close();
});

test('C3: Projects and features in Settings, and the features hide their buttons', async () => {
  const config = { projectRoots: ['~/Work'], vault: '~/Notes', features: { wrapup: true, mail: false }, other: 1 };
  const mac = await open('mac.html');
  const out = await mac.run(async (s) => {
    window.ct.update(s);
    const shown = { mail: !!document.querySelector('[data-a=mail]'), wrap: !!document.querySelector('.wrapbtn') };
    document.querySelector('[data-a=hmenu]').click();
    shown.menuMail = [...document.querySelectorAll('.menu .mi')].some((m) => /Check mail/.test(m.textContent));
    document.body.click();
    document.querySelector('[data-a=settings]').click();
    const o = document.querySelector('.overlay');
    const sec = o.querySelector('.cfg');
    const before = { title: sec && sec.querySelector('h3').textContent, roots: [...o.querySelectorAll('.root')].map((i) => i.value), vault: o.querySelector('.vault').value };
    o.querySelector('[data-d=rootadd]').click();
    const r = o.querySelectorAll('.root')[1];
    r.value = '~/Clients'; r.dispatchEvent(new Event('change', { bubbles: true }));
    o.querySelector('.vault').value = ''; o.querySelector('.vault').dispatchEvent(new Event('change', { bubbles: true }));
    o.querySelector('[data-c=mail]').click();
    o.querySelector('[data-c=wrapup]').click();
    const saves = __T.posts('saveConfig').map((p) => p.config);
    return { shown, before, saves, after: { mail: !!document.querySelector('[data-a=mail]'), wrap: !!document.querySelector('.wrapbtn') } };
  }, board([], { config }));
  check(!out.shown.mail && !out.shown.menuMail && out.shown.wrap, 'mail off: no mail tab or menu item; wrapup on: its button', out.shown);
  check(out.before.title === 'Projects and features' && JSON.stringify(out.before.roots) === '["~/Work"]' && out.before.vault === '~/Notes', 'the section shows state.config', out.before);
  const last = out.saves[out.saves.length - 1] || {};
  check(out.saves.length === 4, 'each change is saved', out.saves.length);
  check(JSON.stringify(last.projectRoots) === '["~/Work","~/Clients"]' && last.vault === null, 'folders and an empty vault (null)', last);
  check(last.features && last.features.mail === true && last.features.wrapup === false && last.other === 1, 'the switches, other keys kept', last);
  check(out.after.mail && !out.after.wrap, 'the board follows at once', out.after);
  // the phone shows no such section and cannot send saveConfig
  setState(board([], { config }));
  const phone = await open('phone.html', { query: `?k=${KEY}` });
  await sleep(1500);
  const ph = await phone.run(() => { document.querySelector('[data-a=settings]').click(); return { cfg: !!document.querySelector('.cfg'), setup: !!document.querySelector('.setupbox') }; });
  check(!ph.cfg && !ph.setup, 'not on the phone', ph);
  await phone.close(); await mac.close();
});

test('C4: the setup card, its install button, the result, and uninstall in Settings', async () => {
  const items = [{ id: 'hooks', ok: false, detail: 'not in ~/.claude/settings.json' }, { id: 'statusline', ok: true, detail: '' },
    { id: 'bridge-vscode', ok: true, detail: 'installed' }, { id: 'bridge-cursor', ok: false, detail: 'Cursor not found' }];
  const setup = { ok: false, needed: true, items };
  const mac = await open('mac.html');
  const out = await mac.run(async (s) => {
    window.ct.update(s);
    const card = document.querySelector('#list > :first-child');
    const view = { first: card && card.className, items: [...card.querySelectorAll('.stitems li')].map((li) => li.className + ':' + li.querySelector('.nm').textContent) };
    card.querySelector('[data-a=setupinstall]').click();
    view.busy = document.querySelector('.setupcard [data-a=setupinstall]').disabled;
    window.ct.event({ type: 'setup', result: { ok: true, items: [{ id: 'hooks', ok: true, detail: 'added' }] } });
    view.toast = __T.toast();
    view.after = [...document.querySelectorAll('.setupcard .stitems li')].map((li) => li.className);
    document.querySelector('[data-a=settings]').click();
    const un = document.querySelector('.setupbox [data-d=setupuninstall]');
    un.click();
    view.ask = document.querySelector('.setupbox [data-d=setupuninstall]').textContent;
    document.querySelector('.setupbox [data-d=setupuninstall]').click();
    view.posts = __T.posts('setup').map((p) => p.op);
    return view;
  }, board([], { setup }));
  check(out.first === 'setupcard', 'the setup card is first on the board', out.first);
  check(JSON.stringify(out.items) === JSON.stringify(['no:Claude Code hooks', 'ok:Status line', 'ok:VS Code bridge', 'no:Cursor bridge']), 'each item with ok or not', out.items);
  check(out.busy, 'the button waits while it runs', out.busy);
  check(out.toast === 'Setup finished' && JSON.stringify(out.after) === '["ok"]', 'the result shows as a toast and in the card', out);
  check(out.ask === 'Remove? Click again', 'uninstall asks once more', out.ask);
  check(JSON.stringify(out.posts) === '["install","uninstall"]', 'setup {op: install}, then {op: uninstall}', out.posts);
  setState(board([], { setup }));
  const phone = await open('phone.html', { query: `?k=${KEY}` });
  await sleep(1500);
  check(await phone.run(() => !document.querySelector('.setupcard')), 'never on the phone', '');
  await phone.close(); await mac.close();
});

test('C5: the host app is named right (Cursor, Windsurf, tmux)', async () => {
  const mac = await open('mac.html');
  const out = await mac.run(async (s1, s2, s3) => {
    const send = (s, sid) => {
      window.ct.update(s);
      const c = __T.card(sid);
      c.querySelector('[data-a=menu]').click();
      document.body.click();
      // the card cannot type: the toast names the app
      document.querySelector('.toast') && document.querySelector('.toast').remove();
      const box = c.querySelector('.say');
      return { disabled: box.disabled, toast: (window.ct && null) };
    };
    const out = {};
    window.ct.update(s1);
    out.cursorWritable = !__T.card('c').querySelector('.say').disabled;
    window.ct.update(s2);
    __T.card('w').querySelector('[data-a=go]').disabled = false;
    __T.card('w').querySelector('[data-a=go]').click();
    out.windsurf = __T.toast();
    window.ct.update(s3);
    out.tmuxWritable = !__T.card('t').querySelector('.say').disabled;
    const box = __T.card('t').querySelector('.say');
    __T.type(box, 'hello'); __T.enter(box);
    out.tmuxSend = __T.posts('send').map((p) => p.sid);
    return out;
  }, board([sess({ session_id: 'c', host: 'cursor', status: 'done' })], { vscode: { windows: [{ windowId: 'w', hostPid: 1, app: 'Cursor', folders: [], terminals: [{ pid: 77 }] }] } }),
  board([sess({ session_id: 'w', host: 'windsurf', status: 'done', shell_pid: 55 })], { vscode: { windows: [{ windowId: 'w', hostPid: 1, app: 'Visual Studio Code', folders: [], terminals: [] }] } }),
  board([sess({ session_id: 't', host: 'tmux', tmux_pane: '%3', tmux_socket: '/tmp/tmux-501/default', status: 'done', shell_pid: 66 })], { vscode: { windows: [] } }));
  check(out.cursorWritable, 'a session in a Cursor window is reachable', out);
  check(out.windsurf === 'The Windsurf bridge is not running: reload Windsurf once.', 'a Windsurf session without its window names Windsurf', out.windsurf);
  check(out.tmuxWritable && JSON.stringify(out.tmuxSend) === '["t"]', 'a tmux pane can be written to', out);
  await mac.close();
});

test('the work log opens from the header with its title, mode switch and list class, on the Mac and the phone', async () => {
  for (const [file, opts] of [['mac.html', {}], ['phone.html', { width: 390, height: 844, mobile: true }]]) {
    const pg = await open(file, Object.assign({ query: '?demo=1' }, opts));
    const out = await pg.run(async () => {
      await __T.sleep(300);
      document.querySelector('[data-a=timeline]').click();
      await __T.sleep(100);
      const head = document.querySelector('#panelhead');
      const r = { title: head && head.textContent, seg: document.querySelectorAll('#panelhead .tlseg button').length,
        tl: document.querySelector('#list').classList.contains('tl') };
      document.querySelector('[data-a=tlmode][data-m=answers]').click();
      await __T.sleep(50);
      r.after = !!document.querySelector('#panelhead [data-m=answers].on') && document.querySelector('#list').classList.contains('tl');
      document.querySelector('[data-a=back]').click();
      await __T.sleep(50);
      r.back = !!document.querySelector('#chips') && !document.querySelector('#list').classList.contains('tl');
      return r;
    });
    check(/Work log|Хід роботи/.test(out.title || '') && out.seg === 2 && out.tl, `${file}: the panel head has the title and both modes`, out);
    check(out.after && out.back, `${file}: switching the mode stays in the log, back returns to the board`, out);
    await pg.close();
  }
});

// ------------------------------------------------------------------ archive
const ARCH = () => {
  const now = NOW();
  return { total: 3, items: [
    { sid: 'a1', at: now - 60, title: 'Landing page copy', project: 'Site', prompt: 'Rewrite the hero', last: 'The **new** hero is in place.',
      created: now - 900, ended: now - 120, resumable: true, transcript: '/x/a1.jsonl' },
    { sid: 'a2', at: now - 90000, title: 'Fix the build', prompt: 'The deploy fails', last: 'Lint passes now.', created: now - 99000, alive: true, resumable: true },
    { sid: 'a3', at: now - 400000, title: 'Research: voice models', prompt: 'Compare dictation engines', last: 'Whisper wins on long text.',
      created: now - 420000, ended: now - 410000, resumable: false },
  ] };
};

test('archive: a finished card goes from its menu, a running one cannot; closed chats go together from the header menu', async () => {
  const now = NOW();
  const ss = [sess({ session_id: 'd', status: 'done', turn_start: now - 90, turn_end: now - 10, prompt: 'Write the report', last_message: 'Report written' }),
    sess({ session_id: 'r', status: 'working', turn_start: now - 30, prompt: 'Refactor' }),
    sess({ session_id: 'c', status: 'ended', alive: false, ended: now - 60, prompt: 'Old chat', last_message: 'Bye' }),
    sess({ session_id: 'e', status: 'ended', alive: false, ended: now - 60 })];
  const mac = await open('mac.html');
  const out = await mac.run(async (b) => {
    window.ct.update(b);
    await __T.sleep(50);
    const item = (label) => [...document.querySelectorAll('.menu .mi')].find((m) => m.textContent.includes(label));
    __T.card('r').querySelector('[data-a=menu]').click();
    await __T.sleep(30);
    const runningHas = !!item('Move to archive');
    document.body.click();
    __T.card('d').querySelector('[data-a=menu]').click();
    await __T.sleep(30);
    item('Move to archive').click();
    await __T.sleep(30);
    const r = { runningHas, posts: __T.posts('archive'), gone: !__T.card('d'), toast: __T.toast() };
    // the Mac's next board names it archived: it stays off the board
    b.archived = { d: Date.now() / 1000 };
    window.ct.update(b);
    await __T.sleep(30);
    r.stillGone = !__T.card('d');
    document.querySelector('[data-a=hmenu]').click();
    await __T.sleep(30);
    const bulk = item('Archive closed chats');
    r.bulk = bulk && bulk.textContent;
    bulk.click();
    await __T.sleep(30);
    r.posts2 = __T.posts('archive').map((p) => p.sid);
    return r;
  }, board(ss));
  check(!out.runningHas, 'a card Claude works in has no "Move to archive"', out);
  check(out.posts.length === 1 && out.posts[0].sid === 'd' && out.posts[0].card.title === 'Write the report', 'the archive action carries the sid and the title', out.posts);
  check(out.gone && out.stillGone && out.toast === 'Moved to the archive', 'the card leaves the board at once and stays away', out);
  check(/\(1\)/.test(out.bulk || '') && out.posts2.join() === 'd,c', 'the header menu archives the closed chat with something in it, not the empty one', out);
  await mac.close();
});

test('archive: the header button opens it; it lists by day, searches, restores, returns, deletes in two presses, opens the work log', async () => {
  const mac = await open('mac.html', { width: 600, height: 900 });
  const out = await mac.run(async (b, A) => {
    window.ct.update(b);
    await __T.sleep(30);
    document.querySelector('[data-a=archive]').click();
    await __T.sleep(30);
    const r = { asked: __T.posts('archiveList').length, title: document.querySelector('#panelhead').textContent,
      cls: document.querySelector('#list').classList.contains('arcl'), loading: document.querySelector('.arcbody').textContent };
    window.ct.archive(A);
    await __T.sleep(30);
    r.n = document.querySelectorAll('.arc').length;
    r.days = [...document.querySelectorAll('.arc-day')].map((d) => d.textContent);
    r.md = document.querySelector('.arc-last').textContent;
    r.gone = document.querySelector('.arc[data-sid=a3] [data-a=arres]').disabled;
    r.back = !!document.querySelector('.arc[data-sid=a2] [data-a=arback]');
    __T.type(document.querySelector('.arsearch'), 'whisper');
    await __T.sleep(30);
    r.found = [...document.querySelectorAll('.arc')].map((e) => e.dataset.sid);
    __T.type(document.querySelector('.arsearch'), '');
    await __T.sleep(30);
    document.querySelector('.arc[data-sid=a1] [data-a=arres]').click();
    await __T.sleep(30);
    r.resume = __T.posts('archiveResume');
    r.afterResume = [...document.querySelectorAll('.arc')].map((e) => e.dataset.sid);
    document.querySelector('.arc[data-sid=a2] [data-a=arback]').click();
    await __T.sleep(30);
    r.unarch = __T.posts('unarchive');
    window.ct.archive(A);
    await __T.sleep(30);
    document.querySelector('.arc[data-sid=a3] [data-a=ardel]').click();
    await __T.sleep(30);
    r.sure = document.querySelector('.arc[data-sid=a3] [data-a=ardel]').textContent;
    r.del1 = __T.posts('archiveDelete').length;
    document.querySelector('.arc[data-sid=a3] [data-a=ardel]').click();
    await __T.sleep(30);
    r.del2 = __T.posts('archiveDelete');
    document.querySelector('.arc[data-sid=a1] [data-a=arlog]').click();
    await __T.sleep(60);
    r.log = { title: document.querySelector('#panelhead').textContent, opt: document.querySelector('.tlsel').selectedOptions[0].textContent,
      asked: __T.posts('timeline').some((p) => p.sid === 'a1') };
    document.querySelector('[data-a=back]').click();
    await __T.sleep(30);
    r.backTo = document.querySelector('#list').dataset.view;
    document.querySelector('[data-a=archive]').click();
    await __T.sleep(30);
    r.toggled = document.querySelector('#list').dataset.view;
    return r;
  }, board([]), ARCH());
  check(out.asked === 1 && /Archive/.test(out.title) && out.cls && /Loading/.test(out.loading), 'the view asks the Mac for the list and shows its title', out);
  check(out.n === 3 && out.days[0] === 'Today' && out.days.length === 3, 'three chats under their days', out);
  check(out.md === 'The new hero is in place.', 'markdown marks are left out of the answer', out.md);
  check(out.gone && out.back, 'a chat without its transcript cannot be restored; an open one goes back to the board', out);
  check(out.found.join() === 'a3', 'the search finds words in the answer', out.found);
  check(out.resume.length === 1 && out.resume[0].sid === 'a1' && out.resume[0].list === true && !out.afterResume.includes('a1'),
    'Restore asks the Mac to resume the chat and the entry leaves the list', out);
  check(out.unarch.length === 1 && out.unarch[0].sid === 'a2', '"To the board" takes it out of the archive', out.unarch);
  check(out.del1 === 0 && /Delete for good/.test(out.sure) && out.del2.length === 1 && out.del2[0].sid === 'a3', 'Delete asks once, then deletes', out);
  check(/Work log/.test(out.log.title) && out.log.opt.includes('Landing page copy') && out.log.asked, 'the work log opens the archived chat', out.log);
  check(out.backTo === 'archive' && out.toggled === 'list', 'back from that log returns to the archive; the header button closes it', out);
  await mac.close();
});

test('archive: the Mac window draws the list in both languages, nothing wider than the window', async () => {
  for (const lang of ['en', 'uk']) {
    const mac = await open('mac.html', { width: 600, height: 900 });
    const out = await mac.run(async (b, A) => {
      window.ct.update(b);
      await __T.sleep(30);
      document.querySelector('[data-a=archive]').click();
      window.ct.archive(A);
      await __T.sleep(50);
      const W = window.innerWidth;
      return { n: document.querySelectorAll('.arc').length, bad: [...document.querySelectorAll('.head, .arc, .arc-btns, .abtn, .arctop')]
        .filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.right > W + 0.5 || r.left < -0.5); }).map((el) => el.className) };
    }, board([], { settings: { lang } }), ARCH());
    await mac.shot(`mac-600-archive-${lang}`);
    check(out.n === 3 && out.bad.length === 0, `600 px window (${lang}): the archive fits`, out);
    await mac.close();
  }
});

test('iPhone app: a buzz and a line when Claude waits, the screen kept on, text size, quick actions', async () => {
  reset();
  const now = NOW();
  const st = (w) => board([sess({ session_id: 'w', status: w, title: 'Deploy', reason: w === 'needs_input' ? { k: 'permission', v: 'Bash' } : null }),
    sess({ session_id: 'l', status: 'working', title: 'Long job', turn_start: now - 300 })], { settings: { lang: 'uk' } });
  setState(st('working'));
  const phone = await open('phonen.html', { query: `?k=${KEY}`, width: 390, height: 844, mobile: true });
  await sleep(1500);
  const sent = () => phone.run(() => window.__phone.map((m) => m));
  let p = await sent();
  check(!p.some((m) => m.action === 'haptic'), 'opening the board does not buzz for what was already there', p);
  check(p.some((m) => m.action === 'phoneSettings' && m.awake === false && m.zoom === 1), 'the phone gets its settings: screen may lock, normal size', p);
  setState(st('needs_input'));
  await sleep(1500);
  p = await sent();
  const toast1 = await phone.run(() => __T.toast());
  check(p.filter((m) => m.action === 'haptic').map((m) => m.kind).join() === 'wait', 'a session that starts waiting buzzes once', p);
  check(/Чекає на вас · Deploy/.test(toast1 || ''), 'and says which one at the bottom', toast1);
  // a long job finishing buzzes "done"; a short one does not
  const done = board([sess({ session_id: 'w', status: 'needs_input', title: 'Deploy', reason: { k: 'permission', v: 'Bash' } }),
    sess({ session_id: 'l', status: 'done', title: 'Long job', turn_start: now - 300, turn_end: now - 1 })], { settings: { lang: 'uk' } });
  setState(done);
  await sleep(1500);
  p = await sent();
  check(p.filter((m) => m.action === 'haptic').map((m) => m.kind).join() === 'wait,done', 'a task of five minutes finishing buzzes too', p);
  // Settings: the phone's own rows, and their effect
  const rows = await phone.run(async () => {
    document.querySelector('[data-a=settings], .foot [data-a=settings]').click();
    await __T.sleep(100);
    const o = document.querySelector('.overlay');
    const W = window.innerWidth;
    const r = { keys: [...o.querySelectorAll('.sw[data-k]')].map((x) => x.dataset.k), size: o.querySelectorAll('[data-sk=phoneScale]').length,
      alertsOn: o.querySelector('.sw[data-k=phoneAlerts]').classList.contains('on'),
      cut: [...o.querySelectorAll('.setrow, .setrow > *, .seg button')].filter((el) => { const b = el.getBoundingClientRect(); return b.width && b.right > W + 0.5; }).length };
    return r;
  });
  await phone.shot('phone-390-native-settings');
  await phone.run(async () => {
    const o = document.querySelector('.overlay');
    o.querySelector('.sw[data-k=phoneAwake]').click();
    o.querySelector('[data-sk=phoneScale][data-scale="1.15"]').click();
    o.querySelector('.sw[data-k=phoneAlerts]').click();
    await __T.sleep(100);
    o.querySelector('[data-d=close]').click();
  });
  await sleep(1200);
  p = await sent();
  const last = p.filter((m) => m.action === 'phoneSettings').pop();
  check(['phoneAlerts', 'phoneAwake', 'showClosed', 'autoArchive'].every((k) => rows.keys.includes(k)) && rows.size === 3 && rows.alertsOn,
    'Settings on the iPhone: signal (on), screen on, closed sessions, auto-archive, text size', rows);
  check(rows.cut === 0, 'and they fit 390 px', rows);
  check(last && last.awake === true && last.zoom === 1.15, 'turning them on reaches the phone at once', last);
  const saved = srv.msgs.filter((m) => m.action === 'saveSettings').pop();
  check(saved && saved.data.phoneAwake === true && saved.data.phoneScale === 1.15 && saved.data.phoneAlerts === false,
    'and is kept on the Mac with the other settings', saved && saved.data);
  setState(board([sess({ session_id: 'w', status: 'error', title: 'Deploy' })], { settings: Object.assign({ lang: 'uk' }, saved.data) }));
  await sleep(1500);
  p = await sent();
  check(p.filter((m) => m.action === 'haptic').length === 2, 'with the signal off, an error does not buzz', p.filter((m) => m.action === 'haptic'));
  // a quick action from the icon
  const view = await phone.run(async () => { window.ct.go('archive'); await __T.sleep(100); return document.querySelector('#panelhead') && document.querySelector('#panelhead').textContent; });
  check(/Архів/.test(view || ''), 'the icon\'s "Archive" opens the archive', view);
  await phone.close();
  // the Home Screen web app: a line, no buzz, no iPhone-only rows
  reset();
  setState(st('working'));
  const web = await open('phone.html', { query: `?k=${KEY}`, width: 390, height: 844, mobile: true });
  await sleep(1500);
  setState(st('needs_input'));
  await sleep(1500);
  const w = await web.run(async () => {
    const t = __T.toast();
    document.querySelector('[data-a=settings], .foot [data-a=settings]').click();
    await __T.sleep(100);
    const keys = [...document.querySelectorAll('.overlay .sw[data-k]')].map((x) => x.dataset.k);
    return { t, keys, size: document.querySelectorAll('.overlay [data-sk=phoneScale]').length };
  });
  check(/Чекає на вас/.test(w.t || '') && w.keys.includes('phoneAlerts') && !w.keys.includes('phoneAwake') && w.size === 0,
    'the web app: the line at the bottom, and only the rows it can use', w);
  await web.close();
});

test('archive on the phone: the header fits six buttons, the list comes as an event, Restore goes to the Mac', async () => {
  reset();
  setState(board([], { settings: { lang: 'uk' } }));
  const phone = await open('phone.html', { query: `?k=${KEY}`, width: 390, height: 844, mobile: true });
  await sleep(1300);
  await phone.run(async () => { document.querySelector('[data-a=archive]').click(); await __T.sleep(50); });
  await sleep(300);
  const asked = srv.msgs.filter((m) => m.action === 'archiveList').length;
  pushEvent('archive', ARCH());
  await sleep(1500);
  const out = await phone.run(async () => {
    const W = window.innerWidth;
    const bad = [...document.querySelectorAll('.head, .head > *, .arc, .arc-btns, .arctop')].filter((el) => {
      const r = el.getBoundingClientRect(); return r.width && (r.right > W + 0.5 || r.left < -0.5);
    }).map((el) => el.className);
    const brand = document.querySelector('.brand');
    const r = { n: document.querySelectorAll('.arc').length, bad, brandCut: brand.scrollWidth > brand.clientWidth + 1,
      title: document.querySelector('#panelhead').textContent, btn: document.querySelector('.arc[data-sid=a1] [data-a=arres]').textContent };
    document.querySelector('.arc[data-sid=a1] [data-a=arres]').click();
    await __T.sleep(50);
    return r;
  });
  await phone.shot('phone-390-archive');
  await sleep(300);
  check(asked === 1, 'the phone asks the Mac for the list', srv.msgs.map((m) => m.action));
  check(out.n === 3 && out.bad.length === 0 && !out.brandCut, 'the list and the header fit 390 px', out);
  check(/Архів/.test(out.title) && /Відновити/.test(out.btn), 'in Ukrainian', out);
  check(srv.msgs.some((m) => m.action === 'archiveResume' && m.sid === 'a1'), 'Restore reaches the Mac', srv.msgs.map((m) => m.action));
  await phone.close();
});

test('Settings: three tabs, interface size, always on top off by default, About with questions and answers', async () => {
  for (const lang of ['uk', 'en']) {
    const mac = await open('mac.html', { width: 600, height: 1000 });
    const out = await mac.run(async (b) => {
      window.ct.update(b);
      document.querySelector('[data-a=settings]').click();
      await __T.sleep(30);
      const tabs = [...document.querySelectorAll('.settabs [data-tab]')].map((x) => x.dataset.tab);
      const shown = () => [...document.querySelectorAll('.setpane')].filter((x) => getComputedStyle(x).display !== 'none').map((x) => x.dataset.pane);
      const r = { tabs, first: shown(), onTop: document.querySelector('.sw[data-k=onTop]').classList.contains('on'),
        autoArch: (document.querySelector('.sw[data-k=autoArchive]') || { classList: { contains: () => null } }).classList.contains('on'),
        scaleOn: (document.querySelector('[data-scale].on') || {}).dataset };
      r.scaleOn = r.scaleOn && r.scaleOn.scale;
      document.querySelector('[data-scale="0.8"]').click();
      r.saved = __T.posts('saveSettings').map((p) => p.data.scale);
      document.querySelector('[data-tab=conn]').click();
      r.conn = shown();
      r.cfg = document.querySelector('.sw[data-k=remote]').getBoundingClientRect().width > 0;
      document.querySelector('[data-tab=about]').click();
      r.about = shown();
      r.faq = document.querySelectorAll('.faq details').length;
      r.feats = document.querySelectorAll('.abf').length;
      document.querySelector('.faq summary').click();
      r.open = document.querySelector('.faq details').open;
      r.stillOpen = !!document.querySelector('.overlay');
      return r;
    }, board([], { settings: { lang } }));
    await mac.shot(`mac-600-about-${lang}`);
    await mac.run(async () => { document.querySelector('[data-tab=gen]').click(); });
    await mac.shot(`mac-600-general-${lang}`);
    // a language switch reopens Settings on the same tab
    out.reopened = await mac.run(async (other) => {
      document.querySelector(`[data-lang=${other}]`).click();
      await __T.sleep(30);
      return [...document.querySelectorAll('.setpane')].filter((x) => getComputedStyle(x).display !== 'none').map((x) => x.dataset.pane);
    }, lang === 'uk' ? 'en' : 'uk');
    check(out.tabs.join() === 'gen,conn,about' && out.first.join() === 'gen', `${lang}: three tabs, General first`, out);
    check(!out.onTop && out.scaleOn === '0.7', `${lang}: always on top is off and the size is Standard by default`, out);
    check(out.autoArch === true, `${lang}: closed chats are archived by themselves unless turned off`, out.autoArch);
    check(out.saved.includes(0.8), `${lang}: Larger saves scale 0.8`, out.saved);
    check(out.conn.join() === 'conn' && out.cfg && out.about.join() === 'about', `${lang}: each tab shows only its own part`, out);
    check(out.faq === 14 && out.feats === 6 && out.open && out.stillOpen, `${lang}: About has six features and 14 questions that open in place`, out);
    check(out.reopened.join() === 'gen', `${lang}: the language switch keeps the tab`, out.reopened);
    await mac.close();
  }
  reset();
  setState(board([], { settings: { lang: 'uk' } }));
  const phone = await open('phone.html', { query: `?k=${KEY}`, width: 390, height: 844, mobile: true });
  await sleep(1300);
  const ph = await phone.run(async () => {
    document.querySelector('[data-a=settings]').click();
    await __T.sleep(30);
    const tabs = [...document.querySelectorAll('.settabs [data-tab]')].map((x) => x.dataset.tab);
    document.querySelector('[data-tab=about]').click();
    const W = window.innerWidth;
    const bad = [...document.querySelectorAll('.dialog, .abhero, .abf, .faq details, .settabs')].filter((el) => {
      const r = el.getBoundingClientRect(); return r.width && (r.right > W + 0.5 || r.left < -0.5);
    }).map((el) => el.className);
    return { tabs, scale: !!document.querySelector('[data-scale]'), onTop: !!document.querySelector('.sw[data-k=onTop]'), bad };
  });
  await phone.shot('phone-390-about');
  check(ph.tabs.join() === 'gen,about' && !ph.scale && !ph.onTop, 'phone: General and About only, no Mac window settings', ph);
  check(ph.bad.length === 0, 'phone: About fits 390 px', ph.bad);
  await phone.close();
});

test('the demo board, its stats and Settings draw without errors', async () => {
  const mac = await open('mac.html', { query: '?demo=1' });
  const out = await mac.run(async () => {
    await __T.sleep(300);
    const cards = document.querySelectorAll('.card').length;
    document.querySelector('[data-a=stats]').click();
    await __T.sleep(100);
    const stats = document.querySelectorAll('.tile').length;
    document.querySelector('[data-a=back]').click();
    document.querySelector('[data-a=settings]').click();
    await __T.sleep(50);
    return { cards, stats, settings: !!document.querySelector('.overlay .seg'), projects: /\/Users\/|~\/Documents/.test(document.body.textContent) };
  });
  check(out.cards > 3 && out.stats === 3 && out.settings, 'cards, stats and Settings are there', out);
  check(!out.projects, 'the demo shows no real folder', out);
  await mac.close();
});

test('layout: 390 px phone and 600 px window, nothing wider than the screen', async () => {
  const now = NOW();
  const ss = [perm({ session_id: 'p', prompt: 'deploy the release candidate to staging and run the smoke tests' }),
    sess({ session_id: 'r', status: 'working', turn_start: now - 300, prompt: 'Refactor the payment module and add tests for every branch',
      progress: { t: now - 2, first: now - 300, done: 3, total: 10, stage: 'Writing tests', detail: 'payments/refund.ts' } }),
    sess({ session_id: 'q', status: 'needs_input', shell_pid: 99, reason: { k: 'question', v: 'Which?', qs: [{ q: 'Which database should the staging deploy use for the migration?', h: 'Database', multi: false, o: [{ l: 'Postgres (Recommended)' }, { l: 'SQLite' }, { l: 'MySQL 8' }] }] } }),
    sess({ session_id: 'd', status: 'done', turn_start: now - 90, turn_end: now - 10, last_message: 'All 214 tests pass; the coverage report is in coverage/index.html' })];
  const setup = { ok: false, needed: true, items: [{ id: 'hooks', ok: false, detail: 'missing from ~/.claude/settings.json (a long detail line to wrap)' }, { id: 'bridge-windsurf', ok: false, detail: 'Windsurf is not installed' }] };
  const config = { projectRoots: ['~/Documents/Some very long folder name/Projects'], vault: '~/Documents/Obsidian/Vault', features: { wrapup: true, mail: true } };
  const wide = () => {
    const W = window.innerWidth, bad = [];
    for (const el of document.querySelectorAll('.head, .chips > *, .card, .card .top, .card .ctrl, .card .dec, .foot, .setupcard, .dialog, .setrow, .rootrow, .seg, .toast')) {
      const r = el.getBoundingClientRect();
      if (r.width && (r.right > W + 0.5 || r.left < -0.5) && !el.closest('.chips')) bad.push((el.className || el.tagName) + ' ' + Math.round(r.left) + '..' + Math.round(r.right));
    }
    return { W, scroll: document.scrollingElement.scrollWidth, bad };
  };
  for (const lang of ['en', 'uk']) {
    const mac = await open('mac.html', { width: 600, height: 1000 });
    const m1 = await mac.run((s, w) => { window.ct.update(s); return eval(w)(); }, board(ss, { setup, config, settings: { lang } }), `(${wide})`);
    await mac.shot(`mac-600-${lang}`);
    const m2 = await mac.run(async (w) => { document.querySelector('[data-a=settings]').click(); await __T.sleep(50); return eval(w)(); }, `(${wide})`);
    await mac.shot(`mac-600-settings-${lang}`);
    check(m1.bad.length === 0 && m1.scroll <= m1.W, `600 px window (${lang}): the board fits`, m1);
    check(m2.bad.length === 0, `600 px window (${lang}): Settings fit`, m2);
    await mac.close();
    setState(board(ss, { setup, config, settings: { lang } }));
    const phone = await open('phone.html', { query: `?k=${KEY}`, width: 390, height: 844, mobile: true });
    await sleep(1500);
    const p1 = await phone.run((w) => eval(w)(), `(${wide})`);
    await phone.shot(`phone-390-${lang}`);
    const p2 = await phone.run(async (w) => { document.querySelector('[data-a=settings]').click(); await __T.sleep(50); return eval(w)(); }, `(${wide})`);
    await phone.shot(`phone-390-settings-${lang}`);
    check(p1.W === 390 && p1.bad.length === 0 && p1.scroll <= 390, `390 px phone (${lang}): the board fits`, p1);
    check(p2.bad.length === 0, `390 px phone (${lang}): Settings fit`, p2);
    await phone.close();
  }
});

// The pictures in the README: a made-up board, nothing from this Mac. CT_SHOTS=<folder> saves them
// there at twice the size (node tests/test_page.js "README pictures"); otherwise they go to TMP.
test('README pictures: the board on the Mac and on the iPhone', async () => {
  const now = NOW();
  const dir = process.env.CT_SHOTS || TMP;
  const plan = (ask, steps) => ({ requests: [{ t: now - 900, ask, finished: null,
    items: steps.map(([text, state]) => ({ text, state })) }] });
  const ctx = (used, size = 200000) => ({ context_window: { context_window_size: size, current_usage: { input_tokens: used } } });
  const st = board([
    sess({ session_id: 'r1', status: 'working', title: 'Dark mode in settings', launch_project: 'web',
      created: now - 1500, turn_start: now - 540, sl: ctx(61240),
      plan: plan('Add a dark mode to the settings page', [['Read how the theme works', 'done'], ['Add the dark colour tokens', 'done'],
        ['Switch the components to the tokens', 'doing'], ['Update the screenshot tests', 'todo'], ['Run the whole test suite', 'todo']]) }),
    sess({ session_id: 'r2', status: 'working', title: 'Stripe API upgrade', launch_project: 'api',
      created: now - 2400, turn_start: now - 1260, sl: ctx(118400),
      progress: { t: now - 3, first: now - 1260, done: 46, total: 100, stage: 'Updating webhooks', detail: '7 of 15 handlers' } }),
    sess({ session_id: 'r3', status: 'needs_input', title: 'Deploy to staging', launch_project: 'web', status_at: now - 40,
      reason: { k: 'permission', v: 'git push origin release/2.4', tool: 'Bash', cmd: 'git push origin release/2.4' } }),
    sess({ session_id: 'r4', status: 'done', title: 'Release notes 2.4', launch_project: 'ios', status_at: now - 120,
      turn_start: now - 400, turn_end: now - 120, sl: ctx(23880), last_message: 'Release notes written',
      reply_at: now - 120, reply: 'Release notes for **2.4** are in `CHANGELOG.md`: 9 fixes, 3 features.' }),
    sess({ session_id: 'r5', status: 'error', title: 'Nightly data import', launch_project: 'api', status_at: now - 300,
      reason: { k: 'error', v: 'API rate limit reached' } }),
  ], { config: { projectRoots: [], vault: null, features: { wrapup: false, mail: false } },
    tasks: { tasks: [{ id: 'q1', title: 'Write the 2.4 announcement', status: 'queued', created: now - 200, deps: [] }], sessions: {} } });
  const mac = await open('mac.html', { width: 600, height: 1330, scale: 2 });
  await mac.run((s) => window.ct.update(s), st);
  await sleep(600);
  const shown = await mac.run(() => ({ cards: document.querySelectorAll('.card').length, mail: !!document.querySelector('#head [data-a=mail]'),
    steps: [...document.querySelectorAll('.card')].some((c) => /Switch the components/.test(c.textContent)) }));
  check(shown.cards >= 5 && !shown.mail, 'the Mac board shows the made-up sessions and no mail button', shown);
  await mac.shot('board-mac', dir);
  await mac.close();
  setState(st);
  const phone = await open('phone.html', { query: `?k=${KEY}`, width: 390, height: 844, mobile: true, scale: 2 });
  await sleep(1500);
  const cards = await phone.run(() => document.querySelectorAll('.card').length);
  check(cards >= 5, 'the phone shows them too', cards);
  await phone.shot('board-iphone', dir);
  await phone.close();
});

// The README's animation: frames of a made-up board coming to life (steps tick, a session asks for
// permission and gets a yes, a turn finishes). CT_SHOTS=<folder> saves frame-NNN.png there; then
//   ffmpeg -framerate 4 -i frame-%03d.png -vf "scale=840:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer" board.gif
test('README pictures: the animation frames', async () => {
  if (!process.env.CT_SHOTS) { check(true, 'frames are made only with CT_SHOTS'); return; }
  const dir = process.env.CT_SHOTS;
  const now = NOW();
  const ctx = (used, size = 200000) => ({ context_window: { context_window_size: size, current_usage: { input_tokens: used } } });
  const steps = ['Read how the theme works', 'Add the dark colour tokens', 'Switch the components to the tokens',
    'Update the screenshot tests', 'Run the whole test suite'];
  const s1 = (done, fin) => sess({ session_id: 'r1', status: fin ? 'done' : 'working', title: 'Dark mode in settings', launch_project: 'web',
    created: now - 1500, turn_start: now - 540, ...(fin ? { turn_end: NOW(), status_at: NOW(), last_message: 'All 214 tests pass' } : {}),
    sl: ctx(61240 + done * 9000),
    plan: { requests: [{ t: now - 900, ask: 'Add a dark mode to the settings page', finished: fin ? NOW() : null,
      items: steps.map((text, i) => ({ text, state: i < done ? 'done' : i === done && !fin ? 'doing' : fin ? 'done' : 'todo' })) }] } });
  const s2 = (pct) => sess({ session_id: 'r2', status: 'working', title: 'Stripe API upgrade', launch_project: 'api',
    created: now - 2400, turn_start: now - 1260, sl: ctx(118400 + pct * 300),
    progress: { t: NOW() - 1, first: now - 1260, done: pct, total: 100, stage: 'Updating webhooks', detail: `${Math.round(pct / 7)} of 15 handlers` } });
  const s3 = (ask) => sess(ask ? { session_id: 'r3', status: 'needs_input', title: 'Deploy to staging', launch_project: 'web', status_at: NOW(),
    reason: { k: 'permission', v: 'git push origin release/2.4', tool: 'Bash', cmd: 'git push origin release/2.4' } }
    : { session_id: 'r3', status: 'working', title: 'Deploy to staging', launch_project: 'web', turn_start: now - 60, sl: ctx(30120) });
  const cfg = { config: { projectRoots: [], vault: null, features: { wrapup: false, mail: false } } };
  const mac = await open('mac.html', { width: 600, height: 980, scale: 2 });
  let n = 0;
  const frame = async (hold = 1) => { for (let i = 0; i < hold; i++) { await mac.shot('frame-' + String(n++).padStart(3, '0'), dir); } };
  const show = async (st, hold) => { await mac.run((x) => window.ct.update(x), board(st, cfg)); await sleep(250); await frame(hold); };
  await show([s1(2), s2(46), s3(false)], 6);
  await show([s1(2), s2(53), s3(false)], 3);
  await show([s1(3), s2(60), s3(false)], 5);
  await show([s1(3), s2(64), s3(true)], 8);
  await mac.run(() => document.querySelector('.card[data-key="sess:r3"] [data-a=decyes]').classList.add('pressed'));
  await frame(2);
  await mac.run(() => document.querySelector('.card[data-key="sess:r3"] [data-a=decyes]').click());
  await sleep(150); await frame(2);
  await show([s1(4), s2(71), s3(false)], 5);
  await show([s1(5, true), s2(78), s3(false)], 10);
  check(n > 30, 'frames written', n);
  await mac.close();
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  await startChrome();
  try {
    for (const t of tests) {
      if (ONLY && !t.name.includes(ONLY)) continue;
      console.log(t.name);
      reset();
      ran++;
      const before = failed;
      try {
        await t.fn();
      } catch (e) {
        check(false, 'ran to the end', e.stack || String(e));
      }
      if (failed === before) { /* passed */ }
    }
  } finally {
    try { await cdp.send('Browser.close'); } catch (_) { /* gone */ }
    chrome.kill();
    server.close();
  }
  console.log(`\n${ran} tests, screenshots in ${TMP}`);
  console.log(failed ? `FAILED: ${failed}` : 'ALL PASSED');
  process.exit(failed ? 1 : 0);
})();
