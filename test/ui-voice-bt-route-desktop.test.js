'use strict';
// Call sound through the car, computer layout (app.js): the microphone choice reaches the VAD, the route words of the call bar's microphone line, the plain line
// once per call, the call's outputs made again once the microphone is open (voiceCallOutputsRenew, run against fakes), and the Sound route block.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const LL = require('../lib/ui-voice-call');

function between(a, b) {
  const i = app.indexOf(a), j = app.indexOf(b, i + a.length);
  assert.ok(i > 0 && j > i, 'found ' + a);
  return app.slice(i, j);
}
const routeBlock = () => between('    // ── Call sound route:', '    // ── Wake phrase standby');
const soundBlock = () => between('    // Sound route (Settings, Voices,', '    // Message rendering\n');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The call's route functions run against fakes. Names the page provides are passed in.
function makeRoute(o = {}) {
  const log = { toasts: [], moved: [], loud: 0, made: [], timeouts: [], posts: [] };
  class Ctx {
    constructor() { this.state = 'suspended'; this.n = Ctx.n = (Ctx.n || 0) + 1; log.made.push(this); }
    resume() { this.state = 'running'; return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }
  const bar = { textContent: '' };
  const S = { call: { id: 'c' }, vad: null, thinking: null, keepAlive: null, chatId: 'c1', micLabel: 'Speakerphone', micLost: false, micLine: '', route: null, routeSeen: 0, outputsRenewed: 0, renewPending: false, renewing: false, renewTimer: null };
  Object.assign(S, o.S || {});
  const voicePlay = { token: 0, ctx: new Ctx(), source: null, btn: null, busy: 0 };
  const win = { AudioContext: o.noAC ? undefined : Ctx, speechSynthesis: { speaking: false } };
  const src = routeBlock().replace(/^[\s\S]*?(?=    function voiceMicChoiceId)/, '');
  const make = new Function('voiceCallS', 'voicePlay', 'window', 'navigator', 'voiceIsIOSNav', 'voiceIsAndroidNav', 'voiceById', 'voiceMicLineText', 'hubToast', 'voiceLoudApply', 'voicePrefsNow', 'setTimeout', 'voiceCallApi', 'Date', 'clearTimeout',
    src + '\nreturn { voiceRenewApplies, voiceMicChoiceId, voiceRouteSuffix, voiceCallVadFor, voiceCallOnRoute, voiceCallOnMicChange, voiceCallSounding, voiceCallOutputsRenew, VOICE_ROUTE_PLAIN_LINE, voiceRouteReadyMake, voiceRouteDone, voiceRouteSettle, voiceRouteWait, voiceRouteReport, voiceRouteReportFirst };');
  const api = make(S, voicePlay, win, { userAgent: o.android === false ? 'Mozilla/5.0 (X11; Linux x86_64)' : 'Mozilla/5.0 (Linux; Android 14; Pixel Fold)' }, () => !!o.ios, require('../lib/ui-voice').voiceIsAndroidNav, () => bar, (i) => 'Microphone: ' + (i.label || 'default'), (t, ms) => log.toasts.push([t, ms]),
    () => { log.loud++; }, () => ({ micDevice: o.choice || undefined }), (f, ms) => { log.timeouts.push({ f, ms }); return o.holdTimers ? (o.ids ? log.timeouts.length : 0) : setTimeout(f, ms); },
    (url, body) => { log.posts.push({ url, body }); return o.postFails ? Promise.reject(new Error('offline')) : Promise.resolve({ ok: true }); }, o.Date || Date, (id) => { (log.cleared = log.cleared || []).push(id); });
  return { api, S, voicePlay, win, log, bar, Ctx };
}

test('voiceCreateVad gets micChoice in voiceCallStart; voiceMicChoiceId reads prefs.micDevice', () => {
  const start = between('    async function voiceCallStart(chatId)', '    function voiceCallSseMood');
  assert.match(start, /voiceCreateVad\(\{[^\n]*micChoice: voiceMicChoiceId/);
  assert.match(start, /voiceCreateVad\(\{[^\n]*bluetoothFirst: voiceIsAndroidNav\(navigator\)/);
  assert.match(start, /voiceCallVadFor\(vad\)/);
  assert.strictEqual(makeRoute({ choice: { id: 'dev-9', label: 'Headset' } }).api.voiceMicChoiceId(), 'dev-9');
  assert.strictEqual(makeRoute().api.voiceMicChoiceId(), null);
});

test('route words after the microphone name', () => {
  const { api } = makeRoute();
  assert.strictEqual(api.voiceRouteSuffix({ bluetooth: true }), ' · car or Bluetooth');
  assert.strictEqual(api.voiceRouteSuffix({ bluetooth: false, bluetoothListed: true, chosen: null }), ' · a car or Bluetooth device is connected but not used');
  assert.strictEqual(api.voiceRouteSuffix({ bluetooth: false, bluetoothListed: true, chosen: 'x' }), '');
  assert.strictEqual(api.voiceRouteSuffix({ fellBack: true }), ' · the chosen microphone is not available');
  assert.strictEqual(api.voiceRouteSuffix(null), '');
  assert.match(between('          mic: (info) =>', 'micLost: (on)'), /voiceMicLineText\(info\) \+ voiceRouteSuffix\(voiceCallS\.route\)/);
});

test('the controller does not pass onRoute: the page adds it to vad.start, and the route words reach the bar', () => {
  const t = makeRoute();
  const got = [];
  const vad = { start: (h) => { got.push(h); return Promise.resolve(); } };
  t.S.vad = vad;
  const view = t.api.voiceCallVadFor(vad);
  const passed = [];
  view.start({ onMicInfo: () => passed.push('info'), onMicChange: (ev) => passed.push(ev.reason) });
  assert.strictEqual(typeof got[0].onRoute, 'function');
  assert.strictEqual(typeof got[0].onMicInfo, 'function');
  got[0].onMicChange({ ok: true, changed: false, reason: 'x' });
  assert.deepStrictEqual(passed, ['x']);
  got[0].onRoute({ label: 'Speakerphone', bluetooth: false, bluetoothListed: true, chosen: null });
  assert.strictEqual(t.bar.textContent, 'Microphone: Speakerphone · a car or Bluetooth device is connected but not used');
  assert.strictEqual(t.S.route.bluetoothListed, true);
});

test('the plain line comes once per call', () => {
  const t = makeRoute({ ios: true });
  const vad = { start() {} }; t.S.vad = vad;
  const r = { label: 'Speakerphone', bluetooth: false, bluetoothListed: true, chosen: null };
  t.api.voiceCallOnRoute(vad, r); t.api.voiceCallOnRoute(vad, r);
  assert.strictEqual(t.log.toasts.length, 1);
  assert.strictEqual(t.log.toasts[0][0], 'Your car or Bluetooth device is connected, but this call is using the phone. Voice settings → Sound route can switch it.');
  assert.strictEqual(t.log.toasts[0][1], 5000);
  const u = makeRoute({ ios: true }); u.S.vad = vad;
  u.api.voiceCallOnRoute(vad, { bluetooth: true, bluetoothListed: true }); u.api.voiceCallOnRoute(vad, { bluetooth: false, bluetoothListed: true, chosen: 'x' });
  assert.strictEqual(u.log.toasts.length, 0);
});

test('voiceCallOutputsRenew: a new reply context, the keep-alive moves, the old one closes 300 ms later; counted', async () => {
  const t = makeRoute();
  const old = t.voicePlay.ctx;
  t.S.keepAlive = { moveTo: (c) => t.log.moved.push(c) };
  assert.strictEqual(await t.api.voiceCallOutputsRenew(), true);
  assert.notStrictEqual(t.voicePlay.ctx, old);
  assert.strictEqual(t.voicePlay.ctx.state, 'running');
  assert.deepStrictEqual(t.log.moved, [t.voicePlay.ctx]);
  assert.strictEqual(t.log.loud, 1);
  assert.strictEqual(t.S.outputsRenewed, 1);
  assert.strictEqual(old.state, 'suspended', 'the old context is still open right after the switch');
  await wait(380);
  assert.strictEqual(old.state, 'closed');
  assert.strictEqual(t.voicePlay.ctx.state, 'running');
});

test('voiceCallOutputsRenew is not run on iOS and never cuts a sentence', async () => {
  const ios = makeRoute({ ios: true });
  assert.strictEqual(await ios.api.voiceCallOutputsRenew(), false);
  assert.strictEqual(ios.log.made.length, 1);
  const t = makeRoute();
  const old = t.voicePlay.ctx;
  t.voicePlay.source = {};   // a sentence plays
  assert.strictEqual(await t.api.voiceCallOutputsRenew(), false);
  assert.strictEqual(t.voicePlay.ctx, old); assert.strictEqual(t.S.renewPending, true); assert.strictEqual(t.S.outputsRenewed, 0);
  t.voicePlay.source = null;
  await wait(1100);   // the one-second check runs it
  assert.strictEqual(t.S.outputsRenewed, 1); assert.strictEqual(t.S.renewPending, false); assert.notStrictEqual(t.voicePlay.ctx, old);
  const b = makeRoute(); b.voicePlay.busy = 1;   // a playback between two sentences
  assert.strictEqual(await b.api.voiceCallOutputsRenew(), false); assert.strictEqual(b.S.renewPending, true);
  clearTimeout(b.S.renewTimer);
});

test('the first route renews once; a changed microphone renews again; an unchanged one does not', async () => {
  const t = makeRoute();
  const vad = { start() {} }; t.S.vad = vad;
  t.api.voiceCallOnRoute(vad, { bluetooth: true, bluetoothListed: true });
  await wait(20);
  assert.strictEqual(t.S.outputsRenewed, 1);
  t.api.voiceCallOnRoute(vad, { bluetooth: true, bluetoothListed: true });   // a later route report alone does nothing
  await wait(20);
  assert.strictEqual(t.S.outputsRenewed, 1);
  t.api.voiceCallOnMicChange(vad, { ok: true, changed: false });
  t.api.voiceCallOnMicChange(vad, { ok: false, changed: true });
  await wait(20);
  assert.strictEqual(t.S.outputsRenewed, 1);
  t.api.voiceCallOnMicChange(vad, { ok: true, changed: true });
  await wait(20);
  assert.strictEqual(t.S.outputsRenewed, 2);
});

test('a failure leaves the call as it was; no AudioContext: nothing happens', async () => {
  const t = makeRoute();
  t.S.keepAlive = { moveTo() { throw new Error('boom'); } };
  assert.strictEqual(await t.api.voiceCallOutputsRenew(), true);   // the keep-alive failing does not undo the switch
  const n = makeRoute({ noAC: true }); const old = n.voicePlay.ctx;
  assert.strictEqual(await n.api.voiceCallOutputsRenew(), false);
  assert.strictEqual(n.voicePlay.ctx, old);
});

test('every user of the reply context reads it when it plays; the playback count and the thinking sound report busy', () => {
  assert.match(app, /voicePlay\.busy\+\+;/);
  assert.match(app, /voicePlay\.busy = Math\.max\(0, voicePlay\.busy - 1\);/);
  assert.match(app, /busy\(\) \{ return on; \}/);
  assert.match(app, /voiceLinkTone\(voicePlay\.ctx, up\)/);
  const hook = between('window.__voiceBt = {', ';   // read-only hooks for the browser proof');
  assert.match(hook, /outputsRenewed: \(\) => S\.outputsRenewed \|\| 0/);
});

test('the Sound route block is in Settings and in the chat voice panel, below the Car or Bluetooth check', () => {
  const car = app.indexOf("h += row('Car or Bluetooth check'"), route = app.indexOf("h += row('Sound route', voiceRouteBlockHtml());");
  assert.ok(car > 0 && route > car && route < app.indexOf("h += row('Replies'"));
  const pop = app.indexOf('data-vp="car" id="${id(\'car\')}"'), popRoute = app.indexOf('Sound route</div>${voiceRouteBlockHtml()}');
  assert.ok(pop > 0 && popRoute > pop && popRoute < app.indexOf('${voiceWakeRowsHtml(chatId)}${links.bottom}'))   // the member line follows the wake rows (voice entry);
  const html = soundBlock();
  assert.match(html, /data-route="list">Sound devices</);
  assert.match(html, /data-route="test">Test sound</);
  assert.ok(html.includes("On Android the call's sound follows the microphone chosen here.") || html.includes("On Android the call\\'s sound follows the microphone chosen here."));
});

// The Sound route functions run against a tiny DOM.
function makeDom(o = {}) {
  const boxes = [], outs = [];
  const mk = (tag) => { const e = { tag, children: [], dataset: {}, style: {}, _text: '', appendChild(c) { e.children.push(c); return c; }, set textContent(v) { e._text = v; if (v === '') e.children = []; }, get textContent() { return e._text + e.children.map((c) => c.textContent).join(''); } }; return e; };
  const doc = { createElement: mk, createTextNode: (t) => ({ textContent: t }), querySelectorAll: (sel) => (sel === '.voice-route-list' ? boxes : sel === '.voice-route-out' ? outs : []) };
  outs.push(mk('span')); boxes.push(mk('div'));
  const saved = []; let prefs = Object.assign({}, o.prefs || {});
  const S = { call: o.call || null, vad: o.vad || null };
  const toasts = [], opened = [];
  const src = soundBlock().replace(/^[\s\S]*?(?=    const VOICE_ROUTE_NEARBY_LINE)/, '').replace(/    document\.addEventListener\('click'[\s\S]*$/, '');
  const make = new Function('document', 'voiceCallS', 'voicePrefsNow', 'voiceSavePrefs', 'localStorage', 'hubToast', 'voiceRoom', 'voiceRec', 'voiceTest', 'navigator', 'voiceOpenMicStream', 'voiceAudioRoutes', 'voiceMicError', 'voiceMicChoiceId', 'window', 'setTimeout',
    'let voicePrefsCache = null;\n' + src + '\nreturn { voiceRouteList, voiceRouteUse, voiceRouteTest, voiceRoutePaint, voiceRouteUi };');
  const nav = o.nav || { mediaDevices: { enumerateDevices: async () => o.list || [] } };
  const api = make(doc, S, () => prefs, (st, p) => { saved.push(p); prefs = p; }, {}, (t) => toasts.push(t),
    { active: false }, { chatId: null, busy: false, guard: { pending: false } }, { mic: null, guard: { pending: false } }, nav,
    async (n, op) => { opened.push(op === undefined ? 'open' : op); return { stream: { getTracks: () => [{ stop() { opened.push('stopped'); } }] } }; }, LL.voiceAudioRoutes,
    () => 'mic error', () => (prefs.micDevice ? prefs.micDevice.id : null), { AudioContext: o.AC }, setTimeout);
  return { api, boxes, outs, saved, toasts, opened, S, prefs: () => prefs };
}

test('Use saves micDevice and calls useMic during a call; Automatic saves none', async () => {
  const used = [];
  const vad = { useMic: async (id) => { used.push(id); return true; }, routes: async () => ({ inputs: [], outputs: [], bluetoothInput: null }) };
  const d = makeDom({ call: {}, vad });
  await d.api.voiceRouteUse('dev-1', 'Bluetooth headset');
  assert.deepStrictEqual(d.prefs().micDevice, { id: 'dev-1', label: 'Bluetooth headset' });
  assert.deepStrictEqual(used, ['dev-1']);
  await d.api.voiceRouteUse('', '');
  assert.strictEqual(d.prefs().micDevice, undefined);
  assert.deepStrictEqual(used, ['dev-1', null]);
  const e = makeDom({ prefs: { micDevice: { id: 'a', label: 'A' }, mode: 'tap' } });
  await e.api.voiceRouteUse('', '');
  assert.strictEqual(e.prefs().micDevice, undefined); assert.strictEqual(e.prefs().mode, 'tap');
});

test('Use during a call: the Sound route block closed while the permission was pending, the same call goes on, refused: no toast, no routes published', async () => {
  const refused = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  let listed = 0;
  const routes = async () => { listed++; return { inputs: [{ id: 'x', label: 'X' }], outputs: [], bluetoothInput: null }; };
  let d = null;
  d = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => { d.boxes[0].isConnected = false; return false; }, routes } });   // Settings closed
  await d.api.voiceRouteUse('dev-1', 'Bluetooth headset');
  assert.deepStrictEqual(d.toasts, []);
  assert.strictEqual(listed, 0, 'no refresh started');
  assert.strictEqual(d.api.voiceRouteUi.routes, null);
  // closed while the refreshed list was being read: it is not published
  let e = null;
  const slow = async () => { e.boxes[0].isConnected = false; return { inputs: [{ id: 'y', label: 'Y' }], outputs: [], bluetoothInput: null }; };
  e = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => true, routes: slow } });
  await e.api.voiceRouteUse('dev-1', 'x');
  assert.strictEqual(e.api.voiceRouteUi.routes, null);
  // a hidden voice panel counts as closed
  let h = null;
  h = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => { h.boxes[0].closest = (s) => (s === '[hidden]' ? {} : null); return false; }, routes } });
  await h.api.voiceRouteUse('dev-1', 'x');
  assert.deepStrictEqual(h.toasts, []);
  // a second Use while the first is pending: only the latest speaks
  let resolveFirst = null;
  const two = makeDom({ call: { micError: () => refused }, vad: { useMic: (id) => (id === 'a' ? new Promise((r) => { resolveFirst = r; }) : Promise.resolve(false)), routes } });
  const first = two.api.voiceRouteUse('a', 'A');
  await two.api.voiceRouteUse('b', 'B');
  resolveFirst(false); await first;
  assert.deepStrictEqual(two.toasts, ['mic error'], 'one notice, from the latest Use');
});

test('Use during a call: its picker closed AND reopened (a new block) before either await settles: no old notice, no old list in the new picker', async () => {
  const refused = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  const reopen = (d) => { const old = d.boxes[0]; old.isConnected = false; d.boxes[0] = { children: [], isConnected: true }; return old; };   // Settings / the panel build a new block
  // before useMic settles
  let d = null;
  d = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => { reopen(d); return false; }, routes: async () => ({ inputs: [{ id: 'z', label: 'Z' }], outputs: [] }) } });
  const from = d.boxes[0];
  await d.api.voiceRouteUse('dev-1', 'Bluetooth headset', from);
  assert.deepStrictEqual(d.toasts, []);
  assert.strictEqual(d.api.voiceRouteUi.routes, null);
  // before the refreshed list settles
  let e = null;
  e = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => true, routes: async () => { reopen(e); return { inputs: [{ id: 'z', label: 'Z' }], outputs: [] }; } } });
  await e.api.voiceRouteUse('dev-1', 'x', e.boxes[0]);
  assert.strictEqual(e.api.voiceRouteUi.routes, null);
  // the same block still open: the notice and the list as before
  const o = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => false, routes: async () => ({ inputs: [{ id: 'z', label: 'Z' }], outputs: [] }) } });
  await o.api.voiceRouteUse('dev-1', 'x', o.boxes[0]);
  assert.deepStrictEqual(o.toasts, ['mic error']);
  assert.ok(o.api.voiceRouteUi.routes && o.api.voiceRouteUi.routes.inputs.length === 1);
  // wiring: the click passes the block it came from
  assert.ok(app.includes("voiceRouteUse(t.dataset.id || '', t.dataset.label || '', t.closest('.voice-route'))"));
});

// voicePopClose() runs on any click outside a voice panel (and on Escape), also in Settings with no panel open: it must not cancel a pending Use.
function popClose(d) {
  const src = between('function voicePopClose() {', 'function voicePopToggle(');
  const doc = { querySelectorAll: () => [] };
  return new Function('voiceRouteUi', 'document', src + '\nreturn voicePopClose;')(d.api.voiceRouteUi, doc);
}
test('Use in still-open Settings, then a click elsewhere in Settings before the microphone change settles: the refusal notice still shows', async () => {
  const refused = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  let d = null;
  d = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => { popClose(d)(); return false; }, routes: async () => ({ inputs: [], outputs: [] }) } });
  await d.api.voiceRouteUse('dev-1', 'Bluetooth headset', d.boxes[0]);
  assert.deepStrictEqual(d.toasts, ['mic error']);
});
test('Use in still-open Settings, then a click elsewhere in Settings before the refreshed list settles: the list is still painted', async () => {
  let d = null;
  d = makeDom({ call: { micError: () => null }, vad: { useMic: async () => true, routes: async () => { popClose(d)(); return { inputs: [{ id: 'z', label: 'Z' }], outputs: [] }; } } });
  await d.api.voiceRouteUse('dev-1', 'x', d.boxes[0]);
  assert.ok(d.api.voiceRouteUi.routes && d.api.voiceRouteUi.routes.inputs.length === 1);
});

test('Use during a call: a refused device change shows the reason for 10 s at once (PR #170 review); not when it opened or the call ended', async () => {
  const refused = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  const routes = async () => ({ inputs: [], outputs: [], bluetoothInput: null });
  const d = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => false, routes } });
  await d.api.voiceRouteUse('dev-1', 'Bluetooth headset');
  assert.deepStrictEqual(d.toasts, ['mic error'], 'voiceMicError(the call\'s micError())');
  const th = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => { throw new Error('boom'); }, routes } });
  await th.api.voiceRouteUse('dev-1', 'x');
  assert.deepStrictEqual(th.toasts, ['mic error']);
  const ok = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => true, routes } });
  await ok.api.voiceRouteUse('dev-1', 'x');
  assert.deepStrictEqual(ok.toasts, []);
  const none = makeDom({ call: { micError: () => null }, vad: { useMic: async () => false, routes } });
  await none.api.voiceRouteUse('dev-1', 'x');
  assert.deepStrictEqual(none.toasts, []);
  let gone = null;
  gone = makeDom({ call: { micError: () => refused }, vad: { useMic: async () => { gone.S.call = { micError: () => refused }; return false; }, routes } });
  await gone.api.voiceRouteUse('dev-1', 'x');
  assert.deepStrictEqual(gone.toasts, [], 'another call now');
  assert.match(app, /if \(err\) hubToast\(voiceMicError\(err\), 10000\);/, 'the 10-second guidance');
});

test('the list: Automatic first, in use / Bluetooth / chosen marks, the Nearby devices line only without a Bluetooth input', async () => {
  assert.strictEqual(typeof LL.voiceAudioRoutes, 'function', 'the library has voiceAudioRoutes');
  const routes = LL.voiceAudioRoutes([{ kind: 'audioinput', deviceId: 'default', label: 'Default' }, { kind: 'audioinput', deviceId: 's', label: 'Speakerphone' }, { kind: 'audioinput', deviceId: 'b', label: 'Bluetooth headset' }, { kind: 'audiooutput', deviceId: 'default', label: 'Default' }], 's');
  const d = makeDom({ call: {}, vad: { routes: async () => routes }, prefs: { micDevice: { id: 'b', label: 'Bluetooth headset' } } });
  await d.api.voiceRouteList();
  const text = d.boxes[0].textContent;
  assert.match(text, /^Automatic \(car or Bluetooth first\) Use/);
  assert.match(text, /Speakerphone · in use Use/);
  assert.match(text, /Bluetooth headset · Bluetooth · chosen Use/);
  assert.ok(!/Default/.test(text), 'pseudo entries are skipped');
  assert.ok(!text.includes('Nearby devices'));
  const none = makeDom({ call: {}, vad: { routes: async () => LL.voiceAudioRoutes([{ kind: 'audioinput', deviceId: 's', label: 'Speakerphone' }], 's') } });
  await none.api.voiceRouteList();
  assert.ok(none.boxes[0].textContent.includes('No car or Bluetooth microphone is visible to the browser. If one is connected: Android Settings → Apps → Chrome → Permissions → Nearby devices → Allow, then start the call again.'));
});

test('without microphone permission the list opens the microphone once and lets it go', async () => {
  let calls = 0;
  const nav = { mediaDevices: { enumerateDevices: async () => (calls++ ? [{ kind: 'audioinput', deviceId: 'x', label: 'Speakerphone' }] : [{ kind: 'audioinput', deviceId: 'x', label: '' }]) } };
  const d = makeDom({ nav });
  await d.api.voiceRouteList();
  assert.deepStrictEqual(d.opened, ['open', 'stopped']);
  assert.match(d.boxes[0].textContent, /Speakerphone/);
});

test('Test sound opens the microphone first, then the context, plays two beeps, and lets both go; not during a call', async () => {
  const order = [];
  class AC {
    constructor() { order.push('context'); this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    close() { order.push('closed'); return Promise.resolve(); }
    createOscillator() { const f = { value: 0 }; return { frequency: f, connect() {}, start() { order.push('beep' + f.value); }, stop() {} }; }
    createGain() { return { gain: {}, connect() {} }; }
  }
  const t = makeDom({ AC, prefs: { micDevice: { id: 'b', label: 'B' } } });
  const push = t.opened.push.bind(t.opened); t.opened.push = (v) => { order.push('mic'); return push(v); };
  await t.api.voiceRouteTest();
  assert.deepStrictEqual(order.slice(0, 4), ['mic', 'context', 'beep440', 'beep660']);
  assert.ok(order.includes('closed'));
  assert.ok(order.includes('mic') && t.opened.includes('stopped'));
  assert.deepStrictEqual(t.opened[0], { deviceId: 'b' });
  assert.ok(t.outs[0].textContent.startsWith('Where did you hear it? In the car: calls will be heard there too. On the phone: choose the car above, or check Nearby devices.'));
  const call = makeDom({ AC, call: {} });
  await call.api.voiceRouteTest();
  assert.strictEqual(call.outs[0].textContent, 'Not during a call.');
});

// ── review r1 ──
test('renewal only on Android (user agent, or a device list that looks like Chrome Android\'s); iOS never', async () => {
  const d = makeRoute({ android: false });
  assert.strictEqual(await d.api.voiceCallOutputsRenew(), false); assert.strictEqual(d.log.made.length, 1, 'a plain desktop: nothing is made');
  d.S.route = { label: 'Built-in microphone', bluetoothListed: false };
  assert.strictEqual(d.api.voiceRenewApplies(), false);
  for (const route of [{ label: 'Speakerphone' }, { label: 'Headset earpiece' }, { label: 'Wired headset' }, { label: 'USB audio' }, { label: 'Bluetooth headset' }]) {
    d.S.route = route; assert.strictEqual(d.api.voiceRenewApplies(), true, JSON.stringify(route));
  }
  d.S.route = { label: 'x', bluetoothListed: true };   // r2 FU1: a listed Bluetooth input alone does not make it Android
  assert.strictEqual(d.api.voiceRenewApplies(), false);
  d.S.route = { label: 'Speakerphone (2)' };
  assert.strictEqual(d.api.voiceRenewApplies(), false, 'only the exact names');
  const i = makeRoute({ ios: true }); i.S.route = { label: 'Speakerphone', bluetoothListed: true };
  assert.strictEqual(i.api.voiceRenewApplies(), false);
});

test('a route whose deviceId differs from the previous one renews again; the same id does not; a mic change before the first route does not', async () => {
  const t = makeRoute();
  const vad = { start() {} }; t.S.vad = vad;
  t.api.voiceCallOnMicChange(vad, { ok: true, changed: true });   // before the first route
  await wait(20); assert.strictEqual(t.S.outputsRenewed, 0);
  t.api.voiceCallOnRoute(vad, { deviceId: 'spk', label: 'Speakerphone' }); await wait(20);
  assert.strictEqual(t.S.outputsRenewed, 1);
  t.api.voiceCallOnRoute(vad, { deviceId: 'spk', label: 'Speakerphone' }); await wait(20);
  assert.strictEqual(t.S.outputsRenewed, 1, 'same microphone');
  t.api.voiceCallOnRoute(vad, { deviceId: 'bt', label: 'Bluetooth headset', bluetooth: true }); await wait(20);
  assert.strictEqual(t.S.outputsRenewed, 2, 'the microphone moved to the car');
});

test('F3: a context that is not running after the cap is closed, the old one stays, and it is tried again; at most 5 tries', async () => {
  const t = makeRoute();
  t.Ctx.prototype.resume = function () { return Promise.resolve(); };   // never reaches running
  const old = t.voicePlay.ctx; old.state = 'running';
  assert.strictEqual(await t.api.voiceCallOutputsRenew(), false);
  assert.strictEqual(t.voicePlay.ctx, old); assert.strictEqual(t.S.outputsRenewed, 0);
  assert.strictEqual(t.S.renewPending, true);
  assert.strictEqual(t.log.made[1].state, 'closed', 'the fresh one is closed');
  clearTimeout(t.S.renewTimer); t.S.renewTimer = null;
  for (let i = 0; i < 6; i++) await t.api.voiceCallOutputsRenew();
  assert.strictEqual(t.S.renewPending, false, 'stopped trying');
  const made = t.log.made.length;
  assert.strictEqual(t.S.renewFails, 5);
  assert.ok(made <= 7, 'no endless tries: ' + made);
  clearTimeout(t.S.renewTimer);
});

test('F4: a trigger during an active renewal sets renewPending and the retry timer; renewing is cleared only by its own call', async () => {
  const t = makeRoute();
  const first = t.api.voiceCallOutputsRenew();
  assert.strictEqual(t.S.renewing, t.S.call);
  assert.strictEqual(await t.api.voiceCallOutputsRenew(), false);
  assert.strictEqual(t.S.renewPending, true); assert.ok(t.S.renewTimer, 'a retry is scheduled');
  clearTimeout(t.S.renewTimer); t.S.renewTimer = null;
  await first;
  assert.strictEqual(t.S.renewing, false);
  // a renewal of an earlier call ending does not clear the flag of the current one
  const u = makeRoute(); const oldCall = u.S.call;
  const p = u.api.voiceCallOutputsRenew();
  u.S.call = { id: 'c2' }; u.S.renewing = u.S.call;
  await p;
  assert.strictEqual(u.S.renewing, u.S.call, 'the new call keeps its own flag');
});

test('the thinking sound counts as sounding: a renewal waits', async () => {
  const t = makeRoute(); t.S.thinking = { busy: () => true };
  assert.strictEqual(await t.api.voiceCallOutputsRenew(), false); assert.strictEqual(t.S.renewPending, true); assert.strictEqual(t.log.made.length, 1);
  clearTimeout(t.S.renewTimer);
});

// ── review r2 ──
test('r2 FU3: the failure count starts again when the microphone\'s deviceId changes', async () => {
  const t = makeRoute({ S: { renewFails: 5 } });
  const vad = { start() {} }; t.S.vad = vad;
  t.api.voiceCallOnRoute(vad, { deviceId: 'a', label: 'Speakerphone' }); await wait(20);
  assert.strictEqual(t.S.renewFails, 0, 'the first microphone is a new device too');
  t.S.renewFails = 5;
  t.api.voiceCallOnRoute(vad, { deviceId: 'a', label: 'Speakerphone' }); await wait(20);
  assert.strictEqual(t.S.renewFails, 5, 'the same microphone: no fresh tries');
  t.api.voiceCallOnRoute(vad, { deviceId: 'b', label: 'Bluetooth headset', bluetooth: true }); await wait(20);
  assert.strictEqual(t.S.renewFails, 0); assert.strictEqual(t.S.outputsRenewed, 2, 'the first route renewed, and the move renews again');
});

test('r2 B: Android: the call has a pending routeReady; iOS and other browsers have none', () => {
  const a = makeRoute({ holdTimers: true }); a.S.callStartedAt = Date.now(); a.api.voiceRouteReadyMake();
  assert.strictEqual(a.S.routeDone, false);
  assert.ok(a.api.voiceRouteWait(), 'a sentence waits');
  const i = makeRoute({ ios: true }); i.S.callStartedAt = Date.now(); i.api.voiceRouteReadyMake();
  assert.strictEqual(i.S.routeDone, true); assert.strictEqual(i.api.voiceRouteWait(), null);
  const d = makeRoute({ android: false }); d.S.callStartedAt = Date.now(); d.api.voiceRouteReadyMake();
  assert.strictEqual(d.S.routeDone, true); assert.strictEqual(d.api.voiceRouteWait(), null);
});

test('r2 B / r3: the wait is bounded: 2500 ms from the first sentence that waited; none once that has passed or when no call is up', async () => {
  const t = makeRoute({ holdTimers: true }); t.S.callStartedAt = Date.now() - 1000; t.api.voiceRouteReadyMake();
  const w = t.api.voiceRouteWait();
  const tm = t.log.timeouts[t.log.timeouts.length - 1];
  assert.ok(tm.ms <= 2500 && tm.ms > 2400, 'the whole window from the first sentence: ' + tm.ms);
  tm.f(); await w;
  assert.strictEqual(t.S.routeDone, false);
  t.S.routeWaitFrom = Date.now() - 2600;
  assert.strictEqual(t.api.voiceRouteWait(), null);
  t.S.call = null;
  assert.strictEqual(t.api.voiceRouteWait(), null, 'outside a call');
});

test('r3 BLOCK 1: a slow start does not use the wait up: the first sentence asked 3 s after the call began still waits; the next waits only for the rest', async () => {
  const t = makeRoute({ holdTimers: true }); t.S.callStartedAt = Date.now() - 3000; t.api.voiceRouteReadyMake();
  const w1 = t.api.voiceRouteWait();
  assert.ok(w1, 'the first sentence waits although the call began 3 s ago');
  const t1 = t.log.timeouts[t.log.timeouts.length - 1];
  assert.ok(t1.ms <= 2500 && t1.ms > 2400, 'a whole window: ' + t1.ms);
  await wait(80);
  const w2 = t.api.voiceRouteWait();
  assert.ok(w2, 'the second sentence waits too');
  const t2 = t.log.timeouts[t.log.timeouts.length - 1];
  assert.ok(t2.ms < t1.ms - 50 && t2.ms > 2300, 'only the rest of the same window: ' + t1.ms + ' then ' + t2.ms);
  t.S.routeWaitFrom = Date.now() - 2600;
  assert.strictEqual(t.api.voiceRouteWait(), null, 'a sentence after the window plays at once');
  const n = makeRoute({ android: false }); n.S.callStartedAt = Date.now() - 3000; n.api.voiceRouteReadyMake();
  assert.strictEqual(n.api.voiceRouteWait(), null, 'not Android: never waits');
});

test('r3 BLOCK 2: call A\'s renewal finishing after call B started does not settle B\'s gate', async () => {
  const t = makeRoute({ holdTimers: true }); const callA = { id: 'A' }; t.S.call = callA; t.api.voiceRouteReadyMake();
  const vadA = { start() {} }; t.S.vad = vadA;
  // A's renewal is in flight when a new call starts (the new call has a new gate and a new Ctx never settled)
  let resume; const slow = new t.Ctx(); slow.resume = () => new Promise((r) => { resume = () => { slow.state = 'running'; r(); }; });
  t.win.AudioContext = function () { return slow; };
  t.api.voiceCallOnRoute(vadA, { deviceId: 'spk', label: 'Speakerphone' }); await wait(10);
  const callB = { id: 'B' }; t.S.call = callB; t.S.vad = null; t.S.renewing = false; t.S.renewPending = false; t.S.routeSeen = 0; t.api.voiceRouteReadyMake();
  assert.strictEqual(t.S.routeDone, false);
  resume(); await wait(30);
  assert.strictEqual(t.S.routeDone, false, 'A finishing did not settle B\'s gate');
  assert.strictEqual(t.api.voiceRouteWait() !== null, true, 'B\'s first sentences still wait');
  // the call's own settle still works
  t.api.voiceRouteSettle(callB); assert.strictEqual(t.S.routeDone, true);
});

test('r2 B: the first renewal finishing settles routeReady; a deferred one keeps it waiting; the call ending settles it', async () => {
  const t = makeRoute(); t.S.callStartedAt = Date.now(); t.api.voiceRouteReadyMake();
  const vad = { start() {} }; t.S.vad = vad;
  let woke = false; t.api.voiceRouteWait().then(() => { woke = true; });
  await wait(5); assert.strictEqual(woke, false);
  t.api.voiceCallOnRoute(vad, { deviceId: 'spk', label: 'Speakerphone' }); await wait(30);
  assert.strictEqual(t.S.outputsRenewed, 1); assert.strictEqual(t.S.routeDone, true); assert.strictEqual(woke, true);
  const d = makeRoute({ holdTimers: true }); d.S.callStartedAt = Date.now(); d.api.voiceRouteReadyMake(); d.voicePlay.busy = 1;   // a sentence sounds
  const vd = { start() {} }; d.S.vad = vd;
  d.api.voiceCallOnRoute(vd, { deviceId: 'spk', label: 'Speakerphone' }); await wait(30);
  assert.strictEqual(d.S.renewPending, true); assert.strictEqual(d.S.routeDone, false, 'deferred: still waiting');
  d.api.voiceRouteDone(); assert.strictEqual(d.S.routeDone, true);
  const n = makeRoute({ android: false }); n.S.callStartedAt = Date.now(); n.api.voiceRouteReadyMake();
  assert.strictEqual(n.S.routeDone, true, 'not applicable: ready at once');
});

test('r2 B: voiceSpeakText waits for the first route during a call before it plays; a stop during the wait plays nothing; no wait outside a call', async () => {
  const src = between('    async function voiceSpeakText(agent, md, btn', '    document.addEventListener(\'click\'');
  const make = (o) => {
    const log = { hub: 0, waits: 0 };
    const voicePlay = { token: 1, btn: null, busy: 0, pre: null };
    const S = { linkLost: false, call: o.call || null };
    const fn = new Function('voicePlay', 'voiceStopPlayback', 'voiceSpeechText', 'voiceSentences', 'voicePlayState', 'voiceReady', 'voicePlayHub', 'voiceDeviceFallback', 'hubToast', 'voiceCallS', 'voiceRouteWait', 'voicePlayDevice',
      src + '\nreturn voiceSpeakText;')(voicePlay, () => {}, (s) => s, (s) => [s], () => {}, () => true, async () => { log.hub++; }, () => false, () => {}, S, () => { log.waits++; return o.wait ? o.wait() : null; }, async () => {});
    return { fn, log, voicePlay, S };
  };
  // r4: the call that was waiting ended (or another began) during the wait: nothing plays.
  for (const next of [null, { id: 'B' }]) {
    let relC; const gC = new Promise((r) => { relC = r; });
    const c = make({ wait: () => gC, call: { id: 'A' } });
    const pc = c.fn('a', 'Hello.', null, {}); await wait(5);
    c.S.call = next;
    relC(); await pc; assert.strictEqual(c.log.hub, 0, next ? 'another call began during the wait' : 'the call ended during the wait');
  }
  let release; const gate = new Promise((r) => { release = r; });
  const t = make({ wait: () => gate });
  const p = t.fn('a', 'Hello.', null, {}); await wait(5);
  assert.strictEqual(t.log.hub, 0, 'waiting for the route'); assert.strictEqual(t.voicePlay.busy, 0, 'not counted as sounding while it waits, so the renewal can run');
  release(); await p; assert.strictEqual(t.log.hub, 1);
  let rel2; const g2 = new Promise((r) => { rel2 = r; });
  const u = make({ wait: () => g2 });
  const q = u.fn('a', 'Hello.', null, {}); await wait(5);
  u.voicePlay.token = 2;   // a stop
  rel2(); await q; assert.strictEqual(u.log.hub, 0);
  const n = make({});
  await n.fn('a', 'Hello.', null, {}); assert.strictEqual(n.log.hub, 1);
});

test('r2 B: voiceCallStart makes the call\'s routeReady; the call ending settles it', () => {
  assert.match(app, /S\.callStartedAt = Date\.now\(\); if \(typeof voiceRouteReadyMake === 'function'\) voiceRouteReadyMake\(\);/);
  assert.match(between('      S.renewPending = false; S.renewFails = 0; S.route = null;', 'S.call = null; S.vad = null;'), /voiceRouteDone\(\)/);
});

// ── the route report to the hub: names and flags only ──
const RV = () => ({ routes: async () => ({ inputs: [{ id: 'default', label: 'Default', pseudo: true }, { id: 'a', label: 'Car Kit' }, { id: 'b', label: 'Phone mic' }], outputs: [] }) });
const RS = (extra) => ({ call: { id: 'c', callId: 'call-1' }, agent: 'sam', vad: RV(), ...(extra || {}) });
const R1 = { label: 'Car Kit', deviceId: 'a', bluetooth: true, bluetoothListed: true, chosen: 'a', fellBack: false };

test('route report: sent once after the first route settles, with the right body', async () => {
  const t = makeRoute({ S: RS() }); t.api.voiceRouteReadyMake();
  t.api.voiceCallOnRoute(t.S.vad, R1);
  await wait(40);
  assert.strictEqual(t.S.outputsRenewed, 1);
  assert.strictEqual(t.log.posts.length, 1);
  assert.strictEqual(t.log.posts[0].url, '/api/voice/call');
  assert.deepStrictEqual(t.log.posts[0].body, { agent: 'sam', callId: 'call-1', action: 'route', route: { label: 'Car Kit', bluetooth: true, bluetoothListed: true, chosen: true, fellBack: false, renewed: 1, android: true, inputs: ['Car Kit', 'Phone mic'] } });
  t.api.voiceCallOnRoute(t.S.vad, R1);   // the same route again: nothing more
  await wait(40);
  assert.strictEqual(t.log.posts.length, 1);
});

test('route report: also when the renewal is not applicable (not Android), once', async () => {
  const t = makeRoute({ android: false, S: RS() }); t.api.voiceRouteReadyMake();
  t.api.voiceCallOnRoute(t.S.vad, { label: 'Phone mic', deviceId: 'b' });
  await wait(40);
  assert.strictEqual(t.log.posts.length, 1);
  assert.strictEqual(t.log.posts[0].body.route.android, false);
  assert.strictEqual(t.log.posts[0].body.route.renewed, 0);
});

test('route report: again after a later renewal that moved the outputs; not twice within 2 s', async () => {
  let now = 1000000;
  const t = makeRoute({ Date: { now: () => now }, S: RS() }); t.api.voiceRouteReadyMake();
  t.api.voiceCallOnRoute(t.S.vad, R1);
  await wait(40);
  assert.strictEqual(t.log.posts.length, 1);
  now += 500;
  t.api.voiceCallOnRoute(t.S.vad, { ...R1, deviceId: 'b', label: 'Phone mic', bluetooth: false });
  await wait(40);
  assert.strictEqual(t.S.outputsRenewed, 2);
  assert.strictEqual(t.log.posts.length, 1, 'not twice within 2 s');
  now += 3000;
  t.api.voiceCallOnRoute(t.S.vad, { ...R1, deviceId: 'c', label: 'Car Kit', bluetooth: true });
  await wait(40);
  assert.strictEqual(t.S.outputsRenewed, 3);
  assert.strictEqual(t.log.posts.length, 2);
  assert.strictEqual(t.log.posts[1].body.route.renewed, 3);
});

test('route report: a failing POST or a failing device list does not throw; no call id sends nothing', async () => {
  const t = makeRoute({ postFails: true, S: RS({ vad: { routes: async () => { throw new Error('no list'); } }, route: R1 }) });
  await t.api.voiceRouteReport();
  await wait(20);
  assert.strictEqual(t.log.posts.length, 1);
  assert.deepStrictEqual(t.log.posts[0].body.route.inputs, []);
  const t2 = makeRoute({ S: RS({ call: { id: 'c' }, route: R1 }) });
  await t2.api.voiceRouteReport();
  assert.strictEqual(t2.log.posts.length, 0);
});

// ── r5 fixes: the first report waits for the call id; a report dropped by the 2 s limit goes out once at the end of the window; a changed call sends nothing ──
test('r5 first report: the route settles before the call has its id: nothing is posted, the flag stays clear, a 1 s retry sends it once the id arrives', async () => {
  const t = makeRoute({ holdTimers: true, ids: true, S: RS({ call: { id: 'c' }, callStartedAt: Date.now() - 2000 }) }); t.api.voiceRouteReadyMake();
  t.api.voiceCallOnRoute(t.S.vad, R1);
  await wait(40);
  assert.strictEqual(t.S.routeDone, true);
  assert.strictEqual(t.log.posts.length, 0);
  assert.ok(!t.S.routeFirstSent, 'the first report is not used up');
  assert.ok(t.S.routeFirstTimer, 'a retry is waiting');
  const retry = t.log.timeouts[t.S.routeFirstTimer - 1];
  assert.strictEqual(retry.ms, 1000);
  t.S.call.callId = 'call-1';
  retry.f(); await wait(40);
  assert.strictEqual(t.log.posts.length, 1);
  assert.strictEqual(t.log.posts[0].body.callId, 'call-1');
  assert.strictEqual(t.S.routeFirstSent, true);
  t.api.voiceRouteReportFirst(); await wait(20);
  assert.strictEqual(t.log.posts.length, 1);
});

test('r5 first report: no retry once 30 s have passed since the call started', async () => {
  const t = makeRoute({ holdTimers: true, ids: true, Date: { now: () => 100000 }, S: RS({ call: { id: 'c' }, callStartedAt: 100000 - 31000 }) }); t.api.voiceRouteReadyMake();
  t.api.voiceCallOnRoute(t.S.vad, R1);
  await wait(40);
  assert.ok(!t.S.routeFirstTimer, 'no retry after 30 s');
  const u = makeRoute({ holdTimers: true, ids: true, Date: { now: () => 100000 }, S: RS({ call: { id: 'c' }, callStartedAt: 100000 - 29000 }) }); u.api.voiceRouteReadyMake();
  u.api.voiceCallOnRoute(u.S.vad, R1);
  await wait(40);
  assert.ok(u.S.routeFirstTimer, 'at 29 s it still retries');
  assert.strictEqual(t.log.posts.length, 0);
});

test('r5 trailing report: a second report within 2 s goes out once at the end of the window with the latest route', async () => {
  let now = 1000000;
  const t = makeRoute({ holdTimers: true, ids: true, Date: { now: () => now }, S: RS() }); t.api.voiceRouteReadyMake();
  t.api.voiceCallOnRoute(t.S.vad, R1);
  await wait(40);
  assert.strictEqual(t.log.posts.length, 1);
  const before = t.log.timeouts.length;
  now += 500; t.S.route = { ...R1, label: 'Phone mic', bluetooth: false };
  await t.api.voiceRouteReport();
  now += 300; t.S.route = { ...R1, label: 'Speaker', bluetooth: false };
  await t.api.voiceRouteReport(); await wait(20);
  assert.strictEqual(t.log.posts.length, 1);
  assert.strictEqual(t.log.timeouts.length - before, 1, 'one trailing timer per call');
  const tr = t.log.timeouts[t.log.timeouts.length - 1];
  assert.strictEqual(tr.ms, 1505, 'the end of the window');
  now += 1500; tr.f(); await wait(40);
  assert.strictEqual(t.log.posts.length, 2, 'once, not twice');
  assert.strictEqual(t.log.posts[1].body.route.label, 'Speaker');
  assert.strictEqual(t.S.routeTrail, null);
});

test('r5 trailing report: the call ending cancels it', async () => {
  assert.match(between('    function voiceCallTeardown() {', 'S.call = null; S.vad = null;'), /\['routeTrail', 'routeFirstTimer'\][^\n]*clearTimeout\(S\[k\]\)/);
  let now = 1000000;
  const t = makeRoute({ holdTimers: true, ids: true, Date: { now: () => now }, S: RS({ route: R1 }) });
  await t.api.voiceRouteReport(); now += 100; await t.api.voiceRouteReport();
  assert.ok(t.S.routeTrail);
  t.S.call = null; now += 3000; t.log.timeouts[t.log.timeouts.length - 1].f(); await wait(20);
  assert.strictEqual(t.log.posts.length, 1);
});

test('r5 report: a call change while the devices are listed sends nothing', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const t = makeRoute({ S: RS({ vad: { routes: () => gate }, route: R1 }) });
  const p = t.api.voiceRouteReport();
  t.S.call = { id: 'd', callId: 'call-2' };
  release({ inputs: [] }); await p; await wait(20);
  assert.strictEqual(t.log.posts.length, 0);
  const t2 = makeRoute({ S: RS({ vad: { routes: () => gate2() }, route: R1 }) });
  function gate2() { return new Promise((r) => { setTimeout(() => { t2.S.route = null; r({ inputs: [] }); }, 5); }); }
  await t2.api.voiceRouteReport(); await wait(20);
  assert.strictEqual(t2.log.posts.length, 0);
});
