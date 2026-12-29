'use strict';
// A new install starts with the self-check off (opt-in); an install from before, with nothing stored, keeps it on.
// Everything runs from a throwaway copy of lib/ (test/helpers/isolated-install.js): the clone's own data/ is never touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const iso = makeIsolatedInstall('sc-newinst-');
const L = (m) => require(path.join(iso.lib, m));
const { seedNewInstall } = L('selfcheck/new-install');
const { createSelfCheck, DEFAULTS } = L('selfcheck/index');
const { createScheduler } = L('selfcheck/schedule');

function fakeSettings(initial) {
  const s = initial === undefined ? {} : { selfCheck: initial };
  return { s, getSetting: (k, dflt) => (s[k] !== undefined ? s[k] : dflt), updateSettings: (p) => Object.assign(s, p) };
}
function mk(settingsFn, extra = {}) {
  const dir = fs.mkdtempSync(path.join(iso.root, 'sc-'));
  const hubRoot = path.join(dir, 'hub'), dataDir = path.join(hubRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return createSelfCheck({ hubRoot, hubHome: path.join(dir, 'home'), dataDir, settings: settingsFn, ...extra });
}

test('the default stays on: nothing stored means an install from before', () => {
  assert.strictEqual(DEFAULTS.enabled, true);
  assert.strictEqual(mk(() => undefined).settings().enabled, true);
});

test('seeding records enabled false when nothing is stored', () => {
  const f = fakeSettings();
  assert.strictEqual(seedNewInstall(f), true);
  assert.deepStrictEqual(f.s.selfCheck, { enabled: false });
});

test('seeding never overwrites a stored value', () => {
  for (const stored of [{ enabled: true }, { enabled: false, afterStart: false }, { nightlyAt: '01:00' }]) {
    const f = fakeSettings(stored);
    assert.strictEqual(seedNewInstall(f), false);
    assert.deepStrictEqual(f.s.selfCheck, stored);
  }
});

test('seeding never throws', () => {
  const logs = [];
  assert.strictEqual(seedNewInstall({ getSetting: () => { throw new Error('boom'); }, updateSettings: () => {}, log: (m) => logs.push(m) }), false);
  assert.strictEqual(seedNewInstall({ getSetting: () => undefined, updateSettings: () => { throw new Error('disk'); }, log: () => { throw new Error('log'); } }), false);
  assert.strictEqual(logs.length, 1);
});

test('a partial { enabled: false } reads as off, others keep their defaults', () => {
  const s = mk(() => ({ enabled: false })).settings();
  assert.strictEqual(s.enabled, false);
  assert.strictEqual(s.afterStart, true);
  assert.strictEqual(s.nightlyAt, '03:45');
});

test('a fresh install (no agents.json) is seeded off by the first-run seeding; the real settings read it', () => {
  assert.ok(!fs.existsSync(path.join(iso.data, 'agents.json')));
  const agents = L('agents');
  agents.getAgentsSync();
  assert.ok(fs.existsSync(path.join(iso.data, 'agents.json')));
  const settings = L('settings');
  assert.deepStrictEqual(settings.getSetting('selfCheck'), { enabled: false });
  const sc = mk(() => settings.getSetting('selfCheck'));
  assert.strictEqual(sc.settings().enabled, false);
  assert.throws(() => sc.run({ trigger: 'manual' }), /turned off/);
  assert.strictEqual(sc.run({ trigger: 'start' }), null);
  assert.strictEqual(sc.run({ trigger: 'nightly' }), null);
});

test('turning it on afterwards works (the Settings save merges the partial value)', () => {
  const settings = L('settings');
  const sc = mk(() => settings.getSetting('selfCheck'));
  const { validateSettings } = L('selfcheck/index');
  const r = validateSettings({ ...sc.settings(), enabled: true });
  assert.ok(r.ok);
  settings.updateSettings({ selfCheck: r.value });
  assert.strictEqual(sc.settings().enabled, true);
  assert.strictEqual(sc.settings().afterStart, true);
  // a later seeding does not switch it back off
  assert.strictEqual(seedNewInstall(), false);
  assert.strictEqual(sc.settings().enabled, true);
});

test('an existing install (agents.json present, nothing stored) is not seeded and reads on', () => {
  const iso2 = makeIsolatedInstall('sc-oldinst-');
  fs.writeFileSync(path.join(iso2.data, 'agents.json'), JSON.stringify([{ name: 'maestro', model: 'claude-sdk/default', display: 'Maestro', category: 'primary', lead: true }]));
  const agents = require(path.join(iso2.lib, 'agents'));
  agents.getAgentsSync();
  const settings = require(path.join(iso2.lib, 'settings'));
  assert.strictEqual(settings.getSetting('selfCheck'), undefined);
  assert.strictEqual(mk(() => settings.getSetting('selfCheck')).settings().enabled, true);
});

test('off: neither the start run nor a nightly tick launches a run', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let enabled = false, runs = 0;
  const NOON = Date.parse('2026-03-10T12:00:00Z');
  t.mock.timers.setTime(NOON);
  const store = {};
  const sch = createScheduler({
    now: () => Date.now(), zone: () => 'UTC', settings: () => ({ enabled, afterStart: true, nightlyAt: '03:45' }),
    getStored: () => store, setStored: (p) => Object.assign(store, p), isRunning: () => false,
    run: () => { runs++; return null; },
  });
  assert.strictEqual(sch.onStarted(), false);
  t.mock.timers.tick(61 * 1000);
  assert.strictEqual(runs, 0);
  const check = sch.schedule();
  t.mock.timers.setTime(Date.parse('2026-03-11T04:00:00Z'));
  check();
  assert.strictEqual(runs, 0);
  // switched on: the same tick now launches
  enabled = true;
  check();
  assert.strictEqual(runs, 1);
  sch.stop();
});
