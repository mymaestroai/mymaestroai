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
  doc.createElementNS = (ns, t) => { const el = new El(t, doc); el.namespace = ns; return el; };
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

const WS = 'Google Workspace (my own domain)', GM = 'A gmail.com account';
const OTHER = 'Other ways (if neither of these is offered, or other people\'s accounts must sign in)';
const hrefs = (host) => all(host, 'a').map((a) => a.getAttribute('href'));
const otherBtn = (host) => all(host, 'button').find((b) => b.textContent.includes(OTHER));

test('no client: the question with two choices first and no steps; then the two boxes, the file button, the folded section and the 6-month line', async () => {
  const t = setup(NOCLIENT); await t.mount();
  const text = t.host.textContent;
  assert.ok(text.includes('Connect Google once'));
  assert.ok(text.includes('Is this mailbox on your own domain through Google Workspace, or a regular gmail.com account?'));
  assert.deepStrictEqual(all(t.host, '.am-choice button').map((b) => b.textContent), [WS, GM]);
  assert.strictEqual(all(t.host, '.am-step').length, 0, 'no steps before a choice');
  assert.ok(!text.includes('19877/callback'), 'the redirect address is not asked for');
  assert.ok(inputBy(t.host, 'Client ID')); assert.ok(inputBy(t.host, 'Client secret'));
  assert.ok(text.includes('Or use a downloaded file'));
  assert.ok(btn(t.host, 'Choose the downloaded file'));
  assert.ok(all(t.host, 'input').some((i) => i.getAttribute('type') === 'file' && i.getAttribute('accept').includes('.json')));
  assert.ok(otherBtn(t.host), 'the folded section is there');
  assert.ok(text.includes('Google deletes a client that has not been used for 6 months, and emails you 30 days before. If that happens, make a new one the same way.'));
});

test('route choice: Google Workspace shows its nine steps, a gmail.com account its eight; Choose-again style swap keeps one list', async () => {
  const t = setup(NOCLIENT); await t.mount();
  await press(t.host, GM);
  let steps = all(t.host, '.am-step');
  assert.strictEqual(steps.length, 8);
  assert.strictEqual(all(t.host, '.am-step-pic').length, 8, 'a picture slot per step');
  assert.strictEqual(steps[0].textContent.replace(/^1/, ''), 'Sign in to Google with the gmail.com account this agent will use.');
  assert.ok(steps[1].textContent.includes('Open the Personal mode page.'));
  assert.ok(steps[2].textContent.includes('Under "Personal mode project", keep the suggested project or choose "Create a new project".'));
  assert.ok(steps[3].textContent.includes('Under "Application type", choose "Desktop app".'));
  assert.ok(steps[4].textContent.includes('Tick the box to accept the Terms of Service, then press "Continue".'));
  assert.ok(steps[5].textContent.includes('In "OAuth client created", press "Download JSON". Google shows the secret only once, so keep this file.'));
  assert.ok(steps[6].textContent.includes('Open the Gmail API page and press "Enable".'));
  assert.ok(steps[7].textContent.includes('Below, press "Choose the downloaded file" (or paste the Client ID and Client secret).'));
  assert.ok(t.host.textContent.includes('Only this Google account can sign in with this client. Each agent mailbox on another gmail.com account needs its own client: make one the same way and give it to that mailbox under its Settings.'));
  await press(t.host, WS);
  steps = all(t.host, '.am-step');
  assert.strictEqual(steps.length, 9);
  assert.ok(steps[0].textContent.includes('Sign in to Google with an account in your organisation.'));
  assert.ok(steps[1].textContent.includes('Open "Create project", name it "My Maestro", press "Create", and pick it in the project list at the top.'));
  assert.ok(steps[3].textContent.includes('Open Google Auth platform and press "Get started".'));
  assert.ok(steps[4].textContent.includes('App name "My Maestro", choose your email as support email, press "Next".'));
  assert.ok(steps[5].textContent.includes('Audience: choose "Internal", press "Next".'));
  assert.ok(steps[6].textContent.includes('Contact information: your email, press "Next", tick the agreement, press "Continue", then "Create".'));
  assert.ok(steps[7].textContent.includes('Open "Clients", press "Create client", Application type "Desktop app", name "My Maestro", press "Create".'));
  assert.ok(steps[8].textContent.includes('Press "Download JSON" (the secret is shown only once), then below press "Choose the downloaded file".'));
  assert.ok(!t.host.textContent.includes('Only this Google account can sign in'), 'the gmail.com note is not shown on the Workspace route');
  assert.ok(all(t.host, '.am-step').length === 9 && all(t.host, 'ol').length === 1, 'the other route\'s list is gone');
});

test('every console page is an "Open this page" link that opens in a new tab and points exactly to the URL of its step', async () => {
  const t = setup(NOCLIENT); await t.mount();
  await press(t.host, GM);
  assert.deepStrictEqual(hrefs(t.host), ['https://console.cloud.google.com/auth/overview/personal', 'https://console.cloud.google.com/apis/library/gmail.googleapis.com']);
  await press(t.host, WS);
  assert.deepStrictEqual(hrefs(t.host), ['https://console.cloud.google.com/projectcreate', 'https://console.cloud.google.com/apis/library/gmail.googleapis.com', 'https://console.cloud.google.com/auth/overview', 'https://console.cloud.google.com/auth/clients']);
  for (const a of all(t.host, 'a')) {
    assert.strictEqual(a.textContent, 'Open this page');
    assert.strictEqual(a.getAttribute('target'), '_blank');
    assert.ok(/noopener/.test(a.getAttribute('rel')));
    assert.ok(a.classList.contains('am-btn'), 'drawn as a button');
  }
  const steps = all(t.host, '.am-step');
  assert.strictEqual(all(steps[1], 'a').length, 1, 'the link sits on its own step');
});

test('Copy buttons only on values the owner types or pastes (My Maestro, the Gmail permission): never on a choice like Desktop app', async () => {
  const copied = [];
  const t = setup(NOCLIENT, { copy: async (v) => { copied.push(v); } }); await t.mount();
  const copyBtns = () => all(t.host, 'button').filter((b) => b.textContent.startsWith('Copy '));
  await press(t.host, GM);
  assert.strictEqual(copyBtns().length, 0, 'the gmail.com route: no Copy button (the Application type is chosen, not typed)');
  assert.ok(!copyBtns().some((b) => b.getAttribute('aria-label') === 'Copy Desktop app'), 'no Copy button is offered for Desktop app');
  assert.ok(t.host.textContent.includes('Under "Application type", choose "Desktop app".'), 'the step still says it');
  await press(t.host, WS);
  const list = copyBtns();
  assert.deepStrictEqual(list.map((b) => b.getAttribute('aria-label')), ['Copy My Maestro', 'Copy My Maestro', 'Copy My Maestro']);
  for (const b of list) { await b.click(); await flush(); }
  assert.deepStrictEqual(copied, ['My Maestro', 'My Maestro', 'My Maestro']);
  copied.length = 0;
  await press(t.host, OTHER_BTN_TEXT());
  assert.ok(!all(t.host, 'button').some((b) => b.getAttribute('aria-label') === 'Copy Desktop app'), 'no Copy button is offered for Desktop app on the Other ways route either');
  const scope = all(t.host, 'button').find((b) => b.getAttribute('aria-label') === 'Copy https://www.googleapis.com/auth/gmail.modify');
  assert.ok(scope);
  copied.length = 0; await scope.click(); await flush();
  assert.deepStrictEqual(copied, ['https://www.googleapis.com/auth/gmail.modify']);
  assert.strictEqual(all(t.host, 'button').some((b) => b.textContent === 'Copied'), true, 'the button says Copied for a moment');
});
function OTHER_BTN_TEXT() { return '▸ ' + OTHER; }

test('the folded "Other ways": closed at first, opens on a press, shows the External route with its links, the permission to paste and the "isn\'t verified" line', async () => {
  const t = setup(NOCLIENT); await t.mount();
  assert.ok(!t.host.textContent.includes('Audience: choose "External"'));
  assert.strictEqual(otherBtn(t.host).getAttribute('aria-expanded'), 'false');
  await press(t.host, '▸ ' + OTHER);
  assert.strictEqual(otherBtn(t.host).getAttribute('aria-expanded'), 'true');
  const steps = all(t.host, '.am-step');
  assert.strictEqual(steps.length, 11);
  assert.ok(steps[5].textContent.includes('Audience: choose "External", press "Next".'));
  assert.ok(steps[7].textContent.includes('Open "Data Access", press "Add or remove scopes", paste the permission below, press "Add to table", then "Update", then "Save".'));
  assert.ok(steps[8].textContent.includes('Open "Audience", press "Publish app", then "Confirm".'));
  assert.deepStrictEqual(hrefs(t.host), ['https://console.cloud.google.com/projectcreate', 'https://console.cloud.google.com/apis/library/gmail.googleapis.com', 'https://console.cloud.google.com/auth/overview', 'https://console.cloud.google.com/auth/scopes', 'https://console.cloud.google.com/auth/audience', 'https://console.cloud.google.com/auth/clients']);
  assert.ok(t.host.textContent.includes('When you sign in, Google says "This app isn\'t verified". That is your own app: press "Advanced", then "Go to My Maestro (unsafe)".'));
  await press(t.host, '▾ ' + OTHER);
  assert.strictEqual(all(t.host, '.am-step').length, 0, 'folded again');
});

test('step pictures: a drawing of the Personal mode form and of "OAuth client created", built as SVG nodes with an aria-label each and said to be a drawing', async () => {
  const t = setup(NOCLIENT); await t.mount();
  await press(t.host, GM);
  const svgs = all(t.host, 'svg');
  assert.strictEqual(svgs.length, 2);
  assert.ok(svgs.every((s) => s.namespace === 'http://www.w3.org/2000/svg' && s.getAttribute('role') === 'img' && s.getAttribute('aria-label')));
  assert.ok(svgs[0].getAttribute('aria-label').includes('Desktop app') && svgs[0].getAttribute('aria-label').includes('Continue'));
  assert.ok(svgs[1].getAttribute('aria-label').includes('Client ID') && svgs[1].getAttribute('aria-label').includes('Download JSON'));
  assert.ok(svgs[0].querySelectorAll('rect').length >= 3 && svgs[0].querySelectorAll('polygon').length === 1, 'boxes and an arrow');
  assert.ok(svgs[1].textContent.includes('Client secret') && svgs[1].textContent.includes('Download JSON'));
  assert.strictEqual(all(t.host, '.am-pic-note').length, 2, 'each says it is a drawing');
  assert.ok(all(t.host, '.am-pic-note')[0].textContent.includes('This is a drawing, not a screenshot.'));
  assert.ok(all(all(t.host, '.am-step')[3], 'svg').length === 1 && all(all(t.host, '.am-step')[5], 'svg').length === 1, 'on the Application type step and the OAuth client created step');
  await press(t.host, WS);
  assert.strictEqual(all(t.host, 'svg').length, 1, 'the Workspace route has the one for the downloaded file');
  const noSvg = setup(NOCLIENT); noSvg.doc.createElementNS = undefined; await noSvg.mount(); await press(noSvg.host, GM);
  assert.strictEqual(all(noSvg.host, 'svg').length, 0, 'no drawing where SVG cannot be made, the steps still show');
  assert.strictEqual(all(noSvg.host, '.am-step').length, 8);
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
  assert.deepStrictEqual(all(rows[1], 'button').map((b) => b.textContent), ['Sign in again', 'Google client', 'Disconnect'], 'a row without a Settings editor reaches the mailbox\'s own client from its row');
  assert.ok(rows[2].textContent.includes('No mailbox'));
  assert.deepStrictEqual(all(rows[2], 'button').map((b) => b.textContent), ['Connect a mailbox', 'Google client']);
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

// ---- piece 4: the ⓘ help beside each mailbox setting ---------------------------------------------------------------------------
function fakeHelp() {
  const log = { loads: 0, opens: [] };
  return { log, load: async () => { log.loads++; return {}; }, open: (id, b) => { log.opens.push({ id, b }); return null; } };
}
const infos = (host) => all(host, 'button').filter((b) => b.classList.contains('st-info'));

test('Settings: an ⓘ button (class st-info, aria-label "About ...") beside each of the five settings; pressing one loads the help and opens its record', async () => {
  const help = fakeHelp();
  const t = setup({ 'GET /api/agent-mail': { status: 200, body: withClient([MB]) } }, { help }); await t.mount();
  assert.strictEqual(infos(t.host).length, 0, 'nothing in the closed row');
  await press(t.host, 'Settings');
  const list = infos(t.host);
  assert.deepStrictEqual(list.map((b) => b.getAttribute('aria-label')), ['About Draft or send', 'About Approved senders', 'About Forwarded mail (ARC)', 'About Always CC', 'About Daily limit']);
  assert.ok(list.every((b) => b.getAttribute('type') === 'button'));
  const ids = [];
  for (const b of list) { await b.click(); await flush(); ids.push(help.log.opens[help.log.opens.length - 1]); assert.strictEqual(ids[ids.length - 1].b, b, 'opened from its own button'); }
  assert.deepStrictEqual(ids.map((x) => x.id), ['OPT-1115', 'OPT-1116', 'OPT-1118', 'OPT-1117', 'OPT-1119']);
  assert.strictEqual(help.log.loads, 5, 'load() is awaited before each open');
});

test('pressing the label words of a setting opens the same help as its ⓘ', async () => {
  const help = fakeHelp();
  const t = setup({ 'GET /api/agent-mail': { status: 200, body: withClient([MB]) } }, { help }); await t.mount();
  await press(t.host, 'Settings');
  const labs = all(t.host, '.am-lab');
  assert.deepStrictEqual(labs.map((l) => l.textContent), ['Draft or send', 'Approved senders (one address per line)', "Accept forwarded mail checked by the sender's mail filter (ARC)", 'Always CC (one address per line)', 'Daily limit (emails this mailbox may send in one day, 1 to 200)']);
  for (const l of labs) { await l.click(); await flush(); }
  assert.deepStrictEqual(help.log.opens.map((o) => o.id), ['OPT-1115', 'OPT-1116', 'OPT-1118', 'OPT-1117', 'OPT-1119']);
  assert.ok(help.log.opens.every((o) => o.b.classList.contains('st-info')), 'anchored on the label\'s ⓘ');
});

test('without the help module no ⓘ is drawn and the settings still work', async () => {
  const t = setup({ 'GET /api/agent-mail': { status: 200, body: withClient([MB]) } }, { help: null }); await t.mount();
  await press(t.host, 'Settings');
  assert.strictEqual(infos(t.host).length, 0);
  assert.strictEqual(all(t.host, 'textarea').length, 2);
  assert.ok(btn(t.host, 'Save'));
});

test('the help ids are the five records of the settings file', () => {
  const recs = JSON.parse(read('templates/settings-records.json'));
  const list = Array.isArray(recs) ? recs : recs.records;
  for (const id of Object.values(M.HELP).map((x) => x.id)) assert.ok(list.some((r) => r.id === id), id + ' exists');
  assert.deepStrictEqual(Object.values(M.HELP).map((x) => x.id), ['OPT-1115', 'OPT-1116', 'OPT-1117', 'OPT-1118', 'OPT-1119']);
});

// ---- piece 4: the mailbox's own Google client ---------------------------------------------------------------------------------
const OWN_URL = '/api/agent-mail/scout/client';
test('own client: a mailbox on the client of this Maestro says so; "Give it its own client" posts the boxes to its client route, then the list is read again', async () => {
  let own = false;
  const t = setup({
    'GET /api/agent-mail': () => ({ status: 200, body: withClient([{ ...MB, status: own ? 'needs_signin' : 'connected', client: own ? { own: true, clientId: 'zz-own999' } : { own: false, clientId: '' } }]) }),
    ['POST ' + OWN_URL]: () => { own = true; return { status: 200, body: { ok: true } }; },
  });
  await t.mount();
  await press(t.host, 'Settings');
  assert.ok(t.host.textContent.includes("This mailbox's own Google client (optional)"));
  assert.ok(t.host.textContent.includes('Uses the client for this Maestro'));
  assert.ok(!btn(t.host, 'Use the client for this Maestro'), 'nothing to go back to');
  assert.ok(!inputBy(t.host, 'Client secret'), 'the boxes come on a press');
  await press(t.host, 'Give it its own client');
  const sec = inputBy(t.host, 'Client secret');
  assert.strictEqual(sec.getAttribute('type'), 'password');
  assert.ok(btn(t.host, 'Choose the downloaded file'));
  inputBy(t.host, 'Client ID').value = ' own.apps.googleusercontent.com '; sec.value = 'GOCSPX-own';
  await press(t.host, 'Save client');
  const post = t.calls.find((c) => c.method === 'POST' && c.url === OWN_URL);
  assert.deepStrictEqual(post.body, { clientId: 'own.apps.googleusercontent.com', clientSecret: 'GOCSPX-own' });
  assert.strictEqual(sec.value, '', 'the secret is cleared');
  const row = all(t.host, '.am-agent')[0];
  assert.ok(row.textContent.includes('Needs sign in'), 'the row says Needs sign in after the change');
  assert.ok(!row.textContent.includes('GOCSPX'), 'the secret is never shown');
});

test('own client: the downloaded file is posted as {json}; a refusal is shown as an alert; empty boxes post nothing', async () => {
  const t = setup({
    'GET /api/agent-mail': { status: 200, body: withClient([MB]) },
    ['POST ' + OWN_URL]: { status: 400, body: { error: 'That client ID does not look right.' } },
  }, { readFile: async (f) => f.text });
  await t.mount();
  await press(t.host, 'Settings'); await press(t.host, 'Give it its own client');
  await press(t.host, 'Save client');
  assert.ok(!t.calls.some((c) => c.method === 'POST'));
  assert.ok(all(t.host, '[role=alert]').some((a) => a.textContent === 'Fill in both the Client ID and the Client secret.'));
  const file = all(t.host, 'input').find((i) => i.getAttribute('type') === 'file');
  file.files = [{ text: '{"installed":{"client_id":"a","client_secret":"b"}}' }];
  for (const fn of file.listeners.change) await fn({ type: 'change', target: file });
  await flush();
  const post = t.calls.find((c) => c.method === 'POST' && c.url === OWN_URL);
  assert.deepStrictEqual(post.body, { json: '{"installed":{"client_id":"a","client_secret":"b"}}' });
  assert.ok(all(t.host, '[role=alert]').some((a) => a.textContent === 'That client ID does not look right.'));
  await press(t.host, 'Cancel');
  assert.ok(!inputBy(t.host, 'Client secret'), 'Cancel closes the boxes');
});

test('own client: "Show the steps" shows the gmail.com steps with their Open buttons and no Copy (nothing to type there)', async () => {
  const t = setup({ 'GET /api/agent-mail': { status: 200, body: withClient([MB]) } }); await t.mount();
  await press(t.host, 'Settings'); await press(t.host, 'Give it its own client');
  assert.strictEqual(all(t.host, '.am-step').length, 0);
  await press(t.host, 'Show the steps');
  assert.strictEqual(all(t.host, '.am-step').length, 8);
  assert.ok(t.host.textContent.includes('Under "Application type", choose "Desktop app".'));
  await press(t.host, 'Hide the steps');
  assert.strictEqual(all(t.host, '.am-step').length, 0);
});

test('own client: a mailbox with its own client shows its last six; "Use the client for this Maestro" asks once, Cancel sends nothing, Confirm sends DELETE and the list is read again', async () => {
  let own = true;
  const t = setup({
    'GET /api/agent-mail': () => ({ status: 200, body: withClient([{ ...MB, status: own ? 'connected' : 'needs_signin', client: own ? { own: true, clientId: 'abc-123456' } : { own: false, clientId: '' } }]) }),
    ['DELETE ' + OWN_URL]: () => { own = false; return { status: 200, body: { ok: true } }; },
  });
  await t.mount();
  await press(t.host, 'Settings');
  assert.ok(t.host.textContent.includes('Uses its own client (…123456)'));
  assert.ok(btn(t.host, 'Change its client'));
  assert.ok(!btn(t.host, 'Give it its own client'));
  await press(t.host, 'Use the client for this Maestro');
  assert.ok(t.host.textContent.includes('It will need to sign in again.'));
  assert.ok(!t.calls.some((c) => c.method === 'DELETE'), 'nothing is sent before the confirmation');
  const own1 = all(t.host, '.am-own-box')[0];
  await press(own1, 'Cancel');
  assert.ok(!t.host.textContent.includes('It will need to sign in again.'));
  assert.ok(!t.calls.some((c) => c.method === 'DELETE'));
  await press(t.host, 'Use the client for this Maestro'); await press(t.host, 'Confirm');
  const del = t.calls.filter((c) => c.method === 'DELETE');
  assert.strictEqual(del.length, 1); assert.strictEqual(del[0].url, OWN_URL); assert.strictEqual(del[0].body, undefined);
  assert.ok(all(t.host, '.am-agent')[0].textContent.includes('Needs sign in'));
});

test('own client: a refused DELETE keeps the question and shows the words as an alert', async () => {
  const t = setup({
    'GET /api/agent-mail': { status: 200, body: withClient([{ ...MB, client: { own: true, clientId: 'abc-123456' } }]) },
    ['DELETE ' + OWN_URL]: { status: 403, body: { error: 'x' } },
  });
  await t.mount();
  await press(t.host, 'Settings'); await press(t.host, 'Use the client for this Maestro'); await press(t.host, 'Confirm');
  assert.ok(t.host.textContent.includes('Sign in with an admin account in your browser to do this.'));
  assert.ok(t.host.textContent.includes('It will need to sign in again.'));
});

test('own client on a row with no connected mailbox: a "Google client" button opens the same section; it can give the mailbox a client before it connects', async () => {
  const t = setup({
    'GET /api/agent-mail': { status: 200, body: withClient([{ agent: 'guide', display: 'Guide', address: 'g@x.com', mode: 'draft', status: 'needs_signin', client: { own: true, clientId: 'q-654321' } }]) },
    'POST /api/agent-mail/nora/client': { status: 200, body: { ok: true } },
  });
  await t.mount();
  const rows = all(t.host, '.am-agent');
  const guide = rows.find((r) => r.textContent.includes('Guide')), nora = rows.find((r) => r.textContent.includes('Nora'));
  assert.ok(guide && nora);
  await press(guide, 'Google client');
  assert.ok(guide.textContent.includes('Uses its own client (…654321)'));
  await press(guide, 'Google client');
  assert.ok(!guide.textContent.includes('own Google client (optional)'), 'pressing again closes it');
  await press(nora, 'Google client');
  assert.ok(nora.textContent.includes('Uses the client for this Maestro'));
  await press(nora, 'Give it its own client');
  inputBy(nora, 'Client ID').value = 'n.apps.googleusercontent.com'; inputBy(nora, 'Client secret').value = 's';
  await press(nora, 'Save client');
  assert.ok(t.calls.some((c) => c.method === 'POST' && c.url === '/api/agent-mail/nora/client'));
});

test('agents are listed even before a client for this Maestro is set (a gmail.com mailbox may use only its own client)', async () => {
  const t = setup(NOCLIENT); await t.mount();
  assert.strictEqual(all(t.host, '.am-agent').length, 3);
});

// ---- piece 4: the phone ------------------------------------------------------------------------------------------------------
test('phone CSS (<= 480px): no blanket full-width .am-btn, Send and Cancel share one line in halves, every button 40 px high, inputs 16 px, steps put their buttons on their own line', () => {
  const css = M.CSS;
  assert.ok(!/@media \(max-width:480px\)\{\.am-btn\{width:100%\}/.test(css), 'the old blanket rule is gone');
  const media = css.slice(css.indexOf('@media (max-width:480px)'));
  assert.ok(media.length > 20);
  assert.ok(/\.am-root \.am-btn\{min-height:40px;width:auto\}/.test(media), 'every button at least 40 px, not forced to full width');
  assert.ok(/\.am-wait-actions\{display:flex;flex:0 0 100%;flex-wrap:nowrap;gap:8px;width:100%\}/.test(media), 'the pair stays on one line');
  assert.ok(/\.am-wait-actions \.am-btn\{flex:1 1 0;width:auto;min-width:0\}/.test(media), 'each half width');
  assert.ok(/\.am-choice \.am-btn[^{]*\{width:100%\}/.test(media), 'the route choices are full width, stacked');
  assert.ok(/\.am-field input\{min-height:40px;font-size:16px/.test(media), 'inputs 40 px high, 16 px font');
  assert.ok(/\.am-editor textarea\{font-size:16px\}/.test(media));
  assert.ok(/\.am-step-actions\{flex:0 0 100%/.test(media), 'Copy and Open this page on their own line under the text');
  assert.ok(/\.am-root button\.st-info\{width:40px;height:40px\}/.test(media), 'the ⓘ is a 40 px tap area');
  assert.ok(/\.am-step-text\{flex:1 1 220px;min-width:0;overflow-wrap:anywhere\}/.test(css), 'long words wrap instead of scrolling sideways');
  assert.ok(/\.am-btn\{[^}]*min-height:36px/.test(css), 'desktop buttons are at least 36 px');
  assert.ok(/\.am-choice \.am-btn,\.am-big\{min-height:40px/.test(css), 'the route choice buttons are 40 px high on every screen');
});

test('the Waiting row keeps Send and Cancel together in one actions box', async () => {
  const t = setup({
    ...NOCLIENT,
    'GET /api/agent-mail/outbox': { status: 200, body: { outbox: [{ id: 'o1', agent: 'scout', display: 'Scout', to: ['a@example.org'], cc: [], subject: 'Hello', createdAt: 1, expiresAt: 2, mine: true }] } },
  });
  await t.mount();
  const acts = all(t.host, '.am-wait-actions');
  assert.strictEqual(acts.length, 1);
  assert.deepStrictEqual(all(acts[0], 'button').map((b) => b.textContent), ['Send', 'Cancel']);
});
