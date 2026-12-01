'use strict';
// The plan used up and the API-key fallback (planFallback.viaKey): the policy cleaner, refusedFor, the two chat lines,
// the settings refusal, the client environment, and source pins on lib/sdk-chat.js and server.js.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('plan-via-key-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const { createPlanUsage, cleanPolicy, whenText } = L('plan-usage');
const billing = L('billing');
const apply = L('settings-apply');

const SRC = path.join(__dirname, '..');
const sdkChat = fs.readFileSync(path.join(SRC, 'lib', 'sdk-chat.js'), 'utf8');
const server = fs.readFileSync(path.join(SRC, 'server.js'), 'utf8');

const T0 = Date.parse('2026-10-12T12:00:00Z');
const later = '2026-10-14T23:59:59Z';
const past = '2026-10-12T11:00:00Z';
function rig(settings = {}) {
  return createPlanUsage({ getSetting: (k) => settings[k], now: () => T0, publish: () => {}, log: () => {}, listAgents: () => [], notify: () => {} });
}

test('cleanPolicy: viaKey true sets it, false removes it, other keys stay', () => {
  const prev = { enabled: true, at: 80, map: { fable: 'claude-sdk/claude-sonnet-5-5' } };
  const on = cleanPolicy({ viaKey: true }, prev);
  assert.strictEqual(on.viaKey, true);
  assert.deepStrictEqual({ enabled: on.enabled, at: on.at, map: on.map }, prev);
  const off = cleanPolicy({ viaKey: false }, on);
  assert.ok(!('viaKey' in off));
  assert.deepStrictEqual(off, prev);
  assert.deepStrictEqual(cleanPolicy({ viaKey: true }, null), { viaKey: true });
});

test('policy().viaKey: false by default, true when the stored policy says so', () => {
  assert.strictEqual(rig().policy().viaKey, false);
  assert.strictEqual(rig({ planFallback: { enabled: false } }).policy().viaKey, false);
  assert.strictEqual(rig({ planFallback: { viaKey: true } }).policy().viaKey, true);
});

test('refusedFor: empty state, family window, all-models window, expired, extra usage, non-Claude model', () => {
  const m = 'claude-sdk/claude-opus-5-5';
  let pu = rig();
  assert.deepStrictEqual(pu.refusedFor(m), { refused: false, resetsAt: null, family: 'opus' });

  pu = rig();
  pu._setState({ models: { opus: { utilization: 100, resets_at: later, rejected: true } } });
  assert.deepStrictEqual(pu.refusedFor(m), { refused: true, resetsAt: later, family: 'opus' });

  pu = rig();
  pu._setState({ windows: { seven_day: { utilization: 100, resets_at: later, rejected: true } } });
  assert.deepStrictEqual(pu.refusedFor(m), { refused: true, resetsAt: later, family: 'opus' });

  pu = rig();
  pu._setState({ models: { opus: { utilization: 100, resets_at: past, rejected: true } } });
  assert.strictEqual(pu.refusedFor(m).refused, false, 'a window that has reset is not refused');

  pu = rig();
  pu._setState({ models: { opus: { utilization: 100, resets_at: later, extraUsage: true } } });
  assert.strictEqual(pu.refusedFor(m).refused, false, 'extra usage is paying');

  pu = rig();
  pu._setState({ models: { opus: { utilization: 100, resets_at: later, rejected: true } }, windows: { seven_day: { utilization: 100, resets_at: later, rejected: true } } });
  assert.deepStrictEqual(pu.refusedFor('openai/gpt-5.6'), { refused: false, resetsAt: null, family: null });
});

test('viaKeyLine and noKeyHandsLine wording', () => {
  const pu = rig();
  assert.strictEqual(pu.viaKeyLine(later), `_This reply is billed to your Anthropic API key until the plan resets ${whenText(later)}._\n\n`);
  assert.strictEqual(pu.viaKeyLine(null), '_This reply is billed to your Anthropic API key until the plan resets._\n\n');
  const hands = pu.noKeyHandsLine(later);
  assert.ok(hands.includes("This agent runs commands on this computer itself, so it can't use the API key. Choose a Claude model marked API $ for it, or wait until "));
  assert.ok(hands.includes(whenText(later)));
  assert.ok(pu.noKeyHandsLine(null).includes('wait until the plan resets'));
});

test('cleanSettingsPatch: planFallback.viaKey true is refused (account check), false is accepted', () => {
  const no = apply.cleanSettingsPatch({ planFallback: { viaKey: true } }, { ownSession: true });
  assert.ok(no.errors.length >= 1);
  assert.match(no.errors.join(' '), /account check/);
  const ok = apply.cleanSettingsPatch({ planFallback: { viaKey: false } }, { ownSession: true });
  assert.deepStrictEqual(ok.errors, []);
});

test('billing.viaKeyEnv: key set, tokens removed, input untouched', () => {
  const KEY = 'sk-ant-api03-STANDIN-test-0000';
  const env = { PATH: '/bin', HOME: '/h', CLAUDE_CODE_OAUTH_TOKEN: 'tok-a', ANTHROPIC_AUTH_TOKEN: 'tok-b', ANTHROPIC_API_KEY: 'old' };
  const copy = { ...env };
  const out = billing.viaKeyEnv(env, KEY);
  assert.notStrictEqual(out, env);
  assert.deepStrictEqual(env, copy, 'input not mutated');
  assert.strictEqual(out.ANTHROPIC_API_KEY, KEY);
  assert.ok(!('CLAUDE_CODE_OAUTH_TOKEN' in out));
  assert.ok(!('ANTHROPIC_AUTH_TOKEN' in out));
  assert.strictEqual(out.PATH, '/bin');
  assert.strictEqual(out.HOME, '/h');
});

test('sdk-chat pins: the key is added only for a turn the owner allowed, never leaks, books as API spend', () => {
  assert.ok(sdkChat.includes('const viaKeyOn = !!(options.viaKey && !moduleV && (hubHands || sandboxWithheld));'));
  const i = sdkChat.indexOf('if (viaKeyOn) {');
  assert.ok(i > 0);
  const block = sdkChat.slice(i, sdkChat.indexOf('const viaKeyUsed', i));
  assert.ok(block.includes("require('./billing').viaKeyEnv(queryOptions.env, key)"));
  assert.strictEqual(sdkChat.split("require('./billing').viaKeyEnv(").length - 1, 1, 'the key is added in one place only');
  assert.match(sdkChat, /if \(!viaKeyUsed\) try \{ planUsage\.getPlanUsage\(\)\.noteEvent\(/);
  assert.match(sdkChat, /if \(!viaKeyUsed\) try \{ planUsage\.getPlanUsage\(\)\.noteTurnOk\(/);
  assert.ok(sdkChat.includes('viaKeyUsed ? `anthropic/${sdkModel}` : agentModel'));
  assert.match(sdkChat, /l\.split\(viaKeySecret\)\.join\('\[key\]'\)/);
  const f = sdkChat.indexOf('function viaKeyFor(');
  assert.ok(f > 0);
  const fn = sdkChat.slice(f, sdkChat.indexOf('async function streamViaSdkReply', f));
  for (const needle of ['policy().viaKey', 'refusedFor(', "getProviderKey('anthropic')", "require('./spend-gate').refusal(", "provider: 'anthropic'"]) assert.ok(fn.includes(needle), needle);
  assert.ok(sdkChat.includes("viaKey: options.viaKey ? { ...options.viaKey, quiet: true } : null"));
  assert.ok(sdkChat.includes("if (!auto && !onKey) sendSSE(res, makeChunk('', sdkModel, { type: 'plan_refused' }));"));
});

test('server pins: the via-key route and the plan-usage answer', () => {
  const r = server.indexOf("pathname === '/api/plan-usage/via-key'");
  assert.ok(r > 0);
  const route = server.slice(r, server.indexOf('return jsonResponse(res, 200, { ok: true, viaKey:', r));
  assert.ok(route.includes('access.isAdminSession(req)'));
  assert.match(route, /409[^\n]*noKey: true/);
  const step = route.indexOf('accountStepUp(');
  const recheck = route.indexOf('access.isAdminSession(req)', step);
  const save = route.indexOf('cleanPolicy({ viaKey: on }');
  assert.ok(route.indexOf('if (on) {') > 0 && step > route.indexOf('if (on) {'));
  assert.ok(recheck > step, 're-checks the admin session after the account check');
  assert.ok(save > recheck);
  assert.ok(route.indexOf('noKey: true') < step, 'no key is refused before the check');

  const g = server.indexOf("pathname === '/api/plan-usage' && req.method === 'GET'");
  assert.ok(g > 0);
  const get = server.slice(g, server.indexOf("pathname === '/api/plan-usage/via-key'", g));
  const call = get.split('\n').find((l) => l.includes('return jsonResponse(res, 200, { ok: true'));
  assert.ok(call, 'the answer line exists');
  assert.ok(call.includes('viaKey: pu.policy().viaKey') && call.includes('keySaved'));
  assert.ok(!call.includes('getProviderKey('), 'the answer carries a boolean, never the key');
  assert.ok(get.includes('keySaved = !!hubSettings.getProviderKey('));
});
