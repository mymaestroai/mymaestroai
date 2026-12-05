'use strict';
// Settings > Mail for agents (lib/ui-agent-mail.js) against a small fake DOM and a route table. Offline; reads no data/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const M = require('../lib/ui-agent-mail.js');

// ---- a fake DOM (as in test/ui-net-links.test.js) ----------------------------------------------------------------------
class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase(); this.ownerDocument = doc; this.attrs = {}; this.children = []; this.parentNode = null;
    this.listeners = {}; this._text = ''; this.style = {}; this.dataset = {}; this.value = ''; this.hidden = false; this.disabled = false;
  }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = String(v); }
  get classList() {
    const el = this;
    const list = () => String(el.attrs.class || '').split(/\s+/).filter(Boolean);
    return { contains: (c) => list().includes(c) };
  }
  get id() { return this.attrs.id || ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = String(v); }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  async click() { for (const fn of [...(this.listeners.click || [])]) await fn({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} }); }
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  querySelectorAll(sel) { return [...this.walk()].filter((e) => sel.split(',').some((s) => matchChain(e, s.trim(), this))); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
function matchOne(el, simple) {
  if (simple === '*') return true;
  const re = /([#.])([\w-]+)|\[([\w-]+)(?:="?([^"\]]*)"?)?\]|^([a-zA-Z][\w-]*)/g;
  let m; let any = false;
  while ((m = re.exec(simple))) {
    any = true;
    if (m[5]) { if (el.tagName !== m[5].toUpperCase()) return false; }
    else if (m[1] === '#') { if (el.id !== m[2]) return false; }
    else if (m[1] === '.') { if (!el.classList.contains(m[2])) return false; }
    else if (m[3]) { const v = el.getAttribute(m[3]); if (v === null || (m[4] !== undefined && v !== m[4])) return false; }
  }
  return any;
}
function matchChain(el, sel, scope) {
  const parts = sel.split(/\s+/);
  if (!matchOne(el, parts[parts.length - 1])) return false;
  let n = el.parentNode;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (n && n !== scope && !matchOne(n, parts[i])) n = n.parentNode;
    if (!n || n === scope) return false;
    n = n.parentNode;
  }
  return true;
}
function makeDoc() {
  const doc = new El('#document', null);
  doc.ownerDocument = doc;
  doc.createElement = (t) => new El(t, doc);
  doc.documentElement = new El('html', doc); doc.body = new El('body', doc);
  doc.appendChild(doc.documentElement); doc.documentElement.appendChild(doc.body);
  return doc;
}

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
function fakeFetch(routes, calls) {
  return async (url, o) => {
    const method = (o && o.method) || 'GET';
    const key = method + ' ' + String(url).split('?')[0];
    const body = o && o.body ? JSON.parse(o.body) : undefined;
    calls.push({ method, url: String(url), body });
    const r = routes[key];
    if (!r) return { ok: false, status: 404, json: async () => ({ error: 'none' }) };
    const x = typeof r === 'function' ? r(body) : r;
    return { ok: x.status >= 200 && x.status < 300, status: x.status, json: async () => x.body };
  };
}
function fakeTimers() {
  const q = [];
  return {
    setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; q.push(t); return t; },
    clearTimeout: (t) => { if (t) t.live = false; },
    pending: () => q.filter((t) => t.live),
    async tick() { const t = q.filter((x) => x.live).pop(); if (!t) return false; t.live = false; await t.fn(); await flush(); return true; },
  };
}
const all = (host, sel) => host.querySelectorAll(sel);
const btn = (host, text) => all(host, 'button').find((b) => b.textContent === text);
const press = async (host, text) => { const b = btn(host, text); assert.ok(b, 'button "' + text + '" is there: ' + all(host, 'button').map((x) => x.textContent).join(' | ')); await b.click(); await flush(); };
const inputBy = (host, label) => all(host, 'input').find((i) => i.getAttribute('aria-label') === label);
function setup(routes, over = {}) {
  const doc = makeDoc(); const host = doc.createElement('div'); doc.body.appendChild(host);
  const calls = []; const timers = fakeTimers(); const tabs = [];
  const open = () => { const t = { closed: false, location: { urls: [], replace(u) { this.urls.push(u); } }, close() { this.closed = true; } }; tabs.push(t); return t; };
  const env = { doc, fetch: fakeFetch(routes, calls), setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, open, copy: async () => {}, ...over };
  return { doc, host, calls, timers, tabs, env, mount: () => M.mount(host, env) };
}
const AGENTS = [{ name: 'scout', display: 'Scout' }, { name: 'guide', display: 'Guide' }, { name: 'nora', display: 'Nora' }];
const NOCLIENT = { 'GET /api/agent-mail': { status: 200, body: { client: { set: false }, mailboxes: [], agents: AGENTS } } };
const withClient = (mailboxes) => ({ client: { set: true, clientId: '123456789-abc123', addedAt: 1 }, mailboxes, agents: AGENTS });
const GOOD_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=s';
const CLIENT_POST = 'POST /api/agent-mail/client';

test('no client: the seven steps, the two boxes, the file button, a picture slot per step', async () => {
  const t = setup(NOCLIENT); await t.mount();
  const text = t.host.textContent;
  assert.ok(text.includes('Connect Google once'));
  const steps = all(t.host, '.am-step');
  assert.strictEqual(steps.length, 7);
  assert.strictEqual(all(t.host, '.am-step-pic').length, 7);
  assert.ok(steps[0].textContent.includes('Open Google Cloud Console'));
  assert.ok(all(t.host, 'a').some((a) => a.getAttribute('href') === 'https://console.cloud.google.com'));
  assert.ok(steps[1].textContent.includes('"Select a project" > "New project" > name "My Maestro" > "Create".'));
  assert.ok(steps[2].textContent.includes('"Gmail API" > "Enable".'));
  assert.ok(steps[4].textContent.includes('"Publish app" > "Confirm"'));
  assert.ok(steps[5].textContent.includes('type "Desktop app" > "Create".'));
  assert.ok(steps[6].textContent.includes('"Download JSON"'));
  assert.ok(!text.includes('19877/callback'), 'the redirect address is not asked for');
  assert.ok(inputBy(t.host, 'Client ID')); assert.ok(inputBy(t.host, 'Client secret'));
  assert.ok(text.includes('Or use a downloaded file'));
  assert.ok(btn(t.host, 'Choose the downloaded file'));
  assert.ok(all(t.host, 'input').some((i) => i.getAttribute('type') === 'file' && i.getAttribute('accept').includes('.json')));
  assert.ok(btn(t.host, 'Copy'), 'a Copy button for a value to type');
});

test('the secret box is a password box, and it is cleared after Save', async () => {
  const t = setup({ ...NOCLIENT, [CLIENT_POST]: { status: 200, body: { ok: true } } });
  await t.mount();
  const sec = inputBy(t.host, 'Client secret');
  assert.strictEqual(sec.getAttribute('type'), 'password');
  inputBy(t.host, 'Client ID').value = ' abc.apps.googleusercontent.com '; sec.value = 'GOCSPX-secret';
  await press(t.host, 'Save');
  const post = t.calls.find((c) => c.method === 'POST');
  assert.deepStrictEqual(post.body, { clientId: 'abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret' });
  assert.strictEqual(sec.value, '', 'cleared');
});

test('Save refused: the secret is still cleared and the error is shown with role=alert', async () => {
  const t = setup({ ...NOCLIENT, [CLIENT_POST]: { status: 400, body: { error: 'That client ID does not look right.' } } });
  await t.mount();
  const sec = inputBy(t.host, 'Client secret');
  inputBy(t.host, 'Client ID').value = 'x'; sec.value = 'y';
  await press(t.host, 'Save');
  assert.strictEqual(sec.value, '');
  const a = all(t.host, '[role=alert]');
  assert.strictEqual(a.length, 1); assert.strictEqual(a[0].textContent, 'That client ID does not look right.');
});

test('Save with an empty box posts nothing', async () => {
  const t = setup(NOCLIENT); await t.mount();
  await press(t.host, 'Save');
  assert.ok(!t.calls.some((c) => c.method === 'POST'));
  assert.strictEqual(all(t.host, '[role=alert]').length, 1);
});

test('the downloaded file is read in the page and its text is posted as {json}', async () => {
  const t = setup({ ...NOCLIENT, [CLIENT_POST]: { status: 200, body: { ok: true } } }, { readFile: async (f) => f.text });
  await t.mount();
  const file = all(t.host, 'input').find((i) => i.getAttribute('type') === 'file');
  file.files = [{ text: '{"installed":{"client_id":"a","client_secret":"b"}}' }];
  for (const fn of file.listeners.change) await fn({ type: 'change', target: file });
  await flush();
  const post = t.calls.find((c) => c.method === 'POST');
  assert.deepStrictEqual(post.body, { json: '{"installed":{"client_id":"a","client_secret":"b"}}' });
});

test('client set: the line with the last six, Change, and an agent row with the right button per status', async () => {
  const t = setup({ 'GET /api/agent-mail': { status: 200, body: withClient([
    { agent: 'scout', display: 'Scout', address: 'scout@x.com', mode: 'draft', status: 'connected' },
    { agent: 'guide', display: 'Guide', address: 'guide@x.com', mode: 'draft', status: 'needs_signin' },
  ]) } });
  await t.mount();
  assert.ok(t.host.textContent.includes('Google is connected (client …abc123).'));
  assert.ok(btn(t.host, 'Change'));
  assert.ok(!inputBy(t.host, 'Client secret'), 'no client form now');
  const rows = all(t.host, '.am-agent');
  assert.strictEqual(rows.length, 3);
  assert.ok(rows[0].textContent.includes('scout@x.com') && rows[0].textContent.includes('Connected') && rows[0].textContent.includes('Draft only'));
  assert.deepStrictEqual(all(rows[0], 'button').map((b) => b.textContent), ['Settings', 'Disconnect']);
  assert.ok(rows[1].textContent.includes('Needs sign in'));
  assert.deepStrictEqual(all(rows[1], 'button').map((b) => b.textContent), ['Sign in again', 'Disconnect']);
  assert.ok(rows[2].textContent.includes('No mailbox'));
  assert.deepStrictEqual(all(rows[2], 'button').map((b) => b.textContent), ['Connect a mailbox']);
  await press(t.host, 'Change');
  assert.ok(inputBy(t.host, 'Client secret'), 'Change shows the boxes again');
});

test('Connect: the tab opens in the click, the page starts the sign-in, points the tab at Google and polls every 1.5 s until done', async () => {
  let polls = 0;
  const routes = {
    'GET /api/agent-mail': () => ({ status: 200, body: withClient(polls >= 2 ? [{ agent: 'nora', display: 'Nora', address: 'nora@x.com', mode: 'draft', status: 'connected' }] : []) }),
    'POST /api/agent-mail/nora/signin': { status: 200, body: { id: 'p1', url: GOOD_URL, finishesByItself: true } },
    'GET /api/agent-mail/nora/signin/p1': () => { polls++; return { status: 200, body: polls < 2 ? { state: 'waiting' } : { state: 'done', address: 'nora@x.com' } }; },
  };
  const t = setup(routes); await t.mount();
  const p = all(all(t.host, '.am-agent')[2], 'button')[0].click();
  assert.strictEqual(t.tabs.length, 1, 'the tab opened synchronously inside the click');
  await p; await flush();
  assert.deepStrictEqual(t.tabs[0].location.urls, [GOOD_URL]);
  assert.strictEqual(t.timers.pending().length, 1); assert.strictEqual(t.timers.pending()[0].ms, 1500);
  assert.ok(t.host.textContent.includes('Finish signing in in the tab that opened'));
  assert.ok(!all(t.host, 'input').some((i) => (i.getAttribute('aria-label') || '').includes('Paste the address')));
  await t.timers.tick();   // waiting
  assert.strictEqual(t.timers.pending().length, 1);
  await t.timers.tick();   // done
  assert.ok(t.host.textContent.includes('nora@x.com'));
  assert.strictEqual(t.timers.pending().length, 0);
});

test('a link that is not on accounts.google.com is never opened', async () => {
  const t = setup({
    'GET /api/agent-mail': { status: 200, body: withClient([]) },
    'POST /api/agent-mail/nora/signin': { status: 200, body: { id: 'p1', url: 'https://evil.example/o/oauth2/v2/auth', finishesByItself: true } },
  });
  await t.mount();
  await all(all(t.host, '.am-agent')[2], 'button')[0].click(); await flush();
  assert.deepStrictEqual(t.tabs[0].location.urls, []);
  assert.ok(t.tabs[0].closed);
  assert.strictEqual(all(t.host, '[role=alert]').length, 1);
  assert.ok(!M.okLink('http://accounts.google.com/o/oauth2/v2/auth') && !M.okLink('https://accounts.google.com.evil.com/o/oauth2/v2/auth') && M.okLink(GOOD_URL));
});

test('finishesByItself false: the paste box shows, Continue posts the address as paste, done shows the address', async () => {
  let pasted = null;
  const t = setup({
    'GET /api/agent-mail': () => ({ status: 200, body: withClient(pasted ? [{ agent: 'nora', display: 'Nora', address: 'nora@x.com', mode: 'draft', status: 'connected' }] : []) }),
    'POST /api/agent-mail/nora/signin': { status: 200, body: { id: 'p2', url: GOOD_URL, finishesByItself: false } },
    'GET /api/agent-mail/nora/signin/p2': { status: 200, body: { state: 'waiting' } },
    'POST /api/agent-mail/nora/signin/p2/paste': (b) => { pasted = b; return { status: 200, body: { state: 'done', address: 'nora@x.com' } }; },
  });
  await t.mount();
  await all(all(t.host, '.am-agent')[2], 'button')[0].click(); await flush();
  const box = all(t.host, 'input').find((i) => (i.getAttribute('aria-label') || '') === 'Paste the address your browser shows after you approve (it starts with http://localhost:19877)');
  assert.ok(box);
  box.value = 'http://localhost:19877/callback?code=c&state=s';
  await press(t.host, 'Continue');
  assert.deepStrictEqual(pasted, { address: 'http://localhost:19877/callback?code=c&state=s' });
  assert.ok(t.host.textContent.includes('nora@x.com'));
});

test('errors are shown inline: a refused sign-in start and a failed state', async () => {
  const t = setup({
    'GET /api/agent-mail': { status: 200, body: withClient([]) },
    'POST /api/agent-mail/scout/signin': { status: 400, body: { error: 'Google is not connected yet.' } },
    'POST /api/agent-mail/guide/signin': { status: 200, body: { id: 'p3', url: GOOD_URL, finishesByItself: false } },
    'GET /api/agent-mail/guide/signin/p3': { status: 200, body: { state: 'failed', error: 'Google refused the sign-in.' } },
  });
  await t.mount();
  const rows = all(t.host, '.am-agent');
  await all(rows[0], 'button')[0].click(); await flush();
  assert.ok(rows[0].textContent.includes('Google is not connected yet.'));
  assert.strictEqual(all(rows[0], '[role=alert]').length, 1);
  await all(rows[1], 'button')[0].click(); await flush();
  await t.timers.tick();
  assert.ok(rows[1].textContent.includes('Google refused the sign-in.'));
  assert.strictEqual(all(rows[1], '[role=alert]').length, 1);
  assert.strictEqual(t.timers.pending().length, 0);
});

test('Disconnect posts and redraws; a 403 on the list says to sign in as an admin', async () => {
  let gone = false;
  const t = setup({
    'GET /api/agent-mail': () => ({ status: 200, body: withClient(gone ? [] : [{ agent: 'scout', display: 'Scout', address: 'scout@x.com', mode: 'draft', status: 'connected' }]) }),
    'POST /api/agent-mail/scout/disconnect': () => { gone = true; return { status: 200, body: { ok: true } }; },
  });
  await t.mount();
  await press(t.host, 'Disconnect');
  assert.ok(t.calls.some((c) => c.method === 'POST' && c.url === '/api/agent-mail/scout/disconnect'));
  assert.ok(all(t.host, '.am-agent')[0].textContent.includes('No mailbox'));
  const u = setup({ 'GET /api/agent-mail': { status: 403, body: { error: 'x' } } }); await u.mount();
  assert.ok(u.host.textContent.includes('Sign in with an admin account in your browser to do this.'));
  assert.strictEqual(all(u.host, '[role=alert]').length, 1);
});

test('wiring: served, loaded by index.html, mounted in an admin-only Settings section in the tools group after Links; no innerHTML in the script', () => {
  const { resolve } = require('../lib/static-files.js');
  const r = resolve('/ui-agent-mail.js', root);
  assert.ok(r && r.endsWith(path.join('lib', 'ui-agent-mail.js')));
  const idx = read('index.html');
  assert.ok(idx.indexOf('<script src="/ui-net-links.js"></script>') < idx.indexOf('<script src="/ui-agent-mail.js"></script>'));
  const app = read('app.js');
  assert.ok(/if \(isHubAdmin\(\)\) \{\s*html \+= `<div class="st-section" id="st-agent-mail-section"><h4>Mail for agents<\/h4>[\s\S]{0,600}setTimeout\(stAgentMailLoad, 0\)/.test(app));
  assert.ok(/st-agent-mail-body[\s\S]{0,300}M\.mount/.test(app));
  const G = require('../lib/ui-settings-groups.js');
  assert.deepStrictEqual(G.groupOfSection('st-agent-mail-section'), { group: 'tools', more: false });
  const tools = G.GROUPS.find((g) => g.id === 'tools').sections;
  assert.strictEqual(tools[tools.indexOf('st-links-section') + 1], 'st-agent-mail-section');
  const src = read('lib/ui-agent-mail.js');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(src.replace(/^\s*\/\/.*$/gm, '').replace(/^\s*\*.*$/gm, '')));
});

// ---- piece 3: the inline Settings editor of a connected mailbox ---------------------------------------------------------------
const MB = { agent: 'scout', display: 'Scout', address: 'scout@x.com', mode: 'draft', approved: ['a@example.org', 'b@example.org'], arcSenders: ['b@example.org'], cc: ['c@example.org'], status: 'connected' };
const SET_POST = 'POST /api/agent-mail/scout/settings';
const radios = (host) => all(host, 'input').filter((i) => i.getAttribute('type') === 'radio');
const checks = (host) => all(host, 'input').filter((i) => i.getAttribute('type') === 'checkbox');

test('Settings is on a connected mailbox only; it opens the editor: two mode choices with their one line, approved senders, the ARC list with its help, always-CC, Save', async () => {
  const t = setup({ 'GET /api/agent-mail': { status: 200, body: withClient([MB, { ...MB, agent: 'guide', display: 'Guide', status: 'needs_signin' }]) } });
  await t.mount();
  assert.strictEqual(all(t.host, 'textarea').length, 0, 'closed at first');
  const rows = all(t.host, '.am-agent');
  assert.ok(btn(rows[0], 'Settings') && !btn(rows[1], 'Settings') && !btn(rows[2], 'Settings'), 'only the connected one');
  await press(t.host, 'Settings');
  const r = radios(t.host);
  assert.deepStrictEqual(r.map((x) => x.getAttribute('aria-label')), ['Draft only: the agent writes drafts, you send them from Gmail.', 'Send directly to approved senders: the agent may send to the addresses below.']);
  assert.deepStrictEqual(r.map((x) => x.checked), [true, false], 'Draft only is the mode now');
  const [approved, cc] = all(t.host, 'textarea');
  assert.strictEqual(approved.getAttribute('aria-label'), 'Approved senders (one address per line)');
  assert.strictEqual(approved.value, 'a@example.org\nb@example.org');
  assert.strictEqual(cc.getAttribute('aria-label'), 'Always CC (one address per line)');
  assert.strictEqual(cc.value, 'c@example.org');
  const text = t.host.textContent;
  assert.ok(text.includes("Accept forwarded mail checked by the sender's mail filter (ARC)"));
  assert.ok(text.includes('Leave it off if you are not sure.'), 'the one-line help');
  assert.deepStrictEqual(checks(t.host).map((c) => c.checked), [false, true], 'one box per approved address; the stored ARC switch is on');
  assert.ok(checks(t.host)[1].getAttribute('aria-label').endsWith('b@example.org'));
  assert.ok(btn(t.host, 'Close'));
  await press(t.host, 'Close');
  assert.strictEqual(all(t.host, 'textarea').length, 0, 'closed again');
});

test('Save posts mode, approved (lower-case), arc and cc to the mailbox\'s settings route, then redraws with "Saved."; the ARC boxes follow the approved list as it is typed', async () => {
  const t = setup({
    'GET /api/agent-mail': { status: 200, body: withClient([MB]) },
    [SET_POST]: { status: 200, body: { ok: true } },
  });
  await t.mount();
  await press(t.host, 'Settings');
  const [send] = [radios(t.host)[1]];
  send.checked = true; radios(t.host)[0].checked = false;
  let [approved, cc] = all(t.host, 'textarea');
  approved.value = 'a@example.org\nNew@Example.org\nb@example.org';
  for (const fn of approved.listeners.input) await fn({ type: 'input', target: approved });
  assert.deepStrictEqual(checks(t.host).map((c) => c.getAttribute('aria-label').split(': ').pop()), ['a@example.org', 'new@example.org', 'b@example.org']);
  assert.deepStrictEqual(checks(t.host).map((c) => c.checked), [false, false, true], 'b keeps its switch');
  const first = checks(t.host)[0]; first.checked = true;
  for (const fn of first.listeners.change) await fn({ type: 'change', target: first });
  cc.value = 'c@example.org, d@example.org';
  await press(t.host, 'Save');
  const post = t.calls.find((c) => c.method === 'POST' && c.url === '/api/agent-mail/scout/settings');
  assert.ok(post, 'posted to the mailbox\'s route');
  assert.deepStrictEqual(post.body, { mode: 'send', approved: ['a@example.org', 'new@example.org', 'b@example.org'], arc: ['a@example.org', 'b@example.org'], cc: ['c@example.org', 'd@example.org'], cap: 50 }, 'the daily limit rides along (50 when the mailbox has none yet)');
  assert.ok(all(t.host, '.am-agent')[0].textContent.includes('Saved.'));
  assert.strictEqual(all(t.host, 'textarea').length, 0, 'the editor closes after a save');
});

test('the daily limit field: a number box from 1 to 200 with the mailbox\'s own value; Save posts it as cap; a value outside 1..200 is refused on the page, nothing is posted', async () => {
  const t = setup({
    'GET /api/agent-mail': { status: 200, body: withClient([{ ...MB, cap: 12 }]) },
    [SET_POST]: { status: 200, body: { ok: true } },
  });
  await t.mount();
  await press(t.host, 'Settings');
  const num = all(t.host, 'input').filter((i) => i.getAttribute('type') === 'number');
  assert.strictEqual(num.length, 1, 'one number box');
  assert.strictEqual(num[0].getAttribute('min'), '1');
  assert.strictEqual(num[0].getAttribute('max'), '200');
  assert.strictEqual(num[0].value, '12', 'the mailbox\'s own limit');
  for (const bad of ['0', '201', '', 'ten', '2.5', '-3']) {
    num[0].value = bad;
    await press(t.host, 'Save');
    assert.ok(all(t.host, '[role=alert]').some((a) => a.textContent === 'The daily limit must be a whole number from 1 to 200.'), `refused: ${bad}`);
    assert.ok(!t.calls.some((c) => c.method === 'POST'), `nothing posted for ${bad}`);
  }
  num[0].value = '200';
  await press(t.host, 'Save');
  const post = t.calls.find((c) => c.method === 'POST' && c.url === '/api/agent-mail/scout/settings');
  assert.ok(post);
  assert.strictEqual(post.body.cap, 200);
});

test('a refused save keeps the editor and shows the server\'s words as an alert; a 403 says to sign in as an admin; a send-mode mailbox says so in its row', async () => {
  const t = setup({
    'GET /api/agent-mail': { status: 200, body: withClient([{ ...MB, mode: 'send' }]) },
    [SET_POST]: { status: 400, body: { ok: false, error: 'Add at least one approved sender before switching to "Send directly to approved senders".' } },
  });
  await t.mount();
  assert.ok(all(t.host, '.am-agent')[0].textContent.includes('Sends to approved senders'));
  await press(t.host, 'Settings');
  assert.deepStrictEqual(radios(t.host).map((x) => x.checked), [false, true]);
  await press(t.host, 'Save');
  const a = all(t.host, '[role=alert]');
  assert.strictEqual(a.length, 1);
  assert.ok(a[0].textContent.startsWith('Add at least one approved sender'));
  assert.strictEqual(all(t.host, 'textarea').length, 2, 'the editor stays open');
  const u = setup({ 'GET /api/agent-mail': { status: 200, body: withClient([MB]) }, [SET_POST]: { status: 403, body: { error: 'x' } } });
  await u.mount(); await press(u.host, 'Settings'); await press(u.host, 'Save');
  assert.ok(u.host.textContent.includes('Sign in with an admin account in your browser to do this.'));
});
