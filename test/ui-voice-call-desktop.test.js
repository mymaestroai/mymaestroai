'use strict';
// Voice phase 2, desktop page (P2): the hands-free call wired into app.js and index.html. Source-level checks, plus the
// call wiring block of app.js run against fakes (a recording stand-in for the controller, so the deps and the event
// feed are checked; the controller itself is tested in test/ui-voice-call.test.js).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('app.js');

// The shared device helpers of the library (the real ones) and the page's own voiceMarkDeviceChanged, taken from app.js.
const DEV = (() => {
  const LL = require('../lib/ui-voice');
  const i = app.indexOf('    function voiceMarkDeviceChanged('), j = app.indexOf('    function voiceMicLevelNow()', i);
  if (!(i > 0 && j > i)) throw new Error('voiceMarkDeviceChanged not found in app.js');
  const voiceMarkDeviceChanged = new Function('VOICE_DEVICE_DEFAULT_KEYS', 'voiceMarkDeviceSet', app.slice(i, j) + '\nreturn voiceMarkDeviceChanged;')(LL.VOICE_DEVICE_DEFAULT_KEYS, LL.voiceMarkDeviceSet);
  return { ...LL, voiceMarkDeviceChanged };
})();
const html = read('index.html');
const CALL = require('../lib/ui-voice-call');

const START = '    // ── Hands-free call (voice phase 2)';
const END = '    // Message rendering\n';
function wiring() {
  const a = app.indexOf(START), b = app.indexOf(END, a);
  assert.ok(a > 0 && b > a, 'call wiring block found');
  return app.slice(a, b);
}
const flush = () => new Promise((r) => setImmediate(r));

test('mic button: hands-free starts a call, tap mode keeps dictation, a call turns the button into Hang up', () => {
  const m = app.slice(app.indexOf('async function voiceMicToggle('), app.indexOf('async function voiceMicStop('));
  assert.match(m, /if \(voiceCallS\.active \|\| voiceCallS\.starting\) \{\s*if \(voiceCallS\.press\) return;[^\n]*\n\s*voiceCallHangUp\(\); return;/);   // a Tap to talk call: the button is the press button, not Hang up
  assert.match(m, /if \(voicePrefsNow\(\)\.mode !== 'tap'\) \{ voiceCallStart\(chatId\); if \(held && voiceCallS\.call\) voiceCallS\.idle = true; return; \}/);   // (+ the mark of a call that comes up idle after a held idle mic)
  assert.ok(m.indexOf('voiceReady()') < m.indexOf('voiceCallStart('), 'only when voice is enabled and ready');
  assert.ok(m.indexOf('voiceCallStart(') < m.indexOf('voiceRec.guard.begin()'), 'dictation code is untouched below');
  const w = wiring();
  assert.match(w, /b\.setAttribute\('aria-label', on \? 'Hang up' : voiceMicIdleLabel\(\)\)/);   // the idle label follows the saved mode (Talk hands-free / Tap to talk / Dictate)
  assert.match(w, /voiceRec\.guard\.cancel\(\); if \(voiceRec\.chatId\) voiceMicStop\(false\);/, 'starting a call ends dictation first');
  assert.match(w, /voiceStopPlayback\(\);\s*const eff = voiceEffNow\(chat\.agent\);[^\n]*\n\s*const press = voicePrefsNow\(\)\.mode === 'press';[^\n]*\n\s*const vad = voiceCreateVad\(/);
  assert.match(w, /if \(S\.call\) return;/, 'one call at a time');
});

test('send path: voice: true only for messages that came from a call', () => {
  assert.match(app, /async function sendSoloMessage\(chatId, retryCount = 0, sendOpts = null\)/);
  // The send keeps its own copy of the flag (a voice send made while a typed message waits for its pictures must not change the typed one).
  assert.match(app, /const voiceSend = retryCount \? !!chat\.voiceSend : !!\(sendOpts && sendOpts\.voice\);\s*if \(!retryCount\) chat\.voiceSend = voiceSend;/);
  assert.match(app, /images: imagesToSend,\s*\.\.\.\(voiceSend \? \{ voice: true \} : \{\}\)/);
  assert.match(wiring(), /sendSoloMessage\(chatId, 0, \{ voice: true, onSendResult: accepted, onTurnId: /);   // changed: + onTurnId, the turn id a waiting message's stream carries (turn_id event)
});

test('hub events: the call listens to turn, ask and voice events on the one EventSource', () => {
  assert.match(app, /for \(const t of \['turn_start', 'turn_delta', 'turn_activity', 'turn_end', 'for_owner', 'ask_user', 'ask_user_done', 'voice_held', 'voice_held_done', 'voice_call'\]\) \{\s*source\.addEventListener\(t, e => \{ const ev = parse\(e\); if \(ev\) voiceCallHubEvent\(t, ev\); \}\);/);
});

test('settings: Talk mode, Interrupt sensitivity, Room check; the phase-1 hint is replaced', () => {
  assert.match(app, /id="st-voice-mode"[^`]*<option value="handsfree"[^`]*>Hands-free<\/option><option value="press"[^`]*>Tap to talk<\/option><option value="tap"[^`]*>Dictation<\/option>/);   // three options: Hands-free, Tap to talk (press), Dictation (tap)
  assert.match(app, /id="st-voice-sens"[^`]*oninput="voiceSettingSensInput\(this\)"/);
  assert.match(app, /id="st-voice-room" type="button" onclick="voiceRoomCheckRun\(\)">Room check</);
  assert.ok(!app.includes('Hands-free conversation comes next'));
  assert.ok(app.includes('Tap the microphone in a chat to start a hands-free call'));
});

test('call bar: help line, switch, sliders, buttons and the dark-theme CSS', () => {
  const w = wiring();
  assert.ok(w.includes("Hands-free works with the page open and the screen on, also through a car\\'s Bluetooth hands-free or a Bluetooth speaker. Locked-screen use and car apps (CarPlay, Android Auto) are not supported."));
  for (const s of ['Do not disturb', 'Mic level', 'How easily I can interrupt it', 'Hang up', "'Now'", "'Later'", "'Skip'", 'Hearing you', 'Listening', 'Thinking', 'Speaking', 'Starting']) assert.ok(w.includes(s), s);
  assert.match(w, /area\.parentNode\.insertBefore\(bar, area\)/, 'above the message box');
  assert.match(w, /voiceCallS\.call\.setMode\(t\.checked \? 'dnd' : 'announce'\)/);
  assert.match(w, /voiceCallS\.call\.decide\(t\.dataset\.id, t\.dataset\.choice\)/);
  for (const sel of ['.voice-callbar', '.vcb-hang', '.vcb-item', '.vcb-help', '.input-area .mic-btn.call']) assert.ok(html.includes(sel), sel);
  assert.match(html, /\.voice-callbar \{[^}]*var\(--bg-card\)/);
  assert.match(w, /<svg viewBox/, 'the hang-up icon is an inline SVG');
});

test('wake lock, visibility and leaving: re-acquire on return, release on hang-up, hidden tab keeps the call, pagehide hangs up', () => {
  const w = wiring();
  assert.match(w, /navigator\.wakeLock\.request\('screen'\)/);
  // round 2 (voice fixes): a visible page with no call may show "The call ended when you left the app"; the wake-lock re-acquire stays
  assert.match(w, /document\.addEventListener\('visibilitychange', \(\) => \{[^]*?if \(document\.hidden\) (?:return;|\{ voiceRecFlushOpen\(\); return; \})\s*if \(voiceCallS\.call\) voiceCallWake\(true\); else voiceLeftNoticeShow\(\);/);
  assert.match(w, /voiceCallWake\(false\);/);
  // round 2: leaving the page is an immediate release (call.release), not a wait for the hub
  assert.match(w, /window\.addEventListener\('pagehide', \(\) => \{ voiceCallRelease\('pagehide'\); \}\)/);
  assert.match(app, /if \(voiceCallS\.chatId === chatId\) voiceCallHangUp\(\);/, 'closing the chat panel hangs up');
});

test('no U+FE0F, zero-width characters or emoji icons in the new wiring and CSS', () => {
  const css = html.slice(html.indexOf('/* Voice call:'), html.indexOf('.message > .msg-speak {'));
  for (const s of [wiring(), css]) {
    assert.ok(!/[\uFE0F\u200B\u200C\u200D\u2060\uFEFF]/.test(s));
  }
  const bar = wiring().slice(wiring().indexOf('function voiceCallBarHtml'), wiring().indexOf('function voiceCallShowBar'));
  assert.ok(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(bar), 'no emoji in the bar');
});

// ── The wiring block run against fakes ──

function el(extra = {}) {
  const cls = new Set(), attrs = {};
  const e = Object.assign({
    style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', disabled: false, isConnected: true,
    classList: { toggle(c, on) { if (on) cls.add(c); else cls.delete(c); }, contains: (c) => cls.has(c) },
    setAttribute(k, v) { attrs[k] = v; }, removeAttribute(k) { delete attrs[k]; }, attrs, title: '',
    remove() { e.removed = true; e.isConnected = false; delete e.registry[e.id]; },
  }, extra);
  return e;
}

function makeEnv(opts = {}) {
  const calls = { fetch: [], toasts: [], notices: [], appended: [], sent: [], stops: [], closed: [], created: [], saved: [], vadCalls: [], spoken: [], wake: [] };
  const els = {};
  const get = (id) => { if (!els[id]) els[id] = el({ id, registry: els }); return els[id]; };
  const area = { parentNode: { insertBefore(bar) { calls.bar = bar; els[bar.id] = bar; bar.registry = els; bar.isConnected = true; } } };
  get('input-c1').closest = () => area;
  get('input-c1').value = 'half typed';
  get('messages-c1');
  get('mic-c1').innerHTML = '<svg>mic</svg>';
  const fetchFn = async (url, o = {}) => {
    calls.fetch.push({ url, body: o.body && typeof o.body === 'string' ? JSON.parse(o.body) : o.body, o });
    if (opts.fetch) { const r = opts.fetch(url, o); if (r) return r; }
    if (url === '/api/voice/call') return { ok: true, status: 200, json: async () => ({ ok: true, call: { mode: 'announce', held: opts.held || [] } }) };
    if (url.startsWith('/api/voice/stt')) return { ok: true, status: 200, json: async () => ({ text: 'hello' }) };
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };
  const fakeCall = {
    callId: 'c-1', started: 0, hung: 0, replies: [], replyIds: [], own: [], activities: [], asks: [], askDone: [], held: [], heldDone: [], modes: [], decisions: [],
    async start() { fakeCall.started++; return opts.startOk !== false; },
    hangUp() { fakeCall.hung++; return Promise.resolve([]); },
    onReplyText(t, d, id) { fakeCall.replies.push([t, d]); fakeCall.replyIds.push(id); }, onOwnTurn(id, tok) { fakeCall.own.push([id, tok]); }, onActivity(i) { fakeCall.activities.push(i); },
    onAsk(a) { fakeCall.asks.push(a); }, onAskDone(id) { fakeCall.askDone.push(id); },
    onHeld(i, q) { fakeCall.held.push([i, q]); }, onHeldDone(id, choice) { fakeCall.heldDone.push([id, choice]); },
    owners: 0, bgDone: 0, onHubOwner() { fakeCall.owners++; }, backgroundDone() { fakeCall.bgDone++; },   // hub-started turns (test/ui-voice-hub-turns.test.js): the cue, the kept words released
    setMode(m) { fakeCall.modes.push(m); }, decide(id, c) { fakeCall.decisions.push([id, c]); },
  };
  const vad = { setMicLevel(v) { calls.vadCalls.push(['mic', v]); }, setInterruptSensitivity(v) { calls.vadCalls.push(['sens', v]); }, setEndPause(v) { calls.vadCalls.push(['pause', v]); } };
  const chats = { c1: { agent: 'alice', status: 'idle', pendingImages: [] } };
  const agentStatus = {};
  let prefs = { micLevel: 60, interruptSensitivity: 40, mode: 'handsfree' };
  let clock = 0;
  const stubs = {
    document: { getElementById: get, querySelectorAll: () => [], addEventListener() {}, createElement: () => el({ registry: els, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } }) },
    navigator: { wakeLock: { request: async (k) => { calls.wake.push(k); const w = { release: async () => { calls.wake.push('release'); }, addEventListener() {} }; return w; } } },
    localStorage: {},
    fetch: fetchFn,
    hubToast: (t) => calls.toasts.push(t),
    hubEsc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    hubOriginLabel: (o) => 'label of ' + (o && o.kind),
    chats, agentStatus, closeQuestion: (id) => calls.closed.push(id),
    appendMessage: (c, r, t) => calls.appended.push([c, r, t]),
    appendSystemNotice: (c, t) => calls.notices.push([c, t]),
    stopAgentTurn: (a) => calls.stops.push(a),
    sendSoloMessage: async (c, n, o) => {
      calls.sent.push({ c, n, o: { voice: o.voice }, text: els['input-c1'].value });
      calls.onQueued = o.onQueued; calls.onStreamEnd = o.onStreamEnd;
      calls.onTurnId = o.onTurnId;   // the send's own callback for the turn id its stream carries later (a waiting message)
      if (opts.sendFails) o.onSendResult(new Error('HTTP 500: Internal'));
      else if (opts.sendOk) o.onSendResult(null, opts.sendId ? { turnId: opts.sendId } : undefined);   // the hub's answer names the turn (X-Turn-Id) only with sendId
      else if (opts.sendHold) calls.hold = o.onSendResult;   // the hub has not answered yet: the test answers it
    },
    voiceCallTypedBusy: opts.typedBusy ? (a) => opts.typedBusy.has(a) : undefined,   // typed sends in flight per agent (the page's own, app.js before the call wiring): a Set of agents in the test
    voicePrefsNow: () => prefs, voiceEffNow: () => ({ ...require('../lib/ui-voice').VOICE_DEFAULT_PREFS, ...prefs }), voiceSpeedFor: () => prefs.voiceSpeed || 1, voiceFollowLine: () => '', voiceMarkChosen: require('../lib/ui-voice').voiceMarkChosen, voiceIsIOSNav: DEV.voiceIsIOSNav, voiceIsAndroidNav: DEV.voiceIsAndroidNav, voiceEchoHoldOk: DEV.voiceEchoHoldOk, voiceEchoChoices: DEV.voiceEchoChoices, VOICE_DEVICE_DEFAULT_KEYS: DEV.VOICE_DEVICE_DEFAULT_KEYS, voiceMarkDeviceSet: DEV.voiceMarkDeviceSet, voiceDevicePrefs: DEV.voiceDevicePrefs, VOICE_ECHO_HOLD_IOS: DEV.VOICE_ECHO_HOLD_IOS, voiceMarkDeviceChanged: DEV.voiceMarkDeviceChanged, voiceEffectivePrefs: require('../lib/ui-voice').voiceEffectivePrefs, VOICE_AGENT_DEFAULT_KEYS: require('../lib/ui-voice').VOICE_AGENT_DEFAULT_KEYS, VOICE_DEFAULT_PREFS: require('../lib/ui-voice').VOICE_DEFAULT_PREFS, voiceMicLevelNow: () => prefs.micLevel, voiceSensNow: () => prefs.interruptSensitivity,
    // voice fixes 1: pause before done, voice speed (the real ones are in app.js outside the wiring block)
    voiceEndPauseNow: () => prefs.endPause || 1200, voiceSpeedNow: () => prefs.voiceSpeed || 1, voiceSpeedLabel: (v) => Number(v).toFixed(2) + 'x',
    voiceCleanSpeed: (v) => Math.round(Math.max(0.75, Math.min(1.5, Number(v))) * 20) / 20,
    voicePauseSelectHtml: (id, attrs) => `<select id="${id}" ${attrs}></select>`, VOICE_SPEED_HINT: 'Google voices ignore this setting.',
    voiceSavePrefs: (s, p) => { prefs = p; calls.saved.push(p); },
    voicePrefsCacheSet: null,
    voiceById: (id) => get(id), voiceReady: () => opts.ready !== false, voiceAgentName: () => 'your agent', voiceOffText: () => 'Voice is off. Turn it on in Settings, Voice', voiceNotReadyPress: () => calls.toasts.push('Voice is off. Turn it on in Settings, Voice') /* never-used voice has its own tests (voice-first-use) */, voiceHintDismiss() {}, voiceHintHide() {},
    voiceRec: { guard: { cancel() { calls.recCancel = true; }, pending: false }, chatId: null, busy: false },
    voiceTest: { mic: null, guard: { pending: false } },
    voiceMicStop() {},
    voiceStopPlayback() { stubs.voicePlay.token++; calls.stopPlayback = (calls.stopPlayback || 0) + 1; },
    voicePlay: { token: 0 },
    // the real one stops the previous playback first (one step on the token); a cut is a further step
    voiceSpeakText: async (agent, text, btn, o) => { stubs.voicePlay.token++; calls.spoken.push([agent, text, o.sentences]); if (opts.cutSpeech) stubs.voicePlay.token++; },
    VOICE_MIC_SVG: '<svg>mic</svg>',
    voiceSentences: (t) => String(t).split(/(?<=[.!?])\s+/).filter(Boolean),
    voiceSpeechText: (t) => String(t),
    voiceEncodeWav: (f, r) => { calls.wavRate = r; return new Uint8Array([1]).buffer; },
    voiceBusyToast: () => false, voiceRefreshStatus() {},
    VOICE_ECHO_HOLDS: [0, 600, 1000, 1500], voiceMeterPercent: (db) => Math.round(Math.max(0, Math.min(100, (db + 60) / 0.6))),
    voiceCreateVad: (o) => { calls.vadOpts = o; return vad; },
    voiceCreateCall: (deps) => { calls.created.push(deps); return fakeCall; },
    voiceRoomCheck: CALL.voiceRoomCheck, voiceCallMedian: (l) => { const a = l.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[a.length >> 1] : null; },
    voiceOpenMic: opts.openMic || (async (lvl, onChunk) => { calls.micOpened = lvl; stubs.__onChunk = onChunk; return { close() { calls.micClosed = true; } }; }),
    voiceLevelDb: (d) => d[0], voiceMicError: (e) => 'mic: ' + e.message,
    setTimeout: (fn, ms) => { clock += ms; setImmediate(fn); return 1; }, clearTimeout() {},
    Date: { now: () => clock },
    window: { addEventListener() {} },
  };
  let micFeed = null;
  if (opts.roomSpeech) {
    stubs.voiceOpenMic = async (lvl, onChunk) => { calls.micOpened = lvl; micFeed = onChunk; return { close() { calls.micClosed = true; } }; };
    // every 100 ms tick feeds one frame: speech level in the first half, quiet level in the second
    const realSet = stubs.setTimeout;
    stubs.setTimeout = (fn, ms) => { if (micFeed) micFeed(Float32Array.from([clock < 2500 ? opts.roomSpeech : opts.roomQuiet])); return realSet(fn, ms); };
  }
  const names = Object.keys(stubs);
  const src = wiring() + '\nreturn { voiceCallS, voiceRoom, voiceCallStart, voiceCallHangUp, voiceCallHubEvent, voiceCallDeps, voiceCallSlider, voiceRoomCheckRun, voiceCallPaintHeld, voiceCallSend, voiceCallInterject, voiceCallSpeak, voiceCallStt, voiceCallAnswerAsk };';
  const api = new Function(...names, src)(...names.map(n => stubs[n]));
  return { api, calls, chats, get, els, fakeCall, agentStatus, stubs, getPrefs: () => prefs };
}

test('start: deps contract, VAD options from prefs, bar above the box, button becomes Hang up, wake lock', async () => {
  const { api, calls, fakeCall, get } = makeEnv();
  await api.voiceCallStart('c1');
  assert.strictEqual(fakeCall.started, 1);
  assert.strictEqual(typeof calls.vadOpts.micChoice, 'function');   // the microphone the person chose (voiceMicChoiceId)
  assert.deepStrictEqual({ ...calls.vadOpts, micChoice: undefined }, { micChoice: undefined, baseUrl: '/api/voice/web/', micLevel: 60, interruptSensitivity: 40, endPause: 1200, echoHoldMs: 600, strictTalkOver: false, bluetoothFirst: false });   // bluetoothFirst: Android only (here DEV's rule, an empty navigator);  strictTalkOver: only on an iPhone or iPad   // + the end-of-turn pause (voice fixes 1)
  const d = calls.created[0];
  for (const k of ['agent', 'now', 'setTimer', 'clearTimer', 'prefs', 'vad', 'stt', 'isTurnRunning', 'send', 'interject', 'stop', 'speak', 'cancelSpeech', 'answerAsk', 'server', 'ui']) assert.ok(k in d, k);
  for (const k of ['start', 'heartbeat', 'mode', 'end', 'decide']) assert.strictEqual(typeof d.server[k], 'function', 'server.' + k);
  for (const k of ['state', 'heard', 'held', 'toast', 'summary', 'level']) assert.strictEqual(typeof d.ui[k], 'function', 'ui.' + k);
  assert.strictEqual(d.agent, 'alice');
  assert.ok(calls.bar && /Hang up/.test(calls.bar.innerHTML) && /Do not disturb/.test(calls.bar.innerHTML));
  const b = get('mic-c1');
  assert.strictEqual(b.attrs['aria-label'], 'Hang up');
  assert.ok(b.classList.contains('call'));
  assert.ok(calls.wake.includes('screen'));
  assert.strictEqual(api.voiceCallS.active, true);
  assert.ok(calls.recCancel && calls.stopPlayback, 'dictation and playback stopped first');
  // a second start is ignored: one call at a time
  await api.voiceCallStart('c1');
  assert.strictEqual(fakeCall.started, 1);
});

test('start: not ready, a group chat, or the microphone busy in Settings refuse without a call', async () => {
  let e = makeEnv({ ready: false });
  await e.api.voiceCallStart('c1');
  assert.strictEqual(e.fakeCall.started, 0);
  assert.ok(e.calls.toasts.some(t => /Voice is off/.test(t)));
  e = makeEnv();
  e.chats.c1.isGroup = true;
  await e.api.voiceCallStart('c1');
  assert.strictEqual(e.fakeCall.started, 0);
  e = makeEnv();
  e.stubs.voiceTest.mic = {};
  await e.api.voiceCallStart('c1');
  assert.strictEqual(e.fakeCall.started, 0);
});

test('start failing (the controller says why) removes the bar and the red button', async () => {
  const { api, fakeCall, get, calls } = makeEnv({ startOk: false });
  await api.voiceCallStart('c1');
  assert.strictEqual(fakeCall.started, 1);
  assert.strictEqual(api.voiceCallS.call, null);
  assert.ok(calls.bar.removed);
  assert.strictEqual(get('mic-c1').attrs['aria-label'], 'Talk hands-free');   // the saved mode of this harness is hands-free
  assert.ok(!get('mic-c1').classList.contains('call'));
});

test('deps: send posts with voice: true and keeps the half typed text; interject posts to /api/chat/interject', async () => {
  const { api, calls, get } = makeEnv();
  await api.voiceCallStart('c1');
  const d = calls.created[0];
  d.send('what is up');
  assert.deepStrictEqual(calls.sent[0], { c: 'c1', n: 0, o: { voice: true }, text: 'what is up' });
  assert.strictEqual(get('input-c1').value, 'half typed');
  await d.interject('also this');
  const f = calls.fetch.find(x => x.url === '/api/chat/interject');
  assert.deepStrictEqual(f.body, { agent: 'alice', message: 'also this' });
  assert.ok(calls.appended.some(a => /Interjection\] also this/.test(a[2])));
  d.stop();
  assert.deepStrictEqual(calls.stops, ['alice']);
});

test('deps: interject finding the turn over is handed back to the controller (nothing sent here: it sends, joined to an unfinished fragment)', async () => {
  const { api, calls } = makeEnv({ fetch: (url) => (url === '/api/chat/interject' ? { ok: false, status: 400, json: async () => ({ error: 'Agent is not currently processing' }) } : null) });
  await api.voiceCallStart('c1');
  const res = await calls.created[0].interject('late words');
  assert.deepStrictEqual(res, { notRunning: true });
  assert.strictEqual(calls.sent.length, 0);
});

test('deps: isTurnRunning follows chat.status and the hub busy flag; stt posts the wav with the agent', async () => {
  const { api, calls, chats, agentStatus } = makeEnv();
  await api.voiceCallStart('c1');
  const d = calls.created[0];
  assert.strictEqual(d.isTurnRunning(), false);
  chats.c1.status = 'thinking'; assert.strictEqual(d.isTurnRunning(), true);
  chats.c1.status = 'idle'; agentStatus.alice = { busy: true }; assert.strictEqual(d.isTurnRunning(), true);
  assert.strictEqual(await d.stt(new Float32Array(4)), 'hello');
  const f = calls.fetch.find(x => x.url.startsWith('/api/voice/stt'));
  assert.strictEqual(f.url, '/api/voice/stt?agent=alice');
  assert.strictEqual(f.o.headers['Content-Type'], 'audio/wav');
  assert.strictEqual(calls.wavRate, 16000);
});

test('deps: server routes carry the agent and the action; end returns the held list', async () => {
  const { api, calls } = makeEnv({ held: [{ id: 'job:1', label: 'Nightly job' }] });
  await api.voiceCallStart('c1');
  const s = calls.created[0].server;
  await s.start('announce'); await s.heartbeat('c-1'); await s.mode('dnd', 'c-1');
  const end = await s.end('c-1');
  await s.decide('job:1', 'now', 'c-1');
  const posts = calls.fetch.filter(x => x.url.startsWith('/api/voice/call')).map(x => [x.url, x.body]);
  assert.deepStrictEqual(posts[0], ['/api/voice/call', { agent: 'alice', action: 'start', mode: 'announce' }]);
  assert.deepStrictEqual(posts[1], ['/api/voice/call', { agent: 'alice', action: 'heartbeat', callId: 'c-1' }]);
  assert.deepStrictEqual(posts[2], ['/api/voice/call', { agent: 'alice', action: 'mode', mode: 'dnd', callId: 'c-1' }]);
  assert.deepStrictEqual(posts[3], ['/api/voice/call', { agent: 'alice', action: 'end', callId: 'c-1' }]);
  assert.deepStrictEqual(posts[4], ['/api/voice/call/decide', { agent: 'alice', id: 'job:1', choice: 'now', callId: 'c-1' }]);
  assert.deepStrictEqual(end, { held: [{ id: 'job:1', label: 'Nightly job' }] });
});

test('deps: speak resolves true when read to the end and false when cut; cancelSpeech stops at once', async () => {
  let e = makeEnv();
  await e.api.voiceCallStart('c1');
  assert.strictEqual(await e.calls.created[0].speak('One. Two.'), true);
  assert.deepStrictEqual(e.calls.spoken[0][2], ['One.', 'Two.']);
  e = makeEnv({ cutSpeech: true });
  await e.api.voiceCallStart('c1');
  assert.strictEqual(await e.calls.created[0].speak('One. Two.'), false);
  const before = e.calls.stopPlayback;
  e.calls.created[0].cancelSpeech();
  assert.strictEqual(e.calls.stopPlayback, before + 1);
});

test('ui: state, level, heard, held buttons, summary (a panel line, not history), toast', async () => {
  const { api, calls, get } = makeEnv();
  await api.voiceCallStart('c1');
  const ui = calls.created[0].ui;
  ui.state('hearing'); assert.strictEqual(get('vcb-state-c1').textContent, 'Hearing you');
  ui.state('thinking'); assert.strictEqual(get('vcb-state-c1').textContent, 'Thinking');
  ui.level(-30); assert.strictEqual(get('vcb-level-c1').style.width, '50%');
  ui.heard('open the door'); assert.strictEqual(get('vcb-heard-c1').textContent, 'Heard: open the door');
  ui.held([{ id: 'consult:9', label: 'A <b>consult</b>', from: 'bob' }]);
  const h = get('vcb-held-c1').innerHTML;
  assert.match(h, /A &lt;b>consult/);
  assert.match(h, /data-id="consult:9" data-choice="now">Now</);
  assert.match(h, /data-choice="later">Later</);
  assert.match(h, /data-choice="skip">Skip</);
  ui.summary('While we talked: 1 thing came in: x. It runs now.');
  assert.deepStrictEqual(calls.notices[0], ['c1', 'While we talked: 1 thing came in: x. It runs now.']);
  ui.toast('hi'); assert.deepStrictEqual(calls.toasts.slice(-1), ['hi']);
});

test('sliders: live on the VAD at once, saved to the prefs when released', async () => {
  const { api, calls, get, getPrefs } = makeEnv();
  await api.voiceCallStart('c1');
  api.voiceCallSlider('c1', 'mic', 70, false);
  api.voiceCallSlider('c1', 'sens', 25, false);
  assert.deepStrictEqual(calls.vadCalls, [['mic', 70], ['sens', 25]]);
  assert.strictEqual(calls.saved.length, 0, 'no write while dragging');
  assert.strictEqual(get('vcb-mic-val-c1').textContent, '70');
  api.voiceCallSlider('c1', 'sens', 25, true);
  assert.deepStrictEqual(getPrefs(), { micLevel: 60, interruptSensitivity: 25, mode: 'handsfree', chosen: ['interruptSensitivity'] });
});

test('events: replies of turns the call started feed onReplyText; other agents are ignored', async () => {
  const { api, fakeCall } = makeEnv();
  await api.voiceCallStart('c1');
  const ev = api.voiceCallHubEvent;
  ev('turn_start', { agent: 'alice', turnId: 't1', origin: { kind: 'user' } });
  ev('turn_delta', { agent: 'alice', turnId: 't1', text: 'Hello. I' });
  ev('turn_delta', { agent: 'bob', turnId: 't1', text: 'nope' });
  ev('turn_delta', { agent: 'alice', turnId: 'tX', text: 'unknown turn' });
  ev('turn_activity', { agent: 'alice', turnId: 't1', item: { kind: 'tool', tool: 'Bash' } });
  ev('turn_end', { agent: 'alice', turnId: 't1', ok: true, reply: 'Hello. It is done.' });
  assert.deepStrictEqual(fakeCall.replies, [['Hello. I', false], ['Hello. It is done.', true]]);
  assert.deepStrictEqual(fakeCall.activities, [{ kind: 'tool', tool: 'Bash' }]);
  // a failed turn with no reply ends with the last text seen
  ev('turn_start', { agent: 'alice', turnId: 't2', origin: { kind: 'user' } });
  ev('turn_delta', { agent: 'alice', turnId: 't2', text: 'Partial.' });
  ev('turn_end', { agent: 'alice', turnId: 't2', ok: false });
  assert.deepStrictEqual(fakeCall.replies.slice(-1), [['Partial.', true]]);
});

test('events: a hub-started turn is never spoken (it used to say "<label>: <first sentence>"); it only releases words kept for it', async () => {
  const { api, fakeCall } = makeEnv();
  await api.voiceCallStart('c1');
  const ev = api.voiceCallHubEvent;
  ev('turn_start', { agent: 'alice', turnId: 'h1', origin: { kind: 'job_notice', label: 'Nightly job', from: 'jobs' } });
  ev('turn_delta', { agent: 'alice', turnId: 'h1', text: 'It finished. Details follow.' });
  assert.deepStrictEqual(fakeCall.replies, [], 'nothing while it runs');
  ev('turn_end', { agent: 'alice', turnId: 'h1', ok: true, reply: 'It finished. Details follow.' });
  assert.deepStrictEqual(fakeCall.replies, [], 'nothing at its end either');
  ev('turn_start', { agent: 'alice', turnId: 'h2', origin: { kind: 'consultation', from: 'bob' } });
  ev('turn_end', { agent: 'alice', turnId: 'h2', ok: true, reply: 'Sure thing! More.' });
  assert.deepStrictEqual(fakeCall.replies, []);
});

test('events: ask_user, ask_user_done, voice_held, voice_held_done reach the controller; the answer is posted', async () => {
  const { api, fakeCall, calls } = makeEnv();
  await api.voiceCallStart('c1');
  const ev = api.voiceCallHubEvent;
  ev('ask_user', { agent: 'alice', request_id: 'r1', question: 'Which one?', options: [{ label: 'Red' }, { label: 'Blue' }], questions: [{ question: 'Which one?', options: [{ label: 'Red' }, { label: 'Blue' }] }] });
  assert.deepStrictEqual(fakeCall.asks[0], { request_id: 'r1', question: 'Which one?', options: ['Red', 'Blue'] });
  await calls.created[0].answerAsk('r1', 'Blue');
  const f = calls.fetch.find(x => x.url === '/api/ask_response');
  assert.deepStrictEqual(f.body, { agent: 'alice', request_id: 'r1', answers: { 'Which one?': 'Blue' } });
  assert.deepStrictEqual(calls.closed, ['r1']);
  ev('ask_user_done', { agent: 'alice', request_id: 'r1' });
  assert.deepStrictEqual(fakeCall.askDone, ['r1']);
  ev('ask_user', { agent: 'alice', request_id: 'r2', questions: [{ question: 'a', options: [] }, { question: 'b', options: [] }] });
  assert.strictEqual(fakeCall.asks.length, 1, 'several questions are left to the screen');
  ev('voice_held', { agent: 'alice', callId: 'c-1', item: { id: 'job:1', label: 'Job' }, quiet: true });
  ev('voice_held_done', { agent: 'alice', callId: 'c-1', id: 'job:1', choice: 'later' });
  assert.deepStrictEqual(fakeCall.held, [[{ id: 'job:1', label: 'Job' }, true]]);
  assert.deepStrictEqual(fakeCall.heldDone, [['job:1', 'later']], 'P-b: the choice is forwarded');
});

test('call bar buttons: Now/Later/Skip call decide, the switch calls setMode, Hang up hangs up', async () => {
  const { api, fakeCall, calls } = makeEnv();
  await api.voiceCallStart('c1');
  const L = calls.bar.listeners;
  const target = (dataset, extra = {}) => ({ target: { dataset, closest: () => ({ dataset }), ...extra } });
  L.click(target({ vcb: 'decide', id: 'job:1', choice: 'now' }));
  L.click(target({ vcb: 'decide', id: 'job:2', choice: 'skip' }));
  assert.deepStrictEqual(fakeCall.decisions, [['job:1', 'now'], ['job:2', 'skip']]);
  L.change(target({ vcb: 'dnd' }, { checked: true }));
  L.change(target({ vcb: 'dnd' }, { checked: false }));
  assert.deepStrictEqual(fakeCall.modes, ['dnd', 'announce']);
  L.click(target({ vcb: 'hang' }));
  assert.strictEqual(fakeCall.hung, 1);
});

test('hang up: controller hung up once, bar and red button removed, wake lock released, a stray call event is ignored', async () => {
  const { api, fakeCall, get, calls } = makeEnv();
  await api.voiceCallStart('c1');
  await api.voiceCallHangUp();
  assert.strictEqual(fakeCall.hung, 1);
  assert.ok(calls.bar.removed);
  assert.strictEqual(get('mic-c1').attrs['aria-label'], 'Talk hands-free');   // the saved mode of this harness is hands-free
  assert.ok(calls.wake.includes('release'));
  assert.strictEqual(api.voiceCallS.call, null);
  api.voiceCallHubEvent('turn_delta', { agent: 'alice', turnId: 't1', text: 'x' });
  assert.strictEqual(fakeCall.replies.length, 0);
  await api.voiceCallHangUp();
  assert.strictEqual(fakeCall.hung, 1, 'a second hang-up does nothing');
});

test('events: the hub ending the call (state off, e.g. it expired) hangs up with a toast', async () => {
  const { api, fakeCall, calls } = makeEnv();
  await api.voiceCallStart('c1');
  api.voiceCallHubEvent('voice_call', { agent: 'alice', state: 'off', callId: 'c-1' });
  assert.strictEqual(fakeCall.hung, 1);
  assert.ok(calls.toasts.includes('The call ended.'));
});

test('P-a: events of another call (another callId, or none) are ignored', async () => {
  const { api, fakeCall, calls } = makeEnv();
  await api.voiceCallStart('c1');
  const ev = api.voiceCallHubEvent;
  ev('voice_held', { agent: 'alice', callId: 'old', item: { id: 'x' } });
  ev('voice_held', { agent: 'alice', item: { id: 'y' } });
  ev('voice_held_done', { agent: 'alice', callId: 'old', id: 'x', choice: 'now' });
  ev('voice_call', { agent: 'alice', state: 'off', callId: 'old' });
  assert.deepStrictEqual([fakeCall.held, fakeCall.heldDone, fakeCall.hung], [[], [], 0]);
  assert.ok(!calls.toasts.includes('The call ended.'));
});

test('P-a: the server adapter sends the call id on heartbeat, mode, decide and end, and reads the id and the held items from the answers', async () => {
  const { api, calls } = makeEnv({ fetch: (url, o) => (url === '/api/voice/call' ? { ok: true, status: 200, json: async () => ({ ok: true, call: { callId: 'c-9', mode: 'announce', held: [{ id: 'j', state: 'later' }] } }) } : null) });
  await api.voiceCallStart('c1');
  const s = calls.created[0].server;
  assert.deepStrictEqual(await s.start('announce'), { callId: 'c-9', held: [{ id: 'j', state: 'later' }] });
  assert.deepStrictEqual(await s.heartbeat('c-9'), { callId: 'c-9', held: [{ id: 'j', state: 'later' }] });
  await s.mode('dnd', 'c-9'); await s.end('c-9'); await s.decide('j', 'now', 'c-9');
  const bodies = calls.fetch.filter(x => x.url.startsWith('/api/voice/call')).map(x => x.body);
  assert.deepStrictEqual(bodies.slice(1), [
    { agent: 'alice', action: 'heartbeat', callId: 'c-9' }, { agent: 'alice', action: 'mode', mode: 'dnd', callId: 'c-9' },
    { agent: 'alice', action: 'end', callId: 'c-9' }, { agent: 'alice', id: 'j', choice: 'now', callId: 'c-9' }]);
});

test('P-j: a heartbeat the hub answers with 409 or 403 hangs up here with a toast', async () => {
  for (const [status, error] of [[409, 'no_call'], [409, 'stale_call'], [403, 'not_your_call']]) {
    const { api, fakeCall, calls } = makeEnv({ fetch: (url, o) => (o.body && JSON.parse(o.body).action === 'heartbeat' ? { ok: false, status, json: async () => ({ error }) } : null) });
    await api.voiceCallStart('c1');
    await assert.rejects(() => calls.created[0].server.heartbeat('c-1'));
    assert.strictEqual(fakeCall.hung, 1, error);
    assert.ok(calls.toasts.includes('The call ended.'), error);
  }
  const { api, fakeCall, calls } = makeEnv({ fetch: (url, o) => (o.body && JSON.parse(o.body).action === 'heartbeat' ? { ok: false, status: 500, json: async () => ({}) } : null) });
  await api.voiceCallStart('c1');
  await assert.rejects(() => calls.created[0].server.heartbeat('c-1'));
  assert.strictEqual(fakeCall.hung, 0, 'a server error is not the end of the call');
});

test('P-i: a voice send the hub did not take rejects to the controller; a taken one resolves; a missing turn_end is released after 2.5 s', async () => {
  const e2 = makeEnv({ sendFails: true });
  await e2.api.voiceCallStart('c1');
  await assert.rejects(() => Promise.resolve(e2.calls.created[0].send('hello')), /HTTP 500/);
  const e3 = makeEnv({ sendOk: true });
  await e3.api.voiceCallStart('c1');
  await e3.calls.created[0].send('hello');
  await flush(); await flush();
  assert.deepStrictEqual(e3.fakeCall.replies, [['', true]], 'no turn_end came: the call is released from Thinking');
  const e4 = makeEnv({ sendOk: true });
  await e4.api.voiceCallStart('c1');
  await e4.calls.created[0].send('hello');
  e4.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 't1', origin: { kind: 'user' } });
  e4.api.voiceCallHubEvent('turn_end', { agent: 'alice', turnId: 't1', ok: true, reply: 'Hi.' });
  await flush(); await flush();
  assert.deepStrictEqual(e4.fakeCall.replies, [['Hi.', true]], 'a turn_end that arrived leaves nothing to release');
});

test('P-i: sendSoloMessage tells a voice caller whether the hub took the message (accepted, interjected, refused, network error)', () => {
  const s = app.slice(app.indexOf('async function sendSoloMessage('), app.indexOf('// Group chat - free flowing'));
  assert.match(s, /const notify = \(err, info\) => \{ if \(notified \|\| !sendOpts \|\| !sendOpts\.onSendResult\) return;/);
  // changed (voice hub-turns r3): only the hub's busy refusal (409) carries refused: true; any other non-2xx answer (a proxy's 502/503/504 ...) is an uncertain delivery and carries no flag
  assert.match(s, /throw new Error\(`HTTP \$\{response\.status\}: \$\{response\.statusText\}`\);[^\n]*\s*\}\s*\{ const tid = answerTurnId\(response\); notify\(null, \{ turnId: tid, noTurn: !tid && answerNoTurn\(response\), \.\.\.\(!tid && answerQueued\(response\) \? \{ queued: true \} : \{\}\) \}\); \}/, 'accepted');   // changed: + noTurn (X-Turn-None), + queued (X-Turn-Queued)
  assert.match(s, /\} catch \(err\) \{\s*notify\(err\);/, 'network error or a non-2xx answer');
  assert.match(s, /notify\(Object\.assign\(new Error\('busy'\), \{ refused: true \}\)\);/, 'refused');
});

test('P-k: a wake lock that arrives after the hang-up is released at once and not kept', async () => {
  const released = [];
  let grant;
  const e = makeEnv();
  e.stubs.navigator.wakeLock.request = () => new Promise((r) => { grant = () => r({ release: async () => { released.push(1); }, addEventListener() {} }); });
  await e.api.voiceCallStart('c1');
  await e.api.voiceCallHangUp();
  grant(); await flush(); await flush();
  assert.deepStrictEqual(released, [1], 'released at once');
  assert.strictEqual(e.api.voiceCallS.wake, null, 'not kept');
});

test('room check: counts down, sets and saves mic level and interrupt sensitivity, shows the result', async () => {
  const { api, get, calls, getPrefs } = makeEnv({ roomSpeech: -20, roomQuiet: -60 });
  await api.voiceRoomCheckRun();
  const out = get('st-voice-room-out').textContent;
  assert.match(out, /^Mic level \d+, interrupt sensitivity \d+$/);
  const p = getPrefs();
  assert.strictEqual(out, `Mic level ${p.micLevel}, interrupt sensitivity ${p.interruptSensitivity}`);
  assert.strictEqual(get('st-voice-mic').value, String(p.micLevel));
  assert.strictEqual(get('st-voice-sens').value, String(p.interruptSensitivity));
  assert.ok(calls.micClosed);
  assert.strictEqual(api.voiceRoom.active, false);
  assert.strictEqual(get('st-voice-room').disabled, false);
});

test('room check: the countdown texts say a sentence, then stay quiet', () => {
  const w = wiring();
  assert.match(w, /Say a sentence now \(\$\{left\}\)/);
  assert.match(w, /Now stay quiet \(\$\{left\}\)/);
  assert.match(w, /TOTAL = 5000/);
  assert.match(w, /el < TOTAL \/ 2 \? 'speech' : 'silence'/);
});

test('room check: no speech heard says so and changes nothing', async () => {
  const { api, get, calls } = makeEnv({ roomSpeech: -90, roomQuiet: -90 });
  await api.voiceRoomCheckRun();
  assert.strictEqual(get('st-voice-room-out').textContent, 'No speech heard: check the microphone and its permission.');
  assert.strictEqual(calls.saved.length, 0);
});

test('room check: a blocked microphone shows the browser error and frees the button', async () => {
  const { api, get, calls } = makeEnv({ openMic: async () => { throw new Error('blocked'); } });
  await api.voiceRoomCheckRun();
  assert.strictEqual(get('st-voice-room-out').textContent, 'mic: blocked');
  assert.strictEqual(api.voiceRoom.active, false);
  assert.ok(calls.toasts.includes('mic: blocked'));
});

test('room check is refused while a call is up', async () => {
  const { api, calls, get } = makeEnv();
  await api.voiceCallStart('c1');
  await api.voiceRoomCheckRun();
  assert.ok(calls.toasts.includes('The microphone is in use.'));
  assert.strictEqual(calls.micOpened, undefined);
});

// ---- the call's automatic Stop (voiceCallStopTurn): only the fragment's own turn, and only that turn's state is changed ----
function stopTurnEnv(over) {
  const w = wiring();
  const src = w.slice(w.indexOf('async function voiceCallStopTurn('), w.indexOf('async function voiceCallAnswerAsk('));
  assert.ok(src.length > 200);
  const log = { stopped: [], cancelled: [] };
  const S = { call: { id: 1 }, own: new Map(), expecting: true, sendSeq: 1 };
  const env = Object.assign({
    voiceCallS: S, chats: { c1: { controller: { id: 'ctlA' }, reattach: undefined } }, stopFetched: {},
    stopTargetFor: (agent) => ({ agent, turnId: 'tA' }),
    stopAgentTurn: async (agent, target) => { log.stopped.push(target.turnId); return { stopped: true, turnId: target.turnId }; },
    cancelLocal: (id) => { log.cancelled.push(id); },
  }, over);
  const names = Object.keys(env);
  return { log, S, env, run: (id) => new Function(...names, src + '\nreturn voiceCallStopTurn;')(...names.map(n => env[n]))('c1', 'bob', id) };
}

test('voiceCallStopTurn: only the expected turn is stopped (another running turn: nothing is sent to the hub)', async () => {
  const t = stopTurnEnv({ stopTargetFor: (agent) => ({ agent, turnId: 'tB' }) });
  t.S.own.set('tB', '');
  assert.strictEqual(await t.run('tA'), false);
  assert.deepStrictEqual(t.log.stopped, []);
  assert.deepStrictEqual([...t.S.own.keys()], ['tB']);
  assert.strictEqual(await t.run(undefined), false, 'no expected id: no stop');
});

test('voiceCallStopTurn: a turn B that attached during the stop keeps its id and its stream (no cancelLocal)', async () => {
  const chats = { c1: { controller: { id: 'ctlA' } } };
  const S = { call: { id: 1 }, own: new Map([['tA', 'x']]), expecting: true, sendSeq: 1 };
  const t = stopTurnEnv({ voiceCallS: S, chats, stopAgentTurn: async (agent, target) => {
    S.own.set('tB', ''); S.sendSeq = 2; chats.c1.controller = { id: 'ctlB' };   // B attached while the stop was on its way
    return { stopped: true, turnId: target.turnId };
  } });
  assert.strictEqual(await t.run('tA'), true);
  assert.deepStrictEqual([...S.own.keys()], ['tA', 'tB'], 'a newer own turn attached: nothing is cleaned up at all');
  assert.strictEqual(S.expecting, true);
  assert.deepStrictEqual(t.log.cancelled, [], 'B\'s stream is not cancelled');
});

test('voiceCallStopTurn: a call that ended / was replaced during the stop is left alone', async () => {
  const S = { call: { id: 1 }, own: new Map([['tA', 'x']]), expecting: true, sendSeq: 1 };
  const t = stopTurnEnv({ voiceCallS: S, stopAgentTurn: async (agent, target) => { S.call = { id: 2 }; S.own.set('tZ', ''); return { stopped: true, turnId: target.turnId }; } });
  assert.strictEqual(await t.run('tA'), true);
  assert.deepStrictEqual([...S.own.keys()], ['tA', 'tZ'], 'the newer call\'s ids are not touched');
});

test('voiceCallStopTurn: the plain case clears its id and cancels this page\'s stream', async () => {
  const t = stopTurnEnv();
  t.S.own.set('tA', 'x');
  assert.strictEqual(await t.run('tA'), true);
  assert.deepStrictEqual([...t.S.own.keys()], []);
  assert.strictEqual(t.S.expecting, false);
  assert.deepStrictEqual(t.log.cancelled, ['c1']);
});

test('the page tells the controller each own turn id and passes the expected id to the Stop', () => {
  const w = wiring();
  assert.match(w, /S\.own\.set\(ev\.turnId, ''\); voiceCallOwnTurn\(S, call, ev\.turnId\);/);
  assert.match(w, /stopTurn: \(turnId\) => voiceCallStopTurn\(chatId, agent, turnId\),/);
});

// ---- review round 3 ----

test('round 3 fix 2: hang-up and redial during the stop: no cancelLocal, nothing of the new call is touched', async () => {
  const S = { call: { id: 1 }, own: new Map([['tA', 'x']]), expecting: true, sendSeq: 1 };
  const t = stopTurnEnv({ voiceCallS: S, stopAgentTurn: async (agent, target) => { S.call = { id: 2 }; S.own = new Map([['tZ', '']]); S.sendSeq = 1; return { stopped: true, turnId: target.turnId }; } });
  assert.strictEqual(await t.run('tA'), true, 'the hub stopped it');
  assert.deepStrictEqual(t.log.cancelled, [], 'the same chat and stream, but the call changed: no cancel');
  assert.deepStrictEqual([...S.own.keys()], ['tZ']);
  assert.strictEqual(S.expecting, true);
});

test('round 3 fix 2: a new send (sendSeq changed) during the stop: nothing is cleaned up, no cancel', async () => {
  const S = { call: { id: 1 }, own: new Map([['tA', 'x']]), expecting: true, sendSeq: 1 };
  const t = stopTurnEnv({ voiceCallS: S, stopAgentTurn: async (agent, target) => { S.sendSeq = 2; return { stopped: true, turnId: target.turnId }; } });
  assert.strictEqual(await t.run('tA'), true);
  assert.deepStrictEqual(t.log.cancelled, []);
  assert.deepStrictEqual([...S.own.keys()], ['tA']);
  assert.strictEqual(S.expecting, true);
});

test('round 3 fix 2: a newer own turn attached: nothing at all (not even A\'s id)', async () => {
  const S = { call: { id: 1 }, own: new Map([['tA', 'x']]), expecting: true, sendSeq: 1 };
  const t = stopTurnEnv({ voiceCallS: S, stopAgentTurn: async (agent, target) => { S.own.set('tB', ''); return { stopped: true, turnId: target.turnId }; } });
  assert.strictEqual(await t.run('tA'), true);
  assert.deepStrictEqual(t.log.cancelled, []);
  assert.deepStrictEqual([...S.own.keys()], ['tA', 'tB']);
  assert.strictEqual(S.expecting, true);
});

test('round 3 fix 1: the turn_start of the voice send\'s own request is reported with its token; a typed turn that came while it was pending is not', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const deps = e.calls.created[0];
  const p = deps.send('give me a', { token: 'tk1' });
  p.catch(() => {});
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'typed-1', origin: { kind: 'user' } });   // a typed message's turn while the hub has not answered the voice send
  assert.deepStrictEqual(e.fakeCall.own, [], 'not reported yet: it may be this send\'s or somebody else\'s');
  e.calls.hold(Object.assign(new Error('busy'), { refused: true }));   // the hub refused the voice send: that turn was not its own
  await assert.rejects(p);
  assert.deepStrictEqual(e.fakeCall.own, [['typed-1', undefined]], 'a newer own turn, no token');
});

test('round 3 fix 1: the turn that started while the send was pending and was then taken carries the token (and only the first)', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 't1', origin: { kind: 'user' } });
  e.calls.hold(null);
  await p;
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 't2', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['t1', 'tk1'], ['t2', undefined]]);
});

test('round 3 fix 1: a turn_start after the hub took the send carries the token; a typed message begun meanwhile or a hub turn does not', async () => {
  const e = makeEnv({ sendOk: true });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 't1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['t1', 'tk1']]);
  const e2 = makeEnv({ sendOk: true });
  await e2.api.voiceCallStart('c1');
  await e2.calls.created[0].send('give me a', { token: 'tk2' });
  e2.api.voiceCallS.vtok.typed = true;   // what sendSoloMessage does when a typed message begins
  e2.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 't9', origin: { kind: 'user' } });
  assert.deepStrictEqual(e2.fakeCall.own, [['t9', undefined]]);
});

test('round 3 fix 1: a send without a token reports no token; a typed send of the page marks the pending voice send', () => {
  const s = app.slice(app.indexOf('async function sendSoloMessage('), app.indexOf('// Group chat - free flowing'));
  assert.match(s, /if \(!retryCount && !\(sendOpts && sendOpts\.voice\) && chat && typeof voiceCallS !== 'undefined' && voiceCallS\.vtok && voiceCallS\.agent === chat\.agent\) voiceCallS\.vtok\.typed = true;/);   // only the call's agent
  assert.match(wiring(), /send: \(text, o\) => voiceCallSend\(chatId, text, o && o\.token\),/);
});

test('round 3 fix 3: the page passes each reply\'s turn id to onReplyText', async () => {
  const e = makeEnv({ sendOk: true });
  await e.api.voiceCallStart('c1');
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'tA', origin: { kind: 'user' } });
  e.api.voiceCallHubEvent('turn_delta', { agent: 'alice', turnId: 'tA', text: 'Hi' });
  e.api.voiceCallHubEvent('turn_end', { agent: 'alice', turnId: 'tA', ok: true, reply: 'Hi.' });
  assert.deepStrictEqual(e.fakeCall.replyIds, ['tA', 'tA']);
});

// ---- the hub's answer names the turn of the send (X-Turn-Id): the id binds, the token + 5 s guess is only the fallback ----

test('turn id in the answer: another device\'s turn_start right after the acceptance is NOT bound; the send\'s own id binds (answer first, own turn_start after)', async () => {
  const e = makeEnv({ sendOk: true, sendId: 'T1' });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1']], 'bound at the answer, before any turn_start');
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });   // another device's message, right after the acceptance
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1'], ['T2', undefined]], 'T2 without the token; T1 is not reported again (it is not the latest)');
});

test('turn id in the answer: the other device\'s turn_start comes first, the own turn_start second, then the answer (other order)', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [], 'held until the hub answers');
  e.calls.hold(null, { turnId: 'T1' });
  await p;
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1']], 'T2 started before the send\'s turn: never taken for it, never the token');
});

test('turn id in the answer: own turn_start T1 first, then T2 (another device), then the answer: T1 with the token, T2 without', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T1', origin: { kind: 'user' } });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });
  e.calls.hold(null, { turnId: 'T1' });
  await p;
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1'], ['T2', undefined]]);
});

test('turn id in the answer: a typed message begun meanwhile does not stop the binding', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallS.vtok.typed = true;
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T9', origin: { kind: 'user' } });   // the typed message's turn
  e.calls.hold(null, { turnId: 'T1' });
  await p;
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1']]);
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1']]);
});

test('no id in the answer (an older hub): the token + first own turn_start after the acceptance still binds', async () => {
  const e = makeEnv({ sendOk: true });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 't1', origin: { kind: 'user' } });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 't2', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['t1', 'tk1'], ['t2', undefined]]);
  const e2 = makeEnv({ sendHold: true });
  await e2.api.voiceCallStart('c1');
  const p = e2.calls.created[0].send('give me a', { token: 'tk2' });
  e2.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'u1', origin: { kind: 'user' } });
  e2.calls.hold(null, {});   // an answer with an empty info: the same
  await p;
  assert.deepStrictEqual(e2.fakeCall.own, [['u1', 'tk2']]);
});

test('a refused send reports the turns that came meanwhile without the token, whatever the answer', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' }); p.catch(() => {});
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });
  e.calls.hold(Object.assign(new Error('busy'), { refused: true }), { turnId: 'T1' });
  await assert.rejects(p);
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined]]);
});

test('the page reads the turn id from X-Turn-Id (URL-encoded) of the answer and gives it to the send\'s callback', () => {
  const s = app.slice(app.indexOf('async function sendSoloMessage('), app.indexOf('// Group chat - free flowing'));
  assert.match(s, /r\.headers\.get\('X-Turn-Id'\)/);
  assert.match(s, /decodeURIComponent\(v\)/);
  assert.match(s, /notify\(null, \{ turnId: tid, noTurn: !tid && answerNoTurn\(response\), \.\.\.\(!tid && answerQueued\(response\) \? \{ queued: true \} : \{\}\) \}\);/);   // changed: + queued (X-Turn-Queued)
  const line = s.split('\n').find(l => l.includes('const answerTurnId = '));
  const f = new Function(line.replace('const answerTurnId = ', 'return ') + ';')();
  const R = (v) => ({ headers: { get: (k) => (k === 'X-Turn-Id' ? v : null) } });
  assert.strictEqual(f(R(encodeURIComponent('zé agent-1x-ab/c'))), 'zé agent-1x-ab/c');
  assert.strictEqual(f(R(null)), '', 'no header: no id (an older hub)');
  assert.strictEqual(f({}), '', 'a response without headers');
  assert.strictEqual(f(R('%E0%A4%A')), '', 'a malformed value is no id');
});

// ---- typed sends in flight, per agent (the fallback must never bind a typed turn; a typed message to ANOTHER agent changes nothing) ----

// The wrapper around sendSoloMessage (app.js, before the call wiring): the real text, run against a stand-in body.
function typedWrapper(chats, body) {
  const a = app.indexOf('    const typedSendsInFlight = new Map();'), b = app.indexOf('    // ── Hands-free call (voice phase 2)', a);
  assert.ok(a > 0 && b > a, 'the typed-send wrapper is in app.js');
  return new Function('chats', 'sendSoloMessage', app.slice(a, b) + '\nreturn { send: (...x) => sendSoloMessage(...x), busy: voiceCallTypedBusy };')(chats, body);
}

test('typed send in flight to the call\'s agent before the voice ticket exists, no id in the answer, then the typed turn_start: not reported with the token', async () => {
  const typed = new Set();
  const e = makeEnv({ sendOk: true, typedBusy: typed });
  await e.api.voiceCallStart('c1');
  typed.add('alice');   // a typed message with pictures still preparing: in flight, no ticket yet, no request yet
  await e.calls.created[0].send('give me a', { token: 'tk1' });   // the voice fragment: its answer carries no turn id (an older hub)
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'typed-1', origin: { kind: 'user' } });   // the typed turn starts first
  assert.deepStrictEqual(e.fakeCall.own, [['typed-1', undefined]]);
});

test('a typed send begun after the ticket was made but before the hub answered also keeps the fallback from binding; once it settled, the fallback binds again', async () => {
  const typed = new Set();
  const e = makeEnv({ sendHold: true, typedBusy: typed });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  typed.add('alice');
  e.calls.hold(null, {});
  await p;
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'typed-1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['typed-1', undefined]]);
  const e2 = makeEnv({ sendOk: true, typedBusy: typed });
  await e2.api.voiceCallStart('c1');
  typed.clear();
  await e2.calls.created[0].send('give me a', { token: 'tk2' });
  e2.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'v1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e2.fakeCall.own, [['v1', 'tk2']]);
});

test('typed send in flight, but the answer carries the turn id: binding by id is unchanged', async () => {
  const typed = new Set(['alice']);
  const e = makeEnv({ sendOk: true, sendId: 'V1', typedBusy: typed });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'typed-1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['V1', 'tk1'], ['typed-1', undefined]]);
});

test('the wrapper counts typed sends per agent from the call to the settle (also a rejection); a voice send and a retry are not counted', async () => {
  const chats = { c1: { agent: 'alice' }, c2: { agent: 'bob' } };
  const gates = [], seen = [];
  const w = typedWrapper(chats, (id, n, o) => new Promise((res, rej) => { gates.push({ res, rej }); seen.push(w.busy('alice')); }));
  assert.strictEqual(w.busy('alice'), false);
  const p1 = w.send('c1', 0, null);   // typed, to alice: counted at once, before the body has awaited anything
  assert.strictEqual(w.busy('alice'), true);
  assert.strictEqual(w.busy('bob'), false);
  const p2 = w.send('c1', 0, { fallback: { text: 'x' } });   // a second one (an interjection that fell back)
  const pv = w.send('c1', 0, { voice: true }); const pr = w.send('c1', 1, null);   // a voice send, a retry: not counted
  const pb = w.send('c2', 0, null);
  assert.strictEqual(w.busy('bob'), true);
  gates[0].res(); await p1;
  assert.strictEqual(w.busy('alice'), true, 'one typed send to alice is still in flight');
  gates[1].rej(new Error('boom')); await assert.rejects(p2);
  assert.strictEqual(w.busy('alice'), false, 'settled by a rejection too');
  gates[2].res(); gates[3].res(); gates[4].res(); await Promise.all([pv, pr, pb]);
  assert.strictEqual(w.busy('bob'), false);
});

test('a typed message marks the pending voice ticket only when it goes to the call\'s agent (real sendSoloMessage body)', async () => {
  const base = (S, chats) => ({ chats, voiceCallS: S, agentStatus: {}, skipInterjectOnce: new Set(), pendingImages: [], tzSentAt: 0, sentAt: 0,
    document: { getElementById: (id) => (/^input-c[12]$/.test(id) ? { value: 'hi', style: {}, placeholder: '' } : null) },
    fetch: async () => ({ status: 409, ok: false, statusText: 'Conflict' }),
    setStatus() {}, sendInterjection: async () => {}, enterReattach() {}, zoneHeader: () => ({}), appendMessage: () => 'm1', appendMessageWithImages() {}, elapsedLabel: () => '' });
  const load = (b) => {
    const a = app.indexOf('async function sendSoloMessage(chatId, retryCount = 0, sendOpts = null) {'), z = app.indexOf('async function streamResponseSolo(', a);
    const scope = new Proxy(b, { has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)), get: (t, k) => (k in t ? t[k] : (typeof k === 'string' ? () => undefined : undefined)), set: (t, k, v) => { t[k] = v; return true; } });
    return new Function('scope', 'with (scope) { ' + app.slice(a, z) + '\nreturn { sendSoloMessage }; }')(scope).sendSoloMessage;
  };
  const chats = { c1: { agent: 'alice', status: 'idle', messages: [], pendingImages: [] }, c2: { agent: 'bob', status: 'idle', messages: [], pendingImages: [] } };
  let S = { agent: 'alice', vtok: { typed: false } };
  await load(base(S, chats))('c2', 0, null);   // a typed message to ANOTHER agent
  assert.strictEqual(S.vtok.typed, false, 'another agent: the call\'s ticket is untouched');
  await load(base(S, chats))('c1', 0, { voice: true });
  assert.strictEqual(S.vtok.typed, false, 'a voice send never marks');
  await load(base(S, chats))('c1', 1, null);
  assert.strictEqual(S.vtok.typed, false, 'a retry never marks');
  await load(base(S, chats))('c1', 0, null);   // a typed message to the call's agent
  assert.strictEqual(S.vtok.typed, true);
});

test('a typed message to another agent while a voice ticket is pending: the voice turn still binds via the fallback', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  e.chats.c2 = { agent: 'bob', status: 'idle', messages: [], pendingImages: [] };
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  const body = { chats: e.chats, voiceCallS: e.api.voiceCallS, agentStatus: {}, skipInterjectOnce: new Set(), pendingImages: [], tzSentAt: 0, sentAt: 0,
    document: { getElementById: (id) => (/^input-c[12]$/.test(id) ? { value: 'hi', style: {}, placeholder: '' } : null) }, fetch: async () => ({ status: 409, ok: false, statusText: 'Conflict' }),
    setStatus() {}, sendInterjection: async () => {}, enterReattach() {}, zoneHeader: () => ({}), appendMessage: () => 'm1', appendMessageWithImages() {}, elapsedLabel: () => '' };
  const a = app.indexOf('async function sendSoloMessage(chatId, retryCount = 0, sendOpts = null) {'), z = app.indexOf('async function streamResponseSolo(', a);
  const scope = new Proxy(body, { has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)), get: (t, k) => (k in t ? t[k] : (typeof k === 'string' ? () => undefined : undefined)), set: (t, k, v) => { t[k] = v; return true; } });
  const real = new Function('scope', 'with (scope) { ' + app.slice(a, z) + '\nreturn { sendSoloMessage }; }')(scope).sendSoloMessage;
  await real('c2', 0, null);   // the person types to bob meanwhile
  e.calls.hold(null, {});
  await p;
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'V1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['V1', 'tk1']]);
});

// ---- a waiting message gets its id as a turn_id event in its own stream; an answer that starts no turn (X-Turn-None) is never bound ----

test('a queued voice send waiting more than 5 s: no header, the turn_id event in its own stream later binds T1; another device\'s T2 does not', async () => {
  const e = makeEnv({ sendOk: true });   // the answer comes without X-Turn-Id (the waiting message's headers went out when it began to wait)
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallS.vtok.at -= 6000;   // it waited more than 5 s before it was released
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });   // another device's turn begins meanwhile
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined]], 'T2 is not bound (past the 5 s window)');
  e.calls.onTurnId('T1');   // the released message's turn_id event, read by ITS stream reader
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined], ['T1', 'tk1']], 'the exact id binds the ticket');
  e.calls.onTurnId('T3');   // (a second event is ignored: the ticket has its id)
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined], ['T1', 'tk1']], 'T1 is not reported again; nothing else binds');
});

test('a turn_id event of an older send never binds the call\'s newer ticket; a refused send ignores it', async () => {
  const e = makeEnv({ sendOk: true });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('one', { token: 'tk1' });
  const stale = e.calls.onTurnId;
  e.api.voiceCallS.vtok.at -= 6000;
  await e.calls.created[0].send('two', { token: 'tk2' });
  e.api.voiceCallS.vtok.at -= 6000;
  stale('T1');   // the first send's id comes late: its ticket is no longer the call's
  assert.deepStrictEqual(e.fakeCall.own, []);
  e.calls.onTurnId('T2');
  assert.deepStrictEqual(e.fakeCall.own, [['T2', 'tk2']]);
});

test('an answer that starts no turn (X-Turn-None): another device\'s turn_start within 5 s is NOT bound; a later id event is ignored', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.calls.hold(null, { turnId: '', noTurn: true });   // an interjection / already_sent / held answer
  await p;
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });   // the running turn ended, another device began one within 5 s
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined]], 'no token: nothing of this call binds');
  e.calls.onTurnId('T2');
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined]]);
  assert.strictEqual(e.api.voiceCallS.vtok.noTurn, true);
  assert.strictEqual(e.api.voiceCallS.vtok.used, false);
});

test('an answer that starts no turn, with own turns that came before it: replayed without the token', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });
  e.calls.hold(null, { noTurn: true });
  await p;
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined]]);
});

test('neither X-Turn-Id nor X-Turn-None (an older hub): the token + 5 s fallback still binds', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.calls.hold(null, { turnId: '', noTurn: false });
  await p;
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 't1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['t1', 'tk1']]);
});

// The real sendSoloMessage + streamResponseSolo against a fake answer: what each reads from the answer and the stream.
async function realSend(answer, bodyText, opts = {}) {
  const a = app.indexOf('async function sendSoloMessage(chatId, retryCount = 0, sendOpts = null) {'), z = app.indexOf('// Group chat - free flowing', a);
  const chunks = [Buffer.from(bodyText)];
  const response = { status: 200, ok: true, statusText: 'OK', headers: { get: (k) => (answer && answer[k] != null ? answer[k] : null) }, body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: new Uint8Array(chunks.shift()) } : { done: true }), cancel() {} }) } };
  const chat = { agent: 'alice', status: 'idle', messages: [], pendingImages: [], display: 'Alice' };
  const body = { chats: { c1: chat }, voiceCallS: { agent: 'alice', vtok: null }, agentStatus: {}, skipInterjectOnce: new Set(), pendingImages: [], tzSentAt: 0, sentAt: 0,
    document: { getElementById: (id) => (id === 'input-c1' ? { value: 'hi', style: {}, placeholder: '' } : null) },
    fetch: async () => response, TextDecoder, AbortController, Date, setInterval: () => 0, clearInterval() {},
    setStatus() {}, zoneHeader: () => ({}), appendMessage: () => 'm1', appendMessageWithImages() {}, elapsedLabel: () => '', ...opts };
  const scope = new Proxy(body, { has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)), get: (t, k) => (k in t ? t[k] : (typeof k === 'string' ? () => undefined : undefined)), set: (t, k, v) => { t[k] = v; return true; } });
  const s0 = app.indexOf('async function streamResponseSolo(', z), s1 = app.indexOf('async function streamResponseGroup(', s0);
  assert.ok(a > 0 && z > a && s0 > z && s1 > s0);
  return new Function('scope', 'with (scope) { ' + app.slice(a, z) + '\n' + app.slice(s0, s1) + '\nreturn { sendSoloMessage }; }')(scope).sendSoloMessage;
}

test('the real sendSoloMessage: X-Turn-None in the answer reaches the ticket as noTurn (never an id); an id header as turnId; neither as plain', async () => {
  for (const [hdrs, want] of [[{ 'X-Turn-None': '1' }, { turnId: '', noTurn: true }], [{ 'X-Turn-Id': 'T7' }, { turnId: 'T7', noTurn: false }], [{}, { turnId: '', noTurn: false }]]) {
    const got = [];
    const send = await realSend(hdrs, 'data: [DONE]\n\n');
    await send('c1', 0, { voice: true, onSendResult: (err, info) => got.push([err, info]) }).catch(() => {});
    assert.deepStrictEqual(got[0], [null, want], JSON.stringify(hdrs));
  }
});

test('the real streamResponseSolo: a turn_id event in the stream goes to THIS send\'s onTurnId only, and no event is no call', async () => {
  const ids = [], other = [];
  const send = await realSend({}, `data: ${JSON.stringify({ type: 'turn_id', turnId: 'T1' })}\n\ndata: [DONE]\n\n`);
  await send('c1', 0, { voice: true, onSendResult() {}, onTurnId: (id) => ids.push(id) }).catch(() => {});
  assert.deepStrictEqual(ids, ['T1']);
  const send2 = await realSend({}, 'data: [DONE]\n\n');
  await send2('c1', 0, { voice: true, onSendResult() {}, onTurnId: (id) => other.push(id) }).catch(() => {});
  assert.deepStrictEqual(other, []);
});

// ---- a server-side WAITING request: a 'queued' event first, its id later (turn_id); the 5 s heuristic is off for it ----

test('queued, then another device\'s T2 within 5 s, then turn_id T1: T1 binds with the token, T2 is reported without it (never bound)', async () => {
  const e = makeEnv({ sendOk: true });   // the answer has neither X-Turn-Id nor X-Turn-None
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.calls.onQueued();   // the 'queued' event of this request's own stream
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });   // within 5 s
  assert.deepStrictEqual(e.fakeCall.own, [], 'T2 is held, not bound with the token and not reported yet');
  e.calls.onTurnId('T1');
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1']], 'T1 binds with the token; T2 (seen before T1\'s own turn_start, so it began before the send) is dropped, not reported');   // changed: was [['T1','tk1'],['T2',undefined]] (every pending id was replayed as newer)
});

test('queued, the released message\'s own turn_start T1 BEFORE its turn_id T1: binds T1 with the token, is not superseded', async () => {
  const e = makeEnv({ sendOk: true });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.calls.onQueued();
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T1', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [], 'held');
  e.calls.onTurnId('T1');
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1']]);
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T3', origin: { kind: 'user' } });   // a later one is a newer turn
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1'], ['T3', undefined]]);
});

test('queued, then the stream ends without a turn_id: nothing is bound, the held turns are released without the token', async () => {
  const e = makeEnv({ sendOk: true });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.calls.onQueued();
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });
  e.calls.onStreamEnd();
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined]]);
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T4', origin: { kind: 'user' } });   // the 5 s fallback stays off
  e.calls.onTurnId('T1');
  assert.deepStrictEqual(e.fakeCall.own, [['T2', undefined], ['T4', undefined]], 'unbound');
});

test('the real sendSoloMessage/streamResponseSolo: a queued event calls THIS send\'s onQueued, the end of the request calls onStreamEnd (also on an error)', async () => {
  const seen = [];
  const mk = (o) => ({ voice: true, onSendResult() {}, onQueued: () => seen.push('q'), onStreamEnd: () => seen.push('end'), ...o });
  const send = await realSend({}, `data: ${JSON.stringify({ type: 'queued', position: 1 })}\n\ndata: ${JSON.stringify({ type: 'turn_id', turnId: 'T1' })}\n\ndata: [DONE]\n\n`);
  await send('c1', 0, mk({ onTurnId: (id) => seen.push(id) })).catch(() => {});
  assert.deepStrictEqual(seen, ['q', 'T1', 'end']);
  seen.length = 0;
  const send2 = await realSend({}, 'data: [DONE]\n\n');
  await send2('c1', 0, mk({})).catch(() => {});
  assert.deepStrictEqual(seen, ['end'], 'no queued event, no onQueued');
});

// ---- X-Turn-Queued: a headerless queued answer is marked by the hub; nothing pending is bound by the 5 s heuristic ----

test('X-Turn-Queued in the answer: another device\'s T2 held in pend before the answer is NOT bound with the token; the later turn_id T1 binds T1', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });   // held in tk.pend (not answered yet)
  e.calls.hold(null, { turnId: '', noTurn: false, queued: true });   // X-Turn-Queued: 1
  await p;
  assert.deepStrictEqual(e.fakeCall.own, [], 'T2 stays held: not bound, not reported');
  assert.strictEqual(e.api.voiceCallS.vtok.waitId, true);
  e.calls.onTurnId('T1');
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1']], 'T1 binds; T2 began before it and is dropped');
});

test('X-Turn-Queued in the answer: a start after the answer is held too', async () => {
  const e = makeEnv({ sendHold: true });
  await e.api.voiceCallStart('c1');
  const p = e.calls.created[0].send('give me a', { token: 'tk1' });
  e.calls.hold(null, { turnId: '', noTurn: false, queued: true });
  await p;
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'T2', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, []);
  e.calls.onTurnId('T1');
  assert.deepStrictEqual(e.fakeCall.own, [['T1', 'tk1']]);
});

test('the real sendSoloMessage: X-Turn-Queued in the answer reaches the ticket as queued (no id, not noTurn)', async () => {
  const got = [];
  const send = await realSend({ 'X-Turn-Queued': '1' }, 'data: [DONE]\n\n');
  await send('c1', 0, { voice: true, onSendResult: (err, info) => got.push([err, info]) }).catch(() => {});
  assert.deepStrictEqual(got[0], [null, { turnId: '', noTurn: false, queued: true }]);
});

// ---- the id of a queued send arrives before its own turn_start: earlier pending turns are not replayed as newer ----

test('queued; B\'s turn_start held; turn_id A arrives before A\'s own turn_start: A bound with the token, B NOT reported, then A\'s turn_start changes nothing', async () => {
  const e = makeEnv({ sendOk: true });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.calls.onQueued();
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'B', origin: { kind: 'user' } });   // began before A (A waited)
  assert.deepStrictEqual(e.fakeCall.own, [], 'B held');
  e.calls.onTurnId('A');
  assert.deepStrictEqual(e.fakeCall.own, [['A', 'tk1']], 'A bound; B is not reported as a newer turn');
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'A', origin: { kind: 'user' } });
  assert.deepStrictEqual(e.fakeCall.own, [['A', 'tk1']], 'A is not reported again');
});

test('queued; A\'s own turn_start and a later C held, turn_id A: A bound, C (after A) is reported without the token', async () => {
  const e = makeEnv({ sendOk: true });
  await e.api.voiceCallStart('c1');
  await e.calls.created[0].send('give me a', { token: 'tk1' });
  e.calls.onQueued();
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'A', origin: { kind: 'user' } });
  e.api.voiceCallHubEvent('turn_start', { agent: 'alice', turnId: 'C', origin: { kind: 'user' } });
  e.calls.onTurnId('A');
  assert.deepStrictEqual(e.fakeCall.own, [['A', 'tk1'], ['C', undefined]]);
});
