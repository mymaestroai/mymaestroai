'use strict';
// Item 3: a linked hand-off across a hub restart: the remote task id, link and caller are kept (linkTaskKnown), a record whose task was
// never confirmed fails at start() in plain words, findByLinkTask finds only open linked records, and a cancel after the restart still
// reaches the other install. Everything runs in a throwaway folder / the isolated install; the real data/ folder is never touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('linked-handoff-restart-iso-');
const AGENTS = [
  { name: 'owner_lead', model: 'claude-sdk/default', category: 'primary', box: 'bx-lead' },
  { name: 'ln_0123456789', display: 'Pip', model: 'peer/peer-a', category: 'linked', box: 'bx-ln' },
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS));

const sdk = require(path.join(ISO.lib, 'sdk-chat'));
const L = sdk.__linked;
const { HandOffs } = require('../lib/hand-offs');
const ALIAS = 'ln_0123456789';
const TASK = 'a'.repeat(32);
const T0 = Date.parse('2026-12-03T12:00:00Z');

const temps = [];
test.after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-restart-')); temps.push(d); return d; };
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function rec(id, over = {}) {
  return { id, caller: 'owner_lead', target: ALIAS, topic: 'Build it', brief: 'b', state: 'running', notes: [], turns: 1, createdAt: T0, startedAt: T0,
    linked: { linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a' }, ...over };
}
function runnerOn(dir, items) {
  if (items) fs.writeFileSync(path.join(dir, 'hand-offs.json'), JSON.stringify({ items }));
  return new HandOffs({ dataDir: dir, log: () => {}, pollMs: 1000000, now: () => T0 + 1000 });
}
function disarm(h) { h.stop(); if (h.linkTimers) { h.linkTimers.forEach((t) => clearTimeout(t)); h.linkTimers.clear(); } }

test('item 3 (1): linkTaskKnown persists; a runner loaded from the same state file keeps the record running with the task, link, caller and an armed timer', () => {
  const dir = tmp();
  const a = runnerOn(dir, [rec('ho-1')]);
  assert.equal(a.linkTaskKnown('ho-1', { linkId: 'link-aaaaaa', taskId: TASK, caller: 'owner_lead' }), true);
  assert.equal(a.linkTaskKnown('ho-1', { linkId: 5, taskId: null, caller: {} }), true, 'non-strings are ignored');
  assert.equal(a.get('ho-1').linkTask, TASK);
  const b = runnerOn(dir);
  try {
    b.start();
    const r = b.get('ho-1');
    assert.equal(r.state, 'running');
    assert.equal(r.linkTask, TASK); assert.equal(r.linkId, 'link-aaaaaa'); assert.equal(r.linkCaller, 'owner_lead');
    assert.ok(b.linkTimers && b.linkTimers.has('ho-1'), 'timer armed');
  } finally { disarm(b); }
  // long values are cut, and a drop with no task id keeps the known one
  const long = 'x'.repeat(500);
  a.linkTaskKnown('ho-1', { linkId: long, taskId: long, caller: long });
  assert.equal(a.get('ho-1').linkTask.length, 200); assert.equal(a.get('ho-1').linkId.length, 200); assert.equal(a.get('ho-1').linkCaller.length, 200);
  a.linkTaskKnown('ho-1', { taskId: TASK });
  a.linkDropped('ho-1', { peer: 'peer-a', taskId: null, ttlMs: 60000 });
  disarm(a);
  assert.equal(a.get('ho-1').linkTask, TASK, 'a drop without a task id does not erase it');
  // not for a closed or a non-linked record
  const c = runnerOn(tmp(), [rec('ho-d', { state: 'done' }), rec('ho-p', { linked: undefined })]);
  assert.equal(c.linkTaskKnown('ho-d', { taskId: TASK }), false);
  assert.equal(c.linkTaskKnown('ho-p', { taskId: TASK }), false);
});

test('item 3 (2): a running linked record with no task id is failed at start() with the restart sentence; one with a task id keeps waiting', () => {
  const dir = tmp();
  const h = runnerOn(dir, [rec('ho-nt'), rec('ho-ok', { linkTask: TASK })]);
  try {
    h.start();
    const r = h.get('ho-nt');
    assert.equal(r.state, 'failed');
    assert.equal(r.error, "Your Maestro restarted before peer-a confirmed this hand-off, so it can't be followed from here any more. peer-a may still be working on it; if an answer comes back it shows in " + h.get('ho-nt').target + "'s chat.");
    assert.ok(!(h.linkTimers && h.linkTimers.has('ho-nt')), 'no timer for the failed one');
    assert.equal(h.get('ho-ok').state, 'running');
    assert.ok(h.linkTimers.has('ho-ok'));
  } finally { disarm(h); }
});

test('item 3 (3): findByLinkTask finds only open linked records', () => {
  const h = runnerOn(tmp(), [
    rec('ho-open', { linkTask: 't-open', linkId: 'link-aaaaaa', linkCaller: 'owner_lead' }),
    rec('ho-wait', { state: 'waiting', linkTask: 't-wait', linkId: 'link-aaaaaa', linkCaller: 'owner_lead' }),
    rec('ho-done', { state: 'done', linkTask: 't-done', linkId: 'link-aaaaaa', linkCaller: 'owner_lead' }),
    rec('ho-plain', { linkTask: 't-plain', linked: undefined, linkId: 'link-aaaaaa', linkCaller: 'owner_lead' }),
  ]);
  const w = { linkId: 'link-aaaaaa', caller: 'owner_lead' };
  assert.equal(h.findByLinkTask('t-open', w), 'ho-open');
  assert.equal(h.findByLinkTask('t-wait', w), 'ho-wait');
  assert.equal(h.findByLinkTask('t-done', w), null);
  assert.equal(h.findByLinkTask('t-plain', w), null);
  assert.equal(h.findByLinkTask('nope', w), null);
  assert.equal(h.findByLinkTask('', w), null);
  assert.equal(h.findByLinkTask(undefined, w), null);
});

function fakeMessenger() {
  const m = new EventEmitter();
  m.cancelled = [];
  m.cancelRemote = async (...a) => { m.cancelled.push(a); return {}; };
  m.routeOf = () => null;
  return m;
}

test('item 3 (4): after a restart (nothing registered in memory) the runner\'s stopTurn hook cancels over the link with the saved link id, task id and caller, once', async () => {
  const m = fakeMessenger();
  const rv = { name: ALIAS, display: 'Pip', category: 'linked', linked: { id: 'linked:link-aaaaaa/pip', linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a', state: 'idle', level: 'work' } };
  L.setTest({ la: { list: () => [rv], get: (n) => (n === ALIAS ? rv : null), isLinked: (n) => n === ALIAS, contextFor: () => null, setContext() {}, mayAsk: () => false, sharedWith: () => [], onChange: () => () => {} }, messenger: m });
  const runner = sdk.__followUps.getHandOffRunner();
  runner.items.clear();
  const id = 'ho-restart-1';
  runner.items.set(id, rec(id, { linkTask: TASK, linkId: 'link-aaaaaa', linkCaller: 'agent:owner_lead' }));   // loaded from disk: no linkedHandOffTurns entry
  runner.items.set('ho-restart-2', rec('ho-restart-2', { linkTask: TASK }));   // an older record: no link id or caller saved
  try {
    runner.stopTurn(ALIAS, id); runner.stopTurn(ALIAS, id);
    await tick(30);
    assert.deepEqual(m.cancelled, [['link-aaaaaa', TASK, 'agent:owner_lead']], 'cancelled once, with the saved ids');
    runner.stopTurn(ALIAS, 'ho-restart-2'); await tick(30);
    assert.equal(m.cancelled.length, 1, 'no saved link id or caller: nothing is sent');
  } finally { runner.items.clear(); L.setTest(null); }
});

test('item 3 (5): a linked running hand-off whose interject is refused says the note did not reach the other install; a non-linked queued note still says "Note kept for"', async () => {
  const tools = require('../lib/hand-off-tools');
  const dir = tmp();
  const h = runnerOn(dir, [rec('ho-ln-fail'), rec('ho-plain-q', { state: 'queued', linked: undefined })]);
  const interjects = [];
  h.interject = (agent, text, id) => { interjects.push([agent, id]); return false; };   // the other install does not acknowledge
  try {
    const out = await tools.runTool('hand_off_note', { id: 'ho-ln-fail', text: 'turn left' }, 'owner_lead', { runner: h });
    assert.equal(out, "The note did not reach ln_0123456789: it runs on another install and your Maestro can't reach that step right now (the link dropped or your Maestro restarted). Cancel and hand it off again if the note matters.");
    assert.deepEqual(interjects, [[ALIAS, 'ho-ln-fail']], 'the interject hook was tried once');
    const v = h.get('ho-ln-fail');
    assert.equal(v.state, 'running');
    assert.equal(h.view(v).linked, true, 'the note view carries the linked flag the tool handler checks');
    assert.equal(h.view(v).queuedNotes, 1, 'the refused note is kept for the next step');
    const out2 = await tools.runTool('hand_off_note', { id: 'ho-plain-q', text: 'still queued' }, 'owner_lead', { runner: h });
    assert.equal(out2, 'Note kept for ln_0123456789: it gets it with its next step.');
  } finally { disarm(h); }
  // the source keeps the order: the linked refusal sits on the line just before the unchanged delivered/kept line
  const src = fs.readFileSync(path.join(ISO.lib, 'hand-off-tools.js'), 'utf8');
  const i = src.indexOf('if (v.linked && !(v.state === \'running\' && !v.queuedNotes))');
  assert.ok(i > 0, 'the linked refusal guard is present in hand-off-tools.js');
  const j = src.indexOf('return v.state === \'running\' && !v.queuedNotes', i);
  assert.ok(j > i, 'the unchanged delivered/kept line follows the guard');
  assert.equal(src.slice(i, j).trim().endsWith("Cancel and hand it off again if the note matters.`;"), true, 'nothing between the guard and the original line');
});

test('item 3 (4b): source check: stopTurn falls back to the saved task, link and caller when nothing is registered', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  const i = src.indexOf('stopTurn: (agent, id) =>');
  assert.ok(i > 0);
  const body = src.slice(i, i + 2500);
  assert.match(body, /linkCancelSent/);
  assert.match(body, /requestLinkedCancel\(id, r0\.linkId, r0\.linkTask, r0\.linkCaller\)/);
  assert.match(src, /linkTaskKnown\(handOffId, \{ linkId: L\.linkId, taskId: lt\.taskId, caller \}\)/);
  assert.match(src, /findByLinkTask\(taskId, \{ linkId: result && result\.linkId, caller: destination && destination\.caller \}\)/);
});

// ---- review r1: a cancel is never lost, a task id that could not be saved says so, a late answer finds only its own hand-off ----
test('r1 (2): linkTaskKnown returns false (and logs) when the state cannot be saved', () => {
  const dir = tmp();
  const logs = [];
  const h = new HandOffs({ dataDir: dir, log: (...a) => logs.push(a.join(' ')), pollMs: 1000000, now: () => T0 + 1000 });
  h.items.set('ho-s', rec('ho-s'));
  const save = h._save; h._save = () => false;
  try { assert.equal(h.linkTaskKnown('ho-s', { linkId: 'link-aaaaaa', taskId: TASK, caller: 'owner_lead' }), false); } finally { h._save = save; }
  assert.ok(logs.some((l) => /could not save the linked task id for ho-s/.test(l)), logs.join('|'));
  assert.equal(h.linkTaskKnown('ho-s', { linkId: 'link-aaaaaa', taskId: TASK, caller: 'owner_lead' }), true);
});

test('r1 (3): findByLinkTask needs the task, link and caller to match, and exactly one record', () => {
  const k = (id, o = {}) => rec(id, { linkTask: TASK, linkId: 'link-aaaaaa', linkCaller: 'agent:a', ...o });
  const h = runnerOn(tmp(), [k('ho-a'), k('ho-b', { linkId: 'link-bbbbbb', linkCaller: 'agent:b' })]);
  assert.equal(h.findByLinkTask(TASK, { linkId: 'link-aaaaaa', caller: 'agent:a' }), 'ho-a');
  assert.equal(h.findByLinkTask(TASK, { linkId: 'link-bbbbbb', caller: 'agent:b' }), 'ho-b');
  assert.equal(h.findByLinkTask(TASK, { linkId: 'link-aaaaaa', caller: 'agent:b' }), null, 'right link, wrong caller');
  assert.equal(h.findByLinkTask(TASK, { linkId: 'link-cccccc', caller: 'agent:a' }), null);
  assert.equal(h.findByLinkTask(TASK, { caller: 'agent:a' }), null, 'no link id');
  assert.equal(h.findByLinkTask(TASK, { linkId: 'link-aaaaaa' }), null, 'no caller');
  assert.equal(h.findByLinkTask(TASK), null);
  const two = runnerOn(tmp(), [k('ho-1'), k('ho-2')]);
  assert.equal(two.findByLinkTask(TASK, { linkId: 'link-aaaaaa', caller: 'agent:a' }), null, 'two matches: ambiguous');
});

test('r1 (1): a cancel the other install could not get stays pending on the record, is retried by the tick every 30 s, and is cleared on success, on task-not-found, or dropped after the limit', async () => {
  const rv = { name: ALIAS, display: 'Pip', category: 'linked', linked: { id: 'linked:link-aaaaaa/pip', linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a', state: 'idle', level: 'work' } };
  const la = { list: () => [rv], get: (n) => (n === ALIAS ? rv : null), isLinked: (n) => n === ALIAS, contextFor: () => null, setContext() {}, mayAsk: () => false, sharedWith: () => [], onChange: () => () => {} };
  const m = new EventEmitter(); m.routeOf = () => null; m.calls = []; m.mode = 'nosession';
  m.cancelRemote = async (...a) => {
    m.calls.push(a);
    if (m.mode === 'nosession') { const e = new Error('no session'); e.code = 'unavailable'; throw e; }
    if (m.mode === 'gone') { const e = new Error('no such task'); e.code = 'not_found'; throw e; }
    return {};
  };
  L.setTest({ la, messenger: m });
  const runner = sdk.__followUps.getHandOffRunner();
  const dir = runner.dataDir;
  let clock = Date.now();
  const realNow = runner.now; runner.now = () => clock;
  const stateOf = (id) => { const d = JSON.parse(fs.readFileSync(path.join(dir, 'hand-offs.json'), 'utf8')); return (d.items.find((x) => x.id === id) || {}); };
  const mk = (id) => { runner.items.set(id, rec(id, { linkTask: TASK, linkId: 'link-aaaaaa', linkCaller: 'agent:owner_lead', createdAt: clock, startedAt: clock })); };
  try {
    // no session: pending, and saved to the state file
    mk('ho-c1');
    runner.stopTurn(ALIAS, 'ho-c1'); await tick(30);
    assert.equal(m.calls.length, 1);
    assert.ok(runner.get('ho-c1').linkCancel, 'pending mark kept');
    runner.get('ho-c1').state = 'cancelled'; runner.get('ho-c1').endedAt = clock;   // as cancel() does before stopTurn
    runner.linkCancelPending('ho-c1');
    assert.ok(stateOf('ho-c1').linkCancel, 'the pending mark is in the state file');
    // a tick inside 30 s does not retry
    await runner.tick(); await tick(20);
    assert.equal(m.calls.length, 1, 'no retry before 30 s');
    // after 30 s the tick retries; still no session: stays pending
    clock += 31000; await runner.tick(); await tick(30);
    assert.equal(m.calls.length, 2, 'retried by the tick');
    assert.ok(runner.get('ho-c1').linkCancel);
    // the link is back: the retry succeeds and the mark is cleared (also on disk)
    m.mode = 'ok'; clock += 31000; await runner.tick(); await tick(30);
    assert.equal(m.calls.length, 3);
    assert.equal(runner.get('ho-c1').linkCancel, undefined, 'cleared when the other install has the cancel');
    assert.equal(stateOf('ho-c1').linkCancel, undefined);
    clock += 31000; await runner.tick(); await tick(30);
    assert.equal(m.calls.length, 3, 'nothing more once cleared');
    // task not found on the other install: nothing left to cancel
    m.mode = 'nosession'; m.calls.length = 0; mk('ho-c2');
    runner.stopTurn(ALIAS, 'ho-c2'); await tick(30);
    assert.ok(runner.get('ho-c2').linkCancel);
    m.mode = 'gone'; clock += 31000; await runner.tick(); await tick(30);
    assert.equal(runner.get('ho-c2').linkCancel, undefined, 'a task-not-found error clears the mark');
    // after the limit the mark is dropped without another call
    m.mode = 'nosession'; m.calls.length = 0; mk('ho-c3');
    runner.stopTurn(ALIAS, 'ho-c3'); await tick(30);
    assert.ok(runner.get('ho-c3').linkCancel);
    clock += runner.linkRunTtlMs + 10 * 60 * 1000 + 1000;
    const n = m.calls.length; await runner.tick(); await tick(30);
    assert.equal(runner.get('ho-c3').linkCancel, undefined, 'expired');
    assert.equal(m.calls.length, n, 'no call after the expiry');
  } finally { runner.now = realNow; runner.items.clear(); L.setTest(null); }
});

test('review r2: cancel() of a linked running hand-off with a saved task/link/caller writes ONE state file holding the cancelled state AND linkCancel; none without a task id', () => {
  const dir = tmp();
  const a = new HandOffs({ dataDir: dir, log: () => {}, pollMs: 1000000, now: () => T0 + 1000, stopTurn: () => {} });
  a.items.set('ho-c', rec('ho-c', { linkTask: TASK, linkId: 'link-aaaaaa', linkCaller: 'owner_lead' }));
  a.items.set('ho-n', rec('ho-n'));
  let first = null; const realSave = a._save.bind(a);
  a._save = () => { const ok = realSave(); if (!first) first = JSON.parse(fs.readFileSync(path.join(dir, 'hand-offs.json'), 'utf8')); return ok; };
  a.cancel({ caller: 'owner_lead', id: 'ho-c' });
  const f1 = (Array.isArray(first.items) ? first.items : Object.values(first.items)).find((x) => x.id === 'ho-c');
  assert.equal(f1.state, 'cancelled', 'the very first state file already has the cancel');
  assert.ok(f1.linkCancel, 'and the pending remote cancel');
  const b = runnerOn(dir);
  assert.equal(b.get('ho-c').state, 'cancelled');
  assert.deepEqual(Object.keys(b.get('ho-c').linkCancel).sort(), ['at', 'lastTry', 'tries']);
  assert.equal(b.get('ho-c').linkCancel.tries, 0);
  a.cancel({ caller: 'owner_lead', id: 'ho-n' });
  assert.equal(runnerOn(dir).get('ho-n').linkCancel, undefined, 'no saved task id: nothing to cancel remotely');
  // the tick retries it and an acknowledgment clears it
  let retried = 0;
  const c = new HandOffs({ dataDir: dir, log: () => {}, pollMs: 1000000, now: () => T0 + 60000, retryLinkCancel: (r) => { retried++; c.linkCancelDone(r.id); } });
  c._retryLinkCancels();
  assert.equal(retried, 1); assert.equal(c.get('ho-c').linkCancel, undefined);
  assert.equal(runnerOn(dir).get('ho-c').linkCancel, undefined);
});
