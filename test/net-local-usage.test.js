'use strict';
// What a model call counts as used when its provider reported no usage (lib/sdk-chat.js callUsageFallback):
// llama.cpp's own timings for every turn; the hub's own estimate for a net turn on a local model that ended cleanly; nothing else.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-local-usage-');
const sdkChat = require(path.join(ISO.lib, 'sdk-chat'));
const contextBudget = require(path.join(ISO.lib, 'context-budget'));
const { callUsageFallback } = require('../lib/call-usage');
const estimateTokens = contextBudget.estimateTokens;

const sent = { system: 'You are kim.', messages: [{ role: 'user', content: 'Who are you?' }], tools: [] };
const got = { text: 'I am kim.', reasoning: '', toolCalls: [] };
const base = { usage: null, timings: null, isNet: true, provider: 'local', cleanEnd: true, produced: true, sent, got, estimateTokens };
const call = (over) => callUsageFallback({ ...base, ...over });

test('usage the provider reported is returned unchanged (even with timings and a net local turn)', () => {
  const usage = { prompt_tokens: 11, completion_tokens: 7, cost: 0.5 };
  assert.strictEqual(call({ usage, timings: { prompt_n: 1, predicted_n: 1 } }), usage);
});

test('timings only: prompt_n + cache_n in, predicted_n out, cache_n as cached tokens; for net and ordinary turns alike', () => {
  const timings = { cache_n: 100, prompt_n: 14, predicted_n: 6, prompt_ms: 3 };
  for (const isNet of [true, false]) {
    for (const provider of ['local', 'openai']) {
      assert.deepStrictEqual(call({ timings, isNet, provider }), { prompt_tokens: 114, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 100 } });
    }
  }
  assert.deepStrictEqual(call({ timings: { prompt_n: 14, predicted_n: 6 }, isNet: false }), { prompt_tokens: 14, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 0 } }, 'no cache_n counts as 0');
});

test('timings of a stream that did not end cleanly are not a count (interim timings of a cut-off stream): null, net or not', () => {
  const timings = { cache_n: 0, prompt_n: 14, predicted_n: 3 };
  for (const isNet of [true, false]) assert.strictEqual(call({ timings, cleanEnd: false, isNet }), null, `isNet ${isNet}`);
});

test('a clean end that produced nothing (a [DONE]-only stream) is not a count: null for timings and for the estimate', () => {
  const timings = { cache_n: 0, prompt_n: 14, predicted_n: 3 };
  for (const isNet of [true, false]) assert.strictEqual(call({ timings, produced: false, isNet }), null, `timings, isNet ${isNet}`);
  assert.strictEqual(call({ produced: false }), null);
  assert.strictEqual(call({ produced: false, got: { text: '', reasoning: '', toolCalls: [] } }), null);
});

test('real usage is returned unchanged whatever the end or output', () => {
  const usage = { prompt_tokens: 5, completion_tokens: 0 };
  assert.strictEqual(call({ usage, produced: false }), usage);
  assert.strictEqual(call({ usage, cleanEnd: false, produced: false }), usage);
});

test('timings without finite prompt_n and predicted_n are not a count', () => {
  assert.strictEqual(call({ timings: { prompt_n: 'x', predicted_n: 6 }, isNet: false }), null);
  assert.strictEqual(call({ timings: { prompt_n: 4 }, isNet: false }), null);
});

test('nothing reported, net turn, local model, clean end: the hub estimate, marked estimated, small and above zero', () => {
  for (const provider of ['local', 'lmstudio', 'ollama', 'omlx', 'ninfer']) {
    const u = call({ provider });
    assert.ok(u && u.estimated === true, provider);
    assert.ok(u.prompt_tokens > 0 && u.prompt_tokens < 1000, `prompt ${u.prompt_tokens}`);
    assert.ok(u.completion_tokens > 0 && u.completion_tokens < 1000, `completion ${u.completion_tokens}`);
    assert.ok(u.prompt_tokens + u.completion_tokens < 46000 / 10);
  }
  const u = call({});
  assert.strictEqual(u.prompt_tokens, estimateTokens(sent.system + JSON.stringify(sent.messages) + JSON.stringify([])));
  assert.strictEqual(u.completion_tokens, estimateTokens(got.text));
});

test('the estimate counts reasoning and tool-call names and arguments, and is never below 1', () => {
  const plain = call({}).completion_tokens;
  const withMore = call({ got: { text: 'I am kim.', reasoning: 'x'.repeat(4000), toolCalls: [{ id: 'a', name: 'read_file', arguments: JSON.stringify({ path: 'y'.repeat(4000) }) }] } }).completion_tokens;
  assert.ok(withMore >= plain + 1900, `${plain} -> ${withMore}`);
  const empty = call({ sent: { system: '', messages: [], tools: [] }, got: { text: '', reasoning: '', toolCalls: [] } });
  assert.ok(empty.prompt_tokens >= 1 && empty.completion_tokens >= 1);
  const tools = [{ type: 'function', function: { name: 't', description: 'z'.repeat(8000) } }];
  assert.ok(call({ sent: { ...sent, tools } }).prompt_tokens > call({}).prompt_tokens + 1500, 'tool definitions count as sent');
});

test('nothing reported, net turn, local model, stream cut off / stalled / errored / aborted (not a clean end): null', () => {
  assert.strictEqual(call({ cleanEnd: false }), null);
  assert.strictEqual(call({ cleanEnd: false, produced: false }), null);
});

test('nothing reported, ordinary (not net) turn on a local model: null, the ledger row stays as before', () => {
  assert.strictEqual(call({ isNet: false }), null);
});

test('nothing reported, net turn, paid provider: null', () => {
  for (const provider of ['openai', 'anthropic', 'google', 'openrouter', 'claude-sdk', 'codex']) assert.strictEqual(call({ provider }), null, provider);
});

test('wiring: the tool loop collects timings and reasoning per call, decides net once per turn, and calls the helper only when no usage came', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /if \(!callUsage\) callUsage = callUsageFallback\(\{/);
  assert.match(src, /callTimings = chunk\.timings/);
  assert.match(src, /callReasoningText \+= /);
  assert.match(src, /const isNetTurn = /);
  assert.match(src, /cleanEnd: \(streamState\.sawDone === true \|\| !!lastFinishReason\) && !streamError && !streamInterrupted/);
  assert.match(src, /produced: !!\(assistantText \|\| callRawText \|\| toolCallMap\.size > 0 \|\| lastFinishReason\)/);
  assert.strictEqual((src.match(/= callUsageFallback\(\{/g) || []).length, 1, 'one call site in the loop');
  // (sdk-chat here is the isolated copy of the install, so the same helper is the isolated copy of lib/call-usage.js)
  assert.strictEqual(sdkChat.callUsageFallback, require(path.join(ISO.lib, 'call-usage')).callUsageFallback, 'sdk-chat re-exports the one helper');
  assert.strictEqual(fs.readFileSync(path.join(ISO.lib, 'call-usage.js'), 'utf8'), fs.readFileSync(path.join(__dirname, '..', 'lib', 'call-usage.js'), 'utf8'));
});
