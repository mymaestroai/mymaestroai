'use strict';
// lib/net/model-serve-claude.js: one shared-model call through the Claude subscription, with the SDK stubbed (nothing is started,
// no network). And model-serve's routing by provider (claude-sdk/ -> claudeChat, API-key ids -> the gateway chat, ledger rows).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { claudeChat, renderTranscript } = require('../lib/net/model-serve-claude');
const { createModelServe } = require('../lib/net/model-serve');
const { createServe } = require('../lib/net/msg/serve');

const TOOLS = [{ name: 'lookup_item', description: 'Look an item up', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }];

/** A fake SDK: records what was registered and the query options; script(options) yields the stream messages. */
function fakeSdk(script, seen = {}) {
  seen.tools = []; seen.servers = []; seen.handlerRuns = 0;
  return {
    seen,
    tool: (name, description, shape, handler) => { const t = { name, description, shape, handler }; seen.tools.push(t); return t; },
    createSdkMcpServer: (o) => { seen.servers.push(o); return { type: 'sdk', name: o.name, tools: o.tools }; },
    query: ({ prompt, options }) => {
      seen.prompt = prompt; seen.options = options;
      seen.cwdExisted = fs.existsSync(options.cwd) && fs.readdirSync(options.cwd).length === 0;
      seen.cfgExisted = fs.existsSync(options.env.CLAUDE_CONFIG_DIR) && fs.readdirSync(options.env.CLAUDE_CONFIG_DIR).length === 0;
      return (async function* () {
        for (const m of script(options, seen)) {
          if (options.abortController.signal.aborted) { seen.abortedBefore = true; throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }
          yield m;
        }
      })();
    },
  };
}
const asst = (...content) => ({ type: 'assistant', message: { content, usage: { input_tokens: 5, output_tokens: 2 } } });
const result = (extra = {}) => ({ type: 'result', is_error: false, total_cost_usd: 0.0123, usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 }, ...extra });
const MSGS = [{ role: 'user', content: 'hi' }];

test('options: no built-in tools, one in-process server, isolated env, fresh temp folders removed afterwards', async () => {
  const seen = {};
  const sdk = fakeSdk(() => [asst({ type: 'text', text: 'ok' }), result()], seen);
  process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
  try {
    await claudeChat({ model: 'claude-sdk/claude-sonnet-5-5', messages: MSGS, tools: TOOLS, system: 'You are B.', maxTokens: 50, linkId: 'l1', sdk, env: { PATH: '/x', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' } });
  } finally { delete process.env.ANTHROPIC_API_KEY; }
  const o = seen.options;
  assert.deepStrictEqual(o.tools, []);
  assert.deepStrictEqual(o.settingSources, []);
  assert.strictEqual(o.strictMcpConfig, true);
  assert.strictEqual(o.persistSession, false);
  assert.deepStrictEqual(o.plugins, []);
  assert.deepStrictEqual(o.disallowedTools, []);
  assert.deepStrictEqual(Object.keys(o.mcpServers), ['linked']);
  assert.deepStrictEqual(o.allowedTools, ['mcp__linked__lookup_item']);
  assert.strictEqual(o.systemPrompt, 'You are B.');
  assert.strictEqual(o.model, 'claude-sonnet-5-5');
  assert.strictEqual(o.maxTurns, 2);
  assert.strictEqual(o.includePartialMessages, true);
  assert.strictEqual(o.env.ANTHROPIC_API_KEY, undefined);
  assert.strictEqual(o.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.strictEqual(o.env.CLAUDE_CODE_OAUTH_TOKEN, 'oauth');   // the subscription sign-in is kept
  assert.ok(o.env.CLAUDE_CONFIG_DIR && o.env.CLAUDE_CONFIG_DIR !== path.join(os.homedir(), '.claude'));
  assert.ok(seen.cwdExisted && seen.cfgExisted, 'both folders were fresh and empty while the query ran');
  assert.ok(!fs.existsSync(o.cwd) && !fs.existsSync(o.env.CLAUDE_CONFIG_DIR), 'both folders are gone afterwards');
  assert.deepStrictEqual(seen.servers.map((s) => s.name), ['linked']);
  assert.deepStrictEqual(seen.tools.map((t) => t.name), ['lookup_item']);
});

test('a text-only answer: text, no calls, usage and cost; deltas stream', async () => {
  const sdk = fakeSdk(() => [
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } },
    asst({ type: 'text', text: 'Hello' }), result()]);
  const deltas = [];
  const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk, env: {}, onDelta: (t) => deltas.push(t) });
  assert.strictEqual(r.text, 'Hello');
  assert.deepStrictEqual(r.calls, []);
  assert.deepStrictEqual(r.usage, { inputTokens: 15, outputTokens: 4, cacheRead: 3, cacheWrite: 2 });
  assert.strictEqual(r.costUsd, 0.0123);
  assert.deepStrictEqual(deltas, ['Hel', 'lo']);
});

test('a tool_use: the call is captured with the model\'s id, the query is aborted, nothing runs', async () => {
  const seen = {};
  let ran = 0;
  const sdk = fakeSdk(() => [asst({ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id: 'toolu_abc', name: 'mcp__linked__lookup_item', input: { id: '7' } }), result()], seen);
  const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: TOOLS, sdk, env: {} });
  assert.deepStrictEqual(r.calls, [{ callId: 'toolu_abc', name: 'lookup_item', args: { id: '7' } }]);
  assert.strictEqual(r.text, 'Let me check.');
  assert.strictEqual(seen.options.abortController.signal.aborted, true);
  // the registered handler, if the client ever reached it, runs nothing and answers an error
  const out = await seen.tools[0].handler({ id: '7' });
  assert.strictEqual(out.isError, true);
  assert.strictEqual(ran, 0);
});

test('a handler reached without a stream block records a generated call id and aborts', async () => {
  const seen = {};
  const sdk = fakeSdk((o, s) => [asst({ type: 'text', text: 'x' }), { type: 'noop', run: s }, result()], seen);
  const orig = sdk.query;
  sdk.query = (a) => { const it = orig(a); return (async function* () { yield* (async function* () { const m = await it.next(); yield m.value; await seen.tools[0].handler({ id: '9' }); const n = await it.next(); if (!n.done) yield n.value; })(); })(); };
  const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: TOOLS, sdk, env: {} });
  assert.strictEqual(r.calls.length, 1);
  assert.match(r.calls[0].callId, /^call_[0-9a-f]{16}$/);
  assert.deepStrictEqual([r.calls[0].name, r.calls[0].args], ['lookup_item', { id: '9' }]);
});

test('renderTranscript: labelled sections, tool calls and results, stable', () => {
  const t = renderTranscript([
    { role: 'user', content: 'find 7' },
    { role: 'assistant', content: 'Looking.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup_item', arguments: '{"id":"7"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'item seven' },
    { role: 'user', content: 'thanks' },
  ]);
  assert.strictEqual(t, [
    '[User]\nfind 7', '[Assistant]\nLooking.', '[Assistant called tool lookup_item with {"id":"7"}]',
    '[Tool result for lookup_item (call c1)]\nitem seven', '[User]\nthanks',
    '[Now continue as the assistant: answer the user, and call one of the available tools if you need to.]',
  ].join('\n\n'));
  assert.strictEqual(renderTranscript([{ role: 'user', content: 'a' }]), renderTranscript([{ role: 'user', content: 'a' }]));
});

test('a tool name that does not fit an MCP name is an error; so is a failed query, plainly', async () => {
  const sdk = fakeSdk(() => [result()]);
  for (const name of ['x'.repeat(52), 'bad name', 'dot.name']) {
    await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [{ name, description: '', parameters: {} }], sdk, env: {} }), /tool name not usable/);
  }
  await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [{ name: 'y'.repeat(51), description: '', parameters: {} }], sdk: fakeSdk(() => [result()]), env: {} });
  const bad = { ...fakeSdk(() => []), query: () => (async function* () { throw new Error('boom at /home/u/secret/file.js\n    at stack'); })() };
  await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk: bad, env: {} }), (e) => !/\n/.test(e.message) && !e.message.includes('/home') && /boom/.test(e.message));
});

// ---- model-serve routing --------------------------------------------------------------------------------------

const LINK = 'link-c1';
const sharesLib = require('../lib/net/shares');
function serveEnv(model, deps) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-model-serve-claude-'));
  const s = { reserves: [], settles: [], ledger: [], chats: [], claude: [], notifies: [] };
  const share = { models: [model], limits: { rpm: 30, queueMax: 3 }, modelLimits: {} };
  const shares = { getLink: (id) => ({ id, state: 'active' }), sharesOf: () => share };
  const journal = { putContext() {}, putRoute() {}, getRoute: () => null, get: () => ({ generation: 1 }), bumpRevision: () => 2 };
  const session = { phase: 'ready', notify: () => true, notifyStored: () => true };
  const d = {
    listModels: async () => [model], localInflight: () => 0, setTimer: (fn, ms) => ({ fn, ms, cancel() {} }),
    budget: { reserve: (a) => { s.reserves.push(a); return { ok: true, handle: { id: 'h' } }; }, settle: (h, u) => s.settles.push(u), release() {} },
    ledger: { record: (r) => { s.ledger.push(r); return {}; } },
    claudeChat: async (a) => { s.claude.push(a); a.onDelta('hi '); return { text: 'hi there', calls: [{ callId: 'toolu_1', name: 'lookup_item', args: { id: '1' } }], usage: { inputTokens: 20, outputTokens: 6, cacheRead: 4, cacheWrite: 0 }, costUsd: 0.05 }; },
    chat: (req) => { s.chats.push(req); return (async function* () { yield { choices: [{ delta: { content: 'api answer' } }] }; yield { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500 } }; })(); },
    ...deps,
  };
  const ms = createModelServe({ linkId: LINK, shares, journal, dataDir, bootId: 'b1', deps: d });
  ms.setSession(session);
  const rows = () => { const Database = require('better-sqlite3'); const db = new Database(path.join(dataDir, 'net', 'tasks.db'), { readonly: true }); try { return db.prepare('SELECT * FROM model_tasks').all(); } finally { db.close(); } };
  return { s, ms, rows };
}
const prm = (model) => ({ model, caller: 'bob', turn: 'b'.repeat(32), step: 0, messages: [{ role: 'user', parts: [{ text: 'hello' }] }], tools: [{ name: 'lookup_item', description: 'd', parameters: { type: 'object', properties: {} } }], maxTokens: 100 });
async function runOne(e, model) {
  const r = await e.ms.modelsChat(prm(model), { generation: 1, rpcId: crypto.randomBytes(16).toString('hex') });
  assert.ok(r.result && r.result.task, JSON.stringify(r));
  for (let i = 0; i < 300; i++) { const row = e.rows()[0]; if (row && ['completed', 'failed'].includes(row.state)) return row; await new Promise((x) => setImmediate(x)); }
  throw new Error('no end');
}
const allowAll = (fn) => async () => {
  const had = Object.prototype.hasOwnProperty.call(sharesLib, 'isShareableModel'); const old = sharesLib.isShareableModel;
  sharesLib.isShareableModel = () => true;
  try { await fn(); } finally { if (had) sharesLib.isShareableModel = old; else delete sharesLib.isShareableModel; }
};

test('a claude-sdk/ id goes to claudeChat; the answer keeps the parts shape; ONE ledger row tagged with the link', allowAll(async () => {
  const model = 'claude-sdk/claude-sonnet-5-5';
  const e = serveEnv(model);
  const row = await runOne(e, model);
  assert.strictEqual(row.state, 'completed');
  assert.strictEqual(e.s.claude.length, 1);
  assert.strictEqual(e.s.chats.length, 0);
  assert.strictEqual(e.s.claude[0].linkId, LINK);
  assert.deepStrictEqual(JSON.parse(row.result_json).parts, [{ text: 'hi there' }, { data: { calls: [{ callId: 'toolu_1', name: 'lookup_item', args: { id: '1' } }] } }]);
  assert.strictEqual(e.s.ledger.length, 1);
  assert.deepStrictEqual(e.s.ledger[0], { agent: '_model', origin: 'net', model, inputTokens: 20, outputTokens: 6, costUsd: 0.05, cacheRead: 4, cacheWrite: 0, ok: true, callerKind: 'net', callerId: LINK, link: LINK });
  assert.strictEqual(e.s.reserves[0].paid, false);   // a plan model is not money
  assert.strictEqual(e.s.reserves[0].estCost, 0);
}));

test('an API-key model id goes to the gateway chat; budget paid:true with an estimate; one ledger row with the real cost', allowAll(async () => {
  const model = 'anthropic/claude-sonnet-5-5';
  const e = serveEnv(model, { estimateCost: (m, i, o) => (i + o) / 1e6 });
  const row = await runOne(e, model);
  assert.strictEqual(row.state, 'completed');
  assert.strictEqual(e.s.chats.length, 1);
  assert.strictEqual(e.s.claude.length, 0);
  assert.strictEqual(e.s.reserves[0].paid, true);
  assert.ok(e.s.reserves[0].estCost > 0);
  assert.strictEqual(e.s.ledger.length, 1);
  assert.strictEqual(e.s.ledger[0].costUsd, 0.0015);
  assert.strictEqual(e.s.ledger[0].callerKind, 'net');
  assert.strictEqual(e.s.ledger[0].callerId, LINK);
  assert.strictEqual(e.s.settles[0].costUsd, 0.0015);
}));

test('a local model: unchanged budget (paid:false, estCost 0) and a ledger row with cost 0', allowAll(async () => {
  const model = 'local/qwen-test';
  const e = serveEnv(model);
  await runOne(e, model);
  assert.strictEqual(e.s.reserves[0].paid, false);
  assert.strictEqual(e.s.reserves[0].estCost, 0);
  assert.strictEqual(e.s.ledger.length, 1);
  assert.strictEqual(e.s.ledger[0].costUsd, 0);
  assert.strictEqual(e.s.ledger[0].callerId, LINK);
}));
