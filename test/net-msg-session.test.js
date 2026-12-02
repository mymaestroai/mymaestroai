'use strict';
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
const { createJournal } = require('../lib/net/msg/journal');
const { createSession, wireLink } = require('../lib/net/msg/session');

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

function tmpJournal(activate, linkId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgs-'));
  const j = createJournal({ dataDir: dir });
  if (activate) j.activate(linkId);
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
    dispatches: [], admits: 0, notifications: [], resets: 0, readies: 0, closes: 0,
    classify(m) {
      if (m === 'Echo') return { lane: 1, stored: true };
      if (m === 'Read') return { lane: 1, stored: false };
      return null;
    },
    admitStored(req) {
      h.admits++;
      return { decision: 'admitted', intent: Buffer.from(JSON.stringify({ p: req.params, rpcId: req.id })) };
    },
    async dispatch(intent) {
      const i = JSON.parse(intent.toString());
      h.dispatches.push(i);
      return { jsonrpc: '2.0', id: i.rpcId, result: { echo: i.p } };
    },
    async handleUnstored(req) { return { jsonrpc: '2.0', id: req.id, result: { read: req.params } }; },
    onNotification(b) { h.notifications.push(b); },
    onReady() { h.readies++; }, onClose() { h.closes++; }, onReset() { h.resets++; },
  };
  return h;
}

function fakeTimers() {
  let t = 0, n = 0;
  const list = new Map();
  return {
    setTimer(fn, ms) { const id = ++n; list.set(id, { at: t + ms, fn }); return id; },
    clearTimer(id) { list.delete(id); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let best = null;
        for (const [id, x] of list) if (x.at <= end && (!best || x.at < best.x.at)) best = { id, x };
        if (!best) break;
        list.delete(best.id);
        t = Math.max(t, best.x.at);
        best.x.fn();
      }
      t = end;
    },
  };
}

// two real sessions over crossed in-memory streams
function makePair(o = {}) {
  const linkId = o.linkId || 'link-' + rid();
  const exporter = crypto.randomBytes(32);
  const aToB = new PassThrough(), bToA = new PassThrough();
  const connA = makeConn(Duplex.from({ readable: bToA, writable: aToB }), exporter, () => { aToB.end(); });
  const connB = makeConn(Duplex.from({ readable: aToB, writable: bToA }), exporter, () => { bToA.end(); });
  const jA = o.journalA || tmpJournal(o.activateA !== false, linkId);
  const jB = o.journalB || tmpJournal(o.activateB !== false, linkId);
  const hA = makeHandler(), hB = makeHandler();
  const phasesA = [], phasesB = [];
  const sA = createSession(Object.assign({ conn: connA, linkId, kind: 'device', role: 'dialer', journal: jA, handler: hA,
    onPhase: (p) => phasesA.push(p) }, o.optsA || {}));
  const sB = createSession(Object.assign({ conn: connB, linkId, kind: 'device', role: 'listener', journal: jB, handler: hB,
    onPhase: (p) => phasesB.push(p) }, o.optsB || {}));
  cleanups.push(() => { sA.close('test_end'); sB.close('test_end'); });
  return { linkId, exporter, connA, connB, jA, jB, hA, hB, sA, sB, phasesA, phasesB };
}
async function readyPair(o) {
  const p = makePair(o);
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.sA.phase === 'ready' && p.sB.phase === 'ready');
  return p;
}

// a scripted peer talking to one real session
function rawPeer({ rawRole, linkId, exporter, sessRole, journal, handler, sessOpts }) {
  const toSess = new PassThrough(), fromSess = new PassThrough();
  const conn = makeConn(Duplex.from({ readable: toSess, writable: fromSess }), exporter);
  const frames = [];
  const dec = frame.createDecoder({
    onFrame: (rec) => { try { frames.push(frame.decodeFrame(rec)); } catch (_) { /* ignore */ } },
    onError: () => {},
  });
  fromSess.on('data', (c) => dec.push(c));
  const j = journal || tmpJournal(true, linkId);
  const h = handler || makeHandler();
  const phases = [];
  const session = createSession(Object.assign({ conn, linkId, kind: 'device', role: sessRole, journal: j, handler: h,
    onPhase: (p) => phases.push(p) }, sessOpts || {}));
  cleanups.push(() => session.close('test_end'));
  const raw = {
    session, conn, frames, journal: j, handler: h, phases, tx: rid(), exporter, linkId, rawRole,
    ofType: (type) => frames.filter((f) => f.frame.type === type),
    waitFor: (type, pred) => waitUntil(() => frames.find((f) => f.frame.type === type && (!pred || pred(f)))),
    send(spec) { const enc = frame.encodeFrame(spec); toSess.write(enc.bytes); return enc; },
    sendBytes(b) { toSess.write(b); },
    ctl(type, bodyObj) { return raw.send({ lane: 0, type, id: rid(), bodyObj }); },
    helloBody(over) {
      const b = hello.buildHello({ link: wireLink(linkId), role: rawRole, snapshot: { tx: raw.tx, first: 1, next: 1, ack: 0, reset: false },
        caps: hello.PHASE_CAPS, nonce: rid() });
      return Object.assign(b, over || {});
    },
    // send our hello; returns encodings
    async sendHello(over) {
      raw.myHello = raw.ctl('hello', raw.helloBody(over));
      const sh = await raw.waitFor('hello');
      raw.sessHello = sh;
      return sh;
    },
    proofFor(role) {
      const d = rawRole === 'dialer' ? raw.myHello.bodyBytes : raw.sessHello.bodyBytes;
      const l = rawRole === 'dialer' ? raw.sessHello.bodyBytes : raw.myHello.bodyBytes;
      return hello.readyProof({ exporter, role, dialerHelloBytes: d, listenerHelloBytes: l });
    },
    async handshake(over) {
      await raw.sendHello(over);
      raw.ctl('ready', { version: 1, proof: raw.proofFor(rawRole) });
      await raw.waitFor('ready');
    },
    async toReady() {
      await raw.handshake();
      raw.ctl('synced', { tx: raw.tx, through: 0 });
      await waitUntil(() => session.phase === 'ready');
    },
    stored(seq, o = {}) {
      const id = o.id || rid();
      const bodyObj = o.bodyObj || { jsonrpc: '2.0', id, method: o.method || 'Echo', params: o.params || { n: seq } };
      return raw.send({ lane: o.lane === undefined ? 1 : o.lane, type: 'rpc', id, bodyObj, epoch: o.epoch || raw.tx, seq });
    },
  };
  session.start();
  return raw;
}
const rawOf = (o = {}) => {
  const linkId = o.linkId || 'link-' + rid();
  return rawPeer(Object.assign({ rawRole: 'dialer', linkId, exporter: crypto.randomBytes(32), sessRole: 'listener' }, o));
};

// ---- happy paths -------------------------------------------------------------------------------
test('wireLink: first 32 hex chars of sha256("mmnet-link:" + id)', () => {
  const w = wireLink('abc');
  assert.strictEqual(w, crypto.createHash('sha256').update('mmnet-link:abc').digest('hex').slice(0, 32));
  assert.match(w, /^[0-9a-f]{32}$/);
});

test('pristine pair reaches ready on both sides, version 1 and caps negotiated', async () => {
  const p = await readyPair();
  assert.strictEqual(p.sA.version, 1);
  assert.deepStrictEqual(p.sA.caps, hello.PHASE_CAPS);
  assert.ok(p.sA.status().readyAt > 0);
  assert.strictEqual(p.hA.readies, 1);
  assert.strictEqual(p.hB.readies, 1);
  assert.deepStrictEqual(p.phasesA.slice(0, 3), ['hello', 'reconciling', 'ready']);
});

test('models1 is offered and negotiated on a real pair; a models.list call reaches the serving handler', async () => {
  // the serving side's handler: classifies models.list like the real rpc table (unstored, lane 1, cap models1)
  const hB = makeHandler();
  const served = [];
  hB.classify = (m) => (m === 'x_maestro/models.list' ? { lane: 1, stored: false } : null);
  hB.handleUnstored = async (req, c) => { served.push({ params: req.params, caps: c.caps }); return { jsonrpc: '2.0', id: req.id, result: { models: [] } }; };
  const p = await readyPair({ optsB: { handler: hB } });
  assert.ok(hello.PHASE_CAPS.includes('models1'));
  assert.ok(p.sA.caps.includes('models1') && p.sB.caps.includes('models1'), 'negotiated caps include models1');
  const res = await p.sA.request('x_maestro/models.list', { page: 0 }, { lane: 1, stored: false });
  assert.deepStrictEqual(res, { models: [] });
  assert.strictEqual(served.length, 1);
  assert.ok(served[0].caps.includes('models1'));
});

test('stored request round trip with exactly one dispatch; the outbox is acked', async () => {
  const p = await readyPair();
  const res = await p.sA.request('Echo', { x: 1 }, { lane: 1, stored: true });
  assert.deepStrictEqual(res, { echo: { x: 1 } });
  assert.strictEqual(p.hB.dispatches.length, 1);
  assert.strictEqual(p.hA.dispatches.length, 0);
  await waitUntil(() => p.jA.get(p.linkId).peer_ack === 1 && p.jB.get(p.linkId).peer_ack === 1);
  assert.strictEqual(p.jA.outboundFrom(p.linkId, 1).length, 0);
});

test('unstored read round trip; unsupported method rejects with its reason', async () => {
  const p = await readyPair();
  assert.deepStrictEqual(await p.sA.request('Read', { k: 1 }, { lane: 1 }), { read: { k: 1 } });
  await assert.rejects(() => p.sA.request('Nope', {}, { lane: 1 }), (e) => e.code === 'unsupported');
  await assert.rejects(() => p.sA.request('Echo', {}, { lane: 1 }), (e) => e.code === 'invalid_request'); // stored method sent unstored
  assert.strictEqual(p.hB.dispatches.length, 0);
});

test('request before ready rejects unavailable; notify is delivered when ready', async () => {
  const p = makePair();
  await assert.rejects(() => p.sA.request('Read', {}, {}), (e) => e.code === 'unavailable');
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.sA.phase === 'ready' && p.sB.phase === 'ready');
  p.sA.notify('x_maestro/status.patch', { full: true, agents: [] }, { lane: 2 });
  await waitUntil(() => p.hB.notifications.length === 1);
  assert.strictEqual(p.hB.notifications[0].method, 'x_maestro/status.patch');
});

test('closing rejects pending requests: stored outcome_unknown, unstored unavailable', async () => {
  const r = rawOf();
  await r.toReady();
  const stored = r.session.request('Echo', { a: 1 }, { stored: true, lane: 1 });
  const unstored = r.session.request('Read', { a: 1 }, { lane: 1 });
  await r.waitFor('rpc');
  r.session.close('test');
  await assert.rejects(stored, (e) => e.code === 'outcome_unknown');
  await assert.rejects(unstored, (e) => e.code === 'unavailable');
  assert.strictEqual(r.conn.closed, 'test');
  assert.strictEqual(r.session.phase, 'closed');
});

// ---- admission, identity (cases 20, 24, 25, 26) ---------------------------------------------------
test('case 20: the same stored frame bytes again are a duplicate: acked again, no second dispatch', async () => {
  const r = rawOf();
  await r.toReady();
  const enc = r.stored(1);
  await r.waitFor('rpc', (f) => f.frame.epoch !== undefined); // the stored reply
  assert.strictEqual(r.handler.dispatches.length, 1);
  await sleep(120);
  const n = r.ofType('ack').length;
  r.sendBytes(enc.bytes);
  await waitUntil(() => r.ofType('ack').length > n);
  await sleep(50);
  assert.strictEqual(r.handler.dispatches.length, 1);
  assert.strictEqual(r.session.phase, 'ready');
});

test('case 24: same id with a changed body after admission closes (identity conflict), no dispatch', async () => {
  const r = rawOf();
  await r.handshake(); // still reconciling: dispatch is deferred
  const id = rid();
  r.stored(1, { id, params: { n: 1 } });
  await waitUntil(() => r.handler.admits === 1);
  r.stored(1, { id, params: { n: 999 } });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'identity_conflict');
  assert.strictEqual(r.handler.dispatches.length, 0);
});

test('case 25: the same seq with a new id closes (identity conflict)', async () => {
  const r = rawOf();
  await r.handshake();
  r.stored(1);
  await waitUntil(() => r.handler.admits === 1);
  r.stored(1);
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'identity_conflict');
  assert.strictEqual(r.handler.dispatches.length, 0);
});

test('case 26: seq 2 before seq 1 is admitted sparse: no ack beyond 0 and a gap request; seq 1 fills it, both dispatch in order', async () => {
  const r = rawOf();
  await r.toReady();
  r.stored(2, { params: { n: 2 } });
  await r.waitFor('gap');
  const gap = r.ofType('gap')[0].body;
  assert.deepStrictEqual(gap, { epoch: r.tx, want: 1 });
  await sleep(150);
  assert.ok(r.ofType('ack').every((a) => a.body.through === 0));
  assert.strictEqual(r.handler.dispatches.length, 0);
  r.stored(1, { params: { n: 1 } });
  await waitUntil(() => r.ofType('ack').some((a) => a.body.through === 2));
  await waitUntil(() => r.handler.dispatches.length === 2);
  assert.deepStrictEqual(r.handler.dispatches.map((d) => d.p.n), [1, 2]);
});

test('admission: wrong epoch, unsupported method and stored response handling', async () => {
  const r = rawOf();
  await r.toReady();
  // unsupported stored method: refused with a stored error reply, still acked
  const id = rid();
  r.stored(1, { id, method: 'Mystery', params: {} });
  const reply = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  assert.strictEqual(reply.body.error.message, 'unsupported');
  assert.strictEqual(reply.body.error.code, -32601);
  assert.strictEqual(reply.body.id, id);
  assert.strictEqual(r.handler.dispatches.length, 0);
  await waitUntil(() => r.ofType('ack').some((a) => a.body.through === 1));
  // a stored frame on a foreign epoch closes
  r.stored(2, { epoch: rid() });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'wrong_epoch');
});

test('admission: a lane/method mismatch is refused with invalid_request', async () => {
  const r = rawOf();
  await r.toReady();
  const id = rid();
  r.stored(1, { id, lane: 2, method: 'Echo', params: {} });
  const reply = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  assert.strictEqual(reply.body.error.message, 'invalid_request');
  assert.strictEqual(r.handler.dispatches.length, 0);
});

test('a stored request in reconciling is admitted but dispatched only after both synced markers', async () => {
  const r = rawOf();
  await r.handshake();
  r.stored(1);
  await waitUntil(() => r.handler.admits === 1);
  await sleep(50);
  assert.strictEqual(r.handler.dispatches.length, 0);
  assert.strictEqual(r.session.phase, 'reconciling');
  r.ctl('synced', { tx: r.tx, through: 1 });
  await waitUntil(() => r.session.phase === 'ready');
  await waitUntil(() => r.handler.dispatches.length === 1);
});

// ---- handshake failures (cases 16, 107, 109, 110, 18) --------------------------------------------
test('case 109: an rpc frame before ready closes and nothing is admitted', async () => {
  const r = rawOf();
  await r.sendHello();
  r.stored(1);
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'pre_ready');
  assert.strictEqual(r.handler.admits, 0);
  assert.strictEqual(r.handler.dispatches.length, 0);
  assert.strictEqual(r.journal.get(r.linkId).rx, null);
});

test('case 109: an rpc frame as the very first frame closes too', async () => {
  const r = rawOf();
  r.stored(1);
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'pre_ready');
  assert.strictEqual(r.handler.admits, 0);
});

test('case 107: reflecting the local ready proof closes', async () => {
  const r = rawOf();
  await r.sendHello();
  const sessReady = await r.waitFor('ready');
  r.ctl('ready', { version: 1, proof: sessReady.body.proof });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_proof');
});

test('a wrong ready proof closes; a ready before hello closes; a second hello closes', async () => {
  let r = rawOf();
  await r.sendHello();
  r.ctl('ready', { version: 1, proof: 'a'.repeat(64) });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_proof');

  r = rawOf();
  r.ctl('ready', { version: 1, proof: 'a'.repeat(64) });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'pre_ready');

  r = rawOf();
  await r.sendHello();
  r.ctl('hello', r.helloBody());
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'hello_twice');
});

test('case 16: a hello for the wrong link closes; the same role closes', async () => {
  let r = rawOf();
  r.ctl('hello', r.helloBody({ link: rid() }));
  await waitUntil(() => r.conn.closed);
  assert.ok(r.conn.closed);
  assert.strictEqual(r.ofType('ready').length, 0);

  r = rawOf();
  r.ctl('hello', r.helloBody({ role: 'listener' })); // the session is the listener too
  await waitUntil(() => r.conn.closed);
  assert.ok(r.conn.closed);
  assert.strictEqual(r.ofType('ready').length, 0);
});

test('case 110: a peer offering only version 0 closes; a hello with an unknown key closes', async () => {
  let r = rawOf();
  r.ctl('hello', r.helloBody({ versions: [0] }));
  await waitUntil(() => r.conn.closed);
  assert.ok(r.conn.closed);

  r = rawOf();
  r.ctl('hello', r.helloBody({ extra: 1 }));
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_hello');
});

test('case 18: no hello within 5 s closes with hello_timeout (fake timers)', async () => {
  const ft = fakeTimers();
  const r = rawOf({ sessOpts: { setTimer: ft.setTimer, clearTimer: ft.clearTimer } });
  await r.waitFor('hello'); // our side said hello, the peer says nothing
  ft.advance(4999);
  assert.strictEqual(r.conn.closed, null);
  ft.advance(1);
  assert.strictEqual(r.conn.closed, 'hello_timeout');
  assert.strictEqual(r.session.phase, 'closed');
});

test('no exporter: closes before sending anything', async () => {
  const toSess = new PassThrough(), fromSess = new PassThrough();
  const conn = makeConn(Duplex.from({ readable: toSess, writable: fromSess }), Buffer.alloc(16));
  let got = 0;
  fromSess.on('data', () => { got++; });
  const linkId = 'link-' + rid();
  const s = createSession({ conn, linkId, kind: 'device', role: 'dialer', journal: tmpJournal(true, linkId), handler: makeHandler() });
  s.start();
  await sleep(30);
  assert.strictEqual(conn.closed, 'no_exporter');
  assert.strictEqual(got, 0);
});

test('a garbled stream (bad length prefix) closes with bad_frame', async () => {
  const r = rawOf();
  await r.sendHello();
  r.sendBytes(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_frame');
});

test('stop before ready is answered with stopped and calls onStop; the session continues', async () => {
  let stops = 0;
  const r = rawOf({ sessOpts: { onStop: () => { stops++; } } });
  const stopEnc = r.ctl('stop', {});
  const stopped = await r.waitFor('stopped');
  assert.strictEqual(stopped.body.request, stopEnc.frame.id);
  assert.strictEqual(stops, 1);
  assert.strictEqual(r.conn.closed, null);
  await r.toReady();
  r.ctl('stop', {});
  await waitUntil(() => r.ofType('stopped').length === 2);
  assert.strictEqual(stops, 2);
});

// ---- control, case 30, ping/pong -----------------------------------------------------------------
test('case 30: an ack for an old epoch closes and deletes nothing', async () => {
  const r = rawOf();
  await r.toReady();
  const pendingReq = r.session.request('Echo', { a: 1 }, { stored: true, lane: 1 }).catch((e) => e);
  const out = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  assert.strictEqual(out.frame.seq, 1);
  assert.strictEqual(r.journal.outboundFrom(r.linkId, 1).length, 1);
  r.ctl('ack', { epoch: rid(), through: 1 });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_ack');
  assert.strictEqual(r.journal.outboundFrom(r.linkId, 1).length, 1);
  assert.strictEqual(r.journal.get(r.linkId).peer_ack, 0);
  assert.strictEqual((await pendingReq).code, 'outcome_unknown');
});

test('an impossible forward ack closes and deletes nothing', async () => {
  const r = rawOf();
  await r.toReady();
  r.session.request('Echo', { a: 1 }, { stored: true, lane: 1 }).catch(() => {});
  const out = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  r.ctl('ack', { epoch: out.frame.epoch, through: 50 });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_ack');
  assert.strictEqual(r.journal.outboundFrom(r.linkId, 1).length, 1);
});

test('a valid ack removes the row; a gap request retransmits from want, an unavailable want closes', async () => {
  const r = rawOf();
  await r.toReady();
  for (let i = 0; i < 3; i++) r.session.request('Echo', { i }, { stored: true, lane: 1 }).catch(() => {});
  await waitUntil(() => r.ofType('rpc').filter((f) => f.frame.epoch !== undefined).length === 3);
  const myTx = r.journal.get(r.linkId).tx;
  r.ctl('gap', { epoch: myTx, want: 2 });
  await waitUntil(() => r.ofType('rpc').filter((f) => f.frame.epoch !== undefined).length === 5);
  const seqs = r.ofType('rpc').map((f) => f.frame.seq);
  assert.deepStrictEqual(seqs, [1, 2, 3, 2, 3]);
  r.ctl('ack', { epoch: myTx, through: 2 });
  await waitUntil(() => r.journal.get(r.linkId).peer_ack === 2);
  assert.strictEqual(r.journal.outboundFrom(r.linkId, 1).length, 1);
  r.ctl('gap', { epoch: myTx, want: 1 }); // pruned
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'gap_unavailable');
  assert.ok(r.journal.get(r.linkId).reset_json !== null);
});

test('control bodies are validated strictly (extra key, bad id)', async () => {
  let r = rawOf();
  await r.toReady();
  r.ctl('ack', { epoch: r.tx, through: 0, extra: 1 });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_control');

  r = rawOf();
  await r.toReady();
  r.ctl('ping', { token: 'short' });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_control');
});

test('hello, ready or synced again while ready closes; an unknown control type in ready closes', async () => {
  let r = rawOf();
  await r.toReady();
  r.ctl('hello', r.helloBody());
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'hello_again');

  r = rawOf();
  await r.toReady();
  r.ctl('synced', { tx: r.tx, through: 0 });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_synced');

  r = rawOf();
  await r.toReady();
  r.ctl('stopped', { request: rid() });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'unexpected_type');
});

test('a ping is answered with a pong carrying the exporter proof', async () => {
  const r = rawOf();
  await r.toReady();
  const token = rid();
  r.ctl('ping', { token });
  const pong = await r.waitFor('pong');
  assert.strictEqual(pong.body.token, token);
  assert.ok(hello.verifyPong(r.exporter, token, pong.body.proof));
});

test('idle ping: sent after 10 s without a frame; a valid pong keeps the session; no pong closes after 5 s', async () => {
  const ft = fakeTimers();
  const r = rawOf({ sessOpts: { setTimer: ft.setTimer, clearTimer: ft.clearTimer } });
  await r.toReady();
  ft.advance(10000);
  const ping = await r.waitFor('ping');
  r.ctl('pong', { token: ping.body.token, proof: hello.pongProof(r.exporter, ping.body.token) });
  await waitUntil(() => r.session.status().lastPongMs !== null);
  ft.advance(5000);
  assert.strictEqual(r.conn.closed, null);
  assert.strictEqual(r.session.phase, 'ready');
  // next idle period: no pong
  ft.advance(5000);
  await waitUntil(() => r.ofType('ping').length === 2);
  assert.strictEqual(r.conn.closed, null);
  ft.advance(4999);
  assert.strictEqual(r.conn.closed, null);
  ft.advance(1);
  assert.strictEqual(r.conn.closed, 'pong_timeout');
});

test('a wrong pong proof closes with bad_pong', async () => {
  const ft = fakeTimers();
  const r = rawOf({ sessOpts: { setTimer: ft.setTimer, clearTimer: ft.clearTimer } });
  await r.toReady();
  ft.advance(10000);
  const ping = await r.waitFor('ping');
  r.ctl('pong', { token: ping.body.token, proof: 'b'.repeat(64) });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_pong');
});

test('ack_timeout: unacknowledged stored frames with no ack advance for 5 s close', async () => {
  const ft = fakeTimers();
  const r = rawOf({ sessOpts: { setTimer: ft.setTimer, clearTimer: ft.clearTimer } });
  await r.toReady();
  r.session.request('Echo', { a: 1 }, { stored: true, lane: 1 }).catch(() => {});
  await r.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  ft.advance(4999);
  assert.strictEqual(r.conn.closed, null);
  ft.advance(1);
  assert.strictEqual(r.conn.closed, 'ack_timeout');
});

test('ping/pong keeps a real pair ready (idle timer fires on one side)', async () => {
  const ft = fakeTimers();
  const p = await readyPair({ optsA: { setTimer: ft.setTimer, clearTimer: ft.clearTimer } });
  ft.advance(10000);
  await waitUntil(() => p.sA.status().lastPongMs !== null);
  ft.advance(5000);
  await sleep(20);
  assert.strictEqual(p.sA.phase, 'ready');
  assert.strictEqual(p.sB.phase, 'ready');
});

test('an unstored response with an unknown id closes; one that timed out locally is ignored', async () => {
  let r = rawOf();
  await r.toReady();
  const id = rid();
  r.send({ lane: 1, type: 'rpc', id: rid(), bodyObj: { jsonrpc: '2.0', id, result: {} } });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'unmatched_reply');

  const ft = fakeTimers();
  r = rawOf({ sessOpts: { setTimer: ft.setTimer, clearTimer: ft.clearTimer } });
  await r.toReady();
  const pr = r.session.request('Read', {}, { lane: 1 });
  const out = await r.waitFor('rpc');
  ft.advance(5000);
  await assert.rejects(pr, (e) => e.code === 'unavailable');
  r.send({ lane: 1, type: 'rpc', id: rid(), bodyObj: { jsonrpc: '2.0', id: out.frame.id, result: {} } });
  await sleep(50);
  assert.strictEqual(r.conn.closed, null);
});

test('an unstored rpc before ready closes', async () => {
  const r = rawOf();
  await r.handshake();
  const id = rid();
  r.send({ lane: 1, type: 'rpc', id, bodyObj: { jsonrpc: '2.0', id, method: 'Read', params: {} } });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'pre_ready');
});

// ---- resets (case 104, reset round, lost state) --------------------------------------------------
test('case 104: the fourth reset:true hello within an hour flags (shared resetCounter unit)', () => {
  let t = 1000000;
  const c = hello.createResetCounter({ now: () => t });
  for (let i = 0; i < 3; i++) { c.note(); t += 60000; assert.strictEqual(c.isFlagged(), false); }
  c.note();
  assert.strictEqual(c.isFlagged(), true);
  t += 3600000;
  assert.strictEqual(c.isFlagged(), false);
});

test('case 104: a session flags on the fourth reset hello and closes with flagged', async () => {
  let t = 5000000;
  const counter = hello.createResetCounter({ now: () => t });
  counter.note(); counter.note(); counter.note();
  let flagged = null;
  const r = rawOf({ sessOpts: { resetCounter: counter, onFlagged: (w) => { flagged = w; } } });
  await r.sendHello({ reset: true });
  r.ctl('ready', { version: 1, proof: r.proofFor('dialer') });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'flagged');
  assert.strictEqual(flagged, 'reset rate');
  assert.strictEqual(r.session.phase, 'flagged');
  assert.strictEqual(r.ofType('reset_ok').length, 0);
});

test('needs-confirm: a peer naming an epoch we never issued stops with onNeedsConfirm', async () => {
  let why = null;
  const r = rawOf({ sessOpts: { onNeedsConfirm: (w) => { why = w; } } });
  await r.sendHello({ rx: rid(), ack: 0 });
  r.ctl('ready', { version: 1, proof: r.proofFor('dialer') });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'needs_confirm');
  assert.strictEqual(r.session.phase, 'needs-confirm');
  assert.match(why, /never issued/);
});

test('reset round between dialer and listener converges; a fresh hello then resumes on the new epochs', async () => {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(true, linkId), jB = tmpJournal(true, linkId);
  const before = { a: jA.get(linkId).tx, b: jB.get(linkId).tx };
  jA.markResetPending(linkId, { requested: true });
  const p = makePair({ linkId, journalA: jA, journalB: jB });
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.connA.closed !== null);
  assert.strictEqual(p.connA.closed, 'reset_done');
  await waitUntil(() => p.connB.closed !== null);
  assert.ok(p.phasesA.includes('resetting') && p.phasesB.includes('resetting'));
  assert.ok(!p.phasesA.includes('ready') && !p.phasesB.includes('ready'));
  const a = jA.get(linkId), b = jB.get(linkId);
  assert.notStrictEqual(a.tx, before.a);
  assert.notStrictEqual(b.tx, before.b);
  assert.strictEqual(a.rx, b.tx);
  assert.strictEqual(b.rx, a.tx);
  for (const j of [a, b]) {
    assert.strictEqual(j.next, 1);
    assert.strictEqual(j.rx_ack, 0);
    assert.strictEqual(j.peer_ack, 0);
    assert.strictEqual(j.reset_json, null);
    assert.strictEqual(j.pristine, 0);
  }
  assert.strictEqual(p.hA.resets, 1);
  assert.strictEqual(p.hB.resets, 1);
  assert.strictEqual(jA.resetsInLastHour(linkId), 1);

  // redial: fresh sessions on the same journals resume (no reset) and work
  const q = makePair({ linkId, journalA: jA, journalB: jB });
  q.sA.start(); q.sB.start();
  await waitUntil(() => q.sA.phase === 'ready' && q.sB.phase === 'ready');
  assert.ok(!q.phasesA.includes('resetting'));
  assert.deepStrictEqual(await q.sA.request('Echo', { z: 1 }, { stored: true, lane: 1 }), { echo: { z: 1 } });
});

test('a missing journal on one side hellos reset:true and the pair goes through a reset, not resume', async () => {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(true, linkId);
  const jB = tmpJournal(false, linkId); // lost state on an active link
  assert.strictEqual(jB.get(linkId), null);
  const txA = jA.get(linkId).tx;
  const p = makePair({ linkId, journalA: jA, journalB: jB });
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.connA.closed !== null && p.connB.closed !== null);
  assert.ok(p.phasesA.includes('resetting'));
  assert.ok(p.phasesB.includes('resetting'));
  assert.ok(!p.phasesA.includes('reconciling') && !p.phasesB.includes('reconciling'));
  assert.notStrictEqual(jA.get(linkId).tx, txA);
  assert.strictEqual(jB.get(linkId).rx, jA.get(linkId).tx);
  assert.strictEqual(jA.get(linkId).reset_json, null);
  assert.strictEqual(jB.get(linkId).reset_json, null);
});

test('the lost-state hello says reset:true and never takes the pristine path', async () => {
  const linkId = 'link-' + rid();
  const r = rawOf({ linkId, journal: tmpJournal(false, linkId) });
  const sh = await r.waitFor('hello');
  assert.strictEqual(sh.body.reset, true);
  assert.strictEqual(sh.body.rx, undefined);
});

test('a reset_* frame outside the resetting phase, or for another round, closes', async () => {
  let r = rawOf();
  await r.toReady();
  r.ctl('reset_begin', { round: rid(), dialTx: rid(), listenTx: rid() });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'unexpected_type');

  // listener in resetting: duplicate begin repeats reset_ok without applying twice; another round closes
  r = rawOf();
  await r.handshake({ reset: true });
  await r.waitFor('reset_ok', () => false).catch(() => {}); // listener never begins a round itself
  assert.strictEqual(r.ofType('reset_begin').length, 0);
  const round = rid(), dialTx = rid(), listenTx = rid();
  r.ctl('reset_begin', { round, dialTx, listenTx });
  await waitUntil(() => r.ofType('reset_ok').length === 1);
  const j1 = r.journal.get(r.linkId);
  assert.strictEqual(j1.tx, listenTx);
  assert.strictEqual(j1.rx, dialTx);
  r.ctl('reset_begin', { round, dialTx, listenTx });
  await waitUntil(() => r.ofType('reset_ok').length === 2);
  assert.strictEqual(r.handler.resets, 1);
  assert.strictEqual(r.journal.get(r.linkId).epochs.issued.filter((e) => e === listenTx).length, 1);
  r.ctl('reset_done', { round });
  await r.waitFor('reset_end');
  assert.strictEqual(r.journal.get(r.linkId).reset_json, null);
  r.ctl('reset_begin', { round: rid(), dialTx: rid(), listenTx: rid() });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_reset');
});

test('the dialer persists its proposal before reset_begin and a listener never sends reset_begin', async () => {
  const linkId = 'link-' + rid();
  const r = rawOf({ linkId, rawRole: 'listener', sessRole: 'dialer' });
  await r.handshake({ reset: true });
  const begin = await r.waitFor('reset_begin');
  const pend = JSON.parse(r.journal.get(linkId).reset_json);
  assert.strictEqual(pend.round, begin.body.round);
  assert.strictEqual(pend.peerTx, begin.body.listenTx);
  assert.deepStrictEqual(Object.keys(begin.body).sort(), ['dialTx', 'listenTx', 'round']);
  // reset_ok for a different round closes
  r.ctl('reset_ok', { round: rid() });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_reset');
});

test('a closed session ignores late frames and close is idempotent', async () => {
  const r = rawOf();
  await r.toReady();
  r.session.close('first');
  r.session.close('second');
  assert.strictEqual(r.conn.closed, 'first');
  assert.strictEqual(r.handler.closes, 1);
  r.stored(1);
  await sleep(30);
  assert.strictEqual(r.handler.admits, 0);
});
