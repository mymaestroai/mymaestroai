'use strict';
// The Claude client kept current: stage while idle, apply at the next start (with a way back), re-stage after an Update,
// the optional overnight restart, Codex installed when missing, the installer's lines. Temp folders and injected runners
// only: no real npm, claude, codex or server runs here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cs = require('../lib/client-staging');
const { createComponentWatch } = require('../lib/component-watch');
const setup = require('../lib/codex-cli/setup');

const SCOPE = ['node_modules', '@anthropic-ai'];
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'client-staging-')); }
// this computer's native client folder, the way lib/claude-signin findClient names it
const NATIVE = process.platform === 'linux' ? `claude-agent-sdk-linux-${process.arch}` : `claude-agent-sdk-${process.platform}-${process.arch}`;
function put(base, name, version, extra = {}) {
  const dir = path.join(base, ...SCOPE, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `@anthropic-ai/${name}`, version }));
  fs.writeFileSync(path.join(dir, 'marker.txt'), extra.marker || version);
  // what a real install has: the SDK's entry file and the native client (a stand-in file, never run)
  fs.writeFileSync(path.join(dir, 'sdk.mjs'), '// entry');
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
}
const marker = (base, name) => { try { return fs.readFileSync(path.join(base, ...SCOPE, name, 'marker.txt'), 'utf8'); } catch { return null; } };
/** A stand-in for npm: records the call and "installs" the version into <prefix>/node_modules. */
function fakeNpm(calls, { fail = false } = {}) {
  return async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (fail) throw new Error('network down');
    const prefix = args[args.indexOf('--prefix') + 1];
    const v = /@([0-9][^@]*)$/.exec(args[1])[1];
    put(prefix, 'claude-agent-sdk', v);
    put(prefix, NATIVE, v);
  };
}

test('stageClient runs npm with the spec arguments in .client-staging and writes ready.json', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const calls = [];
    const r = await cs.stageClient({ installDir: dir, version: '1.2.0', run: fakeNpm(calls), npm: '/x/npm' });
    assert.deepStrictEqual(r, { ok: true, version: '1.2.0' });
    assert.strictEqual(calls.length, 1);
    const a = calls[0].args;
    assert.strictEqual(calls[0].cmd, '/x/npm');
    assert.deepStrictEqual(a.slice(0, 6), ['install', '@anthropic-ai/claude-agent-sdk@1.2.0', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund']);
    assert.strictEqual(a[a.indexOf('--prefix') + 1], path.join(dir, '.client-staging'));
    const ready = JSON.parse(fs.readFileSync(path.join(dir, '.client-staging', 'ready.json'), 'utf8'));
    assert.strictEqual(ready.package, '@anthropic-ai/claude-agent-sdk');
    assert.strictEqual(ready.version, '1.2.0');
    assert.ok(Number.isFinite(ready.at));
    assert.strictEqual(marker(dir, 'claude-agent-sdk'), '1.0.0', 'nothing in node_modules changed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stageClient refuses a version that is not newer, and a failed npm leaves no ready.json', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.5.0');
    const calls = [];
    const same = await cs.stageClient({ installDir: dir, version: '1.5.0', run: fakeNpm(calls) });
    assert.strictEqual(same.ok, false);
    assert.strictEqual(calls.length, 0);
    const bad = await cs.stageClient({ installDir: dir, version: '1.6.0', run: fakeNpm([], { fail: true }) });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /network down/);
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging', 'ready.json')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('guard: without an injected runner nothing real runs under test', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const r = await cs.stageClient({ installDir: dir, version: '9.9.9' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.skipped, true);
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging')));
    const d = await cs.installLatestDirect({ installDir: dir });
    assert.strictEqual(d.ok, false);
    const c = await setup.installCodexAsync({ env: { HOME: dir } });
    assert.strictEqual(c.ok, false);
    assert.match(c.error, /opt-in/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('applyStaged moves the staged folders in, sets the old aside, records applied.json, removes ready.json', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    put(dir, NATIVE, '1.0.0');
    await cs.stageClient({ installDir: dir, version: '1.2.0', run: fakeNpm([]) });
    const lines = [];
    const r = cs.applyStaged({ installDir: dir, log: (m) => lines.push(m) });
    assert.deepStrictEqual(r, { applied: true, version: '1.2.0' });
    assert.strictEqual(marker(dir, 'claude-agent-sdk'), '1.2.0');
    assert.strictEqual(marker(dir, NATIVE), '1.2.0');
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging', 'swap.json')), 'the swap record goes after a verified swap');
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging', 'ready.json')));
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging', '.client-old')));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.client-staging', 'applied.json'), 'utf8')).version, '1.2.0');
    assert.strictEqual(lines.length, 1);
    assert.ok(!lines[0].includes(dir), 'the line names no paths');
    assert.strictEqual(cs.applyStaged({ installDir: dir, log: () => {} }).applied, false, 'a second start has nothing to do');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('applyStaged puts the old folders back when a move fails', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    put(dir, NATIVE, '1.0.0');
    await cs.stageClient({ installDir: dir, version: '1.2.0', run: fakeNpm([]) });
    // the second staged folder cannot move: it is a dangling entry the listing sees but rename cannot take
    const bad = path.join(dir, '.client-staging', ...SCOPE, 'claude-agent-sdk-zzz');
    fs.symlinkSync(path.join(dir, 'nowhere'), bad);
    const origRename = fs.renameSync;
    fs.renameSync = function (from, to) { if (String(from) === bad) { const e = new Error('boom'); e.code = 'EACCES'; throw e; } return origRename.apply(this, arguments); };
    let r;
    try { r = cs.applyStaged({ installDir: dir, log: () => {} }); } finally { fs.renameSync = origRename; }
    assert.strictEqual(r.applied, false);
    assert.strictEqual(marker(dir, 'claude-agent-sdk'), '1.0.0', 'the old client is back');
    assert.strictEqual(marker(dir, NATIVE), '1.0.0');
    assert.ok(!fs.existsSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-zzz')));
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging', 'applied.json')));
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging', 'ready.json')), 'a failed apply drops ready.json');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.client-staging', 'failed.json'), 'utf8')).version, '1.2.0');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('applyStaged drops a ready.json that is not newer or whose folders are not there, and never throws', () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '2.0.0');
    fs.mkdirSync(path.join(dir, '.client-staging'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.client-staging', 'ready.json'), JSON.stringify({ package: cs.PKG, version: '1.0.0', at: 1 }));
    assert.strictEqual(cs.applyStaged({ installDir: dir, log: () => {} }).applied, false);
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging', 'ready.json')));
    fs.writeFileSync(path.join(dir, '.client-staging', 'ready.json'), JSON.stringify({ package: cs.PKG, version: '3.0.0', at: 1 }));
    assert.strictEqual(cs.applyStaged({ installDir: dir, log: () => {} }).reason, 'incomplete');
    assert.strictEqual(marker(dir, 'claude-agent-sdk'), '2.0.0');
    fs.writeFileSync(path.join(dir, '.client-staging', 'ready.json'), '{ not json');
    assert.doesNotThrow(() => cs.applyStaged({ installDir: dir, log: () => { throw new Error('log broke'); } }));
    assert.doesNotThrow(() => cs.applyStaged({}));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('applyStaged restores what a killed start left set aside', () => {
  const dir = tmp();
  try {
    const old = path.join(dir, '.client-staging', '.client-old', 'claude-agent-sdk');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    fs.writeFileSync(path.join(old, 'marker.txt'), 'old');
    cs.applyStaged({ installDir: dir, log: () => {} });
    assert.strictEqual(marker(dir, 'claude-agent-sdk'), 'old');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('git-sync re-stage: an applied client newer than the lockfile is kept for the next start', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    await cs.stageClient({ installDir: dir, version: '1.2.0', run: fakeNpm([]) });
    cs.applyStaged({ installDir: dir, log: () => {} });
    // an Update: node_modules (holding 1.2.0) is moved aside, the lockfile's 1.0.0 comes in
    const oldModules = path.join(dir, '.update-staging', 'node_modules.old');
    fs.mkdirSync(path.dirname(oldModules), { recursive: true });
    fs.renameSync(path.join(dir, 'node_modules'), oldModules);
    put(dir, 'claude-agent-sdk', '1.0.0');
    const lock = path.join(dir, '.update-staging', 'package-lock.json');
    fs.writeFileSync(lock, JSON.stringify({ packages: { 'node_modules/@anthropic-ai/claude-agent-sdk': { version: '1.0.0' } } }));
    const r = cs.restageApplied({ installDir: dir, oldModules, lockPath: lock });
    assert.deepStrictEqual(r, { restaged: true, version: '1.2.0' });
    assert.strictEqual(cs.readReady(dir).version, '1.2.0');
    assert.strictEqual(cs.applyStaged({ installDir: dir, log: () => {} }).applied, true);
    assert.strictEqual(marker(dir, 'claude-agent-sdk'), '1.2.0', 'the next start has the newer client again');
    // a lockfile that is as new: nothing to keep
    fs.writeFileSync(lock, JSON.stringify({ packages: { 'node_modules/@anthropic-ai/claude-agent-sdk': { version: '1.2.0' } } }));
    assert.strictEqual(cs.restageApplied({ installDir: dir, oldModules, lockPath: lock }).restaged, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('git-sync calls restageApplied after its node_modules swap', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'git-sync.js'), 'utf8');
  const swap = src.slice(src.indexOf('async function swapStaged'), src.indexOf('async function preparePackages') > 0 ? src.indexOf('async function preparePackages') : undefined);
  assert.match(swap, /client-staging'\)\.restageApplied/);
  assert.ok(swap.indexOf('restageApplied') < swap.lastIndexOf('clearStage'), 'before the old packages are removed');
});

test('installLatestDirect installs the newest into node_modules with the injected runner', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const calls = [];
    const r = await cs.installLatestDirect({ installDir: dir, npm: 'npm', run: async (cmd, args, o) => { calls.push({ args, o }); put(dir, 'claude-agent-sdk', '1.4.0'); } });
    assert.deepStrictEqual(r, { ok: true, version: '1.4.0', from: '1.0.0' });
    assert.ok(calls[0].args.includes('@anthropic-ai/claude-agent-sdk@latest') && calls[0].args.includes('--no-save') && calls[0].args.includes('--ignore-scripts'));
    assert.strictEqual(calls[0].o.cwd, dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── component-watch ────────────────────────────────────────────────────────────────────────────────────────────
function registry(latest) { return { time: { [latest]: '2020-01-01T00:00:00.000Z', '1.0.0': '2019-01-01T00:00:00.000Z' } }; }
// Dependencies a watch would otherwise fill in from this install's own data/ (settings.json, discovered-models.json,
// local-models.json, agents.json): the data guard refuses that in a test, and it fails the whole file.
const NO_REAL_DATA = { clientUpdateRestart: () => 'auto', signInBusy: () => false, discover: async () => null, codexModels: () => [], publish: () => {} };
function watch(dir, over = {}) {
  const logs = [];
  const w = createComponentWatch({
    stateFile: path.join(dir, 'data', 'component-watch.json'),
    installDir: dir,
    fetchJson: async () => registry(over.latest || '1.3.0'),
    claudeInstalled: () => '1.0.0',
    codexInstalled: () => '0.1.0',
    codexManaged: () => true,
    setting: () => ({}),
    localStatus: async () => null,
    activeAgents: () => [],
    // never the real ones: they read this install's own data/ (settings.json, agents, discovered and local models)
    ...NO_REAL_DATA,
    runNpm: fakeNpm(over.calls || []),
    installCodex: async () => ({ ok: true }),
    // never the real updater or recovery: with the real home they reinstalled the live Codex (every ChatGPT agent read "not installed")
    updateCodex: async () => ({ ok: true, from: '0.1.0', to: '1.3.0', rolledBack: false, error: null }),
    recoverCodex: async () => ({ recovered: false, error: null }),
    setTimer: () => null,
    log: (m) => logs.push(m),
    ...over.deps,
  });
  w.logs = logs;
  return w;
}
const settle = () => new Promise(r => setTimeout(r, 30));

test('component-watch stages a newer Claude client when idle and sets the notice', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const calls = [];
    const w = watch(dir, { calls });
    await w.check({ reason: 'start' });
    await settle();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(cs.readReady(dir).version, '1.3.0');
    const item = w.items().find(i => i.id === 'claude');
    assert.strictEqual(item.notice, "Claude client 1.3.0 is ready; it starts with your Maestro's next restart.");
    await w.check({ reason: 'daily' });
    await settle();
    assert.strictEqual(calls.length, 1, 'already staged: not again');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('component-watch does not stage while an agent works, or when the check of agents fails', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    for (const activeAgents of [() => ['Scout'], () => { throw new Error('no events'); }]) {
      const calls = [];
      const w = watch(dir, { calls, deps: { activeAgents } });
      await w.check({ reason: 'daily' });
      await settle();
      assert.strictEqual(calls.length, 0);
      assert.ok(!fs.existsSync(path.join(dir, '.client-staging', 'ready.json')));
      assert.ok(!w.items().find(i => i.id === 'claude').notice);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('component-watch never runs a real npm under test (no injected runner)', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const w = watch(dir, { deps: { runNpm: null } });
    await w.check({ reason: 'start' });
    await settle();
    assert.ok(!fs.existsSync(path.join(dir, '.client-staging')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/** A watch whose timers are kept in a list and fired by hand; events and restarts are recorded. */
function applyRig(dir, deps = {}) {
  const timers = []; const events = []; const asked = [];
  const state = { agents: [], research: false, signIn: false, blocked: false, mode: 'auto' };
  const gateLog = []; let closed = false;
  const restartGate = { close: () => { closed = true; gateLog.push('close'); }, open: () => { closed = false; gateLog.push('open'); }, isClosed: () => closed };
  const w = watch(dir, { deps: {
    restartGate,
    setTimer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.live = false; },
    codexManaged: () => false,   // these tests are about the Claude client: no Codex update runs
    activeAgents: () => state.agents,
    researchBusy: () => state.research,
    signInBusy: () => state.signIn,
    restartBlocked: () => state.blocked,
    clientUpdateRestart: () => state.mode,
    publish: (type, data) => events.push({ type, ...data }),
    requestRestart: (o) => { events.push({ type: 'RESTART' }); asked.push(o); return { mode: 'x' }; },
    ...deps,
  } });
  const live = () => timers.filter(t => t.live);
  const fire = (ms) => { const t = live().find(x => x.ms === ms); assert.ok(t, `a live timer of ${ms} ms`); t.live = false; t.fn(); };
  return { w, state, timers, events, asked, live, fire, gateLog, restartGate };
}

test('auto apply: updating -> 3 s -> restarting -> one restart call, only when quiet', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const r = applyRig(dir);
    await r.w.check({ reason: 'start' }); await settle();
    assert.ok(fs.existsSync(path.join(dir, '.client-staging', 'ready.json')), 'staged');
    assert.deepStrictEqual(r.events.map(e => e.type + (e.phase ? `:${e.phase}` : '')), ['hub_update:updating']);
    assert.deepStrictEqual({ what: r.events[0].what, version: r.events[0].version }, { what: 'claude', version: '1.3.0' });
    assert.strictEqual(r.asked.length, 0, 'not before the 3 s');
    r.fire(3000);
    assert.deepStrictEqual(r.events.map(e => e.type + (e.phase ? `:${e.phase}` : '')), ['hub_update:updating', 'hub_update:restarting', 'RESTART']);
    assert.strictEqual(r.events[1].version, '1.3.0');
    assert.strictEqual(r.asked.length, 1);
    assert.strictEqual(r.asked[0].projectDir, dir);
    await r.w.check({ reason: 'daily' }); await settle();   // the same start again: no second updating, no second restart
    assert.strictEqual(r.asked.length, 1);
    assert.strictEqual(r.events.filter(e => e.phase === 'updating').length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('auto apply waits for quiet: each busy cause holds it, one minute timer at a time', async () => {
  const dir = tmp();
  try {
    const dir2 = tmp();
    try {
      const causes = [['agents', (s) => { s.agents = ['Builder']; }], ['research', (s) => { s.research = true; }], ['sign-in', (s) => { s.signIn = true; }], ['jobs', (s) => { s.blocked = true; }]];
      for (const [name, set] of causes) {
        const d = tmp();
        try {
          put(d, 'claude-agent-sdk', '1.0.0');
          const x = applyRig(d);
          set(x.state);
          // already staged by an earlier check: only the apply is under test
          fs.mkdirSync(path.join(d, '.client-staging'), { recursive: true });
          fs.writeFileSync(path.join(d, '.client-staging', 'ready.json'), JSON.stringify({ package: '@anthropic-ai/claude-agent-sdk', version: '1.3.0', at: Date.now() }));
          assert.strictEqual(x.w.maybeApplyClaude().state, 'waiting', name);
          assert.strictEqual(x.events.length, 0, `${name}: nothing published while busy`);
          assert.strictEqual(x.asked.length, 0, `${name}: no restart while busy`);
          assert.strictEqual(x.w.maybeApplyClaude().state, 'waiting', name);
          assert.strictEqual(x.live().filter(t => t.ms === 60000).length, 1, `${name}: one minute timer, none piling up`);
          x.fire(60000);   // still busy: another single timer
          assert.strictEqual(x.live().filter(t => t.ms === 60000).length, 1, `${name}: still one`);
          x.state.agents = []; x.state.research = false; x.state.signIn = false; x.state.blocked = false;
          x.fire(60000);   // quiet now: it goes
          assert.deepStrictEqual(x.events.map(e => e.phase), ['updating'], name);
          x.fire(3000);
          assert.deepStrictEqual(x.events.map(e => e.phase || e.type), ['updating', 'restarting', 'RESTART'], name);
        } finally { fs.rmSync(d, { recursive: true, force: true }); }
      }
    } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('auto apply: errors and unknown count as busy (agents, research without an answer, sign-in)', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    for (const deps of [{ activeAgents: () => { throw new Error('x'); } }, { researchBusy: () => { throw new Error('x'); } }, { signInBusy: () => { throw new Error('x'); } }]) {
      const x = applyRig(dir, deps);
      x.state.agents = [];
      // staged from an earlier run: only the apply is under test
      fs.mkdirSync(path.join(dir, '.client-staging'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.client-staging', 'ready.json'), JSON.stringify({ package: '@anthropic-ai/claude-agent-sdk', version: '1.3.0', at: Date.now() }));
      assert.strictEqual(x.w.maybeApplyClaude().state, 'waiting');
      assert.strictEqual(x.events.length, 0);
    }
    // no research answer at all: busy
    const w = createComponentWatch({ installDir: dir, stateFile: path.join(dir, 's.json'), activeAgents: () => [], signInBusy: () => false, clientUpdateRestart: () => 'auto', claudeInstalled: () => '1.0.0', setTimer: () => null, publish: () => assert.fail('published'), requestRestart: () => assert.fail('restarted') });
    assert.strictEqual(w.maybeApplyClaude().state, 'waiting');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("clientUpdateRestart 'off' stages only: the notice stays, nothing published, no restart", async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const r = applyRig(dir);
    r.state.mode = 'off';
    await r.w.check({ reason: 'start' }); await settle();
    assert.ok(fs.existsSync(path.join(dir, '.client-staging', 'ready.json')));
    assert.strictEqual(r.events.length, 0);
    assert.strictEqual(r.asked.length, 0);
    assert.strictEqual(r.w.maybeApplyClaude().state, 'off');
    assert.match(r.w.items().find(i => i.id === 'claude').notice, /1\.3\.0 is ready/);
    assert.strictEqual(r.live().length, 0, 'no timer at all (the 03:00 one is gone)');
    assert.strictEqual(typeof r.w.nightRestartNow, 'undefined');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a restart that cannot be asked, or something starting during the 3 s, publishes failed and tries again in a minute', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const r = applyRig(dir, { requestRestart: () => ({ error: 'no relaunch' }) });
    await r.w.check({ reason: 'start' }); await settle();
    r.fire(3000);
    assert.deepStrictEqual(r.events.map(e => e.phase), ['updating', 'restarting', 'failed']);
    assert.strictEqual(r.live().filter(t => t.ms === 60000).length, 1);
    const dir2 = tmp();
    try {
      put(dir2, 'claude-agent-sdk', '1.0.0');
      const y = applyRig(dir2);
      await y.w.check({ reason: 'start' }); await settle();
      y.state.agents = ['Builder'];
      y.fire(3000);
      assert.deepStrictEqual(y.events.map(e => e.phase), ['updating', 'failed']);
      assert.strictEqual(y.asked.length, 0);
    } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the real restart is refused under test (no injected restart)', () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    fs.mkdirSync(path.join(dir, '.client-staging'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.client-staging', 'ready.json'), JSON.stringify({ package: '@anthropic-ai/claude-agent-sdk', version: '9.0.0', at: Date.now() }));
    const timers = []; const events = [];
    const w = createComponentWatch({ installDir: dir, stateFile: path.join(dir, 's.json'), activeAgents: () => [], researchBusy: () => false, signInBusy: () => false, clientUpdateRestart: () => 'auto', claudeInstalled: () => '1.0.0', setTimer: (fn, ms) => { timers.push({ fn, ms }); return null; }, publish: (t, d) => events.push(d.phase) });
    w.maybeApplyClaude();
    timers.find(t => t.ms === 3000).fn();   // would call lib/restart: refused under test, so it ends as failed
    assert.deepStrictEqual(events, ['updating', 'restarting', 'failed']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('first start timing: 60 s with no account or a Claude client never checked, else 10 minutes; no 03:00 timer', () => {
  const dir = tmp();
  try {
    const first = (deps, pre) => {
      const d = tmp();
      try {
        if (pre) { fs.mkdirSync(path.join(d, 'data'), { recursive: true }); fs.writeFileSync(path.join(d, 'data', 'component-watch.json'), JSON.stringify({ components: { claude: { checkedAt: 1 } }, retries: 0 })); }
        const ms = [];
        const w = watch(d, { deps: { setTimer: (fn, t) => { ms.push(t); return null; }, ...deps } });
        w.start(); w.stop();
        return ms;
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    };
    assert.deepStrictEqual(first({ hasUsers: () => false }, true), [60000], 'no account yet');
    assert.deepStrictEqual(first({ hasUsers: () => true }, false), [60000], 'never checked');
    assert.deepStrictEqual(first({ hasUsers: () => true }, true), [600000], 'set up and checked before');
    assert.deepStrictEqual(first({ hasUsers: () => true, clientUpdateRestart: () => 'auto' }, true), [600000], 'auto adds no timer at start');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('first start: the check installs a missing Codex and stages the newest Claude client; the apply follows the quiet rule (a sign-in counts)', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const installs = [];
    const r = applyRig(dir, { codexInstalled: () => null, installCodex: async (o) => { installs.push(o); return { ok: true }; } });
    r.state.signIn = true;   // a sign-in attempt on the setup page
    await r.w.check({ reason: 'start' }); await settle();
    assert.strictEqual(installs.length, 1);
    assert.ok(fs.existsSync(path.join(dir, '.client-staging', 'ready.json')));
    assert.strictEqual(r.events.length, 0, 'held by the sign-in attempt');
    r.state.signIn = false;
    r.fire(60000);
    assert.strictEqual(r.events[0].phase, 'updating');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex updating itself publishes hub_update updating then done / failed; no restart', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    const reg = (v) => ({ time: { '0.1.0': old, [v]: old } });
    for (const [ok, want] of [[true, ['updating', 'done']], [false, ['updating', 'failed']]]) {
      const events = []; const asked = [];
      const w = createComponentWatch({
        stateFile: path.join(dir, `cw-${ok}.json`), installDir: dir, fetchJson: async () => reg('0.2.0'), claudeInstalled: () => null, codexInstalled: () => '0.1.0',
        codexManaged: () => true, setting: () => ({}), localStatus: async () => null, activeAgents: () => [], setTimer: () => null, discover: async () => null, codexModels: () => [], clientUpdateRestart: () => 'auto',
        updateCodex: async () => (ok ? { ok: true, from: '0.1.0', to: '0.2.0' } : { ok: false, from: '0.1.0', to: '0.2.0', error: 'broken' }),
        publish: (type, data) => events.push({ type, ...data }), requestRestart: (o) => { asked.push(o); return {}; },
      });
      await w.check({ reason: 'daily' }); await settle();
      assert.deepStrictEqual(events.map(e => e.phase), want);
      assert.ok(events.every(e => e.type === 'hub_update' && e.what === 'codex'));
      assert.strictEqual(events[0].version, '0.2.0');
      if (ok) assert.strictEqual(events[1].version, '0.2.0');
      assert.strictEqual(asked.length, 0, 'no restart for Codex');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub_update reaches every signed-in page (members too), live and not replayed; server wiring and restore token rule', async () => {
  const { createHubEvents } = require('../lib/hub-events');
  const ev = createHubEvents();
  const got = { admin: [], member: [] };
  const conn = (key, opts) => { const res = { writableLength: 0, headersSent: false, writeHead() {}, write(s) { got[key].push(s); return true; }, on() {}, end() {}, destroy() {} }; ev.subscribe({ headers: {}, url: '/api/events', on() {} }, res, opts); };
  conn('admin', { isAdmin: true });
  conn('member', { isAdmin: false, filter: () => true });
  ev.publish('hub_update', { phase: 'updating', what: 'claude', version: '1.3.0' }, { keep: false });
  ev.publish('halt_changed', { x: 1 });   // an ordinary hub-wide event stays admin-only
  assert.ok(got.member.some(s => s.includes('event: hub_update')), 'a member gets it');
  assert.ok(got.admin.some(s => s.includes('event: hub_update')));
  assert.ok(!got.member.some(s => s.includes('event: halt_changed')), 'other hub-wide events are still admin-only');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /const sentToken = String\(req\.headers\['x-setup-token'\] \|\| ''\);\s*\n\s*if \(!welcome\.checkSetupToken\(sentToken\)\) return jsonResponse\(res, 403, \{ error: 'setup_code' \}\);/);
  assert.match(src, /researchBusy: \(\) =>/);
  assert.match(src, /hasUsers: \(\) => hubAuth\.hasUsers\(\)/);
  assert.ok(!/nightRestartNow|03:00/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', 'component-watch.js'), 'utf8')), 'the overnight restart is gone');
});

test('Codex missing at the first check after start is installed once, only when idle', async () => {
  const dir = tmp();
  try {
    put(dir, 'claude-agent-sdk', '1.0.0');
    const installs = []; let agents = ['Scout'];
    const w = watch(dir, { deps: { codexInstalled: () => null, activeAgents: () => agents, installCodex: async (o) => { installs.push(o); return { ok: true }; } } });
    await w.check({ reason: 'start' }); await settle();
    assert.strictEqual(installs.length, 0, 'busy: not now');
    agents = [];
    await w.check({ reason: 'start' }); await settle();
    assert.strictEqual(installs.length, 1);
    assert.ok(installs[0].before instanceof Date);
    await w.check({ reason: 'start' }); await settle();
    assert.strictEqual(installs.length, 1, 'once');
    const off = watch(dir, { deps: { codexInstalled: () => null, setting: () => ({ codex: 'off' }), installCodex: async (o) => { installs.push(o); return { ok: true }; } } });
    await off.check({ reason: 'start' }); await settle();
    assert.strictEqual(installs.length, 1, 'Codex updates off: not installed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('installCodexAsync (injected runner): the same npm arguments, then finds Codex', async () => {
  const home = tmp();
  try {
    const calls = [];
    const env = { HOME: home, PATH: '/usr/bin:/bin' };
    const r = await setup.installCodexAsync({ env, npm: 'npm', run: async (cmd, args) => {
      calls.push(args);
      const pkg = path.join(home, '.npm-global', 'lib', 'node_modules', '@openai', 'codex');
      fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { codex: 'bin/codex.js' } }));
      fs.writeFileSync(path.join(pkg, 'bin', 'codex.js'), '');
    } });
    assert.strictEqual(calls.length, 1);
    assert.ok(calls[0].includes('@openai/codex') && calls[0].includes('--ignore-scripts'));
    assert.ok(fs.existsSync(path.join(home, '.npm-global', 'bin', 'codex')), 'linked as npm does');
    assert.strictEqual(typeof r.ok, 'boolean');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('checkCodex installMissing installs a missing Codex that nothing uses yet (and not without it)', () => {
  const home = tmp();
  try {
    const env = { HOME: home, PATH: '/usr/bin:/bin' };
    let n = 0;
    const install = () => { n++; return { ok: true, bin: '/x/codex' }; };
    assert.strictEqual(setup.checkCodex({ env, repair: true, install }).installed, false);
    assert.strictEqual(n, 0);
    assert.strictEqual(setup.checkCodex({ env, repair: true, installMissing: true, install }).installed, true);
    assert.strictEqual(n, 1);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('installer: install_clients after install_packages, check_codex installs when missing, one line each', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', 'install', 'install.sh'), 'utf8');
  assert.match(sh, /install_clients\(\)/);
  assert.match(sh, /hub-cli\.js" clients --latest/);
  assert.match(sh, /codex-check --repair --install-missing --quiet/);
  const main = sh.slice(sh.indexOf('\nmain() {'));
  assert.ok(main.indexOf('install_packages') < main.indexOf('install_clients'), 'after the packages');
  assert.ok(main.indexOf('install_clients') < main.indexOf('configure'));
  const cli = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'hub-cli.js'), 'utf8');
  assert.match(cli, /async clients\(\)/);
  assert.match(cli, /--install-missing/);
  assert.match(cli, /Claude client \$\{r\.version\}/);
  assert.match(cli, /Codex \(the ChatGPT client\) is installed in/);
});
