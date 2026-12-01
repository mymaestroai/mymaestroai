'use strict';
// What package A owns about a NET turn (MyMaestroNet): the starter rule (kind 'net', id = the link id, whenever
// turnTrack.net is set), and startNetTurn (the in-process runner the task API uses).
// Package B owns validating ctx.net, setting turnTrack.net and origin.kind 'net' (and refusing a bad shape, level 'work', net off):
// its tests are not here. starterOf is not exported, so the starter rule is checked from the source of lib/sdk-chat.js.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-starter-net-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const sdkChat = L('sdk-chat');
const { turnRegistry, setTestStreamer, ownerWaiters, sendSSE, makeChunk } = sdkChat.__turn;

const AGENT = 'zz_netstarter_a';
const SRC = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
after(() => { setTestStreamer(null); try { fs.unlinkSync(path.join(ISO.data, 'conversations', `${AGENT}.jsonl`)); } catch {} });

const NET = { linkId: 'link-1', userId: 'owner', shareId: 'share-1', caller: 'sam', taskId: 'tk_1', contextId: null, level: 'answer', knowledge: 'persona', connectors: [], model: null, linkName: 'Link One' };
const makeRes = () => ({ status: null, writableEnded: false, destroyed: false, on() {}, writeHead(c) { this.status = c; }, write() { return true; }, end() { this.writableEnded = true; } });

// ── the starter rule, from the source ────────────────────────────────────────────────────────────────────────────────
test('source: starter kind net follows turnTrack.net, after the turnTrack object is built and before it is registered; turnTrack.starter follows it', () => {
  const built = SRC.indexOf('turnTrack = { turnId, origin: turnOrigin');
  assert.ok(built > 0, 'the turnTrack object is built here');
  const netLine = SRC.search(/starter = \{ kind: 'net', id: clip80\(turnTrack\.net\.linkId/);
  assert.ok(netLine > 0, "the net starter line exists: starter = { kind: 'net', id: clip80(turnTrack.net.linkId ...");
  const assign = SRC.indexOf('turnTrack.starter = starter');
  assert.ok(assign > 0, 'turnTrack.starter = starter exists');
  const reg = SRC.indexOf('turnRegistry.set(agent, turnTrack)');
  assert.ok(reg > 0, 'the turn is registered here');
  assert.ok(built < netLine, 'the net line comes after the turnTrack object is built');
  assert.ok(netLine < assign, 'turnTrack.starter = starter follows the net line');
  assert.ok(assign < reg, 'the starter is on the entry before the entry is registered');
  // the net line is guarded by turnTrack.net being an object, and overrides whatever kind the context gave
  const lineStart = SRC.lastIndexOf('\n', netLine) + 1;
  const line = SRC.slice(lineStart, SRC.indexOf('\n', netLine));
  assert.match(line, /^\s*if \(turnTrack\.net && typeof turnTrack\.net === 'object'\) starter = \{ kind: 'net', id: clip80\(turnTrack\.net\.linkId \|\| ''\) \};/);
});

test('source: the starter is worked out from the trusted context, never from the body', () => {
  const call = SRC.match(/let starter = starterOf\(\{([^}]*)\}\);/);
  assert.ok(call, 'starterOf is called once to start with');
  assert.ok(!/\bbody\b/.test(call[1]), `starterOf gets no body: ${call[1]}`);
  assert.ok(!/\bstarter\b/.test((SRC.match(/const \{[^}]*\} = body;/g) || []).join('\n')), 'no starter is read from the body');
});

test('source: a net turn\'s leftover follow-ups are discarded in the finally, BEFORE the entry leaves the registry', () => {
  const discard = SRC.indexOf('if (turnTrack && turnTrack.net && turnId) discardNetItems(agent, turnId);');
  assert.ok(discard > 0, 'discardNetItems runs for a net turn with a turn id');
  const del = SRC.indexOf('if (turnTrack && turnRegistry.get(agent) === turnTrack) { turnRegistry.delete(agent);', discard);
  assert.ok(del > discard && del - discard < 400, 'the registry delete follows right after (the discard needs the entry to find the turn)');
});

test('source: package A does not set turnTrack.net or an origin of kind net itself (that is package B)', () => {
  assert.ok(!/turnTrack\.net\s*=[^=]/.test(SRC), 'no turnTrack.net = ...');
  assert.ok(!/origin\s*[:=]\s*\{\s*kind:\s*'net'/.test(SRC), "no origin { kind: 'net' } built by A");
});

// ── startNetTurn (A's in-process runner), with a stand-in for what B adds to the entry ───────────────────────────────
test('startNetTurn: admitted carries the turn id, onDelta streams, done has the text and the turn is over afterwards', async () => {
  setTestStreamer(async ({ res }) => {
    turnRegistry.get(AGENT).net = { ...NET };   // what package B's rules put on the entry of a real net turn
    res.writeHead(200); sendSSE(res, makeChunk('Hel', 'm')); sendSSE(res, makeChunk('lo', 'm'));
  });
  const t = sdkChat.__net.startNetTurn({ agent: AGENT, message: 'hi', net: NET });
  const got = []; t.onDelta(c => got.push(c));
  const adm = await t.admitted;
  assert.strictEqual(adm.ok, true);
  assert.match(adm.turnId, new RegExp(`^${AGENT}-`));
  const d = await t.done;
  assert.strictEqual(d.text, 'Hello');
  assert.strictEqual(d.ok, true);
  assert.deepStrictEqual(got.join(''), 'Hello');
  assert.strictEqual(sdkChat.__net.activeTurn(AGENT), null);
});

test('startNetTurn: while the turn runs, activeTurn names it; a busy agent answers { ok:false, status 409 }; personWaiting follows the owner waiters', async () => {
  let release; const gate = new Promise(r => { release = r; });
  setTestStreamer(async ({ res }) => { turnRegistry.get(AGENT).net = { ...NET }; res.writeHead(200); await gate; });
  const first = sdkChat.__net.startNetTurn({ agent: AGENT, message: 'one', net: NET });
  const adm = await first.admitted;
  assert.strictEqual(adm.ok, true);
  assert.strictEqual(sdkChat.__net.activeTurn(AGENT).turnId, adm.turnId);
  assert.strictEqual(sdkChat.__net.activeTurn(AGENT).net.taskId, 'tk_1');
  assert.strictEqual(sdkChat.__net.isBusy(AGENT), true);
  const second = await sdkChat.__net.startNetTurn({ agent: AGENT, message: 'two', net: { ...NET, taskId: 'tk_2' } }).admitted;
  assert.deepStrictEqual([second.ok, second.status], [false, 409]);
  release(); await first.done;
  assert.strictEqual(sdkChat.__net.isBusy(AGENT), false);
  // a person waiting for the agent is the dispatcher's question (tasks.js asks personWaiting before it starts a queued task)
  assert.strictEqual(sdkChat.__net.personWaiting(AGENT), false);
  ownerWaiters.set(AGENT, [{ id: 'w1' }]);
  try { assert.strictEqual(sdkChat.__net.personWaiting(AGENT), true); } finally { ownerWaiters.delete(AGENT); }
});

test('startNetTurn: an ordinary (non-net) turn that the runner starts has no turn id to hand out', async () => {
  // without the net mark on the entry (package B not active) admitted.turnId is null: follow-up and cancel by task then find nothing
  setTestStreamer(async ({ res }) => { res.writeHead(200); });
  const t = sdkChat.__net.startNetTurn({ agent: AGENT, message: 'hi', net: NET });
  const adm = await t.admitted;
  assert.strictEqual(adm.turnId, null);
  await t.done;
});
