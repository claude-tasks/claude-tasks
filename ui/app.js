// Claude Tasks interface. The app calls window.ct.update(data) once a second
// with sessions, tasks, settings and limits; everything the user does goes
// back through post({action: ...}).
(() => {
  'use strict';

  // ---------------------------------------------------------------- basics
  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ct;
  // On the iPhone the page comes from the Mac's small server (app/remote.swift) with the
  // pairing key in its address: it reads the board and sends actions over the network.
  const QK = (location.search.match(/[?&]k=([A-Za-z0-9_-]{20,})/) || [])[1] || '';
  let KEY = QK;
  try { if (QK) localStorage.setItem('ctKey', QK); else KEY = localStorage.getItem('ctKey') || ''; } catch (_) { /* private mode */ }
  const REMOTE = !bridge && /^https?:$/.test(location.protocol) && !!KEY;
  // Inside the iPhone app (ios/), the phone itself does what Safari cannot: hold-to-talk
  // with its own dictation, Settings, links, pairing again.
  const phone = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ctPhone;
  const NATIVE = REMOTE && !!phone;
  // Demo shows the mockup's sample cards. BOOT_DEMO is the screenshot mode (--demo);
  // the menu can also switch demo on and off at run time. While it is on, nothing
  // reaches a terminal and nothing is saved, so the real board stays untouched.
  const BOOT_DEMO = /[?&]demo=1/.test(location.search) || (!bridge && !REMOTE);
  let DEMO = BOOT_DEMO;
  const DEMO_SAFE = ['dragRegion', 'saveSettings', 'log', 'ready'];
  // Sends an action. The Mac's bridge takes it at once (true); the phone's request can
  // fail, so there it is a Promise of true or false. settle() runs what follows either way.
  const post = (m) => {
    if (DEMO && !DEMO_SAFE.includes(m.action)) { console.log('[demo]', m.action); demoBlocked(); return false; }
    if (REMOTE) return remotePost(m);
    if (bridge) bridge.postMessage(m); else console.log('[post]', m);
    return true;
  };
  const settle = (r, f) => (r && typeof r.then === 'function' ? r.then(f) : f(r));
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const now = () => (DEMO ? DEMO_NOW : Date.now() / 1000);
  const uid = () => 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  // A <system-reminder> block (closed or cut off by the hook's 300 characters)
  // is the harness talking, not the user: it never becomes a title.
  const firstLine = (s) => String(s || '').replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g, ' ')
    .replace(/<[^>]+>/g, ' ').split('\n').map((x) => x.trim()).find(Boolean) || '';

  // a demo card has no Claude behind it: say so instead of acting as if it sent
  const LIVE_DEMO = () => DEMO && !BOOT_DEMO;
  let demoToastAt = 0;
  function demoBlocked() {
    if (!LIVE_DEMO()) return false;
    toast(t('demoNoSend'), true);
    demoToastAt = Date.now();
    return true;
  }

  // The language: settings.json's "lang" is "en", "uk" or "auto"; auto (and no choice at
  // all) follows the system: Ukrainian for Ukrainian, English for everything else.
  const autoLang = () => (/^uk\b/i.test(navigator.language || '') ? 'uk' : 'en');
  let lang = autoLang();
  const t = (k, ...a) => {
    const v = (I18N[lang] && I18N[lang][k] !== undefined) ? I18N[lang][k] : I18N.en[k];
    return typeof v === 'function' ? v(...a) : (v ?? k);
  };
  const num = (n) => Math.round(n || 0).toLocaleString(t('locale'));
  // a context window: 200,000 stays whole like the mockup, a million reads 1M
  const win = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : num(n));
  const dur = (s) => t('dur', s);

  // ---------------------------------------------------------------- icons
  const P = {
    layers: '<path d="M12 3.2 2.8 8 12 12.8 21.2 8z"/><path d="m2.8 12 9.2 4.8 9.2-4.8"/><path d="m2.8 16 9.2 4.8 9.2-4.8"/>',
    play: '<path d="M8 5.2v13.6L18.6 12z"/>',
    check: '<path d="m4.8 12.6 4.6 4.6 9.8-10"/>',
    warn: '<path d="M10.3 4.3 2.6 17.6A2 2 0 0 0 4.3 20.6h15.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.6"/><path d="M12 17.3h.01" stroke-width="2.4"/>',
    pause: '<path d="M9 5.5v13M15 5.5v13"/>',
    x: '<path d="M8 8l8 8M16 8l-8 8"/>',
    clock: '<circle cx="12" cy="13.2" r="7.6"/><path d="M12 9.4v4l2.6 1.6"/><path d="M9.6 2.6h4.8"/><path d="m18.4 6.6 1.3-1.3"/>',
    hourglass: '<path d="M6.5 3h11M6.5 21h11"/><path d="M8 3v2.6c0 2.6 4 3.8 4 6.4 0-2.6 4-3.8 4-6.4V3"/><path d="M8 21v-2.6c0-2.6 4-3.8 4-6.4 0 2.6 4 3.8 4 6.4V21"/>',
    dots: '<circle class="f" cx="5" cy="12" r="1.7"/><circle class="f" cx="12" cy="12" r="1.7"/><circle class="f" cx="19" cy="12" r="1.7"/>',
    chart: '<path d="M3 16.5 8.6 9.6l4.2 4.6L21 5.8"/>',
    folder: '<path d="M3.5 7.2a2 2 0 0 1 2-2h3.8l2.2 2.4h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
    arrow: '<path d="M4.5 12h15M13.5 6l6 6-6 6"/>',
    retry: '<path d="M19.6 9.2A8 8 0 0 0 5 7.6L3.4 9.4"/><path d="M3.4 4.6v4.8h4.8"/><path d="M4.4 14.8A8 8 0 0 0 19 16.4l1.6-1.8"/><path d="M20.6 19.4v-4.8h-4.8"/>',
    gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2.2"/><path d="m3.8 6.6 8.2 6.4 8.2-6.4"/>',
    send: '<path d="M12 19V5.5M6 11l6-6 6 6"/>',
    stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="1.8"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    chev: '<path d="M9 5l7 7-7 7"/>',
    term: '<path d="M5 7l5 5-5 5M12.5 17H19"/>',
    pencil: '<path d="M4 20h4.2L19.4 8.8a2.1 2.1 0 0 0-3-3L5.2 17z"/>',
    tag: '<path d="M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1.4 1.4 0 0 1 0 2l-6.7 6.7a1.4 1.4 0 0 1-2 0z"/><circle class="f" cx="8" cy="8" r="1.4"/>',
    hide: '<path d="M3 3l18 18"/><path d="M10.6 5.1A9.7 9.7 0 0 1 12 5c5 0 9 4.5 10 7-.4 1-1.2 2.3-2.4 3.5M6.6 6.6C4.5 8 3 10 2 12c1 2.5 5 7 10 7 1.8 0 3.4-.5 4.8-1.3"/>',
    trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/>',
    filter: '<path d="M4 5h16l-6 7.5V19l-4-2v-4.5z"/>',
    eye: '<path d="M2 12c1-2.5 5-7 10-7s9 4.5 10 7c-1 2.5-5 7-10 7S3 14.5 2 12z"/><circle cx="12" cy="12" r="3"/>',
    broom: '<path d="M14 4l6 6M4 20l7.5-7.5M9 11l4 4-3 5H4v-6z"/>',
    code: '<path d="M8.5 7 3.5 12l5 5M15.5 7l5 5-5 5"/>',
    phone: '<rect x="6.5" y="2.8" width="11" height="18.4" rx="2.4"/><path d="M10.8 17.8h2.4"/>',
    archive: '<rect x="3" y="4" width="18" height="4.6" rx="1.3"/><path d="M5 8.6V18.7a1.3 1.3 0 0 0 1.3 1.3h11.4a1.3 1.3 0 0 0 1.3-1.3V8.6M10 12.6h4"/>',
    mic: '<rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  };
  const icon = (n, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24">${P[n] || ''}</svg>`;

  // the Claude mark: twelve tapered rays of two lengths around a small core
  const LOGO = (() => {
    let d = '';
    for (let i = 0; i < 12; i++) {
      const a = (i * Math.PI) / 6 + 0.13, L = i % 2 ? 9.2 : 11.2, w = 1.25;
      const c = Math.cos(a), s = Math.sin(a), px = -s * w, py = c * w;
      const p = (r, o) => `${(12 + c * r + px * o).toFixed(2)} ${(12 + s * r + py * o).toFixed(2)}`;
      d += `M${p(0.6, -1)}L${p(L, -0.18)}L${p(L, 0.18)}L${p(0.6, 1)}Z`;
    }
    return `<svg class="logo" viewBox="0 0 24 24"><path d="${d}" fill="#e97a4b"/><circle cx="12" cy="12" r="2.1" fill="#e97a4b"/></svg>`;
  })();

  // ---------------------------------------------------------------- state
  const S = {
    data: null,
    tasks: { tasks: [], sessions: {} },
    settings: {},
    filter: 'all',
    project: null,
    view: 'list',
    open: new Set(),
    wrap: { phase: 'idle', text: '', running: false },   // the wrapup run, from the app
    decSent: new Map(),   // sid -> { at, what }: an answer sent from the card, until the session moves on
    decPick: new Map(),   // sid -> { at, picks }: options picked for a question with several parts
    decOther: new Map(),  // sid -> status_at: the text box answers "other" for this question
    rename: null,
    older: new Set(),
    replies: new Map(),     // sid -> { at, text }: last replies the app sent for open toggles
    replyAsked: new Map(),  // sid -> { at, t }: asked for, so the page does not ask every second
    history: null,
    mail: null,
    confirm: null,
    menu: null,
    voice: { phase: 'idle' },   // push-to-talk: see "push-to-talk" below
    att: new Map(),             // card key -> files attached with its "+": see "attachments" below
    pending: new Map(),         // card key -> when ▶ or Retry was pressed: see hold()
    mids: new Map(),            // mid -> { sid, key, text, t }: what each typing action sent (contract C9)
    inflight: new Set(),        // sids whose answer is still on its way from the phone
    tasksBase: null,            // the phone: the task list as the Mac last sent it
    setupBusy: null,            // "install" or "uninstall" while ct-setup runs (contract C4)
    setupResult: null,          // { r, t }: its last result
    cfgPending: null,           // { c, t }: a config just saved, until the Mac reads it back
    arch: null,                 // the archive view's list from the Mac: { items, total }; see "archive" below
    archVer: 0,
    archQ: '',                  // the archive's search words
    archLocal: new Map(),       // sid -> when it was sent to the archive, until the Mac's board says so
    archSure: null,             // the sid whose "Delete" was pressed once
    tlArch: null,               // an archived chat opened in the work log
    tlFrom: null,               // 'archive' when the work log was opened from there
  };

  function saveTasks() {
    if (DEMO) return;
    if (REMOTE) { remoteSaveTasks(); return; }
    post({ action: 'saveTasks', data: S.tasks });
  }
  function saveSettings() {
    if (BOOT_DEMO) { applyLang(); renderAll(); return; }
    post({ action: 'saveSettings', data: S.settings });
  }
  // The list is re-read from disk every second, so a card may hold an older
  // copy of its task: always change the current one.
  const cur = (task) => (task && (S.tasks.tasks || []).find((x) => x.id === task.id)) || task;
  function smeta(sid) {
    S.tasks.sessions = S.tasks.sessions || {};
    return (S.tasks.sessions[sid] = S.tasks.sessions[sid] || {});
  }

  // config.json (contract C3) as the app read it. An app that sends none keeps every
  // feature as it was; with one, a feature is on only when it says so.
  function cfg() {
    if (S.cfgPending && Date.now() - S.cfgPending.t < 4000) return S.cfgPending.c;
    const c = S.data && S.data.config;
    return c && typeof c === 'object' && !Array.isArray(c) ? c : null;
  }
  const feature = (k) => { const c = cfg(); return c ? !!(c.features && c.features[k]) : true; };

  // The app a session runs in, by name (contract C5): the editor window that holds its
  // terminal names itself (vscode.env.appName); otherwise the session's own host says.
  const HOSTS = { vscode: 'hostVscode', cursor: 'hostCursor', windsurf: 'hostWindsurf', tmux: 'hostTmux',
    terminal: 'hostTerminal', iterm: 'hostIterm', 'claude-app': 'hostClaudeApp', other: 'hostOther' };
  const EDITORS = ['vscode', 'cursor', 'windsurf'];
  const windowsOf = () => (S.data && S.data.vscode && S.data.vscode.windows) || [];
  function appName(raw) {
    const a = String(raw || '');
    if (/cursor/i.test(a)) return t('hostCursor');
    if (/windsurf/i.test(a)) return t('hostWindsurf');
    if (!a || /visual studio code|vs ?code|code - oss|vscodium/i.test(a)) return t('hostVscode');
    return a;
  }
  function windowOf(s) {
    if (!s || !s.shell_pid) return null;
    return windowsOf().find((w) => (w.terminals || []).some((x) => x.pid === s.shell_pid)) || null;
  }
  function hostName(s) {
    const w = windowOf(s);
    if (w && w.app) return appName(w.app);
    return t(HOSTS[(s && s.host) || 'vscode'] || 'hostOther');
  }

  // ---------------------------------------------------------------- model
  function projectPath(name) {
    const pj = (S.data && S.data.projects) || {};
    if (name && pj.paths && pj.paths[name]) return pj.paths[name];
    // fall back to where the newest session of that project was started
    const ss = ((S.data && S.data.sessions) || []).filter((s) => s.cwd && projectOfSession(s) === name)
      .sort((a, b) => (b.created || 0) - (a.created || 0));
    return ss.length ? ss[0].cwd : '';
  }
  function projectOfSession(s) {
    const m = (S.tasks.sessions || {})[s.session_id];
    if (m && 'project' in m) return m.project;
    return s.launch_project || s.text_project || s.cwd_project || null;
  }

  function liveState(s, meta) {
    let st = s.status || 'working';
    if (st !== 'ended' && s.alive === false) st = 'ended';
    if (st !== 'ended' && s.alive == null && now() - (s.updated || 0) > 6 * 3600) st = 'ended';
    if (meta && meta.pausedAt && meta.pausedAt >= (s.status_at || 0) && (st === 'working' || st === 'needs_input')) {
      st = meta.pauseKind === 'stop' ? 'stopped' : 'paused';
    }
    if (st === 'interrupted') st = meta && meta.pauseKind === 'stop' ? 'stopped' : 'paused';
    return st;
  }
  const KIND = { working: 'running', needs_input: 'needs', error: 'error', done: 'completed', idle: 'idle',
    paused: 'paused', stopped: 'paused', ended: 'closed' };

  function progressOf(s) {
    const p = s.progress;
    if (!p || (p.t || 0) < (s.turn_start || 0) - 2) return null;
    if (p.finished) return { pct: 100, left: 0, stage: p.stage, detail: p.detail };
    const total = +p.total || 0, done = +p.done || 0;
    const out = { pct: null, left: null, stage: p.stage, detail: p.detail };
    if (total > 0) {
      out.pct = Math.max(0, Math.min(99, Math.round((done / total) * 100)));
      if (done > 0 && p.first) {
        // a step takes at least the average so far, counting the one in progress,
        // so quick early steps do not promise "1s left"
        const per = Math.max(1, (p.t - p.first) / done, (now() - p.first) / (done + 1));
        out.left = Math.max(per * 0.25, per * (total - done) - (now() - p.t));
      }
    }
    return out;
  }

  function contextOf(s) {
    const cw = s.sl && s.sl.context_window;
    let used = null;
    if (cw && cw.current_usage) {
      const u = cw.current_usage;
      used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
    }
    if (!used && s.context) used = s.context;
    const win = (cw && cw.context_window_size) || s.context_window || 200000;
    return { used, win };
  }

  function activityText(a) {
    if (!a) return '';
    const label = { edit: 'actEdit', read: 'actRead', bash: 'actBash', search: 'actSearch', agent: 'actAgent',
      web: 'actWeb', skill: 'actSkill', tool: 'actTool' }[a.k] || 'actTool';
    return [t(label), a.v].filter(Boolean);
  }

  function reasonText(r) {
    if (!r) return '';
    if (typeof r === 'string') return r;
    if (r.k === 'permission') return `${t('permission')}: ${r.v || ''}`;
    return r.v || '';
  }

  function sessionCard(s, meta, task) {
    const st = liveState(s, meta);
    const kind = KIND[st] || 'running';
    const sl = s.sl || {};
    const title = (task && task.title) || meta.title || sl.session_name || s.title || firstLine(s.prompt) || t('untitled');
    const project = task ? (task.project || null) : projectOfSession(s);
    const ctx = contextOf(s);
    const c = { key: task ? 'task:' + task.id : 'sess:' + s.session_id, type: task ? 'task' : 'session', task, s, sid: s.session_id,
      st, kind, title, project, cwd: s.cwd || (task && task.cwd) || '', ctx, created: (task && task.created) || s.created || 0 };
    const elapsed = s.turn_start ? now() - s.turn_start : 0;
    if (kind === 'running') {
      const p = progressOf(s);
      c.progress = p;
      c.sub = p && p.stage ? [p.stage, p.detail].filter(Boolean) : (s.activity ? activityText(s.activity) : [t('sThinking')]);
      c.left = p ? p.left : null;
      c.elapsed = elapsed;
    } else if (kind === 'completed') {
      c.sub = [t('sCompleted'), firstLine(s.last_message) || t('outputSaved')];
      c.took = s.turn_end && s.turn_start ? s.turn_end - s.turn_start : null;
    } else if (kind === 'needs') {
      c.sub = [t('sNeeds'), reasonText(s.reason) || firstLine(s.last_message)].filter(Boolean);
    } else if (kind === 'error') {
      c.sub = [t('sError'), reasonText(s.reason)].filter(Boolean);
    } else if (kind === 'idle') {
      c.sub = [t('sReady'), firstLine(s.last_message) || t('sNoTask')];
    } else if (kind === 'paused') {
      c.sub = [st === 'stopped' ? t('sStopped') : t('sPaused'), firstLine(s.prompt)].filter(Boolean);
    } else {
      c.sub = [t('sClosed'), firstLine(s.last_message) || firstLine(s.prompt)].filter(Boolean);
      c.endedAt = s.ended || s.updated || 0;
    }
    return c;
  }

  function taskCard(task) {
    const c = { key: 'task:' + task.id, type: 'task', task, title: task.title || t('untitled'), project: task.project || null,
      cwd: task.cwd || projectPath(task.project), created: task.created || 0 };
    if (task.status === 'running' || task.status === 'needs_input') {
      // started, but its session has not reported yet
      const since = now() - (task.startedAt || 0);
      c.starting = true;
      if (since < 15) { c.kind = 'running'; c.st = 'working'; c.sub = [t('sStarting')]; c.elapsed = since; }
      else { c.kind = 'needs'; c.st = 'needs_input'; c.sub = [t('sNeeds'), t('checkTerminal')]; }
    } else if (task.status === 'done') {
      c.kind = 'completed'; c.st = 'done';
      c.sub = [t('sCompleted'), task.result || task.stage || firstLine(task.prompt) || t('outputSaved')];
      c.took = task.dur || null;
      c.ctx = { used: task.tokens || null };
    } else {
      const open = (task.deps || []).filter((id) => {
        const d = (S.tasks.tasks || []).find((x) => x.id === id);
        return d && d.status !== 'done';
      });
      c.kind = 'waiting'; c.st = 'queued'; c.deps = open.length;
      c.sub = open.length ? [t('sWaiting'), t('deps', open.length)]
        : [t('queued'), task.stage || firstLine(task.prompt) || task.project || ''].filter(Boolean);
      if (task.total) c.sub.push(`${task.done || 0}/${task.total}`);
    }
    return c;
  }

  function buildCards() {
    const d = S.data || {};
    const tasks = S.tasks.tasks || [];
    const meta = S.tasks.sessions || {};
    const sessions = d.sessions || [];
    const byTask = {};
    for (const s of sessions) {
      if (!s.task_id) continue;
      const o = byTask[s.task_id];
      if (!o || (s.created || 0) > (o.created || 0)) byTask[s.task_id] = s;
    }
    const cards = [];
    for (const task of tasks) {
      if (task.hiddenDemo) continue;              // demo stand-ins for dependencies
      const s = byTask[task.id];
      if (s && isArchived(s.session_id)) continue;
      if (s && !(task.status === 'done' && liveState(s, meta[s.session_id] || {}) === 'ended')) {
        cards.push(sessionCard(s, meta[s.session_id] || {}, task));
      } else {
        cards.push(taskCard(task));
      }
    }
    const taskIds = new Set(tasks.map((x) => x.id));
    for (const s of sessions) {
      if (s.task_id && taskIds.has(s.task_id)) continue;
      const m = meta[s.session_id] || {};
      if (m.hidden || isArchived(s.session_id)) continue;
      cards.push(sessionCard(s, m, null));
    }
    return cards;
  }

  const RANK = { running: 0, completed: 1, needs: 2, error: 3, waiting: 4, idle: 4, paused: 4, closed: 5 };
  function chipOf(kind) {
    return { running: 'run', error: 'run', completed: 'done', needs: 'need', waiting: 'wait', idle: 'wait', paused: 'wait' }[kind] || null;
  }
  function visibleCards() {
    const show = S.settings.showClosed;
    let cards = buildCards().filter((c) => {
      if (c.kind !== 'closed') return true;
      if (c.s && !c.task && !c.s.prompt && !c.s.title && !c.s.last_message && !(c.s.sl && c.s.sl.session_name)) return false;
      if (show) return true;
      return now() - (c.endedAt || 0) < 15 * 60;       // a session that just closed stays a while
    });
    if (S.project) cards = cards.filter((c) => (c.project || '') === S.project);
    if (S.view === 'mail') cards = cards.filter((c) => c.task && c.task.kind === 'mail');
    cards.sort((a, b) => (RANK[a.kind] - RANK[b.kind]) || (b.created - a.created));
    return cards;
  }

  // Keep each task's stored status in step with its live session, and start a queued task
  // whose dependencies are done. Only the Mac does it: the phone would start such a task a
  // second time, and both would write tasks.json from their own copies.
  function syncTasks() {
    if (DEMO || REMOTE) return;
    const sessions = (S.data && S.data.sessions) || [];
    const meta = S.tasks.sessions || {};
    let changed = false;
    for (const task of S.tasks.tasks || []) {
      const s = sessions.filter((x) => x.task_id === task.id).sort((a, b) => (b.created || 0) - (a.created || 0))[0];
      if (s && (s.status_at || 0) > (task.syncedAt || 0)) {
        const st = liveState(s, meta[s.session_id] || {});
        const want = { working: 'running', needs_input: 'needs_input', error: 'running', done: 'done' }[st];
        if (want && want !== task.status) {
          task.status = want;
          if (want === 'done') {
            task.result = firstLine(s.last_message).slice(0, 200) || task.result;
            task.finished = s.turn_end || now();
            task.dur = (task.finished - (task.startedAt || s.turn_start || task.finished));
            task.tokens = contextOf(s).used || task.tokens;
          }
        }
        task.syncedAt = s.status_at || 0;
        changed = true;
      }
      const p = s && progressOf(s);
      if (p && p.stage && (p.stage !== task.stage || (s.progress.done || 0) !== task.done)) {
        task.stage = p.stage; task.done = s.progress.done || 0; task.total = s.progress.total || 0;
        changed = true;
      }
      // queued task whose dependencies are all done and that may start by itself
      if (task.status === 'queued' && task.autostart && !task.startedAt && task.prompt) {
        const deps = (task.deps || []).map((id) => S.tasks.tasks.find((x) => x.id === id)).filter(Boolean);
        if (deps.every((d) => d.status === 'done')) { startTask(task, true); changed = true; }
      }
    }
    if (changed) saveTasks();
  }

  // ---------------------------------------------------------------- render: shell
  const app = () => $('#app');

  function applyLang() {
    const want = S.settings.lang;
    lang = want === 'en' || want === 'uk' ? want : autoLang();
    document.documentElement.lang = lang;
    document.title = t('appTitle');
  }

  // What the header and the bar under it depend on: when it changes, they are drawn again.
  const shellKey = () => [lang, S.view, DEMO, feature('mail'), feature('wrapup')].join('|');
  function renderShell() {
    if (S.view === 'mail' && !feature('mail')) S.view = 'list';
    const v = S.view;
    const head = `<div class="head" id="head">
        ${LOGO}
        <div class="brand"><b>${esc(t('brand1'))}</b> <span>${esc(t('brand2'))}</span>${DEMO && !BOOT_DEMO ? `<button class="demopill" data-a="demooff" title="${esc(t('demoOff'))}">${esc(t('demoPill'))} ✕</button>` : ''}</div>
        <button class="lang" data-a="lang" title="${esc(t('langOther'))}">${esc(t('langCode'))}</button>
        ${feature('mail') ? `<button class="hbtn ${v === 'mail' ? 'on' : ''}" data-a="mail" title="${esc(t('mail'))}">${icon('mail')}</button>` : ''}
        <button class="hbtn ${v === 'stats' ? 'on' : ''}" data-a="stats" title="${esc(t('stats'))}">${icon('chart')}</button>
        <button class="hbtn ${v === 'timeline' ? 'on' : ''}" data-a="timeline" title="${esc(t('tlTitle'))}">${icon('code')}</button>
        <button class="hbtn ${v === 'archive' ? 'on' : ''}" data-a="archive" title="${esc(t('archTitle'))}">${icon('archive')}</button>
        <button class="hbtn" data-a="hmenu" title="${esc(t('tipMore'))}">${icon('dots')}</button>
      </div>`;
    const bar = v === 'list' ? '<div class="chips" id="chips"></div>'
      : `<div class="panelhead" id="panelhead"><button class="back" data-a="back">${icon('back')}</button><span>${esc(v === 'mail' ? t('mail') : v === 'timeline' ? t('tlTitle') : v === 'archive' ? t('archTitle') : t('stats'))}</span><span class="sp"></span>${v === 'timeline' ? tlSeg() : ''}</div>`;
    const list = $('#list');
    const oldBar = $('#chips') || $('#panelhead');
    if (list && list.dataset.view === v && $('#head') && oldBar) {
      // the same view, in another language or with other features: the cards stay as they
      // are, with what is typed in them and the focus (the other device may have switched)
      $('#head').outerHTML = head;
      oldBar.outerHTML = bar;
    } else {
      app().innerHTML = `${head}${bar}<div class="list ${v !== 'list' ? 'panel' : ''}${v === 'timeline' ? ' tl' : ''}${v === 'archive' ? ' arcl' : ''}" id="list" data-view="${v}"></div>
        <div class="foot" id="foot"></div>`;
    }
    sendDragRegion();
  }

  function tlSeg() {
    const m = S.tlMode || 'all';
    return `<div class="seg tlseg"><button data-a="tlmode" data-m="all" class="${m === 'all' ? 'on' : ''}">${esc(t('tlAll'))}</button>` +
      `<button data-a="tlmode" data-m="answers" class="${m === 'answers' ? 'on' : ''}">${esc(t('tlAnswers'))}</button></div>`;
  }

  function sendDragRegion() {
    if (!bridge) return;
    requestAnimationFrame(() => {
      const h = $('#head');
      if (!h) return;
      const r = h.getBoundingClientRect();
      const holes = $$('button', h).map((b) => { const q = b.getBoundingClientRect(); return [q.left, q.top, q.width, q.height]; });
      post({ action: 'dragRegion', rect: [r.left, r.top, r.width, r.height], holes, width: window.innerWidth });
    });
  }

  // ---------------------------------------------------------------- render: chips
  function renderChips(all) {
    const el = $('#chips');
    if (!el) return;
    const n = { all: all.length, run: 0, done: 0, need: 0, wait: 0 };
    for (const c of all) { const k = chipOf(c.kind); if (k) n[k]++; }
    const chip = (k, cls, ic, label) =>
      `<button class="chip ${cls} ${S.filter === k ? 'sel' : ''}" data-a="chip" data-k="${k}">${ic}<b>${n[k]}</b> ${esc(label)}</button>`;
    const html = chip('all', 'c-all', icon('layers'), t('chipAll')) + chip('run', 'c-run', icon('play'), t('chipRun')) +
      chip('done', 'c-done', icon('check'), t('chipDone')) + chip('need', 'c-need', icon('warn'), t('chipNeed')) +
      chip('wait', 'c-wait', icon('pause'), t('chipWait'));
    if (el.innerHTML !== html) el.innerHTML = html;
  }

  // ---------------------------------------------------------------- render: cards
  function cardTop(c) {
    const ring = (n) => `<div class="ic"><div class="ring">${icon(n)}</div></div>`;
    const ic = { running: ring('play'), completed: ring('check'), needs: `<div class="ic">${icon('warn')}</div>`,
      error: ring('x'), waiting: ring('pause'), idle: ring('pause'), paused: ring('pause'), closed: ring('check') }[c.kind];
    const titleHtml = S.rename === c.key
      ? `<input class="rn" value="${esc(c.title)}" data-key="${esc(c.key)}">`
      : `<span class="t" title="${esc(t('tipRenameDbl'))}">${esc(c.title)}</span>` +
        `<button class="pen" data-a="rename" title="${esc(t('mRename'))}">${icon('pencil')}</button>` +
        (c.project ? `<span class="tag">${esc(c.project)}</span>` : '');
    const sub = (c.sub || []).filter(Boolean).map(esc).join('<span class="dot">·</span>');
    const tok = (c.ctx && c.ctx.used) ? c.ctx : null;
    const more = `<button class="more" data-a="menu" title="${esc(t('tipMore'))}">${icon('dots')}</button>`;
    let side = '';
    if (c.kind === 'running') {
      const time = c.left != null ? t('timeLeft', dur(c.left)) : t('timeElapsed', dur(c.elapsed));
      side = `<div class="meta"><div>${icon('clock')}<span>${esc(time)}</span></div>` +
        `<div>${icon('layers')}<span>${tok ? `<b>${num(tok.used)}</b> / ${win(tok.win)}` : esc(t('noValue'))}</span></div></div>${more}`;
    } else if (c.kind === 'completed') {
      side = `<div class="meta"><div>${icon('check')}<span>${esc(c.took != null ? t('doneFor', dur(c.took)) : t('doneIn'))}</span></div>` +
        `<div>${icon('layers')}<span>${tok ? `<b>${num(tok.used)}</b>` : esc(t('noValue'))}</span></div></div>` +
        `<button class="sq" data-a="folder" title="${esc(t('mFolder'))}">${icon('folder')}</button>${more}`;
    } else if (c.kind === 'needs') {
      // the "…" menu stays on every card, finished ones too: on the phone it is the only way to the card's actions
      const tip = c.s && c.s.host === 'claude-app' ? t('tipReviewApp') : t('tipReview');
      side = `<button class="act" data-a="review" title="${esc(tip)}">${esc(t('review'))}${icon('arrow')}</button>${more}`;
    } else if (c.kind === 'error') {
      side = `<button class="act" data-a="retry"${pendingOf(c.key) ? ' disabled' : ''}>${esc(t('retry'))}${icon('retry')}</button>${more}`;
    } else {
      const word = { waiting: [icon('hourglass'), t('queued')], idle: [icon('hourglass'), t('idle')],
        paused: [icon('pause'), c.st === 'stopped' ? t('stoppedR') : t('pausedR')], closed: [icon('check'), t('closed')] }[c.kind];
      side = `<div class="meta one"><div>${word[0]}<span>${esc(word[1])}</span></div></div>${more}`;
    }
    let bar = '';
    if (c.kind === 'running') {
      const p = c.progress;
      bar = p && p.pct != null
        ? `<div class="bar"><div class="track"><div class="fill" style="width:${p.pct}%"></div></div><div class="pct">${p.pct}%</div></div>`
        : `<div class="bar"><div class="track"><div class="fill ind"></div></div><div class="pct"></div></div>`;
    }
    return `<div class="top">${ic}<div class="body"><div class="title">${titleHtml}</div><div class="sub">${sub}</div></div>` +
      `<div class="side">${side}</div></div>${bar}`;
  }

  function ctrlState(c) {
    if (c.starting) return { say: false, go: false, pause: false, stop: false, placeholder: t('say'), note: t('checkTerminal') };
    const reach = reachable(c);
    const live = c.s && c.kind !== 'closed';
    return {
      say: !!(live && reach) || (!c.s && c.type === 'task' && c.task.status !== 'done'),
      go: !pendingOf(c.key) && ((c.type === 'task' && !c.s && c.task.status !== 'done') || (c.s && c.kind === 'closed') ||
        (live && reach && c.kind !== 'running' && c.kind !== 'needs')),
      pause: !!(live && reach && (c.kind === 'running' || c.kind === 'needs')),
      stop: !!(live && reach),
      placeholder: LIVE_DEMO() ? t('demoSay') : !c.s ? t('sayTask') : sayHint(c),
      note: live && !reach ? t('reachNo') : '',
    };
  }

  function sayHint(c) {
    const r = c.kind === 'needs' && c.s.reason && typeof c.s.reason === 'object' ? c.s.reason : null;
    // an answered prompt: the box writes to Claude again (C8)
    if (!r || answeredOf(c)) return t('say');
    const other = S.decOther.get(c.sid) === (c.s.status_at || 0);
    if (r.k === 'permission' || (r.k === 'message' && r.sub === 'permission')) return other ? t('sayNoBut') : t('sayPerm');
    if (r.k === 'question') return other ? t('sayOther') : t('say');
    return t('say');
  }

  // Can the app type into this session? Into an editor's terminal through the bridge of
  // the window that holds it (VS Code, Cursor, Windsurf), and into a tmux pane (C5).
  function reachable(c) {
    if (DEMO) return true;
    const s = c.s;
    if (!s) return false;
    if (s.host === 'tmux' && s.tmux_pane) return true;
    return !!windowOf(s);
  }

  // ▶ and Retry: one press is enough. The card takes no second one for 5 s, so a double
  // click does not resume a closed session twice or send "continue" twice.
  const PEND_MS = 5000;
  function pendingOf(key) {
    const at = S.pending.get(key);
    return !!at && Date.now() - at < PEND_MS;
  }
  function hold(key) {
    S.pending.set(key, Date.now());
    setTimeout(() => { if (!pendingOf(key)) { S.pending.delete(key); renderList(); } }, PEND_MS + 50);
  }

  // ---------------------------------------------------------------- decisions on the card
  // Claude Code's menus take a number at once, no Enter: in a permission prompt 1 is "Yes"
  // and 2 is "Yes, and don't ask again" when Claude Code offers it (it then has permission
  // suggestions); Esc is "No" and leaves the prompt open for an instruction. In a question,
  // option N is the key N; with several questions each answer moves to the next tab, a
  // multiple choice moves on with the right arrow, and the last tab submits with 1.
  function decOf(c) {
    if (BOOT_DEMO || c.kind !== 'needs' || !c.s) return null;
    const r = c.s.reason;
    if (!r || typeof r !== 'object') return null;
    if (r.k === 'question' && !(Array.isArray(r.qs) && r.qs.length)) return null;
    if (r.k === 'reply' && !r.v) return null;
    return ['permission', 'question', 'reply', 'message'].includes(r.k) ? r : null;
  }
  // Contract C10: a Notification about a prompt is "message" with sub "permission" (a Yes/No
  // menu) or "elicitation" (an MCP server's form). Only the first gets buttons; the form,
  // and a message that does not say which it is, are answered in the terminal.
  const termOnly = (r) => !!r && r.k === 'message' && r.sub !== 'permission';
  // Contract C8: the prompt the card shows was answered, from this page (its own record)
  // or from anywhere (the Mac's answered_at). The card then shows "Answer sent" and no
  // buttons, and its box writes to Claude as usual: no Esc in front, no `at`.
  function answeredOf(c) {
    const s = c.s;
    if (!s || c.kind !== 'needs') return false;
    const at = s.status_at || 0;
    if (typeof s.answered_at === 'number' && Math.abs(s.answered_at - at) <= 0.001) return true;
    const d = S.decSent.get(c.sid);
    return !!d && d.at === at;
  }
  // answered by this page, as opposed to another device
  const answeredHere = (c) => { const d = S.decSent.get(c.sid); return !!d && !!c.s && d.at === (c.s.status_at || 0); };
  // the card waits for a decision that is still open: what is typed answers it
  const menuOpen = (c) => !!decOf(c) && !answeredOf(c);
  function alwaysTip(a) {
    if (!a) return '';
    if (a.k === 'dir') return t('alwaysDir', a.v);
    if (a.k === 'mode') return t('alwaysEdits');
    if (a.k === 'rule' && a.v) return t('alwaysRule', a.v);
    return t('alwaysAny');
  }
  function picksOf(c) {
    const p = S.decPick.get(c.sid);
    return p && p.at === (c.s.status_at || 0) ? p.picks : [];
  }
  function decHtml(c) {
    const r = decOf(c);
    if (!r) return '';
    const at = c.s.status_at || 0;
    if (answeredOf(c)) {
      // this page's own answer says what it was; one from elsewhere just that it went
      const sent = S.decSent.get(c.sid);
      const what = sent && sent.at === at ? t('decSent', sent.what) : t('decAnswered');
      return `<div class="dec sent"><i class="mk">${icon('check')}</i><span>${esc(what)}</span></div>`;
    }
    // data-at: which prompt these buttons answer, sent with the answer (contract C1)
    const dat = ` data-at="${+at}"`;
    const off = writable(c) || LIVE_DEMO() ? '' : ' disabled';
    const btn = (a, label, attrs = '', cls = '') => `<button class="db${cls}" data-a="${a}"${attrs}${off}>${esc(label)}</button>`;
    const head = (lbl, q) => `<div class="dq"><span class="lbl">${esc(lbl)}</span><span class="q">${esc(q)}</span></div>`;
    if (off || termOnly(r)) {
      // The card cannot type into this session (a chat in Claude's desktop app, or a
      // terminal the bridge does not see), or the prompt is a form only the terminal
      // shows (C10): no buttons, say where to answer instead. The card's Open button
      // (at its top) brings that terminal forward.
      const perm = r.k === 'permission' || (r.k === 'message' && r.sub !== 'elicitation');
      const q = r.k === 'permission' ? (r.v || r.tool || '') : r.k === 'question' ? r.qs.map((x) => x.q).join(' ') : (r.v || '');
      const where = c.s.host === 'claude-app' ? t('decAnswerApp') : t('decAnswerTerm');
      return `<div class="dec ${perm ? 'perm' : 'ask'}"${dat}>${head(perm ? t('decPerm') : t('decQuestion'), q)}` +
        `<div class="opts"><em class="hintm">${esc(where)}</em></div></div>`;
    }
    if (r.k === 'permission' || r.k === 'message') {
      const what = r.k === 'permission' ? (r.v || r.tool || '') : (r.v || '');
      const cmd = r.cmd && r.cmd !== what ? `<code class="cmd">${esc(r.cmd)}</code>` : '';
      return `<div class="dec perm"${dat}>${head(t('decPerm'), what)}${cmd}<div class="opts">` +
        btn('decyes', t('decYes'), '', ' yes') +
        (r.always ? btn('decalways', t('decAlways'), ` title="${esc(alwaysTip(r.always))}"`) : '') +
        btn('decno', t('decNo'), '', ' no') + btn('decnobut', t('decNoBut')) + `</div></div>`;
    }
    if (r.k === 'reply') {
      // class "ask", not "reply": the card's reply area is found as .reply
      return `<div class="dec ask"${dat}>${head(t('decQuestion'), r.v)}<div class="opts">` +
        btn('decsay', t('decYes'), ` data-w="${esc(t('decYes'))}"`, ' yes') +
        btn('decsay', t('decNo'), ` data-w="${esc(t('decNo'))}"`, ' no') + `</div></div>`;
    }
    const qs = r.qs;
    const one = qs.length === 1 && !qs[0].multi;
    const picks = picksOf(c);
    let html = `<div class="dec ques"${dat}>`;
    qs.forEach((q, i) => {
      const mine = picks[i] || [];
      html += head(q.h || t('decQuestion'), q.q) + `<div class="opts">` +
        q.o.map((o, n) => btn('decopt', o.l, ` data-q="${i}" data-o="${n + 1}"` + (o.d ? ` title="${esc(o.d)}"` : ''),
          mine.includes(n + 1) ? ' on' : '')).join('') +
        (one ? btn('decother', t('decOther')) : '') + (q.multi ? `<em class="hintm">${esc(t('decMulti'))}</em>` : '') + `</div>`;
    });
    if (!one) {
      const ready = qs.every((q, i) => (picks[i] || []).length);
      html += `<div class="opts end">${btn('decsubmit', t('decSubmit'), ready ? '' : ' disabled', ' yes')}</div>`;
    }
    return html + `</div>`;
  }
  function decKeys(c) {
    const qs = c.s.reason.qs, picks = picksOf(c), keys = [];
    qs.forEach((q, i) => {
      const mine = (picks[i] || []).slice().sort((a, b) => a - b);
      if (q.multi) { mine.forEach((n) => keys.push(String(n), 150)); keys.push('\x1b[C', 400); }
      else keys.push(String(mine[0]), 400);
    });
    keys.push(qs.length > 1 ? '1' : '\r');
    return keys;
  }
  // Type keys into the session's terminal for an answer chosen on the card. `at` is the
  // prompt the buttons showed: the Mac drops the answer if the session has moved on (C1).
  // The card says "Sent" only once the Mac has the answer: from the phone it can fail.
  function answer(c, keys, what, at) {
    if (demoBlocked()) return false;
    if (!needBridge(c)) return false;
    if (S.inflight.has(c.sid)) return false;
    S.inflight.add(c.sid);
    const mid = newMid(c, null);     // a button's answer: nothing to put back in the box (C9)
    return settle(post({ action: 'send', sid: c.sid, keys, at, mid }), (ok) => {
      S.inflight.delete(c.sid);
      if (ok) {
        S.decSent.set(c.sid, { at, what });
        S.decPick.delete(c.sid); S.decOther.delete(c.sid);
        const m = smeta(c.sid);
        if (m.pausedAt) { delete m.pausedAt; delete m.pauseKind; saveTasks(); }
      } else S.mids.delete(mid);
      renderList();
      return ok;
    });
  }
  function decAction(a, c, b, el) {
    const r = decOf(c);
    // the buttons of a prompt already answered (a second click before the card redrew) do nothing
    if (!r || answeredOf(c) || termOnly(r)) return;
    const box = b.closest('.dec');
    const at = box && box.dataset.at != null ? +box.dataset.at : (c.s.status_at || 0);
    const focusSay = () => {
      const i = $('.say', el);
      // what is typed now answers this prompt
      el._draft = i && i.value.trim() ? { at, dec: true } : null;
      if (i && !i.disabled) i.focus();
    };
    switch (a) {
      case 'decyes': answer(c, ['1'], t('decYes'), at); break;
      case 'decalways': answer(c, ['2'], t('decAlways'), at); break;
      case 'decno': answer(c, ['\x1b'], t('decNo'), at); break;
      case 'decnobut': S.decOther.set(c.sid, at); renderList(); focusSay(); break;
      case 'decsay': settle(sendText(c, b.dataset.w, at, true), () => renderList()); break;
      case 'decother': S.decOther.set(c.sid, at); renderList(); focusSay(); break;
      case 'decopt': {
        const i = +b.dataset.q, n = +b.dataset.o, q = r.qs[i];
        if (r.qs.length === 1 && !q.multi) { answer(c, [String(n)], q.o[n - 1].l, at); break; }
        const cur = S.decPick.get(c.sid);
        const picks = cur && cur.at === at ? cur.picks : [];
        const mine = picks[i] || [];
        picks[i] = q.multi ? (mine.includes(n) ? mine.filter((x) => x !== n) : mine.concat(n)) : [n];
        S.decPick.set(c.sid, { at, picks });
        renderList();
        break;
      }
      case 'decsubmit': {
        const picks = picksOf(c);
        const what = r.qs.map((q, i) => (picks[i] || []).map((n) => q.o[n - 1].l).join(', ')).join(' · ');
        answer(c, decKeys(c), what, at);
        break;
      }
    }
  }

  // The session's plan: the user's request turned into steps, each done, in progress or waiting.
  function planHtml(c) {
    const s = c.s;
    const reqs = (s && s.plan && Array.isArray(s.plan.requests)) ? s.plan.requests.filter((r) => r && Array.isArray(r.items)) : [];
    if (!reqs.length) return '';
    const n = (r) => r.items.filter((x) => x.state === 'done').length;
    const step = (x) => `<li class="st-${esc(x.state)}"><i class="mk">${x.state === 'done' ? icon('check') : ''}</i>` +
      `<span>${esc(x.text)}</span>${x.state === 'doing' ? `<em>${esc(t('stepDoing'))}</em>` : ''}</li>`;
    const block = (r, cls) => `<div class="req ${cls}${r.finished ? ' fin' : ''}">` +
      `<div class="ask"><span class="lbl">${esc(cls === 'cur' ? t('yourAsk') : t('fmtTime', r.t))}</span>` +
      `<span class="q">${esc(r.ask || t('untitled'))}</span><b>${n(r)}/${r.items.length}</b></div>` +
      `<ol class="steps">${r.items.map(step).join('')}</ol></div>`;
    const last = reqs[reqs.length - 1];
    // the toggle: open by default, the choice is kept per session
    const meta = (S.tasks.sessions || {})[c.sid] || {};
    const open = meta.planOpen !== false;
    const doing = last.items.find((x) => x.state === 'doing');
    const pending = last.finished && s.prompt && (s.turn_start || 0) > last.finished + 1 && c.kind === 'running';
    const head = `<button class="plantog${open ? ' on' : ''}" data-a="plan" title="${esc(open ? t('planHide') : t('planShow'))}">` +
      `<span class="chev">${icon('chev')}</span><span class="pl">${esc(t('planSteps'))}</span>` +
      `<b class="${last.finished && !pending ? 'fin' : ''}">${pending ? '…' : `${n(last)}/${last.items.length}`}</b>` +
      (!open ? `<span class="cur">${esc(pending ? t('planPending') : doing ? doing.text : last.finished ? t('planAllDone') : '')}</span>` : '') +
      `</button>`;
    if (!open) return head;
    let h = head;
    // a newer message than the finished plan: show it, its steps are not written yet
    if (pending) {
      h += `<div class="req cur"><div class="ask"><span class="lbl">${esc(t('yourAsk'))}</span>` +
        `<span class="q">${esc(s.prompt)}</span></div><div class="noplan">${esc(t('planPending'))}</div></div>`;
      h += block(last, 'old');
    } else {
      h += block(last, 'cur');
    }
    const older = reqs.slice(0, -1).reverse();
    if (older.length) {
      const on = S.older.has(c.key);
      h += `<button class="olderbtn" data-a="older">${esc(t('olderAsks', older.length))}<span>${on ? '▴' : '▾'}</span></button>`;
      if (on) h += older.map((r) => block(r, 'old')).join('');
    }
    return h;
  }

  // Claude's last reply, the text VS Code shows at the end of a turn: a toggle under the
  // steps, closed by default and kept per session. The app sends the text only when the
  // toggle is open ("reply" -> window.ct.reply), so the board itself stays small.
  function replyOf(c) {
    const s = c.s;
    if (!s || c.kind === 'running' || !s.reply_at) return null;
    // a reply from before the latest prompt belongs to an older turn
    if (s.reply_at < (s.turn_start || 0)) return null;
    return s;
  }
  function askReply(sid, at) {
    if (DEMO) return;
    const a = S.replyAsked.get(sid);
    if (a && a.at === at && Date.now() - a.t < 5000) return;
    S.replyAsked.set(sid, { at, t: Date.now() });
    post({ action: 'reply', sid });
  }
  function replyHtml(c) {
    const s = replyOf(c);
    if (!s) return '';
    const open = !!((S.tasks.sessions || {})[c.sid] || {}).replyOpen;
    const head = `<button class="plantog reptog${open ? ' on' : ''}" data-a="reply" title="${esc(open ? t('replyHide') : t('replyShow'))}">` +
      `<span class="chev">${icon('chev')}</span><span class="pl">${esc(t('replyLbl'))}</span>` +
      `<span class="cur">${esc(t('fmtTime', s.reply_at))}</span></button>`;
    if (!open) return head;
    const got = S.replies.get(c.sid);
    const text = typeof s.reply === 'string' ? s.reply : got && got.at === s.reply_at ? got.text : null;
    if (text == null) {
      askReply(c.sid, s.reply_at);
      return head + `<div class="rbody wait">${esc(t('replyLoading'))}</div>`;
    }
    return head + `<div class="rbody">${text.trim() ? mdCached(text) : esc(t('replyNone'))}</div>`;
  }

  // Light markdown for the reply. The text is escaped first, so nothing in it becomes
  // HTML; links show as underlined words (a click must not move the page anywhere).
  function inlineMd(s) {
    const codes = [];
    s = codeSpans(s, codes, '\u0000');
    // **bold** (a single * may sit inside), __bold__ but never a Python name like __init__
    s = s.replace(/\*\*(?=[^*\s])((?:[^*]|\*(?!\*))+?)(?<=\S)\*\*/g, '<b>$1</b>');
    s = s.replace(/(^|[^\w])__([^_]+?)__(?!\w)/g, (m, a, x) => (/^\w+$/.test(x) ? m : `${a}<b>${x}</b>`));
    s = s.replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<i>$2</i>');
    // [text](url), the url may hold one level of brackets: [a](b(c))
    s = s.replace(/\[([^\][]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, '<u>$1</u>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[+i].code}</code>`);
  }
  // Code spans follow CommonMark: a run of backticks up to the next run of the same
  // length. Each becomes `${mark}n${mark}` and its text goes to `codes`.
  function codeSpans(s, codes, mark) {
    let out = '', i = 0;
    while (i < s.length) {
      const j = s.indexOf('`', i);
      if (j < 0) { out += s.slice(i); break; }
      out += s.slice(i, j);
      let k = j;
      while (s[k] === '`') k++;
      const run = k - j;
      let m = k, end = -1;
      while ((m = s.indexOf('`', m)) >= 0) {
        let e = m;
        while (s[e] === '`') e++;
        if (e - m === run) { end = m; break; }
        m = e;
      }
      if (end < 0) { out += s.slice(j, k); i = k; continue; }
      let code = s.slice(k, end);
      if (code.length > 1 && code[0] === ' ' && code[code.length - 1] === ' ' && /[^ ]/.test(code)) code = code.slice(1, -1);
      codes.push({ code, raw: s.slice(j, end + run) });
      out += `${mark}${codes.length - 1}${mark}`;
      i = end + run;
    }
    return out;
  }
  // A table row's cells: a | inside a code span or written \| does not split a cell.
  function cellsOf(row) {
    const codes = [];
    const s = codeSpans(row.trim().slice(1, -1).replace(/\\\|/g, '\u0002'), codes, '\u0001');
    return s.split('|').map((x) => x.replace(/\u0001(\d+)\u0001/g, (_, i) => codes[+i].raw).replace(/\u0002/g, '|').trim());
  }
  function md(text) {
    // the markers above never come from the text itself
    const lines = esc(text).replace(/[\u0000-\u0002\r]/g, '').split('\n');
    let out = '', para = [], list = null, gap = false;
    const flushPara = () => { if (para.length) out += `<p>${para.map(inlineMd).join('<br>')}</p>`; para = []; };
    const flushList = () => {
      if (list) out += `<${list.tag}>${list.items.map((x) => `<li${x.sub ? ' class="sub"' : ''}` +
        `${x.n != null && !x.sub ? ` value="${x.n}"` : ''}>${inlineMd(x.t)}</li>`).join('')}</${list.tag}>`;
      list = null;
    };
    const flush = () => { flushPara(); flushList(); };
    const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
    const isSep = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l) && l.includes('-');
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      let m;
      if (!ln.trim()) { flushPara(); gap = true; continue; }
      const wasGap = gap;
      gap = false;
      // a fence of three or more ` or ~ ends at a fence of the same kind, at least as long
      const f = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(ln);
      if (f && !(f[2][0] === '`' && f[3].includes('`'))) {
        flush();
        const close = new RegExp(`^ {0,3}\\${f[2][0]}{${f[2].length},}\\s*$`);
        const indent = new RegExp(`^ {0,${f[1].length}}`);
        const code = [];
        while (++i < lines.length && !close.test(lines[i])) code.push(lines[i].replace(indent, ''));
        out += `<pre>${code.join('\n')}</pre>`;
        continue;
      }
      if (isRow(ln)) {
        flush();
        const rows = [];
        for (; i < lines.length && isRow(lines[i]); i++) rows.push(lines[i]);
        i--;
        const head = rows.length > 1 && isSep(rows[1]);
        out += '<table>' + rows.map((r, k) => {
          if (head && k === 1) return '';          // only the second row can be the separator
          const tag = head && k === 0 ? 'th' : 'td';
          return '<tr>' + cellsOf(r).map((x) => `<${tag}>${inlineMd(x)}</${tag}>`).join('') + '</tr>';
        }).join('') + '</table>';
        continue;
      }
      if ((m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(ln))) { flush(); out += `<div class="h">${inlineMd(m[2])}</div>`; continue; }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(ln)) { flush(); out += '<hr>'; continue; }
      if ((m = /^(\s*)([-*+]|(\d+)[.)])\s+(.*)$/.exec(ln))) {
        flushPara();
        const tag = m[3] != null ? 'ol' : 'ul';
        const sub = m[1].length >= 2 && !!list;
        if (!list || (!sub && list.tag !== tag)) { flushList(); list = { tag, items: [] }; }
        list.items.push({ t: m[4], sub, n: m[3] != null ? +m[3] : null });
        continue;
      }
      if ((m = /^\s*&gt;\s?(.*)$/.exec(ln))) { flush(); out += `<blockquote>${inlineMd(m[1])}</blockquote>`; continue; }
      // an indented line right under a list item continues it
      if (list && !wasGap && /^\s{2,}\S/.test(ln)) { list.items[list.items.length - 1].t += ' ' + ln.trim(); continue; }
      flushList();
      para.push(ln.trim());
    }
    flush();
    return out;
  }
  // The open replies are drawn again every second: the same text is not parsed again.
  const mdSeen = new Map();
  function mdCached(text) {
    let h = mdSeen.get(text);
    if (h === undefined) {
      h = md(text);
      if (mdSeen.size > 40) mdSeen.delete(mdSeen.keys().next().value);
      mdSeen.set(text, h);
    }
    return h;
  }

  function makeCard(c) {
    const el = document.createElement('div');
    el.className = 'card';
    el.dataset.key = c.key;
    el.innerHTML = `<div class="tophost"></div><div class="dechost"></div><div class="plan"></div><div class="reply"></div><div class="att"></div>
      <div class="ctrl">
        <button class="cb attach" data-a="attach">${icon('plus')}</button>
        <input class="say" spellcheck="false">
        <button class="cb mic" data-a="mic">${icon('mic')}</button>
        <button class="cb send" data-a="send">${icon('send')}</button>
        <button class="cb go" data-a="go">${icon('play')}</button>
        <button class="cb pause" data-a="pause">${icon('pause')}</button>
        <button class="cb stop" data-a="stop">${icon('stop')}</button>
      </div><div class="note"></div>`;
    return el;
  }
  // the buttons' tips, set again when the language changes (the card itself stays)
  const CTRL_TIPS = [['attach', 'attTip'], ['mic', 'vTip'], ['send', 'tipSend'], ['go', 'tipStart'], ['pause', 'tipPause'], ['stop', 'tipStop']];

  // A card Claude can be written to always shows its text box, steps open or hidden.
  // The mockup screenshot (--demo) keeps the closed look.
  function writable(c) {
    return !BOOT_DEMO && !!c.s && c.kind !== 'closed' && !c.starting && reachable(c);
  }

  function updateCard(el, c) {
    el.className = `card k-${c.kind}${S.open.has(c.key) || writable(c) ? ' open' : ''}` +
      (S.voice.phase !== 'idle' && S.voice.target === c.key ? ' vtarget' : '');
    if (el._lang !== lang) {
      el._lang = lang;
      for (const [a, k] of CTRL_TIPS) $(`[data-a=${a}]`, el).title = t(k);
    }
    if (S.rename !== c.key || !$('.rn', el)) {
      const html = cardTop(c);
      const host = $('.tophost', el);
      if (host._html !== html) { host.innerHTML = html; host._html = html; }
      if (S.rename === c.key) { const i = $('.rn', el); i.focus(); i.select(); }
    }
    const dh = decHtml(c);
    const dc = $('.dechost', el);
    if (dc._html !== dh) { dc.innerHTML = dh; dc._html = dh; }
    const ph = planHtml(c);
    const pl = $('.plan', el);
    if (pl._html !== ph) { pl.innerHTML = ph; pl._html = ph; }
    const rh = replyHtml(c);
    const rp = $('.reply', el);
    if (rp._html !== rh) { rp.innerHTML = rh; rp._html = rh; }
    const cs = ctrlState(c);
    const say = $('.say', el);
    const talking = S.voice.phase !== 'idle' && S.voice.target === c.key;
    say.placeholder = talking ? t('vSpeak') : cs.placeholder;
    say.disabled = !cs.say;
    $('[data-a=mic]', el).disabled = !cs.say && !talking;   // never pulled away mid-press
    $('[data-a=send]', el).disabled = !cs.say;
    $('[data-a=attach]', el).disabled = !cs.say;
    const ah = attHtml(c);
    const at = $('.att', el);
    if (at._html !== ah) { at.innerHTML = ah; at._html = ah; at.classList.toggle('has', !!ah); }
    $('[data-a=go]', el).disabled = !cs.go;
    $('[data-a=pause]', el).disabled = !cs.pause;
    const stop = $('[data-a=stop]', el);
    stop.disabled = !cs.stop;
    if (S.confirm === c.key) { stop.classList.add('confirm'); stop.textContent = t('stopConfirm'); }
    else if (stop.classList.contains('confirm')) { stop.classList.remove('confirm'); stop.innerHTML = icon('stop'); }
    const note = $('.note', el);
    const nt = el._note || cs.note;
    if (note.textContent !== nt) note.textContent = nt;
  }

  let CARDS = new Map();
  function renderList() {
    const list = $('#list');
    if (!list) return;
    if (S.view === 'stats') return renderStats();
    if (S.view === 'timeline') return renderTimeline();
    if (S.view === 'archive') return renderArchive();
    const all = visibleCards();
    renderChips(all);
    const shown = S.view === 'list' && S.filter !== 'all' ? all.filter((c) => chipOf(c.kind) === S.filter) : all;
    CARDS = new Map(shown.map((c) => [c.key, c]));

    // the mail panel's own box stays on top of its list
    let mb = $('.mailbox', list);
    if (S.view === 'mail' && !mb) {
      list.innerHTML = `<div class="mailbox"><div class="mstat"></div>
          <button class="big" data-a="checkmail"></button>
          <div class="cmd"><input class="mailcmd" spellcheck="false">
            <button class="cb send" data-a="mailcmd">${icon('send')}</button></div>
          <div class="hint"></div></div>`;
      mb = $('.mailbox', list);
    }
    if (mb && mb._lang !== lang) {
      mb._lang = lang;
      $('.big', mb).innerHTML = icon('mail') + esc(t('checkMail'));
      $('.mailcmd', mb).placeholder = t('mailCmd');
      $('.cmd .cb', mb).title = t('tipSend');
      $('.hint', mb).textContent = t('mailHint');
    }
    if (S.view === 'mail') renderMailStatus();
    // the setup card (contract C4): on the Mac, at the top of the board, until the hooks are in
    let sc = $('.setupcard', list);
    if (S.view === 'list' && setupShown()) {
      const html = setupHtml();
      if (!sc) { sc = document.createElement('div'); sc.className = 'setupcard'; list.prepend(sc); }
      if (sc._html !== html) { sc.innerHTML = html; sc._html = html; }
    } else if (sc) { sc.remove(); sc = null; }
    let fb = $('.filterbar', list);
    if (S.project && S.view === 'list') {
      const html = `${esc(t('filterOn'))} <b>${esc(S.project)}</b> <button data-a="clearproj">${esc(t('clearFilter'))}</button>`;
      if (!fb) { fb = document.createElement('div'); fb.className = 'filterbar'; list.prepend(fb); }
      if (fb.innerHTML !== html) fb.innerHTML = html;
    } else if (fb) { fb.remove(); fb = null; }

    const existing = new Map($$('.card', list).map((el) => [el.dataset.key, el]));
    const order = [];
    for (const c of shown) {
      let el = existing.get(c.key);
      if (!el) el = makeCard(c);
      existing.delete(c.key);
      updateCard(el, c);
      order.push(el);
    }
    for (const el of existing.values()) el.remove();
    placeCards(list, S.view === 'mail' ? [mb] : [sc, fb], order);
    let empty = $('.empty', list);
    if (!shown.length) {
      const html = S.view === 'mail' ? esc(t('mailEmpty'))
        : `${t('empty')}<br><button class="pbtn" data-a="add">${esc(t('noTasksHint'))}</button>`;
      if (!empty) { empty = document.createElement('div'); empty.className = 'empty'; list.append(empty); }
      if (empty._html !== html) { empty.innerHTML = html; empty._html = html; }
    } else if (empty) empty.remove();
  }

  // Puts the list in order: `heads` (the setup card, the filter bar or the mail box) on
  // top, then the cards. Moving an element that holds the focus would take the focus
  // away (and close the iPhone's keyboard, and end a rename half typed): so the card
  // being typed in stays where it is and the others move around it.
  function placeCards(list, heads, order) {
    heads = heads.filter(Boolean);
    const ae = document.activeElement;
    const F = ae && ae !== document.body ? order.find((el) => el.contains(ae)) : null;
    if (!F) {
      let prev = null;
      for (const el of heads.concat(order)) {
        const want = prev ? prev.nextElementSibling : list.firstElementChild;
        if (want !== el) list.insertBefore(el, want);
        prev = el;
      }
      return;
    }
    const fi = order.indexOf(F);
    let next = F;
    for (let i = fi - 1; i >= 0; i--) {
      if (order[i].nextElementSibling !== next) list.insertBefore(order[i], next);
      next = order[i];
    }
    let prev = F;
    for (let i = fi + 1; i < order.length; i++) {
      if (prev.nextElementSibling !== order[i]) list.insertBefore(order[i], prev.nextElementSibling);
      prev = order[i];
    }
    let at = list.firstElementChild;
    for (const h of heads) {
      if (at !== h) list.insertBefore(h, at);
      at = h.nextElementSibling;
    }
  }

  // ---------------------------------------------------------------- setup (contract C4)
  // The app runs bin/ct-setup and passes its status as state.setup: { ok, items, needed }.
  // While the hooks are missing, a card on top of the board offers to install them.
  const SETUP_ITEMS = { hooks: 'stHooks', statusline: 'stStatusline', 'bridge-vscode': 'stVscode',
    'bridge-cursor': 'stCursor', 'bridge-windsurf': 'stWindsurf', 'ctask-rule': 'stCtask' };
  const setupState = () => (S.data && S.data.setup && typeof S.data.setup === 'object' ? S.data.setup : null);
  const setupShown = () => !REMOTE && !DEMO && !!(setupState() && setupState().needed);
  // the items to show: the last run's result for a while, else the app's status
  function setupItems() {
    const r = S.setupResult && Date.now() - S.setupResult.t < 15000 ? S.setupResult.r : null;
    const items = (r && r.items) || (setupState() && setupState().items) || [];
    return Array.isArray(items) ? items.filter((x) => x && typeof x === 'object') : [];
  }
  function setupList() {
    return `<ul class="stitems">${setupItems().map((it) => `<li class="${it.ok ? 'ok' : 'no'}">` +
      `<i class="mk">${it.ok ? icon('check') : icon('x')}</i><span class="nm">${esc(SETUP_ITEMS[it.id] ? t(SETUP_ITEMS[it.id]) : it.id)}</span>` +
      `${it.detail ? `<span class="dt">${esc(it.detail)}</span>` : ''}</li>`).join('')}</ul>`;
  }
  function setupHtml() {
    const busy = S.setupBusy === 'install';
    return `<div class="sthead">${icon('warn')}<div class="stt"><b>${esc(t('setupTitle'))}</b><span>${esc(t('setupText'))}</span></div></div>` +
      setupList() +
      `<div class="stact"><button class="pbtn primary" data-a="setupinstall"${S.setupBusy ? ' disabled' : ''}>` +
      `${esc(busy ? t('setupInstalling') : t('setupInstall'))}</button></div>`;
  }
  let setupTimer = null;
  function runSetup(op) {
    if (REMOTE || DEMO || S.setupBusy) return;
    S.setupBusy = op;
    post({ action: 'setup', op });
    // no answer in two minutes: let the button be pressed again
    clearTimeout(setupTimer);
    setupTimer = setTimeout(() => { S.setupBusy = null; renderList(); renderSetupRow(); }, 120000);
    renderList(); renderSetupRow();
  }
  // the event { type: "setup", result } after a run
  function onSetup(r) {
    const op = S.setupBusy;
    S.setupBusy = null;
    clearTimeout(setupTimer);
    if (r && typeof r === 'object') {
      S.setupResult = { r, t: Date.now() };
      if (op === 'uninstall') toast(r.ok ? t('setupRemoved') : t('setupRemoveFailed'));
      else toast(r.ok ? t('setupDone') : t('setupFailed'));
    }
    renderList(); renderSetupRow();
  }
  // its row in Settings: the state, install, and remove (asks once more first)
  function setupRowHtml() {
    const st = setupState();
    if (!st) return '';
    const ok = !st.needed;
    const confirm = S.setupConfirm && Date.now() - S.setupConfirm < 4000;
    return `<div class="setrow"><span>${esc(t('sSetup'))}<em class="sstate ${ok ? 'on' : ''}">${esc(ok ? t('setupOk') : t('setupMissing'))}</em></span>` +
      `<span class="sbtns">${ok ? '' : `<button class="pbtn" data-d="setupinstall"${S.setupBusy ? ' disabled' : ''}>${esc(S.setupBusy === 'install' ? t('setupInstalling') : t('setupInstall'))}</button>`}` +
      `<button class="pbtn danger" data-d="setupuninstall"${S.setupBusy ? ' disabled' : ''}>${esc(S.setupBusy === 'uninstall' ? t('setupRemoving') : confirm ? t('setupRemoveSure') : t('setupRemove'))}</button></span></div>` +
      (S.setupResult && Date.now() - S.setupResult.t < 15000 ? setupList() : '');
  }
  function renderSetupRow() {
    const box = $('.setupbox');
    if (!box) return;
    const html = setupRowHtml();
    if (box._html !== html) { box.innerHTML = html; box._html = html; }
  }

  // ---------------------------------------------------------------- mail accounts
  // Google Cloud pages of the one-time setup (in the project the console has open)
  const GC = 'https://console.cloud.google.com/auth/';
  const GP = '';
  const MAIL_STEPS = [['overview', 'mStep1', 'mStep1d'], ['audience', 'mStep2', 'mStep2d'], ['clients', 'mStep3', 'mStep3d']];
  function renderMailStatus() {
    const box = $('.mstat');
    if (!box) return;
    const m = S.mail;
    let h;
    if (DEMO) h = '';
    else if (!m) h = `<div class="mwait">${esc(t('mChecking'))}</div>`;
    else if (!m.script) h = `<div class="mtitle">${esc(t('mNoServer'))}</div>`;
    else if (!m.client) {
      h = `<div class="mtitle">${esc(t('mSetupT'))}</div><div class="msub">${esc(t('mSetupS'))}</div>` +
        MAIL_STEPS.map(([path, k, d], i) => `<div class="mstep"><button class="mlink" data-a="gcloud" data-u="${GC + path + GP}">` +
          `<b>${i + 1}</b>${esc(t(k))}${icon('arrow')}</button><div class="mdesc">${esc(t(d))}</div></div>`).join('') +
        `<button class="mgo" data-a="mailpickkey">${icon('check')}${esc(t('mTakeKey'))}</button><div class="mwait">${esc(t('mWaitKey'))}</div>`;
    } else if (m.busy) {
      h = `<div class="mtitle">${esc(t('mConnecting'))}</div><div class="msub">${esc(t('mAllowHint'))}</div>`;
    } else if (!(m.accounts || []).length) {
      h = `<div class="mtitle">${esc(t('mKeyOk'))}</div>` +
        `<button class="mgo" data-a="mailconnect">${icon('plus')}${esc(t('mConnect'))}</button><div class="msub">${esc(t('mAllowHint'))}</div>`;
    } else {
      h = `<div class="mtitle">${esc(t('mBoxes', m.accounts.length))}</div>` + m.accounts.map((a) => {
        const cls = a.ok === true ? 'ok' : a.ok === false ? 'bad' : 'unk';
        const mm = /^(\d+) messages$/.exec(a.note || '');
        const note = mm ? t('mMsgs', +mm[1]) : (a.note || '');
        return `<div class="acc"><i class="dot ${cls}"></i><span class="addr">${esc(a.address)}</span><span class="an">${esc(note)}</span></div>`;
      }).join('') + `<button class="mmore" data-a="mailconnect">${icon('plus')}${esc(t('mConnectMore'))}</button>`;
    }
    if (m && m.note && !DEMO) h += `<div class="mnote">${esc(m.note)}</div>`;
    if (box._html !== h) { box.innerHTML = h; box._html = h; }
    const ready = DEMO || (m && (m.accounts || []).some((a) => a.ok !== false));
    const big = $('.mailbox .big');
    if (big) { big.disabled = !ready; big.title = ready ? '' : t('mNeedBox'); }
  }
  // while the browser sign-in runs, look again every few seconds
  setInterval(() => {
    if (DEMO || S.view !== 'mail') return;
    const m = S.mail;
    if (!m || m.busy) post({ action: 'mailStatus' });
  }, 4000);

  // ---------------------------------------------------------------- render: footer
  function renderFoot() {
    const el = $('#foot');
    if (!el) return;
    const mode = DEMO ? 'tokens' : (S.settings.footer || 'limit');
    const lim = S.data && S.data.limits;
    let lbl, val, pct;
    if (mode === 'limit' && lim && lim.five_hour) {
      const fh = lim.five_hour;
      const r = fh.resets_at ? new Date(fh.resets_at * 1000).toLocaleTimeString(t('locale'), { hour: '2-digit', minute: '2-digit' }) : '';
      pct = Math.round(fh.used_percentage || 0);
      lbl = t('limitLbl', r);
      val = t('limitVal', pct) + (lim.seven_day ? `<i>${esc(t('weekLbl', Math.round(lim.seven_day.used_percentage || 0)))}</i>` : '');
    } else {
      let used = 0, total = 0;
      for (const c of buildCards()) {
        if (!c.s || c.kind === 'closed') continue;
        if (c.ctx && c.ctx.used) { used += c.ctx.used; total += c.ctx.win || 0; }
      }
      if (DEMO) { used = 79480; total = 300000; }
      pct = total ? Math.round((used / total) * 100) : 0;
      lbl = DEMO ? t('tokensLbl') : t('tokensActive');
      val = `<b>${num(used)}</b> / ${win(total)}<i>(${pct}%)</i>`;
    }
    // the time left: the longest estimate among running cards
    let eta = DEMO ? 16 * 60 : null;
    if (!DEMO) for (const c of buildCards()) if (c.kind === 'running' && c.left != null) eta = Math.max(eta || 0, c.left);
    const etaHtml = eta != null ? `${esc(t('etaLbl'))} <b>~${esc(t('durShort', eta))}</b>` : esc(t('etaNone'));
    const html = `<div class="tok" data-a="footmode" title="${esc(t('footHint'))}">${icon('layers')}<div class="tk">
        <div class="lbl">${esc(lbl)}</div><div class="val">${val}</div>
        <div class="mini"><div style="width:${Math.min(100, pct)}%"></div></div></div></div>
      <div class="eta">${icon('clock')}<span>${etaHtml}</span></div>
      <button class="hbtn gear" data-a="settings" title="${esc(t('settings'))}">${icon('gear')}</button>
      ${feature('wrapup') ? wrapBtn() : ''}`;
    if (el._html !== html) { el.innerHTML = html; el._html = html; }
  }

  // The Wrapup button in the bottom right corner: green when ready, amber while the wrapup
  // runs, red after a failure (a click then opens the report).
  function wrapBtn() {
    const w = S.wrap || {};
    const ph = w.running ? 'running' : (w.phase === 'failed' ? 'failed' : 'idle');
    const tip = ph === 'running' ? (w.text || t('wrapRunning')) : ph === 'failed' ? (w.text || t('wrapFailedTip')) : t('wrapTip');
    const inner = ph === 'running' ? '<i class="spin"></i>' : ph === 'failed' ? icon('x') : icon('play');
    return `<button class="wrapbtn ph-${ph}" data-a="wrapbtn" title="${esc(tip)}">${inner}</button>`;
  }
  function wrapMenu(b) {
    const w = S.wrap || {};
    if (!w.running && w.phase === 'failed') { post({ action: 'wrapupReport' }); return; }
    const items = [{ hd: w.running ? (w.text || t('wrapRunning')) : t('wrapTip') }];
    if (!w.running) items.push({ icon: 'play', label: t('wrapRun'), run: () => {
      if (demoBlocked()) return;
      post({ action: 'wrapup' });
      S.wrap = { phase: 'running', text: t('wrapStarting'), running: true };
      renderFoot();
    } });
    items.push({ icon: 'chart', label: t('wrapReport'), run: () => post({ action: 'wrapupReport' }) }, '-',
      { icon: 'eye', label: t('wrapDesk'), tick: !!S.settings.corner, run: () => { S.settings.corner = !S.settings.corner; saveSettings(); } });
    const r = b.getBoundingClientRect();
    openMenu(items, r.right - 250, r.top - 160);
  }

  // ---------------------------------------------------------------- render: stats
  function renderStats() {
    const list = $('#list');
    if (!S.history) { list.innerHTML = ''; return; }
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    const today = day0.getTime() / 1000;
    const days = [];
    for (let i = 6; i >= 0; i--) days.push(today - i * 86400);
    const H = S.history;
    const turns = H.filter((r) => r.type === 'turn' && r.dur > 0);
    const waits = H.filter((r) => r.type === 'wait' && r.wait > 0);
    const inDay = (r, d) => r.t >= d && r.t < d + 86400;
    const perDay = days.map((d) => turns.filter((r) => inDay(r, d)).reduce((a, r) => a + r.dur, 0));
    const todayTurns = turns.filter((r) => r.t >= today);
    const weekTurns = turns.filter((r) => r.t >= days[0]);
    const todayWaits = waits.filter((r) => r.t >= today);
    const doneTasks = (S.tasks.tasks || []).filter((x) => x.status === 'done' && (x.finished || 0) >= today);
    const avgWait = todayWaits.length ? todayWaits.reduce((a, r) => a + r.wait, 0) / todayWaits.length : null;
    const byProj = {};
    for (const r of weekTurns) { const k = r.project || t('other'); byProj[k] = (byProj[k] || 0) + r.dur; }
    const projRows = Object.entries(byProj).sort((a, b) => b[1] - a[1]).slice(0, 8);
    const maxDay = Math.max(...perDay, 1);
    const maxProj = Math.max(...projRows.map((x) => x[1]), 1);
    const dname = (d) => t('days')[new Date(d * 1000).getDay()];
    const hhmm = (s) => new Date(s * 1000).toLocaleTimeString(t('locale'), { hour: '2-digit', minute: '2-digit' });
    const peak = perDay.indexOf(Math.max(...perDay));
    const cols = days.map((d, i) => {
      const h = Math.round((perDay[i] / maxDay) * 92);
      const label = (i === 6 || i === peak) && perDay[i] > 0 ? `<div class="v">${esc(t('durShort', perDay[i]))}</div>` : '';
      return `<div class="day ${i === 6 ? 'today' : ''}" data-tip="${esc(dname(d))}: ${esc(t('durShort', perDay[i]))}">${label}<div class="col" style="height:${h}px"></div></div>`;
    }).join('');
    const rows = projRows.length ? projRows.map(([k, v]) =>
      `<div class="prow" data-tip="${esc(k)}: ${esc(t('durShort', v))}"><div class="nm">${esc(k)}</div><div class="pb"><div style="width:${(v / maxProj) * 100}%"></div></div><div class="v">${esc(t('durShort', v))}</div></div>`).join('')
      : `<div class="muted">${esc(t('nothing'))}</div>`;
    const fin = [
      ...todayTurns.map((r) => ({ t: r.t, x: r.title || r.project || t('untitled'), d: r.dur })),
      ...doneTasks.map((x) => ({ t: x.finished, x: '✓ ' + x.title, d: x.dur || 0 })),
    ].sort((a, b) => b.t - a.t).slice(0, 25);
    const finHtml = fin.length ? fin.map((r) =>
      `<div class="drow"><span class="w">${esc(hhmm(r.t))}</span><span class="x">${esc(r.x)}</span><span class="d">${esc(dur(r.d))}</span></div>`).join('')
      : `<div class="muted">${esc(t('nothing'))}</div>`;
    const html = `
      <div class="tiles">
        <div class="tile"><div class="n">${todayTurns.length + doneTasks.length}</div><div class="l">${esc(t('replies'))}</div><div class="s">${esc(t('week7', weekTurns.length))}</div></div>
        <div class="tile"><div class="n">${esc(t('durShort', todayTurns.reduce((a, r) => a + r.dur, 0)))}</div><div class="l">${esc(t('claudeTime'))}</div><div class="s">${esc(t('week7', t('durShort', weekTurns.reduce((a, r) => a + r.dur, 0))))}</div></div>
        <div class="tile"><div class="n">${avgWait != null ? esc(t('durShort', avgWait)) : esc(t('noValue'))}</div><div class="l">${esc(t('avgWait'))}</div><div class="s">${esc(todayWaits.length ? t('waitsN', todayWaits.length) : t('noWaits'))}</div></div>
      </div>
      <div class="box"><h3>${esc(t('last7'))}</h3><div class="days">${cols}</div><div class="dlbls">${days.map((d, i) => `<span class="${i === 6 ? 'today' : ''}">${esc(dname(d))}</span>`).join('')}</div></div>
      <div class="box"><h3>${esc(t('byProject'))}</h3>${rows}</div>
      <div class="box"><h3>${esc(t('finishedToday'))}</h3>${finHtml}</div>`;
    if (list._html !== html) { list.innerHTML = html; list._html = html; }
  }

  // ---------------------------------------------------------------- timeline ("Хід роботи")
  // A session's work the way VS Code shows it: the user's messages, each tool call as one
  // line of code (a click shows its input and output), Claude's words, and the answer that
  // ends each turn, with a 👍 / 👎 and a note. The app reads the transcript
  // (app/timeline.swift) only while this view is open: the tail first, then every second
  // what was added ("from"), or an older part ("before") for the "Earlier" button.
  function tlFresh(sid) {
    return { sid: sid || '', req: uid(), ev: [], res: new Map(), start: 0, end: null, more: false, busy: false,
      dead: false, open: new Set(), ver: 0, asked: 0, stick: true, older: false };
  }
  function tlCards() {
    const seen = new Set();
    const cards = buildCards().filter((c) => c.s && c.s.transcript && !seen.has(c.sid) && seen.add(c.sid))
      .sort((a, b) => (RANK[a.kind] - RANK[b.kind]) || ((b.s.updated || 0) - (a.s.updated || 0))).slice(0, 40);
    // a chat opened from the archive is not on the board: it heads the list while it is read
    const a = S.tlArch;
    if (a && !seen.has(a.sid)) cards.unshift({ sid: a.sid, title: a.title || t('untitled'), kind: 'archived', s: { transcript: 'archive' } });
    return cards;
  }
  function openTimeline(sid) {
    sid = sid || (S.tl && S.tl.sid) || ((tlCards()[0] || {}).sid) || '';
    if (!S.tl || S.tl.sid !== sid) S.tl = tlFresh(sid);
    S.tl.stick = true;
    S.view = 'timeline';
    S.tlFrom = null;
    renderAll();
  }
  function tlAsk(mode) {
    const L = S.tl;
    if (!L || DEMO || !L.sid || L.dead) return;
    const m = { action: 'timeline', sid: L.sid, req: L.req, via: REMOTE ? 'phone' : 'mac' };
    if (mode === 'live') m.from = L.end;
    if (mode === 'older') m.before = L.start;
    if (mode !== 'live') L.busy = true;
    L.asked = Date.now();
    post(m);
  }
  function tlGot(d) {
    const L = S.tl;
    if (!d || !L || d.sid !== L.sid || d.req !== L.req) return;
    if (d.reset) { const open = L.open; S.tl = tlFresh(L.sid); S.tl.open = open; renderList(); return; }
    if (d.mode !== 'live') L.busy = false;
    if (d.error) { L.dead = true; L.ver++; renderList(); return; }
    const main = [];
    for (const e of d.events || []) { if (e.k === 'res') L.res.set(e.id, e); else main.push(e); }
    if (d.mode === 'tail') { L.ev = main; L.start = d.start; L.end = d.end; L.more = !!d.more; }
    else if (d.mode === 'older') { L.ev = main.concat(L.ev); L.start = d.start; L.more = !!d.more; L.older = true; }
    else { if (L.end == null || d.start !== L.end) return; L.ev = L.ev.concat(main); L.end = d.end; }
    L.ver++;
    if (S.view === 'timeline') renderList();
  }

  // Which text ends each finished turn, and how long that turn took.
  function tlTurns(ev) {
    const fin = new Map(), ended = new Set();
    let last = null;
    for (const e of ev) {
      if ((e.k === 'user' && !e.mid) || e.k === 'peer' || e.k === 'cmd') last = null;
      else if (e.k === 'text') last = e;
      else if (e.k === 'end') { if (last) { fin.set(last.id, { ms: e.ms, t: e.t }); ended.add(e.id); } last = null; }
    }
    return { fin, ended };
  }

  // One tool call as a line of code: its name, the argument that says what it did, and the
  // longer input shown when the line is opened (an edit as - and + lines).
  const shortPath = (p) => {
    p = String(p || '').replace(/^\/Users\/[^/]+/, '~');
    const parts = p.split('/');
    return parts.length > 6 ? parts.slice(0, 2).join('/') + '/…/' + parts.slice(-3).join('/') : p;
  };
  const nLines = (s) => (s ? String(s).split('\n').length : 0);
  function tlTool(name, inp) {
    inp = inp || {};
    let n = String(name || '?'), a = '', d = '', diff = false;
    const mcp = /^mcp__(.+?)__(.+)$/.exec(n);
    if (mcp) n = mcp[1].replace(/^claude_ai_/, '').replace(/^plugin_[^_]+_/, '').replace(/_/g, ' ') + ' · ' + mcp[2];
    const json = (o) => { try { return JSON.stringify(o, null, 1); } catch (_) { return ''; } };
    const edit = (o, w) => String(o || '').split('\n').map((l) => '- ' + l).concat(String(w || '').split('\n').map((l) => '+ ' + l));
    switch (name) {
      case 'Bash': a = inp.command || ''; d = (inp.description ? '# ' + inp.description + '\n' : '') + (inp.command || ''); break;
      case 'Read': a = shortPath(inp.file_path) + (inp.offset ? `:${inp.offset}${inp.limit ? '-' + (inp.offset + inp.limit) : ''}` : ''); break;
      case 'Edit':
        a = `${shortPath(inp.file_path)}  +${nLines(inp.new_string)} −${nLines(inp.old_string)}`;
        d = edit(inp.old_string, inp.new_string).join('\n'); diff = true; break;
      case 'MultiEdit': {
        const es = inp.edits || [];
        a = `${shortPath(inp.file_path)}  ${t('tlEdits', es.length)}`;
        d = es.map((x) => edit(x.old_string, x.new_string).join('\n')).join('\n\n'); diff = true; break;
      }
      case 'Write': a = `${shortPath(inp.file_path)}  ${t('tlLines', nLines(inp.content))}`; d = inp.content || ''; break;
      case 'NotebookEdit': a = shortPath(inp.notebook_path); d = inp.new_source || ''; break;
      case 'Grep': a = `${inp.pattern || ''}${inp.path ? '  ' + shortPath(inp.path) : ''}${inp.glob ? '  ' + inp.glob : ''}`; break;
      case 'Glob': a = (inp.pattern || '') + (inp.path ? '  ' + shortPath(inp.path) : ''); break;
      case 'WebFetch': a = inp.url || ''; d = inp.prompt || ''; break;
      case 'WebSearch': a = inp.query || ''; break;
      case 'Agent': case 'Task': a = (inp.description || '') + (inp.subagent_type ? ` (${inp.subagent_type})` : ''); d = inp.prompt || ''; break;
      case 'Skill': a = (inp.skill || '') + (inp.args ? ' ' + inp.args : ''); break;
      case 'ToolSearch': a = inp.query || ''; break;
      case 'TodoWrite': a = t('tlItems', (inp.todos || []).length); break;
      case 'SendMessage': a = `${inp.to || ''}: ${inp.message || ''}`; d = inp.message || ''; break;
      case 'AskUserQuestion': {
        const q = inp.questions || [];
        a = ((q[0] && q[0].question) || '') + (q.length > 1 ? `  +${q.length - 1}` : '');
        d = q.map((x) => (x.question || '') + '\n' + (x.options || []).map((o) => '  • ' + (o.label || '')).join('\n')).join('\n\n');
        break;
      }
      default: { const s = json(inp); a = s.replace(/\s+/g, ' ').slice(0, 300); d = s; }
    }
    a = String(a);
    const nl = a.indexOf('\n');
    if (nl >= 0) a = a.slice(0, nl) + ' …';
    return { n, a, d: String(d || ''), diff };
  }

  function tlKind(c) {
    return ({ running: t('chipRun'), error: t('chipRun'), completed: t('chipDone'), needs: t('chipNeed'),
      waiting: t('chipWait'), idle: t('chipWait'), paused: t('chipWait'), closed: t('tlClosed'), archived: t('archTitle') })[c.kind] || '';
  }

  function tlHtml(L, mode, running) {
    if (L.dead) return `<div class="tl-empty">${esc(t('tlMissing'))}</div>`;
    if (L.end == null) return `<div class="tl-empty">${esc(t('tlLoading'))}</div>`;
    if (!L.ev.length) return `<div class="tl-empty">${esc(t('tlEmpty'))}</div>`;
    const answers = mode === 'answers';
    const { fin, ended } = tlTurns(L.ev);
    const rates = ((S.tasks.sessions || {})[L.sid] || {}).rate || {};
    let lastEnd = -1;
    L.ev.forEach((e, i) => { if (e.k === 'end') lastEnd = i; });
    let h = L.more ? `<button class="tlmore" data-a="tlmore">${esc(L.busy ? t('tlLoading') : t('tlEarlier'))}</button>` : '';
    L.ev.forEach((e, i) => {
      const open = L.open.has(e.id);
      const at = `<span class="tm">${esc(t('fmtTime', e.t))}</span>`;
      switch (e.k) {
        case 'user': case 'peer': case 'cmd': {
          const who = e.k === 'peer' ? t('tlPeer', e.name || '') : e.k === 'cmd' ? t('tlCmd') : e.mid ? t('tlYouMid') : t('tlYou');
          h += `<div class="tl-u ${e.k}${e.mid ? ' mid' : ''}${open ? ' open' : ''}" data-a="tlx" data-id="${esc(e.id)}">` +
            `<div class="tl-h"><span>${esc(who)}</span>${at}</div><div class="tl-ut">${esc(e.text)}</div></div>`;
          break;
        }
        case 'text': {
          const f = fin.get(e.id);
          if (f) {
            const r = rates[e.id] || {};
            h += `<div class="tl-fin"><div class="tl-fh"><span>${esc(t('replyLbl'))}</span>` +
              `<span class="tm">${esc(t('fmtTime', e.t))} · ${esc(dur(f.ms / 1000))}</span></div>` +
              `<div class="tl-md">${md(e.text)}</div><div class="tl-rate">` +
              `<button class="tlr up${r.v === 1 ? ' on' : ''}" data-a="tlrate" data-v="1" data-id="${esc(e.id)}" title="${esc(t('tlGood'))}">👍</button>` +
              `<button class="tlr down${r.v === -1 ? ' on' : ''}" data-a="tlrate" data-v="-1" data-id="${esc(e.id)}" title="${esc(t('tlBad'))}">👎</button>` +
              (r.v ? `<input class="tlnote" data-id="${esc(e.id)}" value="${esc(r.note || '')}" placeholder="${esc(t('tlNote'))}" spellcheck="false">`
                : `<span class="tl-ask">${esc(t('tlRateAsk'))}</span>`) + '</div></div>';
          } else if (!answers) {
            h += `<div class="tl-t"><span class="tl-dot"></span><div class="tl-md">${md(e.text)}</div></div>`;
          }
          break;
        }
        case 'tool': {
          if (answers) break;
          const r = L.res.get(e.id);
          const st = r ? (r.err ? 'err' : 'ok') : running && i > lastEnd ? 'run' : 'none';
          const x = tlTool(e.name, e.inp);
          h += `<div class="tl-tool ${st}${open ? ' open' : ''}" data-a="tlx" data-id="${esc(e.id)}" title="${esc(t('tlOpen'))}">` +
            `<span class="tl-dot"></span><b>${esc(x.n)}</b><code>${esc(x.a)}</code></div>`;
          if (open) {
            let io = '';
            if (x.d && x.d !== x.a) {
              io += x.diff
                ? `<div class="tl-in">${x.d.split('\n').map((l) => `<span class="${l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}">${esc(l)}</span>`).join('\n')}</div>`
                : `<div class="tl-in">${esc(x.d)}</div>`;
            }
            io += r ? `<div class="tl-res${r.err ? ' err' : ''}">${esc(r.out || t('tlNoOut'))}${r.cut ? `\n<span class="tl-cut">${esc(t('tlCut', r.n))}</span>` : ''}</div>`
              : `<div class="tl-res wait">${esc(st === 'run' ? t('tlRunning') : t('tlNoRes'))}</div>`;
            h += `<div class="tl-io">${io}</div>`;
          }
          break;
        }
        case 'end': if (!answers && !ended.has(e.id)) h += `<div class="tl-end">${esc(t('tlEnd', dur(e.ms / 1000)))}</div>`; break;
        case 'note': if (!answers) h += `<div class="tl-note">${esc(e.what === 'interrupt' ? t('tlInterrupted') : t('tlAgentDone') + (e.text ? ': ' + e.text : ''))}</div>`; break;
        case 'compact': h += `<div class="tl-sep">${esc(t('tlCompact'))}</div>`; break;
        default: break;
      }
    });
    return h;
  }

  function renderTimeline() {
    const list = $('#list');
    if (!list) return;
    if (!S.tl) S.tl = tlFresh((tlCards()[0] || {}).sid);
    const L = S.tl;
    const cards = tlCards();
    const card = cards.find((c) => c.sid === L.sid);
    const running = !!card && card.kind === 'running';
    let bar = $('.tlbar', list), body = $('.tlbody', list);
    if (!bar || !body) { list.innerHTML = '<div class="tlbar"></div><div class="tlbody"></div>'; bar = $('.tlbar', list); body = $('.tlbody', list); }
    const opts = cards.map((c) => `<option value="${esc(c.sid)}"${c.sid === L.sid ? ' selected' : ''}>${esc(c.title)}${tlKind(c) ? ' · ' + esc(tlKind(c)) : ''}</option>`).join('');
    const barHtml = `<select class="tlsel">${opts || `<option>${esc(t('tlNoSessions'))}</option>`}</select>` +
      (running ? `<span class="tl-live"><i></i>${esc(t('tlLive'))}</span>` : '');
    const sel = $('.tlsel', bar);
    if (bar.dataset.k !== barHtml && !(sel && document.activeElement === sel)) { bar.innerHTML = barHtml; bar.dataset.k = barHtml; }

    // ask for the tail once, then every second for what was added
    if (L.end == null) { if (!L.busy || Date.now() - L.asked > 8000) tlAsk('tail'); }
    else if (Date.now() - L.asked > 900) tlAsk('live');

    const mode = S.tlMode || 'all';
    // a rating given on the other device redraws too
    const key = [L.ver, mode, lang, running, L.busy, JSON.stringify(((S.tasks.sessions || {})[L.sid] || {}).rate || {})].join('|');
    if (body.dataset.k === key) return;
    // never redraw under a note being typed: it is drawn when the box is left
    const ae = document.activeElement;
    if (ae && ae.classList && ae.classList.contains('tlnote') && body.contains(ae)) return;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    const h0 = list.scrollHeight, top0 = list.scrollTop;
    body.innerHTML = tlHtml(L, mode, running);
    body.dataset.k = key;
    if (L.stick || atBottom) { list.scrollTop = list.scrollHeight; if (L.ev.length) L.stick = false; }
    else if (L.older) list.scrollTop = top0 + (list.scrollHeight - h0);
    L.older = false;
  }

  function tlRate(id, v) {
    const L = S.tl;
    if (!L || DEMO) return;
    const m = smeta(L.sid);
    m.rate = m.rate || {};
    const old = m.rate[id];
    if (old && old.v === v) delete m.rate[id];
    else {
      // keep the request it answered, so a rating still makes sense on its own later
      let q = '';
      for (const e of L.ev) { if (e.id === id) break; if (e.k === 'user' && !e.mid) q = e.text; }
      m.rate[id] = { v, note: (old && old.note) || '', at: now(), q: String(q).slice(0, 200) };
    }
    holdRate(L.sid, m.rate);
    saveTasks();
    L.ver++;
    renderList();
    if (m.rate[id] && !old) { const i = $(`.tlnote[data-id="${CSS.escape(id)}"]`); if (i) i.focus(); }
  }
  function tlNote(inp) {
    const L = S.tl;
    if (!L || DEMO) return;
    const m = smeta(L.sid);
    const r = m.rate && m.rate[inp.dataset.id];
    if (!r || r.note === inp.value.trim()) return;
    r.note = inp.value.trim();
    holdRate(L.sid, m.rate);
    saveTasks();
  }
  // The board brings tasks.json back every second, and a copy read just before the save
  // can arrive after it: keep the ratings just given for a few seconds so they stay put.
  function holdRate(sid, rate) { S.rateHold = { sid, rate: JSON.parse(JSON.stringify(rate)), until: Date.now() + 4000 }; }
  function keepHeldRate() {
    const h = S.rateHold;
    if (!h) return;
    if (Date.now() > h.until) { S.rateHold = null; return; }
    smeta(h.sid).rate = h.rate;
  }

  function renderAll() {
    renderShell();
    renderList();
    renderFoot();
  }

  // ---------------------------------------------------------------- menus
  // ---------------------------------------------------------------- archive
  // Finished chats the user sent away from the board. The Mac keeps them (archive.json, and
  // a copy of each transcript, since the hook deletes a session's file two days after it
  // ends and Claude Code its transcript after 30). The board leaves out a chat whose id is
  // in the Mac's `archived` list; the view asks for the whole list when it opens and after
  // each change. A chat comes back to the board when it is still open, else it continues
  // with `claude --resume` in a new terminal; one that is written to again comes back by
  // itself (the Mac drops it from the archive).
  function isArchived(sid) {
    if (!sid) return false;
    if (((S.data && S.data.archived) || {})[sid] != null) return true;
    const at = S.archLocal.get(sid);
    return at != null && (DEMO || Date.now() - at < 5000);   // until the Mac's next board says so
  }
  // the session of a card: its own, or the newest one its task started
  function archSid(c) {
    if (c.sid) return c.sid;
    if (!c.task) return '';
    const s = ((S.data && S.data.sessions) || []).filter((x) => x.task_id === c.task.id)
      .sort((a, b) => (b.created || 0) - (a.created || 0))[0];
    return s ? s.session_id : '';
  }
  // anything finished or waiting can go; a chat Claude is working in cannot
  function canArchive(c) { return !!archSid(c) && c.kind !== 'running' && c.kind !== 'error' && !c.starting; }
  // closed chats with something in them (empty ones never show on the board either)
  function closedChats() {
    return buildCards().filter((c) => c.kind === 'closed' && c.s && (c.task || c.s.prompt || c.s.title || c.s.last_message || (c.s.sl && c.s.sl.session_name)));
  }
  function archiveCards(cards) {
    let n = 0, tasks = false;
    for (const c of cards) {
      const sid = archSid(c);
      if (!sid) continue;
      if (!DEMO) post({ action: 'archive', sid, card: { title: c.title || '', project: c.project || '', cwd: c.cwd || '',
        taskId: c.task ? c.task.id : '', tokens: (c.ctx && c.ctx.used) || 0 } });
      S.archLocal.set(sid, Date.now());
      // a task's card leaves the queue with its chat; the archive keeps the chat
      if (c.task) { S.tasks.tasks = (S.tasks.tasks || []).filter((x) => x.id !== c.task.id); tasks = true; }
      n++;
    }
    if (!n) return;
    if (tasks) saveTasks();
    S.arch = null;
    renderList();
    toast(n === 1 ? t('toastArchived') : t('toastArchivedN', n));
  }
  function openArchive() {
    S.view = 'archive';
    S.archSure = null;
    if (DEMO) S.arch = S.arch || demoArchive();
    else { S.archAsked = Date.now(); post({ action: 'archiveList' }); }
    renderAll();
  }
  function archEntry(sid) { return ((S.arch && S.arch.items) || []).find((e) => e.sid === sid); }
  // the entry leaves the list at once; the Mac's answer (`list: true`) follows
  function archDrop(sid) {
    if (S.arch) {
      const n = S.arch.items.length;
      S.arch.items = S.arch.items.filter((e) => e.sid !== sid);
      if (S.arch.items.length < n) S.arch.total = Math.max(0, (S.arch.total || n) - 1);
      S.archVer++;
    }
    S.archLocal.delete(sid);
  }
  function archRestore(sid) {
    const e = archEntry(sid);
    if (!e || !e.resumable) return;
    if (!DEMO) post({ action: 'archiveResume', sid, list: true });
    archDrop(sid);
    renderList();
    toast(t('toastResuming'));
  }
  function archBack(sid) {
    if (!DEMO) post({ action: 'unarchive', sid, list: true });
    archDrop(sid);
    renderList();
    toast(t('toastUnarchived'));
  }
  function archDelete(sid) {
    if (S.archSure !== sid) {
      // the first press asks; the second, within 4 s, deletes
      S.archSure = sid;
      clearTimeout(S.archSureT);
      S.archSureT = setTimeout(() => { S.archSure = null; renderList(); }, 4000);
      renderList();
      return;
    }
    S.archSure = null;
    // a chat whose session file is still there would come back to the board: it stays hidden
    if (((S.data && S.data.archived) || {})[sid] != null) { smeta(sid).hidden = true; saveTasks(); }
    if (!DEMO) post({ action: 'archiveDelete', sid, list: true });
    archDrop(sid);
    renderList();
    toast(t('toastArchDeleted'));
  }
  function archLog(sid) {
    const e = archEntry(sid);
    if (!e) return;
    S.tlArch = e;
    S.tl = tlFresh(sid);
    S.view = 'timeline';
    S.tlFrom = 'archive';
    renderAll();
  }
  function archItems() {
    const items = (S.arch && S.arch.items) || [];
    const words = S.archQ.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return items;
    return items.filter((e) => {
      const h = [e.title, e.project, e.prompt, e.last, e.cwd].filter(Boolean).join(' ').toLowerCase();
      return words.every((w) => h.includes(w));
    });
  }
  function archDay(ts) {
    const d = new Date(ts * 1000), n = new Date();
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(n) - day(d)) / 86400000);
    if (diff === 0) return t('today');
    if (diff === 1) return t('archYesterday');
    const o = { weekday: 'short', day: 'numeric', month: 'long' };
    if (d.getFullYear() !== n.getFullYear()) o.year = 'numeric';
    return d.toLocaleDateString(t('locale'), o);
  }
  function archWhen(ts) {
    const d = new Date(ts * 1000);
    return d.toLocaleDateString(t('locale'), { day: 'numeric', month: 'short' }) + ', ' +
      d.toLocaleTimeString(t('locale'), { hour: '2-digit', minute: '2-digit' });
  }
  function archHtml() {
    if (!S.arch) return `<div class="tl-empty">${esc(t('tlLoading'))}</div>`;
    const all = S.arch.items || [];
    if (!all.length) return `<div class="arc-empty">${icon('archive')}<div>${esc(t('archEmpty'))}</div></div>`;
    const total = Math.max(S.arch.total || 0, all.length);
    let h = `<div class="arc-count">${esc(t('archCount', total))}${total > all.length ? ' · ' + esc(t('archNewest', all.length)) : ''}</div>`;
    const items = archItems();
    if (!items.length) return h + `<div class="tl-empty">${esc(t('archNone'))}</div>`;
    let day = null;
    for (const e of items) {
      const d = archDay(e.at || 0);
      if (d !== day) { day = d; h += `<div class="arc-day">${esc(d)}</div>`; }
      const sid = esc(e.sid);
      const meta = [e.created ? t('archStarted', archWhen(e.created)) : '',
        e.alive ? t('archOpenNow') : e.ended ? t('archEnded', archWhen(e.ended)) : ''].filter(Boolean).join(' · ');
      const restore = e.alive
        ? `<button class="abtn main" data-a="arback" data-sid="${sid}" title="${esc(t('archToBoardTip'))}">${icon('retry')}${esc(t('archToBoard'))}</button>`
        : `<button class="abtn main" data-a="arres" data-sid="${sid}"${e.resumable ? '' : ' disabled'} title="${esc(e.resumable ? t('archRestoreTip') : t('archGone'))}">${icon('play')}${esc(t('archRestore'))}</button>`;
      const sure = S.archSure === e.sid;
      const last = String(e.last || '').replace(/[*_`#>|]+/g, '').replace(/\s+/g, ' ').trim();
      h += `<div class="arc" data-sid="${sid}">
          <div class="arc-head"><b>${esc(e.title || t('untitled'))}</b>${e.project ? `<span class="arc-proj">${esc(e.project)}</span>` : ''}</div>
          ${e.prompt ? `<div class="arc-ask">${esc(firstLine(e.prompt))}</div>` : ''}
          ${last ? `<div class="arc-last">${esc(last.slice(0, 400))}</div>` : ''}
          ${meta ? `<div class="arc-meta">${esc(meta)}</div>` : ''}
          <div class="arc-btns">${restore}
            ${e.resumable ? `<button class="abtn" data-a="arlog" data-sid="${sid}">${icon('code')}${esc(t('tlTitle'))}</button>` : ''}
            <span class="sp"></span>
            <button class="abtn del${sure ? ' sure' : ''}" data-a="ardel" data-sid="${sid}" title="${esc(t('archDelete'))}">${icon('trash')}${sure ? esc(t('archSure')) : ''}</button>
          </div></div>`;
    }
    return h;
  }
  function renderArchive() {
    const list = $('#list');
    if (!list) return;
    // asked when the view opened; again if no answer came (the phone may have missed it)
    if (!DEMO && !S.arch && Date.now() - (S.archAsked || 0) > 5000) { S.archAsked = Date.now(); post({ action: 'archiveList' }); }
    let top = $('.arctop', list), body = $('.arcbody', list);
    if (!top || !body) {
      list.innerHTML = '<div class="arctop"><input class="arsearch" type="search" spellcheck="false" autocomplete="off"></div><div class="arcbody"></div>';
      top = $('.arctop', list); body = $('.arcbody', list);
    }
    const inp = $('.arsearch', top);
    if (inp.placeholder !== t('archSearch')) inp.placeholder = t('archSearch');
    if (document.activeElement !== inp && inp.value !== S.archQ) inp.value = S.archQ;
    top.hidden = !(S.arch && S.arch.items.length);
    const key = [S.archVer, !!S.arch, S.archQ, lang, S.archSure].join('|');
    if (body.dataset.k === key) return;
    body.dataset.k = key;
    body.innerHTML = archHtml();
  }
  function demoArchive() {
    const T0 = DEMO_NOW;
    return { total: 3, items: [
      { sid: 'a1', at: T0 - 3600, title: 'Landing page copy', project: 'Website', prompt: 'Rewrite the hero section of the pricing page',
        last: 'The new hero is in place: shorter headline, one call to action, and the price table moved up.', created: T0 - 9000, ended: T0 - 4000, resumable: true },
      { sid: 'a2', at: T0 - 90000, title: 'Fix the build on CI', project: 'Mobile app', prompt: 'The deploy fails on the lint step',
        last: 'Lint passes now; two unused imports removed and the config updated.', created: T0 - 99000, alive: true, resumable: true },
      { sid: 'a3', at: T0 - 400000, title: 'Research: voice models', prompt: 'Compare on-device dictation engines',
        last: 'Apple on-device is good enough for short commands; Whisper is better for long dictation.', created: T0 - 420000, ended: T0 - 410000, resumable: false },
    ] };
  }

  function closeMenu() { const m = $('.menu'); if (m) m.remove(); S.menu = null; }
  function openMenu(items, x, y) {
    closeMenu();
    const m = document.createElement('div');
    m.className = 'menu';
    m.innerHTML = items.map((it, i) => {
      if (it === '-') return '<div class="sep"></div>';
      if (it.hd) return `<div class="hd">${esc(it.hd)}</div>`;
      return `<div class="mi ${it.danger ? 'danger' : ''}" data-i="${i}">${it.icon ? icon(it.icon) : ''}<span>${esc(it.label)}</span>${it.tick ? `<span class="tick">${icon('check')}</span>` : ''}${it.sub ? '<span class="arrow">›</span>' : ''}</div>`;
    }).join('');
    document.body.append(m);
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
    m.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
    m.addEventListener('click', (e) => {
      const mi = e.target.closest('.mi');
      if (!mi) return;
      const it = items[+mi.dataset.i];
      e.stopPropagation();
      if (it.sub) { const rr = mi.getBoundingClientRect(); openMenu(it.sub(), rr.left + 20, rr.top); return; }
      closeMenu();
      it.run && it.run();
    });
    S.menu = m;
  }

  function projectItems(current, set) {
    const pj = ((S.data && S.data.projects && S.data.projects.projects) || []).filter((p) => !p.archived);
    pj.sort((a, b) => ((a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1)) || a.title.localeCompare(b.title));
    return [{ label: t('mNoProject'), tick: !current, run: () => set(null) }, '-',
      ...pj.map((p) => ({ label: p.title, tick: current === p.title, run: () => set(p.title) }))];
  }

  function cardMenu(c, x, y) {
    const items = [];
    const setProject = (p) => {
      const tk = cur(c.task);
      if (tk) { tk.project = p; if (!tk.cwdSet) tk.cwd = projectPath(p) || tk.cwd; }
      else smeta(c.sid).project = p;
      saveTasks(); renderList();
    };
    // the phone cannot bring a terminal forward or open a folder, so those stay Mac-only
    if (!REMOTE && c.s && c.kind !== 'closed') items.push({ icon: 'term', label: t('mOpen'), run: () => focusCard(c) });
    if (c.type === 'task' && !c.s && c.task.status !== 'done') items.push({ icon: 'play', label: t('mStart'), run: () => startTask(c.task) });
    if (c.s && c.s.transcript) items.push({ icon: 'code', label: t('tlTitle'), run: () => openTimeline(c.sid) });
    if (c.s && c.kind === 'closed') items.push({ icon: 'play', label: t('resumeSession'), run: () => resumeSession(c) });
    items.push({ icon: 'pencil', label: t('mRename'), run: () => { S.rename = c.key; renderList(); } });
    if (c.task) items.push({ icon: 'pencil', label: t('mEdit'), run: () => editTask(c.task) });
    items.push({ icon: 'tag', label: t('mProject'), sub: () => projectItems(c.project, setProject) });
    if (!REMOTE && c.cwd) items.push({ icon: 'folder', label: t('mFolder'), run: () => post({ action: 'openFolder', path: c.cwd }) });
    if (c.s && reachable(c) && (c.kind === 'running' || c.kind === 'needs')) items.push({ icon: 'pause', label: t('mPause'), run: () => pause(c) });
    const arch = canArchive(c) ? [{ icon: 'archive', label: t('mArchive'), run: () => archiveCards([c]) }] : [];
    if (c.task) {
      items.push('-', ...arch);
      if (c.task.status === 'done') items.push({ icon: 'retry', label: t('mReopen'), run: () => { const tk = cur(c.task); tk.status = 'queued'; tk.syncedAt = now(); saveTasks(); renderList(); } });
      else items.push({ icon: 'check', label: t('mDone'), run: () => markDone(c.task) });
      items.push({ icon: 'trash', label: t('mDelete'), danger: true, run: () => deleteTask(c.task) });
    } else {
      items.push('-', ...arch, { icon: 'hide', label: t('mHide'), run: () => { smeta(c.sid).hidden = true; saveTasks(); renderList(); } });
    }
    openMenu(items, x, y);
  }

  function headerMenu(x, y) {
    const hidden = Object.values(S.tasks.sessions || {}).filter((m) => m.hidden).length;
    const doneN = (S.tasks.tasks || []).filter((x) => x.status === 'done').length;
    const items = [
      { icon: 'plus', label: t('mAdd'), run: () => editTask(null) },
      ...(feature('mail') ? [{ icon: 'mail', label: t('mMail'), run: () => { S.view = 'mail'; post({ action: 'mailStatus' }); renderAll(); } }] : []),
      '-',
      { icon: 'filter', label: t('mFilter'), sub: () => [{ label: t('mAll'), tick: !S.project, run: () => { S.project = null; renderList(); } }, '-',
        ...projectsInUse().map((p) => ({ label: p, tick: S.project === p, run: () => { S.project = p; S.view = 'list'; renderAll(); } }))] },
      { icon: 'eye', label: t('mShowClosed'), tick: !!S.settings.showClosed, run: () => { S.settings.showClosed = !S.settings.showClosed; saveSettings(); renderList(); } },
    ];
    if (hidden) items.push({ icon: 'eye', label: t('hiddenN', hidden), run: () => { for (const m of Object.values(S.tasks.sessions)) delete m.hidden; saveTasks(); renderList(); } });
    const closed = closedChats();
    if (closed.length) items.push({ icon: 'archive', label: t('mArchiveClosed', closed.length), run: () => archiveCards(closed) });
    if (doneN) items.push({ icon: 'broom', label: t('mClear'), run: () => { S.tasks.tasks = S.tasks.tasks.filter((x) => x.status !== 'done'); saveTasks(); renderList(); } });
    items.push('-');
    if (!BOOT_DEMO) items.push({ icon: 'eye', label: t('mDemo'), tick: DEMO, run: () => setDemo(!DEMO) });
    items.push({ icon: 'gear', label: t('mSettings'), run: openSettings });
    openMenu(items, x, y);
  }

  function projectsInUse() {
    const set = new Set();
    for (const c of buildCards()) if (c.project) set.add(c.project);
    return [...set].sort((a, b) => a.localeCompare(b));
  }

  // ---------------------------------------------------------------- actions
  let toastTimer = null;
  // ----- the phone: a buzz and a line when Claude waits, as the Mac's notifications -----
  // The same changes as notifyChanges() in app/main.swift: a session starts waiting for an
  // answer, fails, or finishes a turn that took a minute or more. Only while the page is
  // open: a closed iPhone app hears nothing (that needs Apple's paid push service).
  let alertPrev = null;   // sid -> its state at the last update
  const ALERT_RANK = { wait: 0, error: 1, done: 2 };
  function phoneAlerts() {
    if (!REMOTE || DEMO) return;
    const cards = buildCards().filter((c) => c.sid);
    const prev = alertPrev;
    alertPrev = new Map(cards.map((c) => [c.sid, c.st]));
    if (!prev || (S.settings.phoneAlerts ?? DEF.phoneAlerts) === false) return;
    let pick = null;
    for (const c of cards) {
      if (prev.get(c.sid) === c.st) continue;
      const s = c.s || {};
      const kind = c.st === 'needs_input' ? 'wait' : c.st === 'error' ? 'error'
        : c.st === 'done' && s.turn_start && s.turn_end && s.turn_end - s.turn_start >= 60 ? 'done' : null;
      if (kind && (!pick || ALERT_RANK[kind] < ALERT_RANK[pick.kind])) pick = { kind, c };
    }
    if (!pick) return;
    if (NATIVE) phone.postMessage({ action: 'haptic', kind: pick.kind });
    toast(t({ wait: 'alWait', error: 'alError', done: 'alDone' }[pick.kind]) + ' · ' + pick.c.title);
  }
  // The iPhone app's own settings: the screen kept on, and the text size (its page zoom).
  let phoneSent = '';
  function phoneApply() {
    if (!NATIVE) return;
    const m = { action: 'phoneSettings', awake: !!(S.settings.phoneAwake ?? DEF.phoneAwake),
      zoom: +(S.settings.phoneScale ?? DEF.phoneScale) || 1 };
    const k = JSON.stringify(m);
    if (k === phoneSent) return;
    phoneSent = k;
    phone.postMessage(m);
  }

  function toast(msg, demo) {
    // the demo notice outranks the simulated "Paused" or "Stopped" that follows it
    if (!demo && Date.now() - demoToastAt < 150) return;
    let el = $('.toast');
    if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.append(el); }
    el.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), Math.max(2600, msg.length * 60));
  }
  // Says why the card cannot type into its session, naming the app it runs in (C5).
  function needBridge(c) {
    if (DEMO || reachable(c)) return true;
    const s = c.s || {};
    const app = hostName(s);
    // an editor without a window that reports to the app: its bridge is not running
    const editor = EDITORS.includes(s.host || 'vscode');
    const open = windowsOf().some((w) => appName(w.app) === app);
    toast(editor && !open ? t('noBridge', app) : t('unreachable', app));
    return false;
  }

  function focusCard(c) {
    if (c.s) post({ action: 'focus', sid: c.sid });
    else if (c.task) post({ action: 'focusTask', taskId: c.task.id });
  }
  // What goes to the terminal: a list of key strings, numbers are pauses in ms.
  // A permission prompt and a question are menus: a number picks an option. Once the
  // card's prompt is answered (C8) the words go to Claude as they are: Esc in front of
  // them would interrupt the tool just approved, and "ok" would type a stray "1".
  const menuWaits = (c) => {
    const r = c.s && c.s.reason;
    return c.kind === 'needs' && !!r && ['permission', 'question', 'message'].includes(r.k) && !answeredOf(c);
  };
  function keysFor(c, text) {
    const r = c.s && c.s.reason;
    if (!menuWaits(c)) return [text, 250, '\r'];
    if (termOnly(r)) return null;                 // a form only the terminal shows (C10)
    const qs = r.k === 'question' && Array.isArray(r.qs) ? r.qs : [];
    // the option after the last one: "Type something else"
    const other = () => (qs.length === 1 && !qs[0].multi ? [String(qs[0].o.length + 1), 400, text, 300, '\r'] : null);
    // After "No, but…" or "Other…" the box holds words for Claude, whatever they are:
    // "ok" or "2" typed there is never taken for a button.
    if (S.decOther.get(c.sid) === (c.s.status_at || 0)) return r.k === 'question' ? other() : ['\x1b', 700, text, 250, '\r'];
    if (/^[1-9]$/.test(text)) return [text];   // a menu takes the number at once
    if (r.k === 'question') return other();
    const low = text.toLowerCase();
    if (['так', 'да', 'yes', 'y', 'ok', 'ок', '+', 'дозволити', 'allow'].includes(low)) return ['1'];
    if (['ні', 'нет', 'no', 'n', '-', 'deny'].includes(low)) return ['\x1b'];
    return ['\x1b', 700, text, 250, '\r'];          // "no, and do this instead"
  }
  // ---------------------------------------------------------------- message ids (C9)
  // Every action that types into a session carries `mid`, a short random id. When the Mac
  // drops one (the prompt changed, or another device answered it first) its stale event
  // echoes that id, and the page puts back exactly the words of that action: typed or
  // spoken words, never a button's word (a button records no text). The Mac sends no word
  // when it types an action, so an id is kept until its stale event comes, its send fails,
  // or MID_KEEP has passed (a phone in the background gets the event when it wakes).
  const MID_KEEP = 10 * 60 * 1000;
  const rnd32 = () => (window.crypto && crypto.getRandomValues ? crypto.getRandomValues(new Uint32Array(1))[0]
    : Math.floor(Math.random() * 4294967296)).toString(36).padStart(7, '0');
  function newMid(c, text) {
    const at = Date.now();
    for (const [k, v] of S.mids) if (at - v.t > MID_KEEP || S.mids.size > 200) S.mids.delete(k);
    let mid;
    do mid = 'm' + rnd32() + rnd32(); while (S.mids.has(mid));     // 15 characters
    S.mids.set(mid, { sid: c.sid, key: c.key, text: text == null ? null : String(text), t: at });
    return mid;
  }
  // Types a message into the session. `at` goes with an answer to the card's prompt (C1):
  // given by a button, or the prompt shown when the card waits on one still open. `button`:
  // the words are a button's (a reply's Yes, "continue"), never put back in the box.
  // Returns true or false, or from the phone a Promise of it: the card says "Sent" and
  // clears its box only when the Mac has the message.
  function sendText(c, text, at, button) {
    text = String(text || '').replace(/\s*\n\s*/g, ' ').trim();
    if (!text) return false;
    if (demoBlocked()) return false;
    if (!needBridge(c)) return false;
    if (at == null && menuOpen(c)) at = c.s.status_at || 0;
    const keys = keysFor(c, text);
    if (!keys) { toast(termOnly(c.s.reason) ? t('decAnswerTerm') : t('decUseButtons')); return false; }
    if (at != null) {
      if (S.inflight.has(c.sid)) return false;   // its answer is still on its way from the phone
      S.inflight.add(c.sid);
    }
    const mid = newMid(c, button ? null : text);
    const msg = { action: 'send', sid: c.sid, keys, mid };
    if (at != null) msg.at = at;
    return settle(post(msg), (ok) => {
      if (at != null) S.inflight.delete(c.sid);
      if (!ok) { S.mids.delete(mid); return false; }
      if (at != null) {
        S.decSent.set(c.sid, { at, what: text });
        S.decPick.delete(c.sid); S.decOther.delete(c.sid);
      }
      const m = smeta(c.sid);
      if (m.pausedAt) { delete m.pausedAt; delete m.pauseKind; saveTasks(); }
      return true;
    });
  }
  // The Mac dropped an action ({ type: "stale", sid, mid }, contracts C1, C8, C9): the
  // session had moved on, or its prompt was answered elsewhere. Only the page that sent it
  // gets the event: it says so, leaves the card's decision mode, and puts the words of that
  // very action back in the card's box (a button's answer has none).
  function onStale(e) {
    const sid = e && e.sid;
    if (!sid) return;
    let mid = e.mid, m = mid ? S.mids.get(mid) : null;
    if (!mid) {
      // a Mac that does not echo the id: the latest action to that session, if just sent
      for (const [k, v] of S.mids) if (v.sid === sid && Date.now() - v.t < 30000 && (!m || v.t >= m.t)) { mid = k; m = v; }
    }
    if (!m || m.sid !== sid) return;
    S.mids.delete(mid);
    S.decSent.delete(sid); S.decPick.delete(sid); S.decOther.delete(sid);
    const el = cardElOf(m.key);
    const box = el && $('.say', el);
    if (box && m.text) {
      // words typed since stay too, after the ones put back
      const kept = box.value.trim();
      if (!kept) box.value = m.text;
      else if (!kept.includes(m.text)) box.value = m.text + ' ' + kept;
    }
    if (el && [t('sent'), t('vSent')].includes(el._note)) el._note = '';   // no "Sent" under words that did not go
    toast(t('stalePrompt'));
    renderList();
    // the words back in the box are a draft for the card as it is now (see 'send')
    const c = CARDS.get(m.key);
    if (el) el._draft = box && box.value.trim() && c && c.s ? { at: c.s.status_at || 0, dec: menuOpen(c) } : null;
  }
  // Words begun for one state of a session (el._draft: its status_at, and whether a
  // prompt was open) are not sent to another: not to another prompt, not to a prompt that
  // came after them, and not as a message once another device answered the prompt they
  // were begun for (C8), since they were meant as that answer.
  function draftStale(c, el) {
    const d = el._draft;
    if (!d || !c.s) return false;
    const dec = menuOpen(c), at = c.s.status_at || 0;
    if ((d.dec || dec) && d.at !== at) return true;
    return d.dec && !dec && answeredOf(c) && !answeredHere(c);
  }
  // Such a draft stays in the box, the card leaves its decision mode and says the prompt
  // changed, and the next Enter sends the words to what the card shows now.
  function staleDraft(c, el) {
    if (!answeredHere(c)) S.decSent.delete(c.sid);
    S.decPick.delete(c.sid); S.decOther.delete(c.sid);
    el._draft = { at: c.s.status_at || 0, dec: menuOpen(c) };
    toast(t('stalePrompt'));
    renderList();
  }
  function pause(c) {
    if (!needBridge(c)) return;
    const mid = newMid(c, null);
    settle(post({ action: 'interrupt', sid: c.sid, mid }), (ok) => {
      if (!ok) { S.mids.delete(mid); return; }
      Object.assign(smeta(c.sid), { pausedAt: now(), pauseKind: 'pause' });
      saveTasks(); toast(t('toastPaused')); renderList();
    });
  }
  function stop(c) {
    if (!needBridge(c)) return;
    const mid = newMid(c, null);
    settle(post({ action: 'kill', sid: c.sid, mid }), (ok) => {
      if (!ok) { S.mids.delete(mid); return; }
      Object.assign(smeta(c.sid), { pausedAt: now(), pauseKind: 'stop' });
      saveTasks(); toast(t('toastStopped')); renderList();
    });
  }
  // ▶ on a card, and Retry: start the task, reopen the closed session, or tell an idle
  // or failed one to continue. Once only, see hold().
  function resume(c) {
    if (pendingOf(c.key)) return;
    hold(c.key);
    if (c.type === 'task' && !c.s) { startTask(c.task); return; }
    const r = c.kind === 'closed' ? resumeSession(c)
      : settle(sendText(c, t('resumeText'), undefined, true), (ok) => { if (ok) toast(t('toastResumed')); return ok; });
    settle(r, (ok) => { if (!ok) S.pending.delete(c.key); renderList(); });
  }
  function resumeSession(c) {
    return settle(post({ action: 'start', task: { id: c.task ? c.task.id : '', title: c.title, cwd: c.cwd, resume: c.sid } }),
      (ok) => { if (ok) toast(t('toastStarted')); return ok; });
  }
  function startTask(task, quiet) {
    task = cur(task);
    task.status = 'running';
    task.startedAt = now();
    task.syncedAt = now();
    if (!task.cwd) task.cwd = projectPath(task.project);
    saveTasks();
    post({ action: 'start', task: { id: task.id, title: task.title, cwd: task.cwd || '', prompt: task.prompt || '',
      env: S.settings.voice ? { JARVIS_VOICE: '1' } : {} } });
    if (!quiet) toast(t('toastStarted'));
    renderList();
  }
  function markDone(task) {
    task = cur(task);
    task.status = 'done';
    task.finished = now();
    task.dur = task.startedAt ? task.finished - task.startedAt : 0;
    task.syncedAt = now();
    saveTasks(); renderList();
  }
  function deleteTask(task) {
    S.tasks.tasks = S.tasks.tasks.filter((x) => x.id !== task.id);
    for (const x of S.tasks.tasks) if (x.deps) x.deps = x.deps.filter((id) => id !== task.id);
    saveTasks(); renderList();
  }
  function renameTo(key, title) {
    S.rename = null;
    const c = CARDS.get(key);
    title = String(title || '').trim();
    if (c && title && title !== c.title) {
      if (c.task) cur(c.task).title = title;
      else smeta(c.sid).title = title;
      // a session at rest also takes the name, so its VS Code tab matches
      if (c.s && reachable(c) && ['completed', 'idle', 'paused'].includes(c.kind)) {
        const mid = newMid(c, null);
        settle(post({ action: 'send', sid: c.sid, keys: ['/rename ' + title, 250, '\r'], mid }), (ok) => { if (!ok) S.mids.delete(mid); });
      }
      saveTasks();
    }
    renderList();
  }
  function startMail(prompt) {
    if (demoBlocked()) return false;
    const task = { id: uid(), kind: 'mail', title: t('mailTitle'), project: null, prompt, cwd: '', status: 'queued', created: now() };
    if (prompt !== t('mailPrompt')) task.title = t('mail') + ': ' + prompt.slice(0, 60);
    S.tasks.tasks.push(task);
    startTask(task);
  }

  // ---------------------------------------------------------------- dialogs
  function closeDialog() { const o = $('.overlay'); if (o) o.remove(); }
  function dialog(html, onMount) {
    closeDialog();
    const o = document.createElement('div');
    o.className = 'overlay';
    o.innerHTML = `<div class="dialog">${html}</div>`;
    o.addEventListener('mousedown', (e) => { if (e.target === o) closeDialog(); });
    document.body.append(o);
    onMount && onMount(o);
    return o;
  }

  function editTask(task) {
    const isNew = !task;
    const tk = task || { id: uid(), title: '', project: S.project || null, prompt: '', cwd: '', stage: '', done: 0, total: 0, status: 'queued', deps: [], created: now() };
    const pj = ((S.data && S.data.projects && S.data.projects.projects) || []).filter((p) => !p.archived).map((p) => p.title).sort((a, b) => a.localeCompare(b));
    const others = (S.tasks.tasks || []).filter((x) => x.id !== tk.id);
    const opt = (v, l, sel) => `<option value="${esc(v)}" ${sel ? 'selected' : ''}>${esc(l)}</option>`;
    dialog(`
      <h2>${esc(isNew ? t('newTask') : t('editTask'))}</h2>
      <div class="field"><label>${esc(t('fTitle'))}</label><input id="f-title" value="${esc(tk.title)}"></div>
      <div class="row">
        <div class="field"><label>${esc(t('fProject'))}</label><select id="f-project">${opt('', t('mNoProject'), !tk.project)}${pj.map((p) => opt(p, p, p === tk.project)).join('')}</select></div>
        <div class="field"><label>${esc(t('fStatus'))}</label><select id="f-status">${[['queued', t('stQueued')], ['running', t('stRunning')], ['needs_input', t('stNeeds')], ['done', t('stDone')]].map(([v, l]) => opt(v, l, v === tk.status)).join('')}</select></div>
      </div>
      <div class="field"><label>${esc(t('fPrompt'))}</label><textarea id="f-prompt" spellcheck="false">${esc(tk.prompt)}</textarea></div>
      <div class="field"><label>${esc(t('fFolder'))}</label><input id="f-cwd" value="${esc(tk.cwd || projectPath(tk.project))}" spellcheck="false"></div>
      <div class="row">
        <div class="field" style="flex:2"><label>${esc(t('fStage'))}</label><input id="f-stage" value="${esc(tk.stage || '')}"></div>
        <div class="field"><label>${esc(t('fDone'))}</label><input id="f-done" type="number" min="0" value="${+tk.done || 0}"></div>
        <div class="field"><label>${esc(t('fTotal'))}</label><input id="f-total" type="number" min="0" value="${+tk.total || 0}"></div>
      </div>
      <div class="field"><label>${esc(t('fDeps'))}</label><div class="checks">${others.length ? others.map((x) =>
        `<label><input type="checkbox" value="${esc(x.id)}" ${(tk.deps || []).includes(x.id) ? 'checked' : ''}>${esc(x.title || t('untitled'))}</label>`).join('') : `<span class="none">${esc(t('noDeps'))}</span>`}</div></div>
      <label class="check" style="margin:4px 0 10px"><input type="checkbox" id="f-auto" ${tk.autostart ? 'checked' : ''}>${esc(t('autostart'))}</label>
      <div class="actions">
        ${isNew ? '' : `<button class="pbtn danger" data-d="del">${esc(t('del'))}</button>`}
        <button class="pbtn" data-d="cancel">${esc(t('cancel'))}</button>
        <button class="pbtn" data-d="save">${esc(t('save'))}</button>
        <button class="pbtn primary" data-d="start">${esc(t('saveStart'))}</button>
      </div>`, (o) => {
      const projSel = $('#f-project', o), cwd = $('#f-cwd', o);
      projSel.addEventListener('change', () => { if (!cwd.dataset.touched) cwd.value = projectPath(projSel.value) || ''; });
      cwd.addEventListener('input', () => { cwd.dataset.touched = '1'; });
      setTimeout(() => $('#f-title', o).focus(), 30);
      o.addEventListener('click', (e) => {
        const b = e.target.closest('[data-d]');
        if (!b) return;
        const d = b.dataset.d;
        if (d === 'cancel') return closeDialog();
        if (d === 'del') { deleteTask(tk); return closeDialog(); }
        const live = isNew ? tk : cur(tk);         // the dialog may outlive this copy of the list
        live.title = $('#f-title', o).value.trim() || firstLine($('#f-prompt', o).value).slice(0, 70) || t('untitled');
        live.project = projSel.value || null;
        live.prompt = $('#f-prompt', o).value.trim();
        live.cwd = cwd.value.trim();
        if (cwd.dataset.touched) live.cwdSet = true;
        live.stage = $('#f-stage', o).value.trim();
        live.done = Math.max(0, +$('#f-done', o).value || 0);
        live.total = Math.max(0, +$('#f-total', o).value || 0);
        const ns = $('#f-status', o).value;
        if (ns !== live.status) {
          live.status = ns; live.syncedAt = now();
          if (ns === 'done') { live.finished = now(); live.dur = live.startedAt ? now() - live.startedAt : 0; }
        }
        live.deps = $$('.checks input:checked', o).map((i) => i.value);
        live.autostart = $('#f-auto', o).checked;
        if (isNew) S.tasks.tasks.push(live);
        closeDialog();
        if (d === 'start') startTask(live); else { saveTasks(); renderList(); }
      });
    });
  }

  // Settings in three tabs: General (language, size, window, notifications), Connections
  // (projects, hooks, iPhone) and About (what the app is, and questions and answers). All
  // three are in the dialog at once; the tab only shows one, so typing in a field survives.
  function openSettings() {
    const sw = (k, label, hint) => `<div class="setrow"><span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span><button class="sw ${S.settings[k] ?? DEF[k] ? 'on' : ''}" data-k="${k}"></button></div>`;
    const mac = !REMOTE;   // the phone shows only what it may change
    const chosen = S.settings.lang === 'en' || S.settings.lang === 'uk' ? S.settings.lang : 'auto';
    const lb = (v, k, tip) => `<button data-lang="${v}" class="${chosen === v ? 'on' : ''}"${tip ? ` title="${esc(t(tip))}"` : ''}>${esc(t(k))}</button>`;
    const scale = +(S.settings.scale ?? DEF.scale);
    const sb = (v, k) => `<button data-scale="${v}" class="${Math.abs(scale - v) < 0.01 ? 'on' : ''}">${esc(t(k))}</button>`;
    const pscale = +(S.settings.phoneScale ?? DEF.phoneScale);
    const pb = (v, k) => `<button data-scale="${v}" data-sk="phoneScale" class="${Math.abs(pscale - v) < 0.01 ? 'on' : ''}">${esc(t(k))}</button>`;
    const tabs = [['gen', 'stGeneral'], ...(mac || NATIVE ? [['conn', 'stConnect']] : []), ['about', 'stAbout']];
    if (!tabs.some(([k]) => k === S.setTab)) S.setTab = 'gen';
    const pane = (k, html) => `<div class="setpane${S.setTab === k ? ' on' : ''}" data-pane="${k}">${html}</div>`;
    dialog(`
      <h2>${esc(t('settings'))}</h2>
      <div class="seg settabs">${tabs.map(([k, l]) => `<button data-tab="${k}" class="${S.setTab === k ? 'on' : ''}">${esc(t(l))}</button>`).join('')}</div>
      ${pane('gen', `
        <div class="setrow"><span>${esc(t('sLang'))}</span><div class="seg">${lb('auto', 'langAuto', 'langAutoTip')}${lb('uk', 'langUk')}${lb('en', 'langEn')}</div></div>
        ${mac ? `<div class="setrow"><span>${esc(t('sScale'))}<small>${esc(t('sScaleHint'))}</small></span><div class="seg">${sb(0.7, 'scaleS')}${sb(0.8, 'scaleM')}${sb(0.9, 'scaleL')}</div></div>` : ''}
        ${NATIVE ? `<div class="setrow"><span>${esc(t('sPhScale'))}<small>${esc(t('sPhScaleHint'))}</small></span><div class="seg">${pb(0.9, 'scaleSm')}${pb(1, 'scaleS')}${pb(1.15, 'scaleM')}</div></div>` : ''}
        ${mac ? sw('onTop', t('sTop'), t('sTopHint')) + sw('notifications', t('sNotif')) + sw('launchAtLogin', t('sLogin')) : ''}${REMOTE ? sw('phoneAlerts', t('sPhAlerts'), t(NATIVE ? 'sPhAlertsHint' : 'sPhAlertsHintWeb')) : ''}${NATIVE ? sw('phoneAwake', t('sPhAwake'), t('sPhAwakeHint')) : ''}${sw('showClosed', t('sShowClosed'))}${sw('autoArchive', t('sAutoArch'), t('sAutoArchHint'))}${mac && S.data && S.data.voiceOut ? sw('voice', t('sVoice')) : ''}`)}
      ${tabs.some(([k]) => k === 'conn') ? pane('conn', `
        ${mac ? configHtml() + '<div class="setupbox"></div>' : ''}
        ${mac ? sw('remote', t('sRemote')) + '<div class="remotebox"></div>' : ''}
        ${NATIVE ? `<div class="setrow"><span>${esc(t('sPair'))}</span><button class="pbtn" data-d="pair">${esc(t('sPairBtn'))}</button></div>` : ''}`) : ''}
      ${pane('about', aboutHtml())}
      <div class="actions">${mac ? `<button class="pbtn danger" data-d="data" style="color:var(--text-2)">${esc(t('sData'))}</button>` : ''}<button class="pbtn primary" data-d="close">${esc(t('done'))}</button></div>`, (o) => {
      o.querySelector('.dialog').classList.add('settings');
      o.addEventListener('click', (e) => {
        const s = e.target.closest('.sw');
        if (s && s.dataset.c) { s.classList.toggle('on'); saveConfig(o); return; }
        if (s) { const k = s.dataset.k; S.settings[k] = !(S.settings[k] ?? DEF[k]); s.classList.toggle('on', S.settings[k]); saveSettings(); phoneApply(); return; }
        const tb = e.target.closest('[data-tab]');
        if (tb) {
          S.setTab = tb.dataset.tab;
          for (const x of o.querySelectorAll('[data-tab]')) x.classList.toggle('on', x === tb);
          for (const x of o.querySelectorAll('.setpane')) x.classList.toggle('on', x.dataset.pane === S.setTab);
          o.querySelector('.dialog').scrollTop = 0;
          return;
        }
        const sc = e.target.closest('[data-scale]');
        if (sc) {
          const key = sc.dataset.sk || 'scale';
          S.settings[key] = +sc.dataset.scale;
          for (const x of o.querySelectorAll('[data-scale]')) if ((x.dataset.sk || 'scale') === key) x.classList.toggle('on', x === sc);
          saveSettings();
          phoneApply();
          return;
        }
        if (e.target.closest('.faq summary, .abfeat, .abhero')) return;
        const l = e.target.closest('[data-lang]');
        if (l) { S.settings.lang = l.dataset.lang; applyLang(); saveSettings(); renderAll(); openSettings(); return; }
        const d = e.target.closest('[data-d]');
        if (!d) return;
        switch (d.dataset.d) {
          case 'newkey': post({ action: 'remoteNewKey' }); return;
          case 'pair': closeDialog(); post({ action: 'scanAgain' }); return;
          case 'rootadd': {
            const row = document.createElement('div');
            row.className = 'rootrow';
            row.innerHTML = rootRow('');
            $('.roots', o).append(row);
            $('input', row).focus();
            return;
          }
          case 'rootdel': d.closest('.rootrow').remove(); saveConfig(o); return;
          case 'setupinstall': runSetup('install'); return;
          case 'setupuninstall':
            if (S.setupConfirm && Date.now() - S.setupConfirm < 4000) { S.setupConfirm = 0; runSetup('uninstall'); return; }
            S.setupConfirm = Date.now(); renderSetupRow();
            setTimeout(renderSetupRow, 4100);
            return;
          case 'data': post({ action: 'openFolder', path: (S.data && S.data.dataDir) || '~/.claude-tasks' }); break;
        }
        closeDialog();
      });
      // the folders are saved when a field is left
      o.addEventListener('change', (e) => { if (e.target.closest('.cfg')) saveConfig(o); });
    });
    if (mac) renderSetupRow();
    if (mac) {
      renderRemoteBox();
      post({ action: 'remoteInfo' });
      // while the section is open, it shows when the phone last called
      clearInterval(S.remoteTimer);
      S.remoteTimer = setInterval(() => { if ($('.remotebox')) post({ action: 'remoteInfo' }); else clearInterval(S.remoteTimer); }, 3000);
    }
  }

  // ---------------------------------------------------------------- config.json (contract C3)
  // "Projects and features" in Settings on the Mac: the folders that hold the projects
  // (a task without a folder starts in the first), the notes vault (empty: none), and
  // the wrapup and mail features. Each change goes to the app as saveConfig { config }.
  const rootRow = (v) => `<input class="root" value="${esc(v)}" spellcheck="false" placeholder="${esc(t('cfgRootPh'))}">` +
    `<button class="x" data-d="rootdel" title="${esc(t('cfgRemove'))}">×</button>`;
  function configHtml() {
    const c = cfg();
    if (!c) return '';
    const roots = Array.isArray(c.projectRoots) ? c.projectRoots : [];
    const f = c.features || {};
    const sw = (k, label) => `<div class="setrow"><span>${esc(label)}</span><button class="sw ${f[k] ? 'on' : ''}" data-c="${k}"></button></div>`;
    return `<div class="cfg"><h3>${esc(t('cfgTitle'))}</h3>
      <div class="field"><label>${esc(t('cfgRoots'))}</label>
        <div class="roots">${roots.map((r) => `<div class="rootrow">${rootRow(r)}</div>`).join('')}</div>
        <button class="linkbtn" data-d="rootadd">+ ${esc(t('cfgAddRoot'))}</button>
        <div class="fhint">${esc(t('cfgRootsHint'))}</div></div>
      <div class="field"><label>${esc(t('cfgVault'))}</label>
        <input class="vault" value="${esc(c.vault || '')}" spellcheck="false" placeholder="${esc(t('cfgVaultPh'))}">
        <div class="fhint">${esc(t('cfgVaultHint'))}</div></div>
      ${sw('wrapup', t('cfgWrapup'))}${sw('mail', t('cfgMail'))}</div>`;
  }
  function saveConfig(o) {
    const c = clone(cfg() || {});
    c.projectRoots = $$('.roots .root', o).map((i) => i.value.trim()).filter(Boolean);
    c.vault = $('.vault', o).value.trim() || null;
    c.features = Object.assign({}, c.features || {});
    for (const b of $$('.cfg [data-c]', o)) c.features[b.dataset.c] = b.classList.contains('on');
    S.cfgPending = { c, t: Date.now() };
    post({ action: 'saveConfig', config: c });
    if (shellKey() !== lastShell) { lastShell = shellKey(); renderAll(); } else renderFoot();
  }

  // ---------------------------------------------------------------- the iPhone
  // Settings on the Mac: the switch, then the QR code that opens the page on the phone.
  function renderRemoteBox() {
    const box = $('.remotebox');
    if (!box) return;
    const i = S.remoteInfo;
    let html;
    if (!i || !i.enabled || !S.settings.remote) {
      html = `<div class="rhint">${esc(t('rOff'))}</div>`;
    } else {
      const ago = i.seen ? now() - i.seen : null;
      const seen = ago == null ? t('rNever') : ago < 10 ? t('rSeen', t('rNow'))
        : t('rSeen', new Date(i.seen * 1000).toLocaleTimeString(t('locale'), { hour: '2-digit', minute: '2-digit' }));
      html = `<div class="rq">${qrImg(i.qr)}<div class="rt">
          <b>${esc(t('rScan'))}</b><span>${esc(t('rSteps'))}</span><code>${esc(i.url)}</code>
          ${i.ipUrl ? `<span class="alt">${esc(t('rIfNot'))}</span><code>${esc(i.ipUrl)}</code>` : ''}
          <span class="seen ${ago != null && ago < 10 ? 'on' : ''}">${esc(seen)}</span></div></div>
        ${i.tailnet && i.tailnet.url ? `<div class="rq">${i.tailnet.qr ? qrImg(i.tailnet.qr) : ''}<div class="rt">
          <b>${esc(t('rAway'))}</b><span>${esc(t('rAwaySteps'))}</span><code>${esc(i.tailnet.url)}</code>
          ${i.tailnet.httpsUrl ? `<span class="alt">${esc(t('rAwayHttps'))}</span><code>${esc(i.tailnet.httpsUrl)}</code>` : ''}</div></div>` : ''}
        ${i.appUntil ? `<div class="rhint">${esc(t('rApp', new Date(i.appUntil * 1000).toLocaleDateString(t('locale'), { weekday: 'short', day: 'numeric', month: 'short' })))}</div>` : ''}
        <div class="rhint">${esc(t('rWifi'))}</div>
        <div class="ractions"><button class="pbtn" data-d="newkey">${esc(t('rNewKey'))}</button></div>`;
    }
    if (box._html !== html) { box.innerHTML = html; box._html = html; }
  }
  // A QR code as the app draws it: an image in a data: address, nothing else.
  const qrImg = (src) => (/^data:image\/(png|gif|jpeg);base64,[A-Za-z0-9+/=]+$/.test(String(src || ''))
    ? `<img src="${esc(src)}" alt="">` : '');

  // The phone: actions go to the Mac, the board comes back once a second.
  const MAC_ONLY = ['focus', 'focusTask', 'openFolder', 'mailPickKey', 'mailConnect', 'openURL', 'wrapupReport', 'pickFiles',
    'micSettings', 'voiceStart', 'voiceStop', 'remoteInfo', 'remoteNewKey', 'saveConfig', 'setup'];
  const PHONE_ACTIONS = ['voiceStart', 'voiceStop', 'micSettings', 'openURL', 'scanAgain', 'haptic', 'phoneSettings'];
  const NET_MS = 5000;
  // A request that gives up after `ms`, the reply's JSON read within the same time: a Mac
  // asleep or a Wi-Fi gone never leaves the phone waiting for a minute.
  async function fetchT(url, opts, ms, json) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    try {
      const r = await fetch(url, Object.assign({}, opts, { signal: ac.signal }));
      return { r, d: json && r.ok ? await r.json() : null };
    } finally {
      clearTimeout(timer);
    }
  }
  // Returns a Promise of true when the Mac took the action, false (and says why) if not.
  function remotePost(m) {
    if (m.action === 'dragRegion') return true;
    if (NATIVE && PHONE_ACTIONS.includes(m.action)) { phone.postMessage(m); return true; }
    if (MAC_ONLY.includes(m.action)) { toast(t('macOnly')); return false; }
    return fetchT('/api/msg', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CT-Key': KEY }, body: JSON.stringify(m) }, NET_MS)
      .then(({ r }) => {
        if (r.status === 403) { remoteState(false, 'key'); return false; }
        if (!r.ok) { toast(t('rFailed')); return false; }
        return true;
      }, () => { remoteState(false); toast(t('rOffline')); return false; });
  }
  // The phone's copy of the task list can be a second or more behind the Mac's: it never
  // writes it back as it is. It fetches the Mac's current list first and carries over only
  // what it changed itself since the Mac last sent it, field by field (mergeTasks).
  let tasksSaving = Promise.resolve();
  function remoteSaveTasks() {
    const local = clone(S.tasks), base = S.tasksBase || { tasks: [], sessions: {} };
    tasksSaving = tasksSaving.then(async () => {
      let fresh = null;
      try {
        const { r, d } = await fetchT('/api/poll?v=-1&e=-1', { headers: { 'X-CT-Key': KEY }, cache: 'no-store' }, NET_MS, true);
        if (r.status === 403) { remoteState(false, 'key'); return false; }
        if (d && d.state && d.state.tasks && !Array.isArray(d.state.tasks)) fresh = tasksOf(d.state);
      } catch (_) { /* below */ }
      if (!fresh) { remoteState(false); toast(t('rOffline')); return false; }
      return remotePost({ action: 'saveTasks', data: mergeTasks(base, local, fresh) });
    });
    return tasksSaving;
  }
  // `fresh` (the Mac's list now) with what changed from `base` to `local` (the phone's).
  function mergeTasks(base, local, fresh) {
    const out = clone(fresh);
    out.tasks = Array.isArray(out.tasks) ? out.tasks : [];
    out.sessions = out.sessions && typeof out.sessions === 'object' ? out.sessions : {};
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const carry = (b, l, f) => {
      b = b || {};
      for (const k of new Set([...Object.keys(b), ...Object.keys(l)])) {
        if (same(b[k], l[k])) continue;
        if (k in l) f[k] = clone(l[k]); else delete f[k];
      }
    };
    const byId = (list) => new Map((Array.isArray(list) ? list : []).filter((x) => x && x.id).map((x) => [x.id, x]));
    const B = byId(base.tasks), L = byId(local.tasks);
    out.tasks = out.tasks.filter((x) => !(x && B.has(x.id) && !L.has(x.id)));    // deleted on the phone
    const F = byId(out.tasks);
    for (const [id, l] of L) {
      const f = F.get(id);
      if (f) carry(B.get(id), l, f);
      else if (!B.has(id)) out.tasks.push(clone(l));                              // added on the phone
    }
    const bs = base.sessions || {}, ls = local.sessions || {};
    for (const sid of new Set([...Object.keys(bs), ...Object.keys(ls)])) {
      if (same(bs[sid], ls[sid])) continue;
      if (!(sid in ls)) { delete out.sessions[sid]; continue; }
      carry(bs[sid], ls[sid], out.sessions[sid] = out.sessions[sid] || {});
    }
    return out;
  }
  let wake = null;
  async function remoteLoop() {
    let v = -1, e = -1, first = true;
    for (;;) {
      try {
        const { r, d } = await fetchT(`/api/poll?v=${v}&e=${e}`, { headers: { 'X-CT-Key': KEY }, cache: 'no-store' }, NET_MS, true);
        if (r.status === 403) remoteState(false, 'key');
        else if (!d) remoteState(false);
        else {
          if (d.state) window.ct.update(d.state);
          v = d.v;
          if (e >= 0) for (const ev of d.events || []) if (typeof window.ct[ev.fn] === 'function') window.ct[ev.fn](ev.data);
          e = d.e;
          remoteState(true);
          if (first) { first = false; post({ action: 'ready' }); }
        }
      } catch (_) { remoteState(false); }
      await new Promise((res) => { wake = res; setTimeout(res, document.hidden ? 4000 : 1000); });
    }
  }
  // back from the background: look at once instead of after the pause
  document.addEventListener('visibilitychange', () => { if (!document.hidden && wake) wake(); });
  window.ctWake = () => { if (wake) wake(); };
  function remoteState(ok, why) {
    let el = $('.offbar');
    if (ok) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('div'); el.className = 'offbar'; document.body.append(el); }
    el.textContent = why === 'key' ? t('rBadKey') : t('rOffline');
  }
  // The phone's microphone needs HTTPS, which the home Wi-Fi page does not have:
  // the card's microphone opens the box, and the keyboard's own microphone dictates.
  function phoneMic(el) {
    const box = $('.say', el);
    if (!box || box.disabled) return;
    box.focus();
    toast(t('vPhoneKbd'));
  }
  // onTop is off since 2026-12-20: a window above every other one was in the way. scale is
  // the page's fixed zoom on the Mac (app/main.swift), 0.7 as the window looked that day.
  // autoArchive: closed chats go to the archive by themselves (Archive.auto in app/archive.swift)
  // phone*: the iPhone's own (phoneAlerts also on the Home Screen web app), kept with the rest on the Mac
  const DEF = { onTop: false, notifications: true, launchAtLogin: true, showClosed: false, voice: false, scale: 0.7, autoArchive: true,
    phoneAlerts: true, phoneAwake: false, phoneScale: 1 };

  // The About tab: what the app is for, what it does, and questions and answers.
  function aboutHtml() {
    const icons = ['layers', 'check', 'mic', 'code', 'archive', 'phone'];
    const feats = (t('abFeat') || []).map(([h, p], i) =>
      `<div class="abf">${icon(icons[i] || 'check')}<div><b>${esc(h)}</b><span>${esc(p)}</span></div></div>`).join('');
    const faq = (t('faq') || []).map(([q, a]) => `<details><summary>${esc(q)}${icon('chev')}</summary><p>${esc(a)}</p></details>`).join('');
    return `<div class="abhero">${LOGO}<div><b>${esc(t('brand1'))} <span>${esc(t('brand2'))}</span></b><i>${esc(t('abTag'))}</i></div></div>
      <p class="abtext">${esc(t('abText'))}</p>
      <div class="abfeat">${feats}</div>
      <h3 class="abh">${esc(t('faqTitle'))}</h3>
      <div class="faq">${faq}</div>
      <div class="abfoot"><span>${esc(t('abKey'))} <kbd>⌃⌥⌘T</kbd></span><span>${esc(t('abData'))} <code>~/.claude-tasks</code></span></div>`;
  }

  // ---------------------------------------------------------------- attachments
  // The "+" on a card adds files, photos or documents to its next message. On the Mac the
  // app's open panel picks them and copies them to ~/.claude-tasks/uploads/; the phone uses
  // its own picker (photos, camera, Files) and sends each file to the Mac first. Either way
  // the message carries each file's path on the Mac, and Claude opens it from there.
  const MAX_UP = 50 * 1024 * 1024;   // Uploads.maxPhone in app/uploads.swift
  function attachFiles(c) {
    if (demoBlocked()) return;
    if (!REMOTE) { post({ action: 'pickFiles', key: c.key }); return; }
    let inp = $('#attpick');
    if (!inp) {
      inp = document.createElement('input');
      inp.type = 'file';
      inp.multiple = true;
      inp.id = 'attpick';
      inp.className = 'attpick';
      inp.addEventListener('change', () => {
        const key = inp.dataset.key;
        for (const f of [...inp.files]) upload(key, f);
        inp.value = '';
      });
      document.body.append(inp);
    }
    inp.dataset.key = c.key;
    inp.click();
  }
  function upload(key, f) {
    const list = S.att.get(key) || [];
    const it = { name: f.name || 'photo.jpg', size: f.size, state: 'up', pct: 0 };
    list.push(it);
    S.att.set(key, list);
    renderList();
    const fail = (msg) => { it.state = 'err'; toast(msg); renderList(); };
    if (f.size > MAX_UP) { fail(t('attBig', it.name)); return; }
    const x = new XMLHttpRequest();
    x.open('POST', '/api/upload?name=' + encodeURIComponent(it.name));
    x.setRequestHeader('X-CT-Key', KEY);
    x.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const p = Math.min(99, Math.round((e.loaded * 100) / e.total));
      if (p !== it.pct) { it.pct = p; renderList(); }
    };
    x.onload = () => {
      let d = null;
      try { d = JSON.parse(x.responseText); } catch (_) { /* not JSON */ }
      if (x.status === 200 && d && d.path) { it.state = 'ok'; it.path = d.path; renderList(); }
      else if (x.status === 403) { remoteState(false, 'key'); fail(t('attFail', it.name)); }
      else fail(x.status === 413 ? t('attBig', it.name) : t('attFail', it.name));
    };
    x.onerror = () => fail(t('attFail', it.name));
    x.send(f);
  }
  // files the Mac copied after its open panel: { key, files: [{ name, path, size } or { name, error }] }
  function attached(m) {
    if (!m || !m.key || !Array.isArray(m.files)) return;
    const list = S.att.get(m.key) || [];
    for (const f of m.files) list.push(f.error ? { name: f.name, state: 'err' } : { name: f.name, path: f.path, size: f.size, state: 'ok' });
    S.att.set(m.key, list);
    const bad = m.files.find((f) => f.error);
    if (bad) toast(t('attFail', bad.name));
    renderList();
    const el = cardElOf(m.key);
    const box = el && $('.say', el);
    if (box && !box.disabled) box.focus();
  }
  function attHtml(c) {
    return (S.att.get(c.key) || []).map((f, i) =>
      `<span class="chip ${f.state}" title="${esc(f.path || f.name)}"><span class="n">${esc(f.name)}</span>` +
      (f.state === 'up' ? `<span class="pc">${f.pct}%</span>` : '') +
      `<button class="x" data-a="attx" data-i="${i}" title="${esc(t('attRemove'))}">×</button></span>`).join('');
  }
  // The message with the card's files: each as its path on the Mac, after the text.
  // null while a file is still being sent from the phone.
  function withFiles(c, text) {
    const list = S.att.get(c.key) || [];
    if (list.some((f) => f.state === 'up')) { toast(t('attWait')); return null; }
    const paths = list.filter((f) => f.state === 'ok' && f.path).map((f) => `[${t('attFile')}: ${f.path}]`);
    return [String(text || '').trim(), ...paths].filter(Boolean).join(' ');
  }

  // ---------------------------------------------------------------- events
  document.addEventListener('click', (e) => {
    if (S.menu && !e.target.closest('.menu')) closeMenu();
    const b = e.target.closest('[data-a]');
    const cardEl = e.target.closest('.card');
    const c = cardEl ? CARDS.get(cardEl.dataset.key) : null;
    if (!b) {
      // a click on a card's body opens its controls
      // the second click of a double-click on the title renames, it does not close the card
      if (e.detail > 1 && e.target.closest('.title')) return;
      if (c && !e.target.closest('.ctrl') && !e.target.closest('.plan') && !e.target.closest('.reply') &&
          !e.target.closest('.dec') && !e.target.closest('input')) {
        // the text box is always there on such a card: a click goes to it
        if (writable(c)) { const i = $('.say', cardEl); if (i && !i.disabled) i.focus(); return; }
        S.open.has(c.key) ? S.open.delete(c.key) : S.open.add(c.key);
        renderList();
        if (S.open.has(c.key)) { const i = $('.say', cardEl); if (i && !i.disabled) i.focus(); }
      }
      return;
    }
    const a = b.dataset.a;
    const r = b.getBoundingClientRect();
    switch (a) {
      case 'lang': S.settings.lang = lang === 'uk' ? 'en' : 'uk'; applyLang(); saveSettings(); renderAll(); break;
      case 'mail': S.view = S.view === 'mail' ? 'list' : 'mail'; if (S.view === 'mail') post({ action: 'mailStatus' }); renderAll(); break;
      case 'gcloud': post({ action: 'openURL', url: b.dataset.u }); break;
      case 'mailpickkey': post({ action: 'mailPickKey' }); break;
      case 'mailconnect': if (S.mail) { S.mail.busy = true; S.mail.note = ''; renderMailStatus(); } post({ action: 'mailConnect' }); break;
      case 'stats': S.view = S.view === 'stats' ? 'list' : 'stats'; if (S.view === 'stats') { post({ action: 'history' }); if (DEMO) S.history = demoHistory(); } renderAll(); break;
      case 'back': S.view = S.view === 'timeline' && S.tlFrom === 'archive' ? 'archive' : 'list'; S.tlFrom = null; renderAll(); break;
      case 'timeline':
        if (S.view === 'timeline') { S.view = 'list'; renderAll(); break; }
        if (S.tlArch) { S.tlArch = null; S.tl = null; }
        openTimeline(); break;
      case 'archive': if (S.view === 'archive') { S.view = 'list'; renderAll(); } else openArchive(); break;
      case 'arres': archRestore(b.dataset.sid); break;
      case 'arback': archBack(b.dataset.sid); break;
      case 'arlog': archLog(b.dataset.sid); break;
      case 'ardel': archDelete(b.dataset.sid); break;
      case 'tlmode': S.tlMode = b.dataset.m; if (S.tl) S.tl.stick = true; renderAll(); break;
      case 'tlmore': if (S.tl && !S.tl.busy) { tlAsk('older'); renderList(); } break;
      case 'tlrate': tlRate(b.dataset.id, +b.dataset.v); break;
      case 'tlx': {
        // a click that ends a text selection is for copying, not for opening the line
        if (String(window.getSelection() || '').trim() && b.contains(window.getSelection().anchorNode)) break;
        const L = S.tl;
        if (!L) break;
        L.open.has(b.dataset.id) ? L.open.delete(b.dataset.id) : L.open.add(b.dataset.id);
        L.ver++;
        renderList();
        break;
      }
      case 'hmenu': headerMenu(r.left - 150, r.bottom + 6); break;
      case 'chip': S.filter = b.dataset.k; renderList(); break;
      case 'clearproj': S.project = null; renderList(); break;
      case 'settings': openSettings(); break;
      case 'wrapbtn': wrapMenu(b); break;
      case 'mic': if (REMOTE && !NATIVE && cardEl) phoneMic(cardEl); break;   // Mac and iPhone app: the pointer handlers below
      case 'footmode': if (!DEMO) { S.settings.footer = (S.settings.footer || 'limit') === 'limit' ? 'tokens' : 'limit'; saveSettings(); renderFoot(); } break;
      case 'add': editTask(null); break;
      case 'demooff': setDemo(false); break;
      case 'checkmail': startMail(t('mailPrompt')); break;
      case 'mailcmd': { const i = $('.mailcmd'); if (i.value.trim() && startMail(i.value.trim()) !== false) i.value = ''; break; }
      case 'setupinstall': runSetup('install'); break;
      default: if (c) cardAction(a, c, cardEl, r, b);
    }
  });

  function cardAction(a, c, el, r, b) {
    switch (a) {
      case 'decyes': case 'decalways': case 'decno': case 'decnobut': case 'decsay': case 'decother':
      case 'decopt': case 'decsubmit': decAction(a, c, b, el); break;
      case 'menu': cardMenu(c, r.left - 170, r.bottom + 4); break;
      case 'rename': S.rename = c.key; renderList(); break;
      case 'plan': { const m = smeta(c.sid); m.planOpen = m.planOpen === false; saveTasks(); renderList(); break; }
      case 'reply': { const m = smeta(c.sid); m.replyOpen = !m.replyOpen; saveTasks(); renderList(); break; }
      case 'older': S.older.has(c.key) ? S.older.delete(c.key) : S.older.add(c.key); renderList(); break;
      case 'review': focusCard(c); break;
      case 'retry': resume(c); break;
      case 'folder': if (c.cwd) post({ action: 'openFolder', path: c.cwd }); break;
      case 'send': {
        const i = $('.say', el);
        if (el._sending) break;                         // the last one is still on its way
        const typed = i.value;
        const text = withFiles(c, typed);
        if (text === null) break;                       // a file is still on its way from the phone
        if (c.type === 'task' && !c.s) {
          if (demoBlocked()) break;
          const tk = cur(c.task);
          if (text.trim()) { tk.prompt = [tk.prompt, text.trim()].filter(Boolean).join('\n'); i.value = ''; S.att.delete(c.key); startTask(tk); }
          break;
        }
        if (!c.s || !text.trim()) break;
        // An answer carries the prompt it answers (C1); a draft begun for another state of
        // the session is not sent to this one (see draftStale).
        const dec = menuOpen(c), at = c.s.status_at || 0;
        if (draftStale(c, el)) { staleDraft(c, el); break; }
        el._sending = true;
        settle(sendText(c, text, dec ? at : undefined), (ok) => {
          el._sending = false;
          if (!ok) return;
          // only what was sent leaves the box: words typed while it was on its way stay
          i.value = i.value.startsWith(typed) ? i.value.slice(typed.length).trimStart() : i.value;
          if (!i.value) el._draft = null;
          S.att.delete(c.key);
          flash(el, t('sent'));
        });
        break;
      }
      case 'attach': attachFiles(c); break;
      case 'attx': {
        const l = S.att.get(c.key) || [];
        l.splice(+b.dataset.i, 1);
        if (!l.length) S.att.delete(c.key);
        renderList();
        break;
      }
      case 'go': resume(c); break;
      case 'pause': pause(c); break;
      case 'stop':
        if (S.confirm === c.key) { S.confirm = null; stop(c); }
        else { S.confirm = c.key; renderList(); setTimeout(() => { if (S.confirm === c.key) { S.confirm = null; renderList(); } }, 3000); }
        break;
    }
  }

  function flash(el, msg) {
    el._note = msg;
    renderList();
    setTimeout(() => { el._note = ''; renderList(); }, 2200);
  }

  document.addEventListener('keydown', (e) => {
    const tg = e.target;
    if (e.key === 'Escape' && S.voice.held) { e.preventDefault(); S.voice.discard = true; voiceUp(true); return; }
    if (tg.classList && tg.classList.contains('rn')) {
      if (e.key === 'Enter') { e.preventDefault(); renameTo(tg.dataset.key, tg.value); }
      if (e.key === 'Escape') { S.rename = null; renderList(); }
      return;
    }
    if (tg.classList && tg.classList.contains('say') && e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const el = tg.closest('.card');
      const c = el && CARDS.get(el.dataset.key);
      if (c) cardAction('send', c, el, tg.getBoundingClientRect());
      return;
    }
    if (tg.classList && tg.classList.contains('mailcmd') && e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (tg.value.trim() && startMail(tg.value.trim()) !== false) tg.value = '';
      return;
    }
    if (tg.classList && tg.classList.contains('tlnote') && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); tg.blur(); return; }
    if (e.key === 'Escape') { closeMenu(); closeDialog(); }
  });
  // A text box remembers which state of its session its words were begun for (see 'send').
  document.addEventListener('input', (e) => {
    const tg = e.target;
    if (tg.classList && tg.classList.contains('arsearch')) { S.archQ = tg.value; renderList(); return; }
    if (!tg.classList || !tg.classList.contains('say')) return;
    const el = tg.closest('.card');
    const c = el && CARDS.get(el.dataset.key);
    if (!el) return;
    if (!tg.value.trim()) el._draft = null;
    else if (!el._draft && c && c.s) el._draft = { at: c.s.status_at || 0, dec: menuOpen(c) };
  });
  // Nothing dropped on the board may open in its place: a picture dropped on the window
  // would replace the board, a link would load a site that could type into terminals.
  window.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'; }, true);
  window.addEventListener('drop', (e) => { e.preventDefault(); }, true);
  document.addEventListener('change', (e) => {
    if (e.target.classList && e.target.classList.contains('tlsel')) { S.tl = tlFresh(e.target.value); renderList(); }
  });
  document.addEventListener('focusout', (e) => {
    const tg = e.target;
    if (tg.classList && tg.classList.contains('tlnote')) { tlNote(tg); setTimeout(() => { if (S.view === 'timeline') renderList(); }, 0); }
    if (tg.classList && tg.classList.contains('rn')) setTimeout(() => { if (S.rename === tg.dataset.key) renameTo(tg.dataset.key, tg.value); }, 50);
  });
  document.addEventListener('dblclick', (e) => {
    const tt = e.target.closest('.title .t');
    const el = tt && tt.closest('.card');
    if (!el || !CARDS.get(el.dataset.key)) return;
    S.rename = el.dataset.key;
    renderList();
  });
  document.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('.card');
    if (!el || e.target.closest('input')) return;
    e.preventDefault();
    const c = CARDS.get(el.dataset.key);
    if (c) cardMenu(c, e.clientX, e.clientY);
  });
  // chart tooltips
  document.addEventListener('mousemove', (e) => {
    const h = e.target.closest('[data-tip]');
    let tip = $('.tip');
    if (!h) { if (tip) tip.remove(); return; }
    if (!tip) { tip = document.createElement('div'); tip.className = 'tip'; document.body.append(tip); }
    tip.textContent = h.dataset.tip;
    tip.style.left = Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 6) + 'px';
    tip.style.top = (e.clientY - 34) + 'px';
  });
  window.addEventListener('resize', sendDragRegion);

  // ---------------------------------------------------------------- data in
  let lastShell = '';
  const tasksOf = (d) => ({ tasks: (d.tasks && d.tasks.tasks) || [], sessions: (d.tasks && d.tasks.sessions) || {} });
  // switch the sample cards on or off without touching the real board
  function setDemo(on) {
    if (BOOT_DEMO || on === DEMO) return;
    Object.assign(S, { view: 'list', filter: 'all', project: null, rename: null, confirm: null, history: null });
    S.open.clear();
    closeMenu();
    if (on) {
      S.real = { data: S.data, tasks: S.tasks };
      DEMO = true;
      const d = demoData();
      S.data = d; S.tasks = tasksOf(d);
      toast(t('demoOn'));
    } else {
      DEMO = false;
      if (S.real) { S.data = S.real.data; S.tasks = S.real.tasks; }
      S.real = null;
    }
    lastShell = null;
    renderAll();
  }

  // ---------------------------------------------------------------- push-to-talk
  // Every card with a text box has a microphone button before its ↑ ▶ ⏸ ■ buttons.
  // Hold it and speak: the words appear in that card's box as Apple's on-device
  // dictation hears them (app/voice.swift). Release on the button to send them; slide
  // off it first to leave them in the box unsent; Esc puts the box back as it was.
  // A card waiting on a permission prompt or a question never gets voice sent to it,
  // because a misheard "так" would approve: the words stay in its box. A queued task
  // keeps the words in its box too, so nothing starts by voice alone.
  // An answered prompt (C8) takes spoken words like any message.
  const decisionOpen = (c) => menuWaits(c);
  const cardElOf = (key) => (key ? $$('.card').find((x) => x.dataset.key === key) || null : null);
  // the pointer is over the microphone of the card being spoken to
  const onOwnMic = (e) => {
    const at = e.pointerType === 'touch' ? document.elementFromPoint(e.clientX, e.clientY) : e.target;
    const b = at && at.closest && at.closest('[data-a=mic]');
    const el = b && b.closest('.card');
    return !!el && el.dataset.key === S.voice.target;
  };

  function voiceDown(e, b) {
    if (e.button !== 0) return;
    e.preventDefault();
    if (S.voice.phase !== 'idle' || b.disabled) return;
    const el = b.closest('.card');
    const c = el && CARDS.get(el.dataset.key);
    const box = el && $('.say', el);
    if (!c || !box) return;
    S.voice = { phase: 'preparing', text: '', level: 0, target: c.key, base: box.value.trim(),
      held: true, off: false, discard: false, test: false, at: Date.now(), limit: 0 };
    // the words to come are a draft for the session as it is now (see 'send')
    if (!box.value.trim() || !el._draft) el._draft = c.s ? { at: c.s.status_at || 0, dec: menuOpen(c) } : null;
    // two minutes at most, so a stuck press cannot keep the microphone open
    S.voice.limit = setTimeout(() => { if (S.voice.held) voiceUp(false); }, 120000);
    post({ action: 'voiceStart' });
    renderList(); voiceUI();
  }
  function voiceUp(off) {
    const v = S.voice;
    if (!v.held) return;
    v.held = false;
    v.off = !!off;
    v.phase = 'finishing';
    clearTimeout(v.limit);
    post({ action: 'voiceStop' });
    voiceUI();
  }
  function voiceReset() {
    clearTimeout(S.voice.limit);
    const el = cardElOf(S.voice.target);
    if (el) {
      el._note = '';
      el.style.removeProperty('--lv');
      const m = $('.cb.mic', el);
      if (m) m.className = 'cb mic';
    }
    S.voice = { phase: 'idle' };
    renderList();
  }
  function voiceMsg(m) {
    const v = S.voice;
    if (!m) return;
    if (m.test) v.test = true;
    if (v.phase === 'idle') return;          // a late message after a reset
    switch (m.phase) {
      case 'preparing': case 'download': if (v.held) v.phase = m.phase; break;
      case 'listening': if (v.held) v.phase = 'listening'; if (m.text != null) v.text = m.text; break;
      case 'level': v.level = m.level; voiceLevel(); return;
      case 'error': {
        const k = { mic: NATIVE ? 'vMicPhone' : 'vMic', os: 'vOs', phoneOs: 'vPhoneOs', unsupported: NATIVE ? 'vUnsupportedPhone' : 'vUnsupported',
          noinput: 'vNoInput' }[m.error];
        const st = v;
        voiceReset();
        const box = cardElOf(st.target) && $('.say', cardElOf(st.target));
        if (box) box.value = st.base;
        toast(k ? t(k) : t('vErr', String(m.error || '').replace(/^other: /, '')));
        if (m.error === 'mic') post({ action: 'micSettings' });
        return;
      }
      case 'done': { const st = v; voiceReset(); voiceDone(st, String(m.text || '')); return; }
    }
    voiceUI();
  }
  function voiceDone(v, text) {
    text = text.trim();
    const el = cardElOf(v.target);
    const box = el && $('.say', el);
    const c = CARDS.get(v.target);
    const full = [v.base, text].filter(Boolean).join(' ');
    if (box) box.value = v.discard || !text ? v.base : full;
    if (v.discard) return;
    if (!text) { if (!v.off) toast(Date.now() - v.at < 1200 ? t('vHold') : t('vNothing')); return; }
    if (!c || !box) return;
    if (v.off) { box.focus(); return; }
    if (decisionOpen(c)) { box.focus(); toast(t('vDecision')); return; }
    if (!c.s) { box.focus(); toast(t('vTaskBox')); return; }
    if (v.test) { box.value = v.base; toast(t('vTest', c.title, full)); return; }   // --voice-file: never send
    if (draftStale(c, el)) { box.focus(); staleDraft(c, el); return; }
    const msg = withFiles(c, full);
    if (msg === null) { box.focus(); return; }
    // the box clears and says "Sent" only once the Mac has the words: from the phone the
    // send can fail, and then they stay in the box
    settle(sendText(c, msg), (ok) => {
      if (!ok) return;
      box.value = box.value.startsWith(full) ? box.value.slice(full.length).trimStart() : box.value;
      if (!box.value) el._draft = null;
      S.att.delete(c.key);
      flash(el, t('vSent'));
    });
  }

  // the pressed card: its button lit, the words in its box, the hint under it
  function voiceUI() {
    const v = S.voice;
    if (v.phase === 'idle') return;
    const el = cardElOf(v.target);
    if (!el) return;
    const m = $('.cb.mic', el);
    if (m) m.className = `cb mic ph-${v.phase}${v.off ? ' off' : ''}`;
    const box = $('.say', el);
    if (box && v.text) { box.value = [v.base, v.text].filter(Boolean).join(' '); box.scrollLeft = box.scrollWidth; }
    const note = { preparing: t('vPreparing'), download: t('vDownload'), finishing: t('vFinishing') }[v.phase] ||
      (v.off ? t('vHintOff') : t(NATIVE ? 'vHintPhone' : 'vHint'));
    el._note = note;
    const n = $('.note', el);
    if (n && n.textContent !== note) n.textContent = note;
    voiceLevel();
  }
  function voiceLevel() {
    const el = cardElOf(S.voice.target);
    if (el) el.style.setProperty('--lv', S.voice.phase === 'listening' ? (S.voice.level || 0).toFixed(2) : '0');
  }
  document.addEventListener('pointerdown', (e) => { const b = e.target.closest('[data-a=mic]'); if (b && (!REMOTE || NATIVE)) voiceDown(e, b); });
  document.addEventListener('pointermove', (e) => {
    const v = S.voice;
    if (!v.held) return;
    const off = !onOwnMic(e);
    if (off !== v.off) { v.off = off; voiceUI(); }
  });
  document.addEventListener('pointerup', (e) => { if (S.voice.held) voiceUp(!onOwnMic(e)); });
  window.addEventListener('blur', () => { if (S.voice.held) voiceUp(true); });
  // the system took the touch, or the app went to the background: keep the words, unsent
  document.addEventListener('pointercancel', () => { if (S.voice.held) voiceUp(true); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && S.voice.held) voiceUp(true); });
  window.ctVoiceOff = () => { if (S.voice.held) voiceUp(true); };

  window.ct = {
    wrapup(st) { S.wrap = st || S.wrap; renderFoot(); },
    voice(m) { voiceMsg(m); },
    files(m) { attached(m); },
    remote(i) { S.remoteInfo = i; renderRemoteBox(); },
    update(d) {
      if (DEMO && !BOOT_DEMO) {
        // keep the real board current underneath the demo; only the language follows live
        S.real = { data: d, tasks: (d.tasks && !Array.isArray(d.tasks)) ? tasksOf(d) : S.real.tasks };
        S.settings = d.settings || {};
        applyLang();
        if (shellKey() !== lastShell) { lastShell = shellKey(); renderAll(); }
        return;
      }
      S.data = d;
      if (d.tasks && !Array.isArray(d.tasks)) {
        S.tasks = tasksOf(d);
        if (REMOTE) S.tasksBase = clone(S.tasks);    // what the phone's changes are measured against
      }
      keepHeldRate();
      S.settings = d.settings || {};
      applyLang();
      syncTasks();
      if (shellKey() !== lastShell || !$('#head')) { lastShell = shellKey(); renderAll(); }
      else { renderList(); renderFoot(); }
      phoneApply();
      phoneAlerts();
    },
    // The iPhone app's quick actions (a long press on its icon): open one of the header's views.
    go(v) {
      if (!['archive', 'timeline'].includes(v)) return;
      closeDialog();
      const b = $(`#head [data-a=${v}]`);
      if (b && S.view !== v) b.click();
    },
    // Events from the app: { type: "stale", sid, mid } when it dropped an action whose
    // prompt had changed or was answered already (contracts C1, C8, C9), { type: "setup",
    // result } after ct-setup ran (C4).
    event(e) {
      if (!e || typeof e !== 'object') return;
      if (e.type === 'stale') onStale(e);
      else if (e.type === 'setup') onSetup(e.result);
    },
    stale(e) { if (e) onStale(e); },
    setup(e) { onSetup(e && e.result !== undefined ? e.result : e); },
    mail(status) {
      S.mail = status || null;
      if (S.view === 'mail') renderMailStatus();
    },
    history(lines) {
      if (DEMO) return;
      S.history = lines || [];
      if (S.view === 'stats') renderList();
    },
    reply(d) {
      if (DEMO || !d || !d.sid) return;
      S.replies.set(d.sid, { at: d.at, text: String(d.text || '') });
      renderList();
    },
    timeline(d) { tlGot(d); },
    archive(d) {
      if (DEMO || !d || typeof d !== 'object') return;
      S.arch = { items: Array.isArray(d.items) ? d.items : [], total: +d.total || 0 };
      S.archVer++;
      if (S.view === 'archive') renderList();
    },
    md,       // for the page tests
    tlTool, tlTurns,
  };

  // ---------------------------------------------------------------- demo (the mockup's sample data)
  const DEMO_NOW = 1797700000;
  function demoData() {
    const T0 = DEMO_NOW;
    const sess = (o) => Object.assign({ alive: true, host: 'vscode', shell_pid: 1, created: T0 - 3600 }, o);
    return {
      sessions: [
        sess({ session_id: 'd1', status: 'working', status_at: T0 - 100, created: T0 - 600, turn_start: T0 - 1950,
          sl: { session_name: 'Generate Shorts (Batch 3/10)', context_window: { context_window_size: 200000, current_usage: { input_tokens: 48320 } } },
          progress: { t: T0 - 5, first: T0 - 1950 - 5, done: 72, total: 100, stage: 'Creating video', detail: 'Scene generation' },
          plan: BOOT_DEMO ? null : { requests: [{ t: T0 - 1950, ask: 'Make 10 Shorts from the long video, batch 3', finished: null, items: [
            { text: 'Cut the long video into scenes', state: 'done' }, { text: 'Pick the 10 strongest moments', state: 'done' },
            { text: 'Generate scenes for batch 3', state: 'doing' }, { text: 'Add captions and music', state: 'todo' },
            { text: 'Export 9:16 files', state: 'todo' }] }] } }),
        sess({ session_id: 'd2', status: 'working', status_at: T0 - 50, created: T0 - 900, turn_start: T0 - 216,
          sl: { session_name: 'Research Trending Topics', context_window: { context_window_size: 50000, current_usage: { input_tokens: 12840 } } },
          progress: { t: T0 - 4, first: T0 - 216 - 4, done: 46, total: 100, stage: 'Scanning channels', detail: 'Analyzing 50 sources' } }),
        sess({ session_id: 'd3', status: 'done', status_at: T0 - 40, created: T0 - 1200, turn_start: T0 - 207, turn_end: T0 - 40,
          ...(BOOT_DEMO ? {} : { reply_at: T0 - 40, reply: 'The Texas script is ready: **6 scenes, 4:52** at a normal reading pace.\n\n' +
            '| Scene | Length |\n|---|---|\n| Cold open | 0:25 |\n| The drought | 1:10 |\n| The rescue | 1:40 |\n\n' +
            'Saved to `scripts/texas.md`.\n\n**What next?**\n1. Record the voiceover\n2. Cut the cold open to 15 seconds\n3. Hold' }),
          last_message: 'Output saved', sl:{ session_name: 'Write Script: Texas Episode', context_window: { context_window_size: 200000, current_usage: { input_tokens: 18320 } } } }),
        sess({ session_id: 'd4', status: 'needs_input', status_at: T0 - 30, created: T0 - 1500, reason: { k: 'question', v: 'Choose intro (A or B)', qs: [{ q: 'Which intro for the Florida episode?', h: 'Intro', multi: false, o: [{ l: 'A: cold open', d: 'Start on the storm footage' }, { l: 'B: map first', d: 'Start on the state map' }] }] },
          sl: { session_name: 'Edit Video: Florida (Final)' } }),
        sess({ session_id: 'd5', status: 'error', status_at: T0 - 20, created: T0 - 1800, reason: { k: 'error', v: 'TTS quota exceeded' },
          sl: { session_name: 'Generate Voiceover' } }),
      ],
      tasks: { tasks: [
        { id: 'w1', title: 'Publish to YouTube & TikTok', status: 'queued', created: T0 - 3000, deps: ['w2', 'w3'] },
        { id: 'w2', title: 'x', status: 'queued', hiddenDemo: true }, { id: 'w3', title: 'y', status: 'queued', hiddenDemo: true },
      ], sessions: {} },
      settings: { lang: 'en' },
      config: { projectRoots: [], vault: null, features: { wrapup: false, mail: false } },
      projects: {}, limits: null, vscode: { windows: [] },
    };
  }
  function demoHistory() {
    const out = [];
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    const base = day0.getTime() / 1000;
    const projs = ['Video channel', 'Website', 'Mobile app', 'Claude Tasks'];
    const mins = [95, 140, 60, 180, 120, 210, 150];
    for (let i = 0; i < 7; i++) {
      let left = mins[i] * 60, k = 0;
      while (left > 0) {
        const d = Math.min(left, 900 + (k * 377) % 1500);
        out.push({ type: 'turn', t: base - (6 - i) * 86400 + 9 * 3600 + k * 1800, dur: d, project: projs[(i + k) % 4], title: ['Generate Shorts', 'Fix checkout', 'Research topics', 'Card layout'][(i + k) % 4] });
        left -= d; k++;
      }
    }
    out.push({ type: 'wait', t: base + 3600, wait: 95 }, { type: 'wait', t: base + 7200, wait: 40 });
    return out;
  }

  if (DEMO) {
    window.ct.update(demoData());
  } else if (REMOTE) {
    document.body.classList.add('remote');
    if (NATIVE) document.body.classList.add('native');
    renderAll();
    remoteLoop();
  } else {
    renderAll();
    post({ action: 'ready' });
  }
})();
