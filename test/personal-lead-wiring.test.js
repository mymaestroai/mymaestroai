'use strict';
// A person's own lead agent in lib/sdk-chat.js: the six tools on both lists, its prompt text on every chain, request_agent's words, the
// introduction. Real sdk-chat in a throwaway install; the people and their agents are in-memory (own-agents setDeps).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('pl-wiring-', { copy: ['templates/settings-records.json', 'templates/behaviour-changes.json', 'templates/personal-lead'] });
const L = (m) => require(path.join(inst.lib, m));

const auth = L('auth').getAuth();
const SAM = auth.createUser({ login: 'sam@example.test', name: 'Sam', role: 'member', password: 'sam-long-password-1' }).user.id;
const ANN = auth.createUser({ login: 'ann@example.test', name: 'Ann', role: 'member', password: 'ann-long-password-1' }).user.id;
const ROOT = auth.createUser({ login: 'root@example.test', name: 'Root', role: 'admin', password: 'root-long-password-1' }).user.id;
const AGENTS = [
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'sam_lead', model: 'claude-sdk/claude-sonnet-5-5', display: 'Sam Lead', category: 'primary', owner: SAM, personalLead: true },
  { name: 'sam_main2', model: 'claude-sdk/claude-sonnet-5-5', display: 'Second', category: 'primary', owner: SAM },
  { name: 'sam_helper', model: 'claude-sdk/claude-sonnet-5-5', display: 'Helper', category: 'specialist', owner: SAM },
  { name: 'ann_main', model: 'claude-sdk/claude-sonnet-5-5', display: 'Ann Main', category: 'primary', owner: ANN },
  { name: 'ann_helper', model: 'claude-sdk/claude-sonnet-5-5', display: 'Ann Helper', category: 'specialist', owner: ANN },
];
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify(AGENTS));
fs.writeFileSync(path.join(inst.data, 'behaviour-reviews.json'), JSON.stringify({ entries: Object.fromEntries(['ask-lead-for-workers', 'work-suggestions', 'hand-off-guidance', 'work-check-ins'].map((id) => [id, { state: 'on', v: 1 }])) }));
const USERS = {
  [SAM]: { id: SAM, login: 'sam@example.test', name: 'Sam', role: 'member', control: { on: true, models: null, paid: [], monthlyUsd: null } },
  [ANN]: { id: ANN, login: 'ann@example.test', name: 'Ann', role: 'member' },
  [ROOT]: { id: ROOT, login: 'root@example.test', name: 'Root', role: 'admin' },
};
const own = L('own-agents');
L('agents').getAvailableModels = async () => ['claude-sdk/claude-sonnet-5-5', 'claude-sdk/claude-haiku-5-5'];   // no sign-in or key in a test run
let acted = [];
own.setDeps({ accountsKnown: () => true, getUser: (id) => USERS[id] || null, getAgents: () => AGENTS, getSetting: () => undefined, parentOf: () => null, isWorker: () => false, spentUsd: () => 0, priced: () => true });
const sdk = L('sdk-chat');
const S = sdk.__settingsTool;
const P = sdk.__personalLead;
const T = L('personal-lead-tools');
const PL = L('personal-lead');
const bus = L('hub-events').events;
const tw = L('temporal-workers');

let turnN = 0;
function startTurn(agent, { typed = SAM, member = true, over = {} } = {}) {
  const t = { turnId: `${agent}-t${++turnN}`, origin: { kind: 'user' }, personKey: typed, tainted: false, typed: '', voice: false, abortController: new AbortController(), ...over };
  S.turnRegistry.set(agent, t);
  if (member) P.memberTypedAgents.add(agent); else P.memberTypedAgents.delete(agent);
  return t;
}
function endTurn(agent) { S.turnRegistry.delete(agent); P.memberTypedAgents.delete(agent); sdk.__turn.handOffTurnAgents.delete(agent); }
function fakeRes() {
  const chunks = [];
  return { chunks, writableEnded: false, destroyed: false, on() {}, write(s) { chunks.push(String(s)); return true; },
    events() { const out = []; for (const c of chunks) for (const line of c.split('\n')) if (line.startsWith('data: ')) { try { out.push(JSON.parse(line.slice(6))); } catch {} } return out; } };
}
const sdkStub = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };
const SIX = T.TOOL_NAMES;
const gatewayNames = (agent, depth = 0, tiger = false) => sdk.__forOwner.getWorkspaceTools(agent, fakeRes(), depth, tiger, null, null, null, null).map((t) => t.name);
const mcpTools = async (agent, opts = {}) => (await sdk.__askUser.buildHubMcpServer(agent, fakeRes(), sdkStub, opts)).tools;
const has = (names) => SIX.filter((n) => names.includes(n));
const tick = () => new Promise((r) => setImmediate(r));
after(() => { for (const a of AGENTS) endTurn(a.name); });

test('the six tools are on both lists for a personal lead in a turn its person typed', async () => {
  assert.equal(SIX.length, 6);
  startTurn('sam_lead');
  assert.equal(P.personalLeadOffered('sam_lead', { depth: 0 }), true);
  assert.deepEqual(has(gatewayNames('sam_lead')), SIX);
  const tools = await mcpTools('sam_lead');
  assert.deepEqual(has(tools.map((t) => t.name)), SIX);
  const mine = tools.find((t) => t.name === 'my_agents');
  assert.ok(mine.shape && mine.opts, 'a zod shape, and the same extras as the other tools');
  endTurn('sam_lead');
});

test('create_agent is not listed for a person with the switch (lead or not); the install\'s lead keeps it', async () => {
  startTurn('sam_lead'); startTurn('sam_main2');
  for (const a of ['sam_lead', 'sam_main2']) assert.ok(!(await mcpTools(a)).map((t) => t.name).includes('create_agent'), a);
  endTurn('sam_lead'); endTurn('sam_main2');
  startTurn('maestro', { typed: ROOT, member: false });
  assert.ok((await mcpTools('maestro')).map((t) => t.name).includes('create_agent'));
  startTurn('ann_main', { typed: ANN });
  assert.ok((await mcpTools('ann_main')).map((t) => t.name).includes('create_agent'), 'a member without the switch: as before');
  endTurn('maestro'); endTurn('ann_main');
});

test('the tools are absent in every other case', async () => {
  const none = async (label, agent, { depth = 0, tiger = false, ephemeral = false } = {}) => {
    if (!ephemeral) assert.deepEqual(has(gatewayNames(agent, depth, tiger)), [], `gateway: ${label}`);   // the gateway list has no ephemeral flag: its prompt chain sits inside `!ephemeral`
    assert.deepEqual(has((await mcpTools(agent, { consultationDepth: depth, tigerTeam: tiger, ephemeral })).map((t) => t.name)), [], `mcp: ${label}`);
    assert.equal(P.personalLeadOffered(agent, { depth, tigerTeam: tiger, ephemeral }), false, `offered: ${label}`);
  };
  startTurn('maestro', { typed: ROOT, member: false });
  await none('the install\'s lead', 'maestro');
  endTurn('maestro');
  startTurn('sam_lead', { typed: ROOT, member: false });
  await none('the same agent in a turn an admin typed', 'sam_lead');
  endTurn('sam_lead');
  startTurn('sam_lead', { over: { origin: { kind: 'schedule' } }, member: false });
  await none('a scheduled turn (not typed: no member-typed mark)', 'sam_lead');
  endTurn('sam_lead');
  startTurn('sam_lead');
  sdk.__turn.handOffTurnAgents.set('sam_lead', { id: 'ho-1' });
  await none('a hand-off turn', 'sam_lead');
  sdk.__turn.handOffTurnAgents.delete('sam_lead');
  await none('a consultation', 'sam_lead', { depth: 1 });
  await none('a Tiger Team', 'sam_lead', { tiger: true });
  await none('an ephemeral turn', 'sam_lead', { ephemeral: true });
  endTurn('sam_lead');
  // a temporary helper of the lead
  const helper = tw.createVirtual({ parent: 'sam_lead', model: 'claude-sdk/claude-sonnet-5-5', label: 'helper' });
  const helperId = typeof helper === 'string' ? helper : helper.id;
  assert.ok(tw.isVirtual(helperId));
  startTurn(helperId);
  await none('a temporary helper of the lead', helperId);
  endTurn(helperId);
  tw.releaseVirtual(helperId);
  startTurn('ann_main', { typed: ANN });
  await none('a member without the switch', 'ann_main');
  endTurn('ann_main');
  startTurn('sam_main2');
  await none('the person\'s other agent', 'sam_main2');
  endTurn('sam_main2');
  // the switch goes off: the mark alone is no lead
  USERS[SAM].control.on = false;
  startTurn('sam_lead');
  await none('the switch is off', 'sam_lead');
  endTurn('sam_lead');
  USERS[SAM].control.on = true;
  // no turn at all
  assert.equal(P.personalLeadOffered('sam_lead', { depth: 0 }), false);
  assert.equal(P.personalLeadOffered(undefined, {}), false);
});

test('request_agent: the lead\'s description says what only an administrator can make; everybody else keeps the old words', async () => {
  startTurn('sam_lead');
  const mine = (await mcpTools('sam_lead')).find((t) => t.name === 'request_agent');
  assert.match(mine.description, /only an administrator can make/);
  assert.match(mine.description, /create_my_agent/);
  assert.doesNotMatch(mine.description, /\bhub\b/);
  const gw = sdk.__forOwner.getWorkspaceTools('sam_lead', fakeRes(), 0, false, null, null, null, null).find((t) => t.name === 'request_agent');
  assert.equal(gw.description, mine.description);
  endTurn('sam_lead');
  startTurn('ann_main', { typed: ANN });
  const old = (await mcpTools('ann_main')).find((t) => t.name === 'request_agent').description;
  assert.match(old, /^Ask the hub administrator for a new permanent agent or a whole team/);
  assert.equal(P.requestAgentDescFor('ann_main'), old);
  assert.equal(P.requestAgentDescFor('sam_main2'), old);
  endTurn('ann_main');
});

test('prompt text: the lead gets its section, another main agent two lines, the rest nothing', () => {
  const lead = P.personalLeadTextFor('sam_lead');
  assert.match(lead, /^\n\n## YOU LEAD SAM'S AGENTS/);
  assert.ok(lead.length <= PL.PROMPT_MAX + 10);
  for (const n of SIX) assert.ok(lead.includes(n), n);
  const other = P.personalLeadTextFor('sam_main2');
  assert.match(other, /Sam Lead/);
  assert.match(other, /sam_lead/);
  assert.ok(other.split('\n').filter(Boolean).length <= 3);
  assert.equal(P.personalLeadTextFor('ann_main'), '');
  assert.equal(P.personalLeadTextFor('maestro'), '');
  assert.equal(P.personalLeadTextFor('nobody'), '');
});

test('a turn an administrator types: the lead\'s section becomes the administrator one, the six tools gone; then back', () => {
  const SIX6 = ['my_agents', 'my_agent_files', 'create_my_agent', 'change_my_agent', 'delete_my_agent', 'my_team'];
  try {
    startTurn('sam_lead', { typed: ROOT, member: false });
    P.ownerTurnAgents.add('sam_lead');
    const lead = P.personalLeadTextFor('sam_lead');
    assert.match(lead, /^\n\n## YOU LEAD SAM'S AGENTS/);
    assert.match(lead, /An administrator is typing in this chat now/);
    const names = gatewayNames('sam_lead');
    for (const n of SIX6) assert.ok(!names.includes(n), `absent in an admin turn: ${n}`);
  } finally {
    P.ownerTurnAgents.delete('sam_lead');
    endTurn('sam_lead');
  }
  startTurn('sam_lead');
  const back = P.personalLeadTextFor('sam_lead');
  assert.ok(back.includes('create_my_agent'), 'create_my_agent is back');
  assert.doesNotMatch(back, /An administrator is typing in this chat now/);
  const names = gatewayNames('sam_lead');
  for (const n of SIX6) assert.ok(names.includes(n), `back: ${n}`);
  endTurn('sam_lead');
});

test('prompt text: it sits right after the team guidance on all three chains and in the slim branch, never for an ephemeral turn', () => {
  const src = fs.readFileSync(path.join(inst.lib, 'sdk-chat.js'), 'utf8');
  // gateway (full), Claude client, Codex
  assert.equal((src.match(/\(await teamGuidanceTextFor\(agentName\)\) \+ personalLeadTextFor\(agentName\) \+ \(await askLeadTextFor\(agentName\)\)/g) || []).length, 3);
  // the slim branch
  assert.match(src, /slimPolicyText\(workerPolicy, gwRoster, \{ isolated: isIsolatedTurn\(agentName\) \}\) \+ \(await specialistsTextFor\(agentName, \{ namesOnly: true \}\)\) \+ personalLeadTextFor\(agentName\);/);
  // the two chains that can be ephemeral skip the whole policy text then; the gateway chain sits inside `!ephemeral &&`
  assert.equal((src.match(/const workerPolicyText = ephemeral \? '' : [^\n]*personalLeadTextFor\(agentName\)/g) || []).length, 2);
  assert.match(src, /if \(!ephemeral && !temporalWorkers\.isVirtual\(agentName\)\) \{\n[^\n]*browserToolsLib/);
});

test('request_agent lines: "need a worker?" and the work practices', async () => {
  // not on: nothing at all, for anyone
  // work-practices itself, all texts
  const WP = L('work-practices');
  const base = { agent: { category: 'primary' }, checkIns: true, suggestions: true, handOffs: true, parallel: true, batch: true };
  const member = WP.textFor({ ...base, member: true });
  assert.match(member, /ask for a new agent with request_agent; an admin decides\./);
  assert.match(member, /ask for one with request_agent\./);
  const lead = WP.textFor({ ...base, member: true, own: { lead: true } });
  assert.doesNotMatch(lead, /request_agent/);
  assert.match(lead, /make it yourself with create_my_agent/);
  assert.doesNotMatch(lead, /AGENT-PLAYBOOK/);
  const other = WP.textFor({ ...base, member: true, own: { leadName: 'Sam Lead' } });
  assert.doesNotMatch(other, /request_agent/);
  assert.match(other, /ask Sam Lead in its own chat to build a new agent/);
  assert.match(other, /ask Sam Lead in its own chat to add one/);
  // members without the switch, the admin side, the lead: byte for byte as before
  assert.equal(WP.textFor({ ...base, member: true, own: null }), member);
  assert.equal(WP.textFor({ ...base, member: true }), WP.textFor({ ...base, member: true, own: undefined }));
  const adminLead = WP.textFor({ ...base, isLead: true });
  assert.match(adminLead, /build a new agent yourself, following AGENT-PLAYBOOK\.md\./);
  assert.match(adminLead, /Build partners/);
  assert.equal(WP.textFor({ ...base, leadName: 'maestro' }).includes('ask maestro to build a new agent (consult_agent)'), true);
});

test('askLeadTextFor and the practices, switched on: the lead and its person\'s agents do not hear request_agent; members without the switch hear exactly what they did', async () => {
  assert.equal(L('behaviour-changes').isOn('ask-lead-for-workers'), true);
  const SPEC = 'with the job, a proposed name and the model tier you think it needs';
  const ask = sdk.__consult.askLeadTextFor;
  assert.equal(await ask('sam_lead'), '');
  assert.equal(await ask('sam_main2'), `\n\n## NEED A WORKER?\nWhen you need a worker or a specialist you don't have, tell the person you work for to ask Sam Lead in its own chat, ${SPEC}; it makes the agent when they ask it there.`);
  assert.doesNotMatch(await ask('sam_helper'), /request_agent|consult_agent/);
  assert.equal(await ask('ann_main'), `\n\n## NEED A WORKER?\nWhen you need a worker or a specialist you don't have, use request_agent ${SPEC}; an admin decides.`);
  assert.equal(await ask('ann_helper'), `\n\n## NEED A WORKER?\nWhen you need a worker or a specialist you don't have, ask ann_main (consult_agent) ${SPEC}; it asks for the agent through its own request.`);
  const wp = sdk.__followUps.workPracticesTextFor;
  assert.doesNotMatch(await wp('sam_lead'), /request_agent/);
  assert.doesNotMatch(await wp('sam_main2'), /request_agent/);
  assert.match(await wp('ann_main'), /request_agent/);
});

test('a real call through the gateway handler and the MCP handler reaches own-agents-actions with the person\'s id', async () => {
  const actions = L('own-agents-actions');
  const real = { createOwn: actions.createOwn };
  const seen = [];
  T.setDeps({ actions: () => ({ ...actions, createOwn: async (uid, spec) => { seen.push([uid, spec.display || spec.name]); return { ok: true, name: 'sam_zed', display: 'Zed' }; } }) });
  own.setTurnReader((agent) => { const t = S.turnRegistry.get(agent); return t ? { typedBy: SAM, depth: 0, tainted: false } : null; });
  startTurn('sam_lead');
  const gw = sdk.__forOwner.getWorkspaceTools('sam_lead', fakeRes(), 0, false, null, null, null, null).find((t) => t.name === 'create_my_agent');
  const out1 = await gw.handler({ name: 'Zed', reason: 'asked' });
  assert.match(String(out1), /^(Made|Created|Done)/i, String(out1));
  const mcp = (await mcpTools('sam_lead')).find((t) => t.name === 'create_my_agent');
  const out2 = await mcp.handler({ name: 'Zed', reason: 'asked' });
  assert.match(out2.content[0].text, /^(Made|Created|Done)/i, out2.content[0].text);
  assert.ok(seen.length >= 2, JSON.stringify(seen));
  assert.ok(seen.every(([uid]) => uid === SAM));
  // a tool kept from an earlier turn does nothing in a later one
  const old = gw;
  endTurn('sam_lead');
  startTurn('sam_lead');
  assert.match(String(await old.handler({ name: 'Zed2', reason: 'asked' })), /only available/);
  assert.equal(seen.length, 2);
  // an admin-typed turn at call time: nothing
  endTurn('sam_lead');
  startTurn('sam_lead', { typed: ROOT, member: false });
  const later = await sdk.__personalLead.runPersonalLeadTool('create_my_agent', 'sam_lead', fakeRes(), { name: 'Zed3', reason: 'asked' }, 0, null, S.turnRegistry.get('sam_lead'));
  assert.match(later, /only available/);
  // stopped
  endTurn('sam_lead');
  const t = startTurn('sam_lead');
  const ac = new AbortController(); ac.abort();
  assert.match(await sdk.__personalLead.runPersonalLeadTool('create_my_agent', 'sam_lead', fakeRes(), { name: 'Zed4', reason: 'asked' }, 0, ac.signal, t), /only available/);
  assert.equal(seen.length, 2);
  endTurn('sam_lead');
  T.setDeps(null);
  void real;
});

test('a card the tool raises goes to the person only, on the lead\'s chat (ask = runAskUser)', async () => {
  const t = startTurn('sam_lead', { over: { tainted: true } });
  own.setTurnReader((agent) => { const x = S.turnRegistry.get(agent); return x ? { typedBy: SAM, depth: 0, tainted: x.tainted === true } : null; });
  const res = fakeRes();
  const tool = sdk.__forOwner.getWorkspaceTools('sam_lead', res, 0, false, null, null, null, null).find((x) => x.name === 'delete_my_agent');
  const p = tool.handler({ agent: 'sam_helper', reason: 'You asked to remove it.' });
  let ev;
  for (let i = 0; i < 300 && !ev; i++) { await tick(); await new Promise((r) => setTimeout(r, 10)); ev = res.events().map((e) => e.gateway).find((g) => g && g.type === 'ask_user_question'); }
  assert.ok(ev, 'a card');
  assert.equal(ev.reason, 'You asked to remove it.');
  sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Cancel' }, agent: 'sam_lead' }, { isAdmin: false, personKey: SAM });
  assert.match(await p, /did not confirm/);
  assert.equal(t.tainted, true);
  endTurn('sam_lead');
});

test('the introduction is appended once when the switch goes on, written like a link answer', async () => {
  const told = path.join(inst.data, 'told-test.json');
  PL.setStoreForTests(told);
  const lines = [];
  // the hook that sdk-chat installed at set-up writes through appendLinkAnswer; here the same function is tried with a recorder
  const r1 = await PL.announce(SAM, 'sam_lead', { append: async (name, text, opts) => { lines.push([name, text, opts]); } });
  const r2 = await PL.announce(SAM, 'sam_lead', { append: async (name, text, opts) => { lines.push([name, text, opts]); } });
  assert.equal(r1.told, true);
  assert.equal(r2.told, false);
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], 'sam_lead');
  assert.equal(lines[0][2].taskId, 'personal-lead-' + SAM);
  // and the real append: appendLinkAnswer writes one line in the lead's chat, with no model turn, once per taskId
  fs.mkdirSync(path.join(inst.data, 'conversations'), { recursive: true });
  const w1 = await P.appendLinkAnswer('sam_lead', 'Hello, I am your lead.', { taskId: 'personal-lead-' + SAM, identity: L('agents').agentIdentity('sam_lead') });
  const w2 = await P.appendLinkAnswer('sam_lead', 'Hello, I am your lead.', { taskId: 'personal-lead-' + SAM, identity: L('agents').agentIdentity('sam_lead') });
  assert.equal(w1, true);
  assert.equal(w2, false);
  const log = fs.readFileSync(path.join(inst.data, 'conversations', 'sam_lead.jsonl'), 'utf8');
  assert.equal(log.split('\n').filter((l) => l.includes('Hello, I am your lead.')).length, 1);
  // the whole way: the switch goes on (the hook sdk-chat installed), the introduction is written once, a second time nothing
  PL.setStoreForTests(path.join(inst.data, 'told-hook.json'));
  fs.writeFileSync(path.join(inst.data, 'conversations', 'sam_lead.jsonl'), '');
  own.switched({ userId: SAM, on: true, leadAgent: 'sam_lead' });
  own.switched({ userId: SAM, on: true, leadAgent: 'sam_lead' });
  for (let i = 0; i < 300 && !fs.readFileSync(path.join(inst.data, 'conversations', 'sam_lead.jsonl'), 'utf8').includes('"assistant"'); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 100));
  const lines2 = fs.readFileSync(path.join(inst.data, 'conversations', 'sam_lead.jsonl'), 'utf8').split('\n').filter((l) => l.includes(PL.introText('Sam Lead').slice(0, 30)));
  assert.equal(lines2.length, 1);
  // the switch hook is installed once (a second install does nothing) and never throws when the append fails
  assert.equal(PL.install({ append: async () => { throw new Error('x'); } }), false);
  PL.setStoreForTests(path.join(inst.data, 'told-test2.json'));
  const bad = await PL.announce(SAM, 'sam_lead', { append: async () => { throw new Error('disk'); } });
  assert.equal(bad.told, false);
  void bus;
});

test('lazy-tools: the six names are up front; settings-tool: four do not taint, my_agent_files and change_my_agent do', () => {
  const lazy = L('lazy-tools');
  for (const n of SIX) { assert.ok(lazy.TURN_TOOLS.has(n), n); assert.equal(lazy.isCore(n), true, n); assert.equal(lazy.isCore(`mcp__agent-hub__${n}`), true, n); }
  const st = L('settings-tool');
  for (const n of ['my_agents', 'create_my_agent', 'delete_my_agent', 'my_team']) assert.equal(st.taintsTurn(n), false, n);
  for (const n of ['my_agent_files', 'change_my_agent']) assert.equal(st.taintsTurn(n), true, n);
});

test('my_agents list and show mark the turn (descriptions can come from outside); guide and models do not', () => {
  const src = fs.readFileSync(path.join(inst.lib, 'sdk-chat.js'), 'utf8');
  const at = src.indexOf('async function runPersonalLeadTool('); const body = src.slice(at, src.indexOf('\n}\n', at));
  const line = body.split('\n').find((l) => l.includes('settingsToolLib.taint('));
  assert.ok(line && body.indexOf(line) < body.indexOf("require('./personal-lead-tools').run("), 'marked before the tool answers');
  const f = new Function('name', 'args', 'settingsToolLib', 'turnRegistry', 'agentName', line);
  const marked = (name, args) => { const turn = {}; f(name, args, L('settings-tool'), new Map([['a', turn]]), 'a'); return turn.tainted === true; };
  for (const action of ['list', 'show', undefined, 'other']) assert.equal(marked('my_agents', { action }), true, String(action));
  for (const action of ['guide', 'models']) assert.equal(marked('my_agents', { action }), false, action);
  assert.equal(marked('create_my_agent', {}), false);
});

test('make_lead always needs the person\'s card', () => {
  assert.match(T.TOOLS.find((t) => t.name === 'change_my_agent').description, /always for make_lead/);
});

test('no text people read says "hub" in the new wiring texts', () => {
  const src = fs.readFileSync(path.join(inst.lib, 'sdk-chat.js'), 'utf8');
  const m = src.match(/const REQUEST_AGENT_DESC_PERSONAL = '([^\n]*)';/);
  assert.ok(m);
  assert.doesNotMatch(m[1], /\bhub\b/i);
  assert.ok(!/[\uFE0F\u200D]/.test(m[1]));
});

test('an agent the person cannot see and one that does not exist get the same sentence, on every tool that names an agent', async () => {
  const src = fs.readFileSync(path.join(inst.lib, 'sdk-chat.js'), 'utf8');
  const at = src.indexOf('const AGENT_ARGS = {'); const code = src.slice(at, src.indexOf("/** The gateway loop's handlers, each wrapped: the turn", at));
  const make = (person, peers) => new Function('hasOwnPerson', 'peerAgents', `${code}; return { unseenAgentRefusal, hideUnseenAgents };`)(() => person, peers);
  const f = make(true, async () => [{ name: 'sam_notes', display: 'Notes' }]);
  for (const [tool, key] of [['consult_agent', 'agent'], ['hand_off', 'agent'], ['schedule_task', 'agent'], ['run_job', 'report_to']]) {
    const hidden = await f.unseenAgentRefusal('sam_lead', tool, { [key]: 'other_agent' });
    assert.match(hidden, /You have no agent with that name/); assert.equal(await f.unseenAgentRefusal('sam_lead', tool, { [key]: 'no_such' }), hidden, tool);
    for (const ok of ['sam_notes', 'Notes', 'sam_lead', '', undefined]) assert.equal(await f.unseenAgentRefusal('sam_lead', tool, { [key]: ok }), null, `${tool} ${ok}`);
  }
  assert.match(await f.unseenAgentRefusal('sam_lead', 'board_create', { members: ['sam_notes', 'other_agent'] }), /no agent with that name/);
  assert.equal(await f.unseenAgentRefusal('sam_lead', 'consult_agent', { agent: 'x', consult_id: 'c1', answer: 'y' }), null, 'an answer to a question');
  assert.equal(await make(false, async () => []).unseenAgentRefusal('kim_a', 'consult_agent', { agent: 'other_agent' }), null, 'everybody else: as before');
  assert.match(await make(true, async () => { throw new Error('x'); }).unseenAgentRefusal('sam_lead', 'consult_agent', { agent: 'sam_notes' }), /could not be read/);
  const ran = []; const h = new Map([['consult_agent', async (a) => { ran.push(a.agent); return 'ran'; }]]);
  f.hideUnseenAgents('sam_lead', h);
  assert.match(await h.get('consult_agent')({ agent: 'other_agent' }), /no agent/); assert.equal(await h.get('consult_agent')({ agent: 'sam_notes' }), 'ran'); assert.deepEqual(ran, ['sam_notes']);
});
