'use strict';
// lib/ui-codex-signin.js: the one-button ChatGPT sign-in panel and the health button.
// A small fake DOM and a fake fetch stand in for the browser and the hub (routes of lib/codex-signin-routes.js).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

class Node {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = []; this.parentNode = null; this.attrs = {}; this.listeners = {};
    this.className = ''; this.id = ''; this.value = ''; this.hidden = false; this._text = ''; this.style = {};
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  click() { for (const f of (this.listeners.click || []).slice()) f({ preventDefault() {}, stopPropagation() {} }); }
  focus() { global.document.activeElement = this; }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v); }
  walk(fn) { fn(this); for (const c of this.children) c.walk(fn); }
  all() { const out = []; this.walk((n) => out.push(n)); return out; }
  querySelectorAll(sel) { const tags = sel.split(',').map((s) => s.trim().replace(/\[.*\]/, '').toUpperCase()); return this.all().filter((n) => n !== this && tags.includes(n.tagName)); }
}
function makeDocument() {
  const body = new Node('body'); const head = new Node('head'); const listeners = {};
  return {
    body, head, activeElement: null,
    createElement: (t) => new Node(t),
    getElementById: (id) => { let f = null; head.walk((n) => { if (!f && n.id === id) f = n; }); body.walk((n) => { if (!f && n.id === id) f = n; }); return f; },
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
  };
}

let hub, calls, doc, events, opened, blockTabs;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 1000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(3); } return !!fn(); }
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function resetHub(over) {
  hub = Object.assign({ attempt: null, status: 200, startAttempt: { state: 'starting' }, startAnswer: null }, over || {});
  calls = [];
}
global.fetch = async (url, init) => {
  const method = (init && init.method) || 'GET';
  calls.push({ url, method, body: init && init.body ? JSON.parse(init.body) : null });
  if (method === 'GET') return json(200, { canSignIn: true, signedIn: false, attempt: hub.attempt });
  if (hub.status === 403) return json(403, { ok: false, error: 'Sign in with an admin account in your browser to do this.' });
  if (url.endsWith('/start')) {
    if (hub.startAnswer) return json(200, hub.startAnswer);
    hub.attempt = Object.assign({ id: 'att-1' }, hub.startAttempt);
    return json(200, { ok: true, id: 'att-1', attempt: hub.attempt });
  }
  if (url.endsWith('/cancel')) { hub.attempt = { id: 'att-1', state: 'cancelled' }; return json(200, { ok: true, attempt: hub.attempt }); }
  return json(404, {});
};

let CS;
beforeEach(() => {
  doc = makeDocument();
  global.document = doc;
  events = [];
  opened = [];
  global.window = {
    dispatchEvent: (e) => { events.push(e.type); return true; },
    open: (url, target) => { if (blockTabs) return null; const t = { url, target, closed: false, replaced: [], location: { replace(u) { t.replaced.push(u); } }, close() { t.closed = true; } }; opened.push(t); return t; },
  };
  blockTabs = false;
  CS = require('../lib/ui-codex-signin');
  CS._reset();
  resetHub();
});

const all = () => doc.body.all();
const buttons = () => all().filter((n) => n.tagName === 'BUTTON' || (n.tagName === 'A' && n.getAttribute('href')));
const byLabel = (l) => buttons().find((b) => b.textContent === l);
const bodyText = () => doc.body.textContent;
const posts = (suffix) => calls.filter((c) => c.method === 'POST' && c.url.endsWith(suffix));

test('opening the panel starts the sign-in once, with a titled dialog', async () => {
  CS.openPanel({ pollMs: 5 });
  await until(() => posts('/start').length === 1);
  assert.equal(posts('/start').length, 1);
  assert.equal(posts('/start')[0].url, '/api/codex-signin/start');
  assert.deepEqual(posts('/start')[0].body, {}, 'the server picks the way; the panel does not force a code');
  assert.match(bodyText(), /Sign in to ChatGPT/);
  CS.openPanel({});   // one panel at a time
  await sleep(10);
  assert.equal(posts('/start').length, 1);
});

test('installing state says the client is being made ready', async () => {
  resetHub({ startAttempt: { state: 'installing' } });
  CS.openPanel({ pollMs: 5 });
  await until(() => /client ready on your computer/.test(bodyText()));
  assert.match(bodyText(), /Getting ChatGPT's client ready on your computer\.\.\./);
});

test('link state (tab blocked): the page button opens the link in a new tab, the code is big, Copy code, one line of help', async () => {
  blockTabs = true;
  resetHub({ startAttempt: { state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', finishesByItself: false } });
  CS.openPanel({ pollMs: 5 });
  await until(() => byLabel('Open the sign-in page'));
  const a = byLabel('Open the sign-in page');
  assert.equal(a.getAttribute('href'), 'https://auth.openai.com/codex/device');
  assert.equal(a.getAttribute('target'), '_blank');
  assert.match(a.getAttribute('rel'), /noopener/);
  const code = all().find((n) => n.className === 'gs-code');
  assert.equal(code.textContent, 'ABCD-1234');
  assert.ok(byLabel('Copy code'));
  assert.match(bodyText(), /Sign in with the ChatGPT account that has your plan and enter this code\./);
});

test('Copy code writes the code to the clipboard', async () => {
  const wrote = [];
  Object.defineProperty(global, 'navigator', { value: { clipboard: { writeText: (t) => { wrote.push(t); return Promise.resolve(); } } }, configurable: true });
  resetHub({ startAttempt: { state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' } });
  CS.openPanel({ pollMs: 5 });
  await until(() => byLabel('Copy code'));
  byLabel('Copy code').click();
  assert.deepEqual(wrote, ['ABCD-1234']);
});

test('a link that is not https is not offered; server text stays text', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'javascript:alert(1)', userCode: '<b>X</b>' } });
  CS.openPanel({ pollMs: 5 });
  await until(() => all().some((n) => n.className === 'gs-code'));
  assert.equal(byLabel('Open the sign-in page'), undefined);
  assert.equal(all().filter((n) => n.tagName === 'B').length, 0);
});

test('done shows the line and sends mm:chatgpt-signed-in once', async () => {
  resetHub({ startAttempt: { state: 'checking' } });
  CS.openPanel({ pollMs: 5 });
  await until(() => /Checking that ChatGPT answers/.test(bodyText()));
  hub.attempt = { id: 'att-1', state: 'done' };
  await until(() => /Signed in to ChatGPT\./.test(bodyText()));
  await sleep(40);
  assert.deepEqual(events, ['mm:chatgpt-signed-in']);
  assert.equal(calls.filter((c) => c.method === 'GET').length >= 1, true);
});

test('failed shows the server message and Try again, which starts a new attempt', async () => {
  hub.startAttempt = { state: 'failed', message: 'Turn on device code sign-in in your ChatGPT settings.' };
  CS.openPanel({ pollMs: 5 });
  await until(() => byLabel('Try again'));
  assert.match(bodyText(), /Turn on device code sign-in in your ChatGPT settings\./);
  assert.deepEqual(events, []);
  hub.startAttempt = { state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-9876' };
  byLabel('Try again').click();
  await until(() => posts('/start').length === 2 && byLabel('Open the sign-in page'));
  assert.equal(posts('/start').length, 2);
});

test('Close cancels a running attempt, with its id; closing a finished one does not', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' } });
  CS.openPanel({ pollMs: 5 });
  await until(() => byLabel('Close'));
  byLabel('Close').click();
  await until(() => posts('/cancel').length === 1);
  assert.deepEqual(posts('/cancel')[0].body, { id: 'att-1' });
  assert.equal(all().some((n) => n.getAttribute('role') === 'dialog'), false);

  resetHub({ startAttempt: { state: 'done' } });
  CS.openPanel({ pollMs: 5 });
  await until(() => /Signed in to ChatGPT/.test(bodyText()));
  byLabel('Close').click();
  await sleep(20);
  assert.equal(posts('/cancel').length, 0);
});

test('a non-admin (403) is told to sign in with an admin account and nothing is cancelled', async () => {
  resetHub({ status: 403 });
  CS.openPanel({ pollMs: 5 });
  await until(() => /admin account/.test(bodyText()));
  byLabel('Close').click();
  await sleep(20);
  assert.equal(posts('/cancel').length, 0);
});

test('busy: the running attempt is not adopted and never cancelled; Close sends no cancel', async () => {
  hub.attempt = { id: 'att-9', state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' };
  hub.startAnswer = { ok: false, reason: 'busy' };
  CS.openPanel({ pollMs: 5 });
  await until(() => /already running in another window/.test(bodyText()));
  assert.match(bodyText(), /A ChatGPT sign-in is already running in another window\. Finish it there, or close it and try again\./);
  assert.equal(all().some((n) => n.className === 'gs-code'), false, 'the other attempt\'s code is not shown');
  assert.equal(byLabel('Open the sign-in page'), undefined);
  assert.equal(calls.filter((c) => c.method === 'GET').length, 0, 'no polling of the other attempt');
  byLabel('Close').click();
  await sleep(20);
  assert.equal(posts('/cancel').length, 0);
  assert.equal(opened[0].closed, true, 'the blank tab is closed again');
});

test('the tab opens inside the click (blank), is pointed at the link with location.replace, and the "Didn\'t open?" line shows', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', mode: 'remote', finishesByItself: false } });
  CS.openPanel({ pollMs: 5 });
  assert.equal(opened.length, 1, 'opened synchronously, before any await');
  assert.deepEqual([opened[0].url, opened[0].target], ['', '_blank']);
  await until(() => opened[0].replaced.length === 1);
  assert.deepEqual(opened[0].replaced, ['https://auth.openai.com/codex/device']);
  assert.equal(byLabel('Open the sign-in page'), undefined, 'no button when the tab took the link');
  const again = byLabel('Open the ChatGPT sign-in page');
  assert.equal(again.getAttribute('href'), 'https://auth.openai.com/codex/device');
  assert.match(bodyText(), /Didn't open\? /);
  assert.equal(all().find((n) => n.className === 'gs-code').textContent, 'ABCD-1234');
});

test('a blocked tab (null) shows the Open the sign-in page button', async () => {
  blockTabs = true;
  resetHub({ startAttempt: { state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' } });
  CS.openPanel({ pollMs: 5 });
  await until(() => byLabel('Open the sign-in page'));
  assert.equal(opened.length, 0);
  assert.equal(byLabel('Open the sign-in page').getAttribute('href'), 'https://auth.openai.com/codex/device');
});

test('same computer: no code, one line, tab pointed; Use a code instead restarts with { useCode: true } in a fresh tab', async () => {
  resetHub({ startAttempt: { state: 'link', link: 'https://auth.openai.com/oauth/authorize?client_id=x&state=y', userCode: null, mode: 'local', finishesByItself: true } });
  CS.openPanel({ pollMs: 5 });
  await until(() => opened[0] && opened[0].replaced.length === 1);
  await until(() => /Finish signing in in the tab that opened\. This window updates by itself\./.test(bodyText()));
  assert.equal(all().some((n) => n.className === 'gs-code'), false);
  assert.equal(byLabel('Copy code'), undefined);
  assert.deepEqual(posts('/start').map((c) => c.body), [{}]);
  hub.startAttempt = { state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-9876', mode: 'remote', finishesByItself: false };
  byLabel('Use a code instead').click();
  assert.equal(opened.length, 2, 'a new tab opened inside that click');
  await until(() => all().some((n) => n.className === 'gs-code'));
  assert.deepEqual(posts('/start').map((c) => c.body), [{}, { useCode: true }]);
  assert.equal(all().find((n) => n.className === 'gs-code').textContent, 'WXYZ-9876');
  assert.equal(opened[0].closed, false, 'the pointed tab stays');
});

function idFetch(cancelAnswer) {
  const orig = global.fetch;
  let n = 0;
  const local = { id: 'att-1', state: 'link', link: 'https://auth.openai.com/oauth/authorize?client_id=x&state=y', userCode: null, mode: 'local', finishesByItself: true };
  const remote = { id: 'att-2', state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-9876', mode: 'remote', finishesByItself: false };
  let current = null;
  global.fetch = async (url, init) => {
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (method === 'GET') return json(200, { canSignIn: true, signedIn: false, attempt: current });
    if (url.endsWith('/start')) {
      n++;
      // busy while the first attempt is still running (as the engine answers)
      if (current && current.state === 'link') return json(200, { ok: false, reason: 'busy' });
      current = n === 1 ? local : remote;
      return json(200, { ok: true, id: current.id, attempt: current });
    }
    if (url.endsWith('/cancel')) {
      const a = cancelAnswer(body);
      if (a.status === 200 && current && current.id === body.id) current = { id: body.id, state: 'cancelled' };
      return json(a.status, a.body);
    }
    return json(404, {});
  };
  return () => { global.fetch = orig; };
}

test('Use a code instead cancels exactly the bound id, then starts with useCode, then binds the new id; Close cancels the new id', async () => {
  const restore = idFetch(() => ({ status: 200, body: { ok: true } }));
  try {
    CS.openPanel({ pollMs: 5 });
    await until(() => /Finish signing in in the tab/.test(bodyText()));
    byLabel('Use a code instead').click();
    assert.equal(opened.length, 2, 'new tab opened inside the click');
    await until(() => all().some((n) => n.className === 'gs-code'));
    assert.deepEqual(posts('/cancel').map((c) => c.body), [{ id: 'att-1' }]);
    assert.deepEqual(posts('/start').map((c) => c.body), [{}, { useCode: true }]);
    const order = calls.filter((c) => c.method === 'POST').map((c) => c.url.split('/').pop());
    assert.deepEqual(order, ['start', 'cancel', 'start']);
    assert.equal(all().find((n) => n.className === 'gs-code').textContent, 'WXYZ-9876');
    byLabel('Close').click();
    await until(() => posts('/cancel').length === 2);
    assert.deepEqual(posts('/cancel')[1].body, { id: 'att-2' });
  } finally { restore(); }
});

test('Use a code instead: a failing cancel keeps the original attempt bound, says so, and Close cancels the original', async () => {
  const restore = idFetch(() => ({ status: 500, body: { ok: false } }));
  try {
    CS.openPanel({ pollMs: 5 });
    await until(() => /Finish signing in in the tab/.test(bodyText()));
    byLabel('Use a code instead').click();
    await until(() => /Could not switch to a code; close this window and try again\./.test(bodyText()));
    assert.deepEqual(posts('/start').map((c) => c.body), [{}], 'no code attempt started');
    assert.equal(opened[1].closed, true, 'the extra tab is closed again');
    byLabel('Close').click();
    await until(() => posts('/cancel').length === 2);
    assert.deepEqual(posts('/cancel').map((c) => c.body), [{ id: 'att-1' }, { id: 'att-1' }]);
  } finally { restore(); }
});

test('a poll answering 401 or 403 stops polling, clears the code and link, and says the Maestro sign-in ended', async () => {
  for (const status of [401, 403]) {
    resetHub({ startAttempt: { state: 'link', link: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' } });
    const orig = global.fetch;
    let polls = 0, ended = false;
    global.fetch = async (url, init) => {
      if (((init && init.method) || 'GET') === 'GET' && ended) { polls++; return json(status, {}); }
      return orig(url, init);
    };
    CS.openPanel({ pollMs: 5 });
    await until(() => all().some((n) => n.className === 'gs-code'));
    ended = true;
    await until(() => /Your sign-in to your Maestro has ended\. Sign in again, then try once more\./.test(bodyText()));
    assert.equal(all().some((n) => n.className === 'gs-code'), false, 'code cleared ' + status);
    assert.equal(byLabel('Open the ChatGPT sign-in page') || byLabel('Open the sign-in page'), undefined, 'link cleared ' + status);
    const n = polls;
    await sleep(40);
    assert.equal(polls, n, 'polling stopped ' + status);
    byLabel('Close').click();
    await sleep(10);
    assert.equal(posts('/cancel').length, 0);
    global.fetch = orig;
    CS._reset();
  }
});

test('only OpenAI sign-in pages are opened: the page rule agrees with the engine on good and bad URLs', async () => {
  const engine = require('../lib/codex-signin');
  const good = ['https://auth.openai.com/codex/device', 'https://auth.openai.com/oauth/authorize?client_id=x'];
  const bad = ['https://auth.openai.com.evil.example/codex/device', 'https://evil.example/codex/device', 'http://auth.openai.com/codex/device',
    'https://auth.openai.com/other', 'https://u@auth.openai.com/codex/device', 'https://auth.openai.com:444/codex/device', 'javascript:alert(1)'];
  for (const u of good.concat(bad)) {
    resetHub({ startAttempt: { state: 'link', link: u, userCode: 'ABCD-1234' } });
    CS._reset();
    CS.openPanel({ pollMs: 5, tab: null });
    const want = engine.isCodexSignInLink(u);
    await until(() => all().some((n) => n.className === 'gs-code' || n.className === 'gs-err'));
    assert.equal(!!byLabel('Open the sign-in page'), want, u);
    if (want) assert.equal(byLabel('Open the sign-in page').getAttribute('href'), u);
  }
  assert.deepEqual(good.map(engine.isCodexSignInLink), [true, true]);
  assert.ok(bad.every((u) => !engine.isCodexSignInLink(u)));
});

test('healthButton: a Sign in to ChatGPT button that opens the panel; null with no document', async () => {
  const b = CS.healthButton({});
  assert.equal(b.textContent, 'Sign in to ChatGPT');
  assert.equal(posts('/start').length, 0);
  b.click();
  await until(() => posts('/start').length === 1);
  assert.equal(posts('/start').length, 1);
  CS._reset();
  delete global.document;
  assert.equal(CS.healthButton({}), null);
  global.document = doc;
});

test('wiring: both pages load it right after ui-claude-signin.js and the server serves it', () => {
  for (const f of ['index.html', 'mobile.html']) {
    assert.ok(read(f).includes('<script src="/ui-claude-signin.js"></script>\n  <script src="/ui-codex-signin.js"></script>'), f);
  }
  const sf = require('../lib/static-files');
  const src = read('lib/static-files.js');
  assert.match(src, /\['ui-codex-signin\.js', 'lib\/ui-codex-signin\.js'\]/);
  assert.ok(fs.existsSync(path.join(ROOT, 'lib/ui-codex-signin.js')));
  assert.ok(sf);
});
