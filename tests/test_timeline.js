// Tests for the work log's page side (the "timeline" part of ui/app.js): how a tool call
// reads as one line, which text ends a turn, and what the log draws.
// Run: node tests/test_timeline.js
// The functions are cut out of app.js as they are, so the test checks the real code.
const fs = require('fs');
const path = require('path');
const ui = path.join(__dirname, '..', 'ui');
const src = fs.readFileSync(path.join(ui, 'app.js'), 'utf8');
global.window = {};
require(path.join(ui, 'i18n.js'));
const I18N = window.I18N;

const escSrc = src.match(/const esc = \(v\) =>[\s\S]*?\[c\]\);/)[0];
const mdSrc = src.slice(src.indexOf('  function inlineMd('), src.indexOf('  function makeCard('));
const tlSrc = src.slice(src.indexOf('  function tlFresh('), src.indexOf('  function renderTimeline('));
const lib = new Function('I18N', `
  const lang = 'uk';
  const t = (k, ...a) => { const v = I18N.uk[k] !== undefined ? I18N.uk[k] : I18N.en[k]; return typeof v === 'function' ? v(...a) : (v ?? k); };
  const dur = (s) => t('dur', s);
  const uid = () => 'r1';
  const S = { tasks: { sessions: { s1: { rate: { 'a5.0': { v: 1, note: 'супер' } } } } } };
  const DEMO = false, REMOTE = false, RANK = {};
  ${escSrc}
  ${mdSrc}
  ${tlSrc}
  return { tlTool, tlTurns, tlHtml, tlFresh, S };
`)(I18N);
const { tlTool, tlTurns, tlHtml, tlFresh } = lib;

let failed = 0;
function check(cond, what, got) {
  console.log((cond ? '  ok    ' : '  FAIL  ') + what + (cond ? '' : `\n        got: ${typeof got === 'string' ? got : JSON.stringify(got)}`));
  if (!cond) failed++;
}

console.log('tool lines');
let x = tlTool('Bash', { command: 'git status --short\ngit log', description: 'Show status' });
check(x.n === 'Bash' && x.a === 'git status --short …' && x.d.startsWith('# Show status\n'), 'Bash: first line of the command, the rest when opened', x);
x = tlTool('Read', { file_path: '/Users/anna/.claude-tasks/ui/app.js', offset: 100, limit: 50 });
check(x.a === '~/.claude-tasks/ui/app.js:100-150', 'Read: home as ~, the lines read', x);
x = tlTool('Edit', { file_path: '/Users/a/p/f.js', old_string: 'a\nb', new_string: 'c' });
check(x.a === '~/p/f.js  +1 −2' && x.diff && x.d === '- a\n- b\n+ c', 'Edit: lines added and removed, a diff when opened', x);
x = tlTool('Write', { file_path: '/tmp/x.md', content: '1\n2\n3' });
check(x.a === '/tmp/x.md  3 рядки', 'Write: path and size', x);
x = tlTool('mcp__claude_ai_Intuit_QuickBooks__bank_feed_categorize', { account_id: '154', post: true });
check(x.n === 'Intuit QuickBooks · bank_feed_categorize' && x.a.includes('"post": true'), 'an MCP tool: server and tool name, its input as JSON', x);
x = tlTool('Agent', { description: 'Reply toggle', subagent_type: 'fork', prompt: 'do it' });
check(x.a === 'Reply toggle (fork)' && x.d === 'do it', 'Agent: what it was asked to do', x);
x = tlTool('/Users/x/y/z/a/b/c/d/e', null);
check(typeof x.a === 'string', 'an unknown tool with no input does not break', x);
const deep = '/Users/a/one/two/three/four/five/six.js';
check(tlTool('Read', { file_path: deep }).a === '~/one/…/four/five/six.js', 'a deep path keeps its start and its end', tlTool('Read', { file_path: deep }).a);

console.log('turns');
const ev = [
  { k: 'user', id: 'u1', t: 1, text: 'Зроби <b>вкладку</b>' },
  { k: 'text', id: 'a2.0', t: 2, text: 'Дивлюся код.' },
  { k: 'tool', id: 'toolu_1', t: 3, name: 'Bash', inp: { command: 'ls' } },
  { k: 'user', id: 'q1', t: 4, text: 'і ще кнопку', mid: true },
  { k: 'tool', id: 'toolu_2', t: 5, name: 'Read', inp: { file_path: '/a' } },
  { k: 'text', id: 'a5.0', t: 6, text: '**Готово.** Вкладка є.' },
  { k: 'end', id: 'e1', t: 6, ms: 300000 },
  { k: 'user', id: 'u2', t: 7, text: 'далі' },
  { k: 'tool', id: 'toolu_3', t: 8, name: 'Bash', inp: { command: 'make' } },
];
const tt = tlTurns(ev);
check(tt.fin.size === 1 && tt.fin.get('a5.0').ms === 300000 && tt.ended.has('e1'), 'the last text before a turn ends is its answer', [...tt.fin]);
check(!tt.fin.has('a2.0'), 'a text in the middle of a turn is not an answer');
const t2 = tlTurns([{ k: 'user', id: 'u', t: 1, text: 'x' }, { k: 'tool', id: 't', t: 2, name: 'Bash', inp: {} }, { k: 'end', id: 'e', t: 3, ms: 5 }]);
check(t2.fin.size === 0 && !t2.ended.has('e'), 'a turn with no words has no answer; its end shows as a line');

console.log('drawing');
const L = tlFresh('s1');
L.ev = ev; L.end = 100;
L.res.set('toolu_1', { k: 'res', id: 'toolu_1', out: 'a.txt', err: false, n: 1 });
L.res.set('toolu_2', { k: 'res', id: 'toolu_2', out: 'nope', err: true, n: 1 });
let h = tlHtml(L, 'all', true);
check(h.includes('Зроби &lt;b&gt;вкладку&lt;/b&gt;') && !h.includes('<b>вкладку</b>'), "the user's words are escaped", h);
check(h.includes('class="tl-tool ok') && h.includes('class="tl-tool err') && h.includes('class="tl-tool run'),
  'dots: done, failed, still running in the open turn', h);
check(h.includes('class="tl-u user mid'), 'the mid-turn message is set in', h);
check(h.includes('class="tl-fin"') && h.includes('<b>Готово.</b>') && h.includes('5 хв 0 с'), 'the answer in its box with the turn length', h);
check(h.includes('tlr up on') && h.includes('value="супер"'), 'the saved rating and its note show', h);
check(!h.includes('хід завершено'), 'no separate end line when the answer box shows the end', h);
check(!h.includes('tl-io'), 'tool lines are closed until clicked', h);
L.open.add('toolu_1'); L.open.add('toolu_2');
h = tlHtml(L, 'all', true);
check(h.includes('<div class="tl-in">') === false && h.includes('<div class="tl-res">a.txt</div>') && h.includes('<div class="tl-res err">nope</div>'),
  'an opened line shows its result (and no input when it says nothing more)', h);
L.open.clear();
h = tlHtml(L, 'answers', true);
check(!h.includes('tl-tool') && !h.includes('Дивлюся код') && h.includes('tl-fin') && h.includes('і ще кнопку'),
  '"Answers" keeps the messages and the answers only', h);
h = tlHtml(L, 'all', false);
check(!h.includes('tl-tool run') && h.includes('tl-tool none'), 'a session that stopped has no running dots', h);
L.more = true;
check(tlHtml(L, 'all', false).startsWith('<button class="tlmore"'), 'the "Earlier" button when there is more');
const E = tlFresh('s1');
check(tlHtml(E, 'all', false).includes('Завантажую'), 'loading before the first answer');
E.end = 0;
check(tlHtml(E, 'all', false).includes('Тут поки нічого'), 'an empty log says so');
E.dead = true;
check(tlHtml(E, 'all', false).includes('не знайдено'), 'a missing transcript says so');

console.log();
console.log(failed ? `FAILED: ${failed}` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
