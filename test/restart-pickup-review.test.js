'use strict';
// Restart pick-up review r1 fixes: B1 (the away reload only for a page-start check that found My Maestro away, with the boot-id path's busy test),
// G1 (one-time sign-in calls are never re-sent after a network error), G2 (502 / 504 on reads and writes), G3 (a GET body cut after the headers is read again).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const RW = require('../lib/ui-restart-wait');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const fastTimer = (log) => (fn, ms) => { log.push(ms); setImmediate(fn); };
const res = (status, body, extra) => ({ status, ok: status >= 200 && status < 300, json: async () => body, clone() { return res(status, body, extra); }, ...(extra || {}) });

// ── B1 ────────────────────────────────────────────────────────────────────────────────────────────────
// the page's hubAwayWatch in a fake browser: the watcher answers as scripted (and calls an onBack the old code passed in, like the real one)
function awayEnv(file, extra) {
  const src = read(file);
  const code = file === 'app.js'
    ? src.slice(src.indexOf('let hubAwayWatcher = null'), src.indexOf('let hubEventSource'))
    : src.slice(src.indexOf('let hubAwayWatcher = null'), src.indexOf('let esLastEventAt'));
  const script = { checks: [] };
  const env = { reloads: 0, timeouts: 0 };
  const ctx = {
    window: {
      HubRestartWait: { awayWatcher: (o) => ({ check: async () => { const away = script.checks.shift() === true; if (away && o.onBack) o.onBack(); return away; } }) },
    },
    location: { reload() { env.reloads++; } },
    hubUpdateShow() {}, hubUpdateHide() {}, hubResendKept() {},
    hubKept: [],
    chats: {}, streams: new Set(), reattaches: new Set(), typingNow: () => false,
    dialogGuard: { hasChanges: () => false },
    document: { querySelectorAll: () => [], getElementById: () => null },
    setTimeout: () => { env.timeouts++; return 0; },
    Date, String, Array, Object, Promise,
    ...(extra || {}),
  };
  vm.createContext(ctx);
  const api = vm.runInContext(`(function () { ${code}\nreturn { watch: hubAwayWatch }; })()`, ctx);
  return { ...api, script, env, ctx };
}

for (const file of ['app.js', 'mobile.js']) {
  test(`${file}: a stream break after a healthy page start never reloads (the page-start check found nothing wrong)`, async () => {
    const e = awayEnv(file);
    e.script.checks = [false, true];   // the first check: My Maestro was there; the later one (stream break): away, then back
    e.watch(true); await tick();
    e.watch(false); await tick();
    assert.equal(e.env.reloads, 0);
  });

  test(`${file}: a page-start check that found My Maestro away reloads once it is back (nothing busy)`, async () => {
    const e = awayEnv(file);
    e.script.checks = [true];
    e.watch(true); await tick();
    assert.equal(e.env.reloads, 1);
  });

  test(`${file}: the away reload waits while the page is busy (same test as the boot-id reload)`, async () => {
    const busy = file === 'app.js'
      ? [{ chats: { a: { controller: {} } } }, { dialogGuard: { hasChanges: () => true } }, { hubKept: ['kept'] }]
      : [{ streams: new Set([1]) }, { reattaches: new Set([1]) }, { typingNow: () => true }, { dialogGuard: { hasChanges: () => true } }, { hubKept: ['kept'] }];
    for (const extra of busy) {
      const e = awayEnv(file, extra);
      e.script.checks = [true];
      e.watch(true); await tick();
      assert.equal(e.env.reloads, 0, JSON.stringify(Object.keys(extra)));
      assert.ok(e.env.timeouts >= 1, 'it looks again later');
    }
  });
}

// ── G2 / G3: the helper ────────────────────────────────────────────────────────────────────────────────
test('G2: a GET answered 502, 504 or 503 (any body) is away and retried; a write is not re-sent on a 502 / 504', async () => {
  let n = 0; const waits = [];
  const seq = [res(502, {}), res(504, {}), res(503, { error: 'busy' }), res(200, { ok: true })];
  const r = await RW.retryFetch('/api/welcome/state', {}, { fetch: async () => seq[n++], setTimer: fastTimer(waits) });
  assert.equal(r.status, 200); assert.equal(n, 4); assert.deepEqual(waits, [1000, 2000, 4000]);
  // a write without noResend: only 503 { restarting } is re-sent; a 502 / 504 is the answer
  for (const s of [502, 504]) {
    let c = 0;
    const w = await RW.retryFetch('/x', { method: 'POST' }, { fetch: async () => { c++; return res(s, {}); }, setTimer: fastTimer([]) });
    assert.equal(w.status, s); assert.equal(c, 1);
  }
});

test('G2: a write with noResend answered 502 / 504 is treated like a network error: never sent again', async () => {
  for (const s of [502, 504]) {
    let c = 0;
    await assert.rejects(RW.retryFetch('/api/auth/totp/verify', { method: 'POST' }, { noResend: true, fetch: async () => { c++; return res(s, {}); }, setTimer: fastTimer([]) }), (e) => e.hubFatal === true);
    assert.equal(c, 1);
  }
  // ... but a 503 { restarting } (not received) is still waited out and sent again
  let n = 0;
  const r = await RW.retryFetch('/x', { method: 'POST' }, { noResend: true, fetch: async () => (++n < 3 ? res(503, { restarting: true }) : res(200, {})), setTimer: fastTimer([]) });
  assert.equal(r.status, 200); assert.equal(n, 3);
});

test('G3: a GET whose body is cut after the headers is read again inside the retry (parseJson), not answered with {}', async () => {
  let calls = 0, jsonCalls = 0; const waits = [];
  const mk = () => ({ status: 200, ok: true, json: async () => { jsonCalls++; if (jsonCalls === 1) throw new TypeError('terminated'); return { accounts: true }; }, clone: mk });
  const r = await RW.retryFetch('/api/welcome/state', {}, { parseJson: true, fetch: async () => { calls++; return mk(); }, setTimer: fastTimer(waits) });
  assert.equal(calls, 2); assert.deepEqual(waits, [1000]);
  assert.deepEqual(r.hubJson, { accounts: true });
  // a failed answer that is not JSON (a 404 page) is not retried for ever
  let c = 0;
  const bad = await RW.retryFetch('/x', {}, { parseJson: true, fetch: async () => { c++; return { status: 404, ok: false, json: async () => { throw new Error('html'); }, clone() { return this; } }; }, setTimer: fastTimer([]) });
  assert.equal(bad.status, 404); assert.equal(c, 1);
});

test('G3: welcome.html api() asks for parseJson on every GET and uses what was read inside the retry', () => {
  const src = read('welcome.html');
  assert.match(src, /parseJson: method === 'GET'/);
  assert.match(src, /if \(r\.hubJson !== undefined\) j = r\.hubJson;/);
  assert.match(src, /parseJson: !!o\.parseJson/);
});

// ── G1: login.html in a fake browser ────────────────────────────────────────────────────────────────────
function loginEnv({ search = '', handlers }) {
  const html = read('login.html');
  const start = html.lastIndexOf('<script>\n(function () {');
  const code = html.slice(start + '<script>\n'.length, html.indexOf('</script>', start));
  const els = {};
  const mkEl = (id) => {
    const el = { id, style: {}, value: '', checked: false, textContent: '', className: '', disabled: false, dataset: {}, listeners: {}, classList: { toggle() {}, remove() {} },
      addEventListener(t, f) { this.listeners[t] = f; }, focus() {}, select() {}, setAttribute() {}, removeAttribute() {}, remove() {}, replaceChildren() {}, prepend() {},
      querySelector() { return mkEl('child'); } };
    return el;
  };
  const document = { getElementById: (id) => (els[id] = els[id] || mkEl(id)), querySelectorAll: () => [], querySelector: () => null, createElement: () => mkEl('new'), body: { prepend() {} }, title: '' };
  const log = [];
  const env = { posts: [], loc: { search, pathname: search ? '/invite' : '/login', origin: 'http://x', href: '', replace(u) { env.replaced = u; } } };
  const fetch = async (url, init) => {
    log.push((init && init.method || 'GET') + ' ' + url);
    if (init && init.method === 'POST') env.posts.push(url);
    return handlers(url, init, env);
  };
  const ctx = { document, location: env.loc, fetch, URL, URLSearchParams, encodeURIComponent, setTimeout, clearTimeout, JSON, Promise, Date, String, Object, Array, console, Error, TypeError };
  globalThis.fetch = fetch;   // the helper (loaded here, outside the fake page) calls the global fetch: this test file's process only
  ctx.window = ctx; ctx.HubRestartWait = RW; ctx.hubTwoFactor = { TEXT: {} };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  // (an element is made when the page or the test first asks for it)
  return { els: new Proxy(els, { get: (t, id) => document.getElementById(id) }), env, log, document };
}
const submit = async (e, id) => { await e.els[id].listeners.submit({ preventDefault() {} }); };

test('G1: a two-factor code is sent once; after a network error the page asks the status: signed in -> carries on', async () => {
  const e = loginEnv({ handlers: (url, init, env) => {
    if (url === '/api/auth/status') return res(200, { signedIn: env.posts.length > 0, pendingTotp: false });
    if (url === '/api/auth/totp/verify') throw new TypeError('fetch failed');
    return res(404, {});
  } });
  await tick();
  e.els['totp-code'].value = '123456';
  await submit(e, 'f-totp');
  assert.deepEqual(e.env.posts, ['/api/auth/totp/verify']);   // once
  assert.equal(e.env.loc.href, '/');
});

test('G1: a two-factor code lost to a restart and not applied: the plain sentence, the form stays, the code is not re-sent', async () => {
  const e = loginEnv({ handlers: (url) => {
    if (url === '/api/auth/status') return res(200, { signedIn: true, pendingTotp: true });
    throw new TypeError('fetch failed');
  } });
  await tick();
  e.els['totp-code'].value = '123456';
  await submit(e, 'f-totp');
  assert.deepEqual(e.env.posts, ['/api/auth/totp/verify']);
  assert.equal(e.els['totp-error'].textContent, 'Your Maestro restarted while you were signing in. Please try again.');
  assert.equal(e.env.loc.href, '');
});

test('G1: an invite accepted but the answer lost, browser not signed in: the sign-in sentence and the sign-in form', async () => {
  let used = false;
  const e = loginEnv({ search: '?token=abc', handlers: (url, init, env) => {
    if (url.startsWith('/api/auth/invite?')) return used ? res(404, { ok: false, used: true, error: 'This invite link is invalid or has expired' }) : res(200, { ok: true, invite: { login: 'a@example.test', name: 'A', role: 'member' } });
    if (url === '/api/auth/invite/accept') { used = true; throw new TypeError('fetch failed'); }
    if (url === '/api/auth/status') return res(200, { signedIn: false });
    return res(404, {});
  } });
  await tick(); await tick();
  e.els['invite-name'].value = 'A'; e.els['invite-password'].value = 'x'; e.els['invite-password2'].value = 'x';
  await submit(e, 'f-invite');
  assert.deepEqual(e.env.posts, ['/api/auth/invite/accept']);
  // changed (r3): a revoked invitation has no record either, so the words no longer claim the account exists
  assert.equal(e.els['login-error'].textContent, 'Your Maestro restarted while you were signing in. If your account was created, sign in below; if not, ask for a new invitation.');
});

test('G1: the sign-in, code and invite calls use noResend; a 503 restarting is still waited out', () => {
  const src = read('login.html');
  assert.match(src, /post\('\/api\/auth\/login', \{ login, password \}, true\)/);
  assert.match(src, /post\('\/api\/auth\/totp\/verify', [^\n]*, true\)/);
  assert.match(src, /post\('\/api\/auth\/invite\/accept', \{ token, password, name \}, true\)/);
  assert.match(src, /noResend: !!\(o && o\.noResend\)/);
  assert.match(src, /Your Maestro restarted while you were signing in\. Please try again\./);
});

test('G1: welcome.html: the account and two-factor confirm are one-time calls with the settle sentences', () => {
  const src = read('welcome.html');
  assert.match(src, /api\('POST', '\/api\/auth\/setup', [^\n]*, true\)/);
  assert.match(src, /api\('POST', '\/api\/auth\/totp\/confirm', [^\n]*, true\)/);
  assert.match(src, /Your Maestro restarted before the code was checked\. Please enter a new code\./);
  assert.match(src, /RW\.SIGNIN_SENTENCE/);
  assert.match(src, /async function stateAfterNetworkError\(\)/);
});

// ── r2 fixes ──────────────────────────────────────────────────────────────────────────────────────────
const inviteHandlers = ({ status, inviteAnswer }) => (url, init) => {
  if (url.startsWith('/api/auth/invite?')) return inviteAnswer ? inviteAnswer() : res(200, { ok: true, invite: { login: 'a@example.test', name: 'A', role: 'admin' } });
  if (url === '/api/auth/invite/accept') throw new TypeError('fetch failed');
  if (url === '/api/auth/status') return res(200, status);
  return res(404, {});
};
async function lostInvite(opts) {
  const e = loginEnv({ search: '?token=abc', handlers: inviteHandlers(opts) });
  await tick(); await tick();
  e.els['invite-name'].value = 'A'; e.els['invite-password'].value = 'x'; e.els['invite-password2'].value = 'x';
  await submit(e, 'f-invite');
  return e;
}

test('r2-2: a lost invite answer for a signed-in admin without two-factor shows the two-factor offer before the destination', async () => {
  const e = await lostInvite({ status: { signedIn: true, pendingTotp: false, user: { id: 'u1', role: 'admin', totpEnabled: false } } });
  assert.equal(e.env.loc.href, '');   // not sent on yet
  assert.equal(e.els.loading.style.display, 'none');   // a form is shown: the offer
});

test('r2-2: a lost invite answer for a member, or an admin with two-factor on, goes straight on', async () => {
  const m = await lostInvite({ status: { signedIn: true, pendingTotp: false, user: { id: 'u1', role: 'member', totpEnabled: false } } });
  assert.equal(m.env.loc.href, '/');
  const a = await lostInvite({ status: { signedIn: true, pendingTotp: false, user: { id: 'u1', role: 'admin', totpEnabled: true } } });
  assert.equal(a.env.loc.href, '/');
});

test('r2-3: a failed invite lookup (500, or 404 expired) is unknown: the invite form with the restart sentence, not "created"', async () => {
  for (const inviteAnswer of [() => res(500, { error: 'boom' }), () => res(404, { ok: false, error: 'This invite link is invalid or has expired' }), () => res(200, { ok: false })]) {   // (a lookup that cannot connect is waited out by the helper, so it is not scripted here)
    let accepted = false;
    const e = loginEnv({ search: '?token=abc', handlers: (url, init) => {
      if (url.startsWith('/api/auth/invite?')) return accepted ? inviteAnswer() : res(200, { ok: true, invite: { login: 'a@example.test', name: 'A', role: 'member' } });
      if (url === '/api/auth/invite/accept') { accepted = true; throw new TypeError('fetch failed'); }
      if (url === '/api/auth/status') return res(200, { signedIn: false });
      return res(404, {});
    } });
    await tick(); await tick();
    e.els['invite-name'].value = 'A'; e.els['invite-password'].value = 'x'; e.els['invite-password2'].value = 'x';
    await submit(e, 'f-invite');
    assert.equal(e.els['invite-error'].textContent, 'Your Maestro restarted while you were signing in. Please try again.');
    assert.equal(e.els['login-error'].textContent, '');
  }
});

test('r2-3: the server says an invite is used up only when no record is left (used: true)', () => {
  const src = read('server.js');
  assert.match(src, /404, \{ ok: false, used: hubAuth\.inviteUsedUp\(token\)/);
  assert.match(read('lib/auth.js'), /function inviteUsedUp\(token\)/);
});

test('r2-1: welcome.html: a lost two-factor answer with two-factor on shows the recovery notice, not straight to the AI', () => {
  const src = read('welcome.html');
  const h = src.slice(src.indexOf("$('f-totp').addEventListener('submit'"), src.indexOf("$('codes-copy')"));
  assert.doesNotMatch(h, /s\.totp\) \{ state = s; return startAi\(\); \}/);
  assert.match(h, /show\('s-recovery-lost'/);
  assert.match(src, /<section id="s-recovery-lost">/);
  assert.match(src, /Two-factor is on, but your Maestro restarted before your recovery codes were shown\. Make new ones now: enter your password and a code from your app\./);   // changed (r3): the step makes new codes in place
  assert.match(src, /\$\('recovery-lost-go'\)\.addEventListener\('click', \(\) => startAi\(\)\)/);
});

test('welcome.html: finishSetup opens the main page on a 200 even after a re-send; only a refusal is settled', () => {
  const src = read('welcome.html');
  const from = src.indexOf('async function finishSetup(how)');
  const h = src.slice(from, src.indexOf('\n  }\n', from));
  const ok = h.indexOf('res.status === 200');
  const settle = h.indexOf('settledAfterResend(');
  assert.ok(ok > 0 && h.slice(ok, ok + 60).includes('return true'), 'a 200 returns true');
  assert.ok(settle > ok, 'the 200 check comes before the settle');
});

test('welcome.html: a broken event stream runs the shared away watcher on a route allowed before sign-in; a 10 s visible-tab check backs it', () => {
  const src = read('welcome.html');
  assert.match(src, /RW\.awayWatcher\(\{ url: '\/api\/welcome\/state'/);
  assert.match(src, /source\.onerror = \(\) => \{ welcomeAwayCheck\(\);/);
  assert.match(src, /setInterval\(\(\) => \{ if \(document\.visibilityState === 'visible'\) welcomeAwayCheck\(\); \}, 10000\)/);
});

test('r2-4: welcome.html: the account and confirm buttons stay disabled until the settle returns', () => {
  const src = read('welcome.html');
  for (const [from, to] of [["$('f-account').addEventListener('submit'", 'Step 1b'], ["$('f-totp').addEventListener('submit'", "$('codes-copy')"]]) {
    const h = src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
    const settle = h.indexOf('await stateAfterNetworkError()');
    const firstEnable = h.indexOf('btn.disabled = false');
    assert.ok(settle > 0 && firstEnable > settle, `${from}: re-enabled before the settle`);
  }
});
