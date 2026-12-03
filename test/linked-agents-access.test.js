'use strict';
// Linked agents (shared by a linked install) in the agent list: records join getAgentsSync without being stored, every writer refuses
// them, access follows sharedWith, and server.js refuses changes with 409 and gates may-ask-linked with the password step-up.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const X = require('../lib/access');

const REAL_ROOT = path.join(__dirname, '..');
const roots = [];
test.after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const REC = {
  name: 'ln_0123456789', display: 'Scout', blurb: 'Looks things up', icon: '🔗', category: 'linked', type: 'normal',
  model: 'linked/peer-a', modelStatus: 'ok', owner: null, sharedWith: ['sam'], virtual: 'linked', readOnly: true,
  linked: { id: 'linked:lk-abcdef/scout', linkId: 'lk-abcdef', slug: 'scout', peer: 'peer-a', state: 'idle' },
};
const fake = (recs) => ({ list: () => recs, get: (n) => recs.find((r) => r.name === n) || null, isLinked: (n) => recs.some((r) => r.name === n) });

function hub() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-access-'));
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
  fs.writeFileSync(path.join(data, 'agents.json'), JSON.stringify([{ name: 'agent_a', model: 'm', display: 'Agent A' }]));
  const ag = require(path.join(hubDir, 'lib', 'agents.js'));
  ag._setLinkedAgentsForTest(fake([REC]));
  return { ag, data };
}
const MSG = 'This agent lives on peer-a. Change it there.';

test('getAgentsSync appends linked records, sorted, without storing them', () => {
  const { ag, data } = hub();
  const list = ag.getAgentsSync(true);
  assert.deepStrictEqual(list.map((a) => a.name), ['agent_a', 'ln_0123456789']);
  assert.strictEqual(list[1].virtual, 'linked');
  assert.ok(!fs.readFileSync(path.join(data, 'agents.json'), 'utf8').includes('ln_0123456789'));
  assert.strictEqual(ag.getAgentsSync().length, 2);   // from the cache: still there
});

test('a missing or broken linked module means no linked agents; a duplicate name is skipped', () => {
  const { ag } = hub();
  ag._setLinkedAgentsForTest(null);
  assert.deepStrictEqual(ag.getAgentsSync(true).map((a) => a.name), ['agent_a']);
  ag._setLinkedAgentsForTest(fake([{ ...REC, name: 'agent_a' }]));
  assert.strictEqual(ag.getAgentsSync(true).length, 1);
  ag._setLinkedAgentsForTest({ list: () => { throw new Error('boom'); } });
  assert.strictEqual(ag.getAgentsSync(true).length, 1);
});

test('every writer refuses a linked agent with the peer words', async () => {
  const { ag } = hub();
  const n = REC.name;
  const refused = async (p) => { const r = await p; assert.ok(r && (r.success === false || r.ok === false), JSON.stringify(r)); assert.strictEqual(r.error, MSG); };
  await refused(ag.updateAgentField(n, { display: 'X' }));
  await refused(ag.renameAgent(n, 'other_name'));
  await refused(ag.renameAgent('agent_a', n));
  await refused(ag.deleteAgent(n));
  await refused(ag.cloneAgent(n, 'copy_one'));
  await refused(ag.cloneAgent('agent_a', n));
  await refused(ag.saveAgentFile(n, 'SOUL.md', 'x'));
  await refused(ag.setAgentModel(n, 'm'));
  await refused(ag.setAgentDisplay(n, 'X'));
  await refused(ag.setAgentIcon(n, '🙂'));
  await refused(ag.createAgent(n, 'm'));
  await refused(Promise.resolve(ag.writeAgentValue(n, 'display', 'X')));
  const ok = await ag.setAgentDisplay('agent_a', 'Renamed');   // a local agent is still changeable
  assert.strictEqual(ok.success, true);
});

test('canAccessAgent: admin yes, member no, member in sharedWith yes, link account never', () => {
  const owner = { id: 'owner', role: 'admin' };
  const sam = { id: 'sam', role: 'member' };
  const pat = { id: 'pat', role: 'member' };
  const link = { id: 'lk-user', kind: 'link', role: 'member', linkId: 'lk-abcdef' };
  const rec = { ...REC, sharedWith: ['sam', 'lk-user'] };   // even when its id is listed, a link account gets nothing
  const opts = { agents: [rec] };
  assert.strictEqual(X.canAccessAgent(owner, rec.name, opts), true);
  assert.strictEqual(X.canAccessAgent(pat, rec.name, opts), false);
  assert.strictEqual(X.canAccessAgent(sam, rec.name, opts), true);
  assert.strictEqual(X.canAccessAgent(link, rec.name, opts), false);
  assert.deepStrictEqual(X.visibleAgents(sam, [rec]).map((a) => a.name), [rec.name]);
  assert.deepStrictEqual(X.visibleAgents(pat, [rec]), []);
  assert.deepStrictEqual(X.visibleAgents(link, [rec]), []);
  const st = { [rec.name]: { busy: false } };
  assert.ok(rec.name in X.statusForViewer(sam, st, opts));
  assert.ok(!(rec.name in X.statusForViewer(pat, st, opts)));
  assert.ok(rec.name in X.statusForViewer(owner, st, opts));
});

const server = fs.readFileSync(path.join(REAL_ROOT, 'server.js'), 'utf8');

test('server.js: one central 409 for agent-changing routes; reads stay open', () => {
  assert.match(server, /req\.method !== 'GET' && req\.method !== 'HEAD'\) \{\s*const lm = linkedChangeTarget\(pathname\);\s*if \(lm && linkedChangeRefusal\(lm\)\) return jsonResponse\(res, 409, \{ error: linkedChangeRefusal\(lm\) \}\)/);
  const fn = server.slice(server.indexOf('function linkedChangeTarget'), server.indexOf('function linkedChangeRefusal'));
  for (const seg of ['files', 'model', 'display', 'icon', 'records', 'compaction']) assert.ok(fn.includes(seg), seg);
  assert.ok(fn.includes('/api\\/memory\\/'));
  assert.ok(!/history|session|transcript/.test(fn), 'chat history reads are not in the change list');
  assert.match(server, /for \(const n of \[body\.source, body\.name\]\) if \(linkedChangeRefusal\(n\)\)/);
  assert.match(server, /for \(const n of \[body\.oldName, body\.newName\]\) if \(linkedChangeRefusal\(n\)\)/);
});

test('server.js: DELETE /api/session clears the linked conversation (clearContexts when isLinked)', () => {
  const i = server.indexOf("/^\\/api\\/session\\/([^/]+)$/.test(pathname) && req.method === 'DELETE'");
  assert.ok(i > 0, 'the DELETE /api/session route is in server.js');
  const blk = server.slice(i, i + 600);
  assert.ok(blk.includes('clearContexts('), 'clearContexts appears in the handler');
  assert.ok(blk.includes('isLinked('), 'isLinked gates the clear');
  assert.ok(blk.indexOf('isLinked(') < blk.indexOf('clearContexts('), 'isLinked is checked before clearContexts');
});

test('server.js: may-ask-linked needs the step-up only to allow; people route is admin only', () => {
  const i = server.indexOf('may-ask-linked$/.exec(pathname)');
  assert.ok(i > 0);
  const blk = server.slice(i, i + 2800);
  assert.match(blk, /liveAdminSession\(req\)/);
  assert.match(blk, /if \(b\.allow\) \{[^}]*accountStepUp\(req\.hubUser, b,[^}]*return jsonResponse\(res, 403, \{ stepUp: true, error: bad \}\)/);
  assert.match(blk, /linkedChangeRefusal\(name\)/);
  assert.match(blk, /la\.setMayAsk\(name, b\.allow\)/);
  assert.doesNotMatch(blk, /updateSettings/);
  const j = server.indexOf('people$/.exec(pathname)');
  assert.match(server.slice(j - 300, j + 700), /liveAdminSession\(req\)/);
  assert.ok(blk.indexOf('accountStepUp') < blk.indexOf('setMayAsk'));
});

test('server.js: a failed permission write answers 500 "nothing changed" on both routes', () => {
  const words = "Could not save the change; nothing changed.";
  for (const call of ['la.setSharedWith(alias, ids)', 'la.setMayAsk(name, b.allow)']) {
    const i = server.indexOf(call);
    assert.ok(i > 0, call);
    const blk = server.slice(i - 20, i + 400);
    assert.ok(blk.includes("e.code === 'save_failed'") && blk.includes('jsonResponse(res, 500') && blk.includes(words), call);
  }
});
