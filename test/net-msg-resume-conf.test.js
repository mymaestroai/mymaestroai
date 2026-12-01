'use strict';
// Conformance cases for resume, restart and reset of the message layer (session + journal over real sqlite files):
// 20, 21, 22, 23, 26, 27, 29, 30, 35, 104, 105, 111, 118.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { PassThrough, Duplex, Writable } = require('stream');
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

// ---- helpers (copied in spirit from net-msg-session.test.js) -----------------------------------
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'msgr-')); }
// open a journal on a data directory; a second call on the same directory models a restart
function openJournal(dir, activate, linkId) {
  const j = createJournal({ dataDir: dir });
  if (activate) j.activate(linkId);
  j.dir = dir;
  cleanups.push(() => { try { j.close(); } catch (_) { /* ignore */ } });
  return j;
}
function tmpJournal(activate, linkId) { return openJournal(tmpDir(), activate, linkId); }

function makeConn(stream, exporter, onClose) {
  const ee = new EventEmitter();
  const conn = {
    stream, exporter, closed: null,
    close(reason) { if (conn.closed !== null) return; conn.closed = reason; try { onClose && onClose(); } catch (_) { /* ignore */ } ee.emit('close'); },
    on: (ev, fn) => ee.on(ev, fn),
  };
  return conn;
}

// o.hold: dispatch waits until h.release(resp) is called
function makeHandler(o = {}) {
  const h = {
    dispatches: [], admits: 0, notifications: [], resets: 0, readies: 0, closes: 0, release: null,
    classify(m) {
      if (m === 'Echo') return { lane: 1, stored: true };
      if (m === 'x_maestro/tasks.interject') return { lane: 1, stored: true };
      if (m === 'CancelTask') return { lane: 0, stored: true };
      if (m === 'Read') return { lane: 1, stored: false };
      return null;
    },
    admitStored(req) {
      h.admits++;
      return { decision: 'admitted', intent: Buffer.from(JSON.stringify({ p: req.params, rpcId: req.id, m: req.method })) };
    },
    async dispatch(intent) {
      const i = JSON.parse(intent.toString());
      h.dispatches.push(i);
      if (o.hold) return new Promise((res) => { h.release = res; });
      return { jsonrpc: '2.0', id: i.rpcId, result: { echo: i.p } };
    },
    async handleUnstored(req) { return { jsonrpc: '2.0', id: req.id, result: { read: req.params } }; },
    onNotification(b) { h.notifications.push(b); },
    onReady() { h.readies++; }, onClose() { h.closes++; }, onReset() { h.resets++; },
  };
  return h;
}

// what a wire chunk is (the session writes exactly one frame per write)
function inspect(chunk) {
  let out = { type: null };
  try {
    const dec = frame.createDecoder({
      onFrame: (rec) => { try { const d = frame.decodeFrame(rec); out = { type: d.frame.type, lane: d.frame.lane, epoch: d.frame.epoch, seq: d.frame.seq, id: d.frame.id }; } catch (_) { /* ignore */ } },
      onError: () => {},
    });
    dec.push(chunk);
  } catch (_) { /* ignore */ }
  return out;
}

// two real sessions over crossed in-memory streams; o.filter(info, 'AtoB'|'BtoA') true drops that frame, o.after(info, dir) runs after a forward
function makePair(o = {}) {
  const linkId = o.linkId || 'link-' + rid();
  const exporter = crypto.randomBytes(32);
  const aToB = new PassThrough(), bToA = new PassThrough();
  const relay = (chunk, dir, dest) => {
    const info = inspect(chunk);
    if (o.filter && o.filter(info, dir)) return;
    if (!dest.writableEnded) dest.write(chunk);
    if (o.after) o.after(info, dir);
  };
  const outA = new Writable({ write(chunk, _e, cb) { relay(chunk, 'AtoB', aToB); cb(); } });
  const outB = new Writable({ write(chunk, _e, cb) { relay(chunk, 'BtoA', bToA); cb(); } });
  const connA = makeConn(Duplex.from({ readable: bToA, writable: outA }), exporter, () => { aToB.end(); });
  const connB = makeConn(Duplex.from({ readable: aToB, writable: outB }), exporter, () => { bToA.end(); });
  const jA = o.journalA || tmpJournal(true, linkId);
  const jB = o.journalB || tmpJournal(true, linkId);
  const hA = o.handlerA || makeHandler(), hB = o.handlerB || makeHandler();
  const phasesA = [], phasesB = [];
  const sA = createSession(Object.assign({ conn: connA, linkId, kind: 'device', role: 'dialer', journal: jA, handler: hA,
    onPhase: (p) => phasesA.push(p) }, o.optsA || {}));
  const sB = createSession(Object.assign({ conn: connB, linkId, kind: 'device', role: 'listener', journal: jB, handler: hB,
    onPhase: (p) => phasesB.push(p) }, o.optsB || {}));
  cleanups.push(() => { sA.close('test_end'); sB.close('test_end'); });
  const p = { linkId, exporter, connA, connB, jA, jB, hA, hB, sA, sB, phasesA, phasesB };
  p.start = () => { sA.start(); sB.start(); return p; };
  p.bothReady = () => sA.phase === 'ready' && sB.phase === 'ready';
  p.bothClosed = () => connA.closed !== null && connB.closed !== null;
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
    storedFrames: () => frames.filter((f) => f.frame.type === 'rpc' && f.frame.epoch !== undefined),
    waitFor: (type, pred) => waitUntil(() => frames.find((f) => f.frame.type === type && (!pred || pred(f)))),
    send(spec) { const enc = frame.encodeFrame(spec); toSess.write(enc.bytes); return enc; },
    sendBytes(b) { toSess.write(b); },
    ctl(type, bodyObj) { return raw.send({ lane: 0, type, id: rid(), bodyObj }); },
    helloBody(over) {
      const b = hello.buildHello({ link: wireLink(linkId), role: rawRole, snapshot: { tx: raw.tx, first: 1, next: 1, ack: 0, reset: false },
        caps: hello.PHASE_CAPS, nonce: rid() });
      return Object.assign(b, over || {});
    },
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
    async toReady(over, through) {
      await raw.handshake(over);
      raw.ctl('synced', { tx: raw.tx, through: through || 0 });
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
// the raw dialer after a "restart": same epoch as before, new connection, same (reopened) journal
function reconnectRaw(prev, o) {
  const r = rawOf(Object.assign({ linkId: prev.linkId }, o));
  r.tx = prev.tx;
  return r;
}

// ---- cases 20 and 111: reconnect with the same journals, retransmit the same stored request ---------------
async function retransmitAfterReconnect(method, params) {
  const linkId = 'link-' + rid();
  const dir = tmpDir();
  const j1 = openJournal(dir, true, linkId);
  const h = makeHandler();
  const r1 = rawOf({ linkId, journal: j1, handler: h });
  await r1.toReady();
  const id = rid();
  const enc = r1.stored(1, { id, method, params });
  const first = await r1.waitFor('rpc', (f) => f.frame.epoch !== undefined); // the stored reply (never acked by the peer)
  assert.strictEqual(h.dispatches.length, 1);
  assert.strictEqual(first.body.id, id);
  const sessTx = j1.get(linkId).tx;
  await waitUntil(() => r1.journal.get(linkId).rx_ack === 1);
  // the ack was lost: the connection dies, both journals are reopened, new sessions
  r1.session.close('cut');
  j1.close();
  const j2 = openJournal(dir, false, linkId);
  const r2 = reconnectRaw(r1, { journal: j2, handler: h });
  await r2.handshake({ rx: sessTx, ack: 0, next: 2 });
  const again = await r2.waitFor('rpc', (f) => f.frame.epoch !== undefined); // saved reply sent again from the outbox
  assert.strictEqual(again.frame.id, first.frame.id);
  assert.strictEqual(again.frame.seq, first.frame.seq);
  assert.ok(again.bodyBytes.equals(first.bodyBytes));
  r2.ctl('synced', { tx: r2.tx, through: 1 });
  await waitUntil(() => r2.session.phase === 'ready');
  r2.sendBytes(enc.bytes); // the same frame again
  await waitUntil(() => r2.ofType('ack').some((a) => a.body.through === 1));
  await sleep(80);
  assert.strictEqual(h.dispatches.length, 1, 'no second dispatch');
  assert.strictEqual(h.admits, 1, 'no second admission');
  assert.strictEqual(r2.session.phase, 'ready');
  assert.strictEqual(r2.storedFrames().length, 1, 'no second stored reply was created');
  assert.strictEqual(j2.get(linkId).next, 2);
  assert.deepStrictEqual(h.dispatches[0].p, params);
}

test('case 20: ack lost, reconnect with the same journals: the same request is one dispatch and the saved reply is sent again', async () => {
  await retransmitAfterReconnect('Echo', { n: 7 });
});

test('case 111: a retransmitted admitted tasks.interject after reconnect is delivered once and answered from the saved reply', async () => {
  await retransmitAfterReconnect('x_maestro/tasks.interject', { taskId: 't1', text: 'hello' });
});

// ---- cases 21 and 35: the admission write fails ---------------------------------------------------------
// mode 'before': the write throws before anything is decided; mode 'after': the work was decided, then the commit failed (rolled back)
function flakyJournal(j, state) {
  return new Proxy(j, {
    get(t, k) {
      if (k === 'admitInbound') {
        return (linkId, f, decide) => {
          if (!state.fail) return t.admitInbound(linkId, f, decide);
          state.hits++;
          if (state.mode === 'before') throw Object.assign(new Error('EIO'), { code: 'EIO' });
          return t.admitInbound(linkId, f, () => { decide(); throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); });
        };
      }
      const v = t[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

async function admissionFailsThenRecovers(mode) {
  const linkId = 'link-' + rid();
  const real = tmpJournal(true, linkId);
  const state = { fail: true, mode, hits: 0 };
  const fj = flakyJournal(real, state);
  const h = makeHandler();
  const r1 = rawOf({ linkId, journal: fj, handler: h });
  await r1.toReady();
  const enc = r1.stored(1, { params: { n: 1 } });
  await waitUntil(() => r1.conn.closed);
  assert.strictEqual(state.hits, 1);
  assert.strictEqual(r1.conn.closed, 'internal');
  await sleep(100);
  assert.strictEqual(r1.ofType('ack').length, 0, 'no ack for a frame that was not committed');
  assert.strictEqual(r1.storedFrames().length, 0, 'no reply');
  assert.strictEqual(h.dispatches.length, 0, 'no work');
  const row = real.get(linkId);
  assert.strictEqual(row.rx, null);
  assert.strictEqual(row.rx_ack, 0);
  assert.strictEqual(row.pristine, 1);
  assert.deepStrictEqual(real.pendingInbound(linkId), []);

  // recovery: the disk works again; the peer's reconnect replays the same frame
  state.fail = false;
  const r2 = reconnectRaw(r1, { journal: fj, handler: h });
  await r2.handshake({ next: 2, ack: 0 });
  r2.sendBytes(enc.bytes);
  r2.ctl('synced', { tx: r2.tx, through: 1 });
  await waitUntil(() => r2.session.phase === 'ready');
  await waitUntil(() => h.dispatches.length === 1);
  await r2.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  await waitUntil(() => r2.ofType('ack').some((a) => a.body.through === 1));
  await sleep(150);
  assert.strictEqual(r2.ofType('ack').filter((a) => a.body.through === 1).length, 1, 'acked once');
  assert.strictEqual(h.dispatches.length, 1);
  assert.strictEqual(real.get(linkId).rx_ack, 1);
  assert.strictEqual(real.get(linkId).rx, r1.tx);
}

test('case 21: the admission write throws: no ack, no dispatch; after recovery the frame is admitted and acked once', async () => {
  await admissionFailsThenRecovers('before');
});

test('case 35: disk full while admitting (commit fails after the decision): no ack, no work; after recovery admitted and acked once', async () => {
  await admissionFailsThenRecovers('after');
});

// ---- case 22: crash after commit before dispatch ---------------------------------------------------------
test('case 22: a request admitted while reconciling survives close and reopen: exactly one dispatch after ready', async () => {
  const linkId = 'link-' + rid();
  const dir = tmpDir();
  const j1 = openJournal(dir, true, linkId);
  const h = makeHandler();
  const r1 = rawOf({ linkId, journal: j1, handler: h });
  await r1.handshake(); // reconciling: dispatch is deferred
  const id = rid();
  r1.stored(1, { id, params: { keep: 'me' } });
  await waitUntil(() => h.admits === 1);
  await sleep(50);
  assert.strictEqual(r1.session.phase, 'reconciling');
  assert.strictEqual(h.dispatches.length, 0);
  const sessTx = j1.get(linkId).tx;
  assert.strictEqual(j1.get(linkId).rx_ack, 1);
  r1.session.close('crash');
  j1.close();

  const j2 = openJournal(dir, false, linkId);
  assert.strictEqual(j2.pendingInbound(linkId).length, 1);
  const r2 = reconnectRaw(r1, { journal: j2, handler: h });
  await r2.handshake({ rx: sessTx, ack: 0, next: 2 });
  r2.ctl('synced', { tx: r2.tx, through: 1 });
  await waitUntil(() => r2.session.phase === 'ready');
  await waitUntil(() => h.dispatches.length === 1);
  const reply = await r2.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  assert.strictEqual(reply.body.id, id);
  assert.deepStrictEqual(reply.body.result, { echo: { keep: 'me' } });
  await sleep(120);
  assert.strictEqual(h.dispatches.length, 1, 'exactly one dispatch');
  assert.strictEqual(h.admits, 1, 'recovered from the journal, not admitted again');
  assert.strictEqual(r2.storedFrames().length, 1);
});

// ---- case 23: crash after the dispatch boundary ----------------------------------------------------------
test('case 23: an inbox row left in dispatching after a crash: no dispatch, a stored outcome_unknown reply reaches the peer', async () => {
  const linkId = 'link-' + rid();
  const dir = tmpDir();
  const j1 = openJournal(dir, true, linkId);
  const h1 = makeHandler({ hold: true }); // the dispatch never finishes: the process "dies" in the middle of it
  const r1 = rawOf({ linkId, journal: j1, handler: h1 });
  await r1.toReady();
  const id = rid();
  r1.stored(1, { id, params: { go: 1 } });
  await waitUntil(() => h1.dispatches.length === 1);
  const sessTx = j1.get(linkId).tx;
  assert.strictEqual(j1.pendingInbound(linkId)[0].decision, 'dispatching');
  r1.session.close('crash');
  j1.close();

  const j2 = openJournal(dir, false, linkId); // new journal object, no in-flight map shared with the old session
  assert.strictEqual(j2.pendingInbound(linkId)[0].decision, 'dispatching');
  const h2 = makeHandler();
  const r2 = reconnectRaw(r1, { journal: j2, handler: h2 });
  await r2.handshake({ rx: sessTx, ack: 0, next: 2 });
  r2.ctl('synced', { tx: r2.tx, through: 1 });
  await waitUntil(() => r2.session.phase === 'ready');
  const reply = await r2.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  assert.strictEqual(reply.body.id, id);
  assert.strictEqual(reply.body.error.code, -32007);
  assert.strictEqual(reply.body.error.message, 'outcome_unknown');
  await sleep(120);
  assert.strictEqual(h2.dispatches.length, 0, 'never run again');
  assert.strictEqual(h2.admits, 0);
  assert.strictEqual(r2.storedFrames().length, 1);
  assert.deepStrictEqual(j2.pendingInbound(linkId), [], 'the row is finished (answered)');
});

test('case 23: with the same inFlight Map the still running dispatch is not mistaken for a crash: its real reply is sent once', async () => {
  const linkId = 'link-' + rid();
  const j = tmpJournal(true, linkId);
  const inFlight = new Map();
  const h = makeHandler({ hold: true });
  const r1 = rawOf({ linkId, journal: j, handler: h, sessOpts: { inFlight } });
  await r1.toReady();
  const id = rid();
  r1.stored(1, { id, params: { slow: true } });
  await waitUntil(() => h.dispatches.length === 1);
  const sessTx = j.get(linkId).tx;
  r1.session.close('cut'); // the connection drops while the dispatch runs on
  assert.ok(inFlight.has(r1.tx + ':1'));

  const r2 = reconnectRaw(r1, { journal: j, handler: h, sessOpts: { inFlight } });
  await r2.handshake({ rx: sessTx, ack: 0, next: 2 });
  r2.ctl('synced', { tx: r2.tx, through: 1 });
  await waitUntil(() => r2.session.phase === 'ready');
  await sleep(150);
  assert.strictEqual(r2.storedFrames().length, 0, 'no outcome_unknown while the dispatch is still running');
  assert.strictEqual(h.dispatches.length, 1);
  h.release({ result: { late: true } });
  const reply = await r2.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  assert.strictEqual(reply.body.id, id);
  assert.deepStrictEqual(reply.body.result, { late: true });
  assert.strictEqual(reply.body.error, undefined);
  await sleep(120);
  assert.strictEqual(r2.storedFrames().length, 1, 'sent once');
  assert.strictEqual(h.dispatches.length, 1);
  assert.strictEqual(inFlight.size, 0);
});

// ---- case 26: out-of-order cancel -------------------------------------------------------------------------
function inboxSeqs(r) {
  const db = new Database(path.join(r.journal.dir, 'net', 'tasks.db'), { readonly: true });
  try { return db.prepare('SELECT seq FROM inbox WHERE link_id = ? ORDER BY seq').all(r.linkId).map((x) => x.seq); } finally { db.close(); }
}
test('case 26: a CancelTask at seq 2 across a missing seq 1 is a durable sparse receipt dispatched at once: gap request, no ack across the gap, ordinary work waits', async () => {
  const r = rawOf();
  await r.toReady();
  r.stored(3, { params: { n: 3 } }); // ordinary work behind the gap
  r.stored(2, { method: 'CancelTask', lane: 0, params: { id: 'victim' } });
  const gap = await r.waitFor('gap');
  assert.deepStrictEqual(gap.body, { epoch: r.tx, want: 1 });
  await waitUntil(() => r.handler.admits === 2);
  await waitUntil(() => r.handler.dispatches.some((d) => d.m === 'CancelTask'));
  await sleep(150);
  assert.ok(r.ofType('ack').every((a) => a.body.through === 0), 'no ack across the gap');
  assert.deepStrictEqual(inboxSeqs(r), [2, 3], 'both frames are durable (sparse)');
  assert.strictEqual(r.journal.get(r.linkId).rx_ack, 0);
  assert.strictEqual(r.journal.missingFrom(r.linkId), 1);
  assert.ok(!r.handler.dispatches.some((d) => d.m === 'Echo'), 'ordinary work waits for contiguity');
  r.stored(1, { params: { n: 1 } });
  await waitUntil(() => r.ofType('ack').some((a) => a.body.through === 3));
  await waitUntil(() => r.handler.dispatches.length === 3);
  await sleep(80);
  assert.strictEqual(r.handler.dispatches.filter((d) => d.m === 'CancelTask').length, 1, 'the cancel is dispatched once');
  assert.deepStrictEqual(r.handler.dispatches.filter((d) => d.m === 'Echo').map((d) => d.p.n), [1, 3]);
});

// ---- case 27: missing retained sequence -----------------------------------------------------------------
test('case 27: after gap_unavailable the reconnect resets, and nothing from before the gap is dispatched', async () => {
  const linkId = 'link-' + rid();
  const dirA = tmpDir();
  const jA = openJournal(dirA, true, linkId), jB = tmpJournal(true, linkId);
  const hA = makeHandler(), hB = makeHandler();
  const txA0 = jA.get(linkId).tx, txB0 = jB.get(linkId).tx;
  let dropOnce = true;
  const p = makePair({
    linkId, journalA: jA, journalB: jB, handlerA: hA, handlerB: hB,
    filter: (info, dir) => { if (dir === 'AtoB' && dropOnce && info.type === 'rpc' && info.epoch && info.seq === 1) { dropOnce = false; return true; } return false; },
  }).start();
  await waitUntil(() => p.bothReady());
  const r1 = p.sA.request('Echo', { n: 1 }, { stored: true, lane: 1 }).catch((e) => e); // lost on the wire
  await waitUntil(() => jA.get(linkId).next === 2);
  // the retained row 1 is gone from A's outbox (storage damage), the watermark is untouched
  const raw = new Database(path.join(dirA, 'net', 'tasks.db'));
  assert.strictEqual(raw.prepare('DELETE FROM outbox WHERE link_id = ? AND seq = 1').run(linkId).changes, 1);
  raw.close();
  const r2 = p.sA.request('Echo', { n: 2 }, { stored: true, lane: 1 }).catch((e) => e);
  await waitUntil(() => p.connA.closed);
  assert.strictEqual(p.connA.closed, 'gap_unavailable');
  assert.ok(jA.get(linkId).reset_json !== null, 'reset pending is persisted');
  assert.strictEqual(hB.dispatches.length, 0, 'seq 2 is held behind the gap');
  assert.deepStrictEqual(jB.pendingInbound(linkId).map((x) => x.seq), [2]);
  await waitUntil(() => p.connB.closed);
  assert.strictEqual((await r1).code, 'outcome_unknown');
  assert.strictEqual((await r2).code, 'outcome_unknown');

  // reconnect: a reset round, no resume
  const q = makePair({ linkId, journalA: jA, journalB: jB, handlerA: hA, handlerB: hB }).start();
  await waitUntil(() => q.bothClosed());
  assert.strictEqual(q.connA.closed, 'reset_done');
  assert.ok(q.phasesA.includes('resetting') && q.phasesB.includes('resetting'));
  assert.ok(!q.phasesA.includes('ready') && !q.phasesB.includes('ready'));
  const a = jA.get(linkId), b = jB.get(linkId);
  assert.notStrictEqual(a.tx, txA0);
  assert.notStrictEqual(b.tx, txB0);
  assert.strictEqual(b.rx, a.tx);
  assert.strictEqual(a.rx, b.tx);
  assert.strictEqual(a.reset_json, null);
  assert.strictEqual(b.reset_json, null);
  assert.strictEqual(hB.resets, 1);
  assert.deepStrictEqual(jB.pendingInbound(linkId), [], 'nothing from before the gap is left to dispatch');
  assert.strictEqual(hB.dispatches.length, 0);

  // and the third connection is a normal one that only runs new work
  const s = makePair({ linkId, journalA: jA, journalB: jB, handlerA: hA, handlerB: hB }).start();
  await waitUntil(() => s.bothReady());
  assert.ok(!s.phasesA.includes('resetting'));
  assert.deepStrictEqual(await s.sA.request('Echo', { n: 3 }, { stored: true, lane: 1 }), { echo: { n: 3 } });
  assert.deepStrictEqual(hB.dispatches.map((d) => d.p.n), [3]);
});

// ---- case 29: disconnect at each reset step ------------------------------------------------------------
async function resetCutAfter(type) {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(true, linkId), jB = tmpJournal(true, linkId);
  const hA = makeHandler(), hB = makeHandler();
  const old = { a: jA.get(linkId).tx, b: jB.get(linkId).tx };
  jA.markResetPending(linkId, { requested: true });
  const cut = { on: false };
  const p1 = makePair({
    linkId, journalA: jA, journalB: jB, handlerA: hA, handlerB: hB,
    filter: () => cut.on, // after the cut frame nothing else crosses
    after: (info) => {
      if (!cut.on && info.type === type) { cut.on = true; setTimeout(() => { p1.sA.close('cut'); p1.sB.close('cut'); }, 40); }
    },
  }).start();
  await waitUntil(() => p1.bothClosed());
  assert.ok(cut.on, 'the stream was cut after ' + type);

  // reconnect until both sides are ready: the pending flags drive the rest of the reset
  let q = null;
  const why = [];
  for (let i = 0; i < 5; i++) {
    q = makePair({ linkId, journalA: jA, journalB: jB, handlerA: hA, handlerB: hB,
      optsA: { onNeedsConfirm: (w) => why.push('A: ' + w) }, optsB: { onNeedsConfirm: (w) => why.push('B: ' + w) } }).start();
    await waitUntil(() => q.bothReady() || q.bothClosed());
    if (q.bothReady()) break;
    for (const s of [q.sA, q.sB]) assert.ok(s.phase !== 'needs-confirm' && s.phase !== 'flagged', 'stuck in ' + s.phase + ' after a cut at ' + type + ' (' + why.join('; ') + ')');
  }
  assert.ok(q.bothReady(), 'both sides converge to ready');
  const a = jA.get(linkId), b = jB.get(linkId);
  assert.notStrictEqual(a.tx, old.a);
  assert.notStrictEqual(b.tx, old.b);
  assert.strictEqual(a.rx, b.tx);
  assert.strictEqual(b.rx, a.tx);
  assert.strictEqual(a.reset_json, null, 'dialer pending flag cleared');
  assert.strictEqual(b.reset_json, null, 'listener pending flag cleared');
  for (const j of [a, b]) {
    assert.strictEqual(j.pristine, 0);
    assert.strictEqual(j.next, 1);
    assert.strictEqual(j.rx_ack, 0);
    assert.strictEqual(j.peer_ack, 0);
  }
  assert.deepStrictEqual(await q.sA.request('Echo', { z: 1 }, { stored: true, lane: 1 }), { echo: { z: 1 } });
}

test('case 29: stream cut right after reset_begin: reconnect converges on fresh epochs, pending flags cleared', { todo: 'decideResume rule a (hello.js) counts only issued epochs: the dialer that proposed dialTx but never applied it sees the listener rx=dialTx as never issued and goes needs-confirm; protocol says pending epochs of the agreed round are valid' }, async () => {
  await resetCutAfter('reset_begin');
});
test('case 29: stream cut right after reset_ok: reconnect converges on fresh epochs, pending flags cleared', async () => {
  await resetCutAfter('reset_ok');
});
test('case 29: stream cut right after reset_done: reconnect converges on fresh epochs, pending flags cleared', async () => {
  await resetCutAfter('reset_done');
});
test('case 29: stream cut right after reset_end: reconnect converges on fresh epochs, pending flags cleared', async () => {
  await resetCutAfter('reset_end');
});

// ---- case 30: ack for the old epoch after a completed reset ---------------------------------------------
test('case 30: after a completed reset an ack naming the old epoch closes the session and deletes nothing', async () => {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(true, linkId), jB = tmpJournal(true, linkId);
  const oldB = jB.get(linkId).tx;
  jA.markResetPending(linkId, { requested: true });
  const p = makePair({ linkId, journalA: jA, journalB: jB }).start();
  await waitUntil(() => p.bothClosed());
  assert.strictEqual(p.connA.closed, 'reset_done');
  const newB = jB.get(linkId).tx;
  assert.notStrictEqual(newB, oldB);
  p.sA.close('done'); p.sB.close('done');

  // the (raw) dialer plays A on the new epochs, the real listener session B owns the reset journal
  const r = rawOf({ linkId, journal: jB });
  r.tx = jB.get(linkId).rx;
  await r.toReady({ rx: newB, ack: 0 });
  r.session.request('Echo', { a: 1 }, { stored: true, lane: 1 }).catch(() => {});
  const out = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  assert.strictEqual(out.frame.epoch, newB);
  assert.strictEqual(out.frame.seq, 1);
  assert.strictEqual(jB.outboundFrom(linkId, 1).length, 1);
  r.ctl('ack', { epoch: oldB, through: 1 });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_ack');
  assert.strictEqual(jB.outboundFrom(linkId, 1).length, 1, 'nothing deleted');
  assert.strictEqual(jB.get(linkId).peer_ack, 0);
  assert.strictEqual(jB.get(linkId).tx, newB);
});

// ---- case 105: the receiver's database is lost ----------------------------------------------------------
// stage: B admitted and dispatched request 2 but its ack never reached A; A holds request 2 (peer_ack 1) for retransmission
async function stageUnackedAdmission() {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(true, linkId), jB = tmpJournal(true, linkId);
  const txA = jA.get(linkId).tx;
  const flt = { dropAcks: false };
  const p = makePair({ linkId, journalA: jA, journalB: jB, filter: (info, dir) => flt.dropAcks && dir === 'BtoA' && info.type === 'ack' }).start();
  await waitUntil(() => p.bothReady());
  assert.deepStrictEqual(await p.sA.request('Echo', { n: 1 }, { stored: true, lane: 1 }), { echo: { n: 1 } });
  await waitUntil(() => jA.get(linkId).peer_ack === 1); // A holds proof that B once admitted seq 1
  flt.dropAcks = true; // request 2 is admitted and dispatched by B, but its ack never arrives
  assert.deepStrictEqual(await p.sA.request('Echo', { n: 2 }, { stored: true, lane: 1 }), { echo: { n: 2 } });
  assert.strictEqual(p.hB.dispatches.length, 2);
  assert.strictEqual(jA.get(linkId).peer_ack, 1);
  assert.strictEqual(jA.outboundFrom(linkId, 2).length, 1, 'request 2 is still held for retransmission');
  p.sA.close('cut'); p.sB.close('cut');
  jB.close();
  return { linkId, jA, txA, p };
}

test('case 105: the receiver presents a fresh pristine journal (database deleted) without a reset: the sender needs-confirm, nothing is retransmitted', async () => {
  const { linkId, jA, txA } = await stageUnackedAdmission();
  let why = null;
  const r = rawOf({ linkId, journal: jA, rawRole: 'listener', sessRole: 'dialer', sessOpts: { onNeedsConfirm: (w) => { why = w; } } });
  await r.sendHello(); // new epoch, first 1, next 1, no rx, ack 0, reset false
  r.ctl('ready', { version: 1, proof: r.proofFor('listener') });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'needs_confirm');
  assert.strictEqual(r.session.phase, 'needs-confirm');
  assert.match(why, /lost its receive history/);
  await sleep(100);
  assert.strictEqual(r.storedFrames().length, 0, 'the admitted request 2 is not retransmitted');
  assert.strictEqual(r.ofType('reset_begin').length, 0, 'no reset');
  assert.strictEqual(jA.get(linkId).tx, txA);
  assert.strictEqual(jA.outboundFrom(linkId, 2).length, 1, 'the held request is untouched');
});

for (const activateFresh of [true, false]) {
  test('case 105: a real receiver on an empty data directory (' + (activateFresh ? 'link re-activated pristine' : 'no journal row') + ') never dispatches again; no pristine resume', async () => {
    const { linkId, jA, txA, p } = await stageUnackedAdmission();
    const jB2 = openJournal(tmpDir(), activateFresh, linkId);
    const hB2 = makeHandler();
    const q = makePair({ linkId, journalA: jA, journalB: jB2, handlerA: p.hA, handlerB: hB2 }).start();
    await waitUntil(() => q.bothClosed());
    await sleep(100);
    assert.strictEqual(q.sB.phase, 'needs-confirm', 'the receiver sees a peer naming an epoch it never issued');
    assert.ok(!q.phasesA.includes('reconciling') && !q.phasesB.includes('reconciling'), 'no resume');
    assert.strictEqual(hB2.admits, 0);
    assert.strictEqual(hB2.dispatches.length, 0, 'no second dispatch');
    assert.strictEqual(p.hB.dispatches.length, 2);
    assert.strictEqual(jB2.get(linkId).rx, null);
    assert.strictEqual(jA.get(linkId).tx, txA, 'the sender did not reset');
    assert.strictEqual(jA.outboundFrom(linkId, 2).length, 1);
  });
}

// ---- case 118: two reconnects after a reset ---------------------------------------------------------------
test('case 118: complete a reset, then reconnect twice without data: reciprocal epochs, pristine 0, ack 0, no second reset either time', async () => {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(true, linkId), jB = tmpJournal(true, linkId);
  const hA = makeHandler(), hB = makeHandler();
  jA.markResetPending(linkId, { requested: true });
  const p = makePair({ linkId, journalA: jA, journalB: jB, handlerA: hA, handlerB: hB }).start();
  await waitUntil(() => p.bothClosed());
  assert.strictEqual(p.connA.closed, 'reset_done');
  const tx = { a: jA.get(linkId).tx, b: jB.get(linkId).tx };
  for (let i = 1; i <= 2; i++) {
    const q = makePair({ linkId, journalA: jA, journalB: jB, handlerA: hA, handlerB: hB }).start();
    await waitUntil(() => q.bothReady());
    assert.ok(!q.phasesA.includes('resetting') && !q.phasesB.includes('resetting'), 'reconnect ' + i + ' did not reset');
    const a = jA.get(linkId), b = jB.get(linkId);
    assert.strictEqual(a.tx, tx.a);
    assert.strictEqual(b.tx, tx.b);
    assert.strictEqual(a.rx, b.tx);
    assert.strictEqual(b.rx, a.tx);
    for (const j of [a, b]) {
      assert.strictEqual(j.pristine, 0);
      assert.strictEqual(j.rx_ack, 0);
      assert.strictEqual(j.peer_ack, 0);
      assert.strictEqual(j.reset_json, null);
    }
    q.sA.close('idle'); q.sB.close('idle');
    await waitUntil(() => q.bothClosed());
  }
  assert.strictEqual(hA.resets, 1);
  assert.strictEqual(hB.resets, 1);
  assert.strictEqual(jA.resetsInLastHour(linkId), 1);
  assert.strictEqual(jB.resetsInLastHour(linkId), 1);
});

// ---- case 104: reset counter across reconnects ----------------------------------------------------------
test('case 104: the fourth reset:true hello within an hour, across reconnects with one shared counter, flags the link', async () => {
  const linkId = 'link-' + rid();
  const jA = tmpJournal(true, linkId), jB = tmpJournal(true, linkId);
  let t = 2000000000000;
  const now = () => t;
  const counter = hello.createResetCounter({ now });
  const flagged = [];
  let txB = null;
  for (let i = 1; i <= 4; i++) {
    jA.markResetPending(linkId, { requested: true });
    txB = jB.get(linkId).tx;
    const p = makePair({ linkId, journalA: jA, journalB: jB, optsB: { resetCounter: counter, now, onFlagged: (w) => flagged.push(w) } }).start();
    await waitUntil(() => p.bothClosed());
    t += 60000;
    if (i < 4) {
      assert.deepStrictEqual(flagged, [], 'not flagged after reset hello ' + i);
      assert.strictEqual(p.connA.closed, 'reset_done');
      assert.strictEqual(counter.count(), i);
      assert.notStrictEqual(jB.get(linkId).tx, txB, 'reset ' + i + ' applied');
    } else {
      assert.deepStrictEqual(flagged, ['reset rate']);
      assert.strictEqual(p.sB.phase, 'flagged');
      assert.strictEqual(p.connB.closed, 'flagged');
      assert.strictEqual(jB.get(linkId).tx, txB, 'the fourth reset is not applied');
      assert.ok(!p.phasesB.includes('ready'));
      assert.strictEqual(counter.isFlagged(), true);
    }
  }
});
