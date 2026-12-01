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
// Package B's lib/net/rules.js is not in this tree: a stub that exports netTurnModelName is written INTO THE ISOLATED INSTALL only.
// startNetTurn fails closed without it (review r1), so the runner tests turn it on and the fail-closed tests turn it off.
const RULES = path.join(ISO.lib, 'net', 'rules.js');
// Package B's restricted turn handler (handleNetTurn) is not on this branch: startNetTurn refuses without it (review r1, fail closed).
// The tests that run a real net turn through startNetTurn therefore run only in the merged tree, where sdk-chat exports it.
const B_HANDLER = typeof sdkChat.handleNetTurn === 'function';
function rulesOff() { try { fs.unlinkSync(RULES); } catch { /* none */ } delete require.cache[RULES]; }
function rulesOn() {
  fs.mkdirSync(path.dirname(RULES), { recursive: true });
  fs.writeFileSync(RULES, "'use strict';\nmodule.exports = { netTurnModelName: (id) => 'net-model-' + id };\n");
  delete require.cache[RULES];
}
const convPath = path.join(ISO.data, 'conversations', `${AGENT}.jsonl`);
after(() => { setTestStreamer(null); rulesOff(); try { fs.unlinkSync(convPath); } catch {} });

const NET = { linkId: 'link-1', userId: 'owner', shareId: 'share-1', caller: 'sam', taskId: 'tk_1', contextId: null, level: 'answer', knowledge: 'persona', connectors: [], model: null, linkName: 'Link One' };
const makeRes = () => ({ status: null, writableEnded: false, destroyed: false, on() {}, writeHead(c) { this.status = c; }, write() { return true; }, end() { this.writableEnded = true; } });

// ── the starter rule, from the source ────────────────────────────────────────────────────────────────────────────────
test('source (R20): package A sets no net starter; turnTrack.starter is only set when none is there, after the turnTrack object is built and before it is registered', () => {
  const built = SRC.indexOf('turnTrack = { turnId, origin: turnOrigin');
  assert.ok(built > 0, 'the turnTrack object is built here');
  assert.ok(!/starter = \{ kind: 'net'/.test(SRC), "package A has no starter = { kind: 'net' ... } line any more (the net starter is package B's)");
  const guarded = SRC.indexOf('if (!turnTrack.starter) turnTrack.starter = starter;');
  assert.ok(guarded > 0, 'the guarded assignment exists: a starter already on the entry is never overwritten');
  assert.strictEqual(SRC.indexOf('if (!turnTrack.starter) turnTrack.starter = starter;', guarded + 1), -1, 'only once');
  assert.ok(!/(^|[^!(])turnTrack\.starter\s*=[^=]/m.test(SRC.replace('if (!turnTrack.starter) turnTrack.starter = starter;', '')), 'no other unguarded turnTrack.starter = ...');
  const reg = SRC.indexOf('turnRegistry.set(agent, turnTrack)');
  assert.ok(reg > 0, 'the turn is registered here');
  assert.ok(built < guarded, 'the assignment comes after the turnTrack object is built');
  assert.ok(guarded < reg, 'the starter is on the entry before the entry is registered');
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
test('startNetTurn: admitted carries the turn id, onDelta streams, done has the text and the turn is over afterwards', { skip: B_HANDLER ? false : 'needs package B (handleNetTurn): runs in the merged tree' }, async () => {
  rulesOn();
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

test('startNetTurn: while the turn runs, activeTurn names it; a busy agent answers { ok:false, status 409 }; personWaiting follows the owner waiters', { skip: B_HANDLER ? false : 'needs package B (handleNetTurn): runs in the merged tree' }, async () => {
  rulesOn();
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

// A streamer that records that it ran, what the registered turn is, and tries to stream a word after the head.
function probeStreamer(mark) {
  const seen = { ran: 0, signal: null };
  setTestStreamer(async ({ res }) => {
    seen.ran++;
    const t = turnRegistry.get(AGENT);
    seen.signal = t && t.abortController ? t.abortController.signal : null;
    if (mark) mark(t);
    res.writeHead(200); sendSSE(res, makeChunk('LEAKED', 'm'));
  });
  return seen;
}

test('startNetTurn (review r1): a turn that starts but is not a net turn is aborted at once, admitted is not_a_net_turn, no word is passed on', { skip: B_HANDLER ? false : 'needs package B (handleNetTurn): runs in the merged tree' }, async () => {
  rulesOn();
  const seen = probeStreamer(null);   // package B's mark never set: an ordinary turn
  const t = sdkChat.__net.startNetTurn({ agent: AGENT, message: 'hi', net: NET });
  const got = []; t.onDelta(c => got.push(c));
  const adm = await t.admitted;
  assert.deepStrictEqual(adm, { ok: false, status: 500, error: 'not_a_net_turn' });
  assert.strictEqual(adm.turnId, undefined, 'no turn id is handed out');
  assert.strictEqual(seen.signal && seen.signal.aborted, true, 'the turn was aborted');
  const d = await t.done;
  assert.strictEqual(d.ok, false);
  assert.deepStrictEqual(got, [], 'no delta passed on');
  assert.strictEqual(d.text, '');
});

test('startNetTurn (review r1): a turn whose net mark names another task is aborted at once, not_a_net_turn', { skip: B_HANDLER ? false : 'needs package B (handleNetTurn): runs in the merged tree' }, async () => {
  rulesOn();
  const seen = probeStreamer((turn) => { turn.net = { ...NET, taskId: 'tk_somebody_else' }; });
  const t = sdkChat.__net.startNetTurn({ agent: AGENT, message: 'hi', net: NET });
  const got = []; t.onDelta(c => got.push(c));
  const adm = await t.admitted;
  assert.deepStrictEqual(adm, { ok: false, status: 500, error: 'not_a_net_turn' });
  assert.strictEqual(seen.signal.aborted, true);
  const d = await t.done;
  assert.strictEqual(d.ok, false);
  assert.deepStrictEqual(got, []);
  assert.strictEqual(sdkChat.__net.activeTurn(AGENT), null);
});

test('startNetTurn (review r1): without lib/net/rules.js (netTurnModelName) it fails closed: 503 unavailable, the chat handler never runs, nothing is written', async () => {
  rulesOff();
  try { fs.unlinkSync(convPath); } catch {}
  const seen = probeStreamer((turn) => { turn.net = { ...NET }; });   // even a streamer that would mark the turn must not be reached
  const t = sdkChat.__net.startNetTurn({ agent: AGENT, message: 'PEER_WORDS_must_not_run', net: NET });
  const got = []; t.onDelta(c => got.push(c));
  const adm = await t.admitted;
  assert.deepStrictEqual(adm, { ok: false, status: 503, error: 'unavailable' });
  const d = await t.done;
  assert.strictEqual(d.ok, false);
  assert.strictEqual(seen.ran, 0, 'the chat handler / streamer never ran');
  assert.strictEqual(turnRegistry.get(AGENT), undefined, 'no turn registered');
  assert.strictEqual(sdkChat.__net.isBusy(AGENT), false);
  assert.strictEqual(fs.existsSync(convPath), false, 'nothing written to the conversation');
  assert.deepStrictEqual(got, []);
  // a rules module that exists but exports no netTurnModelName is as good as missing
  fs.mkdirSync(path.dirname(RULES), { recursive: true });
  fs.writeFileSync(RULES, "'use strict';\nmodule.exports = {};\n");
  delete require.cache[RULES];
  const adm2 = await sdkChat.__net.startNetTurn({ agent: AGENT, message: 'x', net: NET }).admitted;
  assert.deepStrictEqual(adm2, { ok: false, status: 503, error: 'unavailable' });
  assert.strictEqual(seen.ran, 0);
  rulesOff();
});

test('startNetTurn (review r1 confirmation): with the rules present but without package B\'s restricted turn handler, it still refuses 503 unavailable and the chat handler never runs', { skip: B_HANDLER ? 'the merged tree has the handler' : false }, async () => {
  rulesOn();
  let ran = false;
  setTestStreamer(async () => { ran = true; });
  const h = sdkChat.__net.startNetTurn({ agent: AGENT, message: 'hello', net: { linkId: 'link-1', caller: 'sam', taskId: 'tk_r1c', level: 'answer', knowledge: 'persona' } });
  assert.deepStrictEqual(await h.admitted, { ok: false, status: 503, error: 'unavailable' });
  assert.strictEqual((await h.done).ok, false);
  assert.strictEqual(ran, false);
  setTestStreamer(null);
});

test('startNetTurn (review r1): a net object without a task id is refused 503 unavailable too', async () => {
  rulesOn();
  const seen = probeStreamer((turn) => { turn.net = { ...NET }; });
  const adm = await sdkChat.__net.startNetTurn({ agent: AGENT, message: 'x', net: { ...NET, taskId: '' } }).admitted;
  assert.deepStrictEqual(adm, { ok: false, status: 503, error: 'unavailable' });
  assert.strictEqual(seen.ran, 0);
});
