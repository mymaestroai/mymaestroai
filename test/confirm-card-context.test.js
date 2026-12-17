'use strict';
// Confirm cards say who is asking and why (server side): every card's stream event, hub event and remembered question carry the agent
// (name, display name, icon), the kind of card, the reason (the agent's own words, or the hub's sentence for a hub-built card), the turn,
// when it was asked, the real wait and what happens without an answer; a change card carries its record id and how it takes effect
// (restartKind). Every agent-called tool that raises a card is refused without a reason, before any card. Approvals carry who asks,
// the wait and onNoAnswer 'denied'.
// Runs against a throwaway install copy (test/helpers/isolated-install.js): nothing under the real data/ is touched; no model or network call.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('card-ctx-', { copy: ['templates/settings-records.json', 'templates/behaviour-changes.json'] });
const L = (m) => require(path.join(inst.lib, m));
const auth = L('auth').getAuth();
const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
// the agents are written before sdk-chat loads, so the first read of the roster sees them
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'hazel', model: 'openai/gpt-5.6', display: 'Hazel Bright', icon: '🦉', category: 'specialist', owner: admin.id },
]));
const sdk = L('sdk-chat');
const settingsTool = L('settings-tool');
const localModelTool = L('local-model-tool');
const records = L('settings-records');
const cardReason = L('card-reason');
const connectorAccess = L('connector-access');
const behaviourSwitch = L('behaviour-switch');
const modelOffer = L('model-offer-switch');
const teamPlan = L('team-plan');
const { createApprovals } = L('approvals');
const bus = L('hub-events').events;
const { runAskUser, buildHubMcpServer, pendingQuestions, ASK_USER_TIMEOUT_MS } = sdk.__askUser;
const S = sdk.__settingsTool;

const REFUSAL = 'Say why in one sentence (reason): it is shown to the person on the card.';
const BOX = 'OPT-0053', UNLOCK = 'OPT-0509', HALT = 'OPT-0542';

const convDir = path.join(inst.data, 'conversations');
fs.mkdirSync(convDir, { recursive: true });
after(() => { pendingQuestions.clear(); });

function fakeRes() {
  const chunks = [];
  return { chunks, writableEnded: false, destroyed: false, on() {}, write(s) { chunks.push(String(s)); return true; },
    events() { const out = []; for (const c of chunks) for (const line of c.split('\n')) if (line.startsWith('data: ')) { try { out.push(JSON.parse(line.slice(6))); } catch {} } return out; } };
}
const questionsOf = (res) => res.events().map((e) => e.gateway).filter((g) => g && g.type === 'ask_user_question');
const tick = () => new Promise((r) => setImmediate(r));
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; let v; while (!(v = fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return v; };
let turnN = 0;
function startTurn(agent, over = {}) {
  const t = { turnId: `${agent}-t${++turnN}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, abortController: new AbortController(), ...over };
  S.turnRegistry.set(agent, t);
  return t;
}
const sdkStub = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };

// ── the payload ───────────────────────────────────────────────────────────────────────────────────

test('the stream event, the hub event and the remembered question carry who asks, why, the turn, the wait and the no-answer words', async () => {
  const turn = startTurn('hazel');
  const seen = [];
  const off = bus.onPublish((ev) => { if (ev && ev.type === 'ask_user') seen.push(ev); });
  const res = fakeRes();
  try {
    const before = Date.now();
    const p = runAskUser('hazel', res, { question: 'Which colour?', options: ['Green', 'Blue'], reason: '  You asked me to\n paint the shed.  ' });
    await tick();
    const [ev] = questionsOf(res);
    assert.ok(ev, 'the stream event went out');
    const want = { agent: 'hazel', agentDisplay: 'Hazel Bright', agentIcon: '🦉', kind: 'ask_user', reason: 'You asked me to paint the shed.', reasonFrom: 'agent', turnId: turn.turnId, waitSeconds: ASK_USER_TIMEOUT_MS / 1000, onNoAnswer: 'nothing' };
    for (const [k, v] of Object.entries(want)) assert.equal(ev[k], v, `stream ${k}`);
    assert.ok(Date.parse(ev.askedAt) >= before - 1000 && /Z$/.test(ev.askedAt), 'askedAt is an ISO time');
    const hub = seen.find((e) => e.request_id === ev.request_id);
    assert.ok(hub, 'the hub event went out');
    for (const [k, v] of Object.entries(want)) assert.equal(hub[k], v, `hub event ${k}`);
    assert.equal(hub.askedAt, ev.askedAt);
    const q = bus.questionFor('hazel');
    assert.equal(q.request_id, ev.request_id);
    for (const [k, v] of Object.entries(want)) assert.equal(q[k], v, `remembered ${k}`);   // agent is new in the catch-up record
    assert.equal(q.askedAt, ev.askedAt);
    sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Green' }, agent: 'hazel' }, { isAdmin: true, personKey: admin.id });
    assert.equal(await p, 'Green');
    assert.equal(bus.questionFor('hazel'), null, 'cleared when answered');
  } finally { off(); S.turnRegistry.delete('hazel'); }
});

test('a hub card: kind, reasonFrom hub, its own wait and onNoAnswer; unknown kinds and words fall back; a reason is cut to 300 characters', async () => {
  const res = fakeRes();
  const p = runAskUser('hazel', res, { question: 'Research it?', options: ['Yes, quick', 'No'], kind: 'deep_research', reason: 'Research this question: “x”', reasonFrom: 'hub', onNoAnswer: 'quick-research' }, { timeoutMs: 90 * 1000 });
  await tick();
  const [ev] = questionsOf(res);
  assert.equal(ev.kind, 'deep_research');
  assert.equal(ev.reasonFrom, 'hub');
  assert.equal(ev.waitSeconds, 90);
  assert.equal(ev.onNoAnswer, 'quick-research');
  assert.equal(ev.turnId, null, 'no turn running: null');
  sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'No' }, agent: 'hazel' }, { isAdmin: true });
  await p;

  const res2 = fakeRes();
  const p2 = runAskUser('nobody-here', res2, { question: 'Q?', kind: 'made_up', reasonFrom: 'boss', onNoAnswer: 'explode', reason: 'w'.repeat(400) });
  await tick();
  const [ev2] = questionsOf(res2);
  assert.equal(ev2.kind, 'ask_user');
  assert.equal(ev2.reasonFrom, 'agent');
  assert.equal(ev2.onNoAnswer, 'nothing');
  assert.equal(ev2.reason.length, 300);
  assert.equal(ev2.agentDisplay, 'nobody-here', 'an unknown agent: its name');
  assert.equal(ev2.agentIcon, null);
  sdk.handleAskResponse({ request_id: ev2.request_id, answers: { 0: 'x' }, agent: 'nobody-here' }, {});
  await p2;

  const res3 = fakeRes();
  const p3 = runAskUser('hazel', res3, { question: 'No reason given by the hub caller?' });
  await tick();
  const [ev3] = questionsOf(res3);
  assert.equal(ev3.reason, '');
  assert.equal(ev3.reasonFrom, '', 'no reason: no source');
  sdk.handleAskResponse({ request_id: ev3.request_id, answers: { 0: 'ok' }, agent: 'hazel' }, {});
  await p3;
});

test('cleanChange keeps recordId and restartKind (whitelisted); restart stays for old pages; restartKind falls back from restart', () => {
  const c = S.cleanChange({ name: 'N', before: 'a', after: 'b', meaning: 'm', restart: true, recordId: 'OPT-0053', restartKind: 'agent-session' });
  assert.equal(c.recordId, 'OPT-0053');
  assert.equal(c.restartKind, 'agent-session');
  assert.equal(c.restart, true);
  assert.equal(S.cleanChange({ name: 'N', restart: true }).restartKind, 'maestro');
  assert.equal(S.cleanChange({ name: 'N' }).restartKind, '');
  assert.equal(S.cleanChange({ name: 'N', restartKind: 'reboot-everything' }).restartKind, '');
  assert.equal(S.cleanChange({ name: 'N', recordId: '<img src=x>' }).recordId, '');
});

// ── change_setting ────────────────────────────────────────────────────────────────────────────────

let tn = 0;
function settingsTurn(over = {}) { return { turnId: `cs-t${++tn}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false, ...over }; }
async function runSetting(args, { answer = 'Cancel' } = {}) {
  const cards = [];
  const st = settingsTool.createSettingsTool({ folders: () => [], keptJobs: () => [], heldTasks: () => [] });
  const ctx = { agentName: 'maestro', turn: settingsTurn(), stillOffered: () => true, emit: () => {}, onAgentChanged: null, ask: async (a) => { cards.push(a); return answer; } };
  return { out: await st.run(args, ctx), cards };
}

test('change_setting set: refused without a reason, before any card (also a blank one); find and get need none', async () => {
  for (const reason of [undefined, '', '   ']) {
    const { out, cards } = await runSetting({ action: 'set', setting: BOX, agent: 'hazel', value: 'off', ...(reason === undefined ? {} : { reason }) });
    assert.equal(out, REFUSAL);
    assert.equal(cards.length, 0, 'no card');
  }
  const { out } = await runSetting({ action: 'get', setting: BOX, agent: 'hazel' });
  assert.notEqual(out, REFUSAL);
  assert.ok(settingsTool.PARAMETERS.properties.reason.description.includes('shown to the person on the card'));
  assert.match(settingsTool.DESCRIPTION, /set needs a reason/);
});

test('change_setting: the box (OPT-0053) card says agent-session, a restart:true record says maestro; the card carries the record id, kind and reason', async () => {
  // changed on purpose (confirm-card polish, Easel): the default boxes Hazel here, else going outside a box is the same in practice and has no restart line
  const box = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'Hazel needs to reach the printer.' });
  assert.equal(box.cards.length, 1, box.out);
  const c = box.cards[0];
  assert.equal(c.kind, 'change_setting');
  assert.equal(c.reason, 'Hazel needs to reach the printer.');
  assert.equal(c.reasonFrom, 'agent');
  assert.equal(c.change.recordId, BOX);
  assert.equal(c.change.restartKind, 'agent-session');
  assert.equal(c.change.restart, true, 'restart kept for old pages');

  assert.equal(records.byId(UNLOCK).restart, true, 'the record restarts Maestro');
  const unlock = await runSetting({ action: 'set', setting: UNLOCK, value: 30, reason: 'Lock connectors sooner.' });
  assert.equal(unlock.cards.length, 1, unlock.out);
  assert.equal(unlock.cards[0].change.recordId, UNLOCK);
  assert.equal(unlock.cards[0].change.restartKind, 'maestro');

  // the rule itself: the tools row restarts the agent's session; access rows other than box and folders: none
  assert.equal(settingsTool.restartKindOf({ storedAs: 'agents[].tools', restart: false }, { agent: { name: 'hazel' } }), 'agent-session');
  assert.equal(settingsTool.restartKindOf({ restart: true }, { access: true, accessField: 'lockbox' }), '');
  assert.equal(settingsTool.restartKindOf({ restart: true }, { access: true, accessField: 'policy.roots' }), 'agent-session');
  assert.equal(settingsTool.restartKindOf({ restart: false }), '');
});

test('change_setting through sdk-chat: the change card on the stream and the hub event carry recordId and restartKind', async () => {
  startTurn('maestro');
  const seen = [];
  const off = bus.onPublish((ev) => { if (ev && ev.type === 'ask_user') seen.push(ev); });
  const res = fakeRes();
  // changed on purpose (confirm-card polish, Easel): Hazel is stored in a box, so going outside a box is a real change (with a restart line)
  const savedAgents = fs.readFileSync(AGENTS_FILE, 'utf8');
  { const all = JSON.parse(savedAgents); all.find((a) => a.name === 'hazel').sandbox = 'container'; fs.writeFileSync(AGENTS_FILE, JSON.stringify(all)); }
  try {
    const p = S.runChangeSetting('maestro', res, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'Hazel needs the printer.' }, 0, null);
    const ev = await until(() => questionsOf(res)[0]);
    assert.ok(ev, 'card sent');
    assert.equal(ev.kind, 'change_setting');
    assert.equal(ev.agentDisplay, 'Maestro');
    assert.equal(ev.change.recordId, BOX);
    assert.equal(ev.change.restartKind, 'agent-session');
    const hub = seen.find((e) => e.request_id === ev.request_id);
    assert.equal(hub.change.restartKind, 'agent-session');
    assert.equal(bus.questionFor('maestro').change.recordId, BOX);
    sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Cancel' }, agent: 'maestro' }, { isAdmin: true, personKey: admin.id });
    assert.match(await p, /^Not changed/);
  } finally { off(); S.turnRegistry.delete('maestro'); fs.writeFileSync(AGENTS_FILE, savedAgents); }
});

test('the Stop / Resume all agents card is the hub\'s: never refused for want of a reason; kind halt, the hub\'s sentence', async () => {
  const { out, cards } = await runSetting({ action: 'set', setting: HALT, value: 'stopped' });   // no reason, no typed command: the card
  assert.equal(cards.length, 1, out);
  assert.equal(cards[0].kind, 'halt');
  assert.equal(cards[0].reasonFrom, 'hub');
  assert.equal(cards[0].reason, settingsTool.HALT_REASON);
  assert.equal(cards[0].change.recordId, HALT);
  assert.equal(cards[0].change.restartKind, '');
  assert.match(out, /^Not changed/);
});

test('the journal keeps its fixed words: the agent\'s reason is never stored there', () => {
  assert.equal(settingsTool.JOURNAL_WHY, 'asked in chat');
  const src = fs.readFileSync(path.join(inst.lib, 'settings-tool.js'), 'utf8');
  assert.ok(!/why: (cardReason\.cleanReason\()?args\.reason/.test(src), 'no journal why from the agent');
});

// ── the other card tools ──────────────────────────────────────────────────────────────────────────

test('local_model: every action but list is refused without a reason, before any card', async () => {
  const lm = localModelTool.createLocalModelTool({ rediscover: () => Promise.resolve() });
  for (const action of ['add', 'edit', 'enable', 'disable', 'remove']) {
    const cards = [];
    const out = await lm.run({ action, id: 'm1', model: { engine: 'command', cmd: '/bin/x ${PORT}' } }, { agentName: 'maestro', turn: settingsTurn(), stillOffered: () => true, emit: () => {}, ask: async (a) => { cards.push(a); return 'Cancel'; } });
    assert.equal(out, REFUSAL, action);
    assert.equal(cards.length, 0, action);
  }
  assert.ok(localModelTool.PARAMETERS.properties.reason);
});

test('connector_access grant/revoke, behaviour_change on/off, model_offer switch: refused without a reason, nothing asked', async () => {
  let asked = 0;
  const confirm = async () => { asked++; return true; };
  const never = new Proxy({}, { get: () => () => { throw new Error('must not be reached'); } });
  for (const action of ['grant', 'revoke']) assert.equal(await connectorAccess.runTool(never, { action, connector: 'notes', agent: 'hazel' }, 'maestro', confirm, () => true), REFUSAL);
  for (const action of ['on', 'off']) assert.equal(await behaviourSwitch.runTool(never, { action, id: 'x' }, 'maestro', confirm, () => true, null), REFUSAL);
  assert.equal(await modelOffer.runTool(never, { action: 'switch', agent: 'hazel' }, 'maestro', confirm, () => true), REFUSAL);
  assert.equal(asked, 0);
  // the schemas say so (shown to the person on the card)
  for (const T of [connectorAccess.TOOL, behaviourSwitch.TOOL, modelOffer.TOOL]) {
    assert.ok(T.parameters.properties.reason, T.name);
    assert.match(T.description, /shown to the person on the card/, T.name);
  }
});

test('team_set: refused without a reason, nothing asked; reason is required in its schema', async () => {
  const svc = teamPlan.createTeamPlan({ agents: () => [], adminIds: new Set(), isVirtual: () => false, pruneAlone: () => {} });
  let asked = 0;
  const out = await svc.runSet({ lines: [{ agent: 'hazel', reports_to: 'maestro' }] }, { lead: 'maestro', turnOf: () => 't1', stillAllowed: () => true, confirm: async () => { asked++; return true; } });
  assert.equal(out, REFUSAL);
  assert.equal(asked, 0);
  assert.deepEqual(teamPlan.SET_TOOL.parameters.required, ['lines', 'reason', 'recommend', 'recommend_why']);   // updated on purpose (recommend cards): required where reason is
  assert.match(teamPlan.SET_TOOL.description, /shown to the person on the card/);
});

test('ask_user: the agent\'s call without a reason is refused before any card; reason is required in both schemas', async () => {
  const res = fakeRes();
  const server = await buildHubMcpServer('hazel', res, sdkStub, {});
  const tool = server.tools.find((t) => t.name === 'ask_user');
  assert.ok(!tool.shape.reason.isOptional(), 'zod: required');
  const before = pendingQuestions.size;
  for (const args of [{ question: 'Which?' }, { question: 'Which?', reason: '  ' }]) {
    const out = await tool.handler(args);
    assert.equal(out.content[0].text, REFUSAL);
  }
  await tick();
  assert.equal(questionsOf(res).length, 0, 'no card');
  assert.equal(pendingQuestions.size, before);
  const src = fs.readFileSync(path.join(inst.lib, 'sdk-chat.js'), 'utf8');
  assert.match(src, /required: \['question', 'reason', 'recommend', 'recommend_why'\]/);   // updated on purpose (recommend cards)
  assert.match(src, /handler: \(args\) => runAgentAskUser\(agentName, sseRes, args, \{ consultationDepth, signal \}\)/);
  // with a reason the card goes out, carrying it; the agent cannot set the hub's own fields
  const p = tool.handler({ question: 'Which?', reason: 'To pick the shed colour.', kind: 'halt', reasonFrom: 'hub', onNoAnswer: 'quick-research' });
  await tick();
  const [ev] = questionsOf(res);
  assert.equal(ev.reason, 'To pick the shed colour.');
  assert.equal(ev.kind, 'ask_user');
  assert.equal(ev.reasonFrom, 'agent');
  assert.equal(ev.onNoAnswer, 'carry-on');   // changed on purpose (confirm-card polish): the agent's own question: on no answer it carries on; the agent's own onNoAnswer is still dropped
  sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Green' }, agent: 'hazel' }, {});
  assert.equal((await p).content[0].text, 'Green');
});

test('the hub-built cards name their kind and reason in the source (connector, behaviour, model offer, team, research)', () => {
  const src = fs.readFileSync(path.join(inst.lib, 'sdk-chat.js'), 'utf8');
  for (const k of ['connector_access', 'behaviour_change', 'model_offer', 'team_set']) assert.match(src, new RegExp(`kind: '${k}', reason: args && args\\.reason, reasonFrom: 'agent'`), k);
  // changed on purpose (confirm-card polish): the offer's reason no longer repeats the question; no-answer words 'carry-on' when the auto run is off, 'research-limit' when today's limit is used up at card time
  assert.match(src, /kind: 'deep_research', \.\.\.\(reasonOk \? \{ reason: reasonGiven, reasonFrom: 'agent' \} : \{ reason: RESEARCH_OFFER_WHY, reasonFrom: 'hub' \}\), onNoAnswer: auto \? \(cardBlock === 'count' \? 'research-count' : cardBlock \? 'research-limit' : 'quick-research'\) : 'carry-on'/);
  const tp = fs.readFileSync(path.join(inst.lib, 'team-plan.js'), 'utf8');
  assert.match(tp, /kind: 'team_plan', reason: p\.summary, reasonFrom: 'agent'/);
  assert.equal(cardReason.REASON_REQUIRED, REFUSAL);
});

// ── approvals ─────────────────────────────────────────────────────────────────────────────────────

test('approvals carry agentDisplay, agentIcon, waitSeconds (from expiresAt) and onNoAnswer denied, in the event, the list and the history', async () => {
  const events = [];
  const a = createApprovals({ timeoutMs: 5 * 60 * 1000, log: () => {}, onEvent: (e) => events.push(e), agentIdentity: (n) => (n === 'hazel' ? { agentDisplay: 'Hazel Bright', agentIcon: '🦉' } : null) });
  const { id, promise } = a.request({ agent: 'hazel', tool: 'Bash', input: { command: 'ls' }, cls: 'exec', summary: 'run ls' });
  const ev = events.find((e) => e.type === 'approval_request');
  for (const v of [ev, a.get(id), a.list()[0]]) {
    assert.equal(v.agentDisplay, 'Hazel Bright');
    assert.equal(v.agentIcon, '🦉');
    assert.equal(v.waitSeconds, 300);
    assert.equal(v.onNoAnswer, 'denied');
  }
  const own = a.request({ agent: 'sam', tool: 'Bash', input: {}, cls: 'exec', summary: 's', timeoutMs: 45000 });
  assert.equal(a.get(own.id).waitSeconds, 45, 'a request\'s own wait');
  assert.equal(a.get(own.id).agentDisplay, 'sam', 'no record: the plain name');
  a.resolve(id, 'deny'); a.resolve(own.id, 'deny');
  await promise;
  assert.equal(a.recent()[0].onNoAnswer, 'denied');
  // the hub's own queue looks the agent up
  const shared = sdk.getApprovals();
  const r = shared.request({ agent: 'hazel', tool: 'Bash', input: { command: 'pwd' }, cls: 'exec', summary: 'pwd', timeoutMs: 60000 });
  assert.equal(shared.get(r.id).agentDisplay, 'Hazel Bright');
  assert.equal(shared.get(r.id).agentIcon, '🦉');
  shared.resolve(r.id, 'deny');
  await r.promise;
});

test('the policy gate\'s chat-stream approval_request carries the same header fields', () => {
  const src = fs.readFileSync(path.join(inst.lib, 'policy-gate.js'), 'utf8');
  assert.match(src, /agentDisplay: view\.agentDisplay, agentIcon: view\.agentIcon, waitSeconds: view\.waitSeconds, onNoAnswer: view\.onNoAnswer/);
});

// ── Easel's MUSTs (server words): the card's values, meaning, question and the behaviour card ──────────────────────────────

const AGENTS_FILE = path.join(inst.data, 'agents.json');
/** One change_setting set with extra tool deps (e.g. boxed); `answer` may be a function of (card, index). */
async function runSettingWith(deps, args, { answer = 'Cancel' } = {}) {
  const cards = [];
  const st = settingsTool.createSettingsTool({ folders: () => [], keptJobs: () => [], heldTasks: () => [], ...deps });
  const ctx = { agentName: 'maestro', turn: settingsTurn(), stillOffered: () => true, emit: () => {}, onAgentChanged: null,
    ask: async (a) => { cards.push(a); return typeof answer === 'function' ? answer(a, cards.length - 1) : answer; } };
  return { out: await st.run(args, ctx), cards };
}
const BOX_NAME = () => records.byId(BOX).name;

test('S1: the box\'s "inherit" names the real value: in a box (the default) when the default boxes the agent, outside a box (the default) when not', async () => {
  // hazel has no sandbox of its own (inherit); the resolver is asked about the agent as it would be on the default
  const seen = [];
  const boxedDefault = await runSettingWith({ boxed: (a) => { seen.push(a && a.sandbox); return true; } }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.equal(boxedDefault.cards.length, 1, boxedDefault.out);
  assert.equal(boxedDefault.cards[0].change.before, 'in a box (the default)');
  assert.equal(boxedDefault.cards[0].change.after, 'outside a box');
  assert.ok(seen.includes('inherit'), 'the default is resolved for the agent on "inherit"');
  assert.match(boxedDefault.out, /is still in a box \(the default\)\.$/);

  const unboxedDefault = await runSettingWith({ boxed: () => false }, { action: 'set', setting: BOX, agent: 'hazel', value: 'container', reason: 'r' });
  assert.equal(unboxedDefault.cards[0].change.before, 'outside a box (the default)');
  assert.equal(unboxedDefault.cards[0].change.after, 'in a box');

  // the words the card shows are accepted back as "inherit" (hazel is on inherit already: nothing to change), and so is "the default"
  for (const value of ['in a box (the default)', 'Outside a box (the default)', 'the default']) {
    const back = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value, reason: 'r' });
    assert.equal(back.cards.length, 0, value);
    assert.match(back.out, /is already in a box \(the default\)\. Nothing was changed\.$/, value);
  }
});

test('S2: the box and folder cards and the tools card do not say the restart in the meaning; the restart line comes from the restartKind', async () => {
  const hdr = L('ui-card-header');
  const box = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  const c = box.cards[0].change;
  assert.equal(c.restartKind, 'agent-session');
  assert.equal(c.meaning, "Hazel Bright's commands and file work would run directly on this computer, outside its box.");
  assert.doesNotMatch(c.meaning, /restart/i);
  const line = hdr.restartLine(hdr.restartKindOf(c), 'Hazel Bright');
  assert.match(line, /^Restarts Hazel Bright's current /, 'the one restart line is the header\'s');

  const boxing = await runSettingWith({ boxed: () => false }, { action: 'set', setting: BOX, agent: 'hazel', value: 'container', reason: 'r' });
  assert.equal(boxing.cards[0].change.meaning, 'Hazel Bright runs outside a box now; it would run in a box.');

  const shared = await runSettingWith({ folders: () => [{ path: '/tmp/cc-shared' }] }, { action: 'set', setting: 'OPT-0017', agent: 'hazel', value: { add: '/tmp/cc-shared' }, reason: 'r' });
  assert.equal(shared.cards.length, 1, shared.out);
  assert.equal(shared.cards[0].change.restartKind, 'agent-session');
  assert.equal(shared.cards[0].change.meaning, 'Hazel Bright could change files in /tmp/cc-shared without asking.');

  const tools = await runSettingWith({}, { action: 'set', setting: 'OPT-0064', agent: 'hazel', value: 'hub', reason: 'r' });
  assert.equal(tools.cards.length, 1, tools.out);   // the tools card says the restart only in its restart line
  assert.equal(tools.cards[0].change.restartKind, 'agent-session');
  assert.doesNotMatch(tools.cards[0].change.meaning, /This restarts/);
  const src = fs.readFileSync(path.join(inst.lib, 'settings-tool.js'), 'utf8');
  assert.match(src, /const sayRestart = tools && restartKind !== 'agent-session';/, 'changeFor keeps the sentence only where no restart line is shown');
});

test('S3: the question quotes the setting\'s name: round 0 with and without an agent, round 1', async () => {
  const name = BOX_NAME();
  const r0 = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' });
  assert.equal(r0.cards[0].question, `Change "${name}" for Hazel Bright, from in a box (the default) to outside a box?`);

  const unlockName = records.byId(UNLOCK).name;
  const noAgent = await runSettingWith({}, { action: 'set', setting: UNLOCK, value: 30, reason: 'r' });
  assert.equal(noAgent.cards.length, 1, noAgent.out);
  const esc = unlockName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(noAgent.cards[0].question, new RegExp(`^Change "${esc}" from .+ to 30\\?$`));
  assert.doesNotMatch(noAgent.cards[0].question, /",/, 'no comma without an agent');

  // the box changes while the first card is open: the second card says what it is now
  const saved = fs.readFileSync(AGENTS_FILE, 'utf8');
  try {
    const r1 = await runSettingWith({ boxed: () => true }, { action: 'set', setting: BOX, agent: 'hazel', value: 'off', reason: 'r' }, {
      answer: (card, i) => {
        if (i === 0) { const all = JSON.parse(saved); all.find((a) => a.name === 'hazel').sandbox = 'container'; fs.writeFileSync(AGENTS_FILE, JSON.stringify(all)); return 'Confirm'; }
        return 'Cancel';
      },
    });
    assert.equal(r1.cards.length, 2, r1.out);
    assert.equal(r1.cards[1].question, `It is now in a box. Change "${name}" for Hazel Bright to outside a box?`);
  } finally { fs.writeFileSync(AGENTS_FILE, saved); }
});

test('S4: the behaviour card names the lead by its display name; the record, the log and the notice keep its id', async () => {
  const os = require('node:os');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bsw-'));
  const state = { state: 'pending' };
  const notices = [];
  const decided = [];
  const sw = behaviourSwitch.createBehaviourSwitch({
    changes: { list: () => [{ id: 'x-new', title: 'X feature', state: state.state, leadMay: true, changes: 'Does x. And more.', costs: 'A little. Then more.' }],
      decide: async (id, dec, o) => { decided.push([id, dec, o && o.agent]); state.state = dec; } },
    agents: () => [], push: { notify: (n) => { notices.push(n); return null; } }, auditFile: path.join(d, 'log.jsonl'), afterChange: async () => {},
  });
  const questions = [];
  const out = await behaviourSwitch.runTool(sw, { action: 'on', id: 'x-new', reason: 'r' }, 'maestro', async (q) => { questions.push(q); return true; }, () => true, null, 'Maestro');
  assert.match(out, /^Done\./, out);
  assert.equal(questions[0], 'Maestro wants to turn on "X feature". Turn it on?');
  const log = fs.readFileSync(path.join(d, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.length >= 2 && log.every((r) => r.by === 'maestro'), 'the audit keeps the id');
  assert.deepEqual(decided, [['x-new', 'on', 'maestro']]);
  assert.match(notices[0].body, /^maestro turned on/);
  // without byLabel: the id, as before
  state.state = 'pending';
  const q2 = [];
  await behaviourSwitch.runTool(sw, { action: 'on', id: 'x-new', reason: 'r' }, 'maestro', async (q) => { q2.push(q); return false; }, () => true, null);
  assert.match(q2[0], /^maestro wants to turn on "/);
  // aboutOf: the change's own whole text (changed on purpose, confirm-card polish: it was the first sentence)
  assert.deepEqual(sw.aboutOf('x-new'), { what: 'Does x. And more.', cost: 'A little. Then more.' });
  assert.equal(sw.aboutOf('nope'), null);
  fs.rmSync(d, { recursive: true, force: true });
});

test('S4/S5 through sdk-chat: the behaviour card says "Maestro wants…" and carries about (the change and its cost) on the stream, the hub event and the remembered question', async () => {
  const TP = sdk.__teamPlan;
  startTurn('maestro');
  TP.ownerTurnAgents.add('maestro');
  const seen = [];
  const off = bus.onPublish((ev) => { if (ev && ev.type === 'ask_user') seen.push(ev); });
  const res = fakeRes();
  try {
    const entry = require(path.join(path.dirname(inst.lib), 'templates', 'behaviour-changes.json')).changes.find((c) => c.id === 'work-check-ins');
    const p = TP.runBehaviourSwitch('maestro', res, { action: 'on', id: 'work-check-ins', reason: 'You asked for check-ins.' }, 0, null);
    const ev = await until(() => questionsOf(res)[0]);
    assert.ok(ev, 'card sent');
    assert.equal(ev.kind, 'behaviour_change');
    assert.equal(ev.questions[0].question, `Maestro wants to turn on "${entry.title}". Turn it on?`);
    // changed on purpose (confirm-card polish): the whole "changes" (cut to 1200) and the whole "costs" (cut to 400), from the switch's own catalogue
    const cut = (t, max) => { const s = t.replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s; };
    const want = `${cut(entry.changes, 1200)} Cost: ${cut(entry.costs, 400)}`;
    assert.equal(ev.about, want);
    const ab = behaviourSwitch.getBehaviourSwitch().aboutOf('work-check-ins');
    assert.ok(ab.what.length <= 1200 && ab.cost.length <= 400 && entry.changes.startsWith(ab.what.slice(0, 100)), 'capped whole texts');
    assert.ok(ev.about.length <= 1700);
    assert.equal(seen.find((e) => e.request_id === ev.request_id).about, want, 'hub event');
    assert.equal(bus.questionFor('maestro').about, want, 'remembered question');
    sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Leave as is' }, agent: 'maestro' }, { isAdmin: true, personKey: admin.id });
    assert.equal(await p, behaviourSwitch.NOT_CONFIRMED);
  } finally {
    // a failed check never leaves the card waiting (its timer would keep the run alive)
    for (const ev of questionsOf(res)) { try { sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Leave as is' }, agent: 'maestro' }, { isAdmin: true, personKey: admin.id }); } catch { /* answered */ } }
    off(); TP.ownerTurnAgents.delete('maestro'); S.turnRegistry.delete('maestro');
  }
});

test('S5: about is the hub\'s only: the agent\'s ask_user input never carries it; a hub caller\'s about is cleaned; absent is empty', async () => {
  const res = fakeRes();
  const server = await buildHubMcpServer('hazel', res, sdkStub, {});
  const tool = server.tools.find((t) => t.name === 'ask_user');
  const p = tool.handler({ question: 'Which?', reason: 'To pick.', about: 'Injected words from the model.' });
  await tick();
  const [ev] = questionsOf(res);
  assert.equal(ev.about, '', 'the model\'s about is dropped');
  assert.equal(bus.questionFor('hazel').about, '');
  sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'x' }, agent: 'hazel' }, {});
  await p;
  assert.equal(sdk.__teamPlan.agentAskArgs({ question: 'q', about: 'x' }).about, undefined);

  const res2 = fakeRes();
  const p2 = runAskUser('hazel', res2, { question: 'Q?', kind: 'behaviour_change', about: `  Line one\n\twith\u0007 bell. ${'w'.repeat(700)}` });
  await tick();
  const [ev2] = questionsOf(res2);
  assert.ok(ev2.about.startsWith('Line one with bell. w'), ev2.about.slice(0, 40));
  assert.equal(ev2.about.length, 720);   // changed on purpose (confirm-card polish): the cap is 1600 now; this text is shorter than that
  assert.doesNotMatch(ev2.about, /[\u0000-\u001f]/);
  sdk.handleAskResponse({ request_id: ev2.request_id, answers: { 0: 'x' }, agent: 'hazel' }, {});
  await p2;

  const res3 = fakeRes();
  const p3 = runAskUser('hazel', res3, { question: 'Q?', about: 42 });
  await tick();
  assert.equal(questionsOf(res3)[0].about, '', 'not text: empty');
  sdk.handleAskResponse({ request_id: questionsOf(res3)[0].request_id, answers: { 0: 'x' }, agent: 'hazel' }, {});
  await p3;
});
