'use strict';
// Source-level wiring checks for resuming scheduled-task turns and running consults (lib/sdk-chat.js is too big to load in a test).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
const region = (startRe, len = 6000) => { const m = startRe.exec(src); assert.ok(m, `not found: ${startRe}`); return src.slice(m.index, m.index + len); };

test('wakeAgent tracks the plan limit, hands it to the reply callback and passes expectModel into the turn', () => {
  const w = region(/^function wakeAgent\(/m, 12000);
  assert.match(w, /createLimitTracker\(\{ classify: providerPacing\.classify \}\)/);
  assert.match(w, /planLimit\.note\(j\.gateway\)/);
  assert.match(w, /reply\(chunks\.join\(''\), admitted && turnEndedOk, \{ limit: planLimit\.limit\(\) \}\)/);
  assert.match(w, /onReply\(text, ok, extra\)/);
  assert.match(w, /expectModel: meta\.expectModel/);
});

test('getScheduledTasks passes autoResume, modelOf and planResetFor', () => {
  const g = region(/^function getScheduledTasks\(/m, 2500);
  assert.match(g, /autoResume: \(\) => .*getSetting\('autoResume', true\) !== false/);
  assert.match(g, /modelOf: handOffTargetModel/);
  assert.match(g, /planResetFor: \(agent\) => require\('\.\/plan-limit'\)\.planResetFor\(handOffTargetModel\(agent\)/);
});

test('a live consult is noted when its target turn starts and cleared in a finally', () => {
  const c = region(/^async function consultViaHub\(/m, 9000);
  assert.match(c, /consultLive\.getConsultLive\(\)\.begin\(/);
  assert.match(c, /isQueueableConsult\(agentName, coordinatorName, opts\) && !linkedRecord\(agentName\)/);
  assert.match(c, /finally \{\s*if \(liveId\) \{ try \{ consultLive\.getConsultLive\(\)\.end\(liveId\)/);
  // begin happens only from the turn-started callback consultViaHubNow calls after the 409 check
  const n = region(/^function consultViaHubNow\(/m, 14000);
  assert.match(n, /opts\.onTurnStart\(\)/);
  assert.ok(n.indexOf('res.statusCode === 409') < n.indexOf('opts.onTurnStart()'), 'after the busy answer');
  assert.match(n, /expectModel: opts\.expectModel \|\| null/);
});

test('the turn checks a link-carried expectModel with the same snapshot as ctx.expectModel', () => {
  assert.match(src, /function createTurnLink\(\{[^}]*expectModel = null/);
  const link = src.indexOf('pendingTurnLinks.get(String(turn_link));\n    if (l && typeof l.expectModel');
  const check = src.indexOf('typeof ctx.expectModel');
  assert.ok(link > 0 && check > link, "the link's model is copied into ctx.expectModel before the one check");
  assert.match(src, /ctx = \{ \.\.\.\(ctx && typeof ctx === 'object' \? ctx : \{\}\), expectModel: l\.expectModel \}/);
});

test('the queue runner checks expectModel right before running, passes it on, and start-up asks leftovers again', () => {
  const d = region(/^function drainConsultQueue\(/m, 5000);
  assert.match(d, /job\.expectModel && handOffTargetModel\(job\.to\) !== job\.expectModel/);
  assert.match(d, /Not resumed: the agent's model changed since the question was asked\./);
  assert.match(d, /plainFail: true/);
  assert.match(d, /\.\.\.\(job\.expectModel \? \{ expectModel: job\.expectModel \} : \{\}\)/);
  const r = region(/^function resumeLiveConsults\(/m, 1800);
  assert.match(r, /consultLive\.resumeLeftovers\(/);
  assert.match(r, /modelOf: handOffTargetModel/);
  assert.match(src, /setTimeout\(resumeLiveConsults, 15000\)/);
});
