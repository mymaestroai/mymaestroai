'use strict';
// Wire conformance for the message layer (protocol-v1 "## Conformance" cases 12, 15, 16, 19, 31, 37, 74-76, 101,
// 106, 108, 116, 117), driven through real sessions over in-memory streams. Self-contained: helpers are copied from
// net-msg-session.test.js, nothing is imported from other test files.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PassThrough, Duplex } = require('stream');
const { EventEmitter } = require('events');
const Database = require('better-sqlite3');

const frame = require('../lib/net/msg/frame');
const hello = require('../lib/net/msg/hello');
const rpc = require('../lib/net/msg/rpc');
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
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const sha256 = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };

const cleanups = [];
test.after(() => { for (const f of cleanups.reverse()) { try { f(); } catch (_) { /* ignore */ } } });

const dirOf = new WeakMap();
function tmpJournal(activate, linkId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgw-'));
  const j = createJournal({ dataDir: dir });
  dirOf.set(j, dir);
  if (activate) j.activate(linkId);
  cleanups.push(() => { try { j.close(); } catch (_) { /* ignore */ } });
  return j;
}
// a read-only look at the journal's own database, independent of the journal API
function sql(j, query, ...args) {
  const db = new Database(path.join(dirOf.get(j), 'net', 'tasks.db'), { readonly: true });
  try { return db.prepare(query).all(...args); } finally { db.close(); }
}
const inboxCount = (j) => sql(j, 'SELECT COUNT(*) AS c FROM inbox')[0].c;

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
    started: 0, unstored: 0, unstoredStarted: 0, gate: null, unstoredGate: null, delayMs: 0,
    classify(m) {
      if (m === 'Echo') return { lane: 1, stored: true };
      if (m === 'Read') return { lane: 1, stored: false };
      if (m === 'Cancel') return { lane: 0, stored: true };
      return null;
    },
    admitStored(req) {
      h.admits++;
      return { decision: 'admitted', intent: Buffer.from(JSON.stringify({ p: req.params, rpcId: req.id })) };
    },
    async dispatch(intent) {
      const i = JSON.parse(intent.toString());
      h.started++;
      if (h.gate) await h.gate.promise;
      if (h.delayMs) await sleep(h.delayMs);
      h.dispatches.push(i);
      return { jsonrpc: '2.0', id: i.rpcId, result: { echo: i.p } };
    },
    async handleUnstored(req) {
      h.unstoredStarted++;
      if (h.unstoredGate) await h.unstoredGate.promise;
      if (h.delayMs) await sleep(h.delayMs);
      h.unstored++;
      return { jsonrpc: '2.0', id: req.id, result: { read: req.params } };
    },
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

// a stream whose write result and drain are under the test's control; data in is synchronous
function fakeStream() {
  const s = new EventEmitter();
  s.writes = [];
  s.blocked = false;
  s.write = (buf) => { s.writes.push(buf); if (s.onWrite) s.onWrite(buf); return !s.blocked; };
  s.feed = (buf) => s.emit('data', buf);
  s.release = () => { s.blocked = false; s.emit('drain'); };
  s.end = () => {};
  return s;
}

// two real sessions over crossed in-memory streams
function makePair(o = {}) {
  const linkId = o.linkId || 'link-' + rid();
  const exporter = crypto.randomBytes(32);
  const expA = o.exporterA || exporter, expB = o.exporterB || exporter;
  const aToB = new PassThrough(), bToA = new PassThrough();
  const connA = makeConn(Duplex.from({ readable: bToA, writable: aToB }), expA, () => { aToB.end(); });
  const connB = makeConn(Duplex.from({ readable: aToB, writable: bToA }), expB, () => { bToA.end(); });
  const jA = tmpJournal(true, linkId), jB = tmpJournal(true, linkId);
  const hA = makeHandler(), hB = makeHandler();
  const phasesA = [], phasesB = [];
  const sA = createSession({ conn: connA, linkId, kind: 'device', role: 'dialer', journal: jA, handler: hA, onPhase: (p) => phasesA.push(p) });
  const sB = createSession({ conn: connB, linkId, kind: 'device', role: 'listener', journal: jB, handler: hB, onPhase: (p) => phasesB.push(p) });
  cleanups.push(() => { sA.close('test_end'); sB.close('test_end'); });
  return { linkId, connA, connB, jA, jB, hA, hB, sA, sB, phasesA, phasesB };
}
async function readyPair(o) {
  const p = makePair(o);
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.sA.phase === 'ready' && p.sB.phase === 'ready');
  return p;
}

// raw bytes of one record (4-byte prefix + envelope json), optionally with trailing blanks to reach an exact length
function rawRecord({ lane, type, id, bodyBytes, epoch, seq, pad = 0 }) {
  const f = ['"v":1', `"lane":${lane}`, `"type":"${type}"`, `"id":"${id}"`, `"body":"${bodyBytes.toString('base64')}"`];
  if (epoch !== undefined) f.push(`"epoch":"${epoch}"`, `"seq":${seq}`);
  const rec = Buffer.from('{' + f.join(',') + '}' + ' '.repeat(pad), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(rec.length, 0);
  return Buffer.concat([head, rec]);
}
function recordOfLength(spec, n) {
  const base = rawRecord(spec).length - 4;
  assert.ok(base <= n, 'envelope already longer than ' + n);
  const out = rawRecord(Object.assign({}, spec, { pad: n - base }));
  assert.strictEqual(out.readUInt32BE(0), n);
  assert.strictEqual(out.length - 4, n);
  return out;
}

// a scripted peer talking to one real session over a fake stream
function rawPeer(o = {}) {
  const rawRole = o.rawRole || 'dialer', sessRole = o.sessRole || 'listener';
  const exporter = o.exporter || crypto.randomBytes(32);
  const linkId = o.linkId || 'link-' + rid();
  const stream = fakeStream();
  const conn = makeConn(stream, exporter);
  const frames = [];
  const dec = frame.createDecoder({
    onFrame: (rec) => { try { frames.push(frame.decodeFrame(rec)); } catch (_) { /* ignore */ } },
    onError: () => {},
  });
  stream.onWrite = (b) => dec.push(b);
  const j = o.journal || tmpJournal(true, linkId);
  const h = o.handler || makeHandler();
  const phases = [];
  const session = createSession(Object.assign({ conn, linkId, kind: o.kind || 'device', role: sessRole, journal: j, handler: h,
    onPhase: (p) => phases.push(p) }, o.sessOpts || {}));
  cleanups.push(() => session.close('test_end'));
  const raw = {
    session, conn, stream, frames, journal: j, handler: h, phases, tx: o.tx || rid(), exporter, linkId, rawRole,
    ofType: (type) => frames.filter((f) => f.frame.type === type),
    waitFor: (type, pred) => waitUntil(() => frames.find((f) => f.frame.type === type && (!pred || pred(f)))),
    send(spec) { const enc = frame.encodeFrame(spec); stream.feed(enc.bytes); return enc; },
    sendBytes(b) { stream.feed(b); },
    ctl(type, bodyObj) { return raw.send({ lane: 0, type, id: rid(), bodyObj }); },
    helloBody(over) {
      const b = hello.buildHello({ link: wireLink(linkId), role: rawRole, snapshot: { tx: raw.tx, first: 1, next: 1, ack: 0, reset: false },
        caps: hello.PHASE_CAPS, nonce: rid() });
      return Object.assign(b, over || {});
    },
    async sendHello(over) {
      raw.myHello = raw.ctl('hello', raw.helloBody(over));
      raw.sessHello = await raw.waitFor('hello');
      return raw.sessHello;
    },
    proofFor(role, opts) {
      const mine = raw.myHello.bodyBytes, theirs = raw.sessHello.bodyBytes;
      const d = rawRole === 'dialer' ? mine : theirs, l = rawRole === 'dialer' ? theirs : mine;
      return hello.readyProof(Object.assign({ exporter, role, dialerHelloBytes: d, listenerHelloBytes: l }, opts || {}));
    },
    async handshake(over) {
      await raw.sendHello(over);
      raw.ctl('ready', { version: 1, proof: raw.proofFor(rawRole) });
      await raw.waitFor('ready');
    },
    async toReady(over) {
      await raw.handshake(over);
      raw.ctl('synced', { tx: raw.tx, through: 0 });
      await waitUntil(() => session.phase === 'ready');
    },
    stored(seq, so = {}) {
      const id = so.id || rid();
      const bodyObj = so.bodyObj || { jsonrpc: '2.0', id, method: so.method || 'Echo', params: so.params || { n: seq } };
      return raw.send({ lane: so.lane === undefined ? 1 : so.lane, type: 'rpc', id, bodyObj, epoch: so.epoch || raw.tx, seq });
    },
    unstoredRead(params) {
      const id = rid();
      raw.send({ lane: 1, type: 'rpc', id, bodyObj: { jsonrpc: '2.0', id, method: 'Read', params: params || {} } });
      return id;
    },
  };
  session.start();
  return raw;
}
const rawOf = (o = {}) => rawPeer(o);

// ---- case 12: a replaced session is fenced -----------------------------------------------------------------
test('case 12: after the replacement a drain, a late call and late bytes on the old stream write and admit nothing', async () => {
  const r = rawOf();
  await r.toReady();
  await sleep(20);
  r.stream.blocked = true;
  const base = r.stream.writes.length;
  for (let i = 0; i < 4; i++) r.session.notify('x_maestro/status.patch', { full: true, agents: [] }, { lane: 2 });
  r.session.notify('x_maestro/status.patch', { full: true, agents: [] }, { lane: 1 });
  assert.strictEqual(r.stream.writes.length - base, 1, 'one frame written, the writer waits for drain');
  r.session.close('replaced');
  assert.strictEqual(r.conn.closed, 'replaced');
  const n = r.stream.writes.length;
  r.stream.release();
  r.stream.emit('drain');
  await sleep(40);
  assert.strictEqual(r.stream.writes.length, n, 'a drain on the fenced stream must not write');
  // every public entry point is dead too
  await assert.rejects(r.session.request('Read', {}, { lane: 1 }), (e) => e.code === 'unavailable');
  await assert.rejects(r.session.request('Echo', {}, { lane: 1, stored: true }), (e) => e.code === 'unavailable');
  r.session.notify('x_maestro/status.patch', { full: true, agents: [] }, { lane: 2 });
  assert.strictEqual(r.session.notifyStored('x_maestro/tasks.update', {}, { lane: 1 }), false);
  // late bytes (a stored frame and a ping) are neither admitted nor answered
  r.stored(1);
  r.ctl('ping', { token: rid() });
  r.ctl('stop', {});
  await sleep(40);
  assert.strictEqual(r.stream.writes.length, n);
  assert.strictEqual(r.handler.admits, 0);
  assert.strictEqual(inboxCount(r.journal), 0);
  assert.strictEqual(r.journal.get(r.linkId).rx, null);
  assert.strictEqual(r.session.phase, 'closed');
});

test('case 12: an unstored handler that finishes after the replacement writes no reply on the old stream', async () => {
  const h = makeHandler();
  h.unstoredGate = deferred();
  const r = rawOf({ handler: h });
  await r.toReady();
  r.unstoredRead({ k: 1 });
  await waitUntil(() => h.unstoredStarted === 1);
  r.session.close('replaced');
  const n = r.stream.writes.length;
  h.unstoredGate.resolve();
  await sleep(40);
  await waitUntil(() => h.unstored === 1);
  assert.strictEqual(r.stream.writes.length, n);
  assert.strictEqual(r.ofType('rpc').length, 0);
});

test('case 12: a stored dispatch that ends after the replacement answers once, on the new stream only', async () => {
  const linkId = 'link-' + rid();
  const j = tmpJournal(true, linkId);
  const h = makeHandler();
  h.gate = deferred();
  const inFlight = new Map();
  const r1 = rawOf({ linkId, journal: j, handler: h, sessOpts: { inFlight } });
  await r1.toReady();
  r1.stored(1);
  await waitUntil(() => h.started === 1);
  assert.strictEqual(sql(j, 'SELECT decision FROM inbox')[0].decision, 'dispatching');
  r1.session.close('replaced');
  const n1 = r1.stream.writes.length;
  const r2 = rawOf({ linkId, journal: j, handler: h, tx: r1.tx, sessOpts: { inFlight } });
  await r2.toReady({ next: 2 });
  h.gate.resolve();
  const reply = await r2.waitFor('rpc', (f) => f.frame.epoch !== undefined);
  assert.deepStrictEqual(reply.body.result, { echo: { n: 1 } });
  await sleep(60);
  assert.strictEqual(r2.ofType('rpc').filter((f) => f.frame.epoch !== undefined).length, 1);
  assert.strictEqual(r1.stream.writes.length, n1, 'nothing more through the old stream');
  assert.strictEqual(h.started, 1);
  assert.strictEqual(h.dispatches.length, 1);
  // a frame arriving late on the old stream is not admitted
  r1.stored(2, { params: { n: 2 } });
  await sleep(30);
  assert.strictEqual(h.admits, 1);
  assert.strictEqual(inboxCount(j), 1);
});

// ---- case 15: malformed bodies at session level -------------------------------------------------------------
const reqText = (id, params) => `{"jsonrpc":"2.0","id":"${id}","method":"Read","params":${params}}`;
const V15 = [
  ['a duplicate key', (id) => Buffer.from(`{"jsonrpc":"2.0","id":"${id}","method":"Read","params":{},"method":"Read"}`)],
  ['a nested duplicate key', (id) => Buffer.from(reqText(id, '{"a":{"b":1,"b":2}}'))],
  ['17 nested arrays', (id) => Buffer.from(reqText(id, `{"a":${'['.repeat(17)}${']'.repeat(17)}}`))],
  ['a forbidden key', (id) => Buffer.from(reqText(id, '{"__proto__":{}}'))],
  ['a byte order mark', (id) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(reqText(id, '{}'))])],
  ['an escaped lone high surrogate', (id) => Buffer.from(reqText(id, '{"t":"\\ud800"}'))],
  ['an escaped lone low surrogate', (id) => Buffer.from(reqText(id, '{"t":"\\udc00"}'))],
  ['a string over 8192 bytes', (id) => Buffer.from(reqText(id, `{"t":"${'a'.repeat(8193)}"}`))],
  ['invalid UTF-8', (id) => Buffer.concat([Buffer.from(`{"jsonrpc":"2.0","id":"${id}","method":"Read","params":{"t":"`), Buffer.from([0xff]), Buffer.from('"}}')])],
  ['NaN', (id) => Buffer.from(reqText(id, '{"n":NaN}'))],
];
for (const [name, mk] of V15) {
  for (const stored of [false, true]) {
    test(`case 15: ${name} in a ${stored ? 'stored' : 'unstored'} body closes the session; nothing is admitted and the inbox stays empty`, async () => {
      const r = rawOf();
      await r.toReady();
      const id = rid();
      const body = mk(id);
      r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id, bodyBytes: body, epoch: stored ? r.tx : undefined, seq: stored ? 1 : undefined }));
      await waitUntil(() => r.conn.closed);
      assert.strictEqual(r.conn.closed, 'bad_frame');
      assert.strictEqual(r.handler.admits, 0);
      assert.strictEqual(r.handler.started, 0);
      assert.strictEqual(r.handler.unstoredStarted, 0);
      assert.strictEqual(r.handler.notifications.length, 0);
      assert.strictEqual(inboxCount(r.journal), 0);
      assert.strictEqual(r.journal.get(r.linkId).rx, null);
      assert.strictEqual(r.journal.get(r.linkId).rx_ack, 0);
      assert.strictEqual(r.ofType('rpc').length, 0);
    });
  }
}

test('case 15: the same frames with a well formed body are handled; 16 deep nesting and an escaped surrogate pair pass', async () => {
  const r = rawOf();
  await r.toReady();
  let id = rid();
  r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id, bodyBytes: Buffer.from(reqText(id, '{"t":"\\ud83d\\ude00"}')) }));
  await waitUntil(() => r.handler.unstoredStarted === 1);
  id = rid();
  r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id, bodyBytes: Buffer.from(reqText(id, `{"a":${'['.repeat(14)}${']'.repeat(14)}}`)) }));
  await waitUntil(() => r.handler.unstoredStarted === 2);
  id = rid();
  r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id, bodyBytes: Buffer.from(`{"jsonrpc":"2.0","id":"${id}","method":"Echo","params":{}}`), epoch: r.tx, seq: 1 }));
  await waitUntil(() => r.handler.admits === 1);
  assert.strictEqual(r.conn.closed, null);
  assert.strictEqual(inboxCount(r.journal), 1);
});

// ---- case 16: wrong exporter, wrong role ---------------------------------------------------------------------
const wrongProofs = [
  ['a different exporter', (r) => r.proofFor('dialer', { exporter: crypto.randomBytes(32) })],
  ['the wrong role label', (r) => r.proofFor('listener')],
  ['the hellos in the wrong order', (r) => hello.readyProof({ exporter: r.exporter, role: 'dialer', dialerHelloBytes: r.sessHello.bodyBytes, listenerHelloBytes: r.myHello.bodyBytes })],
];
for (const [name, mk] of wrongProofs) {
  test(`case 16: a ready proof computed with ${name} closes the session; no traffic is admitted afterwards`, async () => {
    const r = rawOf();
    await r.sendHello();
    const proof = mk(r);
    assert.notStrictEqual(proof, r.proofFor('dialer'));
    r.ctl('ready', { version: 1, proof });
    await waitUntil(() => r.conn.closed);
    assert.strictEqual(r.conn.closed, 'bad_proof');
    assert.strictEqual(r.session.phase, 'closed');
    r.ctl('synced', { tx: r.tx, through: 0 });
    r.stored(1);
    await sleep(30);
    assert.strictEqual(r.handler.admits, 0);
    assert.strictEqual(inboxCount(r.journal), 0);
    assert.ok(!r.phases.includes('reconciling') && !r.phases.includes('ready'));
    assert.strictEqual(r.handler.readies, 0);
  });
}

test('case 16: two real sessions holding different exporters both close and never become ready', async () => {
  const p = makePair({ exporterA: crypto.randomBytes(32), exporterB: crypto.randomBytes(32) });
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.connA.closed !== null && p.connB.closed !== null);
  // whichever side checks first closes with bad_proof; the other may see the stream end first
  assert.ok([p.connA.closed, p.connB.closed].includes('bad_proof'), [p.connA.closed, p.connB.closed].join());
  for (const c of [p.connA.closed, p.connB.closed]) assert.ok(['bad_proof', 'transport'].includes(c), c);
  assert.ok(!p.phasesA.includes('ready') && !p.phasesB.includes('ready'));
  assert.strictEqual(p.hA.readies + p.hB.readies, 0);
  await assert.rejects(p.sA.request('Read', {}, { lane: 1 }), (e) => e.code === 'unavailable');
});

// ---- case 19: the same JSON-RPC id from both sides at once ---------------------------------------------------
for (const [label, storedA, storedB] of [['A stored, B unstored', true, false], ['A unstored, B stored', false, true]]) {
  test(`case 19: the same rpc id issued at once in both directions (${label}): each reply reaches its own requester, each handler runs once`, async () => {
    const p = await readyPair();
    p.hA.delayMs = 30; p.hB.delayMs = 30;
    const id = rid();
    const ask = (s, from, stored) => s.request(stored ? 'Echo' : 'Read', { from }, { lane: 1, stored, id });
    const pa = ask(p.sA, 'A', storedA), pb = ask(p.sB, 'B', storedB);
    assert.strictEqual(p.sA.status().outstanding, 1);
    assert.strictEqual(p.sB.status().outstanding, 1);
    const [ra, rb] = await Promise.all([pa, pb]);
    assert.deepStrictEqual(ra, storedA ? { echo: { from: 'A' } } : { read: { from: 'A' } });
    assert.deepStrictEqual(rb, storedB ? { echo: { from: 'B' } } : { read: { from: 'B' } });
    // A's request is served by B's handler and B's by A's: one dispatch each, of the right kind
    assert.strictEqual(p.hB.started, storedA ? 1 : 0);
    assert.strictEqual(p.hB.unstoredStarted, storedA ? 0 : 1);
    assert.strictEqual(p.hA.started, storedB ? 1 : 0);
    assert.strictEqual(p.hA.unstoredStarted, storedB ? 0 : 1);
    await sleep(40);
    assert.strictEqual(p.hA.started + p.hA.unstoredStarted, 1);
    assert.strictEqual(p.hB.started + p.hB.unstoredStarted, 1);
    assert.strictEqual(p.sA.phase, 'ready');
    assert.strictEqual(p.sB.phase, 'ready');
    assert.strictEqual(p.sA.status().outstanding, 0);
    assert.strictEqual(p.sB.status().outstanding, 0);
  });
}

// ---- case 31: sends during reconciling and resetting wait, STOP is still answered ----------------------------
test('case 31: both sides asking before ready get unavailable and nothing is admitted; afterwards both directions work', async () => {
  const p = makePair();
  p.sA.start(); p.sB.start();
  const early = [p.sA.request('Echo', { x: 1 }, { lane: 1, stored: true }), p.sB.request('Read', { x: 2 }, { lane: 1 }),
    p.sB.request('Echo', { x: 3 }, { lane: 1, stored: true }), p.sA.request('Read', { x: 4 }, { lane: 1 })];
  for (const e of early) await assert.rejects(e, (err) => err.code === 'unavailable');
  await waitUntil(() => p.sA.phase === 'ready' && p.sB.phase === 'ready');
  assert.strictEqual(p.hA.admits + p.hB.admits, 0);
  assert.strictEqual(p.hA.started + p.hB.started + p.hA.unstoredStarted + p.hB.unstoredStarted, 0);
  const [a, b] = await Promise.all([p.sA.request('Echo', { y: 1 }, { lane: 1, stored: true }), p.sB.request('Echo', { y: 2 }, { lane: 1, stored: true })]);
  assert.deepStrictEqual(a, { echo: { y: 1 } });
  assert.deepStrictEqual(b, { echo: { y: 2 } });
  assert.strictEqual(p.hA.started, 1);
  assert.strictEqual(p.hB.started, 1);
});

test('case 31: while reconciling, local sends wait, the peer\'s stored send is held, and STOP is answered', async () => {
  let stops = 0;
  const r = rawOf({ sessOpts: { onStop: () => { stops++; } } });
  await r.handshake();
  assert.strictEqual(r.session.phase, 'reconciling');
  await assert.rejects(r.session.request('Echo', {}, { stored: true, lane: 1 }), (e) => e.code === 'unavailable');
  await assert.rejects(r.session.request('Read', {}, { lane: 1 }), (e) => e.code === 'unavailable');
  r.session.notify('x_maestro/status.patch', { full: true, agents: [] }, { lane: 2 });
  assert.strictEqual(r.session.notifyStored('x_maestro/tasks.update', {}, { lane: 1 }), false);
  r.stored(1);
  await waitUntil(() => r.handler.admits === 1);
  const stopEnc = r.ctl('stop', {});
  const stopped = await r.waitFor('stopped');
  assert.strictEqual(stopped.body.request, stopEnc.frame.id);
  assert.strictEqual(stops, 1);
  await sleep(40);
  assert.strictEqual(r.session.phase, 'reconciling');
  assert.strictEqual(r.handler.started, 0, 'no dispatch before both synced markers');
  assert.strictEqual(r.ofType('rpc').length, 0, 'nothing but control frames written');
  assert.strictEqual(r.journal.outboundFrom(r.linkId, 1).length, 0);
  r.ctl('synced', { tx: r.tx, through: 1 });
  await waitUntil(() => r.session.phase === 'ready');
  await waitUntil(() => r.handler.started === 1);
});

test('case 31: while resetting, local sends wait and STOP is answered at once', async () => {
  let stops = 0;
  const r = rawOf({ rawRole: 'listener', sessRole: 'dialer', sessOpts: { onStop: () => { stops++; } } });
  await r.handshake({ reset: true });
  await r.waitFor('reset_begin');
  assert.strictEqual(r.session.phase, 'resetting');
  await assert.rejects(r.session.request('Echo', {}, { stored: true, lane: 1 }), (e) => e.code === 'unavailable');
  await assert.rejects(r.session.request('Read', {}, { lane: 1 }), (e) => e.code === 'unavailable');
  const stopEnc = r.ctl('stop', {});
  const stopped = await r.waitFor('stopped');
  assert.strictEqual(stopped.body.request, stopEnc.frame.id);
  assert.strictEqual(stops, 1);
  await sleep(30);
  assert.strictEqual(r.session.phase, 'resetting');
  assert.strictEqual(r.conn.closed, null);
  assert.strictEqual(r.ofType('rpc').length, 0);
  assert.strictEqual(r.handler.started, 0);
});

// ---- case 37: saturated lanes, blocked writer, STOP ------------------------------------------------------------
// The session has no lane 3 sender (bulk chunks are not produced by this layer), so lanes 1 and 2 stand in for the saturated
// lanes; the writer-level property under test (one frame outstanding, STOP first at the next boundary) does not depend on the lane.
test('case 37: saturated lanes and a writer blocked on drain: STOP is asserted at once, answered at the next frame boundary, one application frame outstanding', async () => {
  const stops = [];
  const r = rawOf({ sessOpts: { onStop: () => stops.push(Date.now()) } });
  await r.toReady();
  await sleep(30);
  r.stream.blocked = true;
  const base = r.frames.length;
  const status = { full: false, agents: [{ slug: 'a', state: 'idle' }] };
  for (let i = 0; i < 40; i++) {
    r.session.notify('x_maestro/status.patch', status, { lane: 1 });
    r.session.notify('x_maestro/status.patch', status, { lane: 2 });
  }
  assert.strictEqual(r.frames.length - base, 1, 'at most one application frame outstanding to the writer');
  const stopEnc = r.ctl('stop', {});
  assert.strictEqual(stops.length, 1, 'the stop is asserted at receipt, not behind the writer');
  assert.strictEqual(r.frames.length - base, 1, 'still one outstanding frame');
  const t0 = Date.now();
  r.stream.release();
  const stopped = await r.waitFor('stopped');
  assert.ok(Date.now() - t0 < 500, 'answered promptly after the drain');
  assert.strictEqual(stopped.body.request, stopEnc.frame.id);
  assert.strictEqual(r.frames.indexOf(stopped) - base, 1, 'stopped is the very next frame after the one that was blocked');
  await waitUntil(() => r.frames.length - base >= 81);
  const after = r.frames.slice(r.frames.indexOf(stopped) + 1).map((f) => f.frame.lane);
  assert.deepStrictEqual(after, after.slice().sort((a, b) => a - b), 'lane 1 frames go out before lane 2');
  assert.strictEqual(r.ofType('stopped').length, 1);
});

// ---- cases 74, 75, 76: STOP is independent of window, rate and storage -----------------------------------------
test('case 74: STOP with a full send window is answered at once and never takes a sequence', async () => {
  const ft = fakeTimers();
  let stops = 0;
  const r = rawOf({ sessOpts: { setTimer: ft.setTimer, clearTimer: ft.clearTimer, onStop: () => { stops++; } } });
  await r.toReady();
  for (let i = 0; i < 32; i++) r.session.request('Echo', { i }, { stored: true, lane: 1 }).catch(() => {});
  await waitUntil(() => r.ofType('rpc').filter((f) => f.frame.epoch !== undefined).length === 32);
  await assert.rejects(r.session.request('Echo', {}, { stored: true, lane: 1 }), (e) => e.code === 'busy');
  assert.strictEqual(r.journal.get(r.linkId).next, 33);
  const stopEnc = r.ctl('stop', {});
  const stopped = await r.waitFor('stopped');
  assert.strictEqual(stopped.body.request, stopEnc.frame.id);
  assert.strictEqual(stopped.frame.epoch, undefined);
  assert.strictEqual(stopped.frame.seq, undefined);
  assert.strictEqual(stops, 1);
  assert.strictEqual(r.journal.get(r.linkId).next, 33, 'the stop took no sequence position');
  // the one position reserved for cancellation is still free, and a second stop is answered too
  r.session.request('Cancel', {}, { stored: true, lane: 0 }).catch(() => {});
  await waitUntil(() => r.journal.get(r.linkId).next === 34);
  const stop2 = r.ctl('stop', {});
  await waitUntil(() => r.ofType('stopped').some((f) => f.body.request === stop2.frame.id));
  assert.strictEqual(stops, 2);
  assert.strictEqual(r.journal.get(r.linkId).next, 34);
  assert.strictEqual(r.conn.closed, null);
});

test('case 75: STOP with the rate limit exhausted is answered; ordinary requests are refused busy', async () => {
  const linkId = 'link-' + rid();
  const serve = { agentsList: async () => ({ result: { agents: [] } }) };
  const handler = rpc.createHandler({ linkId, kind: 'device', serve, rate: rpc.createRate({ perMinute: 2 }) });
  let stops = 0;
  const r = rawOf({ linkId, handler, sessOpts: { onStop: () => { stops++; } } });
  await r.toReady();
  const ask = () => {
    const id = rid();
    r.send({ lane: 1, type: 'rpc', id, bodyObj: { jsonrpc: '2.0', id, method: 'x_maestro/agents.list', params: {} } });
    return waitUntil(() => r.frames.find((f) => f.frame.type === 'rpc' && f.body.id === id));
  };
  assert.ok((await ask()).body.result);
  assert.ok((await ask()).body.result);
  const third = await ask();
  assert.strictEqual(third.body.error.message, 'busy', 'precondition: the limit is exhausted');
  for (let i = 0; i < 3; i++) {
    const stopEnc = r.ctl('stop', {});
    const stopped = await waitUntil(() => r.frames.find((f) => f.frame.type === 'stopped' && f.body.request === stopEnc.frame.id));
    assert.ok(stopped);
  }
  assert.strictEqual(stops, 3);
  assert.strictEqual((await ask()).body.error.message, 'busy');
  assert.strictEqual(r.session.phase, 'ready');
});

function flaky(real) {
  const st = { failing: false };
  const journal = new Proxy(real, {
    get(t, k) {
      const v = t[k];
      if (typeof v !== 'function') return v;
      return (...a) => { if (st.failing) throw new Error('disk failure'); return v.apply(t, a); };
    },
  });
  return { journal, st };
}

test('case 76: STOP with failing storage is answered and the session stays up', async () => {
  const linkId = 'link-' + rid();
  const fj = flaky(tmpJournal(true, linkId));
  let stops = 0;
  const r = rawOf({ linkId, journal: fj.journal, sessOpts: { onStop: () => { stops++; } } });
  await r.toReady();
  fj.st.failing = true;
  for (let i = 0; i < 3; i++) {
    const stopEnc = r.ctl('stop', {});
    await waitUntil(() => r.frames.find((f) => f.frame.type === 'stopped' && f.body.request === stopEnc.frame.id));
  }
  assert.strictEqual(stops, 3);
  assert.strictEqual(r.conn.closed, null);
  assert.strictEqual(r.session.phase, 'ready');
});

test('case 76: with failing storage an ordinary stored frame is never acknowledged and nothing is dispatched', async () => {
  const linkId = 'link-' + rid();
  const real = tmpJournal(true, linkId);
  const fj = flaky(real);
  const r = rawOf({ linkId, journal: fj.journal });
  await r.toReady();
  fj.st.failing = true;
  r.stored(1);
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'internal');
  assert.strictEqual(r.ofType('ack').length, 0);
  assert.strictEqual(r.handler.started, 0);
  assert.strictEqual(inboxCount(real), 0);
});

test('case 76: repeated STOP behind a blocked writer asserts the stop every time and the last request is always answered', async () => {
  const stopsSeen = [];
  const r = rawOf({ sessOpts: { onStop: () => stopsSeen.push(1) } });
  await r.toReady();
  await sleep(30);
  r.stream.blocked = true;
  r.session.notify('x_maestro/status.patch', { full: true, agents: [] }, { lane: 1 });
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(r.ctl('stop', {}).frame.id);
  assert.strictEqual(stopsSeen.length, 5, 'asserted at receipt each time');
  r.stream.release();
  await waitUntil(() => r.ofType('stopped').some((f) => f.body.request === ids[4]));
  assert.ok(r.ofType('stopped').every((f) => ids.includes(f.body.request)));
});

test('case 76: repeated STOP behind a blocked writer coalesces on one reserved slot (one unsent stopped, naming the latest request)', {
  todo: 'session.js handleStop (line ~293) queues one `stopped` per stop frame at the front of lane 0: 5 stops behind a blocked writer leave 5 unsent stopped frames; protocol "One reserved STOP slot replaces redundant unsent stops with a single stop assertion" expects at most 1',
}, async () => {
  const r = rawOf();
  await r.toReady();
  await sleep(30);
  r.stream.blocked = true;
  r.session.notify('x_maestro/status.patch', { full: true, agents: [] }, { lane: 1 });
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(r.ctl('stop', {}).frame.id);
  r.stream.release();
  await sleep(80);
  const got = r.ofType('stopped');
  assert.ok(got.length <= 1, 'unsent stops pile up: ' + got.length + ' stopped frames');
  assert.ok(got.length === 0 || got[0].body.request === ids[4]);
});

// ---- cases 108 and 117: a pong under another exporter does not refresh anything -------------------------------
test('case 117: the idle ping is a lowercase lane 0 unstored ping naming a token; only the matching exporter proof sets the pong time', async () => {
  let mono = 1000;
  const ft = fakeTimers();
  const r = rawOf({ sessOpts: { setTimer: ft.setTimer, clearTimer: ft.clearTimer, monotonic: () => mono } });
  await r.toReady();
  ft.advance(10000);
  const ping = await r.waitFor('ping');
  assert.strictEqual(ping.frame.type, 'ping');
  assert.strictEqual(ping.frame.lane, 0);
  assert.strictEqual(ping.frame.epoch, undefined);
  assert.deepStrictEqual(Object.keys(ping.body), ['token']);
  assert.strictEqual(r.session.status().lastPongMs, null);
  mono = 7777;
  r.ctl('pong', { token: ping.body.token, proof: hello.pongProof(r.exporter, ping.body.token) });
  await waitUntil(() => r.session.status().lastPongMs === 7777);
  assert.strictEqual(r.conn.closed, null);
});

for (const [name, mk] of [
  ['the right token under another exporter', (r, tok) => ({ token: tok, proof: hello.pongProof(crypto.randomBytes(32), tok) })],
  ['a proof for another token under the right exporter', (r, tok) => ({ token: tok, proof: hello.pongProof(r.exporter, rid()) })],
  ['a proof made without the pong: label', (r, tok) => ({ token: tok, proof: crypto.createHmac('sha256', r.exporter).update(Buffer.from(tok, 'ascii')).digest('hex') })],
]) {
  test(`case 108: a pong carrying ${name} does not refresh the idle timer or the pong time`, async () => {
    let mono = 1000;
    const ft = fakeTimers();
    const r = rawOf({ sessOpts: { setTimer: ft.setTimer, clearTimer: ft.clearTimer, monotonic: () => mono } });
    await r.toReady();
    ft.advance(10000);
    const ping = await r.waitFor('ping');
    mono = 5555;
    r.ctl('pong', mk(r, ping.body.token));
    await sleep(20);
    assert.strictEqual(r.session.status().lastPongMs, null, 'the pong time is untouched');
    ft.advance(5000);
    assert.ok(r.conn.closed, 'a session without a valid pong is closed within the 5 s window');
    assert.ok(['bad_pong', 'pong_timeout'].includes(r.conn.closed));
    assert.strictEqual(r.session.status().lastPongMs, null);
  });
}

test('case 108: an unsolicited pong (no ping outstanding) closes the session and sets no pong time', async () => {
  const r = rawOf();
  await r.toReady();
  const token = rid();
  r.ctl('pong', { token, proof: hello.pongProof(r.exporter, token) });
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_pong');
  assert.strictEqual(r.session.status().lastPongMs, null);
});

// ---- case 116: exact edges and the content digest -------------------------------------------------------------
const pingSpec = () => ({ lane: 0, type: 'ping', id: rid(), bodyBytes: Buffer.from(JSON.stringify({ token: rid() })) });

test('case 116: a lane 0 control frame of exactly 2048 octets is accepted, 2049 refused (decoder level)', () => {
  const rec = (n) => recordOfLength(pingSpec(), n).subarray(4);
  assert.strictEqual(frame.decodeFrame(rec(2048)).frame.type, 'ping');
  assert.throws(() => frame.decodeFrame(rec(2049)), (e) => e.code === 'bad_frame');
});

test('case 116: through a ready session, a 2048 octet ping is answered and a 2049 octet one closes it', async () => {
  let r = rawOf();
  await r.toReady();
  const spec = pingSpec();
  r.sendBytes(recordOfLength(spec, 2048));
  const pong = await r.waitFor('pong');
  assert.strictEqual(pong.body.token, JSON.parse(spec.bodyBytes.toString()).token);
  assert.strictEqual(r.conn.closed, null);

  r = rawOf();
  await r.toReady();
  r.sendBytes(recordOfLength(pingSpec(), 2049));
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_frame');
  assert.strictEqual(r.ofType('pong').length, 0);
});

test('case 116: a hello of 2049 and of 4096 octets is accepted and completes the handshake', async () => {
  for (const n of [2049, 4096]) {
    const r = rawOf();
    const bodyBytes = Buffer.from(JSON.stringify(r.helloBody()));
    r.myHello = { bodyBytes };
    r.sendBytes(recordOfLength({ lane: 0, type: 'hello', id: rid(), bodyBytes }, n));
    r.sessHello = await r.waitFor('hello');
    r.ctl('ready', { version: 1, proof: r.proofFor('dialer') });
    await r.waitFor('ready');
    r.ctl('synced', { tx: r.tx, through: 0 });
    await waitUntil(() => r.session.phase === 'ready');
    assert.strictEqual(r.conn.closed, null, 'hello of ' + n);
  }
});

test('case 116: a hello of 4097 octets is refused: closed, no ready sent', async () => {
  const r = rawOf();
  const bodyBytes = Buffer.from(JSON.stringify(r.helloBody()));
  r.sendBytes(recordOfLength({ lane: 0, type: 'hello', id: rid(), bodyBytes }, 4097));
  await waitUntil(() => r.conn.closed);
  assert.strictEqual(r.conn.closed, 'bad_frame');
  assert.strictEqual(r.ofType('ready').length, 0);
  assert.throws(() => frame.decodeFrame(recordOfLength({ lane: 0, type: 'hello', id: rid(), bodyBytes }, 4097).subarray(4)));
  assert.ok(frame.decodeFrame(recordOfLength({ lane: 0, type: 'hello', id: rid(), bodyBytes }, 4096).subarray(4)));
});

test('case 116: a stored lane 0 rpc (CancelTask shape) of exactly 2048 octets is admitted', async () => {
  const r = rawOf();
  await r.toReady();
  const id = rid();
  const bodyBytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'Cancel', params: { id: rid() } }));
  r.sendBytes(recordOfLength({ lane: 0, type: 'rpc', id, bodyBytes, epoch: r.tx, seq: 1 }, 2048));
  await waitUntil(() => r.handler.admits === 1);
  assert.strictEqual(r.conn.closed, null);
});

test('case 116: a stored lane 0 rpc of 2049 octets is refused like every other lane 0 frame', {
  todo: 'frame.js decodeFrame/sizeLimit apply the 2048 octet bound only to CONTROL_TYPES; a lane 0 type rpc frame is accepted up to 32768 (protocol: "Every lane 0 frame has N <= 2048, except hello")',
}, async () => {
  const r = rawOf();
  await r.toReady();
  const id = rid();
  const bodyBytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'Cancel', params: { id: rid() } }));
  r.sendBytes(recordOfLength({ lane: 0, type: 'rpc', id, bodyBytes, epoch: r.tx, seq: 1 }, 2049));
  await sleep(40);
  assert.strictEqual(r.handler.admits, 0, 'admitted a 2049 octet lane 0 frame');
  assert.ok(r.conn.closed);
});

test('case 116: the content digest is sha256(type, 0x00, one lane byte, decoded body), checked against an independent computation', async () => {
  const indep = (type, lane, body) => sha256(Buffer.from(type, 'ascii'), Buffer.from([0x00]), Buffer.from([lane]), body).toString('hex');
  const body = Buffer.from('{"a":1}');
  for (const [type, lane] of [['rpc', 0], ['rpc', 1], ['rpc', 2], ['chunk', 3], ['ping', 0], ['stop', 0]]) {
    const want = indep(type, lane, body);
    assert.strictEqual(frame.contentDigest(type, lane, body), want, `${type}/${lane}`);
    const id = rid();
    const rec = rawRecord({ lane, type, id, bodyBytes: body });
    assert.strictEqual(frame.decodeFrame(rec.subarray(4)).digest, want);
    // not the ASCII digit, not without the separator, not another lane
    assert.notStrictEqual(want, sha256(Buffer.from(type), Buffer.from([0x00]), Buffer.from(String(lane)), body).toString('hex'));
    assert.notStrictEqual(want, sha256(Buffer.from(type), Buffer.from([lane]), body).toString('hex'));
    assert.notStrictEqual(want, indep(type, (lane + 1) % 4, body));
  }
  assert.notStrictEqual(indep('rpc', 1, body), indep('ping', 1, body));
  assert.strictEqual(frame.encodeFrame({ lane: 1, type: 'rpc', id: rid(), bodyObj: { a: 1 } }).digest, indep('rpc', 1, body));

  // the digest a session records on admission and on its own stored rows is the same independent value
  const r = rawOf();
  await r.toReady();
  const sid = rid();
  const bodyIn = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: sid, method: 'Echo', params: { n: 1 } }));
  r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id: sid, bodyBytes: bodyIn, epoch: r.tx, seq: 1 }));
  await waitUntil(() => r.handler.admits === 1);
  assert.strictEqual(sql(r.journal, 'SELECT digest FROM inbox WHERE id = ?', sid)[0].digest, indep('rpc', 1, bodyIn));
  r.session.request('Echo', { q: 1 }, { stored: true, lane: 1 }).catch(() => {});
  await waitUntil(() => sql(r.journal, 'SELECT COUNT(*) AS c FROM outbox')[0].c >= 1);
  for (const row of sql(r.journal, 'SELECT lane, type, body, digest FROM outbox')) {
    assert.strictEqual(row.digest, indep(row.type, row.lane, row.body));
  }
});

// ---- case 106: shared vector, and no exporter means close before hello -------------------------------------------
const VEC_DIR = path.join(__dirname, 'fixtures');
let vec = null;
try { vec = JSON.parse(fs.readFileSync(path.join(VEC_DIR, 'mmnet-exporter-vector.json'), 'utf8')); } catch (_) { vec = null; }
const vecHasHello = !!(vec && vec.hello && vec.ready);
const skip106 = vecHasHello ? false
  : (vec ? 'vectors/tls13-exporter-vector.json records the exporter only (its "notRecordedHere" says hello bodies and role-labelled ready proofs are not recorded yet): no hello/ready vector to compare against'
    : 'no vector file at ' + VEC_DIR);

test('case 106: hello bodies, exporter and both ready proofs match the shared vector', { skip: skip106 }, () => {
  // expected shape once recorded: vec.hello.{dialer,listener} = exact decoded body text, vec.ready.{dialer,listener} = proof hex
  const exp = Buffer.from(vec.exporter.dialer, 'hex');
  assert.strictEqual(exp.length, 32);
  assert.strictEqual(vec.exporter.dialer, vec.exporter.listener);
  const d = Buffer.from(typeof vec.hello.dialer === 'string' ? vec.hello.dialer : JSON.stringify(vec.hello.dialer));
  const l = Buffer.from(typeof vec.hello.listener === 'string' ? vec.hello.listener : JSON.stringify(vec.hello.listener));
  hello.validateHello(JSON.parse(d.toString()));
  hello.validateHello(JSON.parse(l.toString()));
  assert.strictEqual(hello.readyProof({ exporter: exp, role: 'dialer', dialerHelloBytes: d, listenerHelloBytes: l }), vec.ready.dialer);
  assert.strictEqual(hello.readyProof({ exporter: exp, role: 'listener', dialerHelloBytes: d, listenerHelloBytes: l }), vec.ready.listener);
});

test('case 106: under the recorded exporter, ready and pong proofs equal an independent HMAC computation', { skip: vec ? false : 'no vector file' }, () => {
  const exp = Buffer.from(vec.exporter.dialer, 'hex');
  assert.strictEqual(exp.length, 32);
  const base = { first: 1, next: 1, ack: 0, reset: false };
  const d = Buffer.from(JSON.stringify(hello.buildHello({ link: wireLink('vec'), role: 'dialer', snapshot: Object.assign({ tx: rid() }, base), caps: hello.PHASE_CAPS, nonce: rid() })));
  const l = Buffer.from(JSON.stringify(hello.buildHello({ link: wireLink('vec'), role: 'listener', snapshot: Object.assign({ tx: rid() }, base), caps: hello.PHASE_CAPS, nonce: rid() })));
  for (const role of ['dialer', 'listener']) {
    const mac = crypto.createHmac('sha256', exp).update(Buffer.from(role, 'ascii')).update(Buffer.from([0])).update(sha256(d)).update(sha256(l)).digest('hex');
    assert.strictEqual(hello.readyProof({ exporter: exp, role, dialerHelloBytes: d, listenerHelloBytes: l }), mac);
  }
  const token = rid();
  assert.strictEqual(hello.pongProof(exp, token), crypto.createHmac('sha256', exp).update('pong:' + token, 'ascii').digest('hex'));
});

for (const [name, exporter] of [['missing', undefined], ['null', null], ['16 octets', Buffer.alloc(16)], ['33 octets', Buffer.alloc(33)], ['not a Buffer', new Uint8Array(32)]]) {
  test(`case 106: an exporter that is ${name} closes before any hello is sent`, async () => {
    const stream = fakeStream();
    const conn = makeConn(stream, exporter);
    const linkId = 'link-' + rid();
    const s = createSession({ conn, linkId, kind: 'device', role: 'dialer', journal: tmpJournal(true, linkId), handler: makeHandler() });
    cleanups.push(() => s.close('test_end'));
    s.start();
    assert.strictEqual(conn.closed, 'no_exporter');
    assert.strictEqual(stream.writes.length, 0);
  });
}

// ---- case 101: install links ----------------------------------------------------------------------------------
function installPeer() {
  const linkId = 'link-' + rid();
  const calls = [];
  const spy = (n) => async () => { calls.push(n); return { result: {} }; };
  const serve = { agentsList: spy('agentsList'), sendMessage: spy('sendMessage'), getTask: spy('getTask'), cancelTask: spy('cancelTask'),
    interject: spy('interject'), statusSubscribe: spy('statusSubscribe') };
  const handler = rpc.createHandler({ linkId, kind: 'install', serve });
  const notes = [];
  const wrapped = Object.assign(Object.create(handler), {
    onNotification(b, c) { notes.push(b); return handler.onNotification(b, c); },
  });
  const r = rawOf({ linkId, kind: 'install', handler: wrapped });
  return { r, calls, notes };
}
const offerAll = { caps: [...hello.PHASE_CAPS, 'events1', 'actions1'] };

test('case 101: on an install link the events and actions capabilities are not negotiated even when the peer offers them', async () => {
  const { r } = installPeer();
  await r.toReady(offerAll);
  assert.deepStrictEqual(r.session.caps, hello.PHASE_CAPS);
  assert.ok(!r.session.caps.includes('events1') && !r.session.caps.includes('actions1'));
  assert.ok(!r.sessHello.body.caps.includes('events1') && !r.sessHello.body.caps.includes('actions1'));
});

test('case 101: on an install link events.emit, actions.call and lease.get are answered with an error; nothing is dispatched, no turn, no notice', async () => {
  const { r, calls, notes } = installPeer();
  await r.toReady(offerAll);
  // events.emit (stored, lane 1) with an urgent payload
  const eid = rid();
  r.stored(1, { id: eid, method: 'x_maestro/events.emit', params: { class: 'help', priority: 'urgent', summary: 'help', data: {} } });
  const ereply = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined && f.body.id === eid);
  assert.ok(ereply.body.error, 'an error reply');
  assert.ok(['unsupported', 'denied'].includes(ereply.body.error.message), ereply.body.error.message);
  // actions.call and lease.get (unstored, lane 1): unsupported on an install
  for (const [method, params] of [['x_maestro/actions.call', { name: 'go', caller: 'x', args: {} }], ['x_maestro/lease.get', { action: 'go' }]]) {
    const id = rid();
    r.send({ lane: 1, type: 'rpc', id, bodyObj: { jsonrpc: '2.0', id, method, params } });
    const reply = await waitUntil(() => r.frames.find((f) => f.frame.type === 'rpc' && f.frame.epoch === undefined && f.body.id === id));
    assert.deepStrictEqual(reply.body.error, { code: -32601, message: 'unsupported' }, method);
  }
  assert.deepStrictEqual(calls, [], 'no serving function ran');
  assert.deepStrictEqual(notes, []);
  const rows = sql(r.journal, 'SELECT decision, intent FROM inbox');
  assert.strictEqual(rows.length, 1);
  assert.ok(['refused', 'answered'].includes(rows[0].decision), rows[0].decision);   // refused, then marked answered once the reply is stored
  assert.strictEqual(rows[0].intent, null, 'no dispatch intent was created');
  assert.strictEqual(r.conn.closed, null);
});

test('case 101: an urgent events.emit on an install link is answered denied (checked before capability dispatch)', {
  todo: 'rpc.js has no kind check: events.emit has serve:null, so the handler answers unsupported (-32601); protocol "On an install link events.emit returns denied" and case 101 expect denied (-32002)',
}, async () => {
  const { r } = installPeer();
  await r.toReady(offerAll);
  const eid = rid();
  r.stored(1, { id: eid, method: 'x_maestro/events.emit', params: { class: 'help', priority: 'urgent', summary: 'help', data: {} } });
  const reply = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined && f.body.id === eid);
  assert.deepStrictEqual(reply.body.error, { code: -32002, message: 'denied' });
});
