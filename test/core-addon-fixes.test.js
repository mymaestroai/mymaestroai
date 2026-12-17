'use strict';
// Module speech follows the voice switch rule; module turns are not worker rows; modules.trustedProxies is a protected operator-only setting.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('core-addon-fixes-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const modTurns = L('module-turns');
const tw = L('temporal-workers');
const tv = L('tasks-view');
const BW = L('background-work');
const apply = L('settings-apply');
const journal = L('settings-journal');
const records = L('settings-records');

// ---- 1. hub/voice follows isVoiceOn -------------------------------------------------------------------------------------------
function voiceFor(stored) {
  const voice = { engine: { status: () => ({ ready: true }) }, client: { generation: () => 1, stt: async () => ({ text: 'hello' }), tts: async () => ({ wav: Buffer.alloc(0) }) } };
  return modTurns.createVoiceRequests({ getVoice: () => voice, getSetting: (k) => (k === 'voice' ? stored : undefined) });
}
test('hub/voice: usable on a default install (no voice setting) and refused only when voice.enabled is false', async () => {
  const run = async (stored) => {
    try { await voiceFor(stored).handle('mod-a', { op: 'speak', text: 'hello' }); return 'ok'; } catch (e) { return String(e.message); }
  };
  const def = await run(undefined);
  const emptyObj = await run({});
  const on = await run({ enabled: true });
  const off = await run({ enabled: false });
  assert.notEqual(def, 'voice_unavailable', 'default install');
  assert.notEqual(emptyObj, 'voice_unavailable', 'voice setting without enabled');
  assert.notEqual(on, 'voice_unavailable');
  assert.equal(off, 'voice_unavailable');
});

// ---- 2. module turns are not worker rows --------------------------------------------------------------------------------------
function makeTurn(parent = 'helper') {
  return tw.createVirtual({ parent, model: 'm', kind: 'module-turn', moduleTurn: { moduleId: 'mod-a', system: 's', history: [], tools: [] } });
}
test('listVirtual hides module turns by default, shows them on request, getVirtual still finds them', () => {
  const t = makeTurn('lead-x');
  try {
    assert.ok(!tw.listVirtual().some((v) => v.id === t.id));
    assert.ok(tw.listVirtual({ includeModuleTurns: true }).some((v) => v.id === t.id));
    assert.ok(tw.getVirtual(t.id));
    assert.ok(tw.isModuleTurn(t.id));
  } finally { tw.releaseVirtual(t.id); }
});

test('background-work: a module turn does not raise an agent\'s count', () => {
  const turn = { id: 'mt1', parent: 'agent-a', kind: 'module-turn', label: '' };
  const real = { id: 'w1', parent: 'agent-a', kind: 'worker', label: 'x' };
  const rows = [turn, real];
  const work = BW.createBackgroundWork({
    handOffs: { forCaller: () => [], all: () => [], listShown: async () => [] }, jobs: { list: () => [] },
    workers: { listVirtual: () => rows, getVirtual: (id) => rows.find((v) => v.id === id) || null },
    tasks: { list: () => [] }, publish: () => {}, now: () => 0, setTimer: () => 0, clearTimer: () => {},
  });
  assert.equal(work.countFor('agent-a'), 1);
});

test('Tasks view: a module turn is not a worker row', () => {
  const NOW = Date.parse('2026-11-23T12:00:00Z');
  const workers = [{ id: 'mt1', label: 'module', model: 'm', parent: 'helper', kind: 'module-turn', createdAt: NOW - 1000 }, { id: 'w1', label: 'fetch', model: 'm', parent: 'helper', createdAt: NOW - 1000 }];
  const d = {
    handOffs: () => [], jobs: () => [], workers: () => workers, scheduled: () => [], research: () => [], turns: () => [],
    consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [],
    activity: () => new Map(), projects: () => [], turnProject: () => null,
    display: (n) => n, icon: () => null, canAccessAgent: () => true, isAdmin: true, now: () => NOW,
    readStatus: () => null, zoneFor: () => 'UTC', personName: () => null,
  };
  const viewer = { key: 'acc-owner', isAdmin: true, isOwner: true };
  const ids = (r) => JSON.stringify(r);
  const t = tv.buildTasks({ viewer, deps: d });
  assert.ok(!ids(t).includes('mt1'), 'buildTasks');
  assert.ok(ids(t).includes('w1'));
  const p = tv.buildProjects({ viewer, deps: d });
  assert.ok(!ids(p).includes('mt1'), 'buildProjects');
});

test('home-move busy check and sandbox recheck still count a running module turn (an agent home never moves under it)', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const line = server.split('\n').find((l) => l.includes('moveHomeNow('));
  assert.ok(line && /listVirtual\(\{ includeModuleTurns: true \}\)/.test(line), 'home move counts module turns as busy');
  const sdk = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(/recheck: true, busy: \(\) => temporalWorkers\.listVirtual\(\{ includeModuleTurns: true \}\)/.test(sdk), 'sandbox recheck counts module turns as busy');
  const t = makeTurn('home-agent');
  try { assert.equal(tw.listVirtual().some((v) => v.parent === 'home-agent'), false); } finally { tw.releaseVirtual(t.id); }
});

// ---- 3. modules.trustedProxies is protected --------------------------------------------------------------------------------
test('bulk settings route drops modules.trustedProxies (flat and nested) and the journal never restores it', () => {
  for (const patch of [{ 'modules.trustedProxies': ['10.0.0.1'], other: 1 }, { modules: { trustedProxies: ['10.0.0.1'] }, other: 1 }]) {
    const out = apply.cleanSettingsPatch(patch, { getSetting: () => undefined });
    assert.equal(out.dropped.length, 1);
    assert.equal(Object.keys(out.patch).join(), 'other');
  }
  assert.ok('modules' in apply.DROPPED_KEYS);
  assert.equal(journal.neverRestorable('settings', 'modules.trustedProxies'), true);
});

test('settings record for modules.trustedProxies: screen lead, admin only, needs care, plain help', () => {
  const r = records.all().find((x) => Array.isArray(x.labels) && x.labels.includes('modules.trustedProxies'));
  assert.ok(r, 'record exists');
  assert.equal(r.lead, 'screen');
  assert.equal(r.who, 'admin');
  assert.equal(r.danger, 'care');
  assert.match(r.when, /reverse proxy/);
  assert.equal(apply.check({ record: r, value: ['10.0.0.1'], user: { id: 'u', role: 'admin' }, isAdmin: true, ownSession: true }).ok, false);
});
