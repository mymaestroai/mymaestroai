'use strict';
// Tasks view, the chat side (lib/sdk-chat personTurnsNow, workerAttributionFor): only trusted person-typed turns count, and a worker
// records the hand-off and turn it was started in. lib/ comes from a throwaway install (the suite's data guard).
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('tasks-view-sdk-');
const L = (p) => require(path.join(ISO.lib, p));
const TURN_AT = Date.UTC(2026, 10, 28, 15, 0, 0);

test('sdk-chat: workerAttributionFor and personTurnsNow read the trusted per-turn marks', () => {
  const sdk = L('sdk-chat');
  const { turnRegistry, handOffTurnAgents } = sdk.__turn;
  const { ownerTurnAgents } = sdk.__teamPlan;
  const mk = (turnId, extra = {}) => ({ turnId, origin: { kind: 'user' }, startedAt: new Date(TURN_AT).toISOString(), personKey: 'owner', typed: '  plan   my\nday ', abortController: new AbortController(), tigerTeam: false, ...extra });
  const names = ['tvt-owner', 'tvt-untrusted', 'tvt-consult', 'tvt-tiger', 'tvt-handoff'];
  try {
    turnRegistry.set('tvt-owner', mk('t-a')); ownerTurnAgents.add('tvt-owner');
    turnRegistry.set('tvt-untrusted', mk('t-b'));                                         // a token's turn: has a personKey, no trusted mark
    turnRegistry.set('tvt-consult', mk('t-c', { origin: { kind: 'consultation', from: 'x' } })); ownerTurnAgents.add('tvt-consult');
    turnRegistry.set('tvt-tiger', mk('t-d', { tigerTeam: true })); ownerTurnAgents.add('tvt-tiger');
    turnRegistry.set('tvt-handoff', mk('t-e')); ownerTurnAgents.add('tvt-handoff'); handOffTurnAgents.set('tvt-handoff', 'ho-00000050');
    const mine = sdk.personTurnsNow().filter((t) => names.includes(t.agent));
    assert.deepStrictEqual(mine, [{ agent: 'tvt-owner', turnId: 't-a', personKey: 'owner', text: 'plan my day', startedAt: TURN_AT, step: null }]);
    assert.deepStrictEqual(sdk.workerAttributionFor('tvt-owner'), { turnId: 't-a' });
    assert.deepStrictEqual(sdk.workerAttributionFor('tvt-handoff'), { handOff: 'ho-00000050', turnId: 't-e' });
    assert.deepStrictEqual(sdk.workerAttributionFor('nobody-here'), {});
  } finally {
    for (const n of names) { turnRegistry.delete(n); ownerTurnAgents.delete(n); handOffTurnAgents.delete(n); }
  }
});

