'use strict';
// Settings follow-ups 2: a fixed order for the parts of a group's summary line; three lines that sat at the far left edge;
// no lone ⓘ under an empty Codex box; the booking dialog's time box follows the theme; one reading of the box setting.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

// Build the real stSum from the source, with a fake page; returns { stSum, text(group) }.
function summaryHarness() {
  const from = app.indexOf('const stSumParts = {};');
  const to = app.indexOf('let stCurGroup');
  assert.ok(from > 0 && to > from, 'the summary helpers are in one block');
  const home = /const ST_SUM_HOME = [^\n]*\n\s*const stSumHome = [^\n]*/.exec(app);
  assert.ok(home, 'ST_SUM_HOME and stSumHome are found');
  const sfrom = app.indexOf('function stSum(');
  const sto = app.indexOf('\n    }\n', sfrom) + 7;
  const els = {};
  const document = { getElementById: (id) => (els[id] ||= { textContent: '', innerHTML: '', classList: { toggle() {} } }) };
  const esc = (s) => String(s);
  const src = `${home[0]}\n${app.slice(from, to)}\n${app.slice(sfrom, sto)}\nreturn stSum;`;
  const stSum = new Function('document', 'esc', src)(document, esc);
  return { stSum, text: (g) => els[`st-sum-${g}`].textContent };
}

test('the Upkeep summary reads in one fixed order whichever loader answers first', () => {
  const parts = [['backups', 'last', 'Backups off'], ['status', 'selfcheck', 'Self-check: not checked yet'], ['status', 'updates', 'Up to date'], ['status', 'memory', 'Memory: all fine']];
  const want = 'Backups off · Self-check: not checked yet · Up to date · Memory: all fine';
  for (const order of [[0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]]) {
    const h = summaryHarness();
    for (const i of order) h.stSum(...parts[i]);
    assert.strictEqual(h.text('upkeep'), want);
  }
});

test('every group has a key order, and a key it does not list goes last in arrival order', () => {
  const h = summaryHarness();
  h.stSum('status', 'health', 'Health: all fine');
  h.stSum('status', 'security', 'Security: all good');
  h.stSum('status', 'setup', 'Setup: all good');
  assert.strictEqual(h.text('review-checks'), 'Setup: all good · Security: all good · Health: all fine');
  const m = summaryHarness();
  m.stSum('money', 'month', 'no monthly cap');
  m.stSum('models', 'prov', '2 provider keys');
  m.stSum('money', 'mystery', 'zz');
  m.stSum('money', 'other', 'yy');
  m.stSum('money', 'spend', 'No spend');
  assert.strictEqual(m.text('money'), '2 provider keys · No spend · no monthly cap · zz · yy');
  for (const g of ['review-checks', 'upkeep', 'safety', 'money', 'you', 'tools']) assert.match(app, new RegExp(`(?:'${g}'|\\b${g}): \\[`), `${g} has an order`);
});

test('the three lines that sat at the left edge take the section\'s text column', () => {
  // the Health list and the Model hint are section hints with no margin-left:0 of their own, so the two-pane indent reaches them
  for (const id of ['st-hl-list']) {
    const m = new RegExp(`<div id="${id}"[^>]*>`).exec(app);
    assert.ok(m && m[0].includes('class="st-hint'), `${id} is a section hint`);
    assert.ok(!/margin-left:\s*0/.test(m[0]), `${id} has no margin-left:0`);
  }
  assert.ok(app.includes('<div class="st-hint">auto picks the cheapest Claude model.</div>'), 'the Model hint has no margin-left:0');
  // the kinds sit in one box beside their label, so a wrapped one lines up under the first
  assert.match(app, /<label[^>]*>Kinds of agent<\/label><span class="sc-kind-list">\$\{SC_CLASSES\.map/);
  assert.match(html, /\.sc-kinds \.sc-kind-list \{[^}]*flex: 1 1 0;[^}]*display: flex; flex-wrap: wrap;/);
});

test('no lone ⓘ under "Nothing to show yet.": the empty Codex box is hidden', () => {
  assert.match(app, /<div id="st-cw-codex" hidden><\/div>/);
  assert.match(app, /codexBox\.hidden = !codex && cur !== 'off';/);
  assert.match(html, /\[hidden\] \+ \.st-info/, 'an ⓘ after a hidden box is not shown');
});

test('the booking dialog\'s time box follows the theme (no fixed dark colour-scheme)', () => {
  assert.doesNotMatch(html, /\.bk-modal input\[type="time"\], \.bk-modal input\[type="number"\] \{[^}]*color-scheme/);
  assert.match(html, /html:not\(\.mm-simple\.mm-light\):not\(\[data-look="broadsheet"\]\):not\(\[data-look="quiet"\]\) \.bk-modal input\[type="time"\]/);
  assert.match(html, /html\[data-look="quiet"\]\.mm-dark \.bk-modal input\[type="time"\]/);
  assert.match(html, /\.bk-modal input\[type="time"\][^{]*\{ width: 100%;[^}]*background: var\(--bg-input\);[^}]*color: var\(--text\)/);
});

test('both box helpers agree, also for a stray stored value', () => {
  const sb = /const stBoxWords = [^\n]*\n\s*const stSandboxText = [^\n]*/.exec(app);
  const fn = /function sandboxNowText\(sbd, toolsDefault\) \{[\s\S]*?\n    \}/.exec(app);
  assert.ok(sb && fn);
  const make = new Function('AGENTS', `${sb[0]}\n${fn[0]}\nreturn { stSandboxText, sandboxNowText };`);
  const { stSandboxText, sandboxNowText } = make([]);
  for (const [member, admin, boxed] of [['container', 'container', true], ['off', 'off', false], ['host', 'host', false], [undefined, undefined, true]]) {
    const t = stSandboxText({ member, admin });
    const said = t.startsWith("Members' agents in a box") || t === 'Every agent in a box';   // one line when members and admins match
    const now = / member-owned: sandboxed\./.test(sandboxNowText({ member, admin }, 'hub'));
    assert.strictEqual(said, boxed, `summary for ${member}`);
    assert.strictEqual(now, said, `the two lines agree for ${member}`);
  }
  assert.match(sandboxNowText({ member: 'host', admin: 'host' }, 'hub'), /member-owned: on the host\./);
  assert.match(sandboxNowText({ member: 'host', admin: 'host' }, 'hub'), /: on the host, your Maestro's own tools;/);
});
