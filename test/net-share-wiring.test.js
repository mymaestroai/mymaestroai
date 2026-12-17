'use strict';
// net_share wiring (lib/sdk-chat, server.js, lib/card-reason, lib/ui-card-header): when the tool is offered, both tool lists,
// the hub-built stepUp card and the step-up gate on /api/ask_response, the undo route. lib/ comes from a throwaway install;
// lib/net/share-tool is stood in (the real one is written by another part), nothing reads the real data/ folder.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-share-wiring-');
const L = (p) => require(path.join(ISO.lib, p));
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// A stand-in share tool, in the throwaway lib (and in the require cache, so the real file, if present, is not used here).
const STUB_FILE = path.join(ISO.lib, 'net', 'share-tool.js');
fs.mkdirSync(path.dirname(STUB_FILE), { recursive: true });
const calls = [];
const STUB = {
  TOOL: { name: 'net_share', description: 'Share this install\'s agents (stub).', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'propose', 'narrow', 'pause', 'resume', 'remove'] }, reason: { type: 'string', description: 'why' } }, required: ['action'] } },
  createShareTool: (deps) => ({
    run: async (args, ctx) => { calls.push({ args, ctx, deps }); return 'ran ' + args.action; },
    undo: async () => ({ ok: true, text: 'undone' }),
  }),
};
if (!fs.existsSync(STUB_FILE)) fs.writeFileSync(STUB_FILE, 'module.exports = {};\n');
require(STUB_FILE);
require.cache[require.resolve(STUB_FILE)].exports = STUB;

fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'zz_lead', display: 'Lead', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
  { name: 'zz_memberlead', display: 'Member Lead', category: 'primary', lead: true, owner: 'u-member', model: 'claude-sdk/claude-opus-5-5' },
  { name: 'zz_other', display: 'Other', category: 'primary', model: 'claude-sdk/claude-opus-5-5' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });
const sdkChat = L('sdk-chat');
const TP = sdkChat.__teamPlan;
const { turnRegistry } = sdkChat.__turn;
const { runAskUser, pendingQuestions, buildHubMcpServer } = sdkChat.__askUser;
L('agents').getAgentsSync(true);
const settings = L('settings');
const netOn = (on) => settings.updateSettings({ net: { enabled: on } });
const LEAD = 'zz_lead';
const setTurn = (agent, t) => { TP.ownerTurnAgents.add(agent); turnRegistry.set(agent, t); };
const clearTurn = (agent) => { TP.ownerTurnAgents.delete(agent); turnRegistry.delete(agent); };
const typedTurn = () => ({ turnId: 't1', origin: { kind: 'user' }, personKey: 'u-owner' });
after(() => { clearTurn(LEAD); clearTurn('zz_memberlead'); });

function fakeRes() {
  const events = [];
  return { events, writableEnded: false, destroyed: false, on() {}, write(s) { if (s.startsWith('data: ')) { try { events.push(JSON.parse(s.slice(6))); } catch {} } return true; } };
}
const cards = (res) => res.events.map(e => e.gateway).filter(g => g && g.type === 'ask_user_question');
const tick = () => new Promise(r => setImmediate(r));
const sdkStub = { tool: (name, description, shape, handler, opts) => ({ name, description, shape, handler, opts }), createSdkMcpServer: (cfg) => cfg };

// ── the offer ──
test('netShareOffered: true for the owner\'s lead in a typed turn with net on', () => {
  netOn(true); setTurn(LEAD, typedTurn());
  try { assert.equal(TP.netShareOffered(LEAD, 0), true); } finally { clearTurn(LEAD); }
});

test('netShareOffered: false at depth 1, for a virtual worker, for a non-lead, for a member\'s lead', () => {
  netOn(true); setTurn(LEAD, typedTurn()); setTurn('zz_other', typedTurn()); setTurn('zz_memberlead', typedTurn());
  try {
    assert.equal(TP.netShareOffered(LEAD, 1), false, 'a consultation');
    assert.equal(TP.netShareOffered('tmp_worker', 0), false, 'a name that is no agent of the owner');
    assert.equal(TP.netShareOffered('zz_other', 0), false, 'not a lead');
    assert.equal(TP.netShareOffered('zz_memberlead', 0), false, 'a member\'s lead is not an owner lead');
  } finally { clearTurn(LEAD); clearTurn('zz_other'); clearTurn('zz_memberlead'); }
  const src = read('lib/sdk-chat.js');
  assert.match(src, /function connectorAccessOffered\(agentName, consultationDepth\) \{\n  try \{\n    if \(consultationDepth !== 0 \|\| temporalWorkers\.isVirtual\(agentName\)/, 'the virtual-worker rule lives in connectorAccessOffered, which netShareOffered requires');
  assert.match(src, /function netShareOffered\(agentName, consultationDepth\) \{\n  try \{\n    if \(!connectorAccessOffered\(agentName, consultationDepth\)\) return false;/);
});

test('netShareOffered: false when the turn is not an owner turn', () => {
  netOn(true); turnRegistry.set(LEAD, typedTurn());   // not in ownerTurnAgents
  try { assert.equal(TP.netShareOffered(LEAD, 0), false); } finally { clearTurn(LEAD); }
});

test('netShareOffered: false in every hub-started turn (origin kind), and without a person', () => {
  netOn(true);
  for (const kind of ['schedule', 'hand_off', 'hand_off_report', 'consultation', 'consult_reply', 'job_notice', 'job_report', 'task', 'mail', 'build_team']) {
    setTurn(LEAD, { turnId: 't', origin: { kind }, personKey: 'u-owner' });
    try { assert.equal(TP.netShareOffered(LEAD, 0), false, kind); } finally { clearTurn(LEAD); }
  }
  setTurn(LEAD, { turnId: 't', origin: { kind: 'user' }, personKey: null });
  try { assert.equal(TP.netShareOffered(LEAD, 0), false, 'no person key'); } finally { clearTurn(LEAD); }
  setTurn(LEAD, { turnId: 't', origin: { kind: 'user' }, personKey: '' });
  try { assert.equal(TP.netShareOffered(LEAD, 0), false, 'empty person key'); } finally { clearTurn(LEAD); }
  setTurn(LEAD, { turnId: 't', personKey: 'u-owner' });
  try { assert.equal(TP.netShareOffered(LEAD, 0), true, 'a record with no origin at all counts as typed (spec: no origin kind)'); } finally { clearTurn(LEAD); }
});

test('netShareOffered: false when MyMaestroNet is off', () => {
  netOn(false); setTurn(LEAD, typedTurn());
  try { assert.equal(TP.netShareOffered(LEAD, 0), false); } finally { clearTurn(LEAD); netOn(true); }
});

// ── the tool body ──
test('runNetShare: the not-offered text when not offered; when offered it runs the tool with the person, a live stillOffered and ask', async () => {
  netOn(true);
  assert.equal(await TP.runNetShare(LEAD, fakeRes(), { action: 'list' }, 0, null), 'This can only be done in a turn the owner started.');
  const turn = typedTurn(); setTurn(LEAD, turn);
  try {
    calls.length = 0;
    assert.equal(await TP.runNetShare(LEAD, fakeRes(), { action: 'list' }, 0, null, turn), 'ran list');
    const c = calls[0];
    assert.equal(c.ctx.agentName, LEAD);
    assert.equal(c.ctx.personKey, 'u-owner');
    assert.equal(typeof c.ctx.ask, 'function');
    assert.equal(typeof c.deps.notify, 'function');
    assert.equal(c.deps.agentLabel(LEAD), 'Lead');
    assert.equal(c.ctx.stillOffered(), true);
    turnRegistry.set(LEAD, { ...turn });   // another turn record: the one the list was built for is gone
    assert.equal(c.ctx.stillOffered(), false, 'a different turn');
    turnRegistry.set(LEAD, turn);
    assert.equal(c.ctx.stillOffered(), true);
    netOn(false);
    assert.equal(c.ctx.stillOffered(), false, 'net switched off');
    netOn(true);
    const ac = new AbortController(); ac.abort();
    await TP.runNetShare(LEAD, fakeRes(), { action: 'list' }, 0, ac.signal, turn);
    assert.equal(calls[calls.length - 1].ctx.stillOffered(), false, 'aborted');
  } finally { clearTurn(LEAD); }
});

test('runNetShare: an error in the tool becomes "net_share failed: <message>"', async () => {
  const turn = typedTurn(); setTurn(LEAD, turn);
  const saved = STUB.createShareTool;
  STUB.createShareTool = () => ({ run: async () => { throw new Error('boom'); } });
  try { assert.equal(await TP.runNetShare(LEAD, fakeRes(), { action: 'list' }, 0, null, turn), 'net_share failed: boom'); }
  finally { STUB.createShareTool = saved; clearTurn(LEAD); }
});

// ── both tool lists ──
const gatewayNames = (agent, depth = 0) => sdkChat.__forOwner.getWorkspaceTools(agent, fakeRes(), depth).map(t => t.name);
const sdkNames = async (agent, depth = 0) => (await buildHubMcpServer(agent, fakeRes(), sdkStub, { consultationDepth: depth })).tools.map(t => t.name);

test('both tool routes list net_share only when it is offered', async () => {
  netOn(true);
  setTurn(LEAD, typedTurn());
  try {
    assert.ok(gatewayNames(LEAD).includes('net_share'), 'gateway loop, offered');
    assert.ok((await sdkNames(LEAD)).includes('net_share'), 'Claude client, offered');
    assert.ok(!gatewayNames(LEAD, 1).includes('net_share'), 'gateway, consultation');
    assert.ok(!(await sdkNames(LEAD, 1)).includes('net_share'), 'Claude client, consultation');
    const tool = (await buildHubMcpServer(LEAD, fakeRes(), sdkStub, {})).tools.find(t => t.name === 'net_share');
    assert.ok(tool.shape.action && tool.shape.link && tool.shape.limits && tool.shape.ownAgentGrants && tool.shape.dropAgent);
    // the handler: same tool body (the turn is the one the list was built for)
    calls.length = 0;
    const out = await tool.handler({ action: 'list' });
    assert.equal(out.content[0].text, 'ran list');
    netOn(false);
    assert.ok(!gatewayNames(LEAD).includes('net_share'), 'gateway, net off');
    assert.ok(!(await sdkNames(LEAD)).includes('net_share'), 'Claude client, net off');
    netOn(true);
    turnRegistry.set(LEAD, { turnId: 't2', origin: { kind: 'schedule' }, personKey: 'u-owner' });
    assert.ok(!gatewayNames(LEAD).includes('net_share'), 'gateway, scheduled turn');
    assert.ok(!(await sdkNames(LEAD)).includes('net_share'), 'Claude client, scheduled turn');
  } finally { clearTurn(LEAD); }
  assert.ok(!gatewayNames(LEAD).includes('net_share'), 'gateway, not an owner turn');
  assert.ok(!(await sdkNames(LEAD)).includes('net_share'), 'Claude client, not an owner turn');
});

test('the zod shape mirrors the schema: enums, arrays, partial limits, grants; only action is required', () => {
  const { z } = require('zod');
  const shape = sdkChat.__teamPlan.netShareZodShape(z, STUB.TOOL);
  const schema = z.object(shape);
  assert.ok(schema.safeParse({ action: 'propose', link: 'l1', agent: 'helper', level: 'look', knowledge: 'set', knowledgeSet: ['a'], connectors: ['calendar'], model: 'm', onBusy: 'queue', limits: { rpm: 12 }, linkLimits: { fileMb: 5 }, ownAgentsMax: 3, ownAgentGrants: { web: true }, dropAgent: false, reason: 'r' }).success);
  assert.ok(schema.safeParse({ action: 'list' }).success);
  assert.ok(!schema.safeParse({}).success, 'action is required');
  assert.ok(!schema.safeParse({ action: 'grant' }).success);
  assert.ok(!schema.safeParse({ action: 'propose', level: 'root' }).success);
  assert.ok(!schema.safeParse({ action: 'propose', ownAgentsMax: 21 }).success);
});

// ── the card: stepUp, only from the hub ──
test('runAskUser: a hub-built stepUp card carries stepUp on the event, the remembered question, the hub event and the pending entry; the agent\'s own never does', async () => {
  const hubEvents = L('hub-events');
  const res = fakeRes();
  const p = runAskUser(LEAD, res, { question: 'Share?', options: ['Leave as is', 'Share'], yesLabel: 'Share', choicesOnly: true, adminOnly: true, kind: 'net_share', reason: 'r', reasonFrom: 'agent', stepUp: true, allow_skip: false });
  await tick();
  const [card] = cards(res);
  assert.equal(card.stepUp, true);
  assert.equal(card.kind, 'net_share');
  assert.equal(hubEvents.events.questionFor(LEAD).stepUp, true);
  const pend = pendingQuestions.get(card.request_id);
  assert.equal(pend.stepUp, true);
  assert.equal(pend.yesLabel, 'Share');
  sdkChat.handleAskResponse({ request_id: card.request_id, answers: { 0: 'Leave as is' } }, { isAdmin: true });
  assert.equal(await p, 'Leave as is');
  // a card without a hub stepUp: nothing
  const res2 = fakeRes();
  const p2 = runAskUser(LEAD, res2, { question: 'Share?', options: ['Leave as is', 'Share'], yesLabel: 'Share', choicesOnly: true });
  await tick();
  assert.equal(cards(res2)[0].stepUp, undefined);
  assert.equal(pendingQuestions.get(cards(res2)[0].request_id).stepUp, undefined);
  sdkChat.handleAskResponse({ request_id: cards(res2)[0].request_id, answers: { 0: 'Share' } }, {});
  await p2;
  // the agent's own ask_user drops it
  assert.deepEqual(TP.agentAskArgs({ question: 'q', stepUp: true, header: 'h' }), { question: 'q', header: 'h' });
  assert.match(read('lib/sdk-chat.js'), /delete a\.stepUp;/);
});

test('card-reason KINDS and ui-card-header HUB_CONFIRM know net_share', () => {
  assert.ok(require('../lib/card-reason').KINDS.includes('net_share'));
  const CH = require('../lib/ui-card-header.js');
  assert.ok(CH.HUB_CONFIRM.has('net_share'));
});

// ── a fixed card (what net_share sends): the rows reach the page, and only Confirm needs the step-up ──
test('runAskUser: a fixed stepUp card (Confirm / Cancel) carries change.details with every row, stepUp and yesLabel; Confirm needs the gate, Cancel does not', async () => {
  const hubEvents = L('hub-events');
  const details = Array.from({ length: 10 }, (_, i) => ({ label: 'Row ' + i, value: 'value ' + i }));
  const ask = (res) => runAskUser(LEAD, res, {
    question: 'Share?', options: ['Confirm', 'Cancel'], header: 'Sharing over MyMaestroNet', allow_skip: false, fixed: true, adminOnly: true, forUser: 'u-owner',
    kind: 'net_share', reason: 'r', reasonFrom: 'agent', stepUp: true, yesLabel: 'Confirm',
    change: { name: 'Sharing with "L" (link l-1)', agent: null, before: 'nothing shared', after: 'A (answer)', meaning: 'Nothing changes until you confirm.', details, restart: false, recordId: '', restartKind: '', yesLabel: 'Share', noLabel: 'Leave as is' },
  });
  const res = fakeRes(); const p = ask(res); await tick();
  const [card] = cards(res);
  assert.equal(card.fixed, true);
  assert.deepEqual(card.change.details, details, 'every row reaches the page');
  assert.equal(card.change.yesLabel, 'Share');
  assert.equal(card.stepUp, true);
  assert.equal(hubEvents.events.questionFor(LEAD).stepUp, true);
  assert.deepEqual(hubEvents.events.questionFor(LEAD).change.details, details);
  const pend = pendingQuestions.get(card.request_id);
  assert.equal(pend.stepUp, true); assert.equal(pend.yesLabel, 'Confirm');
  // Confirm without the gate: refused, the card stays open
  assert.deepEqual(sdkChat.handleAskResponse({ request_id: card.request_id, agent: LEAD, answers: { 0: 'Confirm' } }, { isAdmin: true, personKey: 'u-owner' }), { success: false, error: 'Enter your password (and two-factor code) to confirm this.', stepUp: true });
  assert.ok(pendingQuestions.has(card.request_id));
  // Cancel: no gate needed
  assert.deepEqual(sdkChat.handleAskResponse({ request_id: card.request_id, agent: LEAD, answers: { 0: 'Cancel' } }, { isAdmin: true, personKey: 'u-owner' }), { success: true });
  assert.equal(await p, 'Cancel');
  // Confirm through the gate
  const res2 = fakeRes(); const p2 = ask(res2); await tick();
  const id2 = cards(res2)[0].request_id;
  const body = { request_id: id2, agent: LEAD, answers: { 0: 'Confirm' }, stepUp: { password: 'right' } };
  assert.deepEqual(sdkChat.askStepUpGate(body, () => null), { ok: true });
  assert.deepEqual(sdkChat.handleAskResponse(body, { isAdmin: true, personKey: 'u-owner' }), { success: true });
  assert.equal(await p2, 'Confirm');
});

// ── the step-up gate ──
async function askStepUpCard() {
  const res = fakeRes();
  const p = runAskUser(LEAD, res, { question: 'Share?', options: ['Leave as is', 'Share'], yesLabel: 'Share', choicesOnly: true, adminOnly: true, kind: 'net_share', stepUp: true });
  await tick();
  return { id: cards(res)[0].request_id, p };
}
const answerBody = (id, a, extra = {}) => ({ request_id: id, agent: LEAD, answers: { 0: a }, ...extra });

test('askStepUpGate: wrong password -> refused, body.stepUp removed, the card stays open', async () => {
  const { id, p } = await askStepUpCard();
  const body = answerBody(id, 'Share', { stepUp: { password: 'nope', code: '' } });
  const gate = sdkChat.askStepUpGate(body, () => 'That password is not right.');
  assert.deepEqual(gate, { ok: false, error: 'That password is not right.' });
  assert.ok(!('stepUp' in body));
  assert.ok(pendingQuestions.has(id), 'still pending');
  // and the answer handler alone still refuses the yes
  assert.deepEqual(sdkChat.handleAskResponse(body, { isAdmin: true }), { success: false, error: 'Enter your password (and two-factor code) to confirm this.', stepUp: true });
  assert.ok(pendingQuestions.has(id));
  sdkChat.handleAskResponse(answerBody(id, 'Leave as is'), { isAdmin: true });
  await p;
});

test('askStepUpGate: the right password is passed to check; then handleAskResponse accepts the yes', async () => {
  const { id, p } = await askStepUpCard();
  const body = answerBody(id, 'Share', { stepUp: { password: 'right', code: '123 456' } });
  let seen;
  const gate = sdkChat.askStepUpGate(body, (b) => { seen = b; return null; });
  assert.deepEqual(gate, { ok: true });
  assert.deepEqual(seen, { password: 'right', code: '123 456' });
  assert.ok(!('stepUp' in body));
  assert.deepEqual(sdkChat.handleAskResponse(body, { isAdmin: true }), { success: true });
  assert.equal(await p, 'Share');
});

test('no gate run: handleAskResponse refuses a stepUp card\'s yes; a body cannot carry the mark itself', async () => {
  const { id, p } = await askStepUpCard();
  const r = sdkChat.handleAskResponse(answerBody(id, 'Share'), { isAdmin: true });
  assert.deepEqual(r, { success: false, error: 'Enter your password (and two-factor code) to confirm this.', stepUp: true });
  const forged = answerBody(id, 'Share', { stepUp: { password: 'x' }, STEP_UP_OK: true, [Symbol.for('stepUpOk')]: true });
  assert.equal(sdkChat.handleAskResponse(forged, { isAdmin: true }).success, false, 'a string or a registry symbol is not the private mark');
  assert.ok(pendingQuestions.has(id));
  sdkChat.handleAskResponse(answerBody(id, 'Leave as is'), { isAdmin: true });
  await p;
});

test('"Leave as is" needs no step-up; a body for another or no card passes the gate with body.stepUp removed', async () => {
  const { id, p } = await askStepUpCard();
  const body = answerBody(id, 'Leave as is', { stepUp: { password: 'whatever' } });
  let asked = false;
  assert.deepEqual(sdkChat.askStepUpGate(body, () => { asked = true; return 'bad'; }), { ok: true });
  assert.equal(asked, false, 'check is not called');
  assert.ok(!('stepUp' in body));
  assert.deepEqual(sdkChat.handleAskResponse(body, { isAdmin: true }), { success: true });
  assert.equal(await p, 'Leave as is');
  const other = { request_id: 'nope', answers: { 0: 'x' }, stepUp: { password: 'p' } };
  assert.deepEqual(sdkChat.askStepUpGate(other, () => 'bad'), { ok: true });
  assert.ok(!('stepUp' in other));
  assert.deepEqual(sdkChat.askStepUpGate(null, () => 'bad'), { ok: true });
});

test('a card that is not a stepUp card is answered as before, even with a stepUp field in the body', async () => {
  const res = fakeRes();
  const p = runAskUser(LEAD, res, { question: 'Do it?', options: ['Leave as is', 'Do'], yesLabel: 'Do', choicesOnly: true, kind: 'behaviour_change' });
  await tick();
  const id = cards(res)[0].request_id;
  const body = answerBody(id, 'Do', { stepUp: { password: 'p' } });
  assert.deepEqual(sdkChat.askStepUpGate(body, () => { throw new Error('not asked'); }), { ok: true });
  assert.deepEqual(sdkChat.handleAskResponse(body, { isAdmin: true }), { success: true });
  assert.equal(await p, 'Do');
});

// ── server.js ──
test('server.js: /api/ask_response runs the gate on new lines and keeps the handleAskResponse line; the undo and list routes are admin-only', () => {
  const s = read('server.js');
  assert.match(s, /const body = JSON\.parse\(await readBody\(req\)\);\n(?:[^\n]*\n)*?      const gate = require\('\.\/lib\/sdk-chat'\)\.askStepUpGate\(body, \(b\) => accountStepUp\(req\.hubUser, b, req\.socket && req\.socket\.remoteAddress\)\);\n      if \(!gate\.ok\) return jsonResponse\(res, 403, \{ success: false, error: gate\.error, stepUp: true \}\);\n(?:[^\n]*\n)*?      const personKey = /);
  assert.ok(s.includes("const result = handleAskResponse(body, { isAdmin: access.isAdmin(req.hubUser), personKey });"));
  const i = s.indexOf("pathname === '/api/net/share-changes'");
  assert.ok(i > 0);
  const block = s.slice(i, i + 4200);
  assert.match(block, /!access\.isAdmin\(req\.hubUser\) \|\| req\.hubPendingTotp \|\| req\.hubService \|\| req\.hubToken\) return jsonResponse\(res, 403/);
  assert.match(block, /require\('\.\/lib\/net\/enabled'\)\.isOn\(\)/);
  assert.match(block, /\.undo\(String\(b && b\.id \|\| ''\), \{ person: String\(req\.hubUser\.id\), steppedUp \}\)/);
  // review r1: after the body is read the admin session, pending-totp, service, token and net checks run again; a password in the body is the step-up
  const afterBody = block.slice(block.indexOf('await readBody(req)'));
  assert.match(afterBody, /delete b\.password; delete b\.code;[^\n]*\n[^\n]*\n\s+if \(!access\.isAdmin\(req\.hubUser\) \|\| req\.hubPendingTotp \|\| req\.hubService \|\| req\.hubToken\) return jsonResponse\(res, 403/);
  assert.match(afterBody, /require\('\.\/lib\/net\/enabled'\)\.isOn\(\)/);
  assert.match(afterBody, /accountStepUp\(req\.hubUser, stepGiven, req\.socket && req\.socket\.remoteAddress\)/);
  assert.match(afterBody, /if \(no\) return jsonResponse\(res, 403, \{ error: no, stepUp: true \}\)/);
  assert.match(afterBody, /r\.needsStepUp\) return jsonResponse\(res, 403, \{ error: r\.text, stepUp: true \}\)/);
  assert.match(block, /jsonResponse\(res, 409/);
  assert.match(block, /slice\(-50\)/);
});

test('lib/access: /api/net/share-changes is not listed anywhere, so it is an admin-only route', () => {
  const access = require('../lib/access');
  assert.deepEqual(access.classifyRoute('/api/net/share-changes', 'GET'), { kind: 'admin' });
  assert.deepEqual(access.classifyRoute('/api/net/share-changes/undo', 'POST'), { kind: 'admin' });
  assert.equal(access.tokenAllows({ scopes: [] }, '/api/net/share-changes/undo', 'POST').ok, false);
});

test('server.js: the undo route checks the session is still valid after the body read and before tool.undo (review r2)', () => {
  const s = read('server.js');
  const i = s.indexOf("pathname === '/api/net/share-changes'");
  const block = s.slice(i, i + 5200);
  const body = block.indexOf('await readBody(req)');
  const check = block.indexOf("if (!req.hubSessionId || !hubAuth.sessionStillValid(req.hubSessionId, req.hubUser.id)) return jsonResponse(res, 403, { error: 'Sign in again.' });");
  const undo = block.indexOf('tool.undo(');
  assert.ok(body > 0 && check > body && undo > check, 'body read, then the session check, then tool.undo');
  assert.ok(block.indexOf('fresh = hubAuth.getUser') < check, 'after the fresh account read');
});

test('server.js: the connection core does not swallow the sharing-changes routes, and the Links routes get the core', () => {
  const s = read('server.js');
  const core = s.indexOf("require('./lib/net/routes').handle(");
  const line = s.slice(s.lastIndexOf('\n', core) + 1, core);
  assert.ok(core > 0 && /!pathname\.startsWith\('\/api\/net\/share-changes'\)/.test(line), 'the core (which answers 404 for every /api/net/ path it does not know) is not asked for /api/net/share-changes');
  const links = s.indexOf("require('./lib/net/links-routes').handle(");
  const block = s.slice(links, links + 600);
  assert.match(block, /net: \(\(\) => \{ try \{ return require\('\.\/lib\/net'\)\.getNet\(\); \} catch \{ return null; \} \}\)\(\)/, 'the Links routes are handed the connection core (never net: null)');
});
