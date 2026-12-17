'use strict';
// Who answers an agent's email card (mail_send, a recipient not on the approved list), and how long it waits (lib/sdk-chat mailSendCtx).
// The card goes to the OWNER of the agent (a person account; the install's owner when the agent has none), never to the agent, never to a
// member who only has the agent shared with them. In a turn nobody typed (the mail watcher, a schedule, a hand-off) or typed by someone
// else, it WAITS for the owner: pending in their list, a phone notice (for_owner event, their devices only), 24 hours, then "not sent".
// Runs against a throwaway install copy (test/helpers/isolated-install.js); the real card code (runAskUser, handleAskResponse) runs, no
// model or network call. Example names only.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('mail-card-');
const L = (m) => require(path.join(inst.lib, m));
const auth = L('auth').getAuth();
const owner = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
const admin2 = auth.createUser({ login: 'admin2@example.com', name: 'Second Admin', role: 'admin', password: 'admin2-long-password-1' }).user;
const sam = auth.createUser({ login: 'sam@example.com', name: 'Sam', role: 'member', password: 'sam-long-password-1' }).user;
const ann = auth.createUser({ login: 'ann@example.com', name: 'Ann', role: 'member', password: 'ann-long-password-1' }).user;
// agent-a: the owner's, shared with Sam. agent-m: Ann's own. agent-l: nobody's (the install's owner answers).
fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([
  { name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true },
  { name: 'agent-a', model: 'openai/gpt-5.6', display: 'Agent A', category: 'specialist', owner: owner.id, sharedWith: [sam.id] },
  { name: 'agent-m', model: 'openai/gpt-5.6', display: 'Agent M', category: 'specialist', owner: ann.id },
  { name: 'agent-l', model: 'openai/gpt-5.6', display: 'Agent L', category: 'specialist' },
]));
const sdk = L('sdk-chat');
const mailTools = L('agent-mail/tools');
const bus = L('hub-events').events;
const { runAskUser, pendingQuestions } = sdk.__askUser;
const { mailSendCtx, mailCardPerson, MAIL_CARD_WAIT_MS } = sdk.__mailCard;
after(() => { pendingQuestions.clear(); });

function fakeRes() {
  const chunks = [];
  return { chunks, writableEnded: false, destroyed: false, on() {}, write(s) { chunks.push(String(s)); return true; },
    events() { const out = []; for (const c of chunks) for (const line of c.split('\n')) if (line.startsWith('data: ')) { try { out.push(JSON.parse(line.slice(6))); } catch { /* not json */ } } return out; } };
}
const questionsOf = (res) => res.events().map((e) => e.gateway).filter((g) => g && g.type === 'ask_user_question');
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; let v; while (!(v = fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 10)); return v; };

// the mailbox of agent-a as mail_send sees it (a stand-in: no Google, no file)
function fakeService({ sent = [] } = {}) {
  return {
    store: { hasMailbox: () => true, modeOf: () => 'send', capOf: () => 50, sentToday: () => 0, reservedCount: () => 0, reserveSend: () => ({ ok: true, id: 'r1' }), releaseSend: () => true, ccOf: () => [], isApproved: () => false, logSend: () => {}, nextReset: () => ({ stamp: 'tomorrow' }), genOf: () => 1, identityNow: () => 'box:agent-a', addressOf: () => 'mailbox-a@example.com', statusOf: () => 'connected', unknownText: () => 'Delivery unknown' },
    gmail: { agentDisplay: () => 'Agent A', send: async (agent, m) => { sent.push(m); return { id: 'sent-1', address: 'mailbox-a@example.com', to: m.to, cc: m.cc || [] }; } },
  };
}
// The same mailbox with a REAL store (sealed outbox, notices queue) in the install's throwaway data folder, and a stand-in Gmail that records what it sends.
// Used for a turn the owner did not type: mail_send holds the message and the answer is handled later (lib/agent-mail/outbox).
const { createStore } = L('agent-mail/store');
const outboxLib = L('agent-mail/outbox');
let boxCount = 0;
function realService({ sent = [] } = {}) {
  const n = ++boxCount;
  const store = createStore({ file: path.join(inst.data, `am-card-${n}.json`), keyFile: path.join(inst.data, '.am-card-key'), zoneFor: () => 'UTC', identityOf: (a) => 'box:' + a });
  store.setClient({ clientId: 'test-install-client-id', clientSecret: 'test-install-secret' });   // a token with no Google client at all counts as needs_signin
  store.connect('agent-a', { address: 'mailbox-a@example.com', token: { access_token: 'tok-1', refresh_token: 'r-1' }, scope: 'x' });
  store.setApproved('agent-a', ['sender@example.org']);
  assert.equal(store.setMode('agent-a', 'send'), true);
  return {
    store,
    gmail: { agentDisplay: () => 'Agent A', send: async (agent, m) => { sent.push(m); return { id: 'sent-1', address: 'mailbox-a@example.com', to: m.to, cc: m.cc || [] }; } },
  };
}
// mail_send as the hub runs it: the tool's service and runTool's service are the same stand-in
const runSend = (args, agent, getSvc, ctx) => mailTools.runTool(mailTools.toolSpecs(getSvc).find((s) => s.name === 'mail_send'), args, agent, getSvc, ctx);
const ARGS = { to: ['stranger@example.net'], subject: 'Quarterly numbers', text: 'body' };
const hubTurn = { turnId: 'turn-hub-1', origin: { kind: 'schedule' }, personKey: null };

test('who answers: the agent\'s owner (an admin or a member who owns it), the install\'s owner ONLY when the agent has no owner at all; a member the agent is only shared with never', () => {
  assert.deepEqual(mailCardPerson('agent-a'), { id: String(owner.id), isAdmin: true });
  assert.deepEqual(mailCardPerson('agent-m'), { id: String(ann.id), isAdmin: false }, 'a member who owns the agent is the owner');
  assert.deepEqual(mailCardPerson('agent-l'), { id: String(owner.id), isAdmin: true }, 'no owner on the agent: the install\'s owner');
  assert.notEqual(mailCardPerson('agent-a').id, String(sam.id), 'Sam only has agent-a shared with them');
  assert.notEqual(mailCardPerson('agent-a').id, String(admin2.id), 'another admin is not the owner');
  // an assigned owner who cannot answer (no such account, disabled, a link account) is NOT replaced by the install's owner: nobody, so no card
  assert.equal(mailCardPerson('agent-a', { agents: () => [{ name: 'agent-a', owner: 'gone-id' }] }), null, 'the owner is no account any more');
  const seamAuth = (u) => ({ hasUsers: () => true, getUser: () => u, ownerUser: () => ({ id: 'install-owner', disabled: false }) });
  const owned = () => [{ name: 'agent-a', owner: 'x' }];
  assert.equal(mailCardPerson('agent-a', { auth: seamAuth({ id: 'x', role: 'member', disabled: true }), agents: owned }), null, 'a disabled owner');
  assert.equal(mailCardPerson('agent-a', { auth: seamAuth({ id: 'x', role: 'member', kind: 'link' }), agents: owned }), null, 'a link account');
  assert.deepEqual(mailCardPerson('agent-a', { auth: seamAuth({ id: 'x', role: 'member' }), agents: owned }), { id: 'x', isAdmin: false });
  assert.deepEqual(mailCardPerson('agent-a', { auth: seamAuth(null), agents: () => [{ name: 'agent-a' }] }), { id: 'install-owner', isAdmin: true }, 'no owner at all: the install\'s owner');
  // a hub without accounts: the one person
  assert.deepEqual(mailCardPerson('agent-a', { auth: { hasUsers: () => false } }), { id: 'owner', isAdmin: true });
  // nobody can be named: no card
  assert.equal(mailCardPerson('agent-a', { auth: { hasUsers: () => true, getUser: () => null, ownerUser: () => null }, agents: () => [] }), null);
});

test('a hub-started turn DEFERS the send: the tool answers at once, the owner\'s card is raised and not awaited (24 hours, no turn signal), with the owner\'s phone notice (their devices only, no address or subject in it)', async () => {
  const asked = []; const published = [];
  let answerCard;
  const ctx = mailSendCtx('agent-a', fakeRes(), 0, null, { turn: hubTurn, typist: null, publish: (type, ev) => published.push({ type, ev }), recheck: { agentExists: () => true }, ask: (a, o) => { asked.push({ a, o }); return new Promise((r) => { answerCard = r; }); } });
  assert.equal(ctx.deferred, true);
  assert.equal(typeof ctx.raiseCard, 'function');
  assert.equal(ctx.ask, undefined, 'no inline wait in this turn');
  assert.equal(ctx.forUser, String(owner.id));
  assert.equal(ctx.forName, 'Owner');
  assert.equal(ctx.adminOnly, true);
  assert.equal(ctx.waitWords, '24 hours');
  assert.equal(MAIL_CARD_WAIT_MS, 24 * 60 * 60 * 1000);
  const svc = realService();
  const out = await runSend(ARGS, 'agent-a', () => svc, ctx);
  assert.equal(out, 'Waiting for Owner\'s OK to send "Quarterly numbers" to stranger@example.net; it goes out when they allow it, or is dropped after 24 hours. You will be told.');
  assert.equal(svc.store.outboxList().length, 1, 'the message is held');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].o.timeoutMs, 86400000, 'the card waits 24 hours');
  assert.equal(asked[0].o.signal, undefined, 'no turn signal: ending or stopping the turn does not end the card');
  assert.equal(typeof asked[0].o.onRequestId, 'function');
  answerCard('Cancel');
  await until(() => svc.store.tellPending().length === 1);
  assert.equal(svc.store.tellPending()[0].text, 'Not sent: "Quarterly numbers" to stranger@example.net (Owner did not allow it).');
  assert.equal(svc.store.outboxList().length, 0);
  assert.equal(asked[0].a.forUser, String(owner.id));
  assert.equal(asked[0].a.kind, 'mail_send');
  assert.equal(asked[0].a.adminOnly, true);
  assert.equal(asked[0].a.onNoAnswer, 'not-sent');
  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'for_owner');
  assert.equal(published[0].ev.requested, true);
  assert.equal(published[0].ev.onlyPerson, String(owner.id), 'the notice goes to the owner\'s devices only');
  assert.equal(published[0].ev.agent, 'agent-a');
  assert.ok(!/stranger@example\.net|Quarterly numbers|body/.test(JSON.stringify(published[0].ev)), 'no address, subject or text in the notice');
});

test('no answer in the wait: the agent is told "Not sent ... (no answer within 24 hours)" later and nothing is sent (the real card, a short timer standing in for 24 h)', async () => {
  const sent = []; const res = fakeRes();
  const svc = realService({ sent });
  const ctx = mailSendCtx('agent-a', res, 0, null, { turn: hubTurn, typist: null, publish: () => {}, recheck: { agentExists: () => true }, ask: (a, o) => runAskUser('agent-a', res, a, { ...o, timeoutMs: 80 }) });
  const out = await runSend(ARGS, 'agent-a', () => svc, ctx);
  assert.match(out, /^Waiting for Owner's OK to send "Quarterly numbers" to stranger@example\.net;/, 'the tool did not wait for the card');
  assert.equal(svc.store.outboxList().length, 1, 'held while the card is open');
  await until(() => svc.store.tellPending().length === 1);
  assert.equal(svc.store.tellPending()[0].text, 'Not sent: "Quarterly numbers" to stranger@example.net (no answer within 24 hours).');
  assert.equal(svc.store.outboxList().length, 0);
  assert.equal(sent.length, 0);
  assert.equal(pendingQuestions.size, 0, 'the card is gone after the wait');
});

test('the card outlives the agent\'s turn: the turn\'s signal is aborted after the tool returned and the card is still pending; the owner then allows it and the message goes once', async () => {
  const sent = []; const res = fakeRes();
  const svc = realService({ sent });
  const turnEnd = new AbortController();
  const ctx = mailSendCtx('agent-a', res, 0, turnEnd.signal, { turn: hubTurn, typist: null, publish: () => {}, recheck: { agentExists: () => true } });
  const out = await runSend(ARGS, 'agent-a', () => svc, ctx);
  assert.match(out, /^Waiting for Owner's OK/);
  const ev = await until(() => questionsOf(res)[0]);
  assert.ok(ev && pendingQuestions.has(ev.request_id), 'the card is pending');
  turnEnd.abort();   // the turn ends (stopped, or finished)
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(pendingQuestions.has(ev.request_id), 'still pending after the turn ended');
  assert.equal(svc.store.outboxList().length, 1);
  assert.deepEqual(sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: 'Send this one' }, agent: 'agent-a' }, { isAdmin: true, personKey: String(owner.id) }), { success: true });
  await until(() => sent.length === 1);
  await until(() => svc.store.tellPending().length === 1);
  assert.equal(sent.length, 1);
  assert.equal(svc.store.tellPending()[0].text, 'Sent "Quarterly numbers" to stranger@example.net after Owner allowed it.');
  assert.equal(svc.store.outboxList().length, 0);
});

test('the owner\'s list answers for the card: sending from the list closes the open card as answered, and the message goes once', async () => {
  const sent = []; const res = fakeRes();
  const svc = realService({ sent });
  const ctx = mailSendCtx('agent-a', res, 0, null, { turn: hubTurn, typist: null, publish: () => {}, recheck: { agentExists: () => true } });
  await runSend(ARGS, 'agent-a', () => svc, ctx);
  const ev = await until(() => questionsOf(res)[0]);
  const [entry] = svc.store.outboxList();
  const out = await outboxLib.decide(svc, entry.id, 'send', { agentExists: () => true });
  assert.equal(out.state, 'sent');
  await until(() => !pendingQuestions.has(ev.request_id));
  assert.ok(!pendingQuestions.has(ev.request_id), 'the card closed');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 1, 'once, not twice');
  assert.equal(svc.store.tellPending().length, 1, 'one notice');
});

test('the card is the owner\'s only: pending with forUser, admin-only, 24 h wait in its payload; Sam (shared) and another admin cannot answer it; the owner can, and it sends', async () => {
  const sent = []; const res = fakeRes();
  const svc = realService({ sent });
  const ctx = mailSendCtx('agent-a', res, 0, null, { turn: hubTurn, typist: null, publish: () => {}, recheck: { agentExists: () => true } });
  const seen = [];
  const off = bus.onPublish((ev) => { if (ev && ev.type === 'ask_user') seen.push(ev); });
  try {
    const p = runSend(ARGS, 'agent-a', () => svc, ctx);
    assert.match(await p, /^Waiting for Owner's OK to send/, 'the tool returns at once with the waiting sentence');
    const ev = (await until(() => questionsOf(res)[0]));
    assert.ok(ev, 'the card went out');
    assert.equal(ev.kind, 'mail_send');
    assert.equal(ev.waitSeconds, 86400);
    assert.equal(ev.onNoAnswer, 'not-sent');
    assert.equal(ev.agent, 'agent-a');
    const hub = seen.find((e) => e.request_id === ev.request_id);
    assert.ok(hub, 'the hub event went out');
    assert.equal(hub.onlyPerson, String(owner.id), 'only the owner\'s pages get it');
    assert.equal(hub.adminOnly, true);
    const pending = pendingQuestions.get(ev.request_id);
    assert.ok(pending && pending.forUser === String(owner.id) && pending.adminOnly === true, 'pending in the owner\'s list');
    const answer = (who, text = 'Send this one') => sdk.handleAskResponse({ request_id: ev.request_id, answers: { 0: text }, agent: 'agent-a' }, who);
    // a member who only has the agent shared with them: refused, the card stays
    assert.deepEqual(answer({ isAdmin: false, personKey: String(sam.id) }), { success: false, error: 'No pending question' });
    // another admin is not the person the card is for
    assert.deepEqual(answer({ isAdmin: true, personKey: String(admin2.id) }), { success: false, error: 'No pending question' });
    // no person at all (an API token, the service): refused
    assert.deepEqual(answer({ isAdmin: true, personKey: null }), { success: false, error: 'No pending question' });
    // typed words that are not one of the buttons: refused
    assert.equal(answer({ isAdmin: true, personKey: String(owner.id) }, 'yes please').success, false);
    assert.equal(sent.length, 0, 'nothing sent while it waits');
    assert.ok(pendingQuestions.has(ev.request_id), 'still waiting');
    assert.deepEqual(answer({ isAdmin: true, personKey: String(owner.id) }), { success: true });
    await until(() => sent.length === 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, 'Quarterly numbers');
    assert.deepEqual(sent[0].to, ['stranger@example.net']);
    await until(() => svc.store.tellPending().length === 1);
    assert.equal(svc.store.tellPending()[0].text, 'Sent "Quarterly numbers" to stranger@example.net after Owner allowed it.');
    assert.equal(svc.store.outboxList().length, 0, 'answered on the card: the list entry is gone');
  } finally { off(); }
});

test('a member who typed the turn is NOT shown the card: it goes to the owner and waits (a member\'s own agent: the member is the owner)', async () => {
  const published = []; const asked = [];
  // Sam typed this turn in the owner's agent (shared with him)
  const ctx = mailSendCtx('agent-a', fakeRes(), 0, null, { turn: { turnId: 't2', origin: { kind: 'user' }, personKey: String(sam.id) }, typist: String(sam.id), publish: (t, ev) => published.push(ev), recheck: { agentExists: () => true }, ask: async (a, o) => { asked.push({ a, o }); return 'NO_ANSWER'; } });
  assert.equal(ctx.forUser, String(owner.id), 'the card is the owner\'s, not Sam\'s');
  assert.equal(ctx.waitWords, '24 hours');
  assert.equal(ctx.deferred, true, 'a member\'s turn is deferred like a hub-started one');
  const svc = realService();
  const out = await runSend(ARGS, 'agent-a', () => svc, ctx);
  assert.match(out, /^Waiting for Owner's OK to send "Quarterly numbers"/);
  assert.equal(asked[0].o.timeoutMs, 86400000);
  await until(() => svc.store.tellPending().length === 1);
  assert.match(svc.store.tellPending()[0].text, /\(no answer within 24 hours\)\.$/);
  assert.equal(published[0].onlyPerson, String(owner.id));
  // Ann owns agent-m and typed the turn herself: the card is hers, shown now, with the usual wait and no notice
  const own = []; const notes = [];
  const ctx2 = mailSendCtx('agent-m', fakeRes(), 0, null, { turn: { turnId: 't3', origin: { kind: 'user' }, personKey: String(ann.id) }, typist: String(ann.id), publish: (t, ev) => notes.push(ev), ask: async (a, o) => { own.push({ a, o }); return 'Cancel'; } });
  assert.equal(ctx2.forUser, String(ann.id));
  assert.equal(ctx2.adminOnly, false, 'a member who owns the agent can answer, so the card is not admin-only');
  assert.equal(ctx2.waitWords, '10 minutes');
  await runSend(ARGS, 'agent-m', () => fakeService(), ctx2);
  assert.equal(own[0].a.adminOnly, false);
  assert.equal(own[0].o.timeoutMs, undefined, 'the usual wait of a card');
  assert.deepEqual(notes, [], 'she is looking at it: no notice');
});

test('the owner typing the turn: the card is theirs, shown now, the usual wait, no phone notice; a program\'s token turn waits for the owner like a hub-started turn', async () => {
  const notes = []; const asked = [];
  const typed = mailSendCtx('agent-a', fakeRes(), 0, null, { turn: { turnId: 't4', origin: { kind: 'user' }, personKey: String(owner.id) }, typist: String(owner.id), publish: (t, ev) => notes.push(ev), ask: async (a, o) => { asked.push(o); return 'Cancel'; } });
  assert.equal(typed.forUser, String(owner.id));
  assert.equal(typed.waitWords, '10 minutes');
  await runSend(ARGS, 'agent-a', () => fakeService(), typed);
  assert.equal(asked[0].timeoutMs, undefined);
  assert.deepEqual(notes, []);
  // a token turn (a program's API token): never "typed", so it waits for the owner (24 h, notice)
  const tok = mailSendCtx('agent-a', fakeRes(), 0, null, { turn: { turnId: 't5', viaToken: true, personKey: String(sam.id), origin: { kind: 'user' } }, publish: (t, ev) => notes.push(ev), recheck: { agentExists: () => true }, ask: async (a, o) => { asked.push(o); return 'Cancel'; } });
  assert.equal(tok.forUser, String(owner.id));
  assert.equal(tok.waitWords, '24 hours');
  assert.equal(tok.deferred, true);
  const tokSvc = realService();
  assert.match(await runSend(ARGS, 'agent-a', () => tokSvc, tok), /^Waiting for Owner's OK/);
  assert.equal(asked[1].timeoutMs, 86400000);
  assert.equal(notes.length, 1);
});

test('a consultation and a place where no owner can be named get no card: mail_send refuses a recipient who is not approved; an approved one still sends', async () => {
  const sent = [];
  for (const ctx of [
    mailSendCtx('agent-a', fakeRes(), 1, null, { turn: hubTurn, typist: null }),   // a consultation (depth 1)
    mailSendCtx('agent-a', fakeRes(), 0, null, { turn: hubTurn, typist: null, person: null }),   // nobody to ask
  ]) {
    assert.equal(ctx.ask, null);
    const out = await runSend(ARGS, 'agent-a', () => fakeService({ sent }), ctx);
    assert.match(out, /^Not sent: stranger@example\.net is not on this mailbox's approved list, and the owner cannot be asked in this conversation\./);
  }
  assert.equal(sent.length, 0);
});

test('an agent whose assigned owner is disabled gets no card (not the install\'s owner instead): mail_send refuses the address that is not approved in plain words', async () => {
  const sent = []; const asked = [];
  const disabled = mailCardPerson('agent-a', { auth: { hasUsers: () => true, getUser: () => ({ id: 'x', role: 'member', disabled: true }), ownerUser: () => ({ id: String(owner.id), disabled: false }) }, agents: () => [{ name: 'agent-a', owner: 'x' }] });
  assert.equal(disabled, null);
  const ctx = mailSendCtx('agent-a', fakeRes(), 0, null, { turn: hubTurn, typist: null, person: disabled, ask: async (a) => { asked.push(a); return 'Send this one'; } });
  assert.equal(ctx.ask, null);
  assert.equal(ctx.forUser, null);
  const out = await runSend(ARGS, 'agent-a', () => fakeService({ sent }), ctx);
  assert.match(out, /^Not sent: stranger@example\.net is not on this mailbox's approved list, and the owner cannot be asked in this conversation\./);
  assert.deepEqual(asked, [], 'no card for anyone');
  assert.equal(sent.length, 0);
});

test('the person who was asked must still be the agent\'s card person when they answer: the agent was given to someone else while the card waited: not sent, the agent is told', async () => {
  const sent = [];
  const svc = realService({ sent });
  let answerCard; let who = String(owner.id);
  const ctx = mailSendCtx('agent-a', fakeRes(), 0, null, { turn: hubTurn, typist: null, publish: () => {}, cardPerson: () => who, recheck: { agentExists: () => true }, ask: () => new Promise((r) => { answerCard = r; }) });
  assert.match(await runSend(ARGS, 'agent-a', () => svc, ctx), /^Waiting for Owner's OK/);
  who = String(admin2.id);   // the agent's owner changed
  answerCard('Send this one');
  await until(() => svc.store.tellPending().length === 1);
  assert.equal(svc.store.tellPending()[0].text, 'Not sent: "Quarterly numbers" to stranger@example.net (the agent\'s owner changed).');
  assert.equal(sent.length, 0);
  assert.equal(svc.store.outboxList().length, 0);
});

test('the card words: not-sent is a known no-answer word and the card header says the email is not sent', () => {
  const cardReason = L('card-reason');
  assert.ok(cardReason.ON_NO_ANSWER.includes('not-sent'));
  assert.ok(cardReason.KINDS.includes('mail_send'));
  const src = fs.readFileSync(path.join(inst.lib, 'ui-card-header.js'), 'utf8');
  assert.match(src, /onNo === 'not-sent' \? `the email is not sent and \$\{name\} is told\.`/);
});
