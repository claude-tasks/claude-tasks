// Tests for the interface strings (ui/i18n.js) and how ui/app.js uses them.
// Run: node tests/test_i18n.js
'use strict';
const fs = require('fs');
const path = require('path');

global.window = {};
require(path.join(__dirname, '..', 'ui', 'i18n.js'));
const I = window.I18N;
const app = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.html'), 'utf8');

let failed = 0;
function check(cond, what, got) {
  console.log((cond ? '  ok    ' : '  FAIL  ') + what + (cond ? '' : `\n        got: ${got}`));
  if (!cond) failed++;
}

// every value as the user can see it: functions with a few sample arguments
const ARGS = [[0], [1], [2], [5], [21], [1.5], ['X'], ['X', 'Y'], [1797700000]];
function shown(v) {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'function') return ARGS.map((a) => { try { return String(v(...a)); } catch (e) { return ''; } });
  return [];
}

// the same keys, of the same kind, in both languages
const en = Object.keys(I.en), uk = Object.keys(I.uk);
check(en.filter((k) => !(k in I.uk)).length === 0, 'every English key has a Ukrainian one', en.filter((k) => !(k in I.uk)));
check(uk.filter((k) => !(k in I.en)).length === 0, 'every Ukrainian key has an English one', uk.filter((k) => !(k in I.en)));
check(en.every((k) => typeof I.en[k] === typeof I.uk[k]), 'each key is the same kind in both', en.filter((k) => typeof I.en[k] !== typeof I.uk[k]));

// every key app.js asks for exists (t('x'), and the keys kept in its label maps)
const used = new Set([...app.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((m) => m[1]));
for (const m of app.matchAll(/'((?:host|st|setup|cfg|lang|tip|act|att|v|m)[A-Z][A-Za-z0-9]*)'/g)) used.add(m[1]);
for (const m of app.matchAll(/\[\s*'[a-z]+',\s*'([A-Za-z0-9]+)'\s*\]/g)) used.add(m[1]);
const missing = [...used].filter((k) => !(k in I.en) && /[A-Z]/.test(k) && !/^(dragRegion|saveSettings|saveTasks|saveConfig|mailStatus|mailPickKey|mailConnect|voiceStart|voiceStop|micSettings|remoteInfo|remoteNewKey|scanAgain|wrapupReport|pickFiles|openURL|openFolder|focusTask|hiddenDemo|replyOpen|planOpen|pausedAt|pauseKind|syncedAt|startedAt|cwdSet|tasksBase|setupBusy|setupResult|setupConfirm|cfgPending|setupState|setupShown|setupItems|setupList|setupHtml|setupRowHtml|setupTimer|setupBox|stopConfirm)$/.test(k));
check(missing.length === 0, 'every key app.js uses is defined', missing);

// no em or en dash anywhere a user can read
const dash = [];
for (const L of ['en', 'uk']) for (const k of Object.keys(I[L])) for (const s of shown(I[L][k])) if (/[\u2013\u2014]/.test(s)) dash.push(`${L}.${k}`);
check(dash.length === 0, 'no em or en dash in any string', dash);
check(!/[\u2013\u2014]/.test(app) && !/[\u2013\u2014]/.test(html), 'no em or en dash in app.js or index.html', 'found one');

// plurals: English one / other, Ukrainian one / few / many
const ukForms = { 1: 'залежність', 2: 'залежності', 4: 'залежності', 5: 'залежностей', 11: 'залежностей', 12: 'залежностей',
  14: 'залежностей', 21: 'залежність', 22: 'залежності', 25: 'залежностей', 101: 'залежність', 111: 'залежностей' };
for (const [n, w] of Object.entries(ukForms)) check(I.uk.deps(+n) === `${n} ${w}`, `uk deps(${n}) = "${n} ${w}"`, I.uk.deps(+n));
check(I.uk.mMsgs(1) === '1 лист' && I.uk.mMsgs(3) === '3 листи' && I.uk.mMsgs(11) === '11 листів' && I.uk.mMsgs(1234) === '1\u00a0234 листи' && I.uk.mMsgs(1235) === '1\u00a0235 листів',
  'uk letters: 1 лист, 3 листи, 11 листів, 1 234 листи, 1 235 листів', [1, 3, 11, 1234, 1235].map(I.uk.mMsgs).join(' | '));
check(I.uk.waitsN(1) === '1 очікування сьогодні' && I.uk.waitsN(5) === '5 очікувань сьогодні' && I.uk.waitsN(22) === '22 очікування сьогодні',
  'uk waits: 1 очікування, 5 очікувань, 22 очікування', [1, 5, 22].map(I.uk.waitsN).join(' | '));
check(I.en.deps(1) === '1 dependency' && I.en.deps(2) === '2 dependencies', 'en dependency / dependencies', [1, 2].map(I.en.deps).join(' | '));
check(I.en.mMsgs(1) === '1 message' && I.en.mMsgs(1234) === '1,234 messages', 'en 1 message, 1,234 messages', [1, 1234].map(I.en.mMsgs).join(' | '));
check(I.en.waitsN(1) === '1 wait today' && I.en.waitsN(3) === '3 waits today', 'en 1 wait, 3 waits', [1, 3].map(I.en.waitsN).join(' | '));

// short durations round to whole minutes before they split into hours: never "60m" (review 7)
check(I.en.durShort(3569) === '59m' && I.en.durShort(3570) === '1h 0m' && I.en.durShort(3599) === '1h 0m' && I.en.durShort(7190) === '2h 0m',
  'en: 59m, then 1h 0m (not 60m), 2h 0m (not 1h 60m)', [3569, 3570, 3599, 7190].map(I.en.durShort).join(' | '));
check(I.uk.durShort(3599) === '1 год 0 хв' && I.uk.durShort(7190) === '2 год 0 хв', 'uk: 1 год 0 хв, 2 год 0 хв',
  [3599, 7190].map(I.uk.durShort).join(' | '));
const sixty = [];
for (const L of ['en', 'uk']) {
  for (let s = 0; s <= 3 * 86400; s += 1) {
    const v = I[L].durShort(s), m = v.match(/(\d+) ?(?:m|хв)$/);
    if (m && +m[1] > 59) { sixty.push(`${L} ${s}: ${v}`); break; }
  }
}
check(sixty.length === 0, 'no minute count above 59, from 0 s to 3 days', sixty.join(', '));

// no English left in the Ukrainian interface: Latin letters only in names, «quoted» labels
// of Google's pages, paths and the sample arguments
const NAMES = /\b(Claude|Tasks|Code|VS|Cursor|Windsurf|tmux|iTerm|iPhone|iOS|macOS|Mac|Wi-Fi|HTTPS|HTTP|Tailscale|QR|Obsidian|Google|Cloud|Mail|Safari|Apple|JSON|client_secret_|json|Esc|UA|English|X|Y)\b/g;
const latin = [];
for (const k of uk) {
  if (['locale', 'mailPrompt', 'langEn', 'langOther'].includes(k)) continue;
  for (let s of shown(I.uk[k])) {
    if (/NaN|Invalid Date|undefined/.test(s)) continue;     // a sample argument of the wrong kind
    s = s.replace(/«[^»]*»/g, '').replace(/~\/\S+/g, '').replace(/<\/?b>|<br>/g, '').replace(NAMES, '');
    if (/[A-Za-z]{2,}/.test(s)) { latin.push(`${k}: ${s}`); break; }
  }
}
check(latin.length === 0, 'no English words in the Ukrainian strings', latin.join('\n        '));
check(!Object.values(I.uk).some((v) => shown(v).some((s) => /\bETA\b/.test(s))), 'no "ETA" in Ukrainian', I.uk.etaLbl);

// nothing a user reads is written into app.js or index.html instead of i18n.js
const code = app.replace(/^\s*\/\/.*$/gm, '');    // its comments may name things
for (const s of ['Українська', 'English', '>OK<', "'—'"]) check(!code.includes(s), `app.js has no hard-coded ${s}`, s);
check(!/<title>[^<]*<\/title>/.test(html) || /<title>Claude Tasks<\/title>/.test(html), 'index.html shows only the product name', html);

console.log(failed ? `\nFAILED: ${failed}` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
