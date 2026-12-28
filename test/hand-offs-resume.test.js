'use strict';
const untrustedLib = require(require('node:path').join(__dirname, '..', 'lib', 'untrusted')); untrustedLib.setEnabledForTest(false);   // stays on until this process ends: a late hand-off callback after the last test must not read this install's real settings
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HandOffs, resumeMessage } = require('../lib/hand-offs');

const T0 = Date.parse('2026-11-19T12:00:00Z');
const temps = [];
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-resume-')); temps.push(d); return d; }
test.after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

function setup(over = {}) {
  const dataDir = tmp();
  const files = tmp();
  const env = {
    t: T0, dataDir, files, active: new Set(), turns: [], delivered: [], notices: [], stopped: [], cancelled: [],
    limitOf: null, planReset: null, planOk: null, probes: 0, startError: null, auto: true,
  };
  const opts = {
    dataDir, log: () => {}, retryMs: 15000, pollMs: 1000000,
    now: () => env.t,
    startTurn: async (agent, message, extra) => {
      if (env.startError) throw env.startError;
      const turn = { agent, message, origin: extra.origin };
      turn.done = new Promise((res) => { turn.finish = res; });
      env.turns.push(turn);
      return { done: turn.done, limit: () => (env.limitOf ? env.limitOf(turn) : null) };
    },
    deliver: async (agent, message, meta) => { env.delivered.push({ agent, message, meta }); },
    isAgentActive: (n) => env.active.has(n),
    agentExists: async () => true,
    hasContinuation: () => false,
    stopTurn: (a) => env.stopped.push(a),
    cancelContinuations: (id) => env.cancelled.push(id),
    filesFolderFor: (a) => path.join(files, a),
    autoResume: () => env.auto,
    notice: (caller, text, meta) => env.notices.push({ caller, text, meta }),
    modelOf: () => 'claude-sdk/sonnet',
    planResetFor: () => env.planReset,
    planAvailable: () => { env.probes++; return env.planOk; },
    ...over,
  };
  env.opts = opts;
  env.h = new HandOffs(opts);
  env.restart = () => { env.h.stop(); env.h = new HandOffs(opts); env.h.start(); env.h.stop(); return env.h; };
  return env;
}
const mk = (env, extra = {}) => env.h.create({ caller: 'owner-a', target: 'lead-a', topic: 'Big Job', brief: 'Do the thing', ...extra });
const flush = () => new Promise((r) => setImmediate(r));

async function runningJob(env, extra) {
  const v = await mk(env, extra);
  await env.h.tick();
  assert.strictEqual(env.h.get(v.id).state, 'running');
  return v.id;
}

test('restart: resumes the same id with the resume prompt, after the first delay', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.h.get(id).lastFull = 'half done: steps 1-2';
  env.h._save();
  env.restart();
  const r = env.h.get(id);
  assert.strictEqual(r.state, 'queued');
  assert.strictEqual(r.resumes, 1);
  assert.strictEqual(r.resumeWhy, 'restart');
  assert.strictEqual(r.resumeAt, T0 + 15000);
  assert.ok(!r.report);
  assert.deepStrictEqual(env.cancelled, []);
  const before = env.turns.length;
  await env.h.tick();
  assert.strictEqual(env.turns.length, before, 'not started before resumeAt');
  env.t = T0 + 15000;
  await env.h.tick();
  assert.strictEqual(env.turns.length, before + 1);
  const m = env.turns[before].message;
  assert.match(m, /Big Job/);
  assert.match(m, new RegExp(id));
  assert.match(m, /the hub restarted/);
  assert.match(m, /attempt 1 of 3/);
  assert.match(m, /brief\.md/);
  assert.match(m, /STATUS\.md/);
  assert.match(m, /half done: steps 1-2/);
  assert.match(m, /Continue from STATUS\.md\. Don't redo steps it marks done\./);
  assert.strictEqual(env.h.get(id).resumeWhy, null);
  assert.strictEqual(env.h.get(id).resumeAt, null);
  assert.strictEqual(env.h.get(id).state, 'running');
});

test('resumeMessage: nothing yet, and a long reply is cut', () => {
  const base = { caller: 'owner-a', topic: 'T', id: 'ho-1', folder: '/f/x', resumes: 2, resumeWhy: 'plan', notes: [] };
  const a = resumeMessage(base);
  assert.match(a, /\(nothing yet\)/);
  assert.match(a, /usage limit was reached and has now reset/);
  assert.match(a, /attempt 2 of 3/);
  assert.match(a, /\/f\/x\/brief\.md/);
  const b = resumeMessage({ ...base, lastFull: 'x'.repeat(5000) });
  assert.ok(b.length < 2500);
  assert.match(resumeMessage({ ...base, briefFile: '/b/brief.md' }), /\/b\/brief\.md/);
});

test('restart: two running records are staggered 15 s and 45 s, one notice each', async () => {
  const env = setup();
  const a = await runningJob(env);
  env.t += 10;
  const b = await runningJob(env, { target: 'worker-b' });
  const at = env.t;
  env.restart();
  assert.strictEqual(env.h.get(a).resumeAt, at + 15000);
  assert.strictEqual(env.h.get(b).resumeAt, at + 45000);
  assert.strictEqual(env.notices.length, 2);
  assert.strictEqual(env.notices[0].caller, 'owner-a');
  assert.strictEqual(env.notices[0].meta.kind, 'hand_off_resume');
  assert.strictEqual(env.notices[0].meta.handOffId, a);
  assert.match(env.notices[0].text, /^Hand-off "Big Job" \(ho-[0-9a-f]+\) to lead-a was cut short by a restart of your Maestro\. It resumes by itself \(attempt 1 of 3\)\.$/);
  const n = env.turns.length;
  env.t = at + 15000;
  await env.h.tick();
  assert.strictEqual(env.turns.length, n + 1);
  env.t = at + 30000;
  await env.h.tick();
  assert.strictEqual(env.turns.length, n + 1);
  env.t = at + 45000;
  await env.h.tick();
  assert.strictEqual(env.turns.length, n + 2);
  assert.strictEqual(env.notices.length, 2, 'no further notice on start');
});

test('three restarts resume, the fourth interrupts with the limit line', async () => {
  const env = setup();
  const id = await runningJob(env);
  for (let k = 1; k <= 3; k++) {
    env.restart();
    assert.strictEqual(env.h.get(id).state, 'queued');
    assert.strictEqual(env.h.get(id).resumes, k);
    env.t += 20000;
    await env.h.tick();
    assert.strictEqual(env.h.get(id).state, 'running');
  }
  assert.strictEqual(env.notices.length, 3);
  env.restart();
  const r = env.h.get(id);
  assert.strictEqual(r.state, 'interrupted');
  assert.deepStrictEqual(env.cancelled, [id]);
  await env.h.tick();
  assert.strictEqual(env.delivered.length, 1);
  assert.match(env.delivered[0].message, /\[Hand-off interrupted\]/);
  assert.match(env.delivered[0].message, /It had already been resumed 3 times after interruptions, so it was not resumed again\./);
});

test('autoResume off: interrupted as before, without the limit line', async () => {
  const env = setup();
  env.auto = false;
  const id = await runningJob(env);
  env.restart();
  assert.strictEqual(env.h.get(id).state, 'interrupted');
  assert.strictEqual(env.notices.length, 0);
  await env.h.tick();
  assert.doesNotMatch(env.delivered[0].message, /already been resumed/);
});

test('cancelled and endNotified records never resume', async () => {
  const env = setup();
  const a = await runningJob(env);
  env.h.cancel({ caller: 'owner-a', id: a });
  const b = await runningJob(env, { topic: 'Other' });
  env.h.get(b).endNotified = true;
  env.h._save();
  env.restart();
  assert.strictEqual(env.h.get(a).state, 'cancelled');
  assert.strictEqual(env.h.get(b).state, 'interrupted');
  assert.strictEqual(env.notices.length, 0);
});

test('a delivered or delivering report is never duplicated by a resume', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.h.get(id).report = { kind: 'finished', state: 'delivering', attempts: 0, deliveredAt: null };
  env.h._save();
  env.restart();
  assert.notStrictEqual(env.h.get(id).state, 'queued');
  assert.strictEqual(env.notices.length, 0);
});

test('a linked record is unchanged by the resume rule', async () => {
  const env = setup();
  const id = await runningJob(env);
  const r = env.h.get(id);
  r.linked = { peer: 'other-install' };
  env.h._save();
  env.restart();
  assert.strictEqual(env.h.get(id).state, 'failed');
  assert.strictEqual(env.h.get(id).resumes, 0);
  assert.strictEqual(env.notices.length, 0);
});

// ---- plan limit ----
const RESET = new Date(T0 + 3600 * 1000).toISOString();

test('plan limit: waiting_plan with the reset time, resumes after reset + 60 s with the plan prompt', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: RESET, reason: 'usage limit' });
  env.turns[0].finish('I got through step 1');
  await flush();
  const r = env.h.get(id);
  assert.strictEqual(r.state, 'waiting_plan');
  assert.strictEqual(r.planWait.resetsAt, RESET);
  assert.strictEqual(r.planWait.reason, 'usage limit');
  assert.strictEqual(r.lastFull, 'I got through step 1');
  assert.strictEqual(env.notices.length, 1);
  assert.match(env.notices[0].text, /stopped because the subscription plan's usage limit was reached\. It resumes by itself when the plan resets, at \d{1,2}:\d{2} [AP]M\.$/);
  assert.strictEqual(env.h.view(r).state, 'waiting_plan');
  assert.strictEqual(env.h.list('owner-a').length, 1);
  env.limitOf = null;
  env.t = T0 + 3600 * 1000 + 59000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
  assert.strictEqual(env.turns.length, 1);
  env.t = T0 + 3600 * 1000 + 60000;
  await env.h.tick();
  assert.strictEqual(env.turns.length, 2);
  assert.match(env.turns[1].message, /usage limit was reached and has now reset/);
  assert.match(env.turns[1].message, /attempt 1 of 3/);
  assert.match(env.turns[1].message, /I got through step 1/);
  assert.strictEqual(env.h.get(id).state, 'running');
  assert.strictEqual(env.h.get(id).planWait, null);
  assert.strictEqual(env.notices.length, 2);
  assert.match(env.notices[1].text, /is resuming now that the plan has reset \(attempt 1 of 3\)\.$/);
});

test('plan limit with no reset time from the turn uses planResetFor', async () => {
  const env = setup();
  env.planReset = RESET;
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: null, reason: 'x' });
  env.turns[0].finish('');
  await flush();
  assert.strictEqual(env.h.get(id).planWait.resetsAt, RESET);
});

test('plan probe true resumes early; probes at most every 5 minutes', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  env.limitOf = null;
  await env.h.tick();
  assert.strictEqual(env.probes, 0, 'no probe right after the refusal (usage data read before it may still say open)');
  env.t += 5 * 60000;
  await env.h.tick();
  assert.strictEqual(env.probes, 1);
  env.t += 60000;
  await env.h.tick();
  env.t += 60000;
  await env.h.tick();
  assert.strictEqual(env.probes, 1, 'rate limited');
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
  env.t += 3 * 60000;
  env.planOk = true;
  await env.h.tick();
  assert.strictEqual(env.probes, 2);
  assert.strictEqual(env.h.get(id).state, 'running');
  assert.strictEqual(env.h.get(id).resumes, 1);
  assert.strictEqual(env.turns.length, 2);
});

test('unknown reset: gives up after 24 h with an interrupted report', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: null, reason: 'x' });
  env.turns[0].finish('some words');
  await flush();
  assert.strictEqual(env.h.get(id).planWait.resetsAt, null);
  assert.doesNotMatch(env.notices[0].text, /, at /);
  env.limitOf = null;
  env.t += 24 * 3600 * 1000 - 1000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
  env.t += 2000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'interrupted');
  await env.h.tick();
  assert.strictEqual(env.delivered.length, 1);
  assert.match(env.delivered[0].message, /It waited 24 hours for the subscription plan to reset and was not resumed\./);
  assert.match(env.delivered[0].message, /some words/);
});

test('plan limit with resumes used up: finished with the stop line', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.h.get(id).resumes = 3;
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('all I have');
  await flush();
  assert.strictEqual(env.h.get(id).state, 'done');
  assert.strictEqual(env.notices.length, 0);
  await env.h.tick();
  assert.match(env.delivered[0].message, /\[Hand-off finished\]/);
  assert.match(env.delivered[0].message, /It stopped because the subscription plan's usage limit was reached\./);
});

test('plan limit with autoResume off: finished with the stop line', async () => {
  const env = setup();
  env.auto = false;
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('words');
  await flush();
  assert.strictEqual(env.h.get(id).state, 'done');
  await env.h.tick();
  assert.match(env.delivered[0].message, /usage limit was reached\./);
});

test('cancel during waiting_plan: cancelled, never resumes', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('x');
  await flush();
  env.limitOf = null;
  env.h.cancel({ caller: 'owner-a', id });
  assert.strictEqual(env.h.get(id).state, 'cancelled');
  env.planOk = true;
  env.t += 2 * 3600 * 1000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'cancelled');
  assert.strictEqual(env.turns.length, 1);
});

test('waiting_plan survives a restart and then resumes at reset + 60 s', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('x');
  await flush();
  env.limitOf = null;
  env.restart();
  const r = env.h.get(id);
  assert.strictEqual(r.state, 'waiting_plan');
  assert.strictEqual(r.resumes, 0);
  assert.strictEqual(r.planWait.resetsAt, RESET);
  assert.strictEqual(env.notices.length, 1);
  env.t = T0 + 3600 * 1000 + 60000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'running');
  assert.strictEqual(env.turns.length, 2);
});

test('a 503 on a resume start keeps the resume prompt for the retry', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.restart();
  env.t += 20000;
  const e = new Error('busy'); e.status = 503;
  env.startError = e;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'queued');
  assert.strictEqual(env.h.get(id).resumeWhy, 'restart');
  env.startError = null;
  await env.h.tick();
  assert.match(env.turns[env.turns.length - 1].message, /the hub restarted/);
});

// ---- review r1 fixes ----
const { noticeAllowed } = require('../lib/hand-offs');

test('model binding: a resume is not started when the target now runs on another model', async () => {
  const m = { v: 'claude-sdk/sonnet' };
  const env = setup({ modelOf: () => m.v });
  const id = await runningJob(env);
  assert.strictEqual(env.h.get(id).stepModel, 'claude-sdk/sonnet');
  env.restart();
  m.v = 'claude-sdk/opus';
  env.t = T0 + 20000;
  const before = env.turns.length;
  await env.h.tick();
  const r = env.h.get(id);
  assert.strictEqual(env.turns.length, before);
  assert.strictEqual(r.state, 'interrupted');
  assert.strictEqual(r.report.cause, 'restart');
  assert.match(r.report.line, /now runs on a different model \(claude-sdk\/opus\) than when the work started \(claude-sdk\/sonnet\), so it was not resumed by itself\./);
  assert.ok(env.cancelled.includes(id));
});

test('model binding: the same model still resumes', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.restart();
  env.t = T0 + 20000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'running');
});

const UNKNOWN_LINE = /The model its agent ran on when the work started is not known, so it was not resumed by itself\./;

test('model binding fails closed: the model now is not known -> not resumed', async () => {
  const m = { v: 'claude-sdk/sonnet' };
  const env = setup({ modelOf: () => m.v });
  const id = await runningJob(env);
  env.restart();
  m.v = null;
  env.t = T0 + 20000;
  const before = env.turns.length;
  await env.h.tick();
  assert.strictEqual(env.turns.length, before);
  assert.strictEqual(env.h.get(id).state, 'interrupted');
  assert.match(env.h.get(id).report.line, UNKNOWN_LINE);
});

test('model binding fails closed: modelOf throws -> not resumed', async () => {
  const m = { bad: false };
  const env = setup({ modelOf: () => { if (m.bad) throw new Error('boom'); return 'claude-sdk/sonnet'; } });
  const id = await runningJob(env);
  env.restart();
  m.bad = true;
  env.t = T0 + 20000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'interrupted');
  assert.match(env.h.get(id).report.line, UNKNOWN_LINE);
});

test('model binding fails closed: the record has no stepModel -> not resumed', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.h.get(id).stepModel = null;
  env.h._save();
  env.restart();
  env.t = T0 + 20000;
  const before = env.turns.length;
  await env.h.tick();
  assert.strictEqual(env.turns.length, before);
  assert.strictEqual(env.h.get(id).state, 'interrupted');
  assert.match(env.h.get(id).report.line, UNKNOWN_LINE);
});

test('model binding: a plan-limit resume also fails closed without a known model', async () => {
  const m = { v: 'claude-sdk/sonnet' };
  const env = setup({ modelOf: () => m.v });
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  env.limitOf = null;
  m.v = null;
  env.t = T0 + 3600 * 1000 + 60000;
  await env.h.tick();
  assert.strictEqual(env.turns.length, 1);
  assert.strictEqual(env.h.get(id).state, 'interrupted');
  assert.match(env.h.get(id).report.line, UNKNOWN_LINE);
});

test('turn.model() is kept as stepRan only; the resume compares configured models', async () => {
  const env = setup({
    startTurn: async (agent, message, extra) => {
      const turn = { agent, message, origin: extra.origin };
      turn.done = new Promise((res) => { turn.finish = res; });
      env.turns.push(turn);
      return { done: turn.done, limit: () => (env.limitOf ? env.limitOf(turn) : null), model: () => 'claude-sonnet-x' };
    },
  });
  const id = await runningJob(env);
  assert.strictEqual(env.h.get(id).stepModel, 'claude-sdk/sonnet', 'the configured model at admission');
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  assert.strictEqual(env.h.get(id).stepRan, 'claude-sonnet-x');
  assert.strictEqual(env.h.get(id).stepModel, 'claude-sdk/sonnet');
  env.limitOf = null;
  env.t = T0 + 3600 * 1000 + 60000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'running');
  assert.strictEqual(env.h.get(id).resumes, 1);
  assert.strictEqual(env.turns.length, 2);
});

test('model binding: a turn that reports no model keeps the configured one', async () => {
  const env = setup({
    startTurn: async (agent, message, extra) => {
      const turn = { agent, message, origin: extra.origin };
      turn.done = new Promise((res) => { turn.finish = res; });
      env.turns.push(turn);
      return { done: turn.done, limit: () => (env.limitOf ? env.limitOf(turn) : null), model: () => null };
    },
  });
  const id = await runningJob(env);
  assert.strictEqual(env.h.get(id).stepModel, 'claude-sdk/sonnet');
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  assert.ok(env.h.get(id).stepRan === undefined || env.h.get(id).stepRan === null);
  assert.strictEqual(env.h.get(id).stepModel, 'claude-sdk/sonnet');
  env.limitOf = null;
  env.t = T0 + 3600 * 1000 + 60000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'running');
  assert.strictEqual(env.h.get(id).resumes, 1);
});

test('notice meta carries the caller stamp; noticeAllowed compares it', async () => {
  const env = setup({ stampOf: (n) => 'box:' + n });
  await runningJob(env);
  env.restart();
  assert.strictEqual(env.notices[0].meta.callerStamp, 'box:owner-a');
  assert.strictEqual(env.notices[0].meta.kind, 'hand_off_resume');
  assert.strictEqual(noticeAllowed({ callerStamp: 'box:a' }, 'box:a'), true);
  assert.strictEqual(noticeAllowed({ callerStamp: 'box:a' }, 'box:b'), false);
  assert.strictEqual(noticeAllowed({ callerStamp: 'box:a' }, null), false);
  assert.strictEqual(noticeAllowed({ callerStamp: null }, null), false);
});

test('a record without a caller stamp sends no notice (the rule sdk-chat applies)', async () => {
  assert.strictEqual(noticeAllowed({ callerStamp: null, kind: 'hand_off_resume' }, 'box:a'), false);
  assert.strictEqual(noticeAllowed({ kind: 'hand_off_resume' }, 'box:a'), false);
  assert.strictEqual(noticeAllowed({}, 'x'), false);
  assert.strictEqual(noticeAllowed(null, 'x'), false);
  assert.strictEqual(noticeAllowed({ callerStamp: 'box:a' }, 'box:a'), true);
});

test('probe freshness: the probe is told when the plan refused (since)', async () => {
  const seen = [];
  const env = setup({ planAvailable: (a, o) => { seen.push(o); return true; } });
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: null, reason: 'x' });
  env.turns[0].finish('x');
  await flush();
  env.limitOf = null;
  env.t = T0 + 5 * 60000;
  await env.h.tick();
  assert.deepStrictEqual(seen, [{ since: T0 }]);
  assert.strictEqual(env.h.get(id).state, 'running');
});

test('setting turned off while waiting for the plan: interrupted, never started', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: RESET, reason: 'x' });
  env.turns[0].finish('x');
  await flush();
  env.auto = false;
  env.t = T0 + 3600 * 1000 + 60000;
  await env.h.tick();
  const r = env.h.get(id);
  assert.strictEqual(r.state, 'interrupted');
  assert.strictEqual(r.report.cause, 'plan');
  assert.strictEqual(r.report.line, 'Resuming by itself was turned off while it waited for the plan.');
  assert.strictEqual(env.turns.length, 1);
});

test('setting turned off before a queued restart resume starts: interrupted, never started', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.restart();
  env.auto = false;
  env.t = T0 + 20000;
  await env.h.tick();
  const r = env.h.get(id);
  assert.strictEqual(r.state, 'interrupted');
  assert.strictEqual(r.report.cause, 'restart');
  assert.strictEqual(r.report.line, 'Resuming by itself was turned off before it restarted.');
  assert.strictEqual(env.turns.length, 1);
});

test('second restart with the setting off: the queued resume is interrupted, never started', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.restart();
  assert.strictEqual(env.h.get(id).state, 'queued');
  env.auto = false;
  env.restart();
  env.t = T0 + 60000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'interrupted');
  assert.strictEqual(env.turns.length, 1);
});

// ---- r2: a reset time must be newer than the refusal ----
test('plan limit: a cached reset older than the refusal is unknown; the wait goes on', async () => {
  const env = setup();
  env.planReset = new Date(T0 - 3600 * 1000).toISOString();   // the window that already reset
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: null, reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
  assert.strictEqual(env.h.get(id).planWait.resetsAt, null);
  env.limitOf = null;
  env.t = T0 + 120000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan', 'not resumed at the next tick');
  assert.strictEqual(env.turns.length, 1);
  assert.strictEqual(env.h.get(id).planWait.resetsAt, null);
});

test('plan limit: a refusal that names a reset time already past is unknown too', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: new Date(T0 - 1000).toISOString(), reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
  assert.strictEqual(env.h.get(id).planWait.resetsAt, null);
  env.limitOf = null;
  env.t = T0 + 120000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
});

test('plan limit: a cached reset that was old at the refusal is not taken up by a later tick either', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: null, reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  env.limitOf = null;
  env.planReset = new Date(T0 - 1000).toISOString();
  env.t = T0 + 120000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
  assert.strictEqual(env.h.get(id).planWait.resetsAt, null);
});

test('plan limit: a cached reset newer than the refusal resumes after reset + 60 s', async () => {
  const env = setup();
  env.planReset = new Date(T0 + 1800 * 1000).toISOString();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: null, reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  assert.strictEqual(env.h.get(id).planWait.resetsAt, env.planReset);
  env.limitOf = null;
  env.t = T0 + 1800 * 1000 + 59000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
  env.t = T0 + 1800 * 1000 + 60000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'running');
  assert.strictEqual(env.turns.length, 2);
});

test('plan limit: a stale cached reset is replaced when usage data later shows a newer one', async () => {
  const env = setup();
  env.planReset = new Date(T0 - 1000).toISOString();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: null, reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  env.limitOf = null;
  env.planReset = new Date(T0 + 600 * 1000).toISOString();
  env.t = T0 + 1000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).planWait.resetsAt, env.planReset);
});

// ---- round 3 ----

test('r3: the model is bound at dispatch: a change during the _invalid await interrupts the resume', async () => {
  const m = { v: 'claude-sdk/sonnet', flip: false };
  const env = setup({ modelOf: () => m.v, mayTarget: async () => { if (m.flip) m.v = 'claude-sdk/opus'; return true; } });
  const id = await runningJob(env);
  env.restart();
  m.flip = true;   // the early check in the tick still sees the old model; the change lands during the dispatch checks
  env.t = T0 + 20000;
  const before = env.turns.length;
  await env.h.tick();
  const r = env.h.get(id);
  assert.strictEqual(env.turns.length, before, 'startTurn was never called');
  assert.strictEqual(r.state, 'interrupted');
  assert.match(r.report.line, /now runs on a different model \(claude-sdk\/opus\)/);
});

test('r3: stepModel is saved with state running before startTurn resolves', async () => {
  const dataDir = tmp();
  const env = setup({ startTurn: () => new Promise(() => {}) });
  env.opts.dataDir = dataDir; env.h.stop(); env.h = new HandOffs(env.opts);
  const v = await mk(env);
  env.h.tick();   // never settles: startTurn never resolves
  await flush(); await flush();
  const h2 = new HandOffs({ ...env.opts });
  const r = h2.get(v.id);
  assert.strictEqual(r.state, 'running');
  assert.strictEqual(r.stepModel, 'claude-sdk/sonnet');
});

test('r3: startTurn gets expectModel (the model bound at dispatch)', async () => {
  const seen = [];
  const env = setup({ startTurn: async (agent, message, extra) => { seen.push(extra); return { done: new Promise(() => {}) }; } });
  await mk(env);
  await env.h.tick();
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].expectModel, 'claude-sdk/sonnet');
});

test('r3: a stored reset time not after the wait began is dropped, no resume without a fresh observation', async () => {
  const env = setup();
  const id = await runningJob(env);
  env.limitOf = () => ({ resetsAt: new Date(T0 + 600 * 1000).toISOString(), reason: 'x' });
  env.turns[0].finish('part');
  await flush();
  const r = env.h.get(id);
  assert.strictEqual(r.state, 'waiting_plan');
  r.planWait.resetsAt = new Date(r.planWait.since - 5000).toISOString();   // stored value not after since
  env.limitOf = null;
  env.t = T0 + 120000;
  await env.h.tick();
  assert.strictEqual(env.h.get(id).state, 'waiting_plan');
  assert.strictEqual(env.h.get(id).planWait.resetsAt, null);
  assert.strictEqual(env.turns.length, 1);
});

test('r4: the dispatch model check refuses an unknown model now, and any mismatch', () => {
  const { dispatchModelOk } = require('../lib/hand-offs');
  assert.strictEqual(dispatchModelOk(null, null), true);
  assert.strictEqual(dispatchModelOk('claude-sdk/sonnet', 'claude-sdk/sonnet'), true);
  assert.strictEqual(dispatchModelOk('claude-sdk/sonnet', null), false);
  assert.strictEqual(dispatchModelOk('claude-sdk/sonnet', undefined), false);
  assert.strictEqual(dispatchModelOk('lmstudio/local-a', 'claude-sdk/opus'), false);
});

test('r4: sdk-chat startTurn uses dispatchModelOk for its last model check', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(src.includes("if (!require('./hand-offs').dispatchModelOk(expectModel, nowModel))"));
  assert.ok(!src.includes("typeof nowModel === 'string' && nowModel !== expectModel"));
});
