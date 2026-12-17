'use strict';
// A resumed hand-off carries the model it was bound to into the turn itself (startHubTurn expectModel -> ctx.expectModel).
// handleChatStreamReserved reads the agent record once, compares, and runs on that same snapshot: a model change between the
// hand-off's own check and the turn answers 409 before anything is logged, registered or sent to a provider.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('hand-off-expect-model-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const sdkChat = L('sdk-chat');
const agentsLib = L('agents');
const { turnRegistry, setTestStreamer } = sdkChat.__turn;

const AGENT = 'zz_ho_expect_a';
const convDir = path.join(ISO.data, 'conversations');
fs.mkdirSync(convDir, { recursive: true });
after(() => { setTestStreamer(null); try { fs.unlinkSync(path.join(convDir, `${AGENT}.jsonl`)); } catch {} });

const ORIGIN = { kind: 'hand_off', from: 'zz_ho_expect_b', handOff: 'ho-0000abce' };
let calls = 0;
const streamer = async ({ res }) => { calls++; res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(); };

test('the agent record says model B while the hand-off expects A: 409, no provider call, no turn registered', async () => {
  const c = await agentsLib.createAgent(AGENT, 'model-b', 'p', [], 'specialist');
  assert.strictEqual(c.success, true, JSON.stringify(c));
  calls = 0; setTestStreamer(streamer);
  let err = null;
  try { await sdkChat.startHubTurn(AGENT, 'continue', { origin: ORIGIN, body: { consultation_depth: 1 }, expectModel: 'model-a' }); } catch (e) { err = e; }
  assert.ok(err, 'the turn is refused');
  assert.strictEqual(err.status, 409);
  assert.match(err.message, /the agent model changed/);
  assert.strictEqual(calls, 0, 'nothing reached the model call');
  assert.ok(!turnRegistry.get(AGENT), 'no turn was registered');
});

test('the same model: the turn runs once', async () => {
  calls = 0; setTestStreamer(streamer);
  const r = await sdkChat.startHubTurn(AGENT, 'continue', { origin: ORIGIN, body: { consultation_depth: 1 }, expectModel: 'model-b' });
  await r.done;
  assert.strictEqual(calls, 1);
});

test('no expected model: nothing changes (the turn runs whatever the model)', async () => {
  calls = 0; setTestStreamer(streamer);
  const r = await sdkChat.startHubTurn(AGENT, 'continue', { origin: ORIGIN, body: { consultation_depth: 1 } });
  await r.done;
  assert.strictEqual(calls, 1);
});

test('source pins: the expected model travels in ctx only, is checked on one record before the first model call, and that record gives the model', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const hubTurn = src.indexOf('function startHubTurn(');
  assert.ok(src.slice(hubTurn, hubTurn + 700).includes("ctx = { ...(ctx || {}), expectModel: String(expectModel) }"));
  assert.ok(!/body\??\.expectModel|body\.expect_model/.test(src), 'never read from a request body');
  const check = src.indexOf('typeof ctx.expectModel');
  const pick = src.indexOf('const agentModel = expectedAgentModel || await getAgentModel(agent)');
  const firstCall = src.indexOf('await streamViaCodex(agent, finalMessage');
  const reg = src.indexOf('turnRegistry.set(agent, turnTrack)');
  assert.ok(check > 0 && pick > check && firstCall > pick, 'check, then model selection, then provider calls');
  assert.ok(check < reg, 'checked before the turn is registered');
  const block = src.slice(check - 200, check + 700);
  assert.ok(/dispatchModelOk\(ctx\.expectModel, snap/.test(block) && /expectedAgentModel = snap\.model/.test(block), 'same snapshot for the comparison and the model');
});
