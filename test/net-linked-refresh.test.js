'use strict';
// A link that comes up after the model lists were built: the linked list cache, the gateway list and the worker catalogue are
// rebuilt on a link change, and spawn_workers refreshes once before refusing a model. Fake messenger and links: no network, no model.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-linked-refresh-iso-');
const lib = (f) => require(path.join(ISO.lib, f));
const LM = lib('net/linked-models');
const TW = lib('temporal-workers');
const BILL = lib('billing');

const LK = 'lk-6fb9da798e24c0ae';
const ID = `linked/${LK}/local/qwen3.8-27b`;

let linkUp = false;
let asks = 0;
test.beforeEach(() => {
  linkUp = false; asks = 0;
  LM._setDeps({
    messenger: () => ({ hasModels: () => linkUp, modelsList: async () => { asks++; return [{ id: 'local/qwen3.8-27b' }]; } }),
    links: () => (linkUp ? [{ id: LK, name: 'Workshop', peerName: 'Workshop Maestro', state: 'active' }] : []),
  });
});
test.after(() => LM._setDeps({}));

test('a list built before the link exists is dropped by invalidate(): the next list() sees the shared model', async () => {
  assert.deepStrictEqual(await LM.list(), []);
  linkUp = true;
  assert.deepStrictEqual(await LM.list(), [], 'still the cached empty list (60 s)');
  const g = LM.generation();
  LM.invalidate();
  assert.strictEqual(LM.generation(), g + 1);
  assert.deepStrictEqual((await LM.list()).map(e => e.id), [ID]);
});

test('a list that was in flight when the link changed does not overwrite the invalidated cache', async () => {
  let release; const gate = new Promise(r => { release = r; });
  LM._setDeps({ messenger: () => ({ hasModels: () => true, modelsList: async () => { await gate; return []; } }), links: () => [{ id: LK, peerName: 'W', state: 'active' }] });
  const slow = LM.list();
  LM.invalidate();
  release(); await slow;
  LM._setDeps({ messenger: () => ({ hasModels: () => true, modelsList: async () => [{ id: 'local/qwen3.8-27b' }] }), links: () => [{ id: LK, peerName: 'W', state: 'active' }] });
  assert.deepStrictEqual((await LM.list()).map(e => e.id), [ID]);
});

test('a catalogue built before the link: the model is not there; after invalidate and a rebuild it resolves', async () => {
  const before = await LM.list();
  const catBefore = [`local/qwen3.8-27b`, ...before.map(e => e.id)];
  const refused = TW.normalizeJobs([{ task: 'do a small thing please', model: ID }], { available: catBefore, callerModel: 'x/y' });
  assert.match(refused.error, /not reachable on this install/);
  linkUp = true; LM.invalidate();
  const catAfter = [`local/qwen3.8-27b`, ...(await LM.list()).map(e => e.id)];
  const ok = TW.normalizeJobs([{ task: 'do a small thing please', model: ID }], { available: catAfter, callerModel: 'x/y' });
  assert.strictEqual(ok.jobs[0].model, ID);
  const missing = TW.normalizeJobs([{ task: 'do a small thing please', model: `linked/${LK}/local/nope` }], { available: catAfter, callerModel: 'x/y' });
  assert.ok(missing.error, 'a name that does not exist still refuses');
});

test('billing: the entry for a linked id carries the display name, cold or warm', async () => {
  linkUp = true; LM.invalidate();
  const cold = BILL.billingOf(ID);
  assert.strictEqual(cold.kind, 'linked');
  assert.strictEqual(cold.name, 'qwen3.8-27b on Workshop Maestro', 'cold list: the link\'s peer name');
  assert.match(cold.display, / on /); assert.match(cold.short, / on /);
  await LM.list();
  assert.strictEqual(BILL.billingOf(ID).name, 'qwen3.8-27b on Workshop Maestro');
  linkUp = false; LM.invalidate();
  assert.strictEqual(BILL.billingOf(ID).name, 'qwen3.8-27b on another Maestro', 'no link record: still an " on " name');
});

// ── the wiring (source checks: runSpawnWorkers is private, the net core needs a real messenger) ────────────────────────────────
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
test('wiring: every link change invalidates the linked lists; the worker catalogue and the gateway list follow the generation', () => {
  const net = read('lib/net/index.js');
  assert.match(net, /m\.on\('link', \(e\) => \{ noteReadiness\(e && e\.linkId, e && e\.phase\); invalidateLinkedLists\(\)/);
  assert.match(net, /function messengerLinkChanged[\s\S]{0,400}invalidateLinkedLists\(\);/);
  assert.match(net, /m\.on\('remote-roster'[^\n]*invalidateLinkedLists\(\)/);
  const sdk = read('lib/sdk-chat.js');
  assert.match(sdk, /_twCatalog\.linkedGen !== linkedGenNow\(\)/);
  const body = sdk.slice(sdk.indexOf('async function runSpawnWorkers('));
  const first = body.indexOf('require(\'./net/linked-models\').invalidate()');
  assert.ok(first > 0 && first < body.indexOf('if (norm.error) return'), 'one refresh before the refusal');
  assert.strictEqual((body.slice(0, body.indexOf('const memberAllowed')).match(/linked-models'\)\.invalidate\(\)/g) || []).length, 1, 'once, no loop');
  const gw = read('lib/gateway-client.js');
  assert.match(gw, /gen !== _modelsLinkedGen/);
});
