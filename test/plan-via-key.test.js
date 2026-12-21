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
  assert.strictEqual(hands, `_This agent works through the Claude app on this computer, so it can't use the API key. Choose a Claude model marked API $ for it, or wait until ${whenText(later)}._\n\n`);
  assert.ok(pu.noKeyHandsLine(null).includes('wait until the plan resets'));
});

test('keyCostLine: the short end-of-reply line with the rounded cost', () => {
  const { keyCostLine } = L('plan-usage');
  assert.strictEqual(keyCostLine(0.0213), '_Billed to your API key · about $0.02_');
  assert.strictEqual(keyCostLine(1.5), '_Billed to your API key · about $1.50_');
  assert.strictEqual(keyCostLine(0.01), '_Billed to your API key · about $0.01_');
  assert.strictEqual(keyCostLine(0.0099), '_Billed to your API key · less than $0.01_');
  assert.strictEqual(keyCostLine(0), '_Billed to your API key · less than $0.01_');
  for (const bad of [null, undefined, NaN, '', 'x', -1]) assert.strictEqual(keyCostLine(bad), '_Billed to your API key_', String(bad));
});

test('limitLine: the monthly spending limit line at the start of a plan turn', () => {
  const { limitLine } = L('plan-usage');
  assert.strictEqual(limitLine(later), `_Your monthly spending limit is reached, so Claude agents can't use the API key. The plan resets ${whenText(later)}. Raise the limit in Settings, or wait._\n\n`);
  assert.strictEqual(limitLine(null), "_Your monthly spending limit is reached, so Claude agents can't use the API key. The plan resets. Raise the limit in Settings, or wait._\n\n");
});

test('sdk-chat pins: cost line at the end (key turns only), no start line, limitReached is never a key turn', () => {
  assert.ok(!sdkChat.includes('.viaKeyLine('), 'no start line on a key turn');
  assert.ok(sdkChat.includes("if (viaKeyUsed && !msg.is_error) { const endLine = '\\n\\n' + planUsage.keyCostLine(costUsd);"));
  const res = sdkChat.indexOf("else if (msg.type === 'result')");
  assert.ok(sdkChat.indexOf('planUsage.keyCostLine(costUsd)') > sdkChat.indexOf('ledger.record(', res), 'after the cost is known and booked');
  assert.strictEqual(sdkChat.split('keyCostLine(').length - 1, 1);
  const fn = sdkChat.slice(sdkChat.indexOf('function viaKeyFor('), sdkChat.indexOf('async function streamViaSdkReply('));
  assert.ok(fn.includes("refusal({ provider: 'anthropic', model: 'anthropic/' + bare, agent })) return { limitReached: true, resetsAt: r.resetsAt || null };"));
  // the entry: limitReached becomes a display-only option and never reaches viaKeyAsk / the launch
  assert.ok(sdkChat.includes('const viaKeyDecided = keyLimitHit ? null : viaKeyDecidedRaw;'));
  assert.ok(sdkChat.includes('const viaKeyAsk = planProbe ? null : viaKeyDecided;'));
  assert.ok(!/viaKey:[^\n]*limitReached/.test(sdkChat) && !/viaKeyAsk[^\n]*limitReached/.test(sdkChat));
  assert.strictEqual(sdkChat.split('limitReached').length - 1, 2, 'limitReached appears only in viaKeyFor and the entry split');
  const kl = sdkChat.slice(sdkChat.indexOf('function keyedLaunch('), sdkChat.indexOf('async function clientToolsOff('));
  assert.ok(!kl.includes('limitReached') && !kl.includes('keyLimitHit'));
  assert.ok(sdkChat.includes('keyedLaunch(launchOptions, options.viaKey && !options.viaKey.ineligible &&') && !/keyedLaunch\([^\n]*keyLimitHit/.test(sdkChat));
  assert.ok(sdkChat.includes('if (options.keyLimitHit && !options.viaKey) {') && sdkChat.includes('planUsage.limitLine(options.keyLimitHit.resetsAt)'));
  assert.ok(sdkChat.includes('keyLimitHit: null, autoPicked: null'), 'not repeated on continuation legs');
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
  // review round 3: decided on the final options, at the last synchronous moment before sdk.query (nothing awaited after it)
  const i = sdkChat.indexOf('const launchOptions = { ...clientOptionsFor(queryOptions, isolation, moduleArgs), ...cliOptions() };');
  assert.ok(i > 0);
  const block = sdkChat.slice(i, sdkChat.indexOf('const queryIterator = sdk.query({', i));
  // key proxy (any agent, client tools on or off; the client gets a proxy token, never the key; keyedLaunch is async now)
  assert.ok(block.includes('viaKeySecret = await keyedLaunch(launchOptions, options.viaKey && !options.viaKey.ineligible && !moduleV, agentName); viaKeyUsed = !!viaKeySecret; keyProxyToken = viaKeySecret;'));
  assert.ok(!/hubHands|sandboxWithheld/.test(block), 'client tools on or off: no restriction at the launch');
  const kl = sdkChat.slice(sdkChat.indexOf('async function keyedLaunch('), sdkChat.indexOf('async function clientToolsOff('));
  assert.ok(kl.includes("still = planUsage.getPlanUsage().policy().viaKey === true && !customAnthropicEndpoint();"));
  assert.ok(kl.includes("launchOptions.env = { ...require('./billing').viaKeyEnv(launchOptions.env || {}, token), ANTHROPIC_BASE_URL: baseUrl };"));
  assert.ok(!/launchOptions\.env[^\n]*\bkey\b/.test(kl), 'the real key is never put in the client env');
  assert.ok(/keyProxy\(\)\.revoke\(keyProxyToken\)/.test(sdkChat), 'the token is revoked when the turn ends');
  assert.ok(sdkChat.slice(i, i + 4000).includes('options: moduleV ? { ...launchOptions, ...moduleBudgetOption(moduleV, viaKeyUsed) } : launchOptions,'));   // the client gets the key-proxied launchOptions; a module turn adds only maxBudgetUsd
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
  assert.ok(sdkChat.includes("if (!auto && !onKey) sendSSE(res, makeChunk('', sdkModel, { type: 'plan_refused', resetsAt: ri.resetsAt ? (require('./plan-limit').isoOf(ri.resetsAt) || undefined) : undefined }));"));
});

test('server pins: the via-key route and the plan-usage answer', () => {
  const r = server.indexOf("pathname === '/api/plan-usage/via-key'");
  assert.ok(r > 0);
  const route = server.slice(r, server.indexOf('return jsonResponse(res, 200, { ok: true, viaKey:', r));
  assert.ok(route.includes('access.isAdminSession(req)'));
  assert.match(route, /409[^\n]*noKey: true/);
  const step = route.indexOf('accountStepUp(');
  const recheck = route.indexOf('if (!liveAdmin())', step);   // review round 1: the live account, re-read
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

// ---- review round 1 (openchallenger): the five fixes
test('cleanPolicy and the settings save take only a real boolean: "false", 1 or "yes" turn nothing on', () => {
  for (const v of ['false', 'true', 1, 'yes', {}, []]) assert.ok(!('viaKey' in cleanPolicy({ viaKey: v }, { enabled: true })), String(v));
  assert.strictEqual(cleanPolicy({ viaKey: 'x' }, { viaKey: true }).viaKey, true);   // a non-boolean changes nothing either way
  assert.ok(/viaKey !== undefined && pf\.viaKey !== false\) return fail/.test(fs.readFileSync(path.join(SRC, 'lib', 'settings-apply.js'), 'utf8')));
});

test('refusedFor(forKey): a poll after the refusal reads the window below 100 -> one plan try per window, then the key again', () => {
  let t = T0;
  const pu = createPlanUsage({ getSetting: () => undefined, now: () => t, publish: () => {}, log: () => {}, listAgents: () => [], notify: () => {} });
  pu._setState({ fetchedAt: new Date(T0).toISOString(), models: { opus: { utilization: 40, resets_at: later, rejected: true, rejectedAt: T0 - 60000 } } });
  assert.strictEqual(pu.refusedFor('claude-sdk/claude-opus-5-5').refused, true);   // the plain question: still refused
  const first = pu.refusedFor('claude-sdk/claude-opus-5-5', { forKey: true });
  assert.deepStrictEqual([first.refused, first.probe], [false, true]);
  t += 1000;
  assert.strictEqual(pu.refusedFor('claude-sdk/claude-opus-5-5', { forKey: true }).refused, true);   // one try per window
  // a refusal newer than the last poll: no try
  const pu2 = createPlanUsage({ getSetting: () => undefined, now: () => T0, publish: () => {}, log: () => {}, listAgents: () => [], notify: () => {} });
  pu2._setState({ fetchedAt: new Date(T0 - 120000).toISOString(), models: { opus: { utilization: 40, resets_at: later, rejected: true, rejectedAt: T0 - 60000 } } });
  assert.strictEqual(pu2.refusedFor('claude-sdk/claude-opus-5-5', { forKey: true }).refused, true);
  // at 100: no try
  const pu3 = createPlanUsage({ getSetting: () => undefined, now: () => T0, publish: () => {}, log: () => {}, listAgents: () => [], notify: () => {} });
  pu3._setState({ fetchedAt: new Date(T0).toISOString(), models: { opus: { utilization: 100, resets_at: later, rejected: true, rejectedAt: T0 - 60000 } } });
  assert.strictEqual(pu3.refusedFor('claude-sdk/claude-opus-5-5', { forKey: true }).refused, true);
});

test('sdk-chat pins: no key turn to a custom endpoint; eligibility decided before the substitute is skipped', () => {
  const fn = sdkChat.slice(sdkChat.indexOf('function viaKeyFor('), sdkChat.indexOf('async function streamViaSdkReply('));
  assert.ok(fn.includes('if (customAnthropicEndpoint()) return null;'));
  assert.ok(fn.includes("pu.refusedFor(model, { forKey: true })"));
  const ce = sdkChat.slice(sdkChat.indexOf('function customAnthropicEndpoint()'), sdkChat.indexOf('async function clientToolsOff('));
  for (const s of ['process.env.ANTHROPIC_BASE_URL', "hs.get('ANTHROPIC_BASE_URL')", 'j.env.ANTHROPIC_BASE_URL', 'api\\.anthropic\\.com']) assert.ok(ce.includes(s), s);
  assert.ok(sdkChat.includes('const viaKeyEligible = !!viaKeyAsk;'));   // key proxy: every agent is eligible, client tools on or off
  assert.ok(sdkChat.includes('if (!planProbe && (!viaKeyAsk || !viaKeyEligible)) try {'));
  assert.ok(sdkChat.includes('viaKey: viaKeyAsk && (viaKeyEligible || !planFallback) ? { ...viaKeyAsk, ineligible: !viaKeyEligible } : null,'));
  assert.ok(/onKey = [^\n]*!customAnthropicEndpoint\(\)/.test(sdkChat));
  const tools = sdkChat.slice(sdkChat.indexOf('async function clientToolsOff('), sdkChat.indexOf('function viaKeyFor('));
  assert.ok(tools.includes("=== 'hub'") && tools.includes('isSandboxed(agent)'));
});

test('server pin: the via-key route re-reads the live account (enabled admin, not a link account) before and after the check', () => {
  const r = server.slice(server.indexOf("pathname === '/api/plan-usage/via-key'"));
  const blk = r.slice(0, r.indexOf('return jsonResponse(res, 200'));
  assert.ok(blk.includes("const liveAdmin = () => { const u = req.hubUser && hubAuth.getUser(req.hubUser.id); return !!u && u.role === 'admin' && !u.disabled && !hubAuth.isLinkUser(u) && access.isAdminSession(req) && !!req.hubSessionId && hubAuth.sessionStillValid(req.hubSessionId, req.hubUser.id); };"));
  assert.ok(blk.indexOf('if (!liveAdmin())') < blk.indexOf('const on = b.on === true;'));
  assert.ok(blk.lastIndexOf('if (!liveAdmin())') > blk.indexOf('accountStepUp('));
});

// ---- review round 2 (openchallenger)
test('round 2: the plan try runs the original model on the plan; the key is re-checked at launch; the key env pins Anthropic', () => {
  const fn = sdkChat.slice(sdkChat.indexOf('function viaKeyFor('), sdkChat.indexOf('async function streamViaSdkReply('));
  assert.ok(fn.includes('if (r.probe) return { probe: true };'));
  assert.ok(sdkChat.includes('const viaKeyAsk = planProbe ? null : viaKeyDecided;'));
  assert.ok(sdkChat.includes(": options.viaKey.ineligible ? planUsage.getPlanUsage().noKeyHandsLine(options.viaKey.resetsAt) : ''"));
  const env = billing.viaKeyEnv({ ANTHROPIC_BASE_URL: 'https://proxy.example', PATH: '/bin' }, 'sk-ant-api03-STANDIN-test-0000');
  assert.ok(!('ANTHROPIC_BASE_URL' in env) && env.PATH === '/bin');
});

// ---- Maestro: a custom endpoint is refused at the launch step itself (behaviour, on the real function's source)
test('keyedLaunch: a custom endpoint, the fallback off, or no key -> no key in the launch; otherwise a proxy token in (never the key)', async () => {
  const src = sdkChat.slice(sdkChat.indexOf('async function keyedLaunch('), sdkChat.indexOf('async function clientToolsOff('));
  const issued = [];
  const make = ({ viaKey = true, custom = false, key = 'sk-ant-api03-STANDIN-test-0000' } = {}) => {
    const planUsage = { getPlanUsage: () => ({ policy: () => ({ viaKey }) }) };
    const req = (m) => (m === './settings' ? { getProviderKey: () => key } : m === './billing' ? billing : require(m));
    const keyProxy = () => ({ issue: async (a) => { issued.push(a); return { token: 'proxy-token-0000', baseUrl: 'http://127.0.0.1:41999' }; } });
    // eslint-disable-next-line no-new-func
    const fn = new Function('planUsage', 'customAnthropicEndpoint', 'require', 'keyProxy', src + '\nreturn keyedLaunch;')(planUsage, () => custom, req, keyProxy);
    return async (...a) => fn(...a);
  };
  const env0 = { PATH: '/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9973', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-STANDIN' };
  // a stand-in endpoint set: nothing changes, no key
  let o = { env: { ...env0 } };
  assert.strictEqual(await make({ custom: true })(o, true), '');
  assert.deepStrictEqual(o.env, env0);
  // switched off meanwhile, no key saved, or not allowed: nothing either
  o = { env: { ...env0 } }; assert.strictEqual(await make({ viaKey: false })(o, true), ''); assert.deepStrictEqual(o.env, env0);
  o = { env: { ...env0 } }; assert.strictEqual(await make({ key: '' })(o, true), ''); assert.deepStrictEqual(o.env, env0);
  o = { env: { ...env0 } }; assert.strictEqual(await make()(o, false), ''); assert.deepStrictEqual(o.env, env0);
  assert.strictEqual(issued.length, 0, 'no token is issued when the launch is refused');
  // allowed: the client gets the proxy token and the loopback address, never the key; the sign-in token is out
  o = { env: { ...env0 }, model: 'claude-opus-5-5' };
  assert.strictEqual(await make()(o, true, 'agentx'), 'proxy-token-0000');
  assert.strictEqual(o.env.ANTHROPIC_API_KEY, 'proxy-token-0000');
  assert.strictEqual(o.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:41999');
  assert.ok(!JSON.stringify(o.env).includes('sk-ant-api03-STANDIN-test-0000'), 'the real key is nowhere in the env');
  assert.ok(!('CLAUDE_CODE_OAUTH_TOKEN' in o.env) && o.env.PATH === '/bin');
  assert.deepStrictEqual(issued[0], { turnId: 'agentx', models: ['claude-opus-5-5'] });
});
