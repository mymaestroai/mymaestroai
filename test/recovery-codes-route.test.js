'use strict';
// New recovery codes while two-factor stays on (lib/auth totpNewRecoveryCodes, POST /api/auth/totp/recovery-codes), the lost-answer step on the
// Welcome page, the Settings buttons, and the sign-in page's skip path / neutral sentence after a lost invitation answer (first-run loading r3).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('recovery-codes-route-iso-');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-codes-route-'));
process.env.HUB_AUTH_DIR = TMP;
const A = require(path.join(ISO.lib, 'auth'));
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const access = require(path.join(ROOT, 'lib', 'access'));

const T0 = Date.parse('2026-01-01T00:00:00Z');
const PW = 'correct horse battery staple';
function fresh() {
  const dir = fs.mkdtempSync(path.join(TMP, 'a-'));
  const clock = { t: T0 };
  const auth = A.createAuth({ dataDir: dir, now: () => clock.t, log: () => {} });
  const u = auth.createUser({ login: 'owner@example.com', password: PW }).user;
  const b = auth.totpBegin(u.id);
  const c = auth.totpConfirm(u.id, A.totpCode(b.secret, { now: clock.t }));
  assert.ok(c.ok);
  clock.t += 30000;
  return { auth, clock, id: u.id, secret: b.secret, recovery: c.recoveryCodes };
}

test('lib: new recovery codes keep two-factor on, have the same format and count, and the old codes stop working', () => {
  const { auth, id, secret, recovery } = fresh();
  const r = auth.totpNewRecoveryCodes(id);
  assert.ok(r.ok);
  assert.strictEqual(r.recoveryCodes.length, recovery.length);
  assert.strictEqual(r.recoveryCodes.length, 10);
  for (const c of r.recoveryCodes) assert.match(c, /^[0-9a-f]{4}-[0-9a-f]{4}$/);
  assert.ok(r.recoveryCodes.every(c => !recovery.includes(c)));
  const u = auth.getUser(id);
  assert.strictEqual(u.totp.enabled, true);   // two-factor stays on
  assert.ok(u.totp.secretEnc);
  assert.strictEqual(u.recovery.length, 10);
  assert.strictEqual(auth.totpCheck(id, r.recoveryCodes[0]).ok, true);   // a new one signs in once
  assert.strictEqual(auth.totpCheck(id, r.recoveryCodes[0]).ok, false);
  assert.strictEqual(auth.totpCheck(id, recovery[0]).ok, false, 'an old code is invalid');   // (one wrong code each: five in a row would lock the account)
  assert.strictEqual(auth.totpCheck(id, r.recoveryCodes[1]).ok, true);
  assert.strictEqual(auth.totpCheck(id, recovery[1]).ok, false, 'an old code is invalid');
  assert.strictEqual(auth.getUser(id).recovery.indexOf(require('crypto').createHash('sha256').update(recovery[2].toLowerCase()).digest('hex')), -1, 'no old hash is kept');
  assert.ok(secret);
  assert.ok(auth.auditRecent(100).some(a => a.action === 'totp.recovery.renewed'));
});

test('lib: nothing is made while two-factor is off', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'b-'));
  const auth = A.createAuth({ dataDir: dir, now: () => T0, log: () => {} });
  const u = auth.createUser({ login: 'plain@example.com', password: PW }).user;
  const r = auth.totpNewRecoveryCodes(u.id);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.recoveryCodes, undefined);
  assert.strictEqual(auth.getUser(u.id).totp, null);
  assert.strictEqual(auth.totpNewRecoveryCodes('u_nope').ok, false);
});

function route() {
  const server = read('server.js');
  const from = server.indexOf("pathname === '/api/auth/totp/recovery-codes'");
  assert.ok(from > 0, 'the route exists');
  return server.slice(from, server.indexOf("pathname === '/api/auth/totp/disable'", from));
}

test('server: the route needs the password AND a current authenticator code; a recovery code is refused and not counted as a code', () => {
  const r = route();
  assert.ok(r.includes("req.method === 'POST'"));
  const pw = r.indexOf('hubAuth.login(u.login, b.password).ok');
  const recFmt = r.indexOf('[0-9a-fA-F]{4}-[0-9a-fA-F]{4}');
  const check = r.indexOf('hubAuth.totpCheck(u.id, code)');
  const make = r.indexOf('hubAuth.totpNewRecoveryCodes(u.id)');
  assert.ok(pw > 0 && recFmt > pw && check > recFmt && make > check, 'password, then recovery-code refusal, then the code check, then the new codes');
  assert.ok(r.includes("jsonResponse(res, 401, { error: 'password check failed' })"));
  assert.ok(/return jsonResponse\(res, 403, \{ error: 'Enter a code from your authenticator app, not a recovery code\.' \}\)/.test(r.slice(recFmt - 80, check)));
  // the same lock answer as disable: a wrong code is counted by totpCheck, a locked account answers 429
  assert.ok(r.includes("(t && t.locked) ? 429 : 403"));
  assert.ok(r.includes("'That two-factor code is not right.'"));
  assert.ok(!r.includes('totpDisable'), 'two-factor is never turned off by it');
  assert.ok(!r.includes('hubAuth.totpConfirm'));
});

test('server: the route is session-only, like totp/disable', () => {
  assert.deepStrictEqual(access.classifyRoute('/api/auth/totp/recovery-codes', 'POST'), { kind: 'session' });
  assert.deepStrictEqual(access.classifyRoute('/api/auth/totp/recovery-codes', 'POST'), access.classifyRoute('/api/auth/totp/disable', 'POST'));
  assert.ok(access.SESSION_EXACT.has('/api/auth/totp/recovery-codes'));
  assert.strictEqual(access.tokenAllows({ scopes: ['chat', 'read', 'agents', 'files', 'admin'] }, '/api/auth/totp/recovery-codes', 'POST').ok, false, 'no token scope reaches it');
});

test('lib: a wrong code is counted and locks like the other checks (the route reuses totpCheck)', () => {
  const { auth, id } = fresh();
  let r;
  for (let i = 0; i < A.TOTP_MAX_FAILS; i++) r = auth.totpCheck(id, '000000');
  assert.strictEqual(r.locked, true);
  assert.strictEqual(auth.totpCheck(id, '000000').locked, true);
  assert.strictEqual(auth.getUser(id).recovery.length, 10, 'a refused attempt changes nothing');
});

test('Welcome: the lost-answer step offers the new codes in place', () => {
  const src = read('welcome.html');
  const sec = src.slice(src.indexOf('<section id="s-recovery-lost">'), src.indexOf('</section>', src.indexOf('<section id="s-recovery-lost">')));
  assert.ok(sec.includes('Two-factor is on, but your Maestro restarted before your recovery codes were shown. Make new ones now: enter your password and a code from your app.'));
  assert.ok(!sec.includes('turn two-factor off and on again'));
  assert.ok(/<input type="password" data-eye id="rn-password"/.test(sec) && /id="rn-code"/.test(sec));
  assert.ok(sec.includes('Make new recovery codes</button>'));
  const js = src.slice(src.indexOf("$('f-recovery-new').addEventListener('submit'"), src.indexOf("$('codes-copy').addEventListener"));
  assert.ok(js.includes("api('POST', '/api/auth/totp/recovery-codes', body, true)"));   // changed on purpose (review r4): sent once
  assert.ok(js.indexOf("$('rn-password').value = ''") > 0 && js.indexOf("$('rn-password').value = ''") < js.indexOf("api('POST'"), 'the password field is cleared before it is sent');
  assert.ok(js.includes("say('rn-msg', errText(res,"), 'an error from the route is shown');
  assert.ok(js.includes('showRecoveryCodes(res.body.recoveryCodes'), 'success shows the codes');
  // the same code layout, copy and save controls as the normal step, then Continue to startAi()
  const show = src.slice(src.indexOf('function showRecoveryCodes('), src.indexOf("$('f-recovery-new')"));
  assert.ok(show.includes("$('codes').replaceChildren(") && show.includes("show('s-recovery', 1)"));
  assert.ok(src.includes("$('codes-go').addEventListener('click', async () => {"));
  assert.ok(!/localStorage|sessionStorage/.test(js), 'nothing typed is stored');
});

test('Settings: desktop and phone have Make new recovery codes next to the two-factor controls, with the same words and the own-401 rule', () => {
  for (const f of ['app.js', 'mobile.js']) {
    const src = read(f);
    assert.ok(src.includes('Make new recovery codes'), f);
    assert.ok(src.includes("authPost('/api/auth/totp/recovery-codes', { password, code })"), f);
    assert.ok(src.includes('Lost your recovery codes? Make new ones: enter your password and a code from your app. The old codes stop working.'), f);
    const fn = src.slice(src.indexOf('async function makeNewRecoveryCodes'), src.indexOf('function copyRecoveryCodes'));
    assert.ok(fn.indexOf("pwEl.value = ''") > 0 && fn.indexOf("pwEl.value = ''") < fn.indexOf('authPost('), f + ': the password field is cleared before sending');
    assert.ok(src.includes("'/api/auth/totp/recovery-codes'"));
  }
  assert.ok(read('app.js').includes("p === '/api/auth/totp/recovery-codes'"), 'a wrong password does not sign the page out');
  assert.ok(/OWN_401 = \[[^\]]*'\/api\/auth\/totp\/recovery-codes'/.test(read('mobile.js')));
  // shown for an admin whose two-factor is required, too (no turn-off controls there)
  const app = read('app.js');
  const paint = app.slice(app.indexOf('function paintTwoFactor('), app.indexOf('} else {', app.indexOf('function paintTwoFactor(')));
  assert.ok(paint.indexOf('sec-2fa-newcodes') > paint.indexOf('adminLocked ?') + 100, 'the new-codes block is outside the adminLocked branch');
});

// ── sign-in page: the skip path and the neutral sentence ──
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, clone() { return res(status, body); } });
const tick = () => new Promise((r) => setImmediate(r));
function loginEnv({ search = '', handlers }) {
  const html = read('login.html');
  const start = html.lastIndexOf('<script>\n(function () {');
  const code = html.slice(start + '<script>\n'.length, html.indexOf('</script>', start));
  const els = {};
  const mkEl = (id) => ({ id, style: {}, value: '', checked: false, textContent: '', className: '', disabled: false, dataset: {}, listeners: {}, classList: { toggle() {}, remove() {} },
    addEventListener(t, f) { this.listeners[t] = f; }, focus() {}, select() {}, setAttribute() {}, removeAttribute() {}, remove() {}, replaceChildren() {}, prepend() {}, querySelector() { return mkEl('child'); } });
  const document = { getElementById: (id) => (els[id] = els[id] || mkEl(id)), querySelectorAll: () => [], querySelector: () => null, createElement: () => mkEl('new'), body: { prepend() {} }, title: '' };
  const env = { posts: [], skipOpts: null, loc: { search, pathname: '/invite', origin: 'http://x', href: '', replace(u) { env.replaced = u; } } };
  const fetch = async (url, init) => { if (init && init.method === 'POST') env.posts.push({ url, body: init.body }); return handlers(url, init, env); };
  const ctx = { document, location: env.loc, fetch, URL, URLSearchParams, encodeURIComponent, setTimeout, clearTimeout, JSON, Promise, Date, String, Object, Array, console, Error, TypeError };
  globalThis.fetch = fetch;
  ctx.window = ctx;
  ctx.HubRestartWait = require(path.join(ROOT, 'lib', 'ui-restart-wait'));
  ctx.hubTwoFactor = { TEXT: {}, skipOutcome: () => ({ kind: 'ok' }), buildWarning: (d, o) => { env.skipOpts = o; return { focusFirst() {}, askPassword() {} }; } };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { els: new Proxy(els, { get: (t, id) => document.getElementById(id) }), env };
}
async function lostAdminInvite({ me }) {
  const e = loginEnv({ search: '?token=abc', handlers: (url) => {
    if (url.startsWith('/api/auth/invite?')) return res(200, { ok: true, invite: { login: 'a@example.test', name: 'A', role: 'admin' } });
    if (url === '/api/auth/invite/accept') throw new TypeError('fetch failed');
    if (url === '/api/auth/status') return res(200, { signedIn: true, pendingTotp: false, user: { id: 'u1', role: 'admin', totpEnabled: false } });
    if (url === '/api/me') return me();
    return res(200, { ok: true });
  } });
  await tick(); await tick();
  e.els['invite-name'].value = 'A'; e.els['invite-password'].value = 'x'; e.els['invite-password2'].value = 'x';
  await e.els['f-invite'].listeners.submit({ preventDefault() {} });
  await e.els['tf-skip'].listeners.click();
  return e;
}

test('login: after a lost invitation answer with two-factor REQUIRED, Skip anyway makes the skip call', async () => {
  for (const me of [() => res(200, { admin2faRequired: true }), () => res(200, {}), () => res(500, {})]) {   // required, not said, cannot be read: all count as required
    const e = await lostAdminInvite({ me });
    assert.ok(e.env.skipOpts, 'the warning is shown');
    assert.strictEqual(e.env.skipOpts.alreadyOptional, false);
    await e.env.skipOpts.onSkip('pw');
    const skip = e.env.posts.filter(p => p.url === '/api/security/admin-2fa/skip');
    assert.strictEqual(skip.length, 1, 'the skip call is made');
    assert.deepStrictEqual(JSON.parse(skip[0].body), { confirm: true, password: 'pw' });
    assert.strictEqual(e.env.loc.href, '/');
  }
});

test('login: when two-factor is already optional the skip only carries on', async () => {
  const e = await lostAdminInvite({ me: () => res(200, { admin2faRequired: false }) });
  assert.strictEqual(e.env.skipOpts.alreadyOptional, true);
  await e.env.skipOpts.onSkip();
  assert.strictEqual(e.env.posts.filter(p => p.url === '/api/security/admin-2fa/skip').length, 0);
  assert.strictEqual(e.env.loc.href, '/');
});

test('login: a used-up or revoked invitation (no record) gets the neutral sentence, not a claim that the account exists', async () => {
  const e = loginEnv({ search: '?token=abc', handlers: (() => { let accepted = false; return (url) => {
    if (url.startsWith('/api/auth/invite?')) return accepted ? res(404, { ok: false, used: true }) : res(200, { ok: true, invite: { login: 'a@example.test', name: 'A', role: 'member' } });
    if (url === '/api/auth/invite/accept') { accepted = true; throw new TypeError('fetch failed'); }
    if (url === '/api/auth/status') return res(200, { signedIn: false });
    return res(404, {});
  }; })() });
  await tick(); await tick();
  e.els['invite-name'].value = 'A'; e.els['invite-password'].value = 'x'; e.els['invite-password2'].value = 'x';
  await e.els['f-invite'].listeners.submit({ preventDefault() {} });
  assert.strictEqual(e.els['login-error'].textContent, 'Your Maestro restarted while you were signing in. If your account was created, sign in below; if not, ask for a new invitation.');
  assert.ok(!/was created just before/.test(read('login.html')));
});

test('r4: the route checks the browser session again after reading the body, before any check or change', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const at = src.indexOf("pathname === '/api/auth/totp/recovery-codes'");
  const block = src.slice(at, src.indexOf("pathname === '/api/auth/totp/disable'", at));
  const body = block.indexOf('await authJson()'), recheck = block.indexOf('hubAuth.sessionStillValid(req.hubSessionId, req.hubUser.id)'), pw = block.indexOf('hubAuth.login(');
  assert.ok(body > 0 && recheck > body && pw > recheck, 'body, then the session re-check, then the password');
  assert.match(block, /req\.hubIdentKind !== 'user' \|\| !req\.hubUser \|\| req\.hubPendingTotp \|\| req\.hubToken \|\| req\.hubService/);
});

test('r4: the welcome page sends the new-codes request once and explains a lost answer', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'welcome.html'), 'utf8');
  assert.match(html, /api\('POST', '\/api\/auth\/totp\/recovery-codes', body, true\)/);
  assert.match(html, /if \(res\.netError\) return say\('rn-msg', 'Your Maestro restarted while making the codes, so your old recovery codes may already have been replaced\. Wait for the next code in your app, then make a new set\.'\);/);
});
