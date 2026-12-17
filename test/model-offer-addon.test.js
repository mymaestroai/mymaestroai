'use strict';
// An add-on proposes a model (manifest proposeModel, hub/propose_model): the proposal is stored as an offer and goes through
// the same model_offer list / switch / card / log path as the hub's own offers. Stand-in dependencies only; no real model is called.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validateManifest } = require('../lib/modules/manifest');
const { createModelOffers, EXTERNAL_TTL_MS } = require('../lib/model-offers-service');
const { createOffersStore } = require('../lib/model-offers-store');
const { createProposeModel } = require('../lib/module-turns');
const { createModelOfferSwitch, runTool } = require('../lib/model-offer-switch');

const OLD = 'claude-sdk/claude-opus-5-5', NEW = 'claude-sdk/claude-opus-6', OTHER = 'openai/gpt-6';
const DAY = 24 * 60 * 60 * 1000;

function manifestProblems(extra) {
  const base = { id: 'model-trial', name: 'Model trial', category: 'Test', summary: 'x', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { ping: 'read' } };
  return validateManifest({ ...base, ...extra }, 'model-trial').problems.join(' | ');
}

function make() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-addon-'));
  const clock = { t: 1_700_000_000_000 };
  const roster = [
    { name: 'lead-a', model: OLD, lead: true },
    { name: 'helper-b', display: 'Helper B', owner: 'u-admin', model: OLD },
  ];
  const store = createOffersStore({ file: path.join(dir, 'offers.json') });
  const svc = createModelOffers({
    agents: async () => roster, available: async () => [OLD, OTHER], isLead: (n) => n === 'lead-a', enabled: () => true,
    store, isSensitive: () => false, isVirtual: () => false, teamOfferNames: async () => new Set(), now: () => clock.t,
  });
  const propose = createProposeModel({ agents: async () => roster, available: async () => [OLD, OTHER], offers: () => svc, allowed: () => true });
  const set = [], asked = [];
  const sw = createModelOfferSwitch({
    offers: svc, agents: () => roster, stampOf: () => 'box:1', isMemberOwned: () => false, isVirtual: () => false,
    setModel: async (n, m) => { set.push([n, m]); roster.find((a) => a.name === n).model = m; return { success: true }; },
    published() {}, push: { notify() {} }, auditFile: path.join(dir, 'log.jsonl'), now: () => clock.t,
  });
  const ask = (answer) => async (q, label) => { asked.push([q, label]); return answer; };
  return { dir, clock, roster, store, svc, propose, set, asked, sw, ask, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const good = { agent: 'helper-b', model: OTHER, reason: 'It scored higher on the add-on trial.', evidence: 'trial #4: 9/10 vs 7/10' };

test('manifest: proposeModel must be a boolean', () => {
  assert.equal(manifestProblems({ proposeModel: true }), '');
  assert.equal(manifestProblems({ proposeModel: false }), '');
  assert.equal(manifestProblems({}), '');
  assert.match(manifestProblems({ proposeModel: 'yes' }), /proposeModel must be true or false/);
  assert.match(manifestProblems({ proposeModel: 1 }), /proposeModel must be true or false/);
});

test('a module without the flag is refused', async (t) => {
  const m = make(); t.after(m.cleanup);
  const p = createProposeModel({ agents: async () => m.roster, available: async () => [OLD, OTHER], offers: () => m.svc, allowed: (id) => id === 'flagged' });
  const r = await p('plain-module', good);
  assert.equal(r.ok, false);
  assert.match(r.error, /not allowed/);
  assert.deepEqual(await m.svc.list().then((l) => l.filter((o) => o.kind === 'addon')), []);
  assert.equal((await p('flagged', good)).ok, true);
});

test('bad agent, unknown model and same model are refused in plain words', async (t) => {
  const m = make(); t.after(m.cleanup);
  assert.match((await m.propose('model-trial', { ...good, agent: 'nobody' })).error, /no agent named "nobody"/);
  assert.match((await m.propose('model-trial', { ...good, model: 'acme/not-a-model' })).error, /cannot run a model called/);
  assert.match((await m.propose('model-trial', { ...good, model: OLD })).error, /already uses that model/);
  assert.match((await m.propose('model-trial', { ...good, reason: '  ' })).error, /reason/);
  assert.equal((await m.propose('model-trial', null)).ok, false);
  assert.equal((await m.svc.list()).filter((o) => o.kind === 'addon').length, 0);
});

test('a good proposal is listed with its source and switches through the card', async (t) => {
  const m = make(); t.after(m.cleanup);
  const r = await m.propose('model-trial', { ...good, reason: 'x'.repeat(500), evidence: 'e'.repeat(500) });
  assert.deepEqual(r, { ok: true, offer: { agent: 'helper-b', from: OLD, to: OTHER } });
  const stored = m.store.read().external['helper-b'];
  assert.equal(stored.source, 'addon:model-trial');
  assert.equal(stored.reason.length, 300);
  assert.equal(stored.evidence.length, 300);
  const text = await runTool(m.sw, { action: 'list' }, 'lead-a');
  assert.match(text, /helper-b: .* -> openai\/gpt-6 \(suggested by the Model trial add-on: x+/);
  const out = await runTool(m.sw, { action: 'switch', agent: 'helper-b', reason: 'owner asked' }, 'lead-a', m.ask(true), () => true);
  assert.match(out, /^Done\. helper-b now uses openai\/gpt-6/);
  assert.equal(m.asked.length, 1, 'the owner is asked');
  assert.match(m.asked[0][0], /suggested by the Model trial add-on/);
  assert.equal(m.asked[0][1], 'Switch');
  assert.deepEqual(m.set, [['helper-b', OTHER]]);
  const log = fs.readFileSync(path.join(m.dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).state);
  assert.deepEqual(log, ['requested', 'done']);
});

test('declining leaves the model unchanged; the lead still cannot switch itself', async (t) => {
  const m = make(); t.after(m.cleanup);
  await m.propose('model-trial', good);
  const out = await runTool(m.sw, { action: 'switch', agent: 'helper-b', reason: 'owner asked' }, 'lead-a', m.ask(false), () => true);
  assert.match(out, /didn't confirm/);
  assert.deepEqual(m.set, []);
  assert.equal(m.roster[1].model, OLD);
  // a proposal for the lead itself is refused at the switch, like any offer
  await m.propose('model-trial', { ...good, agent: 'lead-a' });
  assert.match(await runTool(m.sw, { action: 'switch', agent: 'lead-a', reason: 'r' }, 'lead-a', m.ask(true), () => true), /own model can't change/);
  // "not now" hides it for good
  assert.match(await runTool(m.sw, { action: 'not_now', agent: 'helper-b' }, 'lead-a', null, () => true), /Put aside/);
  assert.equal(await m.svc.offerFor('helper-b'), null);
});

test('the offer expires after 7 days, and when the agent changes model', async (t) => {
  const m = make(); t.after(m.cleanup);
  await m.propose('model-trial', good);
  m.clock.t += EXTERNAL_TTL_MS - 1000;
  assert.ok(await m.svc.offerFor('helper-b'));
  m.clock.t += 2000;
  assert.equal(EXTERNAL_TTL_MS, 7 * DAY);
  assert.equal(await m.svc.offerFor('helper-b'), null);
  assert.match(await runTool(m.sw, { action: 'switch', agent: 'helper-b', reason: 'r' }, 'lead-a', m.ask(true), () => true), /no model suggestion/);
  assert.deepEqual(m.set, []);
  // a fresh proposal works again; a model changed meanwhile voids it
  await m.propose('model-trial', good);
  assert.ok(await m.svc.offerFor('helper-b'));
  m.roster[1].model = NEW;
  assert.equal(await m.svc.offerFor('helper-b'), null);
});
