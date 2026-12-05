'use strict';
// models2: ONE long-lived Claude query per caller conversation (model-serve sessions + model-serve-claude claudeSession).
// The SDK is a stand-in whose query() consumes the prompt iterable and yields scripted messages; nothing is started, no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { claudeSession } = require('../lib/net/model-serve-claude');
const ms_ = require('../lib/net/model-serve');
const { createModelServe, validate, _resetSessions, SESSION_IDLE_MS, SESSION_GRACE_MS } = ms_;
const rpc = require('../lib/net/msg/rpc');
const hello = require('../lib/net/msg/hello');
const sharesLib = require('../lib/net/shares');

const MODEL = 'claude-sdk/claude-sonnet-5-5';
const ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'tok-fake' };
const hex = () => crypto.randomBytes(16).toString('hex');
const TOOLS = [{ name: 'lookup_item', description: 'Look an item up', parameters: { type: 'object', properties: { id: { type: 'string' } } } }];
const text = (t) => ({ type: 'assistant', message: { id: 'm' + hex().slice(0, 6), content: [{ type: 'text', text: t }], usage: { input_tokens: 10, output_tokens: 3 } } });
const toolUse = (...blocks) => ({ type: 'assistant', message: { id: 'm' + hex().slice(0, 6), content: blocks.map((b) => ({ type: 'tool_use', id: b.id, name: 'mcp__linked__' + (b.name || 'lookup_item'), input: b.input })), usage: { input_tokens: 10, output_tokens: 5 } } });
const result = (cum) => ({ type: 'result', is_error: false, total_cost_usd: cum });

/** A fake SDK. turns[n](userText, h) is an async generator for the n-th user message pushed into the prompt; h.call(name, args) runs the
 *  parked handler of that tool (as the real SDK does after a tool_use) and returns its promise. */
function fakeSdk(turns, seen = {}) {
  seen.tools = []; seen.pushes = []; seen.queries = 0;
  const h = { call: (name, args, extra) => { const t = seen.tools.find((x) => x.name === name); return t.handler(args, extra || {}); } };
  return {
    seen,
    tool: (name, description, shape, handler) => { const t = { name, handler }; seen.tools.push(t); return t; },
    createSdkMcpServer: (o) => ({ type: 'sdk', name: o.name, tools: o.tools }),
    query: ({ prompt, options }) => {
      seen.queries++; seen.options = options;
      return (async function* () {
        const it = prompt[Symbol.asyncIterator]();
        let n = 0;
        for (;;) {
          const { value, done } = await it.next();
          if (done) return;
          seen.pushes.push(value.message.content);
          yield* turns[n++](value.message.content, h);
        }
      })();
    },
  };
}
const simpleTurns = (n) => Array.from({ length: n }, (_, i) => async function* () { yield text('answer ' + i); yield result(0.01 * (i + 1)); });

// ---- the serving side --------------------------------------------------------------------------------------------
function env(sdk, { linkId = 'link-s1', shared = [MODEL, 'local/other'], timers = [], ledger = [], quietMs = 20, depsOver = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-model-session-'));
  const s = { timers, ledger, linkState: 'active', share: { models: shared, limits: { rpm: 30, queueMax: 3 }, modelLimits: { [MODEL]: { rpm: 100 } } }, sessions: [] };
  const shares = { getLink: (id) => ({ id, state: s.linkState }), sharesOf: () => (s.linkState === 'active' ? s.share : null) };
  const journal = { putContext() {}, putRoute() {}, getRoute: () => null, get: () => ({ generation: 1 }), bumpRevision: () => 2 };
  const session = { phase: 'ready', notify: () => true, notifyStored: () => true };
  const deps = {
    listModels: async () => s.share.models, localInflight: () => 0,
    setTimer: (fn, ms) => { const t = { fn, ms, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(t); return t; },
    budget: { reserve: () => ({ ok: true, handle: { id: 'h' } }), settle() {}, release() {} },
    ledger: { record: (r) => { ledger.push(r); return {}; } },
    claudeSession: async (a) => { const x = await claudeSession({ ...a, sdk, env: ENV, quietMs }); s.sessions.push(x); return x; },
    chat: () => (async function* () { yield { choices: [{ delta: { content: 'api' } }] }; yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }; })(),
  };
  const ms = createModelServe({ linkId, shares, journal, dataDir, bootId: 'b1', deps: { ...deps, ...depsOver } });
  ms.setSession(session);
  const rows = () => { const Database = require('better-sqlite3'); const db = new Database(path.join(dataDir, 'net', 'tasks.db'), { readonly: true }); try { return db.prepare('SELECT * FROM model_tasks ORDER BY rowid').all(); } finally { db.close(); } };
  return { s, ms, rows, timers, ledger, session, linkId };
}
const msg = (role, t, callId) => ({ role, parts: [{ text: t }], ...(callId ? { callId } : {}) });
const openParams = (over = {}) => ({ model: MODEL, caller: 'bob', turn: hex(), step: 0, messages: [msg('user', 'hi')], tools: TOOLS, maxTokens: 100, session: { open: true }, ...over });
const tailParams = (id, step, messages, over = {}) => ({ model: MODEL, caller: 'bob', turn: id, step, messages, maxTokens: 100, session: { id }, ...over });
/** Sends one models.chat and waits for the task to end. -> { r, row, parts } (row null when refused) */
async function send(e, params) {
  const r = await e.ms.modelsChat(params, { generation: 1, rpcId: hex(), caps: ['models1', 'models2'] });
  if (!r.result) return { r, row: null, parts: null };
  const id = r.result.task.id;
  let row;
  for (let i = 0; i < 2500; i++) { row = e.rows().find((x) => x.task_id === id); if (row && ['completed', 'failed', 'canceled', 'rejected'].includes(row.state)) break; await new Promise((x) => setTimeout(x, 2)); }   // the quiet window of a step is real time
  return { r, row, parts: row && row.result_json ? JSON.parse(row.result_json).parts : null };
}
const callsOf = (parts) => ((parts || []).find((p) => p.data && p.data.calls) || { data: { calls: [] } }).data.calls;
const sessionIdOf = (parts) => ((parts || []).find((p) => p.data && p.data.session) || { data: {} }).data.session;
const allow = (fn) => async () => {
  const had = Object.prototype.hasOwnProperty.call(sharesLib, 'isShareableModel'); const old = sharesLib.isShareableModel;
  sharesLib.isShareableModel = () => true;
  _resetSessions();
  try { await fn(); } finally { _resetSessions(); if (had) sharesLib.isShareableModel = old; else delete sharesLib.isShareableModel; }
};

/** open (two tool_use blocks in one model message, handlers parked) -> tail with both results -> tail with a user message only */
const toolTurns = () => [
  async function* (_, h) {
    yield toolUse({ id: 'toolu_a', input: { id: '1' } }, { id: 'toolu_b', input: { id: '2' } });
    // the SDK runs the handlers; here the second block's handler is reached FIRST (the matching must not depend on that order)
    const pb = h.call('lookup_item', { id: '2' }); const pa = h.call('lookup_item', { id: '1' });
    const [ra, rb] = await Promise.all([pa, pb]);
    yield text(`A=${ra.content[0].text} B=${rb.content[0].text}`);
    yield result(0.02);
  },
  async function* () { yield text('second'); yield result(0.05); },
];
const mkSdk = fakeSdk;

test('open step: the model asks for two tools in ONE message -> both calls come back with a session id; the handlers stay parked', allow(async () => {
  const seen = {}; const e = env(mkSdk(toolTurns(), seen));
  const o = await send(e, openParams());
  assert.strictEqual(o.row.state, 'completed', JSON.stringify(o.row));
  const calls = callsOf(o.parts);
  assert.deepStrictEqual(calls, [{ callId: 'toolu_a', name: 'lookup_item', args: { id: '1' } }, { callId: 'toolu_b', name: 'lookup_item', args: { id: '2' } }]);
  const sid = sessionIdOf(o.parts);
  assert.ok(sid && /^[0-9a-f]{32}$/.test(sid.id), 'A issues the id');
  assert.strictEqual(seen.queries, 1);
  assert.match(seen.pushes[0], /^\[User\]\nhi/);
  // same isolation as claudeChat; no maxTurns
  const o2 = seen.options;
  assert.deepStrictEqual(o2.tools, []); assert.deepStrictEqual(o2.allowedTools, ['mcp__linked__lookup_item']); assert.deepStrictEqual(o2.settingSources, []);
  assert.strictEqual(o2.strictMcpConfig, true); assert.deepStrictEqual(o2.plugins, []); assert.strictEqual(o2.persistSession, false);
  assert.strictEqual(o2.permissionMode, 'dontAsk'); assert.strictEqual(o2.maxTurns, undefined);
  assert.ok(fs.existsSync(o2.cwd), 'the temp folder lives while the session does');
  assert.strictEqual(e.ledger.length, 1);
}));

test('tail step with two tool results resolves BOTH parked handlers (matched by call id) and returns the final text; a user-only tail goes on', allow(async () => {
  const seen = {}; const e = env(mkSdk(toolTurns(), seen));
  const o = await send(e, openParams());
  const sid = sessionIdOf(o.parts).id;
  const t1 = await send(e, tailParams(sid, 1, [msg('tool', 'ra', 'toolu_a'), msg('tool', 'rb', 'toolu_b')]));
  assert.strictEqual(t1.row.state, 'completed', JSON.stringify(t1.row));
  assert.deepStrictEqual(t1.parts, [{ text: 'A=ra B=rb' }]);   // the handler for {id:'1'} got 'ra', the one for {id:'2'} got 'rb'
  assert.strictEqual(seen.queries, 1, 'one query for the whole conversation');
  assert.strictEqual(seen.pushes.length, 1, 'tool results are not user messages');
  const t2 = await send(e, tailParams(sid, 2, [msg('user', 'and now?')]));
  assert.deepStrictEqual(t2.parts, [{ text: 'second' }]);
  assert.deepStrictEqual(seen.pushes, [seen.pushes[0], 'and now?']);
  assert.strictEqual(seen.queries, 1);
  // a tail that does not answer exactly the open calls is refused before any row
  const before = e.rows().length;
  const bad = await send(e, tailParams(sid, 3, [msg('tool', 'x', 'toolu_zzz')]));
  assert.strictEqual(bad.r.error, 'invalid_params');
  assert.strictEqual(e.rows().length, before);
}));

test('a duplicate step (same turn and step) returns the stored result: no new message to the model, no new ledger row', allow(async () => {
  const seen = {}; const e = env(mkSdk(toolTurns(), seen));
  const op = openParams();
  const o = await send(e, op);
  const sid = sessionIdOf(o.parts).id;
  const tp = tailParams(sid, 1, [msg('tool', 'ra', 'toolu_a'), msg('tool', 'rb', 'toolu_b')]);
  const t1 = await send(e, tp);
  const pushes = seen.pushes.length; const rowsN = e.rows().length; const led = e.ledger.length;
  const again = await e.ms.modelsChat(tp, { generation: 1, rpcId: hex(), caps: ['models1', 'models2'] });
  assert.strictEqual(again.result.task.id, t1.r.result.task.id);
  const openAgain = await e.ms.modelsChat(op, { generation: 1, rpcId: hex(), caps: ['models1', 'models2'] });
  assert.strictEqual(openAgain.result.task.id, o.r.result.task.id, 'the open step too: its stored result names the same session');
  assert.strictEqual(seen.pushes.length, pushes); assert.strictEqual(e.rows().length, rowsN); assert.strictEqual(e.ledger.length, led);
  // the same step with other content is a conflict, as for any models.chat
  const other = await e.ms.modelsChat({ ...tp, messages: [msg('tool', 'DIFFERENT', 'toolu_a'), msg('tool', 'rb', 'toolu_b')] }, { generation: 1, rpcId: hex(), caps: ['models1', 'models2'] });
  assert.strictEqual(other.error, 'conflict');
}));

test('unknown id, an id of another caller, an id of another link, a non-Claude model and a link without models2 are refused', allow(async () => {
  const seen = {}; const e = env(mkSdk(simpleTurns(2), seen));
  const o = await send(e, openParams());
  const sid = sessionIdOf(o.parts).id;
  assert.strictEqual((await send(e, tailParams(hex(), 1, [msg('user', 'x')]))).r.error, 'not_found');
  assert.strictEqual((await send(e, tailParams(sid, 1, [msg('user', 'x')], { caller: 'mallory' }))).r.error, 'not_found');
  const e2 = env(mkSdk(simpleTurns(2), {}), { linkId: 'link-s2' });
  assert.strictEqual((await send(e2, tailParams(sid, 1, [msg('user', 'x')]))).r.error, 'not_found', 'session of link 1 is invisible to link 2');
  const nc = await send(e, openParams({ model: 'local/other' }));
  assert.deepStrictEqual(nc.r, { error: 'invalid_params', reason: 'sessions are only for Claude models' });
  const noCap = await e.ms.modelsChat(openParams(), { generation: 1, rpcId: hex(), caps: ['models1'] });
  assert.strictEqual(noCap.error, 'invalid_params');
  // the step order must increase
  assert.strictEqual((await send(e, tailParams(sid, 0, [msg('user', 'x')], { turn: sid }))).r.error, 'invalid_params');
  // still alive and usable after all that
  assert.strictEqual((await send(e, tailParams(sid, 1, [msg('user', 'ok?')]))).row.state, 'completed');
}));

test('validator: session shape (open xor id, no unknown keys, tail form, turn = id, no tools on a tail)', () => {
  const sid = hex();
  const base = { model: MODEL, caller: 'bob', turn: hex(), step: 0, messages: [msg('user', 'hi')], maxTokens: 10 };
  assert.strictEqual(validate.modelsChat({ ...base, session: { open: true } }), '');
  for (const bad of [{ open: false }, {}, { open: true, id: sid }, { id: 'nothex' }, { open: true, x: 1 }, 'open', null]) assert.strictEqual(validate.modelsChat({ ...base, session: bad }), 'invalid_params', JSON.stringify(bad));
  const tail = { ...base, turn: sid, step: 1, session: { id: sid }, messages: [msg('tool', 'r', 'toolu_a'), msg('tool', 'r2', 'toolu_b')] };
  assert.strictEqual(validate.modelsChat(tail), '');
  assert.strictEqual(validate.modelsChat({ ...tail, messages: [msg('user', 'u')] }), '', 'exactly one user message');
  assert.strictEqual(validate.modelsChat({ ...tail, messages: [msg('tool', 'r', 'toolu_a'), msg('user', 'u')] }), 'invalid_params', 'tool results and a user message together');
  assert.strictEqual(validate.modelsChat({ ...tail, messages: [msg('user', 'u'), msg('user', 'u2')] }), 'invalid_params');
  assert.strictEqual(validate.modelsChat({ ...tail, turn: hex() }), 'invalid_params', 'turn is the session id');
  assert.strictEqual(validate.modelsChat({ ...tail, tools: [] }), 'invalid_params');
  assert.strictEqual(validate.modelsChat({ ...tail, messages: [msg('user', 'u'), msg('tool', 'r', 'toolu_a')] }), 'invalid_params', 'user message only last');
  assert.strictEqual(validate.modelsChat({ ...tail, messages: [msg('assistant', 'a')] }), 'invalid_params');
  assert.strictEqual(validate.modelsChat({ ...base, nope: 1 }), 'invalid_params');
  assert.strictEqual(validate.modelsSessionClose({ id: sid }), '');
  for (const bad of [{}, { id: 'x' }, { id: sid, x: 1 }, null]) assert.strictEqual(validate.modelsSessionClose(bad), 'invalid_params');
});

test('models.session.close removes the session and its temp folder; the id is dead afterwards; asking again is harmless', allow(async () => {
  const seen = {}; const e = env(mkSdk(toolTurns(), seen));
  const o = await send(e, openParams());
  const sid = sessionIdOf(o.parts).id;
  const cwd = seen.options.cwd;
  assert.ok(fs.existsSync(cwd));
  assert.deepStrictEqual(e.ms.sessionClose({ id: sid }), { result: {} });
  assert.ok(!fs.existsSync(cwd), 'temp folder removed');
  assert.strictEqual(e.s.sessions[0].closed, true);
  assert.strictEqual((await send(e, tailParams(sid, 1, [msg('tool', 'ra', 'toolu_a'), msg('tool', 'rb', 'toolu_b')]))).r.error, 'not_found');
  assert.deepStrictEqual(e.ms.sessionClose({ id: sid }), { result: {} });
  assert.deepStrictEqual(e.ms.sessionClose({ id: hex() }), { result: {} });
  // the method table: needs models2, lane 1, not stored, read-class
  const entry = rpc.METHODS['x_maestro/models.session.close'];
  assert.ok(entry && entry.caps.includes('models2') && entry.lane === 1 && entry.stored === false && entry.serve === 'modelsSessionClose');
}));

test('idle for 5 minutes closes the session (and the temp folder); a running step holds the clock; a link drop keeps it 60 s', allow(async () => {
  const seen = {}; const e = env(mkSdk(simpleTurns(3), seen));
  const o = await send(e, openParams());
  const sid = sessionIdOf(o.parts).id;
  const cwd = seen.options.cwd;
  const live = (ms) => e.timers.filter((t) => t.ms === ms && !t.cancelled);
  assert.strictEqual(live(SESSION_IDLE_MS).length, 1, 'the idle clock runs after a step');
  // a step restarts the clock (the old timer is cancelled)
  await send(e, tailParams(sid, 1, [msg('user', 'again')]));
  assert.strictEqual(live(SESSION_IDLE_MS).length, 1);
  // link drop: grace timer; reconnect cancels it
  e.ms.clearSession();
  assert.strictEqual(live(SESSION_GRACE_MS).length, 1);
  e.ms.setSession(e.session);
  assert.strictEqual(live(SESSION_GRACE_MS).length, 0);
  assert.ok(fs.existsSync(cwd));
  e.ms.clearSession();
  live(SESSION_GRACE_MS)[0].fn();
  assert.ok(!fs.existsSync(cwd), 'closed when the grace ran out');
  // a fresh one for the idle path
  const o2 = await send(e, openParams());
  const sid2 = sessionIdOf(o2.parts).id; const cwd2 = seen.options.cwd;
  live(SESSION_IDLE_MS)[0].fn();
  assert.ok(!fs.existsSync(cwd2));
  assert.strictEqual((await send(e, tailParams(sid2, 1, [msg('user', 'x')]))).r.error, 'not_found');
}));

test('caps: 2 open sessions per link, 4 in total (beyond: busy); a closed one frees its place', allow(async () => {
  const sdk = fakeSdk(simpleTurns(1));
  const a = env(sdk, { linkId: 'link-a' }); const b = env(sdk, { linkId: 'link-b' }); const c = env(sdk, { linkId: 'link-c' });
  const ids = [];
  for (let i = 0; i < 2; i++) { const o = await send(a, openParams({ caller: 'c' + i })); assert.strictEqual(o.row.state, 'completed'); ids.push(sessionIdOf(o.parts).id); }
  assert.deepStrictEqual((await a.ms.modelsChat(openParams({ caller: 'c9' }), { generation: 1, rpcId: hex(), caps: ['models2'] })), { error: 'busy', reason: 'sessions' }, 'third on one link');
  for (let i = 0; i < 2; i++) assert.strictEqual((await send(b, openParams({ caller: 'd' + i }))).row.state, 'completed');
  assert.strictEqual((await c.ms.modelsChat(openParams(), { generation: 1, rpcId: hex(), caps: ['models2'] })).error, 'busy', 'fifth in total');
  a.ms.sessionClose({ id: ids[0] });
  assert.strictEqual((await send(c, openParams())).row.state, 'completed', 'a place was freed');
}));

test('stopAll (reset / pause / unshare via the link) and an unshared model close every session of the link', allow(async () => {
  const seen = {}; const e = env(mkSdk(simpleTurns(2), seen));
  const o = await send(e, openParams());
  const sid = sessionIdOf(o.parts).id; const cwd = seen.options.cwd;
  e.s.share.models = ['local/other'];   // unshared: the next step closes it
  assert.strictEqual((await send(e, tailParams(sid, 1, [msg('user', 'x')]))).r.error, 'not_found');
  assert.ok(!fs.existsSync(cwd));
  e.s.share.models = [MODEL, 'local/other'];
  const o2 = await send(e, openParams()); const cwd2 = seen.options.cwd;
  assert.ok(sessionIdOf(o2.parts));
  e.ms.stopAll('link_reset');
  assert.ok(!fs.existsSync(cwd2));
}));

test('a failed open step leaves no session; a failed later step closes it', allow(async () => {
  const seen = {};
  const turns = [async function* () { throw new Error('upstream died'); }];
  const e = env(mkSdk(turns, seen));
  const o = await send(e, openParams());
  assert.strictEqual(o.row.state, 'failed');
  assert.ok(!fs.existsSync(seen.options.cwd));
  const turns2 = [async function* () { yield text('ok'); yield result(0.01); }, async function* () { throw new Error('boom'); }];
  const e2 = env(mkSdk(turns2, seen), { linkId: 'link-s3' });
  const o2 = await send(e2, openParams());
  const sid = sessionIdOf(o2.parts).id;
  assert.strictEqual((await send(e2, tailParams(sid, 1, [msg('user', 'x')]))).row.state, 'failed');
  assert.strictEqual((await send(e2, tailParams(sid, 2, [msg('user', 'y')]))).r.error, 'not_found');
}));

test('ledger: ONE row per step; the cost of a cumulative total_cost_usd is booked as the difference (tool-call steps carry none of their own)', allow(async () => {
  const seen = {}; const e = env(mkSdk(toolTurns(), seen));
  const o = await send(e, openParams());
  const sid = sessionIdOf(o.parts).id;
  await send(e, tailParams(sid, 1, [msg('tool', 'ra', 'toolu_a'), msg('tool', 'rb', 'toolu_b')]));
  await send(e, tailParams(sid, 2, [msg('user', 'more')]));
  assert.strictEqual(e.ledger.length, 3);
  assert.ok(e.ledger.every((r) => r.link === 'link-s1' && r.agent === '_model' && r.model === MODEL));
  assert.strictEqual(e.ledger[0].costUsd, null, 'the open step ended on tool calls: no result message, no cost yet');
  assert.ok(Math.abs(e.ledger[1].costUsd - 0.02) < 1e-9, String(e.ledger[1].costUsd));   // cumulative 0.02 - 0
  assert.ok(Math.abs(e.ledger[2].costUsd - 0.03) < 1e-9, String(e.ledger[2].costUsd));   // cumulative 0.05 - 0.02
  assert.strictEqual(e.ledger[0].inputTokens, 10); assert.strictEqual(e.ledger[1].outputTokens, 3);
}));

test('cost reconciliation: the booked amounts of a session sum to the provider\'s cumulative total (estimates included) and are never negative', allow(async () => {
  // a scripted session: step 0 ends on tool calls (no total), step 1 reports the cumulative 0.05, step 2 a LOWER total (0.04: books 0, never negative)
  const steps = [
    { text: '', calls: [{ callId: 'toolu_a', name: 'lookup_item', args: {} }], usage: { inputTokens: 10, outputTokens: 5 }, costUsd: null, costTotal: null },
    { text: 'a', calls: [], usage: { inputTokens: 10, outputTokens: 3 }, costUsd: 0.05, costTotal: 0.05 },
    { text: 'b', calls: [], usage: { inputTokens: 10, outputTokens: 3 }, costUsd: 0.04, costTotal: 0.04 },
  ];
  let n = 0;
  const impl = { step: async () => steps[n++], outstanding: () => [], close() {} };
  const e = env(null, { depsOver: { claudeSession: async () => impl } });
  const o = await send(e, openParams());
  const sid = sessionIdOf(o.parts).id;
  await send(e, tailParams(sid, 1, [msg('tool', 'r', 'toolu_a')]));
  await send(e, tailParams(sid, 2, [msg('user', 'x')]));
  const booked = e.ledger.map((r) => (r.costUsd == null ? 0 : r.costUsd));
  assert.strictEqual(booked.length, 3);
  assert.ok(booked.every((c) => c >= 0), JSON.stringify(booked));
  assert.ok(Math.abs(booked[0] + booked[1] - 0.05) < 1e-9, JSON.stringify(booked));   // the booked amounts sum to the total T = 0.05
  assert.strictEqual(booked[2], 0, JSON.stringify(booked));                          // 0.04 < 0.05 booked: 0, never negative
}));

test('claudeSession alone: parked handler with a tool_use id from the SDK is matched by that id; the 10-minute cap and close end a parked handler; too many turns refused', async () => {
  const keep = setInterval(() => {}, 50);   // the park timer is unref'd (the real client keeps the loop alive): hold it open here
  try {
  // matched by id: the handler reports its id in extra, in the OPPOSITE order of the blocks and with identical args
  const seen = {};
  const turns = [async function* (_, h) {
    yield toolUse({ id: 'toolu_1', input: { id: 'same' } }, { id: 'toolu_2', input: { id: 'same' } });
    const p2 = h.call('lookup_item', { id: 'same' }, { toolUseId: 'toolu_2' }); const p1 = h.call('lookup_item', { id: 'same' }, { toolUseId: 'toolu_1' });
    const [r1, r2] = await Promise.all([p1, p2]);
    yield text(r1.content[0].text + '/' + r2.content[0].text); yield result(0.1);
  }];
  const s = await claudeSession({ model: MODEL, tools: TOOLS, sdk: fakeSdk(turns, seen), env: ENV, quietMs: 20 });
  const a = await s.step({ messages: [{ role: 'user', content: 'go' }] });
  assert.deepStrictEqual(s.outstanding(), ['toolu_1', 'toolu_2']);
  const b = await s.step({ messages: [{ role: 'tool', tool_call_id: 'toolu_1', content: 'one' }, { role: 'tool', tool_call_id: 'toolu_2', content: 'two' }] });
  assert.strictEqual(b.text, 'one/two');
  assert.strictEqual(a.calls.length, 2);
  s.close();
  // cap: a parked handler is answered with an error after parkMs
  const seen2 = {}; let parkedResult = null;
  const turns2 = [async function* (_, h) { h.call('lookup_item', {}).then((r) => { parkedResult = r; }); yield toolUse({ id: 'toolu_x', input: {} }); yield text('late'); yield result(0); }];
  const s2 = await claudeSession({ model: MODEL, tools: TOOLS, sdk: fakeSdk(turns2, seen2), env: ENV, quietMs: 10, parkMs: 30 });
  await s2.step({ messages: [{ role: 'user', content: 'go' }] });
  for (let i = 0; i < 100 && !parkedResult; i++) await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(parkedResult.isError, true);
  s2.close();
  assert.ok(!fs.existsSync(seen2.options.cwd));
  // 16 model turns per user turn
  const seen3 = {};
  const turns3 = [async function* () { for (let i = 0; i < 20; i++) yield text('t' + i); yield result(0); }];
  const s3 = await claudeSession({ model: MODEL, tools: [], sdk: fakeSdk(turns3, seen3), env: ENV });
  await assert.rejects(s3.step({ messages: [{ role: 'user', content: 'go' }] }), /too many model turns/);
  assert.strictEqual(s3.closed, true);
  } finally { clearInterval(keep); }
});


const cwdDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('maestro-link-cwd-'));
const keepAlive = async (fn) => { const keep = setInterval(() => {}, 50); try { await fn(); } finally { clearInterval(keep); } };

test('step boundary: only a COMPLETE assistant message ends a step with ALL its tool_use blocks; a 300 ms gap in stream events changes nothing', async () => keepAlive(async () => {
  const turns = [async function* () {
    yield { type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 7 } } } };
    await new Promise((r) => setTimeout(r, 300));
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } } };
    await new Promise((r) => setTimeout(r, 300));
    yield toolUse({ id: 'toolu_1', input: { id: '1' } }, { id: 'toolu_2', input: { id: '2' } });
  }];
  const s = await claudeSession({ model: MODEL, tools: TOOLS, sdk: fakeSdk(turns), env: ENV });
  const a = await s.step({ messages: [{ role: 'user', content: 'go' }] });
  assert.deepStrictEqual(a.calls.map((c) => c.callId), ['toolu_1', 'toolu_2']);
  s.close();
}));

test('parked handlers: results that arrive before the handlers park each reach their own handler (same tool, different args, no ids)', async () => keepAlive(async () => {
  const got = {};
  const turns = [async function* (_, h) {
    yield toolUse({ id: 'toolu_a', input: { id: '1' } }, { id: 'toolu_b', input: { id: '2' } });
    const pb = h.call('lookup_item', { id: '2' }); const pa = h.call('lookup_item', { id: '1' });
    const [ra, rb] = await Promise.all([pa, pb]);
    got.a = ra.content[0].text; got.b = rb.content[0].text;
    yield text('done'); yield result(0.1);
  }];
  const s = await claudeSession({ model: MODEL, tools: TOOLS, sdk: fakeSdk(turns), env: ENV });
  await s.step({ messages: [{ role: 'user', content: 'go' }] });
  const b = await s.step({ messages: [{ role: 'tool', tool_call_id: 'toolu_a', content: 'RA' }, { role: 'tool', tool_call_id: 'toolu_b', content: 'RB' }] });
  assert.strictEqual(b.text, 'done');
  assert.deepStrictEqual(got, { a: 'RA', b: 'RB' });
  s.close();
}));

test('parked handlers: two calls with the same tool and the same args and no ids cannot be told apart -> the step fails cleanly (no swap), the session closes', async () => keepAlive(async () => {
  const got = [];
  const turns = [async function* (_, h) {
    yield toolUse({ id: 'toolu_a', input: { id: '1' } }, { id: 'toolu_b', input: { id: '1' } });
    const ps = [h.call('lookup_item', { id: '1' }), h.call('lookup_item', { id: '1' })];
    for (const p of ps) p.then((r) => got.push(r.content[0].text));
    await Promise.all(ps);
    yield text('never'); yield result(0);
  }];
  const s = await claudeSession({ model: MODEL, tools: TOOLS, sdk: fakeSdk(turns), env: ENV, matchMs: 60 });
  await s.step({ messages: [{ role: 'user', content: 'go' }] });
  await assert.rejects(s.step({ messages: [{ role: 'tool', tool_call_id: 'toolu_a', content: 'RA' }, { role: 'tool', tool_call_id: 'toolu_b', content: 'RB' }] }), /could not be matched/);
  assert.strictEqual(s.closed, true);
  assert.ok(!got.includes('RA') && !got.includes('RB'), 'no result was handed to a handler: ' + JSON.stringify(got));
  assert.ok(!fs.existsSync(s.cwd));
}));

test('a name-only match is never made: a handler whose args match no open call stays parked until the step deadline', async () => keepAlive(async () => {
  const turns = [async function* (_, h) {
    yield toolUse({ id: 'toolu_a', input: { id: '1' } });
    await h.call('lookup_item', { id: 'other' });
    yield text('never'); yield result(0);
  }];
  const s = await claudeSession({ model: MODEL, tools: TOOLS, sdk: fakeSdk(turns), env: ENV, matchMs: 50 });
  await s.step({ messages: [{ role: 'user', content: 'go' }] });
  await assert.rejects(s.step({ messages: [{ role: 'tool', tool_call_id: 'toolu_a', content: 'RA' }] }), /could not be matched/);
}));

test('a tail is tool results OR one user message: both together are refused at admission (before any row)', allow(async () => {
  const e = env(mkSdk(toolTurns()));
  const o = await send(e, openParams());
  const sid = sessionIdOf(o.parts).id;
  const n = e.rows().length;
  const r = (await send(e, tailParams(sid, 1, [msg('tool', 'ra', 'toolu_a'), msg('tool', 'rb', 'toolu_b'), msg('user', 'x')]))).r;
  assert.strictEqual(r.error, 'invalid_params');
  assert.strictEqual(e.rows().length, n, 'no row');
  const r2 = (await send(e, tailParams(sid, 1, [msg('user', 'x')]))).r;
  assert.strictEqual(r2.error, 'invalid_params', 'a user message while calls are open');
  assert.strictEqual(e.rows().length, n);
}));

test('maxTokens is fixed when the session opens: a continue with another maxTokens is refused before any row; the same one is accepted', allow(async () => {
  const seen = {}; const e = env(mkSdk(toolTurns(), seen));
  const o = await send(e, openParams({ maxTokens: 100 }));
  const sid = sessionIdOf(o.parts).id;
  const n = e.rows().length;
  const r = (await send(e, tailParams(sid, 1, [msg('tool', 'ra', 'toolu_a'), msg('tool', 'rb', 'toolu_b')], { maxTokens: 200 }))).r;
  assert.deepStrictEqual(r, { error: 'invalid_params', reason: 'session_max_tokens' });
  assert.strictEqual(e.rows().length, n);
  assert.strictEqual((await send(e, tailParams(sid, 1, [msg('tool', 'ra', 'toolu_a'), msg('tool', 'rb', 'toolu_b')], { maxTokens: 100 }))).row.state, 'completed');
  assert.strictEqual(e.s.sessions[0].maxTokens, 100);
}));

test('estimate: a session step adds the last known input tokens of the session to its estimate', allow(async () => {
  const e = env(mkSdk(toolTurns()));
  const o = await send(e, openParams());
  const tail = [msg('tool', 'ra', 'toolu_a'), msg('tool', 'rb', 'toolu_b')];
  const t = await send(e, tailParams(o.parts && sessionIdOf(o.parts).id, 1, tail));
  const base = Math.ceil((Buffer.byteLength(JSON.stringify(tail)) + Buffer.byteLength(JSON.stringify([]))) / 3) + 100;
  assert.strictEqual(e.ledger[0].inputTokens, 10);
  assert.strictEqual(t.row.est_tokens, base + 10, 'the tail estimate carries the 10 input tokens the session already holds');
}));

test('claudeSession: a failure while building the query (bad schema) removes the temp folder before rethrowing', async () => {
  const before = cwdDirs();
  const sdk = fakeSdk([]); sdk.tool = () => { throw new Error('bad schema'); };
  await assert.rejects(claudeSession({ model: MODEL, tools: TOOLS, sdk, env: ENV }), /bad schema/);
  assert.deepStrictEqual(cwdDirs().sort(), before.sort());
});

test('hello: models2 is offered and negotiated', () => {
  assert.ok(hello.CAPS.includes('models2'));
  assert.ok(hello.PHASE_CAPS.includes('models2'));
});
