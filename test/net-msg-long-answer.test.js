'use strict';
// Long answers over the message layer: an answer longer than 8192 bytes (the cap on any nested string of a body) still arrives
// byte for byte; an answer over the whole-body limit fails once with result_too_large; an unparseable RESPONSE body fails one
// request and keeps the session; a poisoned outbox row never makes the peer close; the sender checks its own bodies.
// Self-contained: helpers are copied from net-msg-messenger.test.js and net-msg-wire-conf.test.js.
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
const { createJournal } = require('../lib/net/msg/journal');
const { createSession, wireLink } = require('../lib/net/msg/session');
const { createMessenger } = require('../lib/net/msg/index');
const { createServe } = require('../lib/net/msg/serve');
const { createTasks } = require('../lib/net/tasks');

const rid = hello.randomId;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting: ' + fn.toString().slice(0, 120));
    await sleep(5);
  }
}

const cleanups = [];
test.after(() => { for (const f of cleanups.reverse()) { try { f(); } catch (_) { /* ignore */ } } });

// ---- helpers: text ------------------------------------------------------------------------------------------
const bytesOf = (s) => Buffer.byteLength(s, 'utf8');
// n bytes of ASCII letters that cycle (so a cut, a shift or a reorder shows)
function letters(n) {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(97 + (i % 26));
  return s;
}
// `ascii` ASCII bytes, then 'é€😀' (2+3+4 bytes) repeated until at least `min` bytes
function multibyte(ascii, min) {
  let s = letters(ascii);
  while (bytesOf(s) < min) s += 'é€😀';
  return s;
}

// ---- helpers: raw frames and journal ------------------------------------------------------------------------
const dirOf = new WeakMap();
function tmpJournal(activate, linkId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgla-'));
  const j = createJournal({ dataDir: dir });
  dirOf.set(j, dir);
  if (activate) j.activate(linkId);
  cleanups.push(() => { try { j.close(); } catch (_) { /* ignore */ } });
  return j;
}
function sql(dir, query, ...args) {
  const db = new Database(path.join(dir, 'net', 'tasks.db'), { readonly: true });
  try { return db.prepare(query).all(...args); } finally { db.close(); }
}
// A stored row put straight into the sender's outbox, whatever the journal API would say about its body (a row written by an
// older build, or by hand).
function poisonOutbox(dir, linkId, bodyBytes, lane = 1) {
  const db = new Database(path.join(dir, 'net', 'tasks.db'));
  try {
    db.transaction(() => {
      const j = db.prepare('SELECT * FROM journal WHERE link_id = ?').get(linkId);
      assert.ok(j, 'the journal row exists');
      db.prepare(`INSERT INTO outbox(link_id,epoch,seq,id,lane,type,body,digest,generation) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(linkId, j.tx, j.next, rid(), lane, 'rpc', bodyBytes, frame.contentDigest('rpc', lane, bodyBytes), j.generation);
      db.prepare('UPDATE journal SET next = ? WHERE link_id = ?').run(j.next + 1, linkId);
    })();
  } finally { db.close(); }
}
const poisonedBody = () => Buffer.from(JSON.stringify({
  jsonrpc: '2.0', method: 'x_maestro/tasks.update', params: { note: 'a'.repeat(9000) },
}));
const goodBody = () => Buffer.from(JSON.stringify({
  jsonrpc: '2.0', method: 'x_maestro/tasks.update', params: { note: 'a'.repeat(100) },
}));

function rawRecord({ lane, type, id, bodyBytes, epoch, seq }) {
  const f = ['"v":1', `"lane":${lane}`, `"type":"${type}"`, `"id":"${id}"`, `"body":"${bodyBytes.toString('base64')}"`];
  if (epoch !== undefined) f.push(`"epoch":"${epoch}"`, `"seq":${seq}`);
  const rec = Buffer.from('{' + f.join(',') + '}', 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(rec.length, 0);
  return Buffer.concat([head, rec]);
}
function rawEnvelope(text) {   // an envelope written by hand
  const rec = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(rec.length, 0);
  return Buffer.concat([head, rec]);
}

// ---- helpers: sessions over streams (wire-conf style) -------------------------------------------------------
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
    dispatches: [], notifications: [], closes: 0,
    classify(m) {
      if (m === 'Echo') return { lane: 1, stored: true };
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
    onReady() {}, onClose() { h.closes++; }, onReset() {},
  };
  return h;
}
function makePair(o = {}) {
  const linkId = o.linkId || 'link-' + rid();
  const exporter = crypto.randomBytes(32);
  const aToB = new PassThrough(), bToA = new PassThrough();
  const connA = makeConn(Duplex.from({ readable: bToA, writable: aToB }), exporter, () => { aToB.end(); });
  const connB = makeConn(Duplex.from({ readable: aToB, writable: bToA }), exporter, () => { bToA.end(); });
  const jA = tmpJournal(true, linkId), jB = tmpJournal(true, linkId);
  const hA = makeHandler(), hB = makeHandler();
  const phasesA = [], phasesB = [];
  const sA = createSession({ conn: connA, linkId, kind: 'device', role: 'dialer', journal: jA, handler: hA, onPhase: (p) => phasesA.push(p) });
  const sB = createSession({ conn: connB, linkId, kind: 'device', role: 'listener', journal: jB, handler: hB, onPhase: (p) => phasesB.push(p) });
  cleanups.push(() => { sA.close('test_end'); sB.close('test_end'); });
  return { linkId, connA, connB, jA, jB, hA, hB, sA, sB, phasesA, phasesB };
}
async function readyPair() {
  const p = makePair();
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.sA.phase === 'ready' && p.sB.phase === 'ready');
  return p;
}

function fakeStream() {
  const s = new EventEmitter();
  s.writes = [];
  s.write = (buf) => { s.writes.push(buf); if (s.onWrite) s.onWrite(buf); return true; };
  s.feed = (buf) => s.emit('data', buf);
  s.end = () => {};
  return s;
}
// a scripted peer talking to one real session (the session is the listener, the peer the dialer)
function rawPeer(o = {}) {
  const exporter = crypto.randomBytes(32);
  const linkId = o.linkId || 'link-' + rid();
  const stream = fakeStream();
  const conn = makeConn(stream, exporter);
  const frames = [];
  const dec = frame.createDecoder({
    onFrame: (rec) => { try { frames.push(frame.decodeFrame(rec)); } catch (_) { /* a frame this side cannot parse is not recorded */ } },
    onError: () => {},
  });
  stream.onWrite = (b) => dec.push(b);
  const j = o.journal || tmpJournal(true, linkId);
  const h = o.handler || makeHandler();
  const session = createSession({ conn, linkId, kind: 'device', role: 'listener', journal: j, handler: h });
  cleanups.push(() => session.close('test_end'));
  const raw = {
    session, conn, stream, frames, journal: j, handler: h, tx: rid(), exporter, linkId,
    ofType: (type) => frames.filter((f) => f.frame.type === type),
    waitFor: (type, pred, ms) => waitUntil(() => frames.find((f) => f.frame.type === type && (!pred || pred(f))), ms),
    send(spec) { const enc = frame.encodeFrame(spec); stream.feed(enc.bytes); return enc; },
    sendBytes(b) { stream.feed(b); },
    ctl(type, bodyObj) { return raw.send({ lane: 0, type, id: rid(), bodyObj }); },
    async toReady() {
      const body = hello.buildHello({ link: wireLink(linkId), role: 'dialer', snapshot: { tx: raw.tx, first: 1, next: 1, ack: 0, reset: false },
        caps: hello.PHASE_CAPS, nonce: rid() });
      raw.myHello = raw.ctl('hello', body);
      raw.sessHello = await raw.waitFor('hello');
      const proof = hello.readyProof({ exporter, role: 'dialer', dialerHelloBytes: raw.myHello.bodyBytes, listenerHelloBytes: raw.sessHello.bodyBytes });
      raw.ctl('ready', { version: 1, proof });
      await raw.waitFor('ready');
      raw.ctl('synced', { tx: raw.tx, through: 0 });
      await waitUntil(() => session.phase === 'ready');
    },
  };
  session.start();
  return raw;
}

// ---- helpers: two messengers (messenger test style) ---------------------------------------------------------
function crossedPair(linkId, exporter) {
  const aToB = new PassThrough(), bToA = new PassThrough();
  const connA = makeConn(Duplex.from({ readable: bToA, writable: aToB }), exporter, () => aToB.end());
  const connB = makeConn(Duplex.from({ readable: aToB, writable: bToA }), exporter, () => bToA.end());
  Object.assign(connA, { linkId, role: 'listener', epoch: 1, remoteAddress: '127.0.0.1' });
  Object.assign(connB, { linkId, role: 'dialer', epoch: 1, remoteAddress: '127.0.0.1' });
  return { connA, connB };
}

const AGENT = 'helper-agent';

// the REAL task module over its own temp data dir; only the net turn, the budget, the link layer and the agent hooks are stubbed
function realTasks(t, { dataDir, links }) {
  const turns = [];
  const tasks = createTasks({
    dataDir,
    deps: {
      isOn: () => true,
      getLink: (id) => links.getLink(id),
      shareFor: (id, a) => links.shareFor(id, a),
      limitsFor: () => ({}),
      routeOf: async () => 'gateway',
      modelOf: async () => 'stub-model',
      budget: { reserve: () => ({ ok: true, handle: { h: 1 } }), settle: () => {}, estimate: () => ({ estTokens: 1000, estCost: 0, paid: false }) },
      isBusy: () => false,
      personWaiting: () => false,
      startNetTurn: (req) => {
        const turn = { req, localId: req.net.taskId, turnId: 'turn-' + (turns.length + 1) };
        let end; const done = new Promise((r) => { end = r; });
        turn.finish = (text, okFlag = true) => end({ ok: okFlag, text });
        turns.push(turn);
        return { admitted: Promise.resolve({ ok: true, turnId: turn.turnId }), done, onDelta: () => {} };
      },
      deliverFollowUp: () => ({ ok: true }),
      abortTask: () => {},
    },
  });
  t.after(() => tasks.close());
  Object.assign(tasks, { turns });
  Object.defineProperty(tasks, 'startCalls', { get: () => turns.map((x) => x.req) });
  return tasks;
}

function makeSide(t, label, linkId, { shared }) {
  const dataDir = fs.mkdtempSync(os.tmpdir() + '/mmnet-msgla-');
  const manager = new EventEmitter();
  const links = {
    link: { id: linkId, kind: 'install', role: label === 'A' ? 'listener' : 'dialer', name: 'neighbour-' + label, userId: 'owner', state: 'active' },
    getLink: (id) => (id === linkId ? Object.assign({}, links.link) : null),
    saveLink: (l) => { links.link = Object.assign({}, l); },
    sharesOf: () => ({ agents: shared ? [{ agent: AGENT }] : [] }),
    shareFor: (id, agent) => (id === linkId && shared && agent === AGENT
      ? { id: 'share-1', agent: AGENT, level: 'answer', knowledge: 'persona', model: null } : null),
  };
  const rules = { notShareable: () => false, normalizeNet: (net) => ({ ok: true, net }), checkShare: () => ({ ok: true }) };
  const tasks = realTasks(t, { dataDir, links });
  const delivered = [];
  const msg = createMessenger({
    dataDir, manager, links, rules, tasks, isOn: () => true, deliver: async (arg) => { delivered.push(arg); },
    deps: {
      createServe: (o) => {
        const sv = createServe(Object.assign({}, o, { getAgent: (n) => (n === AGENT ? { name: AGENT, displayName: 'Helper' } : null) }));
        return makeSide.wrapServe ? makeSide.wrapServe(sv) : sv;   // a test hook: stand in for a peer that behaves differently
      },
      getAgent: (n) => (typeof n === 'string' && n ? { name: n } : null),
    },
  });
  const phases = [];
  msg.on('link', (e) => phases.push(e.phase));
  return { label, dataDir, manager, links, tasks, msg, delivered, phases };
}

// A serves its agent (listener); B calls (dialer)
async function setup(t, { beforeStart } = {}) {
  const linkId = 'link-' + crypto.randomBytes(6).toString('hex');
  const exporter = crypto.randomBytes(32);
  const A = makeSide(t, 'A', linkId, { shared: true });
  const B = makeSide(t, 'B', linkId, { shared: false });
  A.msg.start(); B.msg.start();
  A.msg.activate({ linkId }); B.msg.activate({ linkId });
  t.after(() => { try { A.msg.stop(); } catch (_) { /* ignore */ } try { B.msg.stop(); } catch (_) { /* ignore */ } });
  if (beforeStart) beforeStart({ linkId, A, B });
  const connect = () => {
    const { connA, connB } = crossedPair(linkId, exporter);
    A.manager.emit('connection', connA);
    B.manager.emit('connection', connB);
    return { connA, connB };
  };
  const ready = () => waitUntil(() => A.msg.status(linkId).phase === 'ready' && B.msg.status(linkId).phase === 'ready');
  return { linkId, A, B, connect, ready };
}

const DEST = { agent: 'owner-agent', conversation: 'c1' };
async function ask(ctx, text = 'a question') {
  return ctx.B.msg.send({ linkId: ctx.linkId, slug: AGENT, text, caller: 'sam', destination: DEST });
}
// a stays-ready check: the session is up and was never closed
function assertUp(ctx, why) {
  assert.strictEqual(ctx.A.msg.status(ctx.linkId).phase, 'ready', 'A ready ' + why);
  assert.strictEqual(ctx.B.msg.status(ctx.linkId).phase, 'ready', 'B ready ' + why);
  assert.ok(!ctx.A.phases.includes('closed'), 'A never closed ' + why);
  assert.ok(!ctx.B.phases.includes('closed'), 'B never closed ' + why);
}

// ---- 1: long answers arrive byte for byte -------------------------------------------------------------------
for (const n of [8192, 8193, 9500, 17000, 24000]) {
  test(`long answer: ${n} bytes of ASCII arrive on the caller exactly once, byte for byte; the session stays ready and a second request works`, async (t) => {
    const ctx = await setup(t);
    ctx.connect();
    await ctx.ready();
    const text = letters(n);
    assert.strictEqual(bytesOf(text), n);
    await ask(ctx);
    ctx.A.tasks.turns[0].finish(text);
    await waitUntil(() => ctx.B.delivered.length >= 1, 6000);
    await sleep(200);
    assert.strictEqual(ctx.B.delivered.length, 1, 'delivered exactly once');
    const r = ctx.B.delivered[0].result;
    assert.strictEqual(r.state, 'completed');
    assert.strictEqual(bytesOf(r.text), n, 'same number of bytes');
    assert.ok(Buffer.from(r.text, 'utf8').equals(Buffer.from(text, 'utf8')), 'same bytes');
    assert.strictEqual(r.reason, undefined);
    assertUp(ctx, 'after the long answer');
    // a second request on the same session
    await ask(ctx, 'and another');
    ctx.A.tasks.turns[1].finish('short second answer');
    await waitUntil(() => ctx.B.delivered.length >= 2, 6000);
    assert.strictEqual(ctx.B.delivered[1].result.state, 'completed');
    assert.strictEqual(ctx.B.delivered[1].result.text, 'short second answer');
    assertUp(ctx, 'after the second request');
  });
}

// ---- 2: multi-byte characters across byte 8192 --------------------------------------------------------------
for (const ascii of [8189, 8190, 8191]) {
  test(`long answer: 9000+ bytes of multi-byte characters (${ascii} ASCII bytes first, then é€😀 repeated) arrive byte for byte`, async (t) => {
    const ctx = await setup(t);
    ctx.connect();
    await ctx.ready();
    const text = multibyte(ascii, 9000);
    assert.ok(bytesOf(text) >= 9000 && bytesOf(text) < 9100);
    await ask(ctx);
    ctx.A.tasks.turns[0].finish(text);
    await waitUntil(() => ctx.B.delivered.length >= 1, 6000);
    await sleep(200);
    assert.strictEqual(ctx.B.delivered.length, 1);
    const r = ctx.B.delivered[0].result;
    assert.strictEqual(r.state, 'completed');
    assert.strictEqual(r.text, text);
    assert.ok(Buffer.from(r.text, 'utf8').equals(Buffer.from(text, 'utf8')));
    assertUp(ctx, 'after the multi-byte answer');
  });
}

// ---- 3: an answer over the whole-body limit ----------------------------------------------------------------
test('long answer: an answer over the whole-body limit (30000 bytes) fails once with result_too_large; the session stays ready and the next request works', async (t) => {
  const ctx = await setup(t);
  ctx.connect();
  await ctx.ready();
  await ask(ctx);
  ctx.A.tasks.turns[0].finish(letters(30000));
  await waitUntil(() => ctx.B.delivered.length >= 1, 6000);
  await sleep(300);
  assert.strictEqual(ctx.B.delivered.length, 1, 'deliver called exactly once');
  const r = ctx.B.delivered[0].result;
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.reason, 'result_too_large');
  assert.strictEqual(r.text, '');
  assertUp(ctx, 'after the refused answer');
  await ask(ctx, 'next');
  ctx.A.tasks.turns[1].finish('fits');
  await waitUntil(() => ctx.B.delivered.length >= 2, 6000);
  assert.strictEqual(ctx.B.delivered[1].result.state, 'completed');
  assert.strictEqual(ctx.B.delivered[1].result.text, 'fits');
  assertUp(ctx, 'after the next request');
});

// ---- 4: an unparseable RESPONSE body fails one request, not the session --------------------------------------
const settled = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
const BAD_RESPONSES = [
  ['a nested string of 9000 bytes', (id) => Buffer.from(`{"jsonrpc":"2.0","id":"${id}","result":{"t":"${'a'.repeat(9000)}"}}`)],
];
// A structural fault (protocol case 15) in an unstored response: its request fails once, and the session closes.
const BROKEN_RESPONSES = [
  ['a duplicate key', (id) => Buffer.from(`{"jsonrpc":"2.0","id":"${id}","result":{"a":1,"a":2}}`)],
  ['a nested string of 9000 bytes followed by a duplicate key', (id) => Buffer.from(`{"jsonrpc":"2.0","id":"${id}","result":{"t":"${'a'.repeat(9000)}","t":1}}`)],
];
for (const [name, mk] of BROKEN_RESPONSES) {
  test(`long answer (review 2): an unstored response with ${name} fails that one request with integrity and closes the session (bad_frame)`, async () => {
    const r = rawPeer();
    await r.toReady();
    const out1 = settled(r.session.request('Read', { q: 1 }, { lane: 1 }));
    const req1 = await r.waitFor('rpc', (f) => f.body.method === 'Read' && f.body.params.q === 1);
    r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id: rid(), bodyBytes: mk(req1.body.id) }));
    const res1 = await Promise.race([out1, sleep(2500).then(() => ({ timeout: true }))]);
    assert.ok(!res1.timeout, 'the request ended');
    assert.strictEqual(res1.ok, false);
    assert.ok(['integrity', 'unavailable'].includes(res1.e && res1.e.code), 'code ' + (res1.e && res1.e.code));
    await sleep(50);
    assert.strictEqual(r.conn.closed, 'bad_frame', 'the session closes');
  });
}
for (const [name, mk] of BAD_RESPONSES) {
  test(`long answer: an unstored response with ${name} fails that one request (result_too_large or integrity); the session stays ready and the next request is answered`, async () => {
    const r = rawPeer();
    await r.toReady();
    const out1 = settled(r.session.request('Read', { q: 1 }, { lane: 1 }));
    const req1 = await r.waitFor('rpc', (f) => f.body.method === 'Read' && f.body.params.q === 1);
    r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id: rid(), bodyBytes: mk(req1.body.id) }));
    const res1 = await Promise.race([out1, sleep(2500).then(() => ({ timeout: true }))]);
    assert.ok(!res1.timeout, 'the request ended');
    assert.strictEqual(res1.ok, false, 'the request with the bad response fails');
    assert.ok(['result_too_large', 'integrity'].includes(res1.e && res1.e.code), 'code ' + (res1.e && res1.e.code));
    assert.strictEqual(r.session.phase, 'ready', 'the session is not closed');
    assert.strictEqual(r.conn.closed, null);
    // the next request on the same session gets its normal answer
    const out2 = settled(r.session.request('Read', { q: 2 }, { lane: 1 }));
    const req2 = await r.waitFor('rpc', (f) => f.body.method === 'Read' && f.body.params.q === 2);
    r.send({ lane: 1, type: 'rpc', id: rid(), bodyObj: { jsonrpc: '2.0', id: req2.body.id, result: { fine: true } } });
    const res2 = await out2;
    assert.strictEqual(res2.ok, true);
    assert.deepStrictEqual(res2.v, { fine: true });
    assert.strictEqual(r.session.phase, 'ready');
    assert.strictEqual(r.conn.closed, null);
  });
}

test('long answer: a stored response with a nested string of 9000 bytes fails that one request; the session stays ready and the next stored request is answered', async () => {
  const r = rawPeer();
  await r.toReady();
  const out1 = settled(r.session.request('Echo', { q: 1 }, { lane: 1, stored: true }));
  const req1 = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined && f.body.params.q === 1);
  const body = Buffer.from(`{"jsonrpc":"2.0","id":"${req1.body.id}","result":{"t":"${'a'.repeat(9000)}"}}`);
  r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id: rid(), bodyBytes: body, epoch: r.tx, seq: 1 }));
  const res1 = await Promise.race([out1, sleep(2500).then(() => ({ timeout: true }))]);
  assert.ok(!res1.timeout, 'the request ended');
  assert.strictEqual(res1.ok, false);
  assert.ok(['result_too_large', 'integrity'].includes(res1.e && res1.e.code), 'code ' + (res1.e && res1.e.code));
  assert.strictEqual(r.session.phase, 'ready');
  assert.strictEqual(r.conn.closed, null);
  const out2 = settled(r.session.request('Echo', { q: 2 }, { lane: 1, stored: true }));
  const req2 = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined && f.body.params.q === 2);
  r.send({ lane: 1, type: 'rpc', id: rid(), bodyObj: { jsonrpc: '2.0', id: req2.body.id, result: { fine: true } }, epoch: r.tx, seq: 2 });
  const res2 = await out2;
  assert.strictEqual(res2.ok, true);
  assert.deepStrictEqual(res2.v, { fine: true });
  assert.strictEqual(r.session.phase, 'ready');
  assert.strictEqual(r.conn.closed, null);
});

const FRAMING = [
  ['bad base64', () => rawEnvelope(`{"v":1,"lane":1,"type":"rpc","id":"${rid()}","body":"!!! not base64 !!!"}`)],
  ['a bad lane', () => rawEnvelope(`{"v":1,"lane":9,"type":"rpc","id":"${rid()}","body":"${Buffer.from('{}').toString('base64')}"}`)],
];
for (const [name, mk] of FRAMING) {
  test(`long answer: a frame malformed at the framing level (${name}) still closes the session`, async () => {
    const r = rawPeer();
    await r.toReady();
    r.sendBytes(mk());
    await waitUntil(() => r.session.phase === 'closed', 2000);
    assert.notStrictEqual(r.conn.closed, null);
  });
}

// ---- 5: a poisoned outbox row never makes the peer close ---------------------------------------------------------
test('long answer: control: a parseable stored row in the sender outbox is retransmitted and both sessions reach ready and stay up', async () => {
  const p = makePair();
  poisonOutbox(dirOf.get(p.jA), p.linkId, goodBody());
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.sA.phase === 'ready' && p.sB.phase === 'ready');
  await sleep(300);
  assert.strictEqual(p.sA.phase, 'ready');
  assert.strictEqual(p.sB.phase, 'ready');
  assert.strictEqual(sql(dirOf.get(p.jB), 'SELECT COUNT(*) AS c FROM inbox')[0].c, 1, 'the row reached the peer');
});

test('long answer: a stored row whose body fails the strict parse (a 9000-byte nested string) does not close the peer: the link reaches ready and stays up', async () => {
  const p = makePair();
  poisonOutbox(dirOf.get(p.jA), p.linkId, poisonedBody());
  p.sA.start(); p.sB.start();
  await waitUntil(() => p.sA.phase === 'ready' && p.sB.phase === 'ready', 4000);
  await sleep(400);
  assert.strictEqual(p.sA.phase, 'ready', 'sender ready');
  assert.strictEqual(p.sB.phase, 'ready', 'peer ready');
  assert.ok(!p.phasesA.includes('closed') && !p.phasesB.includes('closed'));
  assert.strictEqual(p.connA.closed, null);
  assert.strictEqual(p.connB.closed, null);
  // and the session still works
  const res = await p.sA.request('Echo', { n: 1 }, { lane: 1, stored: true });
  assert.deepStrictEqual(res, { echo: { n: 1 } });
});

test('long answer: the poisoned row is replaced by a body that parses (read back from the outbox) and is what the peer receives', async () => {
  const linkId = 'link-' + rid();
  const j = tmpJournal(true, linkId);
  poisonOutbox(dirOf.get(j), linkId, poisonedBody());
  const r = rawPeer({ linkId, journal: j });
  await r.toReady();
  await sleep(300);
  assert.strictEqual(r.session.phase, 'ready', 'the sender session is up');
  assert.strictEqual(r.conn.closed, null);
  const rows = j.outboundFrom(linkId, 1);   // the raw peer never acknowledges: the row is still there
  assert.ok(rows.length >= 1, 'the row is kept');
  for (const row of rows) {
    assert.doesNotThrow(() => frame.parseStrict(Buffer.from(row.body)), 'row ' + row.seq + ' parses');
  }
  const sent = r.ofType('rpc').filter((f) => f.frame.epoch !== undefined && f.frame.seq === rows[0].seq);
  assert.strictEqual(sent.length >= 1, true, 'the peer received a frame it can parse for that sequence number');
  assert.ok(sent[0].bodyBytes.equals(Buffer.from(rows[0].body)), 'the frame carries the stored bytes');
});

test('long answer: two messengers: a poisoned row in the serving side outbox does not close the peer; both reach ready, stay up, and the outbox keeps nothing unparseable', async (t) => {
  const ctx = await setup(t, { beforeStart: ({ linkId, A }) => poisonOutbox(A.dataDir, linkId, poisonedBody()) });
  ctx.connect();
  await ctx.ready();
  await sleep(500);
  assertUp(ctx, 'with a poisoned row');
  for (const row of sql(ctx.A.dataDir, 'SELECT seq, body FROM outbox WHERE link_id = ?', ctx.linkId)) {
    assert.doesNotThrow(() => frame.parseStrict(Buffer.from(row.body)), 'row ' + row.seq + ' parses');
  }
  // the link carries work afterwards
  await ask(ctx);
  ctx.A.tasks.turns[0].finish('after the poisoned row');
  await waitUntil(() => ctx.B.delivered.length >= 1, 6000);
  assert.strictEqual(ctx.B.delivered[0].result.text, 'after the poisoned row');
  assertUp(ctx, 'after the answer');
});

// ---- 6: the sender checks its own bodies ---------------------------------------------------------------------
const bigParams = () => ({ t: 'a'.repeat(9000) });
test('long answer: encodeFrame refuses an rpc body with a nested string of 9000 bytes (unstored and stored); 8000 bytes still encodes', () => {
  const id = rid();
  const body = (params) => ({ jsonrpc: '2.0', id, method: 'Echo', params });
  assert.throws(() => frame.encodeFrame({ lane: 1, type: 'rpc', id, bodyObj: body(bigParams()) }));
  assert.throws(() => frame.encodeFrame({ lane: 1, type: 'rpc', id, bodyObj: body(bigParams()), epoch: rid(), seq: 1 }));
  assert.throws(() => frame.encodeFrame({ lane: 1, type: 'rpc', id, bodyObj: body({ a: { b: ['x'.repeat(9000)] } }) }));
  assert.throws(() => frame.encodeFrame({ lane: 2, type: 'rpc', id, bodyObj: { jsonrpc: '2.0', method: 'x_maestro/tasks.update', params: bigParams() } }));
  const ok = frame.encodeFrame({ lane: 1, type: 'rpc', id, bodyObj: body({ t: 'a'.repeat(8000) }) });
  assert.ok(ok.bytes.length > 8000);
  // the same body, once decoded, is what was sent
  assert.strictEqual(frame.decodeFrame(ok.bytes.subarray(4)).body.params.t.length, 8000);
});

test('long answer: session.request with a nested string of 9000 bytes rejects (stored and unstored) and stores and sends nothing; the link stays up', async () => {
  const p = await readyPair();
  await sleep(100);
  const before = p.jA.get(p.linkId).next;
  const framesBefore = sql(dirOf.get(p.jB), 'SELECT COUNT(*) AS c FROM inbox')[0].c;
  await assert.rejects(p.sA.request('Echo', bigParams(), { lane: 1, stored: true }), (e) => e && e.code === 'result_too_large');
  await assert.rejects(p.sA.request('Read', bigParams(), { lane: 1 }), (e) => e && e.code === 'result_too_large');
  await sleep(150);
  assert.strictEqual(p.jA.get(p.linkId).next, before, 'nothing was stored');
  assert.strictEqual(sql(dirOf.get(p.jA), 'SELECT COUNT(*) AS c FROM outbox')[0].c <= before - 1, true);
  assert.strictEqual(sql(dirOf.get(p.jB), 'SELECT COUNT(*) AS c FROM inbox')[0].c, framesBefore, 'nothing reached the peer');
  assert.strictEqual(p.sA.status().outstanding, 0, 'no request is left waiting');
  assert.strictEqual(p.sA.phase, 'ready');
  assert.strictEqual(p.sB.phase, 'ready');
  assert.deepStrictEqual(await p.sA.request('Echo', { n: 2 }, { lane: 1, stored: true }), { echo: { n: 2 } });
});

test('long answer: session.notifyStored with a nested string of 9000 bytes refuses and stores nothing; the link stays up', async () => {
  const p = await readyPair();
  await sleep(100);
  const before = p.jA.get(p.linkId).next;
  const got = p.sA.notifyStored('x_maestro/tasks.update', bigParams(), { lane: 1 });
  assert.strictEqual(got, false);
  await sleep(150);
  assert.strictEqual(p.jA.get(p.linkId).next, before, 'nothing was stored');
  assert.strictEqual(p.sA.phase, 'ready');
  assert.strictEqual(p.sB.phase, 'ready');
  assert.strictEqual(p.hB.closes, 0);
  assert.deepStrictEqual(await p.sA.request('Echo', { n: 3 }, { lane: 1, stored: true }), { echo: { n: 3 } });
});

// ---- 7: a question over 8192 bytes ------------------------------------------------------------------------------
test('long answer: messenger.send with a 9000-byte question rejects with invalid_params and nothing is sent', async (t) => {
  const ctx = await setup(t);
  ctx.connect();
  await ctx.ready();
  await assert.rejects(ask(ctx, 'q'.repeat(9000)), (e) => e && e.code === 'invalid_params');
  await sleep(200);
  assert.strictEqual(ctx.A.tasks.startCalls.length, 0, 'tasks.start was never called on the serving side');
  assert.strictEqual(ctx.B.delivered.length, 0);
  assertUp(ctx, 'after the refused question');
  // a normal question afterwards works
  await ask(ctx, 'ok');
  assert.strictEqual(ctx.A.tasks.startCalls.length, 1);
});

// ---- 8: review round 1 -------------------------------------------------------------------------------------------
const { createCall } = require('../lib/net/msg/call');

// a serving peer that does NOT split: GetTask answers with one part holding the whole text
function unsplitServe(sv) {
  const getTask = sv.getTask.bind(sv);
  return Object.assign({}, sv, {
    getTask: async (...a) => {
      const res = await getTask(...a);
      const task = res && res.result;
      if (task && Array.isArray(task.artifacts)) {
        for (const art of task.artifacts) art.parts = [{ text: art.parts.map((p) => p.text).join('') }];
      }
      return res;
    },
  });
}
async function withUnsplit(fn) {
  makeSide.wrapServe = unsplitServe;
  try { return await fn(); } finally { makeSide.wrapServe = null; }
}

test('long answer (review): a peer that does not split sends one part of 9000 bytes and one of exactly 16384 bytes: both arrive whole', async (t) => {
  await withUnsplit(async () => {
    const ctx = await setup(t);
    ctx.connect();
    await ctx.ready();
    let n = 0;
    for (const size of [9000, 16384]) {
      const text = letters(size);
      await ask(ctx, 'q' + size);
      ctx.A.tasks.turns[n].finish(text);
      n++;
      await waitUntil(() => ctx.B.delivered.length >= n, 6000);
      await sleep(150);
      assert.strictEqual(ctx.B.delivered.length, n, 'delivered once for ' + size);
      const r = ctx.B.delivered[n - 1].result;
      assert.strictEqual(r.state, 'completed', 'state for ' + size);
      assert.strictEqual(bytesOf(r.text), size);
      assert.strictEqual(r.text, text);
      assert.strictEqual(r.reason, undefined);
    }
    assertUp(ctx, 'after the unsplit answers');
  });
});

test('long answer (review): a single part text of 16385 bytes from a peer that does not split ends once as failed result_too_large; the session stays ready', async (t) => {
  await withUnsplit(async () => {
    const ctx = await setup(t);
    ctx.connect();
    await ctx.ready();
    // first an answer that still fits (16384): the limit is the part cap, not a refusal of unsplit answers
    await ask(ctx, 'fits');
    ctx.A.tasks.turns[0].finish(letters(16384));
    await waitUntil(() => ctx.B.delivered.length >= 1, 6000);
    assert.strictEqual(ctx.B.delivered[0].result.state, 'completed');
    assert.strictEqual(bytesOf(ctx.B.delivered[0].result.text), 16384);
    await ask(ctx, 'too big');
    ctx.A.tasks.turns[1].finish(letters(16385));
    await waitUntil(() => ctx.B.delivered.length >= 2, 6000);
    await sleep(300);
    assert.strictEqual(ctx.B.delivered.length, 2, 'the refused answer ended exactly once');
    const r = ctx.B.delivered[1].result;
    assert.strictEqual(r.state, 'failed');
    assert.strictEqual(r.reason, 'result_too_large');
    assert.strictEqual(r.text, '');
    assertUp(ctx, 'after the 16385-byte part');
  });
});

test('long answer (review): a stored response with a 9000-byte ordinary string FOLLOWED by a duplicate key closes the session (bad_frame) and admits nothing', async () => {
  const r = rawPeer();
  await r.toReady();
  const out1 = settled(r.session.request('Echo', { q: 1 }, { lane: 1, stored: true }));
  const req1 = await r.waitFor('rpc', (f) => f.frame.epoch !== undefined && f.body.params.q === 1);
  const body = Buffer.from(`{"jsonrpc":"2.0","id":"${req1.body.id}","result":{"t":"${'a'.repeat(9000)}","a":1,"a":2}}`);
  r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id: rid(), bodyBytes: body, epoch: r.tx, seq: 1 }));
  await waitUntil(() => r.session.phase === 'closed', 2500);
  assert.notStrictEqual(r.conn.closed, null, 'the connection was closed');
  assert.strictEqual(r.conn.closed, 'bad_frame');
  assert.strictEqual(sql(dirOf.get(r.journal), 'SELECT COUNT(*) AS c FROM inbox WHERE seq = 1')[0].c, 0, 'nothing admitted for that seq');
  await out1;   // the request itself ended (it is not left waiting)
});

// the caller's process stops between admission and settlement: a new call object on the same journal settles from the table
async function admitThenRestart({ respond, expectReason }) {
  const r = rawPeer();
  await r.toReady();
  const rpcId = rid();
  const meta = { messageId: rid(), slug: AGENT, caller: 'sam', destination: DEST };
  r.journal.putCall(r.linkId, rpcId, 'SendMessage', meta);
  const out = settled(r.session.request('SendMessage', { message: { messageId: meta.messageId, role: 'ROLE_USER', parts: [{ text: 'hi' }] },
    metadata: { agent: AGENT, caller: 'sam' } }, { lane: 1, stored: true, id: rpcId }));
  await r.waitFor('rpc', (f) => f.frame.epoch !== undefined && f.body.id === rpcId);
  respond(r, rpcId);
  const res = await Promise.race([out, sleep(2500).then(() => ({ timeout: true }))]);
  assert.ok(!res.timeout, 'the request ended');
  assert.strictEqual(res.ok, false);
  assert.strictEqual(r.session.phase, 'ready');
  // admitted (the row is there, so acknowledged and never sent again) and its call still on the table, nothing settled yet
  assert.strictEqual(sql(dirOf.get(r.journal), 'SELECT COUNT(*) AS c FROM inbox WHERE seq = 1')[0].c, 1, 'admitted');
  const calls = r.journal.callsFor(r.linkId);
  assert.strictEqual(calls.length, 1, 'the call is kept for recovery');
  assert.strictEqual(calls[0].rpc_id, rpcId);
  assert.strictEqual(calls[0].meta.error, expectReason, 'the outcome is kept with the call');
  // restart: a new call object on the same journal
  const delivered = [];
  const call = createCall({ linkId: r.linkId, journal: r.journal, deliver: async (arg) => { delivered.push(arg); }, retryMs: 0 });
  call.attach({ phase: 'ready', request: async () => { throw new Error('no network in this test'); } });
  await call.recover(true);
  assert.strictEqual(delivered.length, 1, 'settled exactly once');
  assert.deepStrictEqual(delivered[0].destination, DEST);
  assert.strictEqual(delivered[0].result.state, 'failed');
  assert.strictEqual(delivered[0].result.reason, expectReason);
  assert.strictEqual(delivered[0].result.text, '');
  assert.strictEqual(r.journal.callsFor(r.linkId).length, 0, 'the calls table is empty afterwards');
  await call.recover(true);
  assert.strictEqual(delivered.length, 1, 'a second recover settles nothing more');
}

test('long answer (review): restart after a stored SendMessage reply refused only for its size (9000-byte non-Part string): recover settles it once as failed result_too_large', async () => {
  await admitThenRestart({
    expectReason: 'result_too_large',
    respond: (r, rpcId) => r.sendBytes(rawRecord({ lane: 1, type: 'rpc', id: rid(), epoch: r.tx, seq: 1,
      bodyBytes: Buffer.from(`{"jsonrpc":"2.0","id":"${rpcId}","result":{"t":"${'a'.repeat(9000)}"}}`) })),
  });
});

test('long answer (review): restart after an ordinary stored error reply (busy) to a SendMessage: recover settles it once as failed with reason busy', async () => {
  await admitThenRestart({
    expectReason: 'busy',
    respond: (r, rpcId) => r.send({ lane: 1, type: 'rpc', id: rid(), epoch: r.tx, seq: 1,
      bodyObj: { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'busy' } } }),
  });
});
