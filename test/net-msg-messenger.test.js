'use strict';
// End to end tests of the message layer: two real messengers (createMessenger) over crossed in-memory streams.
// A serves (listener), B calls (dialer). Package A (tasks) is the real module; D (links), B (rules) and E (manager) are stand-ins.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { PassThrough, Duplex } = require('stream');
const { EventEmitter } = require('events');

const { createMessenger } = require('../lib/net/msg/index');
const { createServe } = require('../lib/net/msg/serve');
const { createTasks } = require('/tmp/lathe-netm/lib/net/tasks');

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

// package A: the REAL task module (lib/net/tasks.js) over its own temp data dir. Only what it is handed is stubbed: the net turn
// (startNetTurn: the test decides when it emits text and when it ends), the budget (always allows), the link layer and the agent hooks.
// A's own task ids (tk_...) stay inside this side; the wire id is the one the serving messenger issues.
function realTasks(t, { dataDir, links }) {
  const turns = [];        // one per net turn started: { req, localId, turnId, delta(text), finish(text, ok) }
  const followCalls = [];  // deliverFollowUp(agent, turnId, localId, text, linkName)
  const aborted = [];
  const gate = { current: null };   // an optional promise the turn's admission waits for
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
        const turn = { req, localId: req.net.taskId, turnId: 'turn-' + (turns.length + 1), handlers: [] };
        const ok = { ok: true, turnId: turn.turnId };
        const admitted = gate.current ? gate.current.then(() => ok) : Promise.resolve(ok);
        let end; const done = new Promise((r) => { end = r; });
        turn.delta = (text) => { for (const fn of turn.handlers) fn(text); };
        turn.finish = (text, okFlag = true) => end({ ok: okFlag, text });
        turns.push(turn);
        return { admitted, done, onDelta: (fn) => { turn.handlers.push(fn); } };
      },
      deliverFollowUp: (agent, turnId, localId, text, linkName) => { followCalls.push({ agent, turnId, localId, text, linkName }); return { ok: true }; },
      abortTask: (agent, turnId) => { aborted.push({ agent, turnId }); },
    },
  });
  t.after(() => tasks.close());
  Object.assign(tasks, { turns, followCalls, aborted, gate });
  Object.defineProperty(tasks, 'startCalls', { get: () => turns.map((x) => x.req) });
  return tasks;
}

function makeSide(t, label, linkId, { shared, linkState = 'active' } = {}) {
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
  const tasks = realTasks(t, { dataDir, links });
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
  const A = makeSide(t, 'A', linkId, { shared: sharedA });
  const B = makeSide(t, 'B', linkId, { shared: false });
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
  const taskId = sent.taskId;   // the wire id, issued by the serving messenger
  assert.match(taskId, /^[0-9a-f]{32}$/);
  const turn = A.tasks.turns[0];
  assert.match(turn.localId, /^tk_[0-9a-f]{24}$/, 'package A keeps its own id');
  assert.notStrictEqual(turn.localId, taskId);

  A.tasks.emit('state', { taskId: turn.localId, state: 'working', substate: 'thinking' });   // A's id; the messenger maps it to the wire id
  turn.delta('partial words');
  await waitUntil(() => B.updates.some((u) => u.delta === 'partial words'));
  assert.strictEqual(B.delivered.length, 0, 'no delivery before a terminal state');

  turn.finish('the final answer');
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

test('case 20, 21, 58, 74: cut and restore while the request is unanswered: the send ends outcome_unknown and is never sent again; one start, one delivery', async (t) => {
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  let release;
  A.tasks.gate.current = new Promise((r) => { release = r; });   // A has the request but has not admitted the turn (so not answered) yet
  const first = ctx.connect();
  await ready(ctx);
  const sendP = B.msg.send({ linkId, slug: AGENT, text: 'long job', caller: 'sam', destination: { agent: 'owner-agent' } });
  sendP.catch(() => {});
  await waitUntil(() => A.tasks.startCalls.length === 1);   // the real task layer asked for its one net turn
  // cut both ends
  first.connA.close('test_cut'); first.connB.close('test_cut');
  await waitUntil(() => lastPhase(A) !== 'ready' && lastPhase(B) !== 'ready');
  const readiesBefore = B.phases.filter((p) => p === 'ready').length;
  // restore
  ctx.connect();
  await waitUntil(() => B.phases.filter((p) => p === 'ready').length > readiesBefore && A.msg.status(linkId).phase === 'ready');
  release();
  await waitUntil(() => A.tasks.turns.length === 1 && A.tasks.get(A.tasks.turns[0].localId, A.tasks.turns[0].req.net));
  await sleep(100);
  A.tasks.turns[0].finish('done after the cut');
  await waitUntil(() => B.delivered.length >= 1, 6000);
  await sleep(200);
  assert.strictEqual(A.tasks.startCalls.length, 1, 'the request ran exactly once');
  assert.strictEqual(B.delivered.length, 1, 'the result was delivered exactly once');
  await assert.rejects(sendP, (e) => e && e.code === 'outcome_unknown', 'a lost reply is unknown to the caller, not retried');
  // The dispatch was still running when the link was cut: its reply goes out on the new session and the answer arrives.
  const r = B.delivered[0].result;
  assert.strictEqual(r.state, 'completed');
  assert.strictEqual(r.text, 'done after the cut');
  const taskId = r.taskId;   // the wire id the serving side issued, not A's own tk_ id
  assert.match(taskId, /^[0-9a-f]{32}$/);
  assert.notStrictEqual(taskId, A.tasks.turns[0].localId);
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
  A.tasks.emit('state', { taskId: A.tasks.turns[0].localId, state: 'working' });
  await waitUntil(() => B.updates.some((u) => u.taskId === taskId && u.state === 'working'));
  A.msg.onLinkChanged(linkId);    // link still active, default narrowed
  const before = B.updates.length;
  A.tasks.turns[0].finish('late text');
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
  A.tasks.turns[0].finish('on time text');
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
  A.tasks.turns[0].delta('x'.repeat(6000));
  const u = await waitUntil(() => B.updates.find((x) => typeof x.delta === 'string' && x.delta.length > 0));
  assert.ok(u.delta.length <= 4096, 'delta length ' + u.delta.length);
  assert.strictEqual(u.delta.length, 4096);
  assert.strictEqual(u.state, null);
});

test('review: the caller restarts after its SendMessage reply was admitted but before the calling route was stored; after an ordinary reconnect the answer is delivered once and SendMessage was sent once', async (t) => {
  const { createJournal } = require('/tmp/lathe-netm/lib/net/msg/journal');
  const ctx = await setup(t, { sharedA: true });
  const { A, B, linkId } = ctx;
  B.msg.stop();   // setup started B with its own journal; B runs here with an injected one on the same data dir
  const destination = { agent: 'owner-agent', conversation: 'c1' };
  const mkB = (journal) => createMessenger({
    dataDir: B.dataDir, manager: B.manager, links: B.links,
    rules: { notShareable: () => false, normalizeNet: (net) => ({ ok: true, net }), checkShare: () => ({ ok: true }) },
    tasks: B.tasks, isOn: () => true, deliver: async (arg) => { B.delivered.push(arg); },
    deps: { getAgent: (n) => (typeof n === 'string' && n ? { name: n } : null), ...(journal ? { journal } : {}) },
  });
  // The disk "fails" after admission: the route and the call's saved reply cannot be written by the caller side. Only the
  // write inside the admission transaction (session's decide) works.
  const real = createJournal({ dataDir: B.dataDir });
  let inAdmit = false;
  const broken = Object.assign({}, real, {
    routeFromCall() { throw new Error('disk failed'); },
    setCallReply(rpcId, reply) { if (!inAdmit) throw new Error('disk failed'); return real.setCallReply(rpcId, reply); },
    admitInbound(l, f, decide) {
      return real.admitInbound(l, f, (...a) => { inAdmit = true; try { return decide(...a); } finally { inAdmit = false; } });
    },
  });
  const B1 = mkB(broken);
  B1.start();
  const first = ctx.connect();
  await waitUntil(() => B1.status(linkId).phase === 'ready' && A.msg.status(linkId).phase === 'ready');
  await assert.rejects(B1.send({ linkId, slug: AGENT, text: 'restart me', caller: 'sam', destination }), (e) => e && e.code === 'outcome_unknown');
  assert.strictEqual(A.tasks.startCalls.length, 1, 'SendMessage reached A');
  assert.strictEqual(real.getRoute && real.routesFor(linkId, 'calling').length, 0, 'no calling route was stored');
  assert.strictEqual(real.callsFor(linkId).length, 1, 'the call is still recorded');

  // restart of B: the old process goes away (its memory with it)
  B1.stop();   // closes the journal
  first.connA.close('test_restart'); first.connB.close('test_restart');
  await waitUntil(() => A.msg.status(linkId).phase !== 'ready');

  const B2 = mkB(null);   // a new process: same data dir, normal journal; no activate (the row exists)
  B2.start();
  t.after(() => { try { B2.stop(); } catch (_) { /* ignore */ } });
  ctx.connect();
  await waitUntil(() => B2.status(linkId).phase === 'ready' && A.msg.status(linkId).phase === 'ready');
  // recover() has turned the saved reply into the route
  await waitUntil(() => B2.status(linkId).phase === 'ready' && A.tasks.turns.length === 1);
  await sleep(150);
  A.tasks.turns[0].finish('the answer after the restart');
  await waitUntil(() => B.delivered.length >= 1, 6000);
  await sleep(300);
  assert.strictEqual(B.delivered.length, 1, 'delivered exactly once');
  assert.strictEqual(B.delivered[0].result.state, 'completed');
  assert.strictEqual(B.delivered[0].result.text, 'the answer after the restart');
  assert.deepStrictEqual(B.delivered[0].destination, destination);
  assert.strictEqual(A.tasks.startCalls.length, 1, 'SendMessage was sent once');
  const check = createJournal({ dataDir: B.dataDir });
  try { assert.strictEqual(check.callsFor(linkId).length, 0, 'the calls table is empty'); } finally { check.close(); }
});
