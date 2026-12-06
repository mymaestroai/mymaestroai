'use strict';
// Review r3: a cancel that arrives while the linked send still waits for the other install's task id. The id, link and caller are kept
// together with the pending cancel in ONE save once the id arrives, a failed remote cancel stays pending across a restart and the tick
// retries it. Runs in a throwaway folder / the isolated install; the real data/ folder is never touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('linked-handoff-cancel-early-iso-');
const ALIAS = 'ln_0123456789';
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'owner_lead', model: 'claude-sdk/default', category: 'primary', box: 'bx-lead' },
  { name: ALIAS, display: 'Pip', model: 'peer/peer-a', category: 'linked', box: 'bx-ln' },
]));
const sdk = require(path.join(ISO.lib, 'sdk-chat'));
const L = sdk.__linked;
const TASK = 'b'.repeat(32);
const T0 = Date.parse('2026-12-03T12:00:00Z');
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const temps = [];
test.after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

test('r3 (1): a hand-off cancelled before its task id is known keeps the id, link, caller and the pending cancel; a failed cancel is retried by the tick after a restart', async () => {
  const rv = { name: ALIAS, display: 'Pip', category: 'linked', linked: { id: 'linked:link-aaaaaa/pip', linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a', state: 'idle', level: 'work' } };
  const la = { list: () => [rv], get: (n) => (n === ALIAS ? rv : null), isLinked: (n) => n === ALIAS, contextFor: () => null, setContext() {}, mayAsk: () => false, sharedWith: () => [], onChange: () => () => {} };
  const m = new EventEmitter(); m.routeOf = () => null; m.calls = []; m.mode = 'fail';
  m.cancelRemote = async (...a) => { m.calls.push(a); if (m.mode === 'fail') { const e = new Error('no session'); e.code = 'unavailable'; throw e; } return {}; };
  L.setTest({ la, messenger: m });
  const runner = sdk.__followUps.getHandOffRunner();
  const dir = runner.dataDir;
  let clock = Date.now();
  const realNow = runner.now; runner.now = () => clock;
  const realStamp = runner.stampOf; runner.stampOf = null;   // the throwaway records carry no caller stamp
  const stateOf = (id) => { const d = JSON.parse(fs.readFileSync(path.join(dir, 'hand-offs.json'), 'utf8')); return ((Array.isArray(d.items) ? d.items : Object.values(d.items)).find((x) => x.id === id) || {}); };
  try {
    runner.items.set('ho-e1', { id: 'ho-e1', caller: 'owner_lead', target: ALIAS, topic: 'Build it', brief: 'b', state: 'running', notes: [], turns: 1, createdAt: clock, startedAt: clock,
      linked: { linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a' } });
    runner.cancel({ caller: 'owner_lead', id: 'ho-e1' });   // no task id yet: nothing to cancel remotely
    assert.equal(runner.get('ho-e1').state, 'cancelled');
    assert.equal(runner.get('ho-e1').linkCancel, undefined);
    // the id arrives: ONE save holds the id, link, caller and the pending cancel
    assert.equal(runner.linkTaskKnownCancelled('ho-e1', { linkId: 'link-aaaaaa', taskId: TASK, caller: 'agent:owner_lead' }), true);
    const s = stateOf('ho-e1');
    assert.equal(s.state, 'cancelled'); assert.equal(s.linkTask, TASK); assert.equal(s.linkId, 'link-aaaaaa'); assert.equal(s.linkCaller, 'agent:owner_lead');
    assert.deepEqual(Object.keys(s.linkCancel).sort(), ['at', 'lastTry', 'tries']); assert.equal(s.linkCancel.tries, 0);
    // the first try (what handleLinkedTurn does through the same hook) fails: stays pending
    runner.retryLinkCancel(runner.get('ho-e1')); await tick(30);
    assert.equal(m.calls.length, 1);
    assert.deepEqual(m.calls[0], ['link-aaaaaa', TASK, 'agent:owner_lead']);
    assert.ok(runner.get('ho-e1').linkCancel, 'still pending after the failure');
    // a restart: a fresh runner from the state file
    const { HandOffs } = require('../lib/hand-offs');
    const b = new HandOffs({ dataDir: dir, log: () => {}, pollMs: 1000000, now: () => clock });
    const rb = b.get('ho-e1');
    assert.equal(rb.state, 'cancelled'); assert.equal(rb.linkTask, TASK); assert.equal(rb.linkId, 'link-aaaaaa'); assert.equal(rb.linkCaller, 'agent:owner_lead');
    assert.ok(rb.linkCancel);
    b.stop();
    // the tick after 30 s retries through the hook; the link is back: success clears the mark
    m.mode = 'ok'; clock += 31000; await runner.tick(); await tick(30);
    assert.equal(m.calls.length, 2, 'retried by the tick');
    assert.equal(runner.get('ho-e1').linkCancel, undefined);
    assert.equal(stateOf('ho-e1').linkCancel, undefined);
    // refused for anything but a cancelled linked record without a task id
    assert.equal(runner.linkTaskKnownCancelled('ho-e1', { linkId: 'link-aaaaaa', taskId: 'c'.repeat(32), caller: 'x' }), false, 'a task is already known');
    runner.items.set('ho-e2', { id: 'ho-e2', caller: 'owner_lead', target: ALIAS, state: 'running', notes: [], linked: { linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a' } });
    assert.equal(runner.linkTaskKnownCancelled('ho-e2', { linkId: 'link-aaaaaa', taskId: TASK, caller: 'x' }), false, 'not cancelled');
  } finally { runner.now = realNow; runner.stampOf = realStamp; runner.items.clear(); L.setTest(null); }
});

test('r5: the first save and the first remote cancel both fail: the next tick still retries the same task, and a later good save persists it', async () => {
  const rv = { name: ALIAS, display: 'Pip', category: 'linked', linked: { id: 'linked:link-bbbbbb/pip', linkId: 'link-bbbbbb', slug: 'pip', peer: 'peer-b', state: 'idle', level: 'work' } };
  const la = { list: () => [rv], get: (n) => (n === ALIAS ? rv : null), isLinked: (n) => n === ALIAS, contextFor: () => null, setContext() {}, mayAsk: () => false, sharedWith: () => [], onChange: () => () => {} };
  const m = new EventEmitter(); m.routeOf = () => null; m.calls = []; m.codes = []; m.mode = 'fail';
  m.cancelRemote = async (...a) => { m.calls.push(a); if (m.mode === 'fail') { const e = new Error('no session'); e.code = 'unavailable'; m.codes.push(e.code); throw e; } return {}; };
  L.setTest({ la, messenger: m });
  const runner = sdk.__followUps.getHandOffRunner();
  const dir = runner.dataDir;
  let clock = Date.now();
  const realNow = runner.now; runner.now = () => clock;
  const realStamp = runner.stampOf; runner.stampOf = null;   // the throwaway records carry no caller stamp
  const realSave = runner._save;
  const stateOf = (id) => { const d = JSON.parse(fs.readFileSync(path.join(dir, 'hand-offs.json'), 'utf8')); return ((Array.isArray(d.items) ? d.items : Object.values(d.items)).find((x) => x.id === id) || {}); };
  try {
    runner.items.set('ho-f1', { id: 'ho-f1', caller: 'owner_lead', target: ALIAS, topic: 'Build it', brief: 'b', state: 'running', notes: [], turns: 1, createdAt: clock, startedAt: clock,
      linked: { linkId: 'link-bbbbbb', slug: 'pip', peer: 'peer-b' } });
    runner.cancel({ caller: 'owner_lead', id: 'ho-f1' });   // no task id yet: nothing to cancel remotely
    assert.equal(runner.get('ho-f1').state, 'cancelled');
    // the id arrives together with the pending cancel, but the first save fails
    runner._save = function () { return false; };
    assert.equal(runner.linkTaskKnownCancelled('ho-f1', { linkId: 'link-bbbbbb', taskId: TASK, caller: 'agent:owner_lead' }), false, 'the failed save makes the call report the failure');
    runner._save = realSave;   // the failure was the one inside linkTaskKnownCancelled; everything after it goes through
    const r = runner.get('ho-f1');
    assert.equal(r.linkTask, TASK); assert.equal(r.linkId, 'link-bbbbbb'); assert.equal(r.linkCaller, 'agent:owner_lead');
    assert.ok(r.linkCancel, 'the pending cancel is kept in memory after the failed save');
    assert.equal(stateOf('ho-f1').linkTask, undefined, 'the failed save did not reach the file');
    // the first remote cancel (the same hook the tick uses) rejects with code unavailable
    runner.retryLinkCancel(r); await tick(30);
    assert.equal(m.calls.length, 1);
    assert.deepEqual(m.calls[0], ['link-bbbbbb', TASK, 'agent:owner_lead']);
    assert.deepEqual(m.codes, ['unavailable']);
    assert.ok(runner.get('ho-f1').linkCancel, 'still pending after the failed remote cancel');
    // the retry's own save went through: a fresh runner from the state file has the task, link and caller (before the clear)
    const { HandOffs } = require('../lib/hand-offs');
    const b = new HandOffs({ dataDir: dir, log: () => {}, pollMs: 1000000, now: () => clock });
    const rb = b.get('ho-f1');
    assert.equal(rb.state, 'cancelled'); assert.equal(rb.linkTask, TASK); assert.equal(rb.linkId, 'link-bbbbbb'); assert.equal(rb.linkCaller, 'agent:owner_lead');
    assert.ok(rb.linkCancel, `the retry's save persisted the pending cancel`);
    b.stop();
    // 31 s later the tick retries the same task (no new peer update involved); the cancel now succeeds and clears the mark
    m.mode = 'ok'; clock += 31000; await runner.tick(); await tick(30);
    assert.equal(m.calls.length, 2, 'the next tick retried');
    assert.deepEqual(m.calls[1], ['link-bbbbbb', TASK, 'agent:owner_lead'], 'the same link, task and caller');
    assert.equal(runner.get('ho-f1').linkCancel, undefined, 'a successful cancel clears the mark');
    const s = stateOf('ho-f1');
    assert.equal(s.linkTask, TASK); assert.equal(s.linkId, 'link-bbbbbb'); assert.equal(s.linkCaller, 'agent:owner_lead');
    assert.equal(s.linkCancel, undefined);
  } finally {
    runner._save = realSave; runner.now = realNow; runner.stampOf = realStamp; runner.items.clear(); L.setTest(null);
  }
});

test('r3 (1b): source check: handleLinkedTurn, after an abort with a hand-off, keeps the cancelled record and uses requestLinkedCancel, and skips the bare call', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  const i = src.indexOf('async function handleLinkedTurn');
  const line = src.slice(i).split('\n').find((l) => /linkTaskKnownCancelled\(handOffId, \{ linkId: L\.linkId, taskId: lt\.taskId/.test(l));
  assert.ok(line, 'the call exists inside handleLinkedTurn');
  assert.match(line, /abortController\.signal\.aborted && !lt\.cancelSent/);
  assert.match(line, /lt\.cancelSent = true/);
  assert.match(line, /requestLinkedCancel\(handOffId, L\.linkId, lt\.taskId, caller\)/);
  const next = src.slice(src.indexOf(line) + line.length).split('\n').find((l) => /^\s*if \(lt\.taskId && abortController\.signal\.aborted && !lt\.cancelSent && typeof m\.cancelRemote/.test(l));
  assert.ok(next, 'the bare call follows the new line, and cancelSent makes it skip');
});

test('r3 (2): source check: the live-turn guard in noteAbortedWithoutId compares the link as well as the task', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.match(src, /lt2 && lt2\.linkId === u\.linkId && lt2\.taskId === u\.taskId\) return;/);
});
