'use strict';
// The hands-free call on the phone page (phase 2): mobile.js feeds the call controller (lib/ui-voice-call.js), mobile.html has the call panel.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const js = read('mobile.js');
const html = read('mobile.html');
const C = require('../lib/ui-voice-call');
const sliceBetween = (a, b) => { const i = js.indexOf(a), j = js.indexOf(b, i + a.length); assert.ok(i > 0 && j > i, a + ' .. ' + b); return js.slice(i, j); };
const callSection = () => sliceBetween('// ── Voice call (phone): the hands-free call', '// ── Voice sheet (menu, Voice) ──');

test('mic button: hands-free tap starts a call synchronously, a second tap hangs up, tap mode keeps dictation', () => {
  const tap = sliceBetween('async function voiceMicTap()', 'async function voiceMicStop()');
  assert.match(tap, /if \(voiceCall\) \{ if \(voiceCall\.press\) return; voiceCallHangUp\(\); return; \}/);   // a Tap to talk call: the mic button is the press button, not Hang up
  assert.match(tap, /if \(voicePrefsNow\(\)\.mode !== 'tap'\) \{ voiceCallStart\(\); if \(held && voiceCall\) voiceCall\.idle = true; return; \}/);   // (+ the mark of a call that comes up idle after a held idle mic)
  assert.ok(!tap.slice(0, tap.indexOf('voiceCallStart()')).includes('await'), 'no await before call.start (iOS)');
  assert.ok(tap.indexOf('voiceCallStart()') < tap.indexOf('voiceRec.guard.begin()'), 'dictation code is only reached in tap mode');
  const start = sliceBetween('function voiceCallStart()', 'function voiceCallWire()');
  assert.ok(!start.includes('await '), 'voiceCallStart awaits nothing');
  assert.ok(start.indexOf('voiceMicCancel()') < start.indexOf('vc.call.start()'), 'dictation stops first');
  assert.ok(start.indexOf('voiceStopPlayback()') < start.indexOf('vc.call.start()'), 'playback stops first');
  assert.match(start, /voiceCreateVad\(\{ baseUrl: '\/api\/voice\/web\/', micLevel: prefs\.micLevel, interruptSensitivity: prefs\.interruptSensitivity, endPause: prefs\.endPause, echoHoldMs: prefs\.echoHold, strictTalkOver: voiceIsIOS\(\), micChoice: voiceMicChoiceId, bluetoothFirst: voiceIsAndroidNav\(navigator\), \.\.\.\(press \? \{ manual: true \} : \{\}\) \}\)/);   // + Tap to talk: manual only for a press call   // + the end-of-turn pause (voice fixes 1); + strict talk-over on iOS; + the microphone chosen in Sound route
  assert.match(start, /voiceCreateCall\(voiceCallDeps\(vc\)\)/);
  assert.match(js, /navigator\.wakeLock\.request\('screen'\)/);
});

test('hang-up button: red, inline SVG, aria-label Hang up, no emoji', () => {
  const paint = sliceBetween('function voiceMicPaint()', 'function voiceMicCancel()');
  assert.match(paint, /setAttribute\('aria-label', 'Hang up'\)/);
  assert.match(paint, /VOICE_HANGUP_SVG/);
  assert.match(js, /const VOICE_HANGUP_SVG = '<svg class="hang"/);
  assert.match(html, /#mic-btn\.call \{[^}]*var\(--error/);
  assert.match(html, /id="cp-hangup"[^>]*aria-label="Hang up"><svg /);
  const mine = callSection() + sliceBetween('function voiceSheet()', 'function openVoiceSheet') + html.slice(html.indexOf('id="call-panel"'), html.indexOf('id="composer"')) + html.slice(html.indexOf('#mic-btn.call'), html.indexOf('.vs-room-out'));
  const bad = new RegExp('[' + [0xFE0F, 0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF].map(c => String.fromCharCode(c)).join('') + ']');
  assert.ok(!bad.test(mine), 'no U+FE0F or zero-width characters in the call code and markup');
  assert.ok(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(mine), 'no emoji in the call code and markup');
});

test('call panel sits between the messages and the composer, with every control, the help line and large targets', () => {
  const i = html.indexOf('id="call-panel"');
  assert.ok(i > html.indexOf('id="chat-scroll"') && i < html.indexOf('id="composer"'), 'above the composer, in the chat screen flow (not over the send row or the tab bar)');
  assert.ok(i < html.indexOf('id="tabbar"'));
  for (const id of ['cp-state', 'cp-meter', 'cp-heard', 'cp-held', 'cp-dnd', 'cp-levels', 'cp-hangup', 'cp-help']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /Do not disturb/);
  // the Tap to talk sentence was added with the press mode
  assert.match(html, /Hands-free works with the app open and the screen on, also through a car's Bluetooth hands-free or a Bluetooth speaker\. Locked-screen use and car apps \(CarPlay, Android Auto\) are not supported\. Tap to talk: tap the mic, speak, tap again to send \(or hold it while you speak and let go\)\./);
  assert.match(js, /const VOICE_CALL_HELP = 'Hands-free works with the app open and the screen on, also through a car\\'s Bluetooth hands-free or a Bluetooth speaker\. Locked-screen use and car apps \(CarPlay, Android Auto\) are not supported\. Tap to talk: tap the mic, speak, tap again to send \(or hold it while you speak and let go\)\.'/);
  assert.match(html, /#call-panel \{[^}]*flex-shrink: 0/);
  assert.ok(!/#call-panel \{[^}]*position: (fixed|absolute)/.test(html), 'in flow, so it cannot cover the composer');
  assert.match(html, /\.cp-item-acts button \{ flex: 1; min-height: 48px/);
  assert.match(html, /\.cp-hang \{ flex: 1;/);
  assert.match(js, /\['now', 'Now'\], \['later', 'Later'\], \['skip', 'Skip'\]/);
  assert.match(js, /voiceCall\.call\.decide\(row\.dataset\.id, b\.dataset\.choice\)/);
  assert.match(js, /voiceCall\.call\.setMode\(e\.target\.checked \? 'dnd' : 'announce'\)/);
  assert.match(js, /\$\('cp-levels'\)\?\.addEventListener\('click', \(\) => openVoiceSheet\(\)\)/);
  assert.match(js, /VOICE_CALL_STATE_TEXT = \{ starting: 'Starting', listening: 'Listening', hearing: 'Hearing you', thinking: 'Thinking', speaking: 'Speaking'/);
  assert.match(js, /voiceCallWire\(\);/);
});

test('call panel: the Levels / Hang up row is sticky at the bottom of the scrolling panel, on the panel background', () => {
  const panel = html.match(/#call-panel \{[^}]*\}/)[0];
  const bg = panel.match(/background: ([^;]+);/)[1];
  const rule = html.match(/#call-panel \.cp-actions \{[^}]*\}/)[0];
  assert.match(rule, /position: sticky/);
  assert.match(rule, /bottom: 0/);
  assert.ok(rule.includes(`background: ${bg}`), 'opaque, the same background as the panel');
  assert.match(rule, /padding-top: \d+px/);
  assert.match(rule, /z-index: [1-9]/);
});

test('deps: every key of the controller contract is given', () => {
  const deps = sliceBetween('function voiceCallDeps(vc)', 'function voiceCallStart()');
  for (const k of ['agent', 'now:', 'setTimer:', 'clearTimer:', 'prefs:', 'vad:', 'stt:', 'isTurnRunning:', 'send:', 'interject:', 'stop:', 'speak:', 'cancelSpeech:', 'answerAsk:', 'server:', 'ui:']) assert.ok(deps.includes(k), k);
  assert.match(deps, /isTurnRunning: \(\) => isBusy\(agent\) \|\| ownTurnFor\(agent\)/);
  assert.match(deps, /stop: \(\) => stopTurn\(agent\)/);
  assert.match(deps, /cancelSpeech: \(\) => voiceStopPlayback\(\)/);
  for (const k of ['state:', 'heard:', 'held:', 'toast:', 'summary:', 'level:']) assert.ok(deps.includes(k), 'ui.' + k);
  const srv = sliceBetween('function voiceCallServer(', 'async function voiceCallStt');
  for (const a of ["action: 'start'", "action: 'heartbeat'", "action: 'mode'", "action: 'end'", "'/decide'"]) assert.ok(srv.includes(a), a);
});

test('voice: true goes only with messages that came from a call; the 409 path leaves the composer alone', () => {
  assert.match(js, /\.\.\.\(fallback && fallback\.voice \? \{ voice: true \} : \{\}\)/);
  assert.match(js, /sendMessage\(\{ agent: vc\.agent, text, userEl, noteEl: null, voice: true, onSendResult: accepted \}\)/);   // changed: the controller hears whether the hub took the message (a 409 is a refusal)
  assert.match(js, /body: JSON\.stringify\(\{ agent, message: text, images, confirm_tools: false, \.\.\./);
  assert.match(js, /notify\(Object\.assign\(new Error\('busy'\), \{ refused: true \}\)\);[\s\S]{0,300}if \(fallback && fallback\.voice\) \{\n\s*\/\/ a call keeps the composer as it was/);   // changed: no toast of the page; the controller is told (notify) and says or keeps the words itself
  assert.ok(!/voice: true/.test(sliceBetween('async function sendInterjection(agent)', 'function stopTurn(agent, target)')), 'typed sends are unchanged');
});

test('events feed the controller; hub events are wired on the same stream', () => {
  for (const [ev, fn] of [['turn_start', 'voiceCallTurnStart'], ['turn_delta', 'voiceCallTurnDelta'], ['turn_activity', 'voiceCallTurnActivity'], ['turn_end', 'voiceCallTurnEnd'],
    ['ask_user', 'voiceCallAsk'], ['ask_user_done', 'voiceCallAskDone'], ['voice_held', 'voiceCallHeld'], ['voice_held_done', 'voiceCallHeldDone'], ['voice_call', 'voiceCallState']]) {
    assert.ok(js.includes(`on('${ev}', ${fn});`), ev);
  }
});

function runEvents(overrides) {
  const calls = [], replyIds = [], own = [];
  const call = {
    state: 'listening', callId: 'c-1',
    onReplyText: (t, d, id) => { calls.push(['reply', t, d]); replyIds.push(id); }, onOwnTurn: (id, tok) => own.push([id, tok]), onActivity: (i) => calls.push(['activity', i]),
    onAsk: (a) => calls.push(['ask', a]), onAskDone: (id) => calls.push(['askDone', id]),
    onHeld: (i, q) => calls.push(['held', i, q]), onHeldDone: (id, choice) => calls.push(['heldDone', id, choice]),
    owners: 0, bgDone: 0, onHubOwner() { call.owners++; }, backgroundDone() { call.bgDone++; },   // hub-started turns: the cue, the kept words released (not in `calls`: they are not speech)
  };
  const vc = { agent: 'bob', call, callTurns: new Set(), hubTurns: new Map(), hubOwner: new Set(), hubEnded: new Map(), asks: new Map(), lastText: '', expecting: true, startedAt: 0 };
  const src = js.slice(js.indexOf('function voiceCallTurnStart(ev)'), js.indexOf('// ── Room check (5 s)'));
  const hung = [], toasts = [];
  const env = Object.assign({ voiceCall: vc, voiceSentences: C.voiceReplySentences ? require('../lib/ui-voice').voiceSentences : null, voiceSpeechText: require('../lib/ui-voice').voiceSpeechText,
    originLabel: (o) => (o && o.kind) || '', voiceCallHangUp: () => hung.push(1), toast: (t) => toasts.push(t), Date, ownTurnFor: () => false, isBusy: () => false }, overrides || {});
  const names = Object.keys(env);
  const f = new Function(...names, src + '\nreturn { voiceCallOwnTurn, voiceCallTurnStart, voiceCallTurnDelta, voiceCallTurnActivity, voiceCallTurnEnd, voiceCallAsk, voiceCallAskDone, voiceCallHeld, voiceCallHeldDone, voiceCallState, voiceCallForOwner, voiceCallBackgroundBusy, voiceCallHubIdle };')(...names.map(n => env[n]));
  return { f, calls, vc, hung, toasts, replyIds, own };
}

test('a turn the call started: deltas (cumulative) and the end go to onReplyText, activity to onActivity', () => {
  const { f, calls, vc } = runEvents();
  f.voiceCallTurnStart({ agent: 'bob', turnId: 't1', origin: { kind: 'user' } });
  f.voiceCallTurnStart({ agent: 'other', turnId: 'tx', origin: { kind: 'user' } });
  f.voiceCallTurnDelta({ agent: 'bob', turnId: 't1', text: 'Hello. ' });
  f.voiceCallTurnDelta({ agent: 'bob', turnId: 't1', text: 'Hello. There' });
  f.voiceCallTurnDelta({ agent: 'other', turnId: 'tx', text: 'ignored' });
  f.voiceCallTurnActivity({ agent: 'bob', turnId: 't1', item: { kind: 'tool', tool: 'Bash', status: 'run' } });
  f.voiceCallTurnEnd({ agent: 'bob', turnId: 't1', ok: true, reply: 'Hello. There.' });
  assert.deepStrictEqual(calls, [['reply', 'Hello. ', false], ['reply', 'Hello. There', false], ['activity', { kind: 'tool', tool: 'Bash', status: 'run' }], ['reply', 'Hello. There.', true]]);
  assert.strictEqual(vc.expecting, false);
  assert.strictEqual(vc.callTurns.size, 0);
});

test('a hub-started turn during the call: never spoken (it used to say "<label>: <first sentence>" at turn_end)', () => {
  const { f, calls } = runEvents();
  f.voiceCallTurnStart({ agent: 'bob', turnId: 'h1', origin: { kind: 'schedule', label: 'Morning report' } });
  f.voiceCallTurnStart({ agent: 'bob', turnId: 'h2', origin: { kind: 'consult', from: 'Alice' } });
  f.voiceCallTurnDelta({ agent: 'bob', turnId: 'h1', text: 'streaming' });   // not read
  f.voiceCallTurnEnd({ agent: 'bob', turnId: 'h1', ok: true, reply: 'Sales are up. Details follow in a table.\n\n| a | b |\n|---|---|\n| 1 | 2 |' });
  f.voiceCallTurnEnd({ agent: 'bob', turnId: 'h2', ok: true, reply: 'Ready when you are. More.' });
  assert.deepStrictEqual(calls, []);
});

test('a hub turn is not spoken while the call is busy or when it failed', () => {
  const { f, calls, vc } = runEvents();
  vc.call.state = 'speaking';
  f.voiceCallTurnStart({ agent: 'bob', turnId: 'h1', origin: { kind: 'schedule', label: 'X' } });
  f.voiceCallTurnEnd({ agent: 'bob', turnId: 'h1', ok: true, reply: 'Done.' });
  vc.call.state = 'listening';
  f.voiceCallTurnStart({ agent: 'bob', turnId: 'h2', origin: { kind: 'schedule', label: 'Y' } });
  f.voiceCallTurnEnd({ agent: 'bob', turnId: 'h2', ok: false, reply: '' });
  assert.deepStrictEqual(calls, []);
});

test('ask_user, ask_user_done, voice_held and voice_held_done reach the controller; the answer is keyed by the question text', async () => {
  const { f, calls, vc } = runEvents();
  f.voiceCallAsk({ agent: 'bob', request_id: 'r1', question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }], questions: [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] });
  f.voiceCallAsk({ agent: 'bob', request_id: 'r2', questions: [{ question: 'Only in questions?', options: [{ label: 'Yes' }] }] });
  f.voiceCallAskDone({ agent: 'bob', request_id: 'r1' });
  f.voiceCallHeld({ agent: 'bob', callId: 'c-1', item: { id: 'consult:1', label: 'Alice asks' }, quiet: true });
  f.voiceCallHeld({ agent: 'zed', callId: 'c-1', item: { id: 'x' } });
  f.voiceCallHeldDone({ agent: 'bob', callId: 'c-1', id: 'consult:1', choice: 'skip' });
  assert.deepStrictEqual(calls, [
    ['ask', { request_id: 'r1', question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }],
    ['ask', { request_id: 'r2', question: 'Only in questions?', options: [{ label: 'Yes' }] }],
    ['askDone', 'r1'], ['held', { id: 'consult:1', label: 'Alice asks' }, true], ['heldDone', 'consult:1', 'skip']]);
  assert.strictEqual(vc.asks.get('r2'), 'Only in questions?');
  // the answer POST
  const posted = [];
  const src = sliceBetween('async function voiceCallAnswerAsk(', 'function voiceCallDeps(vc)');
  const g = new Function('voiceCallPost', 'toast', src + '\nreturn voiceCallAnswerAsk;')(async (url, body) => { posted.push([url, body]); return { ok: true }; }, () => {});
  await g(vc, 'r2', 'Yes');
  assert.deepStrictEqual(posted, [['/api/ask_response', { agent: 'bob', request_id: 'r2', answers: { 'Only in questions?': 'Yes' } }]]);
});

test('P-a: voice_call off ends this call only; an "off" with another callId (the call it replaced) is ignored, with no timer heuristic', () => {
  const a = runEvents();
  a.vc.startedAt = Date.now();
  a.f.voiceCallState({ agent: 'bob', state: 'off', callId: 'old-call' });
  assert.deepStrictEqual(a.hung, [], 'an older call ending does not end this one');
  const b = runEvents();
  b.f.voiceCallState({ agent: 'bob', state: 'on', callId: 'c-1' });
  assert.deepStrictEqual(b.hung, []);
  b.f.voiceCallState({ agent: 'bob', state: 'off', callId: 'c-1' });
  assert.deepStrictEqual(b.hung, [1], 'this call: ended at once, even right after it started');
  assert.match(b.toasts[0], /call ended/);
  assert.ok(!/startedAt/.test(sliceBetween('function voiceCallState(', '// ── Room check (5 s)')), 'the 5 s heuristic is gone');
});

test('P-a: voice_held and voice_held_done of another call are ignored; the choice is forwarded', () => {
  const { f, calls } = runEvents();
  f.voiceCallHeld({ agent: 'bob', callId: 'other', item: { id: 'a' } });
  f.voiceCallHeld({ agent: 'bob', item: { id: 'b' } });
  f.voiceCallHeldDone({ agent: 'bob', callId: 'other', id: 'a', choice: 'now' });
  assert.deepStrictEqual(calls, []);
  f.voiceCallHeldDone({ agent: 'bob', callId: 'c-1', id: 'a', choice: 'later' });
  assert.deepStrictEqual(calls, [['heldDone', 'a', 'later']]);
});

test('P-f: several questions are left to the screen: a toast, no voice answer, no partial answer', () => {
  const { f, calls, vc, toasts } = runEvents();
  f.voiceCallAsk({ agent: 'bob', request_id: 'm1', questions: [{ question: 'One?', options: [{ label: 'A' }] }, { question: 'Two?', options: [{ label: 'B' }] }] });
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(vc.asks.size, 0);
  assert.deepStrictEqual(toasts, ['Answer these questions on screen']);
});

test('voiceCallStart calls call.start() inside the tap, before anything is awaited, and stops dictation and playback first', () => {
  const order = [];
  const src = sliceBetween('function voiceCallStart()', 'function voiceCallWire()');
  const els = {};
  const env = {
    voiceCall: null, current: 'bob', toast: (t) => order.push('toast:' + t), voiceOn: () => true,
    voiceRec: { state: 'recording' }, voiceMicCancel: () => order.push('micCancel'), voiceTest: { handle: null }, voiceTestStop() {}, voiceRoomStop: () => order.push('roomStop'),
    voiceStopPlayback: () => order.push('stopPlayback'), voiceUnlockAudio: () => order.push('unlock'),
    voicePrefsNow: () => ({ micLevel: 60, interruptSensitivity: 40 }), voiceEffNow: () => ({ micLevel: 60, interruptSensitivity: 40, endPause: 1200 }), voiceEndPauseNow: () => 1200,
    voiceCreateVad: (o) => { order.push('vad:' + o.micLevel + ':' + o.interruptSensitivity); return {}; },
    voiceMicChoiceId: () => null, voiceIsIOS: () => false, voiceIsAndroidNav: () => false, voiceEchoHoldOk: C.voiceEchoHoldOk || require('../lib/ui-voice').voiceEchoHoldOk,
    voiceCreateCall: () => ({ start: () => { order.push('call.start'); return new Promise(() => {}); } }),
    voiceCallDeps: () => ({}), voiceCallPanel: () => order.push('panel'), voiceCallPaintState: () => {}, voiceMicPaint: () => order.push('micPaint'),
    voiceCallTeardown: () => {}, voiceWakeAcquire: () => order.push('wake'), Date,
    voiceEndedBar: () => {}, voiceCallBgNote: false, voiceThinkingCtxMake: () => {}, voiceMediaSession: () => {}, voiceCallBeat: () => {}, setInterval: () => 0,
  };
  const names = Object.keys(env);
  const run = new Function(...names, src.replace(/voiceCall = vc;/, 'voiceCall = vc; globalThis.__vc = vc;') + '\nreturn voiceCallStart;')(...names.map(n => env[n]));
  run();
  assert.deepStrictEqual(order.slice(0, 6), ['micCancel', 'roomStop', 'stopPlayback', 'unlock', 'vad:60:40', 'panel']);
  assert.ok(order.includes('call.start'), 'start ran synchronously');
  assert.ok(order.indexOf('stopPlayback') < order.indexOf('call.start'));
  assert.strictEqual(globalThis.__vc.agent, 'bob');
  delete globalThis.__vc;
});

test('voiceCallStart does nothing without an agent or while voice is not ready', () => {
  const src = sliceBetween('function voiceCallStart()', 'function voiceCallWire()');
  const toasts = [];
  const mk = (current, on) => new Function('voiceCall', 'current', 'toast', 'voiceOn', src + '\nreturn voiceCallStart;')(null, current, (t) => toasts.push(t), () => on);
  mk(null, true)(); mk('bob', false)();
  assert.deepStrictEqual(toasts, ['Pick an agent first', 'Voice is not ready on your Maestro yet']);
});

test('hang-up: the controller hangs up, the page lets go at once, the wake lock is released; teardown is idempotent', () => {
  const src = sliceBetween('function voiceCallTeardown(vc)', '// The hub\'s call routes, for one agent.');
  const log = [];
  const vc = { call: { hangUp: () => { log.push('hangUp'); return Promise.resolve([{ label: 'x' }]); } }, wake: { release: () => { log.push('release'); return Promise.resolve(); } } };
  const state = { voiceCall: vc };
  const f = new Function('state', 'voiceCallPanel', 'voiceMicPaint', 'voiceMediaSession', 'voiceThinkingClose', 'voiceCallPressDetach', src.replace(/\bvoiceCall\b/g, 'state.voiceCall') + '\nreturn { voiceCallHangUp, voiceCallTeardown };')(state, (s) => log.push('panel:' + s), () => log.push('micPaint'), () => log.push('media'), () => log.push('thinkClose'), () => {});   // + voiceCallPressDetach: teardown lets go of a Tap to talk call's press buttons
  const p = f.voiceCallHangUp();
  assert.strictEqual(state.voiceCall, null);
  assert.deepStrictEqual(log, ['hangUp', 'release', 'media', 'thinkClose', 'panel:false', 'micPaint']);   // round 2: the media session and the thinking sound are let go too
  f.voiceCallTeardown(vc);
  assert.strictEqual(log.length, 6, 'a second teardown does nothing');
  return p.then((held) => assert.strictEqual(held.length, 1));
});

test('server.end reads the held list from either shape; heartbeat on 409 hangs up', async () => {
  const src = sliceBetween('function voiceCallServer(', 'async function voiceCallStt');
  const posts = [];
  let reply = { status: 200, ok: true, body: { ok: true, held: [{ id: 'a' }] } };
  const hung = [], toasts = [];
  const voiceCallPost = async (url, body, opts) => { posts.push([url, body, opts]); return { status: reply.status, ok: reply.ok, json: async () => reply.body }; };
  const state = { voiceCall: null };
  const make = new Function('voiceCallPost', 'voiceCallJson', 'toast', 'voiceCallHangUp', 'state', src.replace(/\bvoiceCall\b(?!Post|Json|Hang)/g, 'state.voiceCall') + '\nreturn voiceCallServer;')(
    voiceCallPost, async (r) => r.json(), (t) => toasts.push(t), () => hung.push(1), state);
  const vc = {}; state.voiceCall = vc;
  const s = make('bob', () => vc);
  const started = await s.start('announce');
  assert.deepStrictEqual(posts[0], ['/api/voice/call', { agent: 'bob', action: 'start', mode: 'announce' }, undefined]);
  assert.deepStrictEqual(started, { callId: undefined, held: [] });
  assert.deepStrictEqual(await s.end('c-1'), { held: [{ id: 'a' }] });
  assert.deepStrictEqual(posts[1][1], { agent: 'bob', action: 'end', callId: 'c-1' });
  assert.strictEqual(posts[1][2].keepalive, true);
  reply = { status: 200, ok: true, body: { ok: true, call: { held: [{ id: 'b' }, { id: 'c' }] } } };
  assert.strictEqual((await s.end('c-1')).held.length, 2);
  await s.decide('x', 'now', 'c-1');
  assert.deepStrictEqual(posts[3].slice(0, 2), ['/api/voice/call/decide', { agent: 'bob', id: 'x', choice: 'now', callId: 'c-1' }]);
  reply = { status: 200, ok: true, body: { ok: true, call: { callId: 'c-1', mode: 'announce', held: [{ id: 'h1', state: 'later' }] } } };
  assert.deepStrictEqual(await s.start('dnd'), { callId: 'c-1', held: [{ id: 'h1', state: 'later' }] }, 'P-a/P-e: the start answer gives the id and the held items');
  assert.deepStrictEqual(await s.heartbeat('c-1'), { callId: 'c-1', held: [{ id: 'h1', state: 'later' }] }, 'P-e: a heartbeat gives the held items');
  assert.deepStrictEqual(posts[posts.length - 1][1], { agent: 'bob', action: 'heartbeat', callId: 'c-1' });
  await s.mode('dnd', 'c-1');
  assert.deepStrictEqual(posts[posts.length - 1][1], { agent: 'bob', action: 'mode', mode: 'dnd', callId: 'c-1' });
  reply = { status: 409, ok: false, body: { error: 'no_call' } };
  await s.heartbeat('c-1');
  assert.deepStrictEqual(hung, [1]);
  await assert.rejects(s.start('announce'), /no_call/);
  reply = { status: 403, ok: false, body: { error: 'not_your_call' } };
  await assert.rejects(s.start('announce'), /someone else/);
});

test('speak resolves false when cut (the token moves), true when played, falls back to the device voice', async () => {
  const src = sliceBetween('async function voiceCallSpeak(', '// A spoken message starts a voice turn');
  const run = async ({ on = true, blob = {}, ok = true, cutDuring = false, fallback = true }) => {
    const voicePlay = { token: 3 };
    const dev = [];
    const f = new Function('voicePlay', 'voiceOn', 'voiceTtsBlob', 'voicePlayBlob', 'voiceCallPadBlob', 'voicePrefsNow', 'voiceDeviceSpeak', 'voiceSpeechText', src + '\nreturn voiceCallSpeak;')(
      voicePlay, () => on, async () => blob, async () => { if (cutDuring) voicePlay.token++; return ok; }, async (b) => b, () => ({ deviceVoiceFallback: fallback }), async (s) => { dev.push(s); return true; }, require('../lib/ui-voice').voiceSpeechText);
    return { r: await f('bob', 'Hi.'), dev };
  };
  assert.deepStrictEqual(await run({}), { r: true, dev: [] });
  assert.strictEqual((await run({ cutDuring: true })).r, false);
  const b = await run({ blob: null });
  assert.deepStrictEqual(b, { r: true, dev: [['Hi.']] });
  assert.deepStrictEqual((await run({ on: false })).dev, [['Hi.']]);
  assert.deepStrictEqual((await run({ on: false, fallback: false })).dev, []);
});

test('interjection that finds the turn over is handed back to the controller ({ notRunning: true }, nothing sent here: it sends, joined to an unfinished fragment); other errors toast', async () => {
  const src = sliceBetween('async function voiceCallInterject(', 'async function voiceCallAnswerAsk');
  const run = async (resp) => {
    const sent = [], toasts = [], posts = [];
    const vc = { agent: 'bob' }; const state = { voiceCall: vc };
    const f = new Function('addUserBubble', 'setBubbleTime', 'msgTimeLabel', 'scrollChat', 'voiceCallPost', 'streams', 'setLive', 'paintStatus', 'toast', 'voiceCallSend', 'state', 'stick',
      src.replace(/\bvoiceCall\b(?!Post|Send|Interject)/g, 'state.voiceCall') + '\nreturn voiceCallInterject;')(
      () => ({ el: 1 }), () => {}, () => '', () => {}, async (u, b) => { posts.push([u, b]); return { json: async () => resp }; }, new Map(), () => {}, () => {}, (t) => toasts.push(t), (v, t, el) => sent.push([t, !!el]), state, true);
    const res = await f(vc, 'wait stop');
    return { sent, toasts, posts, res };
  };
  assert.deepStrictEqual((await run({ success: true })).sent, []);
  const a = await run({ success: false, error: 'Agent is not currently processing a turn' });
  assert.deepStrictEqual(a.sent, [], 'the page does not send: the controller decides (merge or a bare new message)');
  assert.deepStrictEqual(a.res, { notRunning: true });
  assert.deepStrictEqual(a.posts[0], ['/api/chat/interject', { agent: 'bob', message: 'wait stop' }]);
  const b = await run({ success: false, error: 'boom' });
  assert.deepStrictEqual(b.sent, []);
  assert.match(b.toasts[0], /boom/);
});

test('page hidden: iOS keeps the call waiting (piece 2: no release); the "call ended" bar comes when it returns; the wake lock is asked for again when visible', () => {
  // changed: anchored on the voice handler itself; the Active list's job poll registers its own visibilitychange listener earlier in the page
  const h = sliceBetween("document.addEventListener('visibilitychange', () => {\n", "window.addEventListener('pagehide'");
  assert.match(h, /if \(voiceCall && !voiceCanStayHidden\(\)\) voiceCallHide\(\)/);   // was voiceCallRelease('hidden'): a hidden page no longer ends the call
  assert.ok(!/voiceCallRelease\('hidden'\)/.test(h));
  assert.match(h, /if \(voiceCall && voiceCall\.hiddenAt\) voiceCallShow\(\)/);
  assert.match(h, /if \(voiceCallBgNote && !voiceCall\) voiceEndedBar\(true\)/);
  assert.match(h, /if \(voiceCall && !voiceCall\.hiddenAt\) voiceWakeAcquire\(voiceCall\)/);
  assert.match(h, /voiceMicStop\(\)[\s\S]*voiceMicCancel\(\)/, 'phase-1 dictation behaviour is kept');
  // run it as an iPhone
  const handlers = [];
  const log = [];
  const doc = { hidden: false, addEventListener: (t, fn) => handlers.push(fn) };
  const state = { voiceCall: { x: 1 }, voiceCallBgNote: false };
  const body = h.replace(/\bvoiceCallBgNote\b/g, 'state.voiceCallBgNote').replace(/\bvoiceCall\b(?!BgNote|Release|Stalled|Hide|Show)/g, 'state.voiceCall');
  new Function('document', 'state', 'voiceCanStayHidden', 'voiceCallRelease', 'voiceCallHide', 'voiceCallShow', 'voiceCallStalled', 'voiceEndedBar', 'voiceWakeAcquire', 'voiceRoomStop', 'voiceTestStop', 'voiceRec', 'voiceMicStop', 'voiceMicCancel', body)(
    doc, state, () => false, (r) => { log.push('release:' + r); state.voiceCall = null; state.voiceCallBgNote = true; }, () => { log.push('hide'); state.voiceCall.hiddenAt = 1; }, () => { log.push('show'); state.voiceCall.hiddenAt = 0; }, () => false, (on) => log.push('bar:' + on), () => log.push('wake'), () => {}, () => {}, { state: 'idle' }, () => {}, () => {});
  doc.hidden = true; handlers[0]();
  assert.deepStrictEqual(log, ['hide']);
  doc.hidden = false; handlers[0]();
  assert.deepStrictEqual(log, ['hide', 'show', 'wake']);
  state.voiceCall = null; state.voiceCallBgNote = true; handlers[0]();   // a call that ended while hidden (hold time): the bar on return
  assert.strictEqual(log[log.length - 1], 'bar:true');
});

test('switching agent or leaving the chat view hangs up', () => {
  assert.match(sliceBetween('function show(name)', 'function hashFor'), /if \(name !== 'chat' && typeof voiceCall !== 'undefined' && voiceCall\) voiceCallHangUp\('chat\.left'\);/);
  assert.match(sliceBetween('async function openChat(name)', "localStorage.setItem('hub-mobile-last'"), /if \(!same && voiceCall\) voiceCallHangUp\('chat\.switch'\);/);
});

test('Voice sheet: Talk mode, Interrupt sensitivity (live), Room check; the old hint is gone', () => {
  const sheet = sliceBetween('function voiceSheet()', 'function openVoiceSheet');
  for (const s of ['Talk mode', 'Hands-free', 'Tap to talk', 'name="vs-mode"', 'Interrupt sensitivity', 'id="vs-sens"', 'Room check', 'vs-room-out']) assert.ok(sheet.includes(s), s);
  assert.match(sheet, /voicePrefsSave\(\{ mode: e\.target\.value \}\)/);
  assert.match(sheet, /voicePrefsSave\(\{ interruptSensitivity: Number\(sens\.value\) \}\)/);
  assert.match(sheet, /if \(voiceCall\) voiceCall\.vad\.setInterruptSensitivity\(Number\(sens\.value\)\)/);
  assert.match(sheet, /if \(voiceCall\) voiceCall\.vad\.setMicLevel\(Number\(level\.value\)\)/);
  assert.match(sheet, /voiceRoomStop\(\)/, 'closing the sheet stops a room check');
  assert.ok(!/Hands-free conversation comes next/.test(js + html));
  assert.match(js, /\+ VOICE_CALL_HELP/);
});

test('room check: 2.5 s speech then 2.5 s quiet, result sets and saves both values, "No speech heard" otherwise', () => {
  const run = sliceBetween('async function voiceRoomRun()', '// ── Voice sheet (menu, Voice) ──');
  assert.match(run, /if \(el < 2\.5\) speech\.push\(db\); else if \(el >= 2\.8 && el < 5\) quiet\.push\(db\)/);
  assert.match(run, /Say a sentence… \$\{Math\.ceil\(2\.5 - el\)\}/);
  assert.match(run, /Now stay quiet… \$\{Math\.ceil\(5 - el\)\}/);
  assert.match(run, /if \(el >= 5\) \{ finish\(\); return; \}/);
  assert.match(run, /No speech heard: check the microphone and its permission\./);
  assert.match(run, /voicePrefsSave\(\{ micLevel: r\.micLevel, interruptSensitivity: r\.interruptSensitivity \}\)/);
  assert.match(run, /voiceCall\.vad\.setMicLevel\(r\.micLevel\)/);
  assert.match(run, /if \(voiceCall\) \{ toast\('Hang up first/);
  const pure = sliceBetween('function voiceRoomResult(', 'const voiceRoom =');
  const f = new Function('voiceRoomCheck', pure + '\nreturn voiceRoomResult;')(C.voiceRoomCheck);
  assert.deepStrictEqual(f([], [-60], 50), { heard: false });
  assert.deepStrictEqual(f([-80, -75, -90], [-80], 50), { heard: false }, 'nothing above -60 dBFS');
  const quietRoom = f([-40, -35, -50, -38, -90, -95], [-75, -78, -80], 50);
  assert.strictEqual(quietRoom.heard, true);
  assert.ok(quietRoom.micLevel > 50, 'low speech raises the mic level');
  assert.ok(quietRoom.interruptSensitivity > 50, 'a quiet room keeps sensitivity high');
  const noisy = f([-25, -22, -28, -90], [-30, -32, -29], 50);
  assert.ok(noisy.interruptSensitivity < 30, 'a noisy room lowers it');
  for (const r of [quietRoom, noisy]) assert.ok(r.micLevel >= 0 && r.micLevel <= 100 && r.interruptSensitivity >= 0 && r.interruptSensitivity <= 100);
});

test('the summary line is not saved: a note in the open chat or a toast', () => {
  const deps = sliceBetween('function voiceCallDeps(vc)', 'function voiceCallStart()');
  assert.match(deps, /summary: \(text\) => \{ if \(chatOpenFor\(agent\)\) \{ addNote\(text\); scrollChat\(true\); \} else toast\(text, 6000\); \}/);
});

test('the call block in mobile.js is still byte-identical to lib/ui-voice-call.js', () => {
  const lib = read('lib/ui-voice-call.js');
  const b = '// ── voice call (begin) ──', e = '// ── voice call (end) ──';
  const norm = (s) => s.split('\n').map(l => l.replace(/^ {4}/, '')).join('\n');
  const libBlock = lib.slice(lib.indexOf(b), lib.indexOf(e) + e.length);
  const jsBlock = js.slice(js.indexOf(b), js.indexOf(e) + e.length);
  assert.ok(libBlock.length > 1000);
  assert.strictEqual(norm(jsBlock), norm(libBlock));
});

// ---- the call's automatic Stop (voiceCallStopTurn): only the fragment's own turn, and only that turn's state is changed ----
function stopTurnEnv(over) {
  const src = sliceBetween('async function voiceCallStopTurn(', 'async function voiceCallAnswerAsk');
  const log = { stopped: [], aborted: [], live: 0 };
  const env = Object.assign({
    streams: new Map(), reattaches: new Map(), stopFetched: {}, voiceCall: null,
    stopTargetFor: (agent) => ({ agent, turnId: 'tA' }),
    stopTurn: async (agent, target) => { log.stopped.push(target.turnId); return { stopped: true, turnId: target.turnId }; },
    stopReattach() {}, stopAnswerOwnsRun: () => true, setLive: () => { log.live++; }, paintStatus() {},
  }, over);
  const names = Object.keys(env);
  const f = new Function(...names, src + '\nreturn voiceCallStopTurn;');
  return { log, env, run: (vc, id) => { env.voiceCall = vc; return f(...names.map(n => env[n]))(vc, id); }, make: () => f(...names.map(n => env[n])) };
}

test('voiceCallStopTurn: only the expected turn is stopped (another running turn: nothing is sent to the hub)', async () => {
  const t = stopTurnEnv({ stopTargetFor: (agent) => ({ agent, turnId: 'tB' }) });
  const vc = { agent: 'bob', callTurns: new Set(['tB']), sendSeq: 2, expecting: true, lastText: 'x' };
  assert.strictEqual(await t.run(vc, 'tA'), false);
  assert.deepStrictEqual(t.log.stopped, []);
  assert.deepStrictEqual([...vc.callTurns], ['tB']);
  assert.strictEqual(await t.run(vc, undefined), false, 'no expected id: no stop');
});

test('voiceCallStopTurn: a turn B that attached during the stop keeps its id, its text and its stream', async () => {
  const streams = new Map();
  const vc = { agent: 'bob', callTurns: new Set(['tA']), sendSeq: 1, expecting: true, lastText: 'a' };
  const stream = { controller: { abort() { aborted.push('A'); } } };
  const aborted = [];
  streams.set('bob', stream);
  const t = stopTurnEnv({ streams, stopTurn: async (agent, target) => {
    vc.callTurns.add('tB'); vc.sendSeq = 2; vc.lastText = 'b text';   // turn B started while the stop was on its way
    streams.set('bob', { controller: { abort() { aborted.push('B'); } } });
    return { stopped: true, turnId: target.turnId };
  } });
  assert.strictEqual(await t.run(vc, 'tA'), true);
  assert.deepStrictEqual([...vc.callTurns], ['tA', 'tB'], 'a newer own turn attached: nothing is cleaned up at all');
  assert.strictEqual(vc.lastText, 'b text');
  assert.strictEqual(vc.expecting, true, 'B is still expected');
  assert.deepStrictEqual(aborted, [], 'B\'s stream is not aborted, A\'s is already replaced');
});

test('voiceCallStopTurn: the plain case still ends the turn\'s stream and clears its id', async () => {
  const aborted = [];
  const streams = new Map([['bob', { controller: { abort() { aborted.push('A'); } } }]]);
  const vc = { agent: 'bob', callTurns: new Set(['tA']), sendSeq: 1, expecting: true, lastText: 'a' };
  const t = stopTurnEnv({ streams });
  assert.strictEqual(await t.run(vc, 'tA'), true);
  assert.deepStrictEqual([...vc.callTurns], []);
  assert.strictEqual(vc.expecting, false);
  assert.deepStrictEqual(aborted, ['A']);
});

test('the page tells the controller each own turn id and passes the expected id to the Stop', () => {
  assert.match(js, /vc\.callTurns\.add\(ev\.turnId\); vc\.lastTurnId = ev\.turnId; voiceCallOwnTurn\(vc, ev\.turnId\);/);
  assert.match(js, /stopTurn: \(turnId\) => voiceCallStopTurn\(vc, turnId\),/);
});

// ---- review round 3 ----

test('round 3 fix 2: hang-up and redial during the stop: the old stream is not aborted, nothing of the new call is touched', async () => {
  const aborted = [];
  const streams = new Map([['bob', { controller: { abort() { aborted.push('A'); } } }]]);
  const vc = { agent: 'bob', callTurns: new Set(['tA']), sendSeq: 1, expecting: true, lastText: 'a' };
  const vc2 = { agent: 'bob', callTurns: new Set(), sendSeq: 0, expecting: false, lastText: '' };
  const t = stopTurnEnv({ streams, stopTurn: async (agent, target) => { t.env.voiceCall = vc2; return { stopped: true, turnId: target.turnId }; } });
  // the page's voiceCall is a variable of the page: the source reads it through env here, so the redial is seen
  const src = sliceBetween('async function voiceCallStopTurn(', 'async function voiceCallAnswerAsk').replace(/\bvoiceCall\b/g, 'ENV.voiceCall');
  const names = Object.keys(t.env);
  t.env.voiceCall = vc;
  const f = new Function('ENV', ...names, src + '\nreturn voiceCallStopTurn;')(t.env, ...names.map(n => t.env[n]));
  assert.strictEqual(await f(vc, 'tA'), true);
  assert.deepStrictEqual(aborted, [], 'the call changed: this device\'s stream is left alone');
  assert.strictEqual(t.log.live, 0);
  assert.deepStrictEqual([...vc.callTurns], ['tA'], 'nothing cleaned up at all');
  assert.strictEqual(vc.expecting, true);
  assert.strictEqual(vc2.expecting, false);
});

test('round 3 fix 2: a new send (sendSeq changed) during the stop: nothing is aborted or cleared', async () => {
  const aborted = [];
  const streams = new Map([['bob', { controller: { abort() { aborted.push('A'); } } }]]);
  const vc = { agent: 'bob', callTurns: new Set(['tA']), sendSeq: 1, expecting: true, lastText: 'a' };
  const t = stopTurnEnv({ streams, stopTurn: async (agent, target) => { vc.sendSeq = 2; return { stopped: true, turnId: target.turnId }; } });
  assert.strictEqual(await t.run(vc, 'tA'), true);
  assert.deepStrictEqual(aborted, []);
  assert.deepStrictEqual([...vc.callTurns], ['tA']);
});

test('round 3 fix 1: the voice send\'s own turn_start is reported with its token; a typed turn during the pending send is not', () => {
  const mk = () => runEvents();
  // pending: a turn_start before the hub answered is held; a refusal reports it without the token
  let r = mk();
  r.vc.sendSeq = 1; r.vc.vtok = { token: 'tk1', seq: 1, accepted: false, rejected: false, typed: false, used: false, cand: null, at: 0 };
  r.f.voiceCallTurnStart({ agent: 'bob', turnId: 'typed-1', origin: { kind: 'user' } });
  assert.deepStrictEqual(r.own, [], 'held while the hub has not said whether it took the send');
  assert.strictEqual(r.vc.vtok.cand, 'typed-1');
  // taken: the held turn is the send's
  r = mk();
  r.vc.sendSeq = 1; r.vc.vtok = { token: 'tk1', seq: 1, accepted: true, rejected: false, typed: false, used: false, cand: null, at: Date.now() };
  r.f.voiceCallTurnStart({ agent: 'bob', turnId: 't1', origin: { kind: 'user' } });
  r.f.voiceCallTurnStart({ agent: 'bob', turnId: 't2', origin: { kind: 'user' } });
  assert.deepStrictEqual(r.own, [['t1', 'tk1'], ['t2', undefined]]);
  // a typed message began: never the token
  r = mk();
  r.vc.sendSeq = 1; r.vc.vtok = { token: 'tk1', seq: 1, accepted: true, rejected: false, typed: true, used: false, cand: null, at: Date.now() };
  r.f.voiceCallTurnStart({ agent: 'bob', turnId: 't3', origin: { kind: 'user' } });
  assert.deepStrictEqual(r.own, [['t3', undefined]]);
});

test('round 3 fix 1: voiceCallSend gives the hub\'s answer to the ticket; refusal reports the held turn without the token, acceptance with it', async () => {
  const src = sliceBetween('function voiceCallSend(', '// The words kept for the background work');
  const mkSend = () => {
    const own = [], holds = [];
    const vc = { agent: 'bob', sendSeq: 0, expecting: false, lastText: '', call: { onOwnTurn: (id, tok) => own.push([id, tok]), onReplyText() {} } };
    const env = { stick: false, addUserBubble: () => ({}), setBubbleTime() {}, msgTimeLabel: () => '', scrollChat() {}, voiceDisplayHook() {}, voiceCall: vc, setTimeout: () => 0,
      sendMessage: (o) => { holds.push(o.onSendResult); return Promise.resolve(); } };
    const names = Object.keys(env);
    return { own, holds, vc, send: new Function(...names, src + '\nreturn voiceCallSend;')(...names.map(n => env[n])) };
  };
  let m = mkSend();
  const p = m.send(m.vc, 'give me a', undefined, 'tk1'); p.catch(() => {});
  m.vc.vtok.cand = 'typed-1';
  m.holds[0](Object.assign(new Error('busy'), { refused: true }));
  await assert.rejects(p);
  assert.deepStrictEqual(m.own, [['typed-1', undefined]]);
  m = mkSend();
  const p2 = m.send(m.vc, 'give me a', undefined, 'tk2');
  m.vc.vtok.cand = 't1';
  m.holds[0](null);
  await p2;
  assert.deepStrictEqual(m.own, [['t1', 'tk2']]);
});

test('round 3 fix 1: sendMessage marks the pending voice send when a typed message begins; the send dep passes the token', () => {
  assert.match(js, /if \(linkOwner && linkOwner\.vtok && !\(fallback && fallback\.voice\)\) linkOwner\.vtok\.typed = true;/);
  assert.match(js, /send: \(text, o\) => voiceCallSend\(vc, text, undefined, o && o\.token\),/);
});

test('round 3 fix 3: the phone passes each reply\'s turn id to onReplyText', () => {
  const r = runEvents();
  r.f.voiceCallTurnStart({ agent: 'bob', turnId: 'tA', origin: { kind: 'user' } });
  r.f.voiceCallTurnDelta({ agent: 'bob', turnId: 'tA', text: 'Hi' });
  r.f.voiceCallTurnEnd({ agent: 'bob', turnId: 'tA', ok: true, reply: 'Hi.' });
  assert.deepStrictEqual(r.replyIds, ['tA', 'tA']);
});
