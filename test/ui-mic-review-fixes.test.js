'use strict';
// PR #170 review (Jeff): the microphone guidance on the paths around the Sound route and the checks.
// 1. a microphone chosen during a call that does not open says why (phone here; the computer's page in ui-voice-bt-route-desktop);
// 2. no mediaDevices at all (plain http): the phone's list says so, never an empty list with the Nearby devices hint;
// 3. the default-microphone fallback reports the plain try's own error, not the dropped constraint;
// 4. a closed phone picker does not show its late error over a newer notice;
// 5. only microphone errors get the microphone guidance on the phone (an audio context or device-list error keeps its words).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const V = require('../lib/ui-voice');
Object.assign(globalThis, V);   // the call file uses these helpers as globals, like the pages
const C = require('../lib/ui-voice-call');

const ROOT = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const sliceBetween = (a, b) => { const i = js.indexOf(a), j = js.indexOf(b, i + a.length); assert.ok(i > 0 && j > i, a + ' .. ' + b); return js.slice(i, j); };
const err = (name, message = 'x') => Object.assign(new Error(message), { name });
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

// ── 5. voiceErr: the guidance only for getUserMedia's own errors (or no microphone API) ──
function phoneVoiceErr(nav) {
  const src = sliceBetween('const VOICE_MIC_ERROR_NAMES', 'function voicePrefsNow()');
  const warned = [];
  const fn = new Function('navigator', 'voiceMicTroubleText', 'voiceMicTroubleDetail', 'console', src + '\nreturn { voiceErr, VOICE_MIC_ERROR_NAMES };')(
    nav, (e) => 'GUIDE:' + ((e && e.name) || ''), (e) => ({ name: e && e.name }), { warn: (...a) => warned.push(a) });
  return { ...fn, warned };
}
const MIC_NAV = { mediaDevices: { getUserMedia() {} } };

test('5: the phone gives the microphone guidance only for the errors getUserMedia rejects with', () => {
  const t = phoneVoiceErr(MIC_NAV);
  assert.deepStrictEqual(t.VOICE_MIC_ERROR_NAMES, ['NotAllowedError', 'SecurityError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError', 'AbortError']);
  for (const n of t.VOICE_MIC_ERROR_NAMES) assert.strictEqual(t.voiceErr(err(n)), 'GUIDE:' + n, n);
  assert.strictEqual(t.warned.length, 6, 'each one goes to the console for support');
  // An audio context or a device list failing keeps its own words, as before the PR
  assert.strictEqual(t.voiceErr(err('InvalidStateError', 'The AudioContext was not allowed to start.')), 'The AudioContext was not allowed to start.');
  assert.strictEqual(t.voiceErr(err('NotSupportedError', 'This browser cannot list its sound devices.')), 'This browser cannot list its sound devices.');
  assert.strictEqual(t.voiceErr(new TypeError('ctx.createScriptProcessor is not a function')), 'ctx.createScriptProcessor is not a function');
  assert.strictEqual(t.voiceErr(new Error('')), 'The microphone did not start');
  assert.strictEqual(t.voiceErr(null), 'The microphone did not start');
  assert.strictEqual(t.warned.length, 6, 'not logged as a microphone error');
});

test('5: with no microphone API at all (plain http) any error is the microphone guidance: the page cannot reach it', () => {
  for (const nav of [{}, { mediaDevices: {} }, { mediaDevices: { enumerateDevices() {} } }]) {
    const t = phoneVoiceErr(nav);
    assert.strictEqual(t.voiceErr(err('NotSupportedError', 'This browser cannot list its sound devices.')), 'GUIDE:NotSupportedError');
    assert.strictEqual(t.voiceErr(new Error('This browser cannot use the microphone here (it needs https)')), 'GUIDE:Error');
  }
});

test('5: the real guidance on plain http names the secure address, from the phone\'s own error', () => {
  const t = V.voiceMicTroubleText(err('NotSupportedError', 'This browser cannot list its sound devices.'), { nav: {}, app: false, installed: false, secure: false });
  assert.match(t, /^The microphone only works when My Maestro is open at a secure address/);
});

// ── 2 and 4. the phone's Sound devices list ──
function listEnv(o = {}) {
  const log = [];
  const voiceRoute = { busy: false, gen: 0, last: null };
  const nav = o.nav === undefined ? MIC_NAV : o.nav;
  const devSrc = sliceBetween('async function voiceRouteDevices()', 'function voiceRoutePaint(');
  const listSrc = sliceBetween('async function voiceRouteList(', 'async function voiceRouteUse(');
  const names = ['navigator', 'voiceRoute', 'voiceRouteInUse', 'voiceAudioRoutes', 'voiceOpenMicStream', 'voiceRouteStopTracks', 'voiceRoutePaint', 'toast', 'voiceErr'];
  const vals = [nav, voiceRoute, () => false, (l) => ({ inputs: l }), async () => { throw err('NotAllowedError'); }, () => {},
    (root, routes) => log.push(['paint', routes]), (t, ms) => log.push(['toast', t, ms]), (e) => 'ERR:' + ((e && e.name) || '')];
  const body = 'let voiceCall = null;\n' + (o.devices ? '' : devSrc) + listSrc + '\nreturn { voiceRouteList };';
  const extra = o.devices ? ['voiceRouteDevices'] : [];
  const fns = new Function(...names, ...extra, body)(...vals, ...(o.devices ? [o.devices(voiceRoute)] : []));
  const btn = { disabled: false }, out = { textContent: 'old' };
  const root = { querySelector: (s) => (s === '.vs-route-list' ? btn : s === '.vs-route-out' ? out : null) };
  return { fns, log, root, voiceRoute, btn, out };
}

test('2: no mediaDevices (plain http): the list is not drawn (no Nearby devices hint); the phone says why for 10 s', async () => {
  for (const nav of [{}, { mediaDevices: {} }]) {
    const t = listEnv({ nav });
    await t.fns.voiceRouteList(t.root);
    assert.ok(!t.log.some((l) => l[0] === 'paint'), 'no empty list, so no Bluetooth advice');
    assert.deepStrictEqual(t.log, [['toast', 'ERR:NotSupportedError', 10000]]);
    assert.strictEqual(t.voiceRoute.busy, false);
    assert.strictEqual(t.btn.disabled, false);
  }
});

test('4: a picker closed while the permission was pending says nothing when the refusal comes; an open one does', async () => {
  const late = listEnv({ devices: (vr) => async () => { vr.gen++; throw err('NotAllowedError'); } });   // voiceRouteStop() bumps gen when the sheet closes
  await late.fns.voiceRouteList(late.root);
  assert.deepStrictEqual(late.log, [], 'the newer notice stays');
  assert.strictEqual(late.out.textContent, 'old', 'the closed sheet is not touched');
  const open = listEnv({ devices: () => async () => { throw err('NotAllowedError'); } });
  await open.fns.voiceRouteList(open.root);
  assert.deepStrictEqual(open.log, [['toast', 'ERR:NotAllowedError', 10000]]);
  assert.strictEqual(open.out.textContent, '');
});

// ── 1. the phone: Use during a call ──
function useEnv(o = {}) {
  const log = [];
  const src = sliceBetween('async function voiceRouteUse(', 'async function voiceRouteTest(');
  const body = 'let voiceCall = __c;\n' + src + '\nreturn { voiceRouteUse, setCall: (c) => { voiceCall = c; } };';
  const names = ['voicePrefsSave', 'voiceRouteList', 'voiceRoutePaint', 'voiceRoute', 'toast', 'voiceErr'];
  const vals = [() => {}, async () => log.push('list'), () => log.push('paint'), { busy: false, last: null }, (t, ms) => log.push(['toast', t, ms]), (e) => 'ERR:' + ((e && e.name) || '')];
  const fns = new Function(...names, '__c', body)(...vals, o.call || null);
  return { fns, log };
}

test('1 (phone): a refused device change during the call shows the reason for 10 s, without pressing Retry', async () => {
  const refused = err('NotAllowedError');
  const vc = { vad: { useMic: async () => false }, call: { micError: () => refused } };
  const t = useEnv({ call: vc });
  await t.fns.voiceRouteUse({}, 'bt-1', 'Bluetooth headset');
  assert.deepStrictEqual(t.log.filter((l) => Array.isArray(l)), [['toast', 'ERR:NotAllowedError', 10000]]);
  // a throw is a failure too
  const th = useEnv({ call: { vad: { useMic: async () => { throw new Error('boom'); } }, call: { micError: () => refused } } });
  await th.fns.voiceRouteUse({}, 'bt-1', 'x');
  assert.deepStrictEqual(th.log.filter((l) => Array.isArray(l)), [['toast', 'ERR:NotAllowedError', 10000]]);
});

test('1 (phone): no toast when it opened, when no reason is known, or when the call ended meanwhile', async () => {
  const ok = useEnv({ call: { vad: { useMic: async () => true }, call: { micError: () => err('NotAllowedError') } } });
  await ok.fns.voiceRouteUse({}, 'a', 'A');
  assert.ok(!ok.log.some(Array.isArray));
  const none = useEnv({ call: { vad: { useMic: async () => false }, call: { micError: () => null } } });
  await none.fns.voiceRouteUse({}, 'a', 'A');
  assert.ok(!none.log.some(Array.isArray), 'the call\'s own "microphone lost" line already said it');
  let t = null;
  const vc = { vad: { useMic: async () => { t.fns.setCall({ vad: {}, call: {} }); return false; } }, call: { micError: () => err('NotAllowedError') } };
  t = useEnv({ call: vc });
  await t.fns.voiceRouteUse({}, 'a', 'A');
  assert.ok(!t.log.some(Array.isArray), 'another call now: its own notices stay');
});

// ── 3. the default-microphone fallback ──
test('3: processing refused (OverconstrainedError), then the plain try finds the microphone busy: the busy microphone is the news', async () => {
  const nav = (errors) => ({ mediaDevices: { getUserMedia: async () => { const e = errors.shift(); if (e) throw e; return { getTracks: () => [] }; } } });
  let caught = null;
  try { await C.voiceOpenMicStream(nav([Object.assign(err('OverconstrainedError', 'echoCancellation'), { constraint: 'echoCancellation' }), err('NotReadableError', 'Device in use')])); } catch (e) { caught = e; }
  assert.strictEqual(caught && caught.name, 'NotReadableError');
  assert.strictEqual(V.voiceMicTroubleText(caught, { nav: MIC_NAV, app: false, installed: false, secure: true }), 'The microphone could not be started: another app may be using it. Close that app and try again.');
  // the three copies stay the same
  const line = "    return { stream: await md.getUserMedia({ audio: true }), fallback: true };";
  const lib = fs.readFileSync(path.join(ROOT, 'lib', 'ui-voice-call.js'), 'utf8');
  assert.ok(lib.includes(line) && js.includes(line) && app.includes('    ' + line));
  assert.doesNotMatch(lib + js + app, /throw n === 'NotAllowedError' \|\| n === 'SecurityError' \? last : first;/);
});
