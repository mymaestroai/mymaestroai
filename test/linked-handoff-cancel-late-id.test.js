'use strict';
// Review r4: the other two places where a linked hand-off's task id is learned after the turn was aborted (a rejected send that carries
// the task id, a late remote-update for the aborted request) keep the id with the pending cancel on the record and retry it through the
// runner's tick, like the send that returns the id (r3). Driven through handleChatStream; throwaway isolated install only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('linked-handoff-cancel-late-id-iso-');
const ALIAS = 'ln_0123456789';
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'owner_lead', model: 'claude-sdk/default', category: 'primary', box: 'bx-lead' },
  { name: ALIAS, display: 'Pip', model: 'peer/peer-a', category: 'linked', box: 'bx-ln' },
]));
const sdk = require(path.join(ISO.lib, 'sdk-chat'));
const L = sdk.__linked;
const REC = { name: ALIAS, display: 'Pip', category: 'linked', type: 'normal', model: 'peer/peer-a', owner: null, sharedWith: [], virtual: 'linked', readOnly: true,
  linked: { id: 'linked:link-aaaaaa/pip', linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a', state: 'idle', level: 'work' } };
const la = { list: () => [REC], get: (n) => (n === ALIAS ? REC : null), isLinked: (n) => n === ALIAS, contextFor: () => null, setContext() {}, mayAsk: () => false, sharedWith: () => [], onChange: () => () => {} };
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const res = { writeHead() {}, write() {}, end() {}, on() {}, once() {} };

async function scenario(id, TASK, how) {
  const m = new EventEmitter(); m.calls = []; m.mode = 'fail'; m.routes = new Map();
  m.routeOf = (t) => m.routes.get(t) || null;
  m.cancelRemote = async (...a) => { m.calls.push(a); if (m.mode === 'fail') { const e = new Error('no session'); e.code = 'unavailable'; throw e; } return {}; };
  m.getRemote = async () => ({ id: TASK, status: { state: 'TASK_STATE_WORKING' } });
  m.followUpRemote = async () => ({ accepted: true });
  let release; const gate = new Promise((r) => { release = r; });
  m.send = async () => { await gate; throw Object.assign(new Error('link dropped'), { code: 'unavailable', requestId: 'req-' + id, ...(how === 'error' ? { taskId: TASK } : {}) }); };
  L.setTest({ la, messenger: m });
  const runner = sdk.__followUps.getHandOffRunner();
  const dir = runner.dataDir;
  let clock = Date.now();
  const realNow = runner.now; runner.now = () => clock;
  const realStamp = runner.stampOf; runner.stampOf = null;
  const realDeliver = runner.deliver; runner.deliver = async () => {};
  sdk.__turn.turnRegistry.set('owner_lead', { turnId: 't', origin: { kind: 'user' }, abortController: new AbortController(), personKey: null });
  try {
    runner.items.set(id, { id, caller: 'owner_lead', target: ALIAS, topic: 'Build it', brief: 'b', state: 'running', notes: [], turns: 1, createdAt: clock, startedAt: clock,
      linked: { linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a' } });
    m.routes.set(TASK, { caller: 'agent:owner_lead', agent: ALIAS });
    const p = sdk.handleChatStream({ agent: ALIAS, message: 'hi', origin: { kind: 'hand_off', from: 'owner_lead', handOff: id } }, res, { person: true, userId: 'u1', accounts: true, service: true, handOffId: id });
    await tick();
    runner.cancel({ caller: 'owner_lead', id });   // cancelled before the task id is known
    sdk.__turn.turnRegistry.get(ALIAS).abortController.abort();
    assert.equal(runner.get(id).state, 'cancelled');
    release(); await p; await tick(30);
    if (how === 'update') {
      assert.equal(m.calls.length, 0, 'no task id yet');
      m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'req-' + id, taskId: TASK, state: 'working' });
      await tick(40);
    }
    assert.equal(m.calls.length, 1, 'one cancel try (no second bare cancel)');
    assert.deepEqual(m.calls[0], ['link-aaaaaa', TASK, 'agent:owner_lead']);
    const { HandOffs } = require('../lib/hand-offs');
    const b = new HandOffs({ dataDir: dir, log: () => {}, pollMs: 1000000, now: () => clock });
    const rb = b.get(id);
    assert.equal(rb.state, 'cancelled'); assert.equal(rb.linkTask, TASK); assert.equal(rb.linkId, 'link-aaaaaa'); assert.equal(rb.linkCaller, 'agent:owner_lead');
    assert.ok(rb.linkCancel, 'the failed cancel stays pending on the saved record');
    b.stop();
    clock += 31000; await runner.tick(); await tick(40);
    assert.equal(m.calls.length, 2, 'retried by the tick');
    assert.deepEqual(m.calls[1], ['link-aaaaaa', TASK, 'agent:owner_lead']);
  } finally { runner.now = realNow; runner.stampOf = realStamp; runner.deliver = realDeliver; runner.items.clear(); sdk.__turn.turnRegistry.delete(ALIAS); sdk.__turn.turnRegistry.delete('owner_lead'); L.setTest(null); }
}

test('r4 (a): a send rejected with a task id after the abort keeps the cancel pending on the hand-off; the tick retries it', async () => {
  await scenario('ho-r4-a', 'd'.repeat(32), 'error');
});

test('r4 (b): a late update for the aborted request keeps the cancel pending on the hand-off; the tick retries it', async () => {
  await scenario('ho-r4-b', 'e'.repeat(32), 'update');
});
