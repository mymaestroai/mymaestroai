'use strict';
// Round-2 review fixes: (1) a committed swap is never rolled back, (2) the sign-in /start routes look at the restart gate
// again after the body read, (3) the restart watchdog. No real npm, client or restart.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cs = require('../lib/client-staging');
const { createComponentWatch } = require('../lib/component-watch');
const { restartGate } = require('../lib/restart');
const claudeRoutes = require('../lib/claude-signin-routes');
const codexRoutes = require('../lib/codex-signin-routes');

const SCOPE = ['node_modules', '@anthropic-ai'];
const NATIVE = process.platform === 'linux' ? `claude-agent-sdk-linux-${process.arch}` : `claude-agent-sdk-${process.platform}-${process.arch}`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ob-r2-'));
function put(base, name, version, root = SCOPE) {
  const dir = path.join(base, ...root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `@anthropic-ai/${name}`, version }));
  fs.writeFileSync(path.join(dir, 'marker.txt'), version);
  fs.writeFileSync(path.join(dir, 'sdk.mjs'), '// entry');
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
}
const marker = (base, name) => { try { return fs.readFileSync(path.join(base, ...SCOPE, name, 'marker.txt'), 'utf8'); } catch { return null; } };
const sdir = (dir, f) => path.join(dir, '.client-staging', f);

// ── 1. commit before clean-up ──
function staged(dir) {
  put(dir, 'claude-agent-sdk', '1.0.0'); put(dir, NATIVE, '1.0.0');
  const stagedRoot = [ '.client-staging', ...SCOPE ];
  put(dir, 'claude-agent-sdk', '1.2.0', stagedRoot); put(dir, NATIVE, '1.2.0', stagedRoot);
  fs.writeFileSync(sdir(dir, 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.2.0', at: Date.now() }));
}

for (const killAt of ['committed', 'applied', 'ready-removed', 'old-removed', 'leftovers-removed']) {
  test(`a process exit after "${killAt}" keeps the verified client and the next start only finishes the clean-up`, () => {
    const dir = tmp();
    try {
      staged(dir);
      const r1 = cs.applyStaged({ installDir: dir, log: () => {}, afterStep: (s) => { if (s === killAt) throw new Error('exit'); } });
      assert.strictEqual(r1.applied, false, 'the first start was cut short');
      assert.strictEqual(marker(dir, 'claude-agent-sdk'), '1.2.0');
      assert.strictEqual(JSON.parse(fs.readFileSync(sdir(dir, 'swap.json'), 'utf8')).committed, true);
      // the next start
      const r2 = cs.applyStaged({ installDir: dir, log: () => {} });
      assert.strictEqual(r2.applied, false);
      assert.strictEqual(marker(dir, 'claude-agent-sdk'), '1.2.0', 'never rolled back');
      assert.strictEqual(marker(dir, NATIVE), '1.2.0');
      for (const f of ['swap.json', 'ready.json', '.client-old']) assert.ok(!fs.existsSync(sdir(dir, f)), `${f} is gone`);
      assert.strictEqual(JSON.parse(fs.readFileSync(sdir(dir, 'applied.json'), 'utf8')).version, '1.2.0');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('an uncommitted swap.json is still rolled back at the next start', () => {
  const dir = tmp();
  try {
    staged(dir);
    // a kill in the middle of the moves: swap.json (not committed), the old SDK set aside, the new one in place
    const live = path.join(dir, ...SCOPE); const old = sdir(dir, '.client-old'); const st = path.join(dir, '.client-staging', ...SCOPE);
    const moves = [{ from: path.join(st, 'claude-agent-sdk'), to: path.join(live, 'claude-agent-sdk'), aside: path.join(old, 'claude-agent-sdk') }];
    fs.writeFileSync(sdir(dir, 'swap.json'), JSON.stringify({ version: '1.2.0', moves }));
    fs.mkdirSync(old, { recursive: true });
    fs.renameSync(moves[0].to, moves[0].aside); fs.renameSync(moves[0].from, moves[0].to);
    cs.applyStaged({ installDir: dir, log: () => {}, verify: () => ({ ok: false, reason: 'stop after the roll back' }) });
    assert.strictEqual(marker(dir, 'claude-agent-sdk'), '1.0.0', 'rolled back (the later attempt also failed its check)');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── 2. the gate is checked again after the body read ──
const REQ = { hubIdentKind: 'user', hubUser: { id: 'a1', role: 'admin' }, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost' } };
for (const [name, mod, base, makeEng] of [
  ['claude', claudeRoutes, '/api/claude-signin', (calls) => ({ state: () => null, start: async (o) => { calls.push(o); return { ok: true }; } })],
  ['codex', codexRoutes, '/api/codex-signin', (calls) => ({ state: () => null, start: (o) => { calls.push(o); return { ok: true }; } })],
]) {
  test(`${name} /start: the gate closing while the body is read gives 503 and the engine never starts`, async () => {
    restartGate.open();
    try {
      const calls = [];
      let release; const held = new Promise((r) => { release = r; });
      const eng = makeEng(calls);
      const p = mod.handle({
        method: 'POST', pathname: `${base}/start`, req: REQ, isAdminSession: () => true,
        readBody: async () => { await held; return '{}'; }, signIn: () => eng, words: {}, hasSignIn: () => false,
      });
      await new Promise((r) => setImmediate(r));   // the handler is now waiting on the body
      restartGate.close();
      release();
      const r = await p;
      assert.strictEqual(r.status, 503);
      assert.deepStrictEqual(r.body, restartGate.refusal());
      assert.strictEqual(calls.length, 0, 'start was never called');
    } finally { restartGate.open(); }
  });
}

// ── 3. the restart watchdog ──
test('a restart that leaves this process alive for 90 s opens the gate, publishes failed and counts an attempt', () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    fs.mkdirSync(path.join(dir, '.client-staging'), { recursive: true });
    fs.writeFileSync(sdir(dir, 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.3.0', at: Date.now() }));
    const timers = []; const events = []; let closed = false;
    const gate = { close: () => { closed = true; }, open: () => { closed = false; }, isClosed: () => closed };
    const w = createComponentWatch({
      stateFile: path.join(dir, 'data', 'component-watch.json'), installDir: dir,
      claudeInstalled: () => '1.0.0', setting: () => ({}), activeAgents: () => [], researchBusy: () => false, signInBusy: () => false,
      clientUpdateRestart: () => 'auto', publish: (type, data) => events.push({ type, ...data }), restartGate: gate,
      requestRestart: () => ({ mode: 'x' }), log: () => {},
      setTimer: (fn, ms) => { const t = { fn, ms, live: true, unref() { this.unrefd = true; } }; timers.push(t); return t; },
      clearTimer: (t) => { if (t) t.live = false; },
    });
    assert.strictEqual(w.maybeApplyClaude().state, 'applying');
    const fire = (ms) => { const t = timers.find(x => x.live && x.ms === ms); assert.ok(t, `a live ${ms} ms timer`); t.live = false; t.fn(); return t; };
    fire(3000);
    assert.strictEqual(closed, true, 'the gate is closed for the restart');
    const wd = timers.find(x => x.live && x.ms === 90000);
    assert.ok(wd && wd.unrefd, 'a 90 s watchdog, unref-ed');
    fire(90000);
    assert.strictEqual(closed, false, 'the gate is open again');
    assert.deepStrictEqual(events.filter(e => e.phase === 'failed'), [{ type: 'hub_update', phase: 'failed', what: 'claude', version: '1.3.0' }]);
    assert.strictEqual(JSON.parse(fs.readFileSync(sdir(dir, 'ready.json'), 'utf8')).attempts, 1, 'counted as a failed attempt');
    // not applying any more: the next quiet look can try again, and the second failure reaches the cap
    assert.strictEqual(w.maybeApplyClaude().state, 'applying');
    fire(3000); fire(90000);
    assert.ok(!fs.existsSync(sdir(dir, 'ready.json')), 'at the cap ready.json is gone');
    assert.strictEqual(cs.readFailed(dir).version, '1.3.0');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('review r3: the Claude engine never admits an attempt once the update restart is decided, even after waiting for an earlier attempt to drain', async () => {
  const fs2 = require('node:fs');
  const src = fs2.readFileSync(require('node:path').join(__dirname, '..', 'lib', 'claude-signin.js'), 'utf8');
  const drain = src.indexOf('await drained;');
  const check = src.indexOf("if (restartClosed()) return { ok: false, reason: 'restarting' };");
  const admit = src.indexOf("st = { state: 'starting', id");
  assert.ok(drain > 0 && check > drain && admit > check, 'checked after the drain wait and right before the attempt is admitted');
  const { createSignIn } = require('../lib/claude-signin');
  let spawned = 0;
  const eng = createSignIn({ restartClosed: () => true, spawn: Object.assign(() => { spawned++; throw new Error('no spawn'); }, { __fakeSpawn: true }), findClient: () => null, installClient: async () => false });
  const r = await eng.start({ mode: 'remote' });
  assert.deepStrictEqual([r.ok, r.reason], [false, 'restarting']);
  assert.notStrictEqual(eng.state().state, 'starting', 'nothing was admitted');
  assert.strictEqual(spawned, 0);
});

test('review r3: the Claude start route turns the engine\'s "restarting" into 503 with the plain words', async () => {
  const routes = require('../lib/claude-signin-routes');
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'claude-signin-routes.js'), 'utf8');
  assert.match(src, /if \(r && r\.reason === 'restarting'\) \{[\s\S]{0,700}return \{ status: 503, body \};/);
  assert.ok(typeof routes.handle === 'function');
});
