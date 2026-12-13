'use strict';
// One level only: an agent that is itself being consulted (consultationDepth >= 1) does not consult a third agent, on all three tool
// paths (gateway tool loop, Claude-client MCP tools, Codex bridge). The shared check is lib/consult-depth. An answer call
// (consult_id + answer) starts no consultation and goes through at any depth.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('consult-depth-');
const TARGET = 'agent-t', TARGET2 = 'agent-t2', TARGET3 = 'agent-t3', CALLER = 'agent-c';
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([TARGET, TARGET2, TARGET3].map(name => ({ name, model: 'claude-sdk/default', display: name, category: 'primary' }))));

let server, sdkChat, T, bc, bridge, depthLib;
const starts = [];
const strip = (m) => m.replace(/^\[Consultation from agent "[^"]*"\]\n\n/, '').replace(/^\[This request was sent at[^\]]*\]\n\n/, '');
const gwTool = (agent, depth) => sdkChat.__forOwner.getWorkspaceTools(agent, null, depth).find(t => t.name === 'consult_agent');
const mcpTool = async (agent, depth) => (await sdkChat.__settingsTool.buildHubMcpServer(agent, null, bridge.collectingSdk, { consultationDepth: depth })).tools.find(t => t.name === 'consult_agent');
/** The Codex path: the same tools registered with the bridge and called the way the bridge's HTTP route calls them. */
async function codexCall(agent, depth, args) {
  const tools = (await sdkChat.__settingsTool.buildHubMcpServer(agent, null, bridge.collectingSdk, { consultationDepth: depth })).tools;
  const reg = bridge.register(agent, tools, { url: 'http://127.0.0.1:1', dir: path.join(ISO.data, 'bridge-test') });
  try { return (await bridge.callTool(bridge._sessions.get(reg.token), 'consult_agent', args)).content[0].text; } finally { reg.release(); }
}
const idOf = (text) => (/consult id (cb-[0-9a-f]{10})/.exec(text) || [])[1];
const consult = (from, target, message) => sdkChat.consultViaHub(target, message, `w-${Math.random().toString(16).slice(2)}`, null, from, {});

async function boot() {
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  process.env.PORT = String(port);
  bc = require(path.join(ISO.lib, 'behaviour-changes'));
  bc.isOn = (id) => id === 'consult-ask-back';
  sdkChat = require(path.join(ISO.lib, 'sdk-chat'));
  bridge = require(path.join(ISO.lib, 'codex-cli', 'bridge'));
  depthLib = require(path.join(ISO.lib, 'consult-depth'));
  T = sdkChat.__turn;
  T.setTestStreamer(async ({ agent, res, message: full }) => {
    const message = strip(full);
    const t = T.turnRegistry.get(agent);
    const origin = t && t.origin ? t.origin : {};
    starts.push({ agent, message });
    if (origin.kind !== 'consultation') return;
    const say = (s) => T.sendSSE(res, T.makeChunk(s, 'm'));
    if (/^\[Answer from agent/.test(message)) return say('final: ' + message.split('\n')[1]);
    if (message.startsWith('ask:')) { sdkChat.__askBack.run(agent, message.slice(4), 1); return say('asking'); }
    return say('quick answer');
  });
  const hubAuth = require(path.join(ISO.lib, 'auth'));
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      await sdkChat.handleChatStream(JSON.parse(raw || '{}'), res, { service: !!req.headers[hubAuth.SERVICE_HEADER], person: false });
      if (!res.writableEnded) res.end();
    });
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
}
after(() => { try { T.setTestStreamer(null); } catch {} try { server.close(); server.closeAllConnections && server.closeAllConnections(); } catch {} });

test('boot', async () => { await boot(); });

test('the shared check: refuses at depth 1 and more, allows depth 0, hand-off turns and answer calls', () => {
  const { consultDepthRefusal, REFUSAL } = depthLib;
  assert.match(REFUSAL, /^\[BLOCKED\] Cannot consult another agent from within a consultation\. Only the original agent can spawn workers\. Complete your task with the tools you have\.$/);
  assert.strictEqual(consultDepthRefusal({ depth: 1, input: { agent: 'x', prompt: 'hi' } }), REFUSAL);
  assert.strictEqual(consultDepthRefusal({ depth: 2, input: { agent: 'x', prompt: 'hi' } }), REFUSAL);
  assert.strictEqual(consultDepthRefusal({ depth: 1, input: { agent: 'x', consult_id: 'cb-1', answer: '' } }), REFUSAL, 'an empty answer is not an answer call');
  assert.strictEqual(consultDepthRefusal({ depth: 0, input: { agent: 'x', prompt: 'hi' } }), '');
  assert.strictEqual(consultDepthRefusal({ depth: 1, handOff: true, input: { agent: 'x', prompt: 'hi' } }), '');
  assert.strictEqual(consultDepthRefusal({ depth: 1, input: { agent: 'x', consult_id: 'cb-1', answer: 'yes' } }), '');
  assert.strictEqual(consultDepthRefusal(), '');
});

test('gateway: a consulted agent is refused, depth 0 is allowed, the answer call is allowed at depth 1', async () => {
  starts.length = 0;
  const refused = await gwTool(CALLER, 1).handler({ agent: TARGET, prompt: 'help' });
  assert.strictEqual(refused, depthLib.REFUSAL);
  assert.ok(!starts.some(s => s.agent === TARGET), 'no turn was started for the third agent');
  assert.strictEqual(await gwTool(CALLER, 0).handler({ agent: TARGET, prompt: 'help' }), 'quick answer');
  const id = idOf(await consult(CALLER, TARGET2, 'ask:Which year?'));
  assert.ok(id);
  assert.strictEqual(await gwTool(CALLER, 1).handler({ agent: TARGET2, consult_id: id, answer: '2027' }), 'final: 2027');
});

test('Claude client (MCP tools): a consulted agent is refused, depth 0 is allowed, the answer call is allowed at depth 1', async () => {
  starts.length = 0;
  const refused = await (await mcpTool(CALLER, 1)).handler({ agent: TARGET, prompt: 'help' });
  assert.deepStrictEqual(refused, { content: [{ type: 'text', text: depthLib.REFUSAL }] });
  assert.ok(!starts.some(s => s.agent === TARGET), 'no turn was started for the third agent');
  assert.deepStrictEqual(await (await mcpTool(CALLER, 0)).handler({ agent: TARGET, prompt: 'help' }), { content: [{ type: 'text', text: 'quick answer' }] });
  const id = idOf(await consult(CALLER, TARGET3, 'ask:Which year?'));
  assert.ok(id);
  assert.deepStrictEqual(await (await mcpTool(CALLER, 1)).handler({ agent: TARGET3, consult_id: id, answer: '2028' }), { content: [{ type: 'text', text: 'final: 2028' }] });
});

test('Codex (bridge): a consulted agent is refused, depth 0 is allowed, the answer call is allowed at depth 1', async () => {
  starts.length = 0;
  assert.strictEqual(await codexCall(CALLER, 1, { agent: TARGET, prompt: 'help' }), depthLib.REFUSAL);
  assert.ok(!starts.some(s => s.agent === TARGET), 'no turn was started for the third agent');
  assert.strictEqual(await codexCall(CALLER, 0, { agent: TARGET, prompt: 'help' }), 'quick answer');
  const id = idOf(await consult(CALLER, TARGET, 'ask:Which year?'));
  assert.ok(id);
  assert.strictEqual(await codexCall(CALLER, 1, { agent: TARGET, consult_id: id, answer: '2029' }), 'final: 2029');
});

// ---- spawn_workers and schedule_task while answering a consult ----
const toolOf = (name) => (agent, depth) => sdkChat.__forOwner.getWorkspaceTools(agent, null, depth).find(t => t.name === name);
const mcpToolOf = async (name, agent, depth) => (await sdkChat.__settingsTool.buildHubMcpServer(agent, null, bridge.collectingSdk, { consultationDepth: depth })).tools.find(t => t.name === name);
async function codexCallTool(name, agent, depth, args) {
  const tools = (await sdkChat.__settingsTool.buildHubMcpServer(agent, null, bridge.collectingSdk, { consultationDepth: depth })).tools;
  const reg = bridge.register(agent, tools, { url: 'http://127.0.0.1:1', dir: path.join(ISO.data, 'bridge-test') });
  try { return (await bridge.callTool(bridge._sessions.get(reg.token), name, args)).content[0].text; } finally { reg.release(); }
}
const textOf = (r) => (r && r.content ? r.content[0].text : r);
const HAND_OFF_ID = 'ho-0123abcd';
// each path as (name, depth, args) -> the tool's text
const PATHS = {
  gateway: async (name, depth, args, agent = CALLER) => textOf(await toolOf(name)(agent, depth).handler(args)),
  'Claude MCP': async (name, depth, args, agent = CALLER) => textOf(await (await mcpToolOf(name, agent, depth)).handler(args)),
  Codex: (name, depth, args, agent = CALLER) => codexCallTool(name, agent, depth, args),
};
const NO_WORKERS = { workers: [] };                       // reaches spawn_workers' own checks without starting anything
const BAD_WHEN = { when: 'not a time', prompt: 'x' };       // reaches schedule_task's own parsing, which refuses it

test('the shared spawn check: refuses at depth 1 and more with the gateway words, allows depth 0 and hand-off turns', () => {
  const { spawnDepthRefusal, SPAWN_REFUSAL } = depthLib;
  assert.strictEqual(SPAWN_REFUSAL, '[BLOCKED] Workers cannot spawn further workers. Complete the task with the tools you have.');
  assert.strictEqual(spawnDepthRefusal({ depth: 1 }), SPAWN_REFUSAL);
  assert.strictEqual(spawnDepthRefusal({ depth: 2, handOff: false }), SPAWN_REFUSAL);
  assert.strictEqual(spawnDepthRefusal({ depth: 0 }), '');
  assert.strictEqual(spawnDepthRefusal({ depth: 1, handOff: true }), '');
  assert.strictEqual(spawnDepthRefusal(), '');
});

test('the shared schedule check: another agent is refused at depth 1 and more; self, nobody named, depth 0 and hand-off turns are not', () => {
  const { scheduleDepthRefusal, SCHEDULE_REFUSAL } = depthLib;
  assert.strictEqual(SCHEDULE_REFUSAL, 'While answering a consult you can schedule only your own tasks.');
  assert.strictEqual(scheduleDepthRefusal({ depth: 1, caller: 'a', input: { agent: 'b' } }), SCHEDULE_REFUSAL);
  assert.strictEqual(scheduleDepthRefusal({ depth: 2, caller: 'a', input: { agent: 'b' } }), SCHEDULE_REFUSAL);
  assert.strictEqual(scheduleDepthRefusal({ depth: 1, caller: 'Agent-A', input: { agent: '  agent-a ' } }), '', 'self, compared case-insensitively after trim');
  assert.strictEqual(scheduleDepthRefusal({ depth: 1, caller: 'a', input: { agent: '' } }), '');
  assert.strictEqual(scheduleDepthRefusal({ depth: 1, caller: 'a', input: { agent: '   ' } }), '');
  assert.strictEqual(scheduleDepthRefusal({ depth: 1, caller: 'a', input: {} }), '');
  assert.strictEqual(scheduleDepthRefusal({ depth: 1, caller: 'a' }), '');
  assert.strictEqual(scheduleDepthRefusal({ depth: 0, caller: 'a', input: { agent: 'b' } }), '');
  assert.strictEqual(scheduleDepthRefusal({ depth: 1, handOff: true, caller: 'a', input: { agent: 'b' } }), '');
  assert.strictEqual(scheduleDepthRefusal(), '');
});

for (const [label, call] of Object.entries(PATHS)) {
  test(`${label}: spawn_workers is refused at depth 1, allowed at depth 0, and in a hand-off turn behaves as at depth 0`, async () => {
    assert.strictEqual(await call('spawn_workers', 1, NO_WORKERS), depthLib.SPAWN_REFUSAL);
    assert.strictEqual(await call('spawn_workers', 2, NO_WORKERS), depthLib.SPAWN_REFUSAL);
    assert.notStrictEqual(await call('spawn_workers', 0, NO_WORKERS), depthLib.SPAWN_REFUSAL);
    T.handOffTurnAgents.set(CALLER, HAND_OFF_ID);
    try { assert.notStrictEqual(await call('spawn_workers', 1, NO_WORKERS), depthLib.SPAWN_REFUSAL); }
    finally { T.handOffTurnAgents.delete(CALLER); }
    assert.strictEqual(await call('spawn_workers', 1, NO_WORKERS), depthLib.SPAWN_REFUSAL, 'the hand-off mark is gone with the turn');
  });

  test(`${label}: schedule_task with an agent that is not a name is refused at depth 0 and 1 and never reaches the scheduler; depth 1 passes the caller's own name`, async () => {
    const st = require(path.join(ISO.lib, 'scheduled-tasks'));
    const real = st.runTool, seen = [];
    st.runTool = (...a) => { seen.push(a[3]); return 'stub-ok'; };
    try {
      for (const depth of [0, 1]) for (const bad of [['other'], { name: 'other' }, 7]) {
        const out = await call('schedule_task', depth, { ...BAD_WHEN, agent: bad });
        // the Codex bridge checks the argument types itself first (its own refusal); the other two paths use the shared words
        if (label === 'Codex') assert.match(out, new RegExp(`^(${depthLib.SCHEDULE_ARG_REFUSAL.replace(/\./g, '\\.')}|Invalid arguments for schedule_task: agent:)`), `depth ${depth}, ${JSON.stringify(bad)}`);
        else assert.strictEqual(out, depthLib.SCHEDULE_ARG_REFUSAL, `depth ${depth}, ${JSON.stringify(bad)}`);
      }
      assert.strictEqual(depthLib.SCHEDULE_ARG_REFUSAL, 'The agent for a scheduled task must be given as a name.');
      assert.strictEqual(seen.length, 0, 'the scheduler was never called');
      assert.strictEqual(await call('schedule_task', 1, { ...BAD_WHEN, agent: CALLER.toUpperCase() }), 'stub-ok');
      assert.strictEqual(await call('schedule_task', 1, { ...BAD_WHEN }), 'stub-ok');
      // the scheduler gets no agent argument, so it targets the trusted requester (the caller's exact name), never the raw text
      for (const a of seen) assert.ok(!('agent' in a) || a.agent === CALLER, `the scheduler's agent is the caller or unset: ${JSON.stringify(a)}`);
      assert.strictEqual(seen.length, 2);
      await call('schedule_task', 0, { ...BAD_WHEN, agent: TARGET });
      assert.strictEqual(seen[2].agent, TARGET, 'depth 0 passes the argument through');
    } finally { st.runTool = real; }
  });

  test(`${label}: schedule_task at depth 1 refuses another agent, lets its own tasks reach the scheduler; depth 0 and hand-off turns unchanged`, async () => {
    const REF = depthLib.SCHEDULE_REFUSAL;
    assert.strictEqual(await call('schedule_task', 1, { ...BAD_WHEN, agent: TARGET }), REF);
    assert.strictEqual(await call('schedule_task', 1, { ...BAD_WHEN, agent: `  ${TARGET.toUpperCase()} ` }), REF);
    for (const own of [{}, { agent: '' }, { agent: CALLER }, { agent: ` ${CALLER.toUpperCase()} ` }]) {
      const out = await call('schedule_task', 1, { ...BAD_WHEN, ...own });
      assert.notStrictEqual(out, REF, `own task ${JSON.stringify(own)} is not refused by the depth rule`);
      assert.match(out, /^\[schedule_task error\]/, 'it reached the scheduler\'s own checks');
    }
    assert.notStrictEqual(await call('schedule_task', 0, { ...BAD_WHEN, agent: TARGET }), REF, 'depth 0 is unchanged');
    T.handOffTurnAgents.set(CALLER, HAND_OFF_ID);
    try { assert.notStrictEqual(await call('schedule_task', 1, { ...BAD_WHEN, agent: TARGET }), REF, 'a hand-off turn is unchanged'); }
    finally { T.handOffTurnAgents.delete(CALLER); }
  });
}
