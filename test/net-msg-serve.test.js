'use strict';
const test = require('node:test');
const assert = require('node:assert');
const rules = require('../lib/net/rules');
const { createServe } = require('../lib/net/msg/serve');
const rpc = require('../lib/net/msg/rpc');
const crypto = require('crypto');

const LINK = 'link-one';
const MID = 'a'.repeat(32);

function make(opts = {}) {
  const st = {
    link: { id: LINK, state: 'active', userId: 'u1' },
    shared: new Set(opts.agents || ['alpha', 'beta']),
    notShareable: new Set(opts.notShareable || []),
    level: 'answer',
    tasks: new Map(), routes: new Map(), canceled: [], started: [], seq: 0, gen: 1,
  };
  st.localOf = (wireId) => (st.routes.get(wireId) || {}).local_id;
  const shares = {
    getLink: (id) => (id === LINK ? st.link : null),
    shareFor: (id, a) => (st.shared.has(a) && st.link.state === 'active' ? { agent: a, level: st.level, id: 'sh1' } : null),
    sharesOf: () => ({ agents: [...st.shared].map((agent) => ({ agent })) }),
  };
  const fakeRules = Object.assign({}, rules, { notShareable: (a) => (st.notShareable.has(a.name) ? 'no' : '') });
  // Package A stand-in, shaped like lib/net/tasks.js: its own ids are 'tk_' + 24 hex; start never throws for a refusal
  // (it returns { state:'rejected', reason } without a taskId); get/cancel/followUp take A's id and the net (link + caller).
  const mine = (id, net) => { const t = st.tasks.get(id); return t && net && t.caller === net.caller && t.link === net.linkId ? t : null; };
  const tasks = {
    async start(o) {
      st.started.push(o);
      const taskId = 'tk_' + crypto.randomBytes(12).toString('hex');
      st.tasks.set(taskId, { state: 'working', caller: o.net.caller, link: o.net.linkId, contextId: o.net.contextId || null });
      return { taskId, state: 'working' };
    },
    get(id, net) {
      const t = mine(id, net);
      return t ? { taskId: id, state: t.state, substate: null, reason: t.reason || (t.state === 'canceled' ? 'canceled' : null), contextId: t.contextId, result: t.result || null, usage: null, createdAt: 1, updatedAt: 1 } : null;
    },
    cancel(id, net) {
      const t = mine(id, net);
      if (!t) return { error: 'not_found' };
      if (t.state === 'completed' || t.state === 'failed' || t.state === 'canceled' || t.state === 'rejected') return { error: 'finished' };
      st.canceled.push(id); t.state = 'canceled'; return { ok: true, state: 'canceled' };
    },
    followUp: (id, text, net) => (mine(id, net) ? { ok: true } : { error: 'not_found' }),
  };
  const ctxs = new Set();
  const journal = { putRoute: (r) => st.routes.set(r.taskId, { task_id: r.taskId, local_id: r.localId || null, link_id: r.linkId, direction: r.direction, caller: r.caller, context_id: r.contextId || null, generation: Number.isSafeInteger(r.generation) ? r.generation : st.gen }), get: () => ({ generation: st.gen }), bumpGeneration: () => ++st.gen, getRoute: (id) => st.routes.get(id) || null, putContext: (l, c, x) => ctxs.add(`${l}|${c}|${x}`), hasContext: (l, c, x) => ctxs.has(`${l}|${c}|${x}`) };
  const getAgent = (name) => ({ name, displayName: name.toUpperCase(), blurb: 'about ' + name, model: 'secret', owner: 'x', folders: ['/x'] });
  const serve = createServe({ linkId: LINK, kind: 'install', shares, rules: fakeRules, tasks, journal, getAgent, bootId: 'boot1' });
  return { st, serve };
}
const send = (over = {}, md = {}) => ({
  message: Object.assign({ messageId: MID, role: 'ROLE_USER', parts: [{ text: 'hi' }] }, over),
  metadata: Object.assign({ agent: 'alpha', caller: 'bob' }, md),
});

test('agents.list: only shared shareable agents, sorted, card has no other fields', async () => {
  const { st, serve } = make({ agents: ['zed', 'beta', 'alpha', 'hidden'], notShareable: ['hidden'] });
  st.shared.add('ghost'); // shared but no longer known... still listed only if getAgent knows it
  const r = await serve.agentsList({});
  assert.deepStrictEqual(r.result.agents.map((a) => a.slug), ['alpha', 'beta', 'ghost', 'zed']);
  assert.deepStrictEqual(Object.keys(r.result.agents[0].card).sort(),
    ['capabilities', 'defaultInputModes', 'defaultOutputModes', 'description', 'name', 'skills', 'supportedInterfaces', 'version', 'x_maestro']);
  assert.strictEqual(r.result.agents[0].card.name, 'ALPHA');
  assert.deepStrictEqual(r.result.agents[0].card.x_maestro, { level: 'answer' }, 'no icon on the agent: only the served level');
});

test('agents.list: the card says the agent\'s icon and the level served (look stays look, work stays work)', async () => {
  const { st, serve } = make({ agents: ['alpha'] });
  st.level = 'look';
  let r = await serve.agentsList({});
  assert.strictEqual(r.result.agents[0].card.x_maestro.level, 'look');
  st.level = 'work';
  r = await serve.agentsList({});
  assert.strictEqual(r.result.agents[0].card.x_maestro.level, 'work');
  assert.ok(Buffer.from(JSON.stringify(r.result)).length < 4096);
});

test('agents.list: pages of 16 with an exclusive cursor', async () => {
  const names = Array.from({ length: 20 }, (_, i) => 'ag' + String(i).padStart(2, '0'));
  const { serve } = make({ agents: names });
  const p1 = await serve.agentsList({});
  assert.strictEqual(p1.result.agents.length, 16);
  assert.strictEqual(p1.result.next, 'ag15');
  const p2 = await serve.agentsList({ after: p1.result.next });
  assert.deepStrictEqual(p2.result.agents.map((a) => a.slug), ['ag16', 'ag17', 'ag18', 'ag19']);
  assert.strictEqual(p2.result.next, undefined);
});

test('a link that is not active answers unavailable everywhere', async () => {
  const { st, serve } = make();
  const ok = await serve.sendMessage(send(), { generation: 1 });
  st.link.state = 'paused';
  for (const r of [
    await serve.agentsList({}),
    await serve.sendMessage(send(), { generation: 1 }),
    await serve.getTask({ id: ok.result.task.id, metadata: { caller: 'bob' } }),
    await serve.cancelTask({ id: ok.result.task.id, metadata: { caller: 'bob' } }),
    await serve.interject({ taskId: ok.result.task.id, caller: 'bob', text: 'x' }),
    await serve.statusSubscribe({ enabled: true }),
  ]) assert.deepStrictEqual(r, { error: 'unavailable' });
});

test('SendMessage strict params: extra key, raw part, role AGENT, 4097 bytes, 81-char caller, message.taskId; unknown metadata key stripped', () => {
  const { serve } = make();
  const v = serve.validate.sendMessage;
  assert.strictEqual(v(send()), '');
  assert.strictEqual(v(Object.assign(send(), { extra: 1 })), 'invalid_params');
  assert.strictEqual(v(send({ parts: [{ raw: 'AAAA', mediaType: 'image/png' }] })), 'invalid_params');
  assert.strictEqual(v(send({ role: 'ROLE_AGENT' })), 'invalid_params');
  assert.strictEqual(v(send({ parts: [{ text: 'a'.repeat(4097) }] })), 'invalid_params');
  assert.strictEqual(v(send({ parts: [{ text: 'a'.repeat(4096) }] })), '');
  assert.strictEqual(v(send({}, { caller: 'c'.repeat(81) })), 'invalid_params');
  assert.strictEqual(v(send({ taskId: 'abc' })), 'invalid_params');
  assert.strictEqual(v(send({ parts: [{ text: 'a', data: {} }] })), 'invalid_params');
  assert.strictEqual(v(send({}, { stray: 1 })), '', 'an unknown metadata key is stripped, not refused (case 47)');
});

test('SendMessage: text and data parts become one text; context issued; route stored', async () => {
  const { st, serve } = make();
  const r = await serve.sendMessage(send({ parts: [{ text: 'a' }, { data: { k: 1 } }] }), { generation: 3 });
  assert.strictEqual(st.started[0].message, 'a\n\n```json\n{"k":1}\n```');
  assert.strictEqual(st.started[0].net.level, 'answer');
  assert.strictEqual(r.result.task.status.state, 'TASK_STATE_WORKING');
  assert.match(r.result.task.contextId, /^[0-9a-f]{32}$/);
  assert.strictEqual(st.routes.get(r.result.task.id).direction, 'serving');
  assert.match(r.result.task.id, /^[0-9a-f]{32}$/, 'the wire id is 32 hex');
  const local = st.routes.get(r.result.task.id).local_id;
  assert.match(local, /^tk_[0-9a-f]{24}$/, 'the task layer\'s own id is kept in the route only');
  assert.ok(st.tasks.has(local));
  // the same caller may reuse the context it was issued
  const again = await serve.sendMessage(send({ messageId: 'b'.repeat(32), contextId: r.result.task.contextId }), { generation: 3 });
  assert.strictEqual(again.result.task.contextId, r.result.task.contextId);
});

test('case 49: a contextId this install never issued -> not_found; another caller cannot use it', async () => {
  const { st, serve } = make();
  assert.deepStrictEqual(await serve.sendMessage(send({ contextId: 'f'.repeat(32) }), {}), { error: 'not_found' });
  assert.strictEqual(st.started.length, 0);
  const r = await serve.sendMessage(send(), {});
  const other = await serve.sendMessage(send({ messageId: 'c'.repeat(32), contextId: r.result.task.contextId }, { caller: 'eve' }), {});
  assert.deepStrictEqual(other, { error: 'not_found' });
});

test('case 48: GetTask by another caller on the same link -> not_found', async () => {
  const { serve } = make();
  const r = await serve.sendMessage(send(), {});
  const id = r.result.task.id;
  assert.deepStrictEqual(await serve.getTask({ id, metadata: { caller: 'eve' } }), { error: 'not_found' });
  const mine = await serve.getTask({ id, metadata: { caller: 'bob' } });
  assert.strictEqual(mine.result.id, id);
});

test('case 112: CancelTask from another caller -> not_found and the task is not canceled', async () => {
  const { st, serve } = make();
  const r = await serve.sendMessage(send(), {});
  const id = r.result.task.id;
  assert.deepStrictEqual(await serve.cancelTask({ id, metadata: { caller: 'eve' } }), { error: 'not_found' });
  assert.deepStrictEqual(st.canceled, []);
  const mine = await serve.cancelTask({ id, metadata: { caller: 'bob' } });
  assert.strictEqual(mine.result.status.state, 'TASK_STATE_CANCELED');
  assert.deepStrictEqual(st.canceled, [st.localOf(id)], 'the task layer is given its own id');
  st.tasks.get(st.localOf(id)).state = 'completed';
  assert.deepStrictEqual(await serve.cancelTask({ id, metadata: { caller: 'bob' } }), { error: 'wrong_state' });
});

test('case 61 (partial): a narrowed share -> not_found; an unshareable agent -> not_found', async () => {
  const { st, serve } = make();
  st.shared.delete('alpha');
  assert.deepStrictEqual(await serve.sendMessage(send(), {}), { error: 'not_found' });
  st.shared.add('alpha'); st.notShareable.add('alpha');
  assert.deepStrictEqual(await serve.sendMessage(send(), {}), { error: 'not_found' });
  st.notShareable.clear(); st.level = 'work';
  const r = await serve.sendMessage(send(), {});
  assert.notDeepStrictEqual(r, { error: 'denied' }, 'a work share is served now');
  assert.strictEqual(st.started.length, 1);
  assert.strictEqual(st.started[0].net.level, 'work');
});

function handlerOf(over = {}) {
  const m = make();
  const h = rpc.createHandler(Object.assign({ linkId: LINK, kind: 'install', serve: m.serve }, over));
  return { h, m };
}
const ctx = (caps = ['agents1']) => ({ linkId: LINK, kind: 'install', generation: 1, version: 1, caps });

test('handler: unsupported methods, unknown method, and a missing capability answer unsupported', async () => {
  const { h } = handlerOf();
  assert.strictEqual(h.classify('nope'), null);
  assert.deepStrictEqual(h.classify('SendMessage'), { lane: 1, stored: true, cap: 'agents1' });
  const r = await h.handleUnstored({ jsonrpc: '2.0', id: 'i1', method: 'x_maestro/lease.get', params: {} }, ctx(['actions1']));
  assert.strictEqual(r.error.message, 'unsupported');
  assert.strictEqual(r.error.code, -32601);
  const r2 = await h.handleUnstored({ jsonrpc: '2.0', id: 'i2', method: 'x_maestro/agents.list', params: {} }, ctx([]));
  assert.strictEqual(r2.error.message, 'unsupported');
  const a = h.admitStored({ jsonrpc: '2.0', id: 'i3', method: 'SendMessage', params: send() }, ctx([]));
  assert.strictEqual(a.decision, 'refused');
  assert.strictEqual(a.reply.error.message, 'unsupported');
});

test('handler: stored admit then dispatch; invalid params refused', async () => {
  const { h, m } = handlerOf();
  const bad = h.admitStored({ jsonrpc: '2.0', id: 'i0', method: 'SendMessage', params: send({ role: 'ROLE_AGENT' }) }, ctx());
  assert.strictEqual(bad.reply.error.message, 'invalid_params');
  const a = h.admitStored({ jsonrpc: '2.0', id: 'i1', method: 'SendMessage', params: send() }, ctx());
  assert.strictEqual(a.decision, 'admitted');
  assert.strictEqual(m.st.started.length, 0);   // admission starts nothing
  const resp = await h.dispatch(a.intent, ctx());
  assert.strictEqual(resp.id, 'i1');
  assert.strictEqual(resp.result.task.status.state, 'TASK_STATE_WORKING');
});

test('handler: the 7th SendMessage in a minute -> busy; the window rolls; a GetTask and a CancelTask still pass', async () => {
  let t = 1000;
  const { h } = handlerOf({ rate: rpc.createRate({ now: () => t }) });
  const sendReq = (i) => ({ jsonrpc: '2.0', id: 'r' + i, method: 'SendMessage', params: send({ messageId: String(i).padStart(32, '0') }) });
  let first = null;
  for (let i = 1; i <= 6; i++) {
    const a = h.admitStored(sendReq(i), ctx());
    assert.strictEqual(a.decision, 'admitted', 'request ' + i);
    if (i === 1) first = (await h.dispatch(a.intent, ctx())).result.task.id;
  }
  const seventh = h.admitStored(sendReq(7), ctx());
  assert.strictEqual(seventh.decision, 'refused');
  assert.strictEqual(seventh.reply.error.message, 'busy');
  assert.strictEqual(seventh.reply.error.code, -32003);
  const get = await h.handleUnstored({ jsonrpc: '2.0', id: 'g1', method: 'GetTask', params: { id: first, metadata: { caller: 'bob' } } }, ctx());
  assert.strictEqual(get.result.id, first);
  const cancel = h.admitStored({ jsonrpc: '2.0', id: 'c1', method: 'CancelTask', params: { id: first, metadata: { caller: 'bob' } } }, ctx());
  assert.strictEqual(cancel.decision, 'admitted');
  t += 60001;
  assert.strictEqual(h.admitStored(sendReq(8), ctx()).decision, 'admitted');
});

test('review: 6 SendMessage, 3 GetTask and a CancelTask in a minute all pass; only the 7th SendMessage is busy', async () => {
  const { h } = handlerOf({ rate: rpc.createRate({ now: () => 1000 }) });
  const sendReq = (i) => ({ jsonrpc: '2.0', id: 'r' + i, method: 'SendMessage', params: send({ messageId: String(i).padStart(32, '0') }) });
  const ids = [];
  for (let i = 1; i <= 3; i++) {
    const a = h.admitStored(sendReq(i), ctx());
    assert.strictEqual(a.decision, 'admitted');
    ids.push((await h.dispatch(a.intent, ctx())).result.task.id);
  }
  for (const id of ids) {
    const g = await h.handleUnstored({ jsonrpc: '2.0', id: 'g' + id, method: 'GetTask', params: { id, metadata: { caller: 'bob' } } }, ctx());
    assert.strictEqual(g.result.id, id);
  }
  for (let i = 4; i <= 6; i++) assert.strictEqual(h.admitStored(sendReq(i), ctx()).decision, 'admitted', 'send ' + i);
  const c = h.admitStored({ jsonrpc: '2.0', id: 'c', method: 'CancelTask', params: { id: ids[0], metadata: { caller: 'bob' } } }, ctx());
  assert.strictEqual(c.decision, 'admitted');
  const cr = await h.dispatch(c.intent, ctx());
  assert.strictEqual(cr.result.status.state, 'TASK_STATE_CANCELED');
  const seventh = h.admitStored(sendReq(7), ctx());
  assert.strictEqual(seventh.decision, 'refused');
  assert.strictEqual(seventh.reply.error.message, 'busy');
  const g2 = await h.handleUnstored({ jsonrpc: '2.0', id: 'g9', method: 'GetTask', params: { id: ids[1], metadata: { caller: 'bob' } } }, ctx());
  assert.strictEqual(g2.result.id, ids[1], 'a read is not held back by the send rate');
});

test('handler: a throw inside serve -> internal_error; hooks forward', async () => {
  const seen = [];
  const serve = { validate: { agentsList: () => '' }, agentsList: async () => { throw new Error('boom peer text'); }, onReady: () => seen.push('ready') };
  const h = rpc.createHandler({ linkId: LINK, kind: 'install', serve, call: { onReady: () => seen.push('call'), onNotification: (r) => seen.push(r.method) } });
  const r = await h.handleUnstored({ id: 1, method: 'x_maestro/agents.list', params: {} }, ctx());
  assert.deepStrictEqual(r, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal_error' } });
  h.onReady(ctx()); h.onNotification({ method: 'x_maestro/tasks.update' }, ctx());
  assert.deepStrictEqual(seen, ['ready', 'call', 'x_maestro/tasks.update']);
});

test('rpc: error codes and every spec method has a table entry', () => {
  assert.strictEqual(rpc.ERRORS.result_too_large, -32011);
  assert.strictEqual(rpc.ERRORS.lease_invalid, -32010);
  assert.deepStrictEqual(rpc.errorResponse(5, 'denied'), { jsonrpc: '2.0', id: 5, error: { code: -32002, message: 'denied' } });
  assert.strictEqual(Object.keys(rpc.METHODS).length, 20, 'the 17 methods of the spec, models.session.close (models2 addendum) and the two notifications this side receives (tasks.update, status.patch)');
  assert.strictEqual(rpc.METHODS['x_maestro/files.abort'].serve, 'filesAbort');   // served with files1, or models1 for a model transfer
  assert.deepStrictEqual(rpc.METHODS['x_maestro/files.begin'].caps, ['files1', 'models1']);
});

test('review: after bumpGeneration the GetTask of an earlier task has state but no artifacts; a task admitted after it returns its text', async () => {
  const { st, serve } = make();
  const first = await serve.sendMessage(send(), { generation: st.gen });
  const idA = first.result.task.id;
  const finish = (id, text) => { const t = st.tasks.get(st.localOf(id)); t.state = 'completed'; t.result = { text }; };
  finish(idA, 'old answer');
  const before = await serve.getTask({ id: idA, metadata: { caller: 'bob' } });
  assert.deepStrictEqual(before.result.artifacts[0].parts, [{ text: 'old answer' }], 'same generation: the text is served');
  st.gen++;   // what journal.bumpGeneration does: the share was narrowed
  const after = await serve.getTask({ id: idA, metadata: { caller: 'bob' } });
  assert.strictEqual(after.result.status.state, 'TASK_STATE_COMPLETED');
  assert.strictEqual(after.result.artifacts, undefined, 'an earlier generation shows state only');
  const second = await serve.sendMessage(send({ messageId: 'b'.repeat(32) }), { generation: st.gen });
  const idB = second.result.task.id;
  finish(idB, 'new answer');
  const b = await serve.getTask({ id: idB, metadata: { caller: 'bob' } });
  assert.deepStrictEqual(b.result.artifacts[0].parts, [{ text: 'new answer' }]);
  // the ctx generation wins over the journal's
  const viaCtx = await serve.getTask({ id: idB, metadata: { caller: 'bob' } }, { generation: st.gen + 1 });
  assert.strictEqual(viaCtx.result.artifacts, undefined);
});

test('review: CancelTask has its own bound of 60 a minute; SendMessage and GetTask budgets are not touched', async () => {
  let t = 1000;
  const { h } = handlerOf({ rate: rpc.createRate({ now: () => t }), readRate: rpc.createRate({ perMinute: 240, now: () => t }), cancelRate: rpc.createRate({ perMinute: 60, now: () => t }) });
  const cancelReq = (i) => ({ jsonrpc: '2.0', id: 'c' + i, method: 'CancelTask', params: { id: 'c'.repeat(32), metadata: { caller: 'bob' } } });
  for (let i = 1; i <= 60; i++) assert.strictEqual(h.admitStored(cancelReq(i), ctx()).decision, 'admitted', 'cancel ' + i);
  const sixtyFirst = h.admitStored(cancelReq(61), ctx());
  assert.strictEqual(sixtyFirst.decision, 'refused');
  assert.strictEqual(sixtyFirst.reply.error.message, 'busy');
  // other budgets are separate
  assert.strictEqual(h.admitStored({ jsonrpc: '2.0', id: 's1', method: 'SendMessage', params: send() }, ctx()).decision, 'admitted', 'SendMessage budget untouched');
  const g = await h.handleUnstored({ jsonrpc: '2.0', id: 'g1', method: 'GetTask', params: { id: 'c'.repeat(32), metadata: { caller: 'bob' } } }, ctx());
  assert.notStrictEqual(g.error && g.error.message, 'busy', 'GetTask budget untouched');
  // and the cancel budget comes back after the minute
  t += 60001;
  assert.strictEqual(h.admitStored(cancelReq(62), ctx()).decision, 'admitted');
});

test('review: a GetTask whose text is withheld by the generation check says metadata.reason withheld', async () => {
  const { st, serve } = make();
  const first = await serve.sendMessage(send(), { generation: st.gen });
  const id = first.result.task.id;
  const lt = st.tasks.get(st.localOf(id)); lt.state = 'completed'; lt.result = { text: 'old answer' };
  const same = await serve.getTask({ id, metadata: { caller: 'bob' } });
  assert.ok(same.result.artifacts, 'same generation serves the text');
  assert.notStrictEqual((same.result.metadata || {}).reason, 'withheld');
  st.gen++;
  const after = await serve.getTask({ id, metadata: { caller: 'bob' } });
  assert.strictEqual(after.result.artifacts, undefined);
  assert.strictEqual(after.result.metadata.reason, 'withheld');
});

test('review (rig): a failed task whose partial text is held back keeps its own reason, not withheld', async () => {
  const { st, serve } = make();
  const first = await serve.sendMessage(send(), { generation: st.gen });
  const id = first.result.task.id;
  const lt = st.tasks.get(st.localOf(id)); lt.state = 'failed'; lt.reason = 'turn_failed'; lt.result = { text: 'partial' };
  st.gen++;   // the link was paused (a new generation), the turn stopped
  const after = await serve.getTask({ id, metadata: { caller: 'bob' } });
  assert.strictEqual(after.result.status.state, 'TASK_STATE_FAILED');
  assert.strictEqual(after.result.artifacts, undefined);
  assert.strictEqual(after.result.metadata.reason, 'turn_failed');
});
