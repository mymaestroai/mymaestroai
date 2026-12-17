'use strict';
// hub/voice for add-on modules (manifest "voice": true): transcribe 16 kHz PCM and speak text through the hub's LOCAL speech
// engine. Operation and size checks, at most 2 running per module, a module without the field refused by the hub, and the
// engine called with the expected arguments (a stand-in engine: no model files, no worker process, no cloud).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('module-voice-iso-');
const L = (p) => require(path.join(ISO.lib, p));
const modTurns = L('module-turns');
const { createConnectors } = L('connectors');

const tick = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };
const pcm = (samples) => { const b = Buffer.alloc(samples * 2); for (let i = 0; i < samples; i++) b.writeInt16LE((i % 200) * 100 - 10000, i * 2); return b; };
const b64 = (n) => pcm(n).toString('base64');
const SECONDS_60 = 60 * 16000;

/** A 16-bit PCM WAV. */
function wav(frames, { rate = 24000, channels = 1, fill = (i) => (i % 100) * 50 } = {}) {
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) data.writeInt16LE(c === 0 ? fill(i) : -fill(i), (i * channels + c) * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'latin1'); h.write('fmt ', 12, 'latin1');
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1'); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A stand-in for lib/voice's { engine, client }: records every call; stt/tts wait for release() when `hold` is set. */
function fakeVoice(o = {}) {
  const calls = { stt: [], tts: [] }; const holds = [];
  const gate = () => o.hold ? new Promise(r => holds.push(r)) : Promise.resolve();
  const voice = {
    engine: { status: () => ({ enabled: true, ready: o.ready !== false, tts: { engine: 'local', defaultVoice: o.defaultVoice === undefined ? 'af_bella' : o.defaultVoice }, voices: (o.voices || ['af_heart', 'af_bella', 'lessac']).map(id => ({ id })) }) },
    client: {
      generation: () => 7,
      stt: async (samples, rate, opts) => { calls.stt.push({ samples, rate, opts }); await gate(); if (o.sttFails) throw new Error('worker died'); return { text: o.text === undefined ? '  turn on the light ' : o.text, ms: 5 }; },
      tts: async (text, voiceId, speed, opts) => { calls.tts.push({ text, voiceId, speed, opts }); await gate(); if (o.ttsFails) throw new Error('worker died'); return { wav: o.wav || wav(240, { rate: 24000 }), sampleRate: 24000, ms: 5 }; },
    },
  };
  return { voice, calls, release: () => holds.splice(0).forEach(r => r()), held: () => holds.length };
}
function service(o = {}) {
  const f = fakeVoice(o);
  const settings = { voice: { enabled: o.enabled !== false, defaultVoice: o.savedVoice === undefined ? '' : o.savedVoice } };
  return { ...f, svc: modTurns.createVoiceRequests({ getVoice: () => f.voice, getSetting: (k) => settings[k] }) };
}
const refuse = async (p) => { try { await p; } catch (e) { return `${e.code}:${e.message}`; } return 'ok'; };

// ── transcribe ──

test('hub/voice transcribe: 16 kHz 16-bit PCM goes to the local engine as samples and the text comes back trimmed', async () => {
  const s = service();
  const r = await s.svc.handle('door', { op: 'transcribe', audio: b64(1600), sampleRate: 16000 });
  assert.deepStrictEqual(r, { text: 'turn on the light' });
  assert.strictEqual(s.calls.stt.length, 1);
  const c = s.calls.stt[0];
  assert.ok(c.samples instanceof Float32Array);
  assert.strictEqual(c.samples.length, 1600);
  assert.strictEqual(c.rate, 16000);
  assert.strictEqual(c.opts.gen, 7, 'the engine generation the request was admitted under');
  const raw = pcm(1600);
  assert.ok(Math.abs(c.samples[3] - raw.readInt16LE(6) / 32768) < 1e-9, 'little-endian 16-bit samples scaled to -1..1');
  assert.strictEqual(s.calls.tts.length, 0);
});

test('hub/voice transcribe: the operation, the rate, the size (60 s) and the encoding are checked', async () => {
  const s = service();
  const t = (p) => refuse(s.svc.handle('door', p));
  for (const bad of [null, [], 'x', {}, { op: 'dance' }, { op: 5 }, { op: 'transcribe' }]) assert.match(await t(bad), /^-32602:/, JSON.stringify(bad));
  assert.match(await t({ op: 'transcribe', audio: b64(160), sampleRate: 8000 }), /^-32602:sampleRate must be 16000/);
  assert.match(await t({ op: 'transcribe', audio: b64(160) }), /^-32602:/, 'the rate is required');
  assert.match(await t({ op: 'transcribe', audio: b64(160), sampleRate: '16000' }), /^-32602:/);
  assert.match(await t({ op: 'transcribe', audio: '', sampleRate: 16000 }), /^-32602:/);
  assert.match(await t({ op: 'transcribe', audio: 'not base64!!', sampleRate: 16000 }), /^-32602:/);
  assert.match(await t({ op: 'transcribe', audio: 5, sampleRate: 16000 }), /^-32602:/);
  assert.match(await t({ op: 'transcribe', audio: Buffer.from([1, 2, 3]).toString('base64'), sampleRate: 16000 }), /^-32602:.*whole 16-bit samples/, 'an odd number of bytes');
  assert.match(await t({ op: 'transcribe', audio: b64(160), sampleRate: 16000, voice: 'x' }), /^-32602:Unknown parameter/);
  assert.strictEqual(await t({ op: 'transcribe', audio: b64(SECONDS_60), sampleRate: 16000 }), 'ok', 'exactly 60 s is allowed');
  assert.match(await t({ op: 'transcribe', audio: b64(SECONDS_60 + 1), sampleRate: 16000 }), /^-32602:audio is at most 60 seconds/);
  assert.strictEqual(modTurns.VOICE_MAX_BYTES, 1920000);
  assert.strictEqual(s.calls.stt.length, 1, 'refused requests never reached the engine');
});

// ── speak ──

test('hub/voice speak: the text goes to the local engine with the default local voice; the answer is mono 16-bit PCM and its rate', async () => {
  const s = service({ wav: wav(480, { rate: 22050, fill: (i) => i }) });
  const r = await s.svc.handle('door', { op: 'speak', text: 'Hello there' });
  assert.deepStrictEqual(s.calls.tts.map(c => [c.text, c.voiceId, c.speed, c.opts.gen]), [['Hello there', 'af_bella', 1, 7]], 'the engine\'s default voice');
  assert.strictEqual(r.sampleRate, 22050);
  const out = Buffer.from(r.pcm16, 'base64');
  assert.strictEqual(out.length, 480 * 2);
  assert.strictEqual(out.readInt16LE(2 * 10), 10, 'little-endian samples');
  assert.deepStrictEqual(Object.keys(r).sort(), ['pcm16', 'sampleRate']);
  // a stereo WAV from the engine is returned as mono
  const st = service({ wav: wav(100, { rate: 24000, channels: 2, fill: () => 1000 }) });
  const m = await st.svc.handle('door', { op: 'speak', text: 'x' });
  assert.strictEqual(Buffer.from(m.pcm16, 'base64').length, 100 * 2);
  assert.strictEqual(Buffer.from(m.pcm16, 'base64').readInt16LE(0), 0, 'the channels were averaged');
});

test('hub/voice speak: the voice is the hub\'s own: saved default, then the engine\'s, an installed one by name; never an unknown or research-licence voice', async () => {
  const pick = async (o, params) => { const s = service(o); await s.svc.handle('door', { op: 'speak', text: 'x', ...params }); return s.calls.tts[0].voiceId; };
  assert.strictEqual(await pick({ savedVoice: 'af_heart' }, {}), 'af_heart', 'the owner\'s saved default voice');
  assert.strictEqual(await pick({ savedVoice: 'not_installed' }, {}), 'af_bella', 'a saved voice that is not installed falls back to the engine\'s');
  assert.strictEqual(await pick({ defaultVoice: '' }, {}), 'af_heart', 'then the hub\'s fallback voice');
  assert.strictEqual(await pick({}, { voice: 'af_heart' }), 'af_heart', 'a chosen installed voice');
  const s = service();
  assert.match(await refuse(s.svc.handle('door', { op: 'speak', text: 'x', voice: 'nobody' })), /^-32602:That voice is not installed/);
  assert.match(await refuse(s.svc.handle('door', { op: 'speak', text: 'x', voice: 'lessac' })), /^-32602:That voice is not installed/, 'never lessac');
  assert.match(await refuse(s.svc.handle('door', { op: 'speak', text: 'x', voice: '../../etc' })), /^-32602:voice must be/);
  assert.match(await refuse(s.svc.handle('door', { op: 'speak', text: 'x', voice: 5 })), /^-32602:voice must be/);
  assert.strictEqual(s.calls.tts.length, 0);
});

test('hub/voice speak: text is 1 to 2000 characters', async () => {
  const s = service();
  const t = (p) => refuse(s.svc.handle('door', { op: 'speak', ...p }));
  for (const text of [undefined, '', '   ', 5, 'a'.repeat(2001)]) assert.match(await t({ text }), /^-32602:text must be 1 to 2000/, String(text).slice(0, 10));
  assert.strictEqual(await t({ text: 'a'.repeat(2000) }), 'ok');
  assert.strictEqual(await t({ text: 'a' }), 'ok');
  assert.match(await t({ text: 'x', audio: 'AAAA' }), /^-32602:Unknown parameter/);
  assert.strictEqual(modTurns.VOICE_MAX_TEXT, 2000);
  assert.strictEqual(s.calls.tts.length, 2);
});

// ── availability, failures, concurrency ──

test('hub/voice: when speech is off or not ready the module is told; engine failures are plain messages', async () => {
  assert.strictEqual(await refuse(service({ enabled: false }).svc.handle('door', { op: 'speak', text: 'x' })), '-32000:voice_unavailable');
  assert.strictEqual(await refuse(service({ ready: false }).svc.handle('door', { op: 'transcribe', audio: b64(160), sampleRate: 16000 })), '-32000:voice_unavailable');
  assert.strictEqual(await refuse(service({ sttFails: true }).svc.handle('door', { op: 'transcribe', audio: b64(160), sampleRate: 16000 })), '-32000:transcription failed');
  assert.strictEqual(await refuse(service({ ttsFails: true }).svc.handle('door', { op: 'speak', text: 'x' })), '-32000:speech failed');
  assert.strictEqual(await refuse(service({ wav: Buffer.from('nope') }).svc.handle('door', { op: 'speak', text: 'x' })), '-32000:speech failed');
  const none = modTurns.createVoiceRequests({ getVoice: () => { throw new Error('no engine'); }, getSetting: () => ({ enabled: true }) });
  assert.strictEqual(await refuse(none.handle('door', { op: 'speak', text: 'x' })), '-32000:voice_unavailable');
});

test('hub/voice: at most 2 requests run per module; the third answers busy at once; the count is per module and frees up', async () => {
  const s = service({ hold: true });
  const a = s.svc.handle('door', { op: 'speak', text: 'one' });
  const b = s.svc.handle('door', { op: 'transcribe', audio: b64(160), sampleRate: 16000 });
  await tick();
  assert.strictEqual(s.held(), 2);
  assert.strictEqual(await refuse(s.svc.handle('door', { op: 'speak', text: 'three' })), '-32000:busy');
  assert.match(await refuse(s.svc.handle('door', { op: 'speak', text: '' })), /^-32602:/, 'a bad request is refused as bad even when busy');
  const other = s.svc.handle('other-module', { op: 'speak', text: 'mine' }); await tick();
  assert.strictEqual(s.held(), 3, 'another module has its own two');
  s.release();
  await Promise.all([a, b, other]);
  const again = s.svc.handle('door', { op: 'speak', text: 'four' }); await tick();
  assert.strictEqual(s.held(), 1, 'room again after they finished');
  s.release(); await again;
  assert.strictEqual(modTurns.VOICE_MAX_RUNNING, 2);
  // a failure frees its place too
  const f = service({ ttsFails: true });
  for (let i = 0; i < 5; i++) assert.strictEqual(await refuse(f.svc.handle('door', { op: 'speak', text: 'x' })), '-32000:speech failed');
});

// ── the hub's side of the module connection ──

function rig(voiceOn, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-conn-'));
  const all = [];
  class FakeClient extends EventEmitter {
    constructor(command, args, opts) { super(); this.opts = opts; this.responses = []; this.errors = []; all.push(this); }
    async connect() {} async listTools() { return [{ name: 'one' }]; } async disconnect() {}
    async callTool() { return { content: [{ type: 'text', text: 'ok' }] }; }
    respond(id, result) { this.responses.push({ id, result }); }
    respondError(id, c, message) { this.errors.push({ id, code: c, message }); }
  }
  const f = fakeVoice(o);
  const settings = { voice: { enabled: true, defaultVoice: '' } };
  const cx = createConnectors({ file: path.join(dir, 'connectors.json'), keyFile: path.join(dir, '.auth-key'), McpClient: FakeClient, log: () => {}, unlockTtlMs: 0, baseEnv: { PATH: process.env.PATH }, leadNames: () => ['owner'], getVoice: () => f.voice, getSetting: (k) => settings[k] });
  cx.upsert({ id: 'door', label: 'Door', kind: 'mcp', command: process.execPath, args: ['x'], module: 'door', enabled: true, ...(voiceOn === undefined ? {} : { voice: voiceOn }) }, { byModule: true });
  const ask = async (cl, params) => { const id = cl.responses.length + cl.errors.length + 1; cl.emit('request', { id, method: 'hub/voice', params }); await tick(); return cl.errors.find(e => e.id === id) || cl.responses.find(x => x.id === id); };
  const start = async () => { await cx.request('door', 'ping', {}).catch(() => {}); return all[all.length - 1]; };
  return { cx, dir, f, ask, start, done: () => { cx.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('hub: a module that declared voice gets hub/voice; the answer reaches ITS request; a bad request is a -32602 error', async () => {
  const r = rig(true);
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(r.dir, 'connectors.json'), 'utf8')).connectors.find(c => c.id === 'door');
    assert.strictEqual(saved.voice, true);
    const cl = await r.start();
    const ok = await r.ask(cl, { op: 'transcribe', audio: b64(320), sampleRate: 16000 });
    assert.deepStrictEqual(ok.result, { text: 'turn on the light' });
    assert.strictEqual(r.f.calls.stt[0].samples.length, 320);
    const sp = await r.ask(cl, { op: 'speak', text: 'Hi' });
    assert.strictEqual(sp.result.sampleRate, 24000);
    const bad = await r.ask(cl, { op: 'speak', text: '' });
    assert.strictEqual(bad.code, -32602);
    const off = r.cx.upsert({ id: 'door', enabled: false }, { byModule: true });
    assert.match((await r.ask(cl, { op: 'speak', text: 'x' })).message, /switched off|no longer/);
    assert.ok(off);
  } finally { r.done(); }
});

test('hub: a module WITHOUT voice (absent or false) gets Method not found and the engine is never touched', async () => {
  for (const flag of [undefined, false]) {
    const r = rig(flag);
    try {
      const cl = await r.start();
      const e = await r.ask(cl, { op: 'speak', text: 'x' });
      assert.deepStrictEqual([e.code, e.message], [-32601, 'Method not found.'], String(flag));
      assert.strictEqual(r.f.calls.tts.length + r.f.calls.stt.length, 0);
    } finally { r.done(); }
  }
});
