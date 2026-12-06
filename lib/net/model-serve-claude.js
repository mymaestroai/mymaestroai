'use strict';
/**
 * One shared-model call answered by this install's Claude subscription (claude-sdk/ ids), for lib/net/model-serve.js.
 *
 * The owner's ruling: this side runs ONLY the model call. The caller's tools run on the caller's side; here they are declared to the
 * model (one in-process MCP server, 'linked') but their handlers never run anything: the first tool_use the model makes is captured
 * and the query is aborted. This side exposes no built-in tool, no file, no shell. Every call is a FRESH query with an empty working
 * folder; settingSources [] and strict MCP keep home settings, CLAUDE.md, skills, hooks and MCP configs out. The sign-in is the app's
 * own (same config folder and environment as its Claude agents): nothing is copied, so token refreshes stay in the owner's folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const SERVER = 'linked';
const PREFIX = `mcp__${SERVER}__`;
const MAX_TURNS = 2;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const plainError = (m) => new Error(m);

/** The MCP tool name for one of the caller's tools; throws when it cannot be one. */
function mcpName(name) {
  const n = String(name);
  if (!/^[A-Za-z0-9_-]+$/.test(n) || (PREFIX + n).length > 64) throw plainError(`tool name not usable: ${n.slice(0, 40)}`);
  return PREFIX + n;
}

/** OpenAI-style messages (model-serve toOpenAIMessages) -> ONE user text, deterministic. */
function renderTranscript(messages) {
  const nameOf = new Map();
  const out = [];
  for (const m of messages || []) {
    if (!isObj(m)) continue;
    const content = typeof m.content === 'string' ? m.content : '';
    if (m.role === 'user') out.push(`[User]\n${content}`);
    else if (m.role === 'assistant') {
      if (content) out.push(`[Assistant]\n${content}`);
      for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const f = (c && c.function) || {};
        nameOf.set(c.id, f.name);
        out.push(`[Assistant called tool ${f.name} with ${typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments || {})}]`);
      }
    } else if (m.role === 'tool') {
      out.push(`[Tool result for ${nameOf.get(m.tool_call_id) || 'tool'} (call ${m.tool_call_id})]\n${content}`);
    } else if (m.role === 'system') out.push(`[System]\n${content}`);
  }
  out.push('[Now continue as the assistant: answer the user, and call one of the available tools if you need to.]');
  return out.join('\n\n');
}

const toErr = (e) => {
  const msg = String((e && e.message) || e || '').split('\n')[0].replace(/(?:\/[\w.@-]+){2,}/g, '').trim().slice(0, 200);
  return plainError(msg || 'claude call failed');
};

/** A sign-in failure of the client, whatever the exact words: matched case-insensitively against the error/result text. */
const SIGNIN_RE = /not logged in|run \/login|authenticat|oauth|unauthorized|\b401\b/i;
const isSignInError = (e) => SIGNIN_RE.test(String((e && e.message) || e || ''));

/** The owner's sign-in file, where lib/claude-auth.js looks: <CLAUDE_CONFIG_DIR or ~/.claude>/.credentials.json; null when no folder is known. */
function credFile(env) {
  const e = env || {};
  const dir = e.CLAUDE_CONFIG_DIR || (e.HOME ? path.join(e.HOME, '.claude') : null);
  return dir ? path.join(dir, '.credentials.json') : null;
}
/** True when a call can sign in: on darwin always (the sign-in may live in the macOS Keychain, which cannot be checked from here);
 *  otherwise a sign-in token in env, or the owner's sign-in file exists. (Only existence is checked; nothing is read.) */
function claudeSignedIn(env) {
  if (process.platform === 'darwin') return true;
  const e = env || {};
  if (e.CLAUDE_CODE_OAUTH_TOKEN) return true;
  const f = credFile(e);
  try { return !!f && fs.statSync(f).isFile(); } catch { return false; }
}

// Subscription only: every provider-selection and cloud-credential variable is removed from the child's environment.
const PROVIDER_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_VERTEX_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUD_ML_REGION'];
const PROVIDER_ENV_RE = /^(AWS_|ANTHROPIC_(BEDROCK|VERTEX|FOUNDRY)|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_)/;
function scrubProviderEnv(env) {
  for (const k of Object.keys(env)) if (PROVIDER_ENV.includes(k) || PROVIDER_ENV_RE.test(k)) delete env[k];
  return env;
}

/** The child environment of a call: the app's own Claude-agent environment, or an injected one (tests) with nothing from the hub's store. */
function baseEnv(env) {
  const childEnvLib = require('../child-env');
  if (env) return childEnvLib.claudeClientChildEnv({ ...env }, { secrets: () => undefined });
  let raw; try { raw = require('../billing').claudeClientEnv(process.env); } catch { raw = { ...process.env }; }
  return childEnvLib.claudeClientChildEnv(raw);
}

/** A tool whose name cannot become a valid MCP name is not offered to the model (the rest goes on). -> { specs, byMcp: mcp name -> original name } */
function collectTools(tools) {
  const specs = [];
  const byMcp = new Map();
  for (const t of (Array.isArray(tools) ? tools : []).map((x) => (x && x.function ? x.function : x))) {
    if (!t || typeof t.name !== 'string') continue;
    let m; try { m = mcpName(t.name); } catch { continue; }
    if (byMcp.has(m)) continue;
    byMcp.set(m, t.name); specs.push(t);
  }
  return { specs, byMcp };
}

/** The query options of a shared-model call: no built-in tool, only our mcp__linked__ names pre-approved, nothing from the owner's settings. */
function buildOptions({ model, cwd, ac, byMcp, mcpServers, system, maxTokens, base, maxTurns, isolate }) {
  let cli = {};
  try { cli = require('../sdk-loader').cliOptions() || {}; } catch { cli = {}; }
  const ours = {
    ...cli,
    abortController: ac,
    model: String(model || '').replace(/^claude-sdk\//, ''),
    cwd,
    tools: [],
    allowedTools: [...byMcp.keys()],
    disallowedTools: [],
    mcpServers,
    settingSources: [],
    strictMcpConfig: true,
    plugins: [],
    persistSession: false,
    // dontAsk: nothing prompts, and whatever is not pre-approved (allowedTools: only our mcp__linked__ names) is denied
    permissionMode: 'dontAsk',
    includePartialMessages: true,
    systemPrompt: String(system || ''),
  };
  if (maxTurns) ours.maxTurns = maxTurns;
  // the same isolation every client the hub starts carries (account connectors off), then ours on top so it never overwrites ours
  // (the call site passes `isolate`: client-isolation's mergeInto(.., isolationFor({ internal: true })), written beside its query)
  if (typeof isolate !== 'function') throw new Error('buildOptions needs the client-isolation step');
  const options = isolate({ ...ours, env: { ...base } });
  for (const k of ['abortController', 'model', 'cwd', 'tools', 'allowedTools', 'disallowedTools', 'mcpServers', 'settingSources', 'strictMcpConfig', 'plugins', 'persistSession', 'permissionMode', 'maxTurns', 'includePartialMessages', 'systemPrompt']) {
    if (k in ours) options[k] = ours[k]; else delete options[k];
  }
  const childEnv = scrubProviderEnv(options.env);
  if (Number.isInteger(maxTokens) && maxTokens >= 1 && maxTokens <= 32768) childEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxTokens);
  else delete childEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  options.env = childEnv;
  return options;
}

/**
 * claudeChat({ model, messages, tools, system, maxTokens, signal, linkId, sdk, env, onDelta })
 *  model: 'claude-sdk/<id>' or the bare id; messages: OpenAI-style; tools: [{ name, description, parameters }] (OpenAI "function" form accepted).
 *  -> { text, calls: [{callId, name, args}], usage: {inputTokens, outputTokens, cacheRead, cacheWrite}, costUsd|null }
 */
async function claudeChat({ model, messages, tools, system, maxTokens, signal, linkId, sdk, env, onDelta, onUsage } = {}) {
  // The SAME environment this app's own Claude agents get (lib/sdk-chat.js ~7782: billing.clientEnvWithoutApiKey + lib/child-env envForAgent
  // for client 'claude'): CLAUDE_CONFIG_DIR only when the app itself runs with one, the sign-in token when there is one. Never a config
  // folder of our own: a refreshed sign-in must land in the owner's real folder (a copy would leave the original with a spent refresh token).
  // No sign-in refusal here: the owner's sign-in may live in the macOS Keychain (no token, no file) and cannot be checked before the call;
  // the client always starts, and a sign-in failure of the client is turned into the plain error below.
  const base = baseEnv(env);

  const { specs, byMcp } = collectTools(tools);

  if (!sdk) sdk = await require('../sdk-loader').loadSdk();
  const z = require('zod');
  const zodShape = require('../connectors').zodShapeFromJsonSchema;

  const calls = [];
  let captured = false;
  const capture = (name, args, id) => {
    if (captured) return false;
    calls.push({ callId: typeof id === 'string' && id ? id : 'call_' + crypto.randomBytes(8).toString('hex'), name, args: isObj(args) ? args : {} });
    return true;
  };

  const ac = new AbortController();
  const onAbort = () => { try { ac.abort(); } catch { /* ignore */ } };
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }

  const mkTmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
  let cwd = null;
  try {
    cwd = mkTmp('maestro-link-cwd-');

    // The handlers never run anything: the first call is recorded and the query is ended. Reached again: an error text only.
    const handlers = specs.map((t) => sdk.tool(t.name, String(t.description || ''), zodShape(z, t.parameters), async (args) => {
      if (calls.length) return { content: [{ type: 'text', text: 'Not available.' }], isError: true };
      capture(t.name, args, null);
      captured = true;
      try { ac.abort(); } catch { /* ignore */ }
      return { content: [{ type: 'text', text: 'Not available.' }], isError: true };
    }));
    const mcpServers = specs.length ? { [SERVER]: sdk.createSdkMcpServer({ name: SERVER, version: '1.0.0', tools: handlers }) } : {};


    let text = ''; let deltaText = ''; let sawDelta = false;
    // the largest of each count seen so far, from stream events, assistant messages and the result (so an ended call still has its usage)
    const raw = { i: 0, o: 0, cr: 0, cw: 0 };
    let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
    let costUsd = null; let resultErr = null;
    const note = (u) => {
      if (!u || typeof u !== 'object') return;
      const mx = (k, v) => { if (Number.isFinite(v) && v > raw[k]) raw[k] = v; };
      mx('i', u.input_tokens); mx('o', u.output_tokens); mx('cr', u.cache_read_input_tokens); mx('cw', u.cache_creation_input_tokens);
      usage = { inputTokens: raw.i + raw.cr + raw.cw, outputTokens: raw.o, cacheRead: raw.cr, cacheWrite: raw.cw };
      if (typeof onUsage === 'function') { try { onUsage({ ...usage }, costUsd); } catch { /* never ends the call */ } }
    };
    const fail = (e) => { const err = toErr(e); err.usage = { ...usage }; err.costUsd = costUsd; return err; };
    const emit = (t) => { if (t && typeof onDelta === 'function') { try { onDelta(t); } catch { /* a bad consumer never ends the call */ } } };

    try {
      const options = buildOptions({ model, cwd, ac, byMcp, mcpServers, system, maxTokens, base, maxTurns: MAX_TURNS,
        isolate: (o) => require('../client-isolation').mergeInto(o, require('../client-isolation').isolationFor({ internal: true })) });
      const q = sdk.query({ prompt: renderTranscript(messages), options });
      for await (const msg of q) {
        if (!msg) continue;
        if (msg.type === 'stream_event' && msg.event && (msg.event.type === 'message_start' || msg.event.type === 'message_delta')) {
          note(msg.event.type === 'message_start' ? (msg.event.message && msg.event.message.usage) : msg.event.usage);
        } else if (msg.type === 'stream_event' && msg.event && msg.event.type === 'content_block_delta' && msg.event.delta && msg.event.delta.type === 'text_delta' && typeof msg.event.delta.text === 'string') {
          sawDelta = true; deltaText += msg.event.delta.text; emit(msg.event.delta.text);
        } else if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
          let blockText = '';
          for (const b of msg.message.content) {
            if (b && b.type === 'text' && typeof b.text === 'string') blockText += b.text;
            else if (b && b.type === 'tool_use' && !captured) {
              const orig = byMcp.get(b.name) || (b.name && b.name.startsWith(PREFIX) ? b.name.slice(PREFIX.length) : null);
              if (orig && byMcp.has(PREFIX + orig)) capture(orig, b.input, b.id);
            }
          }
          if (blockText) { text += blockText; if (!sawDelta) emit(blockText); }
          note(msg.message.usage);
          if (calls.length && !captured) { captured = true; try { ac.abort(); } catch { /* ignore */ } break; }
        } else if (msg.type === 'result') {
          note(msg.usage);
          if (typeof msg.total_cost_usd === 'number') costUsd = msg.total_cost_usd;   // a fresh query: this call's own cost
          if (msg.is_error) resultErr = String(msg.result || msg.subtype || 'claude call failed');
        }
      }
    } catch (e) {
      // an abort we caused (a captured tool call) is a normal end; a canceled or timed-out call is the caller's to handle
      if (!captured) {
        if (isSignInError(e)) throw fail('Claude is not signed in on this computer.');
        throw fail(signal && signal.aborted ? 'canceled' : e);
      }
    }
    if (signal && signal.aborted && !captured) throw fail('canceled');
    if (resultErr && !calls.length) {
      if (isSignInError(resultErr)) throw fail('Claude is not signed in on this computer.');
      throw fail(resultErr);
    }
    return { text: text || deltaText, calls, usage, costUsd };
  } finally {
    if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
    if (cwd) { try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* a leftover temp folder is harmless */ } }
  }
}

// ---- a long-lived session (models2): ONE query for a whole conversation of the caller ----------------------------------------------

const PARK_MS = 10 * 60 * 1000;      // a parked tool handler waits at most this long for the caller's result
const MATCH_MS = 30 * 1000;          // a step's results must reach their parked handlers within this long, or the step fails and the session closes
const SESSION_TURNS = 16;            // model turns (assistant messages) per user turn
const canon = (v) => JSON.stringify(Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
/** The id of the tool_use a handler runs for, when the SDK says (extra.toolUseId, extra._meta['claudecode/toolUseId']); null otherwise. */
const toolUseIdOf = (extra) => {
  const x = extra && typeof extra === 'object' ? extra : {};
  const m = x._meta && typeof x._meta === 'object' ? x._meta['claudecode/toolUseId'] : undefined;
  for (const v of [x.toolUseId, x.tool_use_id, m]) if (typeof v === 'string' && v) return v;
  return null;
};

/**
 * claudeSession({ model, tools, system, maxTokens, linkId, sdk, env, parkMs, matchMs, maxModelTurns }) -> session
 *  One query that stays open. The caller's tools are MCP tools whose handlers PARK: each returns a Promise that resolves when the caller's
 *  result for that call arrives with the next step. session.step({ messages, signal, onDelta, onUsage }) consumes the stream until an
 *  COMPLETE assistant message (msg.type 'assistant') carries tool_use blocks (-> ALL of that message's calls, handlers stay parked) or a result
 *  message arrives (-> text only). Partial stream events never end a step. maxTokens is fixed when the query opens (session.maxTokens).
 *   first step : messages = the full history (OpenAI-style), pushed as one transcript (renderTranscript)
 *   later steps: messages = the tail: EITHER role 'tool' messages (tool_call_id, content) answering EVERY outstanding call, OR exactly one user message when none is open
 *  -> { text, calls: [{callId,name,args}], usage, costUsd }  costUsd = the cost since the last result message (null when this step ended on tool calls)
 *  session.outstanding() -> call ids still parked; session.close() ends the query and removes the temp folder; session.closed.
 */
async function claudeSession({ model, tools, system, maxTokens, linkId, sdk, env, parkMs = PARK_MS, matchMs = MATCH_MS, maxModelTurns = SESSION_TURNS } = {}) {
  const base = baseEnv(env);
  const { specs, byMcp } = collectTools(tools);
  if (!sdk) sdk = await require('../sdk-loader').loadSdk();
  const z = require('zod');
  const zodShape = require('../connectors').zodShapeFromJsonSchema;

  const ac = new AbortController();
  let closed = false;
  let closeCb = null;
  let closeErr = null;
  const closedP = new Promise((_, rej) => { closeCb = () => rej(closeErr || plainError('session closed')); });
  closedP.catch(() => {});
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-link-cwd-'));
  try {

  // ---- parked handlers <-> the caller's results, matched by call id
  const parked = [];            // { name, args, id|null, resolve, timer }
  const openCalls = new Map();  // callId -> { name, args }   returned to the caller, not yet answered
  const answers = new Map();    // callId -> text            arrived, not yet delivered to a handler
  const settle = (e, text, isError) => {
    const i = parked.indexOf(e); if (i >= 0) parked.splice(i, 1);
    clearTimeout(e.timer);
    e.resolve({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
  };
  /** Deliver every answer to its parked handler. The SDK handler is not told which tool_use it runs for (unless extra carries the id), so:
   *  1) a handler that knows its tool_use id gets exactly that call's answer; 2) a handler without one gets an answer only when exactly ONE
   *  open call has its tool name and deep-equal arguments. Anything else stays pending (and parked) until a match is unambiguous; the
   *  step deadline (matchMs) fails the step and closes the session when that never happens. Never matched by name alone. */
  function match() {
    for (const e of [...parked]) {
      let id = null;
      if (e.id) id = openCalls.has(e.id) ? e.id : null;
      else {
        const same = [...openCalls.entries()].filter(([, c]) => c.name === e.name && canon(c.args) === canon(e.args));
        if (same.length === 1) id = same[0][0];
      }
      if (id && answers.has(id)) { settle(e, answers.get(id), false); answers.delete(id); openCalls.delete(id); }
    }
    if (!answers.size) { clearTimeout(matchTimer); matchTimer = null; }
  }
  let matchTimer = null;
  const armMatch = () => {
    if (!answers.size || matchTimer) return;
    matchTimer = setTimeout(() => { matchTimer = null; if (answers.size && !closed) { closeErr = plainError('the tool results could not be matched to the model\'s calls'); close(); } }, matchMs);
    if (matchTimer.unref) matchTimer.unref();
  };
  const park = (name, args, extra) => new Promise((resolve) => {
    if (closed) { resolve({ content: [{ type: 'text', text: 'Session closed.' }], isError: true }); return; }
    const e = { name, args: isObj(args) ? args : {}, id: toolUseIdOf(extra), resolve, timer: null };
    e.timer = setTimeout(() => { settle(e, 'No result arrived in time.', true); }, parkMs);
    if (e.timer.unref) e.timer.unref();
    parked.push(e);
    match();
  });

  const handlers = specs.map((t) => sdk.tool(t.name, String(t.description || ''), zodShape(z, t.parameters), (args, extra) => park(t.name, args, extra)));
  const mcpServers = specs.length ? { [SERVER]: sdk.createSdkMcpServer({ name: SERVER, version: '1.0.0', tools: handlers }) } : {};
  // no maxTurns (the model's own tool loop runs across steps; our cap is per user turn) and no abort after the first call

  // ---- the prompt: an async iterable queue of SDKUserMessage
  const queue = []; let wake = null; let ended = false;
  const push = (text) => {
    queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' });
    if (wake) { const w = wake; wake = null; w(); }
  };
  const prompt = { [Symbol.asyncIterator]() {
    return {
      async next() {
        while (!queue.length && !ended) await new Promise((r) => { wake = r; });
        return queue.length ? { value: queue.shift(), done: false } : { value: undefined, done: true };
      },
      async return() { ended = true; return { value: undefined, done: true }; },
    };
  } };

  let it = null; let nextP = null; let busy = false;
  let costSoFar = 0;
  let turnIds = new Set(); let anon = 0;

  function close() {
    if (closed) return;
    closed = true; ended = true;
    if (wake) { const w = wake; wake = null; w(); }
    try { ac.abort(); } catch { /* ignore */ }
    clearTimeout(matchTimer); matchTimer = null;
    for (const e of [...parked]) settle(e, 'Session closed.', true);
    answers.clear(); openCalls.clear();
    try { if (closeCb) closeCb(); } catch { /* ignore */ }
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* a leftover temp folder is harmless */ }
  }

  async function step({ messages, signal, onDelta, onUsage } = {}) {
    if (closed) throw plainError('session closed');
    if (busy) throw plainError('session busy');
    busy = true;
    const onAbort = () => close();
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    try {
      if (closed) throw plainError('canceled');
      if (!it) {
        turnIds = new Set();
        push(renderTranscript(messages));
        const options = buildOptions({ model, cwd, ac, byMcp, mcpServers, system, maxTokens, base, maxTurns: 0,
          isolate: (o) => require('../client-isolation').mergeInto(o, require('../client-isolation').isolationFor({ internal: true })) });
        it = sdk.query({ prompt, options })[Symbol.asyncIterator]();
      } else {
        const tools_ = []; const users = [];
        for (const m of messages || []) {
          if (!isObj(m)) continue;
          if (m.role === 'tool') tools_.push(m); else if (m.role === 'user') users.push(m); else throw plainError('unexpected message in a session step');
        }
        if (tools_.length && users.length) throw plainError('a tail is tool results or one user message, not both');
        if (users.length > 1 || (!tools_.length && !users.length)) throw plainError('a tail is tool results or exactly one user message');
        const ids = new Set(tools_.map((m) => m.tool_call_id));
        if (ids.size !== tools_.length || ids.size !== openCalls.size || [...openCalls.keys()].some((id) => !ids.has(id))) throw plainError('the tool results do not answer the open calls');
        for (const m of tools_) answers.set(m.tool_call_id, typeof m.content === 'string' ? m.content : '');
        if (users.length) { turnIds = new Set(); push(users.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n\n')); }
        match(); armMatch();
      }
      return await consume({ onDelta, onUsage });
    } catch (e) {
      close();
      throw e && e.usage ? e : toErrWith(e, signal);
    } finally {
      busy = false;
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
    }
  }
  const toErrWith = (e, signal) => {
    if (signal && signal.aborted) return plainError('canceled');
    if (isSignInError(e)) return plainError('Claude is not signed in on this computer.');
    return toErr(e);
  };

  async function consume({ onDelta, onUsage }) {
    let text = ''; let deltaText = ''; let sawDelta = false;
    const raw = { i: 0, o: 0, cr: 0, cw: 0 };
    let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
    const calls = [];
    const note = (u) => {
      if (!u || typeof u !== 'object') return;
      const mx = (k, v) => { if (Number.isFinite(v) && v > raw[k]) raw[k] = v; };
      mx('i', u.input_tokens); mx('o', u.output_tokens); mx('cr', u.cache_read_input_tokens); mx('cw', u.cache_creation_input_tokens);
      usage = { inputTokens: raw.i + raw.cr + raw.cw, outputTokens: raw.o, cacheRead: raw.cr, cacheWrite: raw.cw };
      if (typeof onUsage === 'function') { try { onUsage({ ...usage }, null); } catch { /* never ends the call */ } }
    };
    const emit = (t) => { if (t && typeof onDelta === 'function') { try { onDelta(t); } catch { /* a bad consumer never ends the call */ } } };
    for (;;) {
      const nx = nextP || (nextP = it.next());
      nx.catch(() => {});
      const r = await Promise.race([nx, closedP]);
      nextP = null;
      if (r.done) throw plainError('claude session ended');
      const msg = r.value;
      if (!msg) continue;
      if (msg.type === 'stream_event' && msg.event && (msg.event.type === 'message_start' || msg.event.type === 'message_delta')) {
        note(msg.event.type === 'message_start' ? (msg.event.message && msg.event.message.usage) : msg.event.usage);
      } else if (msg.type === 'stream_event' && msg.event && msg.event.type === 'content_block_delta' && msg.event.delta && msg.event.delta.type === 'text_delta' && typeof msg.event.delta.text === 'string') {
        sawDelta = true; deltaText += msg.event.delta.text; emit(msg.event.delta.text);
      } else if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
        const mid = msg.message.id || `anon${anon++}`;
        if (!turnIds.has(mid)) { turnIds.add(mid); if (turnIds.size > maxModelTurns) throw plainError('too many model turns for one user turn'); }
        let blockText = '';
        for (const b of msg.message.content) {
          if (b && b.type === 'text' && typeof b.text === 'string') blockText += b.text;
          else if (b && b.type === 'tool_use') {
            const orig = byMcp.get(b.name) || (typeof b.name === 'string' && b.name.startsWith(PREFIX) ? b.name.slice(PREFIX.length) : null);
            if (!orig || !byMcp.has(PREFIX + orig)) continue;
            const callId = typeof b.id === 'string' && b.id ? b.id : 'call_' + crypto.randomBytes(8).toString('hex');
            const args = isObj(b.input) ? b.input : {};
            calls.push({ callId, name: orig, args });
            openCalls.set(callId, { name: orig, args });
          }
        }
        if (blockText) { text += blockText; if (!sawDelta) emit(blockText); }
        note(msg.message.usage);
        // a step ends with tool calls exactly when a COMPLETE assistant message carrying tool_use blocks arrives: all of that message's calls
        if (calls.length) return { text: text || deltaText, calls, usage, costUsd: null, costTotal: null };
      } else if (msg.type === 'result') {
        if (!(raw.i || raw.o || raw.cr || raw.cw)) note(msg.usage);   // a result's usage may span the whole query: only when nothing else was seen
        let costUsd = null; let costTotal = null;
        if (typeof msg.total_cost_usd === 'number') {
          costTotal = msg.total_cost_usd;   // the provider's cumulative total as seen: model-serve reconciles it with what it booked for the session (estimates included)
          // may be cumulative for the whole query: the cost of this step is the difference to the last result (a lower value = per turn)
          costUsd = msg.total_cost_usd >= costSoFar ? msg.total_cost_usd - costSoFar : msg.total_cost_usd;
          costSoFar = msg.total_cost_usd;
        }
        if (msg.is_error) { const m = String(msg.result || msg.subtype || 'claude call failed'); const err = isSignInError(m) ? plainError('Claude is not signed in on this computer.') : toErr(m); err.usage = { ...usage }; err.costUsd = costUsd; throw err; }
        if (!text && !deltaText && typeof msg.result === 'string') text = msg.result;
        return { text: text || deltaText, calls: [], usage, costUsd, costTotal };
      }
    }
  }

  return { step, close, outstanding: () => [...openCalls.keys()], get closed() { return closed; }, cwd, linkId, maxTokens };
  } catch (e) {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* ignore */ }
    throw e;
  }
}

module.exports = { claudeChat, claudeSession, claudeSignedIn, renderTranscript, mcpName, SERVER, PREFIX };
