'use strict';
// The USING side of model sharing over a link (decisions 47/48; design: share/common/leads/lathe/mmnet-model-share).
//
// A model on another install, reached over a link, is `linked/<link id>/<the serving side's own id>`, e.g.
// linked/lk-6fb9da798e24c0ae/local/qwen3.8-27b. This module
//   - lists them (models.list on every active link whose peer offers models1; cached 60 s; never throws),
//   - runs one inference on one of them (models.chat through the message layer's caller side, lib/net/msg/call.js) and
//     converts OpenAI chat shapes to the protocol's ModelMessage/Tool shapes and back (the gateway client calls chat()
//     and chatStream() for provider 'linked'; no HTTP),
//   - says in plain words why a model cannot be reached (no fallback to another model, ever),
//   - decides which agents may never use one (barredFor: medical/legal team, keep-on-box, wallet: decisions 47/48, case 64).
//
// System messages: the protocol has only user/assistant/tool roles, so the system text is kept as its OWN leading part of the
// first user message, labelled "[Instructions for this conversation] ... [End of instructions]" (a user message is created when
// there is none). Nothing is folded into the user's own words.

const crypto = require('crypto');

const PREFIX = 'linked/';
const LIST_TTL_MS = 60000;
const LIST_TIMEOUT_MS = 8000;
const MODEL_ID = /^[a-z0-9][a-z0-9_.-]{0,40}\/[A-Za-z0-9_.:/[\]-]{1,160}$/;
const LINK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const K = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_SCHEMA_BYTES = 8192;
const MAX_DESCRIPTION_BYTES = 4096;
const KEEPALIVE_MS = 20000;
const STREAM_STALL_MS = 900000;   // a request may wait in the other computer's queue: the reader's idle limit is long

const PART_BYTES = 8192;   // one text part: at most 8,192 UTF-8 bytes (the frame parser refuses more)
const KEPT_MESSAGE = "This agent keeps its data on this computer, so it can't use a model on another computer.";

// ── injectable parts (tests) ────────────────────────────────────────────────────────────────────────────────────────
const real = {
  messenger() { try { return require('./index').getNet().messenger(); } catch { return null; } },
  links() {
    try {
      const path = require('path');
      const shares = require('./shares');
      const dataDir = path.join(__dirname, '..', '..', 'data');
      return require('./links').createLinks({ dataDir, store: shares }).list();
    } catch { return []; }
  },
  now: () => Date.now(),
  // true = this agent's content must stay on this computer. Strict: an agent that cannot be found counts as yes.
  keptOnBox(agentName) {
    try { return !!require('../sdk-chat').researchKeptOnBox(agentName); } catch { return true; }
  },
  isWallet(agentName) { try { return !!require('../wallet/tools').isWalletAgent(agentName); } catch { return true; } },
  parentOf(agentName) {
    try { const v = require('../temporal-workers').getVirtual(agentName); return v && v.parent ? String(v.parent) : null; } catch { return null; }
  },
  getAgent(agentName) {
    try { return (require('../agents').getAgentsSync() || []).find((a) => a && a.name === agentName) || null; } catch { return null; }
  },
  hubHome() { try { return require('../hub-home').HUB_HOME; } catch { return null; } },
  teamFolderOf(rec) { try { return require('../tool-policy').teamFolderOf(rec); } catch { return 'unknown'; } },
};
let deps = Object.assign({}, real);
/** Tests: replace any of messenger(), links(), now(), keptOnBox(name), isWallet(name), parentOf(name), getAgent(name), teamFolderOf(rec). */
function _setDeps(over) { deps = Object.assign({}, real, over || {}); _reset(); readiness.clear(); resetSessions(); }

// ── ids ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
function formatId(linkId, servingId) {
  if (!LINK_ID.test(String(linkId)) || !MODEL_ID.test(String(servingId))) return null;
  return `${PREFIX}${linkId}/${servingId}`;
}
/** 'linked/<link id>/<serving id>' -> { linkId, servingId } or null. The link id has no slash; the serving id is the rest. */
function parseId(id) {
  if (typeof id !== 'string' || !id.startsWith(PREFIX)) return null;
  const rest = id.slice(PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash < 1) return null;
  const linkId = rest.slice(0, slash);
  const servingId = rest.slice(slash + 1);
  if (!LINK_ID.test(linkId) || !MODEL_ID.test(servingId)) return null;
  return { linkId, servingId };
}
const isLinked = (id) => typeof id === 'string' && id.startsWith(PREFIX);
const shortName = (servingId) => String(servingId).replace(/^[^/]+\//, '');
const peerLabel = (link) => (link && (link.peerName || link.name)) || 'another Maestro';
// a Claude model is named plainly ("Opus 5.5 on Workshop Maestro"); any other keeps its own name
const plainServing = (servingId) => /^claude-sdk\//.test(String(servingId)) ? require('../billing').plainModelName(servingId) : shortName(servingId);
function displayOfEntry(servingId, link) { return `${plainServing(servingId)} on ${peerLabel(link)}`; }

// ── the list ────────────────────────────────────────────────────────────────────────────────────────────────────────
let cache = { at: -Infinity, entries: [] };
let inflight = null;
function _reset() { cache = { at: -Infinity, entries: [] }; inflight = null; }
// A link or its shared models changed: the next list() asks again, and every cache built from this list (the gateway model list, the
// worker catalogue) sees a new generation() and rebuilds. A list already in flight is dropped so its older answer is not stored.
let generationN = 0;
function invalidate() { generationN++; cache = { at: -Infinity, entries: [] }; inflight = null; }
function generation() { return generationN; }

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); if (t.unref) t.unref(); })]).finally(() => clearTimeout(t));
}

async function listLink(m, link) {
  const out = [];
  try {
    if (!link || link.state !== 'active' || typeof m.hasModels !== 'function' || !m.hasModels(link.id)) return out;
    const models = await withTimeout(m.modelsList(link.id), LIST_TIMEOUT_MS);
    for (const e of models || []) {
      const id = formatId(link.id, e.id);
      if (!id) continue;
      out.push({ id, display: displayOfEntry(e.id, link), linkId: link.id, servingId: e.id, peerName: peerLabel(link),
        contextWindow: e.contextWindow, tools: e.tools, vision: e.vision, loaded: e.loaded, swapMs: e.swapMs });
    }
  } catch { /* a failing link has none */ }
  return out;
}

async function refresh() {
  try {
    const m = deps.messenger();
    if (!m) return [];
    const links = (deps.links() || []).filter((l) => l && l.state === 'active');
    const parts = await Promise.all(links.map((l) => listLink(m, l)));
    return [].concat(...parts);
  } catch { return []; }
}

/** The shared models of every active link whose peer offers models1: [{ id, display, contextWindow, tools, vision, loaded, swapMs, linkId, servingId, peerName }]. Cached 60 s. Never throws. */
async function list({ force = false } = {}) {
  try {
    if (!force && deps.now() - cache.at < LIST_TTL_MS) return cache.entries.slice();
    if (!inflight) {
      const mine = refresh().then((entries) => { if (inflight === mine) cache = { at: deps.now(), entries }; return entries; }).finally(() => { if (inflight === mine) inflight = null; });
      inflight = mine;
    }
    return (await inflight).slice();
  } catch { return []; }
}

/** The ids from the last list, at once (never a wait); a stale list starts a refresh in the background for next time. */
function cachedIds() {
  try {
    if (deps.now() - cache.at >= LIST_TTL_MS && !inflight) list().catch(() => {});
    return cache.entries.map((e) => e.id);
  } catch { return []; }
}
/** The picker name of a linked model id ("qwen3.8-27b on Workshop Maestro"), from the last list; a readable fallback otherwise. */
function displayOf(id) {
  const e = cache.entries.find((x) => x.id === id);
  if (e) return e.display;
  const p = parseId(id);
  if (!p) return String(id);
  const link = (() => { try { return (deps.links() || []).find((l) => l && l.id === p.linkId); } catch { return null; } })();
  return displayOfEntry(p.servingId, link);
}
/** The info of one model from the last list, or null. */
function infoOf(id) { return cache.entries.find((x) => x.id === id) || null; }

// The readiness snapshot: linkId -> { state, connected }, kept by the net layer (lib/net/index.js) from its link-change and session
// up/down events. usableNow reads ONLY this map: no disk, no singleton, no await. A link that is not in it counts as 'gone': either
// the link does not exist (removed) or the net layer is not running (off, not started yet), and then nothing can be reached anyway.
const readiness = new Map();
/** The net layer reports one link: its state ('active', 'paused', ...) and whether a ready models session is up. */
function noteLink(linkId, { state, connected } = {}) {
  if (typeof linkId !== 'string' || !linkId) return;
  const prev = readiness.get(linkId);
  const next = { state: String(state || ''), connected: connected === true };
  readiness.set(linkId, next);
  // the link dropped or changed (paused, removed...): its model sessions are closed (the serving side keeps one 60 s after a drop)
  if (!next.connected || next.state !== 'active' || (prev && prev.state !== next.state)) closeLinkSessions(linkId);
}
/** The link was removed. */
function forgetLink(linkId) { readiness.delete(linkId); closeLinkSessions(linkId); }
/** Replace the whole snapshot: entries = [{ linkId, state, connected }] (the net layer at start); [] when it stops. */
function setReadiness(entries) {
  readiness.clear();
  if (!Array.isArray(entries) || !entries.length) resetSessions();   // the net layer stopped: nothing can be closed any more
  for (const e of Array.isArray(entries) ? entries : []) if (e) noteLink(e.linkId, e);
}

/** Can this linked model be reached right now? Reads the in-memory readiness snapshot only. Never throws.
 *  -> { ok: true } | { ok: false, reason: 'paused' | 'gone' | 'inactive' | 'not_connected' } */
function usableNow(id) {
  try {
    const p = parseId(id);
    if (!p) return { ok: false, reason: 'gone' };
    const r = readiness.get(p.linkId);
    if (!r) return { ok: false, reason: 'gone' };
    if (r.state === 'paused') return { ok: false, reason: 'paused' };
    if (r.state !== 'active') return { ok: false, reason: 'inactive' };
    return r.connected ? { ok: true } : { ok: false, reason: 'not_connected' };
  } catch { return { ok: false, reason: 'not_connected' }; }
}

/** The fuller check of the call path (prepare): the links store and the message layer, read now. Never throws. */
function usableFull(id) {
  try {
    const p = parseId(id);
    if (!p) return { ok: false, reason: 'gone' };
    const link = (deps.links() || []).find((l) => l && l.id === p.linkId) || null;
    if (!link) return { ok: false, reason: 'gone' };
    if (link.state === 'paused') return { ok: false, reason: 'paused' };
    if (link.state !== 'active') return { ok: false, reason: 'inactive' };
    const m = deps.messenger();
    if (!m || typeof m.hasModels !== 'function' || !m.hasModels(link.id)) return { ok: false, reason: 'not_connected' };
    return { ok: true };
  } catch { return { ok: false, reason: 'not_connected' }; }
}

// ── privacy (decisions 47/48, case 64) ──────────────────────────────────────────────────────────────────────────────
/** true = this agent (or the agent a temporary worker works for) may NEVER use a model on another computer: a medical or legal team agent
 *  (policy.roots holds the team folder), a keep-on-box agent (the research rule), or a wallet agent. Strict: an agent that cannot be found is barred.
 *  No agent name at all is not barred HERE: prepare() refuses a call with no agent, except a probe (linkedProbe). */
function barredFor(agentName) {
  if (agentName === undefined || agentName === null || agentName === '') return false;
  try {
    let name = String(agentName);
    const parent = deps.parentOf(name);
    if (parent) name = parent;
    const rec = deps.getAgent(name);
    if (!rec) return true;
    if (deps.teamFolderOf(rec)) return true;
    if (deps.keptOnBox(rec) || deps.keptOnBox(name)) return true;
    if (deps.isWallet(name) || deps.isWallet(String(agentName))) return true;
    return false;
  } catch { return true; }
}
/** `ids` without the linked ones when this agent may never use them (the worker catalogue). */
function offerableFor(agentName, ids) {
  const list = Array.isArray(ids) ? ids : [];
  return barredFor(agentName) ? list.filter((m) => !isLinked(m)) : list.slice();
}
function keptError() { const e = new Error(KEPT_MESSAGE); e.code = 'linked_kept_on_box'; return e; }
/** The refusal sentence for setting `model` on `agentName`, or null when it is allowed. */
function refusalFor(agentName, model) { return isLinked(model) && barredFor(agentName) ? KEPT_MESSAGE : null; }

// ── plain words for what went wrong ─────────────────────────────────────────────────────────────────────────────────
const WHY = {
  unsupported: "the other computer doesn't share models over this link.",
  not_found: 'it is no longer shared.',
  denied: "the other computer doesn't allow it.",
  busy: 'it is busy, try again later.',
  quota: "today's limit for this link is used up.",
  unavailable: 'the link is not connected right now.',
  paused: 'the link is paused.',
  inactive: 'the link is not active.',
  gone: 'the link no longer exists.',
  request_too_large: "the request is too large to send over a link yet.",
  file_too_large: "the request is too large for this link's file limit.",
  transfer_quota: "the request is too large for this link's file limit.",
  link_dropped: 'the link dropped while sending the request.',
  result_too_large: 'the answer was too large to come back over the link.',
  queue_timeout: 'it waited too long in the other computer\'s queue.',
  run_timeout: 'it took too long to answer.',
  callee_restarted: 'the other computer restarted while it was working.',
  revoked: 'the sharing was withdrawn while it was working.',
  resync: 'the link was reset while it was working.',
  canceled: 'the request was cancelled.',
  outcome_unknown: 'the link dropped before the answer came back.',
  invalid_params: "the other computer couldn't accept the request.",
  integrity: 'the answer from the other computer was not valid.',
  conflict: 'the same request was sent twice.',
  failed: 'the other computer could not finish it.',
};
function plainError(code, { servingId = '', link = null, modelId = '' } = {}) {
  let over = null;
  try { const b = require('./budget'); const o = b.parseOverLimit(code); if (o) over = b.overLimitWords({ ...o, model: true }); } catch { /* generic words below */ }
  const why = over || WHY[code] || WHY.failed;
  const e = new Error(`The model ${shortName(servingId || modelId)} on ${peerLabel(link)} can't be reached: ${why}`);
  e.code = 'linked_unreachable';
  e.linkedCode = over ? 'quota' : (WHY[code] ? code : 'failed');
  return e;
}
function abortError() { const e = new Error('The request was stopped.'); e.name = 'AbortError'; e.code = 'aborted'; return e; }

// ── what may leave (spec line 77: every tool result is filtered for its destination) ────────────────────────────────────
// This install has no general scrub on the path to its cloud models (they get text as it is), so this is the only one: well-known
// credential shapes are replaced in every user and tool text part, and a request whose tool result names a file in a medical/legal
// team folder or a wallet file is refused as a whole.
const CREDENTIAL_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-(?:ant-|or-|proj-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghs|github_pat|xox[abprs]|AKIA|AIza)[A-Za-z0-9_-]{12,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b0x[0-9a-fA-F]{64}\b/g,
  /\b([A-Za-z0-9_]*(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|PRIVATE[_-]?KEY)[A-Za-z0-9_]*\s*[=:]\s*)(["']?)[^\s"']{6,}\2/gi,
];
const LEFT_OUT = '[removed]';
function scrubText(t) {
  let out = String(t);
  for (const re of CREDENTIAL_RES) out = out.replace(re, (m, pre) => (typeof pre === 'string' ? pre : '') + LEFT_OUT);
  return out;
}
const WALLET_PATH_RE = /wallet-keystore|(?:^|[/\\])wallets?[/\\]\S|keystore\.json/i;
function namesProtectedPath(text) {
  const t = String(text);
  if (WALLET_PATH_RE.test(t)) return true;
  let home = null;
  try { home = deps.hubHome(); } catch { home = null; }
  if (!home) return false;
  for (const d of ['medical', 'legal']) {
    const r = require('path').join(String(home), d);
    let i = t.indexOf(r);
    while (i >= 0) {
      const next = t[i + r.length];
      if (next === undefined || /[/\\\s"'),:;]/.test(next)) return true;
      i = t.indexOf(r, i + 1);
    }
  }
  return false;
}
function protectedContentError() {
  const e = new Error("A tool result names a file in a medical or legal team folder or a wallet file, so this request can't go to a model on another computer.");
  e.code = 'linked_protected_content';
  return e;
}
/** The messages as they may leave: a tool message naming a protected path refuses the whole request; every text part of a user or tool message is scrubbed. */
function filterForDestination(messages) {
  const scrubContent = (c) => (typeof c === 'string' ? scrubText(c)
    : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? scrubText(x) : x && typeof x.text === 'string' ? { ...x, text: scrubText(x.text) } : x)) : c);
  return (Array.isArray(messages) ? messages : []).map((m) => {
    if (!m || typeof m !== 'object' || (m.role !== 'tool' && m.role !== 'user')) return m;
    if (m.role === 'tool' && namesProtectedPath(contentParts(m.content).map((p) => p.text).join(''))) throw protectedContentError();
    return { ...m, content: scrubContent(m.content) };
  });
}

// ── OpenAI <-> protocol shapes ──────────────────────────────────────────────────────────────────────────────────────
function kId(raw, used, idx) {   // a callId/tool name the protocol accepts (K), the same one every time for one source id
  let s = String(raw == null ? '' : raw).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  if (!s) s = `call_${idx}`;
  return s;
}

/** Cut text into pieces of at most PART_BYTES UTF-8 bytes, never inside a character; the pieces joined are the text. */
function splitText(text) {
  const buf = Buffer.from(String(text), 'utf8');
  if (buf.length <= PART_BYTES) return [String(text)];
  const out = [];
  let at = 0;
  while (at < buf.length) {
    let end = Math.min(at + PART_BYTES, buf.length);
    while (end < buf.length && end > at && (buf[end] & 0xc0) === 0x80) end--;
    out.push(buf.toString('utf8', at, end));
    at = end;
  }
  return out;
}
const textParts = (t) => splitText(t).map((x) => ({ text: x }));

function contentParts(content) {
  if (typeof content === 'string') return content ? textParts(content) : [];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const c of content) {
    if (typeof c === 'string') { if (c) out.push(...textParts(c)); continue; }
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text' && typeof c.text === 'string') { if (c.text) out.push(...textParts(c.text)); }
    else if (typeof c.text === 'string' && c.text) out.push(...textParts(c.text));
    else if (c.type === 'image_url' || c.type === 'image') out.push({ text: '[an image was attached here; images are not sent to a model on another computer yet]' });
  }
  return out;
}

function parseArgs(a) {
  if (a && typeof a === 'object') return a;
  try { const v = JSON.parse(String(a || '{}')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

/** OpenAI messages (+ optional system text) -> { messages: [ModelMessage], names: Map(wire tool name -> original) }. */
function toModelMessages(messages, system) {
  const sys = [];
  if (typeof system === 'string' && system.trim()) sys.push(system);
  const out = [];
  const ids = new Map();   // original tool_call id -> wire callId
  const wireId = (orig, i) => { const k = String(orig == null ? '' : orig); if (!ids.has(k)) ids.set(k, kId(k, ids, i)); return ids.get(k); };
  let n = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system' || m.role === 'developer') {
      const t = contentParts(m.content).map((p) => p.text).join('');
      if (t.trim()) sys.push(t);
    } else if (m.role === 'assistant') {
      const parts = contentParts(m.content);
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        const calls = m.tool_calls.slice(0, 64).map((tc, i) => ({
          callId: wireId(tc && tc.id, n++), name: kId(tc && tc.function && tc.function.name, null, i), args: parseArgs(tc && tc.function && tc.function.arguments),
        }));
        parts.push({ data: { calls } });
      }
      if (parts.length) out.push({ role: 'assistant', parts });
    } else if (m.role === 'tool') {
      const parts = contentParts(m.content);
      out.push({ role: 'tool', callId: wireId(m.tool_call_id, n++), parts: parts.length ? parts : [{ text: '' }] });
    } else {
      const parts = contentParts(m.content);
      out.push({ role: 'user', parts: parts.length ? parts : [{ text: '' }] });
    }
  }
  if (sys.length) {
    // the block's own part(s), ending with the closing marker and a blank line: the serving side joins a message's text parts
    // with nothing between them, so this still separates the instructions from the person's words
    const parts = textParts(`[Instructions for this conversation]\n${sys.join('\n\n')}\n[End of instructions]\n\n`);
    const first = out.find((m) => m.role === 'user');
    if (first) first.parts.unshift(...parts);
    else out.unshift({ role: 'user', parts });
  }
  return out;
}

/** OpenAI tools -> { tools: [Tool], names: Map(wire name -> original name) }. A schema over 8 KiB is refused here in plain words. */
function toTools(tools) {
  const out = [];
  const names = new Map();
  for (const t of Array.isArray(tools) ? tools : []) {
    const f = t && t.function ? t.function : t;
    if (!f || typeof f.name !== 'string' || !f.name) continue;
    const wire = kId(f.name, null, out.length);
    names.set(wire, f.name);
    const parameters = f.parameters && typeof f.parameters === 'object' ? f.parameters : { type: 'object', properties: {} };
    if (Buffer.byteLength(JSON.stringify(parameters)) > MAX_SCHEMA_BYTES) {
      const e = new Error(`The tool ${f.name} has a description too large to send to a model on another computer.`);
      e.code = 'linked_tool_too_large';
      throw e;
    }
    let description = typeof f.description === 'string' ? f.description : '';
    // the serving side accepts a tool description of at most 4,096 bytes (a longer one made the whole request invalid_params)
    while (Buffer.byteLength(description) > MAX_DESCRIPTION_BYTES) description = description.slice(0, Math.floor(description.length * 0.9));
    out.push({ name: wire, description, parameters });
  }
  return { tools: out, names };
}

function openAIUsage(u) { return u ? { prompt_tokens: u.input || 0, completion_tokens: u.output || 0 } : undefined; }
function toolCallsOf(calls, names) {
  return (calls || []).map((c, i) => ({ id: c.callId || `call_${i}`, type: 'function',
    function: { name: names.get(c.name) || c.name, arguments: JSON.stringify(c.args || {}) } }));
}
function toOpenAI(res, names) {
  const message = { role: 'assistant', content: res.text || null };
  const tc = toolCallsOf(res.calls, names);
  if (tc.length) message.tool_calls = tc;
  const out = { choices: [{ message, finish_reason: tc.length ? 'tool_calls' : 'stop' }] };
  const usage = openAIUsage(res.usage);
  if (usage) out.usage = usage;
  return out;
}

// ── model sessions (models2): ONE long-lived Claude query on the serving side per conversation ───────────────────────
// Key linkId|agent|servingId. Without a session every step re-sends the whole history; with one, B ships only the new tail.
// Only for a peer that negotiated models2 and a claude-sdk/ model; anything else is exactly the old request (no session param).
const SESSION_IDLE_MS = 5 * 60 * 1000;
const SESSION_SWEEP_MS = 60 * 1000;
const sessions = new Map();     // key -> { linkId, sessionId, step, shipped: [digest], expect, toolsDigest, systemDigest, lastUsed }
const sessionBusy = new Set();  // keys with a step in flight (a second call at the same time goes without a session)
let sweepTimer = null;

const sha = (x) => crypto.createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 32);
const isSystemRole = (m) => !!m && typeof m === 'object' && (m.role === 'system' || m.role === 'developer');
/** One digest per shipped message: everything the model would see of it. */
const digestOf = (m) => sha([m && m.role, m && m.content, m && m.tool_calls, m && m.tool_call_id]);
const sessionKey = (linkId, agent, servingId) => `${linkId}|${agent}|${servingId}`;

function closeOnPeer(linkId, id) {
  try {
    const m = deps.messenger();
    if (m && typeof m.modelsSessionClose === 'function') Promise.resolve(m.modelsSessionClose(linkId, id)).catch(() => {});
  } catch { /* the serving side closes it after 5 idle minutes anyway */ }
}
function dropSession(key, { close = true } = {}) {
  const e = sessions.get(key);
  if (!e) return;
  sessions.delete(key);
  if (close) closeOnPeer(e.linkId, e.sessionId);
  if (!sessions.size && sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
}
function closeLinkSessions(linkId) { for (const [k, e] of [...sessions]) if (e.linkId === linkId) dropSession(k); }
/** Close every session unused for 5 minutes (also run by an unref'd timer while sessions exist). Tests call it with an injected clock. */
function sweepSessions() {
  const t = deps.now();
  for (const [k, e] of [...sessions]) if (!sessionBusy.has(k) && t - e.lastUsed >= SESSION_IDLE_MS) dropSession(k);
}
function resetSessions() { sessions.clear(); sessionBusy.clear(); if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; } }
function ensureSweepTimer() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => { try { sweepSessions(); } catch { /* never */ } }, SESSION_SWEEP_MS);
  if (sweepTimer.unref) sweepTimer.unref();
}

/** JSON with sorted keys at every level (the same value always gives the same string). */
function canonJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonJson).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonJson(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
/** Digest of a COMPLETE assistant message: its text exactly and every call's id, name and canonicalised arguments, in order. */
function assistantDigest(text, calls) {
  return sha(canonJson({ text: String(text == null ? '' : text), calls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args })) }));
}
/** The digest of the assistant message the serving side returned (as A returned it to B). */
function expectDigestOf(res, names) {
  const calls = (res.calls || []).map((c, i) => ({ id: c.callId || `call_${i}`, name: toolNameOf(c, names), args: JSON.parse(JSON.stringify(c.args || {})) }));   // as B receives it: arguments is JSON text
  return assistantDigest(res.text || '', calls);
}
/** The assistant message in `m` is, byte for byte in what the model sees, the one A returned last step (any edit -> false)? */
function matchesExpect(m, expect) {
  if (!m || m.role !== 'assistant' || !expect || typeof expect.digest !== 'string') return false;
  const tc = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  const calls = [];
  for (const c of tc) {
    if (!c || !c.function) return false;
    let args = c.function.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return false; } }
    calls.push({ id: c.id, name: c.function.name, args: args == null ? {} : args });
  }
  const text = typeof m.content === 'string' ? m.content : contentParts(m.content).map((p) => p.text).join('');
  return assistantDigest(text, calls) === expect.digest;
}

/** Decide the session mode of this request (called last in prepare). Sets prep.sess and, for a continuation, replaces prep.params by the tail. */
function planSession(prep, m, options, filtered, tl) {
  const { linkId, servingId } = prep.p;
  if (!/^claude-sdk\//.test(servingId) || typeof m.hasModels2 !== 'function' || m.hasModels2(linkId) !== true) return;
  sweepSessions();
  const agent = String(options.agent || 'hub').slice(0, 80);
  const key = sessionKey(linkId, agent, servingId);
  if (sessionBusy.has(key)) return;   // a step of this conversation is still running: this one goes the old way
  const body = filtered.filter((x) => !isSystemRole(x) && x && typeof x === 'object');
  const sysText = [typeof options.system === 'string' && options.system.trim() ? options.system : '']
    .concat(filtered.filter(isSystemRole).map((x) => contentParts(x.content).map((q) => q.text).join(''))).filter((t) => t.trim()).join('\n\n');
  const digests = body.map(digestOf);
  const toolsDigest = sha(tl.tools);
  const systemDigest = sha(sysText);
  const full = prep.params;   // the open form: full history, new random turn, step 0
  const sess = { key, linkId, agent, mode: 'open', digests, toolsDigest, systemDigest, full, names: tl.names };
  const cur = sessions.get(key);
  if (cur) {
    let tail = null;
    const n = cur.shipped.length;
    if (cur.toolsDigest === toolsDigest && cur.systemDigest === systemDigest && cur.maxTokens === full.maxTokens && digests.length > n && cur.shipped.every((d, i) => d === digests[i])) {
      // the agent's copy of the answer A gave, then EITHER A's open calls answered by tool messages OR (none open) exactly one user message;
      // both together need a new session. maxTokens is fixed when the session opened: a different one reopens (checked above).
      let i = n;
      if (matchesExpect(body[i], cur.expect)) {
        i++;
        const rest = body.slice(i);
        const tools = rest.filter((x) => x.role === 'tool');
        const others = rest.filter((x) => x.role !== 'tool');
        const want = cur.expect.calls.map((c) => c.id);
        const got = tools.map((x) => kId(x.tool_call_id, null, 0));
        const orderOk = rest.slice(0, tools.length).every((x) => x.role === 'tool');   // tool messages first, then the user message
        const callsOk = got.length === want.length && new Set(got).size === got.length && want.every((c) => got.includes(c));
        const userOk = others.length === 0 ? want.length > 0 : (others.length === 1 && others[0].role === 'user' && want.length === 0 && tools.length === 0);
        if (orderOk && callsOk && userOk) tail = rest;
      }
    }
    if (tail) {
      sess.mode = 'continue';
      sess.entry = cur;
      const msgs = toModelMessages(tail, '');
      prep.params = { model: full.model, caller: full.caller, turn: cur.sessionId, step: cur.step + 1, messages: msgs, maxTokens: cur.maxTokens, deadlineMs: full.deadlineMs, session: { id: cur.sessionId } };
    } else {
      dropSession(key);   // edited history, other tools or other instructions: close this one, open a new one
    }
  }
  if (sess.mode === 'open') prep.params = Object.assign({}, full, { session: { open: true } });
  prep.sess = sess;
}

// ── one inference ───────────────────────────────────────────────────────────────────────────────────────────────────
/** Everything that can be refused before anything is sent. Returns { link, p, params, names, caller }. Throws plain errors. */
function prepare(model, messages, options = {}) {
  const p = parseId(model);
  if (!p) { const e = new Error(`${model} is not a model on another computer.`); e.code = 'linked_bad_id'; throw e; }
  // Last check (case 64): the calling agent may never send its content to another computer. A call with no agent behind it is
  // refused too (nobody to check), except a probe (the model test: a fixed test text, no agent's content).
  // linkedBridge: the /v1 bridge, for a token whose models list names this exact model (lib/openai-compat checks that first).
  if (!options.agent && options.linkedProbe !== true && options.linkedBridge !== true) throw keptError();
  if (options.agent && barredFor(options.agent)) throw keptError();
  const link = (() => { try { return (deps.links() || []).find((l) => l && l.id === p.linkId) || null; } catch { return null; } })();
  const ctx = { servingId: p.servingId, link };
  const use = usableFull(model);
  if (!use.ok) {
    if (use.reason === 'not_connected') {
      const e = new Error(`The model ${displayOf(model)} can't be reached: ${peerLabel(link)} isn't connected right now.`);
      e.code = 'linked_unreachable';
      e.linkedCode = 'unavailable';
      throw e;
    }
    throw plainError(use.reason, ctx);
  }
  const m = deps.messenger();
  if (!m || typeof m.modelsChat !== 'function') throw plainError('unavailable', ctx);
  const tl = toTools(options.tools);
  const params = {
    model: p.servingId,
    caller: String(options.agent || 'hub').slice(0, 80),
    turn: crypto.randomBytes(16).toString('hex'),
    step: 0,
    messages: toModelMessages(filterForDestination(messages), options.system),
    maxTokens: Math.max(1, Math.min(32768, Number.isSafeInteger(options.max_tokens) ? options.max_tokens : 8192)),
    deadlineMs: Number.isSafeInteger(options.deadlineMs) ? options.deadlineMs : 600000,
  };
  if (tl.tools.length) params.tools = tl.tools;
  const prep = { m, link, p, params, names: tl.names, ctx, sess: null };
  planSession(prep, m, options, filterForDestination(messages), tl);
  return prep;
}

/** One models.chat exchange: the protocol result when the task COMPLETED, else throws the plain sentence (with .rawCode). */
async function exchange(prep, params, { signal, onDelta } = {}) {
  let res;
  const plain = (code) => { const e = plainError(code, prep.ctx); e.rawCode = code; return e; };
  try { res = await prep.m.modelsChat(prep.p.linkId, params, { signal, onDelta }); }
  catch (e) {
    if (e && e.code === 'aborted') throw abortError();
    throw plain(e && e.tooLarge ? 'request_too_large' : e && e.code ? e.code : 'failed');
  }
  if (!res || res.state !== 'completed') {
    throw plain(res && res.reason ? res.reason : (res && res.state === 'canceled' ? 'canceled' : res && res.state === 'rejected' ? 'busy' : 'failed'));
  }
  return res;
}

/** Send the prepared request; resolves to the protocol result when the task COMPLETED, else throws the plain sentence. */
async function run(prep, opts = {}) {
  const sess = prep.sess;
  if (!sess) return exchange(prep, prep.params, opts);
  const { key } = sess;
  if (sessionBusy.has(key)) return exchange(prep, sess.full, opts);   // two steps of one conversation at once: this one goes the old way
  sessionBusy.add(key);
  try {
    let res;
    let mode = sess.mode;
    const fresh = () => Object.assign({}, sess.full, { turn: crypto.randomBytes(16).toString('hex'), step: 0, session: { open: true } });
    try { res = await exchange(prep, prep.params, opts); }
    catch (e) {
      if (mode === 'continue') {
        dropSession(key, { close: !(e && e.rawCode === 'not_found') });   // a failed step closes it on the other side too
        // the session is unknown over there (restarted, idle): open a new one ONCE with the whole history
        if (e && e.rawCode === 'not_found') { mode = 'open'; res = await exchange(prep, fresh(), opts); }
        else throw e;
      } else throw e;
    }
    // the answer: keep (or replace) the session for the next step
    const sid = res.session && res.session.id;
    if (mode === 'open') {
      if (sid) {
        const old = sessions.get(key);
        if (old) dropSession(key);
        sessions.set(key, { linkId: sess.linkId, sessionId: sid, step: 0, maxTokens: sess.full.maxTokens, shipped: [], expect: null, toolsDigest: sess.toolsDigest, systemDigest: sess.systemDigest, lastUsed: deps.now() });
        ensureSweepTimer();
      }
    }
    const entry = sessions.get(key);
    if (entry) {
      if (mode === 'continue') entry.step = prep.params.step;
      entry.shipped = sess.digests.slice();   // everything the agent's list held up to this step; A's answer is matched next time
      entry.expect = { calls: (res.calls || []).map((c, i) => ({ id: c.callId || `call_${i}`, name: toolNameOf(c, prep.names) })), digest: expectDigestOf(res, prep.names) };
      entry.lastUsed = deps.now();
    }
    return res;
  } finally { sessionBusy.delete(key); }
}
const toolNameOf = (c, names) => names.get(c.name) || c.name;

/** Non-stream: the OpenAI chat completion JSON ({ choices:[{message:{content,tool_calls}}], usage }). */
async function chat(model, messages, options = {}) {
  const prep = prepare(model, messages, options);
  const res = await run(prep, { signal: options.signal });
  return toOpenAI(res, prep.names);
}

/** Stream: a Response whose body is OpenAI-format SSE (data: {choices:[{delta}]} ... data: [DONE]), as parseSSEStream reads it.
 *  Everything refusable is refused before the Response is returned (it throws); a failure during the request is an error chunk. */
function chatStream(model, messages, options = {}) {
  const prep = prepare(model, messages, options);
  const enc = new TextEncoder();
  const ac = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) ac.abort();
    else options.signal.addEventListener('abort', () => ac.abort(), { once: true });
  }
  let closed = false;
  let ka = null;
  const readable = new ReadableStream({
    async start(controller) {
      const emit = (obj) => { if (closed) return; try { controller.enqueue(enc.encode(obj === null ? ': keepalive\n\n' : `data: ${JSON.stringify(obj)}\n\n`)); } catch { closed = true; } };
      const finish = () => {
        if (ka) clearInterval(ka);
        if (closed) return;
        closed = true;
        try { controller.enqueue(enc.encode('data: [DONE]\n\n')); controller.close(); } catch { /* cancelled */ }
      };
      ka = setInterval(() => emit(null), KEEPALIVE_MS);
      if (ka.unref) ka.unref();
      let sent = '';
      try {
        const res = await run(prep, { signal: ac.signal, onDelta: (t) => { sent += t; emit({ choices: [{ delta: { content: t }, index: 0 }] }); } });
        // Deltas are live text and may have been dropped under pressure; the result is complete. The deltas carry no per-delta
        // sequence (see call.js), so a hole cannot be seen as it happens: at the end, send the rest only when the answer
        // continues exactly what was sent. When a middle delta was lost it does not, and a length-based tail would garble the text.
        const text = res.text || '';
        if (text.startsWith(sent)) {
          if (text.length > sent.length) emit({ choices: [{ delta: { content: text.slice(sent.length) }, index: 0 }] });
        } else {
          console.warn(`[linked-models] task ${res.taskId || 'unknown'}: streamed text does not match the final answer (a delta was lost); no tail sent, the final answer is in the result`);
        }
        const tc = toolCallsOf(res.calls, prep.names);
        if (tc.length) emit({ choices: [{ delta: { tool_calls: tc.map((c, i) => ({ index: i, id: c.id, type: 'function', function: c.function })) }, index: 0 }] });
        emit({ choices: [{ delta: {}, index: 0, finish_reason: tc.length ? 'tool_calls' : 'stop' }] });
        const usage = openAIUsage(res.usage);
        if (usage) emit({ choices: [], usage });
      } catch (e) {
        if (!(e && e.code === 'aborted')) emit({ error: { type: 'linked_model', message: String(e && e.message || 'The model on another computer failed.'), provider: 'linked' } });
      }
      finish();
    },
    cancel() { closed = true; if (ka) clearInterval(ka); ac.abort(); },
  });
  const response = new Response(readable, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  response.__hubStallMs = STREAM_STALL_MS;
  return response;
}

module.exports = {
  PREFIX, KEPT_MESSAGE, LIST_TTL_MS,
  formatId, parseId, isLinked, shortName, displayOf, infoOf,
  list, invalidate, generation, cachedIds, usableNow, noteLink, forgetLink, setReadiness, barredFor, refusalFor, offerableFor,
  chat, chatStream, plainError, splitText, scrubText, CREDENTIAL_RES, PART_BYTES,
  toModelMessages, toTools, toOpenAI,
  sweepSessions, SESSION_IDLE_MS,
  _setDeps, _reset,
};
