'use strict';
// A call that must not run twice (first account, finish setup), re-sent after My Maestro was away, answered with the
// "already done" refusal: the Welcome page asks where setup stands instead of showing the refusal (lib/ui-restart-wait.js + welcome.html).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RW = require('../lib/ui-restart-wait');

const ROOT = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(ROOT, 'welcome.html'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const fastTimer = () => (fn) => setImmediate(fn);
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, clone() { return res(status, body); } });
const REFUSAL = { error: 'setup already done' };

// What welcome.html does with the answer of a call, as a small driver around the shared functions (same calls, same order).
async function pageHandles({ method, url, fetchSeq, stateAnswer }) {
  let n = 0; const asked = [];
  const r = await RW.retryFetch(url, { method }, { fetch: async () => { const x = fetchSeq[n++]; if (x instanceof Error) throw x; return x; }, setTimer: fastTimer() });
  const body = await r.json();
  const shown = { error: null, signin: null, routedTo: null };
  const handled = RW.isAlreadyDone(method, url, r.status, body) && r.hubResent === true;
  if (handled) {
    const out = await RW.settleAfterResend(async (u) => { asked.push(u); return stateAnswer; });
    if (out.kind === 'route') shown.routedTo = out.state;
    else if (out.kind === 'signin') shown.signin = RW.SIGNIN_SENTENCE;
    else shown.error = body.error;
  } else if (r.status !== 200) shown.error = body.error;
  return { shown, asked, flag: r.hubResent === true };
}

test('the server refusals matched are the ones the server really gives', () => {
  assert.match(server, /if \(hubAuth\.hasUsers\(\)\) return jsonResponse\(res, 403, \{ error: 'setup already done' \}\)/);
  assert.equal(RW.isAlreadyDone('POST', '/api/auth/setup', 403, REFUSAL), true);
  assert.equal(RW.isAlreadyDone('POST', '/api/auth/setup', 403, { error: 'setup_code' }), false, 'a wrong setup code is a real error');
  assert.equal(RW.isAlreadyDone('POST', '/api/auth/setup', 400, { error: 'login taken' }), false);
  assert.equal(RW.isAlreadyDone('GET', '/api/auth/setup', 403, REFUSAL), false);
  assert.equal(RW.isAlreadyDone('POST', '/api/chat', 403, REFUSAL), false);
});

test('retryFetch flags a response that came after an away spell, and only then', async () => {
  const away = await RW.retryFetch('/x', {}, { fetch: (() => { let i = 0; return async () => { if (i++ < 1) throw new TypeError('fetch failed'); return res(200, {}); }; })(), setTimer: fastTimer() });
  assert.equal(away.hubResent, true);
  const calm = await RW.retryFetch('/x', {}, { fetch: async () => res(200, {}), setTimer: fastTimer() });
  assert.equal(calm.hubResent, undefined);
});

test('re-sent account creation answered "already exists", signed in: routes via /api/welcome/state, no error', async () => {
  const state = { accounts: true, signedIn: true, isAdmin: true };
  const out = await pageHandles({ method: 'POST', url: '/api/auth/setup', fetchSeq: [new TypeError('fetch failed'), res(403, REFUSAL)], stateAnswer: { status: 200, body: state } });
  assert.deepEqual(out.asked, ['/api/welcome/state']);
  assert.equal(out.shown.error, null);
  assert.deepEqual(out.shown.routedTo, state);
});

test('re-sent after a 503 restarting answer counts as re-sent too', async () => {
  const out = await pageHandles({ method: 'POST', url: '/api/auth/setup', fetchSeq: [res(503, { restarting: true }), res(403, REFUSAL)], stateAnswer: { status: 200, body: { accounts: true, signedIn: true } } });
  assert.equal(out.shown.error, null);
});

test('account exists but this browser is not signed in: one plain sentence and the sign-in, no error', async () => {
  const out = await pageHandles({ method: 'POST', url: '/api/auth/setup', fetchSeq: [new TypeError('fetch failed'), res(403, REFUSAL)], stateAnswer: { status: 200, body: { accounts: true, signedIn: false } } });
  assert.equal(out.shown.error, null);
  assert.equal(out.shown.signin, 'Your account was created just before your Maestro restarted. Sign in to carry on.');
  assert.equal(out.shown.routedTo, null);
});

test('a refusal without a re-send keeps today\'s behaviour: the error is shown, setup state is not asked', async () => {
  const out = await pageHandles({ method: 'POST', url: '/api/auth/setup', fetchSeq: [res(403, REFUSAL)], stateAnswer: { status: 200, body: { accounts: true, signedIn: true } } });
  assert.equal(out.flag, false);
  assert.equal(out.shown.error, 'setup already done');
  assert.deepEqual(out.asked, []);
});

test('a re-send whose refusal is not "already done", or where no account exists, still shows the error', async () => {
  const a = await pageHandles({ method: 'POST', url: '/api/auth/setup', fetchSeq: [new TypeError('x'), res(403, { error: 'setup_code' })], stateAnswer: { status: 200, body: { accounts: true, signedIn: true } } });
  assert.equal(a.shown.error, 'setup_code');
  assert.deepEqual(a.asked, []);
  const b = await pageHandles({ method: 'POST', url: '/api/auth/setup', fetchSeq: [new TypeError('x'), res(403, REFUSAL)], stateAnswer: { status: 200, body: { accounts: false } } });
  assert.equal(b.shown.error, 'setup already done');
  const c = await pageHandles({ method: 'POST', url: '/api/auth/setup', fetchSeq: [new TypeError('x'), res(403, REFUSAL)], stateAnswer: { status: 0, body: {} } });
  assert.equal(c.shown.error, 'setup already done');
});

test('finish setup re-sent and refused as signed out: asks where setup stands', async () => {
  const out = await pageHandles({ method: 'POST', url: '/api/welcome/finish', fetchSeq: [new TypeError('x'), res(401, { error: 'sign in' })], stateAnswer: { status: 200, body: { accounts: true, signedIn: false } } });
  assert.equal(out.shown.signin, RW.SIGNIN_SENTENCE);
});

test('welcome.html wires it: api() reports the re-send, the account and finish calls use it, a spent code is dropped, no password stored', () => {
  assert.ok(page.includes('resent: r.hubResent === true'));
  assert.ok(page.includes("await settledAfterResend(res, 'POST', '/api/auth/setup', 'account-msg')"));
  assert.ok(page.includes("settledAfterResend(res, 'POST', '/api/welcome/finish')"));
  assert.ok(page.includes("RW.settleAfterResend((u) => api('GET', u))"));
  assert.ok(page.includes("location.href = '/login?next=' + encodeURIComponent('/welcome')"), 'the Sign in button carries no typed value (showSignInOnly)');
  const fn = page.slice(page.indexOf('async function settledAfterResend'), page.indexOf('let awayButton'));
  assert.ok(!/password|a-pass|a-email|setItem\(/.test(fn), 'nothing typed is read or stored there');
  // storage writes in the whole page: only the setup code, the non-secret draft (name/email) and the kiosk flag
  for (const m of page.matchAll(/(?:sessionStorage|localStorage)\.setItem\(([^,]+),/g)) assert.ok(/mm-setup-code|DRAFT_KEY|mm-kiosk/.test(m[1]), 'stored: ' + m[1]);
  assert.ok(!/DRAFT_IDS\s*=\s*\[[^\]]*pass/.test(page));
});
