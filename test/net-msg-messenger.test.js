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

const AGENT = 'helper-agent';

function makeSide(label, linkId, { shared, linkState = 'active' } = {}) {
  const dataDir = fs.mkdtempSync(os.tmpdir() + '/mmnet-msgr-');
  const manager = new EventEmitter();
  const linkRow = { id: linkId, kind: 'install', role: label === 'A' ? 'listener' : 'dialer', name: 'neighbour-' + label, userId: 'owner', state: linkState };
  const share = { id: 'share-1', agent: AGENT, level: 'answer', knowledge: 'persona', model: null };
  const links = {
    link: linkRow,
    getLink: (id) => (id === linkId ? Object.assign({}, links.link) : null),
    saveLink: (l) => { links.link = Object.assign({}, l); },
    sharesOf: () => ({ agents: shared ? [{ agent: AGENT }] : [] }),
    shareFor: (id, agent) => (id === linkId && shared && agent === AGENT ? share : null),
  };
  const rules = {
    notShareable: () => false,
    normalizeNet: (net) => ({ ok: true, net }),
    checkShare: () => ({ ok: true }),
  };
  // package A stand-in
  const tasks = new EventEmitter();
  tasks.startCalls = [];
  tasks.updateCalls = [];
  tasks.store = new Map();
  tasks.gate = null;                       // optional promise start() waits for
  tasks.isOn = () => true;
  tasks.start = async (req) => {
    tasks.startCalls.push(req);
    if (tasks.gate) await tasks.gate;
    const taskId = crypto.randomBytes(16).toString('hex');
    tasks.store.set(taskId, { taskId, state: 'working', result: null, net: req.net });
    return { taskId, state: 'working' };
  };
  tasks.get = (taskId) => {
    const t = tasks.store.get(taskId);
    return t ? { state: t.state, result: t.result } : null;
  };
  tasks.cancel = (taskId) => { const t = tasks.store.get(taskId); return t ? { state: 'canceled' } : null; };
  tasks.followUp = () => ({ ok: true });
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
    // serve.js looks agents up in the real agent registry; give it the stand-in
    deps: {
      createServe: (o) => createServe(Object.assign({}, o, { getAgent: (n) => (n === AGENT ? { name: AGENT, displayName: 'Helper' } : null) })),
      getAgent: (n) => (typeof n === 'string' && n ? { name: n } : null),   // local caller agents exist in this stand-in
    },
  });
  const phases = [];
  const updates = [];
  msg.on('link', (e) => phases.push(e.phase));
  msg.on('remote-update', (e) => updates.push(e));
  return { label, dataDir, manager, links, tasks, msg, delivered, phases, updates };
}

async function setup(t, { sharedA = false } = {}) {
  const linkId = 'link-' + crypto.randomBytes(6).toString('hex');
  const exporter = crypto.randomBytes(32);
  const A = makeSide('A', linkId, { shared: sharedA });
  const B = makeSide('B', linkId, { shared: false });
  A.msg.start(); B.msg.start();
  A.msg.activate({ linkId }); B.msg.activate({ linkId });
  t.after(() => { try { A.msg.stop(); } catch (_) { /* ignore */ } try { B.msg.stop(); } catch (_) { /* ignore */ } });
  const connect = () => {
    const { connA, connB } = crossedPair(linkId, exporter);
    A.manager.emit('connection', connA);
    B.manager.emit('connection', connB);
    return { connA, connB };
  };
  return { linkId, exporter, A, B, connect };
}

async function ready(ctx) {
  await waitUntil(() => ctx.A.msg.status(ctx.linkId).phase === 'ready' && ctx.B.msg.status(ctx.linkId).phase === 'ready');
}
const lastPhase = (side) => side.phases[side.phases.length - 1];

test('case 17: nothing shared: both sides reach ready and listRemote is empty', async (t) => {
  const ctx = await setup(t, { sharedA: false });
  ctx.connect();
  await ready(ctx);
  assert.ok(ctx.A.phases.includes('ready'));
  assert.ok(ctx.B.phases.includes('ready'));
  assert.deepStrictEqual(await ctx.B.msg.listRemote(ctx.linkId), []);
});

test('case 17: a shared answer-only agent is listed with its slug', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  ctx.connect();
  await ready(ctx);
  const list = await ctx.B.msg.listRemote(ctx.linkId);
  assert.deepStrictEqual(list.map((x) => x.slug), [AGENT]);
});

test('case 50, 60: a shared answer-only agent: one start, live delta, one terminal delivery with untrusted text', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  ctx.connect();
  await ready(ctx);
  const destination = { agent: 'owner-agent', conversation: 'c1' };
  const sent = await B.msg.send({ linkId, slug: AGENT, text: 'hello there', caller: 'sam', destination });
  assert.strictEqual(A.tasks.startCalls.length, 1);
  assert.strictEqual(A.tasks.startCalls[0].message, 'hello there');
  assert.strictEqual(A.tasks.startCalls[0].agent, AGENT);
  assert.strictEqual(A.tasks.startCalls[0].net.caller, 'sam');
  assert.strictEqual(A.tasks.startCalls[0].net.level, 'answer');
  assert.strictEqual(sent.state, 'working');
  const taskId = sent.taskId;
  assert.match(taskId, /^[0-9a-f]{32}$/);

  A.tasks.emit('state', { taskId, state: 'working', substate: 'thinking' });
  A.tasks.emit('delta', { taskId, text: 'partial words' });
  await waitUntil(() => B.updates.some((u) => u.delta === 'partial words'));
  assert.strictEqual(B.delivered.length, 0, 'no delivery before a terminal state');

  A.tasks.finish(taskId, 'the final answer');
  await waitUntil(() => B.delivered.length >= 1);
  await sleep(100);
  assert.strictEqual(B.delivered.length, 1);
  const d = B.delivered[0];
  assert.deepStrictEqual(d.destination, destination);
  assert.deepStrictEqual(d.result, {
    linkId, linkName: 'neighbour-B', slug: AGENT, taskId, state: 'completed', text: 'the final answer', untrusted: true,
  });
  assert.ok(B.updates.some((u) => u.state === 'working' && u.taskId === taskId));
  assert.ok(B.updates.some((u) => u.state === 'completed' && u.taskId === taskId));
  assert.strictEqual(A.tasks.startCalls.length, 1);
});

test('case 20, 21, 58: cut and restore while the request is unanswered: one start, one delivery', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  let release;
  A.tasks.gate = new Promise((r) => { release = r; });   // A has the request but has not answered yet
  const first = ctx.connect();
  await ready(ctx);
  const sendP = B.msg.send({ linkId, slug: AGENT, text: 'long job', caller: 'sam', destination: { agent: 'owner-agent' } });
  sendP.catch(() => {});
  await waitUntil(() => A.tasks.startCalls.length === 1);
  // cut both ends
  first.connA.close('test_cut'); first.connB.close('test_cut');
  await waitUntil(() => lastPhase(A) !== 'ready' && lastPhase(B) !== 'ready');
  const readiesBefore = B.phases.filter((p) => p === 'ready').length;
  // restore
  ctx.connect();
  await waitUntil(() => B.phases.filter((p) => p === 'ready').length > readiesBefore && A.msg.status(linkId).phase === 'ready');
  release();
  await waitUntil(() => A.tasks.store.size === 1);
  const taskId = [...A.tasks.store.keys()][0];
  await sleep(100);
  A.tasks.finish(taskId, 'done after the cut');
  await waitUntil(() => B.delivered.length >= 1, 6000);
  await sleep(200);
  assert.strictEqual(A.tasks.startCalls.length, 1, 'the request ran exactly once');
  assert.strictEqual(B.delivered.length, 1, 'the result was delivered exactly once');
  // The dispatch was still running when the link was cut: its reply goes out on the new session and the answer arrives.
  const r = B.delivered[0].result;
  assert.strictEqual(r.state, 'completed');
  assert.strictEqual(r.text, 'done after the cut');
  assert.strictEqual(r.taskId, taskId);
  assert.strictEqual(r.untrusted, true);
  assert.deepStrictEqual(B.delivered[0].destination, { agent: 'owner-agent' });
  assert.ok(taskId);
});

test('case 114: a narrowing mints a new generation: no update of the earlier task reaches the caller', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  ctx.connect();
  await ready(ctx);
  const sent = await B.msg.send({ linkId, slug: AGENT, text: 'work', caller: 'sam', destination: { agent: 'owner-agent' } });
  const taskId = sent.taskId;
  A.tasks.emit('state', { taskId, state: 'working' });
  await waitUntil(() => B.updates.some((u) => u.taskId === taskId && u.state === 'working'));
  A.msg.onLinkChanged(linkId);    // link still active, default narrowed
  const before = B.updates.length;
  A.tasks.finish(taskId, 'late text');
  await sleep(400);
  assert.ok(!B.updates.slice(before).some((u) => u.taskId === taskId && u.state === 'completed'), 'no completed update after the generation moved');
  assert.strictEqual(B.delivered.length, 0, 'no result bytes pushed under the new generation');
  assert.strictEqual(A.msg.status(linkId).phase, 'ready', 'a narrowing does not close the session');
});

test('case 114: a change known not to narrow ({narrowed:false}) keeps the generation: the update arrives', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  ctx.connect();
  await ready(ctx);
  const sent = await B.msg.send({ linkId, slug: AGENT, text: 'work', caller: 'sam', destination: { agent: 'owner-agent' } });
  const taskId = sent.taskId;
  A.msg.onLinkChanged(linkId, { narrowed: false });
  A.tasks.finish(taskId, 'on time text');
  await waitUntil(() => B.updates.some((u) => u.taskId === taskId && u.state === 'completed'));
  await waitUntil(() => B.delivered.length === 1);
  assert.strictEqual(B.delivered[0].result.text, 'on time text');
});

test('case 114, 81: link no longer active on A: onLinkChanged closes the session', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  ctx.connect();
  await ready(ctx);
  assert.strictEqual(lastPhase(B), 'ready');
  A.links.link = Object.assign({}, A.links.link, { state: 'paused' });
  A.msg.onLinkChanged(linkId);
  await waitUntil(() => lastPhase(A) === 'closed');
  await waitUntil(() => lastPhase(B) !== 'ready');
  assert.strictEqual(lastPhase(B), 'closed');
  assert.strictEqual(A.msg.status(linkId).phase, 'closed');
  await assert.rejects(() => B.msg.listRemote(linkId), (e) => e.code === 'unavailable');
});

test('case 94: a delta longer than 4096 characters reaches the caller cut to at most 4096', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  ctx.connect();
  await ready(ctx);
  const sent = await B.msg.send({ linkId, slug: AGENT, text: 'big', caller: 'sam', destination: { agent: 'owner-agent' } });
  A.tasks.emit('delta', { taskId: sent.taskId, text: 'x'.repeat(6000) });
  const u = await waitUntil(() => B.updates.find((x) => typeof x.delta === 'string' && x.delta.length > 0));
  assert.ok(u.delta.length <= 4096, 'delta length ' + u.delta.length);
  assert.strictEqual(u.delta.length, 4096);
  assert.strictEqual(u.state, null);
});
