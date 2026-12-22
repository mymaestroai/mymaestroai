'use strict';
// The speech engines (a large download) are fetched only once voice is WANTED: used for the first time (a press of a voice control, sent as
// POST /api/voice/first-use, or a stt / tts / call start that needs the local engines), switched on, or installed before. Start-up and
// reading the status (with or without ?use=1, which is ignored) never start the download or write a setting. After the first use everything is automatic (install,
// retry back-off, resume after a restart). Server side with injected engine / settings / timers; the pages are the real source with fake browsers.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Readable, Writable } = require('node:stream');
const routes = require('../lib/voice/routes');
const { voiceGettingReadyText, voiceStillReadyText, voiceGettingReadyLabel } = require('../lib/ui-voice');   // the real shared helper, for the page stand-ins

// ── server side ──
function fakeRes() {
  const chunks = [];
  const r = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  r.writeHead = (code) => { r.statusCode = code; r.headersSent = true; };
  r.finished = new Promise((resolve) => r.on('finish', resolve));
  r.json = () => JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return r;
}
// settings: a shared { voice } object (a restart keeps it); engine: fresh per start. An install never ends here, so it stays "installing".
function setup({ settings = {}, onDisk = false, hasMethod = true, st = {}, agents = [{ name: 'maestro' }], role = 'admin', getVoice = true, cloud } = {}) {
  const installs = [], updates = [];
  const state = { ready: false, installing: false, platformSupported: true, optionalRetry: false, ...st };
  const engine = {
    status: () => ({ enabled: false, ready: state.ready, optionalRetry: state.optionalRetry, installing: state.installing, step: '', progress: 0, error: '', platformSupported: state.platformSupported,
      stt: { engine: 'local', model: 'tiny.en' }, tts: { engine: 'local', defaultVoice: 'af_heart' }, voices: state.ready ? [{ id: 'af_heart' }] : [] }),
    install: (o) => { installs.push(o); state.installing = true; return new Promise(() => {}); },
  };
  if (hasMethod) engine.hasAnyInstall = () => onDisk;
  const client = { stt: async () => ({ text: 'hi', ms: 1 }), tts: async () => ({ wav: Buffer.alloc(4), ms: 1 }), stop() {}, resume() {}, generation: () => 1 };
  const calls = [];
  const deps = {
    callDetailsDefault: () => 40,
    jsonResponse: (res, code, data) => { res.writeHead(code); res.end(JSON.stringify(data)); },
    readBody: async (req) => req.bodyText || '',
    getSetting: (k) => settings[k],
    updateSettings: (p) => { updates.push(p); Object.assign(settings, p); },
    getAgents: async () => agents, cloud: cloud || { keys: () => ({}) },
    voiceCall: { start: (a) => { calls.push(a); return { callId: 'c1' }; }, MODES: ['hands', 'press'], recordingOf: () => null },
  };
  if (getVoice) deps.getVoice = () => ({ engine, client });
  const call = async (method, url, { body, headers } = {}) => {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    Object.assign(req, { method, url, headers: headers || {}, bodyText: body && !(headers && headers['content-type'] === 'audio/wav') ? body : '', hubUser: { id: 'u', role } });
    const res = fakeRes(); await routes.handle(new URL(url, 'http://x').pathname, req, res, deps);
    if (!res.writableEnded) await new Promise((r) => setTimeout(r, 5));
    await res.finished; return res;
  };
  return { installs, updates, settings, state, engine, call, calls };
}
const WAV = { 'content-type': 'audio/wav' };
const STT = '/api/voice/stt?agent=maestro';
const TTS = { body: JSON.stringify({ agent: 'maestro', text: 'Hello there.' }), headers: { 'content-type': 'application/json' } };
const FIRST = '/api/voice/first-use';
const JSONH = { 'content-type': 'application/json' };
const firstUse = (t) => t.call('POST', FIRST, { body: '{}', headers: JSONH });
const CALL = { body: JSON.stringify({ agent: 'maestro', action: 'start' }), headers: { 'content-type': 'application/json' } };

test('voiceWanted: enabled true, or an earlier install on disk; enabled false is always no; an engine without the method shows nothing', () => {
  const yes = { hasAnyInstall: () => true }, no = { hasAnyInstall: () => false };
  assert.strictEqual(routes.voiceWanted({ stored: { enabled: true }, engine: no }), true);
  assert.strictEqual(routes.voiceWanted({ stored: undefined, engine: yes }), true);
  assert.strictEqual(routes.voiceWanted({ stored: { sttModel: 'small.en' }, engine: yes }), true);
  assert.strictEqual(routes.voiceWanted({ stored: undefined, engine: no }), false);
  assert.strictEqual(routes.voiceWanted({ stored: {}, engine: {} }), false, 'an injected test engine without hasAnyInstall');
  assert.strictEqual(routes.voiceWanted({ stored: { enabled: false }, engine: yes }), false);
  assert.strictEqual(routes.voiceWanted({ stored: { enabled: true }, engine: { hasAnyInstall: () => { throw new Error('x'); } } }), true);
  assert.strictEqual(routes.voiceWanted({ stored: undefined, engine: { hasAnyInstall: () => { throw new Error('x'); } } }), false);
  assert.strictEqual(routes.voiceWanted(), false);
});

test('the real engine: hasAnyInstall is false on an empty folder and true once a state record or a done marker exists', () => {
  const os = require('os');
  const { createVoiceEngine } = require('../lib/voice/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-voice-any-'));
  const e = createVoiceEngine({ dir: path.join(dir, 'v'), platform: 'linux', arch: 'x64' });
  assert.strictEqual(e.hasAnyInstall(), false, 'no folder at all');
  fs.mkdirSync(path.join(dir, 'v', '.done'), { recursive: true });
  assert.strictEqual(e.hasAnyInstall(), false, 'an empty done folder');
  fs.writeFileSync(path.join(dir, 'v', '.done', 'npm_x.json'), JSON.stringify({ sha256: 'old' }));
  assert.strictEqual(e.hasAnyInstall(), true, 'any done marker, even an old one a newer app must refresh');
  const e2 = createVoiceEngine({ dir: path.join(dir, 'w'), platform: 'linux', arch: 'x64' });
  fs.mkdirSync(path.join(dir, 'w'), { recursive: true }); fs.writeFileSync(path.join(dir, 'w', 'state.json'), '{}');
  assert.strictEqual(e2.hasAnyInstall(), true, 'a state record');
});

test('start-up on a never-used install starts nothing: ensureEngines and resumeIfNeeded both do nothing', () => {
  routes.resetEnsureForTests();
  const t = setup();
  assert.strictEqual(routes.ensureEngines({ engine: t.engine, getSetting: (k) => t.settings[k], now: () => 1 }), false);
  assert.strictEqual(routes.resumeIfNeeded({ getSetting: (k) => t.settings[k], getVoice: () => ({ engine: t.engine }) }), false);
  assert.strictEqual(t.installs.length, 0);
});

test('a plain status read starts nothing and changes nothing; the body says wanted: false', async () => {
  routes.resetEnsureForTests();
  const t = setup();
  for (let i = 0; i < 3; i++) { const j = (await t.call('GET', '/api/voice/status')).json(); assert.strictEqual(j.wanted, false); assert.strictEqual(j.enabled, true); assert.strictEqual(j.installing, false); }
  assert.strictEqual(t.installs.length, 0); assert.strictEqual(t.updates.length, 0);
  const listing = (await t.call('GET', '/api/voice/status?use=0')).json();
  assert.strictEqual(listing.wanted, false); assert.strictEqual(t.installs.length, 0);
});

// GET status has no side effect at all, with or without ?use=1 (the old use switch is ignored), voice wanted or not, for an admin and a member.
for (const role of ['admin', 'member']) {
  for (const [label, opts] of [['not wanted', {}], ['wanted by a stored enabled: true', { settings: { voice: { enabled: true } } }], ['wanted by files on disk', { onDisk: true }]]) {
    test(`GET /api/voice/status and ?use=1 write nothing and start nothing (${role}, voice ${label})`, async () => {
      routes.resetEnsureForTests();
      const t = setup({ role, ...opts });
      const before = JSON.stringify(t.settings);
      for (const q of ['', '?use=1', '?use=1&x=2']) {
        const r = await t.call('GET', '/api/voice/status' + q);
        assert.strictEqual(r.statusCode, 200); assert.strictEqual(r.json().installing, false);
      }
      assert.strictEqual(t.installs.length, 0, 'no install'); assert.strictEqual(t.updates.length, 0, 'no setting written');
      assert.strictEqual(JSON.stringify(t.settings), before);
    });
  }
}

test('POST first-use records the use (enabled: true) and starts exactly one install; a second call starts no second one', async () => {
  routes.resetEnsureForTests();
  const t = setup({ settings: { voice: { sttModel: 'small.en' } } });
  const j = (await firstUse(t)).json();
  assert.strictEqual(t.installs.length, 1); assert.deepStrictEqual(t.installs[0], { sttModel: 'small.en' });
  assert.strictEqual(t.settings.voice.enabled, true); assert.strictEqual(t.settings.voice.sttModel, 'small.en', 'other voice settings survive');
  assert.strictEqual(j.wanted, true); assert.strictEqual(j.installing, true);
  await firstUse(t); await t.call('GET', '/api/voice/status');
  assert.strictEqual(t.installs.length, 1, 'already installing');
  assert.strictEqual(t.updates.length, 1, 'recorded once');
  t.state.installing = false;   // the install ended without finishing (a failure): a second press inside the 10-minute gap starts no second one either
  await firstUse(t);
  assert.strictEqual(t.installs.length, 1, 'the 10-minute gap and the back-off still decide the next try');
});

test('a use while the setting already says enabled does not write it again', async () => {
  routes.resetEnsureForTests();
  const t = setup({ settings: { voice: { enabled: true } } });
  await firstUse(t);
  assert.strictEqual(t.updates.length, 0); assert.strictEqual(t.installs.length, 1);
});

test('after a use, a restart in the middle of the download resumes it (the setting says enabled, nothing is installing)', async () => {
  routes.resetEnsureForTests();
  const first = setup();
  await firstUse(first);
  assert.strictEqual(first.settings.voice.enabled, true);
  routes.resetEnsureForTests();   // a new process: no memory of the gap or the timers
  const second = setup({ settings: first.settings });
  assert.strictEqual(routes.resumeIfNeeded({ getSetting: (k) => second.settings[k], getVoice: () => ({ engine: second.engine }) }), true);
  assert.strictEqual(second.installs.length, 1);
  routes.resetEnsureForTests();
  const third = setup({ settings: first.settings });
  assert.strictEqual(routes.ensureEngines({ engine: third.engine, getSetting: (k) => third.settings[k], now: () => 1 }), true, 'and the 20 s start-up step starts it too');
});

test('engines (or part of them) on disk: the start-up steps start the refresh with no use needed; a status read does not', async () => {
  routes.resetEnsureForTests();
  const a = setup({ onDisk: true });
  assert.strictEqual(routes.resumeIfNeeded({ getSetting: (k) => a.settings[k], getVoice: () => ({ engine: a.engine }) }), true);
  routes.resetEnsureForTests();
  const b = setup({ onDisk: true });
  assert.strictEqual(routes.ensureEngines({ engine: b.engine, getSetting: (k) => b.settings[k], now: () => 1 }), true);
  routes.resetEnsureForTests();
  const c = setup({ onDisk: true });
  await c.call('GET', '/api/voice/status');
  assert.strictEqual(c.installs.length, 0, 'a plain status read starts nothing: the start-up steps do');
  assert.strictEqual(c.updates.length, 0, 'and writes nothing');
  routes.resetEnsureForTests();
  const d = setup({ onDisk: true, st: { ready: true } });
  await d.call('GET', '/api/voice/status'); assert.strictEqual(d.installs.length, 0, 'ready: nothing to do');
});

test('voice turned off: a use does nothing, nothing is recorded and nothing starts', async () => {
  routes.resetEnsureForTests();
  const t = setup({ settings: { voice: { enabled: false } }, onDisk: true });
  const r0 = await firstUse(t);
  assert.strictEqual(r0.statusCode, 409); assert.deepStrictEqual(r0.json(), { error: 'voice_off' });
  assert.strictEqual(t.installs.length, 0); assert.strictEqual(t.updates.length, 0); assert.strictEqual(t.settings.voice.enabled, false, 'never turned back on');
  assert.strictEqual((await t.call('POST', STT, { body: 'RIFF', headers: WAV })).statusCode, 409);
  assert.strictEqual(t.installs.length, 0);
});

test('an unsupported computer: first-use answers 400 platform_unsupported, starts nothing and records nothing', async () => {
  routes.resetEnsureForTests();
  const t = setup({ st: { platformSupported: false } });
  const r = await firstUse(t);
  assert.strictEqual(r.statusCode, 400); assert.strictEqual(r.json().error, 'platform_unsupported');
  assert.strictEqual(t.installs.length, 0); assert.strictEqual(t.updates.length, 0);
});

test('a member (not an admin) can make the first use: enabled true is recorded and exactly one install starts; no raw error text or keys for them', async () => {
  routes.resetEnsureForTests();
  const t = setup({ role: 'member' });
  const r = await firstUse(t);
  assert.strictEqual(r.statusCode, 200); assert.strictEqual(t.installs.length, 1); assert.strictEqual(t.settings.voice.enabled, true);
  assert.strictEqual(r.json().installing, true); assert.deepStrictEqual(r.json().cloud, {});
  await firstUse(t); assert.strictEqual(t.installs.length, 1, 'a second press starts no second install');
  const failing = setup({ role: 'member', st: { ready: false } });
  failing.engine.status = ((orig) => () => ({ ...orig(), error: 'ENOENT /secret/path' }))(failing.engine.status);
  const f = (await firstUse(failing)).json(); assert.strictEqual(f.error, null); assert.strictEqual(f.failed, true);
});

test('POST first-use gives the same answer body as GET status (one shared function)', async () => {
  routes.resetEnsureForTests();
  const t = setup({ settings: { voice: { enabled: true } }, st: { ready: true } });
  assert.deepStrictEqual((await firstUse(t)).json(), (await t.call('GET', '/api/voice/status')).json());
  assert.strictEqual(t.installs.length, 0, 'ready: nothing to start');
});

test('GET first-use is 405 and changes nothing; the route is session-level and reached by no token scope', async () => {
  routes.resetEnsureForTests();
  const t = setup({ role: 'member' });
  const r = await t.call('GET', FIRST);
  assert.strictEqual(r.statusCode, 405); assert.strictEqual(r.json().error, 'method_not_allowed');
  assert.strictEqual(t.installs.length, 0); assert.strictEqual(t.updates.length, 0);
  const access = require('../lib/access');
  assert.deepStrictEqual(access.classifyRoute(FIRST, 'POST'), { kind: 'session' });
  const everyScope = { scopes: Object.keys(access.TOKEN_ROUTES), agents: ['maestro'] };
  assert.strictEqual(access.tokenAllows(everyScope, FIRST, 'POST', { agent: 'maestro' }).ok, false, 'no token scope reaches first-use');
});

test('a cross-origin or cross-site POST to first-use is refused before the handler, as for every other POST (form posts included)', () => {
  const { crossOriginRefusal } = require('../lib/origin-guard');
  const mk = (headers) => ({ method: 'POST', headers: { host: 'localhost:3000', ...headers } });
  assert.ok(crossOriginRefusal(mk({ 'sec-fetch-site': 'cross-site' }), FIRST));
  assert.ok(crossOriginRefusal(mk({ 'sec-fetch-site': 'cross-site', 'content-type': 'application/x-www-form-urlencoded' }), FIRST), 'a form post from another site');
  assert.ok(crossOriginRefusal(mk({ origin: 'https://evil.example', 'content-type': 'text/plain' }), FIRST), 'a foreign Origin, no fetch metadata');
  assert.strictEqual(crossOriginRefusal(mk({ 'sec-fetch-site': 'same-origin', origin: 'http://localhost:3000' }), FIRST), null, 'the page itself');
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(s.indexOf('crossOriginRefusal(req, pathname)') < s.indexOf("pathname.startsWith('/api/voice/')"), 'the guard runs before the voice handler');
});

test('POST /api/voice/stt with the local engines not installed is a use (the answer stays 409 voice_off); a ready engine is not', async () => {
  routes.resetEnsureForTests();
  const t = setup({ role: 'member' });
  const r = await t.call('POST', STT, { body: 'RIFF', headers: WAV });
  assert.strictEqual(r.statusCode, 409); assert.deepStrictEqual(r.json(), { error: 'voice_off' });
  assert.strictEqual(t.installs.length, 1); assert.strictEqual(t.settings.voice.enabled, true);
  routes.resetEnsureForTests();
  const ready = setup({ st: { ready: true } });
  await ready.call('POST', STT, { body: 'RIFF', headers: WAV });
  assert.strictEqual(ready.installs.length, 0); assert.strictEqual(ready.updates.length, 0);
});

test('POST /api/voice/tts with the local engines not installed is a use (the answer stays 409 voice_off)', async () => {
  routes.resetEnsureForTests();
  const t = setup();
  const r = await t.call('POST', '/api/voice/tts', TTS);
  assert.strictEqual(r.statusCode, 409); assert.deepStrictEqual(r.json(), { error: 'voice_off' });
  assert.strictEqual(t.installs.length, 1); assert.strictEqual(t.settings.voice.enabled, true);
});

test('POST /api/voice/call start with the local engines not installed is a use (the call still starts); an agent on cloud speech both ways is not', async () => {
  routes.resetEnsureForTests();
  const t = setup();
  const r = await t.call('POST', '/api/voice/call', CALL);
  assert.strictEqual(r.statusCode, 200); assert.strictEqual(r.json().ok, true);
  assert.strictEqual(t.installs.length, 1); assert.strictEqual(t.settings.voice.enabled, true);
  routes.resetEnsureForTests();
  const cloud = setup({ agents: [{ name: 'maestro', voice: { stt: 'openai', tts: 'openai' } }] });
  const r2 = await cloud.call('POST', '/api/voice/call', CALL);
  assert.strictEqual(r2.statusCode, 200);
  assert.strictEqual(cloud.installs.length, 0, 'served without the local engines: nothing is fetched');
  assert.strictEqual(cloud.updates.length, 0);
});

test('a cloud voice that fails with no local engine to fall back to counts as a use; one that works does not', async () => {
  routes.resetEnsureForTests();
  const bad = () => { const e = new Error('x'); e.reason = 'network'; throw e; };
  const agents = [{ name: 'maestro', voice: { stt: 'openai', tts: 'openai' } }];
  const t = setup({ agents, cloud: { keys: () => ({}), stt: async () => bad(), tts: async () => bad() } });
  const r = await t.call('POST', STT, { body: 'RIFF', headers: WAV });
  assert.strictEqual(r.statusCode, 503);
  assert.strictEqual(t.installs.length, 1); assert.strictEqual(t.settings.voice.enabled, true);
  routes.resetEnsureForTests();
  const ok = setup({ agents, cloud: { keys: () => ({}), stt: async () => ({ text: 'hi', ms: 1, engine: 'openai' }), tts: async () => ({ wav: Buffer.alloc(4), ms: 1, engine: 'openai' }) } });
  assert.strictEqual((await ok.call('POST', STT, { body: 'RIFF', headers: WAV })).statusCode, 200);
  assert.strictEqual((await ok.call('POST', '/api/voice/tts', TTS)).statusCode, 200);
  assert.strictEqual(ok.installs.length, 0); assert.strictEqual(ok.updates.length, 0);
});

test('MM_VOICE_NO_AUTO_INSTALL / the test variables: the real engine is never used, recorded or started for a use; both start-up steps still check them', () => {
  // (a call through the real engine would read the install's own data/, which a test must not touch: this is pinned in the source)
  const r = fs.readFileSync(path.join(__dirname, '..', 'lib/voice/routes.js'), 'utf8');
  assert.match(r, /const autoOk = !\(deps\.getVoice === undefined && testRun\(\)\);/);
  assert.match(r, /if \(!autoOk \|\| !voiceOn\(\)\) return false;/, 'a use under the test variables with the real engine does nothing');
  assert.match(r, /const testRun = \(\) => !!\(process\.env\.NODE_TEST_CONTEXT \|\| process\.env\.MM_TEST_NO_REAL_CLAUDE === '1' \|\| process\.env\.MM_VOICE_NO_AUTO_INSTALL === '1'\);/);
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.strictEqual((s.match(/MM_VOICE_NO_AUTO_INSTALL === '1'/g) || []).length, 2, 'the resume and the fetch step');
});

// ── the pages ──
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('app.js'), mob = read('mobile.js');
const APP_BEGIN = '// ── voice helpers (begin) ──', APP_END = '// ── voice helpers (end) ──';
// app.js / mobile.js with the shared voice helpers block cut out (the words must live only there, nothing else may hold them).
const outsideBlock = (src, end) => {
  const a = src.indexOf(APP_BEGIN), b = src.indexOf(APP_END);
  assert.ok(a > 0 && b > a, 'helper markers present');
  return src.slice(0, a) + src.slice(b + APP_END.length);
};
const fnSrc = (src, name) => {
  const i = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(i >= 0, name);
  let depth = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}') { depth--; if (!depth) break; } }
  return src.slice(i, j + 1);
};
const lineSrc = (src, re) => { const m = re.exec(src); assert.ok(m, String(re)); return src.slice(m.index, src.indexOf('\n', m.index)); };

const UNUSED = { enabled: true, ready: false, installing: false, wanted: false, platformSupported: true, downloadBytes: 600000000 };
const INSTALLING = { enabled: true, ready: false, installing: true, wanted: true, progress: 0.25, platformSupported: true, downloadBytes: 600000000 };

function desktop(status) {
  const fetches = [], toasts = [], refreshes = [];
  const mic = { style: {} };
  const body = [fnSrc(app, 'voiceKind'), lineSrc(app, /^ {4}const voiceUnused = /m), fnSrc(app, 'voiceGettingKind'), fnSrc(app, 'voiceUse'), fnSrc(app, 'voiceNotReadyPress'), fnSrc(app, 'voiceRefreshStatus'), fnSrc(app, 'voiceSettingsLine'),
    fnSrc(app, 'voiceMbText'), fnSrc(app, 'voicePctText'), lineSrc(app, /^ {4}const voiceReady = /m), lineSrc(app, /^ {4}function voicePollWanted\(\)/m), lineSrc(app, /^ {4}function voiceOffText\(\)/m)].join('\n')
    + '\nreturn { voiceKind, voiceUnused, voiceUse, voiceNotReadyPress, voiceRefreshStatus, voiceSettingsLine, voiceReady, voicePollWanted, setStatus: (s) => { voiceStatus = s; }, getStatus: () => voiceStatus };';
  const answers = [], posts = [], failNext = { v: false };
  const stubs = {
    voiceGettingReadyText, voiceStillReadyText,   // the real shared helpers (lib/ui-voice.js), the stand-in carries no copy
    fetch: async (url, opts) => { fetches.push(opts && opts.method ? `${opts.method} ${url}` : url); posts.push({ url, opts }); if (failNext.v) return { ok: false, status: 500, json: async () => ({}) }; const a = answers.shift() || status; return { ok: true, json: async () => a }; },
    voicePaint: () => { mic.style.display = (voiceReadyNow() || (api.voiceUnused())) ? '' : 'none'; }, voiceWakeRecheck() {}, hubToast: (t) => toasts.push(t), isHubAdmin: () => true, voiceAdminName: () => 'an admin',
    document: { hidden: false },
  };
  const voiceReadyNow = () => api.voiceReady();
  const names = Object.keys(stubs);
  const api = new Function(...names, `let voiceStatus = ${JSON.stringify(status)};\n` + body)(...names.map((n) => stubs[n]));
  return { api, fetches, toasts, mic, answers, refreshes, posts, failNext };
}

test('desktop: before the first use voice has its own plain state and the poll stays off; wanted and not ready is "getting ready" and polls', () => {
  const d = desktop(UNUSED);
  assert.strictEqual(d.api.voiceKind(UNUSED), 'unused');
  assert.strictEqual(d.api.voiceSettingsLine(UNUSED, true), 'Voice gets ready the first time you use it.');
  assert.strictEqual(d.api.voicePollWanted(), false, 'nothing is being set up: no status reads in the background');
  assert.strictEqual(d.api.voiceKind(INSTALLING), 'installing');
  assert.match(d.api.voiceSettingsLine(INSTALLING, true), /^Getting voice ready: downloading the speech engines, about 600 MB \(25%\)\.$/);
  const waiting = { enabled: true, ready: false, installing: false, wanted: true, platformSupported: true };
  assert.strictEqual(d.api.voiceKind(waiting), 'waiting');
  assert.strictEqual(d.api.voiceKind({ ...UNUSED, wanted: undefined }), 'waiting', 'an older answer without the word keeps today\'s reading');
  assert.strictEqual(d.api.voiceKind({ ...UNUSED, error: 'x', failed: true }), 'failed');
  assert.strictEqual(d.api.voiceKind({ ...UNUSED, enabled: false }), 'off');
  assert.ok(!/hub/i.test(d.api.voiceSettingsLine(UNUSED, false)), 'say your Maestro, never hub');
});

test('desktop: loading the page reads the plain status only; pressing a voice control POSTs first-use and shows the getting-ready state', async () => {
  const d = desktop(UNUSED);
  await d.api.voiceRefreshStatus();
  assert.deepStrictEqual(d.fetches, ['/api/voice/status'], 'page load is not a use');
  assert.strictEqual(d.mic.style.display, '', 'the voice button is shown and pressable before the first use');
  d.answers.push(INSTALLING);
  d.api.voiceNotReadyPress();   // the press
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(d.fetches, ['/api/voice/status', 'POST /api/voice/first-use']);
  const post = d.posts[1].opts; assert.strictEqual(post.credentials, 'include'); assert.strictEqual(post.body, '{}'); assert.strictEqual(post.headers['Content-Type'], 'application/json');
  assert.strictEqual(d.api.voiceKind(d.api.getStatus()), 'installing');
  assert.strictEqual(d.toasts[d.toasts.length - 1], voiceGettingReadyText(INSTALLING), 'the first-press words are the shared helper\'s, on every screen');
  assert.strictEqual(d.api.voicePollWanted(), true, 'polling goes on until ready');
});

test('desktop: a failed POST keeps the previous status and shows the plain message', async () => {
  const d = desktop(UNUSED);
  d.failNext.v = true;
  const st = await d.api.voiceUse();
  assert.deepStrictEqual(d.toasts, ['Voice could not start getting ready. Try again in a moment.']);
  assert.strictEqual(d.api.voiceKind(d.api.getStatus()), 'unused', 'the previous status stays');
  assert.deepStrictEqual(d.fetches, ['POST /api/voice/first-use'], 'nothing else is read');
  assert.strictEqual(st, d.api.getStatus());
});

test('desktop: pressing while voice is off or unsupported is not a use (the old guard text, no first-use POST)', async () => {
  const off = { enabled: false, ready: false, installing: false, wanted: false, platformSupported: true };
  const d = desktop(off);
  d.api.voiceNotReadyPress(); await new Promise((r) => setImmediate(r));
  assert.ok(!d.fetches.some((u) => /first-use/.test(u)));
  assert.ok(d.toasts.some((t) => /Voice is off/.test(t)));
});

test('desktop source: only voiceUse sends first-use (a POST, never on load); the buttons, the read-aloud speaker and the voice test route their press through it', () => {
  assert.strictEqual((app.match(/\/api\/voice\/first-use'/g) || []).length, 1);
  assert.ok(!/use=1/.test(app), 'the old query is gone');
  assert.match(fnSrc(app, 'voiceUse'), /fetch\('\/api\/voice\/first-use', \{ method: 'POST', credentials: 'include'/);
  assert.match(fnSrc(app, 'voiceRefreshStatus'), /fetch\('\/api\/voice\/status', /);
  assert.match(fnSrc(app, 'voiceMicToggle'), /if \(!voiceReady\(\)\) \{ voiceNotReadyPress\(\); return; \}/);
  assert.match(fnSrc(app, 'voiceCallStart'), /if \(!voiceReady\(\)\) \{ voiceNotReadyPress\(\); return; \}/);
  assert.match(fnSrc(app, 'voicePlaySample'), /if \(voiceUnused\(\)\) voiceUse\(\);/);
  assert.match(app, /if \(voiceUnused\(\)\) voiceUse\(\);   \/\/ pressing Read aloud/);
  // (changed on purpose: the buttons stay while voice gets ready or the setup failed, not only before the first use)
  assert.match(app, /b\.style\.display = voiceReady\(\) \|\| voiceUnused\(\) \|\| voiceGettingKind\(\) \? '' : 'none';/);
  assert.match(app, /classList\.toggle\('voice-on', voiceReady\(\) \|\| voiceUnused\(\) \|\| voiceDeviceFallback\(\)\)/);
  for (const f of ['lib/ui-agent-card-basics.js', 'lib/ui-voice.js']) assert.ok(!/use=1|first-use/.test(read(f)), `${f} only lists voices / reads defaults: not a use`);
  // Simple mode (desktop): its call button is the ordinary call start, which routes a not-ready press through voiceNotReadyPress
  assert.ok(!/first-use/.test(fnSrc(app, 'voiceRefreshStatus')), 'reading the status on load never posts');
});

function phone(status, over = {}) {
  const fetches = [], toasts = [], painted = [];
  const mic = { hidden: false };
  const answers = [], posts = [], failNext = { v: false };
  const ctx = {
    console, JSON, Promise, setTimeout, clearTimeout,
    api: async (url, opts) => { fetches.push(opts && opts.method ? `${opts.method} ${url}` : url); posts.push({ url, opts }); if (failNext.v) return { ok: false, status: 500, json: async () => ({}) }; const a = answers.shift() || status; return { ok: true, json: async () => a }; },
    $: (id) => (id === 'mic-btn' ? mic : null), toast: (t) => toasts.push(t), voiceMicPaint() { painted.push('mic'); }, voiceReadyPollSync() { painted.push('poll'); }, voiceSpeakPaint() {}, paintVoiceSheet() {},
    voiceLocalProbe() {}, voiceCallHangUp() {}, voiceMicCancel() {}, voiceCall: null, voiceRec: { state: 'idle' },
    voiceGettingReadyText,   // the real shared helper (lib/ui-voice.js), the stand-in carries no copy
  };
  vm.createContext(ctx);
  vm.runInContext(`var voiceStatus = ${JSON.stringify(status)};`, ctx);
  Object.assign(ctx, over);
  vm.runInContext([fnSrc(mob, 'voiceOn'), fnSrc(mob, 'voiceUnused'), fnSrc(mob, 'voiceGettingKind'), fnSrc(mob, 'voiceMicShown'), fnSrc(mob, 'voiceFirstUse'), fnSrc(mob, 'voiceStatusRefresh')].join('\n'), ctx);
  return { ctx, fetches, toasts, painted, mic, answers, posts, failNext };
}

test('phone: the mic stays shown before the first use; loading reads the plain status; a press POSTs first-use and shows the getting-ready state', async () => {
  const p = phone(UNUSED);
  assert.strictEqual(p.ctx.voiceUnused(), true); assert.strictEqual(p.ctx.voiceOn(), false);
  await p.ctx.voiceStatusRefresh();
  assert.deepStrictEqual(p.fetches, ['/api/voice/status']);
  assert.strictEqual(p.mic.hidden, false, 'pressable before the first use');
  p.answers.push(INSTALLING);
  await p.ctx.voiceFirstUse();
  assert.deepStrictEqual(p.fetches, ['/api/voice/status', 'POST /api/voice/first-use']);
  const post = p.posts[1].opts; assert.strictEqual(post.body, '{}'); assert.strictEqual(post.headers['Content-Type'], 'application/json');
  assert.strictEqual(p.ctx.voiceStatus.installing, true);
  assert.strictEqual(p.ctx.voiceUnused(), false);
  assert.strictEqual(p.mic.hidden, false, 'changed on purpose: while it installs the mic STAYS (dimmed, with the percentage); the normal one is back when ready');
  assert.ok(p.painted.includes('poll'), 'the 20 s read goes on until ready');
  assert.strictEqual(p.toasts[p.toasts.length - 1], voiceGettingReadyText(INSTALLING), 'the first-press words are the shared helper\'s, on every screen');
});

test('phone: a failed POST keeps the previous status and shows the plain message', async () => {
  const p = phone(UNUSED);
  p.failNext.v = true;
  await p.ctx.voiceFirstUse();
  assert.deepStrictEqual(p.toasts, ['Voice could not start getting ready. Try again in a moment.']);
  assert.strictEqual(p.ctx.voiceUnused(), true, 'the previous status stays');
  assert.deepStrictEqual(p.fetches, ['POST /api/voice/first-use']);
});

test('phone: a pressed read-aloud control on a never-used install starts the setup once (voicePressFirstUse); once ready it does nothing', () => {
  // the phone vm's own voiceFirstUse, replaced by a counter, and voicePrefsNow faked for the fallback
  const make = (status, fallback) => {
    let uses = 0;
    // voiceFirstUse is still declared by the phone() run: the counter is wrapped around it, so the declaration wins and calls the counter
    const p = phone(status, { voicePrefsNow: () => ({ deviceVoiceFallback: fallback }), voiceMicPaint() {}, voiceSpeakPaint() {}, paintVoiceSheet() {},
      voiceReadyPollSync() {}, toast() {}, $: () => null });
    const real = p.ctx.voiceFirstUse;
    p.ctx.voiceFirstUse = (...a) => { uses++; return real(...a); };
    vm.runInContext(fnSrc(mob, 'voicePressFirstUse'), p.ctx);
    return { uses: () => uses, ctx: p.ctx };
  };
  const none = make(UNUSED, false), dev = make(UNUSED, true), ready = make({ ...UNUSED, ready: true }, true);
  assert.strictEqual(none.ctx.voicePressFirstUse(), true, 'never used, no device voice: nothing can speak yet');
  assert.strictEqual(none.uses(), 1, 'the setup starts once');
  assert.strictEqual(dev.ctx.voicePressFirstUse(), false, 'never used, device voice allowed: it can read meanwhile');
  assert.strictEqual(dev.uses(), 1, 'the setup starts once');
  assert.strictEqual(ready.ctx.voicePressFirstUse(), false);
  assert.strictEqual(ready.uses(), 0, 'ready: a press is not a use');
});

test('desktop source: the Narrate button on a never-used install starts the setup before it toggles (the device voice, if allowed, still reads)', () => {
  assert.match(app, /if \(voiceUnused\(\)\) \{ voiceUse\(\); if \(!voiceDeviceFallback\(\)\) return; \}/);
  const i = app.indexOf('.rs-narrate');
  assert.ok(i >= 0);
  const j = app.indexOf('if (voiceUnused()) { voiceUse();', i);
  const k = app.indexOf('n.toggle(msgId', j);
  assert.ok(j > i && k > j, 'the check runs after the handler starts and before the toggle');
});

test('phone: never-used is not set for off, unsupported, installing, failed or an answer without the word; the poll stays off for it', () => {
  for (const st of [{ ...UNUSED, enabled: false }, { ...UNUSED, platformSupported: false }, INSTALLING, { ...UNUSED, failed: true }, { ...UNUSED, error: 'x' }, { ...UNUSED, wanted: undefined }, { ...UNUSED, ready: true }]) {
    assert.strictEqual(phone(st).ctx.voiceUnused(), false, JSON.stringify(st));
  }
  assert.match(fnSrc(mob, 'voiceReadyPollNeed'), /return !!\(st && st\.enabled && st\.platformSupported !== false && !st\.ready && st\.wanted !== false\)/);
});

test('phone source: the mic tap, the call start and Read aloud start the setup on a never-used install; the sheet says it in plain words', () => {
  assert.strictEqual((mob.match(/\/api\/voice\/first-use'/g) || []).length, 1);
  assert.ok(!/use=1/.test(mob), 'the old query is gone');
  assert.match(fnSrc(mob, 'voiceFirstUse'), /api\('\/api\/voice\/first-use', \{ method: 'POST'/);
  // Simple mode on the phone: #simple-call-btn starts a call through voiceCallStart, which is the same first-use path
  assert.match(mob, /onComposerTap\(cb, \(\) => \{ if \(typeof voiceCall !== 'undefined' && voiceCall\) voiceCallHangUp\(\); else if \(!voiceGettingPress\(\)\) \{ if \(typeof voiceHintDone === 'function'\) voiceHintDone\(\); voiceCallStart\(\); \}/, '#simple-call-btn calls voiceCallStart on a tap (changed on purpose: a press while voice gets ready only shows the message)');
  assert.match(fnSrc(mob, 'voiceMicTap'), /if \(voiceUnused\(\)\) \{ voiceFirstUse\(\); return; \}/);
  assert.match(fnSrc(mob, 'voiceCallStart'), /if \(voiceUnused\(\)\) voiceFirstUse\(\); else toast\('Voice is not ready on your Maestro yet'\)/);
  assert.ok(!/voiceFirstUse|voiceUnused/.test(fnSrc(mob, 'voiceSpeak')), 'voiceSpeak is shared with narration and the automatic read: never a use');
  assert.match(fnSrc(mob, 'voicePressFirstUse'), /if \(voiceOn\(\) \|\| !voiceUnused\(\)\) return false;/);
  assert.match(fnSrc(mob, 'voiceSpeakToggle'), /voiceUnlockAudio\(\);\n {2}if \(voicePressFirstUse\(\)\) return;\n {2}voiceSpeak/);
  assert.match(mob, /querySelector\('\.vs-sample'\)\.addEventListener\('click', \(\) => \{ voiceUnlockAudio\(\); if \(voicePressFirstUse\(\)\) return; voiceSpeak/);
  assert.match(mob, /if \(typeof voiceUnlockAudio === 'function'\) \{ try \{ voiceUnlockAudio\(\); \} catch \{[^}]*\} \}[^\n]*\n {2}if \(voicePressFirstUse\(\)\) return;\n {2}const r = holder\.rsn/);
  assert.match(fnSrc(mob, 'paintVoiceSheet'), /else if \(voiceUnused\(\)\) noteText = 'Voice gets ready the first time you use it\.';/);
  assert.match(mob, /b\.hidden = !voiceMicShown\(\)/);   // changed on purpose: shown when ready, never used, getting ready or failed
  assert.match(fnSrc(mob, 'voiceMicShown'), /voiceOn\(\) \|\| voiceUnused\(\) \|\| !!voiceGettingKind\(\)/);
});

test('source: the first-press words live only in the shared helper; both pages call it, no page holds the sentence outside the block', () => {
  for (const [name, src] of [['app.js', app], ['mobile.js', mob]]) {
    const outside = outsideBlock(src);
    // the Voice sheet's Enable-voice box text (a different sentence that happens to end in the same words) is left as it is
    assert.ok(!/It takes a few minutes/.test(outside.replace(/VOICE_ENABLE_TEXT = '[^']*';/, '')), `${name}: the sentence lives only in the shared block`);
    assert.match(src, /voiceGettingReadyText\(/, `${name} calls the shared helper`);
  }
  assert.match(fnSrc(app, 'voiceUse'), /voiceKind\(voiceStatus\) === 'installing' \? voiceGettingReadyText\(voiceStatus\)/, 'the desktop first-press toast, while installing, shows the shared words');
  assert.match(fnSrc(mob, 'voiceFirstUse'), /voiceStatus\.installing \? voiceGettingReadyText\(voiceStatus\)/, 'the phone first-press toast, while installing, shows the shared words');
});

// ── getting voice ready: the buttons STAY (dimmed, with the percentage), a press only says so, the status is read every 3 s while installing ──
const GETTING = {
  unused: UNUSED,
  installing: { enabled: true, ready: false, installing: true, wanted: true, progress: 0.42, platformSupported: true, downloadBytes: 600000000 },
  installingNoPct: { enabled: true, ready: false, installing: true, wanted: true, progress: null, platformSupported: true },
  waiting: { enabled: true, ready: false, installing: false, wanted: true, platformSupported: true },
  failed: { enabled: true, ready: false, installing: false, wanted: true, failed: true, error: 'x', failReason: 'network', progress: 0.4, platformSupported: true },
  ready: { enabled: true, ready: true, installing: false, wanted: true, platformSupported: true },
  off: { enabled: false, ready: false, installing: false, wanted: false, platformSupported: true },
  unsupported: { enabled: false, ready: false, installing: false, wanted: false, platformSupported: false },
};
function fakeBtn(id, classes = []) {
  const cls = new Set(classes), attrs = {};
  return {
    id, title: '', innerHTML: '', style: {}, attrs, cls,
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => { if (on === undefined ? !cls.has(c) : on) cls.add(c); else cls.delete(c); } },
    hasAttribute: (n) => n in attrs, getAttribute: (n) => (n in attrs ? attrs[n] : null), setAttribute: (n, v) => { attrs[n] = String(v); }, removeAttribute: (n) => { delete attrs[n]; },
  };
}
const tick = () => new Promise((r) => setImmediate(r));
const liveTimers = (timers) => timers.filter((t) => t.live);

// The desktop page's real functions with a fake browser: one idle mic (and, with simple, the Simple call button, the same button with the simple-call class).
function deskGetting(status, { simple = false } = {}) {
  const fetches = [], toasts = [], timers = [], doc = { hidden: false }, bodyClasses = {};
  const mic = fakeBtn('mic-c1', simple ? ['mic-btn', 'simple-call'] : ['mic-btn']), extra = fakeBtn('x', []);
  mic.innerHTML = '<svg></svg>'; mic.attrs['aria-label'] = 'Talk hands-free'; mic.title = 'Talk to Maestro: hands-free call';
  let nextId = 1;
  const body = [lineSrc(app, /^ {4}const VOICE_POLL_MS/m), lineSrc(app, /^ {4}let voiceWaitTimer/m), lineSrc(app, /^ {4}const SIMPLE_CALL_SVG/m),
    fnSrc(app, 'voiceKind'), lineSrc(app, /^ {4}const voiceUnused = /m), fnSrc(app, 'voiceGettingKind'), fnSrc(app, 'voiceMicLookApply'), fnSrc(app, 'voiceNotReadyPress'),
    fnSrc(app, 'voiceRefreshStatus'), fnSrc(app, 'voiceSettingsLine'), fnSrc(app, 'voiceMbText'), fnSrc(app, 'voicePctText'), lineSrc(app, /^ {4}const voiceReady = /m),
    lineSrc(app, /^ {4}function voicePollWanted\(\)/m), fnSrc(app, 'voiceWaitSchedule'), fnSrc(app, 'voiceMicIdleLabel'), fnSrc(app, 'voiceMicIdleTitle'), lineSrc(app, /^ {4}function voiceOffText\(\)/m),
    fnSrc(app, 'simpleCallLook'), fnSrc(app, 'voicePaint'), fnSrc(app, 'voiceMicPointer'), lineSrc(app, /^ {4}const voiceMicPtr = /m), 'function voiceMicHeldMs() { started.push("held"); return 0; }',
    fnSrc(app, 'voiceMicToggle'), fnSrc(app, 'voiceCallStart')].join('\n')
    + '\nreturn { voiceKind, voiceGettingKind, voiceMicLookApply, voiceNotReadyPress, voiceRefreshStatus, voiceReady, voicePollWanted, voiceWaitSchedule, voicePaint, voiceMicPointer, voiceMicToggle, voiceCallStart, simpleCallLook, voiceMicIdleLabel, voiceMicIdleTitle, setStatus: (s) => { voiceStatus = s; }, getStatus: () => voiceStatus };';
  const started = [];   // anything that would record, call or ask for the microphone lands here (or throws: those names are not defined in the stand-in)
  const stubs = {
    voiceGettingReadyText, voiceStillReadyText, voiceGettingReadyLabel, started,
    fetch: async (url, opts) => { fetches.push(opts && opts.method ? `${opts.method} ${url}` : url); return { ok: true, json: async () => api.getStatus() }; },
    hubToast: (t) => toasts.push(t), isHubAdmin: () => true, voiceAdminName: () => 'an admin', voiceWakeRecheck() {}, voiceSummaryPaint() {}, voiceHintTick() {}, voiceById: () => null, voiceDeviceFallback: () => false,
    voiceHintDismiss() {}, voiceCallS: { active: false, starting: false, press: false, call: null }, voiceRec: { busy: false, guard: { pending: false }, chatId: null }, voicePressEndedAt: 0,
    voicePrefsNow: () => ({ mode: 'hands' }), voiceAgentName: () => 'Maestro', simpleOn: () => simple, chats: { c1: { agent: 'maestro' } },
    document: { get hidden() { return doc.hidden; }, querySelectorAll: (sel) => (sel === '.input-area .mic-btn' ? [mic] : sel === '.input-area .voice-extra' ? [extra] : []), body: { classList: { toggle: (c, on) => { bodyClasses[c] = !!on; } } } },
    setTimeout: (fn, ms) => { const t = { id: nextId++, fn, ms, live: true }; timers.push(t); return t.id; },
    clearTimeout: (id) => { for (const t of timers) if (t.id === id) t.live = false; },
  };
  const names = Object.keys(stubs);
  const api = new Function(...names, `let voiceStatus = ${JSON.stringify(status)};\n` + body)(...names.map((n) => stubs[n]));
  return { api, mic, extra, fetches, toasts, timers, doc, bodyClasses, started };
}
const shown = (d) => d.mic.style.display === '';

test('desktop: the mic is shown and dimmed while voice gets ready (installing with / without a percentage, waiting) and when the setup failed; normal when ready or never used; hidden when off or unsupported', () => {
  const expectLook = (name, label, pct) => {
    const d = deskGetting(GETTING[name]); d.api.voicePaint();
    assert.ok(shown(d), `${name}: shown`);
    assert.ok(d.mic.cls.has('voice-getting'), `${name}: the getting-ready look`);
    assert.strictEqual(d.mic.attrs['aria-disabled'], 'true', `${name}: aria-disabled, never the disabled property (it must stay pressable)`);
    assert.strictEqual(d.mic.attrs['aria-label'], label, name); assert.strictEqual(d.mic.title, label, name);
    assert.strictEqual(d.mic.attrs['data-pct'], pct, `${name}: the small percentage`);
    assert.ok(!('disabled' in d.mic), `${name}: not disabled`);
    assert.strictEqual(d.extra.style.display, 'none', `${name}: the .voice-extra controls keep their rule (ready only)`);
    assert.strictEqual(d.bodyClasses['voice-on'], false, `${name}: the body class / speaker buttons keep their rule`);
  };
  expectLook('installing', 'Getting voice ready, 42%', '42%');
  expectLook('installingNoPct', 'Getting voice ready', undefined);
  expectLook('waiting', 'Getting voice ready', undefined);
  expectLook('failed', 'Getting voice ready', undefined);   // failed: the same dimmed look and no percentage, whatever the old progress was
  for (const name of ['unused', 'ready']) {
    const d = deskGetting(GETTING[name]); d.api.voicePaint();
    assert.ok(shown(d), name); assert.ok(!d.mic.cls.has('voice-getting'), `${name}: exactly as today`); assert.strictEqual(d.mic.attrs['aria-disabled'], undefined);
    assert.strictEqual(d.mic.attrs['aria-label'], 'Talk hands-free', `${name}: the normal name`);
    assert.strictEqual(d.bodyClasses['voice-on'], true, `${name}: voice-on as today`);
    assert.strictEqual(d.extra.style.display, name === 'ready' ? '' : 'none');
  }
  for (const name of ['off', 'unsupported']) {
    const d = deskGetting(GETTING[name]); d.api.voicePaint();
    assert.ok(!shown(d), `${name}: hidden as today`); assert.ok(!d.mic.cls.has('voice-getting'));
  }
});

test('desktop: the look goes back to the normal button when voice is ready, and a Simple call button keeps the getting-ready name through its own repaint', () => {
  const d = deskGetting(GETTING.installing); d.api.voicePaint();
  assert.strictEqual(d.mic.attrs['aria-label'], 'Getting voice ready, 42%');
  d.api.setStatus({ ...GETTING.installing, progress: 0.43 }); d.api.voicePaint();
  assert.strictEqual(d.mic.attrs['data-pct'], '43%', 'the percentage moves');
  d.api.setStatus(GETTING.ready); d.api.voicePaint();
  assert.ok(!d.mic.cls.has('voice-getting')); assert.strictEqual(d.mic.attrs['data-pct'], undefined); assert.strictEqual(d.mic.attrs['aria-disabled'], undefined);
  assert.strictEqual(d.mic.attrs['aria-label'], 'Talk hands-free'); assert.strictEqual(d.mic.title, 'Talk to Maestro: hands-free call');
  const s = deskGetting(GETTING.installing, { simple: true }); s.api.voicePaint();
  assert.ok(shown(s), 'Simple call button shown while installing');
  assert.strictEqual(s.mic.attrs['aria-label'], 'Getting voice ready, 42%');
  s.api.simpleCallLook(s.mic, false);   // what a repaint of the Simple call button does
  assert.strictEqual(s.mic.attrs['aria-label'], 'Getting voice ready, 42%', 'its own repaint keeps the name'); assert.strictEqual(s.mic.title, 'Getting voice ready, 42%');
  s.api.setStatus(GETTING.ready); s.api.voicePaint();
  assert.strictEqual(s.mic.attrs['aria-label'], 'Talk to Maestro', 'ready: the Simple call button is itself again'); assert.ok(!s.mic.cls.has('voice-getting'));
});

test('desktop: a press while voice gets ready (tap, press-and-hold, keyboard click, Simple call button, call start) shows one message and starts nothing', async () => {
  const cases = [['installing', 'Still getting voice ready (42%).'], ['installingNoPct', 'Still getting voice ready.'], ['waiting', 'Still getting voice ready.']];
  for (const simple of [false, true]) {
    for (const [name, text] of cases) {
      for (const way of ['tap', 'hold', 'keyboard', 'callStart']) {
        const d = deskGetting(GETTING[name], { simple }), api = d.api;
        const before = JSON.stringify(api.getStatus());
        if (way === 'tap') { api.voiceMicPointer(false); api.voiceMicPointer(true); await api.voiceMicToggle('c1'); }
        else if (way === 'hold') { api.voiceMicPointer(false); await new Promise((r) => setTimeout(r, 5)); api.voiceMicPointer(true); await api.voiceMicToggle('c1'); }   // a held press: the same click
        else if (way === 'keyboard') await api.voiceMicToggle('c1');   // Enter / Space click with no pointer
        else await api.voiceCallStart('c1');   // "Call again", a shortcut: any start of a call
        await tick();
        const tag = `${name}/${way}/${simple ? 'simple' : 'advanced'}`;
        assert.deepStrictEqual(d.toasts, [text], `${tag}: exactly one short message`);
        assert.ok(d.fetches.length <= 1 && d.fetches.every((u) => u === '/api/voice/status'), `${tag}: no request but at most one plain status read: ${d.fetches}`);
        assert.deepStrictEqual(d.started, [], `${tag}: nothing started`);
        assert.ok(before.length > 0);
      }
    }
  }
});

test('desktop: a press after the setup failed shows the existing plain reason (voiceSettingsLine) and starts nothing; a press when off shows the old guard text', async () => {
  for (const simple of [false, true]) {
    const d = deskGetting(GETTING.failed, { simple }); d.api.voicePaint();
    assert.ok(shown(d), 'failed: the button stays, so Simple is never left without one');
    await d.api.voiceMicToggle('c1'); await d.api.voiceCallStart('c1'); await tick();
    const line = "Voice isn't ready: this computer couldn't reach the internet to download the speech engines. It tries again by itself.";
    assert.deepStrictEqual(d.toasts, [line, line]);
    assert.ok(d.fetches.every((u) => u === '/api/voice/status'), 'only plain status reads'); assert.deepStrictEqual(d.started, []);
  }
  const off = deskGetting(GETTING.off); await off.api.voiceMicToggle('c1'); await tick();
  assert.deepStrictEqual(off.toasts, ['Voice is off. Turn it on in Settings, Voice']);
});

test('desktop: the status is read every 3 s while installing, every 20 s while waiting or failed, never when unused, ready, off, unsupported or hidden; one timer at most', async () => {
  const want = { unused: null, installing: 3000, installingNoPct: 3000, waiting: 20000, failed: 20000, ready: null, off: null, unsupported: null };
  for (const [name, ms] of Object.entries(want)) {
    const d = deskGetting(GETTING[name]); d.api.voicePaint(); d.api.voicePaint();
    const live = liveTimers(d.timers);
    assert.deepStrictEqual(live.map((t) => t.ms), ms === null ? [] : [ms], `${name}: ${ms === null ? 'no polling' : `one timer at ${ms} ms`}`);
    assert.strictEqual(d.timers.length, ms === null ? 0 : 1, `${name}: a repaint adds no second timer`);
  }
  const hid = deskGetting(GETTING.installing); hid.doc.hidden = true; hid.api.voicePaint();
  assert.strictEqual(liveTimers(hid.timers).length, 0, 'a hidden page is not polled');
  // the pace follows the state with exactly one live timer: waiting (20 s) -> installing (3 s) -> ready (none)
  const d = deskGetting(GETTING.waiting); d.api.voicePaint();
  assert.deepStrictEqual(liveTimers(d.timers).map((t) => t.ms), [20000]);
  d.api.setStatus(GETTING.installing); d.api.voicePaint();
  assert.deepStrictEqual(liveTimers(d.timers).map((t) => t.ms), [3000], 'installing replaces the slow timer, it does not add one');
  const t = liveTimers(d.timers)[0]; t.live = false; t.fn(); await tick();   // the timer fires: one plain status read, then the next timer
  assert.deepStrictEqual(d.fetches, ['/api/voice/status']);
  assert.deepStrictEqual(liveTimers(d.timers).map((x) => x.ms), [3000]);
  d.api.setStatus(GETTING.ready); d.api.voicePaint();
  assert.strictEqual(liveTimers(d.timers).length, 0, 'ready: the polling stops');
  assert.match(app, /const VOICE_POLL_MS = 20000, VOICE_POLL_INSTALLING_MS = 3000;/);
});

test('desktop source: the words come from the shared helper (the page holds no copy of them outside the block); every press path goes through voiceNotReadyPress', () => {
  const outside = outsideBlock(app);
  assert.ok(!/Still getting voice ready/.test(outside) && !/'Getting voice ready'/.test(outside) && !/Getting voice ready, /.test(outside), 'the button words live only in the shared block');
  assert.match(fnSrc(app, 'voiceNotReadyPress'), /voiceStillReadyText\(voiceStatus\)/);
  assert.match(fnSrc(app, 'voiceMicLookApply'), /voiceGettingReadyLabel\(voiceStatus\)/);
  assert.match(fnSrc(app, 'voiceMicIdleLabel'), /voiceGettingReadyLabel\(voiceStatus\)/); assert.match(fnSrc(app, 'voiceMicIdleTitle'), /voiceGettingReadyLabel\(voiceStatus\)/);
  // the only places a call or a dictation starts: the mic's click (voiceMicToggle) and voiceCallStart: both stop at the not-ready guard, before anything starts
  assert.strictEqual((app.match(/voiceMicToggle\(/g) || []).length, 2, 'the click handler and the definition only: no shortcut starts dictation another way');
  for (const f of ['voiceMicToggle', 'voiceCallStart']) assert.match(fnSrc(app, f), /if \(!voiceReady\(\)\) \{ voiceNotReadyPress\(\); return; \}/);
  assert.ok(fnSrc(app, 'voiceMicToggle').indexOf('voiceNotReadyPress') < fnSrc(app, 'voiceMicToggle').indexOf('voiceOpenMic'), 'the guard comes before the microphone is asked for');
  assert.ok(fnSrc(app, 'voiceCallStart').indexOf('voiceNotReadyPress') < fnSrc(app, 'voiceCallStart').indexOf('voiceCreateVad'), 'the guard comes before the call is built');
  assert.match(app, /\.input-area \.mic-btn\.voice-getting|voice-getting/, 'the look class exists');
  const html = read('index.html');
  assert.match(html, /\.input-area \.mic-btn\.voice-getting\[data-pct\]::after \{ content: attr\(data-pct\);/);
  assert.match(html, /html\.mm-simple \.input-area \.mic-btn\.simple-call\.voice-getting/);
  assert.ok(!/(?<![\w-])(width|height|padding|margin|min-width|min-height)\s*:/.test(html.split('\n').filter((l) => /voice-getting/.test(l)).join('\n')), 'no size change: the getting-ready look touches no width, height, padding or margin');
});

// The phone page's real functions in a vm with a fake browser.
function phoneGetting(status, { simple = false } = {}) {
  const fetches = [], toasts = [], timers = [], doc = { hidden: false }, started = [];
  const mic = fakeBtn('mic-btn', []), call = fakeBtn('simple-call-btn', []);
  mic.attrs['aria-label'] = 'Talk hands-free'; mic.title = 'Talk to Maestro: hands-free call'; mic.hidden = true; call.attrs['aria-label'] = 'Talk to Maestro'; call.title = 'Talk to Maestro: hands-free call';
  let nextId = 1;
  const ctx = {
    console, JSON, Promise, started, doc, setImmediate,
    api: async (url, opts) => { fetches.push(opts && opts.method ? `${opts.method} ${url}` : url); return { ok: true, json: async () => ctx.voiceStatus }; },
    $: (id) => (id === 'mic-btn' ? mic : id === 'simple-call-btn' ? call : null), toast: (t) => toasts.push(t),
    document: { get hidden() { return doc.hidden; } },
    setTimeout: (fn, ms) => { const t = { id: nextId++, fn, ms, live: true }; timers.push(t); return t.id; },
    clearTimeout: (id) => { for (const t of timers) if (t.id === id) t.live = false; },
    voiceGettingReadyText, voiceStillReadyText, voiceGettingReadyLabel, keepKeyboard: null, voiceCall: null, voiceRec: { state: 'idle', guard: { pending: false } }, voiceTest: { guard: { pending: false } },
    voiceLocalProbe() {}, voiceCallHangUp() {}, voiceMicCancel() {}, voiceSpeakPaint() {}, paintVoiceSheet() {}, voiceAutoReadReset() { started.push('autoread'); }, voiceHintHide() { started.push('hintHide'); },
    voiceHintDone() { started.push('hintDone'); }, simpleOn: () => simple,
  };
  vm.createContext(ctx);
  vm.runInContext(`var voiceStatus = ${JSON.stringify(status)}; var voicePressEndedAt = 0;`, ctx);
  vm.runInContext([lineSrc(mob, /^const VOICE_READY_POLL_MS/m), lineSrc(mob, /^let voiceReadyPollTimer/m), lineSrc(mob, /^const voiceMicPtr = /m), fnSrc(mob, 'voiceOn'), fnSrc(mob, 'voiceUnused'), fnSrc(mob, 'voiceGettingKind'),
    fnSrc(mob, 'voiceMicShown'), fnSrc(mob, 'voiceGettingLook'), fnSrc(mob, 'voiceFailedText'), fnSrc(mob, 'voiceGettingPress'), fnSrc(mob, 'voiceMicHeldMs'), fnSrc(mob, 'voiceMicPointer'),
    fnSrc(mob, 'voiceMicTap'), fnSrc(mob, 'voiceCallStart'), fnSrc(mob, 'voiceReadyPollNeed'), fnSrc(mob, 'voiceReadyPollSync'), fnSrc(mob, 'voiceStatusRefresh'),
    // what the page's painters do to the two buttons: set the normal name, then the getting-ready look
    `function voiceMicPaint() { MICB.setAttribute('aria-label', 'Talk hands-free'); MICB.title = 'Talk to Maestro: hands-free call'; voiceGettingLook(MICB); CALLB.setAttribute('aria-label', 'Talk to Maestro'); CALLB.title = 'Talk to Maestro: hands-free call'; voiceGettingLook(CALLB); }`].join('\n'), Object.assign(ctx, { MICB: mic, CALLB: call }) && ctx);
  return { ctx, mic, call, fetches, toasts, timers, doc, started };
}
const phoneShown = (p) => p.mic.hidden === false;

test('phone: the mic and Simple\'s call button stay while voice gets ready or failed (dimmed, percentage, name and title); normal when ready or never used; hidden when off or unsupported', async () => {
  const want = { unused: [true, false], installing: [true, true, 'Getting voice ready, 42%', '42%'], installingNoPct: [true, true, 'Getting voice ready', undefined], waiting: [true, true, 'Getting voice ready', undefined],
    failed: [true, true, 'Getting voice ready', undefined], ready: [true, false], off: [false, false], unsupported: [false, false] };
  for (const [name, [isShown, getting, label, pct]] of Object.entries(want)) {
    const p = phoneGetting(GETTING[name]);
    await p.ctx.voiceStatusRefresh();
    assert.strictEqual(phoneShown(p), isShown, `${name}: visibility`);
    for (const b of [p.mic, p.call]) {
      assert.strictEqual(b.cls.has('voice-getting'), getting, `${name}: look`);
      if (getting) {
        assert.strictEqual(b.attrs['aria-disabled'], 'true', name); assert.strictEqual(b.attrs['aria-label'], label, name); assert.strictEqual(b.title, label, name); assert.strictEqual(b.attrs['data-pct'], pct, name);
        assert.ok(!('disabled' in b), `${name}: pressable`);
      } else { assert.strictEqual(b.attrs['aria-disabled'], undefined, name); assert.strictEqual(b.attrs['data-pct'], undefined, name); assert.strictEqual(b.attrs['aria-label'], b === p.mic ? 'Talk hands-free' : 'Talk to Maestro', `${name}: the normal name`); }
    }
  }
  // installing -> ready: the normal buttons are back
  const p = phoneGetting(GETTING.installing); await p.ctx.voiceStatusRefresh();
  vm.runInContext(`voiceStatus = ${JSON.stringify(GETTING.ready)};`, p.ctx); await p.ctx.voiceStatusRefresh();
  assert.ok(!p.mic.cls.has('voice-getting') && !p.call.cls.has('voice-getting')); assert.strictEqual(p.mic.attrs['aria-label'], 'Talk hands-free'); assert.strictEqual(p.call.attrs['aria-label'], 'Talk to Maestro');
});

test('phone: a press while voice gets ready (tap, press-and-hold, keyboard, Simple call button, call start, Call again) shows one message and starts nothing', async () => {
  for (const [name, text] of [['installing', 'Still getting voice ready (42%).'], ['installingNoPct', 'Still getting voice ready.'], ['waiting', 'Still getting voice ready.']]) {
    for (const way of ['tap', 'hold', 'keyboard', 'callStart']) {
      const p = phoneGetting(GETTING[name]); await p.ctx.voiceStatusRefresh(); p.fetches.length = 0;
      if (way === 'tap') { p.ctx.voiceMicPointer(false); p.ctx.voiceMicPointer(true); await p.ctx.voiceMicTap(); }
      else if (way === 'hold') { p.ctx.voiceMicPointer(false); await new Promise((r) => setTimeout(r, 5)); p.ctx.voiceMicPointer(true); await p.ctx.voiceMicTap(); }
      else if (way === 'keyboard') await p.ctx.voiceMicTap();
      else p.ctx.voiceCallStart();   // Simple's call button and "Call again" both end here
      await tick();
      const tag = `${name}/${way}`;
      assert.deepStrictEqual(p.toasts, [text], `${tag}: one short message`);
      assert.ok(p.fetches.length <= 1 && p.fetches.every((u) => u === '/api/voice/status'), `${tag}: no request but at most one plain status read: ${p.fetches}`);
      assert.deepStrictEqual(p.started, [], `${tag}: nothing started, the one-time hint is not used up`);
      assert.strictEqual(p.ctx.voiceCall, null);
    }
  }
  // Simple's call button: the tap handler of the page itself
  const p = phoneGetting(GETTING.installing, { simple: true }); await p.ctx.voiceStatusRefresh(); p.fetches.length = 0;
  vm.runInContext(`function simpleCallPaint() {} var simpleTap = null; function onComposerTap(b, act) { simpleTap = act; } var cb = {};\n${lineSrc(mob, /^ {2}onComposerTap\(cb, /m)}`, p.ctx);
  vm.runInContext('voiceCallStart = function () { started.push("callStart"); };', p.ctx);   // the handler must not even reach it
  p.ctx.simpleTap(); await tick();
  assert.deepStrictEqual(p.toasts, ['Still getting voice ready (42%).']); assert.deepStrictEqual(p.started, []); assert.ok(p.fetches.every((u) => u === '/api/voice/status'));
});

test('phone: a press after the setup failed shows the Voice sheet\'s plain reason; off / unsupported never reach the guard (the mic is hidden)', async () => {
  const p = phoneGetting(GETTING.failed); await p.ctx.voiceStatusRefresh(); p.fetches.length = 0;
  await p.ctx.voiceMicTap(); p.ctx.voiceCallStart(); await tick();
  const line = "Voice isn't ready: this computer couldn't reach the internet to download the speech engines. It tries again by itself.";
  assert.deepStrictEqual(p.toasts, [line, line]); assert.deepStrictEqual(p.started, []); assert.ok(p.fetches.every((u) => u === '/api/voice/status'));
  assert.ok(phoneShown(p), 'the button stays');
  for (const name of ['off', 'unsupported', 'ready', 'unused']) assert.strictEqual(phoneGetting(GETTING[name]).ctx.voiceGettingPress(), false, `${name}: not a getting-ready press`);
  assert.match(fnSrc(mob, 'paintVoiceSheet'), /noteText = voiceFailedText\(st\)/, 'the sheet and the press say it in the same words');
});

test('phone: the status is read every 3 s while installing, every 20 s while waiting or failed-and-wanted, never when unused, ready or off, nothing read while hidden; one timer at most', async () => {
  const want = { unused: null, installing: 3000, installingNoPct: 3000, waiting: 20000, failed: 20000, ready: null, off: null, unsupported: null };
  for (const [name, ms] of Object.entries(want)) {
    const p = phoneGetting(GETTING[name]); p.ctx.voiceReadyPollSync(); p.ctx.voiceReadyPollSync();
    assert.deepStrictEqual(liveTimers(p.timers).map((t) => t.ms), ms === null ? [] : [ms], name);
    assert.strictEqual(p.timers.length, ms === null ? 0 : 1, `${name}: no second timer`);
  }
  const hid = phoneGetting(GETTING.installing); hid.doc.hidden = true; hid.ctx.voiceReadyPollSync();
  assert.deepStrictEqual(liveTimers(hid.timers).map((t) => t.ms), [20000], 'a hidden page: the one timer only checks again every 20 s');
  const ht = liveTimers(hid.timers)[0]; ht.live = false; ht.fn(); await tick();
  assert.deepStrictEqual(hid.fetches, [], 'a hidden page is not read');
  const p = phoneGetting(GETTING.waiting); p.ctx.voiceReadyPollSync();
  assert.deepStrictEqual(liveTimers(p.timers).map((t) => t.ms), [20000]);
  vm.runInContext(`voiceStatus = ${JSON.stringify(GETTING.installing)};`, p.ctx); p.ctx.voiceReadyPollSync();
  assert.deepStrictEqual(liveTimers(p.timers).map((t) => t.ms), [3000], 'installing replaces the slow timer');
  const t = liveTimers(p.timers)[0]; t.live = false; t.fn(); await tick();
  assert.deepStrictEqual(p.fetches, ['/api/voice/status']); assert.deepStrictEqual(liveTimers(p.timers).map((x) => x.ms), [3000]);
  vm.runInContext(`voiceStatus = ${JSON.stringify(GETTING.ready)};`, p.ctx); p.ctx.voiceReadyPollSync();
  assert.strictEqual(liveTimers(p.timers).length, 0, 'ready: stops');
});

test('phone source: the words come from the shared helper; the CSS keeps the size and uses existing variables; the Simple call button follows the mic', () => {
  const outside = outsideBlock(mob);
  assert.ok(!/Still getting voice ready/.test(outside) && !/Getting voice ready, /.test(outside) && !/'Getting voice ready'/.test(outside), 'the button words live only in the shared block');
  assert.match(fnSrc(mob, 'voiceGettingPress'), /voiceStillReadyText\(voiceStatus\)/); assert.match(fnSrc(mob, 'voiceGettingLook'), /voiceGettingReadyLabel\(voiceStatus\)/);
  assert.match(fnSrc(mob, 'simpleCallPaint'), /voiceGettingLook\(cb\)/); assert.match(fnSrc(mob, 'voiceMicPaint'), /voiceGettingLook\(b\)/);
  assert.ok(fnSrc(mob, 'voiceMicTap').indexOf('voiceGettingPress()') < fnSrc(mob, 'voiceMicTap').indexOf('voiceHintDone'), 'a press while getting ready does not use up the hint');
  const html = read('mobile.html');
  assert.match(html, /#mic-btn\.voice-getting\[data-pct\]::after, #simple-call-btn\.voice-getting\[data-pct\]::after \{ content: attr\(data-pct\);/);
  assert.match(html, /html\.mm-simple #composer \.row:has\(#mic-btn\[hidden\]\) #simple-call-btn \{ display: none; \}/, 'the existing rule: the call button follows #mic-btn[hidden], and the mic is no longer hidden while getting ready');
  const css = html.split('\n').filter((l) => /voice-getting/.test(l)).join('\n');
  assert.ok(!/(?<![\w-])(width|height|padding|margin|min-width|min-height)\s*:/.test(css), 'no size change');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css.replace(/&#\d+;/g, '')), 'colours come from existing variables');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(read('index.html').split('\n').filter((l) => /voice-getting/.test(l)).join('\n')), 'desktop: colours come from existing variables');
});
