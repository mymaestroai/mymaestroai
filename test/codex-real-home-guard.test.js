'use strict';
// A test must never change the computer's own Codex. A component watch built without an updateCodex stub used to fall back to
// the real updater with the real home: it reinstalled the live Codex, and every ChatGPT agent read "not installed" while npm
// swapped the package. The updater, its recovery and its installer now refuse the real home without the hub's opt-in, and the
// watch never uses the real ones under test.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const update = require('../lib/codex-cli/update');
const { createComponentWatch } = require('../lib/component-watch');

const realHome = () => os.userInfo().homedir;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'codex-guard-'));

test('the real home is refused under test (the account home and the current HOME), a temporary home is not', () => {
  assert.strictEqual(update.realHomeRefused({ HOME: realHome() }), true, 'the account home');
  assert.strictEqual(update.realHomeRefused(process.env), true, 'the current HOME');
  const dir = tmp();
  try { assert.strictEqual(update.realHomeRefused({ HOME: dir }), false, 'a test home'); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('updateCodex with the real home touches nothing: no install, no copy, no recovery', async () => {
  let installs = 0, recovers = 0, fsCalls = 0;
  const fsImpl = new Proxy({}, { get: () => { fsCalls++; return () => { throw new Error('touched the file system'); }; } });
  const r = await update.updateCodex({
    env: { HOME: realHome() }, fsImpl,
    install: async () => { installs++; return { ok: true }; },
    recover: async () => { recovers++; return { recovered: false }; },
    selfCheck: async () => true,
  });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /never changed/);
  assert.deepStrictEqual({ installs, recovers, fsCalls }, { installs: 0, recovers: 0, fsCalls: 0 });
});

test('recoverCodex and installCodexAsync with the real home are refused and run nothing', async () => {
  const dir = tmp();
  const ran = path.join(dir, 'ran');
  const fakeNpm = path.join(dir, 'npm');
  fs.writeFileSync(fakeNpm, `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });
  try {
    const rc = await update.recoverCodex({ env: { HOME: realHome() } });
    assert.strictEqual(rc.recovered, false);
    assert.match(rc.error, /never changed/);
    const ins = await update.installCodexAsync({ env: { HOME: realHome(), PATH: '/usr/bin:/bin' }, npm: fakeNpm });
    assert.strictEqual(ins.ok, false);
    assert.ok(!fs.existsSync(ran), 'npm never started');
    const own = await update.installCodexAsync({ env: { HOME: dir, PATH: '/usr/bin:/bin' }, npm: fakeNpm });
    assert.ok(fs.existsSync(ran), 'a test home still installs through the given npm');
    assert.strictEqual(own.status, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a component watch without updateCodex, installCodex or recoverCodex never reaches the real ones under test', async () => {
  const real = { updateCodex: update.updateCodex, recoverCodex: update.recoverCodex };
  const setup = require('../lib/codex-cli/setup');
  const realInstall = setup.installCodexAsync;
  const reached = [];
  update.updateCodex = async () => { reached.push('update'); return { ok: true }; };
  update.recoverCodex = async () => { reached.push('recover'); return { recovered: false }; };
  setup.installCodexAsync = async () => { reached.push('install'); return { ok: true }; };
  const dir = tmp();
  try {
    const w = createComponentWatch({
      stateFile: path.join(dir, 'state.json'), installDir: dir, now: () => Date.parse('2026-11-28T12:00:00Z'),
      fetchJson: async (url) => (/codex/.test(url) ? { time: { '0.1.0': '2026-01-01T00:00:00Z', '0.170.0': '2026-11-20T00:00:00Z' } } : { time: { '1.0.0': '2026-01-01T00:00:00Z' } }),
      setting: () => ({ codex: 'auto' }), codexInstalled: () => '0.1.0', codexManaged: () => true, codexInUse: () => false,
      claudeInstalled: () => '1.0.0', claudeOffered: () => null, localStatus: async () => null, discover: async () => null, codexModels: () => [],
      activeAgents: () => [], researchBusy: () => false, signInBusy: () => false, restartBlocked: () => false, clientUpdateRestart: () => 'off',
      publish: () => {}, clientStaging: { readReady: () => null, stageClient: async () => ({ ok: false, skipped: true }) },
      setTimer: () => null, clearTimer: () => {}, log: () => {},
    });
    await w.check();
    const now = await w.updateCodexNow();
    assert.deepStrictEqual(reached, [], 'the real updater, installer and recovery were never called');
    assert.strictEqual(now.ok, false);
  } finally {
    update.updateCodex = real.updateCodex; update.recoverCodex = real.recoverCodex; setup.installCodexAsync = realInstall;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a home reached through a link is still the real home', () => {
  const dir = tmp();
  const link = path.join(dir, 'home-link');
  try {
    fs.symlinkSync(realHome(), link);
    assert.strictEqual(update.realHomeRefused({ HOME: link }), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
