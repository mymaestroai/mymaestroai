'use strict';
// lib/ui-recommend.js: the recommendation line and the mark on the recommended button (DOM-free: a tiny fake document), plus source
// checks that both pages load it, serve it and call hubRecommend.el / hubRecommend.mark (through questionRecommend) in every card branch.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RC = require('../lib/ui-recommend.js');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

class Node { constructor() { this.parentNode = null; this.childNodes = []; } appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; } get textContent() { return this.childNodes.map((c) => c.textContent).join(''); } }
class Txt extends Node { constructor(t) { super(); this.data = String(t); } get textContent() { return this.data; } }
class El extends Node {
  constructor(tag) { super(); this.tagName = tag.toUpperCase(); this.attrs = {}; this.cls = new Set(); this.id = ''; }
  set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.cls].join(' '); }
  set textContent(v) { this.childNodes = []; if (String(v)) this.appendChild(new Txt(v)); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get classList() { return { add: (c) => this.cls.add(c), remove: (c) => this.cls.delete(c), contains: (c) => this.cls.has(c) }; }
}
function fakeDoc() {
  const d = { head: new El('head'), created: [], createElement(t) { const e = new El(t); d.created.push(e); return e; }, createTextNode: (t) => new Txt(t),
    getElementById(id) { return d.head.childNodes.find((c) => c.id === id) || null; } };
  return d;
}
const btn = (label, extra) => { const b = new El('button'); b.textContent = label; if (extra) for (const [k, v] of Object.entries(extra)) b.setAttribute(k, v); return b; };

test('text: present, label already ending in a stop (no doubled full stop), missing', () => {
  assert.equal(RC.text({ choice: 'Turn on', label: 'Turn on', why: 'It saves time.' }), 'Recommended: Turn on. It saves time.');
  assert.equal(RC.text({ choice: 'Yes', label: 'Yes, do it.', why: 'ok' }), 'Recommended: Yes, do it. ok');
  assert.equal(RC.text({ choice: 'Yes' }), 'Recommended: Yes.');
  for (const none of [null, undefined, {}, { choice: '' }, 'Yes', 5]) assert.equal(RC.text(none), 'No recommendation given');
});

test('text: why is cut at 200 characters', () => {
  const t = RC.text({ choice: 'Yes', label: 'Yes', why: 'word '.repeat(80) });
  const why = t.slice('Recommended: Yes. '.length);
  assert.ok(why.length <= 200 && why.endsWith('…'), why.length);
  assert.equal(RC.WHY_MAX, 200);
});

test('el: a div.mm-rec (role note) with "Recommended:" in bold; text only, no innerHTML', () => {
  const doc = fakeDoc();
  const e = RC.el({ choice: 'Turn on', label: 'Turn on', why: '<b>x</b> & more' }, doc);
  assert.equal(e.tagName, 'DIV');
  assert.equal(e.className, 'mm-rec');
  assert.equal(e.getAttribute('role'), 'note');
  assert.equal(e.childNodes[0].tagName, 'STRONG');
  assert.equal(e.childNodes[0].textContent, 'Recommended:');
  assert.equal(e.textContent, 'Recommended: Turn on. <b>x</b> & more');
  assert.equal(e.textContent, RC.text({ choice: 'Turn on', label: 'Turn on', why: '<b>x</b> & more' }));
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'lib/ui-recommend.js'), 'utf8'), /innerHTML|insertAdjacentHTML|outerHTML/);
});

test('el: missing -> div.mm-rec.mm-rec-none "No recommendation given"', () => {
  const e = RC.el(null, fakeDoc());
  assert.equal(e.className, 'mm-rec mm-rec-none');
  assert.equal(e.getAttribute('role'), 'note');
  assert.equal(e.textContent, 'No recommendation given');
});

test('el injects its style once', () => {
  const doc = fakeDoc();
  RC.el(null, doc); RC.el({ choice: 'a' }, doc); RC.el(null, doc);
  const styles = doc.head.childNodes.filter((c) => c.tagName === 'STYLE');
  assert.equal(styles.length, 1);
  assert.equal(styles[0].id, 'mm-rec-style');
  assert.match(styles[0].textContent, /\.mm-rec\b/);
  assert.match(styles[0].textContent, /\.mm-recommended/);
  assert.match(styles[0].textContent, /var\(--accent, #/);
});

test('mark: only the button whose value matches gets the class and aria-description (data-label first, else trimmed text)', () => {
  const a = btn('Leave as is', { 'data-label': 'Leave as is' });
  const b = btn('Turn on description words', { 'data-label': 'Turn on' });
  const c = btn('  Cancel  ');
  const hit = RC.mark([a, b, c], { choice: 'turn on', label: 'Turn on', why: '' });
  assert.equal(hit, b);
  assert.ok(b.classList.contains('mm-recommended'));
  assert.equal(b.getAttribute('aria-description'), 'Recommended');
  for (const x of [a, c]) { assert.ok(!x.classList.contains('mm-recommended')); assert.equal(x.getAttribute('aria-description'), null); }
  assert.equal(RC.mark([a, b, c], { choice: 'Cancel' }), c, 'trimmed text when no data attribute');
  assert.ok(!b.classList.contains('mm-recommended'), 'a later call clears the old mark');
  assert.equal(b.getAttribute('aria-description'), null);
});

test('mark: missing recommendation or no matching button marks nothing and returns null', () => {
  const a = btn('A', { 'data-label': 'A' });
  assert.equal(RC.mark([a], null), null);
  assert.equal(RC.mark([a], { choice: 'Z' }), null);
  assert.equal(RC.mark(null, { choice: 'A' }), null);
  assert.ok(!a.classList.contains('mm-recommended'));
});

test('wiring: served, loaded on both pages after ui-card-header.js and before app.js / mobile.js, sw.js untouched', () => {
  const { ALIASES, resolve } = require('../lib/static-files.js');
  assert.equal(ALIASES.get('ui-recommend.js'), 'lib/ui-recommend.js');
  assert.ok(resolve('/ui-recommend.js', root));
  for (const [page, js] of [['index.html', 'app.js'], ['mobile.html', 'mobile.js']]) {
    const html = read(page);
    const tag = '<script src="/ui-recommend.js"></script>';
    assert.ok(html.includes(tag), page);
    assert.ok(html.indexOf('<script src="/ui-card-header.js"></script>') < html.indexOf(tag) && html.indexOf(tag) < html.indexOf(`<script src="${js}">`), page);
  }
  assert.doesNotMatch(read('sw.js'), /ui-recommend/);
});

test('wiring: both pages whitelist recommend and call hubRecommend.el and hubRecommend.mark in every card branch', () => {
  for (const [file, hubHelper, branches] of [
    ['app.js', 'function questionRecommend(overlay, data, buttons)', [
      /if \(typeof questionRecommend === 'function'\) \{ overlay\.querySelector\('#question-cancel'\)\.setAttribute\('data-label', 'Cancel'\);[^\n]*questionRecommend\(overlay, data, overlay\.querySelectorAll\('#question-cancel, #question-submit'\)\)/,   // fixed change card
      /questionHeaderMount\(overlay\.querySelector\('\.question-modal'\), data, chatId\);\n\s*if \(typeof questionRecommend === 'function'\) questionRecommend\(overlay, data, overlay\.querySelectorAll\('\.question-option'\)\)/,   // choicesOnly
      /\(lib\/ui-card-header\.js\)\n\s*if \(typeof questionRecommend === 'function'\) questionRecommend\(overlay, data, overlay\.querySelectorAll\('\.question-option'\)\);[^\n]*\n\n\s*function submitAnswers/,   // generic + checklist
    ]],
    ['mobile.js', 'function questionRecommend(box, data, buttons)', [
      /if \(typeof questionRecommend === 'function'\) \{ cancel\.setAttribute\('data-label', 'Cancel'\);[^\n]*questionRecommend\(box, data, \[cancel, confirm\]\)/,   // fixed change card
      /questionHeaderMount\(box, data\);\n\s*if \(typeof questionRecommend === 'function'\) questionRecommend\(box, data, optsBox\.querySelectorAll\('button\.opt'\)\)/,   // choicesOnly
      /\(lib\/ui-card-header\.js\)\n\s*if \(typeof questionRecommend === 'function'\) questionRecommend\(box, data, box\.querySelectorAll\('button\.opt'\)\);[^\n]*\n\s*chatEl\(\)\.appendChild\(box\)/,   // generic + checklist
    ]],
  ]) {
    const src = read(file);
    const at = src.indexOf(hubHelper);
    assert.ok(at > 0, `${file}: helper`);
    const helper = src.slice(at, at + 1200);
    assert.match(helper, /hubRecommend/, file);
    assert.match(helper, /R\.el\(rec, document\)/, `${file}: the line`);
    assert.match(helper, /R\.mark\(list, rec\)/, `${file}: the mark`);
    branches.forEach((re, i) => assert.match(src, re, `${file}: branch ${i}`));
    assert.match(src, /'stepUp', 'recommend'\]\) if \(ev && ev\[k\] !== undefined\)/, `${file}: cardHeaderFields whitelist`);
  }
});
