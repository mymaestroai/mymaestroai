'use strict';
// Codex: interjections carried into a turn (taken from the next-turn store) go back to the store when the turn ends before Codex
// received the prompt (a failure while the turn is set up), so none is lost. Source pins on lib/sdk-chat.js streamViaCodex.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
const start = SRC.search(/async function streamViaCodex\s*\(/);
const body = SRC.slice(start, SRC.indexOf('sendSSEDone(res);', SRC.indexOf('const carried = ephemeral', start)) + 20);

test('streamViaCodex marks the moment the prompt goes to Codex, on both paths (app-server and codex exec)', () => {
  assert.ok(start > 0, 'streamViaCodex found');
  assert.match(body, /let carriedHandedOver = false;/);
  const marks = body.match(/turnCount\+\+;\n\s+carriedHandedOver = true;[^\n]*\n\s+setPhase\('model'\);/g) || [];
  assert.strictEqual(marks.length, 2, 'set right before each model call');
});

test('streamViaCodex puts the carried items back when the turn ended before Codex received them, before the leftovers are stashed', () => {
  const i = body.indexOf('if (!carriedHandedOver && carried.length > 0) {');
  assert.ok(i > 0, 'put-back branch found');
  assert.match(body.slice(i, i + 400), /sdkInterject\.stashUndelivered\(agentName, carried\)/);
  assert.match(body.slice(i, i + 400), /catch \(e\)/, 'a failed put-back is logged, never thrown');
  assert.ok(i < body.indexOf('const missed = drainInterjections(agentName);'), 'in the finally block, before the leftovers');
  assert.ok(body.lastIndexOf('} finally {', i) > body.indexOf('const carried = ephemeral'), 'inside the turn\'s finally');
});
