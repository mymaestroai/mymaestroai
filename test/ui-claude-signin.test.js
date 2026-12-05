'use strict';
// lib/ui-claude-signin.js: the "Claude is signed out" notice, the guided sign-in panel and the health button.
// A small fake DOM and a fake fetch stand in for the browser and the hub (the routes are in the part 2 contract).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// ---- fake DOM ----
class Node {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.listeners = {};
    this.className = '';
    this.id = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this._text = '';
    this.style = {};
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  dispatch(t, ev) { for (const f of (this.listeners[t] || []).slice()) f(Object.assign({ preventDefault() {}, stopPropagation() {} }, ev || {})); }
  click() { this.dispatch('click'); }
  focus() { global.document.activeElement = this; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v); }
  walk(fn) { fn(this); for (const c of this.children) c.walk(fn); }
  all() { const out = []; this.walk((n) => out.push(n)); return out; }
  querySelectorAll(sel) { const tags = sel.split(',').map((s) => s.trim().replace(/\[.*\]/, '').toUpperCase()); return this.all().filter((n) => n !== this && tags.includes(n.tagName)); }
}
function makeDocument() {
  const body = new Node('body');
  const head = new Node('head');
  const listeners = {};
  const doc = {
    body, head, activeElement: null,
    createElement: (t) => new Node(t),
    getElementById: (id) => { let f = null; head.walk((n) => { if (!f && n.id === id) f = n; }); body.walk((n) => { if (!f && n.id === id) f = n; }); return f; },
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
    key: (key) => { for (const f of (listeners.keydown || []).slice()) f({ key, preventDefault() {}, stopPropagation() {} }); },
    listenerCount: (t) => (listeners[t] || []).length,
  };
  return doc;
}

// ---- fake hub ----
const WORDS = {
  signedOut: 'Claude is signed out on the computer that runs your Maestro.',
  openLink: 'Open this link on any computer or phone, sign in with the Claude account that has your plan, and approve.',
  pasteCode: 'The page then shows a code. Copy all of it and paste it here.',
  checking: 'Checking that Claude answers…',
  done: 'Signed in. Claude answers again. Send your message again.',
};
let hub, calls, doc;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 1000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(3); } return !!fn(); }

function resetHub(over) {
  hub = Object.assign({
    me: { canSignIn: true, signedIn: false, adminName: null, words: WORDS, attempt: { state: 'idle' } },
    attempt: { state: 'idle' },
    status: 200,
    codeAnswer: null,
    id: 'att-1',   // the id the fake server gives an attempt that does not name one
  }, over || {});
  calls = [];
}
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
// Every attempt the server shows carries its id (the page binds to it): one that a test wrote without an id gets hub.id.
const stamp = (a) => (a && typeof a === 'object' && !a.id ? { ...a, id: hub.id } : a);
global.fetch = async (url, init) => {
  const method = (init && init.method) || 'GET';
  calls.push({ url, method, body: init && init.body ? JSON.parse(init.body) : null });
  if (method === 'GET') return json(200, Object.assign({}, hub.me, hub.me.canSignIn ? { attempt: stamp(hub.attempt) } : {}));
  if (hub.status === 403) return json(403, { ok: false, error: 'Sign in with an admin account in your browser to do this.' });
  const sentId = init && init.body ? JSON.parse(init.body).id : undefined;
  // /code and /cancel with another id are stale (409 with no attempt), like the server
  const stale = () => stamp(hub.attempt) && sentId !== stamp(hub.attempt).id;
  if (url.endsWith('/start')) {
    if (hub.startGate) await hub.startGate;   // a test can hold the answer back
    hub.attempt = stamp(hub.startAttempt || { state: 'starting' });
    return json(200, { ok: true, id: hub.attempt.id, attempt: hub.attempt });
  }
  if (url.endsWith('/cancel')) {
    if (stale()) return json(409, { ok: false, reason: 'stale' });
    hub.attempt = { state: 'cancelled', id: stamp(hub.attempt).id }; return json(200, { ok: true, attempt: hub.attempt });
  }
  if (url.endsWith('/code')) {
    if (stale()) return json(409, { ok: false, reason: 'stale' });
    if (hub.codeAnswer) return json(200, Object.assign({}, hub.codeAnswer, hub.codeAnswer.attempt ? { attempt: stamp(hub.codeAnswer.attempt) } : {}));
    hub.attempt = stamp({ state: 'checking' });
    return json(200, { ok: true, attempt: hub.attempt });
  }
  return json(404, {});
};

let CS;
beforeEach(() => {
  doc = makeDocument();
  global.document = doc;
  CS = require('../lib/ui-claude-signin');
  CS._reset();
  resetHub();
});

const all = () => doc.body.all();
const buttons = () => all().filter((n) => n.tagName === 'BUTTON' || (n.tagName === 'A' && n.getAttribute('href')));
const byLabel = (l) => buttons().find((b) => b.textContent === l);
const bodyText = () => doc.body.textContent;
const dialog = () => all().find((n) => n.getAttribute('role') === 'dialog');

async function noticeFor(opts) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const card = CS.notice(host, opts);
  await sleep(10);
  return { host, card };
}

// ---- the notice ----
test('admin notice: the sentence and a Sign in again button, no terminal line', async () => {
  const { card } = await noticeFor({ detail: 'Not logged in' });
  assert.match(card.className, /cs-notice/);
  assert.match(card.textContent, /Claude is signed out on the computer that runs your Maestro\./);
  assert.ok(byLabel('Sign in again'));
  assert.doesNotMatch(card.textContent, /terminal|mymaestro connect claude/i);
});

test('member notice: names the admin, no button', async () => {
  resetHub({ me: { canSignIn: false, signedIn: null, adminName: 'Sam', words: WORDS } });
  const { card } = await noticeFor({});
  assert.match(card.textContent, /Ask Sam to sign in again\./);
  assert.equal(byLabel('Sign in again'), undefined);
  assert.doesNotMatch(card.textContent, /mymaestro connect claude/);
});

test('member notice with no admin name asks an admin of your Maestro', async () => {
  resetHub({ me: { canSignIn: false, signedIn: null, adminName: null, words: WORDS } });
  const { card } = await noticeFor({});
  assert.match(card.textContent, /Ask an admin of your Maestro to sign in again\./);
  assert.equal(byLabel('Sign in again'), undefined);
});

test('the notice is drawn once per element and fetches the hub once (cached)', async () => {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const a = CS.notice(host, {});
  const b = CS.notice(host, {});
  assert.equal(a, b);
  const other = doc.createElement('div');
  doc.body.appendChild(other);
  CS.notice(other, {});
  await sleep(10);
  assert.equal(calls.filter((c) => c.method === 'GET').length, 1);
  assert.equal(doc.getElementById('cs-style') !== null, true);
  assert.equal(doc.head.all().filter((n) => n.id === 'cs-style').length, 1, 'one style element');
});

test('what Claude said: hidden by default, shown on a click, and always text', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const { card } = await noticeFor({ detail: evil });
  const area = card.all().find((n) => n.className === 'cs-detail');
  assert.ok(area);
  assert.equal(area.hidden, true);
  assert.equal(area.textContent, evil);
  assert.equal(area.children.length, 0, 'no child elements: the text is not parsed');
  assert.equal(card.all().filter((n) => n.tagName === 'IMG').length, 0);
  byLabel('What Claude said').click();
  assert.equal(area.hidden, false);
});

test('a server sentence with markup stays text', async () => {
  resetHub({ me: { canSignIn: false, adminName: '<b>Sam</b>', words: Object.assign({}, WORDS, { signedOut: '<i>out</i>' }) } });
  const { card } = await noticeFor({});
  assert.equal(card.all().filter((n) => n.tagName === 'B' || n.tagName === 'I').length, 0);
  assert.match(card.textContent, /<i>out<\/i>/);
  assert.match(card.textContent, /Ask <b>Sam<\/b> to sign in again\./);
});

// ---- the panel ----
test('panel: starts, shows the link, takes the code, checks, is done, and sends the message again', async () => {
  resetHub({ startAttempt: { state: 'starting' } });
  let resent = 0;
  const opener = doc.createElement('button');
  doc.body.appendChild(opener);
  opener.focus();
  CS.openPanel({ onResend: () => { resent++; }, pollMs: 5 });
  const dlg = dialog();
  assert.ok(dlg, 'a dialog');
  assert.equal(dlg.getAttribute('aria-modal'), 'true');
  const labelId = dlg.getAttribute('aria-labelledby');
  assert.equal(doc.getElementById(labelId).textContent, 'Sign in to Claude');
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/start')), 'POST start');
  assert.match(bodyText(), /Starting…/);

  // the server reaches the link state
  hub.attempt = { state: 'link', link: 'https://claude.com/cai/oauth/authorize?code=true&x=1' };
  assert.ok(await until(() => byLabel('Open the sign-in page')), 'the link button shows');
  const open = byLabel('Open the sign-in page');
  assert.equal(open.getAttribute('href'), 'https://claude.com/cai/oauth/authorize?code=true&x=1');
  assert.equal(open.getAttribute('target'), '_blank');
  assert.equal(open.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(byLabel('Copy link'), undefined, 'no Copy link button');
  assert.match(bodyText(), /Open the sign-in page, sign in, then paste the code it shows here\./);
  assert.doesNotMatch(bodyText(), /Open this link on any computer or phone/);
  const input = all().find((n) => n.tagName === 'INPUT');
  assert.equal(input.getAttribute('autocomplete'), 'off');
  assert.equal(input.getAttribute('autocapitalize'), 'off');
  assert.equal(input.getAttribute('spellcheck'), 'false');
  assert.notEqual(input.getAttribute('name'), 'password');
  assert.notEqual(input.getAttribute('type'), 'password');

  // the code goes with the request, the input is empty right away and the code is in no element's text
  input.value = 'SECRET-CODE-123#state';
  byLabel('Continue').click();
  assert.equal(input.value, '', 'cleared at once');
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/code')));
  const sent = calls.find((c) => c.url === '/api/claude-signin/code');
  assert.deepEqual(sent.body, { code: 'SECRET-CODE-123#state', id: 'att-1' });
  await sleep(20);
  for (const n of all()) assert.ok(!String(n.textContent).includes('SECRET-CODE-123'), 'the code is in no text');
  assert.ok(await until(() => /Checking that Claude answers/.test(bodyText())), 'checking');

  hub.attempt = { state: 'done' };
  assert.ok(await until(() => byLabel('Send my message again')), 'done');
  assert.match(bodyText(), /Signed in\. Claude answers again/);
  byLabel('Send my message again').click();
  assert.equal(resent, 1);
  assert.equal(dialog(), undefined, 'the panel closed');
  assert.equal(doc.activeElement, opener, 'the focus went back');
  assert.equal(doc.listenerCount('keydown'), 0);
});

test('panel: the default title is "Sign in to Claude"', async () => {
  resetHub({ startAttempt: { state: 'done' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => dialog()));
  assert.equal(doc.getElementById('cs-title').textContent, 'Sign in to Claude');
});

test('panel: openPanel({ again: true }) titles it "Sign in to Claude again"', async () => {
  resetHub({ startGate: new Promise(() => {}) });
  CS.openPanel({ again: true, pollMs: 5 });
  assert.ok(await until(() => dialog()));
  assert.equal(doc.getElementById('cs-title').textContent, 'Sign in to Claude again');
  doc.key('Escape');
});

test('the notice "Sign in again" and the healthButton open the panel with the "again" title', async () => {
  const { card } = await noticeFor({});
  const noticeBtn = card.all().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Sign in again');
  assert.ok(noticeBtn, 'the notice button');
  noticeBtn.click();
  assert.ok(await until(() => dialog()));
  assert.equal(doc.getElementById('cs-title').textContent, 'Sign in to Claude again');
  doc.key('Escape');

  const hb = CS.healthButton({ id: 'h', action: 'claude-signin' });
  doc.body.appendChild(hb);
  hb.click();
  assert.ok(await until(() => dialog()));
  assert.equal(doc.getElementById('cs-title').textContent, 'Sign in to Claude again');
  doc.key('Escape');
});

test('the injected CSS gives .cs-btn-link a tap height of at least 36 px', () => {
  const src = read('lib/ui-claude-signin.js');
  const i = src.indexOf('.cs-btn-link{');
  assert.ok(i >= 0, 'the .cs-btn-link rule');
  const rule = src.slice(i, src.indexOf('}', i) + 1);
  assert.ok(rule.includes('min-height:36px'), 'min-height:36px');
  assert.ok(rule.includes('display:inline-flex'), 'inline-flex');
  assert.ok(rule.includes('align-items:center'), 'centered');
  assert.ok(rule.includes('padding:0 6px'), 'the padding');
});

test('panel: Enter submits the code', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'https://claude.com/cai/oauth/authorize?k=x' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => all().some((n) => n.tagName === 'INPUT')));
  const input = all().find((n) => n.tagName === 'INPUT');
  input.value = 'abc#def';
  input.dispatch('keydown', { key: 'Enter' });
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/code')));
});

test('panel: a javascript: link is not rendered as a link and the error sentence shows', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'javascript:alert(1)' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => all().some((n) => n.tagName === 'INPUT')));
  assert.equal(byLabel('Open the sign-in page'), undefined);
  assert.equal(all().filter((n) => n.getAttribute('href')).length, 0);
  assert.equal(byLabel('Copy link'), undefined);
  assert.match(bodyText(), /link didn't look right/);
});

test('panel: a code that is not whole shows the inline line and stays', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'https://claude.com/cai/oauth/authorize?k=x' }, codeAnswer: { ok: false, reason: 'format', attempt: { state: 'link', link: 'https://claude.com/cai/oauth/authorize?k=x' } } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => all().some((n) => n.tagName === 'INPUT')));
  const input = all().find((n) => n.tagName === 'INPUT');
  input.value = 'short';
  byLabel('Continue').click();
  assert.ok(await until(() => /doesn't look like the whole code\. Copy all of it and paste it again\./.test(bodyText())));
  assert.ok(all().some((n) => n.tagName === 'INPUT'), 'still on the code step');
  assert.ok(byLabel('Continue'));
});

test('panel: failed shows the message and Start again posts start again', async () => {
  resetHub({ startAttempt: { state: 'failed', message: "That code didn't work: it may have expired." } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Start again')));
  assert.match(bodyText(), /That code didn't work/);
  const before = calls.filter((c) => c.url === '/api/claude-signin/start').length;
  assert.equal(before, 1);
  hub.startAttempt = { state: 'starting' };
  byLabel('Start again').click();
  assert.ok(await until(() => calls.filter((c) => c.url === '/api/claude-signin/start').length === 2));
});

test('panel: closing while the link shows posts cancel and stops polling; Escape closes too', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'https://claude.com/cai/oauth/authorize?k=x' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  assert.ok(await until(() => calls.filter((c) => c.method === 'GET').length >= 3), 'polling');
  byLabel('Close').click();
  assert.equal(dialog(), undefined);
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/cancel')));
  const n = calls.length;
  await sleep(40);
  assert.equal(calls.length, n, 'no requests after the panel closed');

  // Escape
  resetHub({ startAttempt: { state: 'link', link: 'https://claude.com/cai/oauth/authorize?k=x' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  doc.key('Escape');
  assert.equal(dialog(), undefined);
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/cancel')));
});

test('panel: the attempt id from the start answer and the polls goes with /code and /cancel', async () => {
  resetHub({ startAttempt: { state: 'starting', id: 'att-1' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/start')));
  hub.attempt = { state: 'link', id: 'att-1', link: 'https://claude.com/cai/oauth/authorize?x=1' };
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  const input = all().find((n) => n.tagName === 'INPUT');
  input.value = 'SECRET-CODE-123#state';
  byLabel('Continue').click();
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/code')));
  assert.deepEqual(calls.find((c) => c.url === '/api/claude-signin/code').body, { code: 'SECRET-CODE-123#state', id: 'att-1' });
  // back to a link state (a fresh poll), then close: the cancel names the attempt
  hub.attempt = { state: 'link', id: 'att-1', link: 'https://claude.com/cai/oauth/authorize?x=1' };
  assert.ok(await until(() => byLabel('Close') && byLabel('Open the sign-in page')));
  byLabel('Close').click();
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/cancel')));
  assert.deepEqual(calls.find((c) => c.url === '/api/claude-signin/cancel').body, { id: 'att-1' });
  assert.equal(hub.attempt.state, 'cancelled', 'the server took the cancel (not stale)');
});

test('panel: a stale answer (409) does not adopt the other attempt: the panel says so, offers Start again, and a close cancels nothing', async () => {
  resetHub({ startAttempt: { state: 'link', id: 'att-1', link: 'https://claude.com/cai/oauth/authorize?k=first' } });
  CS.openPanel({ pollMs: 100000 });
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  assert.equal(byLabel('Open the sign-in page').getAttribute('href'), 'https://claude.com/cai/oauth/authorize?k=first');
  // another admin started a new attempt meanwhile
  hub.attempt = { state: 'link', id: 'att-2', link: 'https://claude.com/cai/oauth/authorize?k=second' };
  all().find((n) => n.tagName === 'INPUT').value = 'SECRET-CODE-123#state';
  byLabel('Continue').click();
  assert.ok(await until(() => /ended or was replaced/.test(bodyText())), 'the lost attempt is said');
  assert.ok(byLabel('Start again'));
  assert.equal(all().filter((n) => n.tagName === 'INPUT').length, 0, 'no code box any more');
  assert.equal(byLabel('Open the sign-in page'), undefined, 'the other attempt\'s link is not shown');
  assert.doesNotMatch(bodyText(), /SECRET-CODE-123/);
  assert.equal(calls.filter((c) => c.url === '/api/claude-signin/start').length, 1, 'no second start');
  assert.equal(calls.filter((c) => c.method === 'GET').length, 1, 'no re-read that would adopt the other attempt (only the opening read)');
  byLabel('Close').click();
  await sleep(20);
  assert.equal(calls.filter((c) => c.url === '/api/claude-signin/cancel').length, 0, 'the other attempt is not cancelled');
});

test('panel: closed while /start is in flight, the late answer is cancelled once, with that attempt\'s id', async () => {
  let release;
  resetHub({ startGate: new Promise((r) => { release = r; }), startAttempt: { state: 'starting', id: 'att-A' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/start')));
  doc.key('Escape');   // closed before the start answered: the panel has no id to cancel yet
  assert.equal(dialog(), undefined);
  assert.equal(calls.filter((c) => c.url === '/api/claude-signin/cancel').length, 0);
  release();
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/cancel')));
  await sleep(30);
  const cancels = calls.filter((c) => c.url === '/api/claude-signin/cancel');
  assert.equal(cancels.length, 1, 'exactly one cancel');
  assert.deepEqual(cancels[0].body, { id: 'att-A' });
  assert.equal(calls.filter((c) => c.method === 'GET').length, 1, 'and no polling for it');
});

test('panel: a poll that returns another attempt while a code is typed: the box goes, no code reaches the other attempt, no cancel of it on close', async () => {
  resetHub({ startAttempt: { state: 'link', id: 'att-A', link: 'https://claude.com/cai/oauth/authorize?k=a' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => all().some((n) => n.tagName === 'INPUT')));
  all().find((n) => n.tagName === 'INPUT').value = 'SECRET-CODE-123#state';   // typed, not sent
  hub.attempt = { state: 'link', id: 'att-B', link: 'https://claude.com/cai/oauth/authorize?k=b' };   // somebody else's attempt B replaced A
  assert.ok(await until(() => /ended or was replaced/.test(bodyText())));
  assert.equal(all().filter((n) => n.tagName === 'INPUT').length, 0, 'the box disappeared');
  assert.equal(byLabel('Open the sign-in page'), undefined);
  const nGets = calls.filter((c) => c.method === 'GET').length;
  await sleep(40);
  assert.equal(calls.filter((c) => c.method === 'GET').length, nGets, 'polling stopped');
  byLabel('Close').click();
  await sleep(20);
  assert.equal(calls.filter((c) => c.url === '/api/claude-signin/code').length, 0, 'no code went anywhere');
  assert.equal(calls.filter((c) => c.url === '/api/claude-signin/cancel').length, 0, 'B was not cancelled');
  assert.equal(hub.attempt.state, 'link', 'B is untouched');
});

test('panel: a /start answer that is busy or has no id binds nothing and cancels nothing', async () => {
  const realFetch = global.fetch;
  resetHub({});
  global.fetch = async (url, init) => {
    const method = (init && init.method) || 'GET';
    calls.push({ url, method, body: init && init.body ? JSON.parse(init.body) : null });
    if (method === 'GET') return json(200, Object.assign({}, hub.me, { attempt: { state: 'idle' } }));
    if (url.endsWith('/start')) return json(200, { ok: false, reason: 'busy', attempt: { state: 'link', id: 'att-B', link: 'https://claude.com/cai/oauth/authorize?k=b' } });
    return json(404, {});
  };
  try {
    CS.openPanel({ pollMs: 5 });
    assert.ok(await until(() => /Another sign-in is in progress/.test(bodyText())));
    assert.equal(all().filter((n) => n.tagName === 'INPUT').length, 0, 'the other attempt is not adopted');
    byLabel('Close').click();
    await sleep(20);
    assert.equal(calls.filter((c) => c.url.endsWith('/cancel')).length, 0);
  } finally { global.fetch = realFetch; }
});

test('panel: installing shows that Claude Code is being installed, keeps polling, and closing cancels it', async () => {
  resetHub({ startAttempt: { state: 'starting', id: 'att-1' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/start')));
  hub.attempt = { state: 'installing', id: 'att-1' };
  assert.ok(await until(() => /Installing Claude Code on that computer…/.test(bodyText())), 'the installing sentence');
  assert.deepEqual(buttons().map((b) => b.textContent), ['Close']);
  // it goes on to the link when the install is done
  hub.attempt = { state: 'link', id: 'att-1', link: 'https://claude.com/cai/oauth/authorize?x=1' };
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  assert.doesNotMatch(bodyText(), /Installing Claude Code/);
  // an open panel that finds an installing attempt resumes it (no second start)
  CS._reset();
  doc.body.all().filter((n) => n.getAttribute && n.getAttribute('role') === 'dialog').forEach((n) => n.parentNode && n.parentNode.removeChild(n));
  resetHub({ attempt: { state: 'installing', id: 'att-9' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /Installing Claude Code on that computer…/.test(bodyText())));
  assert.equal(calls.filter((c) => c.url === '/api/claude-signin/start').length, 0);
  byLabel('Close').click();
  assert.ok(await until(() => calls.some((c) => c.url === '/api/claude-signin/cancel')), 'closing while installing cancels');
  assert.deepEqual(calls.find((c) => c.url === '/api/claude-signin/cancel').body, { id: 'att-9' });
});

test('panel: reopening while an attempt runs resumes it (no second start)', async () => {
  resetHub({ attempt: { state: 'link', link: 'https://claude.com/cai/oauth/authorize?k=x' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  assert.equal(calls.filter((c) => c.url === '/api/claude-signin/start').length, 0);
});

test('panel: a 403 shows its error text and only Close', async () => {
  resetHub({ status: 403, startAttempt: null });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /Sign in with an admin account in your browser to do this\./.test(bodyText())));
  assert.deepEqual(buttons().map((b) => b.textContent), ['Close']);
  byLabel('Close').click();
  assert.equal(calls.some((c) => c.url.endsWith('/cancel')), false, 'a refused panel cancels nothing');
});

test('panel: a member who opens it is told whom to ask', async () => {
  resetHub({ me: { canSignIn: false, adminName: 'Sam', words: WORDS } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /Ask Sam to sign in again\./.test(bodyText())));
  assert.deepEqual(buttons().map((b) => b.textContent), ['Close']);
  assert.equal(calls.some((c) => c.method === 'POST'), false);
});

test('only one panel at a time', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'https://claude.com/cai/oauth/authorize?k=x' } });
  CS.openPanel({ pollMs: 5 });
  CS.openPanel({ pollMs: 5 });
  assert.equal(all().filter((n) => n.getAttribute('role') === 'dialog').length, 1);
  doc.key('Escape');
});

// ---- the health button ----
test('healthButton: a button for action claude-signin, null for anything else', () => {
  const b = CS.healthButton({ id: 'health-claude-signedout', action: 'claude-signin' });
  assert.ok(b);
  assert.equal(b.textContent, 'Sign in again');
  assert.equal(CS.healthButton({ id: 'x', action: 'other' }), null);
  assert.equal(CS.healthButton({ id: 'x' }), null);
  assert.equal(CS.healthButton(null), null);
});

test('healthButton opens the panel without a resend button', async () => {
  resetHub({ startAttempt: { state: 'done' } });
  const b = CS.healthButton({ action: 'claude-signin' });
  doc.body.appendChild(b);
  b.click();
  assert.ok(dialog());
  assert.ok(await until(() => /Signed in\. Claude answers again/.test(bodyText())));
  assert.equal(byLabel('Send my message again'), undefined);
  assert.ok(byLabel('Close'));
  byLabel('Close').click();
});

// ---- page wiring (source level) ----
test('app.js and mobile.js handle the live event, the saved rows and the health button', () => {
  const app = read('app.js'), mob = read('mobile.js');
  assert.match(app, /oc\.type === 'claude_signin'/);
  assert.match(app, /oc2\.type === 'claude_signin'/);
  assert.match(app, /msg\.claudeSignin === true/);
  assert.match(app, /msg\.claudeSigninDetail/);
  // P4-7: the one review banner and the review group put the button in a .rv-signin slot (the old health banner looped over items)
  assert.match(app, /ClaudeSignin\.healthButton\(\{ action: 'claude-signin' \}\)/);
  assert.ok((app.match(/ClaudeSignin\.healthButton\(\{ action: 'claude-signin' \}\)/g) || []).length >= 2, 'the banner and the review group');
  assert.match(app, /ClaudeSignin\.healthButton\(items\[idx\]\)/, 'the Settings health list');
  assert.match(app, /ClaudeSignin\.notice\(wrap, \{ detail, onResend \}\)/);
  assert.match(app, /bubble\.dataset\.claudeSignin/, 'one notice per reply');
  assert.match(mob, /case 'claude_signin':/);
  assert.match(mob, /m\.claudeSignin === true/);
  assert.match(mob, /m\.claudeSigninDetail/);
  assert.match(mob, /ClaudeSignin\.healthButton\(\{ action: 'claude-signin' \}\)/, 'the one review line');
  assert.match(mob, /bubbleEl\.dataset\.claudeSignin/, 'one notice per reply');
});

test('both pages load /ui-claude-signin.js before their own script, and the file is served', () => {
  const idx = read('index.html'), mob = read('mobile.html');
  assert.ok(idx.includes('<script src="/ui-claude-signin.js"></script>'));
  assert.ok(mob.includes('<script src="/ui-claude-signin.js"></script>'));
  assert.ok(idx.indexOf('/ui-claude-signin.js') < idx.indexOf('<script src="app.js">'));
  assert.ok(mob.indexOf('/ui-claude-signin.js') < mob.indexOf('<script src="mobile.js">'));
  assert.match(read('lib/static-files.js'), /\['ui-claude-signin\.js', 'lib\/ui-claude-signin\.js'\]/);
});

test('the panel announces mm:claude-signed-in once when the sign-in ends signed in, and never throws without a window', async () => {
  resetHub({ startAttempt: { state: 'done' } });
  const seen = [];
  global.window = { dispatchEvent: (e) => { seen.push(e.type); return true; } };
  try {
    const b = CS.healthButton({ action: 'claude-signin' });
    doc.body.appendChild(b);
    b.click();
    assert.ok(await until(() => /Signed in\. Claude answers again/.test(bodyText())));
    await sleep(30);
    assert.deepEqual(seen, ['mm:claude-signed-in']);
    byLabel('Close').click();
  } finally { delete global.window; }
  resetHub({ startAttempt: { state: 'done' } });
  const b2 = CS.healthButton({ action: 'claude-signin' });
  doc.body.appendChild(b2);
  b2.click();   // no window at all: nothing throws
  assert.ok(await until(() => /Signed in\. Claude answers again/.test(bodyText())));
  byLabel('Close').click();
});

test('the script keeps server text out of markup and has no variation selector', () => {
  const src = read('lib/ui-claude-signin.js');
  assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.equal(src.includes('\uFE0F'), false);
});

// ---- one click: the tab opens inside the click ----
function fakeTab() { return { closed: false, location: { href: 'about:blank' }, close() { this.closed = true; }, opener: {} }; }
function fakeWindow(ret) {
  const w = { opened: [], tab: ret === undefined ? fakeTab() : ret };
  w.open = (u, t) => { w.opened.push({ u, t, at: calls.length }); return w.tab; };
  global.window = w;
  return w;
}
const inputs = () => all().filter((n) => n.tagName === 'INPUT');
const LINK = 'https://claude.com/cai/oauth/authorize?code=true&x=1';
const LOCAL = { state: 'link', link: 'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=standin', mode: 'local', finishesByItself: true, manualLink: 'https://claude.com/cai/oauth/authorize?code=true&manual=1' };
const REMOTE = { state: 'link', link: LINK, mode: 'remote', finishesByItself: false };
test.afterEach(() => { delete global.window; CS._reset(); });

test('panel: the waiting line shows in the same-computer view without a code box, not in the code version, and not in starting or failed', async () => {
  const WAITING = 'Waiting for you to finish signing in\u2026';
  const re = new RegExp(WAITING.replace('…', '\\u2026'));
  const waitingNodes = () => all().filter((n) => n.className && n.className.split(' ').includes('cs-small') && n.textContent === WAITING);
  // local, tab open, no code box: the waiting line is under the instruction
  const w = fakeWindow();
  resetHub({ startAttempt: LOCAL });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /It finishes here by itself\./.test(bodyText())));
  assert.equal(waitingNodes().length, 1, 'one waiting line with the small class');
  assert.equal(inputs().length, 0, 'no code box');
  CS._reset();

  // local code version (after "Use a code instead"): the waiting line is dropped
  const wc = fakeWindow();
  resetHub({ startAttempt: LOCAL });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Use a code instead')));
  byLabel('Use a code instead').click();
  assert.ok(await until(() => inputs().length === 1));
  assert.equal(waitingNodes().length, 0, 'no waiting line in the code version');
  CS._reset();

  // remote (the code version): the waiting line is dropped too
  const w2 = fakeWindow();
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => inputs().length === 1));
  assert.equal(waitingNodes().length, 0, 'no waiting line in the code version');
  CS._reset();

  // starting: no waiting line
  fakeWindow();
  resetHub({ startGate: new Promise(() => {}), startAttempt: { state: 'starting' } });
  CS.openPanel({ pollMs: 5 });
  await sleep(10);
  assert.match(bodyText(), /Starting…/);
  assert.doesNotMatch(bodyText(), re);
  byLabel('Close').click();

  // failed: no waiting line
  CS._reset();
  fakeWindow();
  resetHub({ startAttempt: { state: 'failed', message: 'Claude could not start.' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /Claude could not start\./.test(bodyText())));
  assert.doesNotMatch(bodyText(), re);
});

test('panel: the code input has a visible label above it with matching for/id', async () => {
  fakeWindow();
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => inputs().length === 1));
  const inp = inputs()[0];
  assert.equal(inp.id, 'cs-code');
  const label = all().find((n) => n.tagName === 'LABEL');
  assert.ok(label, 'a label element');
  assert.equal(label.textContent, "Code from Claude's page");
  assert.equal(label.getAttribute('for'), 'cs-code');
  assert.equal(inp.getAttribute('aria-label'), null, 'the label covers it');
  assert.ok(inp.parentNode.children.indexOf(label) >= 0 && inp.parentNode.children.indexOf(label) < inp.parentNode.children.indexOf(inp), 'the label is above the input');
});

test('one click (a): openPanel opens the tab synchronously, before any request, and unsets its opener (g)', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.equal(w.opened.length, 1, 'opened inside the call');
  assert.equal(w.opened[0].at, 0, 'before the first fetch');
  assert.equal(w.opened[0].u, 'about:blank');
  assert.equal(w.tab.opener, null, 'opener unset');
  assert.ok(await until(() => inputs().length === 1));
});

test('one click (b): local attempt: the tab goes to the link, no code box, a line that it finishes by itself, Use a code instead reveals one', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: LOCAL });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /It finishes here by itself\./.test(bodyText())));
  assert.equal(w.tab.location.href, LOCAL.link);
  assert.match(bodyText(), /Sign in on the Claude page that just opened\. It finishes here by itself\./);
  assert.equal(inputs().length, 0, 'no code box');
  assert.equal(byLabel('Open the sign-in page'), undefined, 'no anchor when the tab opened');
  byLabel('Use a code instead').click();
  assert.equal(inputs().length, 1);
  const a = byLabel('Open the code page');
  assert.ok(a);
  assert.equal(a.getAttribute('href'), LOCAL.manualLink);
  assert.ok(a.className.includes('cs-btn-secondary'), 'the code page anchor is the outlined (secondary) button');
  assert.ok(!a.className.includes('cs-btn-main'), 'not the bright primary button');
  const cont = byLabel('Continue');
  assert.ok(cont);
  assert.equal(cont.disabled, true, 'Continue is disabled while the box is empty');
  assert.ok(cont.className.includes('cs-btn-secondary'), 'Continue looks secondary while the box is empty');
  assert.ok(!cont.className.includes('cs-btn-main'));
  assert.equal(all().some((n) => n.className && String(n.className).includes('cs-small') && n.textContent === 'Waiting for you to finish signing in\u2026'), false, 'no waiting line in the code version');
});

test('one click (b2): local and blocked: the fallback anchor and its line', async () => {
  fakeWindow(null);
  resetHub({ startAttempt: LOCAL });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  assert.equal(byLabel('Open the sign-in page').getAttribute('href'), LOCAL.link);
  assert.match(bodyText(), /Open the sign-in page, then sign in\. It finishes here by itself\./);
  assert.equal(inputs().length, 0);
});

test('one click (c): remote attempt: the tab goes to the link, one code box, no Copy link, no old line', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => inputs().length === 1));
  assert.equal(w.tab.location.href, LINK);
  assert.match(bodyText(), /Sign in on the page that opened, then paste the code it shows here\./);
  assert.equal(byLabel('Copy link'), undefined);
  assert.doesNotMatch(bodyText(), /Open this link on any computer or phone/);
  assert.ok(byLabel('Continue') && byLabel('Close'));
});

test('one click (d): window.open returns null: the fallback anchor with the link', async () => {
  fakeWindow(null);
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  assert.equal(byLabel('Open the sign-in page').getAttribute('href'), LINK);
  assert.equal(byLabel('Open the sign-in page').getAttribute('target'), '_blank');
  assert.equal(byLabel('Open the sign-in page').getAttribute('rel'), 'noopener noreferrer');
  assert.equal(inputs().length, 1);
  assert.match(bodyText(), /Open the sign-in page, sign in, then paste the code it shows here\./);
});

test('one click (e): a failure before the link closes the tab that was never used', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: { state: 'failed', message: 'Claude could not start.' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /Claude could not start\./.test(bodyText())));
  assert.equal(w.tab.closed, true);
  assert.equal(w.tab.location.href, 'about:blank');
});

test('one click (e2): Close before the link closes the tab; after it was pointed the tab stays', async () => {
  const w = fakeWindow();
  resetHub({ startGate: new Promise(() => {}) });
  CS.openPanel({ pollMs: 5 });
  await sleep(10);
  byLabel('Close').click();
  assert.equal(w.tab.closed, true);
  CS._reset();
  const w2 = fakeWindow();
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => inputs().length === 1));
  byLabel('Close').click();
  assert.equal(w2.tab.closed, false, 'the sign-in page stays open');
});

test('one click: openPanel({ tab }) uses the tab it is given and opens none; openTab is exported', async () => {
  const w = fakeWindow();
  const mine = fakeTab();
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5, tab: mine });
  assert.ok(await until(() => inputs().length === 1));
  assert.equal(w.opened.length, 0);
  assert.equal(mine.location.href, LINK);
  assert.equal(typeof CS.openTab, 'function');
  assert.equal(CS.openTab(), w.tab);
  assert.equal(w.tab.opener, null);
});

// ---- fresh one-click start, the anchor for a closed tab, and the always-there code way ----
function fakeTabs() {
  const w = { opened: [], tabs: [] };
  w.open = (u, t) => { const tab = fakeTab(); w.tabs.push(tab); w.opened.push({ u, t, at: calls.length }); return tab; };
  global.window = w;
  return w;
}

test('Start again after a failure is a fresh one-click start: a NEW tab opens inside the click and gets the new attempt\'s link', async () => {
  const w = fakeTabs();
  resetHub({ startAttempt: { state: 'failed', message: 'Claude could not start.' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Start again')));
  assert.equal(w.opened.length, 1);
  assert.equal(w.tabs[0].closed, true, 'the never-used tab was closed');
  hub.startAttempt = { ...REMOTE, id: 'att-2' };
  const before = calls.length;
  byLabel('Start again').click();
  assert.equal(w.opened.length, 2, 'window.open ran inside the click');
  assert.equal(w.opened[1].at, before, 'before the new start request');
  assert.ok(await until(() => inputs().length === 1));
  assert.equal(w.tabs[1].location.href, LINK, 'the new tab was pointed at the new link');
  assert.equal(byLabel('Open the sign-in page'), undefined);
});

test('remote attempt with a printed claude.ai/oauth/authorize link: the tab is pointed at it', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: { ...REMOTE, link: 'https://claude.ai/oauth/authorize?x=1' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => inputs().length === 1));
  assert.equal(w.tab.location.href, 'https://claude.ai/oauth/authorize?x=1');
  assert.equal(byLabel('Open the sign-in page'), undefined);
});

test('a pointed tab that the person closed: the fallback anchor shows', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => inputs().length === 1));
  assert.equal(w.tab.location.href, LINK);
  assert.equal(byLabel('Open the sign-in page'), undefined);
  w.tab.closed = true;
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  assert.equal(byLabel('Open the sign-in page').getAttribute('href'), LINK);
});

test('the panel never points the tab at a link that is not Claude\'s own page and shows no anchor for it', async () => {
  for (const bad of [
    'http://claude.com/cai/oauth/authorize?x=1', 'https://claude.com.evil.example/cai/oauth/authorize?x=1', 'https://example.com/cai/oauth/authorize',
    'https://user:pw@claude.com/cai/oauth/authorize', 'https://claude.com:444/cai/oauth/authorize', 'https://claude.com/other', 'javascript:alert(1)',
  ]) {
    CS._reset();
    const w = fakeWindow();
    resetHub({ startAttempt: { ...REMOTE, link: bad } });
    CS.openPanel({ pollMs: 5 });
    assert.ok(await until(() => /link didn't look right/.test(bodyText())), bad);
    assert.equal(w.tab.location.href, 'about:blank', bad);
    assert.equal(all().filter((n) => n.getAttribute('href')).length, 0, bad);
  }
  // a refused manual link in local mode is not offered either: the code way goes through a new attempt instead
  CS._reset();
  fakeWindow();
  resetHub({ startAttempt: { ...LOCAL, manualLink: 'https://claude.com.evil.example/cai/oauth/authorize' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Use a code instead')));
  byLabel('Use a code instead').click();
  assert.equal(all().filter((n) => n.getAttribute('href') && /evil/.test(n.getAttribute('href'))).length, 0);
});

test('local: "Use a code instead" with a valid manual link reveals the code page anchor and one code box (no new attempt)', async () => {
  fakeWindow();
  resetHub({ startAttempt: LOCAL });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Use a code instead')));
  const n = calls.length;
  byLabel('Use a code instead').click();
  assert.equal(inputs().length, 1);
  assert.equal(byLabel('Open the code page').getAttribute('href'), LOCAL.manualLink);
  assert.equal(calls.length, n, 'no request');
});

test('local: with no manual link "Use a code instead" is still there: it cancels, waits for the 200, then starts with { useCode: true } in a new tab opened inside the click', async () => {
  const w = fakeTabs();
  const noManual = { ...LOCAL }; delete noManual.manualLink;
  resetHub({ startAttempt: noManual });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Use a code instead')));
  assert.equal(w.tabs[0].location.href, noManual.link);
  hub.startAttempt = { ...REMOTE, id: 'att-2' };
  const n = calls.length;
  byLabel('Use a code instead').click();
  assert.equal(w.opened.length, 2, 'the new tab opened inside the click');
  assert.equal(w.opened[1].at, n, 'before any request');
  assert.ok(await until(() => inputs().length === 1));
  const sent = calls.slice(n).filter((c) => c.method === 'POST');
  assert.equal(sent[0].url, '/api/claude-signin/cancel');
  assert.deepEqual(sent[0].body, { id: 'att-1' });
  assert.equal(sent[1].url, '/api/claude-signin/start');
  assert.deepEqual(sent[1].body, { useCode: true });
  assert.equal(w.tabs[1].location.href, LINK);
});

test('reopen line (1): local attempt with an opened tab shows "Didn\'t open?" plus a plain link-style reopen anchor, not a button', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: LOCAL });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /It finishes here by itself\./.test(bodyText())));
  assert.equal(w.tab.location.href, LOCAL.link, 'the tab was pointed');
  assert.match(bodyText(), /Didn't open\? /);
  const a = byLabel("Open Claude's sign-in page");
  assert.ok(a, 'the reopen anchor');
  assert.equal(a.tagName, 'A');
  assert.equal(a.getAttribute('href'), LOCAL.link);
  assert.equal(a.getAttribute('target'), '_blank');
  assert.equal(a.getAttribute('rel'), 'noopener noreferrer');
  assert.ok(a.className.includes('cs-link'), 'the anchor has the link class');
  assert.ok(!a.className.includes('cs-btn-main'), 'no primary button class');
  assert.ok(!a.className.includes('cs-btn'), 'no button class at all: it is not a button-looking anchor');
  assert.equal(byLabel('Open the sign-in page'), undefined, 'no fallback anchor: no duplicate');
  assert.equal(inputs().length, 0, 'no code box');
});

test('reopen line (2): remote attempt with an opened tab shows the reopen line and still exactly one code input', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => inputs().length === 1));
  assert.equal(w.tab.location.href, LINK, 'the tab was pointed');
  assert.match(bodyText(), /Didn't open\? /);
  const a = byLabel("Open Claude's sign-in page");
  assert.ok(a, 'the reopen anchor');
  assert.equal(a.getAttribute('href'), LINK);
  assert.equal(a.getAttribute('target'), '_blank');
  assert.equal(a.getAttribute('rel'), 'noopener noreferrer');
  assert.ok(a.className.includes('cs-link'), 'the anchor has the link class');
  assert.ok(!a.className.includes('cs-btn-main'), 'no primary button class');
  assert.ok(!a.className.includes('cs-btn'), 'no button class at all');
  assert.equal(byLabel('Open the sign-in page'), undefined, 'no fallback anchor: no duplicate');
  assert.equal(inputs().length, 1, 'exactly one code input');
});

test('code version: "Open the code page" is the outlined button; Continue is disabled and secondary while empty and becomes enabled and primary on input', async () => {
  fakeWindow();
  resetHub({ startAttempt: LOCAL });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Use a code instead')));
  byLabel('Use a code instead').click();
  assert.ok(await until(() => inputs().length === 1));
  const open = byLabel('Open the code page');
  assert.ok(open, 'the code page anchor');
  assert.ok(open.className.includes('cs-btn-secondary'), 'outlined (secondary) button');
  assert.ok(!open.className.includes('cs-btn-main'), 'not the bright primary button');
  const cont = byLabel('Continue');
  assert.equal(cont.disabled, true, 'disabled while the box is empty');
  assert.ok(cont.className.includes('cs-btn-secondary'), 'secondary while the box is empty');
  assert.ok(!cont.className.includes('cs-btn-main'));
  const inp = inputs()[0];
  inp.value = 'ABC#123';
  inp.dispatch('input');
  assert.equal(cont.disabled, false, 'enabled after the input event');
  assert.ok(cont.className.includes('cs-btn-main'), 'primary after the input event');
  assert.ok(!cont.className.includes('cs-btn-secondary'));
  inp.value = '   ';
  inp.dispatch('input');
  assert.equal(cont.disabled, true, 'back to disabled for whitespace only');
  assert.ok(cont.className.includes('cs-btn-secondary'));
});

test('the CSS gives .cs-code-label a 12 px gap above it and .cs-link the plain link look', () => {
  const src = read('lib/ui-claude-signin.js');
  const i = src.indexOf('.cs-code-label{');
  assert.ok(i >= 0, 'the .cs-code-label rule');
  const rule = src.slice(i, src.indexOf('}', i) + 1);
  assert.ok(rule.includes('margin-top:12px'), 'margin-top:12px');
  const j = src.indexOf('.cs-link{');
  assert.ok(j >= 0, 'the .cs-link rule');
  const link = src.slice(j, src.indexOf('}', j) + 1);
  assert.ok(link.includes('color:inherit'), 'color:inherit');
  assert.ok(link.includes('text-decoration:underline'), 'underlined');
  assert.ok(link.includes('background:none'), 'no background');
  assert.ok(link.includes('border:0'), 'no border');
  assert.ok(link.includes('padding:0'), 'no padding');
  assert.ok(link.includes('font:inherit'), 'inherited font');
  assert.ok(link.includes('min-height:auto'), 'no tap height');
});

test('reopen line (3): window.open returns null -> no "Didn\'t open?" line, only the existing fallback anchor', async () => {
  fakeWindow(null);
  resetHub({ startAttempt: REMOTE });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Open the sign-in page')));
  assert.equal(byLabel('Open the sign-in page').getAttribute('href'), LINK);
  assert.doesNotMatch(bodyText(), /Didn't open\? /);
  assert.equal(byLabel("Open Claude's sign-in page"), undefined, 'no reopen anchor');
  assert.equal(inputs().length, 1);
});

test('reopen line (4): an attempt whose link fails okLink shows no reopen anchor', async () => {
  const w = fakeWindow();
  resetHub({ startAttempt: { ...REMOTE, link: 'https://claude.com/other' } });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => /link didn't look right/.test(bodyText())));
  assert.doesNotMatch(bodyText(), /Didn't open\? /);
  assert.equal(byLabel("Open Claude's sign-in page"), undefined, 'no reopen anchor');
  assert.equal(all().filter((n) => n.getAttribute('href')).length, 0, 'no anchor at all');
});

test('local: the code request waits for the cancel to answer 200 before it starts', async () => {
  fakeWindow();
  const noManual = { ...LOCAL }; delete noManual.manualLink;
  resetHub({ startAttempt: noManual });
  CS.openPanel({ pollMs: 5 });
  assert.ok(await until(() => byLabel('Use a code instead')));
  const realFetch = global.fetch;
  let release;
  const gate = new Promise((r) => { release = r; });
  global.fetch = async (url, init) => { if (String(url).endsWith('/cancel')) await gate; return realFetch(url, init); };
  try {
    hub.startAttempt = { ...REMOTE, id: 'att-2' };
    byLabel('Use a code instead').click();
    await sleep(40);
    assert.ok(!calls.some((c) => c.url.endsWith('/start') && c.method === 'POST' && c.body && c.body.useCode), 'no start yet');
    release();
    assert.ok(await until(() => calls.some((c) => c.url.endsWith('/start') && c.body && c.body.useCode === true)));
  } finally { global.fetch = realFetch; }
});
