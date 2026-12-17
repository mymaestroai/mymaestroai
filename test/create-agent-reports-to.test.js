'use strict';
// create_agent's optional reports_to: the new agent is saved already reporting to that agent, checked by the same rule as team_set and
// the agent card (ui-teams checkReportsTo); a bad boss refuses the create and nothing is made. lib/ comes from a throwaway install.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('create-agent-reports-to-');

const M = 'claude-sdk/claude-sonnet-5-5';
const AGENTS = [
  { name: 'lead-a', display: 'Lead A', model: M, category: 'primary', lead: true },
  { name: 'helper-a', display: 'Helper A', model: M, category: 'worker', reportsTo: 'lead-a' },
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS, null, 2));

const L = (p) => require(path.join(ISO.lib, p));
const sdkChat = L('sdk-chat');
const { buildHubMcpServer } = sdkChat.__moduleTurn;

const fakeRes = () => ({ events: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } });
const fakeSdk = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };
const disk = () => JSON.parse(fs.readFileSync(path.join(ISO.data, 'agents.json'), 'utf8'));
const agentFiles = { 'SOUL.md': '# Soul', 'IDENTITY.md': '# Identity', 'USER.md': '# User', 'TOOLS.md': '# Tools' };
const files = { soul_md: '# Soul', identity_md: '# Identity', user_md: '# User', tools_md: '# Tools' };

async function createTool() {
  const srv = await buildHubMcpServer('lead-a', fakeRes(), fakeSdk, {});
  const t = srv.tools.find(x => x.name === 'create_agent');
  assert.ok(t, 'create_agent offered');
  return t;
}
const textOf = (r) => (r && r.content ? r.content.map(c => c.text).join('') : String(r));

test('a valid reports_to saves reportsTo in the same create and the result says so', async () => {
  const t = await createTool();
  const out = textOf(await t.handler({ name: 'helper_b', category: 'worker', reports_to: 'lead-a', ...files }));
  assert.match(out, /created/);
  assert.match(out, /reports to lead-a/);
  assert.strictEqual(disk().find(a => a.name === 'helper_b').reportsTo, 'lead-a');
});

test('without reports_to nothing is attached and the result does not mention it', async () => {
  const t = await createTool();
  const out = textOf(await t.handler({ name: 'loner', category: 'worker', ...files }));
  assert.doesNotMatch(out, /reports to/);
  assert.strictEqual(disk().find(a => a.name === 'loner').reportsTo, undefined);
});

test('an unknown boss refuses the create and nothing is made', async () => {
  const t = await createTool();
  const before = disk().length;
  const out = textOf(await t.handler({ name: 'orphan', category: 'worker', reports_to: 'nobody', ...files }));
  assert.strictEqual(out, "There's no agent called nobody to report to. Pick one from the Teams list.");
  assert.strictEqual(disk().length, before);
  assert.ok(!disk().some(a => a.name === 'orphan'));
  assert.ok(!fs.existsSync(path.join(ISO.inst, 'workspaces', 'orphan')), 'no workspace folder');
});

test('an agent cannot report to itself', async () => {
  const t = await createTool();
  const out = textOf(await t.handler({ name: 'selfish', category: 'worker', reports_to: 'selfish', ...files }));
  assert.strictEqual(out, "There's no agent called selfish to report to. Pick one from the Teams list.");   // the new name does not exist yet, so the unknown-boss sentence comes first
  assert.ok(!disk().some(a => a.name === 'selfish'));
});

test('a main agent (primary) is refused a boss, as on the agent card', async () => {
  const t = await createTool();
  const out = textOf(await t.handler({ name: 'mainone', category: 'primary', reports_to: 'lead-a', ...files }));
  assert.match(out, /Failed to create agent/);
  assert.ok(!disk().some(a => a.name === 'mainone'));
});

test('the same validator as team_set and the agent card is used (agents.js createAgent -> ui-teams checkReportsTo)', async () => {
  const ag = L('agents');
  // a boss of another owner: refused exactly as checkReportsTo says
  const list = [...disk(), { name: 'member-boss', category: 'primary', owner: 'u_9' }];
  fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(list));
  const direct = L('ui-teams').checkReportsTo('newbie', 'member-boss', [...list, { name: 'newbie', category: 'worker' }], new Set());
  assert.match(direct, /belongs to someone else/);
  const r = await ag.createAgent('newbie', M, '', null, 'worker', null, { reportsTo: 'member-boss', files: agentFiles });
  assert.strictEqual(r.success, false);
  assert.strictEqual(r.error, `reportsTo: ${direct}`);
  assert.ok(!disk().some(a => a.name === 'newbie'));
  // a member-owned agent under an admin-side boss: refused the same way
  const r2 = await ag.createAgent('u9_kid', M, '', null, 'worker', 'u_9', { reportsTo: 'lead-a', files: agentFiles });
  assert.strictEqual(r2.success, false);
  assert.match(r2.error, /belongs to someone else/);
  assert.ok(!disk().some(a => a.name === 'u9_kid'));
});

test('every create_agent tool path lists reports_to in its schema', async () => {
  const srv = await buildHubMcpServer('lead-a', fakeRes(), fakeSdk, {});
  const mcp = srv.tools.find(x => x.name === 'create_agent');
  assert.ok(mcp.shape.reports_to, 'MCP server (Claude and Codex clients)');
  assert.match(mcp.shape.reports_to.description, /existing agent this one reports to/);
  // The Codex client reaches the same tool through the bridge, which lists every field of this schema.
  const bridge = L('codex-cli/bridge');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-to-bridge-'));
  const reg = bridge.register('lead-a', srv.tools, { url: 'http://127.0.0.1:1', dir });
  try {
    const listed = bridge.listTools(bridge._sessions.get(reg.token)).find(t => t.name === 'create_agent');
    assert.strictEqual(listed.inputSchema.properties.reports_to.type, 'string');
    assert.ok(!listed.inputSchema.required.includes('reports_to'), 'optional');
  } finally { reg.release(); fs.rmSync(dir, { recursive: true, force: true }); }
});
