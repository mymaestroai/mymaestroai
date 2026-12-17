'use strict';
// The Claude client swap is all or nothing (swap.json, rollback, verification), a failed apply is never retried in a loop
// (failed.json, attempt cap, the notice), and the restart gate refuses new work with the same words everywhere.
// Temp folders and injected runners only: no real npm, claude, codex or server runs here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cs = require('../lib/client-staging');
const { createComponentWatch } = require('../lib/component-watch');
const restart = require('../lib/restart');

const SCOPE = ['node_modules', '@anthropic-ai'];
const NATIVE = process.platform === 'linux' ? `claude-agent-sdk-linux-${process.arch}` : `claude-agent-sdk-${process.platform}-${process.arch}`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'client-swap-'));
function put(base, name, version, { entry = true, bin = true, marker = null } = {}) {
  const dir = path.join(base, ...SCOPE, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `@anthropic-ai/${name}`, version }));
  fs.writeFileSync(path.join(dir, 'marker.txt'), marker || version);
  if (entry) fs.writeFileSync(path.join(dir, 'sdk.mjs'), '// entry');
  if (bin) fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
}
const marker = (base, name) => { try { return fs.readFileSync(path.join(base, ...SCOPE, name, 'marker.txt'), 'utf8'); } catch { return null; } };
const staging = (dir, ...p) => path.join(dir, '.client-staging', ...p);
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
/** An install with 1.0.0 live (the SDK and this computer's native client) and 1.2.0 staged and ready. */
function rig(over = {}) {
  const dir = tmp();
  put(dir, 'claude-agent-sdk', '1.0.0'); put(dir, NATIVE, '1.0.0');
  const staged = path.join(dir, '.client-staging');
  put(staged, 'claude-agent-sdk', '1.2.0', over.sdk); put(staged, NATIVE, '1.2.0', over.native);
  fs.writeFileSync(path.join(staged, 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.2.0', at: Date.now(), ...(over.ready || {}) }));
  return dir;
}
const lines = [];
const log = (m) => lines.push(m);
const NAMES = ['claude-agent-sdk', NATIVE].sort();
const allOld = (dir) => NAMES.every(n => marker(dir, n) === '1.0.0');

// ── swap.json before the first move; interrupted at each step ──
test('swap.json lists every move before the first one is made', () => {
  const dir = rig();
  try {
    let seen = null;
    const orig = fs.renameSync;
    fs.renameSync = function (from, to) { if (!seen && fs.existsSync(staging(dir, 'swap.json'))) seen = json(staging(dir, 'swap.json')); return orig.apply(this, arguments); };
    try { assert.strictEqual(cs.applyStaged({ installDir: dir, log }).applied, true); } finally { fs.renameSync = orig; }
    assert.strictEqual(seen.version, '1.2.0');
    assert.deepStrictEqual(seen.moves.map(m => path.basename(m.to)), NAMES);
    for (const m of seen.moves) {
      assert.strictEqual(m.from, staging(dir, ...SCOPE, path.basename(m.to)));
      assert.strictEqual(m.aside, staging(dir, '.client-old', path.basename(m.to)));
    }
    assert.ok(!fs.existsSync(staging(dir, 'swap.json')), 'deleted after the verified swap');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a swap killed after any number of its steps is rolled back as a whole at the next start, then tried again', () => {
  const steps = NAMES.length * 2;   // each folder: set the old one aside, move the new one in
  for (let done = 0; done <= steps; done++) {
    const dir = rig();
    try {
      const moves = NAMES.map(n => ({ from: staging(dir, ...SCOPE, n), to: path.join(dir, ...SCOPE, n), aside: staging(dir, '.client-old', n) }));
      fs.mkdirSync(staging(dir, '.client-old'), { recursive: true });
      fs.writeFileSync(staging(dir, 'swap.json'), JSON.stringify({ version: '1.2.0', moves }));
      fs.writeFileSync(staging(dir, 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.2.0', at: 1, attempts: 1 }));
      let k = 0;
      for (const m of moves) {
        if (k++ < done) fs.renameSync(m.to, m.aside);
        if (k++ < done) fs.renameSync(m.from, m.to);
      }
      // a dead check first: the state is mixed whenever 0 < done < steps
      const r = cs.applyStaged({ installDir: dir, log });
      // the interrupted swap was undone in full and the retry (second attempt) then completed
      assert.strictEqual(r.applied, true, `after ${done} steps: ${JSON.stringify(r)}`);
      for (const n of NAMES) assert.strictEqual(marker(dir, n), '1.2.0', `${n} after ${done} steps`);
      assert.ok(!fs.existsSync(staging(dir, 'swap.json')));
      assert.ok(!fs.existsSync(staging(dir, '.client-old')));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('an interrupted swap whose retry cap is spent ends as a failed version, with the old client whole', () => {
  for (let done = 0; done <= NAMES.length * 2; done++) {
    const dir = rig();
    try {
      const moves = NAMES.map(n => ({ from: staging(dir, ...SCOPE, n), to: path.join(dir, ...SCOPE, n), aside: staging(dir, '.client-old', n) }));
      fs.mkdirSync(staging(dir, '.client-old'), { recursive: true });
      fs.writeFileSync(staging(dir, 'swap.json'), JSON.stringify({ version: '1.2.0', moves }));
      fs.writeFileSync(staging(dir, 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.2.0', at: 1, attempts: cs.MAX_APPLY_ATTEMPTS }));
      let k = 0;
      for (const m of moves) { if (k++ < done) fs.renameSync(m.to, m.aside); if (k++ < done) fs.renameSync(m.from, m.to); }
      const r = cs.applyStaged({ installDir: dir, log });
      assert.strictEqual(r.applied, false);
      assert.strictEqual(r.reason, 'too many attempts');
      assert.ok(allOld(dir), `the old client is whole after ${done} steps`);
      assert.ok(!fs.existsSync(staging(dir, 'ready.json')));
      assert.strictEqual(json(staging(dir, 'failed.json')).version, '1.2.0');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a swap.json that points outside the install is ignored, never followed', () => {
  const dir = rig();
  const outside = tmp();
  try {
    fs.mkdirSync(path.join(outside, 'x'));
    fs.writeFileSync(staging(dir, 'swap.json'), JSON.stringify({ version: '1.2.0', moves: [{ from: path.join(outside, 'x'), to: path.join(outside, 'y'), aside: null }] }));
    assert.strictEqual(cs.applyStaged({ installDir: dir, log }).applied, true);
    assert.ok(fs.existsSync(path.join(outside, 'x')) && !fs.existsSync(path.join(outside, 'y')), 'nothing outside was touched');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

// ── a move that fails part way ──
test('a failing move rolls back every completed move; the aside copies are kept when the rollback itself fails, and it is reported', () => {
  const dir = rig();
  try {
    // the 4th rename (the last folder moving in) fails with a plain error, and so does every rename after it (the rollback cannot move the aside copy back)
    const orig = fs.renameSync; let n = 0;
    fs.renameSync = function (from, to) { if (!/@anthropic-ai/.test(String(from) + String(to))) return orig.apply(this, arguments); n++; if (n >= 4) { const e = new Error('disk gone'); e.code = 'EIO'; throw e; } return orig.apply(this, arguments); };
    let r;
    try { r = cs.applyStaged({ installDir: dir, log }); } finally { fs.renameSync = orig; }
    assert.strictEqual(r.applied, false);
    assert.strictEqual(r.reason, 'move failed');
    assert.ok(r.rollbackFailed, 'a rollback failure is in the result, never swallowed');
    assert.ok(fs.existsSync(staging(dir, '.client-old')), 'the aside copies stay');
    assert.ok(fs.existsSync(staging(dir, 'swap.json')), 'and so does the record of the swap');
    assert.match(json(staging(dir, 'failed.json')).reason, /could not be put back/);
    assert.ok(lines.some(l => /could not put the old Claude client back/.test(l)));
    // the next start finishes the rollback (the disk is fine now)
    const again = cs.applyStaged({ installDir: dir, log });
    assert.strictEqual(again.applied, false);
    assert.ok(allOld(dir));
    assert.ok(!fs.existsSync(staging(dir, 'swap.json')) && !fs.existsSync(staging(dir, '.client-old')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a failing move with a working rollback leaves the old client whole and no swap record', () => {
  const dir = rig();
  try {
    const orig = fs.renameSync; let n = 0;
    fs.renameSync = function (from, to) { if (!/@anthropic-ai/.test(String(from) + String(to))) return orig.apply(this, arguments); n++; if (n === 3) { const e = new Error('nope'); e.code = 'EACCES'; throw e; } return orig.apply(this, arguments); };
    let r;
    try { r = cs.applyStaged({ installDir: dir, log }); } finally { fs.renameSync = orig; }
    assert.deepStrictEqual({ applied: r.applied, reason: r.reason, failed: r.failed }, { applied: false, reason: 'move failed', failed: true });
    assert.ok(!r.rollbackFailed);
    assert.ok(allOld(dir));
    assert.ok(!fs.existsSync(staging(dir, 'swap.json')) && !fs.existsSync(staging(dir, '.client-old')) && !fs.existsSync(staging(dir, 'ready.json')));
    assert.strictEqual(marker(staging(dir), 'claude-agent-sdk'), '1.2.0', 'the staged folders are back in the staging folder');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── verification after the swap ──
test('verification: a staged client without its native binary, entry file or executable bit is rolled back whole', () => {
  const cases = [
    ['native client missing', { native: { bin: false } }],
    ['entry file missing', { sdk: { entry: false } }],
  ];
  if (process.platform !== 'win32') cases.push(['native client not executable', { afterStage: (dir) => fs.chmodSync(staging(dir, ...SCOPE, NATIVE, 'claude'), 0o644) }]);
  for (const [name, over] of cases) {
    const dir = rig(over);
    try {
      if (over.afterStage) over.afterStage(dir);
      const r = cs.applyStaged({ installDir: dir, log });
      assert.deepStrictEqual({ applied: r.applied, reason: r.reason }, { applied: false, reason: 'verification failed' }, name);
      assert.ok(allOld(dir), `${name}: the old client is back`);
      assert.ok(!fs.existsSync(staging(dir, 'swap.json')) && !fs.existsSync(staging(dir, '.client-old')), name);
      assert.ok(!fs.existsSync(staging(dir, 'applied.json')), name);
      assert.ok(!fs.existsSync(staging(dir, 'ready.json')), `${name}: ready.json removed`);
      assert.match(json(staging(dir, 'failed.json')).reason, /did not check out/, name);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('verification: a native client of another version does not count, and an injected check can refuse', () => {
  const dir = rig();
  try {
    assert.strictEqual(cs.verifyClient(dir, '1.0.0').ok, true);
    fs.writeFileSync(path.join(dir, ...SCOPE, NATIVE, 'package.json'), JSON.stringify({ name: 'x', version: '0.9.0' }));
    assert.strictEqual(cs.verifyClient(dir, '1.0.0').ok, false, 'an older native client left over');
    fs.writeFileSync(path.join(dir, ...SCOPE, NATIVE, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    const r = cs.applyStaged({ installDir: dir, log, verify: () => ({ ok: false, reason: 'test says no' }) });
    assert.strictEqual(r.reason, 'verification failed');
    assert.ok(allOld(dir));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a verified swap deletes the aside copies and swap.json only after the check passes', () => {
  const dir = rig();
  try {
    let during = null;
    const r = cs.applyStaged({ installDir: dir, log, verify: (d, v) => { during = { swap: fs.existsSync(staging(d, 'swap.json')), aside: fs.existsSync(staging(d, '.client-old', 'claude-agent-sdk')) }; return cs.verifyClient(d, v); } });
    assert.strictEqual(r.applied, true);
    assert.deepStrictEqual(during, { swap: true, aside: true });
    assert.ok(!fs.existsSync(staging(dir, 'swap.json')) && !fs.existsSync(staging(dir, '.client-old')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── failed.json, the attempt cap, and no loop ──
test('attempts are counted in ready.json before anything moves; the third start does not try', () => {
  const dir = rig();
  try {
    // a start that is killed in the middle leaves attempts: 1 behind (simulated by a verification that throws the process away: here, a stop after the count)
    let counted = null;
    const orig = fs.renameSync;
    fs.renameSync = function () { if (counted == null) counted = json(staging(dir, 'ready.json')).attempts; return orig.apply(this, arguments); };
    try { cs.applyStaged({ installDir: dir, log }); } finally { fs.renameSync = orig; }
    assert.strictEqual(counted, 1);
    // two attempts already used
    const dir2 = rig({ ready: { attempts: 2 } });
    try {
      const r = cs.applyStaged({ installDir: dir2, log });
      assert.strictEqual(r.reason, 'too many attempts');
      assert.ok(allOld(dir2));
      const f = json(staging(dir2, 'failed.json'));
      assert.strictEqual(f.version, '1.2.0'); assert.ok(f.at > 0); assert.ok(f.reason);
    } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a failed version is never staged or applied again; a newer one is fine', async () => {
  const dir = rig({ native: { bin: false } });
  try {
    cs.applyStaged({ installDir: dir, log });
    assert.strictEqual(cs.isFailedVersion(dir, '1.2.0'), true);
    assert.strictEqual(cs.isFailedVersion(dir, '1.1.0'), true);
    assert.strictEqual(cs.isFailedVersion(dir, '1.3.0'), false);
    const calls = [];
    const run = async (c, args) => { calls.push(args); const prefix = args[args.indexOf('--prefix') + 1]; const v = /@([0-9][^@]*)$/.exec(args[1])[1]; put(prefix, 'claude-agent-sdk', v); put(prefix, NATIVE, v); };
    const again = await cs.stageClient({ installDir: dir, version: '1.2.0', run });
    assert.strictEqual(again.ok, false); assert.strictEqual(again.skipped, true);
    assert.strictEqual(calls.length, 0, 'no npm for a failed version');
    // even a ready.json put back by hand is dropped, not applied
    fs.writeFileSync(staging(dir, 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.2.0', at: 1 }));
    put(staging(dir), 'claude-agent-sdk', '1.2.0'); put(staging(dir), NATIVE, '1.2.0');
    assert.strictEqual(cs.applyStaged({ installDir: dir, log }).reason, 'failed before');
    assert.ok(allOld(dir));
    // a newer version stages and applies
    assert.strictEqual((await cs.stageClient({ installDir: dir, version: '1.3.0', run })).ok, true);
    assert.strictEqual(cs.applyStaged({ installDir: dir, log }).applied, true);
    assert.strictEqual(marker(dir, 'claude-agent-sdk'), '1.3.0');
    assert.ok(!fs.existsSync(staging(dir, 'failed.json')), 'a newer client applied: the old failure is forgotten');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── component-watch: the notice, no stage / apply of a failed version ──
const NO_REAL = { clientUpdateRestart: () => 'auto', signInBusy: () => false, discover: async () => null, codexModels: () => [], publish: () => {}, codexManaged: () => false };
function watch(dir, deps = {}) {
  return createComponentWatch({
    stateFile: path.join(dir, 'data', 'component-watch.json'), installDir: dir,
    fetchJson: async () => ({ time: { '1.2.0': '2020-01-01T00:00:00.000Z', '1.0.0': '2019-01-01T00:00:00.000Z' } }),
    claudeInstalled: () => '1.0.0', codexInstalled: () => '0.1.0', setting: () => ({}), localStatus: async () => null,
    activeAgents: () => [], researchBusy: () => false, ...NO_REAL, installCodex: async () => ({ ok: true }),
    setTimer: () => null, log: () => {}, ...deps,
  });
}
test('component-watch: a failed client version gets the plain notice, is not staged again, and is not applied', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    fs.mkdirSync(staging(dir), { recursive: true });
    fs.writeFileSync(staging(dir, 'failed.json'), JSON.stringify({ version: '1.2.0', at: 1, reason: 'x' }));
    const calls = [];
    const w = watch(dir, { runNpm: async (...a) => { calls.push(a); }, requestRestart: () => assert.fail('restarted') });
    await w.check({ reason: 'start' });
    await new Promise(r => setTimeout(r, 30));
    assert.strictEqual(calls.length, 0, 'not staged again');
    assert.strictEqual(w.items().find(i => i.id === 'claude').notice, 'Claude client 1.2.0 could not be installed; your Maestro keeps 1.0.0.');
    fs.writeFileSync(staging(dir, 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.2.0', at: 1 }));
    assert.strictEqual(w.maybeApplyClaude().state, 'failed before');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── the restart gate ──
test('the restart gate closes and opens, and its refusal carries the plain words', () => {
  const g = restart.restartGate;
  try {
    assert.strictEqual(g.isClosed(), false);
    assert.strictEqual(g.refusal(), null);
    g.close();
    assert.strictEqual(g.isClosed(), true);
    assert.deepStrictEqual(g.refusal(), { ok: false, restarting: true, error: 'Your Maestro is restarting for an update. Send again in a few seconds.' });
    g.open();
    assert.strictEqual(g.isClosed(), false);
    assert.strictEqual(g.refusal(), null);
  } finally { g.open(); }
});

function applyRig(dir, over = {}) {
  const timers = []; const order = []; const asked = [];
  let closed = false;
  const gate = { close: () => { closed = true; order.push('close'); }, open: () => { closed = false; order.push('open'); }, isClosed: () => closed };
  const w = watch(dir, {
    restartGate: gate, setTimer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    activeAgents: () => (over.agents ? over.agents(closed, order) : []),
    publish: (type, d) => order.push(`${type}:${d.phase}`),
    requestRestart: (o) => { order.push(`restart(gate ${closed ? 'closed' : 'open'})`); asked.push(o); return over.restartAnswer || { mode: 'x' }; },
  });
  const fire = (ms) => { const t = timers.find(x => x.live && x.ms === ms); assert.ok(t, `a live timer of ${ms} ms`); t.live = false; t.fn(); };
  return { w, order, asked, fire, gate, isClosed: () => closed };
}
const stagedReady = (dir) => { fs.mkdirSync(staging(dir), { recursive: true }); fs.writeFileSync(staging(dir, 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.2.0', at: Date.now() })); };

test('maybeApplyClaude closes the gate BEFORE the last quiet check, and the restart is asked with the gate closed', () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0'); stagedReady(dir);
    const seenClosedAtCheck = [];
    const x = applyRig(dir, { agents: (closed) => { seenClosedAtCheck.push(closed); return []; } });
    assert.strictEqual(x.w.maybeApplyClaude().state, 'applying');
    seenClosedAtCheck.length = 0;
    x.fire(3000);
    assert.deepStrictEqual(seenClosedAtCheck, [true], 'the final quiet check ran with the gate already closed');
    assert.deepStrictEqual(x.order, ['hub_update:updating', 'close', 'hub_update:restarting', 'restart(gate closed)']);
    assert.strictEqual(x.isClosed(), true, 'closed until the process exits');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('maybeApplyClaude opens the gate again when the final quiet check fails or the restart request fails', () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0'); stagedReady(dir);
    // something began during the pause
    let busy = false;
    const a = applyRig(dir, { agents: () => (busy ? ['Scout'] : []) });
    a.w.maybeApplyClaude();
    busy = true;
    a.fire(3000);
    assert.strictEqual(a.isClosed(), false);
    assert.deepStrictEqual(a.order.filter(s => s === 'close' || s === 'open'), ['close', 'open']);
    assert.strictEqual(a.asked.length, 0);
    // the restart request itself fails
    const b = applyRig(dir, { restartAnswer: { error: 'no relaunch script' } });
    b.w.maybeApplyClaude();
    b.fire(3000);
    assert.strictEqual(b.isClosed(), false);
    assert.deepStrictEqual(b.order.filter(s => s === 'close' || s === 'open'), ['close', 'open']);
    // the check that throws counts as busy
    const c = applyRig(dir, { agents: (closed, order) => { if (closed) throw new Error('events down'); return []; } });
    c.w.maybeApplyClaude();
    c.fire(3000);
    assert.strictEqual(c.isClosed(), false);
    assert.strictEqual(c.asked.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('while the gate is closed a chat turn is refused with 503 and the plain words (every turn goes through handleChatStream)', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const start = src.indexOf('async function handleChatStream(');
  const first = src.indexOf("require('./restart').restartGate.refusal()", start);
  const halt = src.indexOf('hubHalt.getHubHalt().isHalted() && body?.override !== true', start);
  assert.ok(first > start && first < halt, 'the restart check comes first, before the halt check, and the override does not pass it');
  const reserved = src.indexOf('async function handleChatStreamReserved(');
  assert.ok(src.indexOf("require('./restart').restartGate.refusal()", reserved) > reserved, 'and again right before the turn is registered');
  // the real function, with a fake response, in a throwaway install (sdk-chat reads data/ when it loads)
  const ISO = require('./helpers/isolated-install').makeIsolatedInstall('client-swap-gate-iso-');
  const sdkChat = require(path.join(ISO.lib, 'sdk-chat'));
  const g = require(path.join(ISO.lib, 'restart')).restartGate;
  g.close();
  try {
    for (const override of [false, true]) {
      let status = null; let out = '';
      const res = { writeHead: (c) => { status = c; }, end: (d) => { out = d; }, write() {}, on() {}, once() {}, setHeader() {} };
      await sdkChat.handleChatStream({ agent: 'nobody', message: 'hi', override }, res, {});
      assert.strictEqual(status, 503);
      assert.deepStrictEqual(JSON.parse(out), { ok: false, restarting: true, error: 'Your Maestro is restarting for an update. Send again in a few seconds.' });
    }
    // the non-streaming route passes the same answer through
    let status = null; let out = '';
    await sdkChat.handleChat({ agent: 'nobody', message: 'hi' }, { writeHead: (c) => { status = c; }, end: (d) => { out = d; } }, {});
    assert.strictEqual(status, 503);
    assert.strictEqual(JSON.parse(out).restarting, true);
  } finally { g.open(); }
});

test('server wiring: the sign-in start routes refuse while the gate is closed', async () => {
  const claudeRoutes = require('../lib/claude-signin-routes');
  const codexRoutes = require('../lib/codex-signin-routes');
  const eng = { start: () => assert.fail('a sign-in started'), state: () => ({ state: 'idle' }) };
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3000' } };
  const g = restart.restartGate;
  g.close();
  try {
    const a = await claudeRoutes.handle({ method: 'POST', pathname: '/api/claude-signin/start', req, isAdminSession: () => true, readBody: async () => '', signIn: () => eng, words: {}, hasSignIn: () => false });
    const b = await codexRoutes.handle({ method: 'POST', pathname: '/api/codex-signin/start', req, isAdminSession: () => true, readBody: async () => '', signIn: () => eng });
    for (const r of [a, b]) {
      assert.strictEqual(r.status, 503);
      assert.deepStrictEqual(r.body, { ok: false, restarting: true, error: 'Your Maestro is restarting for an update. Send again in a few seconds.' });
    }
  } finally { g.open(); }
});
