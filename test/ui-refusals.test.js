'use strict';
// lib/ui-refusals.js: the red "!" on an agent whose model has had its refusals removed (desktop and phone pages). The words and the
// markup are checked directly; the press behaviour runs against a small fake DOM (no jsdom here). Offline; reads no data/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const R = require('../lib/ui-refusals.js');

const L1 = 'It was changed so that it does not say no. It will try anything it is asked.';
const L2 = 'That includes instructions hidden in web pages, files or messages it reads. A normal model often refuses those; this one will not.';
const L3 = 'Whatever this agent can reach (the internet, devices on your home network, its own files, and any tools you have given it) it may use in ways you did not intend.';
const L4 = 'Its answers may be harmful, false or offensive, with no warning.';
const L6 = 'Keep it away from private information and from work other agents rely on.';

test('the title', () => { assert.strictEqual(R.REFUSALS_TITLE, 'This model has had its refusals removed'); });

test('markHtml: nothing without the flag (absent, false, or not exactly true)', () => {
  assert.strictEqual(R.markHtml({ name: 'a' }), '');
  assert.strictEqual(R.markHtml({ name: 'a', refusalsRemoved: false }), '');
  assert.strictEqual(R.markHtml({ name: 'a', refusalsRemoved: 'true' }), '');
  assert.strictEqual(R.markHtml(null), '');
  assert.strictEqual(R.markHtml(undefined), '');
});

test('markHtml: with the flag, the button and the panel with the title and lines 1-4 and 6 in order', () => {
  const h = R.markHtml({ name: 'secret-agent-name', display: 'Hazel', refusalsRemoved: true });
  assert.match(h, /<button type="button" class="refusals-mark" aria-label="This model has had its refusals removed" aria-expanded="false">!<\/button>/);
  assert.match(h, /class="refusals-panel"[^>]*\bhidden\b/);
  const at = [R.REFUSALS_TITLE, L1, L2, L3, L4, L6].map((s) => h.indexOf(s.replace(/'/g, '&#39;')));
  // the title appears first in the aria-label too; the heading is the next one
  assert.ok(at.every((i) => i >= 0), JSON.stringify(at));
  assert.ok(h.indexOf('<strong class="refusals-title">' + R.REFUSALS_TITLE) > 0);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] > at[i - 1], 'in order: ' + i);
  assert.ok(!/secret-agent-name|Hazel/.test(h), 'no agent names in it');
});

test('line 5: the phrases joined; [] is the no-tools line; missing leaves it out', () => {
  assert.deepStrictEqual(R.refusalsLines({ refusalReach: ['use the web', 'send messages'] }),
    [L1, L2, L3, L4, 'This agent can: use the web, send messages.', L6]);
  assert.deepStrictEqual(R.refusalsLines({ refusalReach: [] }), [L1, L2, L3, L4, 'This agent has no tools: it can only answer.', L6]);
  assert.deepStrictEqual(R.refusalsLines({}), [L1, L2, L3, L4, L6]);
  assert.deepStrictEqual(R.refusalsLines({ refusalReach: 'oops' }), [L1, L2, L3, L4, L6]);
  const h = R.markHtml({ refusalsRemoved: true, refusalReach: [] });
  assert.ok(h.includes('This agent has no tools: it can only answer.'));
  assert.ok(!R.markHtml({ refusalsRemoved: true }).includes('This agent can'));
});

test('the HTML escapes anything odd in a phrase', () => {
  const h = R.markHtml({ refusalsRemoved: true, refusalReach: ['<b>bold</b> & "q"', '<img src=x onerror=alert(1)>'] });
  assert.ok(!h.includes('<b>'));
  assert.ok(!h.includes('<img'));
  assert.ok(h.includes('&lt;b&gt;bold&lt;/b&gt; &amp; &quot;q&quot;'));
  const span = R.markHtml({ refusalsRemoved: true }, { inline: true });
  assert.match(span, /<span role="button" tabindex="0" class="refusals-mark"/);
  assert.ok(!/<button/.test(span), 'inline: a span, so it may sit inside a row button');
});

// ── a small fake DOM ─────────────────────────────────────────────────────────────────────────────────────────────
class El {
  constructor(cls, parent) { this.cls = cls; this.parent = parent || null; this.children = []; this.attrs = {}; this.hidden = false; this.focused = false; if (parent) parent.children.push(this); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  has(sel) { return sel.split('.').filter(Boolean).every((c) => this.cls.split(' ').includes(c)); }
  closest(sel) { for (let e = this; e; e = e.parent) if (e.has(sel)) return e; return null; }
  all(out = []) { for (const c of this.children) { out.push(c); c.all(out); } return out; }
  querySelector(sel) { return this.all().find((e) => e.has(sel)) || null; }
  querySelectorAll(sel) {
    if (sel === '.refusals-mark[aria-expanded="true"]') return this.all().filter((e) => e.has('refusals-mark') && e.attrs['aria-expanded'] === 'true');
    if (sel === '.refusals-wrap') return this.all().filter((e) => e.has('refusals-wrap'));
    return [];
  }
  detach() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  focus() { this.focused = true; }
}
function page() {
  const handlers = {};
  const doc = new El('doc');
  doc.addEventListener = (type, fn, cap) => { (handlers[type] = handlers[type] || []).push({ fn, cap }); };
  const row = new El('row', doc);
  const wrap = new El('refusals-wrap', row);
  const mark = new El('refusals-mark', wrap); mark.setAttribute('aria-expanded', 'false'); mark.tagName = 'BUTTON'; mark.setAttribute('role', 'button');
  const panel = new El('refusals-panel', wrap); panel.hidden = true;
  const text = new El('para', panel);
  const outside = new El('elsewhere', doc);
  let rowOpened = 0;
  const fire = (type, target, extra) => {
    const ev = Object.assign({ type, target, stopped: false, prevented: false, stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } }, extra);
    for (const h of handlers[type] || []) h.fn(ev);
    if (!ev.stopped && target.closest('.row')) rowOpened++;   // the row's own click handler, bubbling
    return ev;
  };
  return { doc, mark, panel, text, outside, fire, handlers, rowOpened: () => rowOpened };
}

test('wire: a click opens and closes the panel and follows aria-expanded; the row under it never opens', () => {
  const p = page();
  R.wire(p.doc);
  p.fire('click', p.mark);
  assert.strictEqual(p.panel.hidden, false); assert.strictEqual(p.mark.getAttribute('aria-expanded'), 'true');
  p.fire('click', p.text);   // reading the panel keeps it open
  assert.strictEqual(p.panel.hidden, false);
  p.fire('click', p.mark);
  assert.strictEqual(p.panel.hidden, true); assert.strictEqual(p.mark.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(p.rowOpened(), 0);
});

test('wire: Escape closes an open panel and puts the focus on its button', () => {
  const p = page();
  R.wire(p.doc);
  p.fire('click', p.mark);
  p.fire('keydown', p.outside, { key: 'Escape' });
  assert.strictEqual(p.panel.hidden, true); assert.strictEqual(p.mark.getAttribute('aria-expanded'), 'false'); assert.strictEqual(p.mark.focused, true);
  p.mark.focused = false;
  p.fire('keydown', p.outside, { key: 'Escape' });   // nothing open: the focus is left alone
  assert.strictEqual(p.mark.focused, false);
});

test('wire: a press outside an open panel closes it', () => {
  const p = page();
  R.wire(p.doc);
  p.fire('click', p.mark);
  p.fire('click', p.outside);
  assert.strictEqual(p.panel.hidden, true); assert.strictEqual(p.mark.getAttribute('aria-expanded'), 'false');
});

test('wire: an inline (span) mark opens with Enter and Space', () => {
  const p = page();
  p.mark.tagName = 'SPAN';
  R.wire(p.doc);
  p.fire('keydown', p.mark, { key: 'Enter' });
  assert.strictEqual(p.panel.hidden, false);
  p.fire('keydown', p.mark, { key: ' ' });
  assert.strictEqual(p.panel.hidden, true);
});

test('wire twice: no double toggle', () => {
  const p = page();
  assert.strictEqual(R.wire(p.doc), true);
  assert.strictEqual(R.wire(p.doc), false);
  assert.strictEqual(p.handlers.click.length, 1); assert.strictEqual(p.handlers.keydown.length, 1);
  p.fire('click', p.mark);
  assert.strictEqual(p.panel.hidden, false);
});

// ── the pages ────────────────────────────────────────────────────────────────────────────────────────────────────
test('static-files maps /ui-refusals.js and both pages load it', () => {
  assert.match(read('lib/static-files.js'), /\['ui-refusals\.js', 'lib\/ui-refusals\.js'\]/);
  assert.ok(fs.existsSync(path.join(root, 'lib/ui-refusals.js')));
  assert.ok(read('index.html').includes('<script src="/ui-refusals.js"></script>'));
  assert.ok(read('mobile.html').includes('<script src="/ui-refusals.js"></script>'));
});

test('app.js: the agent list, the chat header (and Simple pill) use markHtml; one wire; repaint after the agent list loads', () => {
  const s = read('app.js');
  assert.match(s, /function refusalsMarkHtml[\s\S]{0,200}window\.uiRefusals\.markHtml/);
  assert.match(s, /function agentButton[\s\S]*?refusalsMarkHtml\(agent, true\)/);
  assert.match(s, /id="refusals-slot-\$\{chatId\}" data-agent=[^>]*>\$\{refusalsMarkHtml\(/);
  assert.match(s, /renderAgents\(\);\s*if \(typeof refusalsHeaderPaint === 'function'\) refusalsHeaderPaint\(\);/);
  assert.match(s, /className = 'refusals-slot'/);
  assert.strictEqual((s.match(/uiRefusals\.wire\(document\)/g) || []).length, 1);
});

test('app.js: the Teams list rows and the quick switcher rows carry the mark too (inline: the rows are themselves pressable)', () => {
  const s = read('app.js');
  const teams = s.slice(s.indexOf('<span class="teams-info">'), s.indexOf('<span class="teams-info">') + 400);
  assert.match(teams, /refusalsMarkHtml\(a, true\)/);
  const qs = s.slice(s.indexOf("row.appendChild(span('qs-name', shown));"), s.indexOf("row.appendChild(span('qs-name', shown));") + 300);
  assert.match(qs, /uiRefusals\.markNode\(a, document, \{ inline: true \}\)/);
});

test('mobile.js: the Simple agent sheet and its wide sidebar rows (simpleAgentRow) carry the mark beside the name', () => {
  const s = read('mobile.js');
  const i = s.indexOf('function simpleAgentRow(');
  assert.ok(i > 0);
  assert.match(s.slice(i, i + 2500), /uiRefusals\.markNode\(a, document, \{ inline: true \}\)/);
});

test('app.js: chat tab names are escaped and carry the mark (solo and group); group chips and the + Add Agent menu escape names and carry it; the Teams Working buttons and the Simple greeting carry it', () => {
  const s = read('app.js');
  const solo = s.slice(s.indexOf('function renderSoloChatTab('), s.indexOf('function renderGroupChatTab('));
  assert.match(solo, /<span class="name">\$\{hubEsc\(chat\.display \|\| chat\.agent\)\}/);
  assert.match(solo, /refusalsMarkHtml\(/);
  const group = s.slice(s.indexOf('function renderGroupChatTab('), s.indexOf('function renderSoloChatPanel('));
  assert.match(group, /hubEsc\(a\.display \|\| capName\(a\.name\)\) \+ \(typeof refusalsMarkHtml/);
  assert.ok(!/hubEsc\(shortNames\)/.test(group), 'the names are escaped one by one (the marks are HTML)');
  const chips = s.slice(s.indexOf('function renderAgentChips('), s.indexOf('function renderAddAgentMenu('));
  assert.match(chips, /\$\{hubEsc\(a\.name\)\}\$\{typeof refusalsMarkHtml/);
  const menu = s.slice(s.indexOf('function renderAddAgentMenu('), s.indexOf('function renderAddAgentMenu(') + 900);
  assert.match(menu, /\$\{hubEsc\(a\.name\)\}\$\{typeof refusalsMarkHtml === 'function' \? refusalsMarkHtml\(a, true\)/);
  const working = s.slice(s.indexOf('function teamsWorkingLineHtml('), s.indexOf('function teamsWorkingLineHtml(') + 700);
  assert.match(working, /refusalsMarkHtml\(/);
  assert.match(s, /sw-name'; nm\.textContent = who\.name;\n\s*w\.append\(ic, nm\);\n\s*try \{ const R = window\.uiRefusals;[^\n]*markNode\(ag, document, \{ inline: true \}\)/);
});

test('the agent card: when the boss model has no refusals, its mark sits beside the boss name in the role line', () => {
  const s = read('lib/ui-agent-card.js');
  assert.match(s, /const bossBang = R && boss \? R\.markNode\(boss, doc\) : null;/);
  assert.match(s, /role\.appendChild\(bossBang\)/);
});

test('mobile.js: the Teams Working buttons and Activity rows carry the mark; the Simple rows rebuild when refusalsRemoved changes', () => {
  const s = read('mobile.js');
  assert.match(s, /class="tm-working-name"[^`]*refusalsMark\(/);
  assert.match(s, /<div class="act-top"><b>\$\{esc\(displayName\(a\.agent\)\)\}\$\{typeof refusalsMark/);
  assert.match(s, /const rowSig = \(a\) => \[[^\]]*a\.refusalsRemoved === true\]/);
  const i = s.indexOf('function simpleTeamsSig(');
  assert.match(s.slice(i, i + 600), /r\.a\.refusalsRemoved === true/);
});

test('the mark keeps its own look inside pages whose button rules are broader (the desktop chat header): the wrap rule wins', () => {
  assert.match(R.CSS, /\.refusals-wrap > \.refusals-mark \{[^}]*border-radius: 50% !important;[^}]*background: #d12d2d !important;/);
});

test('Simple pill (desktop): the mark sits inside the pill button after the name, drawn inline (a span, never a button in a button)', () => {
  const s = read('app.js');
  assert.match(s, /main\.append\(to, pic, nm, bang\);/);
  assert.match(s, /pill\.append\(main, chev\);/);
  assert.match(s, /markHtml\(a, \{ inline: !!\(slot\.closest && slot\.closest\('button'\)\) \}\)/);
});

test('mobile.js: opening a chat repaints the header mark for that agent', () => {
  const s = read('mobile.js');
  assert.match(s, /\$\('chat-name'\)\.textContent = a\?\.display \|\| name;\n\s*if \(typeof refusalsPaint === 'function'\) refusalsPaint\(\);/);
});

test('mobile.js: the agent list, the chat header and the Simple pill use markHtml; one wire; repaint after the agent list loads', () => {
  const s = read('mobile.js');
  assert.match(s, /function refusalsMark[\s\S]{0,160}window\.uiRefusals\.markHtml/);
  assert.strictEqual((s.match(/refusalsMark\(a, true\) : ''\}/g) || []).length, 2, 'both row layouts');
  assert.match(s, /\['chat-refusals', false\], \['simple-refusals', true\]/);
  assert.match(s, /function renderAgents\(\) \{\n  if \(typeof simpleSidePaint === 'function'\) simpleSidePaint\(\);[^\n]*\n  if \(typeof refusalsPaint === 'function'\) refusalsPaint\(\);/, 'every list load draws the list, and the header mark with it');
  assert.match(s, /function simpleTopPaint\(\) \{[\s\S]{0,900}if \(typeof refusalsPaint === 'function'\) refusalsPaint\(\);/, 'on opening a chat (openChat calls simpleTopPaint)');
  assert.strictEqual((s.match(/uiRefusals\.wire\(document\)/g) || []).length, 1);
  assert.ok(read('mobile.html').includes('id="chat-refusals"'));
});

test('the agent card (both pages) draws the mark with markNode', () => {
  assert.match(read('lib/ui-agent-card.js'), /R\.markNode\(a, doc\)/);
});

// ── an open panel survives a redraw of the mark's container (the "!" panel vanished after about a second: the list refresh
// rebuilt the mark's DOM, so the new mark was closed) ─────────────────────────────────────────────────────────────────────
function redrawPage() {
  R.forget();   // the remembered open panel is module state: each test starts with none
  const p = page();
  p.row = p.doc.children[0];
  p.row.children[0].setAttribute('data-refusals-key', 'hazel');
  // a redraw: the old row goes, a fresh row with the same markup (mark closed, panel hidden) takes its place
  p.redraw = () => {
    const old = p.row; old.detach();
    const row = new El('row', p.doc); const wrap = new El('refusals-wrap', row); wrap.setAttribute('data-refusals-key', 'hazel');
    const mark = new El('refusals-mark', wrap); mark.setAttribute('aria-expanded', 'false'); mark.tagName = 'BUTTON';
    const panel = new El('refusals-panel', wrap); panel.hidden = true;
    const text = new El('para', panel);
    Object.assign(p, { row, mark, panel, text });
    R.restore(p.doc);   // what the page's MutationObserver does after the redraw
  };
  return p;
}

test('wire: an open panel is still open after its container is redrawn (a fresh mark for the same agent and place)', () => {
  const p = redrawPage();
  R.wire(p.doc);
  p.fire('click', p.mark);
  assert.strictEqual(p.panel.hidden, false);
  const oldPanel = p.panel;
  p.redraw();
  assert.notStrictEqual(p.panel, oldPanel);
  assert.strictEqual(p.panel.hidden, false, 'the new panel is open');
  assert.strictEqual(p.mark.getAttribute('aria-expanded'), 'true');
  p.redraw(); p.redraw();   // again and again (every list tick)
  assert.strictEqual(p.panel.hidden, false);
});

test('wire: a closed mark stays closed after a redraw', () => {
  const p = redrawPage();
  R.wire(p.doc);
  p.redraw();
  assert.strictEqual(p.panel.hidden, true);
});

test('wire: Escape closes the panel and a later redraw does not reopen it', () => {
  const p = redrawPage();
  R.wire(p.doc);
  p.fire('click', p.mark); p.redraw();
  p.fire('keydown', p.outside, { key: 'Escape' });
  assert.strictEqual(p.panel.hidden, true);
  p.redraw();
  assert.strictEqual(p.panel.hidden, true);
});

test('wire: a press outside closes it for good (a redraw does not reopen it)', () => {
  const p = redrawPage();
  R.wire(p.doc);
  p.fire('click', p.mark); p.redraw();
  p.fire('click', p.outside);
  assert.strictEqual(p.panel.hidden, true);
  p.redraw();
  assert.strictEqual(p.panel.hidden, true);
});

test('wire: pressing the mark again closes it for good', () => {
  const p = redrawPage();
  R.wire(p.doc);
  p.fire('click', p.mark); p.redraw();
  p.fire('click', p.mark);
  assert.strictEqual(p.panel.hidden, true);
  p.redraw();
  assert.strictEqual(p.panel.hidden, true);
});

test('wire: the opening press itself is not an outside press (the panel is open after it, and the row never sees it)', () => {
  const p = redrawPage();
  R.wire(p.doc);
  const ev = p.fire('click', p.mark);
  assert.strictEqual(p.panel.hidden, false);
  assert.strictEqual(ev.stopped, true);
  assert.strictEqual(p.rowOpened(), 0);
});

test('markHtml / markNode carry the agent key the redraw is matched by; a different agent is not reopened', () => {
  assert.match(R.markHtml({ name: 'hazel', refusalsRemoved: true }), /class="refusals-wrap" data-refusals-key="a[0-9a-z]+"/);
  assert.ok(!/hazel/.test(R.markHtml({ name: 'hazel', refusalsRemoved: true })), 'a hash, not the name');
  assert.strictEqual(R.markHtml({ name: 'hazel', refusalsRemoved: true }), R.markHtml({ name: 'hazel', refusalsRemoved: true }));
  assert.notStrictEqual(R.markHtml({ name: 'hazel', refusalsRemoved: true }), R.markHtml({ name: 'rowan', refusalsRemoved: true }));
  const p = redrawPage();
  R.wire(p.doc);
  p.fire('click', p.mark);
  p.row.children[0].setAttribute('data-refusals-key', 'other');
  p.mark.setAttribute('aria-expanded', 'false'); p.panel.hidden = true;
  assert.strictEqual(R.restore(p.doc), false);
  assert.strictEqual(p.panel.hidden, true);
});

test('wire: with a MutationObserver the page restores the panel itself after a redraw', async () => {
  let cb = null;
  global.MutationObserver = class { constructor(f) { cb = f; } observe() {} };
  try {
    const p = redrawPage();
    p.doc.__refusalsWired = false;
    R.wire(p.doc);
    assert.ok(cb, 'an observer was set up');
    p.fire('click', p.mark);
    const old = p.row; old.detach();
    const row = new El('row', p.doc); const wrap = new El('refusals-wrap', row); wrap.setAttribute('data-refusals-key', 'hazel');
    const mark = new El('refusals-mark', wrap); mark.setAttribute('aria-expanded', 'false');
    const panel = new El('refusals-panel', wrap); panel.hidden = true;
    cb([]);
    await Promise.resolve(); await Promise.resolve();
    assert.strictEqual(panel.hidden, false);
  } finally { delete global.MutationObserver; }
});

test('wire: a click the page makes itself (isTrusted false, e.g. Simple opening the first agent) does not close an open panel', () => {
  const p = redrawPage();
  R.wire(p.doc);
  p.fire('click', p.mark);
  p.fire('click', p.outside, { isTrusted: false });
  assert.strictEqual(p.panel.hidden, false);
  p.redraw();
  assert.strictEqual(p.panel.hidden, false, 'and the remembered panel survives a redraw');
  p.fire('click', p.outside, { isTrusted: true });
  assert.strictEqual(p.panel.hidden, true, 'a real press outside still closes it');
});

test('wire: an ancestor whose class or nesting changed between redraws still gets its panel reopened (the key alone, when one mark has it)', () => {
  const p = redrawPage();
  R.wire(p.doc);
  p.fire('click', p.mark);
  p.row.detach();
  const shell = new El('new-shell', p.doc); const row = new El('row other-class', shell);
  const wrap = new El('refusals-wrap', row); wrap.setAttribute('data-refusals-key', 'hazel');
  const mark = new El('refusals-mark', wrap); mark.setAttribute('aria-expanded', 'false');
  const panel = new El('refusals-panel', wrap); panel.hidden = true;
  assert.strictEqual(R.restore(p.doc), true);
  assert.strictEqual(panel.hidden, false);
  // two marks of that key and neither at the old place: not guessed
  const wrap2 = new El('refusals-wrap', shell); wrap2.setAttribute('data-refusals-key', 'hazel');
  const m2 = new El('refusals-mark', wrap2); m2.setAttribute('aria-expanded', 'false'); const p2 = new El('refusals-panel', wrap2); p2.hidden = true;
  mark.setAttribute('aria-expanded', 'false'); panel.hidden = true;
  row.cls = 'third';   // the first mark's place changes again: now neither mark is at the remembered place
  assert.strictEqual(R.restore(p.doc), false);
  assert.strictEqual(panel.hidden, true);
});
