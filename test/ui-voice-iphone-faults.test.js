'use strict';
// Piece 2 of the iPhone call work: A. silence at the start of every call line's own WAV; B. the one-tap Stop for a reply and the listen.peak diagnostics;
// C. a hidden page no longer ends the call (it waits for the hold time and goes on when the app is back).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
Object.assign(globalThis, require('../lib/ui-voice'));
const C = require('../lib/ui-voice-call');
const { voiceCreateCall, voiceWavPadStart, voiceCreateLinkWatch, voiceVadThresholds } = C;
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const js = read('mobile.js'), html = read('mobile.html'), lib = read('lib/ui-voice-call.js');
const sliceBetween = (a, b) => { const i = js.indexOf(a), j = js.indexOf(b, i + a.length); assert.ok(i > 0 && j > i, a + ' .. ' + b); return js.slice(i, j); };
const tick = async (n = 8) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

// ---- A. voiceWavPadStart ----
function wav({ channels = 1, rate = 8000, bits = 16, samples = [1, -2, 3, -4, 5], extra = null, format = 1, riff = 'RIFF', wave = 'WAVE' }) {
  const align = channels * bits / 8;
  const data = Buffer.alloc(samples.length * align);
  samples.forEach((v, i) => { if (bits === 16) data.writeInt16LE(v, i * 2); else data[i] = v; });
  const fmt = Buffer.alloc(24); fmt.write('fmt ', 0); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(format, 8); fmt.writeUInt16LE(channels, 10); fmt.writeUInt32LE(rate, 12); fmt.writeUInt32LE(rate * align, 16); fmt.writeUInt16LE(align, 20); fmt.writeUInt16LE(bits, 22);
  const parts = [fmt];
  if (extra) { const e = Buffer.alloc(8 + extra); e.write('LIST', 0); e.writeUInt32LE(extra, 4); e.fill(7, 8); parts.push(e); }
  const dh = Buffer.alloc(8); dh.write('data', 0); dh.writeUInt32LE(data.length, 4);
  parts.push(dh, data);
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(12); head.write(riff, 0); head.writeUInt32LE(4 + body.length, 4); head.write(wave, 8);
  return new Uint8Array(Buffer.concat([head, body]));
}
const u32 = (b, o) => Buffer.from(b).readUInt32LE(o);
const dataAtOf = (b) => { let o = 12; for (;;) { const id = Buffer.from(b.slice(o, o + 4)).toString(), len = u32(b, o + 4); if (id === 'data') return o; o += 8 + len + (len & 1); } };

test('voiceWavPadStart: 16-bit mono: grows by exactly ms * rate * blockAlign / 1000, sizes fixed, the samples follow unchanged', () => {
  const src = wav({ rate: 8000 });
  const out = voiceWavPadStart(src, 300);
  const add = Math.round(300 * 8000 / 1000) * 2;
  assert.strictEqual(out.length, src.length + add);
  assert.strictEqual(u32(out, 4), out.length - 8, 'RIFF size');
  const at = dataAtOf(out);
  assert.strictEqual(u32(out, at + 4), 5 * 2 + add, 'data size');
  assert.ok(out.subarray(at + 8, at + 8 + add).every((x) => x === 0), 'the inserted samples are zero');
  assert.deepStrictEqual(Array.from(out.subarray(at + 8 + add)), Array.from(src.subarray(dataAtOf(src) + 8)), 'the original samples follow');
  assert.deepStrictEqual(Array.from(out.subarray(0, 4)), Array.from(src.subarray(0, 4)));
  assert.ok(src.length === wav({ rate: 8000 }).length, 'the input is not changed');
  assert.strictEqual(voiceWavPadStart(wav({ rate: 24000 }), 300).length - wav({ rate: 24000 }).length, 7200 * 2);
});

test('voiceWavPadStart: stereo: whole frames of both channels', () => {
  const src = wav({ channels: 2, rate: 8000, samples: [1, 2, 3, 4] });
  const out = voiceWavPadStart(src, 250);
  const add = Math.round(250 * 8000 / 1000) * 4;
  assert.strictEqual(out.length, src.length + add);
  assert.strictEqual(add % 4, 0);
  assert.strictEqual(u32(out, dataAtOf(out) + 4), 4 * 4 + add);
  assert.strictEqual(u32(out, 4), out.length - 8);
});

test('voiceWavPadStart: a chunk before data (LIST, odd size) is walked, not skipped by a 44-byte guess', () => {
  const src = wav({ extra: 5 });   // an odd-sized chunk is followed by a pad byte in a real file; here the walk honours the even padding rule
  const withPad = (() => { const a = Array.from(src); const at = 12 + 24; const e = at + 8 + 5; a.splice(e, 0, 0); const b = Uint8Array.from(a); Buffer.from(b.buffer).writeUInt32LE(b.length - 8, 4); return b; })();
  const out = voiceWavPadStart(withPad, 100);
  assert.strictEqual(out.length, withPad.length + Math.round(100 * 8000 / 1000) * 2);
  const at = dataAtOf(out);
  assert.ok(at > 44);
  assert.strictEqual(u32(out, at + 4), 5 * 2 + 1600);
  assert.deepStrictEqual(Array.from(out.subarray(12, 12 + 24 + 8 + 5 + 1)), Array.from(withPad.subarray(12, 12 + 24 + 8 + 5 + 1)), 'the LIST chunk is untouched');
  const even = voiceWavPadStart(wav({ extra: 4 }), 100);
  assert.strictEqual(even.length, wav({ extra: 4 }).length + 1600);
});

test('voiceWavPadStart: what it does not understand comes back unchanged (the same object)', () => {
  const ok = wav({});
  const notRiff = wav({ riff: 'RIFX' }), notWave = wav({ wave: 'AVI ' }), notPcm = wav({ format: 3 });
  for (const b of [notRiff, notWave, notPcm]) assert.strictEqual(voiceWavPadStart(b, 300), b);
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0x21, 0, 0, 0, 0, 0, 0]);
  assert.strictEqual(voiceWavPadStart(mp3, 300), mp3);
  const tiny = new Uint8Array([1, 2, 3]); assert.strictEqual(voiceWavPadStart(tiny, 300), tiny);
  const noData = ok.slice(0, 36); assert.strictEqual(voiceWavPadStart(noData, 300), noData);
  const cut = ok.slice(0, ok.length - 3); assert.strictEqual(voiceWavPadStart(cut, 300), cut, 'a data size that runs past the end');
  const odd = wav({}); odd[34] = 12; assert.strictEqual(voiceWavPadStart(odd, 300), odd, 'a block align that does not fit the format');
  const oddData = wav({}); Buffer.from(oddData.buffer).writeUInt32LE(9, dataAtOf(oddData) + 4); const od = oddData.slice(0, dataAtOf(oddData) + 8 + 9); assert.strictEqual(voiceWavPadStart(od, 300), od, 'a data size that is not whole frames');
  assert.strictEqual(voiceWavPadStart(ok, 0), ok);
  assert.strictEqual(voiceWavPadStart(ok, -5), ok);
  assert.strictEqual(voiceWavPadStart(null, 300), null);
});

test('the lead-in: callLeadIn pref (ms, default 300, 0 = off), iPhone / iPad only, WAV only, applied to every call line (also a prefetched one), tts.pad logged', async () => {
  assert.match(js, /const VOICE_CALL_LEAD_IN_DEFAULT_MS = 300;/);
  const speak = sliceBetween('async function voiceCallSpeak(', '// A spoken message starts a voice turn');
  assert.ok(speak.includes('voiceCallPadBlob(blob, n, vcL)'), 'voiceCallSpeak pads');
  assert.ok(/async function voiceCallSpeakLine[\s\S]*voiceCallPadBlob\(blob, n, vcL\)[\s\S]*voicePlayBlob\(blob/.test(speak), 'voiceCallSpeakLine pads');
  assert.ok(speak.indexOf('voiceCallPadBlob(blob, n, vcL)') > speak.indexOf('await pre') && speak.indexOf('voiceCallPadBlob(blob, n, vcL)') < speak.indexOf('voicePlayBlob(blob'), 'after a prefetched blob is taken, before it plays');
  const src = sliceBetween('const VOICE_CALL_LEAD_IN_DEFAULT_MS', '// One sentence, resolved false when it was cut');
  const make = (ios, prefs) => { const logs = []; const f = new Function('voiceIsIOS', 'voicePrefsNow', 'voiceWavPadStart', 'voiceLogTo', 'Blob', src + '\nreturn voiceCallPadBlob;')(() => ios, () => prefs, voiceWavPadStart, (vc, k, fl) => logs.push([k, fl]), Blob); return { f, logs }; };
  const blobOf = (bytes, type) => { const b = new Blob([bytes], { type }); b.__voiceNorm = true; return b; };
  const src16 = wav({ rate: 8000 });
  let m = make(true, {});
  const padded = await m.f(blobOf(src16, 'audio/wav'), 3, {});
  assert.strictEqual(padded.size, src16.length + 2400 * 2, 'default 300 ms');
  assert.strictEqual(padded.type, 'audio/wav'); assert.strictEqual(padded.__voiceNorm, true, 'the loudness flag travels');
  assert.deepStrictEqual(m.logs, [['tts.pad', { n: 3, ms: 300 }]]);
  m = make(true, { callLeadIn: 100 });
  assert.strictEqual((await m.f(blobOf(src16, 'audio/x-wav'), 1, {})).size, src16.length + 800 * 2);
  assert.deepStrictEqual(m.logs, [['tts.pad', { n: 1, ms: 100 }]]);
  for (const [ios, prefs, type] of [[false, {}, 'audio/wav'], [true, { callLeadIn: 0 }, 'audio/wav'], [true, {}, 'audio/mpeg'], [true, {}, '']]) {
    m = make(ios, prefs); const b = blobOf(src16, type);
    assert.strictEqual(await m.f(b, 1, {}), b, JSON.stringify([ios, prefs, type])); assert.deepStrictEqual(m.logs, []);
  }
  m = make(true, {}); const bad = blobOf(new Uint8Array([1, 2, 3, 4]), 'audio/wav');
  assert.strictEqual(await m.f(bad, 1, {}), bad, 'a WAV it does not understand plays as it was'); assert.deepStrictEqual(m.logs, []);
  assert.ok(/raw == null \? NaN/.test(src), 'a missing pref is the default, not 0');
  assert.ok(!/\bvoiceCallPadBlob\b/.test(lib), 'the page function is outside the synced block');
  assert.ok(lib.includes('function voiceWavPadStart') && js.includes('function voiceWavPadStart'), 'the helper is in the synced block');
  assert.ok(voiceCleanPrefs({ callLeadIn: 450 }).callLeadIn === 450 && voiceCleanPrefs({}).callLeadIn === undefined && voiceCleanPrefs({ callLeadIn: -3 }).callLeadIn === 0, 'the pref is kept by the cleaner');
});

// ---- harness for the controller ----
function harness(over) {
  const h = { t: 0, timers: [], nextId: 1, log: [], spoken: [], pend: [], sent: [], cancels: 0, replies: [], track: 'live', reopens: 0, reopenOk: true, thresh: 0.5, ctxResumes: 0 };
  h.setTimer = (fn, ms) => { const id = h.nextId++; h.timers.push({ id, at: h.t + ms, fn }); return id; };
  h.clearTimer = (id) => { h.timers = h.timers.filter((x) => x.id !== id); };
  h.advance = async (ms) => { const end = h.t + ms; for (;;) { const due = h.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]; if (!due) break; h.timers = h.timers.filter((x) => x !== due); h.t = due.at; due.fn(); await tick(); } h.t = end; await tick(); };
  h.vad = { start: async (hd) => { h.hd = hd; }, stop() {}, setPlaybackActive() {}, setMuted() {},
    reopen: async () => { h.reopens++; if (h.reopenOk) h.track = 'live'; return h.reopenOk; }, trackState: () => h.track, threshold: () => h.thresh, resumeContext: async () => { h.ctxResumes++; return true; } };
  h.deps = {
    agent: 'a1', now: () => h.t, setTimer: h.setTimer, clearTimer: h.clearTimer, prefs: () => ({ micLevel: 50, interruptSensitivity: 50, continueWait: 0 }), vad: h.vad, stt: async (a) => a.text, isTurnRunning: () => false,
    send: async (t) => { h.sent.push(t); }, interject: async () => {}, stop() {},
    speak: (text) => new Promise((resolve) => { h.spoken.push(text); h.pend.push(resolve); }),
    cancelSpeech: () => { h.cancels++; const r = h.pend.shift(); if (r) r(false); }, answerAsk() {},
    log: (k, f) => h.log.push([k, f || {}]),
    server: { start: async () => ({ callId: 'c1', held: [] }), heartbeat: async () => ({ held: [] }), mode: async () => {}, end: async () => ({ held: [] }), decide: async () => {} },
    ui: { state() {}, heard() {}, held() {}, toast() {}, summary() {}, reply: (k) => h.replies.push(k) },
  };
  Object.assign(h.deps, over || {});
  h.call = voiceCreateCall(h.deps);
  h.finish = async (ok = true) => { const r = h.pend.shift(); if (r) r(ok); await tick(); };
  h.say = async (text) => { h.hd.onSpeechStart(); h.hd.onSpeechEnd({ text }); await tick(); };
  h.kinds = (k) => h.log.filter((e) => e[0] === k).map((e) => e[1]);
  return h;
}
async function started(over) { const h = harness(over); assert.strictEqual(await h.call.start(), true); return h; }
const REPLY = 'First thing here. Second thing here. Third thing here.';

// ---- B. stopReply, listen.peak ----
test('stopReply: stops a playing reply UNMUTED, the rest of the reply is not read, returns true; interrupt() still needs the call muted', async () => {
  const h = await started();
  await h.say('hello there'); assert.deepStrictEqual(h.sent, ['hello there']);
  h.call.onReplyText(REPLY, false); await tick();
  assert.strictEqual(h.spoken.length, 1);
  assert.strictEqual(h.call.isMuted(), false);
  assert.strictEqual(h.call.interrupt(), false, 'interrupt keeps its behaviour: only while muted');
  assert.strictEqual(h.spoken.length, 1);
  assert.strictEqual(h.call.stopReply(), true);
  await tick();
  assert.ok(h.cancels >= 1, 'playback cancelled');
  assert.ok(h.replies.includes('drop'), "ui.reply('drop')");
  h.call.onReplyText(REPLY + ' Fourth thing here.', true); await tick(); await h.advance(2000);
  assert.deepStrictEqual(h.spoken, ['First thing here.'], 'the rest of this reply is not read');
  assert.strictEqual(h.call.stopReply(), false, 'nothing plays now');
});

test('stopReply: false when nothing plays; works muted too; interrupt() unchanged when muted', async () => {
  const h = await started();
  assert.strictEqual(h.call.stopReply(), false);
  await h.say('go'); h.call.onReplyText(REPLY, false); await tick();
  h.call.setMuted(true); await tick();
  assert.strictEqual(h.call.stopReply(), true);
  const h2 = await started();
  await h2.say('go'); h2.call.onReplyText(REPLY, false); await tick(); h2.call.setMuted(true); await tick();
  assert.strictEqual(h2.call.interrupt(), true);
});

test('stopReply: lines that only wait in the queue are dropped too', async () => {
  const h = await started();
  await h.say('go'); h.call.onReplyText('One here. Two here.', false); await tick();
  assert.strictEqual(h.call.stopReply(), true); await tick();
  await h.advance(1500);
  assert.deepStrictEqual(h.spoken, ['One here.']);
});

test('listen.peak: logged at a line\'s end with peak, over, need, frames (iPhone flag); nothing when no frames; none off iPhone', async () => {
  const h = await started({ echoGuard: true });
  await h.say('hi'); h.call.onReplyText('Only line here.', true); await tick();
  for (const p of [0.1, 0.9, 0.4, 0.55]) h.hd.onFrame(-40, { isSpeech: p });
  await h.finish(true); await tick();
  assert.deepStrictEqual(h.kinds('listen.peak'), [{ peak: 0.9, over: 2, need: 0.5, frames: 4 }]);
  const h2 = await started({ echoGuard: true });
  await h2.say('hi'); h2.call.onReplyText('Only line here.', true); await tick();
  await h2.finish(true); await tick();
  assert.deepStrictEqual(h2.kinds('listen.peak'), [], 'a line with no frames logs nothing');
  const h3 = await started();
  await h3.say('hi'); h3.call.onReplyText('Only line here.', true); await tick();
  h3.hd.onFrame(-40, { isSpeech: 0.9 }); await h3.finish(true); await tick();
  assert.deepStrictEqual(h3.kinds('listen.peak'), []);
});

test('listen.peak: logged when the line is cut (the second line has its own numbers); a detector without threshold() is computed from the strict cap', async () => {
  const h = await started({ echoGuard: true });
  h.vad.threshold = undefined;
  await h.say('hi'); h.call.onReplyText('Line one here. Line two here.', true); await tick();
  h.hd.onFrame(-40, { isSpeech: 0.3 }); h.hd.onFrame(-40, { isSpeech: 0.95 });
  h.call.stopReply(); await tick();
  const k = h.kinds('listen.peak');
  assert.strictEqual(k.length, 1);
  assert.strictEqual(k[0].peak, 0.95); assert.strictEqual(k[0].frames, 2);
  const need = voiceVadThresholds(20, true).positiveSpeechThreshold;
  assert.strictEqual(k[0].need, Math.round(need * 100) / 100);
  assert.strictEqual(k[0].over, 1);
});

test('the detector exposes the threshold in force and the track state', () => {
  assert.ok(/threshold\(\) \{ try \{ return curPositive\(\)/.test(lib) && /trackState\(\)/.test(lib));
  assert.ok(/const curPositive = \(\) => \{[\s\S]*VOICE_STRICT_TALKOVER_SENS[\s\S]*voiceVadThresholds\(sens, st\.playing\)\.positiveSpeechThreshold/.test(lib));
});

test('the panel has a Stop button, hidden unless speaking; one tap calls stopReply and logs stop.tap', () => {
  assert.match(html, /<button type="button" id="cp-stop" class="cp-stop" hidden>Stop<\/button>/);
  assert.ok(html.indexOf('id="cp-stop"') > html.indexOf('id="cp-levels"') && html.indexOf('id="cp-stop"') < html.indexOf('id="cp-hangup"'), 'in the main button row');
  assert.match(html, /#call-panel \.cp-actions \.cp-stop \{[^}]*min-height: 5[2-9]px/);
  assert.match(html, /#call-panel \.cp-actions \.cp-stop\[hidden\] \{ display: none; \}/);
  const paint = sliceBetween('function voiceCallPaintState(', 'function voiceCallPaintMeter');
  assert.match(paint, /const stop = \$\('cp-stop'\); if \(stop\) stop\.hidden = name !== 'speaking'/);
  const wire = sliceBetween('function voiceCallWire()', "$('cp-retry-mic')");
  assert.match(wire, /\$\('cp-stop'\)\?\.addEventListener\('click'/);
  assert.match(wire, /voiceLog\('stop\.tap', \{\}\)/);
  assert.match(wire, /vc\.call\.stopReply\(\)/);
  // run the paint
  const els = { 'cp-state': { dataset: {} }, 'call-panel': { dataset: {} }, 'cp-stop': { hidden: true } };
  const f = new Function('$', 'voiceCall', 'voiceCallPressText', 'voiceCallStateText', 'VOICE_LINK_LOST_TEXT', paint + '\nreturn voiceCallPaintState;')((id) => els[id] || null, null, () => '', (n) => n, 'lost');
  f('speaking'); assert.strictEqual(els['cp-stop'].hidden, false);
  f('listening'); assert.strictEqual(els['cp-stop'].hidden, true);
  f('thinking'); assert.strictEqual(els['cp-stop'].hidden, true);
  f('speaking'); f('standby'); assert.strictEqual(els['cp-stop'].hidden, true);
});

// ---- C. hidden page ----
test('controller: pageHidden puts the playing line back, stops the thinking sound, reads nothing; pageBack goes on from that line (Back. only after more than 2 s)', async () => {
  const thinking = [];
  const h = await started({ thinking: { start() { thinking.push('start'); }, stop() { thinking.push('stop'); }, pulse() { thinking.push('pulse'); return true; } } });
  await h.say('hello there'); h.call.onReplyText('Alpha line here. Beta line here. Gamma line here.', true); await tick();
  assert.deepStrictEqual(h.spoken, ['Alpha line here.']);
  assert.strictEqual(h.call.pageHidden(), true);
  await tick();
  assert.ok(h.cancels >= 1, 'the line is stopped');
  await h.advance(5000);
  assert.deepStrictEqual(h.spoken, ['Alpha line here.'], 'nothing is read while hidden');
  assert.strictEqual(h.call.pageHidden(), false, 'once');
  assert.strictEqual(await h.call.pageBack(8), true);
  await tick(); await h.advance(1500);
  assert.strictEqual(h.spoken[1], 'Back.', 'said first: it was hidden more than 2 s');
  await h.finish(); await h.advance(1500);
  assert.strictEqual(h.spoken[2], 'Alpha line here.', 'the cut line is read again, from its start');
  await h.finish(); await h.advance(1500);
  assert.strictEqual(h.spoken[3], 'Beta line here.', 'the reply carries on');
  assert.strictEqual(h.log.some((e) => e[0] === 'call.end'), false);
  assert.ok(h.kinds('resume').length === 1);
});

test('controller: a short stay hidden (2 s or less) says no Back.; a line queued while hidden waits for the return', async () => {
  const h = await started();
  await h.say('hello there'); h.call.onReplyText('Alpha line here. Beta line here.', false); await tick();
  h.call.pageHidden(); await tick();
  h.call.onReplyText('Alpha line here. Beta line here. Gamma line here.', true); await tick(); await h.advance(3000);
  assert.deepStrictEqual(h.spoken, ['Alpha line here.']);
  await h.call.pageBack(1.5); await tick(); await h.advance(1500);
  assert.strictEqual(h.spoken[1], 'Alpha line here.');
  assert.ok(!h.spoken.includes('Back.'));
});

test('controller: pageBack checks the microphone track: ended -> the existing reopen path; reopen fails -> false; muted that stays muted -> reopen', async () => {
  let h = await started();
  h.call.pageHidden(); h.track = 'ended';
  assert.strictEqual(await h.call.pageBack(5), true); assert.strictEqual(h.reopens, 1); assert.ok(h.ctxResumes >= 1);
  assert.deepStrictEqual(h.kinds('mic.retry').length, 1, 'the same path as Try the microphone again');
  h = await started(); h.reopenOk = false;
  h.call.pageHidden(); h.track = 'ended';
  assert.strictEqual(await h.call.pageBack(5), false);
  h = await started();
  h.call.pageHidden(); h.track = 'muted';
  const p = h.call.pageBack(5); await tick(); await h.advance(1000);
  assert.strictEqual(await p, true); assert.strictEqual(h.reopens, 1);
  h = await started();
  h.call.pageHidden(); h.track = 'muted';
  const p2 = h.call.pageBack(5); await tick(); h.track = 'live'; await h.advance(1000);
  assert.strictEqual(await p2, true); assert.strictEqual(h.reopens, 0, 'a muted track that came back by itself is not reopened');
  h = await started(); h.call.pageHidden(); assert.strictEqual(await h.call.pageBack(5), true); assert.strictEqual(h.reopens, 0);
});

test('controller: no thinking sound while hidden', async () => {
  const thinking = [];
  const h = await started({ thinking: { start() { thinking.push('start'); }, stop() { thinking.push('stop'); }, pulse() { thinking.push('pulse'); return true; } } });
  await h.say('hello there');
  h.call.pageHidden();
  const before = thinking.filter((x) => x !== 'stop').length;
  await h.advance(10000);
  assert.strictEqual(thinking.filter((x) => x !== 'stop').length, before, 'no pulse after hiding');
});

test('page: the visibilitychange listener no longer releases the call when hidden; the hold and the return', () => {
  const h = sliceBetween("document.addEventListener('visibilitychange', () => {\n", "window.addEventListener('pagehide'");
  assert.ok(!/voiceCallRelease\('hidden'\)/.test(h));
  assert.match(h, /voiceCallHide\(\)/);
  const hide = sliceBetween('function voiceCallHide()', 'function voiceCallShow()');
  assert.match(hide, /'call\.hidden'/); assert.match(hide, /pageHidden\(\)/);
  assert.match(hide, /voiceCallRelease\('hidden\.timeout'\)/); assert.match(hide, /voiceCallHoldMs\(\)/);
  const show = sliceBetween('function voiceCallShow()', 'function voiceLeaveApp(');
  assert.match(show, /'call\.resume', \{ secs \}/);
  assert.match(show, /voiceResumeCapped\(c, 1000\)/);
  assert.match(show, /vc\.link\.online\(\)/);
  assert.match(show, /pageBack\(secs\)/);
  assert.match(show, /voiceCallRelease\('hidden\.timeout'\); voiceEndedBar\(true\)/);
  assert.match(show, /voiceCallRelease\('resume\.failed'\)/);
  assert.ok(!/voiceCallRelease\('stall'\)/.test(show));
  assert.match(js, /const VOICE_HOLD_TIMEOUT_TEXT = 'The call ended while the app was in the background';/);
  assert.match(sliceBetween('function voiceCallRelease(', 'function voiceEndedBar('), /voiceCallBgText = reason === 'hidden\.timeout' \? VOICE_HOLD_TIMEOUT_TEXT : ''/);
  assert.match(sliceBetween('function voiceEndedBar(', 'function voiceCallHide('), /const msg = text \|\| voiceCallBgText \|\| VOICE_ENDED_TEXT/);
  assert.match(sliceBetween('function voiceCallBeat()', 'function voiceCallRelease('), /if \(vc\.hiddenAt\) \{ vc\.lastTick = now; return; \}/, 'the stall check does not end a call that waits hidden');
  assert.match(js, /if \(voiceCall && voiceCall\.hiddenAt\) voiceCallShow\(\);/);
});

test('page: the hold time runs: callHoldSecs (30/60/120/300, default 60); hidden.timeout ends the call with the new bar text; resume within it carries on', () => {
  const src = sliceBetween('const VOICE_CALL_HOLD_CHOICES', 'function voiceCallBeat'.length ? "function voiceMediaSession(" : '');
  const hold = (prefs) => new Function('voicePrefsNow', src + '\nreturn [voiceCallHoldSecs(), voiceCallHoldMs()];')(() => prefs);
  assert.deepStrictEqual(hold({}), [60, 60000]);
  for (const v of [30, 60, 120, 300]) assert.deepStrictEqual(hold({ callHoldSecs: v }), [v, v * 1000]);
  assert.deepStrictEqual(hold({ callHoldSecs: 45 }), [60, 60000]);
  const fnSrc = sliceBetween('function voiceCallHide()', 'function voiceLeaveApp(');
  const run = (over) => {
    const ev = [], timers = [];
    const vc = { agent: 'a', link: { online: () => ev.push('probe') }, thinkCtx: { state: 'suspended' }, call: { pageHidden: () => ev.push('pageHidden'), pageBack: async (s) => { ev.push('pageBack ' + s); return over.backOk !== false; } } };
    const env = { voiceCall: vc, now: 1000 };
    const doc = { hidden: true };
    const f = new Function('env', 'document', 'voiceLogTo', 'voiceCallHoldSecs', 'voiceCallHoldMs', 'voiceCallRelease', 'voiceEndedBar', 'voiceResumeCapped', 'voiceReplyCtx', 'setTimeout', 'clearTimeout', 'Date',
      fnSrc.replace(/\bvoiceCall\b(?!Hide|Show|Hold|Release|Beat)/g, 'env.voiceCall') + '\nreturn { voiceCallHide, voiceCallShow };')(
      env, doc, (v, k, fl) => ev.push(k + ' ' + JSON.stringify(fl)), () => 60, () => 60000, (r) => { ev.push('release:' + r); env.voiceCall = null; }, (on) => ev.push('bar:' + on), (c) => { ev.push('ctx'); return Promise.resolve(); }, () => null,
      (fn, ms) => { timers.push([fn, ms]); return timers.length; }, () => {}, { now: () => env.now });
    return { f, ev, timers, env, vc, doc };
  };
  let r = run({});
  r.f.voiceCallHide();
  assert.deepStrictEqual(r.ev, ['call.hidden {"hold":60}', 'pageHidden']); assert.strictEqual(r.timers[0][1], 60000, 'the timer is the hold time');
  r.env.now = 1000 + 61000; r.f.voiceCallShow();
  assert.deepStrictEqual(r.ev.slice(2), ['release:hidden.timeout', 'bar:true'], 'over the hold time on return');
  r = run({}); r.f.voiceCallHide(); r.doc.hidden = true; r.timers[0][0]();
  assert.strictEqual(r.ev[r.ev.length - 1], 'release:hidden.timeout', 'the timer ends a call that is still hidden');
  r = run({}); r.f.voiceCallHide(); r.env.now = 1000 + 9000; r.f.voiceCallShow();
  return Promise.resolve().then(() => tick()).then(() => {
    assert.deepStrictEqual(r.ev.slice(2), ['call.resume {"secs":9}', 'ctx', 'probe', 'pageBack 9']);
    assert.strictEqual(r.vc.hiddenAt, 0);
    const r2 = run({ backOk: false }); r2.f.voiceCallHide(); r2.env.now = 4000; r2.f.voiceCallShow();
    return tick().then(() => { assert.deepStrictEqual(r2.ev.slice(-2), ['release:resume.failed', 'bar:true']); });
  });
});

test('page: the link watch give-up wait is the hold time (callHoldSecs) where the page cannot stay hidden', () => {
  const make = sliceBetween('function voiceLinkMake(vc)', '// The tap on the mic button.');
  assert.match(make, /\.\.\.\(voiceCanStayHidden\(\) \? \{\} : \{ giveUpMs: voiceCallHoldMs\(\) \}\)/);
  assert.match(make, /probe: \(o\) => voiceLinkProbe\(o\), everyMs: 2500/, 'its probing is as it was');
  const mk = (stay) => { let opts; new Function('voiceCreateLinkWatch', 'voiceCanStayHidden', 'voiceCallHoldMs', 'voiceLinkProbe', 'voiceCall', 'voiceLinkPaint', 'voiceCallWakeOutputs', 'voiceLinkTone', 'voiceCallSeedHub', 'voiceCallLinkGiveUp', make + '\nvoiceLinkMake({ call: {} });')((o) => { opts = o; return {}; }, () => stay, () => 120000, () => {}, null, () => {}, () => {}, () => {}, () => {}, () => {}); return opts; };
  assert.strictEqual(mk(false).giveUpMs, 120000);
  assert.strictEqual(mk(true).giveUpMs, undefined);
  // the watch itself waits that long before giving up
  const timers = []; let given = 0;
  const w = voiceCreateLinkWatch({ probe: async () => false, setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout() {}, onGiveUp: () => { given++; }, giveUpMs: 120000, everyMs: 1000, lostEveryMs: 1000 });
  w.start(); w.report();
  assert.ok(timers.some((t) => t.ms === 120000), 'the give-up timer is the hold time');
});

test('page: the voice sheet has the select "Keep a call waiting for" with the four options, saved through voicePrefsSave', () => {
  const sheet = sliceBetween('function voiceSheet()', 'function openVoiceSheet');
  assert.match(sheet, /<label class="vs-row" for="vs-hold"><span>Keep a call waiting for<\/span><\/label>/);
  assert.match(sheet, /<select id="vs-hold" class="vs-hold vs-btn"><option value="30">30 seconds<\/option><option value="60">1 minute<\/option><option value="120">2 minutes<\/option><option value="300">5 minutes<\/option><\/select>/);
  assert.match(sheet, /holdSel\.addEventListener\('change', \(\) => voicePrefsSave\(\{ callHoldSecs: Number\(holdSel\.value\) \}\)\)/);
  assert.match(sliceBetween('function paintVoiceSheet()', 'const note = sh.querySelector'), /holdEl\.value = String\(typeof voiceCallHoldSecs === 'function' \? voiceCallHoldSecs\(\) : 60\)/);
  const cleaned = (v) => voiceCleanPrefs({ callHoldSecs: v }).callHoldSecs;
  assert.deepStrictEqual([30, 60, 120, 300].map(cleaned), [30, 60, 120, 300]); assert.strictEqual(cleaned(45), undefined);
  const saved = voiceSavePrefs({ getItem: () => null, setItem(k, v) { this.v = v; } }, { callHoldSecs: 120 }); assert.strictEqual(saved.callHoldSecs, 120);
});

test('page: Media Session pause/stop stays a hang-up and is logged as media.action', () => {
  const ms = sliceBetween('function voiceMediaSession(', 'function voiceCallStalled(');
  assert.match(ms, /voiceLog\('media\.action', \{ action: a \}\); voiceCallHangUp\('media\.' \+ a\)/);
});

test('the pages carry the same controller (the call block is in sync)', () => {
  const BEGIN = '// ── voice call (begin) ──', END = '// ── voice call (end) ──';
  const blockOf = (s) => s.slice(s.indexOf(BEGIN), s.indexOf(END)).split('\n').map((l) => l.trim()).join('\n');
  assert.strictEqual(blockOf(read('mobile.js')), blockOf(lib));
  assert.strictEqual(blockOf(read('app.js')), blockOf(lib));
  assert.ok(read('app.js').includes('callHoldSecs') && read('mobile.js').includes('callHoldSecs') && read('lib/ui-voice.js').includes('callHoldSecs'));
});

test('C: the "Keep a call waiting for" row shows only where a call cannot stay up in the background', () => {
  const js = read('mobile.js');
  assert.match(js, /'<div class="vs-hold-wrap"' \+ \(voiceCanStayHidden\(\) \? ' hidden' : ''\) \+ '>' \+\n    '<label class="vs-row" for="vs-hold"><span>Keep a call waiting for<\/span><\/label>'/);
  assert.match(js, /How long a call waits when you leave the app, before it ends\.<\/p>' \+\n    '<\/div>' \+/);
});
