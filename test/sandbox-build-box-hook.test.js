'use strict';
// The sandbox image build route (server.js POST /api/sandbox/build) starts the build as a detached job. When that
// build job finishes with exit 0, the route must also make sure the codex box image is present, via a fire-and-forget
// call to ensureCodexBoxImage({ reason: 'sandbox-image' }). This test reads the server.js source and asserts the hook
// is present inside the route block and sits in a success (exit 0) path only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

// Isolate the /api/sandbox/build route block: from the route's opening `if (...)` line down to the line that answers
// the request (the jsonResponse with the job id), which is the block's last statement before the next route.
function routeBlock() {
  const startRe = /if \(pathname === '\/api\/sandbox\/build' && req\.method === 'POST'\) \{/;
  const s = SRC.indexOf('\n') === -1 ? -1 : SRC.search(startRe);
  assert.ok(s >= 0, '/api/sandbox/build route not found in server.js');
  const end = SRC.indexOf("job: job && job.id ? job.id : null", s);
  assert.ok(end >= 0, "route's answer (job id) not found after the route start");
  return SRC.slice(s, end);
}

test('route calls ensureCodexBoxImage with reason sandbox-image', () => {
  const block = routeBlock();
  assert.ok(
    block.includes('require(\'./lib/net/codex-box\').ensureCodexBoxImage') || block.includes('require("./lib/net/codex-box").ensureCodexBoxImage'),
    'no ensureCodexBoxImage call inside the /api/sandbox/build route block'
  );
  assert.ok(block.includes("reason: 'sandbox-image'") || block.includes('reason: "sandbox-image"'),
    'ensureCodexBoxImage is not called with reason: \'sandbox-image\'');
});

test('the hook fires only in the success (exit 0) path', () => {
  const block = routeBlock();
  const callIdx = block.indexOf('ensureCodexBoxImage');
  const guard = block.lastIndexOf('exitCode === 0', callIdx);
  assert.ok(guard >= 0, 'no exitCode === 0 guard before the ensureCodexBoxImage call');
  // The success guard must be the nearest such guard (nothing between it and the call that re-negates the code).
  const between = block.slice(guard, callIdx);
  assert.ok(!/!== 0|!== 0/.test(between) && !/exitCode\s*!=\s*0/.test(between),
    'something between the exitCode === 0 guard and the call negates the success check');
  // And the guard must actually read the job's recorded exit code, not something unrelated.
  assert.ok(/status\s*===\s*'finished'/.test(block) || /status\s*===\s*"finished"/.test(block),
    'the success path does not also require the job status to be finished');
});

test('the hook is fire-and-forget (cannot throw or delay the route)', () => {
  const block = routeBlock();
  const callIdx = block.indexOf('ensureCodexBoxImage');
  const callLine = block.slice(block.lastIndexOf('\n', callIdx), block.indexOf('\n', callIdx)).trim();
  assert.ok(/^try \{ Promise\.resolve\(.*ensureCodexBoxImage.*\)\.catch\(\(\) => \{\}\);\s*\} catch \{\}$/.test(callLine),
    'the ensureCodexBoxImage call is not a non-throwing fire-and-forget (try { Promise.resolve(...).catch(() => {}) } catch {})');
  // A trailing .catch on the promise and a surrounding try/catch around the fire-and-forget start.
  assert.ok(/\.catch\(\(\)\s*=>\s*\{\}\)/.test(block.slice(callIdx, callIdx + 200)), 'promise rejection is not swallowed (.catch(() => {}))');
  assert.ok(/try \{ watch\(\)/.test(block) || /try \{.*watch\(\)/.test(block),
    'the background watcher start is not wrapped in try/catch');
});
