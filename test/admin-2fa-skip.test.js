'use strict';
// Admins may skip two-factor (lib/admin-2fa skip), the 30-day reminder (reminderDue, lib/auth setTwoFactorReminder), and source pins on the routes.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('admin-2fa-skip-iso-');
const A = require(path.join(ISO.lib, 'auth'));
const { createAdmin2fa, reminderDue } = require(path.join(ISO.lib, 'admin-2fa'));
const { REMIND_DAYS } = require('../lib/ui-twofactor');
const { resolveBindHost } = require('../lib/bind-host');

const REAL = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(REAL, 'server.js'), 'utf8');
const DAY = 86400000;

function rig({ settings = {}, user = { id: 'u1', login: 'owner@example.com', name: 'Owner', role: 'admin', createdAt: new Date().toISOString() }, loginAs = { ok: true }, markAs = { ok: true } } = {}) {
  const calls = { writes: [], audits: [], notices: [], logs: [], logins: [], marks: [] };
  const auth = {
    getUser: (id) => (user && id === user.id ? user : null),
    login: (...a) => { calls.logins.push(a); return loginAs; },
    setTwoFactorSkipped: (id, at) => { calls.marks.push(id); if (markAs && markAs.ok && user) user.twoFactorSkippedAt = at; return markAs; },
    audit: (...a) => calls.audits.push(a),
  };
  const a = createAdmin2fa({
    getSetting: (k, d) => (k in settings ? settings[k] : d),
    updateSettings: (p) => { calls.writes.push(p); Object.assign(settings, p); },
    auth, notify: (p) => calls.notices.push(p), log: (m) => calls.logs.push(m),
  });
  return { a, calls, settings };
}
const skip = (r, extra = {}) => r.a.skip({ actorId: 'u1', isAdmin: true, ip: '10.0.0.1', ...extra });

test('skip: an admin without two-factor makes it optional, audited once, no password asked', () => {
  const r = rig();
  assert.deepStrictEqual(skip(r), { status: 200, body: { ok: true, required: false, changed: true } });
  assert.deepStrictEqual(r.calls.writes, [{ requireAdmin2fa: false }]);
  assert.deepStrictEqual(r.calls.audits, [['u1', 'security.admin2fa', 'optional (skipped at sign-up)', '10.0.0.1']]);
  assert.strictEqual(r.calls.notices.length, 1);
  assert.match(r.calls.notices[0].title, /now optional/);
  assert.match(r.calls.notices[0].body, /Owner skipped it/);
  assert.match(r.calls.logs[0], /optional \(skipped by owner@example\.com at sign-up\)/);
  assert.deepStrictEqual(r.calls.marks, ['u1'], 'the passwordless skip is spent on the account');
  assert.deepStrictEqual(r.calls.logins, []);
  assert.strictEqual(r.a.required(), false);
});

test('skip: a second skip changes nothing', () => {
  const r = rig();
  skip(r);
  assert.deepStrictEqual(skip(r), { status: 200, body: { ok: true, required: false, changed: false } });
  assert.strictEqual(r.calls.writes.length, 1);
  assert.strictEqual(r.calls.audits.length, 1);
  assert.strictEqual(r.calls.notices.length, 1);
  const o = rig({ settings: { requireAdmin2fa: false } });
  assert.strictEqual(skip(o).body.changed, false);
  assert.deepStrictEqual([o.calls.writes, o.calls.audits], [[], []]);
});

test('skip: a member, a disabled admin, an unknown id and a non-admin caller are refused 403', () => {
  const denied = { status: 403, body: { error: 'admin_only' } };
  const cases = [
    [rig({ user: { id: 'u1', login: 's', role: 'member' } }), {}],
    [rig({ user: { id: 'u1', login: 's', role: 'admin', disabled: true } }), {}],
    [rig(), { actorId: 'nobody' }],
    [rig(), { isAdmin: false }],
  ];
  for (const [r, extra] of cases) {
    assert.deepStrictEqual(skip(r, extra), denied);
    assert.deepStrictEqual([r.calls.writes, r.calls.audits, r.calls.notices], [[], [], []]);
  }
});

test('skip: an admin who already has two-factor gets 409 totp_on and nothing changes', () => {
  const r = rig({ user: { id: 'u1', login: 'a', name: 'A', role: 'admin', totp: { enabled: true } } });
  assert.deepStrictEqual(skip(r), { status: 409, body: { error: 'totp_on' } });
  assert.deepStrictEqual([r.calls.writes, r.calls.audits], [[], []]);
  assert.strictEqual(r.a.required(), true);
});

test('setRequired is unchanged: turning off still asks for the password', () => {
  const r = rig();
  r.a.setRequired({ actorId: 'u1', isAdmin: true, want: false, password: 'pw' });
  assert.strictEqual(r.calls.logins.length, 1);
  assert.deepStrictEqual(r.calls.audits.map(a => a[2]), ['optional']);
});

// ── the reminder decision ──
test('reminderDue: only an admin without two-factor, and not within 30 days of "Not now"', () => {
  assert.strictEqual(REMIND_DAYS, 30);
  const now = Date.parse('2026-06-01T00:00:00Z');
  const base = { isAdmin: true, totpEnabled: false, now };
  assert.strictEqual(reminderDue({ ...base }), true);
  assert.strictEqual(reminderDue({ ...base, remindedAt: now - DAY }), false);
  assert.strictEqual(reminderDue({ ...base, remindedAt: now - 29 * DAY }), false);
  assert.strictEqual(reminderDue({ ...base, remindedAt: now - 30 * DAY }), true);
  assert.strictEqual(reminderDue({ ...base, remindedAt: now - 90 * DAY }), true);
  assert.strictEqual(reminderDue({ ...base, isAdmin: false }), false);
  assert.strictEqual(reminderDue({ ...base, totpEnabled: true }), false);
  assert.strictEqual(reminderDue({ ...base, totpEnabled: true, remindedAt: now - 90 * DAY }), false);
});

test('auth.setTwoFactorReminder stores the time on the account and survives a reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-2fa-skip-'));
  const mk = () => A.createAuth({ dataDir: dir, log: () => {} });
  const auth = mk();
  const u = auth.createUser({ login: 'boss@example.com', role: 'admin', password: 'correct horse battery staple' }).user;
  assert.strictEqual(auth.getUser(u.id).twoFactorReminderAt, undefined);
  assert.strictEqual(reminderDue({ isAdmin: true, totpEnabled: false, remindedAt: auth.getUser(u.id).twoFactorReminderAt }), true);
  const t = Date.now();
  assert.deepStrictEqual(auth.setTwoFactorReminder(u.id, t), { ok: true, at: t });
  assert.strictEqual(mk().getUser(u.id).twoFactorReminderAt, t);
  assert.strictEqual(reminderDue({ isAdmin: true, totpEnabled: false, remindedAt: t, now: t + DAY }), false);
  assert.strictEqual(reminderDue({ isAdmin: true, totpEnabled: false, remindedAt: t, now: t + 30 * DAY }), true);
  assert.strictEqual(auth.setTwoFactorReminder('nobody').ok, false);
});

// ── bind host ──
test('bind-host: network exposure still needs an admin with two-factor, whatever requireAdmin2fa says', () => {
  const env = { HUB_BIND_HOST: '0.0.0.0' };
  const none = resolveBindHost(env, { hasUsers: () => true, hasSecuredAdmin: () => false });
  assert.strictEqual(none.host, '127.0.0.1');
  assert.strictEqual(none.exposed, false);
  const ok = resolveBindHost(env, { hasUsers: () => true, hasSecuredAdmin: () => true });
  assert.strictEqual(ok.exposed, true);
  assert.ok(server.includes('hasSecuredAdmin: () => hubAuth.admins().some(u => u.totp && u.totp.enabled),'));
});

// ── source pins ──
const between = (s, a, b) => { const i = s.indexOf(a); assert.ok(i >= 0, a); const j = s.indexOf(b, i + a.length); return s.slice(i, j < 0 ? undefined : j); };
const GATE = ["req.hubIdentKind === 'user'", '!req.hubPendingTotp', '!req.hubToken', '!req.hubService', 'access.isAdmin(req.hubUser)', "error: 'admin_only'"];

test('server: /api/security/admin-2fa/skip is gated like its neighbour, needs confirm: true, and calls admin2fa.skip', () => {
  const route = between(server, "pathname === '/api/security/admin-2fa/skip' && req.method === 'POST'", "pathname === '/api/security/2fa-reminder/dismiss'");
  const gate = route.indexOf('if (!(');
  const confirm = route.indexOf("error: 'confirm_required'");
  const call = route.indexOf('admin2fa.skip({ actorId: req.hubUser.id, isAdmin: true,');
  assert.ok(gate >= 0 && confirm > gate && call > confirm);
  for (const t of GATE) assert.ok(route.slice(gate, confirm).includes(t), t);
  assert.ok(route.includes('b.confirm !== true'));
  assert.ok(route.includes("jsonResponse(res, 400, { error: 'confirm_required' })"));
});

test('server: /api/security/2fa-reminder/dismiss is admin only and stores the time', () => {
  const route = between(server, "pathname === '/api/security/2fa-reminder/dismiss' && req.method === 'POST'", "pathname === '/api/security/admin-2fa' && req.method === 'POST'");
  const gate = route.indexOf('if (!(');
  const save = route.indexOf('hubAuth.setTwoFactorReminder(req.hubUser.id, now)');
  assert.ok(gate >= 0 && save > gate);
  for (const t of GATE) assert.ok(route.slice(gate, save).includes(t), t);
  assert.ok(route.includes("until: now + require('./lib/ui-twofactor').REMIND_DAYS * 86400000"));
});

test('server: /api/me sets twoFactorReminder for a signed-in admin session only; welcome state reports admin2faRequired', () => {
  const me = between(server, "pathname === '/api/me' && req.method === 'GET'", "pathname === '/api/me/prefs'");
  const i = me.indexOf('out.twoFactorReminder = true');
  assert.ok(i > 0);
  const before = me.slice(0, i);
  for (const t of ["req.hubIdentKind === 'user'", '!req.hubPendingTotp', '!req.hubToken', '!req.hubService', 'isAdmin', 'reminderDue(', 'rec.twoFactorReminderAt', 'totpEnabled']) assert.ok(before.includes(t), t);
  const ws = between(server, "pathname === '/api/welcome/state'", "pathname === '/api/welcome/finish'");
  assert.ok(/out\.totp = [^\n]*\n\s*out\.admin2faRequired = admin2fa\.required\(\);/.test(ws));
});

test('server: totp/disable with requireAdmin2fa off still checks the password and the code', () => {
  const route = between(server, "pathname === '/api/auth/totp/disable'", "pathname === '/api/auth/password'");
  const login = route.indexOf('hubAuth.login(');
  const check = route.indexOf('hubAuth.totpCheck(');
  assert.ok(login > 0 && check > login);
  assert.ok(route.includes('adminAccount && u.totp && u.totp.enabled'));
  assert.ok(route.indexOf('hubAuth.totpDisable(') > check);
});

test('invite acceptance: needsTotpEnrol stays admin and required; offerTotpEnrol offers two-factor to every new admin without it', () => {
  assert.ok(server.includes("needsTotpEnrol: r.user.role === 'admin' && admin2fa.required(), offerTotpEnrol: r.user.role === 'admin' && !(r.user.totp && r.user.totp.enabled)"));
});

test('skip and dismiss re-check that the sign-in still stands right before they change anything', () => {
  const skipAt = server.indexOf("pathname === '/api/security/admin-2fa/skip'");
  const skipRoute = server.slice(skipAt, server.indexOf("pathname === '/api/security/2fa-reminder/dismiss'"));
  const valid = skipRoute.indexOf('if (!hubAuth.sessionStillValid(req.hubSessionId, req.hubUser.id)) return jsonResponse(res, 403');
  assert.ok(valid > skipRoute.indexOf('await authJson()') && valid < skipRoute.indexOf('admin2fa.skip('), 'after the body arrived, before the skip');
  const dismissAt = server.indexOf("pathname === '/api/security/2fa-reminder/dismiss'");
  const dismiss = server.slice(dismissAt, dismissAt + 1200);
  assert.ok(dismiss.indexOf('hubAuth.sessionStillValid(req.hubSessionId, req.hubUser.id)') > 0 && dismiss.indexOf('hubAuth.sessionStillValid(') < dismiss.indexOf('setTwoFactorReminder('));
});

test('/ui-twofactor.js is served publicly (ALIASES + PUBLIC_EXACT)', () => {
  const access = require('../lib/access');
  const sf = fs.readFileSync(path.join(REAL, 'lib', 'static-files.js'), 'utf8');
  assert.ok(sf.includes("['ui-twofactor.js', 'lib/ui-twofactor.js']"));
  assert.ok(access.PUBLIC_EXACT.has('/ui-twofactor.js'));
  // the two new routes are not public: they need a signed-in session
  for (const p of ['/api/security/admin-2fa/skip', '/api/security/2fa-reminder/dismiss']) assert.ok(!access.PUBLIC_EXACT.has(p), p);
});

test('skip after sign-up: an account older than an hour needs its password (missing, wrong, locked, right)', () => {
  const { SKIP_FRESH_MS } = require(path.join(ISO.lib, 'admin-2fa'));
  const old = () => ({ id: 'u1', login: 'owner@example.com', name: 'Owner', role: 'admin', createdAt: new Date(Date.now() - SKIP_FRESH_MS - 60000).toISOString() });
  let r = rig({ user: old() });
  assert.deepStrictEqual(skip(r), { status: 403, body: { error: 'password_required' } });
  assert.deepStrictEqual(r.calls.writes, [], 'nothing changes without the password');
  r = rig({ user: old(), loginAs: { ok: false } });
  assert.deepStrictEqual(skip(r, { password: 'nope' }), { status: 403, body: { error: 'password_wrong' } });
  assert.deepStrictEqual(r.calls.writes, []);
  r = rig({ user: old(), loginAs: { ok: false, locked: true, error: 'locked' } });
  assert.deepStrictEqual(skip(r, { password: 'x' }), { status: 429, body: { error: 'locked' } });
  r = rig({ user: old() });
  assert.deepStrictEqual(skip(r, { password: 'right password' }), { status: 200, body: { ok: true, required: false, changed: true } });
  assert.deepStrictEqual(r.calls.logins[0].slice(0, 2), ['owner@example.com', 'right password']);
  assert.deepStrictEqual(r.calls.audits, [['u1', 'security.admin2fa', 'optional (skipped, password checked)', '10.0.0.1']]);
  r = rig({ user: { id: 'u1', login: 'o@example.com', name: 'O', role: 'admin' } });
  assert.strictEqual(skip(r).body.error, 'password_required', 'no creation time: never counted as sign-up');
  r = rig();
  assert.deepStrictEqual(skip(r), { status: 200, body: { ok: true, required: false, changed: true } }, 'a new account (first-run setup, an invite) skips without it');
  assert.deepStrictEqual(r.calls.logins, []);
  assert.ok(server.includes("password: typeof b.password === 'string' ? b.password : undefined"), 'the route passes the typed password');
});

test('the passwordless skip is single use: after an owner turns the rule back on, the same new account needs its password', () => {
  const settings = {};
  const r = rig({ settings });
  assert.strictEqual(skip(r).status, 200);
  settings.requireAdmin2fa = true;   // an owner turns it back on ten minutes later
  assert.deepStrictEqual(skip(r), { status: 403, body: { error: 'password_required' } });
  assert.deepStrictEqual(r.calls.writes, [{ requireAdmin2fa: false }], 'the second, passwordless try changes nothing');
  assert.strictEqual(skip(r, { password: 'right password' }).status, 200);
  assert.match(r.calls.notices[1].body, /skipped it \(password checked\)/, 'the notice says what happened, not "at sign-up"');
  assert.match(r.calls.logs[1], /skipped by owner@example\.com, password checked/);
});

test('if the spent skip cannot be saved, nothing changes', () => {
  const r = rig({ markAs: { ok: false, error: 'busy' } });
  assert.deepStrictEqual(skip(r), { status: 500, body: { error: 'save_failed' } });
  assert.deepStrictEqual(r.calls.writes, []);
  assert.deepStrictEqual(r.calls.audits, []);
});

test('auth.setTwoFactorSkipped keeps the time on the account across a reload; a real store with a new admin skips once, then needs the password', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-2fa-skip-'));
  const mk = () => A.createAuth({ dataDir: dir, log: () => {} });
  const auth = mk();
  const u = auth.createUser({ login: 'new@example.com', role: 'admin', password: 'correct horse battery staple' }).user;
  const t = Date.now();
  assert.deepStrictEqual(auth.setTwoFactorSkipped(u.id, t), { ok: true, at: t });
  assert.strictEqual(mk().getUser(u.id).twoFactorSkippedAt, t);
  assert.strictEqual(auth.setTwoFactorSkipped('nobody').ok, false);
  const u2 = auth.createUser({ login: 'fresh@example.com', role: 'admin', password: 'correct horse battery staple' }).user;
  const settings = {};
  const a = createAdmin2fa({ getSetting: (k, d) => (k in settings ? settings[k] : d), updateSettings: (p) => Object.assign(settings, p), auth });
  assert.strictEqual(a.skip({ actorId: u2.id, isAdmin: true }).status, 200, 'just made: no password');
  settings.requireAdmin2fa = true;
  assert.strictEqual(a.skip({ actorId: u2.id, isAdmin: true }).body.error, 'password_required', 'spent: the password now');
  assert.strictEqual(a.skip({ actorId: u2.id, isAdmin: true, password: 'correct horse battery staple' }).status, 200);
});

test('turning the rule back on spends every outstanding passwordless skip (an invited admin who skipped while it was optional)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-2fa-skip-'));
  const auth = A.createAuth({ dataDir: dir, log: () => {} });
  const owner = auth.createUser({ login: 'owner@example.com', role: 'admin', password: 'correct horse battery staple' }).user;
  const settings = { requireAdmin2fa: false };   // already optional
  const a = createAdmin2fa({ getSetting: (k, d) => (k in settings ? settings[k] : d), updateSettings: (p) => Object.assign(settings, p), auth });
  const invited = auth.createUser({ login: 'invited@example.com', role: 'admin', password: 'another long passphrase' }).user;
  assert.strictEqual(a.skip({ actorId: invited.id, isAdmin: true }).body.changed, false, 'skipping while optional changes nothing and spends nothing');
  assert.strictEqual(auth.getUser(invited.id).twoFactorSkippedAt, undefined);
  assert.strictEqual(a.setRequired({ actorId: owner.id, isAdmin: true, want: true }).ok, true, 'the owner turns it back on');
  assert.ok(settings.requireAdmin2faSince >= Date.parse(auth.getUser(invited.id).createdAt), 'the restore saves when, in the same write as the rule');
  assert.strictEqual(a.skip({ actorId: invited.id, isAdmin: true }).body.error, 'password_required');
  assert.strictEqual(settings.requireAdmin2fa, true, 'nothing turned it off');
  assert.strictEqual(a.skip({ actorId: invited.id, isAdmin: true, password: 'another long passphrase' }).status, 200, 'with the password it still works');
});

test('the restore time is saved in the same write as the rule; accounts made after it keep their one passwordless skip; the key is guarded like the rule', () => {
  const r = rig({ settings: { requireAdmin2fa: false } });
  const res = r.a.setRequired({ actorId: 'u1', isAdmin: true, want: true });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(r.calls.writes.length, 1, 'one write');
  assert.deepStrictEqual(Object.keys(r.calls.writes[0]).sort(), ['requireAdmin2fa', 'requireAdmin2faSince']);
  assert.strictEqual(r.calls.writes[0].requireAdmin2fa, true);
  // an account made before the restore (even a disabled one re-enabled later): password; one made after: skips once without it
  const before = rig({ settings: { requireAdmin2fa: true, requireAdmin2faSince: Date.now() + 1000 } });
  assert.strictEqual(skip(before).body.error, 'password_required');
  const after = rig({ settings: { requireAdmin2fa: true, requireAdmin2faSince: Date.now() - 60000 } });
  assert.strictEqual(skip(after).status, 200);
  const apply = fs.readFileSync(path.join(REAL, 'lib', 'settings-apply.js'), 'utf8');
  assert.ok(apply.includes("requireAdmin2faSince: '[settings] ignored requireAdmin2faSince in /api/settings patch"), '/api/settings cannot set it');
  for (const f of ['lib/backup/apply.js', 'lib/backup/restore.js']) assert.ok(fs.readFileSync(path.join(REAL, f), 'utf8').includes("if ('requireAdmin2faSince' in lset) sset.requireAdmin2faSince = lset.requireAdmin2faSince; else delete sset.requireAdmin2faSince;"), `${f}: a restore keeps today's value`);
});
