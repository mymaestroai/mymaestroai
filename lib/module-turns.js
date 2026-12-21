'use strict';
// What a module's server may ask of the hub beyond its tools (manifest opt-ins `agentTurns` and `voice`):
//
//   hub/agent_turn         one restricted agent turn (the module's own tools only), streamed back as notifications
//   hub/agent_turn_cancel  stop one of the module's running turns
//   hub/voice              the hub's local speech engine: transcribe 16 kHz PCM, or speak text
//
// This file is the pure part: parameter checks, limits and the request handlers. The model turn itself (runTurn) and the
// speech engine (getVoice) are injected, so tests need neither. Nothing here logs audio, text, images or tool arguments.

const { isVoiceOn } = require('./voice/manifest');

const MAX_SYSTEM = 16384, MAX_MESSAGE = 8192, MAX_HISTORY = 20, MAX_HISTORY_TEXT = 4096, MAX_IMAGES = 4, MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
const MAX_TOOLS = 16, TURN_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_TIMEOUT_SEC = 120, MIN_TIMEOUT_SEC = 10, MAX_TIMEOUT_SEC = 280;
const DEFAULT_CONCURRENT = 2, CAP_CONCURRENT = 4, DEFAULT_PER_MINUTE = 30, CAP_PER_MINUTE = 60;
const VOICE_SAMPLE_RATE = 16000, VOICE_MAX_SECONDS = 60, VOICE_MAX_BYTES = VOICE_SAMPLE_RATE * 2 * VOICE_MAX_SECONDS, VOICE_MAX_TEXT = 2000, VOICE_MAX_RUNNING = 2;
const NEVER_VOICES = new Set(['lessac']);   // training data under a research licence: never offered
const FALLBACK_VOICE = 'af_heart';
const PARAMS = ['agent', 'system', 'message', 'history', 'images', 'tools', 'turn', 'timeoutSec', 'model', 'maxCostUsd'];
const MAX_MODEL_CHARS = 200, MIN_COST_USD = 0.01, MAX_COST_USD = 5;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// refusals runTurn may give for a module's own model choice, passed on to the module as they are
const TURN_ERROR_CODES = new Set(['model_not_allowed', 'local_only', 'no_local_vision', 'model_unavailable', 'model_barred', 'spend_cap']);
const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const bad = (message) => Object.assign(new Error(message), { code: -32602 });

/** The limits a manifest's agentTurns asks for, with defaults and caps: { tools, maxConcurrent, perMinute, models? }. */
function limitsOf(agentTurns) {
  const at = isPlain(agentTurns) ? agentTurns : {};
  const num = (v, dflt, cap) => (Number.isInteger(v) && v >= 1) ? Math.min(v, cap) : dflt;
  return {
    tools: Array.isArray(at.tools) ? [...new Set(at.tools.map(String))].slice(0, MAX_TOOLS) : [],
    maxConcurrent: num(at.maxConcurrent, DEFAULT_CONCURRENT, CAP_CONCURRENT),
    perMinute: num(at.perMinute, DEFAULT_PER_MINUTE, CAP_PER_MINUTE),
    ...(at.models === true ? { models: true } : {}),   // the module may name the model of a turn (only kept when on)
  };
}

/** Bytes of a base64 string (must be well formed), or -1. */
function b64Bytes(s) {
  if (typeof s !== 'string' || !s || s.length % 4 !== 0 || !B64_RE.test(s)) return -1;
  return s.length / 4 * 3 - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);
}

/** The picture's own bytes say what it is: a declared type that does not match is refused. */
function magicOk(mime, buf) {
  if (mime === 'image/png') return buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a;
  if (mime === 'image/jpeg') return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  return false;
}

/**
 * validateTurnParams(params, allowedTools) -> { agent, system, message, history, images, tools, turn, timeoutSec }.
 * Throws an Error with code -32602 and a plain message for the first thing wrong. `images` come back as { mime, data, bytes }.
 */
function validateTurnParams(params, allowedTools = []) {
  if (!isPlain(params)) throw bad('hub/agent_turn needs an object of parameters.');
  for (const k of Object.keys(params)) if (!PARAMS.includes(k)) throw bad(`Unknown parameter "${k.slice(0, 40)}".`);
  const { agent, system, message, history, images, tools, turn, timeoutSec, model, maxCostUsd } = params;
  if (typeof agent !== 'string' || !agent || agent.length > 64) throw bad('agent must be an agent name.');
  if (typeof system !== 'string' || system.length < 1 || system.length > MAX_SYSTEM) throw bad(`system must be text of 1 to ${MAX_SYSTEM} characters.`);
  if (typeof message !== 'string' || message.length < 1 || message.length > MAX_MESSAGE) throw bad(`message must be text of 1 to ${MAX_MESSAGE} characters.`);
  if (typeof turn !== 'string' || !TURN_RE.test(turn)) throw bad('turn must be 1 to 64 letters, digits, dashes or underscores.');
  let hist = [];
  if (history !== undefined) {
    if (!Array.isArray(history) || history.length > MAX_HISTORY) throw bad(`history must be a list of at most ${MAX_HISTORY} entries.`);
    hist = history.map((h) => {
      if (!isPlain(h) || Object.keys(h).some(k => k !== 'role' && k !== 'text')) throw bad('Each history entry is { role, text }.');
      if (h.role !== 'user' && h.role !== 'assistant') throw bad('A history role is "user" or "assistant".');
      if (typeof h.text !== 'string' || h.text.length < 1 || h.text.length > MAX_HISTORY_TEXT) throw bad(`A history text is 1 to ${MAX_HISTORY_TEXT} characters.`);
      return { role: h.role, text: h.text };
    });
  }
  let imgs = [];
  if (images !== undefined) {
    if (!Array.isArray(images) || images.length > MAX_IMAGES) throw bad(`images must be a list of at most ${MAX_IMAGES}.`);
    imgs = images.map((im) => {
      if (!isPlain(im) || Object.keys(im).some(k => k !== 'mime' && k !== 'data')) throw bad('Each image is { mime, data }.');
      if (im.mime !== 'image/jpeg' && im.mime !== 'image/png') throw bad('An image is image/jpeg or image/png.');
      const bytes = b64Bytes(im.data);
      if (bytes < 1) throw bad('An image needs base64 data.');
      if (bytes > MAX_IMAGE_BYTES) throw bad('An image is at most 1.5 MB.');
      if (!magicOk(im.mime, Buffer.from(im.data, 'base64'))) throw bad('An image does not match its type.');
      return { mime: im.mime, data: im.data, bytes };
    });
  }
  let toolList = [];
  if (tools !== undefined) {
    if (!Array.isArray(tools) || tools.length > MAX_TOOLS || tools.some(t => typeof t !== 'string')) throw bad(`tools must be a list of at most ${MAX_TOOLS} tool names.`);
    const allow = new Set(allowedTools);
    for (const t of tools) if (!allow.has(t)) throw bad(`Tool "${t.slice(0, 60)}" is not one this module may offer to an agent turn.`);
    toolList = [...new Set(tools)];
  }
  let secs = DEFAULT_TIMEOUT_SEC;
  if (timeoutSec !== undefined) {
    if (!Number.isInteger(timeoutSec) || timeoutSec < MIN_TIMEOUT_SEC || timeoutSec > MAX_TIMEOUT_SEC) throw bad(`timeoutSec is ${MIN_TIMEOUT_SEC} to ${MAX_TIMEOUT_SEC}.`);
    secs = timeoutSec;
  }
  if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > MAX_MODEL_CHARS)) throw bad(`model must be a model id of 1 to ${MAX_MODEL_CHARS} characters, or "auto:hands".`);
  if (maxCostUsd !== undefined && (typeof maxCostUsd !== 'number' || !Number.isFinite(maxCostUsd) || maxCostUsd < MIN_COST_USD || maxCostUsd > MAX_COST_USD)) throw bad(`maxCostUsd is ${MIN_COST_USD} to ${MAX_COST_USD}.`);
  return { agent, system, message, history: hist, images: imgs, tools: toolList, turn, timeoutSec: secs,
    ...(model !== undefined ? { model: model.trim() } : {}), ...(maxCostUsd !== undefined ? { maxCostUsd } : {}) };
}

/**
 * What one model call cost, in USD, from the usage it reported { inputTokens (the whole prompt), outputTokens, cacheRead, cacheWrite,
 * costUsd (as reported), priceFactor }. A subscription, local or linked model costs 0 here. A reported cost is taken as it is; else
 * tokens x the ledger's price (cache rates as the ledger books them), and a paid model with no known price is priced at the dearest
 * rate in the table, so a cap is never reached late.
 */
function callCostUsd(model, u) {
  const L = require('./ledger');
  const kind = require('./billing').billingOf(model).kind;
  const x = u && typeof u === 'object' ? u : {};
  // a reported charge counts first (a key-funded call of a subscription model id really cost money); the exemption applies only when none is reported
  if (x.costUsd !== null && x.costUsd !== undefined && Number.isFinite(Number(x.costUsd)) && Number(x.costUsd) >= 0 && (Number(x.costUsd) > 0 || (kind !== 'subscription' && kind !== 'local' && kind !== 'linked'))) return Number(x.costUsd);
  if (kind === 'subscription' || kind === 'local' || kind === 'linked') return 0;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const read = n(x.cacheRead), write = n(x.cacheWrite);
  const uncached = Math.max(0, n(x.inputTokens) - read - write);
  let cost = L.estimateCost(model, uncached, n(x.outputTokens), { cacheRead: read, cacheWrite: write });
  if (cost == null) cost = (n(x.inputTokens) * L.WORST_PRICE[0] + n(x.outputTokens) * L.WORST_PRICE[1]) / 1e6;
  else if (Number.isFinite(Number(x.priceFactor)) && Number(x.priceFactor) > 0) cost *= Number(x.priceFactor);
  return cost;
}

const IMAGE_TOKENS = 3000, MIN_OUTPUT_TOKENS = 256, MAX_IMAGE_SIDE = 1600;

// null when every one of `n` pictures has a known size within MAX_IMAGE_SIDE on both sides; else a plain reason.
function imageSizeProblem(sizes, n) {
  if (!Array.isArray(sizes) || sizes.length !== n) return 'a picture in the request has no known size, so its cost cannot be bounded';
  for (const s of sizes) {
    const w = s && Number(s.width), h = s && Number(s.height);
    if (!(w > 0) || !(h > 0)) return 'the size of a picture in the request could not be read from its header, so its cost cannot be bounded';
    if (w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE) return `a picture in the request is ${w}x${h} pixels, over the ${MAX_IMAGE_SIDE}-pixel limit the spend cap can price`;
  }
  return null;
}

/**
 * The worst a model call about to be sent can cost, and the output allowance that fits a budget. { chars, images, maxTokens } describe
 * the request: `bytes` is the UTF-8 byte length of the whole request body that is sent (messages with their tool results, the tool/function
 * schemas, the system text; each image counted apart in `images`). A token is at least one byte of that text, so bytes + IMAGE_TOKENS per image is an UPPER
 * bound of the input tokens, whatever the language (a character-count estimate is not: CJK text is about one token per character). When only `chars` is
 * given (UTF-16 units) each is taken as 3 bytes, the most one unit can take. The price is the ledger's (a paid model with no known price: the dearest rate in the table). A subscription, local or
 * linked model has no ceiling here (free: unlimited true).
 * -> { free, inputTokens, estimateUsd, maxTokens } where maxTokens is the largest output allowance within `remainingUsd` (never above
 *    the asked one), or 0 when even MIN_OUTPUT_TOKENS (or the input alone) does not fit.
 */
function callCeiling(model, { bytes, chars = 0, images = 0, maxTokens = 0, imageSizes } = {}, remainingUsd = Infinity) {
  const kind = require('./billing').billingOf(model).kind;
  const asked = Math.max(0, Math.floor(Number(maxTokens) || 0));
  if (kind === 'subscription' || kind === 'local' || kind === 'linked') return { free: true, inputTokens: 0, estimateUsd: 0, maxTokens: asked };
  // 3000 tokens an image holds only for a picture of at most MAX_IMAGE_SIDE on each side (read from its header): a larger one, or one whose size
  // cannot be read, could cost more, so the call is not sent (fail closed).
  const nImages = Math.max(0, Math.floor(Number(images) || 0));
  if (nImages > 0) {
    const bad = imageSizeProblem(imageSizes, nImages);
    if (bad) return { free: false, inputTokens: 0, estimateUsd: 0, maxTokens: 0, reason: bad };
  }
  const L = require('./ledger');
  const p = L.priceFor(model) || L.WORST_PRICE;
  const b = bytes !== undefined ? Number(bytes) : Number(chars) * 3;
  const inputTokens = Math.ceil(Number.isFinite(b) && b > 0 ? b : 0) + IMAGE_TOKENS * Math.max(0, Math.floor(Number(images) || 0));
  const inUsd = inputTokens * p[0] / 1e6;
  const estimateUsd = inUsd + asked * p[1] / 1e6;
  let out = asked;
  if (inUsd + asked * p[1] / 1e6 > remainingUsd) {
    out = p[1] > 0 ? Math.floor((remainingUsd - inUsd) * 1e6 / p[1]) : asked;
    if (!(out >= Math.min(MIN_OUTPUT_TOKENS, asked))) out = 0;
    out = Math.min(out, asked);
  }
  return { free: false, inputTokens, estimateUsd, maxTokens: out };
}

/**
 * createAgentTurns({ runTurn, notify, now }) -> { handle, cancel, running, dropModule }
 *   runTurn({ moduleId, agent, system, message, history, images, tools, signal, onDelta }) -> { text, model }   (rejects with e.code or e.message 'unsupported_route' ...)
 *   notify(moduleId, method, params)   a JSON-RPC notification to that module's server
 * handle(moduleId, params, { agentTurns, granted, toolSpecs }) -> { text, model }, or throws an Error whose .code is the JSON-RPC code.
 *   granted(agent) -> boolean; toolSpecs(names, agent, turn) -> the module's tool specs for the turn (read from the live server; each runs as that agent).
 */
function createAgentTurns({ runTurn, notify = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const running = new Map();   // moduleId -> Map(turn id -> { controller, why })
  const starts = new Map();    // moduleId -> start times (ms), last minute
  const fail = (message) => Object.assign(new Error(message), { code: -32000 });

  async function handle(moduleId, params, { agentTurns, granted, toolSpecs } = {}) {
    const lim = limitsOf(agentTurns);
    const p = validateTurnParams(params, lim.tools);
    if (p.model !== undefined && lim.models !== true) throw fail('model_not_allowed');
    if (typeof granted !== 'function' || !granted(p.agent)) throw fail('not_granted');
    const mine = running.get(moduleId) || new Map();
    if (mine.has(p.turn)) throw bad(`Turn "${p.turn}" is already running.`);
    if (mine.size >= lim.maxConcurrent) throw fail('busy');
    const t = now();
    const recent = (starts.get(moduleId) || []).filter(x => t - x < 60000);
    if (recent.length >= lim.perMinute) { starts.set(moduleId, recent); throw fail('rate_limited'); }
    recent.push(t); starts.set(moduleId, recent);
    const entry = { controller: new AbortController(), why: '' };
    mine.set(p.turn, entry);
    running.set(moduleId, mine);
    const timer = setTimer(() => { entry.why = entry.why || 'timeout'; entry.controller.abort(); }, p.timeoutSec * 1000);
    if (timer && timer.unref) timer.unref();
    try {
      const specs = typeof toolSpecs === 'function' ? await toolSpecs(p.tools, p.agent, p.turn) : [];
      if (entry.controller.signal.aborted) throw fail(entry.why || 'cancelled');
      let out;
      try {
        out = await runTurn({
          moduleId, agent: p.agent, system: p.system, message: p.message, history: p.history, images: p.images, tools: specs,
          ...(p.model !== undefined ? { model: p.model } : {}), ...(p.maxCostUsd !== undefined ? { maxCostUsd: p.maxCostUsd } : {}),
          signal: entry.controller.signal,
          onDelta: (text) => { if (text && !entry.controller.signal.aborted) { try { notify(moduleId, 'notifications/hub/agent_turn_delta', { turn: p.turn, text: String(text) }); } catch { /* the module is gone */ } } },
        });
      } catch (e) {
        if (entry.controller.signal.aborted) throw fail(entry.why || 'cancelled');
        const code = String((e && (e.code || e.message)) || '');
        if (/unsupported_route/.test(code)) throw fail('unsupported_route');
        if (TURN_ERROR_CODES.has(code)) throw Object.assign(fail(code), e && typeof e.reason === 'string' && e.reason ? { data: { reason: e.reason.slice(0, 300) } } : {});
        if (/busy|rate_limited|not_granted|timeout|cancelled/.test(code) && code.length < 20) throw fail(code);
        throw fail('The turn failed.');
      }
      if (entry.controller.signal.aborted) throw fail(entry.why || 'cancelled');
      const reply = { text: String((out && out.text) || ''), model: String((out && out.model) || '') };
      // usage: what the turn used (a subscription or local model books 0); always given when the module chose the model or a cap
      const u = out && out.usage && typeof out.usage === 'object' ? out.usage : null;
      if (u || p.model !== undefined || p.maxCostUsd !== undefined) {
        const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
        reply.usage = { inputTokens: Math.round(n(u && u.inputTokens)), outputTokens: Math.round(n(u && u.outputTokens)), costUsd: n(u && u.costUsd) };
      }
      return reply;
    } finally {
      clearTimer(timer);
      mine.delete(p.turn);
      if (!mine.size) running.delete(moduleId);
    }
  }

  /** Stop one running turn of this module: { cancelled } (false when there is no such turn). */
  function cancel(moduleId, params) {
    if (!isPlain(params) || Object.keys(params).some(k => k !== 'turn') || typeof params.turn !== 'string' || !TURN_RE.test(params.turn)) throw bad('hub/agent_turn_cancel needs turn.');
    const entry = (running.get(moduleId) || new Map()).get(params.turn);
    if (!entry) return { cancelled: false };
    entry.why = entry.why || 'cancelled';
    entry.controller.abort();
    return { cancelled: true };
  }

  /** The module's process is gone (stopped, switched off, locked): its turns end. */
  function dropModule(moduleId) {
    for (const entry of (running.get(moduleId) || new Map()).values()) { entry.why = entry.why || 'cancelled'; entry.controller.abort(); }
  }

  return { handle, cancel, dropModule, runningCount: (moduleId) => (running.get(moduleId) || new Map()).size };
}

// ── hub/voice ──

function pcmToFloat32(pcm) {
  const n = Math.floor(pcm.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = pcm.readInt16LE(i * 2) / 32768;
  return out;
}

/** WAV (16-bit PCM, mono or stereo) -> { pcm: Buffer (mono 16-bit little-endian), rate }. Throws on anything else. */
function wavToPcm(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    if (start + size > buf.length) size = buf.length - start;
    if (id === 'fmt ' && size >= 16) fmt = { format: buf.readUInt16LE(start), channels: buf.readUInt16LE(start + 2), rate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14) };
    else if (id === 'data') { data = buf.subarray(start, start + size); break; }
    off = start + size + (size % 2);
  }
  if (!fmt || !data || fmt.format !== 1 || fmt.bits !== 16 || fmt.channels < 1 || fmt.channels > 2) throw new Error('unsupported WAV');
  if (fmt.channels === 1) return { pcm: Buffer.from(data.subarray(0, data.length & ~1)), rate: fmt.rate };
  const frames = Math.floor(data.length / 4);
  const out = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) out.writeInt16LE(Math.round((data.readInt16LE(i * 4) + data.readInt16LE(i * 4 + 2)) / 2), i * 2);
  return { pcm: out, rate: fmt.rate };
}

/**
 * createVoiceRequests({ getVoice, getSetting }) -> { handle(moduleId, params) -> result }
 *   getVoice() -> { engine, client } (lib/voice/routes getVoice); getSetting(key) -> the hub setting.
 * Local engine only: a cloud voice is never used. Errors carry .code (-32602 bad parameters, -32000 otherwise).
 */
function createVoiceRequests({ getVoice, getSetting = () => undefined } = {}) {
  const active = new Map();   // moduleId -> running voice requests
  const fail = (message) => Object.assign(new Error(message), { code: -32000 });

  function pickVoice(engine, wanted) {
    const st = engine.status();
    const installed = new Set((st.voices || []).map(v => v.id));
    const ok = (x) => x && installed.has(x) && !NEVER_VOICES.has(x);
    if (wanted !== undefined) return ok(wanted) ? wanted : null;
    let saved = '';
    try { const v = getSetting('voice'); saved = v && typeof v.defaultVoice === 'string' ? v.defaultVoice : ''; } catch { saved = ''; }
    return [saved, st.tts && st.tts.defaultVoice, FALLBACK_VOICE].find(ok) || null;
  }

  async function handle(moduleId, params) {
    if (!isPlain(params)) throw bad('hub/voice needs an object of parameters.');
    const op = params.op;
    const allowed = op === 'transcribe' ? ['op', 'audio', 'sampleRate'] : op === 'speak' ? ['op', 'text', 'voice'] : null;
    if (!allowed) throw bad('op is "transcribe" or "speak".');
    for (const k of Object.keys(params)) if (!allowed.includes(k)) throw bad(`Unknown parameter "${k.slice(0, 40)}".`);
    let pcm = null, text = '';
    if (op === 'transcribe') {
      if (params.sampleRate !== VOICE_SAMPLE_RATE) throw bad(`sampleRate must be ${VOICE_SAMPLE_RATE}.`);
      const bytes = b64Bytes(params.audio);
      if (bytes < 2) throw bad('audio must be base64 16-bit little-endian mono PCM.');
      if (bytes % 2 !== 0) throw bad('audio must be whole 16-bit samples.');
      if (bytes > VOICE_MAX_BYTES) throw bad(`audio is at most ${VOICE_MAX_SECONDS} seconds.`);
      pcm = Buffer.from(params.audio, 'base64');
    } else {
      if (typeof params.text !== 'string' || params.text.trim().length < 1 || params.text.length > VOICE_MAX_TEXT) throw bad(`text must be 1 to ${VOICE_MAX_TEXT} characters.`);
      if (params.voice !== undefined && (typeof params.voice !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(params.voice))) throw bad('voice must be the id of a local voice.');
      text = params.text;
    }
    if ((active.get(moduleId) || 0) >= VOICE_MAX_RUNNING) throw fail('busy');
    active.set(moduleId, (active.get(moduleId) || 0) + 1);
    try {
      let voice = null;
      try { voice = typeof getVoice === 'function' ? getVoice() : null; } catch { voice = null; }
      let usable = false;
      try { const cfg = getSetting('voice') || {}; usable = !!(voice && isVoiceOn(cfg) && voice.engine.status().ready); } catch { usable = false; }
      if (!usable) throw fail('voice_unavailable');
      const { engine, client } = voice;
      if (op === 'transcribe') {
        let r;
        try { r = await client.stt(pcmToFloat32(pcm), VOICE_SAMPLE_RATE, { gen: client.generation() }); }
        catch { throw fail('transcription failed'); }
        return { text: String((r && r.text) || '').trim() };
      }
      const voiceId = pickVoice(engine, params.voice);
      if (!voiceId) throw bad('That voice is not installed on this hub.');
      let r;
      try { r = await client.tts(text, voiceId, 1, { gen: client.generation() }); }
      catch { throw fail('speech failed'); }
      let w;
      try { w = wavToPcm(r.wav); } catch { throw fail('speech failed'); }
      return { sampleRate: w.rate, pcm16: w.pcm.toString('base64') };
    } finally {
      const n = (active.get(moduleId) || 1) - 1;
      if (n > 0) active.set(moduleId, n); else active.delete(moduleId);
    }
  }

  return { handle };
}

/**
 * hub/propose_model { agent, model, reason, evidence } (manifest opt-in proposeModel): an add-on suggests a model for an agent.
 * It only records an offer (lib/model-offers-service addExternalOffer); the owner still answers the usual card in the lead's turn.
 * Answers { ok: true, offer: { agent, from, to } } or { ok: false, error }, never throws. The manifest flag is checked by the
 * caller (lib/connectors, lib/modules/mcp-guard), and again here through `allowed(moduleId)` when given.
 */
function createProposeModel({ agents, available, offers, allowed = () => true } = {}) {
  const no = (error) => ({ ok: false, error });
  return async function propose(moduleId, params) {
    try {
      if (!allowed(moduleId)) return no('This add-on is not allowed to suggest models.');
      if (!isPlain(params)) return no('The suggestion needs an agent, a model, a reason and evidence.');
      const { agent, model, reason, evidence } = params;
      if (typeof agent !== 'string' || !agent) return no('Say which agent the suggestion is for.');
      const rec = ((await agents()) || []).find((a) => a && a.name === agent);
      if (!rec) return no(`There is no agent named "${agent.slice(0, 40)}".`);
      if (typeof model !== 'string' || !model) return no('Say which model you suggest.');
      let list = [];
      try { const r = await available(); if (Array.isArray(r)) list = r; } catch { list = []; }
      if (!list.includes(model)) return no(`This install cannot run a model called "${model.slice(0, 80)}".`);
      if (model === rec.model) return no(`${agent} already uses that model.`);
      if (typeof reason !== 'string' || !reason.trim()) return no('Give a short reason for the suggestion.');
      if (typeof evidence !== 'string') return no('The evidence must be text.');
      const r = offers().addExternalOffer({ agent, from: rec.model, to: model, reason: reason.trim().slice(0, 300), source: `addon:${moduleId}`, evidence: evidence.slice(0, 300) });
      if (!r || r.ok !== true) return no((r && r.error) || 'The suggestion could not be recorded.');
      return { ok: true, offer: { agent, from: rec.model, to: model } };
    } catch { return no('The suggestion could not be recorded.'); }
  };
}

const proposeModel = createProposeModel({
  agents: () => require('./agents').getAgents(),
  available: () => require('./agents').availableModelsNow(),
  offers: () => require('./model-offers-service').getModelOffers(),
});

module.exports = {
  createProposeModel, proposeModel,
  limitsOf, validateTurnParams, callCostUsd, callCeiling, createAgentTurns, magicOk, createVoiceRequests, wavToPcm, pcmToFloat32, b64Bytes,
  MAX_SYSTEM, MAX_MESSAGE, MAX_HISTORY, MAX_IMAGES, MAX_IMAGE_BYTES, VOICE_MAX_BYTES, VOICE_MAX_TEXT, VOICE_MAX_RUNNING,
};
