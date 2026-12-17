'use strict';
// lib/model-offers-service: stand-in dependencies only (nothing reads the install's data/).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createModelOffers } = require('../lib/model-offers-service');
const { createOffersStore } = require('../lib/model-offers-store');

const LEAD = 'claude-sdk/claude-opus-5-5';
const AVAIL = ['claude-sdk/claude-opus-5-5', 'claude-sdk/claude-opus-6'];
function tmpStore() { return createOffersStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mo-svc-')), 'offers.json') }); }
function make(over = {}) {
  return createModelOffers({
    agents: async () => [
      { name: 'owner-a', display: 'Owner A', model: LEAD, lead: true },
      { name: 'helper-b', model: 'claude-sdk/claude-opus-5-5' },
      { name: 'sam', model: 'claude-sdk/claude-opus-5-5', modelPinned: true },
    ],
    available: async () => AVAIL,
    isLead: (n) => n === 'owner-a',
    enabled: () => true,
    store: tmpStore(),
    isSensitive: () => false,
    isVirtual: () => false,
    teamOfferNames: async () => new Set(),
    ...over,
  });
}

test('list: offers with display, pinned agents left out', async () => {
  const l = await make().list();
  assert.deepEqual(l.map((o) => o.name).sort(), ['helper-b', 'owner-a']);
  const o = l.find((x) => x.name === 'owner-a');
  assert.equal(o.display, 'Owner A');
  assert.equal(o.to, 'claude-sdk/claude-opus-6');
  assert.equal(l.find((x) => x.name === 'helper-b').display, 'helper-b');
});

test('list: off, failing deps and skips give fewer offers, never a throw', async () => {
  assert.deepEqual(await make({ enabled: () => false }).list(), []);
  assert.deepEqual(await make({ agents: async () => { throw new Error('x'); } }).list(), []);
  assert.deepEqual(await make({ available: async () => { throw new Error('x'); } }).list(), []);
  assert.deepEqual((await make({ isVirtual: (n) => n === 'helper-b' }).list()).map((o) => o.name), ['owner-a']);
  assert.deepEqual((await make({ teamOfferNames: async () => new Set(['owner-a']) }).list()).map((o) => o.name), ['helper-b']);
  assert.equal((await make({ teamOfferNames: async () => { throw new Error('x'); } }).list()).length, 2);
});

test('offerFor, decline and forget', async () => {
  const svc = make();
  assert.equal((await svc.offerFor('helper-b')).to, 'claude-sdk/claude-opus-6');
  assert.equal(await svc.offerFor('nobody'), null);
  assert.equal(svc.decline('helper-b', 'claude-sdk/claude-opus-6').ok, true);
  assert.equal(await svc.offerFor('helper-b'), null);
  assert.equal(svc.forget('helper-b').ok, true);
  assert.ok(await svc.offerFor('helper-b'));
});

test('review r1: an unreadable declines file gives no offers; agent names of another shape never come out', async () => {
  const { createModelOffers } = require('../lib/model-offers-service');
  const base = {
    agents: async () => [{ name: 'helper-b', model: 'claude-sdk/claude-opus-5-5' }, { name: 'bad name', model: 'claude-sdk/claude-opus-5-5' }],
    available: async () => ['claude-sdk/claude-opus-6'],
    isLead: () => false, enabled: () => true, isSensitive: () => false, isVirtual: () => false, teamOfferNames: async () => new Set(),
  };
  const ok = createModelOffers({ ...base, store: { read: () => ({ declined: {} }) } });
  assert.deepEqual((await ok.list()).map((o) => o.name), ['helper-b']);
  const broken = createModelOffers({ ...base, store: { read: () => ({ declined: {}, unreadable: true }) } });
  assert.deepEqual(await broken.list(), []);
});

// Add-on proposals for sensitive agents: shown only when the proposed model keeps the agent's placement.
function addonService(agent, sensitive = () => true, over = {}) {
  const svc = make({
    agents: async () => [agent],
    isLead: () => false,
    isSensitive: sensitive,
    isKeepOnBox: over.isKeepOnBox || ((a) => a.name === 'box-k'),
    isLocalModel: over.isLocalModel || ((id) => id.startsWith('local/')),
  });
  return svc;
}
async function addonShown(name, from, to) {
  const svc = addonService({ name, model: from });
  assert.equal(svc.addExternalOffer({ agent: name, from, to, reason: 'r', source: 'addon:model-trial' }).ok, true);
  return (await svc.list()).map((o) => o.name);
}

test('addon: keep-on-box agent gets local proposals only', async () => {
  assert.deepEqual(await addonShown('box-k', 'local/qwen', 'local/lm'), ['box-k']);     // local -> shown
  assert.deepEqual(await addonShown('box-k', 'local/qwen', 'openai/gpt-6'), []);        // cloud -> hidden
});

test('addon: team-folder agent keeps placement (local or same provider prefix)', async () => {
  assert.deepEqual(await addonShown('med', 'claude-sdk/x', 'claude-sdk/y'), ['med']);    // same provider -> shown
  assert.deepEqual(await addonShown('med', 'claude-sdk/x', 'openai/y'), []);            // other provider -> hidden
  assert.deepEqual(await addonShown('med', 'claude-sdk/x', 'local/qwen'), ['med']);     // local -> shown
});

test('addon: isSensitive or isKeepOnBox throwing hides the proposal', async () => {
  const svc = make({
    agents: async () => [{ name: 'med', model: 'claude-sdk/x' }],
    isLead: () => false,
    isSensitive: () => { throw new Error('x'); },
  });
  assert.equal(svc.addExternalOffer({ agent: 'med', from: 'claude-sdk/x', to: 'local/qwen', reason: 'r', source: 'addon:model-trial' }).ok, true);
  assert.deepEqual(await svc.list(), []);

  const svc2 = make({
    agents: async () => [{ name: 'box-k', model: 'local/qwen' }],
    isLead: () => false,
    isSensitive: () => true,
    isKeepOnBox: () => { throw new Error('x'); },
  });
  assert.equal(svc2.addExternalOffer({ agent: 'box-k', from: 'local/qwen', to: 'local/lm', reason: 'r', source: 'addon:model-trial' }).ok, true);
  assert.deepEqual(await svc2.list(), []);
});
