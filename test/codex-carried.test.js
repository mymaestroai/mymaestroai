'use strict';
// Codex: interjections carried into a turn (taken from the next-turn store) go back to the store when the turn ends before Codex
// received the prompt (a failure while the turn is set up), so none is lost; once Codex received them they are acknowledged at the
// turn's end even when no text was saved. Source pins on lib/sdk-chat.js streamViaCodex (the settler itself: test/restart-hold.test.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
const start = SRC.search(/async function streamViaCodex\s*\(/);
const body = SRC.slice(start, SRC.indexOf('sendSSEDone(res);', SRC.indexOf('const carried = ephemeral', start)) + 20);

// Changed on purpose (S3 review): "Codex received the prompt" is no longer set before the model call; only Codex's own first sign
// sets it (the behaviour itself: test/restart-hold.test.js D3, against a stand-in codex exec).
test('streamViaCodex marks the prompt received only on Codex\'s own first sign, on both paths (app-server and codex exec)', () => {
  assert.ok(start > 0, 'streamViaCodex found');
  assert.match(body, /let carriedHandedOver = false;/);
  // one setter, also on the settler (for a turn that throws past its end)
  assert.match(body, /const codexReceived = \(\) => \{ if \(!carriedHandedOver\) carriedHandedOver = carriedSettle\.received = true; \};/);
  assert.strictEqual((body.match(/carriedHandedOver = carriedSettle\.received = true/g) || []).length, 1, 'nowhere else: never set before the model call');
  assert.doesNotMatch(body, /turnCount\+\+;\n\s+carriedHandedOver/, 'not at the hand-over any more');
  // app-server: the turn started (onStarted), or a completed turn
  assert.match(body, /onStarted: \(\) => \{ codexReceived\(\); pump\.start\(\); \},/);
  assert.match(body, /if \(r\.status === 'completed' && !rs\.turnError\) codexReceived\(\);/);
  // both transports: the first event (an error event excepted); exec: turn.started, or a run that exited 0
  assert.match(body, /const handleAction = \(a, rs\) => \{\n\s+if \(a\.kind !== 'error'\) codexReceived\(\);/);
  assert.match(body, /if \(ev && ev\.type === 'turn\.started'\) codexReceived\(\);/);
  assert.match(body, /if \(result\.code === 0 && !rs\.turnError\) codexReceived\(\);/);
});

test('streamViaCodex settles the carried items in its finally: handed over -> acknowledged, else put back (before the leftovers are stashed)', () => {
  assert.match(body, /const carriedSettle = carriedSettler\(agentName, carried\);/);
  assert.match(body, /if \(options\.carriedBox\) options\.carriedBox\.settler = carriedSettle;/);
  // carriedAcked only after the write succeeded
  assert.match(body, /ackCarried = \(\) => \{ if \(carriedAcked \|\| !carriedHandedOver\) return; if \(carriedSettle\.ack\(\)\) carriedAcked = true; \};/);
  const i = body.indexOf('if (carried.length > 0) {\n      try { await carriedSettle.settle(carriedHandedOver);');
  assert.ok(i > 0, 'settle branch found');
  assert.match(body.slice(i, i + 400), /catch \(e\)/, 'a failed settle is logged, never thrown');
  assert.ok(i < body.indexOf('const missed = drainInterjections(agentName);'), 'in the finally block, before the leftovers');
  assert.ok(body.lastIndexOf('} finally {', i) > body.indexOf('const carried = ephemeral'), 'inside the turn\'s finally');
  // the put-back itself (one write: out of the in-flight list, into pending) lives in the settler
  const s = SRC.slice(SRC.search(/function carriedSettler\s*\(/));
  assert.match(s.slice(0, 3000), /sdkInterject\.putBack\(agent, items\)/);
  assert.match(s.slice(0, 3000), /scheduleHeldDelivery\(agent\)/);
});
