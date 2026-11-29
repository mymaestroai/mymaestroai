'use strict';
// iPhone voice-call fixes: the echo-text guard, tag-only transcripts (call and server), the iOS talk-over minimum while playing, the detector
// never on an unprocessed microphone, the output pre-roll (deps.prime), 'speaking' shown only when audio plays (deps.speakConfirms) and the
// reconnect that unsticks a line stuck on the lost link. Fake clock, fake vad, fake speak, fake MicVAD / getUserMedia.
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
Object.assign(globalThis, require('../lib/ui-voice'));   // the call file uses these helpers as globals, like the pages
const C = require('../lib/ui-voice-call');
const { voiceCreateCall, voiceCreateVad, voiceVadThresholds } = C;
const client = require('../lib/voice/client');

const tick = async (n = 12) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
const REPLY = 'Got it, thanks for the correction, I will fix it now.';

function harness(over) {
  const h = { t: 1000, timers: [], nextId: 1, log: [], states: [], toasts: [], spoken: [], pend: [], speakOpts: [], sent: [], interjected: [], replies: [], running: false, recorded: [] };
  h.setTimer = (fn, ms) => { const id = h.nextId++; h.timers.push({ id, at: h.t + ms, fn }); return id; };
  h.clearTimer = (id) => { h.timers = h.timers.filter(x => x.id !== id); };
  h.advance = async (ms) => {
    const end = h.t + ms;
    for (;;) {
      const due = h.timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      h.timers = h.timers.filter(x => x !== due); h.t = due.at; due.fn(); await tick();
    }
    h.t = end; await tick();
  };
  h.speak = (text, opts) => new Promise((resolve) => { h.spoken.push(text); h.speakOpts.push(opts); h.log.push('speak:' + text); h.pend.push(resolve); });
  h.finish = async (ok = true) => { const r = h.pend.shift(); if (r) r(ok); await tick(); };
  h.vad = { start: async (hd) => { h.vadHandlers = hd; }, stop() {}, setPlaybackActive() {}, setMuted() {} };
  h.deps = {
    agent: 'a1', now: () => h.t, setTimer: h.setTimer, clearTimer: h.clearTimer, prefs: () => ({ continueWait: 0, thinkingSound: false }),
    vad: h.vad, stt: async (audio) => audio.text, isTurnRunning: () => h.running,
    send: async (t) => { h.sent.push(t); h.running = true; }, interject: async (t) => { h.interjected.push(t); }, stop: () => { h.log.push('stop'); },
    speak: h.speak, cancelSpeech: () => { h.log.push('cancelSpeech'); const r = h.pend.shift(); if (r) r(false); },
    answerAsk() {},
    server: { start: async () => ({ callId: 'c1', held: [] }), heartbeat: async () => ({ held: [] }), mode: async () => {}, end: async () => ({ held: [] }), decide: async () => {} },
    ui: { state: (n) => h.states.push(n), toast: (m) => h.toasts.push(m), reply: (k) => h.replies.push(k) },
  };
  Object.assign(h.deps, over || {});
  h.call = voiceCreateCall(h.deps);
  h.last = () => h.states[h.states.length - 1];
  return h;
}
async function started(over) { const h = harness(over); assert.strictEqual(await h.call.start(), true); return h; }
// The person says hello, the agent's reply starts playing (one sentence: REPLY).
async function replyPlaying(over) {
  const h = await started(over);
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'hello there' }); await tick();
  assert.deepStrictEqual(h.sent, ['hello there']);
  h.call.onReplyText(REPLY + ' ', false);   // streaming: a sentence followed by more text is complete
  await tick();
  assert.deepStrictEqual(h.spoken, [REPLY]);
  return h;
}

// ── 1. the echo-text guard ──
// The guard applies only where echo is plausible: deps.echoGuard (the phone page on iOS) or a detector track without echo cancellation.
test('echo guard: the reply\'s own words heard over it are dropped and the cut reply is read on', async () => {
  const h = await replyPlaying({ echoGuard: true });
  h.vadHandlers.onSpeechStart();   // the speaker's echo passes the detector: the reply is cut
  assert.ok(h.log.includes('cancelSpeech'));
  h.vadHandlers.onSpeechEnd({ text: 'it thanks for the correc' });
  await tick();
  assert.deepStrictEqual(h.interjected, [], 'not sent as the person\'s words');
  assert.deepStrictEqual(h.sent, ['hello there']);
  assert.deepStrictEqual(h.spoken, [REPLY, REPLY], 'the cut reply is read on');
  assert.strictEqual(h.replies[h.replies.length - 1], 'resume');
});

test('echo guard: other words said over the reply are sent and the reply stays cut', async () => {
  const h = await replyPlaying({ echoGuard: true });
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: 'stop please' });
  await tick();
  assert.deepStrictEqual(h.interjected, ['stop please']);
  assert.deepStrictEqual(h.spoken, [REPLY], 'not read again');
});

test('echo guard: the same words said in quiet (no playback, after the echo hold) are sent', async () => {
  const h = await replyPlaying({ echoGuard: true });
  await h.finish();
  await h.advance(5000);
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: 'thanks for the correction' });
  await tick();
  assert.deepStrictEqual(h.interjected, ['thanks for the correction']);
});

test('echo guard: an echo is not saved as the person\'s words in a recorded call', async () => {
  const rec = { begin() {}, drop() {}, end: () => ({ seq: 7 }) };
  const recorded = [];
  const h = await replyPlaying({ echoGuard: true, recorder: rec, recordTranscript: (seq, t) => recorded.push([seq, t]), recordReplyText() {} });
  recorded.length = 0;
  h.vadHandlers.onSpeechBegin(); h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: 'thanks for the correction I will' });
  await tick();
  assert.deepStrictEqual(recorded, []);
  assert.deepStrictEqual(h.interjected, []);
});

// Changed with review r1: an echo is ONE contiguous run of 3 words or more (the last may be cut short); words in order with gaps, or 2 words,
// dropped real answers ('yes do it', 'option two').
test('voiceEchoMatch: one contiguous run of the spoken words, 3 words at least, the last may be cut short; never a stop command', () => {
  assert.strictEqual(C.voiceEchoMatch('it thanks for the correc', REPLY), true);
  assert.strictEqual(C.voiceEchoMatch('thanks for the correction I will', REPLY), true);
  assert.strictEqual(C.voiceEchoMatch('got it thanks the fix', REPLY), false, 'words in order with gaps are not an echo');
  assert.strictEqual(C.voiceEchoMatch('yes do it', 'Should I do it?'), false);
  assert.strictEqual(C.voiceEchoMatch('don\'t send it', 'I can send it now.'), false);
  assert.strictEqual(C.voiceEchoMatch('option two', 'option one is email, option two is phone'), false);
  assert.strictEqual(C.voiceEchoMatch('is that right', 'That is the right approach.'), false);
  assert.strictEqual(C.voiceEchoMatch('thanks for the c', REPLY), false, 'a cut-short last word needs 2 letters');
  assert.strictEqual(C.voiceEchoMatch('it thanks for the correc', 'Got it, thanks for the correction'.replace('thanks', 'many thanks')), false, 'not contiguous');
  assert.strictEqual(C.voiceEchoMatch('stop please', REPLY), false);
  assert.strictEqual(C.voiceEchoMatch('now', REPLY), false, 'one word is never taken for an echo');
  assert.strictEqual(C.voiceEchoMatch('stop', 'stop the music'), false);
  assert.strictEqual(C.voiceEchoMatch('what about tomorrow then', REPLY), false);
});

// ── 2. transcripts that are only tags ──
test('echo gate: without echoGuard and with echo cancellation on, the reply\'s own words heard over it are the person\'s (sent)', async () => {
  const h = await replyPlaying();   // no echoGuard, the fake detector has no info()
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: 'it thanks for the correc' });
  await tick();
  assert.deepStrictEqual(h.interjected, ['it thanks for the correc']);
  assert.deepStrictEqual(h.spoken, [REPLY]);
  const g = await replyPlaying({ echoGuard: false });
  g.vad.info = () => ({ echoCancellation: true });   // the controller asks the detector when the transcript comes
  g.vadHandlers.onSpeechStart();
  g.vadHandlers.onSpeechEnd({ text: 'it thanks for the correc' });
  await tick();
  assert.deepStrictEqual(g.interjected, ['it thanks for the correc']);
});

test('echo gate: a detector track without echo cancellation (vad.info) turns the guard on without echoGuard', async () => {
  const h = await replyPlaying();
  h.vad.info = () => ({ echoCancellation: false });
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: 'it thanks for the correc' });
  await tick();
  assert.deepStrictEqual(h.interjected, []);
  assert.deepStrictEqual(h.spoken, [REPLY, REPLY]);
});

test('echo guard with speakConfirms: a line enters the echo texts only once it is audible (its onPlaying)', async () => {
  const h = await replyPlaying({ echoGuard: true, speakConfirms: true });
  h.vadHandlers.onSpeechStart();   // the line's audio never started: nothing of it can be echoed
  h.vadHandlers.onSpeechEnd({ text: 'it thanks for the correc' });
  await tick();
  assert.deepStrictEqual(h.interjected, ['it thanks for the correc']);
  const g = await replyPlaying({ echoGuard: true, speakConfirms: true });
  g.speakOpts[0].onPlaying();   // the reply's audio plays
  g.vadHandlers.onSpeechStart();
  g.vadHandlers.onSpeechEnd({ text: 'it thanks for the correc' });
  await tick();
  assert.deepStrictEqual(g.interjected, []);
  assert.deepStrictEqual(g.spoken, [REPLY, REPLY]);
});

test('an empty transcript (\'\') for a piece begun over the reply that cut it reads the reply on (where echo is plausible); begun in quiet it does not', async () => {
  const h = await replyPlaying({ echoGuard: true });
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: '' });   // the server strips '(buzzing)' to ''
  await tick();
  assert.deepStrictEqual(h.interjected, []);
  assert.deepStrictEqual(h.spoken, [REPLY, REPLY], 'the cut reply is read on');
  assert.strictEqual(h.replies[h.replies.length - 1], 'resume');
  const q = await replyPlaying();
  await q.finish();
  await q.advance(5000);
  q.vadHandlers.onSpeechStart();
  q.vadHandlers.onSpeechEnd({ text: '', length: 32000 });
  await tick();
  assert.deepStrictEqual(q.spoken, [REPLY], 'in quiet: nothing read again');
  assert.deepStrictEqual(q.toasts, ['I didn\'t catch that.']);
  // no echo guard (a desktop with echo cancellation): an empty 'stop' keeps the reply cut
  const g = await replyPlaying();
  g.vadHandlers.onSpeechStart();
  g.vadHandlers.onSpeechEnd({ text: '' });
  await tick();
  assert.deepStrictEqual(g.spoken, [REPLY], 'not read on');
});

test('echo: a cut-short last word needs 3 letters and at most one more; never "card" for "cash"', () => {
  assert.strictEqual(C.voiceEchoMatch('use the card', 'You can use the cash instead.'), false);
  assert.strictEqual(C.voiceEchoMatch('it thanks for the correc', 'Got it, thanks for the correction, I will fix it now.'), true);
  assert.strictEqual(C.voiceEchoMatch('thanks for the co', 'Got it, thanks for the correction.'), false);
  assert.strictEqual(C.voiceEchoMatch('use the blue', 'Use the blur tool.'), false, 'two words before a same-length near word: not echo');
  assert.strictEqual(C.voiceEchoMatch('please send to Alice', 'Please send to Alicia'), false, 'a misheard or changed last word is never echo: a correction is kept');
  assert.strictEqual(C.voiceEchoMatch('it thanks for the corro', 'Got it, thanks for the correction, I will fix it now.'), false, 'a garbled last word is not accepted (the price of never dropping a correction)');
  assert.strictEqual(C.voiceEchoMatch('please use the blue', 'Please use the blur tool.'), false, 'blue is a whole word as long as blur: never a garbled cut');
  assert.strictEqual(C.voiceEchoMatch('thanks for the correc', 'Got it, thanks for the correction.'), true, 'a genuine shorter prefix');
});

test('an empty transcript for a piece that cut the first line while its audio was still on its way reads it on (echo guard on)', async () => {
  const h = await started({ echoGuard: true, speakConfirms: true });
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'hello there' }); await tick();
  h.call.onReplyText(REPLY + ' ', false);
  await tick();
  assert.deepStrictEqual(h.spoken, [REPLY]);   // speak started, onPlaying not yet
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: '' });
  await tick();
  assert.deepStrictEqual(h.spoken, [REPLY, REPLY], 'the cut first line is read on');
});

test('a tag-only transcript heard over the reply counts as no words: not sent, the cut reply is read on', async () => {
  const h = await replyPlaying();
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: '(buzzing)' });
  await tick();
  assert.deepStrictEqual(h.interjected, []);
  assert.deepStrictEqual(h.spoken, [REPLY, REPLY]);
});

test('a tag-only transcript in quiet is an empty transcript: not sent, "I didn\'t catch that." for a long piece', async () => {
  const h = await started();
  for (const text of ['[BLANK_AUDIO]', '(static) (music)']) {
    const audio = { text, length: 32000 };
    h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd(audio); await tick();
  }
  assert.deepStrictEqual(h.sent, []);
  assert.deepStrictEqual(h.toasts, ['I didn\'t catch that.', 'I didn\'t catch that.']);
  assert.strictEqual(C.voiceIsNonSpeech('(buzzing)'), true);
  assert.strictEqual(C.voiceIsNonSpeech('(laughs) okay'), false);
});

test('server: stripNonSpeech empties a tag-only transcript; client.stt returns \'\' for one', async () => {
  assert.strictEqual(client.stripNonSpeech('(buzzing)'), '');
  assert.strictEqual(client.stripNonSpeech(' [BLANK_AUDIO] '), '');
  assert.strictEqual(client.stripNonSpeech('(static) (music)'), '');
  assert.strictEqual(client.stripNonSpeech('hello (laughs)'), 'hello (laughs)');
  assert.strictEqual(client.stripNonSpeech('hello'), 'hello');
  const spawnImpl = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = new EventEmitter(); c.kill = () => {};
    c.stdin.write = (s) => { for (const l of s.split('\n').filter(Boolean)) { const m = JSON.parse(l); setImmediate(() => c.stdout.emit('data', Buffer.from(JSON.stringify({ id: m.id, ok: true, text: '(buzzing)', ms: 1 }) + '\n'))); } };
    return c;
  };
  const cl = client.createVoiceClient({ engine: { paths: { worker: '/x/w.js', dir: '/x' }, status: () => ({ stt: { model: 'tiny.en' } }) }, spawnImpl, idleMs: 0 });
  const r = await cl.stt(new Float32Array(1600).fill(0.1), 16000);
  assert.strictEqual(r.text, '');
  cl.stop();
});

// ── 3 and 4: the VAD adapter ──
function vadWorld(extra, settings) {
  const w = { setOpts: [], opens: [], infos: [] };
  const mk = (c) => {
    const s = Object.assign({ deviceId: 'dev-1' }, typeof settings === 'function' ? settings(c, w.opens.length) : settings || { echoCancellation: true });
    const t = { enabled: true, readyState: 'live', label: 'Mic', getSettings: () => s, stop() { t.readyState = 'ended'; }, addEventListener() {}, removeEventListener() {} };
    return { getTracks: () => [t], getAudioTracks: () => [t] };
  };
  const ctx = {
    sampleRate: 48000, state: 'running', resume: async () => {}, close: async () => {},
    createMediaStreamSource: (s) => ({ stream: s, connect() {}, disconnect() {} }), createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
    createMediaStreamDestination: () => ({ stream: { getTracks: () => [], getAudioTracks: () => [] } }),
  };
  const nav = { mediaDevices: { getUserMedia: async (c) => { w.opens.push(c); if (w.failSecond && w.opens.length === 2) throw Object.assign(new Error('busy'), { name: 'NotReadableError' }); return mk(c); },
    addEventListener() {}, removeEventListener() {}, enumerateDevices: async () => [] } };
  const MicVAD = { new: async (o) => { await o.getStream(); return { start: async () => {}, pause: async () => {}, destroy: async () => {}, setOptions: (x) => w.setOpts.push(x) }; } };
  const win = { AudioContext: function () { return ctx; }, vad: { MicVAD }, setTimeout, clearTimeout };
  const vad = voiceCreateVad(Object.assign({ win, nav, micLevel: 50, loadScript: async () => {} }, extra || {}));
  return { w, vad };
}
const lastOpts = (w) => w.setOpts[w.setOpts.length - 1];

// Changed with review r1: strictTalkOver alone keeps the capped sensitivity with its normal frames (12 frames made a real "stop" too slow);
// only a detector track without echo cancellation needs VOICE_NOEC_MIN_FRAMES (9) while playing.
test('iOS talk-over: while a reply plays the sensitivity is capped with its normal frames; not playing it is as before', async () => {
  const { w, vad } = vadWorld({ strictTalkOver: true, interruptSensitivity: 50 });
  await vad.start({});
  vad.setPlaybackActive(true);
  assert.strictEqual(lastOpts(w).minSpeechMs, voiceVadThresholds(20, true).minSpeechFrames * 32);
  assert.strictEqual(lastOpts(w).positiveSpeechThreshold, voiceVadThresholds(20, true).positiveSpeechThreshold);
  vad.setPlaybackActive(false, true);
  assert.strictEqual(lastOpts(w).minSpeechMs, voiceVadThresholds(50, false).minSpeechFrames * 32);
  await vad.stop();
  const b = vadWorld({ interruptSensitivity: 50 });   // not iOS, echo cancellation on: as before
  await b.vad.start({}); b.vad.setPlaybackActive(true);
  assert.strictEqual(lastOpts(b.w).minSpeechMs, voiceVadThresholds(50, true).minSpeechFrames * 32);
  await b.vad.stop();
});

test('a detector track without echo cancellation keeps the strict thresholds and needs 9 frames while playing, even without strictTalkOver; micInfo reports it', async () => {
  const { w, vad } = vadWorld({ interruptSensitivity: 50 }, { echoCancellation: false });
  const infos = [];
  await vad.start({ onMicInfo: (i) => infos.push(i) });
  assert.strictEqual(infos[0].echoCancellation, false);
  vad.setPlaybackActive(true);
  assert.strictEqual(C.VOICE_NOEC_MIN_FRAMES, 9);
  assert.strictEqual(lastOpts(w).minSpeechMs, Math.max(9, voiceVadThresholds(20, true).minSpeechFrames) * 32);
  assert.ok(lastOpts(w).minSpeechMs >= 9 * 32);
  assert.strictEqual(lastOpts(w).positiveSpeechThreshold, voiceVadThresholds(20, true).positiveSpeechThreshold);
  await vad.stop();
});

test('recording tap on iOS: no second unprocessed stream is opened; the processed call source is tapped', async () => {
  const { w, vad } = vadWorld({ strictTalkOver: true });
  await vad.start({});
  const r = await vad.openRecordingTap(true);
  assert.strictEqual(r.processing, 'processed');
  assert.strictEqual(r.node, vad.tapNode());
  assert.strictEqual(w.opens.length, 1, 'only the call microphone');
  await vad.stop();
});

test('recording tap: an unusable second track never reopens the call microphone without echo cancellation', async () => {
  const a = vadWorld({}, { echoCancellation: true });   // the second track still says echo cancellation on: unusable
  await a.vad.start({});
  const r = await a.vad.openRecordingTap(true);
  assert.strictEqual(r.processing, 'processed'); assert.strictEqual(r.node, a.vad.tapNode());
  assert.strictEqual(a.w.opens.length, 2);
  assert.ok(a.w.opens.every((c, i) => i === 1 || c.audio.echoCancellation !== false), 'the call microphone keeps echo cancellation');
  await a.vad.stop();
  const b = vadWorld({});
  b.w.failSecond = true;
  await b.vad.start({});
  const r2 = await b.vad.openRecordingTap(true);
  assert.strictEqual(r2.processing, 'processed'); assert.strictEqual(r2.node, b.vad.tapNode());
  assert.strictEqual(b.w.opens.length, 2, 'no reopen of the call microphone');
  await b.vad.stop();
});

// ── 5. the pre-roll ──
test('prime: before the first line of the call, not the second, again after a reconnect and after 21 s idle', async () => {
  const h = await started({ prime: () => { h.log.push('prime'); return Promise.resolve(true); } });
  h.call.onReplyText('One. Two.', true);
  await tick();
  await h.finish(); await h.finish();
  assert.deepStrictEqual(h.log.filter(x => x === 'prime' || x.startsWith('speak:')), ['prime', 'speak:One.', 'speak:Two.']);
  h.call.setLinkLost(true); h.call.setLinkLost(false);
  await tick(); await h.finish();
  assert.deepStrictEqual(h.log.filter(x => x === 'prime' || x.startsWith('speak:')).slice(3), ['prime', 'speak:Reconnected.']);
  await h.advance(5000);
  h.call.onAsk({ request_id: 'q1', question: 'Soon?', options: [] });
  await tick(); await h.finish();
  assert.deepStrictEqual(h.log.filter(x => x === 'prime' || x.startsWith('speak:')).slice(5), ['speak:Soon?'], 'not after 5 s');
  await h.advance(21000);
  h.call.onAsk({ request_id: 'q2', question: 'Still there?', options: [] });
  await tick();
  assert.deepStrictEqual(h.log.filter(x => x === 'prime' || x.startsWith('speak:')).slice(6), ['prime', 'speak:Still there?']);
});

test('prime: one that never answers holds the first line 1000 ms at most; a line cancelled meanwhile is not spoken', async () => {
  const h = await started({ prime: () => new Promise(() => {}) });
  h.call.onReplyText('One.', true);
  await h.advance(999);
  assert.deepStrictEqual(h.spoken, []);
  await h.advance(1);
  assert.deepStrictEqual(h.spoken, ['One.']);
  const g = await started({ prime: () => new Promise(() => {}) });
  g.call.onReplyText('One.', true);
  await tick();
  g.call.setMuted(true);
  assert.strictEqual(g.call.interrupt(), true, 'the waiting line is cut');
  await g.advance(1000);
  assert.deepStrictEqual(g.spoken, [], 'cancelled while priming: never spoken');
});

// ── 6. 'speaking' only when the audio plays ──
test('speakConfirms: the state stays thinking until onPlaying(), then speaking', async () => {
  const h = await started({ speakConfirms: true });
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'hello there' }); await tick();
  assert.strictEqual(h.last(), 'thinking');
  h.call.onReplyText('One. Two', false);
  await tick();
  assert.deepStrictEqual(h.spoken, ['One.']);
  assert.strictEqual(h.last(), 'thinking', 'not shown while the audio is not playing');
  assert.strictEqual(typeof h.speakOpts[0].onPlaying, 'function');
  h.speakOpts[0].onPlaying();
  assert.strictEqual(h.last(), 'speaking');
});

test('without speakConfirms the state is speaking at once (as before), and d.speak still gets { onPlaying }', async () => {
  const h = await started();
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'hello there' }); await tick();
  h.call.onReplyText('One. ', false);
  await tick();
  assert.strictEqual(h.last(), 'speaking');
  assert.strictEqual(typeof h.speakOpts[0].onPlaying, 'function');
});

// ── 7. the reconnect unsticks a line stuck on the lost link ──
// Changed with review r1: only a line never heard (speakConfirms, its onPlaying never came) is stuck; before, any line playing across a reconnect was cut.
test('reconnect: a line stuck on the lost link is cut (not a barge-in) and spoken again by a fresh d.speak, behind "Reconnected."', async () => {
  const h = await started({ speakConfirms: true });
  let n = 0;
  h.deps.speak = (text) => { h.spoken.push(text); n++; return n === 1 ? new Promise(() => {}) : Promise.resolve(true); };   // the first one never ends
  h.deps.cancelSpeech = () => { h.log.push('cancelSpeech'); };
  h.call.onReplyText('One. Two.', true);
  await tick();
  assert.deepStrictEqual(h.spoken, ['One.']);
  h.call.setLinkLost(true);
  h.call.setLinkLost(false);
  await tick();
  assert.ok(h.log.includes('cancelSpeech'), 'the stuck line was cut');
  assert.deepStrictEqual(h.spoken, ['One.', 'Reconnected.', 'One.', 'Two.']);
  assert.ok(!h.replies.includes('drop'), 'not a barge-in');
  assert.strictEqual(h.last(), 'listening');
});

test('reconnect: a line confirmed playing (onPlaying) goes on: not cut, not spoken again; without speakConfirms a line is never cut', async () => {
  for (const confirms of [true, false]) {
    const h = await started({ speakConfirms: confirms });
    h.call.onReplyText('One. Two.', true);
    await tick();
    assert.deepStrictEqual(h.spoken, ['One.']);
    if (confirms) h.speakOpts[0].onPlaying();
    h.call.setLinkLost(true);
    h.call.setLinkLost(false);
    await tick();
    assert.ok(!h.log.includes('cancelSpeech'), 'not cut (speakConfirms ' + confirms + ')');
    assert.deepStrictEqual(h.spoken, ['One.']);
    await h.finish(); await h.finish(); await h.finish();
    assert.deepStrictEqual(h.spoken, ['One.', 'Two.', 'Reconnected.'], 'One. is not spoken again');
  }
});

test('speakConfirms per line: a later line whose audio has not started within 1500 ms shows thinking, its onPlaying shows speaking', async () => {
  const h = await started({ speakConfirms: true });
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'hello there' }); await tick();
  h.call.onReplyText('One. Two.', true);
  await tick();
  h.speakOpts[0].onPlaying();
  assert.strictEqual(h.last(), 'speaking');
  await h.finish();
  assert.deepStrictEqual(h.spoken, ['One.', 'Two.']);
  await h.advance(1499);
  assert.strictEqual(h.last(), 'speaking');
  await h.advance(1);
  assert.strictEqual(h.last(), 'thinking', 'the second line hangs: not shown as speaking');
  h.speakOpts[0].onPlaying();   // the first line's (late) onPlaying acts only for its own line
  assert.strictEqual(h.last(), 'thinking');
  h.speakOpts[1].onPlaying();
  assert.strictEqual(h.last(), 'speaking');
});

test('speakConfirms per line: a later line confirmed in time never flips to thinking', async () => {
  const h = await started({ speakConfirms: true });
  h.call.onReplyText('One. Two.', true);
  await tick();
  h.speakOpts[0].onPlaying();
  await h.finish();
  h.speakOpts[1].onPlaying();
  await h.advance(3000);
  assert.ok(!h.states.slice(h.states.lastIndexOf('speaking')).includes('thinking'));
  assert.strictEqual(h.last(), 'speaking');
});

test('desktop (keep-alive, no d.prime): the 300 ms wait only before the first line and after a reconnect, never after idle', async () => {
  const h = await started({ keepAlive: { start() {}, stop() {} } });
  h.call.onReplyText('One.', true);
  await tick();
  assert.deepStrictEqual(h.spoken, [], 'the first line waits');
  await h.advance(300);
  assert.deepStrictEqual(h.spoken, ['One.']);
  await h.finish();
  await h.advance(21000);
  h.call.onAsk({ request_id: 'q1', question: 'Still there?', options: [] });
  await tick();
  assert.deepStrictEqual(h.spoken, ['One.', 'Still there?'], 'no wait after 21 s idle');
  await h.finish();
  h.call.setLinkLost(true); h.call.setLinkLost(false);
  await tick();
  assert.deepStrictEqual(h.spoken, ['One.', 'Still there?'], 'after a reconnect it waits again');
  await h.advance(300);
  assert.deepStrictEqual(h.spoken, ['One.', 'Still there?', 'Reconnected.']);
});
