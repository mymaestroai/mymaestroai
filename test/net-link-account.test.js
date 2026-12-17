'use strict';
// A link account (kind 'link': another install or device on a separate, key-authenticated channel) has no way in through the
// web port and no human powers: no sign-in, no session, no promotion, no card answers, no push. Person accounts stay as they were.
// Set LINK_TEST_ORIG=<an old lib/auth.js> to run the account tests against the code from before the change (they must fail there).
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-link-account-iso-');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'net-link-account-'));
process.env.HUB_AUTH_DIR = TMP;
if (process.env.LINK_TEST_ORIG) fs.copyFileSync(process.env.LINK_TEST_ORIG, path.join(ISO.lib, 'auth.js'));
const A = require(path.join(ISO.lib, 'auth'));
const access = require(path.join(ISO.lib, 'access'));
const REAL = path.join(__dirname, '..');

const PW = 'a decent passphrase';
const WRONG = 'Wrong login or password';
const T0 = Date.parse('2026-01-01T00:00:00Z');
const req = (extra = {}) => ({ headers: { 'user-agent': 'test', ...extra }, socket: { remoteAddress: '203.0.113.9' } });
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function fresh() {
  const dir = fs.mkdtempSync(path.join(TMP, 'a-'));
  const clock = { t: T0 };
  const auth = A.createAuth({ dataDir: dir, now: () => clock.t, log: () => {} });
  return { auth, clock, dir };
}
function editUsers(auth, fn) {
  const data = JSON.parse(fs.readFileSync(auth.usersFile, 'utf8'));
  fn(data);
  fs.writeFileSync(auth.usersFile, JSON.stringify(data, null, 2), { mode: 0o600 });
}
// A link account. On the code from before the change there is no createLinkAccount: the same record is written by hand.
function makeLink(auth, linkId = 'link-a-1234', name = 'Link A') {
  if (typeof auth.createLinkAccount === 'function') { const r = auth.createLinkAccount({ linkId, name }); assert.ok(r.ok, r.error); return r.user.id; }
  auth.hasUsers();   // makes sure the file's folder is read
  const id = `u_${crypto.randomBytes(6).toString('hex')}`;
  let data = { version: 1, users: [], invites: [] };
  try { data = JSON.parse(fs.readFileSync(auth.usersFile, 'utf8')); } catch { /* none yet */ }
  data.users.push({ id, kind: 'link', linkId, login: `link:${linkId}`, name, role: 'member', passwordHash: null, totp: null, recovery: [], disabled: false, grants: {}, createdAt: new Date(T0).toISOString(), lastLoginAt: null, totpLastCounter: -1 });
  fs.mkdirSync(path.dirname(auth.usersFile), { recursive: true });
  fs.writeFileSync(auth.usersFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  return id;
}
function sessionRows(auth, userId) { return auth.listSessions(userId); }
function forgeSession(auth, userId, token = 'forged-token-' + userId) {
  const Database = require(path.join(REAL, 'node_modules', 'better-sqlite3'));
  const db = new Database(auth.dbFile);
  const t = Date.parse('2026-01-01T00:00:00Z');   // the isolated clock is T0; the row is live then
  db.prepare('INSERT INTO sessions (id, user_id, created_at, last_seen, expires_at, ua, ip, totp_ok, cred) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(sha256(token), userId, new Date(t).toISOString(), new Date(t).toISOString(), new Date(t + 86400000 * 30).toISOString(), 'forged', null, 1, null);
  db.close();
  return token;
}
const linkAudits = (auth) => auth.auditRecent(200).filter(r => r.action === 'link.refused');

// ── the account itself ──
test('createLinkAccount: the record, one account per link, audited; deleteUser removes it', () => {
  const { auth, dir } = fresh();
  assert.strictEqual(typeof A.isLinkUser, 'function');
  assert.strictEqual(A.isLinkUser({ kind: 'link' }), true);
  assert.strictEqual(A.isLinkUser({ role: 'admin' }), false);
  assert.strictEqual(A.isLinkUser(null), false);
  assert.strictEqual(auth.isLinkUser({ kind: 'link' }), true);
  const r = auth.createLinkAccount({ linkId: 'link-a-1234', name: 'x'.repeat(200) });
  assert.ok(r.ok);
  assert.strictEqual(r.user.kind, 'link'); assert.strictEqual(r.user.linkId, 'link-a-1234'); assert.strictEqual(r.user.login, 'link:link-a-1234');
  assert.strictEqual(r.user.name.length, 80); assert.strictEqual(r.user.role, 'member');
  const rec = JSON.parse(fs.readFileSync(auth.usersFile, 'utf8')).users[0];
  assert.deepStrictEqual({ ...rec, id: 'id', createdAt: 'ts', name: 'n' }, { id: 'id', kind: 'link', linkId: 'link-a-1234', login: 'link:link-a-1234', name: 'n', role: 'member', passwordHash: null, totp: null, recovery: [], disabled: false, grants: {}, createdAt: 'ts', lastLoginAt: null, totpLastCounter: -1 });
  assert.strictEqual(auth.createLinkAccount({ linkId: 'link-a-1234' }).ok, false, 'a second account for the same link');
  for (const bad of ['', 'short', 'UPPER-case-1', 'has space 123', 'a'.repeat(65), 'under_score', null, undefined]) assert.strictEqual(auth.createLinkAccount({ linkId: bad }).ok, false, String(bad));
  assert.strictEqual(auth.userForLink('link-a-1234').id, r.user.id);
  assert.strictEqual(auth.userForLink('link-zzzzzz'), null);
  assert.ok(auth.auditRecent(50).some(a => a.action === 'link.create'));
  assert.strictEqual(auth.deleteUser(r.user.id).ok, true);
  assert.strictEqual(auth.userForLink('link-a-1234'), null);
  assert.ok(dir);
});

// ── signing in ──
test('login: no password signs a link account in, even with a password hash on the record; answered like any wrong login, audited', () => {
  const { auth } = fresh();
  const owner = auth.createUser({ login: 'owner@example.com', password: PW, role: 'admin' }).user;
  const id = makeLink(auth);
  const wrong = auth.login('nobody@example.com', PW);
  for (const pw of [PW, '', 'x', null, undefined]) {
    const r = auth.login('link:link-a-1234', pw);
    assert.strictEqual(r.ok, false); assert.strictEqual(r.error, WRONG); assert.deepStrictEqual(r, wrong);
  }
  editUsers(auth, d => { d.users.find(u => u.id === id).passwordHash = A.hashPassword(PW); });   // somehow a hash is there
  const before = linkAudits(auth).length;
  const r = auth.login(' LINK:link-a-1234 ', PW);
  assert.deepStrictEqual(r, { ok: false, error: WRONG });
  assert.strictEqual(linkAudits(auth).length, before + 1, 'audited once');
  assert.ok(/login/.test(linkAudits(auth)[0].detail));
  assert.strictEqual(auth.login('owner@example.com', PW).ok, true, 'a person still signs in');
  assert.ok(owner);
});

test('createSession refuses a link account and writes no row', () => {
  const { auth } = fresh();
  const id = makeLink(auth);
  assert.throws(() => auth.createSession(auth.getUser(id), { req: req() }));
  assert.throws(() => auth.createSession({ id }, { req: req() }), 'a bare user object with the id');
  assert.strictEqual(sessionRows(auth, id).length, 0);
  assert.ok(linkAudits(auth).length >= 1);
});

test('a forged session row for a link account is no session: getSession, getSessionById, sessionStillValid, identify; the row is deleted', () => {
  const { auth } = fresh();
  auth.createUser({ login: 'owner@example.com', password: PW, role: 'admin' });
  const id = makeLink(auth);
  const tok = forgeSession(auth, id);
  assert.strictEqual(sessionRows(auth, id).length, 1);
  assert.strictEqual(auth.getSession(tok), null);
  assert.strictEqual(sessionRows(auth, id).length, 0, 'the row is gone');
  assert.strictEqual(linkAudits(auth).length, 1, 'once');

  const tok2 = forgeSession(auth, id, 'forged-two');
  assert.strictEqual(auth.getSessionById(sha256(tok2)), null);
  const tok3 = forgeSession(auth, id, 'forged-three');
  assert.strictEqual(auth.sessionStillValid(sha256(tok3), id), false);
  const tok4 = forgeSession(auth, id, 'forged-four');
  const got = auth.identify(req({ cookie: `${auth.SESSION_COOKIE}=${tok4}` }));
  assert.strictEqual(got, null);
  assert.strictEqual(sessionRows(auth, id).length, 0);
});

test('identify: no path ever yields a link account (cookie, legacy, token)', () => {
  const { auth } = fresh();
  const id = makeLink(auth);
  const tok = forgeSession(auth, id);
  const cookie = { cookie: `${auth.SESSION_COOKIE}=${tok}` };
  assert.strictEqual(auth.identify(req(cookie)), null);
  const tok2 = forgeSession(auth, id, 'again');
  const viaLegacy = auth.identify(req({ cookie: `${auth.SESSION_COOKIE}=${tok2}` }), { legacyCheck: () => true });
  assert.ok(!A.isLinkUser(viaLegacy && viaLegacy.user), 'legacy gives the legacy admin, never the link account');
  assert.strictEqual(viaLegacy && viaLegacy.user && viaLegacy.user.id, 'legacy');
  const t = auth.createToken({ name: 'bot', scopes: ['openai-api'], loopbackOnly: false, by: id });
  const viaToken = auth.identify(req({ authorization: `Bearer ${t.token}`, cookie: `${auth.SESSION_COOKIE}=${forgeSession(auth, id, 'third')}` }));
  assert.strictEqual(viaToken.kind, 'token');
  assert.ok(!A.isLinkUser(viaToken.user));
});

test('invites: a link: login is refused by createInvite and createUser, and a hand-written invite cannot make the account', () => {
  const { auth } = fresh();
  auth.createUser({ login: 'owner@example.com', password: PW, role: 'admin' });
  for (const login of ['link:link-a-1234', 'link:someone@example.com', ' LINK:x@example.com']) {
    assert.strictEqual(auth.createInvite({ login, name: 'x' }).ok, false, login);
    assert.strictEqual(auth.createUser({ login, password: PW }).ok, false, login);
  }
  assert.strictEqual(auth.listInvites().length, 0);
  assert.ok(linkAudits(auth).length >= 3);
  // an invite record added by hand to users.json
  const token = 'hand-made-invite';
  editUsers(auth, d => { d.invites.push({ id: sha256(token), login: 'link:evil@example.com', name: 'x', role: 'admin', createdBy: null, createdAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 86400000).toISOString() }); });
  assert.strictEqual(auth.acceptInvite(token, { password: PW }).ok, false);
  assert.ok(!auth.listUsers().some(u => u.login.startsWith('link:')));
});

test('setPassword, totpBegin, totpConfirm, totpNewRecoveryCodes and trustDevice refuse a link account', () => {
  const { auth } = fresh();
  const id = makeLink(auth);
  assert.strictEqual(auth.setPassword(id, PW).ok, false);
  assert.strictEqual(auth.setPassword(id, PW, { by: id }).ok, false);
  assert.strictEqual(auth.totpBegin(id).ok, false);
  editUsers(auth, d => { const u = d.users.find(x => x.id === id); u.totpPending = 'whatever'; u.totp = { enabled: true, secretEnc: 'x' }; });
  assert.strictEqual(auth.totpConfirm(id, '123456').ok, false);
  assert.strictEqual(auth.totpNewRecoveryCodes(id).ok, false);
  assert.throws(() => auth.trustDevice(auth.getUser(id), req()));
  assert.throws(() => auth.trustDevice({ id }, req()));
  const rec = JSON.parse(fs.readFileSync(auth.usersFile, 'utf8')).users.find(x => x.id === id);
  assert.strictEqual(rec.passwordHash, null);
  assert.deepStrictEqual(rec.recovery, []);
  assert.strictEqual(auth.isTrusted(auth.getUser(id), 'anything'), false);
  assert.ok(linkAudits(auth).length >= 5);
});

// ── promotion ──
test('updateUser: no role and no grants for a link account; name and disabled still change', () => {
  const { auth } = fresh();
  auth.createUser({ login: 'owner@example.com', password: PW, role: 'admin' });
  const id = makeLink(auth);
  for (const patch of [{ role: 'admin' }, { role: 'member' }, { grants: { x: 1 } }, { grants: {} }, { role: 'admin', name: 'z' }]) {
    const r = auth.updateUser(id, patch);
    assert.strictEqual(r.ok, false, JSON.stringify(patch));
    assert.strictEqual(r.error, 'a link account cannot be promoted or given grants');
  }
  assert.strictEqual(auth.getUser(id).role, 'member'); assert.deepStrictEqual(auth.getUser(id).grants, {});
  assert.strictEqual(auth.getUser(id).name, 'Link A');
  assert.ok(auth.updateUser(id, { name: 'Renamed' }).ok);
  assert.strictEqual(auth.getUser(id).name, 'Renamed');
  assert.ok(auth.updateUser(id, { disabled: true }).ok);
  assert.strictEqual(auth.getUser(id).disabled, true);
  assert.strictEqual(auth.updateUser(id, { name: 'Renamed' }).user.kind, 'link');
  assert.ok(linkAudits(auth).length >= 5);
});

test('a link account hand-edited to role admin is still no admin and no owner', () => {
  const { auth } = fresh();
  const id = makeLink(auth);
  editUsers(auth, d => { d.users.find(u => u.id === id).role = 'admin'; d.users.find(u => u.id === id).createdAt = new Date(T0 - 86400000).toISOString(); });
  assert.deepStrictEqual(auth.admins(), []);
  assert.strictEqual(auth.ownerUser(), null);
  assert.strictEqual(auth.isOwner(auth.getUser(id)), false);
  assert.strictEqual(access.isAdmin(auth.getUser(id)), false);
  assert.strictEqual(auth.hasUsers(), false, 'a link account is not an account of a person: an install without people keeps its own sign-in rules');
  assert.strictEqual(auth.isOwner({ id: 'legacy', login: 'legacy', role: 'admin' }), true, 'the no-accounts owner is as before');
  // a person who is created later is the owner, though the link account is older
  const p = auth.createUser({ login: 'owner@example.com', password: PW, role: 'admin' }).user;
  assert.deepStrictEqual(auth.admins().map(a => a.id), [p.id]);
  assert.strictEqual(auth.ownerUser().id, p.id);
  assert.strictEqual(auth.isOwner(auth.getUser(p.id)), true);
  assert.strictEqual(auth.isOwner(auth.getUser(id)), false);
  // the last real admin is still protected; the link account does not count as another admin
  assert.strictEqual(auth.updateUser(p.id, { role: 'member' }).ok, false);
  assert.strictEqual(auth.deleteUser(p.id).ok, false);
  assert.strictEqual(auth.deleteUser(id).ok, true, 'a hand-edited link account can still be deleted');
});

// ── person accounts unchanged ──
test('person accounts: publicUser JSON has no kind or linkId, and sign-in, session and invite work as before', () => {
  const { auth } = fresh();
  const a = auth.createUser({ login: 'owner@example.com', name: 'Owner', password: PW, role: 'admin' });
  const m = auth.createUser({ login: 'sam@example.com', name: 'Sam', password: PW }).user;
  assert.ok(a.ok);
  const norm = (u) => JSON.stringify({ ...u, id: 'ID', createdAt: 'TS' });
  assert.strictEqual(norm(m), '{"id":"ID","timeZone":null,"timeZonePinned":false,"uiMode":null,"theme":null,"login":"sam@example.com","name":"Sam","role":"member","disabled":false,"totpEnabled":false,"grants":{},"createdAt":"TS","lastLoginAt":null}');
  assert.deepStrictEqual(Object.keys(auth.listUsers()[0]), ['id', 'timeZone', 'timeZonePinned', 'uiMode', 'theme', 'login', 'name', 'role', 'disabled', 'totpEnabled', 'grants', 'createdAt', 'lastLoginAt']);
  makeLink(auth);   // a link account beside them changes nothing for them
  assert.strictEqual(auth.hasUsers(), true);
  assert.strictEqual(auth.listUsers().filter(u => u.kind === 'link').length, 1);
  assert.strictEqual(auth.listUsers().filter(u => u.kind === undefined).length, 2);
  const l = auth.login('sam@example.com', PW);
  assert.ok(l.ok);
  const s = auth.createSession(l.user, { req: req() });
  assert.ok(auth.getSession(s.token));
  assert.strictEqual(auth.sessionStillValid(s.id, m.id), true);
  const ident = auth.identify(req({ cookie: `${auth.SESSION_COOKIE}=${s.token}` }));
  assert.strictEqual(ident.kind, 'user'); assert.strictEqual(ident.user.id, m.id);
  assert.ok(auth.trustDevice(auth.getUser(m.id), req()).token);
  assert.ok(auth.totpBegin(m.id).ok);
  assert.ok(auth.setPassword(m.id, 'another decent passphrase').ok);
  const inv = auth.createInvite({ login: 'lee@example.com', name: 'Lee' });
  assert.ok(inv.ok);
  const acc = auth.acceptInvite(inv.token, { password: PW });
  assert.ok(acc.ok); assert.strictEqual(acc.user.login, 'lee@example.com'); assert.strictEqual('kind' in acc.user, false);
  assert.ok(auth.updateUser(m.id, { role: 'admin' }).ok);
  assert.deepStrictEqual(auth.admins().map(x => x.login).sort(), ['owner@example.com', 'sam@example.com']);
  assert.strictEqual(auth.isOwner(auth.getUser(a.user.id)), true);
});

// ── answering a card ──
test('approvals.resolve: a link account answers nothing and the card stays open; a person still answers', () => {
  const { createApprovals } = require(path.join(ISO.lib, 'approvals'));
  const ap = createApprovals({ log: () => {}, timeoutMs: 60000 });
  const { id, promise } = ap.request({ agent: 'main', tool: 't', input: {}, cls: 'write', summary: 's', allowKey: 'k' });
  for (const decision of ['allow', 'deny']) {
    const r = ap.resolve(id, decision, { user: { id: 'u_x', kind: 'link', linkId: 'link-a-1234' } });
    assert.strictEqual(r.ok, false);
  }
  assert.strictEqual(ap.list().length, 1, 'still pending');
  assert.strictEqual(ap.recent().length, 0);
  const ok = ap.resolve(id, 'allow', { user: { id: 'u_sam', role: 'member' } });
  assert.strictEqual(ok.ok, true);
  return promise.then(out => assert.strictEqual(out.decision, 'allow'));
});

test('handleAskResponse and resolveToolConfirm: a link account is refused before anything is looked up', () => {
  const sdk = require(path.join(ISO.lib, 'sdk-chat'));
  const link = { id: 'u_x', kind: 'link', linkId: 'link-a-1234' };
  const r = sdk.handleAskResponse({ request_id: 'q1', answers: 'yes' }, { isAdmin: true, personKey: 'u_x', user: link });
  assert.strictEqual(r.success, false);
  assert.ok(/link account/i.test(r.error), r.error);
  const person = sdk.handleAskResponse({ request_id: 'q1', answers: 'yes' }, { isAdmin: true, personKey: 'u_sam', user: { id: 'u_sam', role: 'admin' } });
  assert.strictEqual(person.error, 'No pending question', 'a person gets the ordinary answer');
  assert.strictEqual(sdk.resolveToolConfirm('nope', true, { user: link }), undefined);
});

test('server.js routes: the card-answer routes and every other route refuse a link account with 403 link_account', () => {
  const src = fs.readFileSync(path.join(REAL, 'server.js'), 'utf8');
  // defense in depth, right after identification and before any route is judged
  const ident = src.indexOf('req.hubSessionId = ident');
  const gate = src.indexOf("access.isLinkUser(req.hubUser) && route.kind !== 'public') return jsonResponse(res, 403, { error: 'link_account' })");
  const firstGate = src.indexOf("route.kind === 'api'");
  assert.ok(ident > 0 && gate > ident && gate < firstGate, 'the link gate sits between identification and the route checks');
  for (const [name, call] of [['/api/approvals/', 'getApprovals().resolve('], ["'/api/ask_response'", 'handleAskResponse('], ["'/api/tool_confirm'", 'resolveToolConfirm(']]) {
    const at = src.indexOf(name === '/api/approvals/' ? "pathname.startsWith('/api/approvals/') && req.method === 'POST'" : `pathname === ${name} && req.method === 'POST'`);
    assert.ok(at > 0, name);
    const block = src.slice(at, src.indexOf(call, at));
    assert.ok(block.includes("access.isLinkUser(req.hubUser)") && block.includes("{ error: 'link_account' }") && block.includes('403'), `${name} refuses before answering`);
    // ask_response keeps its pinned call line (test/ui-modules, test/research-wiring): the 403 above is its refusal
    if (name !== "'/api/ask_response'") assert.ok(src.slice(src.indexOf(call, at), src.indexOf(call, at) + 400).includes('user: req.hubUser'), `${name} passes the answering user to the answer function`);
  }
  // the gate is a real one: run it against the same shape of check
  assert.strictEqual(access.isLinkUser({ kind: 'link' }), true);
  assert.strictEqual(access.isLinkUser({ role: 'admin' }), false);
});

// ── push ──
test('push: nothing is subscribed for, or sent to, a link account (fail closed)', async () => {
  const { createPush } = require(path.join(ISO.lib, 'push'));
  const dir = fs.mkdtempSync(path.join(TMP, 'push-'));
  const sent = [];
  const links = new Set(['u_link']);
  const mk = (isLinkAccount) => createPush({ dir: fs.mkdtempSync(path.join(dir, 'p-')), sender: async (sub) => { sent.push(sub.endpoint); }, log: () => {}, isLinkAccount });
  const sub = (n) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'p', auth: 'a' } });
  const push = mk((id) => links.has(id));
  const vapid = { publicKey: 'k', privateKey: 'k' };
  push.getVapid = undefined; void vapid;
  assert.strictEqual(push.subscribe(sub('link'), null, { id: 'u_link', role: 'member' }).ok, false, 'no subscription for a link account');
  assert.strictEqual(push.subscribe(sub('kind'), null, { id: 'u_other', role: 'member', kind: 'link' }).ok, false);
  assert.strictEqual(push.subscriptions().length, 0);
  assert.ok(push.subscribe(sub('sam'), null, { id: 'u_sam', role: 'member' }).ok);
  assert.ok(push.subscribe(sub('owner'), null, { id: 'u_owner', role: 'admin' }).ok);

  // a record that is already on file (from before the account was a link account, or edited in)
  const file = path.join(dir, 'p-file');
  fs.mkdirSync(file, { recursive: true });
  fs.writeFileSync(path.join(file, 'subscriptions.json'), JSON.stringify([
    { id: '1', endpoint: 'https://push.example/old-link', keys: { p256dh: 'p', auth: 'a' }, agents: null, user: { id: 'u_link', role: 'admin' }, failures: 0 },
    { id: '2', endpoint: 'https://push.example/old-sam', keys: { p256dh: 'p', auth: 'a' }, agents: null, user: { id: 'u_sam', role: 'member' }, failures: 0 },
  ]));
  fs.writeFileSync(path.join(file, 'vapid.json'), JSON.stringify({ publicKey: 'k', privateKey: 'k' }));
  const p2 = createPush({ dir: file, sender: async (s) => { sent.push(s.endpoint); }, log: () => {}, isLinkAccount: (id) => links.has(id) });
  await p2.notify({ title: 'hello' });
  await p2.notifyUsers({ title: 'hello' }, ['u_link', 'u_sam']);
  await p2.notifyEach({ title: 'hello' });
  await p2.notify({ title: 'admins' }, { adminsOnly: true });
  assert.ok(sent.length >= 3, 'the person was reached');
  assert.ok(sent.every(e => !e.includes('link')), `nothing went to the link account: ${sent.join(', ')}`);
  assert.ok(sent.some(e => e.endsWith('old-sam')));

  // a lookup that fails counts as a link account: nothing is sent
  sent.length = 0;
  const p3 = createPush({ dir: file, sender: async (s) => { sent.push(s.endpoint); }, log: () => {}, isLinkAccount: () => { throw new Error('no accounts'); } });
  await p3.notify({ title: 'x' });
  await p3.notifyUsers({ title: 'x' }, ['u_sam']);
  assert.deepStrictEqual(sent, []);
});

test('push: getPush looks the account up through the auth module and fails closed', () => {
  const src = fs.readFileSync(path.join(REAL, 'lib', 'push.js'), 'utf8');
  assert.ok(/isLinkAccount: \(id\) => \{ try \{ return require\('\.\/auth'\)\.isLinkUser\(require\('\.\/auth'\)\.getAuth\(\)\.getUser\(id\)\); \} catch \{ return true; \} \}/.test(src));
});

// ── only lib/net may make one ──
function jsFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') out.push(...jsFiles(p)); } else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}
test('createLinkAccount is named nowhere but lib/auth.js and lib/net/', () => {
  const files = [...jsFiles(path.join(REAL, 'lib')), path.join(REAL, 'server.js')];
  assert.ok(files.length > 50);
  const rel = (f) => path.relative(REAL, f).split(path.sep).join('/');
  const hits = files.filter(f => fs.readFileSync(f, 'utf8').includes('createLinkAccount')).map(rel);
  const stray = hits.filter(f => f !== 'lib/auth.js' && !f.startsWith('lib/net/'));
  assert.deepStrictEqual(stray, [], `createLinkAccount used outside lib/auth.js and lib/net/: ${stray.join(', ')}`);
  assert.ok(hits.includes('lib/auth.js'));
  assert.ok(hits.includes('lib/net/accounts.js'));
});

test('lib/net/accounts.js: createForLink, userForLink, removeForLink', () => {
  const acc = require(path.join(ISO.lib, 'net', 'accounts'));
  const r = acc.createForLink({ linkId: 'link-b-5678', name: 'Link B' });
  assert.ok(r.ok, r.error);
  assert.strictEqual(r.user.kind, 'link');
  assert.strictEqual(acc.createForLink({ linkId: 'link-b-5678' }).ok, false);
  assert.strictEqual(acc.userForLink('link-b-5678').id, r.user.id);
  assert.strictEqual(acc.removeForLink('link-b-5678').ok, true);
  assert.strictEqual(acc.userForLink('link-b-5678'), null);
  assert.strictEqual(acc.removeForLink('link-b-5678').ok, false);
});
