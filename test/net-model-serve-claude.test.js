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
const ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'tok-fake' };   // signed in by token: nothing on the real disk is looked at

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
  assert.strictEqual(o.env.CLAUDE_CONFIG_DIR, undefined, 'the app itself runs with no config folder here, so none is set');
  assert.ok(seen.cwdExisted, 'the working folder was fresh and empty while the query ran');
  assert.ok(!fs.existsSync(o.cwd), 'the working folder is gone afterwards');
  assert.deepStrictEqual(seen.servers.map((s) => s.name), ['linked']);
  assert.deepStrictEqual(seen.tools.map((t) => t.name), ['lookup_item']);
});

test('a text-only answer: text, no calls, usage and cost; deltas stream', async () => {
  const sdk = fakeSdk(() => [
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } },
    asst({ type: 'text', text: 'Hello' }), result()]);
  const deltas = [];
  const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk, env: ENV, onDelta: (t) => deltas.push(t) });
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
  const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: TOOLS, sdk, env: ENV });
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
  const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: TOOLS, sdk, env: ENV });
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

test('a tool name that does not fit an MCP name is skipped (text-only call); a failed query is an error, plainly', async () => {
  for (const name of ['x'.repeat(52), 'bad name', 'dot.name']) {
    const seen = {};
    const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [{ name, description: '', parameters: {} }], sdk: fakeSdk(() => [asst({ type: 'text', text: 'ok' }), result()], seen), env: ENV });
    assert.strictEqual(r.text, 'ok');
    assert.deepStrictEqual(seen.options.allowedTools, []);
    assert.deepStrictEqual(seen.options.mcpServers, {});
    assert.deepStrictEqual(seen.tools, []);
  }
  const seen2 = {};
  await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [{ name: 'bad name', description: '', parameters: {} }, ...TOOLS], sdk: fakeSdk(() => [result()], seen2), env: ENV });
  assert.deepStrictEqual(seen2.options.allowedTools, ['mcp__linked__lookup_item']);
  await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [{ name: 'y'.repeat(51), description: '', parameters: {} }], sdk: fakeSdk(() => [result()]), env: ENV });
  const bad = { ...fakeSdk(() => []), query: () => (async function* () { throw new Error('boom at /home/u/secret/file.js\n    at stack'); })() };
  await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk: bad, env: ENV }), (e) => !/\n/.test(e.message) && !e.message.includes('/home') && /boom/.test(e.message));
});

// ---- review fixes: sign-in, isolation, subscription-only env, maxTokens, usage on every end ----------------------

const { claudeSignedIn } = require('../lib/net/model-serve-claude');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
/** a fake sdk whose query runs fn(options, seen) (an async generator body) */
const genSdk = (fn, seen = {}) => ({ ...fakeSdk(() => []), seen, query: ({ options }) => { seen.options = options; return fn(options, seen); } });

test('sign-in: a token in the environment, no config folder of ours is made or set', async () => {
  const seen = {};
  const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('maestro-link-cfg-')).length;
  await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk: fakeSdk(() => [asst({ type: 'text', text: 'ok' }), result()], seen), env: ENV });
  assert.strictEqual(seen.options.env.CLAUDE_CONFIG_DIR, undefined);
  assert.strictEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('maestro-link-cfg-')).length, before, 'no temp config folder');
});

test('sign-in: no credential copy; the client gets the SAME config folder the app\'s own Claude agents get (lib/child-env), untouched', async () => {
  const childEnvLib = require('../lib/child-env');
  for (const mode of ['home', 'configdir']) {
    const home = tmp('ms-home-');
    const cdir = mode === 'home' ? path.join(home, '.claude') : tmp('ms-cdir-');
    fs.mkdirSync(cdir, { recursive: true });
    fs.writeFileSync(path.join(cdir, '.credentials.json'), '{"fake":true}');
    fs.writeFileSync(path.join(cdir, 'settings.json'), '{"hooks":{}}');
    fs.mkdirSync(path.join(cdir, 'skills'));
    const env = mode === 'home' ? { HOME: home } : { HOME: home, CLAUDE_CONFIG_DIR: cdir };
    assert.strictEqual(claudeSignedIn(env), true);
    const seen = {};
    const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('maestro-link-cfg-')).length;
    await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], env, sdk: genSdk(async function* (o) {
      seen.cfg = o.env.CLAUDE_CONFIG_DIR;
      yield asst({ type: 'text', text: 'ok' }); yield result();
    }) });
    // what the app's agents get from the same source environment (child-env, client 'claude')
    const agentCfg = childEnvLib.claudeClientChildEnv({ ...env }, { secrets: () => undefined }).CLAUDE_CONFIG_DIR;
    assert.strictEqual(seen.cfg, agentCfg);
    assert.strictEqual(seen.cfg, mode === 'home' ? undefined : cdir, 'set only when the app itself runs with a config folder');
    assert.strictEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('maestro-link-cfg-')).length, before, 'no temp config folder');
    assert.strictEqual(fs.readFileSync(path.join(cdir, '.credentials.json'), 'utf8'), '{"fake":true}', 'the owner\'s own file is untouched');
    assert.deepStrictEqual(fs.readdirSync(cdir).sort(), ['.credentials.json', 'settings.json', 'skills'], 'nothing added to it');
  }
});

test('sign-in: no token and no file (macOS Keychain): the client is still started; a sign-in failure of the client is the plain error', async () => {
  const home = tmp('ms-nohome-');
  const realPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });   // pin: on a Mac the answer is true by design (the Keychain)
  try {
    assert.strictEqual(claudeSignedIn({ HOME: home }), false, 'off darwin, neither a token nor a file is seen');
  // the client is started anyway (the Keychain cannot be checked before the call)
  let started = 0;
  const ok = { ...fakeSdk(() => []), query: () => { started++; return (async function* () { yield asst({ type: 'text', text: 'ok' }); yield result(); })(); } };
  const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk: ok, env: { HOME: home } });
  assert.strictEqual(started, 1, 'the client was started');
  assert.strictEqual(r.text, 'ok');
  // a sign-in failure of the client -> the plain error, with the usage/cost fields like the other errors
  const bad = { ...fakeSdk(() => []), query: () => (async function* () { throw new Error('Invalid API key · Please run /login'); })() };
  await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk: bad, env: { HOME: home } }),
    (e) => e.message === 'Claude is not signed in on this computer.' && e.usage && e.costUsd === null);
  // a result message that says so is the same error
  const bad2 = { ...fakeSdk(() => []), query: () => (async function* () { yield result({ is_error: true, result: 'not logged in (run /login)' }); })() };
  await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk: bad2, env: { HOME: home } }),
    (e) => e.message === 'Claude is not signed in on this computer.');
  // a non-sign-in error is not turned around
  await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk: { ...fakeSdk(() => []), query: () => (async function* () { throw new Error('upstream died'); })() }, env: { HOME: home } }),
    (e) => /upstream died/.test(e.message));
  } finally {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  }
});

test('claudeSignedIn returns true on darwin (the Keychain cannot be checked from here)', () => {
  const real = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    assert.strictEqual(claudeSignedIn({}), true);
    assert.strictEqual(claudeSignedIn({ HOME: tmp('ms-darwin-') }), true, 'no token, no file, darwin');
  } finally {
    Object.defineProperty(process, 'platform', { value: real, configurable: true });
  }
});

test('isolation: account connectors off, ours kept, dontAsk (anything not allow-listed is denied without a prompt)', async () => {
  const seen = {};
  await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: TOOLS, system: 's', sdk: fakeSdk(() => [asst({ type: 'text', text: 'ok' }), result()], seen), env: ENV });
  const o = seen.options;
  assert.strictEqual(o.settings.disableClaudeAiConnectors, true);
  assert.strictEqual(o.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  assert.strictEqual(o.permissionMode, 'dontAsk');
  assert.deepStrictEqual(o.tools, []);
  assert.deepStrictEqual(o.settingSources, []);
  assert.deepStrictEqual(o.plugins, []);
  assert.strictEqual(o.strictMcpConfig, true);
  assert.strictEqual(o.persistSession, false);
  assert.deepStrictEqual(Object.keys(o.mcpServers), ['linked']);
  assert.deepStrictEqual(o.allowedTools, ['mcp__linked__lookup_item']);
  assert.ok(o.cwd);
});

test('subscription only: no provider-selection or cloud credential variable reaches the client', async () => {
  const parent = { CLAUDE_CODE_OAUTH_TOKEN: 'tok', PATH: '/x', ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', ANTHROPIC_BASE_URL: 'http://x', ANTHROPIC_BEDROCK_BASE_URL: 'c',
    ANTHROPIC_VERTEX_PROJECT_ID: 'd', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', AWS_ACCESS_KEY_ID: 'e', AWS_SECRET_ACCESS_KEY: 'f', AWS_PROFILE: 'g',
    AWS_REGION: 'h', GOOGLE_APPLICATION_CREDENTIALS: '/k', CLOUD_ML_REGION: 'l' };
  const seen = {};
  await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], sdk: fakeSdk(() => [asst({ type: 'text', text: 'ok' }), result()], seen), env: parent });
  const e = seen.options.env;
  for (const k of Object.keys(parent)) if (k !== 'CLAUDE_CODE_OAUTH_TOKEN' && k !== 'PATH') assert.strictEqual(e[k], undefined, k);
  assert.strictEqual(e.CLAUDE_CODE_OAUTH_TOKEN, 'tok');
  assert.strictEqual(e.PATH, '/x');
});

test('maxTokens becomes CLAUDE_CODE_MAX_OUTPUT_TOKENS (integer 1..32768 only)', async () => {
  const run = async (maxTokens, env = ENV) => { const seen = {}; await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], maxTokens, sdk: fakeSdk(() => [result()], seen), env }); return seen.options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS; };
  assert.strictEqual(await run(777), '777');
  assert.strictEqual(await run(32768), '32768');
  assert.strictEqual(await run(0), undefined);
  assert.strictEqual(await run(40000, { ...ENV, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '999999' }), undefined);
});

test('usage is reported when the call ends by capture (message_delta), by cancel, and by error', async () => {
  const ev = (event) => ({ type: 'stream_event', event });
  const start = ev({ type: 'message_start', message: { usage: { input_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 1, output_tokens: 1 } } });
  const delta = ev({ type: 'message_delta', usage: { output_tokens: 42 } });
  // capture: the tool_use ends the call; the result never comes
  const r = await claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: TOOLS, env: ENV, sdk: genSdk(async function* () {
    yield start; yield delta; yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__linked__lookup_item', input: {} }] } };
  }) });
  assert.deepStrictEqual(r.usage, { inputTokens: 11, outputTokens: 42, cacheRead: 3, cacheWrite: 1 });
  // cancel after streamed events: the error carries what was seen, and onUsage saw it live
  const ac = new AbortController(); const live = [];
  await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], env: ENV, signal: ac.signal, onUsage: (u) => live.push(u), sdk: genSdk(async function* () {
    yield start; yield delta; ac.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  }) }), (e) => e.message === 'canceled' && e.usage.outputTokens === 42 && e.usage.inputTokens === 11 && e.costUsd === null);
  assert.strictEqual(live[live.length - 1].outputTokens, 42);
  // provider error after usage, and an error result with a cost
  await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], env: ENV, sdk: genSdk(async function* () {
    yield start; throw new Error('upstream died');
  }) }), (e) => /upstream died/.test(e.message) && e.usage.inputTokens === 11 && e.usage.outputTokens === 1);
  await assert.rejects(claudeChat({ model: 'claude-sdk/x', messages: MSGS, tools: [], env: ENV, sdk: genSdk(async function* () {
    yield start; yield result({ is_error: true, result: 'overloaded', total_cost_usd: 0.5 });
  }) }), (e) => /overloaded/.test(e.message) && e.costUsd === 0.5 && e.usage.inputTokens === 15);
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

test('a codex-cli/ id goes to codexChat (never claudeChat or the gateway); plan-billed: paid:false, ONE ledger row, cost 0', allowAll(async () => {
  const model = 'codex-cli/gpt-5.5';
  const seen = [];
  const e = serveEnv(model, { codexChat: async (a) => { seen.push(a); return { text: 'chatgpt answer', calls: [], usage: { inputTokens: 40, outputTokens: 8, cacheRead: 10, cacheWrite: 0 }, costUsd: null }; } });
  const row = await runOne(e, model);
  assert.strictEqual(row.state, 'completed');
  assert.strictEqual(seen.length, 1); assert.strictEqual(seen[0].model, model);
  assert.strictEqual(e.s.claude.length, 0); assert.strictEqual(e.s.chats.length, 0);
  assert.deepStrictEqual(JSON.parse(row.result_json).parts, [{ text: 'chatgpt answer' }]);
  assert.strictEqual(e.s.ledger.length, 1);
  assert.strictEqual(e.s.ledger[0].model, model); assert.strictEqual(e.s.ledger[0].inputTokens, 40); assert.strictEqual(e.s.ledger[0].costUsd, null);
  assert.strictEqual(e.s.reserves[0].paid, false); assert.strictEqual(e.s.reserves[0].estCost, 0);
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

// ---- review fixes: ONE ledger row and one settle per dispatched call, on every end path ---------------------------

const settleTicks = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((x) => setImmediate(x)); };
const untilTrue = async (fn) => { for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise((x) => setImmediate(x)); } throw new Error('timed out'); };
const waitAbort = (signal) => new Promise((res) => { if (signal.aborted) res(); else signal.addEventListener('abort', res, { once: true }); });

test('cancel after a streamed delta: ONE ledger row with the usage seen, ok false; the budget settles with the same numbers', allowAll(async () => {
  const model = 'claude-sdk/claude-sonnet-5-5';
  const e = serveEnv(model, {
    claudeChat: async (a) => {
      a.onUsage({ inputTokens: 20, outputTokens: 3, cacheRead: 4, cacheWrite: 0 }, null);
      a.onDelta('partial');
      await waitAbort(a.signal);
      throw Object.assign(new Error('canceled'), { usage: { inputTokens: 20, outputTokens: 3, cacheRead: 4, cacheWrite: 0 }, costUsd: null });
    },
  });
  const r = await e.ms.modelsChat(prm(model), { generation: 1, rpcId: crypto.randomBytes(16).toString('hex') });
  const id = r.result.task.id;
  await untilTrue(() => e.rows()[0] && e.rows()[0].state === 'working');
  await settleTicks(5);
  e.ms.cancel(id, 'bob');
  await untilTrue(() => e.s.ledger.length > 0);
  await settleTicks();
  assert.strictEqual(e.s.ledger.length, 1);
  assert.strictEqual(e.s.ledger[0].ok, false);
  assert.strictEqual(e.s.ledger[0].inputTokens, 20);
  assert.strictEqual(e.s.ledger[0].outputTokens, 3);
  assert.strictEqual(e.s.ledger[0].cacheRead, 4);
  assert.strictEqual(e.s.settles.length, 1);
  assert.strictEqual(e.s.settles[0].inputTokens, 20);
  assert.strictEqual(e.s.settles[0].outputTokens, 3);
}));

test('cancel before the final usage: the booked output tokens are at least the streamed-text estimate (max of observed and chars/4)', allowAll(async () => {
  const model = 'claude-sdk/claude-sonnet-5-5';
  const e = serveEnv(model, {
    claudeChat: async (a) => {
      a.onUsage({ inputTokens: 20, outputTokens: 1, cacheRead: 0, cacheWrite: 0 }, null);   // message_start: the stream first reports 1 output token
      a.onDelta('y'.repeat(2000));   // a 2,000-character delta: the estimate is 500 tokens, more than the observed 1
      await waitAbort(a.signal);
      throw Object.assign(new Error('canceled'), { usage: { inputTokens: 20, outputTokens: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: null });   // no final usage
    },
  });
  const r = await e.ms.modelsChat(prm(model), { generation: 1, rpcId: crypto.randomBytes(16).toString('hex') });
  const id = r.result.task.id;
  await untilTrue(() => e.rows()[0] && e.rows()[0].state === 'working');
  await settleTicks(5);
  e.ms.cancel(id, 'bob');
  await untilTrue(() => e.s.ledger.length > 0);
  await settleTicks();
  assert.strictEqual(e.s.ledger.length, 1);
  assert.strictEqual(e.s.ledger[0].ok, false);
  assert.strictEqual(e.s.ledger[0].inputTokens, 20);
  assert.ok(e.s.ledger[0].outputTokens >= 500, 'booked output ' + e.s.ledger[0].outputTokens + ' >= ceil(2000/4)');
  assert.strictEqual(e.s.settles.length, 1);
  assert.strictEqual(e.s.settles[0].outputTokens, e.s.ledger[0].outputTokens, 'the budget settles the same number');
}));

// the same guarantee on the GATEWAY path: usage seen in chunks is provisional; the streamed-text estimate wins when the
// stream ends (abort or throw) before completing, and a completed stream books the reported completion_tokens exactly
test('gateway: cancel before the stream completes: the booked output tokens are at least the streamed-text estimate (max of observed and chars/4)', allowAll(async () => {
  const model = 'anthropic/claude-sonnet-5-5';
  const e = serveEnv(model, {
    chat: (req) => (async function* () {
      yield { choices: [], usage: { prompt_tokens: 20, completion_tokens: 1 } };   // the first chunk already reports 1 output token
      yield { choices: [{ delta: { content: 'y'.repeat(2000) } }] };                // a 2,000-character delta: the estimate is 500 tokens
      await waitAbort(req.signal);
      throw new Error('canceled');                                                  // no final completion of the stream
    })(),
  });
  const r = await e.ms.modelsChat(prm(model), { generation: 1, rpcId: crypto.randomBytes(16).toString('hex') });
  const id = r.result.task.id;
  await untilTrue(() => e.rows()[0] && e.rows()[0].state === 'working');
  await settleTicks(5);
  e.ms.cancel(id, 'bob');
  await untilTrue(() => e.s.ledger.length > 0);
  await settleTicks();
  assert.strictEqual(e.s.ledger.length, 1);
  assert.strictEqual(e.s.ledger[0].ok, false);
  assert.strictEqual(e.s.ledger[0].inputTokens, 20);
  assert.ok(e.s.ledger[0].outputTokens >= 500, 'booked output ' + e.s.ledger[0].outputTokens + ' >= ceil(2000/4)');
  assert.strictEqual(e.s.settles.length, 1);
  assert.strictEqual(e.s.settles[0].outputTokens, e.s.ledger[0].outputTokens, 'the budget settles the same number');
}));

test('gateway: a completed stream books the reported completion_tokens exactly', allowAll(async () => {
  const model = 'anthropic/claude-sonnet-5-5';
  const e = serveEnv(model, {
    chat: () => (async function* () {
      yield { choices: [{ delta: { content: 'ok' } }] };
      yield { choices: [], usage: { prompt_tokens: 100, completion_tokens: 123 } };
    })(),
  });
  const row = await runOne(e, model);
  assert.strictEqual(row.state, 'completed');
  await settleTicks();
  assert.strictEqual(e.s.ledger.length, 1);
  assert.strictEqual(e.s.ledger[0].ok, true);
  assert.strictEqual(e.s.ledger[0].inputTokens, 100);
  assert.strictEqual(e.s.ledger[0].outputTokens, 123);
  assert.strictEqual(e.s.settles.length, 1);
  assert.strictEqual(e.s.settles[0].outputTokens, 123);
}));

test('a provider error after usage: ONE ledger row with that usage, ok false', allowAll(async () => {
  const model = 'claude-sdk/claude-sonnet-5-5';
  const e = serveEnv(model, {
    claudeChat: async (a) => { a.onUsage({ inputTokens: 30, outputTokens: 5, cacheRead: 0, cacheWrite: 0 }, null); throw Object.assign(new Error('overloaded'), { usage: { inputTokens: 30, outputTokens: 9, cacheRead: 0, cacheWrite: 0 }, costUsd: null }); },
  });
  const row = await runOne(e, model);
  assert.strictEqual(row.state, 'failed');
  await settleTicks();
  assert.strictEqual(e.s.ledger.length, 1);
  assert.deepStrictEqual([e.s.ledger[0].inputTokens, e.s.ledger[0].outputTokens, e.s.ledger[0].ok], [30, 9, false]);
  assert.strictEqual(e.s.settles.length, 1);
  assert.strictEqual(e.s.settles[0].outputTokens, 9);
}));

test('a captured tool call: the row carries the output tokens (from message_delta) and ok true', allowAll(async () => {
  const model = 'claude-sdk/claude-sonnet-5-5';
  const e = serveEnv(model, { claudeChat: async () => ({ text: '', calls: [{ callId: 'toolu_9', name: 'lookup_item', args: {} }], usage: { inputTokens: 11, outputTokens: 42, cacheRead: 3, cacheWrite: 1 }, costUsd: null }) });
  const row = await runOne(e, model);
  assert.strictEqual(row.state, 'completed');
  assert.strictEqual(e.s.ledger.length, 1);
  assert.deepStrictEqual([e.s.ledger[0].inputTokens, e.s.ledger[0].outputTokens, e.s.ledger[0].ok], [11, 42, true]);
}));

test('an unpriced API model reserves a conservative estimate, never 0', allowAll(async () => {
  const model = 'openrouter/zz-model-with-no-price-1';
  const e = serveEnv(model);   // no estimateCost stand-in: budget.estimate with its unknown-price fallback
  await runOne(e, model);
  assert.strictEqual(e.s.reserves[0].paid, true);
  assert.ok(e.s.reserves[0].estCost > 0, 'estCost ' + e.s.reserves[0].estCost);
}));

test('a cost the provider reported is kept over a local estimate (ledger and budget)', allowAll(async () => {
  const model = 'openrouter/some-model';
  const e = serveEnv(model, {
    estimateCost: () => 123,
    chat: () => (async function* () { yield { choices: [{ delta: { content: 'x' } }] }; yield { choices: [], usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.77 } }; })(),
  });
  await runOne(e, model);
  assert.strictEqual(e.s.ledger.length, 1);
  assert.strictEqual(e.s.ledger[0].costUsd, 0.77);
  assert.strictEqual(e.s.settles[0].costUsd, 0.77);
}));

test('an unpriced API model whose provider returns tokens but no cost: ledger and budget settle a conservative cost, never 0', allowAll(async () => {
  const model = 'openrouter/zz-model-with-no-price-1';
  const e = serveEnv(model, {
    chat: () => (async function* () { yield { choices: [{ delta: { content: 'x' } }] }; yield { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500 } }; })(),
  });   // the real ledger price lookup: unknown for this id
  const row = await runOne(e, model);
  assert.strictEqual(row.state, 'completed');
  await settleTicks();
  assert.strictEqual(e.s.ledger.length, 1);
  assert.ok(e.s.ledger[0].costUsd > 0, 'ledger costUsd ' + e.s.ledger[0].costUsd);
  assert.strictEqual(e.s.settles.length, 1);
  assert.ok(e.s.settles[0].costUsd > 0, 'settle costUsd ' + e.s.settles[0].costUsd);
}));

test('Claude deltas count toward the observed output: cancel after a delta, before any usage event -> output tokens booked and settled', allowAll(async () => {
  const model = 'claude-sdk/claude-sonnet-5-5';
  const e = serveEnv(model, {
    claudeChat: async (a) => {
      a.onDelta('y'.repeat(400));   // substantial text, no usage event at all
      await waitAbort(a.signal);
      throw Object.assign(new Error('canceled'), { usage: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: null });
    },
  });
  const r = await e.ms.modelsChat(prm(model), { generation: 1, rpcId: crypto.randomBytes(16).toString('hex') });
  await untilTrue(() => e.rows()[0] && e.rows()[0].state === 'working');
  await settleTicks(5);
  e.ms.cancel(r.result.task.id, 'bob');
  await untilTrue(() => e.s.ledger.length > 0);
  await settleTicks();
  assert.strictEqual(e.s.ledger.length, 1);
  assert.ok(e.s.ledger[0].outputTokens > 0, 'ledger output ' + e.s.ledger[0].outputTokens);
  assert.strictEqual(e.s.ledger[0].ok, false);
  assert.strictEqual(e.s.settles.length, 1);
  assert.ok(e.s.settles[0].outputTokens > 0, 'settle output ' + e.s.settles[0].outputTokens);
}));
