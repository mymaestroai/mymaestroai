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
    assert.equal(r.error, "Your Maestro restarted before peer-a confirmed this hand-off, so it can't be followed any more. Hand it off again.");
    assert.ok(!(h.linkTimers && h.linkTimers.has('ho-nt')), 'no timer for the failed one');
    assert.equal(h.get('ho-ok').state, 'running');
    assert.ok(h.linkTimers.has('ho-ok'));
  } finally { disarm(h); }
});

test('item 3 (3): findByLinkTask finds only open linked records', () => {
  const h = runnerOn(tmp(), [
    rec('ho-open', { linkTask: 't-open' }),
    rec('ho-wait', { state: 'waiting', linkTask: 't-wait' }),
    rec('ho-done', { state: 'done', linkTask: 't-done' }),
    rec('ho-plain', { linkTask: 't-plain', linked: undefined }),
  ]);
  assert.equal(h.findByLinkTask('t-open'), 'ho-open');
  assert.equal(h.findByLinkTask('t-wait'), 'ho-wait');
  assert.equal(h.findByLinkTask('t-done'), null);
  assert.equal(h.findByLinkTask('t-plain'), null);
  assert.equal(h.findByLinkTask('nope'), null);
  assert.equal(h.findByLinkTask(''), null);
  assert.equal(h.findByLinkTask(undefined), null);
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
  assert.match(body, /cancelRemote\(r0\.linkId, r0\.linkTask, r0\.linkCaller\)/);
  assert.match(src, /linkTaskKnown\(handOffId, \{ linkId: L\.linkId, taskId: lt\.taskId, caller \}\)/);
  assert.match(src, /findByLinkTask\(taskId\)/);
});
