'use strict';
// Every turn knows who started it (starter = { kind, id }), from the trusted context only: on the turn registry entry, in the
// turn_start / turn_end events, in the transcript user line's meta, and in what the test streamer is given. (Ledger rows and the
// options of the real stream functions are package C's now: not checked here.)
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-starter-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const hubEvents = L('hub-events');
const sdkChat = L('sdk-chat');
const transcript = L('transcript').getTranscript();
const { turnRegistry, setTestStreamer } = sdkChat.__turn;

const AGENT = 'zz_starter_a';
after(() => { setTestStreamer(null); try { fs.unlinkSync(path.join(ISO.data, 'conversations', `${AGENT}.jsonl`)); } catch {} });

const makeRes = () => ({ writableEnded: false, destroyed: false, on() {}, writeHead() {}, write() { return true; }, end() { this.writableEnded = true; } });

// Runs one turn and reports what every recording place saw.
async function run(body, ctx) {
  const events = [], rows = [];
  let seenInStreamer = null, track = null;
  const off = hubEvents.events.onPublish(ev => { if (ev.agent === AGENT) events.push(ev); });
  const origRecord = transcript.record;
  transcript.record = (e) => { rows.push(e); return origRecord.call(transcript, e); };
  setTestStreamer(async (a) => { seenInStreamer = a.starter; track = turnRegistry.get(AGENT); });
  try { await sdkChat.handleChatStream({ agent: AGENT, message: 'hello', ...body }, makeRes(), ctx); }
  finally { transcript.record = origRecord; off(); }
  const userRow = rows.find(r => r.kind === 'user');
  return {
    streamer: seenInStreamer, track,
    start: events.find(e => e.type === 'turn_start'), end: events.find(e => e.type === 'turn_end'),
    meta: userRow && userRow.meta,
  };
}
function same(r, starter) {
  assert.deepStrictEqual(r.streamer, starter, 'passed on to the stream function');
  assert.deepStrictEqual(r.track && r.track.starter, starter, 'on the turn registry entry');
  assert.deepStrictEqual(r.start && r.start.starter, starter, 'in turn_start');
  assert.deepStrictEqual(r.end && r.end.starter, starter, 'in turn_end');
  assert.deepStrictEqual(r.meta && r.meta.starter, starter, 'in the transcript meta');
}

test('a person at a browser: kind person, id = the account id', async () => {
  same(await run({}, { person: true, userId: 'user-7', accounts: true }), { kind: 'person', id: 'user-7' });
});
test('a person on an install with no accounts: id owner', async () => {
  same(await run({}, { browser: true, accounts: false }), { kind: 'person', id: 'owner' });
});
test('an API token: kind token, id = ctx.tokenId (never the body)', async () => {
  same(await run({ tokenId: 'forged' }, { token: true, tokenId: 'tok-9', accounts: true }), { kind: 'token', id: 'tok-9' });
});
test('a token without a known id: id null', async () => {
  const r = await run({}, { token: true, accounts: true });
  assert.deepStrictEqual(r.track.starter, { kind: 'token', id: null });
});
test('the hub service (a consult over HTTP): kind service, id = the consulting agent', async () => {
  same(await run({ consulted_by: 'agent-b', origin: { kind: 'consultation', from: 'agent-b' } }, { service: true }), { kind: 'service', id: 'agent-b' });
});
test('the service with an origin.from only: id = origin.from; with neither: null', async () => {
  same(await run({ origin: { kind: 'hand_off', from: 'agent-c' } }, { service: true }), { kind: 'service', id: 'agent-c' });
  const r = await run({}, { service: true });
  assert.deepStrictEqual(r.track.starter, { kind: 'service', id: null });
});
test('an in-process hub turn (startHubTurn / wakeAgent style): kind hub, id = origin.kind[:from]', async () => {
  const events = [];
  const off = hubEvents.events.onPublish(ev => { if (ev.agent === AGENT) events.push(ev); });
  let track = null;
  setTestStreamer(async ({ res }) => { track = turnRegistry.get(AGENT); res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(); });
  const r = await sdkChat.startHubTurn(AGENT, 'tick', { origin: { kind: 'schedule', from: 'job-1' } });
  await r.done;
  off();
  assert.deepStrictEqual(track.starter, { kind: 'hub', id: 'schedule:job-1' });
  assert.deepStrictEqual(events.find(e => e.type === 'turn_start').starter, { kind: 'hub', id: 'schedule:job-1' });
  const r2 = await run({ origin: { kind: 'task' } }, undefined);
  assert.deepStrictEqual(r2.track.starter, { kind: 'hub', id: 'task' });
});
// (A net turn's starter, kind 'net', is set from turnTrack.net, which package B sets: test/net-starter-net.test.js checks that rule.)
test('ids are strings of at most 80 characters', async () => {
  const r = await run({ consulted_by: 'x'.repeat(200) }, { service: true });
  assert.strictEqual(r.track.starter.id.length, 80);
});
test('a body can never choose the starter: a forged starter / callerKind in the body changes nothing', async () => {
  const r = await run({ starter: { kind: 'person', id: 'forged' }, callerKind: 'person', callerId: 'forged' }, { token: true, tokenId: 'tok-1', accounts: true });
  assert.deepStrictEqual(r.track.starter, { kind: 'token', id: 'tok-1' });
  assert.deepStrictEqual(r.streamer, { kind: 'token', id: 'tok-1' });
});
test('a turn without a net mark is never kind net, whatever the context carries', async () => {
  // ctx.net alone is not enough here: the net rules (package B) validate it and set turnTrack.net; starter kind net follows only from that.
  for (const ctx of [{ person: true, accounts: true, userId: 'u1' }, { token: true, tokenId: 't' }, { service: true }, undefined]) {
    const r = await run({}, ctx);
    assert.notStrictEqual(r.track.starter.kind, 'net');
  }
});
