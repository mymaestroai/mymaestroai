'use strict';
// lib/ui-plan-fix.js against a small fake DOM and a fake fetch (no browser, no server). Offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'lib', 'ui-plan-fix.js');
const P = require('../lib/ui-plan-fix.js');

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
  insertBefore(c, ref) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(c); else this.children.splice(i, 0, c); return c; }
  focus() { this.ownerDocument.focused = this; }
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

const RESET = '2026-12-02T20:00:00';
const USED = { ok: true, weekly: [{ key: 'seven_day', label: 'All models', utilization: 100, resetsAt: RESET, rejected: true, extraUsage: false }] };
const FINE = { ok: true, weekly: [{ key: 'seven_day', label: 'All models', utilization: 40, resetsAt: RESET, rejected: false, extraUsage: false }] };
const SO = '/api/claude-signin/signout';

function setup(usage, acct, posts = {}) {
  const calls = [];
  const fetch = async (url, o) => {
    const method = (o && o.method) || 'GET';
    calls.push({ method, url, o });
    if (method === 'GET') {
      if (url === '/api/plan-usage') return { ok: true, status: 200, json: async () => usage };
      if (url === '/api/claude-signin') return { ok: true, status: 200, json: async () => acct };
      return { ok: false, status: 404, json: async () => ({}) };
    }
    const r = posts[url] || { status: 200, body: { ok: true } };
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  const doc = makeDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const n = { signIn: 0, key: 0, close: 0 };
  const m = P.mount(host, {
    doc, fetch, now: () => Date.parse('2026-12-01T12:00:00'),
    openSignIn: () => { n.signIn++; }, openKey: () => { n.key++; }, onClose: () => { n.close++; },
  });
  return { calls, host, doc, n, m };
}
const btns = (host) => host.querySelectorAll('button').map((b) => b.textContent);
const btn = (host, label) => host.querySelectorAll('button').find((b) => b.textContent === label);
const posted = (calls) => calls.filter((c) => c.method === 'POST');
const ADMIN = { canSignIn: true };
const MEMBER = { canSignIn: false };
const WHEN = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun),? 8:00 PM$/;
const when = P.whenWords(RESET);

test('usedUp picks rejected or utilization >= 100', () => {
  assert.strictEqual(P.usedUp({ weekly: [{ key: 'a', utilization: 50 }, { key: 'b', rejected: true, utilization: 10 }] }).key, 'b');
  assert.strictEqual(P.usedUp({ weekly: [{ key: 'a', utilization: 100 }] }).key, 'a');
  assert.strictEqual(P.usedUp({ weekly: [{ key: 'a', utilization: 120 }] }).key, 'a');
});

test('usedUp skips windows paid by extra usage', () => {
  assert.strictEqual(P.usedUp({ weekly: [{ key: 'a', utilization: 100, extraUsage: true }] }), null);
  assert.strictEqual(P.usedUp({ weekly: [{ key: 'a', rejected: true, extraUsage: true }, { key: 'b', utilization: 100 }] }).key, 'b');
});

test('usedUp prefers seven_day and returns null otherwise', () => {
  const snap = { weekly: [{ key: 'seven_day_opus', utilization: 100 }, { key: 'seven_day', rejected: true }] };
  assert.strictEqual(P.usedUp(snap).key, 'seven_day');
  assert.strictEqual(P.usedUp({ weekly: [{ key: 'seven_day', utilization: 99 }] }), null);
  assert.strictEqual(P.usedUp({ weekly: [] }), null);
  assert.strictEqual(P.usedUp(null), null);
  assert.strictEqual(P.usedUp({}), null);
});

test('whenWords reads like Wed 8:00 PM and is empty when unknown', () => {
  assert.match(when, WHEN);
  assert.strictEqual(P.whenWords(null), '');
  assert.strictEqual(P.whenWords('nonsense'), '');
});

test('cardWords with a reset time', () => {
  const w = P.cardWords({ key: 'seven_day', label: 'All models', resetsAt: RESET }, 0);
  assert.strictEqual(w.title, 'Your Claude plan is used up');
  assert.strictEqual(w.text, 'Claude agents on this plan cannot answer until it resets, on ' + when
    + '. You can sign in with a different Claude account, use an Anthropic API key instead (billed per use), or wait.');
  assert.strictEqual(w.waitLabel, 'Wait until ' + when);
  const o = P.cardWords({ key: 'seven_day_opus', label: 'Opus', resetsAt: RESET }, 0);
  assert.strictEqual(o.title, 'Your Claude plan is used up for Opus');
});

test('cardWords without a reset time', () => {
  const w = P.cardWords({ key: 'seven_day' }, 0);
  assert.strictEqual(w.title, 'Your Claude plan is used up');
  assert.strictEqual(w.text, 'Claude agents on this plan cannot answer until it resets. You can sign in with a different Claude account, use an Anthropic API key instead (billed per use), or wait.');
  assert.strictEqual(w.waitLabel, 'Wait');
});

test('mount draws nothing when the plan is not used up', async () => {
  const t = setup(FINE, ADMIN);
  await t.m.ready; await flush();
  assert.strictEqual(t.host.children.length, 0);
  assert.ok(t.doc.querySelector('#pf-style'));
});

test('mount draws nothing when the GET is not ok', async () => {
  const t = setup({ ok: false }, ADMIN);
  await t.m.ready; await flush();
  assert.strictEqual(t.host.children.length, 0);
});

test('an admin sees the card with the three buttons in order', async () => {
  const t = setup(USED, ADMIN);
  await t.m.ready; await flush();
  const card = t.host.querySelector('.pf-card');
  assert.ok(card);
  assert.strictEqual(card.getAttribute('role'), 'region');
  assert.strictEqual(card.getAttribute('aria-label'), 'Your Claude plan is used up');
  assert.strictEqual(t.host.querySelector('.pf-title').tagName, 'H3');
  assert.strictEqual(t.host.querySelector('.pf-title').textContent, 'Your Claude plan is used up');
  assert.strictEqual(t.host.querySelector('.pf-text').textContent, P.cardWords(USED.weekly[0]).text);
  assert.deepStrictEqual(btns(t.host), ['Sign in with a different Claude account', 'Use an API key instead', 'Wait until ' + when]);
  assert.ok(t.host.querySelectorAll('button').every((b) => b.classList.contains('pf-btn') && b.getAttribute('type') === 'button'));
  assert.ok(t.calls.every((c) => c.o.credentials === 'include'));
});

test('a member sees only the wait button and the ask line', async () => {
  const t = setup(USED, MEMBER);
  await t.m.ready; await flush();
  assert.deepStrictEqual(btns(t.host), ['Wait until ' + when]);
  assert.ok(t.host.textContent.includes('Ask the person who runs your Maestro to sign in with a different account or add an API key.'));
  assert.ok(t.host.querySelector('.pf-title'));
  assert.ok(t.host.querySelector('.pf-text'));
});

test('the sign-in button opens the confirm; Keep this account closes it with no POST', async () => {
  const t = setup(USED, ADMIN);
  await t.m.ready; await flush();
  await btn(t.host, 'Sign in with a different Claude account').click();
  const box = t.host.querySelector('.pf-confirm');
  assert.ok(box);
  assert.strictEqual(box.querySelector('p').textContent,
    'This only helps if you have another Claude account with its own paid plan. Signing out stops every Claude agent on this computer until you sign in again. The current sign-in is kept as a copy on this computer.');
  assert.deepStrictEqual(box.querySelectorAll('button').map((b) => b.textContent), ['Keep this account', 'Sign out and use another account']);
  await btn(t.host, 'Keep this account').click();
  assert.strictEqual(t.host.querySelector('.pf-confirm'), null);
  assert.strictEqual(posted(t.calls).length, 0);
  assert.strictEqual(t.n.signIn, 0);
});

test('confirming POSTs signout once then calls openSignIn once', async () => {
  const t = setup(USED, ADMIN);
  await t.m.ready; await flush();
  await btn(t.host, 'Sign in with a different Claude account').click();
  await btn(t.host, 'Sign out and use another account').click();
  await flush();
  const p = posted(t.calls);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].url, SO);
  assert.strictEqual(p[0].o.credentials, 'include');
  assert.strictEqual(p[0].o.headers['Content-Type'], 'application/json');
  assert.strictEqual(p[0].o.body, '{}');
  assert.strictEqual(t.n.signIn, 1);
});

test('while signing out both buttons are disabled and a status line shows', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = [];
  const fetch = async (url, o) => {
    const method = (o && o.method) || 'GET';
    calls.push({ method, url });
    if (method === 'POST') { await gate; return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    return { ok: true, status: 200, json: async () => (url === '/api/plan-usage' ? USED : ADMIN) };
  };
  const doc = makeDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  let opened = 0;
  const m = P.mount(host, { doc, fetch, openSignIn: () => { opened++; }, openKey() {} });
  await m.ready; await flush();
  await btn(host, 'Sign in with a different Claude account').click();
  const go = btn(host, 'Sign out and use another account').click();
  await flush();
  const msg = host.querySelector('.pf-msg');
  assert.strictEqual(msg.textContent, 'Signing out…');
  assert.strictEqual(msg.getAttribute('role'), 'status');
  assert.ok(btn(host, 'Keep this account').disabled);
  assert.ok(btn(host, 'Sign out and use another account').disabled);
  release();
  await go; await flush();
  assert.strictEqual(opened, 1);
});

test('a failed POST shows the error and keeps the buttons', async () => {
  const t = setup(USED, ADMIN, { [SO]: { status: 500, body: {} } });
  await t.m.ready; await flush();
  await btn(t.host, 'Sign in with a different Claude account').click();
  await btn(t.host, 'Sign out and use another account').click();
  await flush();
  const e = t.host.querySelector('.pf-err');
  assert.strictEqual(e.textContent, 'Signing out did not work. Try again.');
  assert.ok(btn(t.host, 'Keep this account') && !btn(t.host, 'Keep this account').disabled);
  assert.ok(btn(t.host, 'Sign out and use another account') && !btn(t.host, 'Sign out and use another account').disabled);
  assert.strictEqual(t.n.signIn, 0);
});

test('a 403 shows the server error text', async () => {
  const t = setup(USED, ADMIN, { [SO]: { status: 403, body: { error: 'Only an admin can do this.' } } });
  await t.m.ready; await flush();
  await btn(t.host, 'Sign in with a different Claude account').click();
  await btn(t.host, 'Sign out and use another account').click();
  await flush();
  assert.strictEqual(t.host.querySelector('.pf-err').textContent, 'Only an admin can do this.');
  assert.strictEqual(t.n.signIn, 0);
});

test('Use an API key instead calls openKey', async () => {
  const t = setup(USED, ADMIN);
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  assert.strictEqual(t.n.key, 1);
  assert.strictEqual(posted(t.calls).length, 0);
});

test('the wait button empties the host and calls onClose', async () => {
  const t = setup(USED, ADMIN);
  await t.m.ready; await flush();
  await btn(t.host, 'Wait until ' + when).click();
  assert.strictEqual(t.host.children.length, 0);
  assert.strictEqual(t.n.close, 1);
});

test('refresh redraws or clears', async () => {
  const usage = { v: FINE };
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url === '/api/plan-usage' ? usage.v : ADMIN) });
  const doc = makeDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const m = P.mount(host, { doc, fetch });
  await m.ready; await flush();
  assert.strictEqual(host.children.length, 0);
  usage.v = USED;
  await m.refresh();
  assert.ok(host.querySelector('.pf-card'));
  usage.v = FINE;
  await m.refresh();
  assert.strictEqual(host.children.length, 0);
});

test('the source never uses innerHTML', () => {
  assert.ok(!/innerHTML/.test(fs.readFileSync(SRC, 'utf8')));
});

test('push path: the phone keeps its marker through the service-worker reload; the desktop with no chat open goes to Settings at Subscriptions', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const mob = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
  const door = mob.slice(mob.indexOf('function settingsDoorPhone()'), mob.indexOf('function settingsSheetFailed()'));
  assert.ok(door.includes('planFixAtLoad = false'));
  assert.ok(!/removeItem\(PLAN_FIX_KEY\)/.test(door), 'the marker must survive the one reload');
  assert.ok(/Date\.now\(\) - at < 60000/.test(mob), 'the marker lapses a minute after the tap');
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const line = app.split('\n').find((l) => l.includes("get('planfix') === '1'"));
  assert.ok(line && line.includes("document.getElementById(`messages-${id}`)") && line.includes("'#settings-for=OPT-0358'"));
});

test('app.js and mobile.js still parse (the push-path lines are one-liners)', () => {
  const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
  for (const f of ['app.js', 'mobile.js']) assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f }), f);
});

test('phone: the card and account buttons get a button look past the page-wide button reset', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'), 'utf8');
  assert.match(html, /\.pf-btn, \.ca-btn \{[^}]*border: 1px solid var\(--border-strong\)/);
});

test('desktop and Simple: the card and account buttons use the product button look', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /button\.pf-btn, button\.ca-btn \{ min-height: 36px;[^}]*background: var\(--bg-input\)/);
});

test('the Anthropic key row says how to get a key, in four numbered steps', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const line = app.split('\n').find((l) => l.includes('st-key-steps-anthropic'));
  assert.ok(line && line.includes("if (p.id === 'anthropic')"));
  assert.ok(line.includes('href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener noreferrer">Get a key</a>'));
  assert.ok(line.includes('<li>Copy the key there, come back and paste it in this box.</li><li>Press Test, then Save at the bottom.</li><li>Then go back to the plan card and press Use an API key instead: it asks once, then Claude agents keep working on the key until the plan resets.</li>'));
});

test('a member is not told to do what only an admin can', async () => {
  const fs = require('node:fs'); const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-plan-fix.js'), 'utf8');
  assert.ok(src.includes("card.appendChild(el('p', 'pf-text', admin ? w.text : w.memberText));"));
  const w = P.cardWords({ key: 'seven_day', resetsAt: null }, 0);
  assert.strictEqual(w.memberText, 'Claude agents on this plan cannot answer until it resets.');
  assert.ok(!/sign in|API key/.test(w.memberText));
});

// ---- the API key in place: B (confirm with the account check), C (on), D (Subscriptions line), onShown ----
const VIA = '/api/plan-usage/via-key';
const USED_KEY = { ...USED, keySaved: true, viaKey: false };
const USED_ON = { ...USED, keySaved: true, viaKey: true };
const FINE_ON = { ...FINE, keySaved: true, viaKey: true };
const KEY_Q = 'Keep Claude agents working on your API key until ' + when + '? Each reply is billed to the key at Anthropic\'s prices.';   // the limit sentence is its own line now (Easel)
const STOP_Q = 'Stop using the API key? Claude agents stop answering until the plan resets or you sign in with a different Claude account.';

function setupKey(usage, acct, opts = {}) {
  const calls = [];
  let cur = usage;
  const hold = { gate: null };
  const fetch = async (url, o) => {
    const method = (o && o.method) || 'GET';
    calls.push({ method, url, o });
    if (method === 'GET') {
      if (url === '/api/plan-usage') return { ok: true, status: 200, json: async () => cur };
      if (url === '/api/claude-signin') return { ok: true, status: 200, json: async () => acct };
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (hold.gate) await hold.gate;
    const r = (opts.posts && opts.posts[url]) || { status: 200, body: { ok: true } };
    if (r.status === 200 && url === VIA && opts.after) cur = opts.after(JSON.parse(o.body));
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  const doc = makeDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const n = { signIn: 0, key: 0, close: 0 };
  const shown = [];
  const m = P.mount(host, {
    doc, fetch, now: () => Date.parse('2026-12-01T12:00:00'), totp: opts.totp === true,
    openSignIn: () => { n.signIn++; }, openKey: () => { n.key++; }, onClose: () => { n.close++; },
    onShown: (v) => shown.push(v), subscriptions: opts.subscriptions === true,
  });
  return { calls, host, doc, n, m, shown, hold };
}
const texts = (host) => host.querySelectorAll('p').map((p) => p.textContent);
const withValue = (host, label, v) => { const f = host.querySelectorAll('label').find((l) => l.textContent.startsWith(label)); f.querySelector('input').value = v; };

test('B: key not saved keeps the old behaviour: openKey, no confirm', async () => {
  const t = setupKey({ ...USED, keySaved: false, viaKey: false }, ADMIN);
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  assert.strictEqual(t.n.key, 1);
  assert.ok(!t.host.querySelector('.pf-confirm'));
});

test('B: key saved opens the confirm in place: words, check, Cancel first', async () => {
  const t = setupKey(USED_KEY, ADMIN);
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  assert.strictEqual(t.n.key, 0);
  const box = t.host.querySelector('.pf-confirm');
  assert.ok(box);
  assert.strictEqual(box.querySelector('p').textContent, KEY_Q);
  assert.ok(box.querySelector('.su-check'));
  assert.ok(box.querySelectorAll('label').some((l) => l.textContent.startsWith('Password')));
  assert.deepStrictEqual(box.querySelectorAll('button').map((b) => b.textContent), ['Set a limit', 'Cancel', 'Keep them working on the key']);   // no monthly limit set: the true sentence and a way to set one (Easel)
  await btn(box, 'Cancel').click();
  assert.ok(!t.host.querySelector('.pf-confirm'));
  assert.strictEqual(posted(t.calls).length, 0);
});

test('B: without a reset time the confirm says until the plan resets', async () => {
  const u = { ...USED_KEY, weekly: [{ ...USED.weekly[0], resetsAt: null }] };
  const t = setupKey(u, ADMIN);
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  assert.ok(t.host.querySelector('.pf-confirm').querySelector('p').textContent.startsWith('Keep Claude agents working on your API key until the plan resets? Each reply'));
});

test('B: the two-factor field is there when the account uses two-factor', async () => {
  const t = setupKey(USED_KEY, ADMIN, { totp: true });
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  assert.ok(t.host.querySelectorAll('label').some((l) => l.textContent.startsWith('Two-factor code')));
});

test('B: both buttons are disabled in flight; the POST carries on, password, code and nothing else; 200 draws state C', async () => {
  let release;
  const t = setupKey(USED_KEY, ADMIN, { totp: true, after: () => USED_ON });
  t.hold.gate = new Promise((r) => { release = r; });
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  withValue(t.host, 'Password', 'pw1'); withValue(t.host, 'Two-factor code', ' 123456 ');
  const go = btn(t.host, 'Keep them working on the key');
  const cancel = btn(t.host, 'Cancel');
  const p = go.click();
  await flush();
  assert.strictEqual(go.disabled, true);
  assert.strictEqual(cancel.disabled, true);
  await cancel.click();
  assert.ok(t.host.querySelector('.pf-confirm'), 'Cancel does nothing in flight');
  release(); await p; await flush();
  const posts = posted(t.calls);
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].url, VIA);
  assert.deepStrictEqual(JSON.parse(posts[0].o.body), { on: true, password: 'pw1', code: '123456' });
  assert.ok(texts(t.host).includes('Claude agents are working on your Anthropic API key until the plan resets, on ' + when + '. Each reply is billed to the key.'));
  assert.ok(btn(t.host, 'Stop using the API key'));
  assert.ok(!btn(t.host, 'Use an API key instead'));
});

test('B: 403 stepUp shows the hub sentence, empties the fields, changes no state', async () => {
  const t = setupKey(USED_KEY, ADMIN, { posts: { [VIA]: { status: 403, body: { error: 'That password is not right.', stepUp: true } } } });
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  withValue(t.host, 'Password', 'bad');
  await btn(t.host, 'Keep them working on the key').click(); await flush();
  assert.ok(texts(t.host).includes('That password is not right.'));
  const pw = t.host.querySelectorAll('input')[0];
  assert.strictEqual(pw.value, '');
  assert.strictEqual(t.doc.focused, pw);
  assert.strictEqual(t.n.key, 0);
  assert.ok(btn(t.host, 'Keep them working on the key') && btn(t.host, 'Keep them working on the key').disabled === false);
  assert.strictEqual(t.calls.filter((c) => c.method === 'GET' && c.url === '/api/plan-usage').length, 1);
});

test('B: 409 noKey opens the key settings', async () => {
  const t = setupKey(USED_KEY, ADMIN, { posts: { [VIA]: { status: 409, body: { noKey: true } } } });
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  await btn(t.host, 'Keep them working on the key').click(); await flush();
  assert.strictEqual(t.n.key, 1);
});

test('B: any other failure is one red line', async () => {
  const t = setupKey(USED_KEY, ADMIN, { posts: { [VIA]: { status: 500, body: {} } } });
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  await btn(t.host, 'Keep them working on the key').click(); await flush();
  const red = t.host.querySelectorAll('.pf-err');
  assert.strictEqual(red.length, 1);
  assert.strictEqual(red[0].textContent, 'That did not work. Try again.');
});

test('the key confirm and the sign-out confirm close each other', async () => {
  const t = setupKey(USED_KEY, ADMIN);
  await t.m.ready; await flush();
  await btn(t.host, 'Use an API key instead').click();
  await btn(t.host, 'Sign in with a different Claude account').click();
  assert.strictEqual(t.host.querySelectorAll('.pf-confirm').length, 1);
  assert.ok(btn(t.host, 'Keep this account'));
  await btn(t.host, 'Use an API key instead').click();
  assert.strictEqual(t.host.querySelectorAll('.pf-confirm').length, 1);
  assert.ok(btn(t.host, 'Cancel') && !btn(t.host, 'Keep this account'));
});

test('C: used up with the key on: words, one key button, Wait last, Stop confirm, POST {on:false}', async () => {
  const t = setupKey(USED_ON, ADMIN, { after: () => USED_KEY });
  await t.m.ready; await flush();
  assert.strictEqual(t.host.querySelector('.pf-title').textContent, 'Claude agents are working on your API key');
  assert.ok(texts(t.host).includes('Claude agents are working on your Anthropic API key until the plan resets, on ' + when + '. Each reply is billed to the key.'));
  assert.deepStrictEqual(btns(t.host), ['Sign in with a different Claude account', 'Stop using the API key', 'Close']);
  await btn(t.host, 'Stop using the API key').click();
  const box = t.host.querySelector('.pf-confirm');
  assert.strictEqual(box.querySelector('p').textContent, STOP_Q);
  assert.ok(!box.querySelector('.su-check'), 'no account check to stop');
  assert.deepStrictEqual(box.querySelectorAll('button').map((b) => b.textContent), ['Keep using the key', 'Stop using the key']);
  await btn(box, 'Keep using the key').click();
  assert.ok(!t.host.querySelector('.pf-confirm'));
  await btn(t.host, 'Stop using the API key').click();
  let release;
  t.hold.gate = new Promise((r) => { release = r; });
  const go = btn(t.host, 'Stop using the key');
  const p = go.click(); await flush();
  assert.ok(go.disabled && btn(t.host, 'Keep using the key').disabled);
  release(); await p; await flush();
  const posts = posted(t.calls);
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].o.body, '{"on":false}');
  assert.ok(btn(t.host, 'Use an API key instead'));
});

test('D: the line with the Stop button is drawn on a Subscriptions host only', async () => {
  const t = setupKey(FINE_ON, ADMIN, { subscriptions: true });
  await t.m.ready; await flush();
  assert.ok(texts(t.host).includes('While the Claude plan is used up, Claude agents keep working on your Anthropic API key.'));
  assert.deepStrictEqual(btns(t.host), ['Stop using the API key']);
  await btn(t.host, 'Stop using the API key').click();
  assert.strictEqual(t.host.querySelector('.pf-confirm').querySelector('p').textContent, STOP_Q);
  const other = setupKey(FINE_ON, ADMIN);
  await other.m.ready; await flush();
  assert.strictEqual(other.host.children.length, 0);
  const off = setupKey({ ...FINE, keySaved: true, viaKey: false }, ADMIN, { subscriptions: true });
  await off.m.ready; await flush();
  assert.strictEqual(off.host.children.length, 0);
});

test('a member never sees the key confirm, the key text or the key line', async () => {
  for (const u of [USED_KEY, USED_ON]) {
    const t = setupKey(u, MEMBER);
    await t.m.ready; await flush();
    assert.deepStrictEqual(btns(t.host), ['Wait until ' + when]);
    assert.ok(!/API key|Stop using/.test(texts(t.host).filter((x) => !x.startsWith('Ask the person')).join(' ')));
  }
  const t = setupKey(FINE_ON, MEMBER, { subscriptions: true });
  await t.m.ready; await flush();
  assert.strictEqual(t.host.children.length, 0);
});

test('onShown: true when a used-up card is on screen, false when not or after Wait', async () => {
  const a = setupKey(USED_KEY, ADMIN);
  await a.m.ready; await flush();
  assert.strictEqual(a.shown[a.shown.length - 1], true);
  await btn(a.host, 'Wait until ' + when).click();
  assert.strictEqual(a.shown[a.shown.length - 1], false);
  const b = setupKey(FINE, ADMIN);
  await b.m.ready; await flush();
  assert.deepStrictEqual(b.shown, [false]);
  const d = setupKey(FINE_ON, ADMIN, { subscriptions: true });
  await d.m.ready; await flush();
  assert.deepStrictEqual(d.shown, [false]);
  const c = setupKey(USED_ON, ADMIN);
  await c.m.ready; await flush();
  assert.strictEqual(c.shown[c.shown.length - 1], true);
});

// ---- design round (Easel) for the API-key option
test('the key question says the true spending limit: the limit and the spend, or that there is none', () => {
  assert.strictEqual(P.limitWords({ cap: 60, spent: 12 }), 'Your monthly limit of $60 still applies ($12 spent so far).');
  assert.strictEqual(P.limitWords({ cap: 60, spent: 12.5 }), 'Your monthly limit of $60 still applies ($12.50 spent so far).');
  assert.strictEqual(P.limitWords({ cap: null, spent: 3 }), 'You have no monthly spending limit, so nothing stops the spending but the reset.');
  assert.strictEqual(P.limitWords(null), 'You have no monthly spending limit, so nothing stops the spending but the reset.');
  assert.ok(!/still applies\.$/.test(P.WORDS.keyTail) && !P.WORDS.keyTail.includes('limit'));
});

test('while agents work on the key the card says so: its own title, a plain outline, Close instead of Wait', () => {
  const w = P.cardWords({ key: 'seven_day', resetsAt: null }, 0, true);
  assert.strictEqual(w.title, 'Claude agents are working on your API key');
  assert.strictEqual(w.waitLabel, 'Close');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-plan-fix.js'), 'utf8');
  assert.ok(src.includes("el('div', admin && viaKey ? 'pf-card pf-card-on' : 'pf-card')"));
  assert.ok(src.includes("if (typeof SU.ensureStyle === 'function') SU.ensureStyle(doc);"));
});

// ---- one click: the tab opens inside the click, before the sign-out request ----
function tabMount(post) {
  const order = [];
  const tab = { closed: false, close() { this.closed = true; } };
  const fetch = async (url, o) => {
    const method = (o && o.method) || 'GET';
    if (method === 'POST') { order.push('POST'); return { ok: post.ok, status: post.ok ? 200 : 500, json: async () => ({ ok: post.ok }) }; }
    return { ok: true, status: 200, json: async () => (url === '/api/plan-usage' ? USED : ADMIN) };
  };
  const doc = makeDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const got = [];
  const m = P.mount(host, { doc, fetch, openKey() {}, openTab: () => { order.push('openTab'); return tab; }, openSignIn: (o) => { order.push('openSignIn'); got.push(o); } });
  return { m, host, order, tab, got };
}
test('Sign out and use another account: the tab opens in the click before the POST and goes to the panel', async () => {
  const x = tabMount({ ok: true });
  await x.m.ready; await flush();
  await btn(x.host, 'Sign in with a different Claude account').click();
  await btn(x.host, 'Sign out and use another account').click();
  await flush();
  assert.deepStrictEqual(x.order, ['openTab', 'POST', 'openSignIn']);
  assert.strictEqual(x.got[0].tab, x.tab);
  assert.strictEqual(x.tab.closed, false);
});
test('Sign out and use another account: a failed sign-out closes the tab and opens no panel', async () => {
  const x = tabMount({ ok: false });
  await x.m.ready; await flush();
  await btn(x.host, 'Sign in with a different Claude account').click();
  await btn(x.host, 'Sign out and use another account').click();
  await flush();
  assert.deepStrictEqual(x.order, ['openTab', 'POST']);
  assert.strictEqual(x.tab.closed, true);
});

// ---- the model picker's current label while Claude agents run on the API key
test('keyLabel: "<model> · API key until <when>" only on the key, for a used-up family or the all-models window', () => {
  const later = '2026-12-04T20:00:00Z';
  const when = P.whenWords(later);
  const snap = (over, weekly) => ({ ok: true, viaKey: true, weekly: weekly || [{ key: 'seven_day', label: 'All models', family: null, utilization: 100, resetsAt: later }], ...over });
  assert.strictEqual(P.keyLabel('claude-sdk/claude-opus-5-5', snap()), `claude-opus-5-5 · API key until ${when}`);
  // a family's own window used up: that family only
  const fam = snap({}, [{ key: 'seven_day', family: null, utilization: 40, resetsAt: later }, { key: 'model:fable', family: 'fable', utilization: 100, resetsAt: later }]);
  assert.strictEqual(P.keyLabel('claude-sdk/claude-fable-5-2', fam), `claude-fable-5-2 · API key until ${when}`);
  assert.strictEqual(P.keyLabel('claude-sdk/claude-sonnet-5-5', fam), '');
  // not on the key, not used up, extra usage paying, not a Claude-client model, not ok, no reading: the usual label stays
  assert.strictEqual(P.keyLabel('claude-sdk/claude-opus-5-5', snap({ viaKey: false })), '');
  assert.strictEqual(P.keyLabel('claude-sdk/claude-opus-5-5', snap({}, [{ key: 'seven_day', family: null, utilization: 60, resetsAt: later }])), '');
  assert.strictEqual(P.keyLabel('claude-sdk/claude-opus-5-5', snap({}, [{ key: 'seven_day', family: null, utilization: 100, extraUsage: true }])), '');
  assert.strictEqual(P.keyLabel('anthropic/claude-opus-5-5', snap()), '');
  assert.strictEqual(P.keyLabel('openai/gpt-5.6', snap()), '');
  assert.strictEqual(P.keyLabel('claude-sdk/claude-opus-5-5', snap({ ok: false })), '');
  assert.strictEqual(P.keyLabel('claude-sdk/claude-opus-5-5', null), '');
  assert.strictEqual(P.keyLabel('claude-sdk/unknown-model', snap()), '');
  // a rejected window with no reset time: no "until"
  assert.strictEqual(P.keyLabel('claude-sdk/claude-haiku-5-5', snap({}, [{ key: 'seven_day', family: null, rejected: true }])), 'claude-haiku-5-5 · API key');
});

test('keyChipWords: "On your API key until <when>" only on the key, for a used-up claude-sdk family', () => {
  const later = '2026-12-04T20:00:00Z';
  const when = P.whenWords(later);
  const snap = (over, weekly) => ({ ok: true, viaKey: true, weekly: weekly || [{ key: 'seven_day', label: 'All models', family: null, utilization: 100, resetsAt: later }], ...over });
  assert.strictEqual(P.keyChipWords('claude-sdk/claude-opus-5-5', snap(), Date.now()), `On your API key until ${when}`);
  const fam = snap({}, [{ key: 'seven_day', family: null, utilization: 40, resetsAt: later }, { key: 'model:sonnet', family: 'sonnet', utilization: 100, resetsAt: later }]);
  assert.strictEqual(P.keyChipWords('claude-sdk/claude-sonnet-5-5', fam, Date.now()), `On your API key until ${when}`);
  assert.strictEqual(P.keyChipWords('claude-sdk/claude-opus-5-5', fam, Date.now()), null);
  assert.strictEqual(P.keyChipWords('claude-sdk/claude-opus-5-5', snap({ viaKey: false }), Date.now()), null);
  assert.strictEqual(P.keyChipWords('claude-sdk/claude-opus-5-5', snap({}, [{ key: 'seven_day', family: null, utilization: 60, resetsAt: later }]), Date.now()), null);
  assert.strictEqual(P.keyChipWords('openai/gpt-5.6', snap(), Date.now()), null);
  assert.strictEqual(P.keyChipWords('anthropic/claude-opus-5-5', snap(), Date.now()), null);
  assert.strictEqual(P.keyChipWords('claude-sdk/claude-opus-5-5', null, Date.now()), null);
});

test('page pins: both pages set the header chip with PlanFix.keyChipWords', () => {
  const root = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const mob = fs.readFileSync(path.join(root, 'mobile.js'), 'utf8');
  assert.ok(/function paintPlanBadges\(\) \{[\s\S]{0,6000}PlanFix\.keyChipWords\(chatModelOf\(chat\), planLast, Date\.now\(\)\)[^\n]*\n\s*if \(keyChip\) \{ el\.textContent = keyChip; el\.className = 'plan-badge'; \}/.test(app));
  assert.ok(/function paintPlan\(\) \{[\s\S]{0,6000}PlanFix\.keyChipWords\(model, d, Date\.now\(\)\)[^\n]*\n\s*if \(keyChip\) \{ el\.textContent = keyChip; el\.className = 'sub'; \}/.test(mob));
});

test('page pins: both pages label the picker with PlanFix.keyLabel and repaint it with the plan reading', () => {
  const root = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const mob = fs.readFileSync(path.join(root, 'mobile.js'), 'utf8');
  assert.ok(app.includes('PlanFix.keyLabel(model, planLast, Date.now())') && app.includes('function relabelModelPick(chatId) {') && app.includes("if (typeof relabelModelPick === 'function') relabelModelPick(chatId);"));
  assert.ok(mob.includes('PlanFix.keyLabel(model, planUsageLast, Date.now())') && mob.includes('mpKeyLabel(cur) || mpLabel(cur)'));
  assert.ok(/function paintPlanBadges\(\) \{[\s\S]{0,200}relabelModelPick\(id\)/.test(app));
  assert.ok(/function relabelModelPick\(chatId\) \{[\s\S]{0,600}keyPickLabel\(cm\)/.test(app));
  assert.ok(/function paintPlan\(\) \{[\s\S]{0,300}mpRelabelPick\(\)/.test(mob));
  assert.ok(/function mpRelabelPick\(\) \{[\s\S]{0,600}mpKeyLabel\(model\)/.test(mob) && mob.includes('    mpRelabelPick();   // on the API key'));
});
