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
  assert.ok(line.includes('<li>Copy the key there, come back and paste it in this box.</li><li>Press Test, then Save at the bottom.</li><li>Then, in each Claude agent\'s chat, open the model list beside its name and choose a Claude model marked API $.</li>'));
});

test('a member is not told to do what only an admin can', async () => {
  const fs = require('node:fs'); const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-plan-fix.js'), 'utf8');
  assert.ok(src.includes("card.appendChild(el('p', 'pf-text', admin ? w.text : w.memberText));"));
  const w = P.cardWords({ key: 'seven_day', resetsAt: null }, 0);
  assert.strictEqual(w.memberText, 'Claude agents on this plan cannot answer until it resets.');
  assert.ok(!/sign in|API key/.test(w.memberText));
});
