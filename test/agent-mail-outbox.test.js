'use strict';
// The deferred send of mail_send (lib/agent-mail/outbox): in a turn the owner did not type, a message to an address that is not approved is
// HELD (text sealed in the mailbox store), the owner's card is raised without waiting, and the tool answers at once. The card, the owner's
// list (routes: GET/POST /api/agent-mail/outbox) and the watcher's sweep all end in decide(): re-check, send or drop, tell the agent.
// Offline: a real store in a throwaway folder with a clock the test controls, and a stand-in Gmail that records what it is given. The live
// card (runAskUser, a card that outlives the turn) is in agent-mail-send-card.test.js. Example names only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mailTools = require('../lib/agent-mail/tools');
const routes = require('../lib/agent-mail/routes');
const outbox = require('../lib/agent-mail/outbox');
const { createStore } = require('../lib/agent-mail/store');
const { createWatcher } = require('../lib/agent-mail/watcher');
const { MailError } = require('../lib/agent-mail/gmail');

const AGENT = 'agent-a';
const DAY = 24 * 60 * 60 * 1000;
const BODY = 'SECRET-BODY-123';
const HTML = '<p>HTML-SECRET-456</p>';
const ARGS = { to: ['stranger@example.net'], subject: 'Quarterly numbers', text: BODY, html: HTML };
const WAITING = 'Waiting for Owner\'s OK to send "Quarterly numbers" to stranger@example.net; it goes out when they allow it, or is dropped after 24 hours. You will be told.';
const NOT_SENT = (why) => `Not sent: "Quarterly numbers" to stranger@example.net (${why}).`;
const SENT = 'Sent "Quarterly numbers" to stranger@example.net after Owner allowed it.';
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; let v; while (!(v = await fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); return v; };
const settle = () => new Promise((r) => setTimeout(r, 25));

/** A connected mailbox in Send mode (sender@example.org approved), a clock, a stand-in Gmail, and a stand-in owner's card.
 *  box.who: who each agent is now (the store's identityOf); a test changes it to "make the agent again". */
function makeBox({ approved = ['sender@example.org'], mode = 'send' } = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-mail-outbox-'));
  const clock = { t: Date.UTC(2026, 11, 5, 15, 0, 0) };
  const file = path.join(dir, 'agent-mail.json');
  const who = { [AGENT]: 'box:agent-a', 'agent-b': 'box:agent-b' };
  const keyFile = path.join(dir, '.key');
  const store = createStore({ file, keyFile, now: () => clock.t, zoneFor: () => 'UTC', identityOf: (a) => who[a] || null });
  store.setClient({ clientId: 'test-install-client-id', clientSecret: 'test-install-secret' });   // a token with no Google client at all counts as needs_signin
  const signIn = () => store.connect(AGENT, { address: 'mailbox-a@example.com', token: { access_token: 'tok-1', refresh_token: 'r-1' }, scope: 'x' });
  signIn();
  if (approved.length) store.setApproved(AGENT, approved);
  if (mode === 'send') assert.equal(store.setMode(AGENT, 'send'), true);
  // fail.v: the stand-in Gmail does not send; fail.kind: 'gmail' (Gmail's own refusal: an HTTP status answer), 'network' (no answer), 'plain' (any thrown error).
  // beforeRequest: runs where a real send is between "token in hand" and "request sent" (a token refresh can take a long time there);
  // calls: how many times Gmail was asked to send (a retry would show). The stand-in asks the precheck exactly as lib/agent-mail/gmail does.
  const sent = []; const fail = { v: false, kind: 'gmail' }; const box0 = { beforeRequest: null, calls: 0, gate: null };
  const gmail = {
    agentDisplay: () => 'Agent A',
    send: async (agent, m) => {
      box0.calls++;
      if (box0.gate) await box0.gate;
      if (box0.beforeRequest) await box0.beforeRequest();
      if (typeof m.precheck === 'function' && m.precheck() !== true) throw new MailError('stale', 'This was no longer allowed when it was about to be sent; nothing was done.');
      if (fail.v) {
        if (fail.kind === 'network') throw new MailError('network', 'Could not reach Gmail just now. Try again in a moment.');
        if (fail.kind === 'plain') throw new Error('boom');
        // Gmail's own answer carries its HTTP status (lib/agent-mail/gmail does the same); fail.status picks it, 403 by default
        const status = fail.status === undefined ? 403 : fail.status;
        const err = new MailError('gmail', `Gmail answered with an error (${status}).`);
        if (status !== null) err.status = status;
        throw err;
      }
      sent.push({ agent, ...m });
      return { id: `sent-${sent.length}`, address: 'mailbox-a@example.com', to: m.to, cc: [...(m.cc || []), ...(m.alwaysCc || [])].filter((c) => !m.to.includes(c)) };
    },
  };
  const svc = { store, gmail };
  const box = { dir, file, keyFile, clock, who, store, svc, sent, fail, signIn, cards: [], closed: [], owned: [], person: { id: 'owner-id' }, box0 };
  Object.defineProperties(box, { calls: { get: () => box0.calls }, beforeRequest: { set: (f) => { box0.beforeRequest = f; } }, gate: { set: (p) => { box0.gate = p; } } });
  // who answers for this agent now (the hub's mailCardPerson): a test changes box.person to move or remove the owner
  box.recheck = () => ({ agentExists: () => true, cardPerson: () => (box.person ? box.person.id : null), notifyOwner: (e, text) => box.owned.push({ to: e.forUser, text }) });
  // the owner's card as the hub gives it to the tool: raiseCard starts it and does not wait; answer(text) is the owner pressing a button
  box.ctx = (over = {}) => ({
    deferred: true, forUser: 'owner-id', forName: 'Owner', adminOnly: true, waitWords: '24 hours', recheck: box.recheck(),
    cardPerson: () => (box.person ? box.person.id : null), notifyOwner: (text) => box.owned.push({ to: 'owner-id', text }),
    raiseCard: (args) => {
      let resolve; const done = new Promise((r) => { resolve = r; });
      const card = { args, done, raised: true, close: (label) => { box.closed.push(label); resolve(label); }, answer: (text) => resolve(text) };
      box.cards.push(card);
      return card;
    },
    ...over,
  });
  const spec = mailTools.toolSpecs(() => svc).find((s) => s.name === 'mail_send');
  box.run = (args, ctx) => mailTools.runTool(spec, args, AGENT, () => svc, ctx || box.ctx());
  box.cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
  return box;
}
/** A waiting send: runs mail_send in a hub-started turn and returns its entry. */
async function hold(box, args = ARGS, ctx) {
  const out = await box.run(args, ctx);
  assert.match(out, /^Waiting for /, out);
  const list = box.store.outboxList();
  return { entry: list[list.length - 1], card: box.cards[box.cards.length - 1] };
}
const tells = (box) => box.store.tellPending().map((t) => t.text);

test('a hub-started turn: the tool answers at once with the waiting sentence, one entry is held with its text sealed, and the owner\'s card is raised', async () => {
  const b = makeBox();
  try {
    const out = await b.run(ARGS);
    assert.equal(out, WAITING);
    assert.ok(!out.includes(BODY) && !out.includes('HTML-SECRET'), 'no text in the answer');
    assert.equal(b.sent.length, 0, 'nothing is sent yet');
    const list = b.store.outboxList();
    assert.equal(list.length, 1);
    const e = list[0];
    assert.match(e.id, /^[a-f0-9]{16}$/);
    assert.equal(e.agent, AGENT);
    assert.equal(e.identity, 'box:agent-a', 'the agent\'s identity (the store\'s identityNow) when it was written');
    assert.equal(e.identity, b.store.identityNow(AGENT));
    assert.equal(e.gen, b.store.genOf(AGENT));
    assert.deepEqual(e.to, ['stranger@example.net']);
    assert.deepEqual(e.cc, []);
    assert.equal(e.subject, 'Quarterly numbers');
    assert.equal(e.forUser, 'owner-id');
    assert.equal(e.expiresAt, e.createdAt + DAY);
    assert.ok(!('text' in e) && !('html' in e) && !JSON.stringify(list).includes('SECRET'), 'the public list never carries the text');
    // the data file: the addresses and subject are plain, the text and the html are not there at all
    const raw = fs.readFileSync(b.file, 'utf8');
    assert.ok(!raw.includes(BODY) && !raw.includes('HTML-SECRET-456'), 'the text is sealed on disk');
    assert.ok(raw.includes('stranger@example.net') && raw.includes('Quarterly numbers'));
    const onDisk = JSON.parse(raw).outbox[e.id];
    assert.ok(onDisk.textEnc && onDisk.htmlEnc && !('text' in onDisk));
    // the card: raised for the owner, naming the address and the subject, buttons only, 24 hour no-answer words
    assert.equal(b.cards.length, 1);
    const c = b.cards[0].args;
    assert.equal(c.kind, 'mail_send');
    assert.equal(c.forUser, 'owner-id');
    assert.equal(c.adminOnly, true);
    assert.equal(c.choicesOnly, true);
    assert.equal(c.onNoAnswer, 'not-sent');
    assert.deepEqual(c.options, ['Cancel', 'Send this one']);
    assert.equal(c.question, 'Agent A wants to send "Quarterly numbers" to stranger@example.net. Allow this one message?');
  } finally { b.cleanup(); }
});

test('"Send this one": sent once with the stored recipients and text, the entry is gone, the agent is told "Sent ..."; a second answer does nothing', async () => {
  const b = makeBox();
  try {
    const { entry, card } = await hold(b);
    card.answer('Send this one');
    await until(() => b.sent.length === 1);
    await until(() => b.store.tellPending().length === 1);
    assert.equal(b.sent.length, 1);
    assert.equal(b.sent[0].subject, 'Quarterly numbers');
    assert.deepEqual(b.sent[0].to, ['stranger@example.net']);
    assert.equal(b.sent[0].text, BODY);
    assert.equal(b.sent[0].html, HTML);
    assert.equal(b.store.outboxList().length, 0);
    assert.deepEqual(tells(b), [SENT]);
    assert.equal(b.store.sentToday(AGENT), 1, 'logged in the day\'s count');
    assert.ok(!fs.readFileSync(b.file, 'utf8').includes(BODY), 'the send log and the notices hold no text');
    assert.deepEqual(await outbox.decide(b.svc, entry.id, 'send', b.recheck()), { state: 'gone' });
    await settle();
    assert.equal(b.sent.length, 1, 'never twice');
    assert.equal(b.store.tellPending().length, 1);
  } finally { b.cleanup(); }
});

test('Cancel and no answer: not sent, the entry is gone, the agent is told why (never the text)', async () => {
  const b = makeBox();
  try {
    const first = await hold(b);
    first.card.answer('Cancel');
    await until(() => b.store.tellPending().length === 1);
    assert.deepEqual(tells(b), [NOT_SENT('Owner did not allow it')]);
    const second = await hold(b);
    second.card.answer('NO_ANSWER');   // the card's own 24 hours ran out
    await until(() => b.store.tellPending().length === 2);
    assert.equal(tells(b)[1], NOT_SENT('no answer within 24 hours'));
    assert.equal(b.sent.length, 0);
    assert.equal(b.store.outboxList().length, 0);
    assert.ok(!JSON.stringify(b.store.tellPending()).includes('SECRET'));
  } finally { b.cleanup(); }
});

test('the 24 hours: the watcher\'s sweep drops an expired entry and tells the agent; a Send after the time is refused', async () => {
  const b = makeBox();
  try {
    const a = await hold(b);
    const stale = await hold(b, { ...ARGS, subject: 'Second one' });
    assert.equal(b.store.outboxList().length, 2);
    b.clock.t += DAY - 1000;
    assert.equal(outbox.sweep(b.svc), 0, 'not yet');
    b.clock.t += 2000;   // 24 hours and a second since both were made
    // an answer that arrives after the time: refused, not sent
    assert.deepEqual(await outbox.decide(b.svc, stale.entry.id, 'send', b.recheck()), { state: 'refused', reason: 'no answer within 24 hours' });
    assert.equal(b.sent.length, 0);
    // the sweep on the watcher's tick drops the other and queues its notice; the notice is delivered through the watcher's own path
    const turns = [];
    const w = createWatcher({ service: b.svc, now: () => b.clock.t, startTurn: async (agent, text, opts) => { turns.push({ agent, text, opts }); }, interject: async () => ({ success: true }), isBusy: () => false, log: () => {} });
    await w.tick();
    assert.equal(b.store.outboxList().length, 0);
    assert.equal(b.sent.length, 0);
    assert.equal(turns.length, 2, 'one notice per message');
    assert.ok(turns.every((t) => t.agent === AGENT && t.text.startsWith('[Email send result') && !t.text.includes('SECRET')));
    assert.ok(turns.some((t) => t.text.includes(NOT_SENT('no answer within 24 hours'))));
    assert.ok(turns.some((t) => t.text.includes('"Second one"')));
    assert.equal(turns[0].opts.origin.label, 'Email send result');
    assert.equal(b.store.tellPending().length, 0, 'delivered');
    a.card.answer('Send this one');   // the card (if it were still open) finds nothing to send
    await settle();
    assert.equal(b.sent.length, 0);
  } finally { b.cleanup(); }
});

test('re-check at Send: a mailbox switched to Draft only, the daily limit reached, signed in again, needing sign in, a Gmail refusal: each is refused, nothing is sent, the agent is told in plain words', async () => {
  const cases = [
    ['Draft only', (b) => b.store.setMode(AGENT, 'draft'), 'the mailbox was switched to Draft only'],
    ['daily limit', (b) => { b.store.setCap(AGENT, 1); b.store.logSend(AGENT, { to: ['x@example.net'], subject: 's', id: 'old-1' }); }, 'the daily limit of 1 messages was reached'],
    ['signed in again', (b) => b.signIn(), 'the mailbox was signed in again'],
    ['needs sign in', (b) => b.store.markNeedsSignin(AGENT), 'the mailbox is not connected'],
    ['Gmail refuses', (b) => { b.fail.v = true; b.fail.kind = 'gmail'; }, 'Gmail did not accept it'],
    ['the owner changed', (b) => { b.person = { id: 'someone-else' }; }, 'the agent\'s owner changed'],
    ['the owner was disabled', (b) => { b.person = null; }, 'the agent\'s owner changed'],
  ];
  for (const [name, change, why] of cases) {
    const b = makeBox();
    try {
      const { entry, card } = await hold(b);
      change(b);
      assert.equal(b.store.outboxList().length, 1, `${name}: still waiting before the answer`);
      card.answer('Send this one');
      await until(() => b.store.tellPending().length === 1);
      assert.deepEqual(tells(b), [NOT_SENT(why)], name);
      assert.equal(b.sent.length, 0, name);
      assert.equal(b.store.outboxList().length, 0, `${name}: the entry is dropped`);
      assert.equal(b.store.sentToday(AGENT), name === 'daily limit' ? 1 : 0, `${name}: nothing new in the count`);
      assert.equal(entry.id.length, 16);
    } finally { b.cleanup(); }
  }
});

test('re-check at Send: a deleted agent, and an agent made again under the same name, are refused and told nothing (the notice is not for the new agent)', async () => {
  for (const [name, change] of [
    ['deleted', (b) => { b.svc.agentGone = true; }],
    ['made again', (b) => { b.who[AGENT] = 'box:someone-else'; }],
  ]) {
    const b = makeBox();
    try {
      // the card's own re-check ("does the agent still exist?") is the test's stand-in; who the agent is now is the store's identityOf (b.who)
      const { card } = await hold(b, ARGS, b.ctx({ recheck: { ...b.recheck(), agentExists: () => !b.svc.agentGone } }));
      change(b);
      card.answer('Send this one');
      await until(() => b.store.outboxList().length === 0);
      await settle();
      assert.equal(b.sent.length, 0, name);
      assert.deepEqual(tells(b), [], `${name}: nobody is told`);
    } finally { b.cleanup(); }
  }
  // a deleted agent's mailbox record goes with it: its waiting sends are dropped quietly (no notice)
  const b = makeBox();
  try {
    const { card } = await hold(b);
    assert.equal(b.store.forgetAgent(AGENT), true);
    assert.equal(b.store.outboxList().length, 0);
    assert.deepEqual(tells(b), []);
    assert.equal(b.store.hasMailbox(AGENT), false);
    card.answer('Send this one');
    await settle();
    assert.equal(b.sent.length, 0);
  } finally { b.cleanup(); }
});

test('disconnecting the mailbox drops its waiting sends and tells the agent; clearing the Google client does too; an answer that comes later sends nothing', async () => {
  const b = makeBox();
  try {
    const { card } = await hold(b);
    await hold(b, { ...ARGS, subject: 'Other' });
    b.store.disconnect(AGENT);
    assert.equal(b.store.outboxList().length, 0);
    assert.equal(tells(b).length, 2);
    assert.equal(tells(b)[0], NOT_SENT('the mailbox was disconnected'));
    card.answer('Send this one');
    await settle();
    assert.equal(b.sent.length, 0);
    assert.equal(tells(b).length, 2, 'no second notice');
  } finally { b.cleanup(); }
  const c = makeBox();
  try {
    await hold(c);
    c.store.clearClient();
    assert.equal(c.store.outboxList().length, 0);
    assert.deepEqual(tells(c), [NOT_SENT('the Google connection was removed')]);
  } finally { c.cleanup(); }
});

test('forgetting an agent drops only that agent\'s waiting sends and its queued notices, quietly; another agent\'s stay', async () => {
  const b = makeBox();
  try {
    await hold(b);
    b.store.tellAdd(AGENT, 'old notice');
    b.store.tellAdd('agent-b', 'other notice');
    const other = b.store.outboxAdd({ agent: 'agent-b', identity: 'box:agent-b', gen: 0, to: ['x@example.net'], cc: [], subject: 'Other', text: 't', forUser: 'owner-id', forName: 'Owner' });
    assert.ok(other.id);
    assert.equal(b.store.forgetAgent(AGENT), true);
    assert.deepEqual(b.store.outboxList().map((e) => e.agent), ['agent-b']);
    assert.deepEqual(b.store.tellPending().map((t) => t.text), ['other notice']);
  } finally { b.cleanup(); }
});

test('at most 20 waiting sends per mailbox: the 21st is refused in a plain sentence, with no card and nothing held', async () => {
  const b = makeBox();
  try {
    for (let i = 0; i < 20; i++) await hold(b, { ...ARGS, subject: `Message ${i}` });
    assert.equal(b.store.outboxList().length, 20);
    const out = await b.run({ ...ARGS, subject: 'One too many' });
    assert.match(out, /^Not sent: 20 messages from this mailbox are already waiting for the owner's OK\./);
    assert.equal(b.store.outboxList().length, 20);
    assert.equal(b.cards.length, 20, 'no card for the refused one');
  } finally { b.cleanup(); }
});

test('what is checked before anything is held: Draft only, the daily limit, an empty subject or text, a bad subject, no recipient; an approved recipient needs no card and goes at once', async () => {
  const d = makeBox({ mode: 'draft' });
  try {
    assert.equal(await d.run(ARGS), mailTools.DRAFT_ONLY);
    assert.equal(d.store.outboxList().length, 0);
    assert.equal(d.cards.length, 0);
  } finally { d.cleanup(); }
  const b = makeBox();
  try {
    for (const bad of [{ subject: ' ' }, { text: ' ' }, { subject: 'a\r\nBcc: x@example.net' }, { to: [] }]) {
      assert.match(await b.run({ ...ARGS, ...bad }), /^\[MAIL ERROR\]/);
    }
    assert.equal(b.store.outboxList().length, 0);
    assert.equal(b.cards.length, 0);
    assert.match(await b.run({ to: ['sender@example.org'], subject: 'Hello', text: 'Hi' }), /^Sent from mailbox-a@example\.com to sender@example\.org\.$/);
    assert.equal(b.cards.length, 0);
    assert.equal(b.store.outboxList().length, 0);
  } finally { b.cleanup(); }
});

test('where the card cannot be raised: no raiseCard, a card that does not start, or one that throws: nothing is held and the agent is told at once', async () => {
  const b = makeBox();
  try {
    assert.match(await b.run(ARGS, b.ctx({ raiseCard: undefined })), /^Not sent: stranger@example\.net is not on this mailbox's approved list, and the owner cannot be asked in this conversation\./);
    assert.match(await b.run(ARGS, b.ctx({ raiseCard: () => ({ done: Promise.resolve('x'), close() {}, raised: false }) })), /^Not sent: the owner could not be asked right now\./);
    assert.match(await b.run(ARGS, b.ctx({ raiseCard: () => { throw new Error('boom'); } })), /^Not sent: the owner could not be asked right now\./);
    assert.match(await b.run(ARGS, b.ctx({ forUser: null })), /^Not sent: the owner cannot be asked in this conversation\./);
    assert.equal(b.store.outboxList().length, 0, 'nothing is left held');
    assert.equal(b.sent.length, 0);
  } finally { b.cleanup(); }
});

test('the owner typed the turn: the card stays INSIDE the tool call, answered in the usual wait; nothing is held', async () => {
  const b = makeBox();
  try {
    const asked = [];
    const ctx = { deferred: false, forUser: 'owner-id', forName: 'Owner', adminOnly: true, waitWords: '10 minutes', ask: async (card) => { asked.push(card); return 'Send this one'; } };
    assert.equal(await b.run(ARGS, ctx), 'Sent from mailbox-a@example.com to stranger@example.net.');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].kind, 'mail_send');
    assert.equal(b.sent.length, 1);
    assert.equal(b.store.outboxList().length, 0);
    assert.deepEqual(tells(b), [], 'the agent got the answer in the tool result; no notice');
    const none = { ...ctx, ask: async () => 'NO_ANSWER' };
    assert.match(await b.run(ARGS, none), /^Not sent: the owner did not answer within 10 minutes\./);
    assert.equal(b.sent.length, 1);
  } finally { b.cleanup(); }
});

// ── the owner's list ─────────────────────────────────────────────────────────────────────────────────────────

const OWNER = { id: 'owner-id', isAdmin: true };
const ADMIN2 = { id: 'admin2-id', isAdmin: true };
const SAM = { id: 'sam-id', isAdmin: false };
function call(b, method, pathname, person, body, extra = {}) {
  return routes.handle({
    method, pathname, req: {}, isAdminSession: () => !!(person && person.isAdmin), personSession: typeof person === 'function' ? person : () => person,
    readBody: async () => (body === undefined ? '' : JSON.stringify(body)), service: b.svc, agents: () => [{ name: AGENT, display: 'Agent A' }],
    recheck: b.recheck(), ...extra,
  });
}

test('GET /api/agent-mail/outbox: a person sees what waits for them (an admin sees every one, marked mine or not); never the text; no signed-in person: 403', async () => {
  const b = makeBox();
  try {
    await hold(b);
    const mine = await call(b, 'GET', '/api/agent-mail/outbox', OWNER);
    assert.equal(mine.status, 200);
    assert.equal(mine.body.outbox.length, 1);
    assert.deepEqual(Object.keys(mine.body.outbox[0]).sort(), ['agent', 'cc', 'createdAt', 'display', 'expiresAt', 'id', 'mine', 'subject', 'to']);
    assert.equal(mine.body.outbox[0].mine, true);
    assert.equal(mine.body.outbox[0].display, 'Agent A');
    assert.deepEqual(mine.body.outbox[0].to, ['stranger@example.net']);
    assert.ok(!JSON.stringify(mine.body).includes('SECRET'), 'the body is never in the answer');
    const other = await call(b, 'GET', '/api/agent-mail/outbox', SAM);
    assert.deepEqual(other.body, { outbox: [] }, 'a member who is not the card\'s person sees nothing');
    const admin = await call(b, 'GET', '/api/agent-mail/outbox', ADMIN2);
    assert.equal(admin.body.outbox.length, 1, 'another admin sees it');
    assert.equal(admin.body.outbox[0].mine, false, 'but it is not theirs to answer');
    for (const none of [null, undefined]) {
      const r = await call(b, 'GET', '/api/agent-mail/outbox', none);
      assert.equal(r.status, 403);
      assert.ok(!JSON.stringify(r.body).includes('stranger@example.net'));
    }
    assert.equal((await call(b, 'POST', '/api/agent-mail/outbox', OWNER, {})).status, 405, 'the list is read-only');
  } finally { b.cleanup(); }
});

test('POST /api/agent-mail/outbox/<id>: only the card\'s person answers (an admin who is not that person, a member, no session: 403, nothing sent); a bad id or action is refused', async () => {
  const b = makeBox();
  try {
    const { entry } = await hold(b);
    const url = `/api/agent-mail/outbox/${entry.id}`;
    for (const who of [ADMIN2, SAM, null]) {
      const r = await call(b, 'POST', url, who, { action: 'send' });
      assert.equal(r.status, 403, JSON.stringify(who));
    }
    assert.equal(b.sent.length, 0);
    assert.equal(b.store.outboxList().length, 1, 'still waiting');
    assert.equal((await call(b, 'POST', url, OWNER, { action: 'maybe' })).status, 400);
    assert.equal((await call(b, 'POST', url, OWNER, {})).status, 400);
    assert.equal((await call(b, 'POST', '/api/agent-mail/outbox/not-an-id', OWNER, { action: 'send' })).status, 404);
    assert.equal((await call(b, 'POST', `/api/agent-mail/outbox/${'0'.repeat(16)}`, OWNER, { action: 'send' })).status, 404);
    assert.equal((await call(b, 'POST', url, OWNER, undefined, { readBody: async () => '{bad' })).status, 400);
    assert.equal(b.sent.length, 0);
    // the person is asked again after the body is read: a session that ended in between gets 403 and nothing is sent
    let n = 0;
    const lapsing = () => (++n <= 1 ? OWNER : null);
    assert.equal((await call(b, 'POST', url, lapsing, { action: 'send' })).status, 403);
    assert.equal(b.sent.length, 0);
    assert.equal(b.store.outboxList().length, 1);
  } finally { b.cleanup(); }
});

test('sending from the list: the same decision as the card\'s "Send this one", the open card is closed as answered, one message goes and the agent is told once; Cancel from the list likewise', async () => {
  const b = makeBox();
  try {
    const first = await hold(b);
    const r = await call(b, 'POST', `/api/agent-mail/outbox/${first.entry.id}`, OWNER, { action: 'send' });
    assert.deepEqual(r, { status: 200, body: { ok: true, state: 'sent' } });
    assert.equal(b.sent.length, 1);
    assert.equal(b.sent[0].text, BODY);
    assert.deepEqual(b.closed, ['Send this one'], 'the card was closed');
    await settle();   // the card's own resolution runs the decision again: it finds nothing
    assert.equal(b.sent.length, 1);
    assert.deepEqual(tells(b), [SENT]);
    assert.equal((await call(b, 'POST', `/api/agent-mail/outbox/${first.entry.id}`, OWNER, { action: 'send' })).status, 404, 'answered once');
    const second = await hold(b, { ...ARGS, subject: 'Second' });
    const c = await call(b, 'POST', `/api/agent-mail/outbox/${second.entry.id}`, OWNER, { action: 'cancel' });
    assert.deepEqual(c, { status: 200, body: { ok: true, state: 'cancelled' } });
    assert.deepEqual(b.closed, ['Send this one', 'Cancel']);
    await settle();
    assert.equal(b.sent.length, 1);
    assert.equal(tells(b).length, 2);
    assert.match(tells(b)[1], /^Not sent: "Second" to stranger@example\.net \(Owner did not allow it\)\.$/);
    // a send that fails its re-check says why in the answer, and the agent is told
    const third = await hold(b, { ...ARGS, subject: 'Third' });
    b.store.setMode(AGENT, 'draft');
    const f = await call(b, 'POST', `/api/agent-mail/outbox/${third.entry.id}`, OWNER, { action: 'send' });
    assert.deepEqual(f, { status: 200, body: { ok: true, state: 'refused', reason: 'the mailbox was switched to Draft only' } });
    assert.equal(b.sent.length, 1);
  } finally { b.cleanup(); }
});

test('answering on the card makes the list entry go; the list then no longer offers it', async () => {
  const b = makeBox();
  try {
    const { card } = await hold(b);
    assert.equal((await call(b, 'GET', '/api/agent-mail/outbox', OWNER)).body.outbox.length, 1);
    card.answer('Send this one');
    await until(() => b.sent.length === 1);
    assert.deepEqual((await call(b, 'GET', '/api/agent-mail/outbox', OWNER)).body, { outbox: [] });
  } finally { b.cleanup(); }
});

test('an agent named "outbox" keeps its own pages (its disconnect is not an answer to a waiting send)', async () => {
  const b = makeBox();
  try {
    const r = await call(b, 'POST', '/api/agent-mail/outbox/disconnect', OWNER, {}, { agents: () => [{ name: 'outbox', display: 'Outbox' }] });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
  } finally { b.cleanup(); }
});

// ── telling the agent: the watcher's own delivery path ───────────────────────────────────────────────────────

test('the notice reaches the agent through the watcher\'s delivery: a new turn when idle, an interjection when busy, and it WAITS during a voice call (retried on the next tick)', async () => {
  const b = makeBox();
  try {
    const turns = []; const jabs = [];
    let onCall = true; let busy = false;
    const w = createWatcher({
      service: b.svc, now: () => b.clock.t, log: () => {},
      startTurn: async (agent, text, opts) => { turns.push({ agent, text, opts }); },
      interject: async (agent, text) => { jabs.push({ agent, text }); return { success: true }; },
      isBusy: () => busy, onVoiceCall: () => onCall,
    });
    b.store.tellAdd(AGENT, SENT);
    await w.drainTell();
    assert.equal(turns.length, 0, 'a voice call: no turn is started');
    assert.deepEqual(tells(b), [SENT], 'the notice stays queued');
    onCall = false;
    await w.drainTell();
    assert.equal(turns.length, 1);
    assert.equal(turns[0].agent, AGENT);
    assert.ok(turns[0].text.includes(SENT) && turns[0].text.startsWith('[Email send result'));
    assert.deepEqual(tells(b), [], 'delivered, so removed');
    // busy: an interjection, no new turn
    busy = true;
    b.store.tellAdd(AGENT, NOT_SENT('Owner did not allow it'));
    await w.drainTell();
    assert.equal(jabs.length, 1);
    assert.ok(jabs[0].text.includes('Owner did not allow it'));
    assert.equal(turns.length, 1);
    assert.deepEqual(tells(b), []);
    // a failure to start a turn keeps the notice for the next tick, and a notice for one agent never holds back another's
    busy = false;
    const flaky = createWatcher({ service: b.svc, now: () => b.clock.t, log: () => {}, startTurn: async (agent) => { if (agent === AGENT) { const e = new Error('x'); e.status = 500; throw e; } turns.push({ agent }); }, interject: async () => ({ success: false }), isBusy: () => false });
    b.store.tellAdd(AGENT, 'one');
    b.store.tellAdd('agent-b', 'two');
    b.store.tellAdd(AGENT, 'three');
    await flaky.drainTell();
    assert.deepEqual(tells(b), ['one', 'three'], 'agent-a\'s notices wait, in order; agent-b\'s was delivered');
  } finally { b.cleanup(); }
});

test('a notice that could not be delivered for three days is dropped', async () => {
  const b = makeBox();
  try {
    b.store.tellAdd(AGENT, 'old');
    b.clock.t += 3 * DAY + 1000;
    assert.deepEqual(b.store.tellPending(), []);
  } finally { b.cleanup(); }
});

test('the data file keeps the queue and the held sends across a restart (a new store on the same file), and the text is still sealed', async () => {
  const b = makeBox();
  try {
    const { entry } = await hold(b);
    b.store.tellAdd(AGENT, SENT);
    const again = createStore({ file: b.file, keyFile: b.keyFile, now: () => b.clock.t, zoneFor: () => 'UTC', identityOf: (a) => b.who[a] || null });
    assert.equal(again.outboxList().length, 1);
    assert.equal(again.outboxList()[0].id, entry.id);
    assert.deepEqual(again.tellPending().map((t) => t.text), [SENT]);
    assert.equal(again.identityNow(AGENT), entry.identity);
    assert.equal(again.genOf(AGENT), entry.gen);
    // the new store can open it: a decision after a restart sends the stored text
    const out = await outbox.decide({ store: again, gmail: b.svc.gmail }, entry.id, 'send', b.recheck());
    assert.equal(out.state, 'sent');
    assert.equal(b.sent[0].text, BODY);
  } finally { b.cleanup(); }
});

// ── review fixes of piece 3 ──────────────────────────────────────────────────────────────────────────────────

const UNKNOWN = 'Delivery unknown: "Quarterly numbers" to stranger@example.net may or may not have gone out; check the Sent folder in Gmail before sending again.';
const noAsk = () => ({ deferred: false, forUser: 'owner-id', forName: 'Owner', adminOnly: true, waitWords: '10 minutes', ask: async () => { throw new Error('a card was not expected'); } });

test('3. the daily limit is reserved before Gmail is asked: two answers at 49 of 50 sends: one goes, the other is refused for the daily limit; the places are given back or turned into the log', async () => {
  const b = makeBox();
  try {
    for (let i = 0; i < 49; i++) b.store.logSend(AGENT, { to: ['x@example.net'], subject: 's', id: `n-${i}` });
    const one = await hold(b, { ...ARGS, subject: 'One' });
    const two = await hold(b, { ...ARGS, subject: 'Two' });
    const [r1, r2] = await Promise.all([outbox.decide(b.svc, one.entry.id, 'send', b.recheck()), outbox.decide(b.svc, two.entry.id, 'send', b.recheck())]);
    assert.deepEqual([r1.state, r2.state].sort(), ['refused', 'sent']);
    assert.equal((r1.state === 'refused' ? r1 : r2).reason, 'the daily limit of 50 messages was reached');
    assert.equal(b.sent.length, 1, 'only one reached Gmail');
    assert.equal(b.calls, 1);
    assert.equal(b.store.sentToday(AGENT), 50);
    assert.equal(b.store.reservedCount(AGENT), 0, 'the place became the log line');
  } finally { b.cleanup(); }
});

test('3. a reservation: counted with the sends of the day, given back when the send fails, dropped after 10 minutes, one synchronous step; a direct send takes one too', async () => {
  const b = makeBox();
  try {
    b.store.setCap(AGENT, 2);
    const r1 = b.store.reserveSend(AGENT);
    const r2 = b.store.reserveSend(AGENT);
    assert.ok(r1.ok && r2.ok && r1.id !== r2.id);
    const r3 = b.store.reserveSend(AGENT);
    assert.deepEqual({ ok: r3.ok, cap: r3.cap, resetStamp: r3.resetStamp }, { ok: false, cap: 2, resetStamp: '2026-12-06 00:00 UTC' });
    assert.equal(b.store.releaseSend(AGENT, r1.id), true);
    const r4 = b.store.reserveSend(AGENT);
    assert.ok(r4.ok, 'the freed place can be taken');
    assert.equal(b.store.reserveSend(AGENT).ok, false);
    b.clock.t += 10 * 60 * 1000 + 1000;   // nobody finished them: dropped
    assert.equal(b.store.reservedCount(AGENT), 0);
    assert.ok(b.store.reserveSend(AGENT).ok);
    // the reservations are in the data file with a time each, never any text
    assert.equal(JSON.parse(fs.readFileSync(b.file, 'utf8')).mailboxes[AGENT].reserved.length, 1);
    // a direct send (an approved address): a place is taken before Gmail, and Gmail's refusal gives it back
    const c = makeBox();
    try {
      c.fail.v = true;
      assert.equal(await c.run({ to: ['sender@example.org'], subject: 'Hello', text: 'Hi' }), '[MAIL ERROR] Gmail answered with an error (403).');
      assert.equal(c.store.reservedCount(AGENT), 0, 'given back');
      assert.equal(c.store.sentToday(AGENT), 0);
      c.fail.v = false;
      assert.match(await c.run({ to: ['sender@example.org'], subject: 'Hello', text: 'Hi' }), /^Sent from /);
      assert.equal(c.store.sentToday(AGENT), 1);
      assert.equal(c.store.reservedCount(AGENT), 0);
    } finally { c.cleanup(); }
  } finally { b.cleanup(); }
});

test('1. the mailbox signed in again (or the agent replaced) while the inline card was open: the answer sends nothing', async () => {
  for (const [name, change] of [['signed in again', (b) => b.signIn()], ['replaced', (b) => { b.who[AGENT] = 'box:someone-else'; }]]) {
    const b = makeBox();
    try {
      const out = await b.run(ARGS, { ...noAsk(), ask: async () => { change(b); return 'Send this one'; } });
      assert.match(out, /^Not sent: the mailbox changed while you were asked\. Nothing was sent\.$/, name);
      assert.equal(b.sent.length, 0, name);
      assert.equal(b.calls, 0, name);
      assert.equal(b.store.sentToday(AGENT), 0);
    } finally { b.cleanup(); }
  }
});

test('2. the recipients are frozen when the message is written: an always-CC address added later is never in the sent message; the card shows everyone', async () => {
  const b = makeBox();
  try {
    b.store.setCc(AGENT, ['boss@example.org']);
    const { entry, card } = await hold(b);
    assert.deepEqual([entry.to, entry.cc, entry.alwaysCc, entry.named], [['stranger@example.net'], [], ['boss@example.org'], ['stranger@example.net']]);
    assert.equal(card.args.question, 'Agent A wants to send "Quarterly numbers" to stranger@example.net, boss@example.org. Not on the approved list: stranger@example.net. Allow this one message?');
    b.store.setCc(AGENT, ['boss@example.org', 'late@example.org']);   // the owner adds a copy address while the card waits
    card.answer('Send this one');
    await until(() => b.sent.length === 1);
    assert.deepEqual(b.sent[0].alwaysCc, ['boss@example.org'], 'the frozen list is what is sent');
    assert.deepEqual(b.sent[0].cc, []);
    await until(() => b.store.tellPending().length === 1);
    assert.deepEqual(tells(b), ['Sent "Quarterly numbers" to stranger@example.net, boss@example.org after Owner allowed it.']);
  } finally { b.cleanup(); }
  // an address taken off the always-CC list later is still sent: the frozen list is what the owner's OK was for
  const c = makeBox();
  try {
    c.store.setCc(AGENT, ['boss@example.org']);
    const { card } = await hold(c);
    c.store.setCc(AGENT, []);
    card.answer('Send this one');
    await until(() => c.sent.length === 1);
    assert.deepEqual(c.sent[0].alwaysCc, ['boss@example.org']);
  } finally { c.cleanup(); }
});

test('2. right before the Gmail request (after the token is in hand) an address that was approved and is no longer, and was not named on the card, stops the send', async () => {
  // a direct send to an approved address; the approval is revoked while the token is being refreshed
  const b = makeBox({ approved: ['sender@example.org', 'other@example.org'] });
  try {
    b.beforeRequest = async () => { b.store.setApproved(AGENT, ['other@example.org']); };
    const out = await b.run({ to: ['sender@example.org'], subject: 'Hello', text: 'Hi' });
    assert.equal(out, 'Not sent: sender@example.org is no longer approved. Nothing was sent.');
    assert.equal(b.sent.length, 0);
    assert.equal(b.store.sentToday(AGENT), 0);
    assert.equal(b.store.reservedCount(AGENT), 0);
  } finally { b.cleanup(); }
  // a deferred send: the address the card named stays covered by the card's OK; an approved cc that was revoked is not
  const c = makeBox({ approved: ['sender@example.org', 'other@example.org'] });
  try {
    const { entry, card } = await hold(c, { ...ARGS, cc: ['sender@example.org'] });
    assert.deepEqual(entry.named, ['stranger@example.net']);
    c.beforeRequest = async () => { c.store.setApproved(AGENT, ['other@example.org']); };
    card.answer('Send this one');
    await until(() => c.store.tellPending().length === 1);
    assert.equal(c.sent.length, 0);
    assert.deepEqual(tells(c), ['Not sent: "Quarterly numbers" to stranger@example.net, sender@example.org (sender@example.org is no longer approved).']);
  } finally { c.cleanup(); }
  const d = makeBox({ approved: ['sender@example.org', 'other@example.org'] });
  try {
    const { card } = await hold(d, { ...ARGS, cc: ['sender@example.org'] });
    d.beforeRequest = async () => { d.store.setApproved(AGENT, ['sender@example.org', 'third@example.org']); };   // another approved list; the card's address is not approved but named
    card.answer('Send this one');
    await until(() => d.sent.length === 1);
    assert.deepEqual(d.sent[0].to, ['stranger@example.net']);
  } finally { d.cleanup(); }
});

test('4. a send is "sending" while Gmail is asked: kept (sealed) and hidden from the list; a second answer is "gone" and sends nothing; a Cancel finds nothing to cancel', async () => {
  const b = makeBox();
  try {
    let release; b.gate = new Promise((r) => { release = r; });
    const { entry } = await hold(b);
    const first = outbox.decide(b.svc, entry.id, 'send', b.recheck());
    assert.equal(b.store.outboxPeek(entry.id).state, 'sending');
    assert.equal(JSON.parse(fs.readFileSync(b.file, 'utf8')).outbox[entry.id].state, 'sending', 'saved before Gmail is asked');
    assert.ok(JSON.parse(fs.readFileSync(b.file, 'utf8')).outbox[entry.id].textEnc, 'the sealed text is kept');
    assert.deepEqual(b.store.outboxList(), [], 'not in the Waiting list');
    assert.deepEqual(await outbox.decide(b.svc, entry.id, 'send', b.recheck()), { state: 'gone' });
    assert.deepEqual(await outbox.decide(b.svc, entry.id, 'cancel', b.recheck()), { state: 'gone' });
    assert.equal((await call(b, 'GET', '/api/agent-mail/outbox', OWNER)).body.outbox.length, 0);
    assert.equal(outbox.sweep(b.svc), 0, 'the 24 hour sweep never touches a send in progress');
    release();
    assert.equal((await first).state, 'sent');
    assert.equal(b.sent.length, 1);
    assert.equal(b.store.outboxPeek(entry.id), null, 'removed once Gmail answered');
    assert.deepEqual(tells(b), [SENT]);
  } finally { b.cleanup(); }
});

test('4. no answer from Gmail (a network error, any thrown error): "Delivery unknown" to the agent AND the owner, the entry is removed, nothing is sent again', async () => {
  for (const kind of ['network', 'plain']) {
    const b = makeBox();
    try {
      const { entry, card } = await hold(b);
      b.fail.v = true; b.fail.kind = kind;
      card.answer('Send this one');
      await until(() => b.store.tellPending().length === 1);
      assert.deepEqual(tells(b), [UNKNOWN], kind);
      assert.deepEqual(b.owned, [{ to: 'owner-id', text: UNKNOWN }], `${kind}: the owner is told too, only that person`);
      assert.equal(b.store.outboxPeek(entry.id), null);
      assert.equal(b.store.outboxList().length, 0);
      await settle();
      assert.equal(b.calls, 1, `${kind}: never retried`);
      assert.equal(b.sent.length, 0);
      assert.ok(!JSON.stringify([tells(b), b.owned]).includes('SECRET'), 'never the text');
    } finally { b.cleanup(); }
  }
  // the owner's list gets the same answer; and a direct send tells the agent in its answer and the owner
  const c = makeBox();
  try {
    c.fail.v = true; c.fail.kind = 'network';
    const { entry } = await hold(c);
    const r = await call(c, 'POST', `/api/agent-mail/outbox/${entry.id}`, OWNER, { action: 'send' });
    assert.deepEqual(r, { status: 200, body: { ok: true, state: 'unknown' } });
    assert.deepEqual(tells(c), [UNKNOWN]);
    const direct = await c.run({ to: ['sender@example.org'], subject: 'Hello', text: 'Hi' });
    assert.equal(direct, 'Delivery unknown: "Hello" to sender@example.org may or may not have gone out; check the Sent folder in Gmail before sending again.');
    assert.equal(c.owned.length, 2);
    assert.equal(c.calls, 2, 'one try each, no retry');
  } finally { c.cleanup(); }
});

test('4. Gmail answers 503 (or any 5xx, or no status) after the request: "Delivery unknown", the owner told once, nothing re-sent, the entry gone, the slot stays held', async () => {
  for (const status of [503, 500, null]) {
    const b = makeBox();
    try {
      const { entry, card } = await hold(b);
      b.fail.v = true; b.fail.kind = 'gmail'; b.fail.status = status;
      card.answer('Send this one');
      await until(() => b.store.tellPending().length === 1);
      assert.deepEqual(tells(b), [UNKNOWN], `${status}`);
      assert.deepEqual(b.owned, [{ to: 'owner-id', text: UNKNOWN }], `${status}: the owner is told once`);
      assert.equal(b.store.outboxPeek(entry.id), null);
      assert.equal(b.store.outboxList().length, 0);
      assert.equal(b.store.reservedCount(AGENT), 1, `${status}: the slot stays held`);
      await settle();
      assert.equal(b.calls, 1, `${status}: never retried`);
      assert.equal(b.sent.length, 0);
      assert.equal(b.owned.length, 1);
    } finally { b.cleanup(); }
  }
});

test('4. Gmail answers 429 (a 4xx): refused "Gmail did not accept it", the slot is given back, the agent is told "Not sent", nothing is sent', async () => {
  for (const status of [429, 403]) {
    const b = makeBox();
    try {
      const { entry, card } = await hold(b);
      b.fail.v = true; b.fail.kind = 'gmail'; b.fail.status = status;
      card.answer('Send this one');
      await until(() => b.store.tellPending().length === 1);
      assert.deepEqual(tells(b), [NOT_SENT('Gmail did not accept it')], `${status}`);
      assert.equal(b.store.outboxPeek(entry.id), null);
      assert.equal(b.store.reservedCount(AGENT), 0, `${status}: the slot is given back`);
      assert.equal(b.sent.length, 0);
    } finally { b.cleanup(); }
  }
  // the list's answer says 'refused'
  const c = makeBox();
  try {
    const { entry } = await hold(c);
    c.fail.v = true; c.fail.kind = 'gmail'; c.fail.status = 429;
    const r = await call(c, 'POST', `/api/agent-mail/outbox/${entry.id}`, OWNER, { action: 'send' });
    assert.equal(r.body.state, 'refused');
    assert.equal(c.store.reservedCount(AGENT), 0);
  } finally { c.cleanup(); }
});

test('4. a restart while a send was "sending": the first tick tells the agent and the owner "delivery unknown", removes the entry and sends nothing', async () => {
  const b = makeBox();
  try {
    const { entry } = await hold(b);
    assert.ok(b.store.outboxBeginSend(entry.id), 'the hub stopped right after the entry was claimed');
    const again = createStore({ file: b.file, keyFile: b.keyFile, now: () => b.clock.t, zoneFor: () => 'UTC', identityOf: (a) => b.who[a] || null });
    assert.equal(again.outboxSendingIds().length, 1);
    const notified = []; const turns = [];
    const w = createWatcher({ service: { store: again, gmail: b.svc.gmail }, now: () => b.clock.t, log: () => {}, startTurn: async (agent, text) => { turns.push({ agent, text }); }, interject: async () => ({ success: true }), isBusy: () => false, notifySendOwner: (e, text) => notified.push({ to: e.forUser, text }) });
    await w.tick();
    assert.equal(again.outboxSendingIds().length, 0);
    assert.equal(again.outboxPeek(entry.id), null);
    assert.equal(b.sent.length, 0);
    assert.equal(b.calls, 0, 'Gmail was not asked again');
    assert.deepEqual(notified, [{ to: 'owner-id', text: UNKNOWN }]);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].agent, AGENT);
    assert.ok(turns[0].text.includes(UNKNOWN));
    await w.tick();
    assert.equal(turns.length, 1, 'told once');
  } finally { b.cleanup(); }
});

test('5. the person who answers must still be the agent\'s card person: another owner, or none, at the answer: not sent (card, list and inline)', async () => {
  const b = makeBox();
  try {
    const { entry, card } = await hold(b);
    b.person = { id: 'someone-else' };   // the agent was given to another person while the card waited
    card.answer('Send this one');
    await until(() => b.store.tellPending().length === 1);
    assert.deepEqual(tells(b), [NOT_SENT('the agent\'s owner changed')]);
    assert.equal(b.sent.length, 0);
    assert.equal(b.store.outboxPeek(entry.id), null);
  } finally { b.cleanup(); }
  const c = makeBox();
  try {
    const { entry } = await hold(c);
    c.person = null;   // the owner was disabled
    const r = await call(c, 'POST', `/api/agent-mail/outbox/${entry.id}`, OWNER, { action: 'send' });
    assert.deepEqual(r, { status: 200, body: { ok: true, state: 'refused', reason: 'the agent\'s owner changed' } });
    assert.equal(c.sent.length, 0);
  } finally { c.cleanup(); }
  const d = makeBox();
  try {
    const out = await d.run(ARGS, { ...noAsk(), cardPerson: () => d.person.id, ask: async () => { d.person = { id: 'someone-else' }; return 'Send this one'; } });
    assert.equal(out, 'Not sent: the agent\'s owner changed. Nothing was sent.');
    assert.equal(d.sent.length, 0);
  } finally { d.cleanup(); }
});
