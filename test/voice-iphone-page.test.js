'use strict';
// iPhone voice-call fixes on the phone page (mobile.js, outside the synced controller block): a TTS request that cannot hang, a playback watchdog,
// the output made ready before every piece (iOS 'interrupted' contexts included), the speak confirmation (opts.onPlaying, deps.speakConfirms) and deps.prime.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mob = fs.readFileSync(path.join(__dirname, '..', 'mobile.js'), 'utf8');
const between = (a, b) => { const i = mob.indexOf(a), j = mob.indexOf(b, i + a.length); assert.ok(i >= 0 && j > i, a + ' .. ' + b); return mob.slice(i, j); };
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// A fake clock: setTimeout / setInterval / Date driven by advance(ms).
function clock() {
  const c = { now: 1000, seq: 0, timers: new Map() };
  c.setTimeout = (f, ms) => { const id = ++c.seq; c.timers.set(id, { f, at: c.now + Math.max(0, ms || 0), every: 0 }); return id; };
  c.setInterval = (f, ms) => { const id = ++c.seq; c.timers.set(id, { f, at: c.now + ms, every: ms }); return id; };
  c.clearTimeout = c.clearInterval = (id) => { c.timers.delete(id); };
  c.Date = { now: () => c.now };
  c.advance = async (ms) => {
    const end = c.now + ms;
    for (;;) {
      let next = null;
      for (const [id, t] of c.timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
      if (!next) break;
      const [id, t] = next; c.now = t.at;
      if (t.every) t.at += t.every; else c.timers.delete(id);
      t.f();
      await flush(2);
    }
    c.now = end; await flush(2);
  };
  return c;
}
const settledState = (p) => { const s = { done: false, value: undefined }; p.then((v) => { s.done = true; s.value = v; }); return s; };

// ── 1. TTS timeout ──
function ttsEnv(o = {}) {
  const ck = clock(); const calls = [];
  const api = (p, opts) => { calls.push({ p, opts }); return new Promise((res, rej) => { if (opts && opts.signal) opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }); if (o.answer) res(o.answer()); }); };
  const voicePlay = { token: 1, told: false, audio: null, el: null, cancel: null };
  const src = between('function voiceStopPlayback() {', 'function voicePlayBlob(');
  const env = new Function('voiceOn', 'api', 'voiceSpeedFor', 'voicePlay', 'toast', 'voiceCall', 'voiceLinkAlive', 'voiceLinkNetFail', 'window', 'setTimeout', 'clearTimeout', 'voiceDisplayHook',
    src + '\nreturn { voiceTtsBlob, voiceStopPlayback };')(() => true, api, () => 1, voicePlay, () => {}, null, () => {}, () => {}, {}, ck.setTimeout, ck.clearTimeout, undefined);
  return { ...env, ck, calls, voicePlay };
}

test('TTS: a request on a dead link fails after 10 s (null) instead of hanging, and carries an abort signal', async () => {
  const e = ttsEnv();
  const s = settledState(e.voiceTtsBlob('a', 'Hello.'));
  await flush();
  assert.ok(e.calls[0].opts.signal, 'the request carries a signal');
  assert.strictEqual(e.calls[0].p, '/api/voice/tts');
  await e.ck.advance(9900); assert.strictEqual(s.done, false, 'still waiting before 10 s');
  // changed with review r1: 10 s + 60 ms per character ('Hello.': 10.36 s)
  await e.ck.advance(400); assert.strictEqual(s.done, false, 'still waiting at 10.3 s');
  await e.ck.advance(100); assert.strictEqual(s.done, true, 'given up at 10.36 s'); assert.strictEqual(s.value, null);
  assert.strictEqual(e.ck.timers.size, 0, 'no timer left');
});

test('TTS: the timeout is 10 s + 60 ms per character, 30 s at most', async () => {
  const text = 'x'.repeat(100);   // 10 s + 6 s
  const e = ttsEnv();
  const s = settledState(e.voiceTtsBlob('a', text));
  await flush();
  await e.ck.advance(15900); assert.strictEqual(s.done, false, 'still waiting before 16 s');
  await e.ck.advance(200); assert.strictEqual(s.done, true); assert.strictEqual(s.value, null);
  const long = ttsEnv();
  const t = settledState(long.voiceTtsBlob('a', 'y'.repeat(1000)));   // 70 s: capped
  await flush();
  await long.ck.advance(29900); assert.strictEqual(t.done, false);
  await long.ck.advance(200); assert.strictEqual(t.done, true); assert.strictEqual(t.value, null);
});

test('TTS: a stop (voiceStopPlayback) aborts the requests in flight; a normal answer clears its timer', async () => {
  const e = ttsEnv();
  const s = settledState(e.voiceTtsBlob('a', 'One.'));
  await flush(); e.voiceStopPlayback(); await flush();
  assert.strictEqual(s.done, true); assert.strictEqual(s.value, null);
  const ok = ttsEnv({ answer: () => ({ status: 200, ok: true, headers: { get: () => null }, blob: async () => ({ size: 3 }) }) });
  const b = await ok.voiceTtsBlob('a', 'Two.');
  assert.ok(b && b.size === 3); assert.strictEqual(ok.ck.timers.size, 0, 'the 10 s timer is cleared');
  assert.strictEqual(ok.voicePlay.ttsAborts.size, 0, 'nothing left to abort');
});

// ── 2. playback watchdog, onPlaying, 3. readiness ──
class FakeAudio {
  constructor() { FakeAudio.made.push(this); this.plays = 0; this.paused = true; this.ended = false; this.currentTime = 0; this.duration = NaN; this.src = ''; }
  play() { this.plays++; this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}
FakeAudio.made = [];
function playEnv(o = {}) {
  FakeAudio.made = [];
  const ck = clock();
  const voicePlay = { token: 1, audio: null, url: null, cancel: null };
  const voiceDisp = o.voiceDisp || { cur: null, shared: { ctx: null, routes: new WeakMap() } };
  const helpers = between('function voiceDispRoutesLost() {', 'function voiceDispAgentDefault(');
  const resume = between('function voiceResumeCapped(ctx, ms) {', '// The link is back');
  const play = between('function voicePlayBlob(blob, my, meta)', '// report (optional)');
  const env = new Function('voicePlay', 'voiceDisp', 'Audio', 'URL', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'voiceCall', 'voiceDisplayRoute', 'voiceDispPagePrep', 'voiceRouteWait', 'voiceDisplayHook', 'voiceNoteNormalized', 'voiceOwnRoutes',
    helpers + '\n' + resume + '\n' + play + '\nreturn { voicePlayBlob, voiceReplyCtx, voiceOutReady };')(
    voicePlay, voiceDisp, FakeAudio, { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, ck.setTimeout, ck.clearTimeout, ck.setInterval, ck.clearInterval, ck.Date, null, o.route, undefined, undefined, undefined, undefined, new WeakMap());
  return { ...env, ck, voicePlay, voiceDisp };
}

test('watchdog: no "playing" within 2500 ms -> the piece fails (false), the element is paused, no timer left', async () => {
  const e = playEnv();
  const s = settledState(e.voicePlayBlob({ size: 3 }, 1, { text: 'A.' }));
  await flush(); const a = e.voicePlay.audio; assert.strictEqual(a.plays, 1);
  await e.ck.advance(2400); assert.strictEqual(s.done, false);
  await e.ck.advance(200); assert.strictEqual(s.done, true); assert.strictEqual(s.value, false);
  assert.strictEqual(a.paused, true); assert.strictEqual(a.onplaying, null); assert.strictEqual(e.ck.timers.size, 0);
  assert.strictEqual(e.voicePlay.cancel, null);
});

test('watchdog: the position stuck for 2000 ms while not paused -> false; onPlaying was called once (unrouted: on playing)', async () => {
  const e = playEnv(); let heard = 0;
  const s = settledState(e.voicePlayBlob({ size: 3 }, 1, { text: 'A.', onPlaying: () => heard++ }));
  await flush(); const a = e.voicePlay.audio; a.duration = 30;
  a.onplaying(); assert.strictEqual(heard, 1, 'heard at once: nothing captured the element');
  await e.ck.advance(500); a.currentTime = 0.2; a.onplaying();   // it moved at 500 ms (seen by the 750 ms check); a second 'playing' confirms nothing again
  await e.ck.advance(2000); assert.strictEqual(s.done, false, 'stuck for less than 2000 ms');
  await e.ck.advance(300); assert.strictEqual(s.done, true); assert.strictEqual(s.value, false);
  assert.strictEqual(heard, 1); assert.strictEqual(e.ck.timers.size, 0);
});

// Changed with review r1: no fixed end deadline (duration + 2 s cut long pieces whose duration was underestimated); only no progress fails.
test('watchdog: a piece that keeps advancing 10 s past its duration is not cut; stalled 2000 ms it fails, paused by the system 8000 ms; ended without the event -> true; a normal end -> true', async () => {
  const e = playEnv();
  const s = settledState(e.voicePlayBlob({ size: 3 }, 1, {}));
  await flush(); const a = e.voicePlay.audio; a.duration = 1;
  const t0 = e.ck.now; let frozen = null;
  Object.defineProperty(a, 'currentTime', { get: () => frozen !== null ? frozen : (e.ck.now - t0) / 1000, configurable: true });   // keeps moving, past the duration
  a.onplaying();
  await e.ck.advance(11000); assert.strictEqual(s.done, false, 'still advancing: not cut');
  frozen = a.currentTime;   // stops advancing while still playing: a stall
  await e.ck.advance(1900); assert.strictEqual(s.done, false);
  await e.ck.advance(400); assert.strictEqual(s.done, true); assert.strictEqual(s.value, false);
  assert.strictEqual(e.ck.timers.size, 0);
  // paused by the system (a call alert, Siri): 8 s before the line is given up
  const pz = playEnv();
  const ps = settledState(pz.voicePlayBlob({ size: 3 }, 1, {}));
  await flush(); const c = pz.voicePlay.audio; c.duration = 5;
  c.onplaying(); await pz.ck.advance(250); c.currentTime = 0.4; await pz.ck.advance(250);
  c.paused = true;
  await pz.ck.advance(7000); assert.strictEqual(ps.done, false, 'paused 7 s: still waiting');
  await pz.ck.advance(1500); assert.strictEqual(ps.done, true); assert.strictEqual(ps.value, false);
  // reached its end but 'ended' never fired: the piece is over (true), nothing left running
  const en = playEnv();
  const es = settledState(en.voicePlayBlob({ size: 3 }, 1, {}));
  await flush(); const d2 = en.voicePlay.audio; d2.duration = 1;
  d2.onplaying(); await en.ck.advance(250); d2.currentTime = 1; d2.ended = true;
  await en.ck.advance(250); assert.strictEqual(es.done, true); assert.strictEqual(es.value, true); assert.strictEqual(en.ck.timers.size, 0);
  const n = playEnv();
  const q = n.voicePlayBlob({ size: 3 }, 1, {}); await flush(); const b = n.voicePlay.audio; b.duration = 1;
  b.onplaying(); await n.ck.advance(250); b.currentTime = 0.5; await n.ck.advance(250); b.currentTime = 1; b.ended = true; b.onended();
  assert.strictEqual(await q, true); assert.strictEqual(n.ck.timers.size, 0);
});

test('onPlaying: a routed element behind a context that does not run is not "heard" until the context runs; a stop clears the watchdog', async () => {
  const ctx = { state: 'running', resume() { return Promise.resolve(); } };
  const voiceDisp = { cur: { up: true }, shared: { ctx, routes: new WeakMap() } };   // a display is up: routeElement resumes, the piece starts at once
  const e = playEnv({ voiceDisp, route: (el) => voiceDisp.shared.routes.set(el, {}) });
  let heard = 0;
  const s = settledState(e.voicePlayBlob({ size: 3 }, 1, { onPlaying: () => heard++ }));
  await flush(); const a = e.voicePlay.audio; ctx.state = 'interrupted';
  a.onplaying(); assert.strictEqual(heard, 0, 'not heard: the context is interrupted');
  a.currentTime = 0.1; ctx.state = 'running'; await e.ck.advance(250);
  assert.strictEqual(heard, 1, 'heard once the context runs');
  e.voicePlay.cancel(); await flush(); assert.strictEqual(s.value, false); assert.strictEqual(e.ck.timers.size, 0);
});

test('readiness: an own-route context asleep (iOS interrupted) is resumed before play(); still not running after 1000 ms -> a fresh, unrouted element plays', async () => {
  // resumes: the same element plays after the resume
  const ctx = { state: 'interrupted', resumes: 0, resume() { this.resumes++; this.state = 'running'; return Promise.resolve(); } };
  const voiceDisp = { cur: null, shared: { ctx, routes: new WeakMap() } };
  const e = playEnv({ voiceDisp });
  const a0 = new FakeAudio(); voiceDisp.shared.routes.set(a0, {}); e.voicePlay.audio = a0;
  assert.strictEqual(e.voiceReplyCtx(a0), ctx);
  const p = e.voicePlayBlob({ size: 3 }, 1, {}); await flush();
  assert.strictEqual(ctx.resumes, 1); assert.strictEqual(e.voicePlay.audio, a0); assert.strictEqual(a0.plays, 1);
  e.voicePlay.cancel(); await p;
  // never resumes: after 1000 ms the captured element is left behind
  const dead = { state: 'interrupted', resumes: 0, resume() { this.resumes++; return new Promise(() => {}); } };
  const vd2 = { cur: null, shared: { ctx: dead, routes: new WeakMap() } };
  const f = playEnv({ voiceDisp: vd2 });
  const b0 = new FakeAudio(); vd2.shared.routes.set(b0, {}); f.voicePlay.audio = b0;
  const q = f.voicePlayBlob({ size: 3 }, 1, {}); await flush();
  assert.strictEqual(b0.plays, 0, 'not played into a context that does not run');
  await f.ck.advance(1000);
  assert.notStrictEqual(f.voicePlay.audio, b0, 'a fresh element'); assert.strictEqual(f.voicePlay.audio.plays, 1); assert.strictEqual(b0.plays, 0);
  assert.strictEqual(f.voiceReplyCtx(f.voicePlay.audio), null, 'unrouted');
  f.voicePlay.cancel(); await q;
});

test('readiness: with a display up the piece starts at once, and moves to a fresh element when the context still does not run 1000 ms later', async () => {
  const ctx = { state: 'interrupted', resume() { return new Promise(() => {}); } };
  const voiceDisp = { cur: { up: true }, shared: { ctx, routes: new WeakMap() } };
  const e = playEnv({ voiceDisp });
  const a0 = new FakeAudio(); voiceDisp.shared.routes.set(a0, {}); e.voicePlay.audio = a0;
  let heard = 0;
  const s = settledState(e.voicePlayBlob({ size: 3 }, 1, { onPlaying: () => heard++ }));
  await flush(); assert.strictEqual(a0.plays, 1, 'started at once'); a0.onplaying(); assert.strictEqual(heard, 0);
  await e.ck.advance(1000);
  const b = e.voicePlay.audio;
  assert.notStrictEqual(b, a0); assert.strictEqual(b.plays, 1); assert.strictEqual(a0.paused, true); assert.strictEqual(s.done, false, 'the same piece goes on');
  b.onplaying(); assert.strictEqual(heard, 1, 'heard on the unrouted element');
  b.onended(); await flush(); assert.strictEqual(s.value, true); assert.strictEqual(e.ck.timers.size, 0);
});

test('readiness: a stop during the resume wait settles the piece at once and nothing plays', async () => {
  const ctx = { state: 'suspended', resume() { return new Promise(() => {}); } };
  const voiceDisp = { cur: null, shared: { ctx, routes: new WeakMap() } };
  const e = playEnv({ voiceDisp });
  const a0 = new FakeAudio(); voiceDisp.shared.routes.set(a0, {}); e.voicePlay.audio = a0;
  const s = settledState(e.voicePlayBlob({ size: 3 }, 1, {})); await flush();
  e.voicePlay.token++; e.voicePlay.cancelWait(); await flush();
  assert.strictEqual(s.done, true); assert.strictEqual(s.value, false);
  await e.ck.advance(1200); assert.strictEqual(a0.plays, 0); assert.strictEqual(e.voicePlay.audio, a0);
});

// ── resume tests, reconnect ──
test('no resume check outside the synced controller block tests only "suspended"; the reconnect wakes the call\'s contexts', () => {
  const b = mob.indexOf('// ── voice call (begin) ──'), en = mob.indexOf('// ── voice call (end) ──');
  const outside = mob.slice(0, b) + mob.slice(en);
  assert.ok(!/state === 'suspended'/.test(outside), 'no state === \'suspended\' outside the controller block');
  assert.match(between('function voiceLinkMake(vc)', '// The tap on the mic button.'), /onBack: \(\) => \{ if \(voiceCall !== vc\) return; voiceCallWakeOutputs\(vc\);/);
  const src = between('const voiceCtxAsleep =', '// Before every piece') + between('function voiceCallWakeOutputs(vc)', '// The controller\'s prime dep');
  const mk = (state) => ({ state, n: 0, resume() { this.n++; return Promise.resolve(); } });
  const think = mk('interrupted'), shared = mk('suspended');
  new Function('voiceDisp', src + '\nreturn voiceCallWakeOutputs;')({ shared: { ctx: shared } })({ thinkCtx: think });
  assert.strictEqual(think.n, 1); assert.strictEqual(shared.n, 1);
  const run = mk('running'), closed = mk('closed');
  new Function('voiceDisp', src + '\nreturn voiceCallWakeOutputs;')({ shared: { ctx: closed } })({ thinkCtx: run });
  assert.strictEqual(run.n + closed.n, 0);
});

// ── 4. the contract: speak opts.onPlaying, speakConfirms, prime ──
test('deps: speak passes opts, speakConfirms is true, prime is given', () => {
  const deps = between('function voiceCallDeps(vc)', 'function voiceCallStart()');
  assert.match(deps, /speak: \(text, opts\) => voiceCallSpeak\(agent, text, opts\)/);
  assert.match(deps, /speakConfirms: true,/);
  assert.match(deps, /prime: \(\) => voiceCallPrime\(vc\)/);
  assert.match(deps, /echoGuard: typeof voiceIsIOS === 'function' && voiceIsIOS\(\),/, 'the echo-text guard only on iOS');
});

test('voiceCallSpeak: opts.onPlaying is called exactly once (hub voice; device voice fallback when the hub voice failed)', async () => {
  const src = between('async function voiceCallSpeak(', "// The recording's consent line");
  const mk = (o) => new Function('voicePlay', 'voiceOn', 'voiceTtsBlob', 'voicePlayBlob', 'voiceCallPadBlob', 'voicePrefsNow', 'voiceDeviceSpeak', 'voiceSpeechText', 'voicePrefetchTake', src + '\nreturn voiceCallSpeak;')(
    { token: 1 }, () => true, async () => ({ size: 3 }), o.play, async (b) => b, () => ({ deviceVoiceFallback: true }), o.device || (async () => true), (t) => t, undefined);
  let n = 0;
  const f = mk({ play: async (b, my, meta) => { assert.strictEqual(meta.text, 'Hi.'); meta.onPlaying(); meta.onPlaying(); return true; } });
  assert.strictEqual(await f('a', 'Hi.', { onPlaying: () => n++ }), true); assert.strictEqual(n, 1);
  let m = 0;
  const g = mk({ play: async () => false, device: async (s, my, agent, rep, onStart) => { onStart(); onStart(); return true; } });
  assert.strictEqual(await g('a', 'Hi.', { onPlaying: () => m++ }), true); assert.strictEqual(m, 1);
  assert.strictEqual(await mk({ play: async () => true })('a', 'Hi.'), true, 'no opts: as before');
});

test('voiceDeviceSpeak: the optional onStart is called when a sentence starts', async () => {
  const src = between('function voiceDeviceSpeak(', 'async function voiceSpeak(');
  const voice = { lang: 'en', localService: true }; let started = 0;
  const synth = { speak(u) { u.onstart(); u.onend(); } };
  class SpeechSynthesisUtterance { constructor(t) { this.text = t; } }
  const f = new Function('window', 'SpeechSynthesisUtterance', 'voiceWaitLocalVoice', 'voicePlay', 'toast', 'voiceSpeedFor', 'voiceDisplayHook', src + '\nreturn voiceDeviceSpeak;')(
    { speechSynthesis: synth }, SpeechSynthesisUtterance, async () => voice, { token: 1 }, () => {}, () => 1, undefined);
  assert.strictEqual(await f(['One.'], 1, 'a', undefined, () => started++), true); assert.strictEqual(started, 1);
});

function primeEnv(o = {}) {
  FakeAudio.made = [];
  const ck = clock();
  const voicePlay = { token: 1, audio: o.audio || null, url: null, cancel: null };
  const vc = { thinkCtx: o.think || null };
  const voiceDisp = { cur: o.cur || null, shared: { ctx: o.shared || null, routes: new WeakMap() } };
  const src = between('function voiceDispRoutesLost() {', 'function voiceDispAgentDefault(') + between('function voiceResumeCapped(ctx, ms) {', 'function voiceCloseCtxLater(');
  const f = new Function('voicePlay', 'voiceDisp', 'voiceCall', 'Audio', 'URL', 'Blob', 'voiceEncodeWav', 'setTimeout', 'clearTimeout', 'voiceOwnRoutes', src + '\nreturn voiceCallPrime;')(
    voicePlay, voiceDisp, vc, FakeAudio, { createObjectURL: () => 'blob:silence', revokeObjectURL() {} }, class { constructor(p) { this.p = p; } }, (f32) => ({ len: f32.length }), ck.setTimeout, ck.clearTimeout, new WeakMap());
  return { prime: () => f(vc), ck, vc, voicePlay, voiceDisp };
}
function fakeCtx(ck, state, resumeTo) {
  const c = { state, sampleRate: 48000, resumes: 0, sources: [], destination: {} };
  c.resume = () => { c.resumes++; if (resumeTo) c.state = resumeTo; return Promise.resolve(); };
  c.createBuffer = (ch, len, rate) => ({ ch, len, rate });
  c.createBufferSource = () => { const s = { connected: null, connect(d) { s.connected = d; }, disconnect() {}, start() { s.started = true; ck.setTimeout(() => s.onended && s.onended(), 300); } }; c.sources.push(s); return s; };
  return c;
}

test('prime: resumes the call\'s context when it is not running, plays ~300 ms of silence on it and resolves when it ended', async () => {
  const ck0 = clock(); const e = primeEnv(); const think = fakeCtx(e.ck, 'interrupted', 'running'); e.vc.thinkCtx = think; void ck0;
  const s = settledState(e.prime()); await flush();
  assert.strictEqual(think.resumes, 1); assert.strictEqual(think.sources.length, 1);
  const src = think.sources[0]; assert.strictEqual(src.buffer.len, 14400, '300 ms at 48 kHz'); assert.strictEqual(src.connected, think.destination); assert.ok(src.started);
  await e.ck.advance(250); assert.strictEqual(s.done, false);
  await e.ck.advance(100); assert.strictEqual(s.done, true); assert.strictEqual(e.ck.timers.size, 0);
});

test('prime: the display\'s shared context when the reply goes through it; at most 600 ms; no context: a silent clip on the reply element', async () => {
  const e = primeEnv(); const shared = fakeCtx(e.ck, 'running'); const think = fakeCtx(e.ck, 'running');
  e.voiceDisp.shared.ctx = shared; e.vc.thinkCtx = think; e.voiceDisp.cur = { up: true };
  const p = e.prime(); await flush(); assert.strictEqual(shared.sources.length, 1); assert.strictEqual(think.sources.length, 0);
  await e.ck.advance(300); await p;
  // a context whose source never ends: given up at 600 ms
  const n = primeEnv(); const stuck = fakeCtx(n.ck, 'running'); stuck.createBufferSource = () => ({ connect() {}, disconnect() {}, start() {} }); n.vc.thinkCtx = stuck;
  const s = settledState(n.prime()); await n.ck.advance(590); assert.strictEqual(s.done, false); await n.ck.advance(20); assert.strictEqual(s.done, true);
  // no context at all
  const z = primeEnv();
  const t = settledState(z.prime()); await flush();
  const a = z.voicePlay.audio; assert.ok(a, 'the reply element'); assert.strictEqual(a.plays, 1); assert.strictEqual(a.src, 'blob:silence');
  a.onended(); await flush(); assert.strictEqual(t.done, true); assert.strictEqual(a.onended, null);
});
