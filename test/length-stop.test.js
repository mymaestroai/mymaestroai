'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const lengthStop = require('../lib/length-stop');
const errorHelp = require('../lib/error-help');
const { describeLengthStop } = lengthStop;

test('allowance case: thinking tokens, the output limit and the prompt size', () => {
  const m = describeLengthStop({ model: 'local/qwen3.8-27b', maxTokens: 32000, usage: { prompt_tokens: 41200, completion_tokens: 31840 } });
  assert.equal(m, "local/qwen3.8-27b spent 31,840 tokens thinking on this call without writing a reply, and stopped at your Maestro's output limit of 32,000 tokens (prompt 41,200 tokens).");
});

test('context-window case: prompt + generated reaches the engine window', () => {
  const m = describeLengthStop({ model: 'local/qwen3.8-27b', maxTokens: 32000, usage: { prompt_tokens: 130000, completion_tokens: 29900 }, ctx: 160000 });
  assert.match(m, /and ran out of the engine's context window of 160,000 tokens \(prompt 130,000 tokens\)\.$/);
  const roomy = describeLengthStop({ model: 'local/x', maxTokens: 32000, usage: { prompt_tokens: 40000, completion_tokens: 32000 }, ctx: 160000 });
  assert.match(roomy, /output limit of 32,000 tokens/);
});

test('generated unknown: the old sentence', () => {
  const m = describeLengthStop({ model: 'openai/gpt-x', maxTokens: 64000 });
  assert.equal(m, 'openai/gpt-x used its whole output allowance (64,000 tokens) before writing a reply.');
  assert.match(describeLengthStop({ model: 'a/b', maxTokens: 10, retried: true }), /before writing a reply\. A second try at low effort/);
});

test('retried suffix', () => {
  const m = describeLengthStop({ model: 'local/q', maxTokens: 32000, usage: { completion_tokens: 5000 }, retried: true });
  assert.match(m, / A second try at low effort, asked to answer briefly, ended the same way\.$/);
  assert.doesNotMatch(m, /prompt/);
});

test('timings-only numbers: predicted_n, prompt_n + cache_n', () => {
  const m = describeLengthStop({ model: 'local/q', maxTokens: 32000, timings: { prompt_n: 1200, cache_n: 40000, predicted_n: 31900 } });
  assert.match(m, /spent 31,900 tokens thinking/);
  assert.match(m, /\(prompt 41,200 tokens\)/);
});

test('error-help explains both the old and the new sentence', () => {
  const m = describeLengthStop({ model: 'local/qwen3.8-27b', maxTokens: 32000, usage: { prompt_tokens: 1, completion_tokens: 31840 } });
  assert.equal(errorHelp.explain(new Error(m), { model: 'openai/gpt-x' }).kind, 'thinking_budget');
  assert.equal(errorHelp.explain(new Error('x used its whole output allowance (1 tokens) before writing a reply.'), { model: 'x' }).kind, 'thinking_budget');
});

// ── the loop: drive streamViaGateway with a fake gateway ──
const source = fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8');
function harness(model, respond, agentName = 'coord') {
  const events = [], requests = [], efforts = [], warns = [];
  const ctx = {
    console: { log() {}, error() {}, warn: (...a) => warns.push(a.join(' ')) }, Buffer, Date, AbortController, Map, Set, global: { __lazyToolsEnabled: false },
    process: { cwd: () => '/tmp/harness', env: {} },
    getAgentModel: async () => model, isAutoModel: async () => false,
    getAgents: async () => [{ name: agentName, model, minimalContext: true }],
    loadAgentContext: async () => 'Test system', isMythosModel: () => false,
    ALWAYS_INCLUDE: [], TOOL_CATEGORIES: {},
    buildAllTools: async () => ({ openaiTools: [], handlers: new Map() }),
    activeResponses: new Map(), activeTigerTeams: new Map(),
    setInterval: () => 1, clearInterval() {}, setTimeout: cb => { cb(); return 1; },
    INCREMENTAL_SAVE_INTERVAL_MS: 3000, HEARTBEAT_INTERVAL_MS: 15000,
    makeProgressTicker: () => 1, sendSSEHeartbeat() {},
    contextBudget: { ...require('../lib/context-budget'), windowForAgent: async () => ({ window: 160000, source: 'local-models' }) },   // no registry read: the engine window is stubbed
     turnBudget: require('../lib/turn-budget'), effectiveOutputTokens: require('../lib/output-cap').effectiveOutputTokens, records: { maxBytesFor: () => 262144 }, compaction: { compactedAt: () => null, noteUsage: () => null, settingsFor: () => ({ mode: 'off' }) },
    trimConversation: x => x, annotateForContext: x => x, capOutputTokens: () => 500,
    gate: { check: async () => ({ allowed: true }) }, ledger: { record() {} }, ledgerCallerOf: () => ({}),
    sendSSE: (res, event) => events.push(event), makeChunk: (content, m, gateway) => ({ content, model: m, gateway }),
    MAX_TOOL_TURNS: 12, MAX_TRUNCATION_RESUMES: 3, MAX_LENGTH_CONTINUATIONS: 3, REASON_FLUSH_MS: 250,
    autoContinueLib: { limit: () => 0 }, autoContinueLine: () => '', autoContinueStoppedText: () => '', autoContinueTellOwner() {},
    drainInterjections: () => [], interjectionQueues: new Map(),
    retryUnloggedInterjections() {}, activityForFlush: () => undefined,
    sdkInterject: { takeUndelivered: () => [], formatCarried: () => '', carriedImages: () => [], stashUndelivered() {} },
    carriedSettler: () => ({ acked: true, settled: true, received: false, ack: () => true, settle: async () => 'none' }),
    providerPacing: require('../lib/provider-pacing'), lengthStop, sendReasoning() {},
    errorHelp: { explain: e => ({ message: e.message }), oneLine: i => i.message, format: i => `ERR: ${i.message}`, formatMember: i => `ERR: ${i.message}` },   // the turn's own catch turns a thrown error into the reply text; keep its words
    ttOffered: () => true, stableTrim: (t) => t,
    modelHealth: { record() {} }, tierLib: require('../lib/tier'),
    callUsageFallback: require('../lib/call-usage').callUsageFallback,
    chatCompletionStream: async (messages, opts) => {
      requests.push(structuredClone(messages)); efforts.push(opts.effort);
      return respond(requests.length, messages);
    },
    parseSSEStream: async function* (response, state) {
      for (const event of response.events || []) yield event;
      state.sawDone = true;
    },
    modelTelemetry: { recordRequest() {}, recordToolCall() {} },
    executeToolCallsBatched: require('../lib/tool-concurrency').executeToolCallsBatched, isReadOnlyTool: () => false,
    queryCache: { get: () => null, put() {} }, recordToolError() {}, getInlineErrorGuidance: () => '', getToolGuidance: () => '',
    temporalWorkers: { isVirtual: () => false, isModuleTurn: () => false }, jobs: { policyText: () => '' }, scheduledTasks: { policyText: () => '' },
    timeZoneLib: { zoneForAgent: () => 'UTC', policyText: () => '' },
    accumulateToolCallDelta: require('../lib/tool-call-deltas').accumulateToolCallDelta,
    sendSSEDone() {}, safeEnd: res => res.end(), pendingToolConfirms: new Map(),
    history: [], appendConversationLog: () => false,
    paragraphAfterTool: (t) => (t && !/\n\s*$/.test(t) ? '\n\n' : ''), activityMeta: (agent, text, extra) => extra,
  };
  vm.createContext(ctx);
  const start = source.indexOf('async function streamViaGateway('), end = source.indexOf('// ── Auto Memory', start);
  const hStart = source.indexOf('/** The note(s) a voice turn adds to the prompt'), hEnd = source.indexOf('/**\n * raceStop(', hStart);
  Object.assign(ctx, { VOICE_NOTE: 'voice note', ...require('../lib/voice/mood') });
  vm.runInContext(source.slice(hStart, hEnd), ctx);
  vm.runInContext(source.slice(start, end), ctx);
  const run = () => ctx.streamViaGateway(agentName, 'Test prompt', [], { writeHead() {}, end() {}, writableEnded: false, destroyed: false }, { ephemeral: true });
  return { run, requests, efforts, events, warns };
}
const thought = () => ({ events: [{ choices: [{ delta: { reasoning_content: 'hmm' }, finish_reason: 'length' }], usage: { prompt_tokens: 41200, completion_tokens: 31840 } }] });
const said = content => ({ events: [{ choices: [{ delta: { content }, finish_reason: 'stop' }] }] });

test('local model: one low-effort retry with a nudge, then the reply succeeds', async () => {
  const h = harness('local/qwen3.8-27b', n => (n === 1 ? thought() : said('The answer.')));
  const out = await h.run();
  assert.equal(out, 'The answer.');
  assert.equal(h.requests.length, 2);
  const last = h.requests[1][h.requests[1].length - 1];
  assert.deepEqual([last.role, last.content], ['user', lengthStop.RESCUE_NUDGE]);
  assert.equal(h.efforts[1], 'low');
  assert.notEqual(h.efforts[0], 'low');
  assert.ok(h.events.some(e => e.gateway && e.gateway.type === 'notice' && /trying once more at low effort/.test(e.gateway.message)));
  assert.ok(h.warns.some(w => /one more try at low effort/.test(w)));
});

test('a temporary worker that needed the retry says so at the top of its result', async () => {
  const h = harness('local/qwen3.8-27b', n => (n === 1 ? thought() : said('The answer.')), 'tw-1');
  const out = await h.run();
  assert.equal(out, `${lengthStop.WORKER_RETRY_LINE}\n\nThe answer.`);
});

test('local model: both calls end on the limit -> the turn fails with the message naming the second try', async () => {
  const h = harness('local/qwen3.8-27b', () => thought());
  assert.match(await h.run(), /ERR: local\/qwen3.8-27b spent 31,840 tokens thinking on this call without writing a reply.*A second try at low effort/s);
  assert.equal(h.requests.length, 2);
});

test('hosted model: no retry, fails at once', async () => {
  const h = harness('openai/gpt-x', () => thought());
  const out = await h.run();
  assert.match(out, /ERR: openai\/gpt-x spent 31,840 tokens thinking on this call without writing a reply/);
  assert.doesNotMatch(out, /second try/);
  assert.equal(h.requests.length, 1);
});
