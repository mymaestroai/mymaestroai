'use strict';
// "Full control of their own agents" on a throwaway install: the real lib/agents, auth, ledger, tool-policy and own-agents(-actions).
// The switch, creating, changing, deleting and the lead; the ledger's owner column, personMonth and monthlyGate; the route gates of server.js.
// (Nothing in this repo starts server.js over HTTP: the route checks cut the gate functions out of server.js and run them, and read the routes' source.)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('own-agents-server-');
const L = (m) => require(path.join(ISO.lib, m));
const PLAN = 'claude-sdk/claude-sonnet-5-5';
const PLAN2 = 'claude-sdk/claude-opus-5-5';
const LOCAL = 'ollama/qwen3';
const PAID = 'anthropic/claude-opus-5-5';
const PW = 'a long test password 4711';

// ── accounts ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const auth = L('auth').getAuth();
const mk = (login, role) => { const r = auth.createUser({ login, role, password: PW }); assert.ok(r.ok, JSON.stringify(r)); return r.user.id; };
const ADM = mk('owner@example.com', 'admin');
const SAM = mk('sam@example.com', 'member');
const ALEX = mk('alex@example.com', 'member');
const PLAIN = mk('plain@example.com', 'member');

const M = PLAN;
const seed = [
  { name: 'hub_lead', display: 'Hub lead', model: M, category: 'primary', lead: true },
  { name: 'adm_agent', display: 'Admin agent', model: M, owner: ADM },
  { name: 'sam_assistant', display: 'Sam assistant', model: M, category: 'primary', owner: SAM },
  { name: 'sam_extra', display: 'Sam extra', model: M, category: 'specialist', owner: SAM },
  { name: 'alex_assistant', display: 'Alex assistant', model: M, category: 'primary', owner: ALEX },
  { name: 'alex_notes', display: 'Alex notes', model: M, owner: ALEX, sharedWith: [SAM] },
  { name: 'plain_assistant', display: 'Plain assistant', model: M, category: 'primary', owner: PLAIN },
  { name: 'sam_taken', display: 'Taken', model: M, owner: ALEX },   // a name that "sam_taken" would get
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(seed, null, 2));

// the ledger first (its options are fixed by the first call), then everything else
const clock = { t: Date.now() };
const caps = { monthlyUsd: null };
const ledger = L('ledger').getLedger({ now: () => clock.t, getCaps: () => caps, stateFile: null, accountOf: (a) => L('own-agents').accountOf(a), personRefusalFor: (a, m) => L('own-agents').paidRefusalForAgent(a, m) });
const agentsLib = L('agents');
agentsLib.__archive.configure({ sandbox: () => ({ retire: async () => ({ result: 'no Docker here' }), remove: async () => {} }), isBoxed: () => false, log: () => {} });
const own = L('own-agents');
const act = L('own-agents-actions');
const tp = L('tool-policy');
const helpers = { w1: 'sam_assistant' };
const disk = () => JSON.parse(fs.readFileSync(path.join(ISO.data, 'agents.json'), 'utf8'));
// own-agents reads the agents through getAgents. Most tests give it the stored records (agents.json) so that they test the rules; the tests marked
// "the live list" below use what lib/agents getAgentsSync() really returns (that is what the hub hands to own-agents).
let live = false;
own.setDeps({ parentOf: (n) => helpers[n] || null, isWorker: (n) => !!helpers[n], getAgents: () => (live ? agentsLib.getAgentsSync() || [] : disk()) });
const rec = (n) => disk().find((a) => a.name === n);
const quiet = async (fn) => { const e = console.error, w = console.warn, l = console.log; console.error = () => {}; console.warn = () => {}; console.log = () => {}; try { return await fn(); } finally { console.error = e; console.warn = w; console.log = l; } };
const POL = { isMemberOwned: (ag) => !!(ag && ag.owner && !auth.admins().some((u) => u.id === String(ag.owner))) };   // as lib/agents asks tool-policy
const pf = (a) => tp.policyFor(a, POL);
const admCtx = () => L('settings-apply').agentWriteContext({ isOwner: true, user: { id: ADM } });
const refused = (r, status) => { assert.equal(r.ok, false, JSON.stringify(r)); if (status) assert.equal(r.status, status, r.error); return r; };
const marked = (id) => disk().filter((a) => a.owner === id && a.personalLead === true).map((a) => a.name);
const ON = { models: null, paid: [], monthlyUsd: null };
// the audit table of the accounts database (read-only, newest last)
const audits = (action) => {
  const Database = require(path.join(ISO.inst, 'node_modules', 'better-sqlite3'));
  const db = new Database(path.join(ISO.data, 'auth.db'), { readonly: true });
  try { return db.prepare('SELECT user_id, action, detail FROM audit WHERE action = ? ORDER BY rowid').all(action); } finally { db.close(); }
};

// ── the switch ───────────────────────────────────────────────────────────────────────────────────────────────────────
test('setControl on: marks exactly one lead, keeps every agent, writes an audit line; a second "on" keeps the same lead', async () => {
  const before = disk();
  const nAudit = audits('user.control').length;
  const r = await quiet(() => act.setControl(SAM, { ...ON }, { by: ADM }));
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.on, true); assert.equal(r.lead, 'sam_assistant', 'the main agent becomes the lead');
  assert.deepEqual(marked(SAM), ['sam_assistant']);
  assert.deepEqual(disk().map((a) => a.name).sort(), before.map((a) => a.name).sort(), 'no agent made or lost');
  for (const a of disk().filter((x) => x.owner !== SAM)) assert.ok(!a.personalLead, `${a.name} was not marked`);
  const line = audits('user.control').slice(nAudit);
  assert.equal(line.length, 1, 'one audit line');
  assert.equal(line[0].user_id, ADM, 'by the admin'); assert.match(line[0].detail, /^sam@example\.com on models=plan and this computer paid=- limit=-$/);
  assert.equal(own.hasControl(SAM), true);
  assert.deepEqual(own.controlOf(SAM), { on: true, models: null, paid: [], monthlyUsd: null });
  assert.equal(own.hasControl(ALEX), false, 'no one else');
  // on again with other limits: the lead stays, nothing is marked twice
  const r2 = await act.setControl(SAM, { models: [PLAN], paid: [], monthlyUsd: 5 }, { by: ADM });
  assert.equal(r2.lead, 'sam_assistant'); assert.deepEqual(marked(SAM), ['sam_assistant']);
  assert.equal(own.controlOf(SAM).monthlyUsd, 5);
  await act.setControl(SAM, { ...ON }, { by: ADM });
});
test('setControl on picks a lead: the marked one stays, else the _assistant primary, else a primary, else the first', async () => {
  const r = await act.setControl(ALEX, { ...ON }, { by: ADM });
  assert.equal(r.lead, 'alex_assistant');
  await act.setControl(ALEX, null, { by: ADM });
  assert.equal(own.pickLead(SAM), 'sam_assistant');
});
test('setControl off: agents, the mark and settings stay, but nothing counts any more; the audit says off', async () => {
  const nAudit = audits('user.control').length;
  const r = await quiet(() => act.setControl(SAM, null, { by: ADM }));
  assert.deepEqual([r.ok, r.on, r.lead], [true, false, null]);
  const line = audits('user.control').slice(nAudit);
  assert.deepEqual(line.map((x) => [x.user_id, x.detail]), [[ADM, 'sam@example.com off']]);
  assert.deepEqual(marked(SAM), ['sam_assistant'], 'the mark stays in the record');
  assert.equal(rec('sam_extra').owner, SAM);
  assert.equal(own.hasControl(SAM), false);
  assert.equal(own.isPersonalLead('sam_assistant'), false);
  assert.equal(own.leadOf(SAM), null);
  refused(await act.createOwn(SAM, { display: 'Nope', model: PLAN }), 403);
  refused(await act.changeOwn(SAM, 'sam_extra', { blurb: 'x' }), 403);
  refused(await act.deleteOwn(SAM, 'sam_extra'), 403);
  refused(await act.setModelOwn(SAM, 'sam_extra', PLAN), 403);
  refused(await act.setLeadOwn(SAM, 'sam_extra'), 403);
  // on again: the old mark is the lead again, no new one is made
  const back = await act.setControl(SAM, { ...ON }, { by: ADM });
  assert.equal(back.lead, 'sam_assistant'); assert.deepEqual(marked(SAM), ['sam_assistant']);
});
test('setControl refuses an admin account, a link-like or unknown id, and writes nothing', async () => {
  const nAudit = audits('user.control').length;
  const [a, b, c] = await quiet(async () => [await act.setControl(ADM, { ...ON }, { by: ADM }), await act.setControl('no-such-id', { ...ON }, { by: ADM }), await act.setControl('link:peer', { ...ON }, { by: ADM })]);
  for (const r of [a, b, c]) { assert.equal(r.ok, false); assert.equal(typeof r.error, 'string'); }
  assert.match(a.error, /members/);
  assert.equal(own.hasControl(ADM), false);
  assert.equal(audits('user.control').length, nAudit, 'no audit line for a refused switch');
  assert.ok(!auth.getUser(ADM).control);
  // off for an admin / for someone who never had it is harmless
  assert.equal((await act.setControl(PLAIN, null, { by: ADM })).ok, true);
  assert.equal(own.hasControl(PLAIN), false);
});
test('a bad limit or list in the switch is cleaned, not stored', async () => {
  const r = await act.setControl(ALEX, { models: [PLAN, PAID, 'junk id', 5], paid: [PAID, PLAN], monthlyUsd: '-4' }, { by: ADM });
  assert.equal(r.ok, true);
  assert.deepEqual(auth.getUser(ALEX).control, { on: true, models: [PLAN], paid: [PAID], monthlyUsd: null });
  await act.setControl(ALEX, null, { by: ADM });
  assert.equal(auth.getUser(ALEX).control, undefined);
});

// ── creating ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test('createOwn: the owner is the person, the box is a container, ownMade; the name is internal and built from their sign-in', async () => {
  const r = await quiet(() => act.createOwn(SAM, { display: 'Recipe Helper', description: 'Finds recipes', model: PLAN }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.name, 'sam_recipehelper'); assert.equal(r.display, 'Recipe Helper');
  const a = rec('sam_recipehelper');
  assert.equal(a.owner, SAM); assert.equal(a.sandbox, 'container'); assert.equal(a.ownMade, true); assert.equal(a.model, PLAN);
  assert.equal(a.category, 'specialist'); assert.ok(!a.lead && !a.personalLead && !a.isolated);
  assert.ok(!a.ownPolicy && !a.policy);
  // the model is optional: the install's default or the first model the person may use
  const d = await quiet(() => act.createOwn(SAM, { display: 'Default Model' }));
  assert.equal(d.ok, true, JSON.stringify(d)); assert.equal(rec(d.name).model, PLAN);
  assert.equal(rec(d.name).owner, SAM);
  // a member cannot pick another owner or box: only a plain name goes in
  const e = await quiet(() => act.createOwn(SAM, { display: 'Sneaky', model: PLAN, owner: ALEX, sandbox: 'off', lead: true, isolated: true, personalLead: true }));
  assert.equal(e.ok, true);
  const s = rec(e.name); assert.equal(s.owner, SAM); assert.equal(s.sandbox, 'container'); assert.ok(!s.lead && !s.isolated && !s.personalLead);
  assert.deepEqual(marked(SAM), ['sam_assistant']);
  refused(await act.createOwn(SAM, { display: '   ' }), 400);
  refused(await act.createOwn(PLAIN, { display: 'No switch', model: PLAN }), 403);
  refused(await act.createOwn(ADM, { display: 'Admin', model: PLAN }), 403);
});
test('createOwn: a taken internal name gives another one, with no word about it (also when the name is taken in between)', async () => {
  const r = await quiet(() => act.createOwn(SAM, { display: 'Taken', model: PLAN }));   // "sam_taken" belongs to alex
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.name, 'sam_taken2');
  assert.equal(rec('sam_taken2').owner, SAM); assert.equal(rec('sam_taken').owner, ALEX);
  assert.deepEqual(Object.keys(r).sort(), ['display', 'name', 'ok']); assert.doesNotMatch(JSON.stringify(r), /exists|already|alex/i);
  // the free name is taken between asking and saving: the next one is tried, nothing is said
  const real = own.newAgentName; let calls = 0;
  own.newAgentName = (who, wanted) => { calls++; return calls === 1 ? 'sam_taken' : real(who, wanted); };
  let r2; try { r2 = await quiet(() => act.createOwn(SAM, { name: 'taken', display: 'Taken Two', model: PLAN })); } finally { own.newAgentName = real; }
  assert.equal(r2.ok, true, JSON.stringify(r2)); assert.ok(calls >= 2); assert.equal(r2.name, 'sam_taken3');
  assert.deepEqual(Object.keys(r2).sort(), ['display', 'name', 'ok']); assert.doesNotMatch(JSON.stringify(r2), /exists|already|alex/i);
  // a name that is taken every time: a plain failure that names nobody
  own.newAgentName = () => 'sam_taken'; let r3; try { r3 = await quiet(() => act.createOwn(SAM, { name: 'taken', display: 'Taken Three', model: PLAN })); } finally { own.newAgentName = real; }
  refused(r3, 400); assert.doesNotMatch(JSON.stringify(r3), /alex|exists|already/i);
});
test('createOwn: reportsTo (and buildPartner) of someone else\'s agent is refused with the same text as a missing one', async () => {
  const before = disk().length;
  const missing = await act.createOwn(SAM, { display: 'Boss test', model: PLAN, reportsTo: 'no_such_agent' });
  for (const other of ['alex_assistant', 'alex_notes', 'adm_agent', 'hub_lead']) assert.deepEqual(await act.createOwn(SAM, { display: 'Boss test', model: PLAN, reportsTo: other }), missing, other);
  refused(missing, 404);
  assert.equal(missing.error, 'You have no agent with that name.');
  assert.equal(disk().length, before, 'nothing was made');
  // an own agent as boss is fine
  const ok = await quiet(() => act.createOwn(SAM, { display: 'Reports', model: PLAN, reportsTo: 'sam_assistant' }));
  assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(rec(ok.name).reportsTo, 'sam_assistant');
});
test('createOwn: a refused model makes nothing and names no money detail beyond the rule', async () => {
  const before = disk().length;
  for (const model of ['codex-cli/gpt-5.6', 'linked/peer/qwen', PAID, 'weird/model', 'not a model']) refused(await act.createOwn(SAM, { display: 'Model test', model }));
  assert.equal(disk().length, before);
  assert.equal(refused(await act.createOwn(SAM, { display: 'Model test', model: 'codex-cli/x' })).status, 403);
  assert.equal(refused(await act.createOwn(SAM, { display: 'Model test', model: 'not a model' })).status, 400);
});

// ── changing ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test('changeOwn: plain fields are saved; fields that are an admin\'s are refused and nothing changes', async () => {
  const r = await quiet(() => act.changeOwn(SAM, 'sam_extra', { blurb: 'Helps with notes', effort: 'low' }));
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(rec('sam_extra').blurb, 'Helps with notes');
  const snap = JSON.stringify(rec('sam_extra'));
  for (const fields of [{ sandbox: 'off' }, { owner: ALEX }, { lead: true }, { isolated: true }, { sharedWith: [ALEX] }, { lockbox: true }, { allowances: { scratch: true } }, { blurb: 'ok', sandbox: 'off' }, { ownPolicy: { send: 'allow' } }, { policy: { roots: ['/'] } }]) {
    refused(await act.changeOwn(SAM, 'sam_extra', fields), 403);
  }
  assert.equal(JSON.stringify(rec('sam_extra')), snap);
  // another member's agent, a shared one, an admin's and a missing one: the same answer
  const missing = await act.changeOwn(SAM, 'no_such', { blurb: 'x' });
  for (const n of ['alex_assistant', 'alex_notes', 'adm_agent', 'hub_lead']) assert.deepEqual(await act.changeOwn(SAM, n, { blurb: 'x' }), missing, n);
  refused(missing, 404);
  assert.equal(rec('alex_assistant').blurb, undefined);
});
test('changeOwn: permissions go into ownPolicy; agent.policy (roots, an admin\'s overrides) is untouched; policyFor gives the stricter one', async () => {
  // the admin's side: the person may send (grant) and the agent has an admin override and a folder
  assert.equal(auth.updateUser(SAM, { grants: { policy: { send: 'allow', read_outside: 'ask' } } }, { by: ADM }).ok, true);
  assert.equal((await agentsLib.updateAgentField('sam_extra', { policy: { overrides: { write_outside: 'ask' }, roots: ['/srv/team-a'] } }, admCtx())).success, true);
  const adminPolicy = JSON.stringify(rec('sam_extra').policy);
  const rules = () => pf(rec('sam_extra')).rules;
  assert.equal(rules().send, 'allow'); assert.equal(rules().read_outside, 'ask'); assert.equal(rules().write_outside, 'ask'); assert.equal(rules().web, 'allow');
  // wider than the grant: refused, nothing stored
  refused(await act.changeOwn(SAM, 'sam_extra', { policy: { overrides: { read_outside: 'allow' } } }), 403);
  refused(await act.changeOwn(SAM, 'sam_extra', { policy: { overrides: { write_outside: 'allow' } } }), 403);   // wider than the admin's override on that agent
  refused(await act.changeOwn(SAM, 'sam_extra', { policy: { overrides: { write_outside: 'ask' }, roots: ['/'] } }), 403);
  assert.equal(rec('sam_extra').ownPolicy, undefined);
  // stricter: stored apart
  const r = await quiet(() => act.changeOwn(SAM, 'sam_extra', { policy: { overrides: { send: 'ask', web: 'deny' } } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(rec('sam_extra').ownPolicy, { send: 'ask', web: 'deny' });
  assert.equal(JSON.stringify(rec('sam_extra').policy), adminPolicy, 'agent.policy untouched: overrides and roots');
  assert.deepEqual(rec('sam_extra').policy.roots, ['/srv/team-a']);
  assert.equal(rules().send, 'ask'); assert.equal(rules().web, 'deny'); assert.equal(rules().read_outside, 'ask'); assert.equal(rules().write_outside, 'ask');
  assert.equal(pf(rec('sam_extra')).source.send, 'own');
  // an admin tightening the person's grant afterwards wins over the person's looser choice
  assert.equal(auth.updateUser(SAM, { grants: { policy: { send: 'deny', read_outside: 'ask' } } }, { by: ADM }).ok, true);
  assert.equal(rules().send, 'deny', 'the stricter of the grant (deny) and the own choice (ask)');
  // and the person cannot loosen it any more
  refused(await act.changeOwn(SAM, 'sam_extra', { policy: { overrides: { send: 'ask' } } }), 403);
  // clearing their own choices
  assert.equal((await quiet(() => act.changeOwn(SAM, 'sam_extra', { policy: { overrides: {} } }))).ok, true);
  assert.equal(rec('sam_extra').ownPolicy, undefined);
  assert.equal(JSON.stringify(rec('sam_extra').policy), adminPolicy);
  // an own choice can never widen what the admin gave
  await agentsLib.updateAgentField('sam_extra', { ownPolicy: { send: 'allow', write_outside: 'allow', read_outside: 'allow' } }, admCtx());
  assert.equal(rules().send, 'deny'); assert.equal(rules().write_outside, 'ask'); assert.equal(rules().read_outside, 'ask');
  await agentsLib.updateAgentField('sam_extra', { ownPolicy: {} }, admCtx());
  auth.updateUser(SAM, { grants: { policy: {} } }, { by: ADM });
});
test('an agent without an owner or of an admin ignores ownPolicy for what it may do (it only ever tightens)', () => {
  const rec2 = { name: 'x', owner: ALEX, ownPolicy: { send: 'allow', web: 'deny', admin: 'allow', money: 'allow', destroy: 'allow' } };
  const rules = pf(rec2).rules;
  assert.equal(rules.send, 'deny'); assert.equal(rules.web, 'deny'); assert.equal(rules.admin, 'deny'); assert.equal(rules.destroy, 'deny'); assert.equal(rules.money, 'deny');
  const infra = pf({ name: 'infra_x', ownPolicy: { web: 'deny', send: 'allow' } }).rules;
  assert.equal(infra.web, 'allow', 'an install agent has no owner whose choice counts');
});
test('setModelOwn: a model the person may use is set; codex, a paid model, another member\'s agent are refused and nothing moves', async () => {
  const r = await quiet(() => act.setModelOwn(SAM, 'sam_extra', PLAN2));
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(rec('sam_extra').model, PLAN2);
  for (const m of ['codex-cli/gpt-5.6', 'linked/peer/qwen', PAID, 'weird/model', '']) refused(await act.setModelOwn(SAM, 'sam_extra', m));
  assert.equal(rec('sam_extra').model, PLAN2);
  const missing = await act.setModelOwn(SAM, 'no_such', PLAN);
  for (const n of ['alex_assistant', 'alex_notes', 'adm_agent']) assert.deepEqual(await act.setModelOwn(SAM, n, PLAN), missing, n);
  refused(missing, 404); assert.equal(rec('alex_assistant').model, PLAN);
  // with an explicit list only those
  await act.setControl(SAM, { models: [PLAN], paid: [], monthlyUsd: null }, { by: ADM });
  refused(await act.setModelOwn(SAM, 'sam_extra', PLAN2), 403);
  assert.equal((await quiet(() => act.setModelOwn(SAM, 'sam_extra', PLAN))).ok, true);
  await act.setControl(SAM, { ...ON }, { by: ADM });
});

// ── lead and deleting ────────────────────────────────────────────────────────────────────────────────────────────────
test('renameOwn: a picture that cannot be used leaves the name as it was too', async () => {
  const before = rec('sam_extra').display;
  refused(await quiet(() => act.renameOwn(SAM, 'sam_extra', { display: 'Greenhouse', icon: 'far too long' })));
  assert.equal(rec('sam_extra').display, before);
  assert.equal((await quiet(() => act.renameOwn(SAM, 'sam_extra', { display: 'Greenhouse', icon: '\u{1F331}' }))).ok, true);
  assert.equal(rec('sam_extra').display, 'Greenhouse');
  await quiet(() => act.renameOwn(SAM, 'sam_extra', { display: before }));
});
test('setLeadOwn moves the mark (exactly one) and leaves other people\'s marks alone', async () => {
  await act.setControl(ALEX, { ...ON }, { by: ADM });
  assert.deepEqual(marked(ALEX), ['alex_assistant']);
  assert.equal((await quiet(() => act.setLeadOwn(SAM, 'sam_extra'))).ok, true);
  assert.deepEqual(marked(SAM), ['sam_extra']); assert.deepEqual(marked(ALEX), ['alex_assistant']);
  assert.equal(own.leadOf(SAM).name, 'sam_extra');
  const missing = await act.setLeadOwn(SAM, 'no_such');
  for (const n of ['alex_assistant', 'alex_notes', 'adm_agent', 'hub_lead']) assert.deepEqual(await act.setLeadOwn(SAM, n), missing, n);
  refused(missing, 404);
  assert.deepEqual(marked(SAM), ['sam_extra']); assert.deepEqual(marked(ALEX), ['alex_assistant']);
  // an isolated agent can not become a lead
  await agentsLib.updateAgentField('sam_recipehelper', { isolated: true }, admCtx());
  refused(await act.setLeadOwn(SAM, 'sam_recipehelper'), 404);
  await agentsLib.updateAgentField('sam_recipehelper', { isolated: false }, admCtx());
  assert.equal((await quiet(() => act.setLeadOwn(SAM, 'sam_assistant'))).ok, true);
  assert.deepEqual(marked(SAM), ['sam_assistant']);
  await act.setControl(ALEX, null, { by: ADM });
});
test('deleteOwn refuses the lead, archives the others, and answers alike for foreign and missing agents', async () => {
  const lead = refused(await act.deleteOwn(SAM, 'sam_assistant'), 409);
  assert.match(lead.error, /lead/);
  assert.ok(rec('sam_assistant'));
  const missing = await act.deleteOwn(SAM, 'no_such');
  for (const n of ['alex_assistant', 'alex_notes', 'adm_agent', 'hub_lead']) assert.deepEqual(await act.deleteOwn(SAM, n), missing, n);
  refused(missing, 404);
  for (const n of ['alex_assistant', 'alex_notes', 'adm_agent', 'hub_lead']) assert.ok(rec(n), `${n} is still there`);
  const r = await quiet(() => act.deleteOwn(SAM, 'sam_recipehelper'));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(rec('sam_recipehelper'), undefined);
  assert.ok(rec('sam_extra') && rec('sam_assistant'), 'the others stay');
  // archived, not wiped: something of the agent is kept in the install's archive
  const found = [];
  (function walk(d, depth) { if (depth > 5) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (/archive|deleted/i.test(e.name) && e.isDirectory()) found.push(p); else if (e.isDirectory() && e.name !== 'node_modules' && e.name !== 'lib') walk(p, depth + 1); } })(ISO.inst, 0);
  const home = (() => { try { return fs.readdirSync(ISO.home); } catch { return []; } })();
  assert.ok(found.length > 0 || home.length > 0, 'an archive folder exists after the delete');
  // without the switch: nothing
  await act.setControl(SAM, null, { by: ADM });
  refused(await act.deleteOwn(SAM, 'sam_extra'), 403); assert.ok(rec('sam_extra'));
  await act.setControl(SAM, { ...ON }, { by: ADM });
});
test('a new owner drops personalLead and ownPolicy', async () => {
  await act.setLeadOwn(SAM, 'sam_extra');
  await act.changeOwn(SAM, 'sam_extra', { policy: { overrides: { web: 'ask' } } });
  assert.equal(rec('sam_extra').personalLead, true); assert.deepEqual(rec('sam_extra').ownPolicy, { web: 'ask' });
  const r = await agentsLib.updateAgentField('sam_extra', { owner: ALEX }, admCtx());
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(rec('sam_extra').owner, ALEX);
  assert.equal(rec('sam_extra').personalLead, undefined); assert.equal(rec('sam_extra').ownPolicy, undefined);
  assert.equal(own.owns(SAM, 'sam_extra'), false);
  // the same owner again keeps their choices
  await act.setControl(ALEX, { ...ON }, { by: ADM });
  await quiet(() => act.setLeadOwn(ALEX, 'sam_extra')); await quiet(() => act.changeOwn(ALEX, 'sam_extra', { policy: { overrides: { web: 'ask' } } }));
  await agentsLib.updateAgentField('sam_extra', { owner: ALEX }, admCtx());
  assert.equal(rec('sam_extra').personalLead, true); assert.deepEqual(rec('sam_extra').ownPolicy, { web: 'ask' });
  await agentsLib.updateAgentField('sam_extra', { owner: SAM }, admCtx());
  assert.equal(rec('sam_extra').personalLead, undefined);
  await act.setControl(ALEX, null, { by: ADM });
  await act.setLeadOwn(SAM, 'sam_assistant');
  assert.deepEqual(marked(SAM), ['sam_assistant']);
});

// ── the live list (what lib/agents getAgentsSync() hands to own-agents and tool-policy) ─────────────────────────────────
test('the live list: getAgentsSync() keeps personalLead, ownPolicy and ownMade of the stored record', async () => {
  await act.setControl(SAM, { ...ON }, { by: ADM });
  await quiet(() => act.changeOwn(SAM, 'sam_extra', { policy: { overrides: { web: 'ask' } } }));
  const made = await quiet(() => act.createOwn(SAM, { display: 'Live Check', model: PLAN }));
  assert.equal(made.ok, true, JSON.stringify(made));
  const stored = (n) => rec(n);
  assert.equal(stored('sam_assistant').personalLead, true); assert.deepEqual(stored('sam_extra').ownPolicy, { web: 'ask' }); assert.equal(stored(made.name).ownMade, true);
  const list = agentsLib.getAgentsSync(true);
  const got = (n) => list.find((a) => a.name === n);
  const missing = [];
  if (got('sam_assistant').personalLead !== true) missing.push('personalLead');
  if (JSON.stringify(got('sam_extra').ownPolicy) !== JSON.stringify({ web: 'ask' })) missing.push('ownPolicy');
  if (got(made.name).ownMade !== true) missing.push('ownMade');
  assert.deepEqual(missing, [], 'fields stored in agents.json but missing from the records getAgentsSync() returns');
});
const liveWith = async (fn) => { live = true; try { agentsLib.getAgentsSync(true); return await fn(); } finally { live = false; } };
test('the live list: leadOf and isPersonalLead find the lead through getAgentsSync()', () => liveWith(() => {
  assert.equal(own.isPersonalLead('sam_assistant'), true, 'isPersonalLead');
  assert.equal(own.leadOf(SAM) && own.leadOf(SAM).name, 'sam_assistant', 'leadOf');
}));
test('the live list: policyFor on the record getAgentsSync() returns applies ownPolicy', () => liveWith(() => {
  const r = pf(agentsLib.getAgentsSync(true).find((a) => a.name === 'sam_extra'));
  assert.equal(r.rules.web, 'ask');
}));
test('the live list: with unreadable accounts an own-made or lead agent is paused on pay-per-use', () => liveWith(() => {
  const deps = { accountsKnown: () => false };
  own.setDeps({ ...deps, parentOf: (n) => helpers[n] || null, isWorker: (n) => !!helpers[n], getAgents: () => agentsLib.getAgentsSync() || [] });
  try { assert.match(own.paidRefusalForAgent('sam_assistant', PAID) || '', /could not read the accounts/); }
  finally { own.setDeps({ parentOf: (n) => helpers[n] || null, isWorker: (n) => !!helpers[n], getAgents: () => (live ? agentsLib.getAgentsSync() || [] : disk()) }); }
}));
test('the live list: a new mark is seen at once after setPersonalLead / setLeadOwn / setControl (no stale cache)', async () => {
  live = true;
  try {
    agentsLib.getAgentsSync(true);                              // warm the 10 s cache
    assert.equal(agentsLib.setPersonalLead(SAM, 'sam_extra').success, true);
    assert.equal(own.leadOf(SAM) && own.leadOf(SAM).name, 'sam_extra', 'the person\'s lead right after the change (no forced reload)');
    agentsLib.getAgentsSync(true);
    const back = await quiet(() => act.setLeadOwn(SAM, 'sam_assistant'));
    assert.equal(back.ok, true);
    assert.equal(own.leadOf(SAM) && own.leadOf(SAM).name, 'sam_assistant');
    await act.setControl(SAM, null, { by: ADM });
    for (const a of disk()) if (a.owner === SAM) await agentsLib.updateAgentField(a.name, { owner: SAM }, admCtx());
    agentsLib.getAgentsSync(true);
    const r = await act.setControl(SAM, { ...ON }, { by: ADM });
    assert.equal(r.lead, 'sam_assistant', 'setControl answers with the lead it has just marked or kept');
  } finally { live = false; await act.setControl(SAM, { ...ON }, { by: ADM }); }
});

// ── the ledger ───────────────────────────────────────────────────────────────────────────────────────────────────────
function rows(sql, ...args) {
  const Database = require(path.join(ISO.inst, 'node_modules', 'better-sqlite3'));
  const db = new Database(ledger.file, { readonly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
const rec$ = (o) => ledger.record({ origin: 'chat', inputTokens: 100, outputTokens: 50, ...o });
const gate = (agent, model) => ledger.monthlyGate({ model, agent, turnStartedAt: clock.t });
const RUN = { start: Date.now() };

test('ledger: a row gets the account that owns the agent; a helper\'s row gets its agent\'s owner; others get none', () => {
  rec$({ agent: 'sam_assistant', model: PAID, costUsd: 1.5 });
  rec$({ agent: 'w1', model: PAID, costUsd: 0.5 });
  rec$({ agent: 'alex_assistant', model: PAID, costUsd: 3 });
  rec$({ agent: 'adm_agent', model: PAID, costUsd: 0.25 });
  rec$({ agent: 'hub_lead', model: PAID, costUsd: 0.75 });
  rec$({ agent: 'ghost', model: PAID, costUsd: 0.1 });
  const owner = (agent) => rows('SELECT owner FROM turns WHERE agent = ?', agent)[0].owner;
  assert.equal(owner('sam_assistant'), SAM); assert.equal(owner('w1'), SAM, 'a helper is booked for the agent that started it');
  assert.equal(owner('alex_assistant'), ALEX); assert.equal(owner('adm_agent'), ADM);
  assert.equal(owner('hub_lead'), null, 'the install\'s own agents have no account'); assert.equal(owner('ghost'), null);
});
test('personMonth: sums only the person\'s pay-per-use rows of the running month (helpers included)', () => {
  assert.equal(ledger.personMonth(SAM).total, 2);
  // plan, local, a failed call that reported nothing, other people's rows: not counted
  rec$({ agent: 'sam_assistant', model: PLAN, costUsd: 40 });
  rec$({ agent: 'sam_assistant', model: LOCAL, costUsd: 9 });
  rec$({ agent: 'sam_assistant', model: 'codex-cli/gpt-5.6', costUsd: 9 });
  ledger.record({ agent: 'sam_assistant', model: PAID, ok: false, origin: 'chat' });
  assert.equal(ledger.personMonth(SAM).total, 2);
  // an unpriced paid call: counted as unpriced, no dollars
  rec$({ agent: 'sam_assistant', model: 'weird/model' });
  const m = ledger.personMonth(SAM);
  assert.equal(m.total, 2); assert.equal(m.unpriced, 1);
  assert.ok(m.start < clock.t && clock.t < m.end);
  // last month's row is another month
  const now = clock.t; clock.t = now - 40 * 86400000; rec$({ agent: 'sam_assistant', model: PAID, costUsd: 100 }); clock.t = now;
  assert.equal(ledger.personMonth(SAM).total, 2);
  assert.equal(ledger.personMonth(SAM, { ts: now - 40 * 86400000 }).total, 100);
  assert.equal(ledger.personMonth(ALEX).total, 3); assert.equal(ledger.personMonth(PLAIN).total, 0); assert.equal(ledger.personMonth(ADM).total, 0.25, 'an admin\'s own row is the admin\'s');
  // rows written before the column existed count by the agents the person owns now
  const Database = require(path.join(ISO.inst, 'node_modules', 'better-sqlite3'));
  const db = new Database(ledger.file); db.prepare('UPDATE turns SET owner = NULL WHERE agent = ?').run('sam_assistant'); db.close();
  assert.equal(ledger.personMonth(SAM).total, 0.5 + 1.5, 'old rows of sam_assistant (now owned by sam) still count');
  assert.equal(ledger.personMonth(SAM).total, 2);
});
test('monthlyGate for a person: refuses an unticked model, refuses at the limit, lets plan and local through', async () => {
  await act.setControl(SAM, { models: null, paid: [PAID], monthlyUsd: 5 }, { by: ADM });
  // 2 of 5 spent
  assert.equal(gate('sam_assistant', PAID), null);
  assert.equal(gate('w1', PAID), null, 'a helper too');
  assert.match(gate('sam_assistant', 'openai/gpt-5.6').text, /has not allowed/, 'not ticked');
  rec$({ agent: 'w1', model: PAID, costUsd: 2.99 });
  assert.equal(gate('sam_assistant', PAID), null, '4.99 of 5');
  rec$({ agent: 'sam_assistant', model: PAID, costUsd: 0.01 });
  const g = gate('sam_assistant', PAID);
  assert.equal(g.refused, true); assert.match(g.text, /\$5\.00 .* used up \(\$5\.00 so far\)/);
  assert.equal(gate('w1', PAID).refused, true, 'a helper is stopped as well');
  for (const m of [PLAN, PLAN2, LOCAL, 'codex-cli/gpt-5.6', 'lmstudio/x']) assert.equal(gate('sam_assistant', m), null, `${m} always passes`);
  assert.equal(ledger.monthlyGate({ provider: 'claude-sdk', model: PAID, agent: 'sam_assistant' }), null);
  // the same person's agent made by them is gated as well; an agent of someone else is not touched by sam's limit
  assert.equal(gate('alex_assistant', PAID), null);
  // a raised limit opens it again
  await act.setControl(SAM, { models: null, paid: [PAID], monthlyUsd: 6 }, { by: ADM });
  assert.equal(gate('sam_assistant', PAID), null);
  // the switch off: back to the install's rules
  await act.setControl(SAM, null, { by: ADM });
  assert.equal(gate('sam_assistant', PAID), null);
  assert.equal(gate('sam_assistant', 'openai/gpt-5.6'), null);
  await act.setControl(SAM, { models: null, paid: [PAID], monthlyUsd: 5 }, { by: ADM });
  assert.equal(gate('sam_assistant', 'openai/gpt-5.6').refused, true);
});
test('monthlyGate: other members, admins and infrastructure agents answer exactly as without the feature', async () => {
  const combos = [];
  for (const agent of ['alex_assistant', 'plain_assistant', 'adm_agent', 'hub_lead', 'ghost', undefined, '']) for (const model of [PAID, 'openai/gpt-5.6', PLAN, LOCAL, 'weird/model']) combos.push([agent, model]);
  const answers = () => combos.map(([a, m]) => JSON.stringify(gate(a, m)));
  for (const cap of [null, 1, 1000]) {
    caps.monthlyUsd = cap;
    await act.setControl(SAM, null, { by: ADM }); await act.setControl(ALEX, null, { by: ADM });
    const without = answers();
    await act.setControl(SAM, { models: [PLAN], paid: [PAID], monthlyUsd: 0.01 }, { by: ADM });
    const withSam = answers();
    assert.deepEqual(withSam, without, `cap ${cap}: a stranger's switch changes nothing for others`);
    // Alex has the switch off ("plain" member with agents, ticked nothing): the same
    assert.equal(own.hasControl(PLAIN), false);
  }
  caps.monthlyUsd = null;
  // plain facts under the install's cap: over it everyone pays-per-use is refused, as ever
  caps.monthlyUsd = 1;
  assert.equal(gate('hub_lead', PAID).refused, true); assert.match(gate('hub_lead', PAID).text, /monthly pay-per-use cap/);
  assert.equal(gate('hub_lead', PLAN), null); assert.equal(gate('adm_agent', LOCAL), null);
  caps.monthlyUsd = null;
  assert.equal(gate('hub_lead', PAID), null); assert.equal(gate('adm_agent', PAID), null); assert.equal(gate('alex_assistant', PAID), null);
  await act.setControl(SAM, { ...ON }, { by: ADM });
});
test('monthlyGate: a person whose ledger cannot be read is paused on pay-per-use, still free on plan and local', async () => {
  await act.setControl(SAM, { models: null, paid: [PAID], monthlyUsd: 500 }, { by: ADM });
  assert.equal(gate('sam_assistant', PAID), null);
  const real = ledger.personMonth;
  // paidRefusal asks the shared ledger by name: make that one throw
  const shared = L('ledger').getLedger();
  assert.equal(shared, ledger);
  shared.personMonth = () => { throw new Error('db gone'); };
  try {
    assert.match(gate('sam_assistant', PAID).text, /could not read what you have spent/);
    assert.equal(gate('sam_assistant', PLAN), null); assert.equal(gate('sam_assistant', LOCAL), null);
    assert.equal(gate('alex_assistant', PAID), null);
  } finally { shared.personMonth = real; }
  assert.equal(gate('sam_assistant', PAID), null);
  await act.setControl(SAM, { ...ON }, { by: ADM });
});

// ── the routes of server.js ──────────────────────────────────────────────────────────────────────────────────────────
// server.js listens on import and no test in this repo starts it: the gates are cut out of its source and run against the real accounts and
// the real own-agents of the throwaway install; the routes' own lines are read.
const SERVER = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function fnSrc(head) {
  const at = SERVER.indexOf(head);
  assert.ok(at >= 0, head);
  let i = SERVER.indexOf('{', at), depth = 0;
  for (; i < SERVER.length; i++) { if (SERVER[i] === '{') depth++; else if (SERVER[i] === '}' && --depth === 0) break; }
  return SERVER.slice(at, i + 1);
}
const access = L('access');
const sessions = new Set();
const hubAuth = { hasUsers: () => true, getUser: (id) => auth.getUser(id), isLinkUser: (u) => access.isLinkUser(u), sessionStillValid: (sid, uid) => sessions.has(`${sid}:${uid}`) };
const gates = new Function('hubAuth', 'access', 'require', `${fnSrc('function liveAdminSession(req)')}\n${fnSrc('function livePersonSession(req)')}\n${fnSrc('function ownControlId(req)')}\nreturn { liveAdminSession, livePersonSession, ownControlId };`)(hubAuth, access, (m) => (m === './lib/own-agents' ? own : require(m)));
const session = (id, extra = {}) => { const sid = `s-${id}-${Math.random().toString(36).slice(2)}`; sessions.add(`${sid}:${id}`); return { hubUser: auth.getUser(id), hubSessionId: sid, hubIdentKind: 'user', ...extra }; };

test('route gate ownControlId: a member with the switch and a live browser session only', async () => {
  await act.setControl(SAM, { ...ON }, { by: ADM });
  assert.equal(gates.ownControlId(session(SAM)), SAM, 'a member with the switch');
  assert.equal(gates.ownControlId(session(PLAIN)), null, 'a member without it');
  assert.equal(gates.ownControlId(session(ADM)), null, 'an admin goes the admin way');
  assert.equal(gates.ownControlId(session(SAM, { hubToken: { id: 't1' } })), null, 'an API token');
  assert.equal(gates.ownControlId({ ...session(SAM), hubService: true }), null, 'the hub\'s own service');
  assert.equal(gates.ownControlId({ ...session(SAM), hubSessionId: 'not-a-session' }), null, 'a session that is no longer valid');
  assert.equal(gates.ownControlId({ ...session(SAM), hubPendingTotp: true }), null, 'a sign-in still waiting for its second factor');
  assert.equal(gates.ownControlId({ ...session(SAM), hubIdentKind: 'token' }), null);
  assert.equal(gates.ownControlId({}), null); assert.equal(gates.ownControlId({ hubUser: null }), null);
  // read fresh: the switch goes off, the same session no longer counts
  const s = session(SAM);
  await act.setControl(SAM, null, { by: ADM });
  assert.equal(gates.ownControlId(s), null);
  await act.setControl(SAM, { ...ON }, { by: ADM });
  assert.equal(gates.ownControlId(s), SAM);
  // a disabled account
  auth.updateUser(ALEX, { disabled: true }, { by: ADM }); await act.setControl(ALEX, { ...ON }, { by: ADM });
  assert.equal(gates.ownControlId(session(ALEX)), null);
  auth.updateUser(ALEX, { disabled: false }, { by: ADM }); await act.setControl(ALEX, null, { by: ADM });
});
test('route gate liveAdminSession: only an admin\'s own browser session may put the switch', () => {
  assert.equal(gates.liveAdminSession(session(ADM)), true);
  assert.equal(gates.liveAdminSession(session(SAM)), false, 'a member (403)');
  assert.equal(gates.liveAdminSession(session(PLAIN)), false);
  assert.equal(gates.liveAdminSession(session(ADM, { hubToken: { id: 't' } })), false, 'a token');
  assert.equal(gates.liveAdminSession({ ...session(ADM), hubService: true }), false);
  assert.equal(gates.liveAdminSession({ hubUser: auth.getUser(ADM) }), false, 'no session');
});
test('the routes\' source: /api/my-agents, /api/my-agents/lead, /api/my-models and PUT /api/users/<id>/control', () => {
  const at = SERVER.indexOf("['/api/my-agents', '/api/my-agents/lead', '/api/my-models'].includes(pathname)");
  assert.ok(at > 0);
  const route = SERVER.slice(at, SERVER.indexOf('// This person\'s page mode and theme', at));
  assert.match(route, /livePersonSession\(req\)/, 'their own browser session, read now');
  assert.match(route, /!who \|\| !req\.hubUser \|\| !oa\.hasControl\(who\.id\)\) return jsonResponse\(res, 403/, 'no session, no switch: 403 before anything is read');
  assert.ok(route.indexOf('hasControl') < route.indexOf('readBody'), 'the gate comes before the body is read');
  assert.match(route, /pathname === '\/api\/my-models' && req\.method === 'GET'/);
  assert.match(route, /req\.method !== 'POST' \|\| pathname === '\/api\/my-models'\) return jsonResponse\(res, 405/);
  assert.match(route, /act\.createOwn\(who\.id,/); assert.match(route, /act\.setLeadOwn\(who\.id, b\.agent\)/);
  assert.doesNotMatch(route, /\bowner:\s*b\.|sandbox:\s*b\.|lead:\s*b\.|isolated:\s*b\./, 'owner, box and lead are never taken from the body');
  // the control route
  const cAt = SERVER.indexOf('/^\\/api\\/users\\/([^/]+)\\/control$/.test(pathname)');
  assert.ok(cAt > 0);
  const control = SERVER.slice(cAt, SERVER.indexOf("if (/^\\/api\\/users\\/([^/]+)$/.test(pathname) && req.method === 'PATCH')", cAt));
  assert.ok(control.indexOf('liveAdminSession(req)') > 0 && control.indexOf('liveAdminSession(req)') < control.indexOf('authJson'), 'the admin check comes first');
  assert.match(control, /liveAdminSession\(req\)\) return jsonResponse\(res, 403/);
  assert.match(control, /isLinkUser\(person\)\) return jsonResponse\(res, 404/);
  assert.match(control, /by: req\.hubUser\.id/, 'the audit names the admin');
  // the three agent routes ask ownControlId only after the shared owner/admin check, and never for anything but the own path
  const uses = [...SERVER.matchAll(/ownControlId\(req\)/g)].length;
  assert.equal(uses, 4, 'the definition has none; three routes and the one definition line');
  for (const fn of ['setModelOwn', 'changeOwn', 'deleteOwn']) {
    const i = SERVER.indexOf(`const mine = ownControlId(req); if (mine) { const r = await require('./lib/own-agents-actions').${fn}(mine,`);
    assert.ok(i > 0, fn);
    assert.ok(SERVER.lastIndexOf('agentChangeRefused(req, name)', i) > SERVER.lastIndexOf('if (/^\\/api\\/agents\\/', i), `${fn}: the shared owner-or-admin check comes first`);
  }
});
test('for a foreign agent and a missing one the shared check answers alike (the owner-only sentence), before any own-agents code runs', () => {
  const memberUser = auth.getUser(SAM);
  const rec$$ = (n) => disk().find((a) => a.name === n) || null;
  const answer = (n) => access.mayChangeAgent(memberUser, rec$$(n));
  assert.equal(answer('alex_assistant'), false); assert.equal(answer('alex_notes'), false); assert.equal(answer('adm_agent'), false); assert.equal(answer('no_such'), false);
  assert.equal(answer('sam_assistant'), true);
});
