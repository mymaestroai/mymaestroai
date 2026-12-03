'use strict';
// Item 2: a linked hand-off whose turn ended 'dropped' is completed (once) or failed (in plain words) by the messenger's late delivery.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('linked-handoff-late-iso-');
const AGENTS = [
  { name: 'owner_lead', model: 'claude-sdk/default', category: 'primary', box: 'bx-lead' },
  { name: 'ln_0123456789', display: 'Pip', model: 'peer/peer-a', category: 'linked', box: 'bx-ln' },
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS));

const sdk = require(path.join(ISO.lib, 'sdk-chat'));
const L = sdk.__linked;
const ALIAS = 'ln_0123456789';
const TASK = 'a'.repeat(32);
const CTX = 'c'.repeat(32);
const REC = { name: ALIAS, display: 'Pip', category: 'linked', type: 'normal', model: 'peer/peer-a', owner: null, sharedWith: [], virtual: 'linked', readOnly: true,
  linked: { id: 'linked:link-aaaaaa/pip', linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a', state: 'idle', level: 'work' } };
const la = { list: () => [REC], get: (n) => (n === ALIAS ? REC : null), isLinked: (n) => n === ALIAS, contextFor: () => null, setContext() {},
  mayAsk: () => false, sharedWith: () => [], onChange: () => () => {} };
function fakeMessenger() {
  const m = new EventEmitter();
  m.sent = []; m.cancelled = [];
  m.send = async (a) => { m.sent.push(a); return { requestId: 'r'.repeat(32), taskId: TASK, contextId: CTX, state: 'working' }; };
  m.getRemote = async () => ({ id: TASK, status: { state: 'TASK_STATE_WORKING' } });
  m.cancelRemote = async (...a) => { m.cancelled.push(a); return {}; };
  m.followUpRemote = async () => ({ accepted: true });
  m.routeOf = () => null;
  return m;
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let m, runner, reports;
function setup() {
  m = fakeMessenger();
  L.setTest({ la, messenger: m }); L.linkedShown.clear();
  runner = sdk.__followUps.getHandOffRunner();
  reports = [];
  runner.deliver = async (agent, message, meta) => { reports.push({ agent, message, meta }); };
  runner.items.clear();
}
async function started() {
  sdk.__turn.turnRegistry.set('owner_lead', { turnId: 't', origin: { kind: 'user' }, abortController: new AbortController(), personKey: null });
  await sdk.__followUps.runHandOffTool('hand_off', { agent: ALIAS, topic: 'Build it', brief: 'Please build the thing.' }, 'owner_lead', 0);
  await runner.tick(); await tick();
  const r = [...runner.items.values()][0];
  // the link closes: the turn ends with outcome 'dropped' (the 60 s no-answer wait is shortened) and calls runner.linkDropped
  const real = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => real(fn, ms === 60000 ? 20 : ms, ...a);
  try { m.emit('link', { linkId: 'link-aaaaaa', phase: 'closed' }); await tick(120); } finally { global.setTimeout = real; }
  assert.equal(r.state, 'running'); assert.equal(r.linkTask, TASK); assert.ok(r.linkDroppedAt, 'linkDropped was called');
  assert.equal(r.linkId, 'link-aaaaaa'); assert.equal(typeof r.linkCaller, 'string', 'the link id and caller were saved when the task was confirmed');
  return r;
}
async function over(r) {
  if (r.state === 'running') { try { runner.cancel({ caller: 'owner_lead', id: r.id }); } catch { /* over */ } }
  m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'r', taskId: TASK, state: 'canceled' });
  await tick(60);
  sdk.__turn.turnRegistry.delete('owner_lead');
}
const dest = (id) => ({ agent: ALIAS, linked: true, caller: 'agent:owner_lead', handOff: id });

test('item 2: a dropped linked hand-off is completed once by the late completed delivery (REPORT-X)', async () => {
  setup();
  const r = await started();
  try {
    assert.equal(r.state, 'running');
    await L.deliverLinkedLate({ destination: dest(r.id), result: { taskId: TASK, state: 'completed', text: 'REPORT-X', linkName: 'peer-a' } });
    assert.equal(r.state, 'done');
    assert.equal(r.result, 'REPORT-X');
    await runner.tick(); await tick(30);
    const endedAt = r.endedAt, n = reports.length;
    assert.equal(n, 1, 'the report reached the caller once');
    await L.deliverLinkedLate({ destination: dest(r.id), result: { taskId: TASK, state: 'completed', text: 'REPORT-X', linkName: 'peer-a' } });
    assert.equal(r.state, 'done'); assert.equal(r.result, 'REPORT-X'); assert.equal(r.endedAt, endedAt);
    await runner.tick(); await tick(30);
    assert.equal(reports.length, n, 'a second identical delivery changes nothing');
  } finally { await over(r); }
});

test('item 2: a late failed delivery ends the dropped hand-off failed, in plain words', async () => {
  setup();
  const r = await started();
  try {
    await L.deliverLinkedLate({ destination: dest(r.id), result: { taskId: TASK, state: 'failed', reason: 'budget_rate', linkName: 'peer-a' } });
    assert.equal(r.state, 'failed');
    assert.match(r.error, /peer-a could not answer: /);
    assert.doesNotMatch(r.error, /budget_rate|_/);
  } finally { await over(r); }
});
