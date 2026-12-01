'use strict';
// lib/claude-signout.js, its use in lib/billing.js, and the /signout and /use-token routes. Every test uses a fresh folder under
// the temp dir as HOME / CLAUDE_CONFIG_DIR and for the marker; nothing of the real HOME or ~/.claude is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SO = require('../lib/claude-signout');
const billing = require('../lib/billing');
const hubSecrets = require('../lib/hub-secrets');
const R = require('../lib/claude-signin-routes');

const CRED = '{"claudeAiOauth":{"accessToken":"stand-in"}}';
const made = [];
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'claude-signout-t-')));
  made.push(d);
  return d;
}
function fresh() {
  const home = tmp();
  const dir = path.join(home, '.claude');
  fs.mkdirSync(dir);
  const marker = path.join(home, 'data', 'claude-token-aside.json');
  SO.setMarkerForTests(marker);
  return { home, dir, marker, env: { HOME: home, CLAUDE_CONFIG_DIR: dir, PATH: '/usr/bin' } };
}
function fakeRun(result = { code: 0 }) {
  const calls = [];
  const run = async (bin, args, env) => { calls.push({ bin, args, env }); return result; };
  return { run, calls };
}
function putToken(home, value = 'stand-in-token') {
  const f = path.join(home, '.env');
  fs.writeFileSync(f, 'CLAUDE_CODE_OAUTH_TOKEN=' + value + '\n');
  hubSecrets.loadEnvFile(f, { env: {} });
}
test.afterEach(() => { hubSecrets._resetForTests(); SO.setMarkerForTests(null); });
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const copyDir = (dir) => path.join(dir, SO.COPY_DIR);
const copies = (dir) => (fs.existsSync(copyDir(dir)) ? fs.readdirSync(copyDir(dir)) : []).filter((n) => SO.COPY_RE.test(n)).sort();
const stampOf = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

test('1. sign-out copies the sign-in file aside (0600), runs auth logout with a clean env, touches nothing else', async () => {
  const t = fresh();
  fs.writeFileSync(path.join(t.dir, '.credentials.json'), CRED, { mode: 0o600 });
  fs.writeFileSync(path.join(t.dir, 'settings.json'), '{"a":1}');
  const { run, calls } = fakeRun();
  const env = { ...t.env, CLAUDE_CODE_OAUTH_TOKEN: 'x', ANTHROPIC_API_KEY: 'y', ANTHROPIC_AUTH_TOKEN: 'z' };
  const r = await SO.signOut({ env, bin: '/bin/claude-fake', run, hasEnvToken: false, now: () => Date.UTC(2026, 11, 1, 12, 0, 0) });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.copied, true);
  const c = copies(t.dir);
  assert.strictEqual(c.length, 1);
  assert.strictEqual(c[0], 'credentials-20261201T120000Z.json');
  assert.strictEqual(fs.readFileSync(path.join(copyDir(t.dir), c[0]), 'utf8'), CRED);
  assert.strictEqual(fs.statSync(path.join(copyDir(t.dir), c[0])).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(copyDir(t.dir)).mode & 0o777, 0o700);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].args, ['auth', 'logout']);
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) assert.ok(!(k in calls[0].env), k + ' not passed');
  assert.strictEqual(calls[0].env.HOME, t.home);
  assert.strictEqual(calls[0].env.CLAUDE_CONFIG_DIR, t.dir);
  assert.strictEqual(fs.readFileSync(path.join(t.dir, 'settings.json'), 'utf8'), '{"a":1}');
  assert.strictEqual(fs.readFileSync(path.join(t.dir, '.credentials.json'), 'utf8'), CRED);   // the fake run removes nothing
  assert.deepStrictEqual(fs.readdirSync(t.dir).sort(), ['.credentials.json', SO.COPY_DIR, 'settings.json'].sort());
  assert.deepStrictEqual(fs.readdirSync(copyDir(t.dir)), [c[0]]);
  assert.strictEqual(SO.tokenAside(), false);
});

test('2. four sign-outs keep only the newest KEEP copies; other names are never pruned', async () => {
  const t = fresh();
  assert.strictEqual(SO.KEEP, 3);
  fs.writeFileSync(path.join(t.dir, '.credentials.json'), CRED, { mode: 0o600 });
  fs.mkdirSync(copyDir(t.dir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(copyDir(t.dir), 'notes.txt'), 'mine');
  fs.writeFileSync(path.join(copyDir(t.dir), 'credentials-garbage.json'), 'mine too');
  const stamps = [];
  for (let i = 0; i < 4; i++) {
    const now = Date.UTC(2026, 11, 1, 12, 0, i * 10);
    stamps.push(now);
    const r = await SO.signOut({ env: t.env, bin: 'b', run: fakeRun().run, now: () => now });
    assert.strictEqual(r.copied, true);
  }
  const c = copies(t.dir);
  assert.strictEqual(c.length, 3);
  const want = stamps.slice(1).map((ms) => 'credentials-' + stampOf(ms) + '.json');
  assert.deepStrictEqual(c, want);
  assert.strictEqual(fs.readFileSync(path.join(copyDir(t.dir), 'notes.txt'), 'utf8'), 'mine');
  assert.strictEqual(fs.readFileSync(path.join(copyDir(t.dir), 'credentials-garbage.json'), 'utf8'), 'mine too');
});

test('3. a symlinked .credentials.json stops the sign-out: no logout, no marker, link and target untouched', async () => {
  const t = fresh();
  const target = path.join(t.home, 'elsewhere.json');
  fs.writeFileSync(target, CRED, { mode: 0o640 });
  const link = path.join(t.dir, '.credentials.json');
  fs.symlinkSync(target, link);
  const { run, calls } = fakeRun();
  const r = await SO.signOut({ env: t.env, bin: 'b', run, hasEnvToken: true, now: () => 1e12 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'The sign-in file could not be copied aside, so nothing was changed.');
  assert.strictEqual(calls.length, 0);
  assert.ok(!fs.existsSync(t.marker));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(link), target);
  assert.strictEqual(copies(t.dir).length, 0);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), CRED);
  assert.strictEqual(fs.statSync(target).mode & 0o777, 0o640);
});

test('4. hasEnvToken writes the marker; billing stops giving the token until useTokenAgain', async () => {
  const t = fresh();
  putToken(t.home);
  assert.strictEqual(billing.claudeClientEnv({ HOME: '/h' }).CLAUDE_CODE_OAUTH_TOKEN, 'stand-in-token');
  assert.strictEqual(billing.settingsSignInToken(), 'stand-in-token');
  const r = await SO.signOut({ env: t.env, bin: 'b', run: fakeRun().run, hasEnvToken: true, now: () => 1e12 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.tokenSetAside, true);
  assert.ok(fs.existsSync(t.marker));
  assert.strictEqual(SO.tokenAside(), true);
  assert.strictEqual(billing.tokenSetAside(), true);
  assert.ok(!('CLAUDE_CODE_OAUTH_TOKEN' in billing.clientEnvWithoutApiKey({ CLAUDE_CODE_OAUTH_TOKEN: 'x', HOME: '/h' })));
  assert.ok(!('CLAUDE_CODE_OAUTH_TOKEN' in billing.claudeClientEnv({ HOME: '/h' })));
  assert.strictEqual(billing.settingsSignInToken(), null);
  assert.strictEqual(SO.useTokenAgain(), true);
  assert.strictEqual(SO.tokenAside(), false);
  assert.strictEqual(billing.claudeClientEnv({ HOME: '/h' }).CLAUDE_CODE_OAUTH_TOKEN, 'stand-in-token');
  assert.strictEqual(SO.useTokenAgain(), false);
});

test('5. a run answering code 1 is ok:false with an error sentence; the copy is still made', async () => {
  const t = fresh();
  fs.writeFileSync(path.join(t.dir, '.credentials.json'), CRED, { mode: 0o600 });
  const r = await SO.signOut({ env: t.env, bin: 'b', run: fakeRun({ code: 1 }).run, now: () => 1e12 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.copied, true);
  assert.strictEqual(typeof r.error, 'string');
  assert.ok(/\.$/.test(r.error) && r.error.length > 10);
  assert.strictEqual(copies(t.dir).length, 1);
});

test('6. no marker: tokenAside false and claudeClientEnv adds the hub-secrets token', () => {
  const t = fresh();
  putToken(t.home, 'tok-6');
  assert.strictEqual(SO.tokenAside(), false);
  assert.strictEqual(billing.tokenSetAside(), false);
  assert.strictEqual(billing.claudeClientEnv({ HOME: '/h', ANTHROPIC_API_KEY: 'k' }).CLAUDE_CODE_OAUTH_TOKEN, 'tok-6');
  assert.ok(!('ANTHROPIC_API_KEY' in billing.claudeClientEnv({ HOME: '/h', ANTHROPIC_API_KEY: 'k' })));
});

// ── routes ──
function routes(extra = {}) {
  const state = extra.state || 'idle';
  const calls = { signOut: 0 };
  const call = (admin, method, pathname) => R.handle({
    method, pathname, req: {}, isAdminSession: () => admin,
    readBody: async () => '{}', auth: { admins: () => [] },
    signIn: () => ({ state: () => ({ state }) }), words: {}, hasSignIn: () => true, onDone: () => {},
    signOut: async () => { calls.signOut++; return { ok: true, copied: true, tokenSetAside: false }; },
    tokenInfo: () => ({ held: true, aside: true }),
  });
  return { call, calls };
}

test('7. routes: signout and use-token and the admin-only GET fields', async () => {
  const t = fresh();
  R.resetSignedInCache();
  let x = routes();
  let r = await x.call(false, 'POST', '/api/claude-signin/signout');
  assert.strictEqual(r.status, 403);
  assert.strictEqual(x.calls.signOut, 0);
  r = await x.call(true, 'POST', '/api/claude-signin/signout');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true, copied: true, tokenSetAside: false });
  assert.strictEqual(x.calls.signOut, 1);

  x = routes({ state: 'link' });
  r = await x.call(true, 'POST', '/api/claude-signin/signout');
  assert.strictEqual(r.status, 409);
  assert.strictEqual(x.calls.signOut, 0);

  x = routes();
  fs.mkdirSync(path.dirname(t.marker), { recursive: true });
  fs.writeFileSync(t.marker, '{"aside":true}\n');
  assert.strictEqual(SO.tokenAside(), true);
  r = await x.call(false, 'POST', '/api/claude-signin/use-token');
  assert.strictEqual(r.status, 403);
  assert.ok(fs.existsSync(t.marker));
  r = await x.call(true, 'POST', '/api/claude-signin/use-token');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true });
  assert.ok(!fs.existsSync(t.marker));
  assert.strictEqual(SO.tokenAside(), false);

  r = await x.call(true, 'GET', '/api/claude-signin');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.settingsToken, true);
  assert.strictEqual(r.body.tokenAside, true);
  r = await x.call(false, 'GET', '/api/claude-signin');
  assert.strictEqual(r.status, 200);
  assert.ok(!('settingsToken' in r.body));
  assert.ok(!('tokenAside' in r.body));
});

test('an empty sign-in (left by a cancelled sign-in) is not copied, so it never pushes a real copy out', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const S = require('../lib/claude-signout');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signout-empty-'));
  fs.writeFileSync(path.join(dir, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"","refreshToken":"","expiresAt":0}}');
  assert.strictEqual(S.copyAside(dir, Date.UTC(2026, 11, 1, 12)), false);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => S.COPY_RE.test(n)), []);
  fs.writeFileSync(path.join(dir, '.credentials.json'), 'not json at all');
  assert.strictEqual(S.copyAside(dir, Date.UTC(2026, 11, 1, 13)), true, 'a file we do not understand is copied as it is');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('8. the marker is written 0600 through a random temp name, none left behind', async () => {
  const t = fresh();
  const r = await SO.signOut({ env: t.env, bin: 'b', run: fakeRun().run, hasEnvToken: true, now: () => 1e12 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.tokenSetAside, true);
  assert.ok(fs.existsSync(t.marker));
  assert.strictEqual(fs.statSync(t.marker).mode & 0o777, 0o600);
  assert.strictEqual(JSON.parse(fs.readFileSync(t.marker, 'utf8')).aside, true);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(t.marker)).filter((n) => n.includes('.tmp-')), []);
});

test('9. a marker path that is a link is replaced by the marker; the link target is never written', async () => {
  const t = fresh();
  const other = path.join(t.home, 'other.txt');
  fs.writeFileSync(other, 'keep me', { mode: 0o644 });
  fs.mkdirSync(path.dirname(t.marker), { recursive: true });
  fs.symlinkSync(other, t.marker);
  const r = await SO.signOut({ env: t.env, bin: 'b', run: fakeRun().run, hasEnvToken: true, now: () => 1e12 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(other, 'utf8'), 'keep me');
  assert.strictEqual(fs.statSync(other).mode & 0o777, 0o644);
  assert.ok(!fs.lstatSync(t.marker).isSymbolicLink());
  assert.strictEqual(JSON.parse(fs.readFileSync(t.marker, 'utf8')).aside, true);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(t.marker)).filter((n) => n.includes('.tmp-')), []);
});

test('10. a short write stops the copy with an error (copyAside throws, no complete copy is claimed)', () => {
  const t = fresh();
  fs.writeFileSync(path.join(t.dir, '.credentials.json'), CRED, { mode: 0o600 });
  const fsx = { ...fs, writeSync: () => 0, constants: fs.constants };
  assert.throws(() => SO.copyAside(t.dir, Date.UTC(2026, 11, 1, 12), fsx), /short write/);
  // the real file system still copies it
  assert.strictEqual(SO.copyAside(t.dir, Date.UTC(2026, 11, 1, 12, 0, 5)), true);
});

test('11. a failing write (EIO) also makes copyAside throw', () => {
  const t = fresh();
  fs.writeFileSync(path.join(t.dir, '.credentials.json'), CRED, { mode: 0o600 });
  const fsx = { ...fs, writeSync: () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); }, constants: fs.constants };
  assert.throws(() => SO.copyAside(t.dir, Date.UTC(2026, 11, 1, 12), fsx), /disk/);
});

test('12. routes: one account change at a time; a second gets 409 and changes nothing', async () => {
  R.resetSignedInCache();
  let release;
  const gate = new Promise((res) => { release = res; });
  const calls = { signOut: 0, start: 0 };
  const call = (pathname, over = {}) => R.handle({
    method: 'POST', pathname, req: {}, isAdminSession: () => true,
    readBody: async () => '{}', auth: { admins: () => [] },
    signIn: () => ({ state: () => ({ state: 'idle' }), start: async () => { calls.start++; return { ok: true }; } }),
    words: {}, hasSignIn: () => true, onDone: () => {},
    signOut: async () => { calls.signOut++; await gate; return { ok: true, copied: false, tokenSetAside: false }; },
    ...over,
  });
  const SENTENCE = 'Another sign-in change is under way. Try again in a moment.';
  const first = call('/api/claude-signin/signout');
  const second = await call('/api/claude-signin/signout');
  assert.strictEqual(second.status, 409);
  assert.strictEqual(second.body.error, SENTENCE);
  assert.strictEqual(calls.signOut, 1);
  const tok = await call('/api/claude-signin/use-token');
  assert.strictEqual(tok.status, 409);
  assert.strictEqual(tok.body.error, SENTENCE);
  const st = await call('/api/claude-signin/start');
  assert.strictEqual(st.status, 409);
  assert.strictEqual(st.body.error, SENTENCE);
  assert.strictEqual(calls.start, 0);
  release();
  const r1 = await first;
  assert.strictEqual(r1.status, 200);
  const third = await call('/api/claude-signin/signout');
  assert.strictEqual(third.status, 200);
  assert.strictEqual(calls.signOut, 2);
});
