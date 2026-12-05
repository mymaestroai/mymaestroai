'use strict';
// localBusy (this page's own "replying" guess) must lose to the hub's status: a stale entry never shows "Replying".
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const mobile = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');

function fnSrc(src, header) {
  const i = src.indexOf(header);
  assert.ok(i >= 0, header + ' present');
  let d = 0, j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}' && --d === 0) return src.slice(i, k + 1);
  }
  throw new Error('unbalanced');
}
const has = (src, h) => src.includes(h);
const stale = has(app, 'function localBusyStale(')
  ? new Function(`${fnSrc(app, 'function localBusyStale(')}; return localBusyStale;`.replace('function localBusyStale', 'const LOCAL_BUSY_GRACE_MS = 30000; function localBusyStale'))()
  : null;

const NOW = Date.parse('2026-12-02T20:00:00Z');
const old = new Date(NOW - 10 * 3600e3).toISOString();
const fresh = new Date(NOW - 5000).toISOString();

test('localBusyStale rules', () => {
  assert.ok(stale, 'localBusyStale exists');
  assert.strictEqual(stale(old, { busy: false }, false, NOW), true, 'idle + no stream + old: stale');
  assert.strictEqual(stale(fresh, { busy: false }, false, NOW), false, 'within the grace: kept');
  assert.strictEqual(stale(old, { busy: true }, false, NOW), false, 'server busy: kept');
  assert.strictEqual(stale(old, { busy: false, pendingQuestion: true }, false, NOW), false, 'question: kept');
  assert.strictEqual(stale(old, { busy: false }, true, NOW), false, 'live stream: kept');
  assert.strictEqual(stale(old, undefined, false, NOW), true, 'no server status + old: stale');
  assert.strictEqual(stale(fresh, undefined, false, NOW), false, 'no server status, fresh: kept');
  assert.strictEqual(stale(old, undefined, true, NOW), false, 'live stream, no status: kept');
});

test('the bug: a 10 h old localBusy entry with the hub idle never reads "Replying to your message"', () => {
  const body = ['LOCAL_BUSY_GRACE_MS', 'localBusyStale', 'hasLiveStream', 'localBusySweep', 'localBusyHas']
    .map(n => n === 'LOCAL_BUSY_GRACE_MS' ? 'const LOCAL_BUSY_GRACE_MS = 30000;' : (has(app, `function ${n}(`) ? fnSrc(app, `function ${n}(`) : '')).join('\n')
    + '\n' + fnSrc(app, 'function agentDoingNow(') + '\nreturn agentDoingNow;';
  const localBusy = new Map([['forge', old]]);
  const agentStatus = { forge: { busy: false, busySince: null, activity: null, pendingQuestion: false } };
  const RealDate = Date;
  const FakeDate = class extends RealDate { constructor(...a) { super(...(a.length ? a : [NOW])); } static now() { return NOW; } };
  const f = new Function('agentStatus', 'busyRun', 'localBusy', 'chats', 'Date', 'chatViewBusyText', 'chatViewWaiting', 'chatViewStep', 'chatViewStepsNewest', 'agentSteps', 'agentDisplayName', body)(
    agentStatus, {}, localBusy, {}, FakeDate, () => 'Working', () => '', () => '', () => null, {}, (n) => n);
  assert.notStrictEqual(f('forge').words, 'Replying to your message');
  assert.strictEqual(localBusy.has('forge'), false, 'the stale entry is swept');
  // a live stream keeps it
  const lb2 = new Map([['forge', old]]);
  const g = new Function('agentStatus', 'busyRun', 'localBusy', 'chats', 'Date', 'chatViewBusyText', 'chatViewWaiting', 'chatViewStep', 'chatViewStepsNewest', 'agentSteps', 'agentDisplayName', body)(
    agentStatus, {}, lb2, { c1: { agent: 'forge', controller: {} } }, FakeDate, () => 'Working', () => '', () => '', () => null, {}, (n) => n);
  assert.strictEqual(g('forge').words, 'Replying to your message');
});

test('app.js sweeps on every status refresh and on wake; readers use the guarded check', () => {
  assert.ok(/agentStatus\[name\] = next;\s*\n\s*if \(typeof localBusySweep === 'function'\) localBusySweep\(\)/.test(app), 'setAgentLive sweeps');
  assert.strictEqual((app.match(/localBusyHas\(/g) || []).length, 4, 'agentDoingNow, busyCardState, bgAgentCount read through the guarded check (plus the definition)');
  assert.ok(/function resync\([\s\S]*?pollAgentStatus\(\)/.test(app), 'wake/reconnect polls the status');
});

test('mobile.js keeps no local busy marker: its busy list comes from open streams only', () => {
  assert.ok(!/\blocalBusy\s*=\s*new Map/.test(mobile), 'no localBusy map on the phone');
  assert.ok(has(mobile, 'activeBusyFrom(live, new Map([...streams.keys()].map(n => [n, null])), agents.map(a => a.name))'), 'busy list from open streams');
  assert.ok(app.includes("'Replying to your message'") && mobile.includes("'Replying to your message'"), 'same words');
});
