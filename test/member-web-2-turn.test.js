'use strict';
// Member web, part 2, through the real turn path (sdkChat.handleChatStream -> streamViaSdk) with a stand-in Claude client:
// which search tools a member's agent gets. The captured options are what the client would have been started with.
// Nothing real is touched: lib/ is a throwaway install, the box (Docker) is a stand-in on the sandbox object.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('member-web-2-turn-iso-');
const L = (p) => require(path.join(ISO.lib, p));
L('model-discovery').runDiscovery = async () => ({});

// The stand-in client: query() captures the options and ends the turn; tool() / createSdkMcpServer() record the hub server's tool names.
let captured = null;
const loader = L('sdk-loader');
loader.loadSdk = async () => ({
  query: ({ options }) => { captured = options; return (async function* () { yield { type: 'result', subtype: 'success', session_id: 's1', usage: {} }; })(); },
  tool: (name, desc, schema, fn) => ({ name, fn }),
  createSdkMcpServer: (o) => ({ type: 'sdk', name: o.name, instance: {}, toolNames: (o.tools || []).map((t) => t.name) }),
});

// The box: no Docker. A stand-in on the sandbox object handsForTurn reads (available / ensure / exec / mountsFor).
const sb = L('sandbox').getSandbox();
let boxState = 'running';   // 'running' | 'withheld'
sb.available = async () => boxState === 'running';
sb.ensure = async () => 'hub-agent-stand-in';
sb.exec = async () => ({ stdout: '', stderr: '', code: 0 });
sb.mountsFor = () => [];
sb.containerName = (a) => `hub-agent-${a.name}`;

const sdkChat = L('sdk-chat');

const A = {
  boxed: 'zz_mw2_boxed_member', boxedDeny: 'zz_mw2_boxed_member_deny', withheld: 'zz_mw2_withheld_member',
  lead: 'zz_mw2_lead', unboxed: 'zz_mw2_unboxed_member',
};
const MEMBER = 'zz_mw2_member_id';   // not an admin: the users file below lists it as a member (the auth store is the isolated install's own)
const base = (name, extra = {}) => ({ name, displayName: name, model: 'claude-sdk/claude-sonnet-5-5', ...extra });
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });
// member-fail-closed: with no readable users.json a member's agent is refused the web, so the isolated install gets an accounts file
// that lists the member (no grants: the role defaults apply) and one admin.
fs.writeFileSync(path.join(ISO.data, 'users.json'), JSON.stringify({ version: 1, invites: [], users: [
  { id: 'zz_mw2_admin_id', login: 'owner@example.com', name: 'Owner', role: 'admin' },
  { id: MEMBER, login: 'sam@example.com', name: 'Sam', role: 'member' },
] }));
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  base(A.boxed, { owner: MEMBER, sandbox: 'container' }),
  base(A.boxedDeny, { owner: MEMBER, sandbox: 'container', policy: { overrides: { web: 'deny' } } }),
  base(A.withheld, { owner: MEMBER, sandbox: 'container' }),
  base(A.lead, { lead: true, sandbox: 'container' }),
  base(A.unboxed, { owner: MEMBER, sandbox: 'off', tools: 'hub' }),
]));

function browserRes() { return { writableEnded: false, destroyed: false, written: [], on() {}, writeHead() {}, write(s) { this.written.push(s); return true; }, end() { this.writableEnded = true; } }; }
async function turn(agent, state = 'running') {
  boxState = state; captured = null;
  await sdkChat.handleChatStream({ agent, message: 'x' }, browserRes(), { person: true, userId: MEMBER });
  assert.ok(captured, `the client was started for ${agent}`);
  return captured;
}
const has = (list, t) => Array.isArray(list) && list.includes(t);

test('1. boxed member agent, web allowed: client keeps WebSearch only; hub server has no WebSearch', async () => {
  const o = await turn(A.boxed);
  assert.ok(Array.isArray(o.tools), 'boxed client built-ins are an allow-list');
  assert.ok(has(o.tools, 'WebSearch'), 'client WebSearch kept');
  for (const t of ['WebFetch', 'Bash', 'Read']) assert.ok(!has(o.tools, t), `${t} is not a client built-in`);
  assert.ok(has(o.allowedTools, 'WebSearch'), 'allowedTools has WebSearch');
  assert.ok(!has(o.disallowedTools, 'WebSearch'), 'WebSearch not disallowed');
  assert.ok(has(o.disallowedTools, 'WebFetch'), 'client WebFetch stays disallowed');
  assert.ok(o.mcpServers.hub, 'the hub server is built');
  assert.ok(!has(o.mcpServers.hub.toolNames, 'WebSearch'), 'hub server built without WebSearch');
  assert.ok(has(o.mcpServers.hub.toolNames, 'WebFetch'), 'hub server keeps WebFetch');
});

test('2. same agent with web refused (agent override): no client WebSearch; hub server keeps WebSearch', async () => {
  const o = await turn(A.boxedDeny);
  assert.ok(Array.isArray(o.tools) && !has(o.tools, 'WebSearch'), 'no client WebSearch');
  assert.ok(has(o.disallowedTools, 'WebSearch'), 'WebSearch disallowed');
  assert.ok(!has(o.allowedTools, 'WebSearch'), 'not allowed as a client tool');
  assert.ok(has(o.mcpServers.hub.toolNames, 'WebSearch'), 'hub server keeps WebSearch (it answers with the refusal)');
});

test('3. lead agent in a box: as before, no client WebSearch, hub server keeps it', async () => {
  const o = await turn(A.lead);
  assert.deepStrictEqual(o.tools, ['ToolSearch']);
  assert.ok(has(o.disallowedTools, 'WebSearch'));
  assert.ok(has(o.mcpServers.hub.toolNames, 'WebSearch'));
});

test('4. boxed member whose box is withheld: client WebSearch kept; extra hub tools are WebFetch only', async () => {
  const o = await turn(A.withheld, 'withheld');
  assert.ok(has(o.tools, 'WebSearch'), 'client WebSearch kept');
  assert.ok(!has(o.disallowedTools, 'WebSearch'));
  assert.ok(has(o.allowedTools, 'WebSearch'));
  assert.ok(has(o.disallowedTools, 'WebFetch'));
  assert.ok(has(o.mcpServers.hub.toolNames, 'WebFetch'), 'extra hub tools contain WebFetch');
  assert.ok(!has(o.mcpServers.hub.toolNames, 'WebSearch'), 'and not WebSearch');
  assert.deepStrictEqual(o.mcpServers.hub.toolNames, ['WebFetch']);
});

test('5. unboxed member agent on the hub tools: no client WebSearch, hub WebSearch kept', async () => {
  const o = await turn(A.unboxed);
  assert.ok(!has(o.tools, 'WebSearch'), 'no client WebSearch (tools undefined or a preset)');
  assert.ok(has(o.disallowedTools, 'WebSearch'));
  assert.ok(!has(o.allowedTools, 'WebSearch'));
  assert.ok(has(o.mcpServers.hub.toolNames, 'WebSearch'), 'hub WebSearch kept');
});
