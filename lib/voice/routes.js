'use strict';

// lib/voice/routes.js: the /api/voice/* HTTP surface. server.js has already identified the caller and applied the access
// table (lib/access): status and web files are session routes, stt/tts are agent routes (the caller must be allowed that
// agent), enable/disable are admin-only. The handler checks admin again for enable/disable (defence in depth).
// Nothing here logs audio or text.

const fs = require('fs');
const manifest = require('./manifest');
const cloudMod = require('./cloud');
const recSettings = require('../recordings/settings');

const MAX_AUDIO_BYTES = 32 * 1024 * 1024;   // a 15-minute Tap to talk press is about 28.8 MB (16 kHz, 16-bit, mono)
const MAX_TTS_CHARS = 2000;
const WAV_TYPES = new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave']);

// The last time a call's route report was logged (by call id): at most one line per call per 2 s.
const routeLogAt = new Map();

let singleton = null;
/** The process-wide engine + client, created on first use (the settings read is lazy so tests never touch data/). */
function getVoice() {
  if (singleton) return singleton;
  const { createVoiceEngine } = require('./engine');
  const { createVoiceClient } = require('./client');
  const hubSettings = require('../settings');
  let client = null;
  // The working check after an install (never under the test variables): one short local text-to-speech request, "Ready.".
  // The engine names the voice to try. Its own time limit is shorter than the engine's: a voice that hangs is ended before the next one is tried.
  const check = testRun() ? undefined : async (voiceId) => {
    const st = engine.status();
    const r = await client.tts('Ready.', voiceId || (st.tts && st.tts.defaultVoice) || manifest.DEFAULT_VOICE, 1, { timeoutMs: 50000 });
    if (!r || !r.wav || !r.wav.length) throw new Error('no sound came back');
  };
  const engine = createVoiceEngine({ isEnabled: () => manifest.isVoiceOn(hubSettings.getSetting('voice')), log: (m) => console.log(m), check });
  client = createVoiceClient({ engine });
  // Under the test variables the real install boundary is closed: install() refuses and never reaches the real installer.
  // (Injected engines, deps.getVoice, are not touched.)
  const guarded = testRun() ? Object.assign({}, engine, {
    install: () => { const e = new Error('voice install refused under tests'); e.code = 'test_refused'; return Promise.reject(e); },
  }) : engine;
  singleton = { engine: guarded, client };
  return singleton;
}

let cloudSingleton = null;
/** The process-wide cloud engines (keys read from Settings at each call; nothing is created until the first use). */
function getCloud() {
  if (cloudSingleton) return cloudSingleton;
  const hubSettings = require('../settings');
  cloudSingleton = cloudMod.createCloudVoice({ getProviderKey: hubSettings.getProviderKey, getProviderUrl: hubSettings.getProviderUrl });
  return cloudSingleton;
}

// A recorded call that ends (hang-up, expiry, a reload) finishes its recording session: one hook per call registry.
const hooked = new WeakSet();
function registerFinishHook(calls) {
  if (!calls || typeof calls.onFinish !== 'function' || hooked.has(calls)) return;
  hooked.add(calls);
  calls.onFinish((info) => {
    if (!info || !info.recording || !info.recording.sessionId) return undefined;
    const store = require('../recordings').getStore();
    return store.finish(info.agent, info.recording.sessionId, { endedAt: info.endedAt });
  });
}

const defaultIsAdmin = (req) => !!req.hubService || !!(req.hubUser && req.hubUser.role === 'admin');
// The install's default for 'Read short extra parts aloud' on a call (pref detailsReadWords): 300 (All plain speech) while the behaviour change
// calls-read-plain-speech is on, else 40. The pages use it for anyone who has not picked their own value. deps.callDetailsDefault() for tests.
const CALL_DETAILS_CHANGE = 'calls-read-plain-speech';
function callDetailsDefault(deps) {
  try {
    const on = deps && typeof deps.callDetailsDefault === 'function' ? deps.callDetailsDefault() === 300 : require('../behaviour-changes').isOn(CALL_DETAILS_CHANGE);
    return on ? 300 : 40;
  } catch { return 40; }
}

/**
 * handle(pathname, req, res, deps) -> Promise (always answers).
 * deps: { jsonResponse, readBody, getSetting, updateSettings, getAgents, getVoice?, isAdmin?, adminName?, maxAudioBytes? }
 */
async function handle(pathname, req, res, deps) {
  const { jsonResponse, readBody, getSetting, updateSettings, getAgents } = deps;
  const { engine, client } = (deps.getVoice || getVoice)();
  const isAdmin = deps.isAdmin || defaultIsAdmin;
  const maxAudio = deps.maxAudioBytes || MAX_AUDIO_BYTES;
  const method = req.method;
  const settingsVoice = () => manifest.cleanVoiceSettings({}, getSetting('voice'));
  const voiceOn = () => manifest.isVoiceOn(getSetting('voice'));
  // The default voice in force: the saved hub default when it is installed, else the installer's.
  // A saved default whose model is missing is stood in for: an installed voice of the same accent first, else the installer's default.
  const effectiveDefault = (st) => {
    const saved = settingsVoice().defaultVoice;
    const ids = (st.voices || []).map(v => v.id);
    if (!saved || ids.includes(saved)) return saved && ids.includes(saved) ? saved : st.tts.defaultVoice;
    return manifest.standInVoice(saved, ids) || st.tts.defaultVoice;
  };
  const status = () => {
    const st = engine.status();
    const failed = !!st.error;
    // The error text can carry paths and URLs: only admins see it; everyone else gets failed: true.
    return { ...st, enabled: voiceOn(), wanted: voiceWanted({ stored: getSetting('voice'), engine }), error: isAdmin(req) ? st.error : (failed ? null : st.error), failed, failReason: st.failReason || null, nextRetryAt: voiceOn() ? retry.at : null, tts: { ...st.tts, defaultVoice: effectiveDefault(st), installDefaultVoice: st.tts.defaultVoice } };
  };
  // The body GET /api/voice/status and POST /api/voice/first-use both answer (the admin-only fields stay admin-only).
  const fullStatus = () => {
    let cl = {}; if (isAdmin(req)) { try { cl = cloud().keys(); } catch { cl = { openai: false, google: false, elevenlabs: false }; } }
    return { ...status(), adminName: isAdmin(req) ? null : (deps.adminName ? deps.adminName() : null), cloud: cl, callDetailsDefault: callDetailsDefault(deps) };
  };
  const usable = () => voiceOn() && engine.status().ready;
  const retryCtx = () => ({ engine, getSetting, now: deps.now || Date.now, log: (m) => console.log(m), setTimer: deps.setTimer, clearTimer: deps.clearTimer });
  // The speech engines are fetched only once voice has been USED (or switched on, or an earlier install is on disk). The first use
  // records it (enabled: true, so a restart in the middle of the download resumes) and starts the install. Nothing happens while
  // voice is off, on an unsupported computer, when the engines are ready or already installing, and never under the test variables
  // with the real engine. Never throws.
  const autoOk = !(deps.getVoice === undefined && testRun());
  const firstUse = () => {
    try {
      if (!autoOk || !voiceOn()) return false;
      const st0 = engine.status();
      if (!st0.platformSupported || (st0.ready && !st0.optionalRetry)) return false;
      const stored = getSetting('voice');
      if (!(stored && typeof stored === 'object' && stored.enabled === true)) updateSettings({ voice: manifest.cleanVoiceSettings({ enabled: true }, settingsVoice()) });
      if (!st0.installing) return ensureEngines({ ...retryCtx(), use: true });
      return false;
    } catch { return false; }
  };
  // ── Cloud engines (lib/voice/cloud): chosen per agent, always with the local engine as the fallback ──
  const cloud = () => deps.cloud || getCloud();
  const agentRecord = async (name) => { try { return (await getAgents()).find(x => x.name === name) || null; } catch { return null; } };
  /**
   * The engine for this agent and kind ('stt' | 'tts'): its chosen cloud engine, or 'local'. A cloud choice is ignored (served
   * locally) for an agent kept on this computer unless the owner confirmed it, even if the stored setting says otherwise
   * (for example an agent moved into medical/ after a cloud engine was chosen).
   */
  const engineFor = (rec, kind) => {
    const v = rec && rec.voice;
    const e = v && v[kind];
    if (!e || e === 'local' || !(kind === 'stt' ? cloudMod.STT_ENGINES : cloudMod.TTS_ENGINES).includes(e)) return 'local';
    if (cloudMod.keptOnBox(rec, getSetting) && !v.cloudConfirmedBy) return 'local';
    return e;
  };
  // The short, safe reason a cloud call failed (a code, never a message that could carry a key, text or audio).
  const failReason = (e) => String((e && e.reason) || 'failed').replace(/[^a-z0-9_]/gi, '').slice(0, 40) || 'failed';
  const sendJson = (code, data, headers = {}) => { const body = JSON.stringify(data); res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }); res.end(body); };
  const clientGen = () => (typeof client.generation === 'function' ? client.generation() : undefined);
  const drain = () => { try { req.resume(); } catch {} };
  // A caller that went away before the answer is sent: its queued voice work is dropped instead of run.
  let cancelled = false;
  const isCancelled = () => cancelled;
  try { res.on('close', () => { if (!res.writableEnded) cancelled = true; }); } catch {}
  // Maps a client rejection to the answer; returns true when it answered.
  const answerClientError = (e) => {
    if (!e) return false;
    if (e.code === 'voice_off') { jsonResponse(res, 409, { error: 'voice_off' }); return true; }
    if (e.code === 'voice_busy') { res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' }); res.end(JSON.stringify({ error: 'voice_busy' })); return true; }
    if (e.code === 'voice_cancelled') { try { res.end(); } catch {} return true; }
    return false;
  };

  try {
    if (pathname === '/api/voice/status' && method === 'GET') {
      // Which cloud engines have a key: booleans only, and only for admins (members get {}).
      // Reading the status has no side effect at all (any query is ignored): the engines are fetched by the start-up steps (server.js),
      // the back-off retry, /enable, /retry, and the first press of a voice control (POST /api/voice/first-use, or stt/tts/call).
      return jsonResponse(res, 200, fullStatus());
    }

    // A person pressed a voice control: record the first use and start the one-time engine fetch (any signed-in person). Never turns voice on.
    if (pathname === '/api/voice/first-use' && method === 'POST') {
      drain();
      if (!voiceOn()) return jsonResponse(res, 409, { error: 'voice_off' });
      if (!engine.status().platformSupported) return jsonResponse(res, 400, { error: 'platform_unsupported' });
      firstUse();
      return jsonResponse(res, 200, fullStatus());
    }

    if (pathname === '/api/voice/enable' && method === 'POST') {
      drain();
      if (!isAdmin(req)) return jsonResponse(res, 403, { error: 'admin_only' });
      if (!engine.status().platformSupported) return jsonResponse(res, 400, { error: 'platform_unsupported' });
      const cur = settingsVoice();
      client.resume();   // requests may run again (disable had stopped the client)
      updateSettings({ voice: manifest.cleanVoiceSettings({ enabled: true }, cur) });
      // Install in the background: the page polls /api/voice/status for step and progress.
      startInstall(retryCtx(), cur.sttModel || undefined);
      return jsonResponse(res, 200, { ok: true, status: status() });
    }

    // Try the setup again now (admin only), whatever the 10-minute gap and the back-off timer say.
    if (pathname === '/api/voice/retry' && method === 'POST') {
      drain();
      if (!isAdmin(req)) return jsonResponse(res, 403, { error: 'admin_only' });
      if (!voiceOn()) return jsonResponse(res, 409, { error: 'voice_off' });
      if (!engine.status().platformSupported) return jsonResponse(res, 400, { error: 'platform_unsupported' });
      clearRetryTimer();   // one pending timer at most: the next failure schedules the next one
      ensureEngines({ ...retryCtx(), force: true });
      return jsonResponse(res, 200, { ok: true, status: status() });
    }

    if (pathname === '/api/voice/disable' && method === 'POST') {
      drain();
      if (!isAdmin(req)) return jsonResponse(res, 403, { error: 'admin_only' });
      updateSettings({ voice: manifest.cleanVoiceSettings({ enabled: false }, settingsVoice()) });
      clearRetry();    // no more automatic tries while voice is off
      if (engine.cancelDownload) engine.cancelDownload();   // the download running now stops (reported as voice_off, not an error)
      client.stop();   // the models leave memory; the downloaded files stay
      return jsonResponse(res, 200, { ok: true, status: status() });
    }

    if (pathname === '/api/voice/stt' && method === 'POST') {
      const q = new URL(req.url, 'http://x').searchParams;
      const agent = String(q.get('agent') || req.headers['x-agent'] || '');
      if (!agent) { drain(); return jsonResponse(res, 400, { error: 'agent_required' }); }
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!WAV_TYPES.has(type)) { drain(); return jsonResponse(res, 415, { error: 'send audio/wav (16-bit PCM)' }); }
      if (!voiceOn()) { drain(); return jsonResponse(res, 409, { error: 'voice_off' }); }
      const rec = await agentRecord(agent);
      // 'local' unless the agent chose a cloud engine and may use it. An agent whose calls are recorded ALWAYS uses the local
      // engine (a kept voice never goes to a cloud engine, even a confirmed one), so the cloud branch below is never entered for it.
      // The guard follows the call too: a recorded call still in progress stays local even if the setting was switched off meanwhile.
      let recordedCall = null;
      try { recordedCall = (deps.voiceCall || require('./call')).recordingOf(agent); } catch {}
      const cloudEngine = (recSettings.recordingsOf(rec).keep || recordedCall) ? 'local' : engineFor(rec, 'stt');
      if (cloudEngine === 'local' && !usable()) { firstUse(); drain(); return jsonResponse(res, 409, { error: 'voice_off' }); }   // local speech needed and not installed: this is a use
      const admitted = clientGen();   // a Disable during the upload refuses this request, even if voice is enabled again
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > maxAudio) { drain(); return jsonResponse(res, 413, { error: `audio is larger than ${Math.round(maxAudio / 1048576)} MB` }); }
      const chunks = []; let size = 0; let tooBig = false;
      await new Promise((resolve, reject) => {
        req.on('data', (c) => { if (tooBig) return; size += c.length; if (size > maxAudio) { tooBig = true; chunks.length = 0; } else chunks.push(c); });
        req.on('end', resolve); req.on('error', reject); req.on('aborted', () => reject(new Error('upload aborted')));
      });
      if (tooBig) return jsonResponse(res, 413, { error: `audio is larger than ${Math.round(maxAudio / 1048576)} MB` });
      if (!size) return jsonResponse(res, 400, { error: 'empty audio' });
      if (!voiceOn() || (cloudEngine === 'local' && !usable())) return jsonResponse(res, 409, { error: 'voice_off' });   // disabled while the upload was coming in
      const audio = Buffer.concat(chunks);
      let fallback = '';
      if (cloudEngine !== 'local') {
        try {
          const c = await cloud().stt(agent, cloudEngine, audio, { isCancelled });
          console.log(`[voice] stt ${size} bytes in ${c.ms} ms (${c.engine})`);
          return sendJson(200, { text: typeof c.text === 'string' ? require('./client').stripNonSpeech(c.text) : c.text, ms: c.ms, engine: c.engine }, { 'X-Voice-Engine': c.engine });
        } catch (e) {
          fallback = failReason(e);
          if (usable()) console.log(`[voice] ${cloudEngine} stt failed (${fallback}): using the local engine`);
          else { firstUse(); console.log(`[voice] ${cloudEngine} stt failed (${fallback}): no local engine to fall back to`); return sendJson(503, { error: 'voice_unavailable' }, { 'X-Voice-Fallback': fallback }); }
        }
      }
      let r;
      try { r = await client.stt(audio, undefined, { isCancelled, gen: admitted }); }
      catch (e) {
        if (answerClientError(e)) return;
        if (e && e.badAudio) return jsonResponse(res, 400, { error: e.message });
        console.error('[voice] stt failed:', e.message);
        return jsonResponse(res, 500, { error: 'speech recognition failed' });
      }
      console.log(`[voice] stt ${size} bytes in ${r.ms} ms`);
      return sendJson(200, { text: r.text, ms: r.ms, engine: 'local' }, { 'X-Voice-Engine': 'local', ...(fallback ? { 'X-Voice-Fallback': fallback } : {}) });
    }

    if (pathname === '/api/voice/tts' && method === 'POST') {
      const admitted = clientGen();   // as for stt: a Disable while this request waits refuses it
      let b;
      try { b = JSON.parse((await readBody(req)) || '{}') || {}; } catch { return jsonResponse(res, 400, { error: 'invalid JSON' }); }
      const agent = String(b.agent || '');
      if (!agent) return jsonResponse(res, 400, { error: 'agent_required' });
      const rawText = typeof b.text === 'string' ? b.text : '';
      if (!rawText.trim()) return jsonResponse(res, 400, { error: 'text_required' });
      if (rawText.length > MAX_TTS_CHARS) return jsonResponse(res, 413, { error: `text is longer than ${MAX_TTS_CHARS} characters` });
      // Safety net: whatever the caller sent, no markdown or symbols reach any engine. The pages send text their cleaner (the
      // same function) already cleaned; it is cleaned again only when markup or symbols are left in it, so a clean sentence
      // such as "42. That is the answer." is never read as a list item and cut.
      const MARKUP = /[*_#|`~<>[\]{}\\/^=@&%+]|https?:|www\.|[\u2012-\u2015\u2190-\u2BFF\u2022\u00B7\u2212]|[\u{1F1E6}-\u{1F1FF}]|\p{Extended_Pictographic}|^\s*[-*+]\s/mu;
      const text = MARKUP.test(rawText) ? require('../ui-voice').voiceSpeechText(rawText) : rawText.replace(/\s+/g, ' ').trim();
      if (!text.trim()) return jsonResponse(res, 400, { error: 'nothing_to_say' });
      if (b.voice !== undefined && b.voice !== '' && !manifest.VOICE_IDS.includes(b.voice)) return jsonResponse(res, 400, { error: 'unknown_voice' });
      if (!voiceOn()) return jsonResponse(res, 409, { error: 'voice_off' });
      const rec = await agentRecord(agent);
      const cloudEngine = engineFor(rec, 'tts');
      const speed = Math.max(0.5, Math.min(2, Number(b.speed) || 1));
      let fallback = '';
      if (cloudEngine !== 'local') {
        try {
          const c = await cloud().tts(agent, cloudEngine, text, rec.voice.cloudVoice, speed, { isCancelled });
          console.log(`[voice] tts ${text.length} chars, ${c.engine}, ${c.ms} ms`);
          res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': c.wav.length, 'X-Voice-Ms': String(c.ms), 'X-Voice-Engine': c.engine, 'Cache-Control': 'no-store' });
          return res.end(c.wav);
        } catch (e) {
          fallback = failReason(e);
          if (usable()) console.log(`[voice] ${cloudEngine} tts failed (${fallback}): using the local engine`);
          else { firstUse(); console.log(`[voice] ${cloudEngine} tts failed (${fallback}): no local engine to fall back to`); return sendJson(503, { error: 'voice_unavailable' }, { 'X-Voice-Fallback': fallback }); }
        }
      }
      if (!usable()) { firstUse(); return jsonResponse(res, 409, { error: 'voice_off' }); }   // local voices needed and not installed: this is a use
      const st = engine.status();
      const installed = new Set(st.voices.map(v => v.id));
      const agentVoice = (rec && rec.voice && rec.voice.voice) || '';
      // The wish: the request's voice, else the agent's own. Installed: used. Known but not installed (its file is missing): a voice of the
      // same accent, then the default in force, then the built-in default, then any installed voice. Nothing is saved.
      const wish = b.voice || agentVoice;
      const ids = [...installed];
      const pick = wish && installed.has(wish) ? wish
        : [wish ? manifest.standInVoice(wish, ids) : '', effectiveDefault(st), manifest.DEFAULT_VOICE, ids[0]].find(v => v && installed.has(v));
      if (!pick) return jsonResponse(res, 409, { error: 'voice_off' });
      if (!usable()) return jsonResponse(res, 409, { error: 'voice_off' });   // disabled while the agent list was read
      let r;
      try { r = await client.tts(text, pick, speed, { isCancelled, gen: admitted }); }
      catch (e) {
        if (answerClientError(e)) return;
        console.error('[voice] tts failed:', e.message); return jsonResponse(res, 500, { error: 'speech synthesis failed' });
      }
      console.log(`[voice] tts ${text.length} chars, voice ${pick}, ${r.ms} ms`);
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': r.wav.length, 'X-Voice-Ms': String(r.ms), 'X-Voice': pick, 'X-Voice-Engine': 'local', ...(r.normalized === true ? { 'X-Voice-Normalized': '1' } : {}), ...(fallback ? { 'X-Voice-Fallback': fallback } : {}), 'Cache-Control': 'no-store' });
      return res.end(r.wav);
    }

    // Agents "on a call" (lib/voice/call): the page starts a call, sends a heartbeat every 15 s, and ends it. Only the person
    // who started it may heartbeat it; an admin may also end, decide and change the mode of any call. A request naming a call id that is not the current call's gets 409 stale_call. server.js has already checked that the caller may use the agent.
    if (pathname === '/api/voice/call' || pathname === '/api/voice/call/decide') {
      if (method !== 'POST') { drain(); return jsonResponse(res, 405, { error: 'method_not_allowed' }); }
      let b;
      try { b = JSON.parse((await readBody(req)) || '{}') || {}; } catch { return jsonResponse(res, 400, { error: 'invalid JSON' }); }
      const agent = String(b.agent || '');
      if (!agent) return jsonResponse(res, 400, { error: 'agent_required' });
      const calls = deps.voiceCall || require('./call');
      const userId = req.hubUser ? String(req.hubUser.id) : (req.hubService ? 'service' : 'owner');
      const person = (req.hubUser && (req.hubUser.name || req.hubUser.id)) || 'the owner';
      const refuse = (r) => jsonResponse(res, r.error === 'not_your_call' ? 403 : (['no_call', 'stale_call', 'cannot_skip'].includes(r.error) ? 409 : 400), { error: r.error });
      // The call this request is about (absent: whatever call is current, for older pages). A call of an older id is refused.
      const callId = b.callId === undefined || b.callId === null ? undefined : String(b.callId);
      // An admin may end, decide and change the mode of any call (not heartbeat or start it).
      const admin = { admin: isAdmin(req) };
      if (pathname === '/api/voice/call/decide') {
        const r = await calls.decide(agent, userId, String(b.id || ''), b.choice, callId, admin);
        if (r.error) return r.error === 'unknown_item' ? jsonResponse(res, 404, { error: r.error }) : refuse(r);
        return jsonResponse(res, 200, { ok: true, choice: r.choice, call: calls.statusOf(agent) });
      }
      const action = String(b.action || '');
      if (action === 'start') {
        // A call needs the local engines unless the agent uses cloud speech both ways: starting one with them missing is a use.
        if (!usable()) { const ar = await agentRecord(agent); if (engineFor(ar, 'stt') === 'local' || engineFor(ar, 'tts') === 'local') firstUse(); }
        if (b.mode !== undefined && !(calls.MODES || require('./call').MODES).includes(b.mode)) return jsonResponse(res, 400, { error: 'bad_mode' });
        // Call recordings (lib/recordings): only for an agent whose admin switched "Keep call recordings" on, and only with the local recognizer
        // (a person's voice never goes to a cloud engine for a kept call). With the setting off nothing below runs and the answer is unchanged.
        const startRec = await agentRecord(agent);
        const recSet = recSettings.recordingsOf(startRec);
        if (!recSet.keep) {
          const r = calls.start(agent, { userId, person, mode: b.mode });
          // readDetails: whether this caller's call turns are verified by the hub (lib/sdk-chat voiceStripFor: never for a
          // service caller), so the agent is told how to read the details on request and the call's notes may offer it.
          return r.error ? refuse(r) : jsonResponse(res, 200, { ok: true, call: r, readDetails: !req.hubService });
        }
        // A recording belongs to a person on the call: the hub's own service calls and API tokens never start (or feed) one.
        if (req.hubService || req.hubToken) return jsonResponse(res, 403, { error: 'recording_needs_person' });
        if (engineFor(startRec, 'stt') !== 'local') return jsonResponse(res, 409, { error: 'recording_needs_local_stt' });
        registerFinishHook(calls);
        const r = calls.start(agent, { userId, person, mode: b.mode });   // a reload finishes the earlier call's session first (call.js onFinish)
        if (r.error) return refuse(r);
        const dv = b.device && typeof b.device === 'object' && !Array.isArray(b.device) ? b.device : {};
        try {
          const store = require('../recordings').getStore();
          // The line spoken on this call: never, every call, or (default) a person's first recorded call. A lookup that fails announces.
          let line = recSet.consentLine;
          if (recSet.announce === 'never') line = '';
          else if (recSet.announce === 'first') { try { if (await store.heardConsent(agent, userId)) line = ''; } catch { /* unknown: announce */ } }
          const { sessionId } = await store.createSession(agent, {
            userId, callId: r.callId, keepReplies: recSet.keepReplies, consentLine: line,
            device: { userAgent: dv.userAgent, micLabel: dv.micLabel, sampleRate: Number.isInteger(dv.sampleRate) ? dv.sampleRate : null, processing: dv.processing },
          });
          // The call may have ended (or been replaced) while the session was being made: then the session is finished at once.
          if (!calls.setRecording(agent, r.callId, { sessionId, paused: false, keepReplies: recSet.keepReplies, mic: recSet.mic })) store.finish(agent, sessionId, {}).catch(() => {});
          return jsonResponse(res, 200, { ok: true, call: r, readDetails: true, recording: { sessionId, ...(line ? { consentLine: line } : {}), keepReplies: recSet.keepReplies, mic: recSet.mic } });
        } catch (e) {
          console.log(`[recordings] could not start a session for ${agent}: ${e && e.code ? e.code : 'failed'}`);
          // The allowed users hear of it at once, one notice per call (a later trouble report for this call sends nothing more).
          await require('../recordings/trouble').notifyTrouble({ agent, callId: r.callId, rec: startRec, now: Date.now(), push: deps.push, reason: 'start_failed' });
          return jsonResponse(res, 200, { ok: true, call: r, readDetails: true, recording: { error: 'recording_unavailable' } });
        }
      }
      if (action === 'heartbeat') {
        const r = calls.heartbeat(agent, userId, callId);
        if (r.error) return refuse(r);
        // A recorded call: the session's manifest gets the hub's own "alive at" time (at most once a minute; a hub restart then
        // knows how long the call was really alive). Never delays or fails the heartbeat.
        try {
          const rec = typeof calls.recordingOf === 'function' ? calls.recordingOf(agent) : null;
          if (rec && rec.sessionId) {
            const st = deps.store || require('../recordings').getStore();
            Promise.resolve(st.touch(agent, rec.sessionId)).catch(() => {});
          }
        } catch { /* the heartbeat still counts */ }
        return jsonResponse(res, 200, { ok: true, call: r });
      }
      // The page's report of which microphone the browser picked (names and flags only, never audio): one log line, at most one per call per 2 s.
      if (action === 'route') {
        const r = calls.heartbeat(agent, userId, callId);   // only the person on that call
        if (r.error) return refuse(r);
        const now = Date.now();
        const key = String(callId === undefined ? agent : callId);
        const last = routeLogAt.get(key);
        if (last !== undefined && now - last < 2000) return jsonResponse(res, 200, { ok: true, logged: false });
        routeLogAt.set(key, now);
        if (routeLogAt.size > 200) for (const [k, t] of routeLogAt) if (now - t > 600000) routeLogAt.delete(k);
        const rt = b.route && typeof b.route === 'object' && !Array.isArray(b.route) ? b.route : {};
        const clean = (v) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029"]/g, '').slice(0, 60);
        const yn = (v) => (v === true ? 'yes' : 'no');
        const renewed = Number.isInteger(rt.renewed) && rt.renewed >= 0 && rt.renewed <= 99 ? rt.renewed : 0;
        const inputs = Array.isArray(rt.inputs) ? rt.inputs.filter((x) => typeof x === 'string').slice(0, 8).map((x) => clean(x).replace(/\|/g, '/')) : [];
        console.log(`[voice] route ${clean(agent)}: mic "${clean(rt.label)}" bluetooth=${yn(rt.bluetooth)} listed=${yn(rt.bluetoothListed)} chosen=${yn(rt.chosen)} fellBack=${yn(rt.fellBack)} renewed=${renewed} android=${yn(rt.android)} inputs=${inputs.join('|')}`);
        return jsonResponse(res, 200, { ok: true, logged: true });
      }
      if (action === 'mode') { const r = calls.setMode(agent, userId, b.mode, callId, admin); return r.error ? refuse(r) : jsonResponse(res, 200, { ok: true, call: r }); }
      if (action === 'end') { const r = calls.end(agent, userId, callId, admin); return r.error ? refuse(r) : jsonResponse(res, 200, { ok: true, held: r.held }); }
      return jsonResponse(res, 400, { error: 'unknown_action' });
    }

    const web = pathname.match(/^\/api\/voice\/web\/([^/]+)$/);
    if (web && method === 'GET') {
      let name; try { name = decodeURIComponent(web[1]); } catch { name = ''; }
      if (!Object.prototype.hasOwnProperty.call(manifest.WEB_FILES, name)) return jsonResponse(res, 404, { error: 'not_found' });
      const file = require('path').join(engine.paths.web, name);
      let st; try { st = fs.statSync(file); } catch { return jsonResponse(res, 404, { error: 'not_found' }); }
      if (!st.isFile()) return jsonResponse(res, 404, { error: 'not_found' });
      res.writeHead(200, { 'Content-Type': manifest.WEB_FILES[name].type, 'Content-Length': st.size, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      const stream = fs.createReadStream(file);
      stream.on('error', () => { try { res.destroy(); } catch {} });
      return stream.pipe(res);
    }

    if (pathname.startsWith('/api/voice/')) {
      const known = ['/api/voice/status', '/api/voice/first-use', '/api/voice/enable', '/api/voice/disable', '/api/voice/retry', '/api/voice/stt', '/api/voice/tts', '/api/voice/call', '/api/voice/call/decide'];
      return jsonResponse(res, known.includes(pathname) ? 405 : 404, { error: known.includes(pathname) ? 'method_not_allowed' : 'not_found' });
    }
    return jsonResponse(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error('[voice] route error:', e.message);
    if (!res.headersSent) return jsonResponse(res, 500, { error: 'voice error' });
    try { res.end(); } catch {}
  }
}

/**
 * After a hub restart in the middle of the download the setting says enabled but nothing is installing: start the install
 * again. Never throws. deps: { getSetting, getVoice?, log? }
 */
function resumeIfNeeded({ getSetting, getVoice: gv, log, now, setTimer, clearTimer } = {}) {
  const say = typeof log === 'function' ? log : () => {};
  try {
    const v = manifest.cleanVoiceSettings({}, getSetting('voice'));
    if (!manifest.isVoiceOn(getSetting('voice'))) return false;
    if (retry.timer !== null) return false;   // the back-off timer decides when the next try is (as for status polling)
    const { engine } = (gv || getVoice)();
    if (!voiceWanted({ stored: getSetting('voice'), engine })) return false;   // never used and nothing installed before: nothing to resume
    const st = engine.status();
    if ((st.ready && !st.optionalRetry) || st.installing || st.platformSupported === false) return false;
    say('[voice] resuming the interrupted voice setup');
    startInstall({ engine, getSetting, now, log: say, setTimer, clearTimer }, v.sttModel || undefined);
    return true;
  } catch (e) { try { say(`[voice] resume failed: ${e && e.message}`); } catch {} return false; }
}

const testRun = () => !!(process.env.NODE_TEST_CONTEXT || process.env.MM_TEST_NO_REAL_CLAUDE === '1' || process.env.MM_VOICE_NO_AUTO_INSTALL === '1');
const ENSURE_GAP_MS = 10 * 60 * 1000;
let lastEnsureAt = null;

// ── Automatic retry with back-off ──
// An install started by ensureEngines, resumeIfNeeded or the enable route that fails (or whose working check fails) is tried again
// after 2 min, 10 min, 30 min, then every 2 h. One pending timer at most; cleared when voice is turned off or an install succeeds;
// never when voice is off; never under the test variables (unless a test passes its own setTimer).
const BACKOFF_MS = [2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000, 2 * 60 * 60 * 1000];
const CHANGED_RETRY_MS = 24 * 60 * 60 * 1000;
const retry = { timer: null, clear: null, at: null, n: 0 };
function clearRetryTimer() {
  if (retry.timer !== null) { try { (retry.clear || clearTimeout)(retry.timer); } catch {} }
  retry.timer = null; retry.clear = null; retry.at = null;
}
/** Forgets the schedule: no pending timer, the next failure starts again at 2 minutes. */
function clearRetry() { clearRetryTimer(); retry.n = 0; }
/** ctx: { engine, getSetting, now?, log?, setTimer?, clearTimer? }. Returns true when a timer was set. */
function scheduleRetry(ctx) {
  try {
    if (!manifest.isVoiceOn(ctx.getSetting('voice'))) { clearRetry(); return false; }
    if (!ctx.setTimer && testRun()) return false;
    if (retry.timer !== null) return false;   // one pending timer at most
    // A file that changed at its publisher, or arrived and could not be loaded, is not a temporary fault: tried once a day, and the back-off counter stays where it is.
    let reason = ''; try { const s = ctx.engine.status(); reason = (s && s.failReason) || ''; } catch {}
    const daily = reason === 'changed' || reason === 'unusable';
    const delay = daily ? CHANGED_RETRY_MS : BACKOFF_MS[Math.min(retry.n, BACKOFF_MS.length - 1)];
    if (!daily) retry.n++;
    const setT = ctx.setTimer || setTimeout;
    const t0 = typeof ctx.now === 'function' ? ctx.now() : Date.now();
    const timer = setT(() => {
      retry.timer = null; retry.clear = null; retry.at = null;
      ensureEngines({ ...ctx, force: true });
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    retry.timer = timer === undefined ? 0 : timer; retry.clear = ctx.clearTimer || null; retry.at = t0 + delay;
    if (typeof ctx.log === 'function') ctx.log(reason === 'unusable' ? `[voice] a voice file could not be loaded: will try it again in ${Math.round(delay / 3600000)} hours` : reason === 'changed' ? `[voice] a speech file changed at its publisher: will check again in ${Math.round(delay / 3600000)} hours` : `[voice] will try the speech engines again in ${Math.round(delay / 60000)} minutes`);
    return true;
  } catch { return false; }
}
/** Starts engine.install in the background and arranges the retry: success clears the schedule, a failure sets the next timer. Never throws. */
function startInstall(ctx, sttModel) {
  const say = typeof ctx.log === 'function' ? ctx.log : () => {};
  const done = () => {
    let s = null; try { s = ctx.engine.status(); } catch {}
    if (s && s.ready && !s.optionalRetry) clearRetry();
    else if (s && (s.error || (s.ready && s.optionalRetry))) scheduleRetry(ctx);   // no error but something open: a voice that arrived and has had no turn for its check yet
  };
  try {
    Promise.resolve(ctx.engine.install({ sttModel })).then(done, (e) => { say(`[voice] engine install failed: ${e && e.message}`); done(); });
  } catch (e) { say(`[voice] engine install failed: ${e && e.message}`); }
}
/**
 * Is voice wanted on this install: the stored setting says enabled (a person used voice or switched it on), or the engine shows an
 * earlier install on disk (any installed part or version record, even an old one the app must refresh). A stored enabled: false is
 * always no. An engine without hasAnyInstall (an injected test engine) shows nothing. Never throws.
 */
function voiceWanted({ stored, engine } = {}) {
  try {
    if (stored && typeof stored === 'object') {
      if (stored.enabled === false) return false;
      if (stored.enabled === true) return true;
    }
    return !!(engine && typeof engine.hasAnyInstall === 'function' && engine.hasAnyInstall());
  } catch { return false; }
}
/**
 * Voice is on by default but the speech engines are fetched only once voice is wanted (voiceWanted) or this is a use (use: true, the
 * first press of a voice control): fetch them in the background when they are missing. Only when voice is not turned
 * off, the platform is supported, nothing is ready or installing, and the last attempt was over 10 minutes ago. Never throws.
 * deps: { engine, getSetting, now?, log? }. Returns true when it started an install.
 */
function ensureEngines({ engine, getSetting, now, log, force, use, setTimer, clearTimer } = {}) {
  const say = typeof log === 'function' ? log : () => {};
  try {
    const stored = getSetting('voice');
    if (!manifest.isVoiceOn(stored)) { clearRetry(); return false; }
    if (!force && !use && !voiceWanted({ stored, engine })) return false;   // never used, never switched on, nothing on disk: nothing is fetched
    const st = engine.status();
    if (st.ready && !st.optionalRetry) { clearRetry(); return false; }
    if (!st.platformSupported || st.installing) return false;
    const t = typeof now === 'function' ? now() : Date.now();
    if (!force) {
      if (retry.timer !== null) return false;   // the back-off timer decides when the next try is
      if (lastEnsureAt !== null && t - lastEnsureAt <= ENSURE_GAP_MS) return false;
    }
    lastEnsureAt = t;
    say('[voice] getting the speech engines (voice is on, not installed yet)');
    const sttModel = (stored && typeof stored === 'object' && stored.sttModel) || undefined;
    startInstall({ engine, getSetting, now, log: say, setTimer, clearTimer }, sttModel);
    return true;
  } catch (e) { try { say(`[voice] engine install failed: ${e && e.message}`); } catch {} return false; }
}
function resetEnsureForTests() { lastEnsureAt = null; clearRetry(); }

module.exports = { handle, voiceWanted, callDetailsDefault, CALL_DETAILS_CHANGE, getVoice, resumeIfNeeded, ensureEngines, resetEnsureForTests, scheduleRetry, BACKOFF_MS, CHANGED_RETRY_MS, MAX_AUDIO_BYTES, MAX_TTS_CHARS };
