'use strict';
// Narrate's chosen speed is the speed of every narrated sentence (the first one, the prefetched ones, the next one after a
// change), on the desktop and the phone, and it never leaks into other playback. These run the pages' real read-aloud code
// (app.js voiceSpeakText / voicePlayHub / voicePlayDevice / voiceFetchTts, mobile.js voiceSpeak) with fetch and audio faked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RN = require('../lib/ui-reason-narrate');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const mob = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');
const between = (src, a, b) => { const i = src.indexOf(a); assert.ok(i >= 0, a); const j = src.indexOf(b, i + a.length); assert.ok(j > i, b); return src.slice(i, j); };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const ORDINARY = 1.1;   // the person's own read-aloud speed

function desktop({ hubReady = true } = {}) {
  const rate = between(app, '    let voiceNarrateRate = { token: -1, rate: 0 };', '    // "Following <agent>');
  const play = between(app, '    const voicePlay = { token: 0, ctx: null', "    document.addEventListener('click', (e) => {\n      const b = e.target.closest && e.target.closest('.msg-speak');");
  const deps = between(app, '        speak: (agent, text, { speed, pre } = {}) => {', '        stopPlayback: () => voiceStopPlayback(),');
  const requests = [], utterances = [], sources = [];
  const fakeFetch = async (url, o) => { const b = JSON.parse(o.body); requests.push(b); return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(8) }; };
  class Ctx {
    constructor() { this.state = 'running'; this.destination = {}; }   // a page that has played before: no await before the first request
    async resume() {}
    async decodeAudioData() { return {}; }
    createBufferSource() { const s = { connect() {}, start() { sources.push(s); }, stop() { if (s.onended) s.onended(); } }; return s; }
  }
  const synth = { speak(u) { utterances.push(u.rate); setTimeout(() => u.onend && u.onend(), 1); }, cancel() {} };
  const win = { AudioContext: Ctx, speechSynthesis: synth };
  function SpeechSynthesisUtterance(t) { this.text = t; }
  const body = `${rate}\n${play}\nreturn { voicePlay, voiceSpeedFor, voiceSpeakText, voiceStopPlayback, voiceFetchTts, deps: ({\n${deps}\n}) };`;
  const make = new Function('window', 'fetch', 'SpeechSynthesisUtterance', 'voiceEffNow', 'voiceCleanSpeed', 'voiceSpeechText', 'voiceSentences', 'voiceReady', 'voiceDeviceFallback',
    'voiceCallS', 'hubToast', 'voiceBusyToast', 'voiceWaitLocalVoice', 'voiceOfflineHint', 'voiceOffText', body);
  const api = make(win, fakeFetch, SpeechSynthesisUtterance, () => ({ voiceSpeed: ORDINARY }), (v) => v, (s) => String(s || '').trim(),
    (s) => String(s).split(/(?<=\.)\s+/).filter(Boolean), () => hubReady, () => true, {}, () => {}, () => false,
    async () => ({ lang: 'en', localService: true }), 'no voice', () => 'off');
  return Object.assign(api, { requests, utterances, sources, end: () => { const s = sources.shift(); if (s && s.onended) s.onended(); } });
}

function narratorOver(d, extra = {}) {
  const store = new Map(), mem = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  return RN.createNarrator(Object.assign({
    speak: d.deps.speak, prefetch: d.deps.prefetch, stopPlayback: () => d.voiceStopPlayback(), clean: (x) => String(x).trim(), notReady: () => null,
    inCall: () => false, isWatched: () => true, agentOf: () => 'agent-a', maxSpeed: () => 2, storage: mem, tabStorage: mem, who: 'owner', onChange() {},
  }, extra));
}
const READING = { text: 'First sentence here. Second one now. Third and last. ', total: 52, live: false, chatId: 'c1' };

test('desktop: the first narrated request carries the chosen speed (1.6x) even when the page has played audio before', async () => {
  const d = desktop();
  const n = narratorOver(d);
  n.toggle('m1', READING);
  await tick(5);
  assert.equal(d.requests[0].text, 'First sentence here.');
  assert.equal(d.requests[0].speed, 1.6);
});

test('desktop: the next sentence is prefetched at the chosen speed and played from that prefetch', async () => {
  const d = desktop();
  const n = narratorOver(d);
  n.toggle('m1', READING);
  await tick(5);
  const second = d.requests.filter((b) => b.text === 'Second one now.');
  assert.equal(second.length, 1, 'fetched once, ahead');
  assert.equal(second[0].speed, 1.6);
  d.end(); await tick(5);
  assert.equal(d.requests.filter((b) => b.text === 'Second one now.').length, 1, 'the prefetched sound is played, not fetched again');
});

test('desktop: a speed change takes effect on the very next sentence; a sound prefetched at the old speed is never played', async () => {
  const d = desktop();
  const n = narratorOver(d);
  n.toggle('m1', READING);
  await tick(5);
  n.setSpeed(2);
  d.end(); await tick(5);
  const second = d.requests.filter((b) => b.text === 'Second one now.');
  assert.deepEqual(second.map((b) => b.speed), [1.6, 2], 'fetched again at 2x');
  d.end(); await tick(5);
  assert.ok(d.requests.filter((b) => b.text === 'Third and last.').every((b) => b.speed === 2));
});

test('desktop: the device voice speaks narration at the chosen speed (utterance.rate)', async () => {
  const d = desktop({ hubReady: false });
  const n = narratorOver(d);
  n.toggle('m1', READING);
  await tick(20);
  assert.ok(d.utterances.length >= 1);
  assert.ok(d.utterances.every((r) => r === 1.6), JSON.stringify(d.utterances));
});

test('desktop: the speak button right after narration uses the person\'s ordinary speed', async () => {
  const d = desktop();
  const n = narratorOver(d);
  n.toggle('m1', READING);
  await tick(5);
  d.voiceSpeakText('agent-a', 'A reply read aloud.', null);
  await tick(5);
  const reply = d.requests.find((b) => b.text === 'A reply read aloud.');
  assert.equal(reply.speed, ORDINARY);
  assert.equal(d.voiceSpeedFor('agent-a'), ORDINARY);
});

function phone() {
  const rate = between(mob, 'let voiceNarrateRate = { token: -1, rate: 0 };', '\n}\n') + '\n}\n';
  const speak = between(mob, 'async function voiceSpeak(markdown, agent, el) {', 'function voiceSpeakToggle(msgEl) {');
  const deps = between(mob, '    speak: (agent, text, { speed } = {}) => {', '    stopPlayback: () => voiceStopPlayback(),');
  const requests = [], device = [];
  const state = { on: true };
  const body = `const voicePlay = { token: 0, el: null, audio: null };
function voiceStopPlayback() { voicePlay.token++; }
async function voiceTtsBlob(agent, text) { requests.push({ text, speed: voiceSpeedFor(agent) }); return {}; }
async function voicePlayBlob() { return true; }
async function voiceDeviceSpeak(rest, my, agent) { for (const s of rest) device.push(voiceSpeedFor(agent)); return true; }
${rate}\n${speak}\nreturn { voicePlay, voiceSpeedFor, voiceSpeak, voiceStopPlayback, deps: ({\n${deps}\n}) };`;
  const make = new Function('requests', 'device', 'voiceEffNow', 'voiceCleanSpeed', 'voiceSpeechText', 'voiceSentences', 'voiceOn', 'voicePrefsNow', 'voiceMarkPlaying', 'toast', 'narratePlayedToEnd', body);
  const api = make(requests, device, () => ({ voiceSpeed: ORDINARY }), (v) => v, (s) => String(s || '').trim(), (s) => [String(s)], () => state.on,
    () => ({ deviceVoiceFallback: true }), () => {}, () => {}, () => true);
  return Object.assign(api, { requests, device, state });
}

test('phone: narration requests carry the chosen speed; a change applies to the next sentence; the device voice uses it; the speak button keeps the ordinary speed', async () => {
  const p = phone();
  await p.deps.speak('agent-a', 'First sentence here.', { speed: 1.6 });
  await p.deps.speak('agent-a', 'Second one now.', { speed: 2 });
  assert.deepEqual(p.requests.map((r) => r.speed), [1.6, 2]);
  p.state.on = false;
  await p.deps.speak('agent-a', 'On the device voice.', { speed: 1.6 });
  assert.deepEqual(p.device, [1.6]);
  p.state.on = true;
  await p.voiceSpeak('A reply read aloud.', 'agent-a', null);
  assert.equal(p.requests[p.requests.length - 1].speed, ORDINARY);
  // the phone's real request and utterance read voiceSpeedFor at the moment they are made
  assert.match(mob, /body: JSON\.stringify\(\{ agent, text, speed: voiceSpeedFor\(agent\) \}\)/);
  assert.match(mob, /u\.rate = voiceSpeedFor\(agent\);/);
});

test('module: the prefetch is asked for at the speed really used, and a prefetch made at another speed is not handed to speak', async () => {
  const speaks = [], fetches = [];
  let end;
  const store = new Map(), mem = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  const n = RN.createNarrator({
    speak: (a, t, o) => { speaks.push({ t, speed: o.speed, pre: !!o.pre }); return new Promise((r) => { end = r; }); },
    prefetch: (a, t, s) => { fetches.push({ t, s }); return Promise.resolve({}); },
    stopPlayback() {}, clean: (x) => String(x).trim(), notReady: () => null, inCall: () => false, isWatched: () => true, agentOf: () => 'agent-a',
    maxSpeed: () => 1.2, storage: mem, tabStorage: mem, who: 'owner', onChange() {},
  });
  n.toggle('m1', READING);
  await tick(2);
  assert.deepEqual(fetches[0], { t: 'Second one now.', s: 1.2 }, 'capped to what the voice does');
  end(true); await tick(2);
  assert.deepEqual(speaks[1], { t: 'Second one now.', speed: 1.2, pre: true });
});
