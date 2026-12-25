'use strict';
/**
 * The serving side of model sharing over a link (protocol-v1: x_maestro/models.list, x_maestro/models.chat; decisions 44, 47, 48).
 *
 * models.chat = ONE inference on a model this install shares with the link, never a tool execution (case 99): tool calls the model
 * asks for go back to the caller as artifact data {calls:[{callId,name,args}]}. Nothing here starts a process.
 *
 * Rows: a sibling table `model_tasks` in data/net/tasks.db (same WAL settings as tasks.js). lib/net/tasks.js' own table cannot hold
 * them: its dispatcher fails any queued/working row whose agent is not a shared agent. Columns follow the protocol's `tasks` table;
 * agent = '_model' and share_id = '_models' on every row (case 128).
 *
 * Admission (owning side): the request is validated and checked against the share (not_found / invalid_params / busy by rpm / conflict:
 * an RPC error, no row). Then a row exists, and a limit refuses it as a rejected Task (busy | quota). Owner first (decision 48 D2): a
 * linked request starts only when no LOCAL request is in flight on this install and the per-model concurrent cap allows; otherwise it
 * waits (queueMax, 10 minutes), then fails queue_timeout. A run is limited to 15 minutes (run_timeout).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const randomId = () => crypto.randomBytes(16).toString('hex');
const HEX32 = /^[0-9a-f]{32}$/;
const KID = /^[A-Za-z0-9_.-]{1,64}$/;
const MODEL_RE = /^[a-z0-9][a-z0-9_.-]{0,40}\/[A-Za-z0-9_.:/[\]-]{1,160}$/;
const LOCAL_PROVIDERS = ['local', 'ninfer', 'ollama', 'lmstudio'];
const AGENT = '_model';
const SHARE_ID = '_models';
const PAGE = 16;
const MIN = 60 * 1000;
const QUEUE_WAIT_MS = 10 * MIN;      // decision 48
// No separate run limit: the protocol hard maximum of 600 s from admission overrides decision 48's 15 minutes.
const RUN_LIMIT_MS = QUEUE_WAIT_MS;  // exported: the most any task can ever run
const TICK_MS = 2000;
const QUEUE_MAX_DEFAULT = 3;
const RECEIPT_RPM = 240;             // per link, every models.chat receipt (the rpc layer's read bound)
const DEADLINE_DEFAULT_MS = 60000;   // models.chat deadlineMs default
const PART_BYTES = 8192;
const MAX_BODY = 24477;              // one frame (protocol "RPC and object dictionary"): the Task with its artifacts must fit
const MAX_FILE = 8000000;            // a model-request / model-result transfer (ruling 1)
const FILE_MESSAGES = 2000;          // inside a request file (ruling 2)
const FILE_TOOLS = 128;
const HEX64 = /^[0-9a-f]{64}$/;
const FILE_PARTS = 2048;             // parts of one message inside a request file: a 150 KB user message is 19 parts of 8,192 bytes (inline: 16)
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'rejected']);
// models2 sessions: one long-lived Claude query per caller conversation
const SESSION_IDLE_MS = 5 * MIN;     // no step for this long: closed
const SESSION_GRACE_MS = 60 * 1000;  // the link dropped: kept this long for a reconnect, then closed
const SESSIONS_PER_LINK = 2;
const SESSIONS_TOTAL = 4;
const sessions = new Map();          // `${link}|${caller}|${sessionId}` -> entry (all links of this process)
const skey = (link, caller, id) => `${link}|${caller}|${id}`;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const keysOk = (o, required, optional = []) =>
  Object.keys(o).every((k) => required.includes(k) || optional.includes(k)) && required.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const callerOk = (s) => typeof s === 'string' && s.length >= 1 && s.length <= 80 && bytes(s) <= 320;
const wireState = (s) => 'TASK_STATE_' + String(s || '').toUpperCase().replace(/-/g, '_');
const jparse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const bodySize = (result) => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: '0'.repeat(32), result }));
const nonNegInt = (n) => Number.isSafeInteger(n) && n >= 0;

const providerOf = (id) => String(id).split('/')[0];
const PAID_PROVIDERS = ['anthropic', 'openai', 'google', 'openrouter', 'perplexity'];   // answered with an API key: real money
const isLocal = (id) => LOCAL_PROVIDERS.includes(providerOf(id));
// What this install may serve is decided by lib/net/shares (isShareableModel, when it has it); before that, local engines only.
const shareableId = (id) => {
  if (typeof id !== 'string' || !MODEL_RE.test(id)) return false;
  try { const sh = require('./shares'); if (typeof sh.isShareableModel === 'function') return !!sh.isShareableModel(id); } catch { /* local rule */ }
  return isLocal(id);
};

// ---- validation (pure) -----------------------------------------------------------------------------------------

/** A JSON-Schema-ish value holding a $ref that is not a local fragment ('#...'), or nested past 16 levels. */
function hasRemoteRef(v, depth = 0) {
  if (depth > 16) return true;
  if (Array.isArray(v)) return v.some((x) => hasRemoteRef(x, depth + 1));
  if (!isObj(v)) return false;
  for (const k of Object.keys(v)) {
    if (k === '$ref' && !(typeof v[k] === 'string' && v[k].startsWith('#'))) return true;
    if (hasRemoteRef(v[k], depth + 1)) return true;
  }
  return false;
}

const partsMax = (inFile) => (inFile ? FILE_PARTS : 16);
function validPart(p, inFile) {
  if (!isObj(p)) return false;
  const k = Object.keys(p);
  if (k.length !== 1) return false;
  if (k[0] === 'text') return typeof p.text === 'string' && (inFile || bytes(p.text) <= 16384);
  if (k[0] === 'data') return isObj(p.data) && (inFile || bytes(JSON.stringify(p.data)) <= 16384);
  return false;   // raw parts (images): vision is not offered
}
function validMessage(m, inFile) {
  if (!isObj(m) || !keysOk(m, ['role', 'parts'], ['callId'])) return false;
  if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'tool') return false;
  if (m.role === 'tool') { if (typeof m.callId !== 'string' || !KID.test(m.callId)) return false; }
  else if (m.callId !== undefined) return false;
  return Array.isArray(m.parts) && m.parts.length >= 1 && m.parts.length <= partsMax(inFile) && m.parts.every((p) => validPart(p, inFile));
}
function validTool(t) {
  if (!isObj(t) || !keysOk(t, ['name', 'description', 'parameters'])) return false;
  if (typeof t.name !== 'string' || !KID.test(t.name)) return false;
  if (typeof t.description !== 'string' || bytes(t.description) > 4096) return false;
  if (!isObj(t.parameters)) return false;
  if (bytes(JSON.stringify(t.parameters)) > 8192) return false;   // case 115: before any model call
  if (hasRemoteRef(t.parameters)) return false;
  return true;
}

/** A session tail: EITHER role 'tool' messages (each with a callId) OR exactly one user message; never both. */
const tailShapeOk = (messages) => Array.isArray(messages) && messages.length >= 1
  && (messages.every((m) => isObj(m) && m.role === 'tool') || (messages.length === 1 && isObj(messages[0]) && messages[0].role === 'user'));

const validate = {
  modelsList(params) {
    if (!isObj(params) || !keysOk(params, [], ['after'])) return 'invalid_params';
    if (params.after !== undefined && !(typeof params.after === 'string' && MODEL_RE.test(params.after))) return 'invalid_params';
    return '';
  },
  modelsSessionClose(params) { return isObj(params) && keysOk(params, ['id']) && typeof params.id === 'string' && HEX32.test(params.id) ? '' : 'invalid_params'; },
  /** Shape only. Whether the model is shared (not_found) is decided against the share in modelsChat. */
  modelsChat(params) {
    if (!isObj(params) || !keysOk(params, ['model', 'caller', 'turn', 'step', 'maxTokens'], ['messages', 'tools', 'deadlineMs', 'input', 'resultByFile', 'session'])) return 'invalid_params';
    // EITHER messages (+ tools) OR input: a published model-request file of this link (exactly one)
    const hasInput = params.input !== undefined;
    if (hasInput === (params.messages !== undefined)) return 'invalid_params';
    if (hasInput && (params.tools !== undefined || !isObj(params.input) || !keysOk(params.input, ['fileId', 'sha256'])
      || typeof params.input.fileId !== 'string' || !HEX32.test(params.input.fileId) || typeof params.input.sha256 !== 'string' || !HEX64.test(params.input.sha256))) return 'invalid_params';
    if (params.resultByFile !== undefined && typeof params.resultByFile !== 'boolean') return 'invalid_params';
    if (params.session !== undefined) {
      // exactly one of: open:true (full history, a new session) or id (a live session: the tail only, turn = that id, no tools)
      const se = params.session;
      if (!isObj(se) || !keysOk(se, [], ['id', 'open']) || (se.id === undefined) === (se.open === undefined)) return 'invalid_params';
      if (se.open !== undefined && se.open !== true) return 'invalid_params';
      if (se.id !== undefined) {
        if (typeof se.id !== 'string' || !HEX32.test(se.id) || params.turn !== se.id || params.tools !== undefined) return 'invalid_params';
        if (!hasInput && !tailShapeOk(params.messages)) return 'invalid_params';
      }
    }
    if (typeof params.model !== 'string' || params.model.length < 1 || params.model.length > 256) return 'invalid_params';
    if (!callerOk(params.caller)) return 'invalid_params';
    if (typeof params.turn !== 'string' || !HEX32.test(params.turn)) return 'invalid_params';
    if (!nonNegInt(params.step)) return 'invalid_params';
    if (!hasInput) {
      if (!Array.isArray(params.messages) || params.messages.length < 1 || params.messages.length > 64 || !params.messages.every((m) => validMessage(m, false))) return 'invalid_params';
      if (params.tools !== undefined && (!Array.isArray(params.tools) || params.tools.length > 64 || !params.tools.every(validTool))) return 'invalid_params';
    }
    if (!Number.isSafeInteger(params.maxTokens) || params.maxTokens < 1 || params.maxTokens > 32768) return 'invalid_params';
    if (params.deadlineMs !== undefined && (!Number.isSafeInteger(params.deadlineMs) || params.deadlineMs < 1 || params.deadlineMs > 600000)) return 'invalid_params';
    if (bytes(JSON.stringify(params)) > MAX_BODY) return 'invalid_params';   // never truncated: refused as a whole
    return '';
  },
};

/** The content of a model-request file: UTF-8 JSON {messages, tools?}. Same rules as the inline form, with the file limits.
 *  -> {messages, tools} | {why}: a short code naming the check that refused it (never any of the text). */
function parseRequestFile(buf) {
  let j;
  try { j = JSON.parse(buf.toString('utf8')); } catch { return { why: 'not_json' }; }
  if (!isObj(j) || !keysOk(j, ['messages'], ['tools'])) return { why: 'shape' };
  if (!Array.isArray(j.messages) || j.messages.length < 1) return { why: 'messages_empty' };
  if (j.messages.length > FILE_MESSAGES) return { why: 'messages_over_' + FILE_MESSAGES };
  for (let i = 0; i < j.messages.length; i++) {
    if (!validMessage(j.messages[i], true)) {
      const m = j.messages[i];
      return { why: `message_${i}_invalid` + (isObj(m) && Array.isArray(m.parts) ? `_parts_${m.parts.length}` : '') };
    }
  }
  if (j.tools !== undefined) {
    if (!Array.isArray(j.tools)) return { why: 'tools_shape' };
    if (j.tools.length > FILE_TOOLS) return { why: 'tools_over_' + FILE_TOOLS };
    for (let i = 0; i < j.tools.length; i++) if (!validTool(j.tools[i])) return { why: `tool_${i}_invalid` };
  }
  return { messages: j.messages, tools: j.tools || [] };
}

/** Stable digest of a request: the same (caller, turn, step) with the same digest is the same request. */
function digestOf(p) {
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  return crypto.createHash('sha256').update(JSON.stringify(canon(p))).digest('hex');
}

/** Cut text into pieces of at most PART_BYTES UTF-8 bytes, never inside a character (decision 44). */
function splitText(text) {
  const buf = Buffer.from(String(text), 'utf8');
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

/** ModelMessage[] -> OpenAI chat messages. Assistant calls given back as data parts {calls:[...]} become tool_calls. */
function toOpenAIMessages(messages) {
  const out = [];
  for (const m of messages) {
    // text parts are pieces of one text (a long text arrives split in 8,192-byte parts): joined with nothing between them;
    // a data block is set off from its neighbours by a blank line
    let content = '';
    let lastText = false;
    const texts = { push: (t, isText) => { content += (content && !(isText && lastText) ? '\n\n' : '') + t; lastText = !!isText; } };
    const calls = [];
    for (const p of m.parts) {
      if (typeof p.text === 'string') texts.push(p.text, true);
      else if (m.role === 'assistant' && isObj(p.data) && Array.isArray(p.data.calls) && Object.keys(p.data).length === 1) {
        for (const c of p.data.calls) {
          if (isObj(c) && typeof c.callId === 'string' && typeof c.name === 'string') {
            calls.push({ id: c.callId, type: 'function', function: { name: c.name, arguments: JSON.stringify(isObj(c.args) ? c.args : {}) } });
          }
        }
      } else texts.push('```json\n' + JSON.stringify(p.data) + '\n```');
    }
    if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.callId, content });
    else if (m.role === 'assistant' && calls.length) out.push({ role: 'assistant', content: content || null, tool_calls: calls });
    else out.push({ role: m.role, content });
  }
  return out;
}
const toOpenAITools = (tools) => (tools || []).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));

/** The default model call: the streaming completion of lib/gateway-client, as an async iterator of OpenAI chunks. Tests inject their own. */
async function* defaultChat({ messages, model, tools, maxTokens, signal }) {
  const gw = require('../gateway-client');
  const resp = await gw.chatCompletionStream(messages, { model, max_tokens: maxTokens, ...(tools && tools.length ? { tools } : {}), signal, noRetries: true, linkedRun: true });
  yield* gw.parseSSEStream(resp);
}
/** The models this install can run itself (local engines, claude-sdk/, API-key providers, codex-cli/), never the linked list:
 *  gateway-client listModels (and so agents.getAvailableModels, which is built on it) also asks linked peers, and two installs would
 *  wait on each other. So: cachedModels() (never waits; it is what the Links screen's list is made of) plus the discovery cache
 *  (ids already carry their 'claude-sdk/' prefix), both read without a probe. Which of them may be SHARED is decided by the share
 *  gate (sharedIds / shares.isShareableModel), not here; linked/ ids are never listed. */
async function defaultListModels() {
  const out = new Set();
  const add = (l) => { if (Array.isArray(l)) for (const id of l) if (typeof id === 'string' && MODEL_RE.test(id) && providerOf(id) !== 'linked') out.add(id); };
  try { add(require('../gateway-client').cachedModels()); } catch { /* next */ }
  try { add(require('../model-discovery').getDiscoveredModels()); } catch { /* none */ }
  return [...out];
}
const recovered = new Set();   // database paths whose restart recovery already ran in this process
/** Test hook: forget that recovery ran (a simulated restart). */
function _resetRecovery() { recovered.clear(); }

// ---- the service -----------------------------------------------------------------------------------------------

/**
 * deps (all optional; tests inject): chat({messages,model,tools,maxTokens,signal}) -> async iterable of OpenAI stream chunks;
 * listModels() -> [id]; localInflight() -> number; budget ({reserve,settle,release}); setTimer(fn, ms) -> handle with cancel();
 * modelInfo(id) -> {contextWindow?,tools?,vision?}; shares override.
 */
function createModelServe({ linkId, shares, journal, dataDir, ids = randomId, now = Date.now, bootId, log, deps = {} } = {}) {
  const say = (m) => { try { if (typeof log === 'function') log(m); } catch { /* never throw from logging */ } };
  const sharesLib = () => shares || require('./shares');
  const chat = deps.chat || defaultChat;
  const claudeChatFn = deps.claudeChat || ((a) => require('./model-serve-claude').claudeChat(a));
  const codexChatFn = deps.codexChat || ((a) => require('./model-serve-codex').codexChat(a));   // ChatGPT subscription (codex-cli/): plan-billed like claude-sdk
  const sessionFactory = deps.claudeSession || ((a) => require('./model-serve-claude').claudeSession(a));
  const ledgerOf = () => { if (deps.ledger) return deps.ledger; try { return require('../ledger').getLedger(); } catch { return null; } };
  const estimate = (model, i, o) => { try { return deps.estimateCost ? deps.estimateCost(model, i, o) : require('../ledger').estimateCost(model, i, o); } catch { return null; } };
  /** ONE ledger row per model call, tagged with the link; the plan value for a claude-sdk call, the real cost for an API key, 0 for a local model. */
  function bookUse(model, usage, ok) {
    try {
      const l = ledgerOf(); if (!l || typeof l.record !== 'function') return;
      const u = usage || {};
      l.record({ agent: AGENT, origin: 'net', model, inputTokens: u.inputTokens, outputTokens: u.outputTokens,
        costUsd: isLocal(model) ? 0 : (Number.isFinite(u.costUsd) ? u.costUsd : null), cacheRead: u.cacheRead, cacheWrite: u.cacheWrite,
        ok, callerKind: 'net', callerId: linkId, link: linkId });
    } catch { /* metering never fails a call */ }
  }
  /** The worst-case cost reserved for a paid call: budget.estimate (its conservative unknown-price fallback), never 0 for a paid model. */
  function reserveCost(model, inputTokens, maxTokens) {
    const mo = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 1;
    if (deps.estimateCost) { const raw = estimate(model, inputTokens, mo); const d = raw === null || raw === undefined || raw === '' ? NaN : Number(raw); if (Number.isFinite(d) && d > 0) return d; }
    try { const e = require('./budget').estimate({ model, inputTokens, maxOutputTokens: mo }); if (Number.isFinite(e.estCost) && e.estCost > 0) return e.estCost; } catch { /* the worst case below */ }
    const w = require('../ledger').WORST_PRICE;
    return (inputTokens * w[0] + mo * w[1]) / 1e6;
  }
  // What a running call is seen to have used (largest values seen), by task id: the end paths book and settle from it.
  const observed = new Map();
  const absorb = (o, u, costUsd) => {
    if (!o || o.frozen) return;
    const take = (k, v) => { if (Number.isFinite(v) && v > o[k]) o[k] = v; };
    if (u && typeof u === 'object') { take('inputTokens', u.inputTokens); take('outputTokens', u.outputTokens); take('cacheRead', u.cacheRead); take('cacheWrite', u.cacheWrite); }
    if (Number.isFinite(costUsd) && costUsd >= 0) o.costUsd = Math.max(o.costUsd == null ? 0 : o.costUsd, costUsd);
  };
  /** Observed numbers -> usage for the ledger and the budget; the parts never seen are estimated (tokens from the streamed text and the
   *  request size, the cost with the ledger's price); null when nothing was observed. When the call ended WITHOUT its final usage
   *  (o.final not set: cancelled, timed out, link lost, error), the booked output tokens are at least the estimate of the streamed text. */
  function usageOf(model, o) {
    if (!o) return null;
    let i = o.inputTokens; let out = o.outputTokens;
    if (!(out > 0) && o.chars > 0) out = Math.ceil(o.chars / 4);
    if (!o.final && o.chars > 0) out = Math.max(out, Math.ceil(o.chars / 4));
    if (!(i > 0) && out > 0) i = Math.max(1, o.estIn || 1);
    if (!(i > 0) && !(out > 0)) return null;
    let cost = Number.isFinite(o.costUsd) ? o.costUsd : null;
    if (cost === null && PAID_PROVIDERS.includes(providerOf(model))) {
      // an unknown price is never zero (Number(null) is 0): the ledger's price when it has one, else the budget's conservative fallback
      const raw = estimate(model, i, out);
      const e = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
      cost = Number.isFinite(e) && e > 0 ? e : reserveCost(model, i, Math.max(1, out));
    }
    return { inputTokens: i, outputTokens: out, cacheRead: o.cacheRead, cacheWrite: o.cacheWrite, costUsd: cost };
  }
  const listModelsFn = deps.listModels || defaultListModels;
  // requests in flight to the local engine of one provider (local, ninfer, ollama, lmstudio); an injected localInflight(provider) -> number
  // (provider, matches): matches(bareModelId) -> boolean limits the count to the entries that pass it (an entry without a model always counts)
  const inflight = deps.localInflight || ((provider, matches) => require('../local-inflight').ownCountFor(provider, Date.now, matches));
  // do two local models use the same graphics card? A missing function or an error = they do (the safe answer: the request waits)
  const sharesCardFn = (a, b) => {
    try {
      if (typeof deps.sharesCard === 'function') return deps.sharesCard(a, b) !== false;
      const lm = require('../local-models').getLocalModels();
      if (!lm || typeof lm.sharesCard !== 'function') return true;
      return lm.sharesCard(a, b) !== false;
    } catch { return true; }
  };
  const budgetOf = () => {
    if (deps.budget) return deps.budget;
    try { return require('./budget').getBudget(); } catch { return null; }
  };
  // the per-link transfer engine (receiver/sender); injected by tests, passed by the wiring (ctx.transfers wins for one call)
  const transfersOf = (ctx) => {
    try { const t = (ctx && ctx.transfers) || (typeof deps.transfers === 'function' ? deps.transfers() : deps.transfers); return t || null; } catch { return null; }
  };
  // The request file of a task is named in its row (input_file_id), so a task recovered at boot removes it too. The engine of the call
  // that brought the file is kept (ctx.transfers), for a removal that happens later, outside any call.
  let lastTransfers = null;
  const trOf = (ctx) => { const t = transfersOf(ctx) || lastTransfers; if (t) lastTransfers = t; return t; };
  const removeInputFile = (fileId, ctx) => {
    if (!HEX32.test(String(fileId))) return;
    try { const t = trOf(ctx); if (t && t.receiver && typeof t.receiver.remove === 'function') t.receiver.remove(fileId, { purpose: 'model-request', anyGeneration: true }); } catch { /* the engine expires it */ }
  };
  /** The same budgeted send as the messenger's sendFile: agent '_files' (rpm and concurrent checks skip it), reserved before anything goes
   *  out, settled when the other side's end answered, released when the transfer failed. */
  async function sendBudgeted(tr, { name, bytes, rpc, sendChunk }, signal) {
    const bg = budgetOf();
    let res = null;
    try { res = bg ? bg.reserve({ linkId, agent: '_files', estTokens: 1, estCost: 0, paid: false, estGpuMs: 0, estBytes: bytes.length }) : null; } catch { res = null; }
    if (!res || res.ok !== true || !res.handle) { const e = new Error('link budget'); e.code = 'quota'; throw e; }
    let out;
    try { out = await tr.sender.send({ name, bytes, rpc, sendChunk, signal }, { signal }); }
    catch (e) { try { bg.release(res.handle); } catch { /* the budget sweeps what is left */ } throw e; }
    try { bg.settle(res.handle, { bytes: bytes.length }); } catch { /* ignore */ }
    return out;
  }
  /** Removes the request file of an ended task (and forgets it in the row). */
  function dropInput(id) {
    if (!db) return;
    const r = rowOf(id);
    if (!r || !r.input_file_id) return;
    removeInputFile(r.input_file_id);
    db.prepare('UPDATE model_tasks SET input_file_id = NULL, input_sha256 = NULL WHERE task_id = ?').run(id);
  }
  /** Ended tasks (also those ended by restart recovery) whose request file is still named: remove it. */
  function sweepInputs(ctx) {
    if (!db) return;
    if (!trOf(ctx)) return;
    for (const r of db.prepare(`SELECT task_id FROM model_tasks WHERE link_id = ? AND input_file_id IS NOT NULL AND state IN ('completed','failed','canceled','rejected')`).all(linkId)) dropInput(r.task_id);
  }
  const startTimer = (fn, ms) => {
    if (typeof deps.setTimer === 'function') return deps.setTimer(fn, ms);
    const h = setTimeout(fn, ms);
    if (h && h.unref) h.unref();
    return h;
  };
  const stopTimer = (h) => {
    if (!h) return;
    try { if (typeof h.cancel === 'function') h.cancel(); else clearTimeout(h); } catch { /* ignore */ }
  };

  let db = null;
  let session = null;
  let ticker = null;
  const timers = new Map();        // task id -> run-limit timer
  const controllers = new Map();   // task id -> AbortController of the running inference
  const reservations = new Map();  // task id -> budget handle (settled exactly once)
  const admitting = new Set();     // task ids whose first answer is the RPC reply (no status notification)
  const stamps = new Map();        // model id -> rpm window (receipt times of its calls on this link)

  const file = () => path.join(dataDir, 'net', 'tasks.db');
  function open() {
    if (db) return db;
    if (!dataDir) return null;
    const Database = require('better-sqlite3');
    fs.mkdirSync(path.dirname(file()), { recursive: true, mode: 0o700 });
    db = new Database(file());
    try { fs.chmodSync(file(), 0o600); } catch { /* best effort */ }
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.pragma('busy_timeout = 5000');
    db.exec(`CREATE TABLE IF NOT EXISTS model_tasks (
      task_id TEXT PRIMARY KEY, link_id TEXT NOT NULL, share_id TEXT NOT NULL, caller TEXT NOT NULL, agent TEXT NOT NULL, context_id TEXT,
      turn_id TEXT, step INTEGER NOT NULL, digest TEXT NOT NULL, model TEXT NOT NULL, state TEXT NOT NULL, substate TEXT, reason TEXT,
      queue_deadline INTEGER, run_deadline INTEGER, result_json TEXT, usage_json TEXT, request_json TEXT,
      est_tokens INTEGER NOT NULL DEFAULT 0, tokens INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      input_file_id TEXT, input_sha256 TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS model_tasks_step ON model_tasks(link_id, caller, turn_id, step);
    CREATE INDEX IF NOT EXISTS model_tasks_state ON model_tasks(state, model);`);
    // a table made before request files existed lacks the input columns
    const have = new Set(db.prepare('PRAGMA table_info(model_tasks)').all().map((c) => c.name));
    if (!have.has('input_file_id')) db.exec('ALTER TABLE model_tasks ADD COLUMN input_file_id TEXT');
    if (!have.has('input_sha256')) db.exec('ALTER TABLE model_tasks ADD COLUMN input_sha256 TEXT');
    // Restart recovery runs ONCE per process and database, before any dispatch (never when another link's serve object opens: the rows
    // of other links are live then). Whatever was working cannot be continued by this process; waiting work expires with the reboot
    // (protocol: queue_timeout; its request is not resumed).
    const key = path.resolve(file());
    if (!recovered.has(key)) {
      recovered.add(key);
      const t = now();
      // a result transfer that did not finish before the restart: the caller may or may not have the file (ruling 4)
      db.prepare(`UPDATE model_tasks SET state='failed', substate=NULL, reason='outcome_unknown', request_json=NULL, updated_at=? WHERE state='working' AND substate='sending'`).run(t);
      db.prepare(`UPDATE model_tasks SET state='failed', substate=NULL, reason='callee_restarted', request_json=NULL, updated_at=? WHERE state='working' OR (state='submitted' AND substate='admitted')`).run(t);
      db.prepare(`UPDATE model_tasks SET state='failed', substate=NULL, reason='queue_timeout', queue_deadline=NULL, request_json=NULL, updated_at=? WHERE state='submitted' AND substate='queued'`).run(t);
    }
    return db;
  }
  const rowOf = (id) => (db && typeof id === 'string' ? db.prepare('SELECT * FROM model_tasks WHERE task_id = ?').get(id) : null);

  // ---- models2 sessions (registry is module-level: the caps count every link) ----
  const mySessions = () => [...sessions.values()].filter((e) => e.linkId === linkId);
  function closeSession(e, why) {
    if (!e || e.closed) return false;
    e.closed = true;
    sessions.delete(e.key);
    stopTimer(e.idle); stopTimer(e.grace); e.idle = null; e.grace = null;
    if (e.impl) { try { e.impl.close(); } catch { /* ignore */ } }
    say(`model session closed: ${/^[a-z_]{1,24}$/.test(why) ? why : 'closed'}`);
    return true;
  }
  /** Idle clock: runs while no step is admitted or running. */
  function armIdle(e) {
    if (e.closed) return;
    stopTimer(e.idle); e.idle = null;
    if (e.pending) return;
    e.idle = startTimer(() => { e.idle = null; closeSession(e, 'idle'); }, SESSION_IDLE_MS);
  }
  /** A session whose link left 'active' or whose model is no longer shared is closed (called at each step and by the dispatcher pass). */
  function sweepSessions() {
    const es = mySessions();
    if (!es.length) return;
    const ok = !!activeLink();
    const share = ok ? shareOf() : null;
    for (const e of es) if (!ok || !sharedIds(share).includes(e.model)) closeSession(e, 'unshared');
  }
  /** A step of a session ended (finish): the open step must have completed, a later step must not have failed or been canceled. */
  function endSessionStep(sref, cur, state) {
    const e = sessions.get(skey(linkId, cur.caller, sref.id));
    if (!e) return;
    e.pending = null;
    if (sref.open ? state !== 'completed' : (state === 'failed' || state === 'canceled')) closeSession(e, 'step_ended');
    else armIdle(e);
  }

  // ---- the share ----
  const activeLink = () => {
    try { const l = sharesLib().getLink(linkId); return l && l.state === 'active' ? l : null; } catch { return null; }
  };
  const shareOf = () => { try { return sharesLib().sharesOf(linkId) || null; } catch { return null; } };
  const sharedIds = (share) => (share && Array.isArray(share.models) ? share.models.filter(shareableId) : []);
  function modelLimits(share, id) {
    let e = {};
    try { if (typeof sharesLib().modelLimitsFor === 'function') e = sharesLib().modelLimitsFor(share, id) || {}; } catch { e = {}; }
    if (!e || (e.concurrent === undefined && e.tokensPerDay === undefined && e.rpm === undefined && e.queueMax === undefined)) {
      const raw = share && isObj(share.modelLimits) && isObj(share.modelLimits[id]) ? share.modelLimits[id] : {};
      e = raw;
    }
    return {
      concurrent: Number.isInteger(e.concurrent) && e.concurrent >= 1 ? e.concurrent : 1,
      tokensPerDay: Number.isInteger(e.tokensPerDay) && e.tokensPerDay >= 0 ? e.tokensPerDay : 2000000,
      // a worker's tool loop makes one call per step: the per-model rpm and queue are their own, not the share's agent-request limits
      rpm: Number.isInteger(e.rpm) && e.rpm >= 1 ? e.rpm : 30,
      queueMax: Number.isInteger(e.queueMax) && e.queueMax >= 0 ? e.queueMax : 3,
    };
  }

  /** The rpc layer asks this at receipt, before the model is known: a cheap per-link receipt counter (240 a minute) that bounds a flood
   *  of invalid or not_found calls. The rpm per model is taken in modelsChat, after the duplicate check. */
  const receipts = [];
  function takeRate() {
    const t = now();
    while (receipts.length && t - receipts[0] >= 60000) receipts.shift();
    if (receipts.length >= RECEIPT_RPM) return false;
    receipts.push(t);
    return true;
  }
  /** rpm per model (rolling 60 s): true = counted and allowed. */
  function takeModelRate(model, share) {
    const t = now();
    const w = (stamps.get(model) || []).filter((x) => t - x < 60000);
    stamps.set(model, w);
    if (w.length >= modelLimits(share, model).rpm) return false;
    w.push(t);
    return true;
  }

  // ---- models.list ----
  async function modelsList(params = {}) {
    if (!activeLink()) return { error: 'unavailable' };
    const share = shareOf();
    let listed = null;
    try { const l = await listModelsFn(); listed = Array.isArray(l) ? new Set(l.map((x) => (typeof x === 'string' ? x : x && x.id)).filter(Boolean)) : null; } catch { listed = null; }
    const ids_ = listed ? [...new Set(sharedIds(share))].filter((id) => listed.has(id)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : [];
    const rest = params.after === undefined ? ids_ : ids_.filter((id) => id > params.after);
    const page = rest.slice(0, PAGE);
    const models = page.map((id) => {
      let info = {};
      try { info = (typeof deps.modelInfo === 'function' ? deps.modelInfo(id) : null) || {}; } catch { info = {}; }
      return {
        id,
        contextWindow: nonNegInt(info.contextWindow) ? info.contextWindow : 0,
        tools: info.tools === false ? false : true,
        vision: info.vision === true,
        loaded: false,
        swapMs: 0,
      };
    });
    const result = { models };
    if (rest.length > PAGE) result.next = page[page.length - 1];
    return { result };
  }

  // ---- task objects ----
  function taskObject(r, withArtifacts) {
    const metadata = {};
    if (r.state === 'submitted' && (r.substate === 'queued' || r.substate === 'admitted')) metadata.substate = r.substate;
    const pos = queuePos(r);
    if (pos) metadata.queuePos = pos;
    if (typeof r.reason === 'string' && KID.test(r.reason)) metadata.reason = r.reason;
    const u = jparse(r.usage_json);
    if (u && Number.isFinite(u.inputTokens) && Number.isFinite(u.outputTokens)) metadata.usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens };
    const out = { id: r.task_id, contextId: r.context_id, status: { state: wireState(r.state) }, metadata };
    if (withArtifacts && r.state === 'completed') {
      const res = jparse(r.result_json);
      if (res && Array.isArray(res.parts) && res.parts.length) out.artifacts = [{ artifactId: r.task_id, parts: res.parts }];
    }
    return out;
  }
  function queuePos(r) {
    if (!(r.state === 'submitted' && r.substate === 'queued')) return 0;
    // only this link's queue for this model (another link's load is not shown)
    return db.prepare(`SELECT COUNT(*) AS n FROM model_tasks WHERE link_id = ? AND model = ? AND state='submitted' AND substate='queued' AND rowid <= (SELECT rowid FROM model_tasks WHERE task_id = ?)`).get(r.link_id, r.model, r.task_id).n;
  }

  // ---- notifications (best effort: the caller learns the result through GetTask whatever happens here) ----
  function liveSession(route) {
    const s = session;
    if (!s || s.phase !== 'ready') return null;
    const l = activeLink();
    if (!l) return null;
    try { const j = journal.get(linkId); if (!j || j.generation !== route.generation) return null; } catch { return null; }
    return s;
  }
  function sendStatus(r) {
    try {
      if (admitting.has(r.task_id) || !journal) return;
      const route = journal.getRoute(r.task_id);
      if (!route) return;
      const s = liveSession(route);
      if (!s || typeof s.notifyStored !== 'function') return;
      const revision = journal.bumpRevision(r.task_id);
      const t = taskObject(r, false);
      s.notifyStored('x_maestro/tasks.update', { requestId: route.request_id, revision, event: { statusUpdate: {
        taskId: r.task_id, contextId: r.context_id, status: t.status, ...(Object.keys(t.metadata).length ? { metadata: t.metadata } : {}) } } }, { lane: 1 });
    } catch { say('model task update not sent'); }   // never the task's text
  }
  // Deltas of a task must stay an unbroken prefix of its answer (the receiver only adds the missing tail when what it got is a prefix):
  // once one delta is not sent (refused, thrown, no session) or the session is gone, this task sends no more deltas. The final result is unaffected.
  const deltasOff = new Set();   // task ids
  function stopAllDeltas() { for (const id of controllers.keys()) deltasOff.add(id); }
  function sendDelta(r, text) {
    if (!text || !journal || deltasOff.has(r.task_id)) return;
    try {
      const route = journal.getRoute(r.task_id);
      const s = route ? liveSession(route) : null;
      if (!s || typeof s.notify !== 'function') { deltasOff.add(r.task_id); return; }
      for (let at = 0; at < text.length; at += 2048) {
        const piece = text.slice(at, at + 2048);
        // lane 2, unstored: refused or dropped under pressure is fine, the final result is complete in GetTask
        const ok = s.notify('x_maestro/tasks.update', { requestId: route.request_id, revision: route.revision, event: { artifactUpdate: {
          taskId: r.task_id, contextId: r.context_id, artifact: { artifactId: r.task_id, parts: [{ text: piece }] }, append: true, lastChunk: false } } }, { lane: 2, live: r.task_id });
        if (ok !== true) { deltasOff.add(r.task_id); return; }
      }
    } catch { deltasOff.add(r.task_id); }
  }

  // ---- state changes ----
  function update(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE model_tasks SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE task_id = ?`).run(...keys.map((k) => fields[k]), now(), id);
    return rowOf(id);
  }
  function settle(id, usage, release) {
    const h = reservations.get(id);
    if (!h) return;
    reservations.delete(id);
    const b = budgetOf();
    try {
      if (release && b && typeof b.release === 'function') b.release(h);
      else if (b) b.settle(h, usage && typeof usage === 'object' ? usage : {});
    } catch { /* the budget recovers open reservations itself */ }
  }
  /** Move a task to a terminal state, exactly once. The result (if any) is stored in the same write as the state: persisted before the status goes out. */
  function finish(id, state, { reason: why = null, result = null, usage = null, ran = true } = {}) {
    let reason = why;
    const cur = rowOf(id);
    if (!cur || TERMINAL.has(cur.state)) return cur;
    // Ended from outside (cancel, timeout, link loss) while a call ran: book what it was seen to use, and freeze those numbers so the
    // ledger row run() books afterwards is the same.
    const sref = (jparse(cur.request_json) || {}).session || null;
    if (ran && !usage) { const o = observed.get(id); if (o) { o.frozen = true; usage = usageOf(cur.model, o); } }
    // Ended while its answer file was being sent (canceled, timed out, stopped): the caller may or may not have the file, so the end is
    // failed outcome_unknown whatever stopped it. The controller's abort below stops the transfer (the sender gets its signal).
    if (cur.substate === 'sending' && state !== 'completed') { state = 'failed'; reason = 'outcome_unknown'; }
    const tokens = ran && usage && Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens) ? usage.inputTokens + usage.outputTokens : (ran ? cur.est_tokens : 0);
    const r = update(id, { state, substate: null, reason, queue_deadline: null, request_json: null,
      ...(result ? { result_json: JSON.stringify(result) } : {}), ...(usage ? { usage_json: JSON.stringify(usage) } : {}), tokens });
    const h = timers.get(id); if (h) { stopTimer(h); timers.delete(id); }
    const ac = controllers.get(id); if (ac) { controllers.delete(id); try { ac.abort(); } catch { /* ignore */ } }
    deltasOff.delete(id);
    dropInput(id);
    if (sref) endSessionStep(sref, cur, state);
    settle(id, usage && Number.isFinite(usage.inputTokens) ? usage : null, !ran);
    sendStatus(r);
    setImmediate(() => { try { tick(); } catch { /* ignore */ } });
    return r;
  }

  // ---- the gate: owner first, per-model cap, limits ----
  const dayStart = () => { const d = new Date(now()); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const runningOf = (model) => db.prepare(`SELECT COUNT(*) AS n FROM model_tasks WHERE state='working' AND model = ?`).get(model).n;
  function tokensToday(model, exceptId) {
    return db.prepare(`SELECT COALESCE(SUM(COALESCE(tokens, est_tokens)), 0) AS n FROM model_tasks WHERE link_id = ? AND model = ? AND created_at >= ? AND task_id <> ? AND state <> 'rejected'`)
      .get(linkId, model, dayStart(), exceptId).n;
  }

  /** Try to start a submitted task. 'started' | 'blocked' (stays queued) | 'ended' (it is now terminal). */
  function consider(r) {
    if (!activeLink()) { finish(r.task_id, 'failed', { reason: 'link_not_active', ran: false }); return 'ended'; }
    const share = shareOf();
    if (!sharedIds(share).includes(r.model)) { finish(r.task_id, 'failed', { reason: 'not_shared', ran: false }); return 'ended'; }   // again at dispatch
    // the request file must still be there (a restart or an expiry may have removed it): the request cannot be run again (ruling 4)
    if (r.input_file_id) {
      let buf = null;
      try { const t = trOf(); buf = t && t.receiver ? t.receiver.read(r.input_file_id, r.input_sha256, { purpose: 'model-request' }) : null; } catch { buf = null; }
      if (!Buffer.isBuffer(buf)) { finish(r.task_id, 'failed', { reason: 'callee_restarted', ran: false }); return 'ended'; }
    }
    const lim = modelLimits(share, r.model);
    // Owner first: the in-flight count is the install's OWN requests only (a request that serves a linked task is marked when it
    // begins: lib/local-inflight ownCountFor). A counter that fails blocks: the task stays queued.
    const provider = providerOf(r.model);
    let local = 0;
    try {
      if (provider === 'local') {
        // the local proxy: only requests that share a graphics card with the asked model count
        const asked = String(r.model).slice(provider.length + 1);
        local = Number(inflight(provider, (m) => sharesCardFn(m, asked))) || 0;
      } else {
        local = Number(inflight(provider)) || 0;
      }
    } catch { return 'blocked'; }
    if (local > 0) return 'blocked';
    if (runningOf(r.model) >= lim.concurrent) return 'blocked';
    if (tokensToday(r.model, r.task_id) + r.est_tokens > lim.tokensPerDay) { finish(r.task_id, 'rejected', { reason: 'quota', ran: false }); return 'ended'; }
    const b = budgetOf();
    let res = null;
    const reqj = jparse(r.request_json);
    // always an estimate of the INLINE request's bytes (0 for a file request, whose bytes were reserved at files.begin): a share with
    // bytesPerDay refuses a reservation without any number (bad-estimate), and 0 is a number
    const estBytes = reqj && Number.isSafeInteger(reqj.estBytes) ? reqj.estBytes : (reqj && Number.isSafeInteger(reqj.inputBytes) ? reqj.inputBytes : 1);
    try { const paid = PAID_PROVIDERS.includes(providerOf(r.model));
      const estCost = paid ? reserveCost(r.model, Math.max(1, r.est_tokens), reqj && Number.isFinite(reqj.maxTokens) ? reqj.maxTokens : 0) : 0;
      res = b ? b.reserve({ linkId, agent: AGENT, model: r.model, estTokens: Math.max(1, r.est_tokens), estCost, paid, estBytes }) : null; } catch { res = null; }
    if (!res || res.ok !== true || !res.handle) {
      const code = String((res && (res.code || res.reason)) || '');
      // One request alone above the whole daily cost limit: the reason carries both amounts (budget.overLimitReason), so the asking side can say them
      let over = null;
      if (res && code === 'estimate-over-limit' && Number.isFinite(res.estimate) && Number.isFinite(res.limit)) { try { over = require('./budget').overLimitReason(res.estimate, res.limit, { model: true }); } catch { over = null; } }
      if (over) { try { const b2 = require('./budget'); say(`${r.model}: ${b2.overLimitWords(b2.parseOverLimit(over))}`); } catch { /* the refusal still goes out */ } }
      finish(r.task_id, 'rejected', { reason: over || (!res ? 'busy' : (/^(concurrent|rate)/.test(code) ? 'busy' : 'quota')), ran: false });
      return 'ended';
    }
    reservations.set(r.task_id, res.handle);
    const t = now();
    // ONE absolute deadline, fixed at admission; the run timer is what remains of it, never more
    const deadline = r.queue_deadline != null ? r.queue_deadline : (r.created_at || t) + QUEUE_WAIT_MS;
    const remaining = deadline - t;
    if (remaining <= 0) { finish(r.task_id, 'failed', { reason: 'queue_timeout', ran: false }); return 'ended'; }
    const w = update(r.task_id, { state: 'working', substate: null, queue_deadline: null, run_deadline: deadline });
    timers.set(r.task_id, startTimer(() => { finish(r.task_id, 'failed', { reason: 'run_timeout' }); }, remaining));
    sendStatus(w);
    run(w).catch(() => { finish(r.task_id, 'failed', { reason: 'model_failed' }); });
    return 'started';
  }

  /** One dispatcher pass for this link's queued tasks (oldest first). */
  function tick() {
    if (!db) return;
    stopTimer(ticker); ticker = null;
    try { sweepInputs(); } catch { /* next pass */ }
    try { sweepSessions(); } catch { /* next pass */ }
    const t = now();
    for (const r of db.prepare(`SELECT * FROM model_tasks WHERE link_id = ? AND state='submitted' AND substate='queued' ORDER BY rowid`).all(linkId)) {
      if (r.queue_deadline != null && r.queue_deadline <= t) { finish(r.task_id, 'failed', { reason: 'queue_timeout', ran: false }); continue; }
      // a blocked head blocks later tasks of its own model only
      consider(r);
    }
    ensureTicker();
  }
  function ensureTicker() {
    if (ticker || !db) return;
    const q = db.prepare(`SELECT COUNT(*) AS n, MIN(queue_deadline) AS next FROM model_tasks WHERE link_id = ? AND state='submitted' AND substate='queued'`).get(linkId);
    if (!q.n) return;
    // wake at the nearest queue deadline when it is sooner than the regular pass
    const wait = q.next != null ? Math.min(TICK_MS, Math.max(10, q.next - now())) : TICK_MS;
    ticker = startTimer(() => { try { tick(); } catch { ticker = null; } }, wait);
  }

  // ---- the inference ----
  async function run(r) {
    const id = r.task_id;
    const req = jparse(r.request_json);
    if (!req) { finish(id, 'failed', { reason: 'lost_request' }); return; }
    const ac = new AbortController();
    controllers.set(id, ac);
    let text = '';
    const calls = [];     // by stream index
    let usage = null;
    const sref = req.session || null;
    const sEntry = sref ? sessions.get(skey(linkId, r.caller, sref.id)) || null : null;
    if (sref && !sEntry) { finish(id, 'failed', { reason: 'session_gone' }); return; }
    const viaClaude = providerOf(r.model) === 'claude-sdk' || providerOf(r.model) === 'codex-cli';   // both: subscription, no tool of this side runs
    const subChatFn = providerOf(r.model) === 'codex-cli' ? codexChatFn : claudeChatFn;
    // ONE ledger row per dispatched call, on every end path (success, capture, cancel, timeout, link loss, provider error)
    const obs = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: null, chars: 0, estIn: Math.max(1, (r.est_tokens || 1) - (Number.isFinite(req.maxTokens) ? req.maxTokens : 0)), frozen: false };
    observed.set(id, obs);
    let booked = false;
    const bookEnd = (ok) => { if (booked) return; booked = true; bookUse(r.model, usageOf(r.model, obs), ok); };
    let okEnd = false;
    try {
      if (viaClaude) {
        let res;
        try {
          const callArgs = { model: r.model, messages: toOpenAIMessages(req.messages), tools: toOpenAITools(req.tools), system: '', maxTokens: req.maxTokens,
            signal: ac.signal, linkId, onDelta: (t) => { if (typeof t === 'string') obs.chars += t.length; if (!ac.signal.aborted) sendDelta(r, t); }, onUsage: (u, c) => absorb(obs, u, c) };
          if (sEntry) {
            if (!sEntry.impl) {
              const impl = await sessionFactory({ model: r.model, tools: callArgs.tools, system: '', maxTokens: req.maxTokens, linkId });
              if (sEntry.closed) { try { impl.close(); } catch { /* ignore */ } throw new Error('session closed'); }
              sEntry.impl = impl;
            }
            res = await sEntry.impl.step({ messages: callArgs.messages, signal: ac.signal, onDelta: callArgs.onDelta, onUsage: callArgs.onUsage });
          } else res = await subChatFn(callArgs);
        } catch (e) { absorb(obs, e && e.usage, e && e.costUsd); throw e; }
        if (sEntry) {
          // the session's cost is cumulative: sEntry.booked = the sum booked so far for the session (estimates included), providerTotal = the
          // last cumulative total seen. A step with a total books max(0, total - booked) and sets booked = total; a step without one (it
          // ended on tool calls) books its estimate, which is added to booked below.
          absorb(obs, res && res.usage, undefined);
          const total = Number.isFinite(res && res.costTotal) ? res.costTotal : (Number.isFinite(res && res.costUsd) ? res.costUsd : null);
          if (total !== null) { obs.costUsd = Math.max(0, total - sEntry.booked); sEntry.booked = Math.max(sEntry.booked, total); sEntry.providerTotal = total; }   // never lower: no cost is booked twice
        } else absorb(obs, res && res.usage, res && res.costUsd);
        if (ac.signal.aborted) return;
        obs.final = true;   // claudeChat returned its final result (a normal end or a capture): the observed usage is complete
        text = String(res.text || '');
        for (const c of res.calls || []) calls.push({ id: c.callId, name: c.name, args: JSON.stringify(c.args || {}) });
        usage = usageOf(r.model, obs) || { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: null };
        if (sEntry && Number.isFinite(usage && usage.inputTokens)) sEntry.lastInput = usage.inputTokens;
        if (sEntry && !Number.isFinite(res && res.costTotal) && !Number.isFinite(res && res.costUsd) && Number.isFinite(usage.costUsd)) sEntry.booked += usage.costUsd;
        bookEnd(true); okEnd = true;
        usage = Object.assign({}, usage, { costUsd: usage.costUsd == null ? 0 : usage.costUsd });
      } else {
      const it = chat({ messages: toOpenAIMessages(req.messages), model: r.model, tools: toOpenAITools(req.tools), maxTokens: req.maxTokens, signal: ac.signal });
      for await (const chunk of it) {
        if (ac.signal.aborted) return;
        if (chunk && chunk.usage && Number.isFinite(chunk.usage.prompt_tokens) && Number.isFinite(chunk.usage.completion_tokens)) {
          usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens, costUsd: 0 };
          absorb(obs, usage, Number.isFinite(chunk.usage.cost) ? chunk.usage.cost : undefined);   // a cost the provider reported (provisional until the stream completes)
        }
        const d = chunk && Array.isArray(chunk.choices) && chunk.choices[0] ? chunk.choices[0].delta : null;
        if (!d) continue;
        if (typeof d.content === 'string' && d.content) { text += d.content; obs.chars += d.content.length; sendDelta(r, d.content); }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const i = Number.isInteger(tc.index) ? tc.index : 0;
            const c = calls[i] || (calls[i] = { id: '', name: '', args: '' });
            if (typeof tc.id === 'string' && tc.id) c.id = tc.id;
            if (tc.function) {
              if (typeof tc.function.name === 'string') c.name += tc.function.name;
              if (typeof tc.function.arguments === 'string') c.args += tc.function.arguments;
            }
          }
        }
      }
      // here only after the stream loop ended without an error (an abort mid-stream returned, a throw went to the catch):
      // the provider's final usage, if it arrived, is the complete count
      if (usage && !ac.signal.aborted) obs.final = true;
      if (usage) {
        // a finite cost the provider reported wins over a local estimate
        const u2 = usageOf(r.model, obs);
        usage.costUsd = PAID_PROVIDERS.includes(providerOf(r.model)) ? (u2 && Number.isFinite(u2.costUsd) ? u2.costUsd : reserveCost(r.model, usage.inputTokens, Math.max(1, usage.outputTokens))) : 0;
      }
      if (!ac.signal.aborted) { bookEnd(true); okEnd = true; }
      }
    } catch (e) {
      if (ac.signal.aborted) return;   // canceled or timed out: already finished; the finally books the row
      finish(id, 'failed', { reason: 'model_failed' });
      return;
    } finally {
      if (!booked) bookEnd(okEnd);
      observed.delete(id);
    }
    if (ac.signal.aborted) return;
    // the result: text parts (at most 8192 bytes each, decision 44), then the tool calls as one data part
    const parts = splitText(text).map((t) => ({ text: t }));
    const outCalls = [];
    calls.forEach((c, i) => {
      if (!c || !KID.test(c.name)) return;
      let args = {};
      try { const p = c.args ? JSON.parse(c.args) : {}; args = isObj(p) ? p : { value: p }; } catch { args = {}; }
      outCalls.push({ callId: KID.test(c.id) ? c.id : `call_${i}`, name: c.name, args });
    });
    if (outCalls.length) parts.push({ data: { calls: outCalls } });
    if (sEntry) {
      sEntry.outstanding = outCalls.map((c) => c.callId);
      if (sref.open) parts.push({ data: { session: { id: sEntry.id } } });
    }
    if (!parts.length) parts.push({ text: '' });
    const probe = taskObject(Object.assign({}, rowOf(id), { state: 'completed', result_json: JSON.stringify({ parts }) }), true);
    if (bodySize(probe) > MAX_BODY) {
      // an answer that does not fit one frame travels to the caller as a "model-result" file when it asked for that (ruling 3)
      if (req.resultByFile !== true) { finish(id, 'failed', { reason: 'result_too_large', usage }); return; }
      const payload = Buffer.from(JSON.stringify({ text, calls: outCalls, ...(sEntry && sref.open ? { session: { id: sEntry.id } } : {}) }), 'utf8');
      const tr = transfersOf();
      if (payload.length > MAX_FILE) { finish(id, 'failed', { reason: 'result_too_large', usage }); return; }
      if (!tr || !tr.sender || typeof tr.sender.send !== 'function') { finish(id, 'failed', { reason: 'outcome_unknown', usage }); return; }
      let sent = null;
      try {
        update(id, { substate: 'sending' });
        const wire = tr.wire;   // the wiring's rpc and sendChunk for the link's current session; without them nothing is sent
        if (!wire || typeof wire.rpc !== 'function' || typeof wire.sendChunk !== 'function') throw new Error('no wire');
        // the signal ends the transfer when the task is canceled, times out or is stopped meanwhile (finish aborts the controller)
        sent = await sendBudgeted(tr, { name: 'model-result', bytes: payload, rpc: wire.rpc, sendChunk: wire.sendChunk }, ac.signal);
      } catch { sent = null; }
      if (ac.signal.aborted) return;   // canceled or timed out meanwhile: already finished (failed outcome_unknown)
      if (!sent || typeof sent.fileId !== 'string' || !HEX32.test(sent.fileId) || !HEX64.test(String(sent.sha256))) { finish(id, 'failed', { reason: 'outcome_unknown', usage }); return; }
      const fparts = [{ data: { fileId: sent.fileId, sha256: sent.sha256 } }];
      finish(id, 'completed', { result: { parts: fparts }, usage });
      return;
    }
    finish(id, 'completed', { result: { parts }, usage });
  }

  // ---- models.chat ----
  /** Every refusal of a models.chat that names an input file removes that file (duplicate, conflict, not_found, parse failure, busy, quota,
   *  rejected...); only a task that was admitted and is still alive keeps it (its row names it, it is removed when the task ends). */
  async function modelsChat(params, ctx = {}) {
    if (ctx && ctx.transfers) lastTransfers = ctx.transfers;
    const fid = params && isObj(params.input) ? params.input.fileId : undefined;
    const st = { admitted: false };   // a row of this call now names the file: the task's own end removes it
    let out;
    try { out = await chatAdmit(params, ctx, st); } catch (e) { if (fid !== undefined && !st.admitted) removeInputFile(fid, ctx); throw e; }
    if (fid !== undefined && !st.admitted) {
      // refused (or a duplicate): the file goes, unless the task that answers is still holding this very file
      let keeps = false;
      try { const t = out && out.result && out.result.task; const row = t ? rowOf(t.id) : null; keeps = !!row && row.input_file_id === fid; } catch { keeps = false; }
      if (!keeps) removeInputFile(fid, ctx);
    }
    try { sweepInputs(ctx); } catch { /* next time */ }
    if (out && out.error) say(`models.chat refused: ${out.error}${out.reason ? ` (${out.reason})` : ''}`);
    return out;
  }
  async function chatAdmit(params, ctx, st) {
    if (!activeLink()) return { error: 'unavailable' };
    if (!open()) return { error: 'unavailable' };
    sweepSessions();
    const share = shareOf();
    // exactly a shared, shareable id: never 'auto', an alias or a fallback (case 100); one answer for "not shared" and "not a model id"
    if (!MODEL_RE.test(params.model) || !sharedIds(share).includes(params.model)) return { error: 'not_found' };
    const digest = digestOf({ model: params.model, caller: params.caller, turn: params.turn, step: params.step,
      ...(params.input ? { input: { sha256: params.input.sha256 } } : { messages: params.messages }),
      tools: params.tools || [], maxTokens: params.maxTokens, deadlineMs: params.deadlineMs === undefined ? null : params.deadlineMs,
      ...(params.resultByFile === true ? { resultByFile: true } : {}), ...(params.session ? { session: params.session } : {}) });
    const dup = db.prepare('SELECT * FROM model_tasks WHERE link_id = ? AND caller = ? AND turn_id = ? AND step = ?').get(linkId, params.caller, params.turn, params.step);
    if (dup) return dup.digest === digest ? { result: { task: taskObject(dup, dup.state === 'completed') } } : { error: 'conflict' };   // the saved result stays (protocol: prior durable results are preserved)

    // the request file (ruling 2): read, checked like the inline form, before anything is counted or stored
    let messages = params.messages;
    let tools = params.tools || [];
    let inputBytes;
    let inputFileId;
    if (params.input) {
      const tr = transfersOf(ctx);
      let buf = null;
      try { buf = tr && tr.receiver ? tr.receiver.read(params.input.fileId, params.input.sha256, { purpose: 'model-request' }) : null; } catch { buf = null; }
      if (!Buffer.isBuffer(buf)) return { error: 'invalid_params', reason: 'input_file_not_found_or_digest_mismatch' };
      const parsed = parseRequestFile(buf);
      if (parsed.why) return { error: 'invalid_params', reason: 'input_file_' + parsed.why };
      messages = parsed.messages; tools = parsed.tools; inputBytes = buf.length; inputFileId = params.input.fileId;
    }

    // models2: a session belongs to a Claude model, to this link and to this caller (looked up by all three)
    let sref = null;   // { id, open? } as stored in the row
    let sEntry = null;
    if (params.session) {
      if (providerOf(params.model) !== 'claude-sdk') return { error: 'invalid_params', reason: 'sessions are only for Claude models' };
      if (ctx && Array.isArray(ctx.caps) && !ctx.caps.includes('models2')) return { error: 'invalid_params', reason: 'models2 not negotiated' };
      if (params.session.open) {
        if (mySessions().length >= SESSIONS_PER_LINK || sessions.size >= SESSIONS_TOTAL) return { error: 'busy', reason: 'sessions' };
        sref = { id: ids(), open: true };
      } else {
        sEntry = sessions.get(skey(linkId, params.caller, params.session.id)) || null;
        if (!sEntry || sEntry.model !== params.model) return { error: 'not_found', reason: 'session_unknown' };
        if (sEntry.pending) return { error: 'busy', reason: 'session_step_running' };
        if (!(params.step > sEntry.lastStep)) return { error: 'invalid_params', reason: 'session_step_order' };
        if (!tailShapeOk(messages)) return { error: 'invalid_params', reason: 'session_tail' };
        if (params.maxTokens !== sEntry.maxTokens) return { error: 'invalid_params', reason: 'session_max_tokens' };   // fixed when the session's query opened
        const answered = messages.filter((m) => m.role === 'tool').map((m) => m.callId);
        const outstanding = sEntry.outstanding || [];
        if (new Set(answered).size !== answered.length || answered.length !== outstanding.length || !outstanding.every((c) => answered.includes(c))) return { error: 'invalid_params', reason: 'session_tool_results' };
        sref = { id: sEntry.id };
      }
    }

    if (!takeModelRate(params.model, share)) return { error: 'busy' };   // before any row: this model's own rpm on this link

    const msgBytes = inputBytes !== undefined ? inputBytes : bytes(JSON.stringify(params.messages)) + bytes(JSON.stringify(params.tools || []));
    // a session step also carries the whole context the model already holds (the last step's input tokens), so the gates see all of it
    const estTokens = Math.ceil(msgBytes / 3) + params.maxTokens + (sEntry && !(sref && sref.open) && Number.isFinite(sEntry.lastInput) ? sEntry.lastInput : 0);
    // the INLINE request's bytes only: an uploaded request file was already reserved once, at files.begin (a file request books 0 here)
    const estBytes = inputBytes !== undefined ? 0 : bytes(JSON.stringify(params));
    const taskId = ids();
    const contextId = ids();
    const t = now();
    admitting.add(taskId);
    if (sref && sref.open) {
      sEntry = { key: skey(linkId, params.caller, sref.id), id: sref.id, linkId, caller: params.caller, model: params.model, impl: null, lastStep: params.step, pending: taskId,
        outstanding: null, maxTokens: params.maxTokens, lastInput: 0, booked: 0, providerTotal: 0, idle: null, grace: null, closed: false };
      sessions.set(sEntry.key, sEntry);
    } else if (sEntry) { sEntry.pending = taskId; sEntry.lastStep = params.step; stopTimer(sEntry.idle); sEntry.idle = null; }
    try {
      db.prepare(`INSERT INTO model_tasks (task_id, link_id, share_id, caller, agent, context_id, turn_id, step, digest, model, state, substate, queue_deadline, request_json, est_tokens, created_at, updated_at, input_file_id, input_sha256)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(taskId, linkId, SHARE_ID, params.caller, AGENT, contextId, params.turn, params.step, digest, params.model, 'submitted', 'admitted', t + Math.min(params.deadlineMs === undefined ? DEADLINE_DEFAULT_MS : params.deadlineMs, QUEUE_WAIT_MS),
          JSON.stringify({ messages, tools, maxTokens: params.maxTokens, ...(params.resultByFile === true ? { resultByFile: true } : {}), ...(sref ? { session: sref } : {}), estBytes }), estTokens, t, t, inputFileId === undefined ? null : inputFileId, inputFileId === undefined ? null : params.input.sha256);
      st.admitted = inputFileId !== undefined;
      try {
        journal.putContext(linkId, params.caller, contextId);
        journal.putRoute({ taskId, linkId, direction: 'serving', generation: ctx.generation, requestId: HEX32.test(String(ctx.rpcId || '')) ? ctx.rpcId : ids(),
          caller: params.caller, bootId, destination: null, contextId });
      } catch (err) {
        update(taskId, { state: 'failed', reason: 'internal_error', request_json: null });
        dropInput(taskId);
        throw err;
      }
      let row = rowOf(taskId);
      if (!TERMINAL.has(row.state)) {
        const verdict = consider(row);
        row = rowOf(taskId);
        if (verdict === 'blocked') {
          const queued = db.prepare(`SELECT COUNT(*) AS n FROM model_tasks WHERE link_id = ? AND model = ? AND state='submitted' AND substate='queued'`).get(linkId, params.model).n;
          const max = modelLimits(share, params.model).queueMax;
          if (queued >= max) row = finish(taskId, 'rejected', { reason: 'busy', ran: false });
          // the deadline was fixed at admission (caller's deadlineMs, default 60 s, at most 600 s) and is kept
          else row = update(taskId, { substate: 'queued' });
        }
      }
      return { result: { task: taskObject(row, false) } };
    } catch (err) {
      if (sEntry) { if (sref && sref.open) closeSession(sEntry, 'admit_failed'); else { sEntry.pending = null; armIdle(sEntry); } }
      throw err;
    } finally {
      // the next change of this task is a notification; the reply carries this one
      admitting.delete(taskId);
      ensureTicker();
    }
  }

  // ---- reads and cancel (GetTask / CancelTask for '_model' tasks) ----
  /** The row when it is ours and the caller's, else null. */
  function owned(id, caller) {
    if (!open()) return null;
    const r = rowOf(id);
    return r && r.link_id === linkId && r.caller === caller ? r : null;
  }
  const has = (id, caller) => !!owned(id, caller);

  function getTask(id, caller, ctx = {}) {
    const r = owned(id, caller);
    if (!r) return { error: 'not_found' };
    let mayRead = false;
    try {
      const route = journal.getRoute(id);
      const cur = Number.isSafeInteger(ctx.generation) ? ctx.generation : (journal.get(linkId) || {}).generation;
      mayRead = !!route && route.generation === cur && !!activeLink();
    } catch { mayRead = false; }
    const out = taskObject(r, mayRead);
    if (!mayRead && r.state === 'completed') out.metadata.reason = 'withheld';
    if (bodySize(out) > MAX_BODY) return { error: 'result_too_large' };
    return { result: out };
  }

  function cancel(id, caller) {
    const r = owned(id, caller);
    if (!r) return { error: 'not_found' };
    if (r.state === 'canceled') return { result: taskObject(r, false) };   // the same Task again
    if (TERMINAL.has(r.state)) return { error: 'wrong_state' };
    const was = r.state;
    // a request that was running may have used the model: its reservation is booked, not released
    const out = finish(id, 'canceled', { reason: 'canceled', ran: was === 'working' });
    return { result: taskObject(out, false) };
  }

  /** A paused or removed link, a reset or shutdown: fail everything of this link (queued and working; in-flight calls are aborted). */
  function stopAll(reason = 'link_stopped') {
    for (const e of mySessions()) closeSession(e, 'stopped');
    if (!db) return 0;
    const why = /^[a-z_]{1,40}$/.test(reason) ? reason : 'link_stopped';
    const rows = db.prepare(`SELECT task_id, state FROM model_tasks WHERE link_id = ? AND state IN ('submitted','working')`).all(linkId);
    for (const r of rows) finish(r.task_id, 'failed', { reason: why, ran: r.state === 'working' });
    return rows.length;
  }

  const setTimeoutFn = (e) => startTimer(() => { e.grace = null; closeSession(e, 'link_drop'); }, SESSION_GRACE_MS);
  /** models.session.close: closes the session (any state; asking again, or about an unknown id, is the same empty answer). */
  function sessionClose(params) {
    if (!activeLink()) return { error: 'unavailable' };
    for (const e of mySessions()) if (e.id === params.id) closeSession(e, 'closed_by_caller');
    return { result: {} };
  }

  const self = {
    validate, modelsList, modelsChat, sessionClose, takeRate, getTask, cancel, has, stopAll, tick,
    setSession(s) { if ((s || null) !== session) stopAllDeltas(); session = s || null;
      if (session) for (const e of mySessions()) { stopTimer(e.grace); e.grace = null; }   // the link is back: its sessions stay
      if (db || dataDir) { try { open(); sweepInputs(); ensureTicker(); } catch { /* later */ } } },
    clearSession() {   // the connection ended: its sessions wait for a reconnect, then close
      stopAllDeltas(); session = null;
      for (const e of mySessions()) { stopTimer(e.grace); e.grace = setTimeoutFn(e); }
    },
    close() {
      for (const e of mySessions()) closeSession(e, 'stopped');
      for (const h of timers.values()) stopTimer(h);
      timers.clear();
      for (const ac of controllers.values()) { try { ac.abort(); } catch { /* ignore */ } }
      controllers.clear();
      stopTimer(ticker); ticker = null;
      if (db) { try { db.close(); } catch { /* ignore */ } db = null; }
      const set = live.get(linkId); if (set) { set.delete(self); if (!set.size) live.delete(linkId); }
    },
  };
  if (typeof linkId === 'string' && linkId) { if (!live.has(linkId)) live.set(linkId, new Set()); live.get(linkId).add(self); }
  return self;
}

// The live serve objects by link, so a link's removal (or its leaving 'active') stops its model tasks without the message layer.
const live = new Map();   // linkId -> Set of serve objects
/** Fails the queued and working model tasks of one link and aborts its in-flight calls. Returns how many tasks it ended. */
function stopLinkModels(linkId, reason = 'link_removed') {
  let n = 0;
  for (const ms of [...(live.get(linkId) || [])]) { try { n += ms.stopAll(reason) || 0; } catch { /* the next one */ } }
  return n;
}
// Removal step 'model-tasks' (listed in lib/net/removal.js ORDER, right after 'tasks').
try { require('./removal').onRemove('model-tasks', (linkId) => { stopLinkModels(linkId, 'link_removed'); }); } catch { /* no removal registry */ }

/** Test hook: close every session of the process. */
function _resetSessions() { for (const e of [...sessions.values()]) { e.closed = true; try { if (e.impl) e.impl.close(); } catch { /* ignore */ } } sessions.clear(); }

module.exports = { _resetRecovery, _resetSessions, SESSION_IDLE_MS, SESSION_GRACE_MS, stopLinkModels, createModelServe, validate, splitText, toOpenAIMessages, toOpenAITools, digestOf, hasRemoteRef, shareableId, MODEL_RE, QUEUE_WAIT_MS, RUN_LIMIT_MS, AGENT, SHARE_ID };
