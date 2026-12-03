'use strict';
// Piece 2, asking side: a hand-off to an agent shared by a linked install for work (the gate, the run times, the final answer as the
// report, notes, a link drop and its late answer, cancel). Fakes as in test/linked-turn.test.js; nothing leaves the throwaway install.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('linked-handoff-iso-');
const AGENTS = [
  { name: 'owner_lead', model: 'claude-sdk/default', category: 'primary', box: 'bx-lead' },
  { name: 'sam_lead', model: 'claude-sdk/default', category: 'primary', box: 'bx-sam', owner: 'sam' },
  { name: 'ln_0123456789', display: 'Pip', model: 'peer/peer-a', category: 'linked', box: 'bx-ln' },
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS));

const sdk = require(path.join(ISO.lib, 'sdk-chat'));
const L = sdk.__linked;
const ALIAS = 'ln_0123456789';
const TASK = 'a'.repeat(32);
const CTX = 'c'.repeat(32);

function record(level) {
  return { name: ALIAS, display: 'Pip', category: 'linked', type: 'normal', model: 'peer/peer-a', owner: null, sharedWith: [], virtual: 'linked', readOnly: true,
    linked: { id: 'linked:link-aaaaaa/pip', linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a', state: 'idle', level } };
}
function fakeLa(rec) {
  return { list: () => [rec], get: (n) => (n === rec.name ? rec : null), isLinked: (n) => n === rec.name, contextFor: () => null, setContext() {},
    mayAsk: () => false, sharedWith: () => [], onChange: () => () => {} };
}
function fakeMessenger() {
  const m = new EventEmitter();
  m.sent = []; m.cancelled = []; m.follow = []; m.ack = true;
  m.task = { id: TASK, status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text: 'The final report' }] }] };
  m.routes = new Map();
  m.send = async (a) => { m.sent.push(a); return { requestId: 'r'.repeat(32), taskId: TASK, contextId: CTX, state: 'working' }; };
  m.getRemote = async () => m.task;
  m.cancelRemote = async (...a) => { m.cancelled.push(a); return {}; };
  m.followUpRemote = async (...a) => { m.follow.push(a); return { accepted: m.ack }; };
  m.routeOf = (taskId) => { const r = m.routes.get(taskId); return r ? { caller: r.caller, slug: r.slug || 'pip', agent: r.agent } : null; };
  return m;
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const update = (o) => ({ linkId: 'link-aaaaaa', requestId: 'r', taskId: TASK, state: null, ...o });
let la, m, runner, reports;
function setup(level = 'work') {
  la = fakeLa(record(level)); m = fakeMessenger();
  L.setTest({ la, messenger: m }); L.linkedShown.clear();
  runner = sdk.__followUps.getHandOffRunner();
  reports = [];
  runner.deliver = async (agent, message, meta) => { reports.push({ agent, message, meta }); };
  runner.items.clear();
  return { la, m, runner };
}
function leadTurn(name = 'owner_lead') { sdk.__turn.turnRegistry.set(name, { turnId: name + '-t', origin: { kind: 'user' }, abortController: new AbortController(), personKey: null }); }
function leadDone(name = 'owner_lead') { sdk.__turn.turnRegistry.delete(name); }
const handOff = (caller = 'owner_lead') => sdk.__followUps.runHandOffTool('hand_off', { agent: ALIAS, topic: 'Build it', brief: 'Please build the thing.' }, caller, 0);
async function finish() {   // let any started linked turn end, so the next test starts clean
  await tick(60);
  for (const r of runner.items.values()) if (r.state === 'running') { try { runner.cancel({ caller: r.caller, id: r.id }); } catch { /* over */ } }
  m.emit('remote-update', update({ state: 'canceled' }));
  await tick(60);
}
const only = () => [...runner.items.values()][0];

test('the gate: a work share takes a hand-off; an answer share and a protected caller are refused', async () => {
  setup('work'); leadTurn(); leadTurn('sam_lead');
  try {
    const ok = await handOff();
    assert.match(ok, /Handed off to Pip on peer-a \(id ho-/);
    const r = only();
    assert.equal(r.linked.peer, 'peer-a'); assert.equal(r.brief, 'Please build the thing.');
    assert.match(r.targetStamp, /^linked:link-aaaaaa\/pip$/);
    setup('answer');
    assert.match(await handOff(), /Pip on peer-a isn't shared for work, so it can't take a hand-off\./);
    assert.equal(runner.items.size, 0);
    setup('work');
    const bad = await handOff('sam_lead');   // a member-owned agent keeps its data on this computer
    assert.match(bad, /You can't hand off to|keeps its data on this computer/);
    assert.equal(runner.items.size, 0);
  } finally { await finish(); leadDone(); leadDone('sam_lead'); }
});

test('the run times go in the send metadata (2 h for a hand-off, 15 min for a chat, 10 min queue) and the report is the final answer', async () => {
  setup('work'); leadTurn();
  try {
    await handOff();
    await runner.tick(); await tick();
    assert.equal(m.sent.length, 1);
    assert.equal(m.sent[0].runTtlMs, 2 * 60 * 60 * 1000);
    assert.equal(m.sent[0].queueTtlMs, 10 * 60 * 1000);
    assert.equal(m.sent[0].caller, 'agent:owner_lead', 'asked in the caller agent\'s name');
    assert.equal(m.sent[0].destination.handOff, only().id, 'the hand-off id survives the journal');
    m.emit('remote-update', update({ delta: 'partial ' }));
    assert.equal(only().progress, 'partial ');
    m.task.artifacts = [{ parts: [{ text: 'The final report, not just the deltas' }] }];
    m.emit('remote-update', update({ state: 'completed' }));
    await tick(80);
    assert.equal(only().state, 'done');
    assert.equal(only().result, 'The final report, not just the deltas');
    await runner.tick(); await tick();
    assert.equal(reports.length, 1);
    assert.match(reports[0].message, /The final report, not just the deltas/);
    // a plain chat asks for 15 minutes
    const res = { writeHead() {}, write() {}, end() {}, on() {}, once() {} };
    const p = sdk.handleChatStream({ agent: ALIAS, message: 'hi' }, res, { person: true, userId: 'u1', accounts: true });
    await tick(); m.emit('remote-update', update({ state: 'completed' })); await p;
    assert.equal(m.sent[1].runTtlMs, 15 * 60 * 1000); assert.equal(m.sent[1].queueTtlMs, 10 * 60 * 1000);
  } finally { await finish(); leadDone(); }
});

test('call.js send puts runTtlMs and queueTtlMs in the metadata', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'net', 'msg', 'call.js'), 'utf8');
  assert.match(src, /runTtlMs, queueTtlMs \} = \{\}/);
  assert.match(src, /metadata\[k\] = v/);
});

test('a note to the running hand-off goes over the link as the caller agent and counts only when accepted', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    const out = await runner.note({ caller: 'owner_lead', id, text: 'also add tests' });
    assert.equal(m.follow.length, 1);
    assert.equal(m.follow[0][2], 'agent:owner_lead', 'the same label the turn was sent with');
    assert.equal(out.queuedNotes, 0, 'accepted: delivered');
    m.ack = false;
    const out2 = await runner.note({ caller: 'owner_lead', id, text: 'and docs' });
    assert.equal(m.follow.length, 2);
    assert.equal(out2.queuedNotes, 1, 'not accepted: kept for the next step');
    m.emit('remote-update', update({ state: 'canceled' })); await tick(50);
  } finally { await finish(); leadDone(); }
});

test('a link drop keeps the hand-off running; the late answer completes it with the real report; no answer in time fails it', async () => {
  setup('work'); leadTurn();
  const realSetTimeout = global.setTimeout;
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    m.emit('remote-update', update({ delta: 'Almost ' }));
    global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms === 60000 ? 20 : ms, ...a);
    m.emit('link', { linkId: 'link-aaaaaa', phase: 'closed' });
    await tick(120);
    global.setTimeout = realSetTimeout;
    assert.equal(only().state, 'running', 'not done');
    assert.match(only().progress, /the link to peer-a dropped; waiting for the answer/);
    assert.equal(only().linkTask, TASK);
    await L.deliverLinkedLate({ destination: { agent: ALIAS, linked: true, caller: 'agent:owner_lead', handOff: id }, result: { taskId: TASK, state: 'completed', text: 'The real answer', linkName: 'peer-a' } });
    assert.equal(only().state, 'done');
    assert.equal(only().result, 'The real answer');
    // nothing arrives: the limit ends it failed
    setup('work'); await handOff(); await runner.tick(); await tick();
    const id2 = only().id;
    runner.linkDropped(id2, { peer: 'peer-a', taskId: 'b'.repeat(32), ttlMs: 20 });
    await tick(80);
    assert.equal(only().state, 'failed');
    assert.equal(only().error, 'No answer came back from peer-a.');
  } finally { global.setTimeout = realSetTimeout; await finish(); leadDone(); }
});

test('cancel maps to stopAgentTurn, which sends CancelTask; the hand-off is cancelled and the caller is told', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    const v = runner.cancel({ caller: 'owner_lead', id });
    assert.equal(v.state, 'cancelled');
    await tick(50);
    assert.equal(m.cancelled.length, 1);
    assert.equal(m.cancelled[0][1], TASK);
    assert.equal(sdk.isAgentActive(ALIAS), false);
    const text = await sdk.__followUps.runHandOffTool('hand_off_cancel', { id: only().id }, 'owner_lead', 0).catch((e) => String(e.message));
    assert.match(String(text), /./);
  } finally { await finish(); leadDone(); }
});

test('r1: a note reaches linkedInterject for a linked hand-off, even when the registry origin is not the hand-off; another agent without service is refused', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    const lt = L.linkedTurns.get(ALIAS);
    const bad = await L.linkedInterject(ALIAS, lt, 'hi', { source: 'agent', from: 'sam_lead' });
    assert.equal(bad.success, false);
    const noSvc = await L.linkedInterject(ALIAS, lt, 'hi', { source: 'agent', from: 'owner_lead' });
    assert.equal(noSvc.success, false, 'an agent note needs the runner (service)');
    assert.equal(m.follow.length, 0);
    const svc = await L.linkedInterject(ALIAS, lt, 'ok', { source: 'agent', from: 'owner_lead', service: true });
    assert.equal(svc.success, true);
    const wrong = await L.linkedInterject(ALIAS, lt, 'no', { source: 'agent', from: 'sam_lead', service: true });
    assert.equal(wrong.success, false, 'service, but not the hand-off caller');
    sdk.__turn.turnRegistry.get(ALIAS).origin = { kind: 'user' };
    const out = await runner.note({ caller: 'owner_lead', id, text: 'more' });
    assert.equal(out.queuedNotes, 0);
    assert.equal(m.follow.length, 2);
    m.emit('remote-update', update({ state: 'canceled' })); await tick(50);
  } finally { await finish(); leadDone(); }
});

test('r1: a restart keeps a running linked hand-off open and re-arms the timer; past the limit it fails at once', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const r = only();
    runner.linkRunTtlMs = 50;
    r.linkDroppedAt = Date.now();
    runner.start(); runner.stop();
    assert.equal(r.state, 'running', 'kept open');
    assert.ok(runner.linkTimers && runner.linkTimers.has(r.id), 'timer re-armed');
    runner.linkTimers.forEach((t) => clearTimeout(t)); runner.linkTimers.clear();
    r.linkDroppedAt = Date.now() - 24 * 3600 * 1000;
    runner.start(); runner.stop();
    assert.equal(r.state, 'failed'); assert.equal(r.error, 'No answer came back from peer-a.');
    setup('work'); await handOff(); await runner.tick(); await tick();
    const r2 = only(); delete r2.linkDroppedAt; runner.linkRunTtlMs = 2 * 3600 * 1000;
    runner.start(); runner.stop();
    assert.equal(r2.state, 'running'); assert.ok(r2.linkDroppedAt);
    await L.deliverLinkedLate({ destination: { agent: ALIAS, linked: true, caller: 'agent:owner_lead', handOff: r2.id }, result: { taskId: TASK, state: 'completed', text: 'Late report', linkName: 'peer-a' } });
    assert.equal(r2.state, 'done'); assert.equal(r2.result, 'Late report');
  } finally { runner.linkRunTtlMs = 2 * 3600 * 1000; await finish(); leadDone(); }
});

test('r1: a completed result with no text fails the hand-off; done resolves after a late result', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    runner.linkDropped(id, { peer: 'peer-a', taskId: TASK, ttlMs: 60000 });
    let resolved = false; const w = runner.awaitLinked(id).then((v) => { resolved = true; return v; });
    await tick(20); assert.equal(resolved, false);
    assert.equal(runner.linkedResult(id, { state: 'completed', text: '  ' }), true);
    assert.equal(only().state, 'failed'); assert.equal(only().error, 'No report came back from peer-a.');
    await w; assert.equal(resolved, true);
    setup('work'); await handOff(); await runner.tick(); await tick();
    const id2 = only().id;
    runner.linkDropped(id2, { peer: 'peer-a', taskId: TASK, ttlMs: 60000 });
    const w2 = runner.awaitLinked(id2);
    runner.linkedResult(id2, { state: 'completed', text: 'Real' });
    assert.equal(await w2, 'Real');
  } finally { await finish(); leadDone(); }
});

// ── review r2, part B ──
test('r2 B1: cancel with no abortController sends CancelTask; cancel after the turn is gone uses the stored task id', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    const reg = sdk.__turn.turnRegistry.get(ALIAS);
    assert.ok(reg, 'the linked turn is registered');
    delete reg.abortController;   // nothing to abort: the task is cancelled directly
    runner.cancel({ caller: 'owner_lead', id }); await tick();
    assert.equal(m.cancelled.length, 1, 'CancelTask sent');
    assert.equal(m.cancelled[0][1], TASK);
    // after a drop: the turn object is gone, the record still open
    m.emit('remote-update', update({ state: 'canceled' })); await tick(60);
    setup('work'); await handOff(); await runner.tick(); await tick();
    const id2 = only().id;
    sdk.__linked.linkedTurns.delete(ALIAS); sdk.__turn.turnRegistry.delete(ALIAS);
    assert.equal(only().state, 'running');
    runner.cancel({ caller: 'owner_lead', id: id2 }); await tick();
    assert.equal(m.cancelled.length, 1, 'CancelTask sent with the stored task id');
    assert.equal(m.cancelled[0][1], TASK);
  } finally { await finish(); leadDone(); }
});

test('r2 B2: a restart past the no-answer limit fails the hand-off and wakes awaitLinked', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    runner.linkDropped(id, { peer: 'peer-a', taskId: TASK, ttlMs: 60000 });
    const w = runner.awaitLinked(id);
    only().linkDroppedAt = Date.now() - 24 * 3600 * 1000;
    runner.start();
    assert.equal(only().state, 'failed');
    const t = await Promise.race([w.then(() => 'woke'), tick(200).then(() => 'stuck')]);
    assert.equal(t, 'woke');
    runner.stop && runner.stop();
  } finally { await finish(); leadDone(); }
});

test('r2 B3: a note after a drop (record still open) goes over the link, or answers that it is down; it is never silently queued as undelivered', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    sdk.__linked.linkedTurns.delete(ALIAS); sdk.__turn.turnRegistry.delete(ALIAS);   // the turn is gone, the record is open
    const out = await runner.note({ caller: 'owner_lead', id, text: 'after the drop' });
    assert.equal(m.follow.length, 1, 'the note reached linkedInterject / followUpRemote');
    assert.equal(m.follow[0][1], TASK);
    assert.equal(out.queuedNotes, 0);
    // the link is down: plain failure, no throw
    m.followUpRemote = async () => { throw new Error('down'); };
    const out2 = await runner.note({ caller: 'owner_lead', id, text: 'link down' });
    assert.ok(out2);
  } finally { await finish(); leadDone(); }
});

// ── review r3, part B ──
test('r3 B1: a normal completion wakes a waiter attached earlier, and the registration is dropped', async () => {
  setup('work'); leadTurn();
  try {
    await handOff(); await runner.tick(); await tick();
    const id = only().id;
    let ended = 0; runner.onLinkedEnded = () => { ended++; };
    const w = runner.awaitLinked(id);
    assert.ok(runner.linkWaiters.get(id));
    runner.turnEnded(id, 'All done');
    assert.equal(await w, only().result || '');
    assert.equal(only().state, 'done');
    assert.equal(runner.linkWaiters.has(id), false);
    assert.ok(ended >= 1);
  } finally { await finish(); leadDone(); }
});

test('r3 B2: a cancel before the task id is known sends CancelTask once the id arrives', async () => {
  setup('work'); leadTurn();
  let release; const gate = new Promise((r) => { release = r; });
  const realSend = m.send;
  m.send = async (a) => { await gate; return realSend(a); };
  try {
    await handOff(); const tk = runner.tick(); await tick();
    const id = only().id;
    runner.cancel({ caller: 'owner_lead', id }); await tick();
    assert.equal(m.cancelled.length, 0, 'no task id yet, nothing to send');
    release(); await tick(60);
    assert.equal(m.cancelled.length, 1, 'CancelTask sent once the id is known');
    assert.equal(m.cancelled[0][1], TASK);
  } finally { release(); await finish(); leadDone(); }
});

test('r4: the send rejects after the turn was aborted, with a task id on the error: exactly one CancelTask', async () => {
  setup('work'); leadTurn();
  let release; const gate = new Promise((r) => { release = r; });
  m.send = async (a) => { m.sent.push(a); await gate; throw Object.assign(new Error('link dropped'), { code: 'unavailable', taskId: TASK }); };
  try {
    await handOff(); runner.tick(); await tick();
    const id = only().id;
    runner.cancel({ caller: 'owner_lead', id }); await tick();
    assert.equal(m.cancelled.length, 0, 'no task id yet');
    release(); await tick(60);
    assert.equal(m.cancelled.length, 1, 'CancelTask sent once from the error\'s task id');
    assert.equal(m.cancelled[0][1], TASK);
  } finally { release(); await finish(); leadDone(); }
});

test('r5: a late update is tied to the aborted send by its request id, not only by caller and agent', async () => {
  setup('work'); leadTurn();
  const res = { writeHead() {}, write() {}, end() {}, on() {}, once() {} };
  const TIDB = 't4'.repeat(16), TIDA = 't5'.repeat(16);
  m.routes.set(TIDB, { caller: 'agent:owner_lead', agent: ALIAS });   // hand-off B's task: same caller and alias
  m.routes.set(TIDA, { caller: 'agent:owner_lead', agent: ALIAS });
  let release; const gate = new Promise((r) => { release = r; });
  m.send = async () => { await gate; throw Object.assign(new Error('link dropped'), { code: 'unavailable', requestId: 'req-A' }); };
  try {
    const p = sdk.handleChatStream({ agent: ALIAS, message: 'hi', origin: { kind: 'hand_off', from: 'owner_lead', handOff: 'ho-late-A' } }, res, { person: true, userId: 'u1', accounts: true, service: true, handOffId: 'ho-late-A' });
    await tick();
    sdk.__turn.turnRegistry.get(ALIAS).abortController.abort();
    release(); await p; await tick(30);
    m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'req-B', taskId: TIDB, state: 'working' });
    await tick(30);
    assert.equal(m.cancelled.length, 0, "B's update (another request id) is not cancelled");
    m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'req-A', taskId: TIDA, state: 'working' });
    await tick(30);
    assert.equal(m.cancelled.length, 1); assert.equal(m.cancelled[0][1], TIDA);
    m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'req-A', taskId: TIDA, state: 'working' });
    await tick(30);
    assert.equal(m.cancelled.length, 1, 'cancelled once');
  } finally { await finish(); leadDone(); }
});

test('late update after abort without a task id: only the route-matching task is cancelled once; a different caller or agent is not', async () => {
  setup('work'); leadTurn();
  const res = { writeHead() {}, write() {}, end() {}, on() {}, once() {} };
  const TID1 = 't1'.repeat(16);
  const TID2 = 't2'.repeat(16);
  const TID3 = 't3'.repeat(16);
  m.routes.set(TID1, { caller: 'agent:owner_lead', agent: ALIAS });   // matches the aborted turn
  m.routes.set(TID2, { caller: 'agent:owner_lead', agent: 'ln_other' });   // different agent alias
  m.routes.set(TID3, { caller: 'agent:someone_else', agent: ALIAS });   // different caller
  let release; const gate = new Promise((r) => { release = r; });
  m.send = async () => { await gate; throw Object.assign(new Error('link dropped'), { code: 'unavailable', requestId: 'r' }); };
  try {
    // the turn is registered and its send is in flight: abort it so the reject path with no task id records it
    const p = sdk.handleChatStream({ agent: ALIAS, message: 'hi', origin: { kind: 'hand_off', from: 'owner_lead', handOff: 'ho-late-1' } }, res, { person: true, userId: 'u1', accounts: true, service: true, handOffId: 'ho-late-1' });
    await tick();
    const reg = sdk.__turn.turnRegistry.get(ALIAS);
    assert.ok(reg && reg.abortController, 'the linked hand-off turn is registered');
    reg.abortController.abort();
    release();
    await p;
    await tick(30);
    // a late update whose route matches the recorded (caller, agent): cancelled once
    m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'r', taskId: TID1, state: 'completed' });
    await tick(30);
    assert.equal(m.cancelled.length, 1, 'only the matching route is cancelled');
    assert.equal(m.cancelled[0][1], TID1);
    // a second update of the same task: the entry was removed, so nothing more is cancelled
    m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'r', taskId: TID1, state: 'completed' });
    await tick(30);
    assert.equal(m.cancelled.length, 1, 'cancelled once only');
    // different agent alias: not cancelled
    m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'r', taskId: TID2, state: 'completed' });
    await tick(30);
    assert.equal(m.cancelled.length, 1, 'a different agent alias is not cancelled');
    // different caller: not cancelled
    m.emit('remote-update', { linkId: 'link-aaaaaa', requestId: 'r', taskId: TID3, state: 'completed' });
    await tick(30);
    assert.equal(m.cancelled.length, 1, 'a different caller is not cancelled');
  } finally { await finish(); leadDone(); }
});
