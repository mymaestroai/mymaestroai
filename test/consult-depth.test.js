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
