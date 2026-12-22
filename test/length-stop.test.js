'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const lengthStop = require('../lib/length-stop');
const errorHelp = require('../lib/error-help');
const { describeLengthStop } = lengthStop;
const { makeIsolatedInstall } = require('./helpers/isolated-install');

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
  const events = [], requests = [], efforts = [], warns = [], optsSeen = [];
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
    providerPacing: require('../lib/provider-pacing'), lengthStop, sendReasoning() {}, turnRecover: require('../lib/turn-recover'),
    autoRecoverSetting: true,   // the autoRecover setting the stub below answers with; a test sets ctx.autoRecoverSetting = false BEFORE run() to pin today's behaviour
    require: (p) => { if (p === './settings') return { getSetting: (k, d) => (k === 'autoRecover' ? ctx.autoRecoverSetting : d) }; throw new Error('no require in the harness: ' + p); },
    errorHelp: { explain: e => ({ message: e.message }), oneLine: i => i.message, format: i => `ERR: ${i.message}`, formatMember: i => `ERR: ${i.message}` },   // the turn's own catch turns a thrown error into the reply text; keep its words
    ttOffered: () => true, stableTrim: (t) => t,
    modelHealth: { record() {} }, tierLib: require('../lib/tier'),
    callUsageFallback: require('../lib/call-usage').callUsageFallback,
    chatCompletionStream: async (messages, opts) => {
      requests.push(structuredClone(messages)); efforts.push(opts.effort); optsSeen.push({ model: opts.model, noThinking: !!opts.noThinking, effort: opts.effort });
      return respond(requests.length, messages);
    },
    parseSSEStream: async function* (response, state) {
      for (const event of response.events || []) yield event;
      state.sawDone = true;
    },
    modelTelemetry: { recordRequest() {}, recordToolCall() {} },
    wrapToolResultForModel: (name, args, result) => result,   // outside-data markers (lib/untrusted): off in this sandbox
    executeToolCallsBatched: require('../lib/tool-concurrency').executeToolCallsBatched, isReadOnlyTool: () => false,
    queryCache: { get: () => null, put() {} }, recordToolError() {}, getInlineErrorGuidance: () => '', getToolGuidance: () => '',
    temporalWorkers: { isVirtual: () => false, isModuleTurn: () => false }, jobs: { policyText: () => '' }, scheduledTasks: { policyText: () => '' },
    timeZoneLib: { zoneForAgent: () => 'UTC', policyText: () => '' },
    noteModuleTurnUsage: () => {}, moduleTurnRuns: new Set(), runModuleToolRich: async () => ({ text: '', images: [] }),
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
  return { run, ctx, requests, efforts, events, warns, optsSeen };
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

test('a temporary worker that needed two rescues starts with the two-rescue line', async () => {
  const h = harness('local/qwen3.8-27b', n => (n <= 2 ? thought() : said('The answer.')), 'tw-1');
  assert.equal(await h.run(), `${lengthStop.WORKER_RETRY_LINE_2}\n\nThe answer.`);
});

test('local model: every call ends on the limit -> the turn fails with the message naming both tries', async () => {
  const h = harness('local/qwen3.8-27b', () => thought());
  h.ctx.autoRecoverSetting = false;   // pins today's end-of-turn behaviour (auto-recovery is off)
  const out = await h.run();
  assert.match(out, /ERR: local\/qwen3.8-27b spent 31,840 tokens thinking on this call without writing a reply.*Two more tries on the same local model/s);
  assert.equal(h.requests.length, 3);
  assert.match(out, /Nothing was sent to any other model/);
  assert.ok(h.optsSeen.every(o => o.model === 'local/qwen3.8-27b'), 'every request used the same model id');
});

test('describeLengthStop retried:2 names both tries and that nothing left the local model; retried:1 keeps the old sentence', () => {
  const m = describeLengthStop({ model: 'local/q', maxTokens: 32000, usage: { completion_tokens: 5000 }, retried: 2 });
  assert.match(m, / Two more tries on the same local model \(low effort, then thinking off\) ended the same way\. Nothing was sent to any other model\.$/);
  assert.match(describeLengthStop({ model: 'local/q', maxTokens: 32000, usage: { completion_tokens: 5000 }, retried: 1 }), / A second try at low effort, asked to answer briefly, ended the same way\.$/);
});

test('the second rescue notice is true: same model, asked to answer without thinking', () => {
  assert.equal(lengthStop.RESCUE_NOTICE_2, 'The local model still thought too long; one last try on the same model, asked to answer without thinking.');
});

test('local model runs away twice then answers: second try is same model with thinking off, one nudge, notice sent', async () => {
  const h = harness('local/qwen3.8-27b', n => (n <= 2 ? thought() : said('The answer.')));
  assert.equal(await h.run(), 'The answer.');
  assert.equal(h.requests.length, 3);
  assert.ok(h.optsSeen.every(o => o.model === 'local/qwen3.8-27b'), 'same model id on every request');
  assert.deepEqual(h.optsSeen.map(o => o.noThinking), [false, false, true]);
  assert.equal(h.efforts[1], 'low');
  const users = h.requests[2].filter(m => m.role === 'user').map(m => m.content);
  assert.ok(users.includes(lengthStop.RESCUE_NUDGE_2));
  assert.ok(!users.includes(lengthStop.RESCUE_NUDGE), 'the first nudge is removed, not piled up');
  assert.ok(h.events.some(e => e.gateway && e.gateway.type === 'notice' && e.gateway.message === lengthStop.RESCUE_NOTICE_2));
  assert.ok(h.warns.some(w => /one last try with thinking off, same model/.test(w)));
});

test('after a successful rescue-2 tool call the next call thinks normally again', async () => {
  const toolCall = { events: [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'noop', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }] };
  const h = harness('local/qwen3.8-27b', n => (n <= 2 ? thought() : n === 3 ? toolCall : said('Done.')));
  await h.run();
  assert.equal(h.optsSeen[2].noThinking, true);
  assert.ok(h.optsSeen.length > 3, `the turn went on after the tool call (calls: ${h.optsSeen.length})`);
  assert.equal(h.optsSeen[3].noThinking, false);
  assert.notEqual(h.optsSeen[3].effort, 'low');
  assert.equal(h.optsSeen[3].model, 'local/qwen3.8-27b');
});

test('the gateway turns noThinking into enable_thinking:false for local models only', () => {
  // gateway-client loads lib/settings, which reads <install>/data/settings.json: load it from a throwaway install, never the real data/
  const ISO = makeIsolatedInstall('length-stop-iso-');
  const { applyNoThinking } = require(path.join(ISO.lib, 'gateway-client'));
  assert.deepEqual(applyNoThinking({ chat_template_kwargs: { reasoning_effort: 'low' } }, 'local/q', true).chat_template_kwargs, { enable_thinking: false });
  assert.equal(applyNoThinking({}, 'openai/gpt-x', true).chat_template_kwargs, undefined);
  assert.equal(applyNoThinking({}, 'local/q', false).chat_template_kwargs, undefined);
});

test('thinking off and an effort level never go out together: a local engine refuses the pair', () => {
  const ISO = makeIsolatedInstall('length-stop-pair-');
  const { applyEffort, applyNoThinking } = require(path.join(ISO.lib, 'gateway-client'));
  const levelsIn = (b) => [b.reasoning_effort, (b.chat_template_kwargs || {}).reasoning_effort];
  for (const level of ['low', 'medium', 'high', 'xhigh']) {
    // a normal local call keeps its effort, in both places
    const normal = applyNoThinking(applyEffort({ model: 'q' }, 'local/q', level, 'chat'), 'local/q', false);
    assert.ok(normal.reasoning_effort, 'the level is sent');
    assert.equal(normal.chat_template_kwargs.reasoning_effort, normal.reasoning_effort);
    assert.equal('enable_thinking' in normal.chat_template_kwargs, false);
    // thinking off, in either order: no level anywhere
    const after = applyNoThinking(applyEffort({ model: 'q' }, 'local/q', level, 'chat'), 'local/q', true);
    assert.deepEqual(levelsIn(after), [undefined, undefined]);
    assert.deepEqual(after, { model: 'q', chat_template_kwargs: { enable_thinking: false } });
    const before = applyEffort(applyNoThinking({ model: 'q' }, 'local/q', true), 'local/q', level, 'chat');
    assert.deepEqual(before, { model: 'q', chat_template_kwargs: { enable_thinking: false } });
  }
  // other template options stay
  assert.deepEqual(applyNoThinking({ chat_template_kwargs: { reasoning_effort: 'low', other: 1 } }, 'local/q', true).chat_template_kwargs, { other: 1, enable_thinking: false });
  // a hosted model's body is untouched
  assert.deepEqual(applyNoThinking({ reasoning_effort: 'high' }, 'openai/gpt-x', true), { reasoning_effort: 'high' });
});

test('hosted model: no retry, fails at once', async () => {
  const h = harness('openai/gpt-x', () => thought());
  h.ctx.autoRecoverSetting = false;   // pins today's end-of-turn behaviour (auto-recovery is off)
  const out = await h.run();
  assert.match(out, /ERR: openai\/gpt-x spent 31,840 tokens thinking on this call without writing a reply/);
  assert.doesNotMatch(out, /second try/);
  assert.equal(h.requests.length, 1);
});
