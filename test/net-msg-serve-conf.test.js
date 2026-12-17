'use strict';
// Conformance cases for the serving side (protocol-v1 "## Conformance"): serve.js behind the rpc handler, with stand-ins for
// the task layer (A), the shares (D) and the rules (B). Every title starts with the case number.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const rules = require('../lib/net/rules');
const { createServe, stripMetadata } = require('../lib/net/msg/serve');
const rpc = require('../lib/net/msg/rpc');
const frame = require('../lib/net/msg/frame');

const LINK = 'link-one';
const MID = 'a'.repeat(32);
const ID32 = 'c'.repeat(32);

function make(opts = {}) {
  const st = {
    link: { id: LINK, state: 'active', userId: 'u1' },
    shared: new Set(opts.agents || ['alpha', 'beta']),
    notShareable: new Set(opts.notShareable || []),
    level: 'answer',
    tasks: new Map(), routes: new Map(), canceled: [],
    started: [], gets: [], cancels: [], followUps: [], seq: 0, gen: 1,
    startImpl: null, followImpl: null, agents: opts.agentObjs || {},
  };
  const shares = {
    getLink: (id) => (id === LINK ? st.link : null),
    shareFor: (id, a) => (st.shared.has(a) && st.link.state === 'active' ? { agent: a, level: st.level, id: 'sh1' } : null),
    sharesOf: () => ({ agents: [...st.shared].map((agent) => ({ agent })) }),
  };
  const fakeRules = Object.assign({}, rules, { notShareable: (a) => (st.notShareable.has(a.name) ? 'no' : '') });
  // Package A stand-in, shaped like lib/net/tasks.js: ids are 'tk_' + 24 hex; start returns { taskId, state } or, for a refusal
  // before admission, { state:'rejected', reason } with no taskId; cancel returns { ok, state:'canceled' } or { error:'not_found'|'finished' };
  // get returns { taskId, state, substate, reason, contextId, result, usage, createdAt, updatedAt, queuePos? } or null.
  const tasks = {
    async start(o) {
      st.started.push(o);
      if (st.startImpl) return st.startImpl(o);
      const taskId = 'tk_' + crypto.randomBytes(12).toString('hex');
      st.tasks.set(taskId, { state: 'working', caller: o.net.caller });
      return { taskId, state: 'working' };
    },
    get(id, n) {
      st.gets.push({ id, net: n });
      const t = st.tasks.get(id);
      if (!t) return null;
      const out = { taskId: id, state: t.state, substate: t.substate || null, reason: t.reason || null, contextId: (n && n.contextId) || null,
        result: t.result || null, usage: null, createdAt: 1, updatedAt: 1 };
      if (t.queuePos) out.queuePos = t.queuePos;
      return out;
    },
    cancel(id, n) {
      st.cancels.push({ id, net: n });
      const t = st.tasks.get(id);
      if (!t) return { error: 'not_found' };
      if (t.state === 'completed' || t.state === 'failed' || t.state === 'canceled' || t.state === 'rejected') return { error: 'finished' };
      st.canceled.push(id); t.state = 'canceled'; t.reason = 'canceled';
      return { ok: true, state: 'canceled' };
    },
    followUp(id, text, n) { st.followUps.push({ id, text, net: n }); return st.followImpl ? st.followImpl() : { ok: true }; },
  };
  const ctxs = new Set();
  const journal = {
    putRoute: (r) => st.routes.set(r.taskId, { task_id: r.taskId, local_id: r.localId || null, link_id: r.linkId, direction: r.direction, caller: r.caller, context_id: r.contextId || null, generation: Number.isSafeInteger(r.generation) ? r.generation : st.gen }),
    get: () => ({ generation: st.gen }),
    bumpGeneration: () => ++st.gen,
    getRoute: (id) => st.routes.get(id) || null,
    putContext: (l, c, x) => ctxs.add(`${l}|${c}|${x}`),
    hasContext: (l, c, x) => ctxs.has(`${l}|${c}|${x}`),
  };
  const getAgent = (name) => Object.assign({ name, displayName: name.toUpperCase(), blurb: 'about ' + name }, st.agents[name] || {});
  const serve = createServe({ linkId: LINK, kind: 'install', shares, rules: fakeRules, tasks, journal, getAgent, bootId: 'boot1', agentState: opts.agentState });
  st.localOf = (wireId) => (st.routes.get(wireId) || {}).local_id;   // A's own id for a wire id
  st.rec = (wireId) => st.tasks.get(st.localOf(wireId));              // A's row for a wire id
  return { st, serve };
}
const send = (over = {}, md = {}) => ({
  message: Object.assign({ messageId: MID, role: 'ROLE_USER', parts: [{ text: 'hi' }] }, over),
  metadata: Object.assign({ agent: 'alpha', caller: 'bob' }, md),
});
const ctx = (caps = ['agents1', 'follow1', 'status1']) => ({ linkId: LINK, kind: 'install', generation: 1, version: 1, caps });
function handlerOf(m, over = {}) { return rpc.createHandler(Object.assign({ linkId: LINK, kind: 'install', serve: m.serve, rate: rpc.createRate({ perMinute: 100000 }) }, over)); }
const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const GET = (id, caller) => ({ id, metadata: { caller } });

test('case 46: a URI part, a callback or push configuration and fetch-prescribing metadata are refused and nothing is fetched', async () => {
  const hits = [];
  const saved = { fetch: globalThis.fetch, hreq: http.request, sreq: https.request, nc: net.connect, hget: http.get };
  globalThis.fetch = (...a) => { hits.push('fetch'); return Promise.reject(new Error('no')); };
  http.request = (...a) => { hits.push('http'); throw new Error('no'); };
  http.get = (...a) => { hits.push('http.get'); throw new Error('no'); };
  https.request = (...a) => { hits.push('https'); throw new Error('no'); };
  net.connect = (...a) => { hits.push('connect'); throw new Error('no'); };
  try {
    const m = make();
    const h = handlerOf(m);
    const v = m.serve.validate.sendMessage;
    assert.strictEqual(v(send()), '');
    for (const parts of [
      [{ uri: 'https://peer.example/x' }], [{ url: 'https://peer.example/x' }], [{ file: { uri: 'https://peer.example/x' } }],
      [{ text: 'a' }, { href: 'http://peer.example' }],
    ]) assert.strictEqual(v(send({ parts })), 'invalid_params', JSON.stringify(parts));
    const cb = ['pushNotificationConfig', 'taskPushNotificationConfig', 'pushNotification', 'callback', 'webhook', 'authentication'];
    for (const k of cb) {
      const p = send(); p.configuration = { acceptedOutputModes: ['text/plain'], [k]: { url: 'https://peer.example/hook' } };
      assert.strictEqual(v(p), 'invalid_params', 'configuration.' + k);
      const q = send(); q[k] = { url: 'https://peer.example/hook' };
      assert.strictEqual(v(q), 'invalid_params', 'params.' + k);
    }
    for (const md of [{ callback: 'https://peer.example' }, { x: { y: { webhook: 'https://peer.example' } } }, { list: [{ url: 'x' }] },
      { credentials: 'abc' }, { token: 'abc' }, { $ref: 'https://peer.example/s' }]) {
      assert.strictEqual(v(send({}, md)), 'invalid_params', JSON.stringify(md));
    }
    // through the handler: refused at admission, no dispatch, no task, nothing fetched
    const bad = send({ parts: [{ uri: 'https://peer.example/x' }] });
    assert.strictEqual(h.admitStored(req('i1', 'SendMessage', bad), ctx()).reply.error.message, 'invalid_params');
    // a DataPart is passive data: it reaches the agent as quoted JSON and is never opened
    const dp = send({ parts: [{ data: { url: 'https://peer.example/x', $ref: 'https://peer.example/s', callback: 'https://peer.example/c' } }] });
    assert.strictEqual(v(dp), '');
    const a = h.admitStored(req('i2', 'SendMessage', dp), ctx());
    assert.strictEqual(a.decision, 'admitted');
    const resp = await h.dispatch(a.intent, ctx());
    assert.ok(resp.result.task);
    assert.match(m.st.started[0].message, /^```json\n\{"url":"https:\/\/peer\.example\/x"/);
    assert.strictEqual(m.st.started.length, 1, 'only the data part request ran');
    assert.deepStrictEqual(m.st.started[0].attachments, []);
  } finally {
    globalThis.fetch = saved.fetch; http.request = saved.hreq; http.get = saved.hget; https.request = saved.sreq; net.connect = saved.nc;
  }
  assert.deepStrictEqual(hits, [], 'nothing was fetched or connected');
});

test('case 46: an advertised external endpoint in the agent record never reaches the card', async () => {
  const { serve } = make({ agentObjs: { alpha: {
    blurb: 'see https://peer.example/more {"$ref":"https://peer.example/s"} <script>x()</script>',
    url: 'https://peer.example/agent', endpoint: 'https://peer.example/ep', skills: [{ id: 'run', tool: 'shell' }],
    supportedInterfaces: [{ url: 'https://peer.example/rpc' }], webhook: 'https://peer.example/w',
  } } });
  const r = await serve.agentsList({});
  const card = r.result.agents.find((a) => a.slug === 'alpha').card;
  assert.deepStrictEqual(card.skills, []);
  assert.deepStrictEqual(card.supportedInterfaces, [{ url: 'mmnet://paired', protocolBinding: 'urn:mymaestro:net:1', protocolVersion: '1.0' }]);
  assert.deepStrictEqual(card.capabilities, { streaming: false, pushNotifications: false });
  const json = JSON.stringify(card);
  for (const bad of ['agent"', '/ep', '/rpc', '/w', 'shell']) assert.ok(!json.includes(bad), 'leaked ' + bad);
  assert.strictEqual(typeof card.description, 'string');   // the blurb stays plain text data
});

test('case 47: unknown metadata authority fields are stripped, recursively, before use; a malformed role is refused', async () => {
  const m = make();
  const v = m.serve.validate.sendMessage;
  const md = { role: 'ROLE_ADMIN', userId: 'owner', level: 'work', model: 'x/y', net: { level: 'work', connectors: ['mail'] },
    authority: { grants: [{ level: 'work', deeper: { userId: 'owner' } }] }, shareId: 'sh-other', linkId: 'other-link', onBusy: 'queue' };
  assert.strictEqual(v(send({}, md)), '', 'accepted: unknown keys are not an error');
  assert.deepStrictEqual(stripMetadata(Object.assign({ agent: 'alpha', caller: 'bob' }, md)), { agent: 'alpha', caller: 'bob', onBusy: 'queue' });
  assert.deepStrictEqual(stripMetadata({ agent: 'a', caller: 'b', queueTtlMs: 5, runTtlMs: 6, a: { b: { c: 1 } } }), { agent: 'a', caller: 'b', queueTtlMs: 5, runTtlMs: 6 });
  // through the handler to the task layer: none of the claimed authority arrives
  const h = handlerOf(m);
  const a = h.admitStored(req('i1', 'SendMessage', send({}, md)), ctx());
  assert.strictEqual(a.decision, 'admitted');
  await h.dispatch(a.intent, ctx());
  const s = m.st.started[0];
  assert.deepStrictEqual(Object.keys(s).sort(), ['agent', 'attachments', 'message', 'net', 'onBusy', 'queueTtlMs', 'runTtlMs']);
  assert.strictEqual(s.onBusy, 'queue');
  assert.strictEqual(s.net.level, 'answer');
  assert.strictEqual(s.net.userId, 'u1');
  assert.strictEqual(s.net.linkId, LINK);
  assert.strictEqual(s.net.shareId, 'sh1');
  assert.deepStrictEqual(s.net.connectors, []);
  assert.strictEqual(s.net.model, null);
  assert.ok(!JSON.stringify(s).includes('ROLE_ADMIN') && !JSON.stringify(s).includes('owner'));
  // roles
  for (const role of ['user', 'ROLE_AGENT', 'ROLE_UNSPECIFIED', 'ROLE_ADMIN', 'ROLE_USER ', '', null, 1, ['ROLE_USER']]) {
    assert.strictEqual(v(send({ role })), 'invalid_params', 'role ' + JSON.stringify(role));
  }
  const noRole = send(); delete noRole.message.role;
  assert.strictEqual(v(noRole), 'invalid_params');
  // the fields that are listed are still checked
  assert.strictEqual(v(send({}, { onBusy: 'maybe' })), 'invalid_params');
  assert.strictEqual(v(send({}, { agent: '' })), 'invalid_params');
});

test('case 48: another caller\'s task, a nonexistent id and a foreign context answer with the very same not_found', async () => {
  const m = make();
  const h = handlerOf(m);
  const mine = await m.serve.sendMessage(send(), {});
  const id = mine.result.task.id;
  const ctxId = mine.result.task.contextId;
  const gone = 'f'.repeat(32);
  const read = async (rid, params) => JSON.stringify(await h.handleUnstored(req(rid, 'GetTask', params), ctx()));
  assert.strictEqual(await read('r1', GET(id, 'eve')), await read('r1', GET(gone, 'eve')));
  assert.strictEqual(await read('r2', GET(id, 'eve')), '{"jsonrpc":"2.0","id":"r2","error":{"code":-32001,"message":"not_found"}}');
  const cancelOf = async (rid, tid, caller) => JSON.stringify(await h.dispatch(h.admitStored(req(rid, 'CancelTask', GET(tid, caller)), ctx()).intent, ctx()));
  assert.strictEqual(await cancelOf('c1', id, 'eve'), await cancelOf('c1', gone, 'eve'));
  const inter = async (tid, caller) => JSON.stringify(await h.dispatch(h.admitStored(req('n1', 'x_maestro/tasks.interject', { taskId: tid, caller, text: 'x' }), ctx()).intent, ctx()));
  assert.strictEqual(await inter(id, 'eve'), await inter(gone, 'eve'));
  // a context issued to bob, used by eve, is the same answer as a context nobody issued
  const useCtx = async (cid, caller) => JSON.stringify(await m.serve.sendMessage(send({ messageId: 'd'.repeat(32), contextId: cid }, { caller }), {}));
  assert.strictEqual(await useCtx(ctxId, 'eve'), await useCtx(ID32, 'eve'));
  assert.strictEqual(await useCtx(ctxId, 'eve'), '{"error":"not_found"}');
  // the foreign probes never touched the task layer (no timing or side channel), and the task is intact
  assert.deepStrictEqual(m.st.gets, []);
  assert.deepStrictEqual(m.st.cancels, []);
  assert.deepStrictEqual(m.st.followUps, []);
  assert.strictEqual(m.st.started.length, 1);
  assert.strictEqual((await m.serve.getTask(GET(id, 'bob'))).result.id, id);
});

test('case 50: a queued task is returned at once with substate and queue position on the wire', async () => {
  const m = make();
  const q1 = 'tk_' + '1'.repeat(24);
  m.st.startImpl = async (o) => {
    m.st.tasks.set(q1, { state: 'submitted', substate: 'queued', queuePos: 2 });
    return { taskId: q1, state: 'submitted', substate: 'queued', queuePos: 2 };
  };
  const h = handlerOf(m);
  const a = h.admitStored(req('i1', 'SendMessage', send({}, { onBusy: 'queue', queueTtlMs: 30000, runTtlMs: 60000 })), ctx());
  const resp = await h.dispatch(a.intent, ctx());
  const wire = JSON.parse(JSON.stringify(resp));
  const wid = wire.result.task.id;
  assert.match(wid, /^[0-9a-f]{32}$/, 'the wire id is ours, not the task layer\'s');
  assert.strictEqual(m.st.localOf(wid), q1);
  assert.strictEqual(wire.result.task.status.state, 'TASK_STATE_SUBMITTED');
  assert.deepStrictEqual(wire.result.task.metadata, { substate: 'queued', queuePos: 2 });
  assert.strictEqual(m.st.started[0].onBusy, 'queue');
  assert.strictEqual(m.st.started[0].queueTtlMs, 30000);
  assert.strictEqual(m.st.started[0].runTtlMs, 60000);
  // GetTask shows where it stands later
  m.st.tasks.get(q1).queuePos = 1;
  const g = await m.serve.getTask(GET(wid, 'bob'));
  assert.deepStrictEqual(g.result.metadata, { substate: 'queued', queuePos: 1 });
  // without onBusy the policy is reject
  await m.serve.sendMessage(send({ messageId: 'b'.repeat(32) }), {});
  assert.strictEqual(m.st.started[1].onBusy, 'reject');
  // a task layer that returns junk position or substate does not put it on the wire
  m.st.startImpl = async () => ({ taskId: 'tk_' + '2'.repeat(24), state: 'submitted', substate: '<b>x</b>', queuePos: -3 });
  const junk = await m.serve.sendMessage(send({ messageId: 'e'.repeat(32) }), {});
  assert.deepStrictEqual(junk.result.task.metadata, {});
});

test('case 51: a share narrowed, a link paused or an agent made unshareable between admission and dispatch: tasks.start is not called', async () => {
  const cases = [
    ['share removed', (st) => st.shared.delete('alpha'), 'not_found'],
    ['agent no longer shareable', (st) => st.notShareable.add('alpha'), 'not_found'],
    // 'work' is served now, so the old "level raised beyond this phase: denied" example is gone; a link that ended between admission and dispatch is still refused
    ['link ended', (st) => { st.link.state = 'revoked'; }, 'unavailable'],
    ['link paused', (st) => { st.link.state = 'paused'; }, 'unavailable'],
  ];
  for (const [label, narrow, expect] of cases) {
    const m = make();
    const h = handlerOf(m);
    const a = h.admitStored(req('i1', 'SendMessage', send()), ctx());
    assert.strictEqual(a.decision, 'admitted', label);
    narrow(m.st);
    const resp = await h.dispatch(a.intent, ctx());
    assert.strictEqual(resp.error.message, expect, label);
    assert.strictEqual(m.st.started.length, 0, label + ': no start');
    assert.strictEqual(m.st.routes.size, 0, label + ': no route');
  }
});

test('case 53: a follow-up for another caller or an unknown task is not_found and nothing is delivered', async () => {
  const m = make();
  const r = await m.serve.sendMessage(send(), {});
  const id = r.result.task.id;
  assert.deepStrictEqual(await m.serve.interject({ taskId: id, caller: 'eve', text: 'x' }), { error: 'not_found' });
  assert.deepStrictEqual(await m.serve.interject({ taskId: 'f'.repeat(32), caller: 'bob', text: 'x' }), { error: 'not_found' });
  assert.deepStrictEqual(await m.serve.interject({ taskId: 'f'.repeat(32), caller: 'eve', text: 'x' }), { error: 'not_found' });
  assert.deepStrictEqual(m.st.followUps, []);
  m.st.link.state = 'paused';
  assert.deepStrictEqual(await m.serve.interject({ taskId: id, caller: 'bob', text: 'x' }), { error: 'unavailable' });
  assert.deepStrictEqual(m.st.followUps, []);
});

test('case 55: a follow-up from the right caller reaches the task layer with the link and caller scoped net, no operator authority', async () => {
  const m = make();
  const r = await m.serve.sendMessage(send(), {});
  const id = r.result.task.id;
  const out = await m.serve.interject({ taskId: id, caller: 'bob', text: 'also this' });
  assert.deepStrictEqual(out, { result: { accepted: true } });
  assert.strictEqual(m.st.followUps.length, 1);
  const f = m.st.followUps[0];
  assert.strictEqual(f.id, m.st.localOf(id), 'the task layer is given its own id');
  assert.match(f.id, /^tk_[0-9a-f]{24}$/);
  assert.strictEqual(f.text, 'also this');
  assert.strictEqual(f.net.linkId, LINK);
  assert.strictEqual(f.net.caller, 'bob');
  assert.strictEqual(f.net.taskId, f.id);
  assert.strictEqual(f.net.contextId, r.result.task.contextId);
  assert.strictEqual(f.net.level, 'answer');
  assert.deepStrictEqual(f.net.connectors, []);
  assert.strictEqual(f.net.userId, 'u1', 'the link account, not an operator');
  assert.throws(() => { f.net.level = 'work'; }, TypeError, 'the net is frozen');
});

test('case 54: a follow-up the task layer does not accept answers accepted:false', async () => {
  const m = make();
  const r = await m.serve.sendMessage(send(), {});
  const call = () => m.serve.interject({ taskId: r.result.task.id, caller: 'bob', text: 'late' });
  for (const answer of [{ ok: false }, { ok: false, reason: 'turn_ended' }, null, undefined, { error: 'wrong_state' }, {}, { ok: 'yes' }]) {
    m.st.followImpl = () => answer;
    assert.deepStrictEqual(await call(), { result: { accepted: false } }, JSON.stringify(answer));
  }
  m.st.followImpl = () => ({ ok: true });
  assert.deepStrictEqual(await call(), { result: { accepted: true } });
});

test('case 57, 124: a second cancel returns the same Task; completed, failed and rejected answer wrong_state', async () => {
  const m = make();
  const r = await m.serve.sendMessage(send(), {});
  const id = r.result.task.id;
  const first = await m.serve.cancelTask(GET(id, 'bob'));
  const second = await m.serve.cancelTask(GET(id, 'bob'));
  assert.strictEqual(first.result.status.state, 'TASK_STATE_CANCELED');
  // the very same Task both times: serve answers a cancel with the task as stored
  assert.deepStrictEqual(second.result, first.result);
  assert.strictEqual(second.result.id, first.result.id);
  assert.strictEqual(second.result.contextId, first.result.contextId);
  assert.deepStrictEqual(second.result.status, first.result.status);
  assert.deepStrictEqual(m.st.canceled, [m.st.localOf(id)], 'canceled once');
  assert.strictEqual(first.result.artifacts, undefined, 'a cancel reply carries no artifacts');
  // the other terminal states
  for (const state of ['completed', 'failed', 'rejected']) {
    const x = await m.serve.sendMessage(send({ messageId: 'b'.repeat(32) }), {});
    m.st.rec(x.result.task.id).state = state;
    assert.deepStrictEqual(await m.serve.cancelTask(GET(x.result.task.id, 'bob')), { error: 'wrong_state' }, state);
    assert.deepStrictEqual(await m.serve.cancelTask(GET(x.result.task.id, 'bob')), { error: 'wrong_state' }, state + ' again');
  }
  // the over-the-wire code
  const h = handlerOf(m);
  const x = await m.serve.sendMessage(send({ messageId: 'b'.repeat(32) }), {});
  m.st.rec(x.result.task.id).state = 'failed';
  const wire = await h.dispatch(h.admitStored(req('c1', 'CancelTask', GET(x.result.task.id, 'bob')), ctx()).intent, ctx());
  assert.deepStrictEqual(wire.error, { code: -32005, message: 'wrong_state' });
});

test('case 57: a cancel that loses the race to completion is wrong_state and the terminal result stays', async () => {
  const m = make();
  const r = await m.serve.sendMessage(send(), {});
  const id = r.result.task.id;
  // the task layer completes first, then the cancel arrives
  const t = m.st.rec(id);
  t.state = 'completed'; t.result = { text: 'the answer' };
  // the real tasks.cancel answers { error: 'finished' } for a task that has ended
  assert.deepStrictEqual(await m.serve.cancelTask(GET(id, 'bob')), { error: 'wrong_state' });
  const g = await m.serve.getTask(GET(id, 'bob'));
  assert.strictEqual(g.result.status.state, 'TASK_STATE_COMPLETED');
  assert.deepStrictEqual(g.result.artifacts[0].parts, [{ text: 'the answer' }]);
});

test('case 61: the status roster names only visible shared agents; another caller\'s task is not readable', async () => {
  const m = make({ agents: ['alpha', 'beta', 'hidden'], notShareable: ['hidden'] });
  m.st.shared.add('ghost-unshared');
  m.st.shared.delete('ghost-unshared');
  const chunks = m.serve.statusChunks();
  assert.deepStrictEqual(chunks, [{ full: true, agents: [{ slug: 'alpha', state: 'idle' }, { slug: 'beta', state: 'idle' }] }]);
  const r = await m.serve.sendMessage(send(), {});
  assert.deepStrictEqual(await m.serve.getTask(GET(r.result.task.id, 'eve')), { error: 'not_found' });
  assert.deepStrictEqual(m.st.gets, [], 'the task layer is not asked for another caller\'s task');
  // narrowed: the agent leaves the roster at once
  m.st.shared.delete('beta');
  assert.deepStrictEqual(m.serve.statusChunks()[0].agents.map((a) => a.slug), ['alpha']);
});

test('case 87: status exposes only slug and idle, busy or offline, for visible shared agents', async () => {
  const states = { alpha: 'busy', beta: 'offline', gamma: 'working on the owner\'s tax return', delta: 'idle' };
  const m = make({ agents: ['alpha', 'beta', 'gamma', 'delta', 'hidden'], notShareable: ['hidden'],
    agentState: (n) => { if (n === 'delta') throw new Error('peek'); return states[n] || 'busy'; } });
  const [c] = m.serve.statusChunks();
  assert.strictEqual(c.full, true);
  assert.deepStrictEqual(c.agents, [
    { slug: 'alpha', state: 'busy' }, { slug: 'beta', state: 'offline' }, { slug: 'delta', state: 'offline' }, { slug: 'gamma', state: 'offline' },
  ], 'anything outside idle|busy|offline never leaves; a failing probe is offline; the unshareable agent is absent');
  for (const a of c.agents) assert.deepStrictEqual(Object.keys(a), ['slug', 'state']);
  assert.deepStrictEqual(Object.keys(c).sort(), ['agents', 'full']);
  // on subscribe the snapshot follows the reply on lane 2; unsubscribing sends nothing; an inactive link answers unavailable
  const sent = [];
  const session = { notify: (method, params, o) => sent.push({ method, params, o }) };
  const out = await m.serve.statusSubscribe({ enabled: true }, { session });
  assert.deepStrictEqual(out, { result: { enabled: true } });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].method, 'x_maestro/status.patch');
  assert.deepStrictEqual(sent[0].o, { lane: 2 });
  assert.deepStrictEqual(sent[0].params, c);
  await m.serve.statusSubscribe({ enabled: false }, { session });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(sent.length, 1);
  m.st.link.state = 'paused';
  assert.deepStrictEqual(await m.serve.statusSubscribe({ enabled: true }, { session }), { error: 'unavailable' });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(sent.length, 1);
});

test('case 123: 33 visible slugs go out as chunks of 16, 16 and 1 with full true, false, false; none visible is one empty full chunk', () => {
  const names = Array.from({ length: 33 }, (_, i) => 'ag' + String(i).padStart(2, '0'));
  const m = make({ agents: names });
  const chunks = m.serve.statusChunks();
  assert.deepStrictEqual(chunks.map((c) => [c.full, c.agents.length]), [[true, 16], [false, 16], [false, 1]]);
  assert.deepStrictEqual(chunks.flatMap((c) => c.agents.map((a) => a.slug)), names);
  const none = make({ agents: [] });
  assert.deepStrictEqual(none.serve.statusChunks(), [{ full: true, agents: [] }]);
});

test('case 94: a result that does not fit one frame is result_too_large, never truncated; one that fits arrives whole', async () => {
  const m = make();
  const r = await m.serve.sendMessage(send(), {});
  const id = r.result.task.id;
  const done = (text) => { const t = m.st.rec(id); t.state = 'completed'; t.result = { text }; };
  // fits: the whole text, and the encoded reply fits a real frame
  done('x'.repeat(20000));
  const ok = await m.serve.getTask(GET(id, 'bob'));
  // sent as parts of at most 8192 bytes (the other side's parser cap), joined back to the whole text
  assert.ok(ok.result.artifacts[0].parts.every((p) => Buffer.byteLength(p.text) <= 8192));
  assert.strictEqual(ok.result.artifacts[0].parts.map((p) => p.text).join('').length, 20000);
  assert.doesNotThrow(() => frame.encodeFrame({ lane: 1, type: 'rpc', id: ID32, bodyObj: { jsonrpc: '2.0', id: ID32, result: ok.result }, epoch: ID32, seq: 123456 }));
  // does not fit
  done('x'.repeat(30000));
  assert.deepStrictEqual(await m.serve.getTask(GET(id, 'bob')), { error: 'result_too_large' });
  assert.throws(() => frame.encodeFrame({ lane: 1, type: 'rpc', id: ID32, bodyObj: { jsonrpc: '2.0', id: ID32, result: { id, contextId: ID32, status: { state: 'TASK_STATE_COMPLETED' }, metadata: {}, artifacts: [{ artifactId: id, parts: [{ text: 'x'.repeat(30000) }] }] } } }), /frame_size|too large|would not parse/);
  // the budget counts bytes, not characters: 9000 three-byte characters are 27000 bytes
  done('€'.repeat(9000));
  assert.deepStrictEqual(await m.serve.getTask(GET(id, 'bob')), { error: 'result_too_large' });
  // exact edge: the largest text that fits the body budget (24477 bytes for the whole reply object) is served, one more is not
  // (a text of this size goes as three parts of at most 8192 bytes: three part wrappers in the overhead)
  const overhead = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: '0'.repeat(32), result: Object.assign({}, ok.result, { artifacts: [{ artifactId: id, parts: [{ text: '' }, { text: '' }, { text: '' }] }] }) }));
  const edge = 24477 - overhead;
  done('y'.repeat(edge));
  assert.strictEqual((await m.serve.getTask(GET(id, 'bob'))).result.artifacts[0].parts.map((p) => p.text).join('').length, edge);
  done('y'.repeat(edge + 1));
  assert.deepStrictEqual(await m.serve.getTask(GET(id, 'bob')), { error: 'result_too_large' });
  // the wire code
  const h = handlerOf(m);
  const wire = await h.handleUnstored(req('g1', 'GetTask', GET(id, 'bob')), ctx());
  assert.deepStrictEqual(wire.error, { code: -32011, message: 'result_too_large' });
});

test('case 129: pre-admission failures are RPC errors with zero task rows', async () => {
  // rpm exceeded -> busy
  let t = 1000;
  const m = make();
  const h = handlerOf(m, { rate: rpc.createRate({ now: () => t }) });
  for (let i = 1; i <= 6; i++) assert.strictEqual(h.admitStored(req('r' + i, 'SendMessage', send({ messageId: String(i).padStart(32, '0') })), ctx()).decision, 'admitted');
  const over = h.admitStored(req('r7', 'SendMessage', send()), ctx());
  assert.strictEqual(over.decision, 'refused');
  assert.deepStrictEqual(over.reply.error, { code: -32003, message: 'busy' });
  // malformed input
  t += 60001;
  const bad = h.admitStored(req('m1', 'SendMessage', send({ role: 'ROLE_AGENT' })), ctx());
  assert.deepStrictEqual(bad.reply.error, { code: -32602, message: 'invalid_params' });
  // not shared / denied grant
  m.st.shared.delete('alpha');
  assert.deepStrictEqual(await m.serve.sendMessage(send(), {}), { error: 'not_found' });
  m.st.shared.add('alpha');
  // 'work' is served now (it was this test's refused example); an agent that is not shareable (e.g. the owner's own) is still refused: not_found
  m.st.notShareable.add('alpha');
  assert.deepStrictEqual(await m.serve.sendMessage(send(), {}), { error: 'not_found' });
  m.st.notShareable.delete('alpha');
  // the task layer refuses before admitting by RETURNING { state:'rejected', reason } with no task id: each reason is an RPC error
  const refusals = { off: 'unavailable', unavailable: 'unavailable', link_not_active: 'unavailable', bad_request: 'invalid_params', too_large: 'invalid_params',
    attachments_unsupported: 'invalid_params', not_shared: 'not_found', unsupported_route: 'unsupported_route', something_new: 'unavailable' };
  for (const [reason, code] of Object.entries(refusals)) {
    m.st.startImpl = async () => ({ state: 'rejected', reason });
    assert.deepStrictEqual(await m.serve.sendMessage(send({ messageId: 'b'.repeat(32) }), {}), { error: code }, reason);
  }
  assert.strictEqual(m.st.routes.size, 0, 'no route row for a refusal without a task id');
  // a task layer that signals the same refusals by throwing a coded error is answered the same way
  for (const code of ['not_found', 'denied', 'unsupported_route', 'conflict', 'invalid_params']) {
    m.st.startImpl = async () => { throw Object.assign(new Error('refused'), { code }); };
    assert.deepStrictEqual(await m.serve.sendMessage(send({ messageId: 'b'.repeat(32) }), {}), { error: code }, code);
  }
  assert.strictEqual(m.st.routes.size, 0, 'no route row');
  assert.strictEqual(m.st.tasks.size, 0, 'no task row');
  // an unknown failure is an internal error, not a task
  m.st.startImpl = async () => { throw new Error('disk'); };
  await assert.rejects(m.serve.sendMessage(send(), {}));
  assert.strictEqual(m.st.routes.size, 0);
});

test('case 129: after admission, busy or exhausted share or budget is a durable rejected Task with reason busy or quota', async () => {
  // the task layer admits and records a rejected row (its own tk_ id, reason busy or queue_full); the wire carries our id and 'busy'
  // (quota and budget, which a later phase may return, are 'quota')
  for (const [reason, wireReason] of [['busy', 'busy'], ['queue_full', 'busy'], ['quota', 'quota'], ['budget', 'quota']]) {
    const m = make();
    const local = 'tk_' + crypto.randomBytes(12).toString('hex');
    m.st.startImpl = async () => { m.st.tasks.set(local, { state: 'rejected', reason }); return { taskId: local, state: 'rejected', reason }; };
    const r = await m.serve.sendMessage(send(), { generation: 2 });
    assert.strictEqual(r.error, undefined);
    const wid = r.result.task.id;
    assert.match(wid, /^[0-9a-f]{32}$/);
    assert.notStrictEqual(wid, local);
    assert.strictEqual(r.result.task.status.state, 'TASK_STATE_REJECTED');
    assert.deepStrictEqual(r.result.task.metadata, { reason: wireReason });
    assert.strictEqual(m.st.routes.get(wid).direction, 'serving');
    assert.strictEqual(m.st.localOf(wid), local);
    const g = await m.serve.getTask(GET(wid, 'bob'));
    assert.strictEqual(g.result.id, wid);
    assert.strictEqual(g.result.status.state, 'TASK_STATE_REJECTED');
    assert.strictEqual(g.result.metadata.reason, wireReason);
    assert.deepStrictEqual(await m.serve.cancelTask(GET(wid, 'bob')), { error: 'wrong_state' });
  }
  // the task layer signals the refusal by throwing: still a Task, not an error, and it can be read and not canceled
  for (const reason of ['busy', 'quota']) {
    const m = make();
    m.st.startImpl = async () => { throw Object.assign(new Error('refused'), { code: reason }); };
    const r = await m.serve.sendMessage(send(), { generation: 2 });
    assert.strictEqual(r.error, undefined, reason);
    const task = r.result.task;
    assert.match(task.id, /^[0-9a-f]{32}$/);
    assert.match(task.contextId, /^[0-9a-f]{32}$/);
    assert.strictEqual(task.status.state, 'TASK_STATE_REJECTED');
    assert.deepStrictEqual(task.metadata, { reason });
    assert.strictEqual(m.st.routes.get(task.id).caller, 'bob');
    const g = await m.serve.getTask(GET(task.id, 'bob'));
    assert.deepStrictEqual(g.result, task);
    assert.deepStrictEqual(await m.serve.getTask(GET(task.id, 'eve')), { error: 'not_found' });
    assert.deepStrictEqual(await m.serve.cancelTask(GET(task.id, 'bob')), { error: 'wrong_state' });
    assert.deepStrictEqual(m.st.cancels, [], 'the task layer is not asked to cancel a rejected task');
  }
  // a reason from the task layer that is not one of the protocol's is not put on the wire (it shows as busy)
  const m = make();
  m.st.startImpl = async () => ({ taskId: 'tk_' + 'e'.repeat(24), state: 'rejected', reason: '<script>x</script>' });
  const r = await m.serve.sendMessage(send(), {});
  assert.deepStrictEqual(r.result.task.metadata, { reason: 'busy' });
  assert.ok(!JSON.stringify(r).includes('script'));
});

test('case 129: unsupported_route and conflict reach the wire with their own codes, not internal_error', () => {
  const rpcMod = require('../lib/net/msg/rpc');
  const a = rpcMod.errorResponse('0123456789abcdef0123456789abcdef', 'unsupported_route');
  const b = rpcMod.errorResponse('0123456789abcdef0123456789abcdef', 'conflict');
  assert.deepStrictEqual(a.error, { code: -32012, message: 'unsupported_route' });
  assert.deepStrictEqual(b.error, { code: -32013, message: 'conflict' });
});
