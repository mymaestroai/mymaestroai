'use strict';
// Module turns, the "hands helper" extensions: a module that opts in (agentTurns.models) names the model of a turn (a model id or
// "auto:hands"), pictures in a module tool's result reach the model, maxCostUsd ends a turn that has spent its cap (spend_cap),
// usage comes back in the reply, timeoutSec goes to 280, and the agent's Stop ends its module turns (cancelled).
// No model, no CLI and no network: the model call is a stand-in, the module's server a fake.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('module-turn-hands-iso-');
const L = (p) => require(path.join(ISO.lib, p));
// owner-less agents: kim runs on a local model, amy on an API model (priced), sam on Codex
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'sam', model: 'codex-cli/gpt-test', category: 'primary' },
  { name: 'kim', model: 'ollama/test-model', category: 'primary' },
  { name: 'amy', model: 'openai/gpt-5.6', category: 'primary' },
]));

const gateway = L('gateway-client');
const modelCalls = [];
let script = [];
const sse = (...frames) => new Response(frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join(''));
const sayU = (t, usage) => sse({ choices: [{ delta: { content: t } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }], ...(usage ? { usage } : {}) }, '[DONE]');
const say = (t) => sayU(t);
const callToolU = (id, name, args, usage) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], ...(usage ? { usage } : {}) }, '[DONE]');
gateway.chatCompletionStream = async (messages, options) => {
  modelCalls.push({ messages: JSON.parse(JSON.stringify(messages)), model: options.model });
  const next = script.shift() || say('ok');
  return typeof next === 'function' ? next(options) : next;
};
const PORT = 41000 + Math.floor(Math.random() * 18000);
process.env.PORT = String(PORT);

const modTurns = L('module-turns');
const modelPick = L('module-turn-model');
const sdkChat = L('sdk-chat');
const tw = L('temporal-workers');
const manifestLib = L('modules/manifest');

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString('base64');
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]).toString('base64');
const good = (extra = {}) => ({ agent: 'kim', system: 'You are the hands.', message: 'Do it', turn: 't-1', ...extra });
const code = async (p) => { try { await p; } catch (e) { return `${e.code}:${e.message}`; } return 'ok'; };
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };

const loopback = http.createServer((req, res) => {
  const svc = req.headers[L('auth').SERVICE_HEADER];
  let raw = '';
  req.on('data', d => { raw += d; });
  req.on('end', () => { sdkChat.handleChatStream(JSON.parse(raw), res, { service: svc === L('auth').SERVICE_TOKEN }).catch(() => { try { res.end(); } catch { /* gone */ } }); });
});
const listening = new Promise((resolve) => loopback.listen(PORT, '127.0.0.1', resolve));
after(() => { loopback.close(); loopback.closeAllConnections(); });

const tool = (handler) => [{ name: 'door__look', description: 'Look', parameters: { type: 'object', properties: {} }, handler }];

// ── manifest and parameters ──

test('manifest: agentTurns.models is a boolean (default off); a module without it keeps the old limits', () => {
  const man = (at) => ({ id: 'door', name: 'Door', category: 'Test', summary: 'A test module.', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { look: 'hub' }, agentTurns: at });
  assert.deepStrictEqual(manifestLib.validateManifest(man({ tools: ['look'], models: true }), 'door').problems, []);
  assert.deepStrictEqual(manifestLib.validateManifest(man({ tools: ['look'], models: false }), 'door').problems, []);
  assert.deepStrictEqual(manifestLib.validateManifest(man({ tools: ['look'] }), 'door').problems, []);
  assert.match(manifestLib.validateManifest(man({ tools: ['look'], models: 'yes' }), 'door').problems.join('|'), /agentTurns\.models must be true or false/);
  assert.match(manifestLib.validateManifest(man({ tools: ['look'], modles: true }), 'door').problems.join('|'), /agentTurns\.modles: unknown field/);
  assert.deepStrictEqual(modTurns.limitsOf({ tools: [] }), { tools: [], maxConcurrent: 2, perMinute: 30 }, 'no models key unless on');
  assert.strictEqual(modTurns.limitsOf({ tools: [], models: true }).models, true);
  assert.strictEqual(modTurns.limitsOf({ tools: [], models: 'true' }).models, undefined);
});

test('hub/agent_turn: model and maxCostUsd are checked; timeoutSec goes up to 280', () => {
  const v = (extra) => modTurns.validateTurnParams(good(extra), []);
  const bad = (extra) => { try { v(extra); } catch (e) { assert.strictEqual(e.code, -32602); return; } assert.fail(`accepted ${JSON.stringify(extra)}`); };
  assert.strictEqual(v({ model: 'auto:hands' }).model, 'auto:hands');
  assert.strictEqual(v({ model: 'x'.repeat(200) }).model.length, 200);
  for (const m of ['', '  ', 'x'.repeat(201), 5, null, {}]) bad({ model: m });
  assert.strictEqual(v({ maxCostUsd: 0.01 }).maxCostUsd, 0.01);
  assert.strictEqual(v({ maxCostUsd: 5 }).maxCostUsd, 5);
  for (const c of [0, 0.009, 5.01, -1, NaN, Infinity, '1', null]) bad({ maxCostUsd: c });
  assert.strictEqual(v({ timeoutSec: 280 }).timeoutSec, 280);
  bad({ timeoutSec: 281 });
  assert.strictEqual(v({}).timeoutSec, 120, 'the default stays');
  assert.ok(!('model' in v({})) && !('maxCostUsd' in v({})), 'old callers get the old shape');
});

// ── createAgentTurns: the manifest gate, what runTurn gets, the reply ──

function manager(runTurn, limits = {}) {
  const turns = modTurns.createAgentTurns({ runTurn });
  return { turns, run: (params) => turns.handle('door', params, { agentTurns: { tools: [], ...limits }, granted: () => true, toolSpecs: async () => [] }) };
}

test('hub/agent_turn: model needs agentTurns.models (model_not_allowed otherwise); the reply carries model and usage', async () => {
  let seen = null;
  const off = manager(async () => { assert.fail('must not start'); });
  assert.strictEqual(await code(off.run(good({ model: 'auto:hands' }))), '-32000:model_not_allowed');
  const on = manager(async (a) => { seen = a; return { text: 'done', model: 'ollama/other', usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.25 } }; }, { models: true });
  const r = await on.run(good({ model: 'auto:hands', maxCostUsd: 0.5, turn: 'a1' }));
  assert.deepStrictEqual(r, { text: 'done', model: 'ollama/other', usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.25 } });
  assert.strictEqual(seen.model, 'auto:hands'); assert.strictEqual(seen.maxCostUsd, 0.5);
  // a turn that reported nothing still answers usage when the module chose the model or a cap
  const none = manager(async () => ({ text: 'x', model: 'm' }), { models: true });
  assert.deepStrictEqual((await none.run(good({ model: 'a/b', turn: 'a2' }))).usage, { inputTokens: 0, outputTokens: 0, costUsd: 0 });
  // an old call is unchanged
  assert.deepStrictEqual(await none.run(good({ turn: 'a3' })), { text: 'x', model: 'm' });
  // the refusal codes of the model choice reach the module as they are; spend_cap too
  for (const c of ['local_only', 'no_local_vision', 'model_unavailable', 'model_barred', 'spend_cap', 'unsupported_route']) {
    const m = manager(async () => { throw Object.assign(new Error(c), { code: c }); }, { models: true });
    assert.strictEqual(await code(m.run(good({ model: 'a/b', turn: 'a4' }))), `-32000:${c}`);
  }
});

// ── which model: the pure choice ──

const catalogue = {
  'claude-sdk/claude-haiku-4-5': { kind: 'subscription', note: 'fast and cheap; full Claude Code harness', price: [1, 5], vision: true },
  'claude-sdk/claude-haiku-4-4': { kind: 'subscription', note: 'fast and cheap; full Claude Code harness', price: [1, 5], vision: true },
  'claude-sdk/claude-opus-5-5': { kind: 'subscription', note: 'deepest reasoning', price: [4, 20], vision: true },
  'codex-cli/gpt-test': { kind: 'subscription', note: 'Codex', price: null, vision: true },
  'google/gemini-flash': { kind: 'api', note: 'Gemini Flash: fast, cheap, long context', price: [0.3, 2.5], vision: true },
  'openai/gpt-mini': { kind: 'api', note: 'OpenAI small model: fast and cheap', price: [0.4, 1.6], vision: true },
  'perplexity/sonar': { kind: 'api', note: 'live web research', price: [1, 1], vision: false },
  'local/seer': { kind: 'local', note: 'LOCAL model', price: [0, 0], vision: true },
  'local/blind': { kind: 'local', note: 'LOCAL model', price: [0, 0], vision: false },
  'ollama/test-model': { kind: 'local', note: 'LOCAL model', price: [0, 0], vision: false },
  'linked/a/b': { kind: 'linked', note: 'another computer', price: null, vision: true },
};
const deps = {
  isCodex: (id) => /^codex/.test(id), isLocal: (id) => catalogue[id] && catalogue[id].kind === 'local', isLinked: (id) => /^linked\//.test(id),
  isVision: (id) => !!(catalogue[id] && catalogue[id].vision), kindOf: (id) => (catalogue[id] || {}).kind, noteOf: (id) => (catalogue[id] || {}).note,
  priceOf: (id) => (catalogue[id] || {}).price || null, resolve: (want, avail) => (avail.includes(want) ? { model: want } : { error: 'no' }),
};
const pick = (o) => { try { return modelPick.resolveTurnModel({ available: Object.keys(catalogue), ownModel: 'openai/gpt-5.6', deps, ...o }).model; } catch (e) { return e.code; } };

test('model choice: auto:hands picks the fastest picture-capable subscription model, else API, from the catalogue notes', () => {
  assert.strictEqual(pick({ requested: 'auto:hands' }), 'claude-sdk/claude-haiku-4-5', 'a subscription model flagged fast, the newest');
  const noSub = Object.keys(catalogue).filter(id => !id.startsWith('claude-sdk/'));
  assert.strictEqual(pick({ requested: 'auto:hands', available: noSub }), 'openai/gpt-mini', 'no subscription route: the cheapest fast API model that sees pictures (ledger price)');
  assert.strictEqual(pick({ requested: 'auto:hands', available: ['perplexity/sonar', 'openai/gpt-5.6'] }), 'model_unavailable', 'nothing fast that sees pictures, own model has no vision data');
  assert.strictEqual(pick({ requested: 'auto:hands', available: ['claude-sdk/claude-opus-5-5'], ownModel: 'claude-sdk/claude-opus-5-5' }), 'claude-sdk/claude-opus-5-5', 'nothing fast: the agent\'s own model when it sees pictures');
  // a member's agent: only what members may use
  assert.strictEqual(pick({ requested: 'auto:hands', memberAllowed: ['google/gemini-flash'] }), 'google/gemini-flash');
  assert.strictEqual(pick({ requested: 'auto:hands', memberAllowed: [] }), 'model_unavailable');
  // never Codex, never a model on another computer for a cloud pick
  assert.ok(!/codex|linked/.test(pick({ requested: 'auto:hands', available: ['codex-cli/gpt-test', 'linked/a/b', 'google/gemini-flash'] })));
});

test('model choice: a local-only agent gets a local picture-capable model or no_local_vision; others are refused local_only', () => {
  assert.strictEqual(pick({ requested: 'auto:hands', ownModel: 'ollama/test-model' }), 'local/seer');
  assert.strictEqual(pick({ requested: 'auto:hands', kept: true }), 'local/seer', 'kept on the box: local too, whatever its own model');
  assert.strictEqual(pick({ requested: 'auto:hands', kept: true, available: ['local/blind', 'ollama/test-model', 'claude-sdk/claude-haiku-4-5'] }), 'no_local_vision');
  assert.strictEqual(pick({ requested: 'claude-sdk/claude-haiku-4-5', kept: true }), 'local_only');
  assert.strictEqual(pick({ requested: 'google/gemini-flash', ownModel: 'ollama/test-model' }), 'local_only');
  assert.strictEqual(pick({ requested: 'linked/a/b', kept: true, barredLinked: true }), 'local_only');
  assert.strictEqual(pick({ requested: 'local/blind', kept: true }), 'local/blind', 'a named local model is allowed (the module chose it)');
});

test('model choice: explicit ids - codex, unknown, linked and member limits are refused', () => {
  assert.strictEqual(pick({ requested: 'google/gemini-flash' }), 'google/gemini-flash');
  assert.strictEqual(pick({ requested: 'codex-cli/gpt-test' }), 'unsupported_route');
  assert.strictEqual(pick({ requested: 'codex/gpt-5' }), 'unsupported_route');
  assert.strictEqual(pick({ requested: 'nobody/nothing' }), 'model_unavailable');
  assert.strictEqual(pick({ requested: 'linked/a/b', barredLinked: true }), 'model_barred');
  assert.strictEqual(pick({ requested: 'linked/a/b' }), 'linked/a/b');
  assert.strictEqual(pick({ requested: 'google/gemini-flash', memberAllowed: ['openai/gpt-mini'] }), 'model_barred');
  assert.strictEqual(pick({ requested: 'openai/gpt-mini', memberAllowed: ['openai/gpt-mini'] }), 'openai/gpt-mini');
  assert.strictEqual(pick({ requested: '' }), 'model_unavailable');
});

// ── cost ──

test('cost: a subscription or local call is 0; an API call is tokens x price (cache rates), a reported cost stands, an unknown price is the worst case', () => {
  const c = modTurns.callCostUsd;
  assert.strictEqual(c('claude-sdk/claude-haiku-4-5', { inputTokens: 1e6, outputTokens: 1e6 }), 0);
  assert.strictEqual(c('ollama/test-model', { inputTokens: 1e6, outputTokens: 1e6 }), 0);
  assert.strictEqual(c('local/x', { inputTokens: 1e6, outputTokens: 1e6 }), 0);
  assert.ok(Math.abs(c('openai/gpt-5.6', { inputTokens: 1e6, outputTokens: 1e5 }) - (2.5 + 1)) < 1e-9);
  assert.ok(Math.abs(c('openai/gpt-5.6', { inputTokens: 1e6, outputTokens: 0, cacheRead: 1e6 }) - 0.25) < 1e-9, 'a fully cached prompt is read at 10%');
  assert.ok(Math.abs(c('openai/gpt-5.6', { inputTokens: 1e6, outputTokens: 1e6, priceFactor: 2 }) - 25) < 1e-9, 'the reported tier scales the price');
  assert.strictEqual(c('openrouter/some/model', { inputTokens: 5, outputTokens: 5, costUsd: 0.07 }), 0.07);
  assert.ok(c('google/never-priced', { inputTokens: 1e6, outputTokens: 0 }) >= 4, 'unknown price: the dearest rate, never lower than it could be');
  // a key-funded call of a subscription model id reports a real charge: it counts; with no charge reported it is still free
  assert.strictEqual(c('claude-sdk/claude-haiku-4-5', { inputTokens: 1e6, outputTokens: 1e6, costUsd: 0.2 }), 0.2);
  assert.strictEqual(c('claude-sdk/claude-haiku-4-5', { inputTokens: 10, outputTokens: 10, costUsd: null }), 0);
});

test('spend cap before the call: a call whose worst cost passes the remaining budget is never sent; its output allowance is lowered to fit', async () => {
  await listening;
  const turns = modTurns.createAgentTurns({ runTurn: sdkChat.runModuleTurn });
  const run = (params) => turns.handle('door', params, { agentTurns: { tools: [], models: true }, granted: () => true, toolSpecs: async () => tool(async () => 'x') });
  // the ceiling arithmetic: gpt-5.6 is 2.5 in / 10 out per million
  const ce = modTurns.callCeiling('openai/gpt-5.6', { bytes: 3500, images: 1, imageSizes: [{ width: 800, height: 450 }], maxTokens: 32000 }, 0.05);
  assert.strictEqual(ce.inputTokens, 3500 + 3000, 'a byte is a token at most; an image is 3000');
  assert.ok(ce.estimateUsd > 0.3 && ce.maxTokens > 0 && ce.maxTokens < 32000);
  assert.ok(ce.inputTokens * 2.5 / 1e6 + ce.maxTokens * 10 / 1e6 <= 0.05 + 1e-9, 'the lowered output stays within the budget');
  assert.strictEqual(modTurns.callCeiling('openai/gpt-5.6', { bytes: 10, maxTokens: 32000 }, 0.001).maxTokens, 0, 'below the 256-token floor: no call');
  assert.strictEqual(modTurns.callCeiling('ollama/test-model', { bytes: 1e9, maxTokens: 32000 }, 0).maxTokens, 32000, 'a local model is free');
  // an upper bound: a CJK-heavy tool result (about one token per character, three bytes each) is never under its own byte length
  const cjk = JSON.stringify([{ role: 'tool', content: '漢字'.repeat(2000) }]);
  const cj = modTurns.callCeiling('openai/gpt-5.6', { bytes: Buffer.byteLength(cjk), maxTokens: 1000 }, 1);
  assert.ok(cj.inputTokens >= Buffer.byteLength(cjk) && cj.inputTokens >= 12000, `CJK ceiling ${cj.inputTokens} >= ${Buffer.byteLength(cjk)}`);
  assert.strictEqual(modTurns.callCeiling('openai/gpt-5.6', { chars: 1000, maxTokens: 10 }, 1).inputTokens, 3000, 'chars only: three bytes each');
  assert.ok(modTurns.callCeiling('google/never-priced', { bytes: 1e6, maxTokens: 10 }, 100).estimateUsd >= 4, 'an unknown price is the ledger\'s worst');
  // too small a budget: the stand-in gateway sees no request
  modelCalls.length = 0;
  script = [say('never sent')];
  assert.strictEqual(await code(run(good({ agent: 'amy', maxCostUsd: 0.01, system: 'x'.repeat(16000), message: 'y'.repeat(8000), turn: 'pre1' }))), '-32000:spend_cap');
  assert.strictEqual(modelCalls.length, 0, 'the call was not sent');
  // the guard counts the whole request: a CJK-heavy tool result (3 bytes a character) is seen by the second call's ceiling
  modelCalls.length = 0;
  script = [callToolU('c1', 'door__look', {}), say('never sent')];
  const cjkTurn = turns.handle('door', good({ agent: 'amy', maxCostUsd: 0.0125, turn: 'pre-cjk' }), { agentTurns: { tools: [], models: true }, granted: () => true, toolSpecs: async () => [{ name: 'door__look', description: 'Look', parameters: { type: 'object', properties: {} }, handler: async () => '漢'.repeat(1500) }] });
  assert.strictEqual(await code(cjkTurn), '-32000:spend_cap');
  assert.strictEqual(modelCalls.length, 1, 'the first call went out; the second (with 4500 bytes of CJK in it) was not');
  // the tool schemas are in the body: a long tool description alone passes the cap (old estimate: about 1700 tokens, sent)
  modelCalls.length = 0;
  script = [say('never sent')];
  const big = [{ name: 'door__look', description: 'd'.repeat(6000), parameters: { type: 'object', properties: {} }, handler: async () => 'x' }];
  const withBig = turns.handle('door', good({ agent: 'amy', maxCostUsd: 0.01, turn: 'pre-schema' }), { agentTurns: { tools: [], models: true }, granted: () => true, toolSpecs: async () => big });
  assert.strictEqual(await code(withBig), '-32000:spend_cap');
  assert.strictEqual(modelCalls.length, 0, 'the schemas were counted: nothing was sent');
  // a budget that fits only part of the output: the call goes out with a lowered max_tokens
  let sent = 0;
  script = [(o) => { sent = o.max_tokens; return say('fits'); }];
  const r = await run(good({ agent: 'amy', maxCostUsd: 0.05, turn: 'pre2' }));
  assert.strictEqual(r.text, 'fits');
  assert.ok(sent >= 256 && sent <= 5000, `max_tokens lowered to fit 0.05 USD (sent ${sent})`);
  // a local model with a cap is never held back
  sent = 0; script = [(o) => { sent = o.max_tokens; return say('local'); }];
  await run(good({ agent: 'kim', maxCostUsd: 0.01, turn: 'pre3' }));
  assert.ok(sent > 5000, 'a free model keeps its allowance');
});

// a picture with a real header of the given size (the rest is filler): what the cap's image rule reads
const be32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const be16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const sizedPng = (w, h) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), be32(13), Buffer.from('IHDR'), be32(w), be32(h), Buffer.from([8, 2, 0, 0, 0]), Buffer.alloc(32)]).toString('base64');
const sizedJpg = (w, h) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xc0]), be16(17), Buffer.from([8]), be16(h), be16(w), Buffer.from([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]), Buffer.alloc(32)]).toString('base64');

test('spend cap and pictures: a paid capped call is admitted only when every picture is at most 1600 px a side and its header says so; a free route is unaffected', async () => {
  await listening;
  const turns = modTurns.createAgentTurns({ runTurn: sdkChat.runModuleTurn });
  const withPics = (images) => async () => tool(async () => ({ text: 'shot', images }));
  const run = (params, images) => turns.handle('door', params, { agentTurns: { tools: [], models: true }, granted: () => true, toolSpecs: withPics(images) });
  const small = [{ mime: 'image/jpeg', base64: sizedJpg(800, 450) }];
  // the arithmetic: 3000 an image once the size is known and within the limit
  const two = [{ width: 800, height: 450 }, { width: 1600, height: 1600 }];
  assert.strictEqual(modTurns.callCeiling('openai/gpt-5.6', { bytes: 100, images: 2, imageSizes: two, maxTokens: 100 }, 1).inputTokens, 100 + 6000);
  for (const [sizes, why] of [[undefined, /no known size/], [[], /no known size/], [[null], /could not be read/], [[{ width: 1601, height: 10 }], /1601x10/], [[{ width: 10, height: 2000 }], /10x2000/], [[{ width: 800, height: 450 }, null], /no known size|could not be read/]]) {
    const c = modTurns.callCeiling('openai/gpt-5.6', { bytes: 100, images: sizes && sizes.length === 2 ? 2 : 1, imageSizes: sizes, maxTokens: 100 }, 1);
    assert.strictEqual(c.maxTokens, 0, JSON.stringify(sizes)); assert.match(c.reason, why);
  }
  assert.strictEqual(modTurns.callCeiling('ollama/test-model', { bytes: 100, images: 3, maxTokens: 100 }, 0).maxTokens, 100, 'a free route needs no size');
  // an 800x450 jpeg: the second call is sent
  modelCalls.length = 0;
  script = [callToolU('c1', 'door__look', {}), say('saw it')];
  const ok = await run(good({ agent: 'amy', maxCostUsd: 1, turn: 'img-ok' }), small);
  assert.strictEqual(ok.text, 'saw it');
  assert.strictEqual(modelCalls.length, 2, 'both calls went out');
  assert.ok(JSON.stringify(modelCalls[1].messages).includes('image_url'), 'the picture was in the second call');
  // a 2000x1000 png: the call that carries it is not sent, the turn ends spend_cap
  modelCalls.length = 0;
  script = [callToolU('c1', 'door__look', {}), say('never sent')];
  let err = null;
  try { await run(good({ agent: 'amy', maxCostUsd: 1, turn: 'img-big' }), [{ mime: 'image/png', base64: sizedPng(2000, 1000) }]); } catch (e) { err = e; }
  assert.strictEqual(`${err && err.code}:${err && err.message}`, '-32000:spend_cap');
  assert.match(String(err && err.data && err.data.reason), /2000x1000/, 'the error says why');
  assert.strictEqual(modelCalls.length, 1, 'only the first call (no picture yet) was sent');
  // a picture whose header cannot be read (the fake png / jpeg of the tests above)
  for (const [mime, b64] of [['image/png', png], ['image/jpeg', jpg]]) {
    modelCalls.length = 0;
    script = [callToolU('c1', 'door__look', {}), say('never sent')];
    err = null;
    try { await run(good({ agent: 'amy', maxCostUsd: 1, turn: `img-bad-${mime.slice(6)}` }), [{ mime, base64: b64 }]); } catch (e) { err = e; }
    assert.strictEqual(`${err && err.code}:${err && err.message}`, '-32000:spend_cap', mime);
    assert.match(String(err && err.data && err.data.reason), /could not be read/);
    assert.strictEqual(modelCalls.length, 1, `${mime}: the call with the picture was not sent`);
  }
  // a free route (local model) with the same pictures, capped: unaffected
  for (const imgs of [[{ mime: 'image/png', base64: sizedPng(2000, 1000) }], [{ mime: 'image/png', base64: png }]]) {
    modelCalls.length = 0;
    script = [callToolU('c1', 'door__look', {}), say('local saw it')];
    const r = await run(good({ agent: 'kim', maxCostUsd: 0.01, turn: `img-free-${imgs[0].base64.length}` }), imgs);
    assert.strictEqual(r.text, 'local saw it');
    assert.strictEqual(modelCalls.length, 2);
  }
});

test('spend cap on the claude-sdk route: a key-funded capped turn passes the SDK budget (what is left); a subscription run or an uncapped turn passes none', () => {
  const v = { moduleTurn: { remainingUsd: () => 0.37 } };
  assert.deepStrictEqual(sdkChat.moduleBudgetOption(v, true), { maxBudgetUsd: 0.37 });
  assert.deepStrictEqual(sdkChat.moduleBudgetOption(v, false), {});
  assert.deepStrictEqual(sdkChat.moduleBudgetOption({ moduleTurn: {} }, true), {});
  assert.ok(sdkChat.moduleBudgetOption({ moduleTurn: { remainingUsd: () => 0 } }, true).maxBudgetUsd > 0, 'a spent budget still stops the run');
});

// ── pictures in a module tool's result ──

test('pictures: a png or jpeg from the module\'s tool reaches the model (gateway route); a bad or oversized one is dropped with a note', async () => {
  await listening;
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1.6 * 1024 * 1024)]).toString('base64');
  modelCalls.length = 0;
  script = [callToolU('c1', 'door__look', {}), say('saw it')];
  const out = await sdkChat.runModuleTurn({ moduleId: 'door', agent: 'kim', system: 's', message: 'look', signal: new AbortController().signal,
    tools: tool(async () => ({ text: 'screen 1', images: [{ mime: 'image/png', base64: png }, { mime: 'image/jpeg', base64: jpg }, { mime: 'image/png', base64: jpg }, { mime: 'image/jpeg', base64: big }, { mime: 'image/gif', base64: png }] })) });
  assert.strictEqual(out.text, 'saw it');
  const second = modelCalls[1].messages;
  const tr = second.find(m => m.role === 'tool');
  assert.match(String(tr.content), /screen 1/);
  assert.strictEqual((String(tr.content).match(/a picture was not shown/g) || []).length, 3, 'a mismatching type, an oversized one and a gif are dropped, said in the text');
  const withImages = second.filter(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'));
  assert.strictEqual(withImages.length, 1);
  const urls = withImages[0].content.filter(p => p.type === 'image_url').map(p => p.image_url.url);
  assert.deepStrictEqual(urls, [`data:image/png;base64,${png}`, `data:image/jpeg;base64,${jpg}`]);
  // text only: as before (no picture message)
  modelCalls.length = 0;
  script = [callToolU('c1', 'door__look', {}), say('fine')];
  await sdkChat.runModuleTurn({ moduleId: 'door', agent: 'kim', system: 's', message: 'look', signal: new AbortController().signal, tools: tool(async () => 'just text') });
  assert.ok(!JSON.stringify(modelCalls[1].messages).includes('image_url'));
});

test('pictures: the Claude-client route gets the tool\'s result as text plus image content parts', async () => {
  const v = tw.createVirtual({ parent: 'kim', model: 'ollama/test-model', toolScope: 'none', kind: 'module-turn',
    moduleTurn: { moduleId: 'door', system: 's', history: [], tools: tool(async () => ({ text: 'shot', images: [{ mime: 'image/png', base64: png }, { mime: 'image/png', base64: jpg }] })) } });
  try {
    const made = [];
    const sdk = { tool: (n, d, shape, fn) => ({ name: n, fn }), createSdkMcpServer: (o) => { made.push(o); return o; } };
    await sdkChat.__moduleTurn.buildHubMcpServer(v.id, { writableEnded: false, write() {}, on() {} }, sdk, {});
    const r = await made[0].tools[0].fn({});
    assert.deepStrictEqual(r.content[0], { type: 'text', text: 'shot\n[a picture was not shown: only a jpeg or png of at most 1.5 MB is]' });
    assert.deepStrictEqual(r.content.slice(1), [{ type: 'image', data: png, mimeType: 'image/png' }]);
    const plain = tw.createVirtual({ parent: 'kim', model: 'ollama/test-model', toolScope: 'none', kind: 'module-turn', moduleTurn: { moduleId: 'door', system: 's', history: [], tools: tool(async () => 'only text') } });
    const made2 = [];
    await sdkChat.__moduleTurn.buildHubMcpServer(plain.id, { writableEnded: false, write() {}, on() {} }, { tool: (n, d, s, fn) => ({ name: n, fn }), createSdkMcpServer: (o) => { made2.push(o); return o; } }, {});
    assert.deepStrictEqual((await made2[0].tools[0].fn({})).content, [{ type: 'text', text: 'only text' }]);
    tw.releaseVirtual(plain.id);
  } finally { tw.releaseVirtual(v.id); }
});

test('pictures: the connector hands a module tool\'s result to the turn as text, or { text, images } when it carries a picture; models:true is kept and gates the request', async () => {
  const { createConnectors } = L('connectors');
  const os = require('os');
  const { EventEmitter } = require('events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-hands-conn-'));
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const realPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), u32(13), Buffer.from('IHDR'), u32(2), u32(3), Buffer.alloc(9)]).toString('base64');
  let reply = { content: [{ type: 'text', text: 'plain' }] };
  const all = []; const runs = [];
  class FakeClient extends EventEmitter {
    constructor() { super(); this.errors = []; this.responses = []; all.push(this); }
    async connect() {} async disconnect() {}
    async listTools() { return [{ name: 'look', description: 'Look', inputSchema: { type: 'object', properties: {} } }]; }
    async callTool() { return reply; }
    respond(id, result) { this.responses.push({ id, result }); } respondError(id, c, message) { this.errors.push({ id, code: c, message }); } notify() {}
  }
  const cx = createConnectors({ file: path.join(dir, 'connectors.json'), keyFile: path.join(dir, '.auth-key'), McpClient: FakeClient, log: () => {}, unlockTtlMs: 0,
    baseEnv: { PATH: process.env.PATH }, leadNames: () => ['owner'], runModuleTurn: async (a) => { runs.push(a); return { text: 'ok', model: 'm' }; }, getVoice: () => { throw new Error('none'); }, getSetting: () => ({}) });
  const ask = async (cl, params, id) => { cl.emit('request', { id, method: 'hub/agent_turn', params }); await tick(); await tick(); return cl.errors.find(e => e.id === id) || cl.responses.find(x => x.id === id); };
  try {
    cx.upsert({ id: 'door', label: 'Door', kind: 'mcp', command: process.execPath, args: ['x'], module: 'door', enabled: true, tools: { look: { cls: 'hub' } }, agents: ['kim'], agentTurns: { tools: ['look'], models: true } }, { byModule: true });
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'connectors.json'), 'utf8')).connectors.find(c => c.id === 'door').agentTurns.models, true, 'the manifest flag is kept on the connector');
    await cx.request('door', 'ping', {}).catch(() => {});
    const cl = all[all.length - 1];
    const out = await ask(cl, good({ tools: ['look'], model: 'auto:hands', maxCostUsd: 0.4, turn: 'w1' }), 1);
    assert.deepStrictEqual(out.result, { text: 'ok', model: 'm', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } });
    assert.strictEqual(runs[0].model, 'auto:hands'); assert.strictEqual(runs[0].maxCostUsd, 0.4);
    assert.strictEqual(await runs[0].tools[0].handler({}), 'plain', 'text only: a plain string as before');
    reply = { content: [{ type: 'text', text: 'with picture' }, { type: 'image', mimeType: 'image/png', data: realPng }] };
    const rich = await runs[0].tools[0].handler({});
    assert.match(rich.text, /^with picture\n\[image: 2x3 png/);
    assert.deepStrictEqual(rich.images.map(i => [i.mime, i.base64]), [['image/png', realPng]]);
    // every other caller keeps the text-only result (a note stands in for the picture)
    const asText = await cx.callTool('door', 'look', {});
    assert.strictEqual(typeof asText, 'string'); assert.ok(!asText.includes(realPng));
    // a module whose manifest does not say models: true cannot name one
    cx.upsert({ id: 'door', label: 'Door', kind: 'mcp', command: process.execPath, args: ['x'], module: 'door', enabled: true, tools: { look: { cls: 'hub' } }, agents: ['kim'], agentTurns: { tools: ['look'] } }, { byModule: true });
    await cx.request('door', 'ping', {}).catch(() => {});
    const cl2 = all[all.length - 1];
    const refused = await ask(cl2, good({ tools: ['look'], model: 'auto:hands', turn: 'w2' }), 7);
    assert.strictEqual(refused.message, 'model_not_allowed');
  } finally { cx.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── spend cap and usage ──

test('spend cap: a turn that reaches maxCostUsd ends with spend_cap and makes no further model call; usage is reported; a subscription or local model costs 0', async () => {
  await listening;
  // amy runs on an API model: 1,000,000 prompt tokens at the table price are 2.50 USD, over a 0.50 cap
  modelCalls.length = 0;
  script = [callToolU('c1', 'door__look', {}, { prompt_tokens: 1000000, completion_tokens: 100 }), say('never reached')];
  let ran = 0;
  const turns = modTurns.createAgentTurns({ runTurn: sdkChat.runModuleTurn });
  const run = (params) => turns.handle('door', params, { agentTurns: { tools: [], models: true }, granted: () => true, toolSpecs: async () => tool(async () => { ran++; return 'x'; }) });
  assert.strictEqual(await code(run(good({ agent: 'amy', maxCostUsd: 0.5, turn: 'cap1' }))), '-32000:spend_cap');
  assert.strictEqual(modelCalls.length, 1, 'the turn stopped after the call that reached the cap');
  assert.strictEqual(ran, 0, 'its tools no longer ran');
  assert.strictEqual(tw.listVirtual({ includeModuleTurns: true }).filter(v => v.kind === 'module-turn').length, 0);
  // under the cap: the reply carries the usage and its cost
  modelCalls.length = 0;
  script = [sayU('fine', { prompt_tokens: 1000, completion_tokens: 100 })];
  const r = await run(good({ agent: 'amy', maxCostUsd: 0.5, turn: 'cap2' }));
  assert.strictEqual(r.text, 'fine'); assert.strictEqual(r.model, 'openai/gpt-5.6');
  assert.deepStrictEqual([r.usage.inputTokens, r.usage.outputTokens], [1000, 100]);
  assert.ok(Math.abs(r.usage.costUsd - 0.0035) < 1e-9, String(r.usage.costUsd));
  // two calls add up: the second one crosses the cap
  script = [callToolU('c1', 'door__look', {}, { prompt_tokens: 100000, completion_tokens: 100 }), sayU('late', { prompt_tokens: 200000, completion_tokens: 100 })];
  assert.strictEqual(await code(run(good({ agent: 'amy', maxCostUsd: 0.6, turn: 'cap3' }))), '-32000:spend_cap', '0.25 + 0.50 is over 0.60');
  // a local model: tokens counted, cost 0, never capped
  script = [sayU('local', { prompt_tokens: 5000000, completion_tokens: 100 })];
  const l = await run(good({ agent: 'kim', maxCostUsd: 0.01, turn: 'cap4' }));
  assert.deepStrictEqual(l.usage, { inputTokens: 5000000, outputTokens: 100, costUsd: 0 });
});

// ── the model the turn runs on ──

test('model: a turn runs on the model the module named; the agent\'s own model rules who may choose what', async () => {
  await listening;
  const agents = L('agents');
  agents.getAvailableModels = async () => ['ollama/test-model', 'ollama/other-model', 'openai/gpt-5.6', 'claude-sdk/claude-haiku-4-5', 'codex-cli/gpt-test'];
  const turns = modTurns.createAgentTurns({ runTurn: sdkChat.runModuleTurn });
  const run = (params) => turns.handle('door', params, { agentTurns: { tools: [], models: true }, granted: () => true, toolSpecs: async () => [] });
  modelCalls.length = 0; script = [say('hi')];
  const r = await run(good({ agent: 'kim', model: 'ollama/other-model', turn: 'm1' }));
  assert.strictEqual(r.model, 'ollama/other-model'); assert.strictEqual(modelCalls[0].model, 'ollama/other-model');
  // a local agent may not go to a cloud model
  assert.strictEqual(await code(run(good({ agent: 'kim', model: 'openai/gpt-5.6', turn: 'm2' }))), '-32000:local_only');
  assert.strictEqual(await code(run(good({ agent: 'kim', model: 'claude-sdk/claude-haiku-4-5', turn: 'm3' }))), '-32000:local_only');
  // and gets no_local_vision from auto:hands when no local model is known to see pictures
  assert.strictEqual(await code(run(good({ agent: 'kim', model: 'auto:hands', turn: 'm4' }))), '-32000:no_local_vision');
  // codex and unknown names are refused for everyone
  assert.strictEqual(await code(run(good({ agent: 'amy', model: 'codex-cli/gpt-test', turn: 'm5' }))), '-32000:unsupported_route');
  assert.strictEqual(await code(run(good({ agent: 'amy', model: 'nobody/none', turn: 'm6' }))), '-32000:model_unavailable');
  assert.strictEqual(modelCalls.length, 1, 'no refused turn reached a model');
  // an agent on Codex with no model named is still refused as before; naming another model lets it run
  assert.strictEqual(await code(run(good({ agent: 'sam', turn: 'm7' }))), '-32000:unsupported_route');
  script = [say('hi again')];
  const ok = await run(good({ agent: 'amy', model: 'openai/gpt-5.6', turn: 'm8' }));
  assert.strictEqual(ok.model, 'openai/gpt-5.6');
  // auto:hands for a cloud agent, through the real catalogue wiring: a fast, picture-capable API model (the notes say Flash is fast)
  agents.getAvailableModels = async () => ['openai/gpt-5.6', 'google/gemini-flash-latest', 'perplexity/sonar', 'ollama/test-model'];
  script = [say('auto')];
  const auto = await run(good({ agent: 'amy', model: 'auto:hands', turn: 'm9' }));
  assert.strictEqual(auto.model, 'google/gemini-flash-latest'); assert.strictEqual(modelCalls[modelCalls.length - 1].model, 'google/gemini-flash-latest');
});

// ── Stop ──

test('stop: the agent\'s Stop ends its running module turns (the module hears cancelled); other agents\' turns go on', async () => {
  await listening;
  const hold = (options) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'x' } }] }) + '\n\n')); options.signal.addEventListener('abort', () => { try { c.error(new Error('aborted')); } catch { /* closed */ } }, { once: true }); } }));
  const turns = modTurns.createAgentTurns({ runTurn: sdkChat.runModuleTurn });
  const run = (params) => turns.handle('door', params, { agentTurns: { tools: [] }, granted: () => true, toolSpecs: async () => [] });
  script = [hold, hold];
  const kimRun = code(run(good({ agent: 'kim', turn: 's1' })));
  const amyRun = run(good({ agent: 'amy', turn: 's2' }));
  for (let i = 0; i < 100 && modelCalls.length < 2; i++) await new Promise(r => setTimeout(r, 20));
  await tick();
  assert.strictEqual(turns.runningCount('door'), 2);
  assert.deepStrictEqual(sdkChat.stopAgentTurn('nobody-here'), { ok: false, error: 'not running' }, 'nothing running for that agent: as before');
  const stopped = sdkChat.stopAgentTurn('kim');
  assert.strictEqual(stopped.ok, true); assert.strictEqual(stopped.stopped, true); assert.strictEqual(stopped.moduleTurns, 1);
  assert.strictEqual(await kimRun, '-32000:cancelled');
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(turns.runningCount('door'), 1, 'amy\'s turn is still running');
  // Stop all agents ends the rest
  const halted = []; sdkChat.stopAgentTurn('amy'); halted.push(await code(amyRun));
  assert.deepStrictEqual(halted, ['-32000:cancelled']);
  assert.strictEqual(tw.listVirtual({ includeModuleTurns: true }).filter(v => v.kind === 'module-turn').length, 0);
});
