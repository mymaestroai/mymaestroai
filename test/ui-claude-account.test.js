'use strict';
// lib/ui-claude-account.js against a small fake DOM and a fake fetch (no browser, no server). Offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'lib', 'ui-claude-account.js');
const A = require('../lib/ui-claude-account.js');

class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase(); this.ownerDocument = doc; this.attrs = {}; this.children = []; this.parentNode = null;
    this.listeners = {}; this._text = ''; this.disabled = false; this.type = '';
  }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = String(v); }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  get classList() {
    const el = this;
    return { contains: (c) => String(el.attrs.class || '').split(/\s+/).includes(c) };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = String(v); }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  async click() {
    if (this.disabled) return;
    for (const fn of [...(this.listeners.click || [])]) await fn({ type: 'click', target: this });
  }
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  querySelectorAll(sel) {
    const cls = sel.startsWith('.') ? sel.slice(1) : null;
    const id = sel.startsWith('#') ? sel.slice(1) : null;
    return [...this.walk()].filter((e) => (cls ? e.classList.contains(cls) : id ? e.id === id : e.tagName === sel.toUpperCase()));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
function makeDoc() {
  const doc = new El('#document', null);
  doc.ownerDocument = doc;
  doc.createElement = (t) => new El(t, doc);
  doc.body = new El('body', doc);
  doc.appendChild(doc.body);
  return doc;
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

// A fake server: state.body is the GET answer; posts[path] is a function or { status, body }.
function setup(initial, posts = {}) {
  const state = { body: initial };
  const calls = [];
  const gates = {};
  const fetch = async (url, o) => {
    const method = (o && o.method) || 'GET';
    calls.push({ method, url, o });
    if (method === 'GET') return { ok: true, status: 200, json: async () => state.body };
    if (gates[url]) await gates[url];
    const r = posts[url] ? (typeof posts[url] === 'function' ? posts[url](state) : posts[url]) : { status: 200, body: {} };
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  const doc = makeDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const opened = { n: 0 };
  const acct = A.mount(host, { doc, fetch, openSignIn: () => { opened.n++; } });
  return { state, calls, gates, host, doc, opened, acct };
}
const btns = (host) => host.querySelectorAll('button').map((b) => b.textContent);
const btn = (host, label) => host.querySelectorAll('button').find((b) => b.textContent === label);
const posted = (calls) => calls.filter((c) => c.method === 'POST');
const IN = { canSignIn: true, signedIn: true, tokenAside: false, settingsToken: false };
const OUT = { canSignIn: true, signedIn: null, tokenAside: false, settingsToken: false };
const SO = '/api/claude-signin/signout';
const signoutOk = (state) => { state.body = OUT; return { status: 200, body: { ok: true } }; };

test('a member (canSignIn false) sees nothing', async () => {
  const t = setup({ canSignIn: false, signedIn: true });
  await t.acct.ready; await flush();
  assert.strictEqual(t.host.children.length, 0);
  assert.strictEqual(t.host.textContent, '');
});

test('signed in: the line and the two buttons', async () => {
  const t = setup(IN);
  await t.acct.ready; await flush();
  assert.strictEqual(t.host.querySelector('.ca-state').textContent, 'Claude: signed in on this computer (account name not available).');
  assert.deepStrictEqual(btns(t.host), ['Sign out', 'Sign in with a different account']);
  assert.ok(t.host.querySelectorAll('button').every((b) => b.classList.contains('ca-btn') && b.getAttribute('type') === 'button'));
  assert.strictEqual(t.calls[0].o.credentials, 'include');
  assert.ok(t.doc.querySelector('#ca-style'));
});

for (const [name, account, want] of [
  ['email, plan and org', { email: 'owner@example.com', plan: 'Claude Max', org: 'Example Org' }, 'Claude: signed in on this computer as owner@example.com (Claude Max, Example Org).'],
  ['email only', { email: 'owner@example.com', plan: null, org: null }, 'Claude: signed in on this computer as owner@example.com.'],
  ['email and plan', { email: 'owner@example.com', plan: 'Claude Max', org: null }, 'Claude: signed in on this computer as owner@example.com (Claude Max).'],
  ['account null', null, 'Claude: signed in on this computer (account name not available).'],
]) {
  test('signed in line with ' + name, async () => {
    const t = setup({ ...IN, account });
    await t.acct.ready; await flush();
    assert.strictEqual(t.host.querySelector('.ca-state').textContent, want);
  });
}

test('signed out line is unchanged even when an account is sent', async () => {
  const t = setup({ ...OUT, account: { email: 'owner@example.com', plan: null, org: null } });
  await t.acct.ready; await flush();
  assert.strictEqual(t.host.querySelector('.ca-state').textContent, 'Claude: signed out on this computer. Claude agents do not answer until someone signs in.');
});

test('signed out: only Sign in, which opens the sign-in panel', async () => {
  const t = setup(OUT);
  await t.acct.ready; await flush();
  assert.strictEqual(t.host.querySelector('.ca-state').textContent,
    'Claude: signed out on this computer. Claude agents do not answer until someone signs in.');
  assert.deepStrictEqual(btns(t.host), ['Sign in']);
  await btn(t.host, 'Sign in').click();
  assert.strictEqual(t.opened.n, 1);
  assert.strictEqual(posted(t.calls).length, 0);
});

test('Sign out opens the confirm in place, Keep signed in first', async () => {
  const t = setup(IN);
  await t.acct.ready; await flush();
  await btn(t.host, 'Sign out').click();
  const box = t.host.querySelector('.ca-confirm');
  assert.ok(box);
  assert.strictEqual(box.querySelector('p').textContent,
    'Signing out stops every Claude agent on this computer until someone signs in again. The current sign-in is kept as a copy on this computer.');
  assert.deepStrictEqual(box.querySelectorAll('button').map((b) => b.textContent), ['Keep signed in', 'Sign out']);
});

test('Keep signed in closes the confirm without any POST', async () => {
  const t = setup(IN);
  await t.acct.ready; await flush();
  await btn(t.host, 'Sign out').click();
  await btn(t.host, 'Keep signed in').click();
  assert.strictEqual(t.host.querySelector('.ca-confirm'), null);
  assert.strictEqual(posted(t.calls).length, 0);
});

test('confirming posts signout once and redraws signed out', async () => {
  const t = setup(IN, { [SO]: signoutOk });
  await t.acct.ready; await flush();
  await btn(t.host, 'Sign out').click();
  await t.host.querySelector('.ca-confirm').querySelectorAll('button')[1].click();
  await flush();
  const p = posted(t.calls);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].url, SO);
  assert.strictEqual(p[0].o.credentials, 'include');
  assert.strictEqual(p[0].o.headers['Content-Type'], 'application/json');
  assert.strictEqual(p[0].o.body, '{}');
  assert.deepStrictEqual(btns(t.host), ['Sign in']);
  assert.match(t.host.querySelector('.ca-state').textContent, /signed out/);
  assert.strictEqual(t.host.querySelector('.ca-confirm'), null);
  assert.strictEqual(t.opened.n, 0);
});

test('Sign in with a different account: confirm posts then opens the sign-in once', async () => {
  const t = setup(IN, { [SO]: signoutOk });
  await t.acct.ready; await flush();
  await btn(t.host, 'Sign in with a different account').click();
  const box = t.host.querySelector('.ca-confirm');
  assert.deepStrictEqual(box.querySelectorAll('button').map((b) => b.textContent), ['Keep signed in', 'Sign out and sign in again']);
  await btn(t.host, 'Sign out and sign in again').click();
  await flush();
  assert.strictEqual(posted(t.calls).length, 1);
  assert.strictEqual(t.opened.n, 1);
});

test('a failed POST shows the error and keeps the confirm; a 409 too', async () => {
  const t = setup(IN, { [SO]: { status: 500, body: { error: 'The sign-in file is locked.' } } });
  await t.acct.ready; await flush();
  await btn(t.host, 'Sign out').click();
  await t.host.querySelector('.ca-confirm').querySelectorAll('button')[1].click();
  await flush();
  let m = t.host.querySelector('.ca-msg');
  assert.strictEqual(m.textContent, 'The sign-in file is locked.');
  assert.ok(m.classList.contains('ca-err'));
  assert.ok(t.host.querySelector('.ca-confirm'));
  assert.ok(t.host.querySelectorAll('button').every((b) => !b.disabled));
  assert.strictEqual(t.opened.n, 0);

  const u = setup(IN, { [SO]: { status: 409, body: { error: 'A sign-in is running.' } } });
  await u.acct.ready; await flush();
  await btn(u.host, 'Sign out').click();
  await u.host.querySelector('.ca-confirm').querySelectorAll('button')[1].click();
  await flush();
  assert.strictEqual(u.host.querySelector('.ca-msg').textContent, 'A sign-in is running.');
  assert.ok(u.host.querySelector('.ca-confirm'));

  const v = setup(IN, { [SO]: { status: 500, body: {} } });
  await v.acct.ready; await flush();
  await btn(v.host, 'Sign out').click();
  await v.host.querySelector('.ca-confirm').querySelectorAll('button')[1].click();
  await flush();
  assert.strictEqual(v.host.querySelector('.ca-msg').textContent, 'Signing out did not work. Try again.');
});

test('tokenAside + settingsToken shows the use-token button, which posts and redraws', async () => {
  const t = setup({ canSignIn: true, signedIn: null, tokenAside: true, settingsToken: true }, {
    '/api/claude-signin/use-token': (state) => { state.body = IN; return { status: 200, body: {} }; },
  });
  await t.acct.ready; await flush();
  assert.deepStrictEqual(btns(t.host), ['Sign in', 'Use the sign-in from the settings file again']);
  await btn(t.host, 'Use the sign-in from the settings file again').click();
  await flush();
  const p = posted(t.calls);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].url, '/api/claude-signin/use-token');
  assert.match(t.host.querySelector('.ca-state').textContent, /signed in/);
  // without both flags the button is absent
  const u = setup({ canSignIn: true, signedIn: null, tokenAside: true, settingsToken: false });
  await u.acct.ready; await flush();
  assert.deepStrictEqual(btns(u.host), ['Sign in']);
});

test('both buttons are disabled and a status line shows while the POST runs', async () => {
  const t = setup(IN, { [SO]: signoutOk });
  let release;
  t.gates[SO] = new Promise((r) => { release = r; });
  await t.acct.ready; await flush();
  await btn(t.host, 'Sign out').click();
  const go = t.host.querySelector('.ca-confirm').querySelectorAll('button')[1].click();
  await flush();
  const box = t.host.querySelector('.ca-confirm');
  assert.ok(box.querySelectorAll('button').every((b) => b.disabled));
  const m = t.host.querySelector('.ca-msg');
  assert.strictEqual(m.textContent, 'Signing out…');
  assert.strictEqual(m.getAttribute('role'), 'status');
  release();
  await go; await flush();
  assert.strictEqual(posted(t.calls).length, 1);
  assert.deepStrictEqual(btns(t.host), ['Sign in']);
});

test('refresh() reads again and redraws', async () => {
  const t = setup(IN);
  await t.acct.ready; await flush();
  t.state.body = OUT;
  await t.acct.refresh();
  assert.deepStrictEqual(btns(t.host), ['Sign in']);
});

test('the source never uses innerHTML and exports mount and WORDS', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(src));
  assert.strictEqual(typeof A.mount, 'function');
  assert.ok(A.WORDS && typeof A.WORDS === 'object');
});

test('the sign-in watch announces mm:claude-signed-in once when the line first reads signed in', async () => {
  const seen = [];
  global.window = { dispatchEvent: (e) => { seen.push(e.type); return true; } };
  try {
    const timers = [];
    const state = { body: OUT };
    const fetch = async () => ({ ok: true, status: 200, json: async () => state.body });
    const doc = makeDoc();
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const acct = A.mount(host, { doc, fetch, openSignIn: () => {}, setTimeout: (fn) => { timers.push(fn); return 0; } });
    await acct.ready; await flush();
    await btn(host, 'Sign in').click();
    assert.strictEqual(timers.length, 1);
    await timers.shift()();                     // still signed out: no event, the watch goes on
    assert.deepStrictEqual(seen, []);
    assert.strictEqual(timers.length, 1);
    state.body = IN;
    await timers.shift()();                     // first signed in
    assert.deepStrictEqual(seen, ['mm:claude-signed-in']);
    assert.strictEqual(timers.length, 0, 'the watch ended: no second event');
  } finally { delete global.window; }
});

test('the different-account button has the extra class ca-different and keeps ca-btn', async () => {
  const t = setup(IN);
  await t.acct.ready; await flush();
  const b = t.host.querySelectorAll('button').find((x) => x.textContent === 'Sign in with a different account');
  assert.ok(b.classList.contains('ca-different') && b.classList.contains('ca-btn'));
  assert.ok(!t.host.querySelectorAll('button').find((x) => x.textContent === 'Sign out').classList.contains('ca-different'));
});

// ---- one click: the tab opens inside the click, before the sign-out request ----
function tabSetup(posts) {
  const order = [];
  const tab = { closed: false, close() { this.closed = true; order.push('tab closed'); } };
  const t = setup(IN, Object.assign({}, posts));
  const calls = t.calls;
  const host = t.host;
  // rebuild with our own env so openTab and openSignIn record their order against the requests
  const doc = t.doc;
  const fetch2 = async (url, o) => { if (o && o.method === 'POST') order.push('POST'); return (async () => { const method = (o && o.method) || 'GET'; calls.push({ method, url, o }); if (method === 'GET') return { ok: true, status: 200, json: async () => t.state.body }; const r = (posts && posts[url]) ? (typeof posts[url] === 'function' ? posts[url](t.state) : posts[url]) : { status: 200, body: {} }; return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body }; })(); };
  const h2 = doc.createElement('div'); doc.body.appendChild(h2);
  const got = [];
  const acct = A.mount(h2, { doc, fetch: fetch2, openTab: () => { order.push('openTab'); return tab; }, openSignIn: (o) => { order.push('openSignIn'); got.push(o); } });
  return { t, h2, acct, order, tab, got };
}
test('Sign out and sign in again: the tab opens in the click before the POST and goes to the panel', async () => {
  const x = tabSetup({ [SO]: signoutOk });
  await x.acct.ready; await flush();
  await btn(x.h2, 'Sign in with a different account').click();
  await btn(x.h2, 'Sign out and sign in again').click();
  await flush();
  assert.deepStrictEqual(x.order.slice(0, 2), ['openTab', 'POST']);
  assert.ok(x.order.includes('openSignIn'));
  assert.strictEqual(x.got.length, 1);
  assert.strictEqual(x.got[0].tab, x.tab);
  assert.strictEqual(x.tab.closed, false);
});
test('Sign out and sign in again: when the sign-out fails the tab is closed and no panel opens', async () => {
  const x = tabSetup({ [SO]: { status: 500, body: { ok: false } } });
  await x.acct.ready; await flush();
  await btn(x.h2, 'Sign in with a different account').click();
  await btn(x.h2, 'Sign out and sign in again').click();
  await flush();
  assert.strictEqual(x.tab.closed, true);
  assert.ok(!x.order.includes('openSignIn'));
});
test('plain Sign out opens no tab', async () => {
  const x = tabSetup({ [SO]: signoutOk });
  await x.acct.ready; await flush();
  await btn(x.h2, 'Sign out').click();
  await btn(x.h2, 'Sign out').click().catch(() => {});
  await flush();
  assert.ok(!x.order.includes('openTab'));
});
