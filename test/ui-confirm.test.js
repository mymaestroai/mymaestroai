'use strict';
// lib/ui-confirm.js: the shared confirm card (DOM-free: a tiny fake document). Text only, Escape / backdrop = cancel, focus on the safe
// button, the recommendation line and the mark on the recommended button, plus the source checks that both pages load and serve it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const HC = require('../lib/ui-confirm.js');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

class Node { constructor() { this.parentNode = null; this.childNodes = []; } appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; } removeChild(c) { this.childNodes = this.childNodes.filter((x) => x !== c); c.parentNode = null; return c; } get textContent() { return this.childNodes.map((c) => c.textContent).join(''); } }
class Txt extends Node { constructor(t) { super(); this.data = String(t); } get textContent() { return this.data; } }
class El extends Node {
  constructor(tag) { super(); this.tagName = tag.toUpperCase(); this.attrs = {}; this.cls = new Set(); this.id = ''; this.listeners = {}; this.focused = false; }
  set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.cls].join(' '); }
  set textContent(v) { this.childNodes = []; if (String(v)) this.appendChild(new Txt(v)); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  get classList() { return { add: (c) => this.cls.add(c), remove: (c) => this.cls.delete(c), contains: (c) => this.cls.has(c) }; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  click() { for (const f of this.listeners.click || []) f({ target: this }); }
  focus() { this.focused = true; if (this.ownerDoc) this.ownerDoc.activeElement = this; }
  find(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.childNodes) if (c.find) c.find(pred, out); return out; }
}
function fakeDoc() {
  const d = { head: new El('head'), body: new El('body'), activeElement: null, listeners: {}, createElement(t) { const e = new El(t); e.ownerDoc = d; return e; }, createTextNode: (t) => new Txt(t),
    getElementById(id) { return d.head.childNodes.find((c) => c.id === id) || null; },
    addEventListener(t, f) { (d.listeners[t] = d.listeners[t] || []).push(f); },
    removeEventListener(t, f) { d.listeners[t] = (d.listeners[t] || []).filter((x) => x !== f); },
    key(k) { for (const f of (d.listeners.keydown || []).slice()) f({ key: k, preventDefault() {}, stopPropagation() {} }); } };
  return d;
}
const buttonsOf = (d) => d.body.find((e) => e.tagName === 'BUTTON');
const backOf = (d) => d.body.childNodes[0];

test('yesNo: yes button resolves true, the safe button resolves false; the card is removed after', async () => {
  const d = fakeDoc();
  const p = HC.yesNo('Delete it?', { yes: 'Delete', no: 'Keep', danger: true, recommend: 'no', why: 'It cannot be undone.' }, d);
  const [no, yes] = buttonsOf(d);
  assert.equal(no.textContent, 'Keep');
  assert.equal(yes.textContent, 'Delete');
  assert.ok(yes.classList.contains('mm-confirm-danger'));
  yes.click();
  assert.equal(await p, true);
  assert.equal(d.body.childNodes.length, 0);
  const p2 = HC.yesNo('Delete it?', { yes: 'Delete', no: 'Keep' }, d);
  buttonsOf(d)[0].click();
  assert.equal(await p2, false);
});

test('card: role dialog, aria-modal, question text, recommendation line, focus on the safe button, nothing pre-pressed', async () => {
  const d = fakeDoc();
  const p = HC.yesNo('Remove "x"?', { yes: 'Remove', no: 'Cancel', recommend: 'no', why: 'Only remove it if you no longer need it.' }, d);
  const card = backOf(d).childNodes[0];
  assert.equal(card.getAttribute('role'), 'dialog');
  assert.equal(card.getAttribute('aria-modal'), 'true');
  assert.match(card.textContent, /Remove "x"\?/);
  assert.match(card.textContent, /Recommended: Cancel\. Only remove it if you no longer need it\./);
  const [no, yes] = buttonsOf(d);
  assert.equal(no.focused, true);
  assert.equal(yes.focused, false);
  assert.ok(no.classList.contains('mm-recommended'));
  assert.equal(no.getAttribute('aria-description'), 'Recommended');
  assert.ok(!yes.classList.contains('mm-recommended'));
  no.click();
  assert.equal(await p, false);
});

test('recommend yes marks the yes button; no recommendation shows "No recommendation given" and marks nothing', async () => {
  const d = fakeDoc();
  const p = HC.yesNo('Go?', { yes: 'Go', no: 'Stop', recommend: 'yes', why: 'It is safe.' }, d);
  const [no, yes] = buttonsOf(d);
  assert.ok(yes.classList.contains('mm-recommended'));
  assert.ok(!no.classList.contains('mm-recommended'));
  assert.match(backOf(d).textContent, /Recommended: Go\. It is safe\./);
  no.click();
  await p;
  const d2 = fakeDoc();
  const p2 = HC.yesNo('Go?', { yes: 'Go', no: 'Stop' }, d2);
  assert.match(backOf(d2).textContent, /No recommendation given/);
  assert.ok(!buttonsOf(d2).some((b) => b.classList.contains('mm-recommended')));
  buttonsOf(d2)[0].click();
  await p2;
});

test('Escape and a click on the backdrop = cancel; a click inside the card is not a backdrop click', async () => {
  const d = fakeDoc();
  const p = HC.yesNo('Go?', { yes: 'Go', no: 'Stop' }, d);
  d.key('Escape');
  assert.equal(await p, false);
  assert.equal(d.body.childNodes.length, 0);
  assert.equal((d.listeners.keydown || []).length, 0);
  const p2 = HC.yesNo('Go?', { yes: 'Go', no: 'Stop' }, d);
  const back = backOf(d);
  for (const f of back.listeners.click) f({ target: back.childNodes[0] });
  assert.equal(d.body.childNodes.length, 1);
  d.key('Enter');
  assert.equal(d.body.childNodes.length, 1);
  for (const f of back.listeners.click) f({ target: back });
  assert.equal(await p2, false);
});

test('ask: several choices, cancelValue on Escape, the recommended choice marked by its value', async () => {
  const d = fakeDoc();
  const rec = { choice: 'later', label: 'Later', why: 'Nothing is lost by waiting.' };
  const p = HC.ask({ title: 'Update', question: 'Update now?', details: 'It restarts.', buttons: [{ value: 'now', label: 'Update now' }, { value: 'later', label: 'Later' }, { value: 'x', label: 'Details' }], recommend: rec, cancelValue: 'later' }, d);
  const bs = buttonsOf(d);
  assert.equal(bs.length, 3);
  assert.equal(bs[1].focused, true);
  assert.ok(bs[1].classList.contains('mm-recommended'));
  assert.match(backOf(d).textContent, /Update.*Update now\?.*It restarts\..*Recommended: Later\./s);
  d.key('Escape');
  assert.equal(await p, 'later');
  const p2 = HC.ask({ question: 'q', buttons: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], recommend: null, cancelValue: 'a' }, d);
  buttonsOf(d)[1].click();
  assert.equal(await p2, 'b');
});

test('text only: markup in the question, details and why is shown as text', async () => {
  const d = fakeDoc();
  const p = HC.yesNo('<img src=x onerror=alert(1)>', { yes: '<b>Y</b>', no: 'N', details: '<script>x</script>', recommend: 'no', why: '<i>w</i>' }, d);
  const t = backOf(d).textContent;
  assert.ok(t.includes('<img src=x onerror=alert(1)>') && t.includes('<script>x</script>') && t.includes('<i>w</i>'));
  assert.equal(buttonsOf(d)[1].textContent, '<b>Y</b>');
  assert.doesNotMatch(read('lib/ui-confirm.js'), /innerHTML|insertAdjacentHTML|outerHTML/);
  buttonsOf(d)[0].click();
  await p;
});

test('style is injected once; no document -> resolves to the cancel value instead of hanging', async () => {
  const d = fakeDoc();
  const a = HC.yesNo('a', {}, d); buttonsOf(d)[0].click(); await a;
  const b = HC.yesNo('b', {}, d); buttonsOf(d)[0].click(); await b;
  assert.equal(d.head.childNodes.filter((c) => c.id === 'mm-confirm-style').length, 1);
  assert.equal(await HC.ask({ question: 'q', buttons: [{ value: 1, label: 'x' }], cancelValue: 0 }, { }), 0);
});

test('source: served, loaded by both pages right after ui-recommend.js, not in the service worker', () => {
  const { ALIASES, resolve } = require('../lib/static-files.js');
  assert.equal(ALIASES.get('ui-confirm.js'), 'lib/ui-confirm.js');
  assert.ok(resolve('/ui-confirm.js', root));
  for (const f of ['index.html', 'mobile.html']) {
    const html = read(f);
    const a = html.indexOf('<script src="/ui-recommend.js"></script>');
    const b = html.indexOf('<script src="/ui-confirm.js"></script>');
    assert.ok(a > 0 && b > a, f);
    assert.equal(html.slice(a, b).split('<script').length, 2, f + ': right after ui-recommend.js');
  }
});

test('style: dialog background and colours come from the page theme variables, never a bare white', () => {
  const HR = require('../lib/ui-recommend.js');
  const rule = (css, sel) => { const m = css.split('\n').find((l) => l.startsWith(sel + ' {')); assert.ok(m, sel); return m; };
  const card = rule(HC.CSS, '.mm-confirm-card');
  assert.match(card, /background: var\(--bg-card, #[0-9A-Fa-f]{6}\)/);
  assert.match(card, /[^-]color: var\(--text, #[0-9A-Fa-f]{6}\)/);
  assert.match(rule(HC.CSS, '.mm-confirm-q'), /color: var\(--text,/);
  assert.match(rule(HC.CSS, '.mm-confirm-buttons button'), /color: var\(--text,/);
  assert.match(rule(HC.CSS, '.mm-confirm-buttons button.mm-confirm-danger'), /background: var\(--error-fill,.*color: var\(--on-color-text,/);
  assert.match(rule(HR.CSS, '.mm-rec'), /color: var\(--text-dim,/);
  for (const css of [HC.CSS, HR.CSS]) {
    assert.doesNotMatch(css, /background:\s*(#fff(fff)?\b|white\b|Canvas\b)/i);
    assert.doesNotMatch(css, /(^|[^-])color:\s*(inherit|CanvasText)\b/i);
  }
});

// ── the page behind the card is inert; Tab stays in the card; focus comes back ────────────────────────────────────────────────────
const tabKey = (d, shift) => { let prevented = false; for (const f of (d.listeners.keydown || []).slice()) f({ key: 'Tab', shiftKey: !!shift, preventDefault() { prevented = true; }, stopPropagation() {} }); return prevented; };
function pageWith(d) {
  const main = d.createElement('main'), nav = d.createElement('nav'), dlg = d.createElement('dialog');
  dlg.setAttribute('inert', 'until-found');   // an element that was already inert keeps exactly its own value
  for (const e of [main, nav, dlg]) d.body.appendChild(e);
  return { main, nav, dlg };
}

test('inert: while the card is open every other body child is inert; the card itself is not; closing restores each previous state exactly', async () => {
  const d = fakeDoc();
  const { main, nav, dlg } = pageWith(d);
  const p = HC.yesNo('Delete it?', { yes: 'Delete', no: 'Keep' }, d);
  const back = d.body.childNodes[d.body.childNodes.length - 1];
  assert.equal(back.getAttribute('inert'), null, 'the card root is not inert');
  assert.equal(back.find((e) => e.getAttribute('inert') !== null).length, 0, 'nothing inside the card is inert');
  assert.equal(main.getAttribute('inert'), '');
  assert.equal(nav.getAttribute('inert'), '');
  assert.equal(dlg.getAttribute('inert'), '');
  buttonsOf(d)[1].click();
  assert.equal(await p, true);
  assert.equal(main.getAttribute('inert'), null, 'was not inert before: attribute removed');
  assert.equal(nav.getAttribute('inert'), null);
  assert.equal(dlg.getAttribute('inert'), 'until-found', 'was inert before: its own value is back');
  assert.equal(d.body.childNodes.length, 3);
});

test('inert: restored on Escape and on a backdrop click as well; a second card restores to the first one\'s state', async () => {
  const d = fakeDoc();
  const { main } = pageWith(d);
  const p1 = HC.yesNo('One?', {}, d);
  d.key('Escape');
  assert.equal(await p1, false);
  assert.equal(main.getAttribute('inert'), null);
  const p2 = HC.yesNo('Two?', {}, d);
  assert.equal(main.getAttribute('inert'), '');
  const back = d.body.childNodes[d.body.childNodes.length - 1];
  for (const f of back.listeners.click) f({ target: back });
  assert.equal(await p2, false);
  assert.equal(main.getAttribute('inert'), null);
  // stacked: the second card opens over the first (the first one's root becomes inert); closing in order puts everything back
  const a = HC.yesNo('A?', {}, d);
  const backA = d.body.childNodes[d.body.childNodes.length - 1];
  const b = HC.yesNo('B?', {}, d);
  assert.equal(backA.getAttribute('inert'), '');
  d.key('Escape');
  assert.equal(await b, false);
  assert.equal(backA.getAttribute('inert'), null);
  assert.equal(main.getAttribute('inert'), '');
  d.key('Escape');
  assert.equal(await a, false);
  assert.equal(main.getAttribute('inert'), null);
});

test('focus trap: Tab and Shift+Tab cycle through the card\'s buttons and never leave it', async () => {
  const d = fakeDoc();
  pageWith(d);
  const outside = d.createElement('button'); d.body.appendChild(outside);
  outside.focus();
  const p = HC.ask({ question: 'Pick', buttons: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }], cancelValue: 'a' }, d);
  const [a, b, c] = d.body.childNodes[d.body.childNodes.length - 1].find((e) => e.tagName === 'BUTTON');   // the card's own buttons
  assert.equal(d.activeElement, a, 'focus starts on the safe button');
  assert.equal(tabKey(d, false), true); assert.equal(d.activeElement, b);
  tabKey(d, false); assert.equal(d.activeElement, c);
  tabKey(d, false); assert.equal(d.activeElement, a, 'Tab on the last button wraps to the first');
  tabKey(d, true); assert.equal(d.activeElement, c, 'Shift+Tab on the first wraps to the last');
  tabKey(d, true); assert.equal(d.activeElement, b);
  d.activeElement = outside;   // focus somehow outside the card: Tab pulls it back in
  tabKey(d, false); assert.equal(d.activeElement, a);
  d.activeElement = outside;
  tabKey(d, true); assert.equal(d.activeElement, c);
  c.click();
  assert.equal(await p, 'c');
  assert.equal(d.activeElement, outside, 'focus goes back to the element that had it before');
  assert.equal((d.listeners.keydown || []).length, 0, 'the key handler is removed on close');
});

test('focus trap: a card with no buttons keeps focus on the card itself', async () => {
  const d = fakeDoc();
  const p = HC.ask({ question: 'Nothing to press', buttons: [], cancelValue: 'x' }, d);
  const card = backOf(d).childNodes[0];
  assert.equal(d.activeElement, card);
  assert.equal(card.getAttribute('tabindex'), '-1');
  tabKey(d, false); assert.equal(d.activeElement, card);
  tabKey(d, true); assert.equal(d.activeElement, card);
  d.key('Escape');
  assert.equal(await p, 'x');
});

test('source: the desktop and phone pages both load this one file, so the same inert + trap runs on both', () => {
  const src = read('lib/ui-confirm.js');
  assert.match(src, /setAttribute\('inert', ''\)/);
  assert.match(src, /key === 'Tab'/);
  for (const f of ['index.html', 'mobile.html']) assert.ok(read(f).includes('/ui-confirm.js'), f);
});
