'use strict';
// A scheduled-task turn a restart cut short (or the plan's usage limit stopped) is resumed by itself: same agent, same configured
// model, at most 3 tries, never after a Stop, only with the autoResume setting on. See lib/scheduled-tasks.js (_resumeInterrupted).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('sched-resume-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const st = L('scheduled-tasks');

const T0 = Date.parse('2026-09-29T18:00:00Z');   // Tue 2:00 PM EDT
process.env.HUB_TZ = 'America/New_York';
L('timezone')._setDeps({ auth: { admins: () => [], getUser: () => null }, agents: () => [] });

const AGENTS = ['trader', 'maestro', 'worker'];
const MODEL = 'claude-sdk/test-model-a';

// onReply callbacks are kept, not called: the turn is "still running" until a test answers (or the hub "restarts").
function mk(o = {}) {
  const dataDir = o.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'sched-res-'));
  const clock = { t: o.now || T0 };
  const woken = [];
  const flags = { auto: true, models: { trader: MODEL, worker: MODEL, maestro: MODEL, ...(o.models || {}) }, plan: {}, exists: new Set(AGENTS) };
  const inst = new st.ScheduledTasks({
    dataDir, now: () => clock.t, log: () => {}, retryMs: 1000, pollMs: 60000,
    agentExists: async (n) => flags.exists.has(n),
    autoResume: () => flags.auto,
    modelOf: (a) => (flags.models[a] === undefined ? null : flags.models[a]),
    planResetFor: (a) => flags.plan[a] || null,
    notify: async (agent, message, onReply, meta) => { woken.push({ agent, message, meta, onReply }); },
  });
  return { inst, clock, woken, flags, dataDir };
}
// a task that was started and is still running (no reply yet) when the first instance stops
async function running(a, o = {}) {
  const t = await a.inst.create({ requester: o.requester || 'maestro', agent: o.agent || 'trader', when: o.when || 'in 10 minutes', prompt: o.prompt || 'check the numbers', label: o.label || 'numbers' });
  a.clock.t += 10 * 60000; await a.inst.tick();
  return t;
}
function restart(a, { after = 5 * 60000, models, setup } = {}) {
  a.inst.stop();
  const b = mk({ dataDir: a.dataDir, now: a.clock.t + after, models });
  if (setup) setup(b);
  b.inst.start(); b.inst.stop(); b.inst._stopped = false;   // start() queues what the restart left; no timers keep running
  return b;
}
const runsOf = (inst, id) => inst.tasks.get(id).runs;

test('one-off cut short by a restart is resumed once, with the [Hub notice] line, staggered 15 s then 30 s apart', async () => {
  const a = mk();
  const t1 = await running(a, { label: 'one' });
  const t2 = await running(a, { agent: 'worker', label: 'two', requester: 'worker' });
  assert.strictEqual(a.woken.length, 2);
  assert.strictEqual(runsOf(a.inst, t1.id)[0].inFlight, true);
  assert.strictEqual(runsOf(a.inst, t1.id)[0].model, MODEL);
  const b = restart(a);
  assert.strictEqual(b.inst.pending.length, 2);
  assert.strictEqual(runsOf(b.inst, t1.id)[0].status, 'interrupted');
  assert.strictEqual(runsOf(b.inst, t1.id)[0].inFlight, false);
  await b.inst.tick(); assert.strictEqual(b.woken.length, 0, 'nothing in the first seconds');
  b.clock.t += 14000; await b.inst.tick(); assert.strictEqual(b.woken.length, 0);
  b.clock.t += 1000; await b.inst.tick(); assert.strictEqual(b.woken.length, 1, 'the first after ~15 s');
  b.clock.t += 20000; await b.inst.tick(); assert.strictEqual(b.woken.length, 1, 'the second not before 30 s later');
  b.clock.t += 10000; await b.inst.tick(); assert.strictEqual(b.woken.length, 2);
  const w = b.woken[0];
  assert.strictEqual(w.message.split('\n')[0], '[Hub notice] This scheduled task was resumed after a restart (attempt 1 of 3); its earlier run was cut short.');
  assert.match(w.message, /\[Scheduled task/);
  assert.strictEqual(w.meta.expectModel, MODEL);
  assert.strictEqual(runsOf(b.inst, t1.id)[0].resumes, 1);
  assert.strictEqual(b.inst.tasks.get(t1.id).status, 'done', 'a done one-off keeps its status');
  b.clock.t += 600000; await b.inst.tick(); assert.strictEqual(b.woken.length, 2, 'resumed once, not again');
  assert.ok(t2);
});

test('recurring cut short, next firing not due yet: resumed', async () => {
  const a = mk();
  const t = await running(a, { when: 'every day at 8:15 PM ET', requester: 'trader' });
  a.clock.t = Date.parse('2026-09-30T00:15:05Z'); await a.inst.tick();   // fires, still running
  assert.strictEqual(a.woken.length, 1);
  const b = restart(a, { after: 60000 });
  assert.strictEqual(b.inst.pending.length, 1);
  assert.strictEqual(b.inst.pending[0].resume.why, 'restart');
  b.clock.t += 15000; await b.inst.tick();
  assert.strictEqual(b.woken.length, 1);
  assert.match(b.woken[0].message, /resumed after a restart/);
  assert.strictEqual(b.inst.tasks.get(t.id).status, 'active');
  assert.strictEqual(b.inst.tasks.get(t.id).nextRunAt, '2026-10-01T00:15:00.000Z');
});

test('recurring cut short, next firing already due: not resumed, no double firing', async () => {
  const a = mk();
  const t = await a.inst.create({ requester: 'trader', when: 'every day at 8:15 PM ET', prompt: 'daily', label: 'daily' });
  a.clock.t = Date.parse('2026-09-30T00:15:05Z'); await a.inst.tick();
  assert.strictEqual(a.woken.length, 1);
  const b = restart(a, { after: 25 * 3600000 });
  const run = runsOf(b.inst, t.id)[0];
  assert.strictEqual(run.status, 'interrupted');
  assert.match(run.note, /^Not resumed: /);
  assert.ok(!b.inst.pending.some(p => p.resume), 'no resume entry');
  b.clock.t += 20000; await b.inst.tick();
  assert.strictEqual(b.woken.length, 1, 'only the late firing of the next run');
  assert.doesNotMatch(b.woken[0].message, /Hub notice/);
});

test('a run without inFlight (made before this version) is not resumed', async () => {
  const a = mk();
  const t = await running(a);
  delete runsOf(a.inst, t.id)[0].inFlight; a.inst._save();
  const b = restart(a);
  assert.strictEqual(b.inst.pending.length, 0);
  assert.strictEqual(runsOf(b.inst, t.id)[0].status, 'delivered', 'left as it was');
  b.clock.t += 60000; await b.inst.tick(); assert.strictEqual(b.woken.length, 0);
});

test('model changed or unknown since the task started: not resumed, with a plain run note', async () => {
  const a = mk();
  const t1 = await running(a, { label: 'changed' });
  const t2 = await running(a, { agent: 'worker', requester: 'worker', label: 'unknown' });
  const b = restart(a, { models: { trader: 'claude-sdk/test-model-b', worker: null } });
  assert.strictEqual(b.inst.pending.length, 0);
  assert.match(runsOf(b.inst, t1.id)[0].note, /^Not resumed: trader's model is not the one it ran with/);
  assert.match(runsOf(b.inst, t2.id)[0].note, /^Not resumed: /);
  b.clock.t += 60000; await b.inst.tick(); assert.strictEqual(b.woken.length, 0);
});

test('autoResume off: not resumed', async () => {
  const a = mk();
  const t = await running(a);
  const b = restart(a, { setup: (x) => { x.flags.auto = false; } });
  assert.strictEqual(b.inst.pending.length, 0);
  assert.match(runsOf(b.inst, t.id)[0].note, /^Not resumed: automatic resume is switched off/);
});

test('three tries at most: a run already resumed 3 times is not resumed again; the second try says attempt 2 of 3', async () => {
  const a = mk();
  const t = await running(a);
  runsOf(a.inst, t.id)[0].resumes = 3; a.inst._save();
  const b = restart(a);
  assert.strictEqual(b.inst.pending.length, 0);
  assert.match(runsOf(b.inst, t.id)[0].note, /^Not resumed: it was already resumed 3 times/);
  const c = mk();
  const t2 = await running(c);
  runsOf(c.inst, t2.id)[0].resumes = 1; c.inst._save();
  const d = restart(c);
  d.clock.t += 15000; await d.inst.tick();
  assert.match(d.woken[0].message, /\(attempt 2 of 3\)/);
  assert.strictEqual(runsOf(d.inst, t2.id)[0].resumes, 2);
});

test('a task cancelled during the downtime is not resumed', async () => {
  const a = mk();
  const t = await running(a, { when: 'every day at 8:15 PM ET', requester: 'maestro' });
  a.clock.t = Date.parse('2026-09-30T00:15:05Z'); await a.inst.tick();
  a.inst.stop();
  const b = mk({ dataDir: a.dataDir, now: a.clock.t + 60000 });
  b.inst.action(t.id, st.OWNER, 'cancel');
  b.inst.start(); b.inst.stop(); b.inst._stopped = false;
  assert.strictEqual(b.inst.pending.length, 0);
  assert.match(runsOf(b.inst, t.id)[0].note, /^Not resumed: the task was cancelled/);
  b.clock.t += 60000; await b.inst.tick(); assert.strictEqual(b.woken.length, 0);
});

test('a task paused during the downtime is not resumed', async () => {
  const a = mk();
  const t = await running(a, { when: 'every day at 8:15 PM ET', requester: 'maestro' });
  a.clock.t = Date.parse('2026-09-30T00:15:05Z'); await a.inst.tick();
  a.inst.stop();
  const b = mk({ dataDir: a.dataDir, now: a.clock.t + 60000 });
  b.inst.action(t.id, st.OWNER, 'pause');
  b.inst.start(); b.inst.stop(); b.inst._stopped = false;
  assert.strictEqual(b.inst.pending.length, 0);
  assert.match(runsOf(b.inst, t.id)[0].note, /^Not resumed: the task was paused/);
  b.clock.t += 60000; await b.inst.tick(); assert.strictEqual(b.woken.length, 0);
});

test('plan usage limit: the task is queued again after the reset plus 60 s, with the plan notice', async () => {
  const a = mk();
  const t = await a.inst.create({ requester: 'maestro', agent: 'trader', when: 'in 10 minutes', prompt: 'x', label: 'limit' });
  a.clock.t += 10 * 60000; await a.inst.tick();
  const reset = a.clock.t + 2 * 3600000;
  a.woken[0].onReply('You have hit your limit', false, { limit: { resetsAt: new Date(reset).toISOString(), reason: 'limit' } });
  assert.strictEqual(a.inst.pending.length, 1);
  assert.strictEqual(a.inst.pending[0].notBefore, reset + 60000);
  assert.strictEqual(a.inst.pending[0].resume.why, 'plan');
  assert.strictEqual(runsOf(a.inst, t.id)[0].inFlight, false);
  a.clock.t = reset + 59000; await a.inst.tick(); assert.strictEqual(a.woken.length, 1, 'not before the reset + 60 s');
  a.clock.t = reset + 60000; await a.inst.tick(); assert.strictEqual(a.woken.length, 2);
  assert.match(a.woken[1].message.split('\n')[0], /^\[Hub notice\] This scheduled task was resumed after the subscription plan's usage limit reset \(attempt 1 of 3\)/);
  assert.strictEqual(a.woken[1].meta.expectModel, MODEL);
});

test('plan usage limit without a reset time: the plan reset for the agent, else 30 minutes; a recurring task whose next firing comes first is not resumed', async () => {
  const a = mk();
  a.flags.plan.trader = new Date(T0 + 3 * 3600000).toISOString();
  await a.inst.create({ requester: 'maestro', agent: 'trader', when: 'in 10 minutes', prompt: 'x' });
  a.clock.t += 10 * 60000; await a.inst.tick();
  a.woken[0].onReply('', false, { limit: { resetsAt: null, reason: 'limit' } });
  assert.strictEqual(a.inst.pending[0].notBefore, T0 + 3 * 3600000 + 60000);
  const b = mk();
  await b.inst.create({ requester: 'maestro', agent: 'worker', when: 'in 10 minutes', prompt: 'x' });
  b.clock.t += 10 * 60000; await b.inst.tick();
  const now = b.clock.t;
  b.woken[0].onReply('', false, { limit: { resetsAt: null } });
  assert.strictEqual(b.inst.pending[0].notBefore, now + 30 * 60000);
  const c = mk();
  const rt = await c.inst.create({ requester: 'trader', when: 'every hour', prompt: 'hourly' });
  c.clock.t = Date.parse(rt.nextRunAt) + 1000; await c.inst.tick();
  c.woken[0].onReply('', false, { limit: { resetsAt: new Date(c.clock.t + 3 * 3600000).toISOString() } });
  assert.strictEqual(c.inst.pending.length, 0, 'the next firing comes before the reset');
  assert.match(runsOf(c.inst, rt.id)[0].note, /^Not resumed after the usage limit: /);
});

test('plan usage limit resume respects autoResume, the model and the 3 tries', async () => {
  const a = mk();
  await running(a);
  a.flags.auto = false;
  a.woken[0].onReply('', false, { limit: { resetsAt: new Date(a.clock.t + 3600000).toISOString() } });
  assert.strictEqual(a.inst.pending.length, 0);
  const b = mk();
  const t = await running(b);
  runsOf(b.inst, t.id)[0].resumes = 3;
  b.woken[0].onReply('', false, { limit: { resetsAt: null } });
  assert.strictEqual(b.inst.pending.length, 0);
});

test('a Stop (not ok, no limit) is never resumed, also not after a restart', async () => {
  const a = mk();
  const t = await running(a);
  a.woken[0].onReply('stopped here', false, undefined);
  assert.strictEqual(a.inst.pending.length, 0);
  assert.strictEqual(runsOf(a.inst, t.id)[0].inFlight, false);
  const b = restart(a);
  assert.strictEqual(b.inst.pending.length, 0);
  b.clock.t += 60000; await b.inst.tick(); assert.strictEqual(b.woken.length, 0);
});

test('a resume entry survives a second restart with its wait, and is delivered once', async () => {
  const a = mk();
  const t = await running(a);
  const b = restart(a);
  const nb = b.inst.pending[0].notBefore;
  assert.ok(nb > b.clock.t);
  b.inst.stop();
  const c = mk({ dataDir: a.dataDir, now: b.clock.t + 1000 });
  assert.strictEqual(c.inst.pending.length, 1);
  assert.deepStrictEqual(c.inst.pending[0].resume, { why: 'restart', n: 1, model: MODEL });
  assert.strictEqual(c.inst.pending[0].notBefore, nb, 'the wait is kept');
  c.inst.start(); c.inst.stop(); c.inst._stopped = false;
  await c.inst.tick(); assert.strictEqual(c.woken.length, 0);
  c.clock.t = nb; await c.inst.tick(); assert.strictEqual(c.woken.length, 1);
  assert.match(c.woken[0].message, /resumed after a restart/);
  c.clock.t += 600000; await c.inst.tick(); assert.strictEqual(c.woken.length, 1);
  assert.ok(t);
});

test('the check right before delivery drops a resume when the model changed meanwhile', async () => {
  const a = mk();
  const t = await running(a);
  const b = restart(a);
  b.flags.models.trader = 'claude-sdk/test-model-b';
  b.clock.t += 20000; await b.inst.tick();
  assert.strictEqual(b.woken.length, 0);
  assert.strictEqual(b.inst.pending.length, 0);
  const r = runsOf(b.inst, t.id)[0];
  assert.strictEqual(r.status, 'not_resumed');
  assert.match(r.note, /^Not resumed: trader's model changed/);
  assert.strictEqual(b.inst.tasks.get(t.id).status, 'done', 'a done one-off keeps its status');
});

test('the check right before delivery drops a resume when autoResume was switched off meanwhile', async () => {
  const a = mk();
  const t = await running(a);
  const b = restart(a);
  b.flags.auto = false;
  b.clock.t += 20000; await b.inst.tick();
  assert.strictEqual(b.woken.length, 0);
  assert.match(runsOf(b.inst, t.id)[0].note, /automatic resume is switched off/);
});

test('the reply callback forwards (text, ok, extra) and a normal reply clears inFlight', async () => {
  const a = mk();
  const t = await running(a);
  a.woken[0].onReply('all done', true, {});
  const r = runsOf(a.inst, t.id)[0];
  assert.strictEqual(r.inFlight, false);
  assert.strictEqual(r.status, 'replied');
  const b = restart(a);
  assert.strictEqual(b.inst.pending.length, 0, 'a finished run is not resumed');
});
