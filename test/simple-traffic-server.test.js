'use strict';
// Agent-to-agent traffic stays out of the owner's main view, and an interjection line says who sent it.
// 1. A hand-off note reaches the target's running hand-off turn as an interjection line. filterMainView used to close the hidden
//    hub turn at that line (an interjection is never a hub prompt), so the note and every reply piece after it showed in the
//    main view. Now an agent's interjection inside a hub turn belongs to that turn; a person's interjection still shows.
// 2. The history line (`interjection: { id, transport, priority?, source, from? }`) and the live turn item
//    (`{ kind: 'interjection', ..., source, from? }`) carry source 'person' | 'agent' and, for an agent, the agent's name.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { filterMainView, historyPage } = require('../lib/chat-history');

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
  assert.deepStrictEqual(run.kinds, [{ kind: 'hand_off', from: 'maestro', n: 1 }]);
  assert.strictEqual(run.ts, at(10));
  assert.strictEqual(run.last_ts, at(14));
  assert.strictEqual(run.turn, 'turn-ho-1');
});

// ── who sent it: the real sdk-chat in a throwaway install ──
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('simple-traffic-iso-');
const L = (p) => require(path.join(ISO.lib, p));
L('model-discovery').runDiscovery = async () => ({});
const AG = { person: 'zz_st_person', note: 'zz_st_note', token: 'zz_st_token' };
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
