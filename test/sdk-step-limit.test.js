'use strict';
// A Claude-client reply that uses all its tool steps (the client's maxTurns) stops with error_max_turns and the
// client then exits with code 1. That used to read "The agent's process stopped unexpectedly"; it is said plainly now,
// and (setting autoContinueLimit) carried on by itself: see auto-continue-turn.test.js for the behaviour. This file pins the
// source facts that stay true: one named constant, plain words, and no second error for the same stop.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sdk = fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8');

/** The block that handles a result of subtype error_max_turns (up to the generic turn_error branch that follows it). */
function stepLimitBlock() {
  const from = sdk.indexOf("if (msg.subtype === 'error_max_turns') {");
  assert.ok(from > 0, 'the error_max_turns handler exists');
  const to = sdk.indexOf('if (autoContinuing || autoContinueStopped != null) {', from);
  assert.ok(to > from, 'the handler is followed by the no-error branch');
  return sdk.slice(from, to);
}

test('the step limit is one named constant, passed to the client', () => {
  assert.match(sdk, /^const CLIENT_MAX_TURNS = 200;/m);
  assert.match(sdk, /maxTurns: CLIENT_MAX_TURNS,/);
  assert.doesNotMatch(sdk, /maxTurns: \d/);
});

test('error_max_turns is reported in plain words, kept in the reply, and is not called a crash', () => {
  const r = stepLimitBlock();
  assert.match(r, /stepLimitHit = true;/);
  // every way the stop is said uses the constant, never a literal 200
  assert.match(r, /Stopped at the step limit\.\*\* This reply used all \$\{CLIENT_MAX_TURNS\} tool steps/);
  assert.match(r, /send "continue" and it picks up where it stopped/, 'the plain Continue help, for a stop that is not carried on');
  assert.match(r, /press Continue to carry on/, 'the same help when automatic continuation is off');
  assert.match(r, /fullResponse \+= note;/, 'saved with the reply, so a reload shows it');
  assert.doesNotMatch(r, /\b200\b/, 'no literal step count: CLIENT_MAX_TURNS is the one place');
  // the client exits right after the result: that exit is the same stop, handled before the generic "stopped unexpectedly" text
  const at = sdk.indexOf('} else if (stepLimitHit) {');
  assert.ok(at > 0 && at < sdk.indexOf("The agent's process stopped unexpectedly"), 'the step-limit exit is handled before the generic "stopped unexpectedly" text');
  const c = sdk.slice(at, sdk.indexOf('} else {', at));
  assert.doesNotMatch(c, /type: 'turn_error'/, 'no second error for the same stop');
});

test('a stop that is carried on by itself, or ended by the guard, raises no turn_error and no session_interrupted', () => {
  const at = sdk.indexOf('if (autoContinuing || autoContinueStopped != null) {');
  assert.ok(at > 0);
  const branch = sdk.slice(at, sdk.indexOf('} else if (resultSignIn || signInRaised) {', at)).replace(/\/\/[^\n]*/g, '');   // code only: the comment names turn_error
  assert.doesNotMatch(branch, /turn_error/, 'the result branch for a continued or guarded stop sends no error event');
  const exit = sdk.slice(sdk.indexOf('} else if (stepLimitHit) {'), sdk.indexOf("const signedOutCrash"));
  assert.match(exit, /if \(!autoContinuing && autoContinueStopped == null\) sendSSE\(res, makeChunk\(''[^\n]*session_interrupted/, 'the thrown exit after the result adds session_interrupted only when nothing carried it on');
});
