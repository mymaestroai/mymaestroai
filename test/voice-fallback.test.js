'use strict';
// A file that was replaced by its publisher costs only itself: the install goes on, a stand-in voice or recognizer is used,
// and a changed file is looked at once a day instead of being hammered. Fake archives, fake fetch, temp folders: no network.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Writable } = require('node:stream');
const { execFileSync } = require('node:child_process');
const realManifest = require('../lib/voice/manifest');
const { createVoiceEngine } = require('../lib/voice/engine');
const routes = require('../lib/voice/routes');

const tmps = [];
const mk = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmps.push(d); return d; };
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); routes.resetEnsureForTests(); });

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Builds a tar.gz holding { 'a/b.txt': 'text' } with the system tar. */
function makeTgz(files, modes = {}) {
  const src = mk('voice-src-'); const out = path.join(mk('voice-out-'), 'a.tgz');
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), text); if (modes[rel]) fs.chmodSync(path.join(src, rel), modes[rel]); }
  execFileSync('tar', ['-czf', out, '-C', src, ...fs.readdirSync(src)]);   // names without ./ like the real archives
  return fs.readFileSync(out);
}

/** The real manifest's structure with every URL pointing at a small fake archive; returns { manifest, blobs: url -> Buffer }. */
function fakeWorld() {
  const blobs = new Map();
  const put = (id, buf) => { const url = `https://fake.invalid/${id}`; blobs.set(url, buf); return { url, bytes: buf.length, sha256: sha(buf) }; };
  const NODE_PACKAGES = {};
  for (const [name, d] of Object.entries(realManifest.NODE_PACKAGES)) {
    NODE_PACKAGES[name] = { ...d, ...put(`npm-${name}`, makeTgz({ 'package/package.json': JSON.stringify({ name, version: d.version }), 'package/sherpa-onnx.node': 'bin' })) };
  }
  const MODELS = {};
  for (const [id, d] of Object.entries(realManifest.MODELS)) {
    if (d.format === 'file') { MODELS[id] = { ...d, ...put(id, Buffer.from('onnx ' + id)) }; continue; }
    const files = {};
    for (const f of d.files) files[`${d.top}/${f}${f === 'espeak-ng-data' ? '/voices.txt' : ''}`] = 'x ' + f;
    MODELS[id] = { ...d, ...put(id, makeTgz(files)) };
  }
  const WEB_PACKAGES = {}; const WEB_FILES = {};
  for (const [id, d] of Object.entries(realManifest.WEB_PACKAGES)) {
    const files = {};
    for (const [n, f] of Object.entries(realManifest.WEB_FILES)) if (f.pkg === id) { files[f.member] = 'web ' + n; WEB_FILES[n] = { ...f, sha256: sha(Buffer.from('web ' + n)) }; }
    WEB_PACKAGES[id] = { ...d, ...put(`web-${id}`, makeTgz(files)) };
  }
  return { manifest: { ...realManifest, NODE_PACKAGES, MODELS, WEB_PACKAGES, WEB_FILES }, blobs };
}

const KOKORO = 'kokoro-multi-lang-v1_0', ALBA = 'piper-en_GB-alba-medium', LESSAC = 'piper-en_US-lessac-medium', SMALL = 'whisper-small.en', TINY = 'whisper-tiny.en';
const urlOf = (w, id) => w.manifest.MODELS[id].url;

/** An engine over the fake world. mutate(w) changes the served files (the pin stays what it was); hook(url, w) may answer instead. */
function setup({ mutate, hook, opts } = {}) {
  const w = fakeWorld(); const dir = path.join(mk('voice-fb-'), 'voice'); const calls = [];
  w.manifest.MODELS[KOKORO] = { ...w.manifest.MODELS[KOKORO], alsoGood: undefined };   // the real alsoGood sizes belong to the real archives
  if (mutate) mutate(w);
  const fetchImpl = async (url, o) => {
    calls.push(url);
    if (hook) { const r = await hook(url, w, o); if (r) return r; }
    const buf = w.blobs.get(url);
    return buf ? new Response(buf, { status: 200 }) : { ok: false, status: 404 };
  };
  const e = createVoiceEngine({ dir, fetchImpl, manifest: w.manifest, platform: 'linux', arch: 'x64', sys: { cores: () => 8, freemem: () => 8 * 2 ** 30 }, ...opts });
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  return { e, w, dir, calls, state };
}
const bigger = (w, id) => { const u = urlOf(w, id); w.blobs.set(u, Buffer.concat([w.blobs.get(u), Buffer.alloc(50, 7)])); };
const shorter = (w, id) => { const u = urlOf(w, id); w.blobs.set(u, w.blobs.get(u).subarray(0, w.blobs.get(u).length - 50)); };
const sameSizeOther = (w, id) => { const u = urlOf(w, id); const b = Buffer.from(w.blobs.get(u)); b[0] ^= 0xff; w.blobs.set(u, b); return sha(b); };
const failed = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected the install to fail'); return null; };

test('Kokoro replaced by a larger file: ready on the Piper voices, then Kokoro comes back when the pin matches again', async () => {
  const t = setup({ mutate: (w) => bigger(w, KOKORO) });
  const err = await failed(t.e.install({}));
  assert.strictEqual(err.reason, 'changed');
  assert.match(err.message, /more data than expected/);
  assert.match(err.message, /changed at its publisher/); assert.match(err.message, /update of My Maestro is needed/); assert.match(err.message, /once a day/);
  const s = t.e.status();
  assert.strictEqual(s.ready, true);
  assert.deepStrictEqual(s.voices.map(v => v.id), ['alba', 'lessac']);
  assert.strictEqual(s.tts.defaultVoice, 'lessac'); assert.strictEqual(s.tts.chosenVoice, 'af_heart');
  assert.deepStrictEqual(s.fallback, { voice: 'default', stt: false, reason: 'changed' });
  assert.strictEqual(s.failReason, 'changed'); assert.strictEqual(s.optionalRetry, true); assert.strictEqual(s.downloadBytes, 0);
  assert.ok(!fs.existsSync(path.join(t.dir, 'models', KOKORO)), 'the replaced file is not on disk');
  assert.ok(!fs.existsSync(path.join(t.dir, '.done', `model_${KOKORO}.json`)), 'and has no marker');
  assert.deepStrictEqual(t.state().pending, { [`model:${KOKORO}`]: { reason: 'changed' } });
  assert.deepStrictEqual(fs.readdirSync(path.join(t.dir, 'downloads')), []);
  // the pin matches again
  shorter(t.w, KOKORO);
  t.calls.length = 0;
  await t.e.install({});
  const s2 = t.e.status();
  assert.strictEqual(s2.ready, true); assert.strictEqual(s2.fallback, null); assert.strictEqual(s2.tts.defaultVoice, 'af_heart'); assert.strictEqual(s2.optionalRetry, false);
  assert.strictEqual(s2.voices.length, 6);
  assert.deepStrictEqual(t.calls, [urlOf(t.w, KOKORO)], 'only Kokoro is fetched again, the Piper files are not');
  assert.strictEqual(t.state().pending, undefined);
});

test('while a stand-in speaks, trying the missing file again never makes voice "not ready"; the check runs only when the file arrived', async () => {
  let checks = 0, during = null;
  const t = setup({ mutate: (w) => bigger(w, KOKORO), hook: async () => { if (during) during.push(t.e.status().ready); return null; }, opts: { check: async () => { checks++; } } });
  await failed(t.e.install({}));
  assert.strictEqual(t.e.status().ready, true); assert.strictEqual(checks, 1);
  during = [];
  await failed(t.e.install({}));   // the daily look: still the changed file
  assert.deepStrictEqual(during, [true]); assert.strictEqual(checks, 1); assert.strictEqual(t.e.status().ready, true);
  assert.strictEqual(t.state().verifyPending, undefined);
  shorter(t.w, KOKORO); during = [];
  await t.e.install({});
  assert.deepStrictEqual(during, [true]); assert.strictEqual(checks, 2); assert.strictEqual(t.e.status().fallback, null);
});

test('a restart between the arrival of the missing file and its check: the check still runs', async () => {
  let checks = 0; const check = async () => { checks++; };
  const t = setup({ mutate: (w) => { bigger(w, KOKORO); bigger(w, ALBA); }, opts: { check } });
  await failed(t.e.install({}));
  assert.strictEqual(checks, 1);
  shorter(t.w, KOKORO);
  // the process "dies" while alba is asked for, after Kokoro (first in the plan) got its done marker
  let reached; const dead = new Promise((res) => { reached = res; });
  const mkEngine = (fetchImpl) => createVoiceEngine({ dir: t.dir, fetchImpl, manifest: t.w.manifest, platform: 'linux', arch: 'x64', sys: { cores: () => 8, freemem: () => 8 * 2 ** 30 }, check });
  mkEngine((url) => { if (url === urlOf(t.w, ALBA)) { reached(); return new Promise(() => {}); } return Promise.resolve(new Response(t.w.blobs.get(url), { status: 200 })); }).install({}).catch(() => {});
  await dead;
  assert.strictEqual(t.state().checkAfter, true); assert.strictEqual(t.state().optionalRetry, true, 'so the next start tries again'); assert.strictEqual(checks, 1);
  shorter(t.w, ALBA);
  const e2 = mkEngine(async (url) => new Response(t.w.blobs.get(url), { status: 200 }));
  await e2.install({});
  assert.strictEqual(checks, 2); assert.strictEqual(e2.status().ready, true);
  assert.strictEqual(t.state().checkAfter, undefined); assert.strictEqual(t.state().verifyPending, undefined);
});

test('small.en changed: tiny.en stands in, the chosen model and the saved choice stay', async () => {
  const t = setup({ mutate: (w) => bigger(w, SMALL) });
  t.e.speedCheck();
  const choiceBefore = JSON.stringify(t.state().choice);
  const err = await failed(t.e.install({}));
  assert.strictEqual(err.reason, 'changed');
  const s = t.e.status();
  assert.strictEqual(s.ready, true);
  assert.deepStrictEqual(s.stt, { engine: 'local', model: 'tiny.en', chosen: 'small.en' });
  assert.deepStrictEqual(s.fallback, { voice: '', stt: true, reason: 'changed' });
  assert.ok(fs.existsSync(path.join(t.dir, 'models', TINY)));
  assert.strictEqual(JSON.stringify(t.state().choice), choiceBefore);
  assert.strictEqual(s.voices.length, 6);
});

test('only alba changed: fallback voice is "other"', async () => {
  const t = setup({ mutate: (w) => bigger(w, ALBA) });
  await failed(t.e.install({}));
  const s = t.e.status();
  assert.strictEqual(s.ready, true);
  assert.deepStrictEqual(s.fallback, { voice: 'other', stt: false, reason: 'changed' });
  assert.strictEqual(s.tts.defaultVoice, 'af_heart');
  assert.ok(!s.voices.some(v => v.id === 'alba'));
});

test('Kokoro failing with a network error: reason network', async () => {
  const t = setup({ hook: (url, w) => { if (url === urlOf(w, KOKORO)) throw new Error('fetch failed'); } });
  const err = await failed(t.e.install({}));
  const s = t.e.status();
  assert.strictEqual(s.ready, true); assert.strictEqual(s.failReason, 'network');
  assert.strictEqual(s.fallback.reason, 'network'); assert.strictEqual(s.fallback.voice, 'default');
  assert.strictEqual(t.state().pending[`model:${KOKORO}`].reason, 'network');
  assert.match(err.message, /fetch failed/);
});

test('all three voices bad: not ready, the error is kept; the engine package bad: not ready, stops at once', async () => {
  const t = setup({ mutate: (w) => { bigger(w, KOKORO); bigger(w, ALBA); bigger(w, LESSAC); } });
  const err = await failed(t.e.install({}));
  const s = t.e.status();
  assert.strictEqual(s.ready, false); assert.ok(s.error); assert.strictEqual(s.failReason, 'changed'); assert.strictEqual(s.fallback, null); assert.deepStrictEqual(s.voices, []);
  assert.strictEqual(err.reason, 'changed');
  const t2 = setup({ mutate: (w) => { const u = w.manifest.NODE_PACKAGES['sherpa-onnx-node'].url; const b = Buffer.from(w.blobs.get(u)); b[0] ^= 0xff; w.blobs.set(u, b); } });
  await assert.rejects(() => t2.e.install({}), /checksum mismatch/);
  assert.strictEqual(t2.e.status().ready, false);
  assert.ok(!t2.calls.some(u => u.includes('kokoro')), 'a required item that fails stops the install at once');
  assert.strictEqual(t2.e.status().failReason, 'damaged');
});

test('a content-length that no pair has: the body is not read, "changed" (nothing downloaded)', async () => {
  let read = false, cancelled = false;
  const mkRes = (len, headers = {}) => ({ ok: true, status: 200, headers: new Headers({ 'content-length': String(len), ...headers }), body: { getReader() { read = true; return { read: async () => ({ done: true }) }; }, cancel: async () => { cancelled = true; } } });
  const t = setup({ hook: (url, w) => (url === urlOf(w, KOKORO) ? mkRes(w.manifest.MODELS[KOKORO].bytes + 5) : undefined) });
  const err = await failed(t.e.install({}));
  assert.strictEqual(err.reason, 'changed'); assert.match(err.message, /expected \d+ bytes, received \d+/);
  assert.strictEqual(read, false); assert.strictEqual(cancelled, true);
  assert.deepStrictEqual(fs.readdirSync(path.join(t.dir, 'downloads')), []);
  assert.strictEqual(t.e.status().ready, true);
  // with a content-encoding the length says nothing about the file: the body is read
  read = false;
  const t2 = setup({ hook: (url, w) => (url === urlOf(w, KOKORO) ? mkRes(w.manifest.MODELS[KOKORO].bytes + 5, { 'content-encoding': 'gzip' }) : undefined) });
  await failed(t2.e.install({}));
  assert.strictEqual(read, true);
});

test('the same wrong digest twice: damaged, then changed; the record is removed when the item installs', async () => {
  let digest;
  const t = setup({ mutate: (w) => { digest = sameSizeOther(w, KOKORO); } });
  const e1 = await failed(t.e.install({}));
  assert.strictEqual(e1.reason, 'damaged'); assert.match(e1.message, /checksum mismatch/);
  assert.strictEqual(t.e.status().failReason, 'damaged');
  assert.strictEqual(t.state().refused[`model:${KOKORO}`], digest);
  const e2 = await failed(t.e.install({}));
  assert.strictEqual(e2.reason, 'changed'); assert.match(e2.message, /checksum mismatch/); assert.match(e2.message, /sha256 expected/);
  assert.strictEqual(t.e.status().failReason, 'changed');
  // another digest starts again at damaged
  const u = urlOf(t.w, KOKORO); const b = Buffer.from(t.w.blobs.get(u)); b[1] ^= 0xff; t.w.blobs.set(u, b);
  assert.strictEqual((await failed(t.e.install({}))).reason, 'damaged');
  // the pin matches: installs, both records go
  b[1] ^= 0xff; b[0] ^= 0xff; t.w.blobs.set(u, b);
  await t.e.install({});
  const st = t.state(); assert.strictEqual(st.refused, undefined); assert.strictEqual(st.pending, undefined);
  assert.strictEqual(t.e.status().fallback, null);
});

test('an html answer is never "changed"', async () => {
  const html = (body, extra = {}) => (url, w) => (url === urlOf(w, KOKORO) ? new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...extra } }) : undefined);
  const hooks = [
    html('<html>log in</html>', { 'content-length': '20' }),                 // a wrong length would be "changed" for a file
    (url, w) => html(Buffer.alloc(w.manifest.MODELS[KOKORO].bytes + 100, 1))(url, w),   // more data than the largest pair
    html('<html>log in</html>'),                                              // a complete body that matches nothing, twice
  ];
  for (const hook of hooks) {
    const t = setup({ hook });
    const e1 = await failed(t.e.install({})); assert.strictEqual(e1.reason, 'damaged');
    const e2 = await failed(t.e.install({})); assert.strictEqual(e2.reason, 'damaged');
    assert.strictEqual(t.e.status().failReason, 'damaged');
    assert.strictEqual(t.state().refused, undefined);
  }
});

test('turning voice off in the middle still stops the install with voice_off', async () => {
  let on = true;
  const t = setup({ mutate: (w) => bigger(w, KOKORO), opts: { isEnabled: () => on }, hook: (url, w) => { if (url === urlOf(w, ALBA)) on = false; } });
  const err = await failed(t.e.install({}));
  assert.strictEqual(err.code, 'voice_off');
  assert.strictEqual(t.e.status().error, '');
  assert.ok(!t.calls.includes(urlOf(t.w, LESSAC)));
});

// ── the retry ──
function retryCtx(status) {
  const timers = []; const logs = [];
  return { timers, logs, ctx: { engine: { status: () => status }, getSetting: () => ({ enabled: true }), now: () => 1000, log: (m) => logs.push(m), setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} } };
}
test('retry: a changed file is looked at once a day and the back-off counter stays; a network failure keeps the ordinary back-off', () => {
  routes.resetEnsureForTests();
  assert.strictEqual(routes.CHANGED_RETRY_MS, 24 * 3600 * 1000);
  const st = { failReason: 'network', platformSupported: false };
  const r = retryCtx(st);
  assert.strictEqual(routes.scheduleRetry(r.ctx), true); assert.strictEqual(r.timers[0].ms, 2 * 60 * 1000);
  r.timers[0].fn();   // fires (platformSupported is false, so nothing starts) and frees the slot
  st.failReason = 'changed';
  assert.strictEqual(routes.scheduleRetry(r.ctx), true); assert.strictEqual(r.timers[1].ms, 24 * 3600 * 1000);
  assert.match(r.logs[r.logs.length - 1], /24 hours/);
  r.timers[1].fn();
  st.failReason = 'network';
  routes.scheduleRetry(r.ctx); assert.strictEqual(r.timers[2].ms, routes.BACKOFF_MS[1], 'the changed one did not advance the counter');
  routes.resetEnsureForTests();
});

test('a restart tries at once: resumeIfNeeded and ensureEngines start an install when ready but optionalRetry is set', () => {
  const mkEngine = () => { const calls = []; return { calls, hasAnyInstall: () => true, status: () => ({ ready: true, optionalRetry: true, installing: false, platformSupported: true, failReason: null, error: '' }), install: (o) => { calls.push(o); return Promise.resolve(); } }; };
  routes.resetEnsureForTests();
  const a = mkEngine();
  assert.strictEqual(routes.resumeIfNeeded({ getSetting: () => ({ enabled: true }), getVoice: () => ({ engine: a }) }), true);
  assert.strictEqual(a.calls.length, 1);
  routes.resetEnsureForTests();
  const b = mkEngine();
  assert.strictEqual(routes.ensureEngines({ engine: b, getSetting: () => ({ enabled: true }) }), true);
  assert.strictEqual(b.calls.length, 1);
  routes.resetEnsureForTests();
});

// ── the routes ──
const owner = { id: 'u_owner', role: 'admin', name: 'Owner' };
const sam = { id: 'u_sam', role: 'member', name: 'Sam' };
function fakeRes() {
  const chunks = [];
  const r = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  r.writeHead = (code, headers) => { r.statusCode = code; r.headers = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v])); r.headersSent = true; };
  r.finished = new Promise((resolve) => r.on('finish', resolve));
  r.json = () => JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return r;
}
function fakeReq(method, url, { body, user = owner } = {}) {
  const r = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  return Object.assign(r, { method, url, headers: { 'content-type': 'application/json' }, hubUser: user, hubService: false });
}
function routeSetup(t, agents) {
  const settings = { voice: { enabled: true, defaultVoice: '', sttModel: '' } }; const spoken = []; const updates = [];
  const client = { tts: async (text, voice) => { spoken.push(voice); return { wav: Buffer.from('RIFF....WAVE'), ms: 1 }; }, stop() {}, resume() {} };
  const deps = {
    callDetailsDefault: () => 40,
    jsonResponse: (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); },
    readBody: (req) => new Promise((resolve) => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); }),
    getSetting: (k, d) => (settings[k] !== undefined ? settings[k] : d), updateSettings: (p) => { updates.push(p); Object.assign(settings, p); },
    getAgents: async () => agents, getVoice: () => ({ engine: t.e, client }), cloud: { keys: () => ({}) },
  };
  const call = async (req) => { const res = fakeRes(); const u = new URL(req.url, 'http://x'); await routes.handle(u.pathname, req, res, deps); if (!res.writableEnded) await new Promise(r => setTimeout(r, 5)); await res.finished; return res; };
  return { spoken, updates, call, settings };
}
test('tts route: a missing voice is stood in for (same accent, then the default), nothing is saved; member status has no raw error', async () => {
  const agents = [{ name: 'mike', voice: { voice: 'am_michael', stt: 'local', tts: 'local' } }];
  const before = JSON.stringify(agents);
  const t = setup({ mutate: (w) => bigger(w, KOKORO) });
  await failed(t.e.install({}));
  const r = routeSetup(t, agents);
  const say = (b) => r.call(fakeReq('POST', '/api/voice/tts', { body: JSON.stringify({ agent: 'mike', text: 'Hello there.', ...b }) }));
  assert.strictEqual((await say({})).statusCode, 200);
  assert.deepStrictEqual(r.spoken, ['lessac'], 'am_michael (US) is spoken by lessac (US)');
  await say({ voice: 'bf_emma' }); assert.strictEqual(r.spoken[1], 'lessac', 'British is missing too: the default in force (lessac)');
  assert.strictEqual(JSON.stringify(agents), before); assert.deepStrictEqual(r.updates, []);
  // a saved default that is missing is stood in for the same way
  r.settings.voice.defaultVoice = 'af_heart';
  const j = (await r.call(fakeReq('GET', '/api/voice/status', { user: sam }))).json();
  assert.strictEqual(j.tts.defaultVoice, 'lessac');
  assert.strictEqual(j.error, null); assert.strictEqual(j.failed, true); assert.strictEqual(j.failReason, 'changed');
  assert.deepStrictEqual(j.fallback, { voice: 'default', stt: false, reason: 'changed' });
  assert.ok(!/fake\.invalid|expected \d+ bytes|publisher/.test(JSON.stringify(j)), 'no raw error, url or path for a member');
  // Kokoro is back: the agent's own voice is used
  shorter(t.w, KOKORO);
  await t.e.install({});
  await say({}); assert.strictEqual(r.spoken[2], 'am_michael');
});
