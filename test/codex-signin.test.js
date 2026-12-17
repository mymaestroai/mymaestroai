'use strict';
// The ChatGPT (Codex) sign-in engine. No real program runs: spawn, install and the status check are fakes, and the guard refuses
// anything real under node --test. Names: owner, example.com.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const S = require('../lib/codex-signin');
const G = require('../lib/codex-signin-guard');

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-codex-client.js');
const flush = () => new Promise((r) => setImmediate(r));
const LINE = 'Open https://auth.openai.com/codex/device in your browser and enter this one-time code: ABCD-EFGH\n';

function harness(extra = {}) {
  const kids = [], kills = [], timers = [];
  const spawn = (bin, args, opts) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.pid = 4000 + kids.length; c.bin = bin; c.args = args; c.opts = opts;
    kids.push(c);
    return c;
  };
  spawn.__fakeSpawn = true;
  const setTimer = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimer = (t) => { if (t) t.cleared = true; };
  const si = S.createSignIn({
    spawn, setTimer, clearTimer, env: () => ({ PATH: '/x' }), findCodex: () => '/fake/codex',
    kill: (pid, sig) => kills.push([pid, sig]),
    loginStatus: async () => ({ installed: true, loggedIn: true, mode: 'chatgpt' }),
    ...extra,
  });
  return { si, kids, kills, timers };
}
async function started(h) { const r = h.si.start(); await flush(); return r; }

test('starts the device sign-in in its own process group with stdin ignored', async () => {
  const h = harness();
  const r = await started(h);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(h.kids[0].args, ['login', '--device-auth']);
  assert.strictEqual(h.kids[0].bin, '/fake/codex');
  assert.strictEqual(h.kids[0].opts.detached, true);
  assert.strictEqual(h.kids[0].opts.stdio[0], 'ignore');
  assert.strictEqual(h.si.state().state, 'starting');
});

test('link and code from stdout -> link state, then exit 0 -> checking -> done', async () => {
  const h = harness();
  const { id } = await started(h);
  h.kids[0].stdout.emit('data', Buffer.from(LINE));
  const a = h.si.state();
  assert.strictEqual(a.state, 'link');
  assert.strictEqual(a.link, 'https://auth.openai.com/codex/device');
  assert.strictEqual(a.userCode, 'ABCD-EFGH');
  assert.strictEqual(a.id, id);
  h.kids[0].emit('close', 0);
  assert.strictEqual(h.si.state().state, 'checking');
  assert.strictEqual(h.si.state().link, undefined);
  await flush();
  assert.strictEqual(h.si.state().state, 'done');
});

test('output shapes: split chunks, stderr, colours, code on its own line, any-line fallback', async () => {
  const shapes = [
    { name: 'split chunks', chunks: ['Open https://auth.openai.', 'com/codex/device in your browser\nEnter this one-time co', 'de: ABCD-EF', 'GH\n'] },
    { name: 'stderr', err: true, chunks: [LINE] },
    { name: 'ansi colours', chunks: ['\u001b[1mOpen\u001b[0m \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n', 'one-time code: \u001b[1mABCD-EFGH\u001b[0m\n'] },
    { name: 'own lines', chunks: ['Follow these steps:\n\n1. Open this link\n   https://auth.openai.com/codex/device\n\n2. Enter this one-time code (expires in 15 minutes)\n   ABCD-EFGH\n'] },
    { name: 'no word code', chunks: ['Go to https://auth.openai.com/codex/device\nYour key: ABCD-EFGH\n'] },
  ];
  for (const s of shapes) {
    const h = harness();
    await started(h);
    for (const c of s.chunks) h.kids[0][s.err ? 'stderr' : 'stdout'].emit('data', c);
    const a = h.si.state();
    assert.strictEqual(a.state, 'link', s.name);
    assert.strictEqual(a.link, 'https://auth.openai.com/codex/device', s.name);
    assert.strictEqual(a.userCode, 'ABCD-EFGH', s.name);
  }
});

test('a link alone (no code yet) stays starting; a half-arrived URL is not a link', async () => {
  const h = harness();
  await started(h);
  h.kids[0].stdout.emit('data', 'Open https://auth.openai.com/codex/dev');
  assert.strictEqual(h.si.state().state, 'starting');
  h.kids[0].stdout.emit('data', 'ice now\n');
  assert.strictEqual(h.si.state().state, 'starting');
  h.kids[0].stdout.emit('data', 'code: ABCD-EFGH\n');
  assert.strictEqual(h.si.state().state, 'link');
});

test('the parsers', () => {
  assert.strictEqual(S.extractLink('see https://auth.openai.com/codex/device. \n'), 'https://auth.openai.com/codex/device');
  assert.strictEqual(S.extractLink('http://auth.openai.com/codex/device \n'), null);
  assert.strictEqual(S.extractCode('code: AB-CD\nthe code is WXYZ1-2345\n'), 'WXYZ1-2345');
  assert.strictEqual(S.extractCode('code: ABCD-EFGH'), null, 'an unfinished line');
  assert.strictEqual(S.isCodeDisabled('Device code sign-in is not enabled. Enable it in your security settings.'), true);
  assert.strictEqual(S.isCodeDisabled(LINE), false);
});

test('device code sign-in turned off -> failed code-disabled with the plain sentence, group ended', async () => {
  const h = harness();
  await started(h);
  h.kids[0].stderr.emit('data', 'Error: device code login is not enabled for this account. Enable it in your ChatGPT security settings.\n');
  const a = h.si.state();
  assert.strictEqual(a.state, 'failed');
  assert.strictEqual(a.reason, 'code-disabled');
  assert.strictEqual(a.message, 'Turn on device code sign-in in your ChatGPT settings under Security, then press Sign in with ChatGPT again.');
  assert.ok(h.kills.some(([pid, sig]) => pid === -h.kids[0].pid && sig === 'SIGTERM'));
});

test('non-zero exit: network words -> network, anything else -> error', async () => {
  let h = harness();
  await started(h);
  h.kids[0].stderr.emit('data', 'request failed: could not resolve host\n');
  h.kids[0].emit('close', 1);
  assert.strictEqual(h.si.state().reason, 'network');
  h = harness();
  await started(h);
  h.kids[0].emit('close', 3);
  assert.strictEqual(h.si.state().reason, 'error');
});

test('exit 0 but not signed in with ChatGPT -> failed error', async () => {
  for (const status of [{ loggedIn: false, mode: null }, { loggedIn: true, mode: 'apikey' }]) {
    const h = harness({ loginStatus: async () => status });
    await started(h);
    h.kids[0].emit('close', 0);
    await flush();
    assert.strictEqual(h.si.state().state, 'failed');
    assert.strictEqual(h.si.state().reason, 'error');
  }
});

test('timeout (15 minutes) -> failed timeout and the group is killed', async () => {
  const h = harness();
  await started(h);
  const t = h.timers.find((x) => x.ms === 15 * 60 * 1000);
  assert.ok(t, 'a 15 minute timer');
  t.fn();
  assert.strictEqual(h.si.state().state, 'failed');
  assert.strictEqual(h.si.state().reason, 'timeout');
  assert.deepStrictEqual(h.kills[0], [-h.kids[0].pid, 'SIGTERM']);
  h.timers.find((x) => x.ms === 3000).fn();   // the grace period ends: no one left to be polite to
  assert.deepStrictEqual(h.kills[1], [-h.kids[0].pid, 'SIGKILL']);
});

test('cancel kills the whole group; a stale id changes nothing; a late exit is ignored', async () => {
  const h = harness();
  const { id } = await started(h);
  h.kids[0].stdout.emit('data', LINE);
  assert.deepStrictEqual(h.si.cancel('nope'), { ok: false, reason: 'stale' });
  assert.strictEqual(h.si.state().state, 'link');
  assert.deepStrictEqual(h.si.cancel(id), { ok: true });
  assert.strictEqual(h.si.state().state, 'cancelled');
  assert.deepStrictEqual(h.kills[0], [-h.kids[0].pid, 'SIGTERM']);
  h.kids[0].emit('close', 0);
  await flush();
  assert.strictEqual(h.si.state().state, 'cancelled');
  assert.strictEqual(h.si.state().link, undefined);
});

test('one attempt at a time: busy; a new one is allowed after the first ended', async () => {
  const h = harness();
  const a = await started(h);
  assert.deepStrictEqual(h.si.start(), { ok: false, reason: 'busy' });
  h.si.cancel(a.id);
  const b = await started(h);
  assert.strictEqual(b.ok, true);
  assert.notStrictEqual(b.id, a.id);
});

test('the hub exiting kills the group at once', async () => {
  const before = process.listenerCount('exit');
  const h = harness();
  await started(h);
  assert.strictEqual(process.listenerCount('exit'), before + 1);
  const hook = process.listeners('exit').at(-1);
  hook();
  assert.deepStrictEqual(h.kills[0], [-h.kids[0].pid, 'SIGKILL']);
  h.si.cancel();
  assert.strictEqual(process.listenerCount('exit'), before);
});

test('missing client: installs (injected), then runs; a failed install -> failed missing', async () => {
  let installs = 0;
  let h = harness({ findCodex: () => null, installCodex: async () => { installs++; return { ok: true, bin: '/fake/installed/codex' }; } });
  await started(h);
  assert.strictEqual(installs, 1);
  assert.strictEqual(h.kids[0].bin, '/fake/installed/codex');
  assert.strictEqual(h.si.state().state, 'starting');

  let seen = null;
  h = harness({ findCodex: () => null, installCodex: async () => new Promise((r) => { seen = r; }) });
  h.si.start(); await flush();
  assert.strictEqual(h.si.state().state, 'installing');
  seen({ ok: false, bin: null });
  await flush();
  assert.strictEqual(h.si.state().state, 'failed');
  assert.strictEqual(h.si.state().reason, 'missing');
  assert.strictEqual(h.kids.length, 0);

  h = harness({ findCodex: () => null, installCodex: async () => { throw new Error('boom'); } });
  await started(h);
  assert.strictEqual(h.si.state().reason, 'missing');
});

test('the guard refuses a real program and a real installer under test; allows only the byte-identical stand-in', async () => {
  assert.strictEqual(G.realAllowed(), false);
  assert.throws(() => G.guardProgram(process.execPath), /refused to run a real program/);
  assert.throws(() => G.guardProgram('/bin/true'), /refused/);
  assert.throws(() => G.guardProgram('codex'), /refused/);
  assert.throws(() => G.guardInstaller(), /refused/);
  assert.throws(() => G.guardInstaller(require('node:child_process').spawn), /refused/);
  assert.doesNotThrow(() => G.guardProgram(FIXTURE));
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'codex-guard-'));
  try {
    const copy = path.join(tmp, 'codex');
    fs.copyFileSync(FIXTURE, copy); fs.chmodSync(copy, 0o755);
    assert.doesNotThrow(() => G.guardProgram(copy), 'a byte-identical copy');
    fs.appendFileSync(copy, '\n// changed');
    assert.throws(() => G.guardProgram(copy), /refused/, 'one byte different');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  // The engine itself, with no injected spawn: a real program never starts.
  const h = S.createSignIn({ env: () => ({}), findCodex: () => process.execPath, loginStatus: undefined });
  h.start(); await flush();
  assert.strictEqual(h.state().state, 'failed');
  assert.strictEqual(h.state().reason, 'error');
  // And its default installer is refused too (missing client -> install refused -> missing).
  const m = S.createSignIn({ env: () => ({}), findCodex: () => null });
  m.start(); await flush();
  assert.strictEqual(m.state().reason, 'missing');
});

test('the real fixture runs through the engine with the real spawn, in its own group, and signs in', async () => {
  const kills = [];
  const si = S.createSignIn({
    env: () => ({ ...process.env, FAKE_CODEX_WAIT_MS: '50' }), findCodex: () => FIXTURE,
    loginStatus: async () => ({ loggedIn: true, mode: 'chatgpt' }),
    kill: (pid, sig) => { kills.push([pid, sig]); try { process.kill(pid, sig); } catch { /* gone */ } },
  });
  si.start();
  const t0 = Date.now();
  let sawLink = null;
  while (Date.now() - t0 < 8000) {
    const a = si.state();
    if (a.state === 'link') sawLink = a;
    if (a.state === 'done' || a.state === 'failed') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.strictEqual(si.state().state, 'done');
  assert.ok(sawLink, 'the link state was seen');
  assert.strictEqual(sawLink.userCode, 'ABCD-EFGH');
});

test('the link and the code never reach a console call', async () => {
  const calls = [];
  const saved = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) { saved[k] = console[k]; console[k] = (...a) => calls.push(a.map(String).join(' ')); }
  try {
    const R = require('../lib/codex-signin-routes');
    const h = harness();
    const asAdmin = () => true;
    await R.handle({ method: 'POST', pathname: '/api/codex-signin/start', req: {}, isAdminSession: asAdmin, readBody: async () => '', signIn: () => h.si });
    await flush();
    h.kids[0].stdout.emit('data', LINE);
    const got = await R.handle({ method: 'GET', pathname: '/api/codex-signin', req: {}, isAdminSession: asAdmin, signIn: () => h.si });
    assert.strictEqual(got.body.attempt.userCode, 'ABCD-EFGH');
    h.kids[0].stderr.emit('data', 'device code login is not enabled; enable it in security\n');
    h.kids[0].emit('close', 1);
    h.si.cancel();
  } finally { for (const k of Object.keys(saved)) console[k] = saved[k]; }
  assert.ok(!calls.some((c) => /ABCD-EFGH|auth\.example\.com/.test(c)), 'nothing logged');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-signin.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-signin-routes.js'), 'utf8');
  assert.ok(!/console\.|\blog\(/.test(src.replace(/\/\/.*$/gm, '')), 'the engine and routes have no logging call');
});

test('output is capped in memory (64 KB)', async () => {
  const h = harness();
  await started(h);
  for (let i = 0; i < 40; i++) h.kids[0].stdout.emit('data', 'x'.repeat(8192) + '\n');
  h.kids[0].stdout.emit('data', LINE);   // past the cap: ignored, no crash
  assert.strictEqual(h.si.state().state, 'starting');
});

test('isCodexSignInLink: only OpenAI\'s own sign-in pages; extractLink and the local address use the same rule', async () => {
  const good = ['https://auth.openai.com/codex/device', 'https://auth.openai.com/oauth/authorize?client_id=x&state=y', 'https://auth.openai.com/oauth/authorize'];
  const bad = ['https://auth.openai.com.evil.example/codex/device', 'https://evil.example/codex/device', 'http://auth.openai.com/codex/device',
    'https://auth.openai.com/codex/device/extra', 'https://auth.openai.com/help', 'https://user@auth.openai.com/codex/device',
    'https://auth.openai.com:8443/codex/device', 'https://auth.openai.com@evil.example/codex/device', 'not a url', '', null];
  for (const u of good) assert.strictEqual(S.isCodexSignInLink(u), true, u);
  for (const u of bad) assert.strictEqual(S.isCodexSignInLink(u), false, String(u));
  // a help URL before the real one is skipped; a lone bad URL is no link
  assert.strictEqual(S.extractLink('Docs: https://help.openai.com/codex \nOpen https://auth.openai.com/codex/device now\n'), 'https://auth.openai.com/codex/device');
  assert.strictEqual(S.extractLink('Open https://evil.example/codex/device \n'), null);
  const h = harness();
  await started(h);
  h.kids[0].stdout.emit('data', 'Open https://evil.example/codex/device\ncode: ABCD-EFGH\n');
  assert.strictEqual(h.si.state().state, 'starting', 'a foreign link is never published');
  h.kids[0].stdout.emit('data', 'Help https://help.openai.com/x \nOpen https://auth.openai.com/codex/device \n');
  assert.strictEqual(h.si.state().state, 'link');
  assert.strictEqual(h.si.state().link, 'https://auth.openai.com/codex/device');
});
