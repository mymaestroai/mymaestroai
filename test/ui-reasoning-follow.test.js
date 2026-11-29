'use strict';
// The reasoning view never jumps by itself. Its scrolling bodies (the desktop panel's .rs-body and enlarged view's
// .rsn-full-body, the phone panel's .rsn-body and sheet's .rsn-sheet-body) follow the text while the reader is at the
// bottom, stay exactly where the reader is once they scrolled up, and show a "Newest ↓" button while the reasoning is live
// and text is below. Message rewrites (setMessageHtml) take the kept panel out of the page, which resets a browser's
// scroll position to 0: the position must be put back. The page code is sliced out of app.js / mobile.js and run on a
// stand-in DOM (test/helpers/scroll-dom.js) where detaching an element resets its scrollTop, as a browser does.
// RSN_ROOT=<dir> runs the same tests against another copy of the pages (to see them fail on the old code).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { makeDoc, N } = require('./helpers/scroll-dom');

const root = process.env.RSN_ROOT || path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const mob = fs.readFileSync(path.join(root, 'mobile.js'), 'utf8');
const between = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i > 0 && j > i, `markers: ${a}`); return src.slice(i, j); };

function run(code, doc, extra, names) {
  const q = [];
  const ctx = vm.createContext({
    Map, WeakMap, Number, Math, Set, document: doc, localStorage: { getItem: () => null, setItem() {} },
    narrateFeed() {}, narratePaintAt() {}, narratePaint() {}, narrateGet() { return null; }, narrateChatOf() { return null; },   // Narrate (lib/ui-reason-narrate.js) hears every change: not under test here
    requestAnimationFrame: (f) => { q.push(f); return q.length; }, cancelAnimationFrame() {},
    ...extra,
  });
  vm.runInContext(`${code}\n;this.api = {${names.map(n => `${n}: typeof ${n} === 'undefined' ? undefined : ${n}`).join(',')}};`, ctx);
  ctx.api.flush = () => { while (q.length) q.shift()(); };
  return ctx.api;
}

// ── desktop ──
function desktop() {
  const doc = makeDoc();
  const msgs = doc.createElement('div'); msgs.id = 'messages-c1'; doc.root.appendChild(msgs);
  const host = doc.createElement('div'); host.id = 'm1'; host.className = 'message assistant'; msgs.appendChild(host);
  const code = between(app, 'const reasonState = new Map();', "    document.addEventListener('keydown', (e) => {\n      if (e.key !== 'Enter'");
  const api = run(
    `const chats = {}; const updateToolActivity = () => {}; const autoScroll = () => {};
     function placeToolPanel(h, box) { const r = h.querySelector(':scope > .reason-stream'); if (r) { r.after(box); return; } h.insertBefore(box, h.firstChild); }
     ${code}`, doc, {},
    ['appendReasoning', 'setReasoning', 'finishReasoning', 'setMessageHtml', 'openReasoningFull', 'reasonState']);
  const A = {
    name: 'desktop', doc, host, api,
    add(t) { api.appendReasoning('m1', 'c1', { text: t }); api.flush(); },
    set(t, o) { api.setReasoning('m1', t, o); api.flush(); },
    finish() { api.finishReasoning('m1'); api.flush(); },
    box() { return host.querySelector(':scope > .reason-stream'); },
    body() { return A.box().querySelector('.rs-body'); },
    btn() { return A.box().querySelector('.rs-newest'); },
    open() { A.box().classList.remove('collapsed'); },
    openFull() { api.openReasoningFull('m1'); },
    fullBody() { return doc.getElementById('rsn-full').querySelector('.rsn-full-body'); },
    fullBtn() { return doc.getElementById('rsn-full').querySelector('.rsn-full-newest'); },
    click(btn) { doc.fire('click', btn); },
    rewrite(html) { api.setMessageHtml(host, html); },
  };
  return A;
}
// ── phone ──
function phone() {
  const doc = makeDoc();
  const host = doc.createElement('div'); host.id = 'b1'; host.className = 'msg assistant'; doc.root.appendChild(host);
  const bodyEl = doc.createElement('div'); bodyEl.className = 'body'; host.appendChild(bodyEl);
  const holder = { agent: 'a', rsn: null, bubble: { el: host, body: bodyEl } };
  const code = between(mob, 'const RSN_KEEP = 200000;', '// The grip: drag for any height (60 px to most of the screen)');
  const api = run(
    `const $ = (id) => document.getElementById(id); let current = 'a'; const scrollChat = () => {}; const displayName = (a) => a;
     const dialogGuard = { open() {}, closed() {} };
     ${code}`, doc, {},
    ['reasoningAdd', 'reasoningSet', 'reasoningEnd', 'openReasoningSheet', 'onReasoningClick', 'paintReasoning']);
  const A = {
    name: 'phone', doc, host, api, holder,
    add(t) { api.reasoningAdd(holder, t); api.flush(); },
    set(t, o) { api.reasoningSet(holder, t, o); api.flush(); },
    finish() { api.reasoningEnd(holder); api.flush(); },
    box() { return host.querySelector(':scope > .rsn'); },
    body() { return A.box().querySelector('.rsn-body'); },
    btn() { return A.box().querySelector('.rsn-newest'); },
    open() { A.box().classList.remove('closed'); },
    openFull() { api.openReasoningSheet(holder); },
    fullBody() { return doc.getElementById('rsn-sheet').querySelector('.rsn-sheet-body'); },
    fullBtn() { return doc.getElementById('rsn-sheet').querySelector('.rsn-sheet-newest'); },
    click(btn) { if (btn.closest('.rsn-sheet')) (btn.handlers.click || []).forEach(f => f({ target: btn })); else api.onReasoningClick({ target: btn, stopPropagation() {} }); },
    rewrite() {},
  };
  return A;
}

const PAGES = [desktop, phone];
const chunk = (n, c = 'a') => c.repeat(n);
const maxTop = (b) => b.scrollHeight - b.clientHeight;
// The reader scrolls: the position changes, then the browser's scroll event.
const readerScroll = (A, b, top) => { b.scrollTop = top; A.doc.fire('scroll', b); };

for (const mk of PAGES) {
  const name = mk.name;

  test(`${name}: a following body goes to the bottom with every new piece; scroll events of our own writes change nothing`, () => {
    const A = mk(); A.add(chunk(3000)); A.open();
    const b = A.body();
    assert.strictEqual(b.scrollTop, maxTop(b));
    A.add(chunk(500));
    assert.strictEqual(b.scrollTop, maxTop(b), 'follows the growing text');
    A.doc.fire('scroll', b);   // the browser reports our own write
    assert.notStrictEqual(b.dataset.follow, '0', 'our own scroll is not the reader leaving');
    A.add(chunk(500));
    assert.strictEqual(b.scrollTop, maxTop(b));
  });

  test(`${name}: scrolling up stops following; the body stays exactly where the reader is; the bottom again resumes`, () => {
    const A = mk(); A.add(chunk(3000)); A.open();
    const b = A.body();
    readerScroll(A, b, 800);
    assert.strictEqual(b.dataset.follow, '0');
    A.add(chunk(700)); A.add(chunk(700));
    assert.strictEqual(b.scrollTop, 800, 'not following: scrollTop exactly as it is');
    readerScroll(A, b, maxTop(b));   // the reader reaches the bottom
    assert.strictEqual(b.dataset.follow, '1');
    A.add(chunk(300));
    assert.strictEqual(b.scrollTop, maxTop(b), 'following again');
  });

  test(`${name}: a small step up from the bottom (inside 40 px) also stops following`, () => {
    const A = mk(); A.add(chunk(3000)); A.open();
    const b = A.body();
    const at = maxTop(b) - 10;
    readerScroll(A, b, at);
    assert.strictEqual(b.dataset.follow, '0');
    A.add(chunk(100));
    assert.strictEqual(b.scrollTop, at, 'exactly where the reader left it');
  });

  test(`${name}: "Newest ↓" shows only while live, not following and text is below; pressing it goes to the bottom and resumes`, () => {
    const A = mk(); A.add(chunk(3000)); A.open();
    const b = A.body(), btn = A.btn();
    assert.ok(btn, 'the button exists in the panel');
    assert.strictEqual(btn.textContent, 'Newest ↓');
    assert.strictEqual(btn.getAttribute('aria-label'), 'Go to the newest reasoning');
    assert.strictEqual(btn.attrs.type, 'button');
    assert.strictEqual(btn.hidden, true, 'following: hidden');
    readerScroll(A, b, 500);
    assert.strictEqual(btn.hidden, false, 'live + scrolled up + text below: shown');
    A.add(chunk(200));
    assert.strictEqual(btn.hidden, false);
    readerScroll(A, b, maxTop(b));
    assert.strictEqual(btn.hidden, true, 'back at the bottom: hidden');
    readerScroll(A, b, 500);
    A.finish();
    assert.strictEqual(btn.hidden, true, 'not live any more: hidden');
    assert.strictEqual(b.scrollTop, 500, 'the end of the reasoning does not move the reader');
    A.add(chunk(10));   // live again (a new piece)
    assert.strictEqual(btn.hidden, false);
    A.click(btn);
    assert.strictEqual(b.scrollTop, maxTop(b));
    assert.strictEqual(b.dataset.follow, '1');
    assert.strictEqual(btn.hidden, true);
    A.add(chunk(400));
    assert.strictEqual(b.scrollTop, maxTop(b), 'following again after the press');
  });

  test(`${name}: the full view opens following at the bottom, keeps its own state, and has the same button`, () => {
    const A = mk(); A.add(chunk(3000)); A.open();
    A.openFull();
    const f = A.fullBody(), btn = A.fullBtn();
    assert.strictEqual(f.scrollTop, maxTop(f), 'opens at the bottom');
    assert.strictEqual(btn.textContent, 'Newest ↓');
    assert.strictEqual(btn.getAttribute('aria-label'), 'Go to the newest reasoning');
    assert.strictEqual(btn.attrs.type, 'button');
    A.add(chunk(500));
    assert.strictEqual(f.scrollTop, maxTop(f), 'follows');
    readerScroll(A, f, 900);
    assert.strictEqual(f.dataset.follow, '0');
    assert.strictEqual(btn.hidden, false);
    A.add(chunk(500));
    assert.strictEqual(f.scrollTop, 900, 'not following: stays');
    assert.strictEqual(A.body().dataset.follow !== '0', true, 'the panel body has its own state');
    A.click(btn);
    assert.strictEqual(f.scrollTop, maxTop(f));
    assert.strictEqual(f.dataset.follow, '1');
    assert.strictEqual(btn.hidden, true);
  });

  test(`${name}: front trim at 200,000 characters while not following: the reader keeps their place (moves up by the removed height), never to 0`, () => {
    const A = mk(); A.set(chunk(199000), { live: true }); A.open();
    const b = A.body();
    readerScroll(A, b, 90000);
    A.add(chunk(3000));   // the start is cut by 3,000 characters
    const t = b.scrollTop;
    assert.ok(t > 80000 && t < 90000, `moved up by about the removed 3,000 px, got ${t}`);
    readerScroll(A, b, t);
    A.add(chunk(3000));
    assert.ok(b.scrollTop > 70000 && b.scrollTop < t, `again, got ${b.scrollTop}`);
    assert.strictEqual(b.dataset.follow, '0');
  });

  test(`${name}: front trim while following: stays at the bottom`, () => {
    const A = mk(); A.set(chunk(199000), { live: true }); A.open();
    const b = A.body();
    A.add(chunk(3000));
    assert.strictEqual(b.scrollTop, maxTop(b));
  });
}

test('desktop: a rewrite of the reply message keeps the panel\'s scroll position (taking a node out of the page resets it)', () => {
  const A = desktop(); A.add(chunk(3000)); A.open();
  const b = A.body();
  readerScroll(A, b, 800);
  A.rewrite('Here is the reply');
  assert.strictEqual(A.body(), b, 'the same node is kept');
  assert.strictEqual(b.scrollTop, 800, 'the reader\'s place is back');
  A.doc.fire('scroll', b);   // the browser reports the reset/restore after the rewrite
  assert.strictEqual(b.dataset.follow, '0');
  assert.strictEqual(b.scrollTop, 800);
  A.add(chunk(300));
  assert.strictEqual(b.scrollTop, 800, 'and it still stays after the next piece');
});

test('desktop: a rewrite keeps a following body at the bottom, and a reader who was at the bottom of the tools list', () => {
  const A = desktop(); A.add(chunk(3000)); A.open();
  const b = A.body();
  const tools = A.doc.createElement('div'); tools.className = 'tool-stream';
  const tb = A.doc.createElement('div'); tb.className = 'ts-body'; tb.textContent = chunk(1000); tools.appendChild(tb);
  A.box().after(tools);
  tb.scrollTop = 300;
  A.rewrite('reply 1');
  assert.strictEqual(tb.scrollTop, 300, 'tool list keeps its place');
  tb.scrollTop = maxTop(tb);
  A.rewrite('reply 2');
  assert.strictEqual(tb.scrollTop, maxTop(tb), 'a tool list at its end stays at its end');
  assert.strictEqual(b.scrollTop, maxTop(b), 'a following reasoning body stays at the bottom');
  A.doc.fire('scroll', b);
  assert.notStrictEqual(b.dataset.follow, '0', 'the reset is not the reader leaving');
  A.add(chunk(300));
  assert.strictEqual(b.scrollTop, maxTop(b));
  assert.deepStrictEqual(A.host.children.map(c => c.className.split(' ')[0]), ['reason-stream', 'tool-stream'], 'panel order kept: reasoning, then tools');
});
