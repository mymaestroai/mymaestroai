'use strict';
// The "Continue" button under a reply that stopped after too many automatic continuations (app.js and mobile.js
// paintAutoContinueButton): a tiny fake DOM, ui-claude-signin.js as the pages load it, the two functions sliced out of the page source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

class FakeEl {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null; this.dataset = {}; this.listeners = {}; this.attrs = {}; this.style = {}; this.className = ''; this.textContent = ''; this.hidden = false; this.id = ''; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  after(n) { const p = this.parentNode; if (n.parentNode) n.parentNode.removeChild(n); const i = p.children.indexOf(this); p.children.splice(i + 1, 0, n); n.parentNode = p; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  click() { for (const f of this.listeners.click || []) f({ type: 'click', target: this }); }
  get firstChild() { return this.children[0] || null; }
  findButtons() { const out = []; const walk = (n) => { for (const c of n.children) { if (c.tagName === 'BUTTON') out.push(c); walk(c); } }; walk(this); return out; }
}
const makeDoc = () => {
  const doc = {
    head: new FakeEl('head'), body: new FakeEl('body'),
    createElement: (t) => new FakeEl(t),
    getElementById(id) { const walk = (n) => { if (n.id === id) return n; for (const c of n.children) { const r = walk(c); if (r) return r; } return null; }; return walk(doc.head) || walk(doc.body); },
  };
  return doc;
};

// the function's source: from its head to the first closing brace at the same indent
function sliceFn(src, head, indent) {
  const a = src.indexOf(head);
  assert.ok(a >= 0, head);
  const end = src.indexOf(`\n${indent}}\n`, a);
  assert.ok(end > a);
  return src.slice(a, end + indent.length + 3);
}

function setup(file, head, indent, extra) {
  const doc = makeDoc();
  global.document = doc;
  const CS = require('../lib/ui-claude-signin');
  const calls = [];
  const ctx = { document: doc, window: { ClaudeSignin: CS }, ClaudeSignin: CS, calls, Date, toast() {}, autoScroll() {}, scrollChat() {}, setBubbleTime() {}, msgTimeLabel: () => '3:00 PM', ...extra(calls, doc) };
  vm.createContext(ctx);
  vm.runInContext(sliceFn(read(file), head, indent), ctx);
  return { ctx, doc, CS };
}
const bubbleIn = (doc, parent) => { const b = doc.createElement('div'); parent.appendChild(b); return b; };

test('desktop: Continue sends "continue" once to the chat, then the button is gone and a second paint draws nothing', () => {
  const { ctx, doc } = setup('app.js', 'function paintAutoContinueButton(chatId, bubble, active) {', '    ', (calls, d) => ({
    chats: { c1: { isGroup: false } },
    sendSoloMessage: (...a) => calls.push(a),
  }));
  const box = doc.createElement('div'); box.id = 'messages-c1'; doc.body.appendChild(box);
  const bubble = bubbleIn(doc, box);
  ctx.paintAutoContinueButton('c1', bubble, true);
  const btns = box.findButtons();
  assert.equal(btns.length, 1);
  assert.equal(btns[0].textContent, 'Continue');
  btns[0].click();
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0][0], 'c1');
  assert.equal(ctx.calls[0][2].fallback.text, 'continue');
  assert.equal(box.findButtons().length, 0, 'the button is gone');
  ctx.paintAutoContinueButton('c1', bubble, true);
  assert.equal(box.findButtons().length, 0, 'a second paint on the same bubble draws nothing');
  assert.equal(box.children.length, 1);
});

test('desktop: an inactive paint, or a group chat, draws no button', () => {
  const { ctx, doc } = setup('app.js', 'function paintAutoContinueButton(chatId, bubble, active) {', '    ', (calls) => ({
    chats: { c1: { isGroup: false }, g1: { isGroup: true } },
    sendSoloMessage: (...a) => calls.push(a),
  }));
  const box = doc.createElement('div'); doc.body.appendChild(box);
  ctx.paintAutoContinueButton('c1', bubbleIn(doc, box), false);
  ctx.paintAutoContinueButton('g1', bubbleIn(doc, box), true);
  assert.equal(box.findButtons().length, 0);
});

test('phone: Continue sends "continue" once to the current agent, then the button is gone and a second paint draws nothing', () => {
  const { ctx, doc } = setup('mobile.js', 'function paintAutoContinueButton(bubbleEl, active) {', '', (calls, d) => ({
    current: 'sam', stick: false,
    addUserBubble: (text) => { calls.push(['bubble', text]); return d.createElement('div'); },
    sendMessage: (o) => calls.push(['send', o]),
  }));
  const box = doc.createElement('div'); doc.body.appendChild(box);
  const bubble = bubbleIn(doc, box);
  ctx.paintAutoContinueButton(bubble, true);
  const btns = box.findButtons();
  assert.equal(btns.length, 1);
  assert.equal(btns[0].textContent, 'Continue');
  btns[0].click();
  const sends = ctx.calls.filter((c) => c[0] === 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0][1].agent, 'sam');
  assert.equal(sends[0][1].text, 'continue');
  assert.deepEqual(ctx.calls.find((c) => c[0] === 'bubble'), ['bubble', 'continue']);
  assert.equal(box.findButtons().length, 0, 'the button is gone');
  ctx.paintAutoContinueButton(bubble, true);
  assert.equal(box.findButtons().length, 0, 'a second paint on the same bubble draws nothing');
});

test('phone: an inactive paint draws no button', () => {
  const { ctx, doc } = setup('mobile.js', 'function paintAutoContinueButton(bubbleEl, active) {', '', () => ({ current: 'sam', stick: false, addUserBubble() {}, sendMessage() {} }));
  const box = doc.createElement('div'); doc.body.appendChild(box);
  ctx.paintAutoContinueButton(bubbleIn(doc, box), false);
  assert.equal(box.findButtons().length, 0);
});

test('phone: pressing it after switching to another chat does not send', () => {
  const { ctx, doc } = setup('mobile.js', 'function paintAutoContinueButton(bubbleEl, active) {', '', (calls) => ({ current: 'sam', stick: false, addUserBubble() {}, sendMessage: (o) => calls.push(o) }));
  const box = doc.createElement('div'); doc.body.appendChild(box);
  ctx.paintAutoContinueButton(bubbleIn(doc, box), true);
  ctx.current = 'other';
  box.findButtons()[0].click();
  assert.equal(ctx.calls.length, 0);
});
