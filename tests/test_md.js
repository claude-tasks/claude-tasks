// Tests for the light markdown of the card's Reply toggle (md() in ui/app.js).
// Run: node tests/test_md.js
// The functions are cut out of app.js as they are, so the test checks the real code.
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
const escSrc = src.match(/const esc = \(v\) =>[\s\S]*?\[c\]\);/)[0];
const mdSrc = src.slice(src.indexOf('  function inlineMd('), src.indexOf('  function makeCard('));
const md = new Function(`${escSrc}\n${mdSrc}\nreturn md;`)();

let failed = 0;
function check(cond, what, got) {
  console.log((cond ? '  ok    ' : '  FAIL  ') + what + (cond ? '' : `\n        got: ${got}`));
  if (!cond) failed++;
}
const has = (html, s) => html.includes(s);

let h = md('<script>alert(1)</script> & "x"');
check(!has(h, '<script>') && has(h, '&lt;script&gt;') && has(h, '&amp;'), 'HTML in the reply is escaped, never run', h);

h = md('**Готово.** Файл `a<b>.md` збережено, *важливо*.');
check(has(h, '<b>Готово.</b>') && has(h, '<code>a&lt;b&gt;.md</code>') && has(h, '<i>важливо</i>'), 'bold, inline code (escaped), italic', h);

h = md('snake_case_name and 2*3*4 stay as they are');
check(!has(h, '<i>') && has(h, 'snake_case_name'), 'no italics from underscores or arithmetic', h);

h = md('| Account | Bank |\n|---|---|\n| Checking | $723.88 |\n| Card | $1,166.84 |');
check(has(h, '<table>') && has(h, '<th>Account</th>') && has(h, '<td>$723.88</td>') && !has(h, '---'), 'table with a header row, separator dropped', h);

h = md('**What next?**\n1. **(Recommended)** Rules first\n2. Card gap\n\n3. Income\n- a\n- b');
check(has(h, '<ol><li value="1">') && has(h, '<li value="3">Income</li>') && has(h, '<ul><li>a</li><li>b</li></ul>'),
  'numbered list keeps its numbers across a blank line; bullets after it', h);

h = md('- top\n  - nested\n- next');
check(has(h, '<li class="sub">nested</li>') && (h.match(/<ul>/g) || []).length === 1, 'nested item marked, one list', h);

h = md('## Heading\ntext line one\ntext line two\n\nnew para');
check(has(h, '<div class="h">Heading</div>') && has(h, '<p>text line one<br>text line two</p>') && has(h, '<p>new para</p>'),
  'heading, lines of one paragraph, new paragraph', h);

h = md('```js\nconst a = 1 < 2;\n**not bold**\n```\nafter');
check(has(h, '<pre>const a = 1 &lt; 2;\n**not bold**</pre>') && has(h, '<p>after</p>'), 'fenced code kept verbatim and escaped', h);

h = md('See [the report](https://example.com/x?a=1&b=2) now');
check(has(h, '<u>the report</u>') && !has(h, '<a '), 'links show as text, no anchor that could move the page', h);

h = md('> quoted\n---\nend');
check(has(h, '<blockquote>quoted</blockquote>') && has(h, '<hr>'), 'quote and rule', h);

check(md('') === '', 'empty reply gives nothing', md(''));

// bug 34: what the review found
h = md('call __init__ and __main__ here, then __really bold__');
check(!has(h, '<b>init</b>') && has(h, '__init__') && has(h, '__main__') && has(h, '<b>really bold</b>'), 'a Python name like __init__ stays as it is', h);

h = md('**a*b** and 2**10');
check(has(h, '<b>a*b</b>') && has(h, '2**10'), 'a single * inside bold', h);

h = md('| op | example |\n|---|---|\n| or | `a|b` |\n| pipe | a \\| b |');
check(has(h, '<td><code>a|b</code></td>') && has(h, '<td>a | b</td>') && (h.match(/<td>/g) || []).length === 4, 'a | in inline code or written \\| does not split a cell', h);

h = md('| a | b |\n|---|---|\n| - | - |');
check(has(h, '<td>-</td><td>-</td>'), 'a data row of dashes is kept (only the second row is the separator)', h);

h = md('See [the docs](https://x.org/a_(b)) now');
check(has(h, '<u>the docs</u> now') && !has(h, ')'), 'a link whose address holds brackets loses nothing', h);

h = md('````md\n```js\ninner\n```\n````\nafter');
check(has(h, '<pre>```js\ninner\n```</pre>') && has(h, '<p>after</p>'), 'a four-backtick fence holds a three-backtick one', h);

h = md('~~~\n<b>x</b>\n~~~');
check(h === '<pre>&lt;b&gt;x&lt;/b&gt;</pre>', 'a tilde fence', h);

h = md('  ```\n  indented\n  ```');
check(h === '<pre>indented</pre>', 'an indented fence takes its indent off the code', h);

h = md('`` a ` b `` and ```x``` and `unclosed');
check(has(h, '<code>a ` b</code>') && has(h, '<code>x</code>') && has(h, '`unclosed'), 'code spans of several backticks', h);

h = md('a \u00000\u0000 b `c` \u00010\u0001');
check(!has(h, 'undefined') && has(h, '<code>c</code>'), 'marker characters in the text cannot pull in code', h);

// fuzzing (the review's mdfuzz.js, seeded): whatever the text, only the tags md() means to write
{
  const ALLOWED = /^<\/?(p|br|b|i|u|code|pre|table|tr|th|td|ul|ol|li|div|hr|blockquote)( class="(sub|h)"| value="-?[0-9.e+]+")*>$/;
  const parts = ['<', '>', '"', "'", '&', '`', '*', '_', '[', ']', '(', ')', '|', '-', '#', '\n', '\r\n', ' ', '  ', '1. ', '- ',
    '```', '~~~', '\u0000', '\u0001', '\u0002', '0', 'a', 'img', 'onerror=', 'script', '&lt;', '\\', '__', '**'];
  let seed = 20261219;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const bad = [];
  for (let k = 0; k < 30000; k++) {
    let s = '';
    for (let j = 1 + rnd(30); j > 0; j--) s += parts[rnd(parts.length)];
    const tags = (md(s).match(/<[^>]*>/g) || []).filter((x) => !ALLOWED.test(x));
    if (tags.length && bad.length < 3) bad.push(JSON.stringify(s) + ' => ' + tags.join(' '));
  }
  check(!bad.length, '30,000 random texts give only the tags md() writes', bad.join('\n        '));
}

// every second the open replies are drawn again: pathological text must stay fast
for (const [name, s] of [['[', '['.repeat(20000)], ['**a ', '**a '.repeat(10000)], ['__a ', '__a '.repeat(10000)],
  ['`a', '`a'.repeat(10000)], ['[a](', '[a]('.repeat(5000)], ['row', '|' + ' `|'.repeat(5000)], [' *', ' *'.repeat(20000)],
  ['fences', '```\n'.repeat(3000) + '````'.repeat(1000)]]) {
  const t0 = process.hrtime.bigint();
  md(s);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check(ms < 60, `20,000 characters of "${name}" take under 60 ms (${ms.toFixed(1)} ms)`, ms);
}

console.log(failed ? `\nFAILED: ${failed}` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
