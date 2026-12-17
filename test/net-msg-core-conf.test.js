'use strict';
// Conformance cases 119 (send priority, cancel across a gap), 28 (dedup history limits), 36 (live delta bounds), 123 (status.patch).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PassThrough, Duplex } = require('stream');
const { EventEmitter } = require('events');

const frame = require('../lib/net/msg/frame');
const hello = require('../lib/net/msg/hello');
const rpc = require('../lib/net/msg/rpc');
const statusMod = require('../lib/net/msg/status');
const { createJournal } = require('../lib/net/msg/journal');
const { createSession, wireLink } = require('../lib/net/msg/session');
const { createMessenger } = require('../lib/net/msg/index');

const rid = hello.randomId;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting: ' + fn.toString().slice(0, 100));
    await sleep(5);
  }
}

const cleanups = [];
test.after(() => { for (const f of cleanups.reverse()) { try { f(); } catch (_) { /* ignore */ } } });

function tmpJournal(linkId, extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgc-'));
  const j = createJournal(Object.assign({ dataDir: dir }, extra || {}));
  if (linkId) j.activate(linkId);
  cleanups.push(() => { try { j.close(); } catch (_) { /* ignore */ } });
  return j;
}

function makeConn(stream, exporter, onClose) {
  const ee = new EventEmitter();
  const conn = {
    stream, exporter, closed: null,
    close(reason) { if (conn.closed !== null) return; conn.closed = reason; try { onClose && onClose(); } catch (_) { /* ignore */ } ee.emit('close'); },
    on: (ev, fn) => ee.on(ev, fn),
  };
  return conn;
}

function makeHandler() {
  const h = {
    dispatches: [], notifications: [],
    classify(m) {
      if (m === 'Echo') return { lane: 1, stored: true };
      if (m === 'CancelTask') return { lane: 0, stored: true };
      if (m === 'Read') return { lane: 1, stored: false };
      return null;
    },
    admitStored(req) { return { decision: 'admitted', intent: Buffer.from(JSON.stringify({ p: req.params, rpcId: req.id })) }; },
    async dispatch(intent) {
      const i = JSON.parse(intent.toString());
      h.dispatches.push(i);
      return { jsonrpc: '2.0', id: i.rpcId, result: { echo: i.p } };
    },
    async handleUnstored(req) { return { jsonrpc: '2.0', id: req.id, result: { read: req.params } }; },
    onNotification(b) { h.notifications.push(b); },
    onReady() {}, onClose() {}, onReset() {},
  };
  return h;
}

// two real sessions over crossed in-memory streams
function makePair(o = {}) {
  const linkId = o.linkId || 'link-' + rid();
  const exporter = crypto.randomBytes(32);
  const aToB = new PassThrough(), bToA = new PassThrough();
  const connA = makeConn(Duplex.from({ readable: bToA, writable: aToB }), exporter, () => { aToB.end(); });
  const connB = makeConn(Duplex.from({ readable: aToB, writable: bToA }), exporter, () => { bToA.end(); });
  const jA = o.journalA || tmpJournal(linkId), jB = o.journalB || tmpJournal(linkId);
  const hA = o.handlerA || makeHandler(), hB = o.handlerB || makeHandler();
  const phasesA = [], phasesB = [];
  const sA = createSession(Object.assign({ conn: connA, linkId, kind: 'device', role: 'dialer', journal: jA, handler: hA, onPhase: (p) => phasesA.push(p) }, o.optsA || {}));
  const sB = createSession(Object.assign({ conn: connB, linkId, kind: 'device', role: 'listener', journal: jB, handler: hB, onPhase: (p) => phasesB.push(p) }, o.optsB || {}));
  cleanups.push(() => { sA.close('test_end'); sB.close('test_end'); });
  return { linkId, connA, connB, jA, jB, hA, hB, sA, sB, phasesA, phasesB };
}
async function readyPair(o) {
  const p = makePair(o);
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.sA.phase === 'ready' && p.sB.phase === 'ready');
  return p;
}

// a scripted peer talking to one real session (the session under test is the listener)
function rawPeer({ linkId, journal, handler, sessOpts }) {
  const exporter = crypto.randomBytes(32);
  const toSess = new PassThrough(), fromSess = new PassThrough({ highWaterMark: 1024 });
  const conn = makeConn(Duplex.from({ readable: toSess, writable: fromSess }), exporter);
  const frames = [];
  const dec = frame.createDecoder({ onFrame: (rec) => { try { frames.push(frame.decodeFrame(rec)); } catch (_) { /* ignore */ } }, onError: () => {} });
  fromSess.on('data', (c) => dec.push(c));
  const j = journal || tmpJournal(linkId);
  const phases = [];
  const session = createSession(Object.assign({ conn, linkId, kind: 'device', role: 'listener', journal: j, handler: handler || makeHandler(),
    onPhase: (p) => phases.push(p) }, sessOpts || {}));
  cleanups.push(() => session.close('test_end'));
  const raw = {
    session, conn, frames, journal: j, phases, tx: rid(), fromSess, linkId,
    waitFor: (type, pred) => waitUntil(() => frames.find((f) => f.frame.type === type && (!pred || pred(f)))),
    send(spec) { const enc = frame.encodeFrame(spec); toSess.write(enc.bytes); return enc; },
    ctl(type, bodyObj) { return raw.send({ lane: 0, type, id: rid(), bodyObj }); },
    async handshake(over) {
      const b = hello.buildHello({ link: wireLink(linkId), role: 'dialer', snapshot: { tx: raw.tx, first: 1, next: 1, ack: 0, reset: false }, caps: hello.PHASE_CAPS, nonce: rid() });
      raw.myHello = raw.ctl('hello', Object.assign(b, over || {}));
      raw.sessHello = await raw.waitFor('hello');
      const proof = hello.readyProof({ exporter, role: 'dialer', dialerHelloBytes: raw.myHello.bodyBytes, listenerHelloBytes: raw.sessHello.bodyBytes });
      raw.ctl('ready', { version: 1, proof });
      await raw.waitFor('ready');
    },
    async toReady() {
      await raw.handshake();
      raw.ctl('synced', { tx: raw.tx, through: 0 });
      await waitUntil(() => session.phase === 'ready');
    },
    stored(seq, o = {}) {
      const id = o.id || rid();
      const bodyObj = { jsonrpc: '2.0', id, method: o.method || 'Echo', params: o.params || { n: seq } };
      return raw.send({ lane: o.lane === undefined ? 1 : o.lane, type: 'rpc', id, bodyObj, epoch: raw.tx, seq });
    },
  };
  session.start();
  return raw;
}
const rawOf = (o = {}) => rawPeer(Object.assign({ linkId: 'link-' + rid() }, o));

// ---- case 119 -------------------------------------------------------------------------------------
test('case 119: frames queued before their first transmission get sequence numbers in send-priority order', async () => {
  const r = rawOf();
  await r.toReady();
  const quiet = (p) => p.catch(() => {});
  // queued in this order, in one turn: ordinary, urgent, cancel
  quiet(r.session.request('Echo', { which: 'ordinary' }, { lane: 1, stored: true }));
  quiet(r.session.request('Echo', { which: 'urgent' }, { lane: 1, stored: true, priority: 'urgent' }));
  quiet(r.session.request('CancelTask', { which: 'cancel' }, { lane: 0, stored: true }));
  quiet(r.session.request('Echo', { which: 'ordinary2' }, { lane: 1, stored: true }));
  await waitUntil(() => r.frames.filter((f) => f.frame.type === 'rpc').length === 4);
  const bySeq = r.frames.filter((f) => f.frame.type === 'rpc').map((f) => ({ seq: f.frame.seq, which: f.body.params.which }));
  assert.deepStrictEqual(bySeq, [
    { seq: 1, which: 'cancel' }, { seq: 2, which: 'urgent' }, { seq: 3, which: 'ordinary' }, { seq: 4, which: 'ordinary2' },
  ]);
  assert.strictEqual(r.session.status().outstanding, 4);
});

test('case 119: with a retained gap a CancelTask dispatches on durable admission, ordinary work waits for contiguity', async () => {
  const handler = makeHandler();
  const r = rawOf({ handler });
  await r.toReady();
  r.stored(2, { method: 'Echo', params: { n: 'two' } });
  r.stored(3, { method: 'CancelTask', lane: 0, params: { n: 'cancel' } });
  await waitUntil(() => handler.dispatches.length === 1);
  assert.deepStrictEqual(handler.dispatches[0].p, { n: 'cancel' }, 'the cancel ran across the gap');
  await sleep(60);
  assert.strictEqual(handler.dispatches.length, 1, 'ordinary work behind the gap has not run');
  assert.strictEqual(r.journal.snapshot(r.linkId).ack, 0, 'nothing is contiguous yet');
  r.stored(1, { method: 'Echo', params: { n: 'one' } });
  await waitUntil(() => handler.dispatches.length === 3);
  assert.deepStrictEqual(handler.dispatches.map((d) => d.p.n), ['cancel', 'one', 'two'], 'ordinary frames in sequence order once contiguous');
});

// ---- case 28 --------------------------------------------------------------------------------------
const hex = (n) => n.toString(16).padStart(32, '0');
const jframe = (epoch, seq) => ({ epoch, seq, id: hex(seq), lane: 1, digest: 'd' + seq });

test('case 28: the dedup history limits are injectable: rows and bytes of the current receive epoch', () => {
  const L = 'a'.repeat(32), E = hex(77);
  const byRows = tmpJournal(L, { dedupLimits: { rows: 3 } });
  const small = () => ({ decision: 'admitted', intent: Buffer.from('x') });
  for (let i = 1; i <= 3; i++) assert.strictEqual(byRows.admitInbound(L, jframe(E, i), small).status, 'admitted');
  assert.strictEqual(byRows.admitInbound(L, jframe(E, 4), small).status, 'history_full');
  assert.strictEqual(byRows.admitInbound(L, jframe(E, 2), small).status, 'duplicate', 'a known frame is still answered');
  assert.strictEqual(byRows.get(L).rx_ack, 3, 'the refused frame left no trace');

  const byBytes = tmpJournal(L, { dedupLimits: { bytes: 250 } });
  const big = () => ({ decision: 'admitted', intent: Buffer.alloc(100) });
  assert.strictEqual(byBytes.admitInbound(L, jframe(E, 1), big).status, 'admitted');   // 32 + 2 + 100 bytes
  assert.strictEqual(byBytes.admitInbound(L, jframe(E, 2), big).status, 'admitted');   // 268 bytes now
  assert.strictEqual(byBytes.admitInbound(L, jframe(E, 3), big).status, 'history_full');

});

test('case 28: expired history with consistent watermarks resets both directions, nothing is lost silently', async () => {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(linkId), jB = tmpJournal(linkId, { dedupLimits: { rows: 3 } });
  const p = await readyPair({ linkId, journalA: jA, journalB: jB });
  for (let i = 1; i <= 3; i++) assert.deepStrictEqual(await p.sA.request('Echo', { i }, { stored: true, lane: 1 }), { echo: { i } });
  await waitUntil(() => jB.get(linkId).peer_ack === 3 && jA.get(linkId).peer_ack === 3);
  const before = { a: jA.get(linkId).tx, b: jB.get(linkId).tx };
  // the fourth frame would exceed the limit: refused before it is admitted, the receiver asks for a reset
  await assert.rejects(() => p.sA.request('Echo', { i: 4 }, { stored: true, lane: 1 }), (e) => e.code === 'outcome_unknown');
  await waitUntil(() => p.connB.closed === 'history_full');
  assert.strictEqual(p.hB.dispatches.length, 3, 'the refused frame was never dispatched');
  assert.notStrictEqual(jB.get(linkId).reset_json, null);

  const q = makePair({ linkId, journalA: jA, journalB: jB });
  q.sA.start(); q.sB.start();
  await waitUntil(() => q.connA.closed !== null && q.connB.closed !== null);
  assert.ok(q.phasesA.includes('resetting') && q.phasesB.includes('resetting'), 'both directions reset');
  assert.ok(!q.phasesA.includes('needs-confirm') && !q.phasesB.includes('needs-confirm'));
  assert.notStrictEqual(jA.get(linkId).tx, before.a);
  assert.notStrictEqual(jB.get(linkId).tx, before.b);
  assert.strictEqual(jA.get(linkId).rx, jB.get(linkId).tx);
  assert.strictEqual(jB.get(linkId).rx, jA.get(linkId).tx);
  assert.strictEqual(jB.get(linkId).reset_json, null);

  const r = await readyPair({ linkId, journalA: jA, journalB: jB });   // fresh epochs: the history count starts again
  assert.deepStrictEqual(await r.sA.request('Echo', { i: 5 }, { stored: true, lane: 1 }), { echo: { i: 5 } });
});

test('case 28: a rolled-back peer is needs-confirm, not a reset, even when the history reset is pending', async () => {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(linkId), jB = tmpJournal(linkId, { dedupLimits: { rows: 2 } });
  const p = await readyPair({ linkId, journalA: jA, journalB: jB });
  for (let i = 1; i <= 2; i++) await p.sA.request('Echo', { i }, { stored: true, lane: 1 });
  await waitUntil(() => jB.get(linkId).peer_ack === 2);   // the peer acknowledged our replies through 2
  p.sA.request('Echo', { i: 3 }, { stored: true, lane: 1 }).catch(() => {});
  await waitUntil(() => p.connB.closed === 'history_full');
  assert.notStrictEqual(jB.get(linkId).reset_json, null, 'history limit reached: reset pending');
  // the peer comes back from a backup: it names our epoch but acknowledges less than it once did
  let confirm = null;
  const r = rawOf({ linkId, journal: jB, sessOpts: { onNeedsConfirm: (why) => { confirm = why; } } });
  r.handshake({ rx: jB.get(linkId).tx, ack: 0, reset: true }).catch(() => {});   // the session closes before it answers ready
  await waitUntil(() => confirm !== null);
  assert.ok(r.phases.includes('needs-confirm'));
  assert.ok(!r.phases.includes('resetting'));
  assert.strictEqual(jB.get(linkId).tx, p.jB.get(linkId).tx, 'no reset was applied');
});

// ---- case 36 --------------------------------------------------------------------------------------
const delta = (task, i) => ['x_maestro/tasks.update', { requestId: rid(), revision: 1, event: { artifactUpdate: {
  taskId: task, contextId: rid(), artifact: { artifactId: task, parts: [{ text: 'd'.repeat(4000) + i }] }, append: true, lastChunk: false } } }, { lane: 2, live: task }];

test('case 36: a stalled reader keeps live deltas bounded per task and in total', async () => {
  const r = rawOf();
  await r.toReady();
  r.fromSess.pause();   // the reader stops: the transport applies back pressure
  let accepted = 0;
  for (let i = 0; i < 120; i++) if (r.session.notify(...delta('t1', i))) accepted++;
  const one = r.session.status().live;
  assert.ok(one.bytes > 0 && one.bytes <= 256 * 1024, 'one task holds at most 256 KiB queued, has ' + one.bytes);
  assert.ok(accepted < 120 && one.dropped > 0, 'deltas under pressure are dropped');
  for (let t = 2; t <= 8; t++) for (let i = 0; i < 120; i++) r.session.notify(...delta('t' + t, i));
  const all = r.session.status().live;
  assert.ok(all.bytes <= 1024 * 1024, 'all tasks together hold at most 1 MiB queued, have ' + all.bytes);
  assert.ok(all.bytes > 256 * 1024, 'the total bound is what stopped the later tasks');
  r.fromSess.resume();
  await waitUntil(() => r.session.status().live.bytes === 0);
});

test('case 36: after the stall timeout live deltas stop, queued ones are dropped, and the final result is still delivered', async () => {
  const r = rawOf({ sessOpts: { liveLimits: { stallMs: 80 } } });
  await r.toReady();
  r.fromSess.pause();
  for (let i = 0; i < 40; i++) r.session.notify(...delta('t1', i));
  assert.ok(r.session.status().live.bytes > 0);
  await waitUntil(() => r.session.status().live.bytes === 0);   // nothing was read for 80 ms: queued deltas are discarded
  assert.strictEqual(r.session.status().live.ceased, 1);
  assert.strictEqual(r.session.notify(...delta('t1', 'late')), false, 'the stalled task gets no more deltas');
  assert.strictEqual(r.session.notify(...delta('t2', 0)), true, 'another task is not affected');
  // the final result goes the stored way and arrives once the reader is back
  r.session.notifyStored('x_maestro/tasks.update', { requestId: rid(), revision: 2, event: { statusUpdate: {
    taskId: 't1', contextId: rid(), status: { state: 'TASK_STATE_COMPLETED' } } } }, { lane: 1 });
  r.fromSess.resume();
  const fin = await r.waitFor('rpc', (f) => f.frame.seq === 1);
  assert.strictEqual(fin.body.params.event.statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  await waitUntil(() => r.session.status().live.bytes === 0);
});

// ---- case 123 -------------------------------------------------------------------------------------
const slugs = (n) => Array.from({ length: n }, (_, i) => 'agent-' + String(i).padStart(2, '0'));
const rosterOf = (names, state = 'idle') => names.map((slug) => ({ slug, state }));

test('case 123: chunks of 16, full:true first; an empty roster is one full chunk', () => {
  const c = statusMod.chunksOf(rosterOf(slugs(33)));
  assert.deepStrictEqual(c.map((x) => [x.full, x.agents.length]), [[true, 16], [false, 16], [false, 1]]);
  assert.deepStrictEqual(statusMod.chunksOf([]), [{ full: true, agents: [] }]);
  assert.deepStrictEqual(statusMod.chunksOf(rosterOf(['b', 'a', 'b'])).map((x) => x.agents.map((a) => a.slug)), [['a', 'b']]);
});

test('case 123: 33 visible slugs after a stale snapshot arrive as 16/16/1; all 33 remain and the stale ones disappear', async () => {
  let visible = rosterOf(slugs(33));
  const serving = rpc.createHandler({ linkId: 'l', kind: 'device', roster: () => visible,
    serve: { validate: { statusSubscribe: () => '' }, statusSubscribe: async (p) => ({ result: { enabled: p.enabled } }) } });
  const changes = [];
  const caller = rpc.createHandler({ linkId: 'l', kind: 'device', onRoster: (l) => changes.push(l.length) });
  const seen = [];
  const inner = caller.onNotification;
  caller.onNotification = (req, ctx) => { if (req.method === 'x_maestro/status.patch') seen.push([req.params.full, req.params.agents.length]); return inner(req, ctx); };
  const p = await readyPair({ handlerA: caller, handlerB: serving });
  // a stale snapshot from an earlier subscription
  inner({ method: 'x_maestro/status.patch', params: { full: true, agents: [{ slug: 'old-one', state: 'busy' }, { slug: 'old-two', state: 'idle' }] } }, { caps: p.sA.caps });
  assert.deepStrictEqual(caller.remoteRoster().map((a) => a.slug), ['old-one', 'old-two']);

  assert.deepStrictEqual(await p.sA.request('x_maestro/status.subscribe', { enabled: true }, { lane: 2 }), { enabled: true });
  await waitUntil(() => caller.remoteRoster().length === 33);
  assert.deepStrictEqual(seen, [[true, 16], [false, 16], [false, 1]]);
  assert.deepStrictEqual(caller.remoteRoster().map((a) => a.slug), slugs(33));
  assert.ok(!caller.remoteRoster().some((a) => a.slug.startsWith('old-')));

  // the visible roster shrinks and one agent becomes busy: pushed again, the receiver ends with exactly that roster
  visible = [{ slug: 'agent-03', state: 'busy' }, { slug: 'agent-07', state: 'offline' }];
  assert.strictEqual(serving.pushRoster(p.sB), true);
  await waitUntil(() => caller.remoteRoster().length === 2);
  assert.deepStrictEqual(caller.remoteRoster(), visible);
  visible = [];
  serving.pushRoster(p.sB);
  await waitUntil(() => caller.remoteRoster().length === 0);
  // unsubscribed: nothing is pushed
  await p.sA.request('x_maestro/status.subscribe', { enabled: false }, { lane: 2 });
  visible = rosterOf(['agent-01']);
  assert.strictEqual(serving.pushRoster(p.sB), false);
});

test('case 123: a malformed or oversized patch changes nothing', () => {
  const got = [];
  const recv = statusMod.createRosterReceiver({ onChange: (l) => got.push(l.length) });
  assert.strictEqual(recv.apply({ full: true, agents: rosterOf(['a', 'b']) }), true);
  for (const bad of [
    { full: 'yes', agents: [] }, { agents: [] }, { full: false, agents: [{ slug: 'c', state: 'asleep' }] },
    { full: false, agents: [{ slug: 'c', state: 'idle', extra: 1 }] }, { full: false, agents: rosterOf(slugs(17)) },
    { full: false, agents: [{ slug: 'c', state: 'idle' }, { slug: 'c', state: 'busy' }] }, { full: false, agents: [{ slug: 'bad slug', state: 'idle' }] },
    { full: false, agents: [], more: 1 },
  ]) assert.strictEqual(recv.apply(bad), false);
  assert.deepStrictEqual(recv.list().map((a) => a.slug), ['a', 'b']);
  assert.deepStrictEqual(got, [2]);
});

// the messenger: roster function in, remoteRoster() and an event out
function makeSide(label, linkId, rosterFn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-msgc-'));
  const manager = new EventEmitter();
  const link = { id: linkId, kind: 'install', role: label === 'A' ? 'listener' : 'dialer', name: 'n-' + label, userId: 'owner', state: 'active' };
  const links = { getLink: (id) => (id === linkId ? Object.assign({}, link) : null), saveLink: () => {}, sharesOf: () => ({ agents: [] }), shareFor: () => null };
  const rules = { notShareable: () => false, normalizeNet: (n) => ({ ok: true, net: n }) };
  const tasks = new EventEmitter();
  const msg = createMessenger({ dataDir, manager, links, rules, tasks, isOn: () => true, roster: rosterFn });
  const events = [];
  msg.on('remote-roster', (e) => events.push(e));
  return { manager, msg, events };
}

test('case 123: the messenger serves its roster function to a subscribing link and keeps the received roster per link', async (t) => {
  const linkId = 'link-' + rid();
  const exporter = crypto.randomBytes(32);
  let visible = rosterOf(slugs(20));
  const A = makeSide('A', linkId, (id) => { assert.strictEqual(id, linkId); return visible; });
  const B = makeSide('B', linkId, () => []);
  A.msg.start(); B.msg.start();
  A.msg.activate({ linkId }); B.msg.activate({ linkId });
  t.after(() => { A.msg.stop(); B.msg.stop(); });
  const aToB = new PassThrough(), bToA = new PassThrough();
  const conn = (role, stream, onClose) => { const ee = new EventEmitter(); const c = { linkId, role, epoch: 1, stream, exporter, closed: null,
    close(why) { if (c.closed !== null) return; c.closed = why; try { onClose(); } catch (_) { /* ignore */ } ee.emit('close'); }, on: (e, f) => ee.on(e, f) }; return c; };
  A.manager.emit('connection', conn('listener', Duplex.from({ readable: bToA, writable: aToB }), () => aToB.end()));
  B.manager.emit('connection', conn('dialer', Duplex.from({ readable: aToB, writable: bToA }), () => bToA.end()));
  await waitUntil(() => B.msg.remoteRoster(linkId).length === 20);   // B subscribed on its own once ready
  assert.deepStrictEqual(B.msg.remoteRoster(linkId), visible);
  assert.ok(B.events.length >= 2 && B.events.every((e) => e.linkId === linkId));
  assert.deepStrictEqual(A.msg.remoteRoster(linkId), [], 'B shows nothing to A');
  visible = rosterOf(['agent-00'], 'busy');
  assert.strictEqual(A.msg.refreshRoster(linkId), true);
  await waitUntil(() => B.msg.remoteRoster(linkId).length === 1);
  assert.deepStrictEqual(B.msg.remoteRoster(linkId), [{ slug: 'agent-00', state: 'busy' }]);
  assert.deepStrictEqual(B.msg.remoteRoster('no-such-link'), []);
});
