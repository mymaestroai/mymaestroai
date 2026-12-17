'use strict';
// "This model reasoned (N tokens) but its provider didn't share the reasoning.": a provider (OpenAI /responses on some accounts)
// reports reasoning tokens in its usage but sends no reasoning text. The hub decides once (the usage says N > 0 and no
// reasoning text came this turn) and sends a reasoning_hidden event; the turn view and the saved reply carry reasoningHidden: N;
// the desktop page, the phone page and Simple (the same two pages) only draw the line. Never with reasoning text, never for 0.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('reasoning-hidden-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const { createHubEvents, events: shared } = L('hub-events');
const sdkChat = L('sdk-chat');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const WORDS = (n) => `This model reasoned (${n} tokens) but its provider didn't share the reasoning.`;
function fakeRes() { const r = { chunks: [], write: (s) => { r.chunks.push(s); return true; } }; return r; }
const gwEv = (res, g) => res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], gateway: g })}\n\n`);

// ── server ──────────────────────────────────────────────────────────────
test('server: reasoningHiddenTokens reads the reasoning tokens of a usage (0 when none or unknown)', () => {
  const f = sdkChat.reasoningHiddenTokens;
  assert.strictEqual(f({ completion_tokens_details: { reasoning_tokens: 37 } }), 37);
  assert.strictEqual(f({ reasoning_tokens: 12 }), 12);
  assert.strictEqual(f({ completion_tokens_details: { reasoning_tokens: 0 } }), 0);
  assert.strictEqual(f({ completion_tokens: 5 }), 0);
  assert.strictEqual(f(null), 0);
});

test('server: the turn view and the saved reply carry reasoningHidden when no reasoning text came', () => {
  const res = fakeRes();
  const tap = shared.tapTurn(res, { agent: 'owner-a', origin: { kind: 'user' }, message: 'go', turnId: 'h1' });
  gwEv(res, { type: 'reasoning_hidden', tokens: 37 });
  assert.strictEqual(shared.turnFor('owner-a').reasoningHidden, 37);
  assert.deepStrictEqual(sdkChat.activityMeta('owner-a', 'Answer.'), { reasoningHidden: 37 });
  tap.finish(true);
});

test('server: reasoning text wins (no field), and 0 or an unknown count sends nothing', () => {
  const res = fakeRes();
  const tap = shared.tapTurn(res, { agent: 'sam-b', origin: { kind: 'user' }, message: 'go', turnId: 'h2' });
  gwEv(res, { type: 'reasoning', text: 'Thinking it through.' });
  gwEv(res, { type: 'reasoning_hidden', tokens: 37 });
  assert.strictEqual(shared.turnFor('sam-b').reasoningHidden, 0, 'the snapshot shows none next to a real panel');
  assert.deepStrictEqual(sdkChat.activityMeta('sam-b', 'Answer.'), { reasoning: 'Thinking it through.', reasoningChars: 20 });
  tap.finish(true);
  const res2 = fakeRes();
  const tap2 = shared.tapTurn(res2, { agent: 'owner-c', origin: { kind: 'user' }, message: 'go', turnId: 'h3' });
  gwEv(res2, { type: 'reasoning_hidden', tokens: 0 });
  gwEv(res2, { type: 'reasoning_hidden' });
  assert.strictEqual(sdkChat.activityMeta('owner-c', 'Answer.'), undefined);
  tap2.finish(true);
});

test('server: the chat turn sends reasoning_hidden only when the usage has tokens, no reasoning text came, and it is not a Tiger Team member', () => {
  const src = read('lib/sdk-chat.js');
  assert.match(src, /if \(!tigerTeam && callUsage && !callReasoningText && !gwReasoningSent\) \{\s*const hiddenN = reasoningHiddenTokens\(callUsage\);\s*if \(hiddenN > 0\) sendSSE\(res, makeChunk\('', model, \{ type: 'reasoning_hidden', tokens: hiddenN \}\)\);/);
});

// ── pages: the line, drawn by app.js and mobile.js ─────────────────────
// A tiny element tree: enough for querySelector(':scope > .cls'), insertBefore, remove and textContent.
function el(cls) {
  const n = { className: cls || '', textContent: '', children: [], parent: null, isConnected: true };
  n.querySelector = (sel) => { const c = String(sel).replace(':scope > .', ''); return n.children.find(k => k.className === c) || null; };
  n.insertBefore = (k, ref) => { k.parent = n; const i = ref ? n.children.indexOf(ref) : -1; if (i >= 0) n.children.splice(i, 0, k); else n.children.unshift(k); };
  n.remove = () => { if (n.parent) n.parent.children.splice(n.parent.children.indexOf(n), 1); n.parent = null; };
  Object.defineProperty(n, 'firstChild', { get: () => n.children[0] || null });
  return n;
}
function fnSource(src, name) {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  let d = 0, j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}' && --d === 0) return src.slice(i, k + 1); }
  throw new Error('unbalanced ' + name);
}

function desktop() {
  const app = read('app.js');
  const host = el('message');
  const reasonState = new Map();
  const document = { getElementById: (id) => (id === 'm1' ? host : null), createElement: () => el('') };
  const placeReasoningPanel = (h, box) => { box.parent = h; h.children.unshift(box); };
  const code = `${fnSource(app, 'hiddenReasoningText')}\n${fnSource(app, 'setReasoningHidden')}\nreturn { setReasoningHidden, hiddenReasoningText };`;
  const api = new Function('document', 'reasonState', 'placeReasoningPanel', code)(document, reasonState, placeReasoningPanel);
  return { ...api, host, reasonState, line: () => host.children.find(k => k.className === 'reason-hidden') };
}
function phone() {
  const m = read('mobile.js');
  const bubble = { el: el('bubble'), body: el('body') };
  bubble.el.children.push(bubble.body); bubble.body.parent = bubble.el;
  const document = { createElement: () => el('') };
  const code = `${fnSource(m, 'hiddenReasoningText')}\n${fnSource(m, 'reasoningHiddenSet')}\n${fnSource(m, 'paintHiddenReasoning')}\nreturn { reasoningHiddenSet, paintHiddenReasoning };`;
  const api = new Function('document', code)(document);
  const holder = { agent: 'owner-a', bubble };
  return { ...api, holder, line: () => bubble.el.children.find(k => k.className === 'rsn-hidden') };
}

test('desktop page: the exact line with the count, thousands separators, nothing for 0 or unknown', () => {
  const d = desktop();
  d.setReasoningHidden('m1', 37);
  assert.strictEqual(d.line().textContent, WORDS('37'));
  d.setReasoningHidden('m1', 1234);
  assert.strictEqual(d.host.children.filter(k => k.className === 'reason-hidden').length, 1, 'one line, updated');
  assert.strictEqual(d.line().textContent, WORDS('1,234'));
  const z = desktop();
  z.setReasoningHidden('m1', 0); z.setReasoningHidden('m1', undefined); z.setReasoningHidden('m1', 'x');
  assert.strictEqual(z.line(), undefined);
});

test('desktop page: no line when reasoning text exists', () => {
  const d = desktop();
  d.reasonState.set('m1', { text: 'Some reasoning.', total: 15 });
  d.setReasoningHidden('m1', 37);
  assert.strictEqual(d.line(), undefined);
  const app = read('app.js');
  assert.match(fnSource(app, 'paintReasoning'), /host\.querySelector\(':scope > \.reason-hidden'\)\?\.remove\(\);/, 'reasoning arriving later removes the line');
});

test('desktop page: the line is fed by the stream, the turn view, the saved reply and history, and survives message rewrites', () => {
  const app = read('app.js');
  for (const v of ['oc', 'oc2', 'oc3']) assert.ok(app.includes(`if (${v}.type === 'reasoning_hidden') {\n                setReasoningHidden(msgId, ${v}.tokens);`), v);
  assert.match(app, /else if \(msg\.role === 'assistant' && Number\(msg\.reasoningHidden\) > 0\) setReasoningHidden\(hid, msg\.reasoningHidden\);/);
  assert.match(app, /else if \(Number\(turn\.reasoningHidden\) > 0\) setReasoningHidden\(ra \? ra\.msgId : t\.msgId, turn\.reasoningHidden\);/);
  assert.match(app, /else if \(Number\(reply\.reasoningHidden\) > 0\) setReasoningHidden\(ra\.msgId, reply\.reasoningHidden\);/);
  assert.match(fnSource(app, 'setMessageHtml'), /if \(hiddenLine\) placeReasoningPanel\(el, hiddenLine\);/);
});

test('phone page: the exact line with the count, thousands separators, nothing for 0, and gone when reasoning text exists', () => {
  const p = phone();
  p.reasoningHiddenSet(p.holder, 37);
  assert.strictEqual(p.line().textContent, WORDS('37'));
  p.reasoningHiddenSet(p.holder, 1234);
  assert.strictEqual(p.holder.bubble.el.children.filter(k => k.className === 'rsn-hidden').length, 1);
  assert.strictEqual(p.line().textContent, WORDS('1,234'));
  assert.ok(p.holder.bubble.el.children.indexOf(p.line()) < p.holder.bubble.el.children.indexOf(p.holder.bubble.body), 'above the reply body');
  p.holder.rsn = { text: 'x', total: 1 };
  p.paintHiddenReasoning(p.holder);
  assert.strictEqual(p.line(), undefined, 'real reasoning replaces it');
  const z = phone();
  z.reasoningHiddenSet(z.holder, 0); z.reasoningHiddenSet(z.holder, null);
  assert.strictEqual(z.line(), undefined);
  const withText = phone();
  withText.holder.rsn = { text: 'x', total: 1 };
  withText.reasoningHiddenSet(withText.holder, 37);
  assert.strictEqual(withText.line(), undefined);
});

test('phone page: fed by the stream, the turn view, the saved reply and history; repainted on reopen and re-attach', () => {
  const m = read('mobile.js');
  assert.match(m, /case 'reasoning_hidden': reasoningHiddenSet\(rec, g\.tokens\); break;/);
  assert.match(m, /else if \(Number\(m\.reasoningHidden\) > 0\) reasoningHiddenSet\(\{ agent: current, bubble: b \}, m\.reasoningHidden\);/);
  assert.match(m, /else if \(Number\(turn\.reasoningHidden\) > 0\) reasoningHiddenSet\(ra, turn\.reasoningHidden\);/);
  assert.match(m, /else if \(Number\(d\.turn\.reasoningHidden\) > 0\) reasoningHiddenSet\(entry\[1\], d\.turn\.reasoningHidden\);/);
  assert.match(m, /else if \(Number\(reply\.reasoningHidden\) > 0\) reasoningHiddenSet\(ra, reply\.reasoningHidden\);/);
  assert.match(m, /else if \(rec\.rsnHidden\) paintHiddenReasoning\(rec\);/);
  assert.match(m, /else if \(r\.rsnHidden\) paintHiddenReasoning\(r\);/);
  assert.match(m, /ra\.rsnHidden = rec\.rsnHidden;/);
});

test('Simple view: the same two pages draw the same words, and Simple\'s style sheets do not hide the line', () => {
  const app = read('app.js'), m = read('mobile.js');
  const words = (src, name) => /return `([^`]*)`/.exec(fnSource(src, name))[1];
  assert.strictEqual(words(app, 'hiddenReasoningText'), words(m, 'hiddenReasoningText'));
  assert.strictEqual(words(app, 'hiddenReasoningText'), "This model reasoned (${Math.floor(n).toLocaleString('en-US')} tokens) but its provider didn't share the reasoning.");
  for (const [file, cls] of [['index.html', 'reason-hidden'], ['mobile.html', 'rsn-hidden']]) {
    const css = read(file);
    assert.ok(css.includes(`.${cls} {`), `${file} styles the line`);
    for (const rule of css.split('\n').filter(l => /mm-simple/.test(l) && /display:\s*none/.test(l))) assert.ok(!rule.includes(cls), `${file}: Simple hides it: ${rule.slice(0, 80)}`);
  }
});
