'use strict';
// An agent on a shared model shows OFFLINE while its link is paused, gone, not active or not connected. Fakes stand in for the
// links store and the messenger: no network, no data folder, no model.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-linked-offline-iso-');
const lib = (f) => require(path.join(ISO.lib, f));
const LM = lib('net/linked-models');

const LK = 'lk-6fb9da798e24c0ae';
const MODEL = `linked/${LK}/local/qwen3.8-27b`;
let state = 'active';
let connected = true;
let linkPresent = true;
const sent = [];

const messenger = () => ({
  hasModels: (id) => connected && id === LK,
  modelsChat: async (...a) => { sent.push(a); return { text: 'x', calls: [], state: 'completed' }; },
});
test.beforeEach(() => {
  state = 'active'; connected = true; linkPresent = true; sent.length = 0;
  LM._setDeps({
    messenger,
    links: () => (linkPresent ? [{ id: LK, name: 'Workshop', peerName: 'Workshop Maestro', state }] : []),
    keptOnBox: () => false, isWallet: () => false, parentOf: () => null, teamFolderOf: () => null,
    getAgent: (n) => ({ name: n, policy: { roots: [] } }),
  });
});
test.after(() => LM._setDeps({}));

test('usableNow: ok, paused, gone, inactive, not_connected', () => {
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: true });
  state = 'paused';
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'paused' });
  state = 'ended-by-peer';
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'inactive' });
  state = 'active'; connected = false;
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'not_connected' });
  connected = true; linkPresent = false;
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'gone' });
});

test('usableNow never throws', () => {
  LM._setDeps({ links: () => { throw new Error('boom'); }, messenger: () => { throw new Error('boom'); } });
  assert.strictEqual(LM.usableNow(MODEL).ok, false);
  assert.strictEqual(LM.usableNow(undefined).ok, false);
});

test('agents.js: modelStatus is offline for a linked model on a down link, ok when up, ok for a local model', () => {
  fs.mkdirSync(ISO.data, { recursive: true });
  fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
    { name: 'sam', model: MODEL }, { name: 'tom', model: 'claude-sdk/claude-opus-5-5' },
  ]));
  const agents = lib('agents');
  const status = (n) => agents.getAgentsSync(true).find((a) => a.name === n).modelStatus;
  assert.strictEqual(status('sam'), 'ok');
  connected = false;
  assert.strictEqual(status('sam'), 'offline');
  assert.strictEqual(status('tom'), 'ok');
  connected = true; state = 'paused';
  assert.strictEqual(status('sam'), 'offline');
  state = 'active';
  assert.strictEqual(status('sam'), 'ok');
});

test('prepare() throws the not-connected sentence at once, without calling modelsChat', async () => {
  connected = false;
  await assert.rejects(LM.chat(MODEL, [{ role: 'user', content: 'hi' }], { agent: 'sam' }), (e) => {
    assert.strictEqual(e.message, "The model qwen3.8-27b on Workshop Maestro can't be reached: Workshop Maestro isn't connected right now.");
    return true;
  });
  assert.strictEqual(sent.length, 0);
  state = 'paused'; connected = true;
  await assert.rejects(LM.chat(MODEL, [{ role: 'user', content: 'hi' }], { agent: 'sam' }), /can't be reached: the link is paused\./);
  assert.strictEqual(sent.length, 0);
});

test('the phone shows OFFLINE for an agent with modelStatus offline, with theme variables only', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
  const at = js.indexOf("a.modelStatus === 'offline'");
  assert.ok(at > 0, 'mobile.js checks modelStatus');
  const frag = js.slice(at, at + 220);
  assert.ok(frag.includes('>OFFLINE</span>') && frag.includes('var(--warning)'), frag);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(frag), 'no colour literal');
  // the agent line is where the model shows
  assert.ok(js.lastIndexOf('class="agent-model"', at) > at - 200);
});
