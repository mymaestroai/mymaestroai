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
  const childEnvLib = require('../child-env');
  let base;
  if (env) base = childEnvLib.claudeClientChildEnv({ ...env }, { secrets: () => undefined });   // an injected environment: nothing from the hub's store
  else {
    let raw; try { raw = require('../billing').claudeClientEnv(process.env); } catch { raw = { ...process.env }; }
    base = childEnvLib.claudeClientChildEnv(raw);
  }

  // a tool whose name cannot become a valid MCP name is not offered to the model (the rest of the call goes on)
  const specs = [];
  const byMcp = new Map();   // mcp name -> original name
  for (const t of (Array.isArray(tools) ? tools : []).map((x) => (x && x.function ? x.function : x))) {
    if (!t || typeof t.name !== 'string') continue;
    let m; try { m = mcpName(t.name); } catch { continue; }
    if (byMcp.has(m)) continue;
    byMcp.set(m, t.name); specs.push(t);
  }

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

    let cli = {};
    try { cli = require('../sdk-loader').cliOptions() || {}; } catch { cli = {}; }
    const bare = String(model || '').replace(/^claude-sdk\//, '');
    const allowed = [...byMcp.keys()];
    const ours = {
      ...cli,
      abortController: ac,
      model: bare,
      cwd,
      tools: [],
      allowedTools: allowed,
      disallowedTools: [],
      mcpServers,
      settingSources: [],
      strictMcpConfig: true,
      plugins: [],
      persistSession: false,
      // dontAsk: nothing prompts, and whatever is not pre-approved (allowedTools: only our mcp__linked__ names) is denied
      permissionMode: 'dontAsk',
      maxTurns: MAX_TURNS,
      includePartialMessages: true,
      systemPrompt: String(system || ''),
    };
    // the same isolation every client the hub starts carries (account connectors off), then ours on top so it never overwrites ours
    const { isolationFor, mergeInto } = require('../client-isolation');
    const options = mergeInto({ ...ours, env: { ...base } }, isolationFor({ internal: true }));
    for (const k of ['abortController', 'model', 'cwd', 'tools', 'allowedTools', 'disallowedTools', 'mcpServers', 'settingSources', 'strictMcpConfig', 'plugins', 'persistSession', 'permissionMode', 'maxTurns', 'includePartialMessages', 'systemPrompt']) options[k] = ours[k];
    const childEnv = scrubProviderEnv(options.env);
    if (Number.isInteger(maxTokens) && maxTokens >= 1 && maxTokens <= 32768) childEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxTokens);
    else delete childEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    options.env = childEnv;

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

module.exports = { claudeChat, claudeSignedIn, renderTranscript, mcpName, SERVER, PREFIX };
