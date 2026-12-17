'use strict';
// Sign-in that finishes by itself at the machine: isAtMachine, the mode the routes pass, the browser-opener capture, and the
// Claude and ChatGPT engines against the stand-in clients (test/fixtures/fake-*-client.js). No real client, browser, npm or network:
// the only things listened on are the stand-ins' own 127.0.0.1 servers. Temp folders are removed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('local-signin-iso-');
const CS = require(path.join(ISO.inst, 'lib', 'claude-signin'));
const XS = require('../lib/codex-signin');
const CAP = require('../lib/browser-capture');
const { isAtMachine, isLocalFirstRun } = require('../lib/welcome');
const claudeRoutes = require('../lib/claude-signin-routes');
const codexRoutes = require('../lib/codex-signin-routes');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'local-signin-')));
test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); fs.rmSync(ISO.root, { recursive: true, force: true }); });
const CLAUDE_BIN = path.join(TMP, 'claude');
fs.copyFileSync(path.join(__dirname, 'fixtures', 'fake-claude-client.js'), CLAUDE_BIN);
fs.chmodSync(CLAUDE_BIN, 0o755);
const CODEX_BIN = path.join(TMP, 'codex');
fs.copyFileSync(path.join(__dirname, 'fixtures', 'fake-codex-client.js'), CODEX_BIN);
fs.chmodSync(CODEX_BIN, 0o755);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(15); }
}
function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
  });
}
/** The address the client would call back: the redirect_uri inside the sign-in link, plus a code. */
function callbackOf(link) {
  const back = new URL(link).searchParams.get('redirect_uri');
  return back + '?code=test';
}
/** Runs fn with console output captured; returns what was written. */
async function quietly(fn) {
  const logged = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  console.log = console.error = console.warn = console.info = (...a) => logged.push(a.join(' '));
  try { await fn(); } finally { Object.assign(console, orig); }
  return logged;
}
/** A browser-capture wrapper that remembers the folder it made. */
function spyCapture() {
  const made = [];
  return { made, start: (o) => { const c = CAP.start(o); if (c) made.push(c.dir); return c; } };
}

// ── isAtMachine ──
const req = (addr, headers = {}) => ({ socket: { remoteAddress: addr }, headers });

test('isAtMachine: loopback + local Host + no relay header', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    for (const h of ['127.0.0.1:3000', 'localhost', 'LocalHost:8080', '[::1]:3000']) assert.strictEqual(isAtMachine(req(a, { host: h })), true, `${a} ${h}`);
  }
  assert.strictEqual(isAtMachine(req('192.0.2.20', { host: 'localhost:3000' })), false);
  assert.strictEqual(isAtMachine(req('127.0.0.1', { host: 'owner.example.com' })), false);
  assert.strictEqual(isAtMachine(req('127.0.0.1', {})), false);
  assert.strictEqual(isAtMachine(req('127.0.0.1', { host: 'localhost', 'X-Forwarded-For': '203.0.113.9' })), false);
  assert.strictEqual(isAtMachine(req('127.0.0.1', { host: 'localhost', 'tailscale-user-login': 'x' })), false);
  assert.strictEqual(isAtMachine(null), false);
  assert.strictEqual(isAtMachine(undefined), false);
});

test('isLocalFirstRun is gone: the setup code is always required', () => {
  assert.strictEqual(isLocalFirstRun, undefined);
});

// ── the routes pass the mode, from the request itself ──
test('Claude and ChatGPT routes: mode is local only at the machine, never from the body', async () => {
  const at = Object.assign(req('127.0.0.1', { host: 'localhost:3000' }), { body: 'mode=local' });
  const away = req('192.0.2.20', { host: 'owner.example.com' });
  const viaProxy = req('127.0.0.1', { host: 'localhost', 'x-forwarded-for': '203.0.113.9' });
  const seen = [];
  const engine = { start: (o) => { seen.push(o && o.mode); return { ok: true, id: 'x' }; }, state: () => ({ state: 'starting' }), cancel: () => ({ ok: true }) };
  const readBody = async () => JSON.stringify({ mode: 'local' });
  for (const r of [at, away, viaProxy]) {
    await claudeRoutes.handle({ method: 'POST', pathname: '/api/claude-signin/start', req: r, isAdminSession: () => true, readBody, signIn: () => engine, hasSignIn: () => true });
    await codexRoutes.handle({ method: 'POST', pathname: '/api/codex-signin/start', req: r, isAdminSession: () => true, readBody, signIn: () => engine });
  }
  assert.deepStrictEqual(seen, ['local', 'local', 'remote', 'remote', 'remote', 'remote']);
});

test('start routes: { useCode: true } forces remote at the machine; it can never force local; a bad body changes nothing', async () => {
  const at = req('127.0.0.1', { host: 'localhost:3000' });
  const away = req('192.0.2.20', { host: 'owner.example.com' });
  const seen = [];
  const engine = { start: (o) => { seen.push(o && o.mode); return { ok: true, id: 'x' }; }, state: () => ({ state: 'starting' }), cancel: () => ({ ok: true }) };
  const bodies = [JSON.stringify({ useCode: true }), JSON.stringify({ useCode: 'yes' }), JSON.stringify({ useCode: false, mode: 'local' }), '', '{ not json', JSON.stringify({ useCode: true }) + ' '.repeat(9000)];
  for (const b of bodies) {
    for (const r of [at, away]) {
      await claudeRoutes.handle({ method: 'POST', pathname: '/api/claude-signin/start', req: r, isAdminSession: () => true, readBody: async () => b, signIn: () => engine, hasSignIn: () => true });
      await codexRoutes.handle({ method: 'POST', pathname: '/api/codex-signin/start', req: r, isAdminSession: () => true, readBody: async () => b, signIn: () => engine });
    }
  }
  // per body: [claude at, codex at, claude away, codex away]; away is always remote, at is local unless the body is exactly { useCode: true }
  assert.deepStrictEqual(seen, [
    'remote', 'remote', 'remote', 'remote',
    'local', 'local', 'remote', 'remote',
    'local', 'local', 'remote', 'remote',
    'local', 'local', 'remote', 'remote',
    'local', 'local', 'remote', 'remote',
    'local', 'local', 'remote', 'remote',
  ]);
  // a body that cannot be read changes nothing
  seen.length = 0;
  await claudeRoutes.handle({ method: 'POST', pathname: '/api/claude-signin/start', req: at, isAdminSession: () => true, readBody: async () => { throw new Error('gone'); }, signIn: () => engine, hasSignIn: () => true });
  assert.deepStrictEqual(seen, ['local']);
});

// ── the capture ──
test('capture picks a provider address or a redirect to localhost, and ignores others', () => {
  for (const u of [
    'https://claude.com/cai/oauth/authorize?x=1', 'https://console.anthropic.com/oauth', 'https://platform.claude.com/a', 'https://auth.openai.com/oauth/authorize',
    'https://chatgpt.com/x', 'https://sub.openai.com/x', 'https://anthropic.com/',
    'https://example.org/oauth?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback',
    'https://example.org/oauth?redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback',
  ]) assert.strictEqual(CAP.isSignInUrl(u), true, u);
  for (const u of [
    'https://example.org/', 'https://evilclaude.ai/', 'https://claude.ai.evil.example/', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url', '',
    'https://example.org/?redirect_uri=https%3A%2F%2Fexample.com', 'http://localhost:3000/',
  ]) assert.strictEqual(CAP.isSignInUrl(u), false, u);
  assert.strictEqual(CAP.pickUrl('https://example.org/x\nhttps://claude.ai/first\nhttps://auth.openai.com/second\n'), 'https://claude.ai/first');
  assert.strictEqual(CAP.pickUrl('https://example.org/x\n'), null);
  assert.strictEqual(CAP.pickUrl(''), null);
});

test('capture: private folder with executable openers, first address written down, polled, folder removed', async () => {
  const cap = CAP.start({ tmpdir: TMP, pollMs: 20 });
  assert.ok(cap);
  assert.strictEqual(fs.statSync(cap.dir).mode & 0o777, 0o700);
  for (const n of ['xdg-open', 'open', 'sensible-browser', 'x-www-browser', 'gnome-open', 'kde-open', 'wslview']) {
    const f = path.join(cap.dir, n);
    assert.ok(fs.statSync(f).isFile(), n);
    fs.accessSync(f, fs.constants.X_OK);
  }
  const env = cap.env({ PATH: '/usr/bin', KEEP: '1' });
  assert.strictEqual(env.PATH, cap.dir + path.delimiter + '/usr/bin');
  assert.strictEqual(env.KEEP, '1');
  assert.strictEqual(path.dirname(env.BROWSER), cap.dir);
  assert.ok(fs.existsSync(env.BROWSER));
  let got = null;
  cap.poll((u) => { got = u; });
  execFileSync(path.join(cap.dir, 'xdg-open'), ['--new-window', 'https://example.org/noise', 'https://ignored.example/second']);   // first http(s) argument only
  await sleep(80);
  assert.strictEqual(got, null, 'an address that is not the provider is not the link');
  execFileSync(path.join(cap.dir, 'open'), ['https://claude.com/cai/oauth/authorize?a=1']);
  await until(() => got, 'captured link', 3000);
  assert.strictEqual(got, 'https://claude.com/cai/oauth/authorize?a=1');
  assert.deepStrictEqual(fs.readFileSync(cap.file, 'utf8').split('\n').filter(Boolean), ['https://example.org/noise', 'https://claude.com/cai/oauth/authorize?a=1']);
  cap.stop();
  assert.strictEqual(fs.existsSync(cap.dir), false, 'the folder is removed');
});

test('capture is not set up on Windows (the caller goes on without it)', () => {
  assert.strictEqual(CAP.start({ platform: 'win32', tmpdir: TMP }), null);
});

// ── Claude, local ──
function claudeSetup({ mode = '', captureWaitMs, spy = spyCapture() } = {}) {
  const cfg = fs.mkdtempSync(path.join(TMP, 'cfg-'));
  const env = { PATH: process.env.PATH, HOME: cfg, CLAUDE_CONFIG_DIR: cfg, FAKE_CLAUDE_MODE: mode };
  const si = CS.createSignIn({
    env: () => env, findClient: () => ({ bin: CLAUDE_BIN, source: 'test' }), browserCapture: spy,
    verify: async () => ({ ok: true, state: 'ready' }), captureWaitMs,
  });
  return { si, cfg, spy };
}

test('Claude, local: the captured address is the link; requesting its callback finishes by itself -> done; folder removed; nothing logged', async () => {
  const t = claudeSetup();
  let link;
  const logged = await quietly(async () => {
    const first = await t.si.start({ mode: 'local' });
    assert.strictEqual(first.ok, true);
    const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'link');
    link = s.link;
    assert.strictEqual(s.mode, 'local');
    assert.strictEqual(s.finishesByItself, true);
    assert.strictEqual(new URL(link).hostname, 'claude.com');
    assert.notStrictEqual(link, 'https://claude.com/cai/oauth/authorize?code=true&state=standin', 'not the printed (manual) address');
    assert.strictEqual(await get(callbackOf(link)), 200);
    await until(() => t.si.state().state === 'done', 'done');
  });
  assert.ok(fs.existsSync(path.join(t.cfg, '.credentials.json')));
  assert.strictEqual(t.si.state().link, undefined);
  assert.strictEqual(t.spy.made.length, 1);
  await until(() => !fs.existsSync(t.spy.made[0]), 'the capture folder to go');
  assert.deepStrictEqual(logged, []);
  assert.ok(!logged.join('').includes('claude.com'));
});

test('Claude, local: the printed address is kept as attempt.manualLink, and a pasted code is accepted in local mode too', async () => {
  const t = claudeSetup();
  await t.si.start({ mode: 'local' });
  const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x.manualLink && x; }, 'local link with the manual address');
  assert.strictEqual(s.mode, 'local');
  assert.strictEqual(s.manualLink, 'https://claude.com/cai/oauth/authorize?code=true&state=standin');
  assert.notStrictEqual(s.link, s.manualLink);
  // remote attempts have no separate manual link (their link is the manual one)
  assert.deepStrictEqual(t.si.submitCode('GOOD-CODE-12345'), { ok: true });
  await until(() => t.si.state().state === 'done', 'done');
  assert.strictEqual(t.si.state().manualLink, undefined);
});

test('Claude, remote: no manualLink field', async () => {
  const t = claudeSetup();
  await t.si.start({ mode: 'remote' });
  const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'link');
  assert.strictEqual(s.manualLink, undefined);
  t.si.cancel();
});

test('Claude, local: nothing captured -> after the wait the manual link (paste a code), then the code finishes it', async () => {
  const t = claudeSetup({ mode: 'nocapture', captureWaitMs: 300 });
  await t.si.start({ mode: 'local' });
  await sleep(100);
  assert.strictEqual(t.si.state().state, 'starting', 'it waits for the captured address first');
  const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'manual link');
  assert.strictEqual(s.link, 'https://claude.com/cai/oauth/authorize?code=true&state=standin');
  assert.strictEqual(s.mode, 'remote');
  assert.strictEqual(s.finishesByItself, false);
  assert.deepStrictEqual(t.si.submitCode('GOOD-CODE-12345'), { ok: true });
  await until(() => t.si.state().state === 'done', 'done');
  await until(() => !fs.existsSync(t.spy.made[0]), 'the capture folder to go');
});

test('Claude, remote: no capture is made, the printed address is the link and is manual', async () => {
  const t = claudeSetup();
  await t.si.start({ mode: 'remote' });
  const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'link');
  assert.strictEqual(s.mode, 'remote');
  assert.strictEqual(s.finishesByItself, false);
  assert.strictEqual(t.spy.made.length, 0);
  t.si.cancel();
});

test('Claude, local: cancelling removes the capture folder', async () => {
  const t = claudeSetup();
  await t.si.start({ mode: 'local' });
  await until(() => t.si.state().state === 'link', 'link');
  assert.strictEqual(fs.existsSync(t.spy.made[0]), true);
  t.si.cancel();
  assert.strictEqual(fs.existsSync(t.spy.made[0]), false);
});

// ── ChatGPT, local ──
function codexSetup({ mode = '', spy = spyCapture(), extraEnv = {} } = {}) {
  const si = XS.createSignIn({
    env: () => ({ PATH: process.env.PATH, FAKE_CODEX_MODE: mode, ...extraEnv }), findCodex: () => CODEX_BIN, browserCapture: spy,
    loginStatus: async () => ({ installed: true, loggedIn: true, mode: 'chatgpt' }),
  });
  return { si, spy };
}

test('ChatGPT, local: `codex login` (not device auth), captured link, callback requested -> checking -> done; folder removed; nothing logged', async () => {
  const t = codexSetup();
  const logged = await quietly(async () => {
    assert.strictEqual(t.si.start({ mode: 'local' }).ok, true);
    const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'link');
    assert.strictEqual(s.mode, 'local');
    assert.strictEqual(s.finishesByItself, true);
    assert.strictEqual(s.userCode, undefined);
    assert.strictEqual(new URL(s.link).hostname, 'auth.openai.com');
    assert.strictEqual(await get(callbackOf(s.link)), 200);
    await until(() => t.si.state().state === 'done', 'done');
  });
  assert.strictEqual(t.spy.made.length, 1);
  await until(() => !fs.existsSync(t.spy.made[0]), 'the capture folder to go');
  assert.deepStrictEqual(logged, []);
});

test('ChatGPT, local: when nothing is captured the printed address is the link', async () => {
  const t = codexSetup({ mode: 'noopen' });
  t.si.start({ mode: 'local' });
  const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'link');
  assert.strictEqual(s.mode, 'local');
  assert.strictEqual(s.finishesByItself, true);
  assert.strictEqual(new URL(s.link).hostname, 'auth.openai.com');
  assert.strictEqual(await get(callbackOf(s.link)), 200);
  await until(() => t.si.state().state === 'done', 'done');
});

test('ChatGPT, remote: today\'s device auth, a manual link with its code', async () => {
  const t = codexSetup();
  t.si.start({ mode: 'remote' });
  const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'link');
  assert.strictEqual(s.mode, 'remote');
  assert.strictEqual(s.finishesByItself, false);
  assert.strictEqual(s.userCode, 'ABCD-EFGH');
  assert.strictEqual(t.spy.made.length, 0);
  await until(() => t.si.state().state === 'done', 'done');
});

test('ChatGPT, local: cancelling removes the capture folder', async () => {
  const t = codexSetup();
  t.si.start({ mode: 'local' });
  await until(() => t.si.state().state === 'link', 'link');
  t.si.cancel();
  assert.strictEqual(fs.existsSync(t.spy.made[0]), false);
});

// ── local: the code way is always reachable, and only Claude's own page is published ──
test('Claude, local: the captured address wins before the printed manual one -> link first, then manualLink arrives', async () => {
  const t = claudeSetup({ mode: 'latemanual' });
  await t.si.start({ mode: 'local' });
  const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'link');
  assert.strictEqual(s.mode, 'local');
  assert.strictEqual(s.manualLink, undefined, 'the manual address is not printed yet');
  const m = await until(() => { const x = t.si.state(); return x.state === 'link' && x.manualLink && x; }, 'manual link', 4000);
  assert.strictEqual(m.manualLink, 'https://claude.com/cai/oauth/authorize?code=true&state=standin');
  assert.strictEqual(m.link, s.link, 'the link itself did not change');
  t.si.cancel();
});

test('Claude, local: a late manual address that is not Claude\'s page is never published as manualLink', async () => {
  const t = claudeSetup({ mode: 'evilmanual-late' });
  await t.si.start({ mode: 'local' });
  await until(() => t.si.state().state === 'link', 'link');
  await sleep(1200);
  const s = t.si.state();
  assert.strictEqual(s.state, 'link');
  assert.strictEqual(s.manualLink, undefined);
  assert.ok(!JSON.stringify(s).includes('evil'));
  t.si.cancel();
});

test('Claude, local: a captured address that is not Claude\'s page is not published; the manual one is used when it passes', async () => {
  const bad = { start: () => ({ env: (e) => e, poll: (cb) => cb('https://claude.com.evil.example/cai/oauth/authorize?x=1'), stop() {} }) };
  const t = claudeSetup({ captureWaitMs: 200, spy: bad });
  await t.si.start({ mode: 'local' });
  const s = await until(() => { const x = t.si.state(); return x.state === 'link' && x; }, 'link');
  assert.strictEqual(s.link, 'https://claude.com/cai/oauth/authorize?code=true&state=standin');
  assert.strictEqual(s.mode, 'remote');
  t.si.cancel();
});

test('Claude, local: a captured address that is refused and a manual one that is refused -> the attempt fails, nothing published', async () => {
  const bad = { start: () => ({ env: (e) => e, poll: (cb) => cb('http://claude.com/cai/oauth/authorize?x=1'), stop() {} }) };
  const t = claudeSetup({ mode: 'evilmanual', captureWaitMs: 200, spy: bad });
  await t.si.start({ mode: 'local' });
  const s = await until(() => { const x = t.si.state(); return x.state === 'failed' && x; }, 'failed');
  assert.strictEqual(s.link, undefined);
});
