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
    states: new Map(), noLink: false, unshared: new Set(), route: null };
  const deps = {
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
  const t = createTasks({
    dataDir, deps, now: () => s.clock,
    setTimer: (fn, ms) => { const h = { fn, ms, dead: false, cancel() { this.dead = true; } }; s.timers.push(h); return h; },
  });
  return { t, s, dataDir, deps };
}
const flush = () => new Promise((r) => setImmediate(r));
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
  await t.tick();
  assert.strictEqual(s.calls.length, 1);
  assert.strictEqual(s.calls[0].net.taskId, r1.taskId, 'oldest first');
  assert.strictEqual(t.get(r1.taskId, NET).state, 'working');
  assert.strictEqual(t.get(r2.taskId, NET).queuePos, 1);
  s.busy.add('agent-a');
  s.turns[0].finish();
  await flush();
  assert.strictEqual(s.calls.length, 1, 'next one waits while the agent is busy');
  s.busy.delete('agent-a');
  await t.tick();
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
  await t.tick();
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
  const timer = s.timers.find((h) => h.ms === 30000);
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
  await b.t.tick();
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
  await t.tick();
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
  for (const state of ['paused', 'needs-confirm', 'flagged', 'pairing', 'removed', 'something-new', undefined]) {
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

test('start: with no link layer at all (no deps, no shares module) nothing is shared', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-tasks-nolayer-'));
  const calls = [];
  const t = createTasks({ dataDir, deps: { isOn: () => true, isBusy: () => false, startNetTurn: (a) => { calls.push(a); } } });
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
    const { t, s, deps } = env();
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
