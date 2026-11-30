'use strict';
// "Keep this agent to itself" (agents[].isolated, record OPT-1106): the record, the patch setter and its admin-only guard, change_setting for one
// agent or a list of agents (one card, one Confirm), and the agent card's Access row placed after the home-network row.
// Runs against a throwaway install copy (test/helpers/isolated-install.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('iso-set-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const tool = L('settings-tool');
const records = L('settings-records');
const apply = L('settings-apply');
const agentsLib = L('agents');
const auth = L('auth').getAuth();
const AGENTS_FILE = path.join(inst.data, 'agents.json');
const ID = 'OPT-1106';

const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
const sam = auth.createUser({ login: 'sam@example.com', name: 'Sam', role: 'member', password: 'sam-long-password-1' }).user;
const BASE = [
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'hazel', model: 'openai/gpt-5.6', display: 'Hazel', category: 'specialist', owner: admin.id },
  { name: 'torque', model: 'openai/gpt-5.6', display: 'Torque', category: 'worker', owner: admin.id },
  { name: 'samagent', model: 'openai/gpt-5.6', display: 'Samagent', category: 'specialist', owner: sam.id },
];
const reset = () => fs.writeFileSync(AGENTS_FILE, JSON.stringify(JSON.parse(JSON.stringify(BASE))));
const agentOf = (n) => JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).find((a) => a.name === n);

let n = 0;
const turn = (over = {}) => ({ turnId: `iso-t${++n}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, ...over });
async function run(args, { answer = 'Confirm' } = {}) {
  const cards = [];
  const st = tool.createSettingsTool();
  const ctx = { agentName: 'maestro', turn: turn(), stillOffered: () => true, emit: () => {}, onAgentChanged: null, ask: async (a) => { cards.push(a); return answer; } };
  return { out: await st.run(args, ctx), cards };
}

test('the record: per agent, admin, lead confirm, dangerous, on the Access section, stored as agents[].isolated, in plain words', () => {
  const r = records.byId(ID);
  assert.ok(r, 'record exists');
  assert.equal(r.kind, 'setting');
  assert.equal(r.name, 'Keep this agent to itself');
  assert.ok(r.labels.includes('Kept to itself') && r.labels.includes('Isolated agent'));
  assert.equal(r.scope, 'per-agent');
  assert.equal(r.storedAs, 'agents[].isolated');
  assert.equal(r.home, 'Agent card > Access');
  assert.equal(r.who, 'admin');
  assert.equal(r.lead, 'confirm');
  assert.equal(r.danger, 'dangerous');
  assert.equal(r.leadAgentAccess, true);
  assert.equal(r.restart, false);
  assert.equal(r.def, 'Default: off.');
  assert.match(r.what, /can use the internet \(web search and web pages\) and its own files, and nothing else/);
  assert.match(r.risk, /web searches/);
  assert.match(r.risk, /provider/);
  assert.doesNotMatch(JSON.stringify(r), /\bhub\b/i);
  assert.equal(new Set(records.all ? records.all().map((x) => x.id) : []).size, records.all ? records.all().length : 0, 'ids unique');
});

test('the patch setter: true sets it, anything else clears it; a fresh agent is not isolated; the list names the field', async () => {
  reset();
  assert.ok(agentsLib.AGENT_PATCH_FIELDS.includes('isolated'));
  assert.equal(agentOf('hazel').isolated, undefined);
  let r = await agentsLib.updateAgentField('hazel', { isolated: true });
  assert.ok(r.success !== false, JSON.stringify(r));
  assert.equal(agentOf('hazel').isolated, true);
  r = await agentsLib.updateAgentField('hazel', { isolated: 'true' });
  assert.equal(agentOf('hazel').isolated, true);
  r = await agentsLib.updateAgentField('hazel', { isolated: false });
  assert.equal('isolated' in agentOf('hazel'), false);
  await agentsLib.updateAgentField('hazel', { isolated: true });
  await agentsLib.updateAgentField('hazel', { isolated: 'yes' });
  assert.equal('isolated' in agentOf('hazel'), false, 'anything but true clears it');
  await agentsLib.updateAgentField('hazel', { isolated: true });
  const rec = (await agentsLib.getAgents()).find((a) => a.name === 'hazel');
  assert.equal(rec.isolated, true, 'the normalized record carries it');
  await agentsLib.updateAgentField('hazel', { isolated: false });
  const rec2 = (await agentsLib.getAgents()).find((a) => a.name === 'hazel');
  assert.equal(rec2.isolated, undefined);
});

test('who may change it: a signed-in admin, or the lead after the owner\'s Confirm; never a member, a token or the hub\'s own service', () => {
  const adm = { id: 'a1', role: 'admin' };
  assert.equal(apply.agentFieldAllowed({ isolated: true }, { user: adm, isAdmin: true }).ok, true);
  assert.equal(apply.agentFieldAllowed({ isolated: true }, { service: true, user: adm, isAdmin: true }).ok, false, 'an agent\'s own tools');
  assert.equal(apply.agentFieldAllowed({ isolated: true }, { token: true, user: adm, isAdmin: true }).ok, false);
  assert.equal(apply.agentFieldAllowed({ isolated: true }, { user: { id: 'm1', role: 'member' }, isAdmin: false }).ok, false);
  assert.equal(apply.agentFieldAllowed({ isolated: true }, { service: true }).ok, false);
  assert.equal(apply.agentFieldAllowed({ isolated: true }, { service: true, leadConfirmed: apply.leadConfirmed() }).ok, true);
});

test('change_setting for one agent still works: a card, then it is on; off clears it', async () => {
  reset();
  const a = await run({ action: 'set', setting: ID, agent: 'hazel', value: 'on', reason: 'experiment' });
  assert.match(a.out, /^(Changed|Turned on) /, a.out);
  assert.equal(a.cards.length, 1);
  assert.equal(a.cards[0].fixed, true);
  assert.equal(a.cards[0].change.recordId, ID);
  assert.equal(a.cards[0].change.agent, 'Hazel');
  assert.equal(a.cards[0].change.restartKind, 'agent-session');
  assert.equal(agentOf('hazel').isolated, true);
  const b = await run({ action: 'set', setting: ID, agent: 'hazel', value: false, reason: 'done' });
  assert.match(b.out, /^(Changed|Turned off) /, b.out);
  assert.equal('isolated' in agentOf('hazel'), false);
  const c = await run({ action: 'set', setting: ID, agent: 'hazel', value: 'on', reason: 'x' }, { answer: 'Cancel' });
  assert.match(c.out, /^Not changed/);
  assert.equal('isolated' in agentOf('hazel'), false, 'Cancel writes nothing');
  const m = await run({ action: 'set', setting: ID, agent: 'samagent', value: 'on', reason: 'x' });
  assert.equal(m.cards.length, 0, 'a member\'s agent: no card');
  assert.equal(agentOf('samagent').isolated, undefined, 'a member\'s agent is refused like the box');
});

test('change_setting for a list: ONE card names every agent and what changes; one Confirm applies to all', async () => {
  reset();
  const r = await run({ action: 'set', setting: ID, agents: ['Hazel', 'torque'], value: true, reason: 'two experimental agents' });
  assert.equal(r.cards.length, 1, 'one card');
  const c = r.cards[0];
  assert.equal(c.fixed, true);
  assert.deepEqual(c.options, ['Confirm', 'Cancel']);
  assert.equal(c.change.agent, 'Hazel and Torque');
  assert.equal(c.change.after, 'on');
  assert.deepEqual(c.change.details.map((d) => d.label), ['Hazel', 'Torque']);
  for (const d of c.change.details) assert.match(d.value, /^Keep to itself: on\. /);
  assert.equal(c.change.meaning, records.byId(ID).risk.slice(0, 300), 'the record\'s risk line');
  assert.match(c.question, /Hazel and Torque/);
  assert.match(r.out, /Hazel/);
  assert.match(r.out, /Torque/);
  assert.equal(agentOf('hazel').isolated, true);
  assert.equal(agentOf('torque').isolated, true);
  assert.equal(agentOf('maestro').isolated, undefined);
  // the list can also be given in `agent`; off for both with one card
  const off = await run({ action: 'set', setting: ID, agent: ['hazel', 'torque'], value: 'off', reason: 'back' });
  assert.equal(off.cards.length, 1);
  assert.deepEqual(off.cards[0].change.details.map((d) => d.value.slice(0, 20)), ['Keep to itself: off.', 'Keep to itself: off.']);
  assert.equal('isolated' in agentOf('hazel'), false);
  assert.equal('isolated' in agentOf('torque'), false);
});

test('a list: Cancel changes nobody; an agent already on is left out of the card; all already on is said without a card', async () => {
  reset();
  const cancelled = await run({ action: 'set', setting: ID, agents: ['hazel', 'torque'], value: 'on', reason: 'x' }, { answer: 'Cancel' });
  assert.match(cancelled.out, /^Not changed/);
  assert.equal(agentOf('hazel').isolated, undefined);
  assert.equal(agentOf('torque').isolated, undefined);
  await agentsLib.updateAgentField('hazel', { isolated: true });
  const part = await run({ action: 'set', setting: ID, agents: ['hazel', 'torque'], value: 'on', reason: 'x' });
  assert.deepEqual(part.cards[0].change.details.map((d) => d.label), ['Torque']);
  assert.equal(agentOf('torque').isolated, true);
  const none = await run({ action: 'set', setting: ID, agents: ['hazel', 'torque'], value: 'on', reason: 'x' });
  assert.equal(none.cards.length, 0);
  assert.match(none.out, /already on for Hazel and Torque\. Nothing was changed/);
});

test('a list: an unknown name is refused before any card, naming it; nothing is changed for the others; a member\'s agent is refused', async () => {
  reset();
  const u = await run({ action: 'set', setting: ID, agents: ['hazel', 'Nobody Here', 'ghost'], value: 'on', reason: 'x' });
  assert.equal(u.cards.length, 0);
  assert.match(u.out, /^Not changed: no agent is called "Nobody Here" and "ghost"\./);
  assert.equal(agentOf('hazel').isolated, undefined);
  const m = await run({ action: 'set', setting: ID, agents: ['hazel', 'samagent'], value: 'on', reason: 'x' });
  assert.equal(m.cards.length, 0);
  assert.match(m.out, /^Not changed: Samagent/);
  assert.equal(agentOf('hazel').isolated, undefined, 'nothing changed for the admin\'s agent either');
  assert.equal(agentOf('samagent').isolated, undefined);
  const bad = await run({ action: 'set', setting: ID, agents: ['hazel'], value: 'maybe', reason: 'x' });
  assert.equal(bad.cards.length, 0);
  assert.match(bad.out, /"on" or "off"/);
  const noReason = await run({ action: 'set', setting: ID, agents: ['hazel', 'torque'], value: 'on' });
  assert.equal(noReason.cards.length, 0, 'a card needs the agent\'s reason');
  assert.equal(agentOf('hazel').isolated, undefined);
  const other = await run({ action: 'set', setting: 'OPT-0053', agents: ['hazel', 'torque'], value: 'container', reason: 'x' });
  assert.equal(other.cards.length, 0, 'the list form is only for this record');
});

test('the help text names the record and the list form', () => {
  assert.match(tool.DESCRIPTION, /OPT-1106/);
  assert.match(tool.DESCRIPTION, /several in ONE call/);
  assert.ok(tool.PARAMETERS.properties.agents && tool.PARAMETERS.properties.agents.type === 'array');
});

test('the Access row: a toggle after the home-network row; asks before every change; sends only isolated; never for a member\'s agent', async () => {
  const C = require('../lib/ui-agent-card.js');
  require('../lib/ui-agent-card-more.js');
  const { ROWS } = require('../lib/ui-agent-card-access.js');
  const row = ROWS[ID];
  assert.ok(row);
  assert.equal(row.control.type, 'toggle');
  assert.deepEqual(row.get({ isolated: true }), { value: true, display: 'On' });
  assert.deepEqual(row.get({}), { value: false, display: 'Off' });
  const sent = []; let asked = 0;
  const ctx = (yes) => ({ name: 'hazel', win: { confirm: () => { asked++; return yes; } }, patch: async (b) => { sent.push(b); return { ok: true }; } });
  assert.equal((await row.save({}, true, ctx(false))).declined, true, 'declined: nothing sent');
  assert.deepEqual(sent, []);
  assert.equal((await row.save({}, true, ctx(true))).ok, true);
  assert.deepEqual(sent, [{ isolated: true }]);
  assert.equal((await row.save({ isolated: true }, false, ctx(true))).ok, true);
  assert.deepEqual(sent, [{ isolated: true }, { isolated: false }]);
  assert.equal(asked, 3, 'it asks for on and for off: both restart the agent\'s session');
  assert.equal((await row.save({}, false, ctx(false))).ok, true, 'no change, no question');
  assert.equal(row.summary({ isolated: true }), 'kept to itself');
  // same words on both screens: the one shared row file, the record's name and help come from the record
  const recs = require('../templates/settings-records.json').records;
  const access = C.SECTIONS.find((s) => s.key === 'access');
  const ids = C.splitSection(recs, access, {}).more.map((r) => r.id);
  assert.equal(ids[ids.indexOf('OPT-1096') + 1], ID, 'right after the home-network row');
  const withFirst = C.splitSection(recs, access, { access: ['OPT-0064', 'OPT-0017', 'OPT-0053', 'OPT-0054'] }).more.map((r) => r.id);
  assert.equal(withFirst[withFirst.indexOf('OPT-1096') + 1], ID);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-agent-card-more.js'), 'utf8');
  assert.match(src, /DANGEROUS_IDS = \[[^\]]*'OPT-1106'/);
});

test('the lead is never kept to itself: refused before any card (one or a list) and by the setter; an isolated agent cannot be made lead', async () => {
  reset();
  const one = await run({ action: 'set', setting: ID, agent: 'maestro', value: true, reason: 'try' });
  assert.equal(one.cards.length, 0, 'no card');
  assert.match(one.out, /Maestro is the lead, and the lead can't be kept to itself/);
  const many = await run({ action: 'set', setting: ID, agents: ['hazel', 'maestro'], value: true, reason: 'try' });
  assert.equal(many.cards.length, 0, 'no card');
  assert.match(many.out, /Nothing was changed for any of the agents you named/);
  assert.equal(agentOf('hazel').isolated, undefined);
  const r = await agentsLib.updateAgentField('maestro', { isolated: true });
  assert.equal(r.success, false);
  assert.equal(agentOf('maestro').isolated, undefined);
  await agentsLib.updateAgentField('hazel', { isolated: true });
  const lead = await agentsLib.updateAgentField('hazel', { lead: true });
  assert.equal(lead.success, false);
  assert.match(lead.error, /kept to itself, so it can't be the lead/);
});

test('its Files folder is always its own share/<name>, never a team or member folder (the folder its box mounts)', () => {
  const { createFiles } = L('files');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'iso-files-'));
  const files = createFiles({ hubHome: root, dataDir: root });
  assert.equal(files.rootForAgent({ name: 'hazel', isolated: true, owner: 'u1' }, { memberOwned: true }), path.join(root, 'share', 'hazel'));
  assert.equal(files.rootForAgent({ name: 'hazel', owner: 'u1' }, { memberOwned: true }), path.join(root, 'users', 'u1', 'files'));
});

test('no agent flagged lead: an admin-side primary agent is a lead by the fallback, and the card refuses to keep it to itself', async () => {
  fs.writeFileSync(AGENTS_FILE, JSON.stringify([
    { name: 'hazel', model: 'openai/gpt-5.6', display: 'Hazel', category: 'primary', owner: admin.id },
    { name: 'torque', model: 'openai/gpt-5.6', display: 'Torque', category: 'worker', owner: admin.id },
  ]));
  const r = await run({ action: 'set', setting: ID, agent: 'hazel', value: true, reason: 'try' });
  assert.equal(r.cards.length, 0, 'no card');
  assert.match(r.out, /Hazel is the lead, and the lead can't be kept to itself/);
  assert.equal(agentOf('hazel').isolated, undefined);
  reset();
});

test('an agent with wallet access is never kept to itself: refused before any card (one or a list) and by the setter', async () => {
  reset();
  agentsLib.getAgentsSync(true);   // the list as written (a write straight to the file does not clear the short cache)
  const SETTINGS_FILE = path.join(inst.data, 'settings.json');
  const before = fs.existsSync(SETTINGS_FILE) ? fs.readFileSync(SETTINGS_FILE, 'utf8') : null;
  const cur = before ? JSON.parse(before) : {};
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...cur, walletAgents: ['torque'] }, null, 2));
  try {
    assert.equal(agentsLib.isWalletAgent('torque'), true);
    assert.equal(agentsLib.isWalletAgent('hazel'), false);
    const one = await run({ action: 'set', setting: ID, agent: 'torque', value: true, reason: 'try' });
    assert.equal(one.cards.length, 0, 'no card');
    assert.match(one.out, /Torque has wallet access, so it can't be kept to itself\. Remove it from the wallet agents first\./);
    const many = await run({ action: 'set', setting: ID, agents: ['hazel', 'torque'], value: true, reason: 'try' });
    assert.equal(many.cards.length, 0, 'no card');
    assert.match(many.out, /Torque has wallet access/);
    assert.match(many.out, /Nothing was changed for any of the agents you named/);
    assert.equal(agentOf('hazel').isolated, undefined);
    const r = await agentsLib.updateAgentField('torque', { isolated: true });
    assert.equal(r.success, false);
    assert.match(r.error, /Torque has wallet access, so it can't be kept to itself/);
    assert.equal(agentOf('torque').isolated, undefined);
    // turning it off is never refused, and an agent without wallet access is still kept to itself
    assert.ok((await agentsLib.updateAgentField('torque', { isolated: false })).success !== false);
    assert.ok((await agentsLib.updateAgentField('hazel', { isolated: true })).success !== false);
    assert.equal(agentOf('hazel').isolated, true);
  } finally {
    if (before === null) fs.writeFileSync(SETTINGS_FILE, '{}'); else fs.writeFileSync(SETTINGS_FILE, before);
    reset();
  }
});

test('boxNetwork: "none" can be set and is carried on the agent record; empty or "bridge" clears it; anything else is refused; admin only', async () => {
  reset();
  agentsLib.getAgentsSync(true);
  assert.ok(agentsLib.AGENT_PATCH_FIELDS.includes('boxNetwork'));
  let r = await agentsLib.updateAgentField('hazel', { boxNetwork: 'none' });
  assert.ok(r.success !== false, JSON.stringify(r));
  assert.equal(agentOf('hazel').boxNetwork, 'none');
  assert.equal((await agentsLib.getAgents()).find((a) => a.name === 'hazel').boxNetwork, 'none', 'the normalized record carries it (lib/sandbox netFor reads it)');
  assert.equal(agentsLib.getAgentsSync().find((a) => a.name === 'hazel').boxNetwork, 'none');
  r = await agentsLib.updateAgentField('hazel', { boxNetwork: 'host' });
  assert.equal(r.success, false, 'only none or the usual');
  assert.equal(agentOf('hazel').boxNetwork, 'none', 'a refused value changes nothing');
  await agentsLib.updateAgentField('hazel', { boxNetwork: '' });
  assert.equal('boxNetwork' in agentOf('hazel'), false);
  assert.equal(agentsLib.getAgentsSync().find((a) => a.name === 'hazel').boxNetwork, undefined);
  await agentsLib.updateAgentField('hazel', { boxNetwork: 'none' });
  await agentsLib.updateAgentField('hazel', { boxNetwork: 'bridge' });
  assert.equal('boxNetwork' in agentOf('hazel'), false);
  const adm = { id: 'a1', role: 'admin' };
  assert.equal(apply.agentFieldAllowed({ boxNetwork: 'none' }, { user: adm, isAdmin: true }).ok, true);
  assert.equal(apply.agentFieldAllowed({ boxNetwork: '' }, { service: true, user: adm, isAdmin: true }).ok, false, 'an agent\'s own tools');
  assert.equal(apply.agentFieldAllowed({ boxNetwork: '' }, { service: true, leadConfirmed: apply.leadConfirmed() }).ok, false, 'not through the lead\'s card either');
  assert.equal(apply.agentFieldAllowed({ boxNetwork: '' }, { token: true, user: adm, isAdmin: true }).ok, false);
  assert.equal(apply.agentFieldAllowed({ boxNetwork: '' }, { user: { id: 'm1', role: 'member' }, isAdmin: false }).ok, false);
  reset();
});
