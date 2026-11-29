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


test('sdk-chat: the Tasks view\'s read-only pictures (questions, tool confirms, consultations running and queued, waiting messages, activity)', () => {
  const sdk = L('sdk-chat');
  const { turnRegistry, turnLinks, ownerWaiters, pendingToolConfirms } = sdk.__turn;
  const { pendingQuestions, questionAgents } = sdk.__askUser;
  const cq = L('consult-queue').getConsultQueue();
  const ac = new AbortController();
  const started = new Date(TURN_AT).toISOString();
  const savedJobs = cq.state.jobs;
  try {
    pendingQuestions.set('rq-tv', { resolve() {}, reject() {}, adminOnly: true, forUser: null, question: 'Which day?', at: TURN_AT });
    questionAgents.set('rq-tv', 'tvt-atlas');
    pendingToolConfirms.set('tc-tv', { resolve() {}, agent: 'tvt-atlas' });
    turnRegistry.set('tvt-studio', { turnId: 't-c', origin: { kind: 'consultation', from: 'tvt-atlas' }, startedAt: started, abortController: ac, typed: '  what   colour ' });
    turnLinks.set(ac, { agent: 'tvt-studio', parentAgent: 'tvt-atlas', parentTurnId: 't-p' });
    ownerWaiters.set('tvt-studio', [{ agent: 'tvt-studio', clientId: 'c1', user: 'sam', body: { message: 'is it ready' }, queuedAt: started, behind: { kind: 'consultation', from: 'tvt-atlas', label: null } }]);
    cq.state.jobs = [{ id: 'cq-tv', from: 'tvt-atlas', to: 'tvt-studio', prompt: 'p '.repeat(200), ts: TURN_AT, key: 'k' }];
    assert.deepStrictEqual(sdk.pendingQuestionsNow().filter((q) => q.requestId === 'rq-tv'), [{ requestId: 'rq-tv', agent: 'tvt-atlas', question: 'Which day?', adminOnly: true, forUser: null, at: TURN_AT }]);
    assert.deepStrictEqual(sdk.pendingToolConfirmsNow().filter((q) => q.requestId === 'tc-tv'), [{ requestId: 'tc-tv', agent: 'tvt-atlas', at: null }]);
    assert.deepStrictEqual(sdk.consultTurnsNow().filter((c) => c.agent === 'tvt-studio'), [{ agent: 'tvt-studio', turnId: 't-c', from: 'tvt-atlas', text: 'what colour', startedAt: TURN_AT, parentAgent: 'tvt-atlas', parentTurnId: 't-p' }]);
    assert.deepStrictEqual(sdk.ownerWaitersNow().filter((w) => w.agent === 'tvt-studio'), [{ agent: 'tvt-studio', user: 'sam', clientId: 'c1', text: 'is it ready', queuedAt: TURN_AT, behind: { kind: 'consultation', from: 'tvt-atlas', label: null }, position: 1 }]);
    const q = sdk.consultQueueNow().find((j) => j.id === 'cq-tv');
    assert.strictEqual(q.prompt.length, 200);
    assert.strictEqual(q.to, 'tvt-studio');
    cq.runningJobs.set('tvt-studio', 'cq-tv');
    assert.strictEqual(sdk.consultQueueNow().find((j) => j.id === 'cq-tv'), undefined, 'the one in flight is a consultation turn, not a queued row');
    assert.deepStrictEqual(sdk.agentActivityNow().get('tvt-studio'), { text: 'consulted by tvt-atlas', at: TURN_AT });
    assert.ok(Array.isArray(sdk.pendingApprovalsNow()) && Array.isArray(sdk.researchTaskRuns()));
    assert.deepStrictEqual(sdk.personTurnsNow().filter((t) => t.agent === 'tvt-studio'), [], 'a consultation is never a person\'s turn');
  } finally {
    pendingQuestions.delete('rq-tv'); questionAgents.delete('rq-tv'); pendingToolConfirms.delete('tc-tv');
    turnRegistry.delete('tvt-studio'); turnLinks.delete(ac); ownerWaiters.delete('tvt-studio');
    cq.runningJobs.delete('tvt-studio'); cq.state.jobs = savedJobs;
  }
});
