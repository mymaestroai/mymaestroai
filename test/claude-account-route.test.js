'use strict';
// The account facts on the Claude sign-in answer (admins only, kept 60 s with the signed-in answer, cleared with it) and on the
// ChatGPT status answer (admins only). A stand-in config folder in a temp dir; no real file is read, no real token is used.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('claude-account-route-');
const L = (n) => require(path.join(ISO.inst, 'lib', n));
const access = L('access');
const R = L('claude-signin-routes');
const W = L('welcome');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'claude-account-route-t-')));
const CLAUDE_DIR = path.join(TMP, 'claude');
const CODEX_DIR = path.join(TMP, 'codex');
fs.mkdirSync(CLAUDE_DIR, { recursive: true });
fs.mkdirSync(CODEX_DIR, { recursive: true });
const saved = { c: process.env.CLAUDE_CONFIG_DIR, x: process.env.CODEX_HOME };
process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR;
process.env.CODEX_HOME = CODEX_DIR;
test.after(() => {
  if (saved.c === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.c;
  if (saved.x === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved.x;
  fs.rmSync(TMP, { recursive: true, force: true }); fs.rmSync(ISO.root, { recursive: true, force: true });
});

const ADMIN = { id: 'a1', login: 'owner-login', name: 'Owner Display', role: 'admin' };
const MEMBER = { id: 'm1', login: 'sam-login', name: 'Sam', role: 'member' };
const asks = { admin: { hubIdentKind: 'user', hubUser: ADMIN }, member: { hubIdentKind: 'user', hubUser: MEMBER } };
const AUTH = { admins: () => [{ id: 'a1', name: 'Owner Display', createdAt: '2026-01-01T00:00:00Z' }] };
const ENGINE = { state: () => ({ state: 'idle' }) };

const claudeFile = path.join(CLAUDE_DIR, '.claude.json');
const writeClaude = (email) => fs.writeFileSync(claudeFile, JSON.stringify({
  oauthAccount: { emailAddress: email, planDisplayName: 'Claude Max', organizationName: 'Example Org', accessToken: 'fake-token-0000' },
  userID: 'u-fake-0000',
}));
const get = (who, signedIn = true, extra = {}) => R.handle({
  method: 'GET', pathname: '/api/claude-signin', req: asks[who], isAdminSession: access.isAdminSession, auth: AUTH,
  signIn: () => ENGINE, words: {}, hasSignIn: () => signedIn, ...extra,
});

test('admin, signed in: account is { email, plan, org } and nothing else from the file', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  const r = await get('admin');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.signedIn, true);
  assert.deepStrictEqual(r.body.account, { email: 'owner@example.com', plan: 'Claude Max', org: 'Example Org' });
  const json = JSON.stringify(r.body);
  assert.ok(!json.includes('fake-token-0000') && !json.includes('u-fake-0000'));
});

test('a member gets no account key at all', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  const r = await get('member');
  assert.ok(!('account' in r.body));
  assert.ok(!JSON.stringify(r.body).includes('owner@example.com'));
});

test('admin, signed out: account is null', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  const r = await get('admin', false);
  assert.strictEqual(r.body.signedIn, null);
  assert.strictEqual(r.body.account, null);
});

test('the file is read at most once a minute; a reset reads it again', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  assert.strictEqual((await get('admin', true, { now: () => 1000 })).body.account.email, 'owner@example.com');
  writeClaude('second@example.com');
  assert.strictEqual((await get('admin', true, { now: () => 2000 })).body.account.email, 'owner@example.com', 'still cached');
  R.resetSignedInCache();
  assert.strictEqual((await get('admin', true, { now: () => 3000 })).body.account.email, 'second@example.com', 'read again after a reset');
  writeClaude('third@example.com');
  assert.strictEqual((await get('admin', true, { now: () => 3000 + 61000 })).body.account.email, 'third@example.com', 'read again after 60 s');
});

test('after sign-out and after use-token the next answer reads the file again', async () => {
  for (const [p, extra] of [['/api/claude-signin/signout', { signOut: async () => ({ ok: true }) }], ['/api/claude-signin/use-token', {}]]) {
    R.resetSignedInCache(); writeClaude('owner@example.com');
    assert.strictEqual((await get('admin')).body.account.email, 'owner@example.com');
    writeClaude('other@example.com');
    const out = await R.handle({
      method: 'POST', pathname: p, req: asks.admin, isAdminSession: access.isAdminSession, auth: AUTH, signIn: () => ENGINE, words: {},
      hasSignIn: () => true, readBody: async () => '{}', ...extra,
    });
    assert.ok(out && out.status >= 200, p);
    assert.strictEqual((await get('admin')).body.account.email, 'other@example.com', p);
  }
});

test('signed in but the file is missing or unreadable: account null, signedIn true', async () => {
  R.resetSignedInCache(); fs.rmSync(claudeFile, { force: true });
  let r = await get('admin');
  assert.strictEqual(r.body.signedIn, true);
  assert.strictEqual(r.body.account, null);
  R.resetSignedInCache(); fs.writeFileSync(claudeFile, '{not json');
  r = await get('admin');
  assert.strictEqual(r.body.account, null);
});

// ── ChatGPT status ──
const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
const ID_TOKEN = 'x.' + b64({ email: 'owner@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }) + '.y';
const writeCodex = () => fs.writeFileSync(path.join(CODEX_DIR, 'auth.json'), JSON.stringify({ tokens: { id_token: ID_TOKEN, access_token: 'fake-access-0000', refresh_token: 'fake-refresh-0000' } }));
const STATUS = { ok: true, installed: true, signedIn: true, mode: 'chatgpt' };

test('chatgpt-status: admin signed in gets { email, plan }; no token text in the answer', () => {
  writeCodex();
  const out = W.withChatgptAccount(STATUS, access.isAdminSession(asks.admin));
  assert.deepStrictEqual(out.account, { email: 'owner@example.com', plan: 'ChatGPT Plus' });
  const json = JSON.stringify(out);
  for (const s of [ID_TOKEN, 'fake-access-0000', 'fake-refresh-0000', 'id_token']) assert.ok(!json.includes(s), s);
});

test('chatgpt-status: a member or non-admin gets the answer unchanged, no account key', () => {
  writeCodex();
  const out = W.withChatgptAccount(STATUS, access.isAdminSession(asks.member));
  assert.deepStrictEqual(out, STATUS);
  assert.ok(!('account' in out));
  assert.ok(!('account' in W.withChatgptAccount(STATUS, false)));
});

test('chatgpt-status: not signed in gets no account; unreadable file gives null', () => {
  writeCodex();
  assert.ok(!('account' in W.withChatgptAccount({ ...STATUS, signedIn: false }, true)));
  fs.rmSync(path.join(CODEX_DIR, 'auth.json'), { force: true });
  assert.strictEqual(W.withChatgptAccount(STATUS, true).account, null);
});

// ── only the account the client really uses is named ──
test('a sign-in token held in the settings file (not set aside): account is null even with a .claude.json present', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  const r = await get('admin', true, { tokenInfo: () => ({ held: true, aside: false }) });
  assert.strictEqual(r.body.signedIn, true);
  assert.strictEqual(r.body.account, null);
  assert.strictEqual(r.body.settingsToken, true);
  assert.ok(!JSON.stringify(r.body).includes('owner@example.com'));
});

test('a token that was set aside: the account comes from the file; no token held: the same', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  const aside = await get('admin', true, { tokenInfo: () => ({ held: true, aside: true }) });
  assert.deepStrictEqual(aside.body.account, { email: 'owner@example.com', plan: 'Claude Max', org: 'Example Org' });
  R.resetSignedInCache();
  const none = await get('admin', true, { tokenInfo: () => ({ held: false, aside: false }) });
  assert.strictEqual(none.body.account.email, 'owner@example.com');
});

test('a sign-in that has just finished: the first GET after it returns the fresh file contents, not the cached ones', async () => {
  R.resetSignedInCache(); writeClaude('old@example.com');
  assert.strictEqual((await get('admin')).body.account.email, 'old@example.com');   // now cached
  writeClaude('new@example.com');
  assert.strictEqual((await get('admin')).body.account.email, 'old@example.com', 'still cached before any sign-in finished');
  const done = { state: () => ({ state: 'done', id: 'x', startedAt: 123456 }) };
  const r = await get('admin', true, { signIn: () => done, onDone() {} });
  assert.strictEqual(r.body.account.email, 'new@example.com');
});

test('a member never sees the attempt or account, and the token facts are not asked for', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  let asked = false;
  const r = await get('member', true, { tokenInfo: () => { asked = true; return { held: true, aside: false }; } });
  assert.ok(!('account' in r.body) && !('attempt' in r.body) && !('settingsToken' in r.body));
  assert.strictEqual(asked, false);
});

// ── a client signed in only through the settings-file token is told it is signed in ──
test('hasSignIn false but a held token not set aside: admin answer is signedIn true, account null', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  const r = await get('admin', false, { tokenInfo: () => ({ held: true, aside: false }) });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.signedIn, true);
  assert.strictEqual(r.body.account, null);
  assert.ok(!JSON.stringify(r.body).includes('owner@example.com'));
});

test('hasSignIn false and the token set aside: the answer is not signed in, account null', async () => {
  R.resetSignedInCache(); writeClaude('owner@example.com');
  const r = await get('admin', false, { tokenInfo: () => ({ held: true, aside: true }) });
  // hasSignIn says false; the answer carries the falsy form (cachedSignedIn turns a false into null)
  assert.strictEqual(r.body.signedIn, null);
  assert.strictEqual(r.body.account, null);
});
