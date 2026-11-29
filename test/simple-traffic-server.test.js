'use strict';
// Agent-to-agent traffic stays out of the owner's main view, and an interjection line says who sent it.
// 1. A hand-off note reaches the target's running hand-off turn as an interjection line. filterMainView used to close the hidden
//    hub turn at that line (an interjection is never a hub prompt), so the note and every reply piece after it showed in the
//    main view. Now an agent's interjection inside a hub turn belongs to that turn; a person's interjection still shows.
// 2. The history line (`interjection: { id, transport, priority?, source, from? }`) and the live turn item
//    (`{ kind: 'interjection', ..., source, from? }`) carry source 'person' | 'agent' and, for an agent, the agent's name.
// 3. The war room's interjection (/api/tiger-team/inject) is a person's only when a person sent it (not an agent's token or
//    the hub service), as /api/chat/interject decides.
// 4. The turn that answers a person's messages held during a restart (origin.answersPerson, the hub's own mark) shows its
//    reply in the main view; its prompt stays hidden. A request body cannot set the mark.
// 5. An archive interjection row is an interjection entry, so an old hand-off note stays inside its hidden turn.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { filterMainView, historyPage, entryOfRow } = require('../lib/chat-history');
const { chatViewAnswersPerson } = require('../lib/ui-chat-view');

const T0 = Date.parse('2026-11-29T12:00:00.000Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const HO = 'ho-1a2b3c4d';
const handOffPrompt = (s) => ({ ts: at(s), role: 'user', content: '[Hand-off from agent "maestro" — started by the hub, NOT a message typed by the owner]\nDo the thing', origin: { kind: 'hand_off', from: 'maestro', handOff: HO, label: 'Hand-off from maestro: Big Job' }, turn_id: 'turn-ho-1' });
const noteText = `[OPERATOR INTERJECTION]: [Note from agent "maestro" on hand-off ${HO} "Big Job" — not a message from the owner]\nalso check the logs\nCarry on with the hand-off; keep STATUS.md current.`;
const noteLine = (s, ij = { id: 'ij-n1', transport: 'sdk-live', source: 'agent', from: 'maestro' }) => ({ ts: at(s), role: 'user', content: noteText, interjection: ij });

test('filterMainView: a hand-off note inside a hidden hand-off turn is hidden with the turn, and so are the reply pieces after it', () => {
  const h = [
    { ts: at(0), role: 'user', content: 'hello' },
    { ts: at(1), role: 'assistant', content: 'hi' },
    handOffPrompt(10),
    { ts: at(11), role: 'assistant', content: 'Working on it. ' },
    noteLine(12),
    { ts: at(13), role: 'assistant', content: 'Checked the logs. ' },
    { ts: at(14), role: 'assistant', content: 'Done.' },
    { ts: at(20), role: 'user', content: 'next question' },
  ];
  assert.deepStrictEqual(filterMainView(h), [true, true, false, false, false, false, false, true]);
  // an old line without a source: the hand-off note's own words say an agent sent it
  const old = h.map((e, i) => (i === 4 ? noteLine(12, { id: 'ij-n1', transport: 'sdk-live' }) : e));
  assert.deepStrictEqual(filterMainView(old), [true, true, false, false, false, false, false, true]);
  // the turn marked for the owner is shown whole, note included
  const owned = h.map((e, i) => (i === 6 ? { ...e, for_owner: true } : e));
  assert.deepStrictEqual(filterMainView(owned), [true, true, true, true, true, true, true, true]);
  // the chat log starts inside the hidden turn (leadHidden): the note stays in it too
  assert.deepStrictEqual(filterMainView(h.slice(3, 7), { leadHidden: true }), [false, false, false, false]);
});

test('filterMainView: an interjection inside a person\'s own turn still shows; a person\'s interjection in a hub turn ends it as before', () => {
  const own = [
    { ts: at(0), role: 'user', content: 'do the report' },
    { ts: at(1), role: 'assistant', content: 'Part one. ' },
    { ts: at(2), role: 'user', content: '[OPERATOR INTERJECTION]: hurry', interjection: { id: 'ij-p', transport: 'sdk-live', source: 'person' } },
    { ts: at(3), role: 'assistant', content: 'Part two.' },
  ];
  assert.deepStrictEqual(filterMainView(own), [true, true, true, true]);
  // an agent's interjection with no hub turn open is shown too (nothing to fold it into)
  const lone = own.map((e, i) => (i === 2 ? noteLine(2) : e));
  assert.deepStrictEqual(filterMainView(lone), [true, true, true, true]);
  // a person's words in a hub turn (the war room, say): shown, and the hidden turn ends there as before
  const hub = [
    handOffPrompt(0),
    { ts: at(1), role: 'assistant', content: 'Working. ' },
    { ts: at(2), role: 'user', content: '[OPERATOR INTERJECTION]: [Interjection from the war room, addressed to Lead]: stop', interjection: { id: 'ij-w', transport: 'sdk-live', source: 'person' } },
    { ts: at(3), role: 'assistant', content: 'Stopping.' },
  ];
  assert.deepStrictEqual(filterMainView(hub), [false, false, true, true]);
});

test('historyPage (withRuns): the hidden hand-off turn with its note is ONE run line counting one turn', () => {
  const log = [
    { ts: at(0), role: 'user', content: 'hello' },
    { ts: at(1), role: 'assistant', content: 'hi' },
    handOffPrompt(10),
    { ts: at(11), role: 'assistant', content: 'Working on it. ' },
    noteLine(12),
    { ts: at(13), role: 'assistant', content: 'Checked the logs. ' },
    { ts: at(14), role: 'assistant', content: 'Done.' },
    { ts: at(20), role: 'user', content: 'next question' },
  ];
  const { history } = historyPage({ logEntries: log, archive: {}, view: 'main' });
  assert.deepStrictEqual(history.map(e => e.role === 'hidden_run' ? 'run' : e.content), ['hello', 'hi', 'run', 'next question']);
  const run = history[2];
  assert.strictEqual(run.turns, 1);
  assert.deepStrictEqual(run.kinds, [{ kind: 'hand_off', from: 'maestro', n: 1, titles: ['Big Job'], handOffs: [HO], keys: [HO] }]);   // the task's own title and id ride along (Simple names the task and opens Tasks at it); keys (new): the distinct task keys, here the hand-off id
  assert.strictEqual(run.ts, at(10));
  assert.strictEqual(run.last_ts, at(14));
  assert.strictEqual(run.turn, 'turn-ho-1');
});

const RESTART_ORIGIN = { kind: 'task', from: 'hub', label: 'messages held during a restart', answersPerson: true };
const RESTART_PROMPT = 'Messages for you arrived while your Maestro restarted for an update. They are above; answer them now.';

test('filterMainView: the turn answering a person\'s held messages shows its reply and their interjection, not the prompt or an agent\'s note', () => {
  const h = [
    { ts: at(0), role: 'user', content: 'hello' },
    { ts: at(1), role: 'assistant', content: 'hi' },
    { ts: at(10), role: 'user', content: RESTART_PROMPT, origin: RESTART_ORIGIN, turn_id: 'turn-rh-1' },
    { ts: at(11), role: 'assistant', content: 'About your question: ' },
    { ts: at(12), role: 'user', content: '[OPERATOR INTERJECTION]: and the other one', interjection: { id: 'ij-p1', transport: 'sdk-live', source: 'person' } },
    noteLine(13),
    { ts: at(14), role: 'assistant', content: 'Both done.' },
    { ts: at(20), role: 'user', content: 'thanks' },
  ];
  assert.deepStrictEqual(filterMainView(h), [true, true, false, true, true, false, true, true]);
  // the same turn without the mark (a memory tidying's delivery, any hub task) stays hidden whole, as before
  const plain = h.map((e, i) => (i === 2 ? { ...e, origin: { kind: 'task', from: 'hub', label: 'messages held during a restart' } } : e));
  // (prompt and first reply hidden; the person's interjection ends the unmarked hidden turn, as before, so what follows it shows)
  assert.deepStrictEqual(filterMainView(plain), [true, true, false, false, true, true, true, true]);
  // a normal hub task turn is hidden whole
  const task = [
    { ts: at(0), role: 'user', content: 'Do the nightly check', origin: { kind: 'task', from: 'hub', label: 'Follow-up list' } },
    { ts: at(1), role: 'assistant', content: 'Checked.' },
    { ts: at(2), role: 'user', content: 'next' },
  ];
  assert.deepStrictEqual(filterMainView(task), [false, false, true]);
  // an origin whose mark is anything but true is not trusted
  assert.deepStrictEqual(filterMainView(task.map((e, i) => (i === 0 ? { ...e, origin: { ...e.origin, answersPerson: 'true' } } : e))), [false, false, true]);
  // historyPage: the prompt is left out, the replies are not, and no run line stands for the prompt alone beside them
  const { history } = historyPage({ logEntries: h, archive: {}, view: 'main' });
  assert.ok(!history.some(e => e.content === RESTART_PROMPT), 'the hub\'s prompt is hidden');
  for (const c of ['About your question: ', '[OPERATOR INTERJECTION]: and the other one', 'Both done.']) assert.ok(history.some(e => e.content === c), c);
  assert.ok(!history.some(e => e.content === noteText), 'the agent\'s note is hidden');
});

test('chatViewAnswersPerson: true only for origin.answersPerson === true', () => {
  assert.strictEqual(chatViewAnswersPerson(RESTART_ORIGIN), true);
  for (const o of [null, undefined, {}, { kind: 'task' }, { kind: 'task', answersPerson: 'true' }, { kind: 'task', answersPerson: 1 }, 'x']) assert.strictEqual(chatViewAnswersPerson(o), false);
});

test('historyPage: an archive interjection row is an interjection entry, so an old hand-off note stays in its hidden turn', () => {
  const noteBare = `[Note from agent "maestro" on hand-off ${HO} "Big Job" — not a message from the owner]\nalso check the logs`;
  // rows newest first, as rowsBefore returns them; the chat log starts after them
  const rows = [
    { id: 7, ts: at(20), kind: 'user', text: 'next question', origin: 'user', turn_id: null, meta: null },
    { id: 6, ts: at(14), kind: 'assistant', text: 'Done.', origin: 'hand_off', turn_id: 'turn-ho-a', meta: null },
    { id: 5, ts: at(12), kind: 'user', text: noteBare, origin: 'interjection', turn_id: 'turn-ho-a', meta: null },
    { id: 4, ts: at(11), kind: 'assistant', text: 'Working on it. ', origin: 'hand_off', turn_id: 'turn-ho-a', meta: null },
    { id: 3, ts: at(10), kind: 'user', text: '[Hand-off from agent "maestro" — started by the hub, NOT a message typed by the owner]\nDo the thing', origin: 'hand_off', turn_id: 'turn-ho-a', meta: null },
    { id: 2, ts: at(1), kind: 'assistant', text: 'hi', origin: 'user', turn_id: null, meta: null },
    { id: 1, ts: at(0), kind: 'user', text: 'hello', origin: 'user', turn_id: null, meta: null },
  ];
  const archive = { rowsBefore: ({ beforeId, limit }) => rows.filter(r => beforeId == null || r.id < beforeId).slice(0, limit || 100), forOwnerTurns: () => new Set(), lastMarkTs: () => null };
  const log = [{ ts: at(30), role: 'user', content: 'latest' }];
  let { history, next } = historyPage({ logEntries: log, archive, view: 'main', limit: 40 });
  const all = [...history];
  for (let n = 0; next && n < 5; n++) { const p = historyPage({ logEntries: log, archive, view: 'main', before: next, limit: 40 }); all.unshift(...p.history); next = p.next; }
  const words = all.map(e => e.role === 'hidden_run' ? 'run' : e.content);
  assert.ok(!words.includes(noteBare), 'the note is hidden with its turn');
  assert.ok(!words.includes('Done.'), 'the reply after the note stays in the hidden turn');
  assert.deepStrictEqual(words.filter(w => w !== 'run'), ['hello', 'hi', 'next question', 'latest']);
  // a person's interjection row (no source) still shows and ends the hidden turn as before
  const personRows = rows.map(r => (r.id === 5 ? { ...r, text: 'hurry up' } : r));
  const pa = { ...archive, rowsBefore: ({ beforeId, limit }) => personRows.filter(r => beforeId == null || r.id < beforeId).slice(0, limit || 100) };
  let p2 = historyPage({ logEntries: log, archive: pa, view: 'main', limit: 40 });
  const all2 = [...p2.history];
  for (let n = 0; p2.next && n < 5; n++) { p2 = historyPage({ logEntries: log, archive: pa, view: 'main', before: p2.next, limit: 40 }); all2.unshift(...p2.history); }
  const w2 = all2.map(e => e.role === 'hidden_run' ? 'run' : e.content);
  assert.ok(w2.includes('hurry up') && w2.includes('Done.'), JSON.stringify(w2));
});

test('server.js: the war room\'s interjection takes its sender from the request, as /api/chat/interject does', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const route = src.slice(src.indexOf("pathname === '/api/tiger-team/inject'"), src.indexOf("pathname === '/api/tiger-team/inject'") + 6000);
  assert.ok(!/ttInterject\([^;]*\{ source: 'person' \}/.test(route), 'no fixed source person');
  assert.match(route, /const ttSender = \{ person: !req\.hubToken && !req\.hubService \};/);
  assert.match(route, /ttInterject\(\{ agent, message: [^;]*\}, ttSender\)/);
});

// ── who sent it: the real sdk-chat in a throwaway install ──
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('simple-traffic-iso-');
const L = (p) => require(path.join(ISO.lib, p));
L('model-discovery').runDiscovery = async () => ({});
const AG = { person: 'zz_st_person', note: 'zz_st_note', token: 'zz_st_token', held: 'zz_st_held', body: 'zz_st_body', war: 'zz_st_war',
  typed: 'zz_st_typed', api: 'zz_st_api', hubt: 'zz_st_hubt', cons: 'zz_st_cons', forge: 'zz_st_forge', sched: 'zz_st_sched', sched2: 'zz_st_sched2', sched3: 'zz_st_sched3', sched4: 'zz_st_sched4', mail: 'zz_st_mail', tt: 'zz_st_tt' };
const convDir = path.join(ISO.data, 'conversations');
fs.mkdirSync(convDir, { recursive: true });
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(Object.values(AG).map(name => ({ name, model: 'claude-sdk/claude-sonnet-5-5', displayName: name }))));
const sdkChat = L('sdk-chat');
const hubEvents = L('hub-events');
const T = sdkChat.__turn;
after(() => { for (const a of Object.values(AG)) { T.activeResponses.delete(a); T.turnRegistry.delete(a); } });

const ijLines = (agent) => {
  let raw = '';
  try { raw = fs.readFileSync(path.join(convDir, `${agent}.jsonl`), 'utf8'); } catch { return []; }
  return raw.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.interjection);
};
const running = (agent, origin = { kind: 'user' }) => {
  T.activeResponses.set(agent, {});
  const res = { write: () => true };
  const tap = hubEvents.events.tapTurn(res, { agent, origin, message: 'go' });
  return tap;
};
const liveItem = (agent, id) => hubEvents.events.turnFor(agent).activity.find(a => a.kind === 'interjection' && a.ijId === id);

test('handleInterjection from a person: history line and live item say source "person" (no from)', () => {
  const tap = running(AG.person);
  const out = [];
  const off = hubEvents.events.onPublish(ev => out.push(ev));
  const r = sdkChat.handleInterjection({ agent: AG.person, message: 'hurry' }, { person: true, userId: null, admin: true, service: false, accounts: false });
  assert.ok(r.success, JSON.stringify(r));
  const line = ijLines(AG.person).find(e => e.interjection.id === r.id);
  assert.ok(line, 'the history line is written');
  assert.strictEqual(line.content, '[OPERATOR INTERJECTION]: hurry');
  assert.deepStrictEqual(line.interjection, { id: r.id, transport: r.transport, source: 'person' });
  const item = liveItem(AG.person, r.id);
  assert.ok(item);
  assert.strictEqual(item.source, 'person');
  assert.ok(!('from' in item));
  const pub = out.find(e => e.type === 'turn_activity' && e.item && e.item.ijId === r.id);
  assert.ok(pub && pub.item.source === 'person', 'the published live item carries it');
  if (typeof off === 'function') off();
  tap.finish(true);
});

test('a program\'s token (no person) is source "agent"; a hand-off note through the hand-off runner is "agent" from the caller', () => {
  const tap1 = running(AG.token);
  const r1 = sdkChat.handleInterjection({ agent: AG.token, message: 'from a script' }, { person: false, userId: 'token:t1', admin: false, service: false, accounts: true });
  assert.ok(r1.success, JSON.stringify(r1));
  assert.deepStrictEqual(ijLines(AG.token).find(e => e.interjection.id === r1.id).interjection, { id: r1.id, transport: r1.transport, source: 'agent' });
  assert.strictEqual(liveItem(AG.token, r1.id).source, 'agent');
  tap1.finish(true);

  // the hub's hand-off runner: interject reaches only the hand-off's own turn and says which agent sent the note
  const origin = { kind: 'hand_off', from: 'maestro', handOff: HO };
  const tap2 = running(AG.note, origin);
  T.turnRegistry.set(AG.note, { origin });
  const runner = sdkChat.getHandOffRunner();
  const text = `[Note from agent "maestro" on hand-off ${HO} "Big Job" — not a message from the owner]\nalso check the logs\nCarry on with the hand-off; keep STATUS.md current.`;
  assert.strictEqual(runner.interject(AG.note, text, HO, { source: 'agent', from: 'maestro' }), true);
  const line = ijLines(AG.note).pop();
  assert.strictEqual(line.content, `[OPERATOR INTERJECTION]: ${text}`);
  assert.deepStrictEqual(line.interjection, { id: line.interjection.id, transport: line.interjection.transport, source: 'agent', from: 'maestro' });
  const item = liveItem(AG.note, line.interjection.id);
  assert.deepStrictEqual([item.source, item.from], ['agent', 'maestro']);
  tap2.finish(true);
});

test('HandOffs.note hands the interjection the caller as its sender', async () => {
  const { HandOffs } = require('../lib/hand-offs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ho-'));
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ho-f-'));
  after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(files, { recursive: true, force: true }); });
  const calls = [];
  const h = new HandOffs({
    dataDir, log: () => {}, retryMs: 15000, pollMs: 1000000, now: () => T0,
    startTurn: async () => ({ done: new Promise(() => {}) }),
    deliver: async () => {}, isAgentActive: () => false, agentExists: async () => true, hasContinuation: () => false,
    interject: (...args) => { calls.push(args); return true; },
    stopTurn: () => {}, cancelContinuations: () => {}, filesFolderFor: (a) => path.join(files, a), holds: () => false,
  });
  const v = await h.create({ caller: 'sam', target: 'lead', topic: 'Big Job', brief: 'Do the thing' });
  await h.tick();
  h.note({ caller: 'sam', id: v.id, text: 'first' });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][0], 'lead');
  assert.strictEqual(calls[0][2], v.id);
  assert.deepStrictEqual(calls[0][3], { source: 'agent', from: 'sam' });
});

test('the war room\'s sender: a person at a page is "person"; an agent\'s token or the hub service is "agent"', () => {
  // what /api/tiger-team/inject passes: { person: !req.hubToken && !req.hubService }
  for (const [person, want] of [[true, 'person'], [false, 'agent']]) {
    const tap = running(AG.war);
    const r = sdkChat.handleInterjection({ agent: AG.war, message: `[Interjection from the war room, addressed to the whole team]: ${want}` }, { person });
    assert.ok(r.success, JSON.stringify(r));
    assert.strictEqual(ijLines(AG.war).find(e => e.interjection.id === r.id).interjection.source, want);
    assert.strictEqual(liveItem(AG.war, r.id).source, want);
    tap.finish(true);
    T.activeResponses.delete(AG.war);
  }
});

// ── the restart delivery's mark: set by the hub, never by a request ──
const sdkInterject = L('sdk-interject');
const Q = sdkChat.__compactionQueue;
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const until = async (fn, what, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await tick(10); } assert.fail(`timed out: ${what}`); };
const promptLines = (agent) => {
  let raw = '';
  try { raw = fs.readFileSync(path.join(convDir, `${agent}.jsonl`), 'utf8'); } catch { return []; }
  return raw.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.role === 'user' && e.origin);
};
const seen = [];
after(() => { try { T.setTestStreamer(null); } catch {} });

test('deliverHeldInterjections: a person\'s message held during a restart starts a turn marked answersPerson (live origin and saved prompt); a program\'s alone does not', async () => {
  T.setTestStreamer(async ({ agent, message }) => { const t = T.turnRegistry.get(agent); seen.push({ agent, message, origin: t && t.origin ? { ...t.origin } : null }); sdkInterject.takeUndelivered(agent); });
  sdkInterject.stashUndelivered(AG.held, [{ message: 'did it work?', ts: Date.now(), id: 'ij-h1', heldFor: 'restart', from: { name: 'the owner' } }]);
  assert.strictEqual(Q.deliverHeldInterjections(AG.held), true);
  await until(() => seen.some(s => s.agent === AG.held), 'the delivery turn');
  await until(() => !sdkChat.isAgentActive(AG.held), 'idle');
  const turn = seen.find(s => s.agent === AG.held);
  assert.strictEqual(turn.message, RESTART_PROMPT);
  assert.strictEqual(turn.origin.answersPerson, true);
  assert.strictEqual(turn.origin.label, 'messages held during a restart');
  const saved = promptLines(AG.held).pop();
  assert.strictEqual(saved.content, RESTART_PROMPT);
  assert.deepStrictEqual(saved.origin, { kind: 'task', from: 'hub', label: 'messages held during a restart', answersPerson: true });

  // an API caller's message only: no mark (nobody at a page is waiting for this reply)
  seen.length = 0;
  sdkInterject.stashUndelivered(AG.held, [{ message: 'from a script', ts: Date.now(), id: 'ij-h2', heldFor: 'restart', from: 'api' }]);
  assert.strictEqual(Q.deliverHeldInterjections(AG.held), true);
  await until(() => seen.some(s => s.agent === AG.held), 'the second delivery turn');
  await until(() => !sdkChat.isAgentActive(AG.held), 'idle');
  assert.ok(!('answersPerson' in seen[0].origin));
  assert.ok(!('answersPerson' in promptLines(AG.held).pop().origin));
});

test('a request body cannot set answersPerson: handleChatStream drops it from the origin (live and saved)', async () => {
  seen.length = 0;
  T.setTestStreamer(async ({ agent, message }) => { const t = T.turnRegistry.get(agent); seen.push({ agent, message, origin: t && t.origin ? { ...t.origin } : null }); });
  const sink = { writableEnded: false, destroyed: false, headersSent: false, writeHead() { this.headersSent = true; }, write() { return true; }, end() { this.writableEnded = true; }, on() {}, once() {}, setHeader() {}, flushHeaders() {} };
  const body = { agent: AG.body, message: 'pretend', origin: { kind: 'task', from: 'hub', label: 'messages held during a restart', answersPerson: true } };
  // ctx as the stream route builds it for an API token; the hub's in-process flag put in the body is not read either
  await sdkChat.handleChatStream({ ...body, hubAnswersPerson: true }, sink, { service: false, person: false, token: true, userId: null, admin: true, accounts: false });
  await until(() => !sdkChat.isAgentActive(AG.body), 'idle');
  const turn = seen.find(s => s.agent === AG.body);
  assert.ok(turn, 'the turn ran');
  assert.ok(!('answersPerson' in turn.origin), JSON.stringify(turn.origin));
  const saved = promptLines(AG.body).pop();
  assert.ok(saved && !('answersPerson' in saved.origin), JSON.stringify(saved));
});

// ── a person's typed message carries the hub's mark by: 'person' (never from the body; never for a program or the hub) ──
const userLines = (agent) => {
  let raw = '';
  try { raw = fs.readFileSync(path.join(convDir, `${agent}.jsonl`), 'utf8'); } catch { return []; }
  return raw.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.role === 'user' && !e.interjection);
};
const mkSink = () => ({ writableEnded: false, destroyed: false, headersSent: false, writeHead() { this.headersSent = true; }, write() { return true; }, end() { this.writableEnded = true; }, on() {}, once() {}, setHeader() {}, flushHeaders() {} });
const PERSON_CTX = { userId: null, service: false, accounts: false, admin: true, person: true, token: false, browser: true };
const TOKEN_CTX = { userId: null, service: false, accounts: false, admin: true, person: false, token: true, browser: false };
const runTurn = async (body, ctx) => {
  T.setTestStreamer(async ({ agent, message }) => { const t = T.turnRegistry.get(agent); seen.push({ agent, message, origin: t && t.origin ? { ...t.origin } : null }); sdkInterject.takeUndelivered(agent); });
  await sdkChat.handleChatStream(body, mkSink(), ctx);
  await until(() => !sdkChat.isAgentActive(body.agent), 'idle');
};
const archiveUserRows = (agent) => L('transcript').getTranscript().rowsBefore(agent, { kinds: ['user'], limit: 50 }) || [];

test('a person-typed turn\'s log line has by: "person" and no origin; historyPage returns it; its archive row keeps meta.by', async () => {
  await runTurn({ agent: AG.typed, message: 'my own words' }, PERSON_CTX);
  const line = userLines(AG.typed).find(e => e.content === 'my own words');
  assert.ok(line, 'the line is written');
  assert.strictEqual(line.by, 'person');
  assert.ok(!('origin' in line), JSON.stringify(line));
  // the history API's entry carries it (main and all)
  const log = sdkChat.loadConversationLog ? sdkChat.loadConversationLog(AG.typed, 0) : userLines(AG.typed);
  for (const view of ['main', 'all']) {
    const { history } = historyPage({ logEntries: log, archive: {}, view });
    const e = history.find(x => x.content === 'my own words');
    assert.ok(e && e.by === 'person', `${view}: ${JSON.stringify(e)}`);
  }
  const row = archiveUserRows(AG.typed).find(r => r.text === 'my own words');
  assert.ok(row, 'the archive row is written'); {   // the row says who typed it
    assert.strictEqual(row.origin, 'user');
    assert.strictEqual(row.meta.by, 'person');
    assert.strictEqual(entryOfRow(row).by, 'person');
  }
});

test('a token\'s, a hub caller\'s and a consultation\'s turn lines are by: "program" (or carry an origin); a body cannot set it', async () => {
  await runTurn({ agent: AG.api, message: 'from a program' }, TOKEN_CTX);
  await runTurn({ agent: AG.hubt, message: 'Do the nightly check', origin: { kind: 'task', from: 'hub', label: 'Follow-up list' } }, undefined);
  await runTurn({ agent: AG.hubt, message: 'in-process, no origin' }, undefined);
  await runTurn({ agent: AG.cons, message: 'a question from another agent', consulted_by: 'other' }, { service: true });
  await runTurn({ agent: AG.forge, message: 'forged', by: 'person', meta: { by: 'person' } }, TOKEN_CTX);
  for (const [agent, text] of [[AG.api, 'from a program'], [AG.hubt, 'Do the nightly check'], [AG.hubt, 'in-process, no origin'], [AG.cons, 'a question from another agent'], [AG.forge, 'forged']]) {
    const line = userLines(agent).find(e => e.content === text);
    assert.ok(line, `${agent}: the line is written`);
    // every user line carries an origin or a `by`: an origin-less program turn is by 'program' (never 'person'); a hub-origin turn keeps its origin and has no by
    if (line.origin && line.origin.kind) assert.ok(!('by' in line), `${agent}: ${JSON.stringify(line)}`);
    else assert.strictEqual(line.by, 'program', `${agent}: ${JSON.stringify(line)}`);
    const row = archiveUserRows(agent).find(r => r.text === text);
    assert.ok(row, `${agent}: the archive row`); assert.notStrictEqual(entryOfRow(row).by, 'person', `${agent}: archive ${JSON.stringify(row)}`);
    // the archive row is never ambiguous: it keeps the origin (a consultation's row has origin 'consultation') or meta.by 'program'
    const re = entryOfRow(row);
    assert.ok((re.origin && re.origin.kind) || re.by === 'program', `${agent}: archive row ${JSON.stringify(row)} -> ${JSON.stringify(re)}`);
  }
  // in Simple the origin-less token turn's '[Job finished] backup complete'-style text is hidden with its reply, and an unmarked legacy line of the same shape is not
  const tokenJob = { ...userLines(AG.api).find(e => e.content === 'from a program'), content: '[Job finished] Job "backup" complete' };
  const legacy = { ts: at(0), role: 'user', content: '[Job finished] Why did this job fail?' };
  const rep = (s) => ({ ts: at(s), role: 'assistant', content: 'reply' });
  assert.deepStrictEqual(filterMainView([tokenJob, rep(1)], { simple: true }), [false, false]);
  assert.deepStrictEqual(filterMainView([legacy, rep(1)], { simple: true }), [true, true]);
  // a person's ctx with a caller origin (a hub route's own origin) is not a typed message either
  await runTurn({ agent: AG.api, message: 'a comms relay', origin: { kind: 'comms', from: 'email' } }, PERSON_CTX);
  assert.ok(!('by' in userLines(AG.api).find(e => e.content === 'a comms relay')));
});

test('entryOfRow: an archive user row with origin "user" is by: "person" unless its meta says a program wrote it; answersPerson comes back', () => {
  const base = { id: 1, ts: at(0), kind: 'user', text: 'hello', turn_id: 't1' };
  assert.strictEqual(entryOfRow({ ...base, origin: 'user', meta: { by: 'person' } }).by, 'person');
  assert.strictEqual(entryOfRow({ ...base, origin: 'user', meta: {} }).by, 'person', 'a row from before the mark');
  assert.strictEqual(entryOfRow({ ...base, origin: 'user', meta: null }).by, 'person', 'a row from before the mark');
  assert.strictEqual(entryOfRow({ ...base, origin: 'user', meta: { by: 'program' } }).by, 'program', 'a program\'s row keeps its mark (never ambiguous)');
  assert.strictEqual(entryOfRow({ ...base, origin: null, meta: { by: 'program' } }).by, 'program', 'an origin-less program row too');
  assert.ok(!('by' in entryOfRow({ ...base, origin: 'task', meta: { by: 'person' } })), 'only a user-origin row');
  assert.ok(!('by' in entryOfRow({ ...base, kind: 'assistant', origin: 'user', meta: {} })), 'only a user row');
  assert.ok(!('by' in entryOfRow({ ...base, origin: 'interjection', meta: {} })));
  assert.ok(!('origin' in entryOfRow({ ...base, origin: 'user', meta: { by: 'person' } })), 'no origin: pages draw a notice for one');
  // answersPerson (F5): restored from the row's meta onto the origin, only for exactly true
  assert.deepStrictEqual(entryOfRow({ ...base, origin: 'task', meta: { answersPerson: true } }).origin, { kind: 'task', answersPerson: true });
  assert.deepStrictEqual(entryOfRow({ ...base, origin: 'task', meta: { answersPerson: 'true' } }).origin, { kind: 'task' });
});

test('F5: a delivery turn\'s archive rows keep answersPerson, so an archived delivery reply shows in the main view', () => {
  const rows = [
    { id: 4, ts: at(20), kind: 'user', text: 'thanks', origin: 'user', turn_id: 'u2', meta: { by: 'person' } },
    { id: 3, ts: at(11), kind: 'assistant', text: 'About your question.', origin: 'task', turn_id: 'rh', meta: null },
    { id: 2, ts: at(10), kind: 'user', text: RESTART_PROMPT, origin: 'task', turn_id: 'rh', meta: { answersPerson: true } },
    { id: 1, ts: at(0), kind: 'user', text: 'did it work?', origin: 'user', turn_id: 'u1', meta: null },
  ];
  const archive = { rowsBefore: ({ beforeId, limit }) => rows.filter(r => beforeId == null || r.id < beforeId).slice(0, limit || 100), forOwnerTurns: () => new Set(), lastMarkTs: () => null };
  let p = historyPage({ logEntries: [], archive, view: 'main', limit: 40 });
  const all = [...p.history];
  for (let n = 0; p.next && n < 5; n++) { p = historyPage({ logEntries: [], archive, view: 'main', before: p.next, limit: 40 }); all.unshift(...p.history); }
  const words = all.filter(e => e.role !== 'hidden_run').map(e => e.content);
  assert.deepStrictEqual(words, ['did it work?', 'About your question.', 'thanks']);
  assert.ok(all.filter(e => e.role === 'user' && e.role !== 'hidden_run').every(e => e.by === 'person'));
});

test('F1: filterMainView takes answersPerson from the newest prompt: a hub task prompt after an unanswered delivery keeps its reply hidden', () => {
  const h = [
    { ts: at(0), role: 'user', content: 'hello', by: 'person' },
    { ts: at(1), role: 'assistant', content: 'hi' },
    { ts: at(10), role: 'user', content: RESTART_PROMPT, origin: RESTART_ORIGIN, turn_id: 'turn-rh-2' },
    { ts: at(11), role: 'user', content: 'Do the nightly check', origin: { kind: 'task', from: 'hub', label: 'Follow-up list' }, turn_id: 'turn-t-2' },
    { ts: at(12), role: 'assistant', content: 'Nightly check done.' },
    { ts: at(20), role: 'user', content: 'next', by: 'person' },
  ];
  assert.deepStrictEqual(filterMainView(h), [true, true, false, false, false, true]);
  // the other order: the delivery prompt is the newest one, so its reply shows
  const h2 = [h[0], h[1], { ...h[3], ts: at(10) }, { ...h[2], ts: at(11) }, h[4], h[5]];
  assert.deepStrictEqual(filterMainView(h2), [true, true, false, false, true, true]);
});

test('F2: a hub turn that starts first after a restart and takes a person\'s restart-held message is marked answersPerson (live and saved); a program\'s held message does not mark it', async () => {
  seen.length = 0;
  sdkInterject.stashUndelivered(AG.sched, [{ message: 'are you there?', ts: Date.now(), id: 'ij-s1', heldFor: 'restart', from: { name: 'the owner' } }]);
  const origin = { kind: 'schedule', from: 'nightly', label: 'Nightly' };
  await runTurn({ agent: AG.sched, message: 'Run the nightly job', origin }, undefined);
  const turn = seen.find(s => s.agent === AG.sched);
  assert.ok(turn, 'the turn ran');
  assert.strictEqual(turn.origin.answersPerson, true);
  assert.ok(!('answersPerson' in origin), 'the caller\'s own origin object is not changed');
  const saved = promptLines(AG.sched).pop();
  assert.strictEqual(saved.origin.answersPerson, true);
  const row = archiveUserRows(AG.sched).find(r => r.text === 'Run the nightly job');
  assert.ok(row, 'the archive row is written'); { assert.strictEqual(row.meta.answersPerson, true); assert.strictEqual(entryOfRow(row).origin.answersPerson, true); }

  // only a program's message held: no mark; and nothing held: no mark
  seen.length = 0;
  sdkInterject.stashUndelivered(AG.sched2, [{ message: 'from a script', ts: Date.now(), id: 'ij-s2', heldFor: 'restart', from: 'api' }]);
  await runTurn({ agent: AG.sched2, message: 'Run the nightly job', origin: { kind: 'schedule', from: 'nightly' } }, undefined);
  await runTurn({ agent: AG.sched2, message: 'Run it again', origin: { kind: 'schedule', from: 'nightly' } }, undefined);
  for (const s of seen.filter(x => x.agent === AG.sched2)) assert.ok(!('answersPerson' in s.origin), JSON.stringify(s.origin));
  for (const l of promptLines(AG.sched2)) assert.ok(!('answersPerson' in l.origin), JSON.stringify(l));
});

// ── r3: a person's own line is never a hub turn; a consultation never answers the person ──
const JOB_LINE = '[Job finished] Job "x" printed this, pasted by the owner';
test('r3: filterMainView keeps a by:"person" user line that starts like a hub turn, and the reply after it; an unmarked origin-less one is still a hub turn', () => {
  const reply = { ts: at(1), role: 'assistant', content: 'Got it' };
  assert.deepStrictEqual(filterMainView([{ ts: at(0), role: 'user', content: JOB_LINE, by: 'person' }, reply]), [true, true]);
  const viaRow = entryOfRow({ id: 1, ts: at(0), kind: 'user', text: JOB_LINE, origin: 'user', turn_id: 't1', meta: { by: 'person' } });
  assert.strictEqual(viaRow.by, 'person');
  assert.deepStrictEqual(filterMainView([viaRow, reply]), [true, true], 'archive row with meta.by person');
  assert.deepStrictEqual(filterMainView([{ ts: at(0), role: 'user', content: JOB_LINE }, reply]), [false, false], 'no mark, no origin: unchanged');
  assert.deepStrictEqual(filterMainView([{ ts: at(0), role: 'user', content: JOB_LINE, origin: { kind: 'job', from: 'hub' } }, reply]), [false, false], 'a hub origin: unchanged');
});
test('r3: a consultation turn that starts first after a restart never gets answersPerson (consulted_by, or origin kind consultation)', async () => {
  seen.length = 0;
  sdkInterject.stashUndelivered(AG.sched3, [{ message: 'are you there?', ts: Date.now(), id: 'ij-c1', heldFor: 'restart', from: { name: 'the owner' } }]);
  await runTurn({ agent: AG.sched3, message: 'What do you think?', consulted_by: 'maestro', origin: { kind: 'consultation', from: 'maestro' } }, undefined);
  const t1 = seen.find(x => x.agent === AG.sched3);
  assert.ok(t1, 'the turn ran');
  assert.ok(!t1.origin || !('answersPerson' in t1.origin), JSON.stringify(t1.origin));
  for (const l of promptLines(AG.sched3)) assert.ok(!l.origin || !('answersPerson' in l.origin), JSON.stringify(l));
  seen.length = 0;
  sdkInterject.stashUndelivered(AG.sched4, [{ message: 'are you there?', ts: Date.now(), id: 'ij-c2', heldFor: 'restart', from: { name: 'the owner' } }]);
  await runTurn({ agent: AG.sched4, message: 'What do you think?', origin: { kind: 'consultation', from: 'maestro' } }, undefined);
  const t2 = seen.find(x => x.agent === AG.sched4);
  assert.ok(t2 && !('answersPerson' in t2.origin), JSON.stringify(t2 && t2.origin));
});

// ── Simple mode: a line of unknown source is the person's (reviewer's rule) ──
// In Simple a user row with no origin.kind, no `by` and no interjection stays visible verbatim and ends any hidden turn, even when its
// words begin like a hub-started turn's. Advanced keeps the exact-text-prefix fallback.
const OLD_LINE = { role: 'user', content: '[Job finished] Why did this job fail?' };
const OLD_REPLY = { role: 'assistant', content: 'The disk was full.' };

test('filterMainView simple: an old typed line that starts like a job notice, and its reply, stay visible; Advanced still hides them', () => {
  assert.deepStrictEqual(filterMainView([OLD_LINE, OLD_REPLY], { simple: true }), [true, true]);
  assert.deepStrictEqual(filterMainView([OLD_LINE, OLD_REPLY]), [false, false], 'Advanced: unchanged');
  assert.deepStrictEqual(filterMainView([OLD_LINE, OLD_REPLY], { simple: false }), [false, false]);
});

test('filterMainView simple: the same words with a verified job origin are still hidden; so is a by-less line with an origin kind', () => {
  const withOrigin = { ...OLD_LINE, origin: { kind: 'job_notice' } };
  assert.deepStrictEqual(filterMainView([withOrigin, OLD_REPLY], { simple: true }), [false, false]);
  assert.deepStrictEqual(filterMainView([withOrigin, OLD_REPLY]), [false, false]);
  // a line with by: 'program' (not ambiguous: `by` is set) keeps the text fallback in Simple too
  assert.deepStrictEqual(filterMainView([{ ...OLD_LINE, by: 'program' }, OLD_REPLY], { simple: true }), [false, false]);
});

test('filterMainView simple: an ambiguous line ends a preceding hidden hub turn; Advanced lets the hub turn swallow it', () => {
  const hub = { role: 'user', content: 'Do the job', origin: { kind: 'job_notice' } };
  const log = [hub, { role: 'assistant', content: 'working' }, OLD_LINE, OLD_REPLY];
  assert.deepStrictEqual(filterMainView(log, { simple: true }), [false, false, true, true]);
  assert.deepStrictEqual(filterMainView(log), [false, false, false, false]);
  // the same at the start of a list that begins inside a hidden turn
  assert.deepStrictEqual(filterMainView([{ role: 'assistant', content: 'tail' }, OLD_LINE, OLD_REPLY], { leadHidden: true, simple: true }), [false, true, true]);
});

test('filterMainView simple: an interjection with no origin or by is not ambiguous (agent notes stay in their hub turn)', () => {
  const hub = { role: 'user', content: 'Do the job', origin: { kind: 'hand_off', from: 'maestro' } };
  const note = { role: 'user', content: noteText, interjection: { id: 'ij', transport: 'sdk-live', source: 'agent', from: 'maestro' } };
  assert.deepStrictEqual(filterMainView([hub, note, { role: 'assistant', content: 'ok' }], { simple: true }), [false, false, false]);
});

test('historyPage simple: the log and the archive both keep an ambiguous line; the same call without simple folds it into a run line', () => {
  const log = [{ ts: at(1), role: 'user', content: OLD_LINE.content }, { ts: at(2), role: 'assistant', content: OLD_REPLY.content }];
  const none = { rowsBefore: () => [], forOwnerTurns: () => new Set(), lastMarkTs: () => null };
  const roles = (p) => p.history.map(x => x.role);
  assert.deepStrictEqual(roles(historyPage({ logEntries: log, archive: none, view: 'main', simple: true })), ['user', 'assistant']);
  assert.deepStrictEqual(roles(historyPage({ logEntries: log, archive: none, view: 'main' })), ['hidden_run'], 'Advanced: unchanged');
  // archive rows: origin 'user', no meta.by, hub-prefixed words
  const rows = [
    { id: 1, ts: at(-10), kind: 'user', text: OLD_LINE.content, origin: 'user', meta: {} },
    { id: 2, ts: at(-9), kind: 'assistant', text: OLD_REPLY.content, origin: 'user', meta: {} },
  ];
  const arch = { rowsBefore: (o) => (o.beforeId ? [] : rows.slice().reverse()), forOwnerTurns: () => new Set(), lastMarkTs: () => null };
  const sim = historyPage({ logEntries: [], archive: arch, view: 'main', simple: true });
  assert.deepStrictEqual(sim.history.map(x => x.content), [OLD_LINE.content, OLD_REPLY.content]);
  assert.deepStrictEqual(roles(historyPage({ logEntries: [], archive: arch, view: 'main' })), ['hidden_run'], 'Advanced: a text-prefix row with no mark is a hub turn');
  // a hub-origin archive row with the same words stays hidden in Simple
  const hubRows = rows.map((r, i) => (i === 0 ? { ...r, origin: 'job_notice' } : r));
  const arch2 = { ...arch, rowsBefore: (o) => (o.beforeId ? [] : hubRows.slice().reverse()) };
  assert.deepStrictEqual(roles(historyPage({ logEntries: [], archive: arch2, view: 'main', simple: true })), ['hidden_run']);
});

test('the history route reads simple=1 and passes it to historyPage and runPage (and only then)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const a = src.indexOf("if (/^\\/api\\/history\\/([^/]+)$/.test(pathname)");
  assert.ok(a > 0);
  const route = src.slice(a, src.indexOf("if (/^\\/api\\/session\\/([^/]+)$/.test(pathname) && req.method === 'DELETE')", a));
  assert.strictEqual((route.match(/simple: hq\.get\('simple'\) === '1'/g) || []).length, 2, 'runPage and historyPage');
  const hp = route.slice(route.indexOf('.historyPage({'));
  assert.match(hp, /simple: hq\.get\('simple'\) === '1'/);
  assert.doesNotMatch(route, /simple: true/);
});

test('chatViewHistoryUrl adds simple=1 only for simple: true', () => {
  const { chatViewHistoryUrl } = require('../lib/ui-chat-view');
  assert.strictEqual(chatViewHistoryUrl('forge', { view: 'main', simple: true }), '/api/history/forge?view=main&limit=40&simple=1');
  assert.strictEqual(chatViewHistoryUrl('forge', { view: 'main', before: 'log:x', simple: true }).endsWith('&simple=1'), true);
  assert.ok(!chatViewHistoryUrl('forge', { view: 'main' }).includes('simple'));
  assert.ok(!chatViewHistoryUrl('forge', { view: 'main', simple: false }).includes('simple'));
});

test('chatViewRunUrl adds simple=1 only for simple: true (lib, desktop and phone copies alike)', () => {
  const { chatViewRunUrl } = require('../lib/ui-chat-view');
  const run = { ts: 'T1', last_ts: 'T2', turn: 'turn-a' };
  assert.strictEqual(chatViewRunUrl('forge', run, { simple: true }), '/api/history/forge?view=run&from=T1&to=T2&turn=turn-a&simple=1');
  assert.strictEqual(chatViewRunUrl('forge', { ts: 'T1', rank: 2 }, { simple: true }), '/api/history/forge?view=run&from=T1&to=T1&rank=2&simple=1');
  assert.strictEqual(chatViewRunUrl('forge', run), '/api/history/forge?view=run&from=T1&to=T2&turn=turn-a');
  assert.ok(!chatViewRunUrl('forge', run, { simple: false }).includes('simple'));
  for (const f of ['app.js', 'mobile.js']) {
    const js = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(js, /chatViewRunUrl\((?:chat\.agent|agent), wrap\._run, \{ simple: typeof simpleOn === 'function' && simpleOn\(\) \}\)/, `${f}: the run fetch passes the Simple state`);
    assert.ok(js.includes("const simple = opts && opts.simple === true ? '&simple=1' : '';"), `${f}: the helper copy`);
  }
});

test('entryOfRow: an old user row (no meta.by) whose text starts with a hub prefix is not marked by: "person"; plain text and explicit marks are', () => {
  const base = { ts: at(0), kind: 'user', origin: 'user' };
  for (const text of ['[Job finished] Why did this job fail?', '[Consultation from agent "maestro"] hi', '[Scheduled task — started by the hub scheduler] run']) {
    assert.ok(!('by' in entryOfRow({ ...base, text, meta: {} })), text);
    assert.ok(!('by' in entryOfRow({ ...base, text, meta: null })), text);
    assert.strictEqual(entryOfRow({ ...base, text, meta: { by: 'person' } }).by, 'person', 'explicit mark stays');
    assert.strictEqual(entryOfRow({ ...base, text, meta: { by: 'program' } }).by, 'program');
  }
  assert.strictEqual(entryOfRow({ ...base, text: 'hello there', meta: {} }).by, 'person');
  assert.strictEqual(entryOfRow({ ...base, text: 'hello there', meta: null }).by, 'person');
});

// ── every user line the hub or a program writes carries an origin or a `by` ──
test('the queued consultation reply line is by: "program"; in Simple it is hidden (log and archive row), a person\'s line after it shows', async () => {
  L('consult-queue').getConsultQueue().notice(AG.mail, 'sam', 'The order shipped.');
  await runTurn({ agent: AG.mail, message: 'hello again' }, PERSON_CTX);
  const lines = userLines(AG.mail);
  const queued = lines.find(e => e.content.startsWith('[Queued consultation reply from agent "sam"'));
  assert.ok(queued, 'the reply line is written');
  assert.strictEqual(queued.by, 'program');
  assert.ok(!(queued.origin && queued.origin.kind), 'no origin');
  const typed = lines.find(e => e.content === 'hello again');
  assert.strictEqual(typed.by, 'person');
  const rep = (s) => ({ ts: at(s), role: 'assistant', content: 'reply' });
  assert.deepStrictEqual(filterMainView([queued, rep(1), { ...typed, ts: at(2) }, rep(3)], { simple: true }), [false, false, true, true]);
  // an archive row of such a line (origin null, meta.by program)
  const asRow = { ts: at(0), kind: 'user', text: queued.content, origin: null, meta: { by: 'program' } };
  assert.strictEqual(entryOfRow(asRow).by, 'program');
  assert.deepStrictEqual(filterMainView([entryOfRow(asRow), rep(1)], { simple: true }), [false, false]);
});

test('the tiger-team consultation line is by: "program" (source) and hidden in Simple, marked or not; its archive row too', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /\[Consultation from agent "\$\{coordinatorName \|\| 'unknown'\}"\]\\n\\n\$\{call\.prompt\}`, false, \{ tiger_team: true, by: 'program' \}\)/);
  const text = '[Consultation from agent "lead"]\n\nWhat is the plan?';
  const rep = (s) => ({ ts: at(s), role: 'assistant', content: 'The plan.', tiger_team: true });
  const ttLine = { ts: at(0), role: 'user', content: text, tiger_team: true, by: 'program' };
  assert.deepStrictEqual(filterMainView([ttLine, rep(1)], { simple: true }), [false, false]);
  // a line saved before the mark (tiger_team only, even with words that match no hub prefix) is not ambiguous either
  assert.deepStrictEqual(filterMainView([{ ts: at(0), role: 'user', content: 'What is the plan?', tiger_team: true }, rep(1)], { simple: true }), [false, false]);
  const row = { ts: at(0), kind: 'user', text, origin: null, meta: { tiger_team: true, by: 'program' } };
  assert.deepStrictEqual(filterMainView([entryOfRow(row), rep(1)], { simple: true }), [false, false]);
  // the wallet executor's note is a program's line too
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'wallet', 'executor.js'), 'utf8'), /appendConversationLog\(a, 'user', text, false, \{ by: 'program' \}\)/);
});

test('filterMainView: an origin-less by:"program" line no hub prefix matches is a hub turn in Simple; Advanced, unmarked and person lines unchanged', () => {
  const rep = (s) => ({ ts: at(s), role: 'assistant', content: 'Done.' });
  const line = (text, extra = {}) => ({ ts: at(0), role: 'user', content: text, ...extra });
  const wallet = '[EXECUTOR wallet — automated, not the owner] Payment sent';
  for (const text of ['Summarize the overnight batch', wallet]) {
    assert.deepStrictEqual(filterMainView([line(text, { by: 'program' }), rep(1)], { simple: true }), [false, false], text);
    // Advanced: the text-prefix fallback only, so these plain words stay shown
    assert.deepStrictEqual(filterMainView([line(text, { by: 'program' }), rep(1)], { simple: false }), [true, true], text);
    assert.deepStrictEqual(filterMainView([line(text), rep(1)], { simple: true }), [true, true], 'unmarked legacy line');
    assert.deepStrictEqual(filterMainView([line(text, { by: 'person' }), rep(1)], { simple: true }), [true, true], 'person line');
  }
  // a reply for the owner keeps the turn shown
  assert.deepStrictEqual(filterMainView([line('Summarize', { by: 'program' }), { ...rep(1), for_owner: true }], { simple: true }), [true, true]);
  // a later person's line ends the hidden turn
  assert.deepStrictEqual(filterMainView([line('Summarize', { by: 'program' }), rep(1), { ...line('thanks', { by: 'person' }), ts: at(2) }, rep(3)], { simple: true }), [false, false, true, true]);
  // the hub's source: a tiger-team line is never by:'person'
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8'), /const personLine = !\(origin && typeof origin === 'object' && origin\.kind\) && !consulted_by && !tiger_team && /);
});
