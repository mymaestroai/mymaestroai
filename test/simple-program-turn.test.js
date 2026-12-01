'use strict';
// A program's origin-less turn (API token / hub service) in Simple mode:
// 1. the live turn_start event and the turn snapshot (GET /api/agents/<name>/turn) carry the hub's own `by` ('person' | 'program'),
//    never read from a request body;
// 2. a hidden run of such turns (historyPage / runPage with simple) counts them as kind 'other', so the work leaves a trace.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { historyPage, runPage } = require('../lib/chat-history');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('simple-program-turn-iso-');
const L = (p) => require(path.join(ISO.lib, p));
L('model-discovery').runDiscovery = async () => ({});
const AG = { api: 'zz_pt_api', typed: 'zz_pt_typed', forge: 'zz_pt_forge', hubt: 'zz_pt_hubt', origin: 'zz_pt_origin' };
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(Object.values(AG).map(name => ({ name, model: 'claude-sdk/claude-sonnet-5-5', displayName: name }))));
const sdkChat = L('sdk-chat');
const hubEvents = L('hub-events');
const T = sdkChat.__turn;
after(() => { try { T.setTestStreamer(null); } catch {} for (const a of Object.values(AG)) { T.activeResponses.delete(a); T.turnRegistry.delete(a); } });

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const until = async (fn, what, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await tick(10); } assert.fail(`timed out: ${what}`); };
const mkSink = () => ({ writableEnded: false, destroyed: false, headersSent: false, writeHead() { this.headersSent = true; }, write() { return true; }, end() { this.writableEnded = true; }, on() {}, once() {}, setHeader() {}, flushHeaders() {} });
const PERSON_CTX = { userId: null, service: false, accounts: false, admin: true, person: true, token: false, browser: true };
const TOKEN_CTX = { userId: null, service: false, accounts: false, admin: true, person: false, token: true, browser: false };
const starts = [];
hubEvents.events.onPublish((ev) => { if (ev.type === 'turn_start') starts.push(ev); });
const runTurn = async (body, ctx) => {
  T.setTestStreamer(async () => {});
  await sdkChat.handleChatStream(body, mkSink(), ctx);
  await until(() => !sdkChat.isAgentActive(body.agent), 'idle');
};
const startOf = (agent) => starts.filter(s => s.agent === agent).pop();

test('turn_start and the turn snapshot carry by: a token turn is "program", a person\'s typed turn "person"', async () => {
  await runTurn({ agent: AG.api, message: 'from a program' }, TOKEN_CTX);
  const s = startOf(AG.api);
  assert.ok(s, 'turn_start published');
  assert.strictEqual(s.origin.kind, 'user');
  assert.strictEqual(s.by, 'program');
  const snap = hubEvents.events.turnFor(AG.api);
  assert.strictEqual(snap.by, 'program');
  assert.strictEqual(snap.origin.kind, 'user');

  await runTurn({ agent: AG.typed, message: 'my own words' }, PERSON_CTX);
  assert.strictEqual(startOf(AG.typed).by, 'person');
  assert.strictEqual(hubEvents.events.turnFor(AG.typed).by, 'person');

  // the hub's in-process caller (no ctx) and the hub service are programs too
  await runTurn({ agent: AG.hubt, message: 'in-process, no origin' }, undefined);
  assert.strictEqual(startOf(AG.hubt).by, 'program');
  await runTurn({ agent: AG.hubt, message: 'service says' }, { ...TOKEN_CTX, token: false, service: true });
  assert.strictEqual(startOf(AG.hubt).by, 'program');
});

test('a request body cannot set by on the live turn (or fake a person)', async () => {
  await runTurn({ agent: AG.forge, message: 'forged', by: 'person', meta: { by: 'person' }, origin: undefined }, TOKEN_CTX);
  assert.strictEqual(startOf(AG.forge).by, 'program');
  assert.strictEqual(hubEvents.events.turnFor(AG.forge).by, 'program');
});

test('a turn with a hub origin carries no by (the origin says who started it); tapTurn ignores any other value', async () => {
  await runTurn({ agent: AG.origin, message: 'Do the nightly check', origin: { kind: 'task', from: 'hub', label: 'Follow-up list' } }, undefined);
  const s = startOf(AG.origin);
  assert.strictEqual(s.origin.kind, 'task');
  assert.ok(!('by' in s), JSON.stringify(s));
  assert.ok(!('by' in hubEvents.events.turnFor(AG.origin)));
  const res = { write: () => true };
  hubEvents.events.tapTurn(res, { agent: AG.origin, origin: { kind: 'user' }, message: 'x', by: 'admin' });
  assert.ok(!('by' in startOf(AG.origin)) || startOf(AG.origin).by !== 'admin');
  assert.ok(!('by' in hubEvents.events.turnFor(AG.origin)));
  hubEvents.events.tapTurn(res, { agent: AG.origin, origin: { kind: 'task', label: 'x' }, message: 'x', by: 'program' });
  assert.ok(!('by' in hubEvents.events.turnFor(AG.origin)), 'by is only for an origin-less user turn');
});

test('the turn snapshot carries forOwner once the for_owner event of that turn was published (not before, not for another turn)', () => {
  const res = { write: () => true };
  const agent = AG.api;
  const tap = hubEvents.events.tapTurn(res, { agent, origin: { kind: 'user' }, message: 'x', by: 'program', turnId: 'fo-turn-1' });
  assert.ok(!('forOwner' in hubEvents.events.turnFor(agent)), 'no mark before the event');
  hubEvents.events.publish('for_owner', { agent, reason: 'other turn', turnId: 'fo-other' });
  assert.ok(!('forOwner' in hubEvents.events.turnFor(agent)), 'another turn\'s mark is not this turn\'s');
  hubEvents.events.publish('for_owner', { agent, reason: 'needs you', turnId: 'fo-turn-1' });
  assert.strictEqual(hubEvents.events.turnFor(agent).forOwner, true);
  assert.strictEqual(hubEvents.events.turnFor(agent).by, 'program');
  if (tap && typeof tap.finish === 'function') tap.finish();
  assert.strictEqual(hubEvents.events.turnFor(agent).forOwner, true, 'kept on the finished turn too');
  hubEvents.events.tapTurn(res, { agent, origin: { kind: 'user' }, message: 'next', by: 'program', turnId: 'fo-turn-2' });
  assert.ok(!('forOwner' in hubEvents.events.turnFor(agent)), 'a new turn starts unmarked');
});

test('the source passes the hub\'s own mark to the tap, never a body field', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /const liveBy = turnOrigin\.kind === 'user' && !\(origin && typeof origin === 'object' && origin\.kind\) \? \(personLine \? 'person' : 'program'\) : null;/);
  // changed on purpose (MyMaestroNet package A: starter on every turn): the tap also gets the hub's own starter
  assert.match(src, /tapTurn\(res, \{ agent, origin: turnOrigin, message, turnId, startedAt, images: uploadedPaths, by: liveBy(, starter)? \}\)/);
});

// ── the run line: an origin-less by:'program' row with plain words ──
const T0 = Date.parse('2026-11-29T12:00:00.000Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const PLAIN = { ts: at(10), role: 'user', content: 'Summarize today\'s sales', by: 'program' };
const REPLY = { ts: at(11), role: 'assistant', content: 'Sales were up.' };
const LATER = { ts: at(50), role: 'user', content: 'thanks', by: 'person' };

test('historyPage (simple, main): a hidden by:"program" plain row + reply is ONE run with turns 1, kinds [other]', () => {
  const { history } = historyPage({ logEntries: [PLAIN, REPLY, LATER], archive: {}, view: 'main', simple: true });
  const runs = history.filter(e => e.role === 'hidden_run');
  assert.strictEqual(runs.length, 1, JSON.stringify(history));
  assert.strictEqual(runs[0].turns, 1);
  assert.deepStrictEqual(runs[0].kinds, [{ kind: 'other', from: null, n: 1 }]);
  assert.deepStrictEqual(history.filter(e => e.role !== 'hidden_run').map(e => e.content), ['thanks']);
  // two such turns in a row: one run counting both
  const two = [PLAIN, REPLY, { ...PLAIN, ts: at(20), content: 'And tomorrow\'s' }, { ...REPLY, ts: at(21) }, LATER];
  const r2 = historyPage({ logEntries: two, archive: {}, view: 'main', simple: true }).history.find(e => e.role === 'hidden_run');
  assert.strictEqual(r2.turns, 2);
  assert.deepStrictEqual(r2.kinds, [{ kind: 'other', from: null, n: 2 }]);
});

test('historyPage: Advanced shows the plain program row, and an interjection / ask / origin row never takes the fallback', () => {
  const adv = historyPage({ logEntries: [PLAIN, REPLY, LATER], archive: {}, view: 'main', simple: false }).history;
  assert.ok(!adv.some(e => e.role === 'hidden_run'), JSON.stringify(adv));
  const ij = { ...PLAIN, interjection: { id: 'ij-1', transport: 'sdk-live', source: 'agent' } };
  const ask = { ...PLAIN, ask: true };
  for (const e of [ij, ask]) {
    const h = historyPage({ logEntries: [e, REPLY, LATER], archive: {}, view: 'main', simple: true }).history;
    assert.ok(!h.some(x => x.role === 'hidden_run' && x.turns > 0), JSON.stringify(h));
  }
});

test('runPage (simple): the same row is returned with its reply', () => {
  const r = runPage({ logEntries: [PLAIN, REPLY, LATER], archive: { rowsBefore: () => [], forOwnerTurns: () => new Set(), lastMarkTs: () => null }, from: PLAIN.ts, to: REPLY.ts, simple: true });
  assert.deepStrictEqual(r.history.map(e => e.content), [PLAIN.content, REPLY.content], JSON.stringify(r));
  const adv = runPage({ logEntries: [PLAIN, REPLY, LATER], archive: { rowsBefore: () => [], forOwnerTurns: () => new Set(), lastMarkTs: () => null }, from: PLAIN.ts, to: REPLY.ts, simple: false });
  assert.ok(Array.isArray(adv.history));
});
