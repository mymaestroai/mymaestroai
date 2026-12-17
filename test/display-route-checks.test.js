'use strict';
// The agent settings screen's rename + icon routes (server.js POST /api/agents/:name/display and /icon) go through
// lib/agents.js setAgentDisplay / setAgentIcon. setAgentDisplay now validates with checkShownName (the same rules as
// create_agent), so a too-long or duplicated shown name is refused in whole, never cut.
// Setup copied from test/unit-agents.test.js: lib/ + package.json copied into a fresh temp "hub" dir (data-guard), gateway-client stubbed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const REAL_LIB = path.join(__dirname, '..', 'lib');
const REAL_ROOT = path.join(__dirname, '..');
const roots = [];
const saved = { mem: process.env.HUB_MEMORY_DB, auth: process.env.HUB_AUTH_DIR };

function load({ agents } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'display-route-'));
  roots.push(root);
  const hub = path.join(root, 'hub');
  fs.mkdirSync(path.join(root, 'share'));
  fs.cpSync(REAL_LIB, path.join(hub, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(REAL_ROOT, 'package.json'), path.join(hub, 'package.json'));
  fs.symlinkSync(path.join(REAL_ROOT, 'node_modules'), path.join(hub, 'node_modules'));
  fs.mkdirSync(path.join(hub, 'data'), { recursive: true });
  if (agents !== undefined) fs.writeFileSync(path.join(hub, 'data', 'agents.json'), JSON.stringify(agents));
  process.env.HUB_MEMORY_DB = path.join(hub, 'data', 'memory.db');
  process.env.HUB_AUTH_DIR = path.join(hub, 'data');
  const gw = new Module(path.join(hub, 'lib', 'gateway-client.js'));
  gw.filename = gw.id; gw.loaded = true;
  gw.exports = { listModels: async () => ['claude-sdk/x'], chatCompletion: async () => ({} ) };
  require.cache[gw.id] = gw;
  const ag = require(path.join(hub, 'lib', 'agents.js'));
  ag.__archive.configure({ sandbox: () => ({ retire: async () => ({ result: 'no Docker here' }), remove: async () => {} }), isBoxed: () => false, log: () => {} });
  const readJson = () => JSON.parse(fs.readFileSync(path.join(hub, 'data', 'agents.json'), 'utf8'));
  return { ag, hub, readJson };
}
test.after(() => {
  for (const [k, v] of [['HUB_MEMORY_DB', saved.mem], ['HUB_AUTH_DIR', saved.auth]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

test('a name longer than 40 characters is refused with checkShownName\'s words, not cut', async () => {
  const a = load({ agents: [{ name: 'dave', display: 'Old' }] });
  const r = await a.ag.setAgentDisplay('dave', 'x'.repeat(50));
  assert.strictEqual(r.success, false);
  assert.match(r.error, /^display name: 1 to 40 characters, /);
  assert.ok(!r.error.includes('x'.repeat(40)), 'the long value is not echoed back cut to 40');
  assert.strictEqual(a.readJson()[0].display, 'Old', 'nothing saved');
});

test('a name another agent of the same owner is already shown as is refused', async () => {
  const a = load({ agents: [{ name: 'one', owner: 'u_9', display: 'Dana' }, { name: 'two', owner: 'u_9' }] });
  const r = await a.ag.setAgentDisplay('two', 'Dana');
  assert.strictEqual(r.success, false);
  assert.match(r.error, /another agent is already shown as "Dana"/);
  assert.strictEqual(a.readJson().find(x => x.name === 'two').display, undefined, 'nothing saved');
  // an agent of a different owner may take the same shown name
  const b = load({ agents: [{ name: 'one', owner: 'u_9', display: 'Dana' }, { name: 'two', owner: 'u_10' }] });
  assert.deepStrictEqual(await b.ag.setAgentDisplay('two', 'Dana'), { success: true, display: 'Dana' });
});

test('a normal new name saves', async () => {
  const a = load({ agents: [{ name: 'dave', display: 'Old' }] });
  assert.deepStrictEqual(await a.ag.setAgentDisplay('dave', 'Dave the Great'), { success: true, display: 'Dave the Great' });
  assert.strictEqual(a.readJson()[0].display, 'Dave the Great');
  // an empty value keeps today\'s behaviour: reset to the capitalised name
  assert.deepStrictEqual(await a.ag.setAgentDisplay('dave', '   '), { success: true, display: 'Dave' });
  assert.strictEqual(a.readJson()[0].display, 'Dave');
});

test('the icon route refuses two emoji', async () => {
  const a = load({ agents: [{ name: 'dave' }] });
  const r = await a.ag.setAgentIcon('dave', '\u{1F916}\u{1F916}');
  assert.strictEqual(r.success, false);
  assert.match(r.error, /An icon is a single emoji/);
  const good = await a.ag.setAgentIcon('dave', '\u{1F916}');
  assert.deepStrictEqual(good, { success: true, icon: '\u{1F916}' });
  assert.strictEqual(a.readJson()[0].icon, '\u{1F916}');
});
