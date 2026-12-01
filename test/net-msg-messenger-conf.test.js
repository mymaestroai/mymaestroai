'use strict';
// End to end tests of the message layer: two real messengers (createMessenger) over crossed in-memory streams.
// A serves (listener), B calls (dialer). Package A (tasks), D (links), B (rules) and E (manager) are stand-ins.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { PassThrough, Duplex } = require('stream');
const { EventEmitter } = require('events');

const { createMessenger } = require('../lib/net/msg/index');
const { createServe } = require('../lib/net/msg/serve');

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

function makeConn({ linkId, role, stream, exporter, onClose }) {
  const ee = new EventEmitter();
  const conn = {
    linkId, role, epoch: 1, stream, exporter, remoteAddress: '127.0.0.1', closed: null,
    close(reason) {
      if (conn.closed !== null) return;
      conn.closed = reason;
      try { onClose && onClose(); } catch (_) { /* ignore */ }
      ee.emit('close');
    },
    on: (ev, fn) => ee.on(ev, fn),
  };
  return conn;
}

// A new crossed pair; same exporter on both ends. dialer = B, listener = A.
function crossedPair(linkId, exporter) {
  const aToB = new PassThrough(), bToA = new PassThrough();
  const connA = makeConn({ linkId, role: 'listener', exporter, stream: Duplex.from({ readable: bToA, writable: aToB }), onClose: () => aToB.end() });
  const connB = makeConn({ linkId, role: 'dialer', exporter, stream: Duplex.from({ readable: aToB, writable: bToA }), onClose: () => bToA.end() });
  return { connA, connB };
}


// the pair with a count of the bytes that A (listener) writes toward B once counting is switched on
function countedPair(linkId, exporter) {
  const aToB = new PassThrough(), bToA = new PassThrough();
  const counter = { on: false, bytes: 0 };
  const origWrite = aToB.write.bind(aToB);
  aToB.write = (chunk, ...rest) => { if (counter.on) counter.bytes += Buffer.byteLength(chunk); return origWrite(chunk, ...rest); };
  const connA = makeConn({ linkId, role: 'listener', exporter, stream: Duplex.from({ readable: bToA, writable: aToB }), onClose: () => aToB.end() });
  const connB = makeConn({ linkId, role: 'dialer', exporter, stream: Duplex.from({ readable: aToB, writable: bToA }), onClose: () => bToA.end() });
  return { connA, connB, counter };
}

const AGENT = 'helper-agent';

function makeSide(label, linkId, { shared } = {}) {
  const dataDir = fs.mkdtempSync(os.tmpdir() + '/mmnet-msgc-');
  const manager = new EventEmitter();
  const linkRow = { id: linkId, kind: 'install', role: label === 'A' ? 'listener' : 'dialer', name: 'neighbour-' + label, userId: 'owner-' + label, state: 'active' };
  const share = { id: 'share-' + label, agent: AGENT, level: 'answer', knowledge: 'persona', model: null };
  const st = { shared: !!shared };
  const links = {
    link: linkRow,
    getLink: (id) => (id === linkId ? Object.assign({}, links.link) : null),
    saveLink: (l) => { links.link = Object.assign({}, l); },
    sharesOf: () => ({ agents: st.shared ? [{ agent: AGENT }] : [] }),
    shareFor: (id, agent) => (id === linkId && st.shared && agent === AGENT ? share : null),
  };
  const rules = { notShareable: () => false, normalizeNet: (net) => ({ ok: true, net }), checkShare: () => ({ ok: true }) };
  const tasks = new EventEmitter();
  tasks.startCalls = []; tasks.followCalls = []; tasks.store = new Map();
  tasks.start = async (req) => {
    tasks.startCalls.push(req);
    const taskId = crypto.randomBytes(16).toString('hex');
    tasks.store.set(taskId, { taskId, state: 'working', result: null, net: req.net });
    return { taskId, state: 'working' };
  };
  tasks.get = (taskId) => { const t = tasks.store.get(taskId); return t ? { state: t.state, result: t.result } : null; };
  tasks.cancel = (taskId) => { const t = tasks.store.get(taskId); if (!t) return null; t.state = 'canceled'; return { state: 'canceled' }; };
  tasks.followUp = (taskId, text, net) => { tasks.followCalls.push({ taskId, text, net }); return { ok: true }; };
  tasks.finish = (taskId, text) => {
    const t = tasks.store.get(taskId);
    t.state = 'completed'; t.result = { text };
    tasks.emit('result', { taskId, state: 'completed', result: { text } });
    tasks.emit('state', { taskId, state: 'completed' });
  };
  const delivered = [];
  const deliver = async (arg) => { delivered.push(arg); };
  const msg = createMessenger({
    dataDir, manager, links, rules, tasks, isOn: () => true, deliver,
    deps: {
      createServe: (o) => createServe(Object.assign({}, o, { getAgent: (n) => (n === AGENT ? { name: AGENT, displayName: 'Helper' } : null) })),
      getAgent: (n) => (typeof n === 'string' && n ? { name: n } : null),   // local caller agents exist in this stand-in
    },
  });
  const phases = [];
  msg.on('link', (e) => phases.push(e.phase));
  return { label, dataDir, manager, links, tasks, msg, delivered, phases, st };
}

async function setup(t, { sharedA = false, sharedB = false } = {}) {
  const linkId = 'link-' + crypto.randomBytes(6).toString('hex');
  const exporter = crypto.randomBytes(32);
  const A = makeSide('A', linkId, { shared: sharedA });
  const B = makeSide('B', linkId, { shared: sharedB });
  A.msg.start(); B.msg.start();
  A.msg.activate({ linkId }); B.msg.activate({ linkId });
  t.after(() => { try { A.msg.stop(); } catch (_) { /* ignore */ } try { B.msg.stop(); } catch (_) { /* ignore */ } });
  const connect = () => {
    const p = countedPair(linkId, exporter);
    A.manager.emit('connection', p.connA);
    B.manager.emit('connection', p.connB);
    return p;
  };
  return { linkId, exporter, A, B, connect };
}

async function ready(ctx) {
  await waitUntil(() => ctx.A.msg.status(ctx.linkId).phase === 'ready' && ctx.B.msg.status(ctx.linkId).phase === 'ready');
}

test('case 91: the dialer serves and the listener calls over one link: SendMessage, GetTask, cancel, follow-up, result delivery', async (t) => {
  const ctx = await setup(t, { sharedB: true });   // only the dialer (B) shares an agent; the listener (A) is the caller
  const { A, B, linkId } = ctx;
  ctx.connect();
  await ready(ctx);
  assert.deepStrictEqual((await A.msg.listRemote(linkId)).map((x) => x.slug), [AGENT]);
  const destination = { agent: 'asker', conversation: 'k1' };
  const sent = await A.msg.send({ linkId, slug: AGENT, text: 'from the listener', caller: 'asker', destination });
  assert.strictEqual(B.tasks.startCalls.length, 1, 'the dialer ran it');
  assert.strictEqual(A.tasks.startCalls.length, 0, 'the listener served nothing');
  assert.strictEqual(B.tasks.startCalls[0].message, 'from the listener');
  assert.strictEqual(B.tasks.startCalls[0].net.caller, 'asker');
  assert.strictEqual(B.tasks.startCalls[0].net.linkId, linkId);
  assert.strictEqual(B.tasks.startCalls[0].net.userId, 'owner-B', 'the dialer\'s own link account, not a claim from the wire');
  assert.strictEqual(sent.state, 'working');
  const taskId = sent.taskId;
  const g = await A.msg.getRemote(linkId, taskId, 'asker');
  assert.strictEqual(g.id, taskId);
  assert.strictEqual(g.status.state, 'TASK_STATE_WORKING');
  assert.deepStrictEqual(await A.msg.followUpRemote(linkId, taskId, 'asker', 'more'), { accepted: true });
  assert.strictEqual(B.tasks.followCalls[0].text, 'more');
  assert.strictEqual(B.tasks.followCalls[0].net.caller, 'asker');
  B.tasks.finish(taskId, 'answer from the dialer');
  await waitUntil(() => A.delivered.length >= 1);
  await sleep(100);
  assert.strictEqual(A.delivered.length, 1);
  assert.deepStrictEqual(A.delivered[0].destination, destination);
  assert.deepStrictEqual(A.delivered[0].result, {
    linkId, linkName: 'neighbour-A', slug: AGENT, taskId, state: 'completed', text: 'answer from the dialer', untrusted: true,
  });
  assert.strictEqual(B.delivered.length, 0);
});

test('case 91: both ends share and call at once over one link: each result goes to its own caller, once', async (t) => {
  const ctx = await setup(t, { sharedA: true, sharedB: true });
  const { A, B, linkId } = ctx;
  ctx.connect();
  await ready(ctx);
  const [sa, sb] = await Promise.all([
    A.msg.send({ linkId, slug: AGENT, text: 'A asks', caller: 'ann', destination: { agent: 'ann' } }),
    B.msg.send({ linkId, slug: AGENT, text: 'B asks', caller: 'ben', destination: { agent: 'ben' } }),
  ]);
  assert.strictEqual(B.tasks.startCalls.length, 1);
  assert.strictEqual(A.tasks.startCalls.length, 1);
  assert.strictEqual(B.tasks.startCalls[0].message, 'A asks');
  assert.strictEqual(A.tasks.startCalls[0].message, 'B asks');
  B.tasks.finish(sa.taskId, 'for ann');
  A.tasks.finish(sb.taskId, 'for ben');
  await waitUntil(() => A.delivered.length >= 1 && B.delivered.length >= 1);
  await sleep(100);
  assert.deepStrictEqual(A.delivered.map((d) => [d.destination.agent, d.result.text]), [['ann', 'for ann']]);
  assert.deepStrictEqual(B.delivered.map((d) => [d.destination.agent, d.result.text]), [['ben', 'for ben']]);
});

test('case 114: the link is flagged, then a task finishes: no result bytes reach the caller (session still open)', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  const pair = ctx.connect();
  await ready(ctx);
  const sent = await B.msg.send({ linkId, slug: AGENT, text: 'work', caller: 'sam', destination: { agent: 'owner-agent' } });
  await sleep(100);
  A.links.link = Object.assign({}, A.links.link, { state: 'flagged' });   // no onLinkChanged call: the live check at send time alone must hold
  pair.counter.on = true;
  A.tasks.emit('delta', { taskId: sent.taskId, text: 'partial words' });
  A.tasks.finish(sent.taskId, 'SECRET-RESULT-TEXT');
  await sleep(400);
  assert.strictEqual(pair.counter.bytes, 0, 'nothing was written toward the caller');
  assert.strictEqual(B.delivered.length, 0);
});

test('case 114: the link is flagged through onLinkChanged, then a task finishes: the session is closed and no result bytes reach the caller', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  const pair = ctx.connect();
  await ready(ctx);
  const sent = await B.msg.send({ linkId, slug: AGENT, text: 'work', caller: 'sam', destination: { agent: 'owner-agent' } });
  await sleep(100);
  A.links.link = Object.assign({}, A.links.link, { state: 'flagged' });
  A.msg.onLinkChanged(linkId);
  await waitUntil(() => A.msg.status(linkId).phase === 'closed');
  pair.counter.on = true;
  A.tasks.finish(sent.taskId, 'SECRET-RESULT-TEXT');
  await sleep(300);
  assert.strictEqual(pair.counter.bytes, 0);
  assert.strictEqual(B.delivered.length, 0);
  // the caller cannot pull it either while the link is flagged: a new connection is refused
  const again = ctx.connect();
  await sleep(200);
  assert.ok(again.connA.closed !== null, 'a connection for a flagged link is closed');
  assert.notStrictEqual(A.msg.status(linkId).phase, 'ready');
  await assert.rejects(() => B.msg.getRemote(linkId, sent.taskId, 'sam'));
  assert.strictEqual(B.delivered.length, 0);
});

test('case 61, 48: another caller on the same link cannot read the task and gets the same not_found as for an unknown id; an unshared agent sends no update', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  const pair = ctx.connect();
  await ready(ctx);
  const sent = await B.msg.send({ linkId, slug: AGENT, text: 'work', caller: 'sam', destination: { agent: 'owner-agent' } });
  const foreign = await B.msg.getRemote(linkId, sent.taskId, 'ann').catch((e) => e);
  const missing = await B.msg.getRemote(linkId, 'f'.repeat(32), 'ann').catch((e) => e);
  assert.ok(foreign instanceof Error && missing instanceof Error);
  assert.strictEqual(foreign.code, 'not_found');
  assert.strictEqual(foreign.code, missing.code);
  assert.strictEqual(foreign.message, missing.message);
  await assert.rejects(() => B.msg.followUpRemote(linkId, sent.taskId, 'ann', 'x'), (e) => e.code === 'not_found');
  assert.strictEqual(A.tasks.followCalls.length, 0);
  assert.strictEqual(A.tasks.store.get(sent.taskId).state, 'working', 'not canceled by the other caller');
  assert.strictEqual((await B.msg.getRemote(linkId, sent.taskId, 'sam')).id, sent.taskId);
  // the agent stops being shared: the share change is announced, then the task finishes: no update goes out
  A.st.shared = false;
  A.msg.onLinkChanged(linkId);
  pair.counter.on = true;
  A.tasks.emit('state', { taskId: sent.taskId, state: 'working' });
  A.tasks.finish(sent.taskId, 'SECRET-RESULT-TEXT');
  await sleep(300);
  assert.strictEqual(pair.counter.bytes, 0);
  assert.strictEqual(B.delivered.length, 0);
});

test('case 91: the listener cancels a task the dialer serves; a second cancel returns the same Task', async (t) => {
  const ctx = await setup(t, { sharedB: true });
  const { A, B, linkId } = ctx;
  ctx.connect();
  await ready(ctx);
  const sent = await A.msg.send({ linkId, slug: AGENT, text: 'cancel me', caller: 'asker', destination: { agent: 'asker' } });
  const c1 = await A.msg.cancelRemote(linkId, sent.taskId, 'asker');
  const c2 = await A.msg.cancelRemote(linkId, sent.taskId, 'asker');
  assert.strictEqual(c1.status.state, 'TASK_STATE_CANCELED');
  assert.deepStrictEqual(c2, c1);
  assert.strictEqual(B.tasks.store.get(sent.taskId).state, 'canceled');
});
