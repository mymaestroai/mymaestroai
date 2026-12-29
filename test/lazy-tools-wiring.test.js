'use strict';
// Lazy tool loading, the wiring (lib/sdk-chat.js, lib/prompt-slim.js, lib/provider-tools.js; the policy itself is lib/lazy-tools,
// tested in test/lazy-tools.test.js). Two halves:
//  - the gateway: the REAL streamViaGateway source text (sliced out of lib/sdk-chat.js, as test/voice-face-model-paths.test.js does) in
//    a vm sandbox where the provider stream, the tools and the conversation log are injected fakes. No network, no real agent data.
//  - the Claude client: the REAL buildHubMcpServer with a stand-in SDK that records every tool() and createSdkMcpServer() call
//    (as test/ask-user.test.js does), in a throwaway install, so nothing under the real data/ is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('lazy-wiring-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const lazyTools = L('lazy-tools');
const promptSlim = L('prompt-slim');

const SRC = fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8');
function sliceFn(startMarker) {
  const a = SRC.indexOf(startMarker);
  assert.ok(a >= 0, `source has ${startMarker}`);
  return SRC.slice(a, SRC.indexOf('\n}\n', a) + 3);
}
const GATEWAY = sliceFn('async function streamViaGateway(');
const OWN_TEXTS = (() => { const a = SRC.indexOf('const _ownTextsCache'); return SRC.slice(a, SRC.indexOf('async function streamViaGateway(', a)); })();
const MAKE_CHUNK = sliceFn('function makeChunk(');
const PARAGRAPH = sliceFn('function paragraphAfterTool(');
const FACE_HELPERS = (() => { const a = SRC.indexOf('function faceMoodFor('); const c = SRC.indexOf('function createVoiceMood('); return SRC.slice(a, SRC.indexOf('\n}\n', c) + 3); })();
const constLine = (name) => SRC.slice(SRC.indexOf(`const ${name} =`), SRC.indexOf('\n', SRC.indexOf(`const ${name} =`)) + 1);
const CATEGORIES_SRC = SRC.slice(SRC.indexOf('const TOOL_CATEGORIES = {'), SRC.indexOf('\n};\n', SRC.indexOf('const TOOL_CATEGORIES = {')) + 4) + constLine('ALWAYS_INCLUDE');
const FILTER_SRC = sliceFn('function filterToolsByCategories(');

// ── the gateway sandbox ───────────────────────────────────────────────────────────────────────
function stub() {
  const f = function () { return undefined; };
  return new Proxy(f, {
    get: (t, k) => (k === 'then' ? undefined : (k === Symbol.toPrimitive ? () => '' : (typeof k === 'symbol' ? undefined : stub()))),
    apply: () => undefined,
    construct: () => ({}),
  });
}
function makeSandbox(explicit) {
  const store = Object.assign(Object.create(null), explicit);
  const px = new Proxy(store, {
    has: () => true,
    get: (t, k) => { if (typeof k === 'symbol') return undefined; if (k in t) return t[k]; if (k in globalThis) return globalThis[k]; t[k] = stub(); return t[k]; },
    set: (t, k, v) => { t[k] = v; return true; },
  });
  vm.createContext(px);
  return px;
}
const sse = (content, extra) => ({ choices: [{ delta: { content }, ...(extra || {}) }] });
const callOf = (id, name, args) => ({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args || {}) } }] }, finish_reason: 'tool_calls' }] });
const textOf = (t) => [sse(t, { finish_reason: 'stop' })];
const tool = (name, size = 1200) => ({ type: 'function', function: { name, description: `${name}: ` + 'x'.repeat(size), parameters: { type: 'object', properties: {} } } });
const namesOf = (tools) => (tools || []).map(t => t.function.name);

// What an agent is offered in most tests: core tools, turn tools, a wallet tool, and held-back ones (more than 3000 characters).
const OFFERED = () => [
  tool('Read', 100), tool('recall', 100), tool('for_owner', 100), tool('change_setting', 100), tool('wallet_balance', 100),
  tool('job_status'), tool('job_cancel'), tool('schedule_task'), tool('list_scheduled_tasks'), tool('read_session_notes'),
  tool('request_tools', 100),   // the static one buildAllTools returns: it never goes out as it is
];

function gatewayRun({ calls, tools = OFFERED(), message = 'hello there', options = {}, extra = {}, model = 'test-model', agent = {} }) {
  const requests = []; const optsSeen = []; const systems = [];
  const ran = [];
  let n = 0;
  const handlers = new Map();
  for (const t of tools) handlers.set(t.function.name, async (args) => { ran.push({ name: t.function.name, args }); return 'ok ' + t.function.name; });
  const explicit = {
    console: { log: (...a) => { logs.push(a.join(' ')); }, error() {}, warn() {}, info() {} },
    process: { cwd: () => '/tmp/none', env: {}, on() {}, platform: 'linux' },
    sendSSE: () => true, sendSSEDone() {}, sendSSEHeartbeat() {}, safeEnd(res) { res.writableEnded = true; },
    appendConversationLog: () => true, writeAutoMemory: async () => {}, autoDistill: async () => {},
    guardedSave: (a, fn) => { try { fn(); } catch {} },
    setInterval: () => 1, clearInterval() {}, setTimeout: (cb) => { try { cb(); } catch {} return 1; }, clearTimeout() {},
    makeProgressTicker: () => 1, HEARTBEAT_INTERVAL_MS: 15000, INCREMENTAL_SAVE_INTERVAL_MS: 3000,
    activeResponses: new Map(), turnRegistry: new Map(), ledger: { record() {} }, modelHealth: { record() {} },
    callUsageFallback: require('../lib/call-usage').callUsageFallback, turnRecover: require('../lib/turn-recover'),
    getAgentModel: async () => model, isAutoModel: async () => false,
    getAgents: async () => [{ name: 'ada', model, minimalContext: true, maxOutputTokens: 100000, contextWindow: 65536, ...agent }],
    getConversation: () => [], loadAgentContext: async () => 'Test system', isMythosModel: () => false,
    TOOL_CATEGORIES: undefined, ALWAYS_INCLUDE: undefined,
    buildAllTools: async () => ({ openaiTools: tools.map(t => structuredClone(t)), handlers }),
    visualsTextFor: async () => '', connectorsTextFor: () => '', hubBriefTextFor: async () => '', specialistsTextFor: async () => '',
    peerAgents: async () => [], workerPolicy: { buildRoster: () => [], platformPolicyText: () => '' },
    contextBudget: L('context-budget'), turnBudget: L('turn-budget'), effectiveOutputTokens: L('output-cap').effectiveOutputTokens, records: { maxBytesFor: () => 262144 },
    compaction: { compactedAt: () => null, noteUsage: () => null, settingsFor: () => ({ mode: 'off' }) },
    trimConversation: x => x, annotateForContext: x => x, capOutputTokens: () => 500, stableTrim: x => x,
    gate: { check: async () => ({ allowed: true }) }, providerPacing: L('provider-pacing'), errorHelp: L('error-help'),
    modelTelemetry: { recordRequest() {}, recordToolCall() {} },
    executeToolCallsBatched: L('tool-concurrency').executeToolCallsBatched, isReadOnlyTool: () => false,
    queryCache: { get: () => null, put() {} }, recordToolError() {}, getInlineErrorGuidance: () => '', getToolGuidance: () => '',
    temporalWorkers: { isVirtual: () => false, isModuleTurn: () => false, getVirtual: () => null, isSelfCheck: () => false },
    jobs: { policyText: () => '' }, scheduledTasks: { policyText: () => '' },
    timeZoneLib: { zoneForAgent: () => 'UTC', policyText: () => '', localTimeTag: () => '[time]' },
    accumulateToolCallDelta: L('tool-call-deltas').accumulateToolCallDelta,
    activityMeta: (agent2, text, ex) => ex, history: [], interjectionQueues: new Map(), drainInterjections: () => [],
    sdkInterject: { takeUndelivered: () => [], formatCarried: () => '', carriedImages: () => [], stashUndelivered() {} },
    carriedSettler: () => ({ acked: true, settled: true, received: false, ack: () => true, settle: async () => 'none' }),
    MAX_TOOL_TURNS: 12, MAX_TRUNCATION_RESUMES: 3, MAX_LENGTH_CONTINUATIONS: 3, REASON_FLUSH_MS: 250,
    pendingToolConfirms: new Map(), isStoppedResult: () => false, raceStop: (p) => p,
    wrapToolResultForModel: (name, args, result) => result, lazyTools, promptSlim, global: { __lazyToolsEnabled: true }, recentToolNamesFor: () => [], agentOwnTexts: async () => [],
    isLeadAgent: () => false,
    chatCompletionStream: async (messages, opts) => {
      requests.push(structuredClone(messages)); systems.push(opts.system);
      optsSeen.push({ ...opts, tools: opts.tools ? structuredClone(opts.tools) : opts.tools });
      return { call: n++ };
    },
    parseSSEStream: async function* (response, state) { for (const item of (calls[response.call] || [])) yield item; state.sawDone = true; },
    ...extra,
  };
  const logs = [];
  const ctx = makeSandbox(explicit);
  vm.runInContext(constLine('VOICE_NOTE') + constLine('VOICE_CALL_NOTE') + MAKE_CHUNK + PARAGRAPH + FACE_HELPERS, ctx);
  const L2 = L('voice/mood'); ctx.createMoodFilter = L2.createMoodFilter; ctx.createReadTagFilter = L2.createReadTagFilter; ctx.FACE_MOOD_NOTE = L2.FACE_MOOD_NOTE; ctx.facePacks = {}; ctx.voiceCall = { onCall: () => true };
  vm.runInContext(CATEGORIES_SRC + FILTER_SRC, ctx);
  ctx.TOOL_CATEGORIES = vm.runInContext('TOOL_CATEGORIES', ctx); ctx.ALWAYS_INCLUDE = vm.runInContext('ALWAYS_INCLUDE', ctx); ctx.filterToolsByCategories = vm.runInContext('filterToolsByCategories', ctx);
  vm.runInContext(GATEWAY, ctx);
  const res = { writableEnded: false, destroyed: false, writeHead() {}, write() { return true; }, end() { this.writableEnded = true; }, on() {} };
  const exec = () => ctx.streamViaGateway('ada', message, [], res, { voice: false, faceMood: false, ...options, signal: new AbortController().signal });
  return { exec, requests, opts: optsSeen, systems, ran, logs, ctx };
}
const toolMsgs = (messages) => messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content.replace(/^[^{]*/, '').replace(/[^}]*$/, '')));

// ── the gateway ───────────────────────────────────────────────────────────────────────────────

test('gateway: a small set at first: the core, turn and wallet tools and the load tool, which lists what is held back by group', async () => {
  const g = gatewayRun({ calls: [textOf('hi')] });
  await g.exec();
  const names = namesOf(g.opts[0].tools);
  assert.deepEqual(names, ['Read', 'recall', 'for_owner', 'change_setting', 'wallet_balance', 'request_tools']);
  const lt = g.opts[0].tools.find(t => t.function.name === 'request_tools');
  assert.match(lt.function.description, /Held back, by group:/);
  assert.match(lt.function.description, /- jobs: background jobs: status, stop, list \(job_status, job_cancel\)/);
  assert.match(lt.function.description, /- schedule: .*\(schedule_task, list_scheduled_tasks\)/);
  assert.deepEqual(Object.keys(lt.function.parameters.properties), ['categories', 'tools']);
  assert.equal(names.filter(n => n === 'request_tools').length, 1, 'one load tool, not the static one as well');
  assert.ok(g.logs.some(l => /^\[chat\] Lazy tools: 11 total → 6 initial \(held back: .*jobs 2/.test(l) || /^\[chat\] Lazy tools: 10 total → 6 initial \(held back: .*jobs 2/.test(l)), g.logs.join('\n'));
});

test('gateway: a held-back tool is loaded by group, by name and by an mcp-prefixed name, and is in the NEXT request', async () => {
  const g = gatewayRun({ calls: [[callOf('c1', 'request_tools', { categories: ['schedule'] })], [callOf('c2', 'request_tools', { tools: ['mcp__agent-hub__job_status'] })], textOf('done')] });
  await g.exec();
  assert.equal(g.opts.length, 3);
  assert.ok(!namesOf(g.opts[0].tools).includes('schedule_task'));
  assert.deepEqual(namesOf(g.opts[1].tools).filter(n => /schedule/.test(n)), ['schedule_task', 'list_scheduled_tasks'], 'loaded by group, in the order of the full list');
  assert.ok(!namesOf(g.opts[1].tools).includes('job_status'));
  assert.ok(namesOf(g.opts[2].tools).includes('job_status'), 'loaded by name');
  assert.ok(!namesOf(g.opts[2].tools).includes('job_cancel'), 'only that one');
  const [r1] = toolMsgs(g.requests[1]);
  assert.deepEqual(r1.loaded, ['schedule_task', 'list_scheduled_tasks']);
  assert.equal(r1.note, 'These tools are in your list from your next step on.');
  const lt2 = g.opts[2].tools.find(t => t.function.name === 'request_tools').function.description;
  assert.ok(!/schedule_task/.test(lt2) && /job_cancel/.test(lt2), 'the load tool lists only what is still held back');
  assert.ok(g.logs.some(l => /^\[chat\] Lazy tools expanded: /.test(l) && /schedule_task/.test(l)));
});

test('gateway: when everything is loaded the load tool goes away; a repeat call says the tools are in the list already', async () => {
  const g = gatewayRun({ calls: [[callOf('c1', 'request_tools', { categories: ['jobs', 'schedule', 'memory'] })], [callOf('c2', 'request_tools', { categories: ['jobs'] })], textOf('done')] });
  await g.exec();
  const n1 = namesOf(g.opts[1].tools);
  assert.ok(!n1.includes('request_tools'), 'nothing is held back, nothing to load');
  assert.equal(n1.length, 10, 'all ten (the static request_tools is not among them)');
  const [, r2] = toolMsgs(g.requests[2]);
  assert.deepEqual(r2.loaded, []);
  assert.deepEqual(r2.already_listed, ['jobs']);
  assert.ok(!r2.unknown);
});

test('gateway: a model that calls a held-back tool directly: it runs, and the tool stays listed from then on', async () => {
  const g = gatewayRun({ calls: [[callOf('c1', 'job_status', { id: 'j1' })], textOf('done')] });
  await g.exec();
  assert.deepEqual(g.ran.map(r => r.name), ['job_status']);
  assert.ok(!namesOf(g.opts[0].tools).includes('job_status'));
  assert.ok(namesOf(g.opts[1].tools).includes('job_status'));
  assert.ok(!namesOf(g.opts[1].tools).includes('job_cancel'));
});

test('gateway: a name the turn was never offered fails as it always did, and is never added to the list', async () => {
  const g = gatewayRun({ calls: [[callOf('c1', 'no_such_tool', {})], textOf('done')] });
  await g.exec();
  assert.ok(!namesOf(g.opts[1].tools).includes('no_such_tool'));
  assert.equal(g.ran.length, 0);
});

test('gateway: lazy off: every tool, in full, and no load tool', async () => {
  const g = gatewayRun({ calls: [textOf('hi')], extra: { global: { __lazyToolsEnabled: false } } });
  await g.exec();
  assert.deepEqual(namesOf(g.opts[0].tools), namesOf(OFFERED()).filter(n => n !== 'request_tools'));
  assert.ok(!g.logs.some(l => /Lazy tools/.test(l)));
  const g2 = gatewayRun({ calls: [textOf('hi')], extra: { global: {} } });   // the switch not set at all = on
  await g2.exec();
  assert.ok(namesOf(g2.opts[0].tools).includes('request_tools'), 'on by default');
});

test('gateway: no path loses a tool the turn was offered: with the switch on, visible + the load tool\'s groups cover the full list', async () => {
  const g = gatewayRun({ calls: [textOf('hi')] });
  await g.exec();
  const shown = namesOf(g.opts[0].tools);
  const lt = g.opts[0].tools.find(t => t.function.name === 'request_tools').function.description;
  for (const n of namesOf(OFFERED()).filter(n => n !== 'request_tools')) assert.ok(shown.includes(n) || lt.includes(n), `${n} is up front or listed in the load tool`);
});

test('gateway: a consult turn, a temporary worker and a hub-started turn load on demand too', async () => {
  for (const [label, options, extra] of [
    ['consult turn', { consultationDepth: 1, consultedBy: 'lead' }, {}],
    ['worker', {}, { temporalWorkers: { isVirtual: () => true, isModuleTurn: () => false, getVirtual: () => ({ model: 'test-model', parent: 'lead' }), isSelfCheck: () => false } }],
    ['hub-started turn', { origin: { kind: 'job_notice', label: 'a job finished' } }, {}],
  ]) {
    const g = gatewayRun({ calls: [textOf('hi')], options, extra });
    await g.exec();
    assert.ok(g.opts.length >= 1, label);
    const names = namesOf(g.opts[0].tools);
    assert.ok(names.includes('request_tools') && !names.includes('job_status'), `${label}: small set + load tool: ${names}`);
  }
});

test('gateway: a text-only worker (excludeTools *), the self-check agent and pre-scan keep today\'s behaviour: no load tool', async () => {
  const star = gatewayRun({ calls: [textOf('hi')], options: { excludeTools: ['*'] } });
  await star.exec();
  assert.deepEqual(namesOf(star.opts[0].tools || []), []);
  const pre = gatewayRun({ calls: [textOf('hi')], extra: { global: { __lazyToolsEnabled: true, __prescanToolsEnabled: true }, prescanTools: async (m, t) => t } });
  await pre.exec();
  assert.ok(!namesOf(pre.opts[0].tools).includes('request_tools'));
  assert.equal(namesOf(pre.opts[0].tools).length, 10, 'pre-scan on: every tool, as before');
});

test('gateway: a tool the hub notice or the message names is up front at once', async () => {
  const g = gatewayRun({ calls: [textOf('hi')], message: 'The job finished. Check it with job_status and say how it went.' });
  await g.exec();
  const names = namesOf(g.opts[0].tools);
  assert.ok(names.includes('job_status'));
  assert.ok(!names.includes('job_cancel'));
  const word = gatewayRun({ calls: [textOf('hi')], message: 'what is the project status' });   // an ordinary word is no hit
  await word.exec();
  assert.ok(!namesOf(word.opts[0].tools).includes('schedule_task'));
});

test('gateway: the agent\'s own SOUL.md/TOOLS.md/IDENTITY.md name a tool: it is up front (the real file reader)', async () => {
  const ws = fs.mkdtempSync(path.join(ISO.root, 'ws-'));
  fs.writeFileSync(path.join(ws, 'SOUL.md'), 'You keep the books. Use list_scheduled_tasks every morning.');
  fs.writeFileSync(path.join(ws, 'TOOLS.md'), 'Nothing else.');
  const g = gatewayRun({ calls: [textOf('hi')], extra: { agentOwnTexts: undefined } });
  vm.runInContext(OWN_TEXTS, g.ctx);
  g.ctx.fs = fs; g.ctx.path = path; g.ctx.getAgentWorkspace = async () => ws;
  g.ctx.agentOwnTexts = vm.runInContext('agentOwnTexts', g.ctx);
  await g.exec();
  const names = namesOf(g.opts[0].tools);
  assert.ok(names.includes('list_scheduled_tasks') && !names.includes('schedule_task'), names.join(','));
  // a failure to read is no text
  const bad = gatewayRun({ calls: [textOf('hi')] });
  vm.runInContext(OWN_TEXTS, bad.ctx);
  bad.ctx.fs = fs; bad.ctx.path = path; bad.ctx.getAgentWorkspace = async () => { throw new Error('boom'); };
  bad.ctx.agentOwnTexts = vm.runInContext('agentOwnTexts', bad.ctx);
  await bad.exec();
  assert.ok(namesOf(bad.opts[0].tools).includes('request_tools'));
});

test('agentOwnTexts: a pipe with no writer returns at once with no text, a link gives none, a big file gives its first 256 KB, a normal file works', async () => {
  const { execFileSync } = require('node:child_process');
  const ws = fs.mkdtempSync(path.join(ISO.root, 'ws-own-'));
  const g = gatewayRun({ calls: [textOf('hi')], extra: { agentOwnTexts: undefined } });
  vm.runInContext(OWN_TEXTS, g.ctx);
  g.ctx.fs = fs; g.ctx.path = path; g.ctx.getAgentWorkspace = async () => ws;
  const read = vm.runInContext('agentOwnTexts', g.ctx);
  fs.writeFileSync(path.join(ws, 'SOUL.md'), 'normal soul text');
  execFileSync('mkfifo', [path.join(ws, 'TOOLS.md')]);
  const t0 = Date.now();
  let out = await read('ada');
  assert.ok(Date.now() - t0 < 1000, 'the pipe did not block');
  assert.deepEqual([...out], ['normal soul text'], 'the pipe is no text');
  // a link, even to a normal file, is not followed
  fs.rmSync(path.join(ws, 'TOOLS.md'));
  fs.writeFileSync(path.join(ws, 'real.md'), 'secret via link');
  fs.symlinkSync(path.join(ws, 'real.md'), path.join(ws, 'TOOLS.md'));
  out = await read('ada');
  assert.deepEqual([...out], ['normal soul text']);
  // a big file: only the first 256 KB
  fs.rmSync(path.join(ws, 'TOOLS.md'));
  fs.writeFileSync(path.join(ws, 'TOOLS.md'), 'A'.repeat(256 * 1024) + 'TAILMARK'.repeat(1000));
  out = await read('ada');
  assert.equal(out.length, 2);
  assert.equal(out[1].length, 256 * 1024);
  assert.ok(!out[1].includes('TAILMARK'));
  // a change is seen again (size changes)
  fs.writeFileSync(path.join(ws, 'SOUL.md'), 'changed soul text');
  assert.equal((await read('ada'))[0], 'changed soul text');
  fs.rmSync(ws, { recursive: true, force: true });
});

test('gateway: a turn whose excludeTools has request_tools: lazy loading is off, every tool left goes up front, no load tool and no handler', async () => {
  const g = gatewayRun({ calls: [[callOf('c1', 'request_tools', { tools: ['job_status'] })], textOf('done')], options: { excludeTools: ['request_tools', 'job_cancel'] } });
  await g.exec();
  const first = namesOf(g.opts[0].tools);
  assert.ok(!first.includes('request_tools'), 'no load tool');
  assert.deepEqual(first, namesOf(OFFERED()).filter(n => n !== 'request_tools' && n !== 'job_cancel'), 'every tool left, in full');
  assert.ok(!g.logs.some(l => /Lazy tools/.test(l)));
  assert.equal(g.ran.filter(r => r.name === 'request_tools').length, 0, 'no handler ran for it');
  for (const o of g.opts) assert.ok(!namesOf(o.tools).includes('request_tools'));
  const tm = g.requests[g.requests.length - 1].filter(m => m.role === 'tool');
  assert.ok(tm.length && !/loaded/.test(tm[0].content), 'the call found no handler: ' + tm.map(m => m.content).join('|'));
});

test('gateway: for_owner, change_setting and wallet_* are up front whenever they are offered, and only then', async () => {
  const g = gatewayRun({ calls: [textOf('hi')] });
  await g.exec();
  for (const n of ['for_owner', 'change_setting', 'wallet_balance']) assert.ok(namesOf(g.opts[0].tools).includes(n), n);
  const none = gatewayRun({ calls: [textOf('hi')], tools: OFFERED().filter(t => !/^(for_owner|change_setting|wallet_)/.test(t.function.name)) });
  await none.exec();
  for (const n of ['for_owner', 'change_setting', 'wallet_balance']) assert.ok(!namesOf(none.opts[0].tools).includes(n), `${n} not offered, not sent`);
});

test('gateway: a tool that is not offered cannot be loaded: the load call answers unknown and nothing changes', async () => {
  const offered = OFFERED().filter(t => !/^(wallet_|change_setting)/.test(t.function.name));
  const g = gatewayRun({ tools: offered, calls: [[callOf('c1', 'request_tools', { tools: ['wallet_balance', 'change_setting'], categories: ['nonsense'] })], textOf('done')] });
  await g.exec();
  const [r] = toolMsgs(g.requests[1]);
  assert.deepEqual(r.loaded, []);
  assert.deepEqual(r.unknown.sort(), ['change_setting', 'nonsense', 'wallet_balance']);
  assert.ok(Array.isArray(r.groups) && r.groups.includes('jobs'), 'nothing loaded: the group ids come back');
  assert.deepEqual(namesOf(g.opts[1].tools), namesOf(g.opts[0].tools));
});

test('gateway: a toolWhitelist agent: the whitelist decides what exists; the load tool only loads what passed it', async () => {
  const slack = (n) => tool(n, 1600);
  const tools = [tool('Read', 100), tool('job_status'), slack('slack_post_message'), slack('slack_read_channel'), tool('request_tools', 100)];
  const g = gatewayRun({ tools, agent: { toolWhitelist: ['slack'] }, calls: [[callOf('c1', 'request_tools', { tools: ['job_status'], categories: ['slack'] })], textOf('done')] });
  await g.exec();
  assert.deepEqual(namesOf(g.opts[0].tools), ['Read', 'request_tools'], 'job_status is not whitelisted: it does not exist for this agent');
  const lt = g.opts[0].tools[1].function.description;
  assert.ok(/slack_post_message/.test(lt) && !/job_status/.test(lt));
  const [r] = toolMsgs(g.requests[1]);
  assert.deepEqual(r.loaded, ['slack_post_message', 'slack_read_channel']);
  assert.deepEqual(r.unknown, ['job_status']);
  assert.deepEqual(namesOf(g.opts[1].tools), ['Read', 'slack_post_message', 'slack_read_channel']);
});

test('gateway: the slim profile keeps the load tool\'s full text (its group list) and a loaded tool\'s full text', async () => {
  const g = gatewayRun({ model: 'local/test-model', calls: [[callOf('c1', 'request_tools', { categories: ['schedule'] })], textOf('done')] });
  await g.exec();
  const lt = g.opts[0].tools.find(t => t.function.name === 'request_tools').function.description;
  assert.ok(lt.length > 300 && /Held back, by group:/.test(lt) && /schedule_task/.test(lt), 'the load tool is not cut to one sentence');
  assert.ok(g.opts[0].tools.find(t => t.function.name === 'recall').function.description.length <= promptSlim.TOOL_DESC_MAX, 'other tools are slimmed as before');
  const loaded = g.opts[1].tools.find(t => t.function.name === 'schedule_task').function.description;
  assert.ok(loaded.length > 1000, `a loaded tool keeps its full text (${loaded.length})`);
  assert.ok(promptSlim.keepFullSet({}).has('request_tools'));
});

test('gateway: a recovery restores the loaded tools by name, and from an older record by category id', async () => {
  for (const [label, categories, want, absent] of [
    ['names', ['job_status'], ['job_status'], ['schedule_task']],
    ['old category ids', ['schedule'], ['schedule_task', 'list_scheduled_tasks'], ['job_status']],
  ]) {
    const recoveryCall = { key: 'k1', messages: [{ role: 'user', content: 'go on' }], fullResponse: '', tools: {}, categories, partialText: '' };
    const g = gatewayRun({
      calls: [textOf('done')], options: { recoveryCall, tigerTeamId: 't1', tigerTeam: true },
      extra: { activeTigerTeams: new Map([['t1', { status: 'running' }]]), ttStore: { append() {}, artifact() {} }, ttRecovery: L('tiger-team-recovery'), checkpointTeam() {}, ttOffered: () => false },
    });
    await g.exec();
    const names = namesOf(g.opts[0].tools);
    for (const n of want) assert.ok(names.includes(n), `${label}: ${n} restored`);
    for (const n of absent) assert.ok(!names.includes(n), `${label}: ${n} still held back`);
    assert.ok(names.includes('request_tools'));
    assert.deepEqual([...recoveryCall.categories].sort(), [...want].sort(), `${label}: the record now holds tool names`);
  }
});

// ── the request_tools entry of provider-tools ───────────────────────────────────────────────────

test('provider-tools: request_tools keeps its name; its text is a short static fallback', () => {
  const def = L('provider-tools').BUILTIN_TOOLS.request_tools;
  assert.ok(def && def.description.length < 400 && !/Available categories/.test(def.description));
  assert.deepEqual(Object.keys(def.parameters.properties), ['categories', 'tools']);
  assert.ok(!def.parameters.required || def.parameters.required.length === 0);
});

// ── the Claude client ───────────────────────────────────────────────────────────────────────────

const sdkChat = L('sdk-chat');
const { buildHubMcpServer } = sdkChat.__askUser;
const AGENT = 'zz_lazy_wiring_test';
function fakeRes() { return { events: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } }; }
async function hubServer(extraOpts = {}) {
  const made = [];
  const sdk = {
    tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }),
    createSdkMcpServer: (cfg) => { made.push(cfg); return cfg; },
  };
  const server = await buildHubMcpServer(AGENT, fakeRes(), sdk, extraOpts);
  return { server, marks: Object.fromEntries(server.tools.map(t => [t.name, !!(t.opts && t.opts.alwaysLoad)])) };
}
async function withSwitch(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(global, '__lazyToolsEnabled'); const old = global.__lazyToolsEnabled;
  if (value === undefined) delete global.__lazyToolsEnabled; else global.__lazyToolsEnabled = value;
  try { return await fn(); } finally { if (had) global.__lazyToolsEnabled = old; else delete global.__lazyToolsEnabled; }
}

test('Claude client, lazy on: no server-level mark, and a tool is marked only when it is up front', async () => {
  await withSwitch(undefined, async () => {
    const { server, marks } = await hubServer();
    assert.ok(!('alwaysLoad' in server), 'no server-level alwaysLoad');
    for (const n of ['recall', 'recall_context', 'read_memory', 'append_memory', 'record_write', 'consult_agent', 'ask_user', 'hand_off', 'for_owner', 'write_shared_memory']) assert.equal(marks[n], true, `${n} is up front`);
    for (const n of ['list_agents', 'spawn_workers', 'read_session_notes', 'hand_off_list', 'project', 'job_status', 'schedule_task', 'generate_image']) if (n in marks) assert.equal(marks[n], false, `${n} is deferred`);
    assert.ok('list_agents' in marks && 'job_status' in marks && 'hand_off_list' in marks, 'the deferred tools are still registered (the client shows their names)');
    assert.equal(marks.voice_interrupt_reminder, false, 'the reminder is up front only on a live call that needs it');
    const live = await hubServer({ voiceTurn: { moodStrip: true } });
    assert.equal(live.marks.voice_interrupt_reminder, true);
    // a mark is exactly { alwaysLoad: true } plus the concurrency hint where the tool has one
    assert.deepEqual(server.tools.find(t => t.name === 'ask_user').opts, { alwaysLoad: true });
  });
});

test('Claude client, lazy on: a tool the agent\'s own files name is up front; the marks do not depend on recent tools or on the message', async () => {
  await withSwitch(undefined, async () => {
    const ws = await L('agents').getAgentWorkspace(AGENT);
    fs.mkdirSync(ws, { recursive: true });
    const before = (await hubServer()).marks;
    // recent tools: a saved reply that used job_status and schedule_task
    const conv = path.join(ISO.data, 'conversations', `${AGENT}.jsonl`);
    fs.mkdirSync(path.dirname(conv), { recursive: true });
    fs.writeFileSync(conv, JSON.stringify({ role: 'assistant', content: 'done', ts: new Date().toISOString(), activity: [{ kind: 'tool', tool: 'job_status' }, { kind: 'tool', tool: 'schedule_task' }] }) + '\n');
    const withRecent = (await hubServer()).marks;
    assert.deepEqual(withRecent, before, 'a recent tool changes nothing');
    assert.equal(withRecent.job_status, false);
    fs.writeFileSync(path.join(ws, 'SOUL.md'), 'You watch background work. Use job_status and `project` when asked.');
    const named = (await hubServer()).marks;
    assert.equal(named.job_status, true, 'named in SOUL.md');
    assert.equal(named.project, true, '`project` in backticks counts');
    assert.equal(named.schedule_task, false);
    assert.equal(named.job_cancel, false, 'a name that merely starts the same does not');
    fs.writeFileSync(path.join(ws, 'SOUL.md'), 'The project status is fine.');   // the ordinary word is no hit
    assert.equal((await hubServer()).marks.project, false);
    fs.rmSync(ws, { recursive: true, force: true });
  });
});

test('Claude client, lazy on: a 200 KB TOOLS.md is decided per tool name, quickly, with the same result', async () => {
  await withSwitch(undefined, async () => {
    const ws = await L('agents').getAgentWorkspace(AGENT);
    fs.mkdirSync(ws, { recursive: true });
    await hubServer();   // warm-up: the first build loads the tool modules, which is not what is measured
    const filler = Array.from({ length: 18000 }, (_, i) => `word${i}`).join(' ');
    fs.writeFileSync(path.join(ws, 'TOOLS.md'), (filler + ' use job_status here. ').padEnd(200 * 1024, ' lorem'));
    const t0 = Date.now();
    const { marks } = await hubServer();
    const ms = Date.now() - t0;
    assert.ok(ms < 500, `finished in ${ms} ms`);
    assert.equal(marks.job_status, true);
    assert.equal(marks.schedule_task, false);
    assert.equal(marks.recall, true);
    fs.rmSync(ws, { recursive: true, force: true });
  });
});

test('Claude client, lazy off: exactly the definitions as before, the server-level mark included', async () => {
  await withSwitch(false, async () => {
    const { server, marks } = await hubServer();
    assert.equal(server.alwaysLoad, true, 'the server-level mark');
    assert.equal(marks.ask_user, true);
    assert.equal(marks.recall, true, 'recall kept the mark it had');
    assert.equal(marks.list_agents, false);
    assert.equal(marks.voice_interrupt_reminder, false);
    assert.equal(marks.hand_off_list, true, 'hand-off tools were marked each');
    assert.equal(marks.project, true);
  });
});

test('Claude client: the hands server (files, shell, web) keeps its server-level mark; the Codex collector gets the same tool list', async () => {
  const made = [];
  const sdk = { tool: (name, description, shape, handler, extras) => ({ name, extras }), createSdkMcpServer: (cfg) => { made.push(cfg); return cfg; } };
  const t = require('../lib/hub-tools').createHubTools({ log: () => {} });
  await withSwitch(undefined, async () => { sdkChat.buildHandsMcpServer(sdk, t, {}); });
  assert.equal(made[0].alwaysLoad, true);
  const bridge = require('../lib/codex-cli/bridge');
  await withSwitch(undefined, async () => {
    const on = await buildHubMcpServer(AGENT, fakeRes(), bridge.collectingSdk, {});
    assert.ok(on.tools.length > 5 && on.tools.every(x => typeof x.handler === 'function'));
  });
});
