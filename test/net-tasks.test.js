'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createTasks } = require('../lib/net/tasks');

const NET = { linkId: 'link-1', userId: 'owner', shareId: 'share-1', caller: 'sam', contextId: 'ctx-1', level: 'answer', knowledge: 'persona', connectors: [], model: null, linkName: 'Link One' };

function env(over = {}) {
  const dataDir = over.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'net-tasks-'));
  const s = { clock: 1000000, busy: new Set(), person: new Set(), calls: [], aborts: [], follow: [], turns: [], admit: null, on: true, timers: [], limits: {},
    states: new Map(), noLink: false, unshared: new Set(), route: null, reserves: [], settles: [], budgetRefuse: null };
  const deps = {
    // the spend budget (package C) is injected: every reservation is granted unless a test sets budgetRefuse
    budget: {
      reserve: (a) => { s.reserves.push(a); return s.budgetRefuse ? { ok: false, reason: s.budgetRefuse } : { ok: true, handle: { id: 'h' + s.reserves.length } }; },
      settle: (h, u) => { s.settles.push([h.id, u]); },
      estimate: ({ inputTokens, maxOutputTokens }) => ({ estTokens: inputTokens + maxOutputTokens, estCost: 0, paid: false }),
    },
    modelOf: () => 'provider/model-a',
    isOn: () => s.on,
    isBusy: (a) => s.busy.has(a),
    personWaiting: (a) => s.person.has(a),
    // the link layer (package D) is injected: every link is 'active' and every agent is shared unless a test says otherwise
    getLink: (id) => (s.noLink ? null : { id, state: s.states.has(id) ? s.states.get(id) : 'active' }),
    shareFor: (id, agent) => (s.unshared.has(agent) ? null : { agent }),
    routeOf: () => s.route,
    limitsFor: () => s.limits,
    abortTask: (a, t) => { s.aborts.push([a, t]); return true; },
    deliverFollowUp: (a, t, k, text, ln) => { s.follow.push([a, t, k, text, ln]); return { ok: true }; },
    startNetTurn: (args) => {
      s.calls.push(args);
      const turn = { args, deltas: [] };
      let resolveDone; const done = new Promise((r) => { resolveDone = r; });
      turn.finish = (v) => resolveDone(v || { ok: true, text: 'answer' });
      turn.onDelta = (fn) => { turn.delta = fn; };
      const n = s.turns.length + 1;
      const adm = s.admit ? s.admit(args) : { ok: true, status: 200, turnId: `turn-${n}` };
      s.turns.push(turn);
      return { admitted: Promise.resolve(adm), done, onDelta: turn.onDelta };
    },
  };
  const t = (over.lib ? over.lib.createTasks : createTasks)({
    dataDir, deps, now: () => s.clock,
    setTimer: (fn, ms) => { const h = { fn, ms, dead: false, cancel() { this.dead = true; } }; s.timers.push(h); return h; },
  });
  return { t, s, dataDir, deps };
}
const flush = () => new Promise((r) => setImmediate(r));
// the dispatcher starts a turn without waiting for its admission (one slow turn never holds up other agents): let it settle
const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };
const tickAndSettle = async (t) => { await t.tick(); await settle(); };
const startArgs = (over = {}) => ({ agent: 'agent-a', net: { ...NET }, message: 'hello', ...over });

test('off: start refused, no db file, no timer', async () => {
  const { t, s, dataDir } = env();
  s.on = false;
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'rejected');
  assert.strictEqual(r.reason, 'off');
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'net')), false);
  assert.strictEqual(s.timers.length, 0);
  assert.strictEqual(s.calls.length, 0);
});

test('requiring the module and creating an instance touches no disk', () => {
  const dir = path.join(os.tmpdir(), `net-tasks-lazy-${process.pid}-${Date.now()}`);
  const t = createTasks({ dataDir: dir, deps: {} });
  assert.strictEqual(t.get('tk_x', NET), null);
  assert.strictEqual(fs.existsSync(dir), false);
});

test('free agent: working, then completed with the result; ids are issued here', async () => {
  const { t, s, dataDir } = env();
  const states = [];
  t.on('state', (e) => states.push(e.state));
  const r = await t.start(startArgs({ net: { ...NET, taskId: 'tk_callerchosen' } }));
  assert.match(r.taskId, /^tk_[0-9a-f]{24}$/);
  assert.notStrictEqual(r.taskId, 'tk_callerchosen');
  assert.strictEqual(r.state, 'working');
  assert.strictEqual(s.calls[0].net.taskId, r.taskId);
  assert.strictEqual(s.calls[0].agent, 'agent-a');
  assert.strictEqual(t.get(r.taskId, NET).state, 'working');
  s.turns[0].finish({ ok: true, text: 'the answer', usage: { in: 3 } });
  await flush();
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'completed');
  assert.deepStrictEqual(g.result, { text: 'the answer' });
  assert.deepStrictEqual(g.usage, { in: 3 });
  assert.ok(states.includes('working') && states.includes('completed'));
  const st = fs.statSync(path.join(dataDir, 'net', 'tasks.db'));
  assert.strictEqual(st.mode & 0o777, 0o600);
});

test('events: state, delta (not stored) and result', async () => {
  const { t, s } = env();
  const got = { delta: [], result: [] };
  t.on('delta', (e) => got.delta.push(e));
  t.on('result', (e) => got.result.push(e));
  const r = await t.start(startArgs());
  s.turns[0].delta('par');
  s.turns[0].delta('tial');
  s.turns[0].finish({ ok: true, text: 'done' });
  await flush();
  assert.deepStrictEqual(got.delta, [{ taskId: r.taskId, text: 'par' }, { taskId: r.taskId, text: 'tial' }]);
  assert.strictEqual(got.result.length, 1);
  assert.strictEqual(got.result[0].state, 'completed');
  assert.deepStrictEqual(got.result[0].result, { text: 'done' });
  assert.ok(!JSON.stringify(t.get(r.taskId, NET)).includes('par'));
});

test('busy + reject: rejected (busy)', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'reject' }));
  assert.strictEqual(r.state, 'rejected');
  assert.strictEqual(r.reason, 'busy');
  assert.strictEqual(s.calls.length, 0);
});

test('busy + queue: queued with a position, dispatched when free', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r1 = await t.start(startArgs({ onBusy: 'queue' }));
  const r2 = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(r1.state, 'submitted');
  assert.strictEqual(r1.substate, 'queued');
  assert.strictEqual(r1.queuePos, 1);
  assert.strictEqual(r2.queuePos, 2);
  assert.ok(s.timers.some((h) => h.ms === 2000), 'dispatcher timer armed');
  await t.tick();
  assert.strictEqual(s.calls.length, 0, 'still busy');
  s.busy.delete('agent-a');
  await tickAndSettle(t);
  assert.strictEqual(s.calls.length, 1);
  assert.strictEqual(s.calls[0].net.taskId, r1.taskId, 'oldest first');
  assert.strictEqual(t.get(r1.taskId, NET).state, 'working');
  assert.strictEqual(t.get(r2.taskId, NET).queuePos, 1);
  s.busy.add('agent-a');
  s.turns[0].finish();
  await flush();
  assert.strictEqual(s.calls.length, 1, 'next one waits while the agent is busy');
  s.busy.delete('agent-a');
  await tickAndSettle(t);
  assert.strictEqual(s.calls.length, 2);
  assert.strictEqual(s.calls[1].net.taskId, r2.taskId);
});

test('a person waiting: queued task is not dispatched; a new task also queues', async () => {
  const { t, s } = env();
  s.person.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(r.substate, 'queued');
  await t.tick();
  assert.strictEqual(s.calls.length, 0);
  s.person.clear();
  await tickAndSettle(t);   // the reservation is awaited before the turn starts
  assert.strictEqual(s.calls.length, 1);
});

test('a free agent with an earlier queued task: the new task queues behind it', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  await t.start(startArgs({ onBusy: 'queue' }));
  s.busy.clear();
  const r2 = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(r2.substate, 'queued');
  assert.strictEqual(r2.queuePos, 2);
  assert.strictEqual(s.calls.length, 0);
});

test('queue cap per link: queue_full; limitsFor overrides', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  for (let i = 0; i < 5; i++) assert.strictEqual((await t.start(startArgs({ onBusy: 'queue' }))).substate, 'queued');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(r.state, 'rejected');
  assert.strictEqual(r.reason, 'queue_full');
  const other = await t.start(startArgs({ onBusy: 'queue', net: { ...NET, linkId: 'link-2' } }));
  assert.strictEqual(other.substate, 'queued', 'another link has its own cap');
  s.limits = { queueMax: 1 };
  const r3 = await t.start(startArgs({ onBusy: 'queue', net: { ...NET, linkId: 'link-3' } }));
  assert.strictEqual(r3.substate, 'queued');
  assert.strictEqual((await t.start(startArgs({ onBusy: 'queue', net: { ...NET, linkId: 'link-3' } }))).reason, 'queue_full');
});

test('queued past its deadline: failed queue_expired', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue', queueTtlMs: 5000 }));
  s.clock += 4000; await t.tick();
  assert.strictEqual(t.get(r.taskId, NET).state, 'submitted');
  s.clock += 2000; await t.tick();
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'queue_expired');
});

test('queue ttl is capped at one hour', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue', queueTtlMs: 99 * 3600 * 1000 }));
  s.clock += 61 * 60 * 1000; await t.tick();
  assert.strictEqual(t.get(r.taskId, NET).reason, 'queue_expired');
});

test('working past runTtl: the timer aborts the turn, failed run_timeout', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs({ runTtlMs: 30000 }));
  const timer = s.timers.find((h) => h.ms === 30000 && !h.dead);   // (the admission timer, also 30 s, is cancelled once admitted)
  assert.ok(timer, 'run deadline timer');
  timer.fn();
  assert.deepStrictEqual(s.aborts, [['agent-a', 'turn-1']]);
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'run_timeout');
  s.turns[0].finish({ ok: true, text: 'late' });
  await flush();
  assert.strictEqual(t.get(r.taskId, NET).state, 'failed', 'a late answer does not revive it');
  assert.strictEqual(t.get(r.taskId, NET).result, null);
});

test('restart: working becomes failed callee_restarted, completed stays readable, queued is kept', async () => {
  const a = env();
  const done = await a.t.start(startArgs());
  a.s.turns[0].finish({ ok: true, text: 'kept answer' });
  await flush();
  const working = await a.t.start(startArgs());
  assert.strictEqual(working.state, 'working');
  a.s.busy.add('agent-a');
  const queued = await a.t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(queued.substate, 'queued');
  a.t.close();
  const b = env({ dataDir: a.dataDir });
  b.t.init();
  assert.strictEqual(b.t.get(working.taskId, NET).state, 'failed');
  assert.strictEqual(b.t.get(working.taskId, NET).reason, 'callee_restarted');
  assert.deepStrictEqual(b.t.get(done.taskId, NET).result, { text: 'kept answer' });
  assert.strictEqual(b.t.get(queued.taskId, NET).substate, 'queued');
  assert.ok(b.s.timers.some((h) => h.ms === 2000), 'dispatcher restarted for the queued row');
  b.s.busy.clear();
  await tickAndSettle(b.t);
  assert.strictEqual(b.s.calls.length, 1, 'the kept queued task runs');
  assert.strictEqual(b.t.get(queued.taskId, NET).state, 'working');
});

test('another link or another caller: get null, followUp and cancel error', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  const otherLink = { ...NET, linkId: 'link-2' };
  const otherCaller = { ...NET, caller: 'alex' };
  for (const n of [otherLink, otherCaller]) {
    assert.strictEqual(t.get(r.taskId, n), null);
    assert.ok(t.followUp(r.taskId, 'more', n).error);
    assert.ok(t.cancel(r.taskId, n).error);
  }
  assert.strictEqual(s.follow.length, 0);
  assert.strictEqual(s.aborts.length, 0);
  assert.strictEqual(t.get(r.taskId, NET).state, 'working');
  assert.strictEqual(t.get('tk_nonexistent', NET), null);
});

test('followUp on a working task is delivered with agent, turn, task, text and link name', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  assert.deepStrictEqual(t.followUp(r.taskId, 'and one more thing', NET), { ok: true });
  assert.deepStrictEqual(s.follow, [['agent-a', 'turn-1', r.taskId, 'and one more thing', 'Link One']]);
});

test('followUp on a queued task: not_running, nothing delivered or held', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(t.followUp(r.taskId, 'x', NET).error, 'not_running');
  assert.strictEqual(s.follow.length, 0);
});

test('cancel a queued task: canceled and never dispatched', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(t.cancel(r.taskId, NET).state, 'canceled');
  s.busy.clear();
  await t.tick();
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual(t.get(r.taskId, NET).state, 'canceled');
  assert.strictEqual(t.cancel(r.taskId, NET).error, 'finished');
});

test('cancel a working task: abortTask(agent, turn_id) and canceled; the turn end does not overwrite', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  assert.strictEqual(t.cancel(r.taskId, NET).state, 'canceled');
  assert.deepStrictEqual(s.aborts, [['agent-a', 'turn-1']]);
  s.turns[0].finish({ ok: false, text: '' });
  await flush();
  assert.strictEqual(t.get(r.taskId, NET).state, 'canceled');
});

test('admitted refusal (busy race): back to queued; with reject it is rejected', async () => {
  const { t, s } = env();
  s.admit = () => ({ ok: false, status: 409 });
  const q = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(q.state, 'submitted');
  assert.strictEqual(q.substate, 'queued');
  assert.strictEqual(q.queuePos, 1);
  const rj = await t.start(startArgs({ onBusy: 'reject', agent: 'agent-b' }));
  assert.strictEqual(rj.state, 'rejected');
  assert.strictEqual(rj.reason, 'busy');
  s.admit = null;
  await tickAndSettle(t);
  assert.strictEqual(t.get(q.taskId, NET).state, 'working');
});

test('another refusal status fails the task', async () => {
  const { t, s } = env();
  s.admit = () => ({ ok: false, status: 403 });
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'refused_403');
});

test('link paused at dispatch: failed link_not_active', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  s.busy.clear();
  s.states.set('link-1', 'paused');
  await t.tick();
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'link_not_active');
  assert.strictEqual(s.calls.length, 0);
});

test('share removed at dispatch: failed not_shared', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  s.busy.clear();
  s.unshared.add('agent-a');
  await t.tick();
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'not_shared');
  assert.strictEqual(s.calls.length, 0);
});

test('start: a link that is not active is rejected link_not_active, no db file', async () => {
  for (const state of ['paused', 'needs-confirm', 'flagged', 'pairing', 'removed', 'ended-by-peer', 'something-new', undefined]) {
    const { t, s, dataDir } = env();
    s.states.set('link-1', state);
    const r = await t.start(startArgs());
    assert.strictEqual(r.state, 'rejected', String(state));
    assert.strictEqual(r.reason, 'link_not_active', String(state));
    assert.strictEqual(s.calls.length, 0);
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'tasks.db')), false, `no db for ${state}`);
  }
});

test('start: no such link is rejected link_not_active, no db file', async () => {
  const { t, s, dataDir } = env();
  s.noLink = true;
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'rejected');
  assert.strictEqual(r.reason, 'link_not_active');
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'tasks.db')), false);
  assert.strictEqual(s.calls.length, 0);
});

test('start: an agent the link has no share for is rejected not_shared, no db file', async () => {
  const { t, s, dataDir } = env();
  s.unshared.add('agent-a');
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'rejected');
  assert.strictEqual(r.reason, 'not_shared');
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'tasks.db')), false);
  assert.strictEqual(s.calls.length, 0);
  const ok = await t.start(startArgs({ agent: 'agent-b' }));
  assert.strictEqual(ok.state, 'working', 'another agent of the same link is still shared');
});

// A copy of lib/ without the link layer's shares.js (package D): what a tree without D does. Never the real data folder.
let NOLAYER = null;
function tasksWithoutLinkLayer() {
  if (NOLAYER) return NOLAYER;
  const { makeIsolatedInstall } = require('./helpers/isolated-install');
  const iso = makeIsolatedInstall('net-tasks-nolayer-iso-');
  try { fs.unlinkSync(path.join(iso.lib, 'net', 'shares.js')); } catch { /* none */ }
  NOLAYER = require(path.join(iso.lib, 'net', 'tasks.js'));
  return NOLAYER;
}

test('start: with no link layer at all (no deps, no shares module) nothing is shared', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-tasks-nolayer-'));
  const calls = [];
  const t = tasksWithoutLinkLayer().createTasks({ dataDir, deps: { isOn: () => true, isBusy: () => false, startNetTurn: (a) => { calls.push(a); } } });
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'rejected');
  assert.ok(['link_not_active', 'not_shared'].includes(r.reason));
  assert.strictEqual(calls.length, 0);
});

test('routeOf codex without net.model: rejected unsupported_route; with net.model: accepted', async () => {
  const { t, s, dataDir } = env();
  s.route = 'codex';
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'rejected');
  assert.strictEqual(r.reason, 'unsupported_route');
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'tasks.db')), false);
  const r2 = await t.start(startArgs({ net: { ...NET, model: 'gateway/some-model' } }));
  assert.strictEqual(r2.state, 'working');
  assert.strictEqual(s.calls.length, 1);
  s.route = 'claude';
  const r3 = await t.start(startArgs({ agent: 'agent-b' }));
  assert.strictEqual(r3.state, 'working');
});

test('routeOf throwing (sync or async): rejected unavailable', async () => {
  const { t, s, deps } = env();
  deps.routeOf = () => { throw new Error('boom'); };
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'rejected');
  assert.strictEqual(r.reason, 'unavailable');
  deps.routeOf = async () => { throw new Error('later'); };
  const r2 = await t.start(startArgs());
  assert.strictEqual(r2.state, 'rejected');
  assert.strictEqual(r2.reason, 'unavailable');
  assert.strictEqual(s.calls.length, 0);
});

test('followUp when the link was paused meanwhile: link_not_active, nothing delivered', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  s.states.set('link-1', 'paused');
  assert.deepStrictEqual(t.followUp(r.taskId, 'more', NET), { error: 'link_not_active' });
  s.states.set('link-1', 'active');
  s.unshared.add('agent-a');
  assert.deepStrictEqual(t.followUp(r.taskId, 'more', NET), { error: 'not_shared' });
  assert.strictEqual(s.follow.length, 0);
  s.unshared.clear();
  assert.deepStrictEqual(t.followUp(r.taskId, 'more', NET), { ok: true });
});

test('stopLink: a queued task is canceled link_stopped and never dispatched', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(t.stopLink('link-1'), 1);
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'canceled');
  assert.strictEqual(g.reason, 'link_stopped');
  s.busy.clear();
  await t.tick();
  await flush();
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual(s.aborts.length, 0, 'nothing was running, nothing to abort');
});

test('stopLink: a working task fails link_stopped and abortTask(agent, turnId) is called; the late answer is dropped', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  assert.strictEqual(t.stopLink('link-1'), 1);
  assert.deepStrictEqual(s.aborts, [['agent-a', 'turn-1']]);
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'link_stopped');
  s.turns[0].finish({ ok: true, text: 'late' });
  await flush();
  assert.strictEqual(t.get(r.taskId, NET).state, 'failed');
  assert.strictEqual(t.get(r.taskId, NET).result, null);
  assert.strictEqual(t.stopLink('link-1'), 0, 'finished tasks are not touched again');
});

test('stopLink(linkId) touches only that link; stopLink("*") stops every link', async () => {
  const { t, s } = env();
  const L2 = { ...NET, linkId: 'link-2' };
  const L3 = { ...NET, linkId: 'link-3' };
  const a = await t.start(startArgs());                                   // link-1, working on agent-a
  const b = await t.start(startArgs({ agent: 'agent-b', net: L2 }));      // link-2, working on agent-b
  s.busy.add('agent-c');
  const c = await t.start(startArgs({ agent: 'agent-c', net: L3, onBusy: 'queue' }));   // link-3, queued
  assert.strictEqual(c.substate, 'queued');
  assert.strictEqual(t.stopLink('link-1'), 1);
  assert.strictEqual(t.get(a.taskId, NET).reason, 'link_stopped');
  assert.strictEqual(t.get(b.taskId, L2).state, 'working');
  assert.strictEqual(t.get(c.taskId, L3).state, 'submitted');
  assert.strictEqual(t.stopLink('*'), 2);
  assert.strictEqual(t.get(b.taskId, L2).state, 'failed');
  assert.strictEqual(t.get(b.taskId, L2).reason, 'link_stopped');
  assert.strictEqual(t.get(c.taskId, L3).state, 'canceled');
  assert.deepStrictEqual(s.aborts, [['agent-a', 'turn-1'], ['agent-b', 'turn-2']]);
});

test('stopLink with nothing on disk: 0, and no db file is created', () => {
  const { t, dataDir } = env();
  assert.strictEqual(t.stopLink('*'), 0);
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'tasks.db')), false);
});

function readAudit(dataDir, linkId) {
  const f = path.join(dataDir, 'net', 'links', linkId, 'audit.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

test('audit log: submitted, working and completed lines under net/links/<id>/audit.jsonl; sizes, never text', async () => {
  const { t, s, dataDir } = env();
  const MSG = 'MARKER_MESSAGE_7f3a9c unique words of the question';
  const RES = 'MARKER_RESULT_51be02 unique words of the answer';
  const r = await t.start(startArgs({ message: MSG }));
  s.turns[0].finish({ ok: true, text: RES, usage: { in: 3, out: 4 } });
  await flush();
  const lines = readAudit(dataDir, 'link-1');
  const states = lines.map((l) => l.state);
  assert.ok(states.includes('submitted'), 'submitted line');
  assert.ok(states.includes('working'), 'working line');
  assert.ok(states.includes('completed'), 'completed line');
  for (const l of lines) {
    assert.strictEqual(l.taskId, r.taskId);
    assert.strictEqual(l.caller, 'sam');
    assert.strictEqual(l.agent, 'agent-a');
    assert.ok(typeof l.at === 'string' && l.state);
  }
  const first = lines.find((l) => l.state === 'submitted');
  assert.strictEqual(first.sizes.message, MSG.length);
  const last = lines.find((l) => l.state === 'completed');
  assert.strictEqual(last.sizes.result, RES.length);
  assert.deepStrictEqual(last.usage, { in: 3, out: 4 });
  const raw = fs.readFileSync(path.join(dataDir, 'net', 'links', 'link-1', 'audit.jsonl'), 'utf8');
  assert.ok(!raw.includes('MARKER_MESSAGE_7f3a9c') && !raw.includes('MARKER_RESULT_51be02'), 'no message or result text in the audit log');
  assert.ok(!raw.includes('unique words'));
  assert.strictEqual(fs.statSync(path.join(dataDir, 'net', 'links', 'link-1', 'audit.jsonl')).mode & 0o777, 0o600);
});

test('audit log: a cancel, a queue and a failure also leave lines, still without text', async () => {
  const { t, s, dataDir } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue', message: 'MARKER_Q_aa11' }));
  t.cancel(r.taskId, NET);
  const lines = readAudit(dataDir, 'link-1').filter((l) => l.taskId === r.taskId);
  assert.deepStrictEqual(lines.map((l) => l.state), ['submitted', 'canceled']);
  assert.strictEqual(lines[0].substate, 'queued');
  assert.strictEqual(lines[1].reason, 'canceled');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'net', 'links', 'link-1', 'audit.jsonl'), 'utf8').includes('MARKER_Q_aa11'));
});

test('audit log: a link id that is not a safe folder name writes no audit file anywhere', async () => {
  for (const bad of ['../x', '..', 'a/b', 'a b', '', 'a\\b', 'a.b', '%2e%2e']) {
    const { t, s, dataDir } = env();
    const r = await t.start(startArgs({ net: { ...NET, linkId: bad } }));
    if (r.taskId) { s.turns[0] && s.turns[0].finish(); await flush(); }
    assert.deepStrictEqual(walk(dataDir).filter((p) => /audit/.test(p)), [], `no audit file for ${JSON.stringify(bad)}`);
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'x')), false);
    assert.strictEqual(fs.existsSync(path.join(path.dirname(dataDir), 'x')), false);
  }
});

test('limits: queueMax defaults to 5 when limitsFor returns {} and when there is no limitsFor at all', async () => {
  for (const mode of ['empty', 'none']) {
    // 'none': no limitsFor and no link layer module either (an isolated copy without shares.js, never the real data folder)
    const { t, s, deps } = env(mode === 'none' ? { lib: tasksWithoutLinkLayer() } : {});
    if (mode === 'none') delete deps.limitsFor;
    s.busy.add('agent-a');
    for (let i = 0; i < 5; i++) assert.strictEqual((await t.start(startArgs({ onBusy: 'queue' }))).substate, 'queued', `${mode} ${i}`);
    const r = await t.start(startArgs({ onBusy: 'queue' }));
    assert.strictEqual(r.reason, 'queue_full', mode);
  }
});

test('limits: queueMax 0 or a junk value: 0 means no queue, junk falls back to 5', async () => {
  const a = env();
  a.s.busy.add('agent-a'); a.s.limits = { queueMax: 0 };
  assert.strictEqual((await a.t.start(startArgs({ onBusy: 'queue' }))).reason, 'queue_full');
  const b = env();
  b.s.busy.add('agent-a'); b.s.limits = { queueMax: 'many' };
  for (let i = 0; i < 5; i++) assert.strictEqual((await b.t.start(startArgs({ onBusy: 'queue' }))).substate, 'queued');
  assert.strictEqual((await b.t.start(startArgs({ onBusy: 'queue' }))).reason, 'queue_full');
});

test('a second start in the same instant sees the agent as taken', async () => {
  const { t, s } = env();
  const [a, b] = await Promise.all([t.start(startArgs()), t.start(startArgs({ onBusy: 'reject' }))]);
  assert.strictEqual(a.state, 'working');
  assert.strictEqual(b.state, 'rejected');
  assert.strictEqual(s.calls.length, 1);
});

test('a failed turn is stored as failed', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  s.turns[0].finish({ ok: false, text: 'oops' });
  await flush();
  assert.strictEqual(t.get(r.taskId, NET).state, 'failed');
});

// ════════ review round 1 fixes ════════════════════════════════════════════════════════════════════════════════════════
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const liveTimer = (s, ms) => s.timers.find((h) => h.ms === ms && !h.dead);

test('r1 admitted ok without a turn id: failed not_a_net_turn, never working', async () => {
  const { t, s } = env();
  s.admit = () => ({ ok: true, status: 200 });
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'not_a_net_turn');
  assert.strictEqual(t.get(r.taskId, NET).state, 'failed');
  assert.strictEqual(liveTimer(s, 15 * 60 * 1000), undefined, 'no run deadline timer for it');
  s.admit = () => ({ ok: true, status: 200, turnId: null });
  const r2 = await t.start(startArgs({ agent: 'agent-b' }));
  assert.strictEqual(r2.reason, 'not_a_net_turn');
  assert.strictEqual(t.followUp(r.taskId, 'x', NET).error, 'finished');
});

test('r1 admitted error not_a_net_turn / unavailable: failed with that reason', async () => {
  const { t, s } = env();
  s.admit = () => ({ ok: false, status: 500, error: 'not_a_net_turn' });
  assert.strictEqual((await t.start(startArgs())).reason, 'not_a_net_turn');
  s.admit = () => ({ ok: false, status: 503, error: 'unavailable' });
  const r = await t.start(startArgs({ agent: 'agent-b' }));
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'unavailable');
  assert.strictEqual(t.get(r.taskId, NET).reason, 'unavailable');
});

test('r1 admission is bounded: never admitted -> failed admission_timeout after ADMIT_MS; a late turn is aborted', async () => {
  const { t, s } = env();
  const late = deferred();
  s.admit = () => late.promise;
  const p = t.start(startArgs());
  await settle();
  const timer = liveTimer(s, 30000);
  assert.ok(timer, 'the 30 s admission timer is armed');
  timer.fn();
  const r = await p;
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'admission_timeout');
  assert.strictEqual(t.get(r.taskId, NET).reason, 'admission_timeout');
  assert.deepStrictEqual(s.aborts, [], 'nothing to abort yet');
  late.resolve({ ok: true, status: 200, turnId: 'late-turn-9' });
  await settle();
  assert.deepStrictEqual(s.aborts, [['agent-a', 'late-turn-9']], 'the turn admitted after the timeout is stopped');
  assert.strictEqual(t.get(r.taskId, NET).state, 'failed', 'and the task stays failed');
  // a late refusal aborts nothing
  const { t: t2, s: s2 } = env();
  const late2 = deferred();
  s2.admit = () => late2.promise;
  const p2 = t2.start(startArgs());
  await settle(); liveTimer(s2, 30000).fn(); await p2;
  late2.resolve({ ok: false, status: 409 });
  await settle();
  assert.deepStrictEqual(s2.aborts, []);
});

test('r1 an admission that never resolves does not block the dispatcher: another agent dispatches and a past-deadline task expires', async () => {
  const { t, s } = env();
  const stuck = deferred();
  s.admit = (args) => (args.agent === 'agent-a' ? stuck.promise : { ok: true, status: 200, turnId: `turn-${args.agent}` });
  const pa = t.start(startArgs({ agent: 'agent-a' }));   // stuck in admission
  await settle();
  s.busy.add('agent-b'); s.busy.add('agent-c');
  const b = await t.start(startArgs({ agent: 'agent-b', onBusy: 'queue' }));
  const c = await t.start(startArgs({ agent: 'agent-c', onBusy: 'queue', queueTtlMs: 5000 }));
  assert.strictEqual(b.substate, 'queued');
  assert.strictEqual(c.substate, 'queued');
  s.clock += 6000;
  s.busy.delete('agent-b');
  await Promise.race([t.tick(), new Promise((_, rej) => setTimeout(() => rej(new Error('tick blocked by a pending admission')), 1000))]);
  await settle();
  assert.strictEqual(t.get(b.taskId, NET).state, 'working', "another agent's queued task dispatched");
  assert.strictEqual(t.get(c.taskId, NET).reason, 'queue_expired', 'the past-deadline task expired on this tick');
  // tidy: let the stuck one time out
  liveTimer(s, 30000).fn();
  assert.strictEqual((await pa).reason, 'admission_timeout');
});

test('r1 requeue after a busy race keeps the deadline fixed at submission: no fresh TTL', async () => {
  const { t, s } = env();
  s.admit = () => ({ ok: false, status: 409 });
  const q = await t.start(startArgs({ onBusy: 'queue', queueTtlMs: 5000 }));
  assert.strictEqual(q.substate, 'queued');
  s.clock += 4000;
  await tickAndSettle(t);                        // dispatched again, loses the race again, requeued
  assert.strictEqual(s.calls.length, 2);
  assert.strictEqual(t.get(q.taskId, NET).substate, 'queued');
  s.clock += 2000;                               // 6 s after submission: past the ORIGINAL 5 s, inside a fresh 5 s
  await tickAndSettle(t);
  const g = t.get(q.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'queue_expired');
  assert.strictEqual(s.calls.length, 2, 'not started a third time');
});

test('r1 a busy race that ends after the original deadline: failed queue_expired at once, not requeued', async () => {
  const { t, s } = env();
  s.admit = () => { s.clock += 6000; return { ok: false, status: 409 }; };
  const r = await t.start(startArgs({ onBusy: 'queue', queueTtlMs: 5000 }));
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'queue_expired');
});

test('r1 requeue respects the caps: queueMax 0 -> failed queue_full', async () => {
  const { t, s } = env();
  s.limits = { queueMax: 0 };
  s.admit = () => ({ ok: false, status: 409 });
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'queue_full');
  // the per-link cap: fill the queue behind a busy agent, then lose a race on a free one
  const e = env();
  e.s.busy.add('agent-b');
  for (let i = 0; i < 5; i++) await e.t.start(startArgs({ agent: 'agent-b', onBusy: 'queue' }));
  e.s.admit = () => ({ ok: false, status: 409 });
  const x = await e.t.start(startArgs({ agent: 'agent-a', onBusy: 'queue' }));
  assert.strictEqual(x.reason, 'queue_full');
});

test('r1 a link id or caller label over 80 characters or with control characters is bad_request, never cut', async () => {
  const bad = [
    { linkId: 'l'.repeat(81) }, { caller: 'c'.repeat(81) }, { caller: 'sam\nalex' }, { caller: 'sam\u0000' }, { linkId: 'link\u001f1' },
    { caller: 'sam\u007f' }, { caller: '' }, { linkId: '' }, { caller: 42 },
  ];
  for (const over of bad) {
    const { t, s, dataDir } = env();
    const r = await t.start(startArgs({ net: { ...NET, ...over } }));
    assert.strictEqual(r.state, 'rejected', JSON.stringify(over));
    assert.strictEqual(r.reason, 'bad_request', JSON.stringify(over));
    assert.strictEqual(s.calls.length, 0);
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'tasks.db')), false);
  }
  // exactly 80 is fine, and kept whole
  const { t, s } = env();
  const L80 = 'l'.repeat(80); const C80 = 'c'.repeat(80);
  const r = await t.start(startArgs({ net: { ...NET, linkId: L80, caller: C80 } }));
  assert.strictEqual(r.state, 'working');
  assert.strictEqual(s.calls[0].net.linkId, L80);
  assert.strictEqual(s.calls[0].net.caller, C80);
});

test('r1 a caller whose label is the 80-character prefix of another cannot read, follow up or cancel that task', async () => {
  const { t, s } = env();
  const P = 'p'.repeat(80);
  const owner = { ...NET, caller: P };
  const r = await t.start(startArgs({ net: owner }));
  assert.strictEqual(r.state, 'working');
  const longer = { ...NET, caller: P + 'xyz' };
  assert.strictEqual(t.get(r.taskId, longer), null);
  assert.ok(t.followUp(r.taskId, 'more', longer).error);
  assert.ok(t.cancel(r.taskId, longer).error);
  // and the long label cannot even start a task of its own that would be cut to the prefix
  assert.strictEqual((await t.start(startArgs({ agent: 'agent-b', net: longer }))).reason, 'bad_request');
  // the same for a link id
  const ownerL = { ...NET, linkId: 'k'.repeat(80) };
  const r2 = await t.start(startArgs({ agent: 'agent-b', net: ownerL }));
  assert.strictEqual(r2.state, 'working');
  assert.strictEqual(t.get(r2.taskId, { ...ownerL, linkId: 'k'.repeat(90) }), null);
  assert.deepStrictEqual(s.follow, []);
  assert.deepStrictEqual(s.aborts, []);
  assert.strictEqual(t.get(r.taskId, owner).state, 'working');
  assert.strictEqual(t.cancel(r.taskId, owner).state, 'canceled');
});

test('r1 attachments: any non-empty attachments are rejected attachments_unsupported; [] and undefined are accepted', async () => {
  for (const att of [[{ name: 'a.txt', data: 'x' }], ['x'], [null], 'file', {}, { length: 1 }, 5, null]) {
    const { t, s, dataDir } = env();
    const r = await t.start(startArgs({ attachments: att }));
    assert.strictEqual(r.state, 'rejected', JSON.stringify(att));
    assert.strictEqual(r.reason, 'attachments_unsupported', JSON.stringify(att));
    assert.strictEqual(s.calls.length, 0);
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'tasks.db')), false);
  }
  const { t } = env();
  assert.strictEqual((await t.start(startArgs({ attachments: [] }))).state, 'working');
  assert.strictEqual((await t.start(startArgs({ agent: 'agent-b', attachments: undefined }))).state, 'working');
});

test('r1 a message over 64 KiB is rejected too_large; exactly 64 KiB is accepted', async () => {
  const { t, s, dataDir } = env();
  const r = await t.start(startArgs({ message: 'm'.repeat(64 * 1024 + 1) }));
  assert.strictEqual(r.state, 'rejected');
  assert.strictEqual(r.reason, 'too_large');
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual(fs.existsSync(path.join(dataDir, 'net', 'tasks.db')), false);
  const ok = await t.start(startArgs({ message: 'm'.repeat(64 * 1024) }));
  assert.strictEqual(ok.state, 'working');
  assert.strictEqual(s.calls[0].message.length, 64 * 1024);
});

test('r1 delta gating: a late delta after cancel, run timeout or stopLink is not emitted', async () => {
  const { t, s } = env();
  const got = [];
  t.on('delta', (e) => got.push(e));
  const a = await t.start(startArgs({ agent: 'agent-a', runTtlMs: 30000 }));
  s.turns[0].delta('live');
  assert.deepStrictEqual(got.map((e) => e.text), ['live'], 'control: a delta while working is emitted');
  t.cancel(a.taskId, NET);
  s.turns[0].delta('after-cancel');
  const b = await t.start(startArgs({ agent: 'agent-b', runTtlMs: 30000 }));
  liveTimer(s, 30000).fn();
  s.turns[1].delta('after-timeout');
  const c = await t.start(startArgs({ agent: 'agent-c' }));
  t.stopLink('link-1');
  s.turns[2].delta('after-stop');
  await flush();
  assert.deepStrictEqual(got.map((e) => e.text), ['live']);
  assert.strictEqual(t.get(a.taskId, NET).state, 'canceled');
  assert.strictEqual(t.get(b.taskId, NET).reason, 'run_timeout');
  assert.strictEqual(t.get(c.taskId, NET).reason, 'link_stopped');
});

test('r1 delta gating: a delta while the task\'s turn id is another turn is not emitted', async () => {
  const { t, s, dataDir } = env();
  const got = [];
  t.on('delta', (e) => got.push(e));
  const r = await t.start(startArgs());
  const Database = require('better-sqlite3');
  const db = new Database(path.join(dataDir, 'net', 'tasks.db'));
  try { db.prepare('UPDATE tasks SET turn_id = ? WHERE task_id = ?').run('some-other-turn', r.taskId); } finally { db.close(); }
  s.turns[0].delta('from the wrong turn');
  assert.deepStrictEqual(got, []);
});

test('r1 live checks: a working task whose link is no longer active fails link_not_active on the tick, and its turn is aborted', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  assert.strictEqual(t.get(r.taskId, NET).state, 'working');
  await t.tick();
  assert.strictEqual(t.get(r.taskId, NET).state, 'working', 'control: nothing changed, nothing happens');
  s.states.set('link-1', 'paused');
  await t.tick();
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'link_not_active');
  assert.deepStrictEqual(s.aborts, [['agent-a', 'turn-1']]);
  s.turns[0].finish({ ok: true, text: 'late' });
  await flush();
  assert.strictEqual(t.get(r.taskId, NET).state, 'failed');
});

test('r1 live checks: a working task whose share was removed fails not_shared on the tick and is aborted; another agent keeps working', async () => {
  const { t, s } = env();
  const a = await t.start(startArgs({ agent: 'agent-a' }));
  const b = await t.start(startArgs({ agent: 'agent-b' }));
  s.unshared.add('agent-a');
  await t.tick();
  assert.strictEqual(t.get(a.taskId, NET).reason, 'not_shared');
  assert.strictEqual(t.get(b.taskId, NET).state, 'working');
  assert.deepStrictEqual(s.aborts, [['agent-a', 'turn-1']]);
});

test('r1 live checks: with the network switched off a working task fails off on the tick and is aborted', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  s.on = false;
  await t.tick();
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'off');
  assert.deepStrictEqual(s.aborts, [['agent-a', 'turn-1']]);
});

// TODO (product): runNow() (lib/net/tasks.js) sets a task 'working' without calling ensureTicker(), so with no queued task nothing arms the
// 2 s tick and the live checks above never run for a task that started on a free agent (fixed: runNow arms the ticker).
test('r1 the live checks run by themselves: a working task alone arms the dispatcher tick', async () => {
  const { t, s } = env();
  await t.start(startArgs());
  assert.ok(liveTimer(s, 2000), 'a 2 s tick is armed while a task is working, so a paused link is noticed without any queued work');
});

test('r1 get() after the link is paused or the share removed: state and reason, result and usage null; the result event carries null', async () => {
  for (const how of ['paused', 'unshared']) {
    const { t, s } = env();
    const events = [];
    t.on('result', (e) => events.push(e));
    const r = await t.start(startArgs());
    s.turns[0].finish({ ok: true, text: 'SECRET ANSWER', usage: { in: 1 } });
    await flush();
    let g = t.get(r.taskId, NET);
    assert.deepStrictEqual(g.result, { text: 'SECRET ANSWER' }, 'control: readable while allowed');
    assert.deepStrictEqual(g.usage, { in: 1 });
    assert.deepStrictEqual(events[0].result, { text: 'SECRET ANSWER' });
    if (how === 'paused') s.states.set('link-1', 'paused'); else s.unshared.add('agent-a');
    g = t.get(r.taskId, NET);
    assert.strictEqual(g.state, 'completed', how);
    assert.strictEqual(g.result, null, how);
    assert.strictEqual(g.usage, null, how);
    assert.ok(!JSON.stringify(g).includes('SECRET'), how);
  }
  // the 'result' event of a task that finishes while the link is paused
  const { t, s } = env();
  const events = [];
  t.on('result', (e) => events.push(e));
  const r = await t.start(startArgs());
  s.states.set('link-1', 'paused');
  s.turns[0].finish({ ok: true, text: 'WORDS FOR A PAUSED LINK' });
  await flush();
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].taskId, r.taskId);
  assert.strictEqual(events[0].state, 'completed');
  assert.strictEqual(events[0].result, null);
});

test('r1 confirmation: a cancel during admission stands; the admission timeout never overwrites it, and a late turn is still stopped', async () => {
  const { t, s } = env();
  let release;
  s.admit = () => new Promise((r) => { release = r; });   // the turn is not admitted until the test says so
  const results = [];
  let taskId = null;
  t.on('state', (e) => { if (!taskId) taskId = e.taskId; });
  t.on('result', (e) => results.push(e));
  const p = t.start(startArgs());
  await settle();
  assert.ok(taskId, 'the task was created');
  assert.deepStrictEqual(t.cancel(taskId, NET), { ok: true, state: 'canceled' });
  const timer = s.timers.find((h) => h.ms === 30000 && !h.dead);
  assert.ok(timer, 'the admission timer is armed');
  timer.fn();                                              // the admission time runs out after the cancel
  await p;
  const row = t.get(taskId, NET);
  assert.strictEqual(row.state, 'canceled');
  assert.strictEqual(row.reason, 'canceled');
  assert.strictEqual(results.length, 1, 'exactly one terminal result');
  release({ ok: true, status: 200, turnId: 'turn-late' });  // a turn admitted afterwards is stopped at once
  await settle();
  assert.ok(s.aborts.some(([a, tid]) => a === 'agent-a' && tid === 'turn-late'));
  assert.strictEqual(t.get(taskId, NET).state, 'canceled');
});

// ════════ spend budget (package C): reserve before the turn, settle exactly once ═══════════════════════════════════════════
const BUDGET_FILE = path.join(__dirname, '..', 'lib', 'net', 'budget.js');

test('budget: no budget at all -> failed unavailable, startNetTurn never called', { skip: fs.existsSync(BUDGET_FILE) ? 'lib/net/budget.js exists in this tree: a missing budget cannot be shown here' : false }, async () => {
  const { t, s, deps } = env();
  delete deps.budget;
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'unavailable');
  assert.strictEqual(t.get(r.taskId, NET).reason, 'unavailable');
  assert.strictEqual(s.calls.length, 0);
  assert.deepStrictEqual(s.reserves, []);
});

test('budget: a budget without a reserve function is as good as none (fail closed)', async () => {
  const { t, s, deps } = env();
  deps.budget = { settle() {} };
  if (fs.existsSync(BUDGET_FILE)) return;   // the real module would answer instead
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'unavailable');
  assert.strictEqual(s.calls.length, 0);
});

test('budget: a refusal fails the task budget_<reason>; startNetTurn never called; nothing to settle', async () => {
  const { t, s } = env();
  s.budgetRefuse = 'rate';
  const r = await t.start(startArgs());
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'budget_rate');
  assert.strictEqual(t.get(r.taskId, NET).reason, 'budget_rate');
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual(s.reserves.length, 1);
  assert.deepStrictEqual(s.settles, [], 'a refused reservation holds nothing');
  // the agent is free again afterwards
  s.budgetRefuse = null;
  assert.strictEqual((await t.start(startArgs())).state, 'working');
});

test('budget: a refusal of a queued task fails it when it is dispatched', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  s.busy.clear(); s.budgetRefuse = 'daily_cap';
  await tickAndSettle(t);
  const g = t.get(r.taskId, NET);
  assert.strictEqual(g.state, 'failed');
  assert.strictEqual(g.reason, 'budget_daily_cap');
  assert.strictEqual(s.calls.length, 0);
});

test('budget: reserve is called BEFORE startNetTurn with link, agent and model; net.model wins over modelOf; the estimate covers message and context', async () => {
  const { t, s, deps } = env();
  const seenAtStart = [];
  const orig = deps.startNetTurn;
  deps.startNetTurn = (args) => { seenAtStart.push(s.reserves.length); return orig(args); };
  const msg = 'm'.repeat(300);
  const r = await t.start(startArgs({ message: msg }));
  assert.strictEqual(r.state, 'working');
  assert.deepStrictEqual(seenAtStart, [1], 'one reservation existed when the turn was started');
  assert.strictEqual(s.reserves.length, 1);
  const a = s.reserves[0];
  assert.strictEqual(a.linkId, 'link-1');
  assert.strictEqual(a.agent, 'agent-a');
  assert.strictEqual(a.model, 'provider/model-a', 'modelOf(agent) when the share names no model');
  assert.ok(a.estTokens >= Math.ceil(msg.length / 3) + 46000, `estTokens ${a.estTokens}`);
  const r2 = await t.start(startArgs({ agent: 'agent-b', net: { ...NET, model: 'gateway/chosen' } }));
  assert.strictEqual(r2.state, 'working');
  assert.strictEqual(s.reserves[1].model, 'gateway/chosen', 'net.model wins over modelOf');
  assert.strictEqual(s.reserves[1].agent, 'agent-b');
});

test('budget: settle once with the usage recorded on completion', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  assert.deepStrictEqual(s.settles, [], 'held while the turn runs');
  s.turns[0].finish({ ok: true, text: 'done', usage: { inputTokens: 5, outputTokens: 7 } });
  await settle();
  assert.strictEqual(t.get(r.taskId, NET).state, 'completed');
  assert.deepStrictEqual(s.settles, [['h1', { inputTokens: 5, outputTokens: 7 }]]);
  await t.tick(); await settle();
  assert.strictEqual(s.settles.length, 1, 'never settled twice');
});

test('budget: a failed turn is settled once too (with its usage when it has one)', async () => {
  const { t, s } = env();
  await t.start(startArgs());
  s.turns[0].finish({ ok: false, text: '', usage: { inputTokens: 2, outputTokens: 0 } });
  await settle();
  assert.deepStrictEqual(s.settles, [['h1', { inputTokens: 2, outputTokens: 0 }]]);
});

test('budget: cancel of a working task settles once; the turn end afterwards does not settle again', async () => {
  const { t, s } = env();
  const r = await t.start(startArgs());
  t.cancel(r.taskId, NET);
  assert.strictEqual(s.settles.length, 1);
  assert.strictEqual(s.settles[0][0], 'h1');
  s.turns[0].finish({ ok: true, text: 'late', usage: { inputTokens: 9, outputTokens: 9 } });
  await settle();
  assert.strictEqual(s.settles.length, 1);
});

test('budget: cancel of a queued task (no reservation yet) settles nothing', async () => {
  const { t, s } = env();
  s.busy.add('agent-a');
  const r = await t.start(startArgs({ onBusy: 'queue' }));
  t.cancel(r.taskId, NET);
  assert.deepStrictEqual(s.reserves, []);
  assert.deepStrictEqual(s.settles, []);
});

test('budget: a cancel while the reservation is being made: the reservation is released, the turn is never started', async () => {
  const { t, s, deps } = env();
  const gate = deferred();
  deps.modelOf = () => gate.promise;   // the model lookup is awaited before reserve
  let taskId = null;
  t.on('state', (e) => { if (!taskId) taskId = e.taskId; });
  const p = t.start(startArgs());
  await settle();
  assert.ok(taskId);
  assert.deepStrictEqual(t.cancel(taskId, NET), { ok: true, state: 'canceled' });
  gate.resolve('provider/model-a');
  await p; await settle();
  assert.strictEqual(s.reserves.length, 1);
  assert.strictEqual(s.settles.length, 1, 'released exactly once');
  assert.deepStrictEqual(s.settles[0][1], { inputTokens: 0, outputTokens: 0, costUsd: 0 }, 'nothing was used');
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual(t.get(taskId, NET).state, 'canceled');
});

test('budget: run timeout settles once', async () => {
  const { t, s } = env();
  await t.start(startArgs({ runTtlMs: 30000 }));
  liveTimer(s, 30000).fn();
  assert.strictEqual(s.settles.length, 1);
  s.turns[0].finish({ ok: true, text: 'late', usage: { inputTokens: 1, outputTokens: 1 } });
  await settle();
  assert.strictEqual(s.settles.length, 1);
});

test('budget: stopLink settles once per task (working and queued); link_removed is the removal reason', async () => {
  const { t, s } = env();
  const a = await t.start(startArgs());                                   // working, reserved
  s.busy.add('agent-b');
  const b = await t.start(startArgs({ agent: 'agent-b', onBusy: 'queue' })); // queued, no reservation
  assert.strictEqual(t.stopLink('link-1', 'link_removed'), 2);
  assert.strictEqual(t.get(a.taskId, NET).state, 'failed');
  assert.strictEqual(t.get(a.taskId, NET).reason, 'link_removed');
  assert.strictEqual(t.get(b.taskId, NET).state, 'canceled');
  assert.strictEqual(t.get(b.taskId, NET).reason, 'link_removed');
  assert.deepStrictEqual(s.aborts, [['agent-a', 'turn-1']]);
  assert.strictEqual(s.settles.length, 1, 'only the reserved task settles');
  s.turns[0].finish({ ok: true, text: 'late' });
  await settle();
  assert.strictEqual(s.settles.length, 1);
});

test('budget: admission timeout settles once', async () => {
  const { t, s } = env();
  const late = deferred();
  s.admit = () => late.promise;
  const p = t.start(startArgs());
  await settle();
  liveTimer(s, 30000).fn();
  const r = await p;
  assert.strictEqual(r.reason, 'admission_timeout');
  assert.strictEqual(s.reserves.length, 1);
  assert.strictEqual(s.settles.length, 1);
  late.resolve({ ok: true, status: 200, turnId: 'late-turn' });
  await settle();
  assert.strictEqual(s.settles.length, 1);
});

test('budget: a turn that is not a net turn (admitted without turn id, or error not_a_net_turn) settles once', async () => {
  const { t, s } = env();
  s.admit = () => ({ ok: true, status: 200 });
  assert.strictEqual((await t.start(startArgs())).reason, 'not_a_net_turn');
  assert.strictEqual(s.settles.length, 1);
  s.admit = () => ({ ok: false, status: 500, error: 'not_a_net_turn' });
  assert.strictEqual((await t.start(startArgs({ agent: 'agent-b' }))).reason, 'not_a_net_turn');
  assert.strictEqual(s.reserves.length, 2);
  assert.strictEqual(s.settles.length, 2);
  assert.notStrictEqual(s.settles[0][0], s.settles[1][0], 'each task settles its own reservation');
});

test('budget: a busy race that requeues releases the reservation; running again makes a new one', async () => {
  const { t, s } = env();
  s.admit = () => ({ ok: false, status: 409 });
  const q = await t.start(startArgs({ onBusy: 'queue' }));
  assert.strictEqual(q.substate, 'queued');
  assert.strictEqual(s.reserves.length, 1);
  assert.deepStrictEqual(s.settles.map((x) => x[0]), ['h1'], 'released when it went back to the queue');
  s.admit = null;
  await tickAndSettle(t);
  assert.strictEqual(s.reserves.length, 2, 'a new reservation for the second run');
  assert.strictEqual(t.get(q.taskId, NET).state, 'working');
  assert.strictEqual(s.settles.length, 1, 'the second one is held while it works');
  s.turns[s.turns.length - 1].finish({ ok: true, text: 'ok', usage: { inputTokens: 1, outputTokens: 2 } });
  await settle();
  assert.deepStrictEqual(s.settles.map((x) => x[0]), ['h1', 'h2']);
  assert.deepStrictEqual(s.settles[1][1], { inputTokens: 1, outputTokens: 2 });
});

test('budget: a busy race that is rejected (no queue) settles once', async () => {
  const { t, s } = env();
  s.admit = () => ({ ok: false, status: 409 });
  const r = await t.start(startArgs({ onBusy: 'reject' }));
  assert.strictEqual(r.reason, 'busy');
  assert.strictEqual(s.settles.length, 1);
});

// review r2 (openchallenger): a turn that ran, or may have run, never settles as an explicit zero; only no work released at zero
const ZERO = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
test('budget r2: a completed turn without usage settles with no usage (the budget books the reservation), never an explicit zero', async () => {
  const { t, s } = env();
  await t.start(startArgs());
  s.turns[0].finish({ ok: true, text: 'done' });
  await settle();
  assert.strictEqual(s.settles.length, 1);
  assert.deepStrictEqual(s.settles[0][1], {});
});

test('budget r2: cancel while working, run timeout, admission timeout and not_a_net_turn book the reservation (no zero)', async () => {
  const a = env();
  const r = await a.t.start(startArgs());
  a.t.cancel(r.taskId, NET);
  assert.deepStrictEqual(a.s.settles[0][1], {}, 'cancel of a working turn');

  const b = env();
  await b.t.start(startArgs({ runTtlMs: 30000 }));
  liveTimer(b.s, 30000).fn();
  assert.deepStrictEqual(b.s.settles[0][1], {}, 'run timeout');

  const c = env();
  const late = deferred();
  c.s.admit = () => late.promise;
  const p = c.t.start(startArgs());
  await settle();
  liveTimer(c.s, 30000).fn();
  await p;
  assert.deepStrictEqual(c.s.settles[0][1], {}, 'admission timeout');

  const d = env();
  d.s.admit = () => ({ ok: true, status: 200 });
  await d.t.start(startArgs());
  d.s.admit = () => ({ ok: false, status: 500, error: 'not_a_net_turn' });
  await d.t.start(startArgs({ agent: 'agent-b' }));
  assert.deepStrictEqual(d.s.settles.map((x) => x[1]), [{}, {}], 'not_a_net_turn (a turn did start)');
});

test('budget r2: no work began (admission refused, busy requeue, the start threw) releases at zero', async () => {
  const a = env();
  a.s.admit = () => ({ ok: false, status: 503, error: 'unavailable' });
  assert.strictEqual((await a.t.start(startArgs())).reason, 'unavailable');
  assert.deepStrictEqual(a.s.settles, [['h1', ZERO]]);

  const b = env();
  b.s.admit = () => ({ ok: false, status: 409 });
  await b.t.start(startArgs({ onBusy: 'queue' }));
  assert.deepStrictEqual(b.s.settles, [['h1', ZERO]]);

  const c = env();
  c.deps.startNetTurn = () => { throw new Error('boom'); };
  assert.strictEqual((await c.t.start(startArgs())).reason, 'start_failed');
  assert.deepStrictEqual(c.s.settles, [['h1', ZERO]]);
});

test('budget r2: no price, no turn: a missing, throwing or invalid estimate fails budget_unpriced and nothing is reserved', async () => {
  for (const est of [undefined, () => { throw new Error('no price'); }, () => ({ estTokens: 10, estCost: NaN }), () => ({ estTokens: 0, estCost: 0 }), () => null]) {
    const { t, s, deps } = env();
    deps.budget.estimate = est;
    const r = await t.start(startArgs());
    assert.strictEqual(r.reason, 'budget_unpriced', String(est));
    assert.deepStrictEqual(s.reserves, []);
    assert.strictEqual(s.calls.length, 0);
  }
});

test('budget r2: a refusal in the budget module shape ({ ok:false, code }) names its code', async () => {
  const { t, deps } = env();
  deps.budget.reserve = () => ({ ok: false, code: 'cost-day', text: 'x' });
  assert.strictEqual((await t.start(startArgs())).reason, 'budget_cost-day');
});

test('budget r2: a cancel during the model lookup stands when the budget then refuses: canceled, one result, nothing to settle', async () => {
  for (const how of ['cancel', 'stopLink']) {
    const { t, s, deps } = env();
    const gate = deferred();
    deps.modelOf = () => gate.promise;
    s.budgetRefuse = 'cost-day';
    let taskId = null; const results = [];
    t.on('state', (e) => { if (!taskId) taskId = e.taskId; });
    t.on('result', (e) => results.push(e.state));
    const p = t.start(startArgs());
    await settle();
    if (how === 'cancel') t.cancel(taskId, NET); else t.stopLink('link-1', 'link_removed');
    gate.resolve('provider/model-a');
    await p; await settle();
    const row = t.get(taskId, NET);
    assert.strictEqual(row.state, 'canceled', how);   // not yet working: a removed link cancels it, as for a queued task
    assert.strictEqual(row.reason, how === 'cancel' ? row.reason : 'link_removed', how);
    assert.notStrictEqual(row.reason, 'budget_cost-day', how);
    assert.strictEqual(results.length, 1, `${how}: one result event`);
    assert.deepStrictEqual(s.settles, [], how);
    assert.strictEqual(s.calls.length, 0, how);
  }
});

test('budget r2: a link removed or a cancel during an in-flight admission: the task ends at once, the reservation waits for the outcome', async () => {
  const cases = [
    ['stopLink', { ok: false, status: 409 }, ZERO, 0],                                 // refused: no work began -> released
    ['cancel', { ok: false, status: 503, error: 'unavailable' }, ZERO, 0],
    ['stopLink', { ok: true, status: 200, turnId: 'turn-x' }, {}, 1],                  // a turn started: stopped and booked
    ['cancel', { ok: false, status: 500, error: 'not_a_net_turn' }, {}, 0],           // a turn started and was stopped: booked
  ];
  for (const [how, outcome, want, aborts] of cases) {
    const { t, s } = env();
    const gate = deferred();
    s.admit = () => gate.promise;
    let taskId = null; const results = [];
    t.on('state', (e) => { if (!taskId) taskId = e.taskId; });
    t.on('result', (e) => results.push(e.state));
    const p = t.start(startArgs({ onBusy: 'queue' }));
    await settle();
    assert.strictEqual(s.calls.length, 1, 'the turn was started');
    if (how === 'cancel') t.cancel(taskId, NET); else t.stopLink('link-1', 'link_removed');
    assert.ok(['canceled', 'failed'].includes(t.get(taskId, NET).state), `${how}: ended at once`);
    assert.deepStrictEqual(s.settles, [], `${how}: nothing settled while the admission is in flight`);
    gate.resolve(outcome);
    await p; await settle();
    assert.deepStrictEqual(s.settles, [['h1', want]], `${how} ${JSON.stringify(outcome)}`);
    // stopLink also calls abortTask(agent, null) for an admitted task; without a turn id sdk-chat's netAbortTask stops nothing
    assert.strictEqual(s.aborts.filter((a) => a[1]).length, aborts, `${how} ${JSON.stringify(outcome)}: aborts of a named turn`);
    assert.strictEqual(results.length, 1, 'one result');
    assert.notStrictEqual(t.get(taskId, NET).substate, 'queued', 'never requeued after the cancel');
  }
  // canceled during admission, then the admission times out: booked once (outcome unknown)
  const { t, s } = env();
  const gate = deferred();
  s.admit = () => gate.promise;
  let taskId = null;
  t.on('state', (e) => { if (!taskId) taskId = e.taskId; });
  const p = t.start(startArgs());
  await settle();
  t.cancel(taskId, NET);
  liveTimer(s, 30000).fn();
  await p; await settle();
  assert.deepStrictEqual(s.settles, [['h1', {}]]);
  gate.resolve({ ok: true, status: 200, turnId: 'late' });
  await settle();
  assert.strictEqual(s.settles.length, 1);
});

test('budget r2: a listener that cancels (or removes the link) inside the "admitted" event: no turn starts, the reservation is released once', async () => {
  // nth 1: start()'s own 'admitted' announcement (before any reservation); nth 2: runNow's, after the reservation was made
  for (const nth of [1, 2]) for (const how of ['cancel', 'stopLink']) {
    const { t, s } = env();
    const results = [];
    const seen = [];
    let n = 0;
    t.on('state', (e) => { seen.push(`${e.state}/${e.substate}/${e.reason}`); if (e.substate === 'admitted' && ++n === nth) { if (how === 'cancel') t.cancel(e.taskId, NET); else t.stopLink('link-1', 'link_removed'); } });
    t.on('result', (e) => results.push(e.state));
    const r = await t.start(startArgs());
    await settle();
    const label = `${how} on admitted event ${nth}: ${seen.join(' ')}`;
    assert.strictEqual(s.calls.length, 0, `${label}: startNetTurn never called`);
    assert.strictEqual(t.get(r.taskId, NET).state, 'canceled', label);
    assert.deepStrictEqual(s.settles, nth === 1 ? [] : [['h1', ZERO]], `${label}: released once (nothing reserved on the first)`);
    assert.strictEqual(s.reserves.length, nth === 1 ? 0 : 1, label);
    assert.strictEqual(results.length, 1, `${label}: one result`);
  }
});

// ════════ R22: time limits = the smaller of the request's (protocol defaults 60 s / 120 s) and the share's ═════════════════
test('R22: run limit: protocol default 120 s; the request\'s own; never above the share\'s runTtlMs (default 15 min, max 2 h)', async () => {
  const runMs = async (reqMs, shareMs) => {
    const { t, s } = env();
    if (shareMs !== undefined) s.limits = { runTtlMs: shareMs };
    const r = await t.start(startArgs(reqMs === undefined ? {} : { runTtlMs: reqMs }));
    assert.strictEqual(r.state, 'working');
    const live = s.timers.filter((x) => !x.dead && x.ms !== 30000 && x.ms !== 2000).map((x) => x.ms);   // not the admission window or the tick
    assert.strictEqual(live.length, 1, JSON.stringify(live));
    return live[0];
  };
  assert.strictEqual(await runMs(undefined), 120000, 'no limit given: the protocol default');
  assert.strictEqual(await runMs(90000), 90000, 'the request\'s own');
  assert.strictEqual(await runMs(60 * 60000), 15 * 60000, 'above the share\'s default 15 min: capped');
  assert.strictEqual(await runMs(60 * 60000, 45 * 60000), 45 * 60000, 'the share allows 45 min');
  assert.strictEqual(await runMs(300000, 60000), 60000, 'the share is shorter than the request');
  assert.strictEqual(await runMs(5 * 3600000, 3 * 3600000), 2 * 3600000, 'a share above 2 h counts as 2 h');
});

test('R22 (review r3): a run limit the share sets for this agent applies too: the smallest of request, link and agent', async () => {
  const { t, s, deps } = env();
  s.limits = { runTtlMs: 15 * 60000 };
  deps.shareFor = (id, agent) => ({ agent, limits: { runTtlMs: 10000 } });
  const r = await t.start(startArgs());   // request: protocol default 120 s
  assert.strictEqual(r.state, 'working');
  const live = s.timers.filter((x) => !x.dead && x.ms !== 30000 && x.ms !== 2000).map((x) => x.ms);
  assert.deepStrictEqual(live, [10000]);
});

test('R22: queue limit: protocol default 60 s; the request\'s own; never above 10 minutes', async () => {
  const check = async (reqMs, wantMs) => {
    const { t, s } = env();
    s.busy.add('agent-a');
    const start = s.clock;
    const r = await t.start(startArgs({ onBusy: 'queue', ...(reqMs === undefined ? {} : { queueTtlMs: reqMs }) }));
    assert.strictEqual(r.substate, 'queued');
    s.clock = start + wantMs - 1; await tickAndSettle(t);
    assert.strictEqual(t.get(r.taskId, NET).substate, 'queued', `${reqMs}: still queued just before ${wantMs} ms`);
    s.clock = start + wantMs; await tickAndSettle(t);
    assert.strictEqual(t.get(r.taskId, NET).reason, 'queue_expired', `${reqMs}: expired at ${wantMs} ms`);
  };
  await check(undefined, 60000);
  await check(5 * 60000, 5 * 60000);
  await check(60 * 60000, 10 * 60000);
});

// ════════ link removal (R17) ═════════════════════════════════════════════════════════════════════════════════════════════
test('removeLinkTasks is exported; 0 for "*" and for anything that is not a link id string', () => {
  const lib = require('../lib/net/tasks');
  assert.strictEqual(typeof lib.removeLinkTasks, 'function');
  for (const bad of ['*', '', null, undefined, 42, {}, ['link-1']]) assert.strictEqual(lib.removeLinkTasks(bad), 0, JSON.stringify(bad));
});

test('loading tasks.js registers onRemove("tasks", removeLinkTasks) when lib/net/removal.js exists (isolated copy with a stub)', () => {
  const { makeIsolatedInstall } = require('./helpers/isolated-install');
  const iso = makeIsolatedInstall('net-tasks-removal-iso-');
  const netDir = path.join(iso.lib, 'net');
  assert.strictEqual(fs.existsSync(path.join(netDir, 'removal.js')), fs.existsSync(path.join(__dirname, '..', 'lib', 'net', 'removal.js')), 'the copy has what the tree has');
  const stub = path.join(netDir, 'removal.js');
  const hadStub = fs.existsSync(stub);
  if (!hadStub) fs.writeFileSync(stub, "'use strict';\nconst calls = [];\nmodule.exports = { calls, onRemove: (name, fn) => { calls.push([name, fn]); } };\n");
  const tasksPath = path.join(netDir, 'tasks.js');
  delete require.cache[tasksPath];
  const lib = require(tasksPath);
  const removal = require(stub);
  if (hadStub) return;   // a real registry is there: nothing more to look at without knowing its shape
  assert.strictEqual(removal.calls.length, 1);
  assert.strictEqual(removal.calls[0][0], 'tasks');
  assert.strictEqual(removal.calls[0][1], lib.removeLinkTasks);
  // the registered step on a fresh install with nothing on disk ends nothing, and creates no db
  assert.strictEqual(removal.calls[0][1]('link-1'), 0);
});

test('loading tasks.js without lib/net/removal.js does not throw', () => {
  const { makeIsolatedInstall } = require('./helpers/isolated-install');
  const iso = makeIsolatedInstall('net-tasks-noremoval-iso-');
  const netDir = path.join(iso.lib, 'net');
  try { fs.unlinkSync(path.join(netDir, 'removal.js')); } catch { /* none */ }
  const tasksPath = path.join(netDir, 'tasks.js');
  delete require.cache[tasksPath];
  assert.doesNotThrow(() => require(tasksPath));
});
