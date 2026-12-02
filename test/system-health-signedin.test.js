'use strict';
// After an in-app Claude sign-in, a stored self-check "signed out" failure from before it stops counting; one that
// finished after it still does. The noted time is kept in the module's state file.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SHM = require('../lib/system-health');
const { createSystemHealth } = SHM;

const HOUR = 3600000;
const T0 = Date.parse('2026-11-17T12:00:00Z');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'health-signedin-')));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
let seq = 0;
const SIGNEDOUT = "Couldn't run: not signed in: run claude auth login";
const run = (at, note = SIGNEDOUT) => ({ id: 'sc-1', finishedAt: new Date(at).toISOString(), classes: { lead: { status: 'error', note, actions: {} } } });

function make() {
  const h = { clock: { now: T0 }, sc: null };
  const dir = path.join(TMP, `h${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  h.dir = dir;
  h.mk = () => createSystemHealth({
    probes: {}, stateFile: path.join(dir, 'system-health.json'), now: () => h.clock.now, zone: () => 'America/New_York',
    settings: () => ({}), limitMs: 1000, selfCheckState: () => h.sc, notify: async () => ({ sent: 0 }),
  });
  h.sh = h.mk();
  return h;
}
const items = async (h, sh = h.sh) => (await sh.run({ trigger: 'manual', full: false })).items;
const ids = async (h) => (await items(h)).map((i) => i.id);

test('a stored signed-out self-check from before the sign-in no longer gives health-claude-signedout', async () => {
  const h = make();
  h.sc = run(T0 - HOUR);
  assert.ok((await ids(h)).includes('health-claude-signedout'), 'before the sign-in it shows');
  h.sh.noteClaudeSignedIn(T0);
  const after = await items(h);
  assert.ok(!after.some((i) => i.id === 'health-claude-signedout'));
  const sc = after.find((i) => i.id === 'health-selfcheck');
  assert.ok(!sc || sc.level === 'ok', 'and it is not an error item either');
});

test('a signed-out self-check that finished after the sign-in still shows', async () => {
  const h = make();
  h.sh.noteClaudeSignedIn(T0);
  h.sc = run(T0 + HOUR);
  h.clock.now = T0 + 2 * HOUR;
  assert.ok((await ids(h)).includes('health-claude-signedout'));
});

test('another kind of self-check failure is not hidden by the sign-in', async () => {
  const h = make();
  h.sc = run(T0 - HOUR, "Couldn't run: model unreachable");
  h.sh.noteClaudeSignedIn(T0);
  assert.ok((await ids(h)).includes('health-selfcheck'));
});

test('the noted time survives a reload of the module state; the module function never throws', async () => {
  const h = make();
  h.sc = run(T0 - HOUR);
  h.sh.noteClaudeSignedIn(T0);
  const file = path.join(h.dir, 'system-health.json');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).claudeSignedInAt, T0);
  const again = h.mk();
  assert.ok(!(await items(h, again)).some((i) => i.id === 'health-claude-signedout'));
  assert.strictEqual(typeof SHM.noteClaudeSignedIn, 'function');
  assert.doesNotThrow(() => SHM.noteClaudeSignedIn(NaN));
});
