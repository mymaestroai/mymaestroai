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

// the net layer keeps the snapshot (lib/net/index.js); here the test plays the net layer
const note = (s = state, c = connected) => LM.noteLink(LK, { state: s, connected: c });

test('usableNow: ok, paused, gone, inactive, not_connected (from the in-memory snapshot only)', () => {
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'gone' }, 'a link not in the snapshot: gone');
  note('active', true);
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: true });
  note('paused', true);
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'paused' });
  note('ended-by-peer', true);
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'inactive' });
  note('active', false);
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'not_connected' });
  LM.forgetLink(LK);
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'gone' });
  note('active', true);
  LM.setReadiness([]);
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: false, reason: 'gone' });
  LM.setReadiness([{ linkId: LK, state: 'active', connected: true }]);
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: true });
});

test('usableNow does no I/O: it never calls the links store or the messenger, and never throws', () => {
  let calls = 0;
  LM._setDeps({ links: () => { calls++; throw new Error('boom'); }, messenger: () => { calls++; throw new Error('boom'); } });
  note('active', true);
  assert.deepStrictEqual(LM.usableNow(MODEL), { ok: true });
  assert.strictEqual(LM.usableNow(undefined).ok, false);
  assert.strictEqual(LM.usableNow('linked/bad').ok, false);
  assert.strictEqual(calls, 0);
});

test('agents.js: modelStatus follows the snapshot even with a warm agent cache (disconnect -> offline, reconnect -> ok)', () => {
  fs.mkdirSync(ISO.data, { recursive: true });
  fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
    { name: 'sam', model: MODEL }, { name: 'tom', model: 'claude-sdk/claude-opus-5-5' },
  ]));
  const agents = lib('agents');
  const status = (n, force = false) => agents.getAgentsSync(force).find((a) => a.name === n).modelStatus;
  note('active', true);
  assert.strictEqual(status('sam', true), 'ok');   // loads and warms the cache
  note('active', false);                            // the link transition, no cache invalidation
  assert.strictEqual(status('sam'), 'offline');
  assert.strictEqual(status('tom'), 'ok');
  note('active', true);
  assert.strictEqual(status('sam'), 'ok');
  note('paused', true);
  assert.strictEqual(status('sam'), 'offline');
  LM.forgetLink(LK);
  assert.strictEqual(status('sam'), 'offline');
  note('active', true);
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
});

test('the phone draws the OFFLINE badge after the name, whatever the second line is (Teams, Solo, Build team rows too)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
  const decl = js.indexOf('const offlineBadge = ');
  assert.ok(decl > 0, 'one badge constant');
  assert.strictEqual(js.split('class="model-offline"').length - 1, 1, 'the badge markup exists once');
  const nameAt = js.indexOf('const nameHtml = tm', decl);
  assert.ok(nameAt > decl);
  const nameBlock = js.slice(nameAt, js.indexOf('const tag = ', nameAt));
  // both the Teams row (tm) and the plain row carry it, in the name line
  assert.strictEqual(nameBlock.split('${offlineBadge}').length - 1, 2, nameBlock);
  assert.ok(nameBlock.indexOf('tm-l1') < nameBlock.indexOf('${offlineBadge}'));
  // the default subtitle no longer carries it (it would show twice)
  const subAt = js.lastIndexOf('<div class="agent-model" title="${esc(a.blurb', decl);
  assert.ok(subAt > 0 && !js.slice(subAt, decl).includes('>OFFLINE<'));
});
