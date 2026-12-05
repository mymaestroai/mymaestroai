'use strict';
// The spoken Stop waits for the hub's answer: 'Stopping…' at once, then 'Stopped.' (stopped:true),
// 'That reply had already finished.' (the reply had already ended) or 'Could not stop that reply.'
// (any other answer or a failure); 'Stopped.' as before when d.stop() answers nothing (an older page).
// The same code lives in lib/ui-voice-call.js, app.js and mobile.js — the pin test at the end checks
// the three copies of the stop command stay identical.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
Object.assign(globalThis, require('../lib/ui-voice'));
const C = require('../lib/ui-voice-call');
const { voiceCreateCall } = C;

const tick = async (n = 6) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

function harness(over) {
  const h = { t: 0, timers: [], nextId: 1, log: [], states: [], heard: [], helds: [], toasts: [], spoken: [], pend: [], playing: [], sent: [], stops: 0, stopAnswer: () => Promise.resolve({ stopped: true, turnId: 't1' }) };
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
  h.speak = (text) => new Promise((resolve) => { h.spoken.push(text); h.pend.push(resolve); });
  h.finish = async (ok = true) => { const r = h.pend.shift(); if (r) r(ok); await tick(); };
  h.vadHandlers = null;
  h.vad = { start: async (hd) => { h.vadHandlers = hd; }, stop: () => { h.log.push('vad.stop'); }, setPlaybackActive: (b) => { h.playing.push(b); } };
  h.deps = {
    agent: 'a1', now: () => h.t, setTimer: h.setTimer, clearTimer: h.clearTimer, prefs: () => ({ micLevel: 50, interruptSensitivity: 50, continueWait: 0 }),
    vad: h.vad, stt: async (audio) => audio.text, isTurnRunning: () => h.running === true,
    send: async (t) => { h.sent.push(t); h.running = true; },
    stop: () => { h.stops++; h.log.push('stop'); const a = h.stopAnswer; return typeof a === 'function' ? a() : Promise.resolve(a); },   // the page's stop helper: a promise of the hub's answer
    speak: h.speak, cancelSpeech: () => { h.log.push('cancelSpeech'); const r = h.pend.shift(); if (r) r(false); },
    answerAsk: () => {},
    server: { start: async () => ({ callId: 'call-1', held: [] }), heartbeat: async () => ({ callId: 'call-1', held: [] }), mode: async () => {}, end: async () => ({ held: [] }) },
    ui: { state: (n) => h.states.push(n), heard: (t) => h.heard.push(t), held: (l) => h.helds.push(l), toast: (m) => h.toasts.push(m), summary: () => {} },
  };
  Object.assign(h.deps, over || {});
  h.call = voiceCreateCall(h.deps);
  h.last = () => h.states[h.states.length - 1];
  h.say = async (text) => { h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text }); await tick(); };   // the person says text
  return h;
}
async function started(over) { const h = harness(over); assert.strictEqual(await h.call.start(), true); return h; }
// A reply is speaking when 'Stop.' is heard (as in the live call: the reply is read and the person cuts it).
// The reply's line is cut the moment the person speaks; its promise must resolve before the queue can read the
// Stop's own lines, so the helper resolves it right after 'Stop.' is routed.
async function speakingStop(h) {
  await h.say('tell me a story');
  h.call.onReplyText('Once upon a time. And so on. ', false);
  await h.say('Stop.');
  await h.finish();
}

test('stop answered stopped:true: "Stopping…" first, then "Stopped." (and settle as today)', async () => {
  const h = await started();
  h.stopAnswer = { stopped: true, turnId: 't9' };
  await speakingStop(h);
  assert.strictEqual(h.stops, 1, 'd.stop() was called');
  assert.strictEqual(h.spoken.indexOf('Stopping…'), h.spoken.indexOf('Stopped.') - 1, 'the wait is announced at once, before the answer');
  assert.strictEqual(h.spoken[h.spoken.length - 1], 'Stopped.', 'the confirmation follows the answer');
  assert.strictEqual(h.spoken.indexOf('Stopped.'), h.spoken.length - 1, 'nothing is spoken after the confirmation');
  await h.finish();
  assert.strictEqual(h.last(), 'listening', 'settle() as on a stopped reply today');
});

test('stop answered already finished: "That reply had already finished.", never "Stopped."', async () => {
  for (const answer of [
    () => Promise.resolve({ stopped: false, message: 'That reply had already finished.' }),   // the hub's own wording (stopped:false with the message)
    () => Promise.resolve({ stopped: false, reason: 'ended' }),                                // a stopped:false answer with reason 'ended'
  ]) {
    const h = await started();
    h.stopAnswer = answer;
    await speakingStop(h);
    assert.strictEqual(h.stops, 1, 'd.stop() was called');
    assert.strictEqual(h.spoken.indexOf('Stopping…'), h.spoken.indexOf('That reply had already finished.') - 1, 'the wait is announced at once, before the answer: ' + JSON.stringify(h.spoken));
    assert.strictEqual(h.spoken[h.spoken.length - 1], 'That reply had already finished.', 'the answer says so: ' + JSON.stringify(h.spoken));
    assert.ok(!h.spoken.includes('Stopped.'), '"Stopped." is never said for an answer that did not stop: ' + JSON.stringify(h.spoken));
  }
});

test('stop failure (any other answer, a reject, a thrown stop): "Could not stop that reply.", never "Stopped."', async () => {
  for (const make of [
    () => Promise.resolve({ stopped: false, failed: true }),                                       // the request failed
    () => Promise.resolve({ stopped: false, reason: 'other-turn', message: 'Another reply is running.' }),   // a different turn runs: not "already finished"
    () => Promise.resolve({ stopped: false, message: 'Press Stop again to stop this reply.' }),     // a stopped:false answer that is not "already finished"
    () => Promise.reject(new Error('net down')),                                                   // d.stop() rejects (it never should)
    () => { throw new Error('stop is down'); },                                                    // d.stop() throws
  ]) {
    const h = await started();
    h.stopAnswer = make;   // called as d.stop() is called (one case throws there)
    await speakingStop(h);
    assert.strictEqual(h.stops, 1, 'd.stop() was called');
    const stopIdx = h.spoken.indexOf('Stopping…'), failIdx = h.spoken.indexOf('Could not stop that reply.');
    assert.ok(stopIdx >= 0 && failIdx > stopIdx, 'the wait is announced at once, before the answer: ' + JSON.stringify(h.spoken));
    assert.strictEqual(h.spoken[h.spoken.length - 1], 'Could not stop that reply.', 'any other failure is said plainly');
    assert.ok(!h.spoken.includes('Stopped.'), '"Stopped." is never claimed for a failure');
  }
});

test('an older page whose d.stop() answers nothing: today\'s behaviour, "Stopped." and no "Stopping…"', async () => {
  const h = await started({ stop: () => { h.stops++; h.log.push('stop'); } });   // no promise back (the pre-answer page helper)
  await speakingStop(h);
  assert.strictEqual(h.stops, 1);
  assert.strictEqual(h.spoken[0], 'Once upon a time.', 'the reply line that was speaking');
  assert.deepStrictEqual(h.spoken.slice(1), ['Stopped.'], 'exactly today\'s behaviour: no "Stopping…", "Stopped." as before');
  assert.ok(!h.spoken.includes('Stopping…'), 'no "Stopping…" on an older page');
  await h.finish();
  assert.strictEqual(h.last(), 'listening');
});

test('the stop command stays identical in lib/ui-voice-call.js, app.js and mobile.js', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const needle = 'let stopRes = null; try { stopRes = d.stop(); } catch { stopRes = Promise.reject(new Error(\'stop threw\')); }';   // the start of the wait-for-the-stop-answer block
  const ends = 'Could not stop that reply.\', \'stop\'); settle(); return;';
  const grab = (src, indent) => {
    const a = src.indexOf(needle);
    assert.ok(a > 0, 'the stop-answer block is present in ' + src.slice(0, 40));
    const b = src.indexOf(ends, a);
    assert.ok(b > a, 'the stop-answer block is complete');
    const block = src.slice(a - indent.length, b + ends.length);
    return block.split('\n').map(l => l.startsWith(indent) ? l.slice(indent.length) : l).join('\n');
  };
  const lib = read('lib/ui-voice-call.js'), app = read('app.js'), mob = read('mobile.js');
  const base = grab(lib, '      ');
  assert.strictEqual(grab(app, '          '), base, 'app.js keeps the same stop command (indented 4 more)');
  assert.strictEqual(grab(mob, '      '), base, 'mobile.js keeps the same stop command');
});
