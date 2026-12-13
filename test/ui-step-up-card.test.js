'use strict';
// The account check on a question card whose yes button gives access (a MyMaestroNet share card, stepUp: true):
// lib/ui-step-up-card.js and its use on the desktop page (app.js) and the phone page (mobile.js), Simple included.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const su = require('../lib/ui-step-up-card.js');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// ── a small stand-in DOM: enough for the card code (create, append, insertBefore, query by #id / .class, click, keydown) ──
class El {
  constructor(tag, doc) { this.tagName = String(tag).toUpperCase(); this.doc = doc; this.children = []; this.parent = null; this.attrs = {}; this.listeners = {}; this.className = ''; this._text = ''; this.hidden = false; this.disabled = false; this.value = ''; this.dataset = {}; this.style = {}; this.type = ''; }
  get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = v; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'type') this.type = String(v); if (k === 'class') this.className = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  appendChild(c) { if (c.parent) c.parent.removeChild(c); c.parent = this; this.children.push(c); return c; }
  insertBefore(c, ref) { if (c.parent) c.parent.removeChild(c); c.parent = this; const i = this.children.indexOf(ref); if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parent = null; }
  remove() { if (this.parent) this.parent.removeChild(this); }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n === this.doc.body; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  set innerHTML(v) { this._html = String(v); this._text = String(v).replace(/<[^>]*>/g, ''); this.children = []; }
  get innerHTML() { return this._html || ''; }
  get classList() { const el = this; return { add: (c) => { el.className = (el.className + ' ' + c).trim(); }, remove: (c) => { el.className = el.className.split(' ').filter((x) => x !== c).join(' '); }, contains: (c) => el.className.split(' ').includes(c) }; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  dispatch(t, ev) { for (const fn of this.listeners[t] || []) fn(ev || { key: '', preventDefault() {} }); }
  click() { if (!this.disabled) this.dispatch('click'); }
  focus() { this.doc.focused = this; }
  all() { const out = []; for (const c of this.children) { out.push(c); out.push(...c.all()); } return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const m = sel.startsWith('#') ? (e) => e.id === sel.slice(1) : sel.startsWith('.') ? (e) => e.className.split(' ').includes(sel.slice(1)) : (e) => e.tagName === sel.toUpperCase();
    return this.all().filter(m);
  }
}
function makeDoc() {
  const doc = { focused: null, createElement: (t) => new El(t, doc), getElementById: (id) => doc.body.querySelector('#' + id) || doc.head.querySelector('#' + id) };
  doc.body = new El('body', doc); doc.head = new El('head', doc);
  return doc;
}
const inputs = (root) => root.querySelectorAll('input');
const pwOf = (root) => inputs(root).find((i) => i.type === 'password' || i.attrs.type === 'password');
const tick = () => new Promise((r) => setImmediate(r));
// a fetch stand-in that records each body and answers with the queued reply
function fakeFetch(replies) {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body), opts }); const r = replies.shift() || { status: 200, json: { success: true } }; return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.json }; };
  fn.calls = calls;
  return fn;
}

// ── the helper ──
test('needsCheck: only the yes answer of a stepUp card (yesLabel, or Confirm on a fixed card)', () => {
  assert.strictEqual(su.needsCheck({ stepUp: true, fixed: true }, 'Confirm'), true);
  assert.strictEqual(su.needsCheck({ stepUp: true, fixed: true }, 'Cancel'), false);
  assert.strictEqual(su.needsCheck({ fixed: true }, 'Confirm'), false);
  assert.strictEqual(su.needsCheck({ stepUp: true, yesLabel: 'Share' }, 'Share'), true);
  assert.strictEqual(su.needsCheck({ stepUp: true, yesLabel: 'Share' }, 'Leave as is'), false);
  assert.strictEqual(su.needsCheck({ stepUp: true }, 'Confirm'), false);   // neither a fixed card nor a yesLabel: nothing to check
  assert.strictEqual(su.needsCheck(null, 'Confirm'), false);
});

test('mount: the Links wording, a password field, the code field only with two-factor, the error hidden', () => {
  const doc = makeDoc(); const holder = doc.createElement('div'); doc.body.appendChild(holder);
  const c = su.mount(doc, holder, { totp: false });
  assert.match(c.el.textContent, /First, your Maestro checks it is you\./);
  assert.strictEqual(su.STEP_UP_TEXT, 'First, your Maestro checks it is you.');
  assert.ok(read('lib/ui-net-links.js').includes(su.STEP_UP_TEXT), 'the same words as the Links pairing check');
  const pw = pwOf(c.el);
  assert.strictEqual(pw.attrs.autocomplete, 'current-password');
  assert.strictEqual(inputs(c.el).length, 1);
  assert.strictEqual(c.el.querySelector('.su-error').hidden, true);
  const c2 = su.mount(doc, holder, { totp: true });
  const code = inputs(c2.el).find((i) => i.attrs.autocomplete === 'one-time-code');
  assert.ok(code, 'the two-factor field');
  assert.strictEqual(code.attrs.inputmode, 'numeric');
});

test('mount: read gives the values once, clear empties both fields; Return sends', () => {
  const doc = makeDoc(); const holder = doc.createElement('div'); doc.body.appendChild(holder);
  let sent = 0;
  const c = su.mount(doc, holder, { totp: true, onSubmit: () => { sent++; } });
  const [pw, code] = inputs(c.el);
  pw.value = 'secret-pass'; code.value = ' 123456 ';
  assert.deepStrictEqual(c.read(), { password: 'secret-pass', code: '123456' });
  c.clear();
  assert.strictEqual(pw.value, ''); assert.strictEqual(code.value, '');
  pw.dispatch('keydown', { key: 'Enter', preventDefault() {} });
  assert.strictEqual(sent, 1);
});

test('focus brings the check into view (and the sentence once shown), then puts the cursor in the password field', () => {
  const doc = makeDoc(); const holder = doc.createElement('div'); doc.body.appendChild(holder);
  const c = su.mount(doc, holder, { totp: false });
  const seen = [];
  c.el.scrollIntoView = (o) => seen.push(['check', o.block]);
  const err = c.el.querySelector('.su-error'); err.scrollIntoView = (o) => seen.push(['error', o.block]);
  c.focus();
  c.failed({ ok: false, error: 'That password is not right.', stepUp: false });
  assert.deepStrictEqual(seen, [['check', 'center'], ['error', 'center']]);
  assert.strictEqual(doc.focused, pwOf(c.el));
});

test('withStepUp adds stepUp { password, code } and keeps the rest of the body', () => {
  assert.deepStrictEqual(su.withStepUp({ request_id: 'r1', answers: { 0: 'Confirm' }, agent: 'sam' }, { password: 'p', code: '1' }),
    { request_id: 'r1', answers: { 0: 'Confirm' }, agent: 'sam', stepUp: { password: 'p', code: '1' } });
});

test('send: 200 is ok; 403 with stepUp gives the hub\'s sentence; a network failure is a plain sentence', async () => {
  const f = fakeFetch([{ status: 200, json: { success: true } }, { status: 403, json: { success: false, error: 'That password is not right.', stepUp: true } }]);
  assert.deepStrictEqual(await su.send(f, { a: 1 }), { ok: true, status: 200, error: '', stepUp: false });
  assert.deepStrictEqual(await su.send(f, { a: 1 }), { ok: false, status: 403, error: 'That password is not right.', stepUp: true });
  assert.strictEqual(f.calls[0].url, '/api/ask_response');
  assert.strictEqual(f.calls[0].opts.method, 'POST');
  const r = await su.send(async () => { throw new Error('offline'); }, {});
  assert.strictEqual(r.ok, false); assert.match(r.error, /could not be sent/);
});

test('send: only the hub\'s { success: true } counts: a 200 page that is not the hub\'s answer keeps the card open', async () => {
  const html = async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } });
  const r = await su.send(html, {});
  assert.strictEqual(r.ok, false); assert.match(r.error, /could not be sent/);
  const empty = async () => ({ ok: true, status: 200, json: async () => ({}) });
  assert.strictEqual((await su.send(empty, {})).ok, false);
});

test('thenLine: what confirming does, from the share card\'s question, without the internal names', () => {
  const card = (q) => ({ questions: [{ question: q }] });
  assert.strictEqual(su.thenLine(card('Share Writer (agent: writer) with "Office Maestro" (link lk-00000000000000a1)?')), 'Then it shares Writer with Office Maestro.');
  assert.strictEqual(su.thenLine(card('Remove the link "Office Maestro"?')), '');
  assert.strictEqual(su.thenLine({}), '');
  const doc = makeDoc(); const holder = doc.createElement('div'); doc.body.appendChild(holder);
  const c = su.mount(doc, holder, { then: 'Then it shares Writer with Office Maestro.' });
  assert.strictEqual(c.el.querySelector('.su-why').textContent, 'First, your Maestro checks it is you. Then it shares Writer with Office Maestro.');
});

test('failed: a refusal about the two-factor code adds that field and puts the sentence under it; a wrong password does not', () => {
  const doc = makeDoc(); const holder = doc.createElement('div'); doc.body.appendChild(holder);
  const c0 = su.mount(doc, holder, { totp: false });
  c0.failed({ ok: false, error: 'That password is not right.', stepUp: true });
  assert.strictEqual(inputs(c0.el).length, 1, 'a wrong password: no code field');
});

test('failed: a refused check adds the two-factor field when it is missing; another refusal does not', () => {
  const doc = makeDoc(); const holder = doc.createElement('div'); doc.body.appendChild(holder);
  const c = su.mount(doc, holder, { totp: false });
  c.failed({ ok: false, error: 'Busy.', stepUp: false });
  assert.strictEqual(inputs(c.el).length, 1);
  c.failed({ ok: false, error: 'Enter your two-factor code.', stepUp: true });
  assert.strictEqual(inputs(c.el).length, 2);
  assert.ok(inputs(c.el).some((i) => i.attrs.autocomplete === 'one-time-code'));
  assert.strictEqual(c.el.children[c.el.children.length - 1].className, 'su-error', 'the sentence stays under the fields');
  c.failed({ ok: false, error: 'Again.', stepUp: true });
  assert.strictEqual(inputs(c.el).length, 2, 'added once');
  inputs(c.el)[1].value = '654321';
  assert.deepStrictEqual(c.read(), { password: '', code: '654321' });
});

test('offerByVoice: a stepUp card is never offered to a voice call', () => {
  assert.strictEqual(su.offerByVoice({ stepUp: true }), false);
  assert.strictEqual(su.offerByVoice({}), true);
});

// ── the desktop page (app.js, Simple included): questionStepUpWire on the fixed card ──
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' is in the page');
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}') { depth--; if (depth === 0) break; } }
  return src.slice(start, i + 1);
}
function desktopCard(replies) {
  const app = read('app.js');
  const doc = makeDoc();
  const overlay = doc.createElement('div'); doc.body.appendChild(overlay);
  const modal = doc.createElement('div'); modal.className = 'question-modal'; overlay.appendChild(modal);
  const scroll = doc.createElement('div'); scroll.className = 'question-scroll'; modal.appendChild(scroll);
  const actions = doc.createElement('div'); actions.className = 'question-actions'; modal.appendChild(actions);
  const hint = doc.createElement('span'); hint.className = 'question-hint'; hint.textContent = 'Pick one.'; actions.appendChild(hint);
  const btn = doc.createElement('button'); btn.id = 'question-submit'; actions.appendChild(btn);
  const f = fakeFetch(replies);
  const retired = [];
  const questionOverlays = { r1: overlay };
  const factory = new Function('document', 'window', 'fetch', 'chats', 'questionOverlays', 'retireQuestionNotices',
    extractFn(app, 'askResponseBody') + '\n' + extractFn(app, 'questionStepUpWire') + '\nreturn questionStepUpWire;');
  const wire = factory(doc, { hubMe: { user: { totpEnabled: true } } }, f, {}, questionOverlays, (id) => retired.push(id));
  let done = 0;
  wire(overlay, { request_id: 'r1', agent: 'sam', stepUp: true, fixed: true }, null, 'Confirm', su, () => { done++; });
  return { doc, overlay, btn, f, retired, questionOverlays, done: () => done };
}

test('desktop: the first press of the yes button opens the check in place and sends nothing', async () => {
  const c = desktopCard([]);
  assert.strictEqual(c.overlay.querySelector('.su-check'), null);
  c.btn.click();
  assert.ok(c.overlay.querySelector('.su-check'), 'the check is drawn');
  assert.strictEqual(c.overlay.querySelector('.su-check').parent.className, 'question-scroll');
  assert.ok(pwOf(c.overlay)); assert.strictEqual(c.doc.focused, pwOf(c.overlay));
  assert.ok(inputs(c.overlay).some((i) => i.attrs.autocomplete === 'one-time-code'), 'two-factor on: the code field');
  await tick();
  assert.strictEqual(c.f.calls.length, 0);
});

test('desktop: the second press sends the answer with stepUp, empties the password, and closes on 200', async () => {
  const c = desktopCard([{ status: 200, json: { success: true } }]);
  c.btn.click();
  pwOf(c.overlay).value = 'right-password';
  c.btn.click();
  assert.strictEqual(pwOf(c.overlay).value, '', 'emptied as soon as it is sent');
  await tick(); await tick();
  assert.deepStrictEqual(c.f.calls[0].body, { request_id: 'r1', answers: { 0: 'Confirm' }, agent: 'sam', stepUp: { password: 'right-password', code: '' } });
  assert.strictEqual(c.overlay.isConnected, false);
  assert.deepStrictEqual(c.retired, ['r1']);
  assert.strictEqual('r1' in c.questionOverlays, false);
  assert.strictEqual(c.done(), 1);
});

test('desktop: 403 with stepUp keeps the card and the fields, shows the hub\'s sentence, the password is emptied', async () => {
  const c = desktopCard([{ status: 403, json: { success: false, error: 'That password is not right.', stepUp: true } }]);
  c.btn.click();
  pwOf(c.overlay).value = 'wrong';
  c.btn.click();
  await tick(); await tick();
  assert.strictEqual(c.overlay.isConnected, true);
  assert.ok(pwOf(c.overlay), 'the fields stay');
  assert.strictEqual(pwOf(c.overlay).value, '');
  const err = c.overlay.querySelector('.su-error');
  assert.strictEqual(err.hidden, false); assert.strictEqual(err.textContent, 'That password is not right.');
  assert.strictEqual(c.done(), 0);
  assert.strictEqual(c.btn.disabled, false, 'it can be tried again');
});

test('desktop: only a stepUp fixed card takes the check; every other card answers as before', () => {
  const app = read('app.js');
  assert.match(app, /if \(suLib && suLib\.needsCheck\(data, fixedBtn\('Confirm'\)\)\) \{[\s\S]{0,200}questionStepUpWire\(overlay, data, chatId, fixedBtn\('Confirm'\), suLib, resolve\);\n\s+\} else overlay\.querySelector\('#question-submit'\)\.addEventListener\('click', \(\) => submitAnswers\(\{ '0': fixedBtn\('Confirm'\) \}\)\);/);
  assert.match(app, /overlay\.querySelector\('#question-cancel'\)\.addEventListener\('click', \(\) => submitAnswers\(\{ '0': fixedBtn\('Cancel'\) \}\)\);/);
});

// ── the phone page (mobile.js, Simple included): the real showQuestion on a fixed card ──
function phoneCard(data, replies) {
  const mob = read('mobile.js');
  const doc = makeDoc();
  const chat = doc.createElement('div'); doc.body.appendChild(chat);
  const f = fakeFetch(replies);
  const win = {
    hubStepUpCard: su,
    hubSettingsHelp: { isFixedCard: (d) => !!(d && d.fixed === true && d.change), fixedRows: () => [['Change', 'Share sam with link-a']] },
    hubCardHeader: { changeLabels: () => ({ yes: 'Share', no: 'Leave as is' }) },
  };
  const names = ['document', 'window', 'api', 'chatEl', 'scrollChat', 'shownQuestions', 'questionBoxes', 'questionTexts', 'retireSoon', 'esc', 'toast', 'current', 'hubMe'];
  const factory = new Function(...names, extractFn(mob, 'questionStepUpWire') + '\n' + extractFn(mob, 'showQuestion') + '\nreturn showQuestion;');
  const boxes = new Map();
  const show = factory(doc, win, f, () => chat, () => {}, new Set(), boxes, new Map(), (el) => { el.retired = true; }, (s) => String(s), () => {}, 'sam', { user: { totpEnabled: false } });
  show(data);
  const box = chat.children[0];
  const btns = box.querySelectorAll('button');
  return { box, f, boxes, confirm: btns.find((b) => b.className.includes('qsubmit')), cancel: btns.find((b) => b.className.includes('qcancel')) };
}
const shareCard = (extra) => ({ request_id: 'r2', agent: 'sam', fixed: true, change: { name: 'Sharing' }, questions: [{ question: 'Share?', options: [{ label: 'Cancel' }, { label: 'Confirm' }] }], ...extra });

test('phone: a stepUp card opens the check above the buttons on the first press, and sends nothing', async () => {
  const c = phoneCard(shareCard({ stepUp: true }), []);
  c.confirm.click();
  const check = c.box.querySelector('.su-check');
  assert.ok(check);
  assert.ok(c.box.children.indexOf(check) < c.box.children.indexOf(c.box.querySelector('.qactions')), 'above the buttons');
  assert.strictEqual(inputs(check).length, 1, 'no two-factor: no code field');
  await tick();
  assert.strictEqual(c.f.calls.length, 0);
});

test('phone: 403 keeps the card with the hub\'s sentence; then a right password sends stepUp and the card says it was answered', async () => {
  const c = phoneCard(shareCard({ stepUp: true }), [{ status: 403, json: { success: false, error: 'That password is not right.', stepUp: true } }, { status: 200, json: { success: true } }]);
  c.confirm.click();
  pwOf(c.box).value = 'wrong';
  c.confirm.click();
  await tick(); await tick();
  assert.strictEqual(c.box.querySelector('.su-error').textContent, 'That password is not right.');
  assert.strictEqual(pwOf(c.box).value, '');
  assert.ok(c.boxes.has('r2'), 'still open');
  assert.strictEqual(inputs(c.box).length, 1, 'a wrong password: no two-factor field (this account has none)');
  const check = c.box.querySelector('.su-check');
  assert.strictEqual(check.children[check.children.indexOf(pwOf(c.box).parent) + 1].className, 'su-error', 'the sentence sits right under the password field');
  pwOf(c.box).value = 'right';
  c.confirm.click();
  await tick(); await tick();
  assert.deepStrictEqual(c.f.calls.map((x) => x.body.stepUp), [{ password: 'wrong', code: '' }, { password: 'right', code: '' }]);
  assert.deepStrictEqual(c.f.calls[1].body.answers, { 0: 'Confirm' });
  assert.match(c.box.textContent, /Answered: Share/);
  assert.strictEqual(c.boxes.has('r2'), false);
});

test('phone: the safe answer and a card without stepUp send at once, with no stepUp in the body', async () => {
  const a = phoneCard(shareCard({ stepUp: true }), []);
  a.cancel.click(); await tick();
  assert.deepStrictEqual(a.f.calls[0].body.answers, { 0: 'Cancel' });
  assert.strictEqual('stepUp' in a.f.calls[0].body, false);
  const b = phoneCard(shareCard({}), []);
  b.confirm.click(); await tick();
  assert.strictEqual(b.box.querySelector('.su-check'), null);
  assert.deepStrictEqual(b.f.calls[0].body.answers, { 0: 'Confirm' });
  assert.strictEqual('stepUp' in b.f.calls[0].body, false);
});

// ── the card keeps stepUp on every road it arrives by; voice calls cannot confirm it ──
test('both pages keep stepUp when a card is rebuilt from a hub event (cardHeaderFields)', () => {
  for (const f of ['app.js', 'mobile.js']) assert.match(read(f), /'about', 'choicesOnly', 'yesLabel', 'stepUp', 'recommend'\]\) if \(ev && ev\[k\] !== undefined\)/, f);
});

test('voice calls: a stepUp card is left to the screen, and a refused answer shows the hub\'s sentence', () => {
  const app = read('app.js'), mob = read('mobile.js');
  assert.match(app, /if \(typeof window !== 'undefined' && window\.hubStepUpCard && !window\.hubStepUpCard\.offerByVoice\(ev\)\) \{ hubToast\(window\.hubStepUpCard\.VOICE_TEXT\); return; \}[^\n]*\n\s+const q = qs\[0\]/);
  assert.match(mob, /if \(typeof window !== 'undefined' && window\.hubStepUpCard && !window\.hubStepUpCard\.offerByVoice\(ev\)\) \{ toast\(window\.hubStepUpCard\.VOICE_TEXT\); return; \}[^\n]*\n\s+const q0 =/);
  assert.match(app, /catch \(e\) \{ hubToast\(e && e\.status === 403 && e\.message \? e\.message : 'Could not send that answer\.'\); \}/);
  assert.match(mob, /toast\(r\.status === 403 && j && typeof j\.error === 'string' && j\.error \? j\.error : 'Could not send the answer'\)/);
});

test('the helper is served and loaded by both pages', () => {
  assert.ok(require('../lib/static-files.js') !== undefined);
  assert.match(read('lib/static-files.js'), /\['ui-step-up-card\.js', 'lib\/ui-step-up-card\.js'\]/);
  for (const f of ['index.html', 'mobile.html']) assert.match(read(f), /<script src="\/ui-step-up-card\.js"><\/script>/, f);
});

test('the password is never kept: nothing in the helper or the card code writes it to storage or a log', () => {
  const lib = read('lib/ui-step-up-card.js');
  assert.doesNotMatch(lib, /localStorage|sessionStorage|console\./);
  const wire = extractFn(read('app.js'), 'questionStepUpWire');
  assert.doesNotMatch(wire, /localStorage|sessionStorage|console\./);
});
