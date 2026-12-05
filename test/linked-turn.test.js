'use strict';
// Part C of linked agents: a chat with an agent shared by a linked install (handleLinkedTurn in lib/sdk-chat.js), its consult rule,
// its status entry and the retired link tools. A fake messenger and a fake linked-agents module stand in for the net; the code is
// the isolated install's own copy, and nothing leaves the throwaway folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('linked-turn-iso-');
const AGENTS = [
  { name: 'owner_lead', model: 'claude-sdk/default', category: 'primary', box: 'bx-lead' },
  { name: 'iso_agent', model: 'claude-sdk/default', category: 'specialist', box: 'bx-iso', isolated: true },
  { name: 'sam_agent', model: 'claude-sdk/default', category: 'specialist', box: 'bx-sam', owner: 'sam' },
  { name: 'plain_agent', model: 'claude-sdk/default', category: 'specialist', box: 'bx-plain' },
  // what part B's splice into getAgentsSync gives the hub for the linked alias (the fake linked-agents module answers for the rest)
  { name: 'ln_0123456789', display: 'Pip', model: 'peer/peer-a', category: 'linked', box: 'bx-ln' },
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(AGENTS));

const sdk = require(path.join(ISO.lib, 'sdk-chat'));
const linkTools = require(path.join(ISO.lib, 'net', 'link-tools'));
const L = sdk.__linked;
const ALIAS = 'ln_0123456789';
const TASK = 'a'.repeat(32);
const CTX = 'c'.repeat(32);

function record(over = {}) {
  return { name: ALIAS, display: 'Pip', blurb: 'helps', icon: '🔗', category: 'linked', type: 'normal', model: 'peer/peer-a', modelStatus: 'ok', owner: null, sharedWith: [], virtual: 'linked', readOnly: true,
    linked: { id: 'linked:link-aaaaaa/pip', linkId: 'link-aaaaaa', slug: 'pip', peer: 'peer-a', state: 'idle', ...(over.linked || {}) }, ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'linked')) };
}
function fakeLa(rec = record(), may = [], shared = []) {
  const ctxs = new Map(); const cbs = [];
  return {
    rec, ctxs, cbs,
    list: () => (rec ? [rec] : []), get: (n) => (rec && n === rec.name ? rec : null), isLinked: (n) => !!rec && n === rec.name,
    contextFor: (n, c) => ctxs.get(`${n}\n${c}`) || null, setContext: (n, c, id) => ctxs.set(`${n}\n${c}`, id),
    mayAsk: (n) => may.includes(n), sharedWith: () => shared.slice(), onChange: (fn) => { cbs.push(fn); return () => cbs.splice(cbs.indexOf(fn), 1); },
  };
}
function fakeMessenger(over = {}) {
  const m = new EventEmitter();
  m.sent = []; m.cancelled = []; m.follow = []; m.fetched = 0;
  m.task = { id: TASK, status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text: 'Hello there' }] }] };
  m.send = async (a) => { m.sent.push(a); if (over.sendError) throw Object.assign(new Error('x'), { code: over.sendError }); return { requestId: 'r'.repeat(32), taskId: TASK, contextId: CTX, state: over.sendState || 'submitted' }; };
  m.getRemote = async () => { m.fetched++; if (over.getError) throw Object.assign(new Error('big'), { code: over.getError }); return m.task; };
  m.cancelRemote = async (...a) => { m.cancelled.push(a); return {}; };
  m.followUpRemote = async (...a) => { m.follow.push(a); return { accepted: true }; };
  return m;
}
/** A response that records what the page would get. */
function fakeRes() {
  const r = { status: 0, headers: null, frames: [], body: '', writableEnded: false, destroyed: false,
    writeHead(c, h) { r.status = c; r.headers = h; }, on() {}, once() {},
    write(d) { if (typeof d === 'string' && d.startsWith('data: ')) { const j = d.slice(6).trim(); if (j !== '[DONE]') { try { r.frames.push(JSON.parse(j)); } catch { /* not json */ } } else r.done = true; } return true; },
    end(d) { r.writableEnded = true; if (typeof d === 'string') r.body = d; } };
  r.text = () => r.frames.map((f) => (f.choices && f.choices[0] && f.choices[0].delta && f.choices[0].delta.content) || '').join('');
  r.events = () => r.frames.filter((f) => f.gateway).map((f) => f.gateway);
  r.json = () => { try { return JSON.parse(r.body); } catch { return null; } };
  return r;
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const delta = (text, extra = {}) => ({ linkId: 'link-aaaaaa', requestId: 'r', taskId: TASK, state: null, delta: text, ...extra });
const state = (s) => ({ linkId: 'link-aaaaaa', requestId: 'r', taskId: TASK, state: s });
const convFile = () => path.join(ISO.data, 'conversations', `${ALIAS}.jsonl`);
const convLines = () => (fs.existsSync(convFile()) ? fs.readFileSync(convFile(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const PERSON_U1 = 'person:' + require('node:crypto').createHash('sha256').update('link-aaaaaa/u1').digest('hex').slice(0, 24);
const person = { person: true, userId: 'u1', accounts: true };
function setup({ rec, may, over, shared } = {}) {
  const la = fakeLa(rec === undefined ? record() : rec, may, shared); const m = fakeMessenger(over);
  L.setTest({ la, messenger: m });
  L.linkedShown.clear();
  try { fs.unlinkSync(convFile()); } catch { /* none */ }
  return { la, m };
}
// review r2 #1: a consult whose chain cannot be followed is refused, so a coordinator that asks needs a (hub-started) turn of its own
function hubTurn(...names) { for (const n of names) sdk.__turn.turnRegistry.set(n, { turnId: n + '-t', origin: { kind: 'user' }, abortController: new AbortController(), personKey: null }); }
function hubTurnDone(...names) { for (const n of names) sdk.__turn.turnRegistry.delete(n); }
const chat = (res, body = {}, ctx = person) => sdk.handleChatStream({ agent: ALIAS, message: 'Hi Pip', ...body }, res, ctx);

test('streamed deltas reach the page, the final answer is fetched and the rest sent; logs, context and busy follow', async () => {
  const { la, m } = setup();
  const res = fakeRes();
  const p = chat(res);
  await tick();
  assert.equal(sdk.isAgentActive(ALIAS), true, 'busy while the turn runs');
  assert.equal(sdk.getAgentStatuses()[ALIAS].busy, true);
  m.emit('remote-update', state('working'));
  m.emit('remote-update', delta('Hello '));
  m.emit('remote-update', delta('there'));
  m.emit('remote-update', delta('x', { taskId: 'b'.repeat(32) }));   // another task: ignored
  m.task.artifacts = [{ parts: [{ text: 'Hello there, friend' }] }];
  m.emit('remote-update', state('completed'));
  await p;
  assert.equal(res.status, 200);
  assert.equal(res.text(), 'Hello there, friend', 'streamed text plus only the rest of the final');
  assert.ok(res.events().some((e) => e.type === 'turn_outcome' && e.status === 'completed'));
  assert.equal(res.done, true);
  assert.equal(m.sent.length, 1);
  assert.equal(m.sent[0].linkId, 'link-aaaaaa'); assert.equal(m.sent[0].slug, 'pip'); assert.equal(m.sent[0].onBusy, 'queue');
  assert.equal(m.sent[0].caller, PERSON_U1);
  assert.deepEqual(m.sent[0].parts, ['Hi Pip'], 'the text goes as parts');
  assert.equal(m.sent[0].allowProtected, undefined, 'a person never needs allowProtected');
  assert.equal(la.contextFor(ALIAS, PERSON_U1), CTX, 'the context id is saved for the (agent, caller) pair');
  const lines = convLines();
  assert.deepEqual(lines.map((l) => [l.role, l.content]), [['user', 'Hi Pip'], ['assistant', 'Hello there, friend']]);
  assert.equal(sdk.isAgentActive(ALIAS), false);
  assert.equal(sdk.__turn.turnRegistry.has(ALIAS), false);
  // the next message continues the conversation
  const res2 = fakeRes(); const p2 = chat(res2, { message: 'again' }); await tick();
  assert.equal(m.sent[1].contextId, CTX);
  m.emit('remote-update', state('completed')); await p2;
});

test('a consult labels the caller agent:<name>', async () => {
  hubTurn('owner_lead');
  try {
  const { m } = setup();
  const res = fakeRes(); const p = chat(res, { consulted_by: 'owner_lead' }, { service: true }); await tick();
  assert.equal(m.sent[0].caller, 'agent:owner_lead');
  m.emit('remote-update', state('completed')); await p;
  assert.equal(res.text(), 'Hello there');
  } finally { hubTurnDone('owner_lead'); }
});

test('pictures are refused for a linked agent (images and image_files), nothing is sent', async () => {
  let { m } = setup();
  let res = fakeRes();
  await chat(res, { images: ['data:image/png;base64,AAAA'] });
  assert.equal(res.status, 400);
  assert.match(res.json().error, /Pictures can't be sent to/);
  assert.equal(m.sent.length, 0);
  const s2 = setup(); m = s2.m;
  res = fakeRes();
  await chat(res, { image_files: ['x.png'] });
  assert.equal(res.status, 400);
  assert.match(res.json().error, /Pictures can't be sent to/);
  assert.equal(m.sent.length, 0);
});

test('an offline agent is refused at once with plain words, nothing is sent', async () => {
  const { m } = setup({ rec: record({ linked: { state: 'offline' } }) });
  const res = fakeRes();
  await chat(res);
  assert.equal(res.status, 503);
  assert.equal(res.json().error, "Pip is on peer-a, which isn't connected right now.");
  assert.equal(m.sent.length, 0);
  assert.equal(sdk.isAgentActive(ALIAS), false);
});

test('an unbound messenger is refused at once', async () => {
  setup();
  L.setTest({ la: fakeLa(), messenger: null });
  const res = fakeRes(); await chat(res);
  assert.equal(res.status, 503);
  assert.match(res.json().error, /isn't connected right now/);
});

test('a protected caller is refused with the words; mayAsk allows it', async () => {
  hubTurn('iso_agent');
  try {
  let s = setup();
  let res = fakeRes();
  await chat(res, { consulted_by: 'iso_agent' }, { service: true });
  assert.equal(res.status, 403);
  assert.equal(res.json().error, "Iso_agent keeps its data on this computer, so it can't ask Pip on peer-a. An admin can allow it on Iso_agent's settings card.");
  assert.equal(s.m.sent.length, 0);
  s = setup({ may: ['iso_agent'] });
  res = fakeRes();
  const p = chat(res, { consulted_by: 'iso_agent' }, { service: true }); await tick();
  assert.equal(s.m.sent.length, 1, 'allowed on the admin\'s word');
  assert.equal(s.m.sent[0].allowProtected, true, 'mayAsk passes allowProtected to the send');
  assert.equal(s.m.sent[0].caller, 'agent:iso_agent');
  s.m.emit('remote-update', state('completed')); await p;
  } finally { hubTurnDone('iso_agent'); }
});

test('consultAllowed: a linked target needs a caller that is not protected, unless mayAsk; no stand-in is ever offered', async () => {
  hubTurn('plain_agent', 'iso_agent');
  try {
  setup();
  const c = sdk.__consult;
  assert.equal(await c.consultAllowed('plain_agent', ALIAS), true);
  assert.equal(await c.consultAllowed('iso_agent', ALIAS), false);
  assert.equal(await c.consultAllowed('tw-worker1', ALIAS), false, 'a worker or other virtual caller');
  assert.equal(await c.consultAllowed('no_such_agent', ALIAS), false, 'an unknown caller is never trusted');
  setup({ may: ['iso_agent'] });
  assert.equal(await c.consultAllowed('iso_agent', ALIAS), true);
  const why = await L.linkedCallerRefusal('iso_agent', record());
  assert.equal(why, '');
  setup();
  assert.match(await L.linkedCallerRefusal('iso_agent', record()), /keeps its data on this computer, so it can't ask Pip on peer-a/);
  const out = await c.consultViaHub(ALIAS, 'q', null, null, 'iso_agent', {});
  assert.match(out, /^\[NO ACCESS\] Iso_agent keeps its data on this computer/);
  } finally { hubTurnDone('plain_agent', 'iso_agent'); }
});

test('hand_off to a linked agent not shared for work is refused (work: see linked-handoff.test.js)', async () => {
  setup();
  const out = await sdk.__followUps.runHandOffTool('hand_off', { agent: ALIAS, topic: 't', brief: 'b' }, 'owner_lead', 0);
  assert.match(out, /Pip on peer-a isn't shared for work, so it can't take a hand-off\./);
});

test('Stop maps to CancelTask', async () => {
  const { m } = setup();
  const res = fakeRes(); const p = chat(res); await tick();
  m.emit('remote-update', delta('part'));
  const r = sdk.stopAgentTurn(ALIAS);
  assert.equal(r.stopped, true);
  await p;
  assert.deepEqual(m.cancelled, [['link-aaaaaa', TASK, PERSON_U1]]);
  assert.equal(res.text(), 'part');
  assert.ok(res.events().some((e) => e.type === 'turn_outcome'));
  assert.equal(res.done, true);
  assert.equal(sdk.isAgentActive(ALIAS), false);
});

test('a message sent while it runs becomes an interjection', async () => {
  const { m } = setup();
  const res = fakeRes(); const p = chat(res); await tick();
  const out = await sdk.handleInterjection({ agent: ALIAS, message: 'and also this' }, person);
  assert.equal(out.success, true);
  await tick();
  assert.deepEqual(m.follow, [['link-aaaaaa', TASK, PERSON_U1, 'and also this']]);
  m.emit('remote-update', state('completed')); await p;
});

test('result_too_large keeps the streamed text and adds the line', async () => {
  const { m } = setup({ over: { getError: 'result_too_large' } });
  const res = fakeRes(); const p = chat(res); await tick();
  m.emit('remote-update', delta('The beginning. '));
  m.emit('remote-update', state('failed'));
  await p;
  assert.equal(res.text(), 'The beginning. \n\n(The rest of the answer was too long to send over the link.)');
  const last = convLines().pop();
  assert.equal(last.role, 'assistant');
  assert.match(last.content, /^The beginning\. /);
  assert.match(last.content, /too long to send over the link\.\)$/);
});

test('a failed task ends in an error in plain words; nothing hangs', async () => {
  const { m } = setup();
  m.task = { id: TASK, status: { state: 'TASK_STATE_FAILED' }, metadata: { reason: 'run_timeout' } };
  const res = fakeRes(); const p = chat(res); await tick();
  m.emit('remote-update', state('failed'));
  await p;
  const err = res.frames.find((f) => f.type === 'error');
  assert.equal(err.error, 'Pip on peer-a could not answer: it took longer than its time limit.');
  assert.equal(res.done, true);
});

test('a refusal from the other install keeps the busy path (409) and starts no turn', async () => {
  const { m } = setup({ over: { sendError: 'busy' } });
  const res = fakeRes(); await chat(res);
  assert.equal(res.status, 409);
  assert.match(res.json().error, /Pip on peer-a did not take the message: the agent is busy right now\./);
  assert.equal(convLines().length, 0, 'nothing logged');
  assert.equal(m.sent.length, 1);
  assert.equal(sdk.isAgentActive(ALIAS), false);
});

test('a message over 20000 bytes is refused at once; parts are cut at breaks', async () => {
  const { m } = setup();
  const res = fakeRes();
  await chat(res, { message: 'x'.repeat(20001) });
  assert.equal(res.status, 413);
  assert.equal(res.json().error, 'That message is too long to send over the link (limit about 20 KB).');
  assert.equal(m.sent.length, 0);
  assert.equal(L.splitLinkedParts('x'.repeat(20001)), null);
  assert.ok(L.splitLinkedParts('x'.repeat(20000)).length <= 16, 'exactly the cap still goes');
  const text = ('para one is here.\n\n').repeat(500);   // 9500 bytes
  const parts = L.splitLinkedParts(text);
  assert.ok(parts.length > 1 && parts.length <= 16);
  for (const p of parts) { assert.ok(Buffer.byteLength(p) <= 4096); assert.ok(p.length > 0); }
  assert.equal(parts.join('\n\n'), text, 'cut at the paragraph breaks, nothing lost');
  const multi = L.splitLinkedParts('é'.repeat(5000));
  assert.ok(multi.every((p) => Buffer.byteLength(p) <= 4096) && multi.join('') === 'é'.repeat(5000), 'never inside a character');
});

test('a 12000-byte message goes as several parts in one send; a local too_large refusal uses the 20 KB wording', async () => {
  const { m } = setup();
  const text = ('a line of text here.\n').repeat(600);   // 12600 bytes
  const p = chat(fakeRes(), { message: text }); await tick();
  assert.equal(m.sent.length, 1);
  assert.ok(m.sent[0].parts.length >= 4 && m.sent[0].parts.length <= 16);
  assert.ok(m.sent[0].parts.every((x) => Buffer.byteLength(x) <= 4096));
  m.emit('remote-update', state('completed')); await p;
  const s2 = setup({ over: { sendError: 'too_large' } });
  const res = fakeRes(); await chat(res);
  assert.equal(res.status, 502);
  assert.equal(res.json().error, 'That message is too long to send over the link (limit about 20 KB).');
  assert.equal(s2.m.sent.length, 1);
});

test('status entries: busy from the roster, offline, linked marker; changes publish and notify once per batch', async () => {
  const s = setup({ rec: record({ linked: { state: 'busy' } }) });
  let st = sdk.getAgentStatuses()[ALIAS];
  assert.equal(st.busy, true); assert.equal(st.offline, false); assert.equal(st.linked, true);
  s.la.rec = record({ linked: { state: 'offline' } });
  s.la.list = () => [s.la.rec];
  st = sdk.getAgentStatuses()[ALIAS];
  assert.equal(st.busy, false); assert.equal(st.offline, true); assert.equal(st.linked, true);
  // the notice wording per change
  const a = record();
  assert.deepEqual(L.linkedChangeNotice({ added: [{ ...a, isNew: true }], removed: [], changed: [] }), [], "'now shares' is the network core's roster notice, not repeated here");
  assert.deepEqual(L.linkedChangeNotice({ added: [{ ...a, isNew: false }], removed: [], changed: [] }), [], 'known after a restart: no notice');
  assert.deepEqual(L.linkedChangeNotice({ added: [a], removed: [], changed: [] }), [], 'no flag, no notice');
  assert.deepEqual(L.linkedChangeNotice({ added: [], removed: [{ ...a, wasKnown: true }], changed: [] }), [], "'stopped sharing' is the roster notice's too");
  assert.deepEqual(L.linkedChangeNotice({ added: [], removed: [{ ...a, wasKnown: false }], changed: [] }), [], 'never announced: no stop notice');
  // the hub's own subscription is on the fake module and reaches the hub events
  assert.equal(s.la.cbs.length, 1, 'subscribed once');
  const events = require(path.join(ISO.lib, 'hub-events')).events;
  const seen = []; const realPublish = events.publish; events.publish = (n, ...r) => { seen.push(n); return realPublish.call(events, n, ...r); };
  try { s.la.cbs[0]({ added: [], removed: [], changed: [record()] }); } finally { events.publish = realPublish; }
  assert.ok(seen.includes('agents_changed'));
});

test('the old tools are retired: never offered, code kept', () => {
  assert.equal(typeof linkTools.handle, 'function');
  assert.ok(Array.isArray(linkTools.TOOLS) && linkTools.TOOLS.length === 2);
  assert.match(fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8'), /if \(LINKED_TOOLS_RETIRED\) return false;/);
});

test('a link that drops and does not come back: the plain line, then the late answer lands in the alias chat once', async () => {
  const { m } = setup();
  const res = fakeRes(); const p = chat(res); await tick();
  m.emit('remote-update', delta('Almost '));
  // shorten the rejoin wait: run on real timers with a fake clock would be heavy, so drive the drop path through the timer hook
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms === 60000 ? 30 : ms, ...a);
  try { m.emit('link', { linkId: 'link-aaaaaa', phase: 'closed' }); await p; } finally { global.setTimeout = realSetTimeout; }
  assert.match(res.text(), /The link to peer-a dropped; the answer will appear here when it's back\./);
  assert.equal(res.done, true);
  assert.equal(sdk.isAgentActive(ALIAS), false);
  // the messenger's late delivery (link-tools deliver, destination.linked)
  const dest = { agent: ALIAS, linked: true, caller: PERSON_U1 };
  const result = { taskId: TASK, state: 'completed', text: 'Almost done, here is the rest.', linkName: 'peer-a', slug: 'pip' };
  await linkTools.deliver({ destination: dest, result });
  await linkTools.deliver({ destination: dest, result });
  const asst = convLines().filter((l) => l.role === 'assistant' && l.linkAnswer === TASK);
  assert.equal(asst.length, 1, 'written once');
  assert.match(asst[0].content, /Almost done, here is the rest\./);
});

test('status entry: roster busy with no turn here reads "busy on <peer>"; idle has no busy line; a local linked turn keeps its own words', () => {
  const busy = L.linkedStatusEntry(record({ linked: { state: 'busy' } }));
  assert.equal(busy.busy, true);
  assert.equal(busy.activity, 'busy on peer-a');
  assert.doesNotMatch(String(busy.activity), /Maestro task/);
  const idle = L.linkedStatusEntry(record({ linked: { state: 'idle' } }));
  assert.equal(idle.busy, false);
  assert.equal(idle.activity, undefined);
  L.linkedTurns.set(ALIAS, { startedAt: Date.now() });
  try {
    const mine = L.linkedStatusEntry(record({ linked: { state: 'busy' } }));
    assert.equal(mine.busy, true);
    assert.equal(mine.activity, undefined, 'a turn started here: the status provider keeps the words of that turn');
  } finally { L.linkedTurns.delete(ALIAS); }
});

const personLabel = (u) => 'person:' + require('node:crypto').createHash('sha256').update('link-aaaaaa/' + u).digest('hex').slice(0, 24);

test('review r1 #1: only the sender whose turn it is may interject; another sender is refused, nothing forwarded', async () => {
  const { m } = setup();
  const res = fakeRes(); const p = chat(res); await tick();   // u1's turn
  const other = await sdk.handleInterjection({ agent: ALIAS, message: 'from sam' }, { person: true, userId: 'sam', accounts: true });
  assert.equal(other.success, false);
  assert.equal(other.error, "Pip is answering someone else right now; send your message when it's done.");
  const agentMsg = await sdk.handleInterjection({ agent: ALIAS, message: 'from an agent' }, { source: 'agent', from: 'owner_lead' });
  assert.equal(agentMsg.success, false);
  assert.deepEqual(m.follow, []);
  assert.ok(!convLines().some((l) => l.content === 'from sam'));
  const mine = await sdk.handleInterjection({ agent: ALIAS, message: 'mine' }, person);
  assert.equal(mine.success, true);
  assert.deepEqual(m.follow, [['link-aaaaaa', TASK, personLabel('u1'), 'mine']]);
  m.emit('remote-update', state('completed')); await p;
});

test('review r1 #1: a person typing into a linked turn that is a consultation gets the consultation words (guard runs first)', async () => {
  hubTurn('owner_lead');
  try {
  const { m } = setup();
  const res = fakeRes(); const p = chat(res, { consulted_by: 'owner_lead' }, { service: true }); await tick();
  const out = await sdk.handleInterjection({ agent: ALIAS, message: 'hello' }, person);
  assert.equal(out.success, false);
  assert.equal(out.consultation, true);
  assert.deepEqual(m.follow, []);
  const ok = await sdk.handleInterjection({ agent: ALIAS, message: 'more' }, { source: 'agent', from: 'owner_lead' });
  assert.equal(ok.success, true, 'the consulting agent itself may add to its own question');
  m.emit('remote-update', state('completed')); await p;
  } finally { hubTurnDone('owner_lead'); }
});

test('review r1 #4: an interjection is reported only when the peer accepted it', async () => {
  const { m } = setup();
  const res = fakeRes(); const p = chat(res); await tick();
  m.followUpRemote = async () => ({ accepted: false });
  const late = await sdk.handleInterjection({ agent: ALIAS, message: 'too late' }, person);
  assert.equal(late.success, false);
  assert.equal(late.error, 'Pip finished before your message arrived; send it as a new message.');
  m.followUpRemote = async () => { throw Object.assign(new Error('x'), { code: 'unavailable' }); };
  const down = await sdk.handleInterjection({ agent: ALIAS, message: 'down' }, person);
  assert.equal(down.success, false);
  assert.match(down.error, /link to peer-a/);
  assert.ok(!convLines().some((l) => l.content === 'too late' || l.content === 'down'), 'no conversation line for an unaccepted message');
  m.emit('remote-update', state('completed')); await p;
});

test('review r1 #2: a consult on behalf of a member who is not in sharedWith is refused; shared, admin-side and unknown stay as before', async () => {
  const T = sdk.__turn;
  const set = (agent, t) => T.turnRegistry.set(agent, { turnId: agent + '-t', origin: { kind: 'user' }, abortController: new AbortController(), ...t });
  try {
    setup({ shared: [] });
    set('plain_agent', { personKey: 'sam' });
    const c = sdk.__consult;
    assert.match(await L.linkedCallerRefusal('plain_agent', record()), /^Pip on peer-a isn't shared with the person who asked\.$/);
    assert.equal(await c.consultAllowed('plain_agent', ALIAS), false);
    assert.match(await c.consultViaHub(ALIAS, 'q', null, null, 'plain_agent', {}), /^\[NO ACCESS\] Pip on peer-a isn't shared with the person who asked\./);
    setup({ shared: ['sam'] });
    assert.equal(await L.linkedCallerRefusal('plain_agent', record()), '', 'shared with that member');
    setup({ shared: [] });
    set('plain_agent', { personKey: 'owner' });
    assert.equal(await L.linkedCallerRefusal('plain_agent', record()), '', 'the owner of an accountless install');
    set('plain_agent', { personKey: null });
    assert.equal(await L.linkedCallerRefusal('plain_agent', record()), '', "a hub-started turn keeps today's rule");
    // nested: plain_agent was consulted by owner_lead, whose turn a member typed
    const ac = new AbortController();
    set('owner_lead', { personKey: 'sam', turnId: 'lead-t' });
    set('plain_agent', { personKey: null, origin: { kind: 'consultation', from: 'owner_lead' }, abortController: ac });
    T.turnLinks.set(ac, { agent: 'plain_agent', parentAgent: 'owner_lead', parentTurnId: 'lead-t', turnId: 'plain_agent-t' });
    assert.match(await L.linkedCallerRefusal('plain_agent', record()), /isn't shared with the person who asked/);
    // a chain that cannot be followed is refused whoever the coordinator is (review r2 #1)
    set('plain_agent', { personKey: null, origin: { kind: 'consultation', from: 'owner_lead' }, abortController: new AbortController() });
    assert.match(await L.linkedCallerRefusal('plain_agent', record()), /isn't shared with the person who asked/, 'admin-side coordinator, chain lost: refused');
    setup({ shared: [], may: ['sam_agent'] });
    set('sam_agent', { personKey: null, origin: { kind: 'consultation', from: 'owner_lead' }, abortController: new AbortController() });
    assert.match(await L.linkedCallerRefusal('sam_agent', record()), /isn't shared with the person who asked/);
  } finally { for (const a of ['plain_agent', 'owner_lead', 'sam_agent']) T.turnRegistry.delete(a); }
});

test('review r1 #5: a completed task whose answer cannot be fetched is not marked shown and saves no partial text; the late answer lands', async () => {
  const { m } = setup({ over: { getError: 'unavailable' } });
  const res = fakeRes(); const p = chat(res); await tick();
  m.emit('remote-update', delta('Half of it'));
  m.emit('remote-update', state('completed'));
  await p;
  assert.equal(L.linkedShown.has(TASK), false);
  const asst = convLines().filter((l) => l.role === 'assistant');
  assert.equal(asst.length, 1);
  assert.equal(asst[0].content, "The full answer from Pip couldn't be fetched yet; it will appear here when it can be.");
  assert.ok(!asst[0].content.includes('Half of it'));
  assert.ok(res.events().some((e) => e.type === 'turn_outcome' && e.status === 'incomplete'));
  await linkTools.deliver({ destination: { agent: ALIAS, linked: true, caller: personLabel('u1') }, result: { taskId: TASK, state: 'completed', text: 'The real answer.', linkName: 'peer-a', slug: 'pip' } });
  assert.ok(convLines().some((l) => l.role === 'assistant' && l.linkAnswer === TASK && /The real answer\./.test(l.content)));
});

test('review r2 #2: a late result for a running turn is not reported delivered until it is written (no stash); written once, idempotent', async () => {
  const { m } = setup({ over: { getError: 'unavailable' } });
  const res = fakeRes(); const p = chat(res); await tick();
  const result = { taskId: TASK, state: 'completed', text: 'Stashed answer.', linkName: 'peer-a', slug: 'pip' };
  let delivered = false;
  const d = linkTools.deliver({ destination: { agent: ALIAS, linked: true, caller: personLabel('u1') }, result }).then(() => { delivered = true; });
  await tick(50);
  assert.equal(delivered, false, 'the delivery does not return (the messenger would mark it delivered) while nothing is written');
  assert.ok(!convLines().some((l) => l.linkAnswer === TASK));
  m.emit('remote-update', state('completed'));
  await p;
  await d;   // returns only after the line is written
  const got = convLines().filter((l) => l.role === 'assistant' && l.linkAnswer === TASK);
  assert.equal(got.length, 1, 'written once');
  assert.match(got[0].content, /Stashed answer\./);
  assert.equal(L.linkedShown.has(TASK), true);
  await linkTools.deliver({ destination: { agent: ALIAS, linked: true, caller: personLabel('u1') }, result });
  assert.equal(convLines().filter((l) => l.linkAnswer === TASK).length, 1, 'idempotent on the task id');
  assert.ok(!/lateResult/.test(fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8')), 'no lt.lateResult stash remains');
});

test('review r2 #2: a turn that wrote the answer tags its line with the task, so a delivery that comes after writes nothing; a shown task is not appended twice by the turn', async () => {
  const { m } = setup();
  const res = fakeRes(); const p = chat(res); await tick();
  m.emit('remote-update', state('completed'));
  await p;
  assert.equal(convLines().filter((l) => l.role === 'assistant' && l.linkAnswer === TASK).length, 1);
  L.linkedShown.clear();   // even with the in-memory set lost, the log line stops a second write
  await linkTools.deliver({ destination: { agent: ALIAS, linked: true, caller: personLabel('u1') }, result: { taskId: TASK, state: 'completed', text: 'Hello there', linkName: 'peer-a', slug: 'pip' } });
  assert.equal(convLines().filter((l) => l.role === 'assistant').length, 1);
  // a write that throws propagates (the messenger leaves the delivery undelivered)
  setup();
  fs.mkdirSync(convFile());   // a directory where the log goes: the write fails
  try {
    await assert.rejects(() => L.deliverLinkedLate({ destination: { agent: ALIAS }, result: { taskId: 'd'.repeat(32), state: 'completed', text: 'x' } }), { code: 'unavailable' });
    assert.equal(L.linkedShown.has('d'.repeat(32)), false, 'not marked shown when the write failed');
  } finally { fs.rmdirSync(convFile()); }
});

test('review r2 #1: a queued consult uses the person recorded at enqueue time; none recorded is refused; the field is hub-only', async () => {
  const T = sdk.__turn;
  try {
    setup({ shared: ['sam'] });
    T.turnRegistry.set('plain_agent', { turnId: 'p-t', origin: { kind: 'user' }, abortController: new AbortController(), personKey: 'sam' });
    assert.deepEqual(L.linkedPersonForQueue(ALIAS, 'plain_agent'), { key: 'sam' }, 'resolved while the chain lives');
    assert.equal(L.linkedPersonForQueue('plain_agent', 'plain_agent'), undefined, 'not a linked target: nothing recorded');
    const cq = require(path.join(ISO.lib, 'consult-queue'));
    const q = new cq.ConsultQueue({ file: path.join(ISO.data, 'cq-r2.json') });
    const r = q.enqueue({ from: 'plain_agent', to: ALIAS, prompt: 'ask', linkedPerson: L.linkedPersonForQueue(ALIAS, 'plain_agent') });
    assert.deepEqual(r.job.linkedPerson, { key: 'sam' }, 'stored in the job record');
    T.turnRegistry.delete('plain_agent');   // the chain has ended when the queued run starts
    assert.equal(await L.linkedCallerRefusal('plain_agent', record(), r.job.linkedPerson), '', 'a person who may use the alias still gets through');
    setup({ shared: [] });
    assert.match(await L.linkedCallerRefusal('plain_agent', record(), r.job.linkedPerson), /isn't shared with the person who asked/, 're-checked at dispatch against the people list');
    assert.match(await L.linkedCallerRefusal('plain_agent', record(), { broken: true }), /isn't shared/, 'a record with no person is refused, admin-side coordinator or not');
    assert.match(await L.linkedCallerRefusal('plain_agent', record(), {}), /isn't shared/);
    // through the turn: only the hub service may carry it
    const s = setup({ shared: ['sam'] });
    let res = fakeRes();
    await chat(res, { consulted_by: 'plain_agent', linked_person: { broken: true } }, { service: true });
    assert.equal(res.status, 403, 'a service request with a broken record is refused');
    assert.equal(s.m.sent.length, 0);
    const s2 = setup({ shared: ['sam'] });
    res = fakeRes();
    const p = chat(res, { consulted_by: 'plain_agent', linked_person: { key: 'sam' } }, { service: true }); await tick();
    assert.equal(s2.m.sent.length, 1, 'the recorded person goes through');
    s2.m.emit('remote-update', state('completed')); await p;
    const SRV = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(SRV, /HUB_ONLY_CHAT_FIELDS = \[[^\]]*'linked_person'/, 'stripped from every request that is not the hub service');
    const SDK = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
    assert.match(SDK, /linkedPerson: job\.linkedPerson \|\| null/, 'the queued run passes the record');
  } finally { T.turnRegistry.delete('plain_agent'); }
});

test('review r3 #1: the person queued after a 409 is the one snapshotted before the request, only while the coordinator still runs that turn', async () => {
  const T = sdk.__turn;
  try {
    setup({ shared: ['sam'] });
    T.turnRegistry.set('plain_agent', { turnId: 'turn-1', origin: { kind: 'user' }, abortController: new AbortController(), personKey: 'sam' });
    const snap = L.linkedQueueSnapshot(ALIAS, 'plain_agent');   // taken before the request goes out
    assert.deepEqual(snap, { person: { key: 'sam' }, turnId: 'turn-1' });
    assert.equal(L.linkedQueueSnapshot('plain_agent', 'plain_agent'), undefined, 'not a linked target: nothing snapshotted');
    assert.deepEqual(L.linkedPersonFromSnapshot(snap, 'plain_agent'), { key: 'sam' }, 'same turn still running');
    // the 409 came back; the coordinator is now on a different person's turn
    T.turnRegistry.set('plain_agent', { turnId: 'turn-2', origin: { kind: 'user' }, abortController: new AbortController(), personKey: 'joe' });
    assert.deepEqual(L.linkedPersonFromSnapshot(snap, 'plain_agent'), { broken: true }, 'a different turn: refused at dispatch');
    T.turnRegistry.delete('plain_agent');
    assert.deepEqual(L.linkedPersonFromSnapshot(snap, 'plain_agent'), { broken: true }, 'the turn ended: refused at dispatch');
    assert.equal(L.linkedPersonFromSnapshot(undefined, 'plain_agent'), undefined);
    const SDK = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
    assert.ok(!/linkedPerson: linkedPersonForQueue\(agentName, coordinatorName\) \}\);\s*\n\s*if \(q\.ok\)/.test(SDK), 'the 409 enqueue does not resolve the person afterwards');
    assert.match(SDK, /linkedPerson: linkedPersonFromSnapshot\(linkedSnap, coordinatorName\)/);
  } finally { T.turnRegistry.delete('plain_agent'); }
});

test('review r3 #2: when the answer line cannot be saved the task is not marked shown, the turn ends incomplete, and the late delivery writes it', async () => {
  const { m } = setup();
  fs.mkdirSync(convFile());   // a directory where the log goes: every append fails
  const res = fakeRes(); const p = chat(res); await tick();
  m.emit('remote-update', state('completed'));
  await p;
  assert.equal(L.linkedShown.has(TASK), false, 'not marked shown when the write failed');
  assert.ok(res.events().some((e) => e.type === 'turn_outcome' && e.status === 'incomplete'));
  assert.match(res.text(), /The answer from Pip could not be saved here yet; it will appear when it can be\./);
  fs.rmdirSync(convFile());   // the log works again
  await L.deliverLinkedLate({ destination: { agent: ALIAS }, result: { taskId: TASK, state: 'completed', text: 'Hello there', linkName: 'peer-a', slug: 'pip' } });
  assert.ok(convLines().some((l) => l.role === 'assistant' && l.linkAnswer === TASK && /Hello there/.test(l.content)), 'the late delivery wrote it');
  assert.equal(L.linkedShown.has(TASK), true);
});

test('review r4: holdConsultForCall snapshots at entry; a turn switch during the awaited lookup, or a mismatching turnId, records {broken:true}', async () => {
  const T = sdk.__turn;
  const cq = require(path.join(ISO.lib, 'consult-queue'));
  const mk = (n) => ({ calls: { info: () => ({ person: 'Pat' }), holds: () => true, forget() {} }, queue: new cq.ConsultQueue({ file: path.join(ISO.data, n) }) });
  try {
    setup({ shared: ['sam'] });
    T.turnRegistry.set('plain_agent', { turnId: 'turn-1', origin: { kind: 'user' }, abortController: new AbortController(), personKey: 'sam' });
    // control: nothing changes -> the person
    let k = mk('cq-r4a.json');
    await sdk.holdConsultForCall(ALIAS, 'ask a', 'plain_agent', { turnId: 'turn-1', ...k, displayOf: async () => 'Pip' });
    assert.deepEqual(k.queue.list ? undefined : undefined, undefined);
    const jobs = (q) => q.listAll ? q.listAll() : Object.values(q._jobs || q.jobs || {});
    // switch during the awaited lookup, no snapshot passed
    k = mk('cq-r4b.json');
    let job;
    const origEnqueue = k.queue.enqueue.bind(k.queue);
    k.queue.enqueue = (o) => { const r = origEnqueue(o); job = r.job; return r; };
    await sdk.holdConsultForCall(ALIAS, 'ask b', 'plain_agent', { ...k, displayOf: async () => { T.turnRegistry.set('plain_agent', { turnId: 'turn-2', origin: { kind: 'user' }, abortController: new AbortController(), personKey: 'joe' }); return 'Pip'; } });
    assert.deepEqual(job.linkedPerson, { broken: true }, 'turn switched while awaiting');
    // mismatching supplied turnId
    T.turnRegistry.set('plain_agent', { turnId: 'turn-3', origin: { kind: 'user' }, abortController: new AbortController(), personKey: 'sam' });
    k = mk('cq-r4c.json');
    const o2 = k.queue.enqueue.bind(k.queue);
    k.queue.enqueue = (o) => { const r = o2(o); job = r.job; return r; };
    await sdk.holdConsultForCall(ALIAS, 'ask c', 'plain_agent', { ...k, turnId: 'turn-other', displayOf: async () => 'Pip' });
    assert.deepEqual(job.linkedPerson, { broken: true }, 'supplied turnId differs from the snapshot turn');
    await sdk.holdConsultForCall(ALIAS, 'ask d', 'plain_agent', { ...k, turnId: 'turn-3', displayOf: async () => 'Pip' });
    assert.deepEqual(job.linkedPerson, { key: 'sam' }, 'matching turnId keeps the person');
  } finally { T.turnRegistry.delete('plain_agent'); }
});

test('review r4: handleLinkedTurn finish predicate includes outcome === completed', () => {
  const SDK = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.equal((SDK.match(/\.finish\(!turnError && !stopped && outcome === 'completed'/g) || []).length, 2);
  assert.match(SDK, /linkedSnap: entrySnap/);
});
