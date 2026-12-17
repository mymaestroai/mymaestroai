'use strict';
// PR #170 review (owner): the microphone guidance on the paths around the Sound route and the checks.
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

// ── 5. voiceErr: the guidance only for errors of the capture itself, decided where they are raised (voiceMicMark), never by name ──
const mark = C.voiceMicMark;
function phoneVoiceErr() {
  const src = sliceBetween('// The microphone\'s plain guidance (lib/ui-voice.js, the same', 'function voicePrefsNow()');
  const warned = [];
  const fn = new Function('voiceMicTroubleText', 'voiceMicTroubleDetail', 'console', src + '\nreturn { voiceErr };')(
    (e) => 'GUIDE:' + ((e && e.name) || ''), (e) => ({ name: e && e.name }), { warn: (...a) => warned.push(a) });
  return { ...fn, warned };
}
const MIC_NAV = { mediaDevices: { getUserMedia() {} } };

test('5: the phone gives the microphone guidance only to errors marked as the capture\'s own; any other keeps its words, whatever its name', () => {
  const t = phoneVoiceErr();
  for (const n of ['NotAllowedError', 'SecurityError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError', 'AbortError', 'TypeError']) assert.strictEqual(t.voiceErr(mark(err(n))), 'GUIDE:' + n, n);
  assert.strictEqual(t.warned.length, 7, 'each one goes to the console for support');
  // (ii) a refused playback (play() / resume()) is a NotAllowedError too: not the microphone
  assert.strictEqual(t.voiceErr(err('NotAllowedError', 'play() failed because the user didn\'t interact with the document first.')), 'play() failed because the user didn\'t interact with the document first.');
  assert.strictEqual(t.voiceErr(err('InvalidStateError', 'The AudioContext was not allowed to start.')), 'The AudioContext was not allowed to start.');
  assert.strictEqual(t.voiceErr(err('NotSupportedError', 'This browser cannot list its sound devices.')), 'This browser cannot list its sound devices.');
  assert.strictEqual(t.voiceErr(new Error('')), 'The microphone did not start');
  assert.strictEqual(t.voiceErr(null), 'The microphone did not start');
  assert.strictEqual(t.warned.length, 7, 'not logged as a microphone error');
});

test('5 (i): with no capture API (plain http) an audio error keeps its words; only the capture\'s own error gets the secure-address guidance', () => {
  const t = phoneVoiceErr();   // voiceErr no longer looks at navigator at all
  assert.strictEqual(t.voiceErr(new TypeError('Illegal constructor')), 'Illegal constructor', 'an AudioContext that cannot be made');
  assert.strictEqual(t.voiceErr(mark(new Error('This browser cannot use the microphone here (it needs https)'))), 'GUIDE:Error');
});

test('5: where the marks come from: the opener (lib and both copies; the car check, Test sound and the call use it), the phone\'s own opener; micError adds none', async () => {
  const gum = (e) => ({ mediaDevices: { getUserMedia: async () => { throw e; } } });
  for (const e of [err('NotAllowedError'), err('NotReadableError')]) {
    let caught = null;
    try { await C.voiceOpenMicStream(gum(e)); } catch (x) { caught = x; }
    assert.strictEqual(caught && caught.voiceMicCapture, true, e.name);
  }
  let none = null;
  try { await C.voiceOpenMicStream({}); } catch (x) { none = x; }
  assert.strictEqual(none && none.voiceMicCapture, true, 'no capture API: the capture failed');
  assert.strictEqual(mark(null), null);
  const frozen = Object.freeze(err('NotAllowedError'));
  assert.strictEqual(mark(frozen), frozen, 'a frozen error is passed on as it is');
  // The copies carry the same opener and mark
  for (const src of [js, app]) {
    assert.ok(src.includes('try { return await voiceOpenMicTry(nav, o); } catch (e) { throw voiceMicMark(e); }'));
    assert.ok(src.includes("function voiceMicMark(e) { try { if (e && typeof e === 'object') e.voiceMicCapture = true; } catch { /* frozen */ } return e; }"));
    assert.ok(src.includes('micError = ev.ok === false ? (ev.error || null) : null;'), 'micError passes the error on as it is: no mark of its own');
  }
  // The phone's own opener (tap to talk, Test mic, room check): no capture API and a refused getUserMedia are marked; no AudioContext is not
  const openSrc = sliceBetween('async function voiceMicOpen(gainValue, onChunk) {', '\n}\n') + '\n}';
  const open = (win, nav) => new Function('window', 'navigator', 'voiceMicMark', 'voiceGainFromSlider', openSrc + '\nreturn voiceMicOpen;')(win, nav, mark, () => 1)(50, () => {});
  class AC { close() {} }
  const r1 = await open({ AudioContext: AC }, {}).catch((e) => e);
  assert.strictEqual(r1.voiceMicCapture, true, 'no capture API');
  const r2 = await open({}, MIC_NAV).catch((e) => e);
  assert.strictEqual(r2.voiceMicCapture, undefined, 'no AudioContext: its own words');
  const r3 = await open({ AudioContext: AC }, gum(err('NotAllowedError'))).catch((e) => e);
  assert.strictEqual(r3.name, 'NotAllowedError'); assert.strictEqual(r3.voiceMicCapture, true);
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
  const names = ['navigator', 'voiceRoute', 'voiceRouteInUse', 'voiceAudioRoutes', 'voiceOpenMicStream', 'voiceRouteStopTracks', 'voiceRoutePaint', 'toast', 'voiceErr', 'voiceMicMark'];
  const vals = [nav, voiceRoute, () => false, (l) => ({ inputs: l }), async () => { throw mark(err('NotAllowedError')); }, () => {},
    (root, routes) => log.push(['paint', routes]), (t, ms) => log.push(['toast', t, ms]), (e) => 'ERR:' + ((e && e.name) || '') + (e && e.voiceMicCapture ? ':mic' : ''), mark];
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
    assert.deepStrictEqual(t.log, [['toast', 'ERR:NotSupportedError:mic', 10000]], 'no capture here: the microphone guidance');
    assert.strictEqual(t.voiceRoute.busy, false);
    assert.strictEqual(t.btn.disabled, false);
  }
  // capture there, only the device list missing: its own words
  const t = listEnv({ nav: { mediaDevices: { getUserMedia() {} } } });
  await t.fns.voiceRouteList(t.root);
  assert.deepStrictEqual(t.log, [['toast', 'ERR:NotSupportedError', 10000]]);
});

test('4 (C): an older list request does not enable the button of a newer one on the reopened sheet', async () => {
  const pend = [];
  const t = listEnv({ devices: () => () => new Promise((res) => pend.push(res)) });
  const first = t.fns.voiceRouteList(t.root);
  assert.strictEqual(t.btn.disabled, true);
  t.voiceRoute.gen++; t.voiceRoute.busy = false;   // voiceRouteStop(): the sheet closed; then it is opened again (the same button)
  const second = t.fns.voiceRouteList(t.root);
  pend[0]([]); await first;
  assert.strictEqual(t.btn.disabled, true, 'the newer request still holds it');
  assert.strictEqual(t.voiceRoute.busy, true);
  pend[1]([]); await second;
  assert.strictEqual(t.btn.disabled, false);
  assert.strictEqual(t.voiceRoute.busy, false);
  // closed and not used again: the old request still gives the button back
  const u = listEnv({ devices: () => () => new Promise((res) => pend.push(res)) });
  const p = u.fns.voiceRouteList(u.root);
  u.voiceRoute.gen++; u.voiceRoute.busy = false;
  pend[2]([]); await p;
  assert.strictEqual(u.btn.disabled, false);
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
  const voiceRoute = { busy: false, last: null, gen: 0 };
  const vals = [() => {}, o.list ? async () => { log.push('list'); o.list(voiceRoute); } : async () => log.push('list'), () => log.push('paint'), voiceRoute, (t, ms) => log.push(['toast', t, ms]), (e) => 'ERR:' + ((e && e.name) || '')];
  const fns = new Function(...names, '__c', body)(...vals, o.call || null);
  return { fns, log, voiceRoute };
}

test('1 (B, phone): the picker closed while the permission was pending, the same call goes on, refused: no toast and no list refresh', async () => {
  let t = null;
  const vc = { vad: { useMic: async () => { t.voiceRoute.gen++; return false; } }, call: { micError: () => mark(err('NotAllowedError')) } };   // voiceRouteStop() on close
  t = useEnv({ call: vc });
  await t.fns.voiceRouteUse({}, 'bt-1', 'Bluetooth headset');
  assert.deepStrictEqual(t.log, [], 'nothing said, nothing listed');
  // still open: the reason and the refreshed list
  const o = useEnv({ call: { vad: { useMic: async () => false }, call: { micError: () => mark(err('NotAllowedError')) } } });
  await o.fns.voiceRouteUse({}, 'bt-1', 'Bluetooth headset');
  assert.deepStrictEqual(o.log, [['toast', 'ERR:NotAllowedError', 10000], 'list']);
});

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

test('1 (phone): two choices in a row, the older one finishes first: the newer one still says why it failed', async () => {
  const pending = [];
  const vc = { vad: { useMic: () => new Promise((resolve) => pending.push(resolve)) }, call: { micError: () => mark(err('NotAllowedError')) } };
  const t = useEnv({ call: vc, list: (vr) => { vr.gen++; } });   // voiceRouteList takes a new generation, as on the page
  const a = t.fns.voiceRouteUse({}, 'a', 'A'), b = t.fns.voiceRouteUse({}, 'b', 'B');   // both pending
  pending[0](true); await a;   // the older one opens; a list refresh it made would bump the generation (voiceRouteList)
  pending[1](false); await b;   // the newer one is refused
  assert.deepStrictEqual(t.log.filter((l) => Array.isArray(l)), [['toast', 'ERR:NotAllowedError', 10000]], 'the newer choice says why');
  assert.ok(t.log.includes('list'), 'the list is refreshed once the newest choice is done');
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

// ── 5 (computer): the desktop page's own formatter gives the guidance only to errors of the capture itself ──
function desktopVoice(o = {}) {
  const a = app.indexOf('    // Tap to talk, the Settings microphone test, calls and the microphone choice: one plain message');
  const b = app.indexOf('    // Tap-to-talk. Tap 1 opens the mic', a);
  assert.ok(a > 0 && b > a, 'desktop voiceMicError .. voiceOpenMic');
  const text = o.text || ((e) => 'GUIDE:' + ((e && e.name) || ''));
  return new Function('navigator', 'window', 'voiceMicTroubleText', 'voiceMicTroubleDetail', 'voiceMicMark', 'voiceGainFromSlider', 'console',
    app.slice(a, b) + '\nreturn { voiceMicError, voiceOpenMic };')(o.nav || MIC_NAV, o.win || {}, text, () => ({}), mark, () => 1, { warn() {} });
}
const stream = () => ({ getTracks: () => [{ stop() {} }] });
class OkAC { constructor() { this.state = 'running'; this.sampleRate = 48000; } createMediaStreamSource() { return { connect() {}, disconnect() {} }; } createGain() { return { gain: {}, connect() {}, disconnect() {} }; } createScriptProcessor() { return { connect() {}, disconnect() {} }; } close() {} get destination() { return {}; } }

test('5 (computer, 1): microphone test: capture works, then AudioContext.resume() is refused -> its own words, not the microphone guidance', async () => {
  class SuspendedAC extends OkAC { constructor() { super(); this.state = 'suspended'; } resume() { return Promise.reject(err('NotAllowedError', 'The AudioContext was not allowed to start.')); } }
  const d = desktopVoice({ nav: { mediaDevices: { getUserMedia: async () => stream() } }, win: { AudioContext: SuspendedAC } });
  const e = await d.voiceOpenMic(50, () => {}).catch((x) => x);
  assert.strictEqual(e.name, 'NotAllowedError');
  assert.strictEqual(d.voiceMicError(e), 'Microphone: The AudioContext was not allowed to start.', 'the words the computer\'s page used before this PR');
  // the Settings microphone test hands its failure to voiceMicError (source)
  assert.match(app, /catch \(e\) \{ voiceTest\.guard\.fail\(\); if \(token === voiceTest\.guard\.gen\) hubToast\(voiceMicError\(e\), 10000\); return; \}/);
});

test('5 (computer, 2): car or Bluetooth check: an audio-graph setup error after the microphone opened -> its own words', async () => {
  const ctx = { state: 'running', sampleRate: 48000, currentTime: 0, createMediaStreamSource() { throw err('InvalidStateError', 'Failed to execute createMediaStreamSource'); } };
  const rec = C.voiceCarRecord({ ctx, nav: { mediaDevices: { getUserMedia: async () => stream() } }, chirp: new Float32Array(4), micLevel: 50, setTimer: (f) => setTimeout(f, 0), clearTimer: (h) => clearTimeout(h), now: Date.now });
  const e = await rec.done.catch((x) => x);
  assert.strictEqual(e.name, 'InvalidStateError');
  assert.strictEqual(desktopVoice().voiceMicError(e), 'Microphone: Failed to execute createMediaStreamSource');
  // and the car check's catch hands it to voiceMicError (source)
  assert.match(app, /else \{ hubToast\(voiceMicError\(e\), 10000\); say\(voiceMicError\(e\)\); \}/);
});

test('5 (computer, 3): a real getUserMedia refusal in the microphone test -> the guidance', async () => {
  const d = desktopVoice({ nav: { mediaDevices: { getUserMedia: async () => { throw err('NotAllowedError', 'Permission denied'); } } }, win: { AudioContext: OkAC } });
  const e = await d.voiceOpenMic(50, () => {}).catch((x) => x);
  assert.strictEqual(e.voiceMicCapture, true);
  assert.strictEqual(d.voiceMicError(e), 'GUIDE:NotAllowedError');
});

test('5 (computer, 4): no microphone API (plain http) -> the secure-address guidance', async () => {
  const d = desktopVoice({ nav: {}, win: { AudioContext: OkAC }, text: (e) => V.voiceMicTroubleText(e, { nav: {}, app: false, installed: false, secure: false }) });
  const e = await d.voiceOpenMic(50, () => {}).catch((x) => x);
  assert.strictEqual(e.voiceMicCapture, true);
  assert.match(d.voiceMicError(e), /^The microphone only works when My Maestro is open at a secure address/);
});

test('5 (computer, 5): a refused Use during a call still shows the guidance: the opener\'s mark reaches micError() unchanged', async () => {
  let refused = null;
  try { await C.voiceOpenMicStream({ mediaDevices: { getUserMedia: async () => { throw err('NotAllowedError', 'Permission denied'); } } }, { deviceId: 'bt-1' }); } catch (e) { refused = e; }
  assert.strictEqual(refused.voiceMicCapture, true);
  assert.strictEqual(desktopVoice().voiceMicError(refused), 'GUIDE:NotAllowedError');
  // the Use path gives c.micError() to voiceMicError (source); micError passes it on as it is (ui-voice-call)
  assert.match(app, /if \(err\) hubToast\(voiceMicError\(err\), 10000\);/);
  // anything not from the capture keeps its words, whatever its name; nothing at all keeps the old fallback
  assert.strictEqual(desktopVoice().voiceMicError(err('NotAllowedError', 'play() failed')), 'Microphone: play() failed');
  assert.strictEqual(desktopVoice().voiceMicError(null), 'Microphone: could not open it');
});
