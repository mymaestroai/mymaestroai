'use strict';
// Where package A (the task runner, lib/net/tasks.js, and sdk-chat's startNetTurn) meets package B (handleNetTurn, the
// restricted net turn): the real handler runs, with a stand-in model. Admission carries B's turn id, the reply streams,
// one turn per agent stays (409), and the turn's real usage reaches the spend settle (ruling R24).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-a-meets-b-');
const L = (p) => require(path.join(ISO.lib, p));
const WS = path.join(ISO.inst, 'workspaces');

const AGENTS = [{ name: 'kim', model: 'ollama/test-model', category: 'primary' }];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS));
for (const a of AGENTS) {
  fs.mkdirSync(path.join(WS, a.name), { recursive: true });
  fs.writeFileSync(path.join(WS, a.name, 'IDENTITY.md'), `# IDENTITY\nName: ${a.name}`);
  fs.writeFileSync(path.join(WS, a.name, 'SOUL.md'), `You are ${a.name}.`);
}
const SETTINGS = path.join(ISO.data, 'settings.json');
const setSettings = (on) => fs.writeFileSync(SETTINGS, JSON.stringify({ net: { enabled: on }, approvalsEnabled: false }, null, 1));
setSettings(true);
// the shares stand-in (package D's real module reads the data folder): kim is shared with link lnk1 at the answer level
fs.mkdirSync(path.join(ISO.lib, 'net'), { recursive: true });
fs.writeFileSync(path.join(ISO.lib, 'net', 'shares.js'), "'use strict';\nmodule.exports = { shareFor: (l, a) => (l === 'lnk1' && a === 'kim' ? { level: 'answer', knowledge: 'persona' } : null), getLink: (id) => ({ id, state: 'active' }), sharesOf: () => ({ limits: {} }) };\n");

// The model: replaces the gateway call before sdk-chat loads. Each reply ends with the provider's usage frame.
const gateway = L('gateway-client');
let script = [];
const sse = (...frames) => new Response(frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join(''));
const sayWithUsage = (text) => sse({ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, cost: 0.0042 } }, '[DONE]');
gateway.chatCompletionStream = async () => { const next = script.shift() || sayWithUsage('ok'); return typeof next === 'function' ? next() : next; };
gateway.chatCompletion = async () => ({ choices: [{ message: { content: 'x' } }] });
// The loopback below listens on a port the system assigns; the modules that read PORT when they load are loaded once it is
// known (a fixed or random port collided when several suites ran at once).
let sdkChat, createTasks;
const http = require('http');
const loopback = http.createServer((req, res) => {
  const svc = req.headers[L('auth').SERVICE_HEADER];
  let raw = '';
  req.on('data', d => { raw += d; });
  req.on('end', () => { sdkChat.handleChatStream(JSON.parse(raw), res, { service: svc === L('auth').SERVICE_TOKEN }).catch(() => { try { res.end(); } catch { /* gone */ } }); });
});
const listening = new Promise((resolve) => loopback.listen(0, '127.0.0.1', resolve)).then(() => {
  process.env.PORT = String(loopback.address().port);
  sdkChat = L('sdk-chat');
  createTasks = L('net/tasks').createTasks;
});
before(() => listening);
after(() => { loopback.close(); loopback.closeAllConnections(); });

const NET = (over = {}) => ({ linkId: 'lnk1', userId: 'u-link1', shareId: 's1', caller: 'robot at the shop', taskId: 't1', contextId: 'c1', level: 'answer', knowledge: 'persona', connectors: [], model: null, ...over });

test('startNetTurn through the real handleNetTurn: admitted carries the turn id, the reply streams, done has the text and the real usage (R24)', async () => {
  await listening;
  script = [sayWithUsage('Hello there')];
  const h = sdkChat.__net.startNetTurn({ agent: 'kim', message: 'Who are you?', net: NET() });
  const got = []; h.onDelta((c) => got.push(c));
  const adm = await h.admitted;
  assert.strictEqual(adm.ok, true, JSON.stringify(adm));
  assert.match(adm.turnId, /^kim-/);
  const d = await h.done;
  assert.strictEqual(d.ok, true);
  assert.strictEqual(d.text, 'Hello there');
  assert.strictEqual(got.join(''), 'Hello there');
  assert.ok(d.usage, 'the usage of the turn came back');
  assert.strictEqual(d.usage.inputTokens, 11);
  assert.strictEqual(d.usage.outputTokens, 7);
  assert.strictEqual(d.usage.costUsd, 0.0042);
  assert.strictEqual(d.usage.model, 'ollama/test-model');
  assert.strictEqual(sdkChat.__net.activeTurn('kim'), null, 'free again');
});

test('one turn per agent: while a net turn runs, activeTurn names it with its task id and a second start answers 409; personWaiting follows the owner waiters', async () => {
  await listening;
  let release; const gate = new Promise((r) => { release = r; });
  script = [async () => { await gate; return sayWithUsage('done'); }];
  const first = sdkChat.__net.startNetTurn({ agent: 'kim', message: 'one', net: NET() });
  const adm = await first.admitted;
  assert.strictEqual(adm.ok, true);
  assert.strictEqual(sdkChat.__net.activeTurn('kim').turnId, adm.turnId);
  assert.strictEqual(sdkChat.__net.activeTurn('kim').net.taskId, 't1', 'B keeps the task id on turn.net (A admits by it)');
  assert.strictEqual(sdkChat.__net.isBusy('kim'), true);
  const second = await sdkChat.__net.startNetTurn({ agent: 'kim', message: 'two', net: NET({ taskId: 't2' }) }).admitted;
  assert.deepStrictEqual([second.ok, second.status], [false, 409]);
  release(); await first.done;
  assert.strictEqual(sdkChat.__net.isBusy('kim'), false);
  const { ownerWaiters } = sdkChat.__turn;
  assert.strictEqual(sdkChat.__net.personWaiting('kim'), false);
  ownerWaiters.set('kim', [{ id: 'w1' }]);
  try { assert.strictEqual(sdkChat.__net.personWaiting('kim'), true); } finally { ownerWaiters.delete('kim'); }
});

function runner(over = {}) {
  const s = { reserves: [], settles: [] };
  const dataDir = fs.mkdtempSync(path.join(ISO.data, 'tasks-'));
  const deps = {
    ...sdkChat.__net,
    isOn: () => JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).net.enabled === true,
    getLink: (id) => ({ id, state: 'active' }), shareFor: (l, a) => (l === 'lnk1' && a === 'kim' ? { agent: a } : null), limitsFor: () => ({}),
    budget: {
      reserve: (a) => { s.reserves.push(a); return { ok: true, handle: { id: 'h' + s.reserves.length } }; },
      settle: (h, u) => { s.settles.push([h.id, u]); },
      estimate: ({ inputTokens, maxOutputTokens }) => ({ estTokens: inputTokens + maxOutputTokens, estCost: 0.5, paid: true }),
    },
    ...over,
  };
  return { t: createTasks({ dataDir, deps }), s };
}
const waitFor = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } return fn(); };

test('a task through the runner and the real net turn: completed with the reply; the spend settles once with the turn\'s real usage (R24), not the reservation', async () => {
  await listening;
  script = [sayWithUsage('Task answer')];
  const { t, s } = runner();
  const r = await t.start({ agent: 'kim', net: NET({ taskId: undefined }), message: 'Do the thing' });
  assert.strictEqual(r.state, 'working', JSON.stringify(r));
  const row = await waitFor(() => { const g = t.get(r.taskId, NET()); return g && g.state === 'completed' ? g : null; });
  assert.ok(row, 'the task completed');
  assert.strictEqual(row.result.text, 'Task answer');
  assert.strictEqual(s.reserves.length, 1);
  assert.strictEqual(s.settles.length, 1, 'settled exactly once');
  const u = s.settles[0][1];
  assert.strictEqual(u.inputTokens, 11);
  assert.strictEqual(u.outputTokens, 7);
  assert.strictEqual(u.costUsd, 0.0042, 'the provider\'s cost, so the rest of the reservation is released');
});

test('links switched off before the turn: B refuses it, the task fails and its reservation is released at zero (no work began)', async () => {
  await listening;
  const { t, s } = runner({ isOn: () => true });   // the runner still thinks links are on; B reads the setting itself
  setSettings(false);
  try {
    const r = await t.start({ agent: 'kim', net: NET({ taskId: undefined }), message: 'x' });
    assert.strictEqual(r.state, 'failed');
    assert.match(String(r.reason), /^refused_403$/);
    assert.deepStrictEqual(s.settles, [['h1', { inputTokens: 0, outputTokens: 0, costUsd: 0 }]]);
  } finally { setSettings(true); }
});

test('review r3: a live voice call refuses the net turn with 409 at registration (the call comes first; the queue policy applies)', async () => {
  await listening;
  const voiceCall = L('voice/call');
  const was = voiceCall.onCall;
  voiceCall.onCall = (a) => a === 'kim';
  try {
    const adm = await sdkChat.__net.startNetTurn({ agent: 'kim', message: 'x', net: NET() }).admitted;
    assert.deepStrictEqual([adm.ok, adm.status], [false, 409]);
    assert.strictEqual(sdkChat.__net.activeTurn('kim'), null, 'nothing registered');
  } finally { voiceCall.onCall = was; }
});

test('a local model\'s clean reply without a usage frame is reported at the hub\'s own count, not left to book the reservation', async () => {
  await listening;
  script = [sse({ choices: [{ delta: { content: 'no usage here' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]')];
  const d = await sdkChat.__net.startNetTurn({ agent: 'kim', message: 'x', net: NET() }).done;
  assert.strictEqual(d.ok, true);
  assert.ok(d.usage, 'kim runs on ollama/: the hub counts what was sent and received');
  assert.ok(d.usage.inputTokens > 0 && d.usage.inputTokens < 46000, `input ${d.usage.inputTokens}`);
  assert.ok(d.usage.outputTokens >= 1 && d.usage.outputTokens < 100, `output ${d.usage.outputTokens}`);
  // A paid model with no usage frame still books the reservation: test/net-a-meets-c.test.js (agent pat, openai/test-model).
});

test('review r3: two model calls, only the first with a cost: tokens are summed and no partial cost is reported', async () => {
  await listening;
  const callTool = (id, name, args, usage) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }, { choices: [], usage }, '[DONE]');
  const textNoCost = sse({ choices: [{ delta: { content: 'looked' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } }, '[DONE]');
  const shares = path.join(ISO.lib, 'net', 'shares.js');
  const before = fs.readFileSync(shares, 'utf8');
  fs.writeFileSync(shares, before.replace("{ level: 'answer', knowledge: 'persona' }", "{ level: 'look', knowledge: 'persona' }"));
  delete require.cache[shares];
  try {
    script = [callTool('c1', 'link_glob', { pattern: '*' }, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.01 }), textNoCost];
    const d = await sdkChat.__net.startNetTurn({ agent: 'kim', message: 'look around', net: NET({ level: 'look' }) }).done;
    assert.strictEqual(d.ok, true, JSON.stringify(d));
    assert.ok(d.usage, 'both calls reported tokens');
    assert.strictEqual(d.usage.inputTokens, 30);
    assert.strictEqual(d.usage.outputTokens, 5);
    assert.strictEqual(d.usage.costUsd, undefined, 'a cost from one call only is never reported as the whole');
  } finally { fs.writeFileSync(shares, before); delete require.cache[shares]; }
});

test('review r3: the reservation prices the share\'s serving model, and the turn is started with it (a changed share is refused, not run unpriced)', async () => {
  const { t, s } = runner({ shareFor: (l, a) => (l === 'lnk1' && a === 'kim' ? { agent: a, model: 'gateway/shared-model' } : null), startNetTurn: (args) => { s.started = args; return { admitted: Promise.resolve({ ok: false, status: 403, error: 'not_shared' }), done: Promise.resolve({ ok: false, text: '' }), onDelta() {} }; } });
  const r = await t.start({ agent: 'kim', net: NET({ taskId: undefined }), message: 'x' });
  assert.strictEqual(s.reserves[0].model, 'gateway/shared-model');
  assert.strictEqual(s.started.net.model, 'gateway/shared-model');
  assert.strictEqual(r.state, 'failed');
});

test('review r3: a turn never runs on another model than the one its spend was priced for: refused 409 model_changed; the same model runs', async () => {
  await listening;
  const adm = await sdkChat.__net.startNetTurn({ agent: 'kim', message: 'x', net: NET(), pricedModel: 'gateway/a-free-model' }).admitted;
  assert.deepStrictEqual([adm.ok, adm.status], [false, 409]);
  assert.match(String(adm.error), /model changed/i);
  script = [sayWithUsage('priced right')];
  const priced = await sdkChat.__net.modelOf('kim');   // what the runner prices with (the same lookup the turn makes)
  const h = sdkChat.__net.startNetTurn({ agent: 'kim', message: 'x', net: NET(), pricedModel: priced });
  const ok = await h.admitted;
  assert.strictEqual(ok.ok, true, `${priced}: ${JSON.stringify(ok)}`);
  assert.strictEqual((await h.done).text, 'priced right');
});

test('review r3: a call that reports only input tokens is incomplete: no usage is reported (the reservation is booked)', async () => {
  await listening;
  script = [sse({ choices: [{ delta: { content: 'half' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 5 } }, '[DONE]')];
  const d = await sdkChat.__net.startNetTurn({ agent: 'kim', message: 'x', net: NET() }).done;
  assert.strictEqual(d.ok, true);
  assert.strictEqual(d.usage, undefined);
});

test('source: startNetTurn still refuses a started turn that is not this task\'s net turn (B always marks its own: kept as a fail-closed check)', () => {
  const SRC = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  const start = SRC.indexOf('function startNetTurn(');
  const body = SRC.slice(start, SRC.indexOf('\n}\n', start));
  assert.ok(/t && t\.net && t\.net\.taskId === net\.taskId && t\.turnId/.test(body), 'admitted only when the registered turn carries this task id');
  assert.ok(/notOurs = true;[\s\S]{0,200}abortController\.abort\(\)[\s\S]{0,120}error: 'not_a_net_turn'/.test(body), 'anything else is aborted and reported not_a_net_turn');
});
