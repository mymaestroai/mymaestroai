'use strict';
// The roster hook of lib/agents.js (onRosterChange) and the live event 'agents_changed': told when agents are created, cloned, deleted,
// renamed or their owner / sharing / display / icon / category changes; quiet for any other field; no names in the event.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const REAL_ROOT = path.join(__dirname, '..');
const roots = [];
test.after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

/** A temp hub with a copy of lib/ and agents.json holding owner's and sam's agents; returns the copy's agents module. */
function hub() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-changed-'));
  roots.push(root);
  const hubDir = path.join(root, 'hub');
  fs.cpSync(path.join(REAL_ROOT, 'lib'), path.join(hubDir, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(REAL_ROOT, 'package.json'), path.join(hubDir, 'package.json'));
  fs.symlinkSync(path.join(REAL_ROOT, 'node_modules'), path.join(hubDir, 'node_modules'));
  const data = path.join(hubDir, 'data');
  fs.mkdirSync(data, { recursive: true });
  process.env.HUB_MEMORY_DB = path.join(data, 'memory.db');
  process.env.HUB_AUTH_DIR = data;
  const gw = new Module(path.join(hubDir, 'lib', 'gateway-client.js'));
  gw.filename = gw.id; gw.loaded = true;
  gw.exports = { listModels: async () => ['claude-sdk/x'], chatCompletion: async () => { throw new Error('no model here'); } };
  require.cache[gw.id] = gw;
  fs.writeFileSync(path.join(data, 'agents.json'), JSON.stringify([
    { name: 'agent_a', model: 'm', display: 'Agent A' },
    { name: 'agent_b', model: 'm', owner: 'sam' },
  ]));
  const ag = require(path.join(hubDir, 'lib', 'agents.js'));
  ag.__archive.configure({ sandbox: () => ({ retire: async () => ({ result: 'no Docker here' }), remove: async () => {} }), isBoxed: () => false, log: () => {} });
  const quiet = async (fn) => { const e = console.error, w = console.warn; console.error = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.error = e; console.warn = w; } };
  return { ag, quiet };
}

test('creating an agent calls the roster listener once', async () => {
  const { ag, quiet } = hub();
  let n = 0; ag.onRosterChange(() => { n++; });
  const r = await quiet(() => ag.createAgent('agent_c', 'm', null, null, null, 'owner'));
  assert.strictEqual(r.success, true, JSON.stringify(r));
  assert.strictEqual(n, 1);
});

test('renaming an agent calls the roster listener exactly once', async () => {
  const { ag, quiet } = hub();
  await quiet(() => ag.createAgent('alpha_one', 'm', null, null, null, 'owner'));
  let n = 0; const off = ag.onRosterChange(() => { n++; });
  const r = await quiet(() => ag.renameAgent('alpha_one', 'beta_two'));
  assert.strictEqual(r.success, true, JSON.stringify(r));
  assert.strictEqual(n, 1);
  const list = ag.loadAgentsFromDisk();
  assert.ok(list.some((a) => a.name === 'beta_two'));
  assert.ok(!list.some((a) => a.name === 'alpha_one'));
  off();
});

test('deleting an agent calls the roster listener', async () => {
  const { ag, quiet } = hub();
  ag.getAgentsSync(true);
  let n = 0; ag.onRosterChange(() => { n++; });
  const r = await quiet(() => ag.deleteAgent('agent_b'));
  assert.strictEqual(r.success, true, JSON.stringify(r));
  assert.ok(n >= 1);
});

test('a save that changes only a non-roster field does not call the listener', async () => {
  const { ag } = hub();
  let n = 0; ag.onRosterChange(() => { n++; });
  const list = ag.loadAgentsFromDisk();
  ag.saveAgentsToDisk(list);                     // first write: nothing changed
  list[0].model = 'other'; list[0].maxContextMessages = 40;
  ag.saveAgentsToDisk(list);
  assert.strictEqual(n, 0);
});

test('changing sharedWith (and then display) calls the listener; the same list in another order does not', async () => {
  const { ag } = hub();
  let n = 0; ag.onRosterChange(() => { n++; });
  const list = ag.loadAgentsFromDisk();
  list[0].sharedWith = ['patient-a', 'sam'];
  ag.saveAgentsToDisk(list);
  assert.strictEqual(n, 1);
  list[0].sharedWith = ['sam', 'patient-a'];
  ag.saveAgentsToDisk(list);
  assert.strictEqual(n, 1);
  list[0].display = 'Renamed';
  ag.saveAgentsToDisk(list);
  assert.strictEqual(n, 2);
});

test('a listener that throws does not break the save, nor the other listeners', async () => {
  const { ag, quiet } = hub();
  let n = 0;
  ag.onRosterChange(() => { throw new Error('boom'); });
  ag.onRosterChange(() => { n++; });
  const list = ag.loadAgentsFromDisk();
  list[1].owner = 'patient-a';
  await quiet(async () => ag.saveAgentsToDisk(list));
  assert.strictEqual(n, 1);
  assert.strictEqual(ag.loadAgentsFromDisk().find((a) => a.name === 'agent_b').owner, 'patient-a');
});

test("hub-events: 'agents_changed' reaches a signed-in member without an agent field, and is not replayed when keep is false", () => {
  const { createHubEvents } = require('../lib/hub-events');
  const hub2 = createHubEvents();
  const out = [];
  const res = { writableLength: 0, writeHead() {}, write(s) { out.push(s); return true; }, on() {}, destroy() {} };
  hub2.subscribe({ headers: {}, url: '/api/events' }, res, { isAdmin: false, isPerson: () => false, filter: () => true, visibleAgent: () => true });
  hub2.publish('agents_changed', { at: 1 }, { keep: false });
  hub2.publish('something_hubwide', { x: 1 });
  const types = out.filter((s) => typeof s === 'string' && s.startsWith('id: ')).map((s) => JSON.parse(s.split('\ndata: ')[1]));
  assert.deepStrictEqual(types.map((t) => t.type), ['agents_changed']);
  assert.strictEqual(types[0].agent, undefined);
});

test("server.js publishes 'agents_changed' once per burst (300 ms debounce, no names)", () => {
  const src = fs.readFileSync(path.join(REAL_ROOT, 'server.js'), 'utf8');
  assert.match(src, /onRosterChange\(\(\) => \{[\s\S]*?clearTimeout\(rosterTimer\)[\s\S]*?publish\('agents_changed', \{ at: Date\.now\(\) \}, \{ keep: false \}\)[\s\S]*?\}, 300\)/);
  assert.doesNotMatch(src, /publish\('agents_changed', \{[^}]*agent/);
});
