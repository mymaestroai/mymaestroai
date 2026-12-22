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
const { voiceGettingReadyText } = require('../lib/ui-voice');   // the real shared helper, for the page stand-ins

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
  const body = [fnSrc(app, 'voiceKind'), lineSrc(app, /^ {4}const voiceUnused = /m), fnSrc(app, 'voiceUse'), fnSrc(app, 'voiceNotReadyPress'), fnSrc(app, 'voiceRefreshStatus'), fnSrc(app, 'voiceSettingsLine'),
    fnSrc(app, 'voiceMbText'), fnSrc(app, 'voicePctText'), lineSrc(app, /^ {4}const voiceReady = /m), lineSrc(app, /^ {4}function voicePollWanted\(\)/m), lineSrc(app, /^ {4}function voiceOffText\(\)/m)].join('\n')
    + '\nreturn { voiceKind, voiceUnused, voiceUse, voiceNotReadyPress, voiceRefreshStatus, voiceSettingsLine, voiceReady, voicePollWanted, setStatus: (s) => { voiceStatus = s; }, getStatus: () => voiceStatus };';
  const answers = [], posts = [], failNext = { v: false };
  const stubs = {
    voiceGettingReadyText,   // the real shared helper (lib/ui-voice.js), the stand-in carries no copy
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
  assert.match(app, /querySelectorAll\('\.input-area \.mic-btn'\)\) b\.style\.display = voiceReady\(\) \|\| voiceUnused\(\)/);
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
  vm.runInContext([fnSrc(mob, 'voiceOn'), fnSrc(mob, 'voiceUnused'), fnSrc(mob, 'voiceFirstUse'), fnSrc(mob, 'voiceStatusRefresh')].join('\n'), ctx);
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
  assert.strictEqual(p.mic.hidden, true, 'as today while it installs: the mic is back when ready');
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
  assert.match(mob, /const need = !!\(st && st\.enabled && st\.platformSupported !== false && !st\.ready && st\.wanted !== false\)/);
});

test('phone source: the mic tap, the call start and Read aloud start the setup on a never-used install; the sheet says it in plain words', () => {
  assert.strictEqual((mob.match(/\/api\/voice\/first-use'/g) || []).length, 1);
  assert.ok(!/use=1/.test(mob), 'the old query is gone');
  assert.match(fnSrc(mob, 'voiceFirstUse'), /api\('\/api\/voice\/first-use', \{ method: 'POST'/);
  // Simple mode on the phone: #simple-call-btn starts a call through voiceCallStart, which is the same first-use path
  assert.match(mob, /onComposerTap\(cb, \(\) => \{ if \(typeof voiceCall !== 'undefined' && voiceCall\) voiceCallHangUp\(\); else \{ if \(typeof voiceHintDone === 'function'\) voiceHintDone\(\); voiceCallStart\(\); \}/, '#simple-call-btn only calls voiceCallStart on a tap');
  assert.match(fnSrc(mob, 'voiceMicTap'), /if \(voiceUnused\(\)\) \{ voiceFirstUse\(\); return; \}/);
  assert.match(fnSrc(mob, 'voiceCallStart'), /if \(voiceUnused\(\)\) voiceFirstUse\(\); else toast\('Voice is not ready on your Maestro yet'\)/);
  assert.ok(!/voiceFirstUse|voiceUnused/.test(fnSrc(mob, 'voiceSpeak')), 'voiceSpeak is shared with narration and the automatic read: never a use');
  assert.match(fnSrc(mob, 'voicePressFirstUse'), /if \(voiceOn\(\) \|\| !voiceUnused\(\)\) return false;/);
  assert.match(fnSrc(mob, 'voiceSpeakToggle'), /voiceUnlockAudio\(\);\n {2}if \(voicePressFirstUse\(\)\) return;\n {2}voiceSpeak/);
  assert.match(mob, /querySelector\('\.vs-sample'\)\.addEventListener\('click', \(\) => \{ voiceUnlockAudio\(\); if \(voicePressFirstUse\(\)\) return; voiceSpeak/);
  assert.match(mob, /if \(typeof voiceUnlockAudio === 'function'\) \{ try \{ voiceUnlockAudio\(\); \} catch \{[^}]*\} \}[^\n]*\n {2}if \(voicePressFirstUse\(\)\) return;\n {2}const r = holder\.rsn/);
  assert.match(fnSrc(mob, 'paintVoiceSheet'), /else if \(voiceUnused\(\)\) noteText = 'Voice gets ready the first time you use it\.';/);
  assert.match(mob, /b\.hidden = !\(voiceOn\(\) \|\| voiceUnused\(\)\)/);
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
