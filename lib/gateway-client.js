'use strict';

/**
 * gateway-client.js — Multi-provider LLM client
 *
 * Routes LLM calls based on model prefix:
 *   anthropic/claude-sonnet-4-6  → Anthropic Messages API
 *   openai/gpt-4o               → OpenAI Chat Completions
 *   lmstudio/qwen3-coder-30b    → LM Studio (OpenAI-compatible)
 *   google/gemini-2.0-flash     → Google Gemini (OpenAI-compatible)
 *   perplexity/sonar-pro        → Perplexity
 *   ollama/mistral              → Ollama (OpenAI-compatible)
 *   omlx/qwen3-8b               → oMLX, Apple Silicon (OpenAI-compatible)
 *   claude-sonnet-4-6 (bare)    → Anthropic (default)
 *
 * Provider keys and URLs are managed by lib/settings.js (single source of truth).
 */

const fs = require('fs');
const path = require('path');
const settings = require('./settings');
const { applyQuirks, quirks } = require('./model-quirks');
const telemetry = require('./model-telemetry');
const httpAgent = require('./http-agent');
const { cyberTransport, isCyberModel } = require('./cyber-models');
const responsesApi = require('./openai-responses');
const gwReasoning = require('./gateway-reasoning');   // visible reasoning on every route (the reasoning panel)
const tierLib = require('./tier');   // per-agent speed/price tier (service_tier)
const localCardQueue = require('./local-card-queue');   // who may use the graphics card next (a fair order in front of llama-swap)
const localInflight = require('./local-inflight');   // requests in flight to the local/<id> proxy: the engine update switches only when none runs
const LOCAL_INFLIGHT_PROVIDERS = new Set(['local', 'ninfer', 'ollama', 'lmstudio']);   // counted per provider: a linked request waits for the owner on any local engine

// Keep-alive connection pool (lib/http-agent.js). Applied per request via the
// `dispatcher` fetch option, so it is shared by every provider (one pool per
// origin). Kill switch: GATEWAY_KEEPALIVE=0 falls back to bare global fetch.
httpAgent.init();

// ── Provider Configuration ──────────────────────────────────────────────

function getProviderUrl(provider) {
  if (provider === 'codex') return settings.getProviderUrl('openai');
  return settings.getProviderUrl(provider);
}

function getProviderKey(provider) {
  if (provider === 'codex') return settings.getProviderKey('openai');
  if (provider === 'lmstudio') return 'lm-studio';
  if (provider === 'ollama') return 'ollama';
  // Local servers don't authenticate, but the OpenAI-compat path always sends
  // a bearer token — give it a placeholder rather than an empty header.
  if (provider === 'omlx') return 'omlx';
  if (provider === 'ninfer') return 'ninfer';
  if (provider === 'local') return 'local';
  return settings.getProviderKey(provider);
}

// Exported so auto-model.js can read it without duplicating lookups.
const PROVIDER_URLS = new Proxy({}, { get: (_, prop) => getProviderUrl(prop) });

// Optional gateway URL — used as fallback when model cannot be mapped to a known provider
const GATEWAY_URL = process.env.LLM_GATEWAY_URL || '';

// ── Provider Resolution ─────────────────────────────────────────────────

function resolveProvider(model) {
  // Parse provider/model-id format
  const slash = model.indexOf('/');
  if (slash > 0) {
    const prefix = model.slice(0, slash).toLowerCase();
    // claude-sdk/ prefix: strip it and route to anthropic (used when SDK agents
    // are forced through gateway for tiger team / consultation tool support)
    // codex-cli/ models run only through the Codex CLI (lib/codex-cli), never an HTTP gateway
    if (prefix === 'codex-cli') {
      return { provider: 'codex-cli', modelId: model.slice(slash + 1), baseUrl: null };
    }
    // linked/<link id>/<their model id>: a model on another computer, reached in-process over a link (lib/net/linked-models), no HTTP
    if (prefix === 'linked') {
      return { provider: 'linked', modelId: model.slice(slash + 1), baseUrl: null };
    }
    if (prefix === 'claude-sdk') {
      const modelId = model.slice(slash + 1);
      return { provider: 'anthropic', modelId, baseUrl: getProviderUrl('anthropic') };
    }
    const url = getProviderUrl(prefix);
    if (url) {
      return { provider: prefix, modelId: model.slice(slash + 1), baseUrl: url };
    }
  }

  // Bare model name — infer provider from model name
  if (/^claude/i.test(model)) {
    return { provider: 'anthropic', modelId: model, baseUrl: getProviderUrl('anthropic') };
  }
  if (/^gpt|^o[134]-|^o[134]$/i.test(model)) {
    return { provider: 'openai', modelId: model, baseUrl: getProviderUrl('openai') };
  }
  if (/^gemini/i.test(model)) {
    return { provider: 'google', modelId: model, baseUrl: getProviderUrl('google') };
  }

  // Last resort: if gateway URL is set, use it; otherwise default to anthropic
  if (GATEWAY_URL) {
    return { provider: 'gateway', modelId: model, baseUrl: GATEWAY_URL };
  }
  return { provider: 'anthropic', modelId: model, baseUrl: getProviderUrl('anthropic') };
}

// ── Headers ─────────────────────────────────────────────────────────────

function getProviderHeaders(provider) {
  if (provider === 'anthropic') {
    return {
      'Content-Type': 'application/json',
      'x-api-key': getProviderKey('anthropic'),
      'anthropic-version': '2023-06-01',
    };
  }
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${getProviderKey(provider)}`,
    // OpenRouter: app attribution (the product's name and site, nothing about this machine or its owner).
    ...(provider === 'openrouter' ? require('./openrouter').ATTRIBUTION : {}),
  };
}

// Legacy gateway headers (unused in multi-provider mode)
function getHeaders() {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${getProviderKey('openai')}`,
  };
}

// ── Per-request Transport ───────────────────────────────────────────────
// Multi-provider port of the upstream package's transportFor(). Upstream sends
// everything to one LLM gateway; here the transport is derived from
// resolveProvider(), so every provider keeps its own base URL, path, headers
// and API key exactly as before. This is the single place that decides them.
//
// `api` tells the caller which wire dialect to speak:
//   'anthropic' → Anthropic Messages API        (`${baseUrl}/v1/messages`)
//   'codex'     → codex/ provider, text-only Responses body (`${baseUrl}/responses`)
//   'responses' → chat body translated by lib/openai-responses.js. Only for
//                 OpenAI-hosted models whose quirks say api:'responses'
//                 (gpt-6 family, *-pro, *codex*) — OpenAI rejects those on
//                 /chat/completions. Never used for local servers, Google or
//                 Perplexity, whatever the model is called.
//   'chat'      → OpenAI-compatible Chat Completions
//
// Providers that run on the user's own hardware. Model quirks (token ceilings
// probed against hosted vendors) are not applied to these, and they get a
// longer stream-stall allowance (prompt processing can be silent for minutes).
const LOCAL_SERVER_PROVIDERS = new Set(['lmstudio', 'ollama', 'omlx', 'ninfer', 'local']);

function transportFor(model) {
  // lib/cyber-models.js is an inert stub in this deployment (always null).
  const cyber = cyberTransport(model);
  if (cyber) {
    return {
      provider: cyber.provider, modelId: cyber.upstreamModel, baseUrl: null,
      url: cyber.url, headers: cyber.headers,
      upstreamModel: cyber.upstreamModel, api: cyber.api || 'chat',
    };
  }

  const { provider, modelId, baseUrl } = resolveProvider(model);
  const base = { provider, modelId, baseUrl, upstreamModel: modelId };
  if (provider === 'codex-cli') {
    throw new Error(`${model} runs only through the Codex CLI on the ChatGPT subscription; it cannot be called through the gateway`);
  }

  if (provider === 'linked') {
    return { ...base, url: null, headers: {}, api: 'linked' };
  }
  if (provider === 'anthropic') {
    return { ...base, url: `${baseUrl}/v1/messages`, headers: getProviderHeaders('anthropic'), api: 'anthropic' };
  }
  if (provider === 'codex') {
    return { ...base, url: `${baseUrl}/responses`, headers: getProviderHeaders('codex'), api: 'codex' };
  }
  if (provider === 'gateway') {
    const api = quirks(modelId).api === 'responses' ? 'responses' : 'chat';
    return { ...base, url: `${baseUrl}/v1/${api === 'responses' ? 'responses' : 'chat/completions'}`, headers: getHeaders(), api };
  }
  if (provider === 'openai' && quirks(modelId).api === 'responses') {
    return { ...base, url: `${baseUrl}/responses`, headers: getProviderHeaders('openai'), api: 'responses' };
  }
  return { ...base, url: `${baseUrl}/chat/completions`, headers: getProviderHeaders(provider), api: 'chat' };
}

// ── Pooled fetch (keep-alive + connection telemetry) ────────────────────
// Adds the undici keep-alive dispatcher and a correlation header so the
// diagnostics_channel subscriber in http-agent.js can attribute the socket
// (new vs reused, ALPN, TLS version) back to this request.
// Returns { response, reqId }.  Callers pass reqId to connFields() afterwards.

async function gatewayFetch(url, init = {}, extra = {}) {
  const reqId = httpAgent.newRequestId();
  httpAgent.noteRequest();
  const headers = { ...(init.headers || {}), 'x-hub-req-id': reqId };
  const response = await fetch(url, {
    ...init,
    headers,
    // Economy (flex) answers can take minutes to start: a pool with a longer headers timeout. Standard and Fast are unchanged.
    ...(extra.flex ? httpAgent.longWaitOption(FLEX_WAIT_MS) : httpAgent.dispatcherOption()),
  });
  return { response, reqId };
}

// Flatten connection info into the telemetry record shape.
function connFields(reqId) {
  const info = httpAgent.takeConnInfo(reqId);
  if (!info) return {};
  return {
    socketId: info.socketId,
    connReused: info.reused,
    alpn: info.alpn,
    tlsVersion: info.tls,
    connectMs: info.connectMs,
  };
}

// ── Tool Schema Sanitizer ───────────────────────────────────────────────

function sanitizeSchema(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeSchema);

  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === '$schema') continue;
    if (key === 'additionalProperties') continue;
    if (key === '$ref') { result.type = 'string'; continue; }
    if (key === 'anyOf' || key === 'oneOf') {
      if (Array.isArray(value) && value.length > 0) {
        const first = value[0];
        if (first && typeof first === 'object') {
          Object.assign(result, sanitizeSchema(first));
        } else {
          result.type = 'string';
        }
      } else {
        result.type = 'string';
      }
      continue;
    }
    if (key === 'allOf') {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === 'object') {
            Object.assign(result, sanitizeSchema(item));
          }
        }
      }
      continue;
    }
    result[key] = sanitizeSchema(value);
  }
  return result;
}

function sanitizeTools(tools) {
  if (!tools || tools.length === 0) return tools;
  return tools.map(tool => {
    if (!tool.function?.parameters) return tool;
    return {
      ...tool,
      function: {
        ...tool.function,
        parameters: sanitizeSchema(tool.function.parameters),
      },
    };
  });
}

// ── Retry Logic ─────────────────────────────────────────────────────────

const RATE_LIMIT_MAX_RETRIES = 5;
const NETWORK_MAX_RETRIES = 3;
const RATE_LIMIT_BASE_DELAY_MS = 5000;
const NETWORK_BASE_DELAY_MS = 2000;

// undici throws a generic `TypeError: fetch failed` and buries the real
// cause (ENETUNREACH / EHOSTUNREACH / ECONNREFUSED / cert errors) in err.cause,
// which can itself be nested (AggregateError for multi-A-record hosts).
// Without this, every VPN/routing failure logs as the useless string
// "fetch failed" and is impossible to diagnose after the fact.
function describeNetworkError(err) {
  const parts = [];
  const seen = new Set();
  let cur = err;
  for (let depth = 0; cur && depth < 6; depth++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const code = cur.code || cur.errno;
    const bits = [];
    if (cur.name && cur.name !== 'Error') bits.push(cur.name);
    if (code) bits.push(String(code));
    if (cur.message && cur.message !== 'fetch failed') bits.push(cur.message);
    if (cur.address) bits.push(`addr=${cur.address}${cur.port ? ':' + cur.port : ''}`);
    if (bits.length) parts.push(bits.join(' '));
    if (Array.isArray(cur.errors) && cur.errors.length) {
      for (const sub of cur.errors.slice(0, 4)) {
        const sc = sub && (sub.code || sub.errno);
        const sa = sub && sub.address ? ` addr=${sub.address}${sub.port ? ':' + sub.port : ''}` : '';
        if (sc || (sub && sub.message)) parts.push(`  ↳ ${sc || sub.message}${sa}`);
      }
    }
    cur = cur.cause;
  }
  return parts.length ? parts.join(' <- ') : (err && err.message) || String(err);
}

function isRetryableError(err) {
  if (!err) return false;
  const msg = `${err.message || ''} ${describeNetworkError(err)}`;
  return msg.includes('ECONNRESET') || msg.includes('ETIMEDOUT') ||
    msg.includes('socket hang up') || msg.includes('network') ||
    msg.includes('ECONNREFUSED') || msg.includes('fetch failed') ||
    msg.includes('UND_ERR');
}

function isRetryableStatus(status) {
  return status === 500 || status === 502 || status === 503 || status === 520 || status === 524;
}

function parseRetryAfter(response) {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = parseInt(retryAfter, 10);
    if (!isNaN(seconds)) return seconds * 1000;
  }
  return null;
}

function getBackoffDelay(attempt) {
  const delay = RATE_LIMIT_BASE_DELAY_MS * Math.pow(2, attempt);
  return Math.min(delay, 60000);
}

async function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => { clearTimeout(timer); reject(new Error('Aborted during rate limit wait')); };
      if (signal.aborted) { clearTimeout(timer); reject(new Error('Aborted during rate limit wait')); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// ── Prompt Caching (Anthropic models) ──────────────────────────────────
// Ported verbatim from the upstream package, where it targets Anthropic models
// behind a LiteLLM gateway (OpenAI-format messages carrying cache_control).
// NOTE: upstream defines these helpers but never calls them, and neither does
// this file — they are NOT wired into any request path. Kept so the file
// stays aligned with upstream; wiring them into the native Anthropic path
// below would be a separate, deliberate change.
// Strategy (max 4 breakpoints allowed by Anthropic; we use up to 3):
//   1. system message  → caches tools + system prefix (stable across turns)
//   2. last message    → rolling breakpoint; caches the whole conversation
//      prefix so the next turn / next tool-loop iteration reads it back
//   3. a mid-history anchor ~20 messages back → insurance for Anthropic's
//      20-block cache-hit lookback when many messages append in one turn
// Cache TTL is 5 min (refreshed on every read) - ideal for tool loops.
// Kill switch: GATEWAY_PROMPT_CACHE=0
const PROMPT_CACHE_ENABLED = process.env.GATEWAY_PROMPT_CACHE !== '0';

function markCacheable(msg) {
  if (!msg) return false;
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    msg.content = [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }];
    return true;
  }
  if (Array.isArray(msg.content) && msg.content.length > 0) {
    for (let i = msg.content.length - 1; i >= 0; i--) {
      const b = msg.content[i];
      if (b && b.type === 'text' && b.text && !b.cache_control) {
        b.cache_control = { type: 'ephemeral' };
        return true;
      }
    }
  }
  return false;
}

// eslint-disable-next-line no-unused-vars
function applyPromptCaching(body) {
  if (!PROMPT_CACHE_ENABLED) return;
  if (!/claude/i.test(body.model || '')) return;   // Anthropic models only
  const msgs = body.messages;
  if (!Array.isArray(msgs) || msgs.length === 0) return;
  let used = 0;
  // 1. system prefix
  if (msgs[0].role === 'system' && markCacheable(msgs[0])) used++;
  // 2. rolling breakpoint on the last markable message
  for (let i = msgs.length - 1; i > 0 && used < 4; i--) {
    if (markCacheable(msgs[i])) { used++; break; }
  }
  // 3. mid-history anchor for lookback insurance on long histories
  if (msgs.length > 24 && used < 4) {
    for (let i = msgs.length - 21; i > 0; i--) {
      if (markCacheable(msgs[i])) { used++; break; }
    }
  }
}

// ── Surrogate Sanitizer ────────────────────────────────────────────────

function stripSurrogates(str) {
  str = str.replace(/\\u([dD][89aAbB][0-9a-fA-F]{2})\\u([dD][cCdDeEfF][0-9a-fA-F]{2})/g, (match) => match);
  str = str.replace(/\\u[dD][89aAbB][0-9a-fA-F]{2}(?!\\u[dD][cCdDeEfF][0-9a-fA-F]{2})/g, '\\uFFFD');
  str = str.replace(/(?<!\\u[dD][89aAbB][0-9a-fA-F]{2})\\u[dD][cCdDeEfF][0-9a-fA-F]{2}/g, '\\uFFFD');

  let result = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) { result += str[i] + str[i + 1]; i++; }
      else result += '\uFFFD';
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      result += '\uFFFD';
    } else {
      result += str[i];
    }
  }
  return result;
}

// ── Anthropic Messages API ──────────────────────────────────────────────
// Anthropic uses a different API format than OpenAI. We call /v1/messages
// and convert the response to OpenAI format for compatibility with the
// rest of the hub.

// The hub keeps history in OpenAI chat format. Anthropic's Messages API differs in three ways that matter for
// tool use: an assistant's tool calls are `tool_use` content blocks (not `tool_calls`), tool results are
// `tool_result` blocks inside a USER message (there is no "tool" role), and roles must alternate, so the
// results of one round (and any note or image the hub adds after them) go into a single user message with
// the tool_result blocks first. Without this the second model call of any tool-using turn failed with
// 400 "Unexpected role \"tool\"".
function convertImageBlock(block) {
  if (block && block.type === 'image_url' && block.image_url?.url) {
    const m = String(block.image_url.url).match(/^data:(image\/[^;]+);base64,(.+)$/);
    if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
    if (/^https?:\/\//.test(block.image_url.url)) return { type: 'image', source: { type: 'url', url: block.image_url.url } };
  }
  return block;
}

function toBlocks(content) {
  if (content == null) return [];
  if (typeof content === 'string') return content.trim() ? [{ type: 'text', text: content }] : [];
  if (Array.isArray(content)) {
    return content.map(convertImageBlock).filter(b => b && !(b.type === 'text' && !String(b.text || '').trim()));
  }
  return [{ type: 'text', text: String(content) }];
}

function parseToolArgs(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args !== 'string' || !args.trim()) return {};
  try { const v = JSON.parse(args); return v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v }; }
  catch { return { _raw: args }; }   // cut-off JSON: still a valid tool_use block, the result says what happened
}

function convertToAnthropicMessages(messages) {
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      // tool_result blocks must lead a user message: keep them ahead of any text/images merged in
      if (role === 'user') {
        const results = [...last.content, ...blocks].filter(b => b.type === 'tool_result');
        const rest = [...last.content, ...blocks].filter(b => b.type !== 'tool_result');
        last.content = [...results, ...rest];
      } else last.content.push(...blocks);
    } else out.push({ role, content: [...blocks] });
  };

  for (const msg of messages) {
    if (!msg || msg.role === 'system') continue;                // system is a top-level param
    if (msg.role === 'tool') {
      const body = toBlocks(msg.content).filter(b => b.type === 'text' || b.type === 'image');
      push('user', [{
        type: 'tool_result',
        tool_use_id: msg.tool_call_id,
        content: body.length ? body : [{ type: 'text', text: '(no output)' }],
        ...(msg.is_error ? { is_error: true } : {}),
      }]);
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks = toBlocks(msg.content);
      for (const tc of msg.tool_calls || []) {
        if (!tc || !tc.function) continue;
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parseToolArgs(tc.function.arguments) });
      }
      push('assistant', blocks);
      continue;
    }
    push('user', toBlocks(msg.content));
  }

  // A tool_use with no matching tool_result (turn cut off before the tool ran) is rejected by the API:
  // answer it as not run, so a resumed conversation can continue.
  for (let i = 0; i < out.length; i++) {
    if (out[i].role !== 'assistant') continue;
    const ids = out[i].content.filter(b => b.type === 'tool_use').map(b => b.id);
    if (!ids.length) continue;
    const next = out[i + 1];
    const answered = new Set(next && next.role === 'user' ? next.content.filter(b => b.type === 'tool_result').map(b => b.tool_use_id) : []);
    const missing = ids.filter(id => !answered.has(id)).map(id => ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: '(tool did not run: the turn ended first)' }], is_error: true }));
    if (!missing.length) continue;
    if (next && next.role === 'user') next.content = [...missing, ...next.content];
    else out.splice(i + 1, 0, { role: 'user', content: missing });
  }
  // The API needs the conversation to start with a user message.
  if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation continues)' }] });
  return out;
}

function anthropicResponseToOpenAI(data) {
  // Convert Anthropic Messages API response to OpenAI chat completion format
  const textBlocks = (data.content || []).filter(b => b.type === 'text');
  const toolBlocks = (data.content || []).filter(b => b.type === 'tool_use');
  const content = textBlocks.map(b => b.text).join('');

  const message = { role: 'assistant', content: content || null };
  if (toolBlocks.length > 0) {
    message.tool_calls = toolBlocks.map((b, i) => ({
      id: b.id,
      type: 'function',
      function: { name: b.name, arguments: JSON.stringify(b.input) },
    }));
  }

  return {
    choices: [{ message, finish_reason: data.stop_reason === 'tool_use' ? 'tool_calls' : 'stop' }],
    usage: anthropicUsage(data.usage),
  };
}

// Anthropic usage -> OpenAI shape. input_tokens excludes cached reads/writes, which are billed separately.
function anthropicUsage(u) {
  if (!u) return undefined;
  const cacheRead = u.cache_read_input_tokens || 0, cacheWrite = u.cache_creation_input_tokens || 0;
  return {
    prompt_tokens: (u.input_tokens || 0) + cacheRead + cacheWrite,
    completion_tokens: u.output_tokens || 0,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
}

// ── Prompt caching ──────────────────────────────────────────────────────
// Every model call resends the agent's system prompt, its tool definitions and the conversation. Providers
// can reuse an unchanged opening of the request at a fraction of the price:
//   - Anthropic: only when asked. Breakpoints go on the last tool (tools are sent first), the system prompt and
//     the last message, so each tool round reads everything before it and the next user turn reads the
//     previous turn. Reads cost ~10% (less on newer models), writes 125% (5 min) or 200% (1 h).
//   - OpenAI: automatic for openings over 1,024 tokens; prompt_cache_key keeps one agent's calls on the same
//     cache. Google and local servers (NInfer, LM Studio) cache repeated openings on their own.
// Settings: promptCache { enabled (default true), ttl: '5m' | '1h' }.
function promptCacheSettings() {
  let pc = {};
  try { pc = require('./settings').getSetting('promptCache', {}) || {}; } catch {}
  return { enabled: pc.enabled !== false, ttl: pc.ttl === '1h' ? '1h' : '5m' };
}

/** Put Anthropic cache breakpoints on tools, system and the last message (max 4 allowed; uses 3). */
function applyAnthropicCache(body) {
  const pc = promptCacheSettings();
  if (!pc.enabled) return body;
  const mark = pc.ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
  if (Array.isArray(body.tools) && body.tools.length) {
    body.tools = body.tools.map((t, i) => i === body.tools.length - 1 ? { ...t, cache_control: mark } : t);
  }
  if (typeof body.system === 'string' && body.system) body.system = [{ type: 'text', text: body.system, cache_control: mark }];
  const last = body.messages && body.messages[body.messages.length - 1];
  if (last && Array.isArray(last.content) && last.content.length) {
    const i = last.content.length - 1;
    const blk = last.content[i];
    if (blk && ['text', 'image', 'tool_result', 'tool_use', 'document'].includes(blk.type)) {
      last.content = last.content.map((b, j) => j === i ? { ...b, cache_control: mark } : b);
    }
  }
  return body;
}

/** OpenAI: route one agent's calls to the same cache (agent name, hashed so no name leaves the box). */
function openAiCacheKey(agent) {
  if (!agent || !promptCacheSettings().enabled) return null;
  return 'hub-' + require('crypto').createHash('sha256').update(String(agent)).digest('hex').slice(0, 24);
}

/** Reasoning effort (lib/effort): Anthropic output_config.effort; OpenAI/Gemini reasoning_effort (the Responses
 *  translation turns it into reasoning.effort). Nothing for models the setting does not apply to. */
function applyEffort(body, model, level, kind) {
  if (!level && !/^local\//.test(String(model || ''))) return body;   // a local model may carry its own default (lib/effort)
  if (/^local\//.test(String(model || '')) && body.chat_template_kwargs && body.chat_template_kwargs.enable_thinking === false) return body;   // thinking is off for this call: no level beside it (applyNoThinking)
  let v = null; try { v = require('./effort').forModel(model, level); } catch {}
  if (!v) return body;
  if (kind === 'anthropic') body.output_config = { ...(body.output_config || {}), effort: v };
  else body.reasoning_effort = v;
  // a local engine (llama.cpp, NInfer) hands the level to the model's chat template, which reads it from chat_template_kwargs
  if (kind !== 'anthropic' && /^local\//.test(String(model || ''))) body.chat_template_kwargs = { ...(body.chat_template_kwargs || {}), reasoning_effort: v };
  return body;
}

/** OpenRouter (lib/openrouter): cost in the usage chunk, the privacy routing, its reasoning form, the model's output
 *  limit, and cache breakpoints for Claude models (honouring the hub's prompt-cache setting). */
function openRouterExtras(body, modelId, showReasoning = false) {
  const pc = promptCacheSettings();
  try { require('./openrouter').getOpenRouter().requestExtras(body, modelId, { cache: pc.enabled, cacheTtl: pc.ttl, showReasoning }); } catch { /* catalogue unreadable: send as is */ }
  return body;
}

/** The reasoning panel: asked for whenever the caller shows one (options.reasoningPanel: the chat turn, never a Tiger Team member,
 *  a health check or the OpenAI-compatible server), whatever the effort level or tools; no setting turns it off. */
function reasoningWanted(options) {
  return !!options && options.reasoningPanel === true;
}

/** One call with thinking switched off (the length-stop second rescue): local engines only, same model. An effort level means
 *  "think this much", and an engine that gets both refuses the call (NInfer: "reasoning_effort conflicts with enable_thinking"),
 *  so the level is taken out of both places applyEffort puts it. */
function applyNoThinking(body, model, off) {
  if (!off || !/^local\//.test(String(model || ''))) return body;
  delete body.reasoning_effort;
  const { reasoning_effort: _level, ...kwargs } = body.chat_template_kwargs || {};
  body.chat_template_kwargs = { ...kwargs, enable_thinking: false };
  return body;
}

/** OpenAI refuses function tools together with reasoning_effort on /chat/completions (gpt-5.5, verified live
 *  2026-10-15: "Function tools with reasoning_effort are not supported ... in /v1/chat/completions"); /responses takes
 *  both. So a turn with an effort level and tools goes to /responses; everything else keeps its endpoint. */
function effortRoute(transport, provider, body) {
  if (transport.api === 'chat' && provider === 'openai' && body.reasoning_effort && Array.isArray(body.tools) && body.tools.length && /\/chat\/completions$/.test(transport.url)) {
    return { api: 'responses', url: transport.url.replace(/\/chat\/completions$/, '/responses') };
  }
  return { api: transport.api, url: transport.url };
}

/** Speed and price tier (lib/tier): `service_tier` "priority" (Fast) / "flex" (Economy) for the OpenAI, Gemini and
 *  OpenRouter OpenAI-compatible paths. Returns { requested, value, flex } when it was added, else null (Standard, a route
 *  or model without the tier, any other provider). */
const TIER_PROVIDERS = new Set(['openai', 'google', 'openrouter']);
function applyTier(body, model, tier, provider) {
  if (!tier || tier === 'standard' || !TIER_PROVIDERS.has(provider)) return null;
  const v = tierLib.forModel(model, tier);
  if (!v || v.field !== 'service_tier') return null;
  body[v.field] = v.value;
  return { requested: tierLib.normalize(tier), value: v.value, flex: tierLib.isFlex(v) };
}

// Economy (flex) answers can take minutes (OpenAI advises a 15 minute client timeout; Gemini flex targets 1 to 15
// minutes): the idle allowance on the stream, and the wait for the first byte, are 16 minutes for flex requests only.
const FLEX_WAIT_MS = (() => {
  const n = parseInt(process.env.GATEWAY_FLEX_WAIT_MS, 10);
  return Number.isFinite(n) && n > 0 ? n : 16 * 60 * 1000;
})();

function tagHidden(target, key, value) {
  try { Object.defineProperty(target, key, { value, enumerable: false, configurable: true }); } catch (_) { /* ignore */ }
  return target;
}

/**
 * Send the OpenAI-compatible request. With a service_tier on it, a refusal because of the tier (lib/tier tierFallback:
 * flex capacity 429, a 503 shedding flex, or a 400/403/404 naming the tier) before any output is sent once more without it; the returned
 * object then carries `__hubTierFallback` ('fast' | 'economy') so the caller can tell the person. `wireFor(body)`
 * builds the wire body (Responses translation). Returns { response, fallback }.
 */
// A model that refused a tier outright (400/403/404: not supported, not allowed on this project) is asked on Standard
// directly for a while, so each turn does not pay one refused request first. Capacity refusals (429, a 503 shedding
// flex) pass and are not remembered.
const TIER_REFUSAL_MS = 30 * 60 * 1000;
const tierRefused = new Map();   // `${model}|${tier}` -> time until which the tier is skipped
function tierRefusedNow(key, now = Date.now()) {
  const until = tierRefused.get(key);
  if (until && until > now) return true;
  if (until) tierRefused.delete(key);
  return false;
}

async function sendTiered({ url, headers, body, wireFor, tierInfo, model, signal, retryOpts, agent }) {
  const send = (b, ro) => fetchWithRetries(url, { method: 'POST', headers, body: stripSurrogates(JSON.stringify(wireFor(b))) }, model, signal, ro);
  if (!tierInfo) return { response: await send(body, retryOpts), fallback: null };
  const plain = { ...body }; delete plain.service_tier;
  const key = `${model}|${tierInfo.requested}`;
  if (tierRefusedNow(key)) return { response: await send(plain, retryOpts), fallback: tierInfo.requested };
  try {
    return { response: await send(body, { ...retryOpts, tierSent: true, flex: tierInfo.flex }), fallback: null };
  } catch (err) {
    if (!tierLib.tierFallback({ tier: tierInfo.requested, status: err && err.status, message: err && err.message, sawOutput: false, already: false })) throw err;
    console.warn(`[tier ${agent || 'agent'}] ${tierInfo.requested} refused (${String(err.message || '').slice(0, 160)}); answering on Standard`);
    const response = await send(plain, retryOpts);   // a failure here is the real error: nothing is remembered
    // Only an outright refusal (400/403/404), and only once Standard answered: the tier was the problem. Capacity (429,
    // a flex 503) passes and is not remembered.
    if ([400, 403, 404].includes(Number(err.status))) rememberTierRefusal(key);
    return { response, fallback: tierInfo.requested };
  }
}
function rememberTierRefusal(key, now = Date.now()) {
  if (tierRefused.size >= 500) { for (const [k, until] of tierRefused) if (until <= now) tierRefused.delete(k); }
  if (tierRefused.size >= 500) tierRefused.clear();
  tierRefused.set(key, now + TIER_REFUSAL_MS);
}

function convertToolsToAnthropic(tools) {
  if (!tools || tools.length === 0) return undefined;
  return tools.map(t => ({
    name: t.function.name,
    description: t.function.description || '',
    input_schema: t.function.parameters || { type: 'object', properties: {} },
  }));
}

// ── Anthropic Streaming SSE Adapter ─────────────────────────────────────
// Anthropic SSE events have a different format than OpenAI. We need to
// convert them on the fly to match the OpenAI streaming format that the
// rest of the hub expects.

function createAnthropicStreamAdapter(anthropicResponse) {
  // Returns a Response-like object with a body that yields OpenAI-format SSE
  let reader = null;
  let cancelled = false; // consumer went away (stop button, stall watchdog, error unwind)
  const readable = new ReadableStream({
    async start(controller) {
      reader = anthropicResponse.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const encoder = new TextEncoder();
      // Closed-stream guard: enqueue() throws once the consumer has cancelled.
      let emitted = 0;
      const emit = (text) => {
        if (cancelled) return;
        emitted++;
        try { controller.enqueue(encoder.encode(text)); } catch (_) { cancelled = true; }
      };
      // Token usage: message_start carries the input side, message_delta the output total.
      let usage = null;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]' || !data) continue;

            let event;
            try { event = JSON.parse(data); } catch { continue; }
            const before = emitted;

            // Convert Anthropic events to OpenAI delta format
            if (event.type === 'content_block_delta') {
              if (event.delta?.type === 'thinking_delta' && event.delta.thinking) {
                // The model's reasoning (summarized by Anthropic): its own field, shown in the reasoning panel, never the reply.
                emit(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: event.delta.thinking }, index: 0 }] })}\n\n`);
              } else if (event.delta?.type === 'text_delta') {
                const chunk = {
                  choices: [{ delta: { content: event.delta.text }, index: 0 }],
                };
                emit(`data: ${JSON.stringify(chunk)}\n\n`);
              } else if (event.delta?.type === 'input_json_delta') {
                // Tool call argument streaming
                const toolIdx = event.index || 0;
                const chunk = {
                  choices: [{
                    delta: {
                      tool_calls: [{ index: toolIdx, function: { arguments: event.delta.partial_json } }],
                    },
                    index: 0,
                  }],
                };
                emit(`data: ${JSON.stringify(chunk)}\n\n`);
              }
            } else if (event.type === 'content_block_start') {
              if (event.content_block?.type === 'tool_use') {
                // Start of a new tool call — emit the initial chunk with id and name
                const toolIdx = event.index || 0;
                const chunk = {
                  choices: [{
                    delta: {
                      tool_calls: [{
                        index: toolIdx,
                        id: event.content_block.id,
                        type: 'function',
                        function: {
                          name: event.content_block.name,
                          arguments: '',
                        },
                      }],
                    },
                    index: 0,
                  }],
                };
                emit(`data: ${JSON.stringify(chunk)}\n\n`);
              }
            } else if (event.type === 'message_start') {
              if (event.message?.usage) usage = { ...event.message.usage };
            } else if (event.type === 'message_delta') {
              // End of message — emit finish reason
              const reason = event.delta?.stop_reason;
              const finishReason = reason === 'tool_use' ? 'tool_calls' : reason === 'max_tokens' ? 'length' : 'stop';
              const chunk = {
                choices: [{ delta: {}, index: 0, finish_reason: finishReason }],
              };
              emit(`data: ${JSON.stringify(chunk)}\n\n`);
              if (event.usage) usage = { ...(usage || {}), ...event.usage };
              if (usage) emit(`data: ${JSON.stringify({ choices: [], usage: anthropicUsage(usage) })}\n\n`);
            } else if (event.type === 'message_stop') {
              emit('data: [DONE]\n\n');
            } else if (event.type === 'error') {
              // A failure inside an open stream (overloaded, internal error): pass the provider's own words on, so the
              // turn ends with them instead of "the model returned nothing".
              const e = event.error || {};
              emit(`data: ${JSON.stringify({ error: { type: e.type || 'api_error', message: e.message || 'Anthropic stream error', provider: 'anthropic' } })}\n\n`);
            }
            // Keep-alive for the idle watchdog in parseSSEStream. While the model thinks, Anthropic sends only a ping
            // about every 30 s and hands over the whole thinking block at the end (measured on claude-fable-5-1 at
            // effort max: 65 s of pings, then one thinking_delta). None of that is output, so it used to reach the
            // watchdog as silence, and a think longer than its 120 s was cut off as "the model returned nothing".
            // Every event that yields no output now passes an SSE comment on: the parser skips it but counts its bytes.
            if (emitted === before) emit(': keepalive\n\n');
          }
        }
      } catch (err) {
        if (!cancelled) console.error('[gateway] Anthropic stream error:', describeNetworkError(err));
      } finally {
        try { reader.releaseLock(); } catch (_) { /* already released */ }
        try { controller.close(); } catch (_) { /* already closed / cancelled */ }
      }
    },
    // KEEP-ALIVE SAFETY: when the consumer abandons the stream, cancel the
    // upstream body too so the pooled socket is freed instead of staying
    // checked out until the provider finishes generating.
    async cancel() {
      cancelled = true;
      try { if (reader) await reader.cancel(); } catch (_) { /* ignore */ }
    },
  });

  return new Response(readable, {
    status: anthropicResponse.status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

// ── OpenAI Responses API → OpenAI Chat Completions SSE Adapter ─────────
// Codex models use the Responses API (POST /v1/responses) which emits
// semantic SSE events. This adapter translates them into the chat
// completions delta format the hub already understands.

function createResponsesStreamAdapter(responsesResponse) {
  let reader = null;
  let cancelled = false; // consumer went away (stop button, stall watchdog, error unwind)
  const readable = new ReadableStream({
    async start(controller) {
      reader = responsesResponse.body.getReader();
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let buffer = '';
      // Closed-stream guard: enqueue() throws once the consumer has cancelled.
      const emit = (text) => {
        if (cancelled) return;
        try { controller.enqueue(encoder.encode(text)); } catch (_) { cancelled = true; }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]' || !data) continue;

            let event;
            try { event = JSON.parse(data); } catch { continue; }

            if (event.type === 'response.output_text.delta') {
              const chunk = {
                choices: [{ delta: { content: event.delta }, index: 0 }],
              };
              emit(`data: ${JSON.stringify(chunk)}\n\n`);
            } else if (event.type === 'response.function_call_arguments.delta') {
              const chunk = {
                choices: [{
                  delta: {
                    tool_calls: [{
                      index: event.output_index || 0,
                      function: { arguments: event.delta },
                    }],
                  },
                  index: 0,
                }],
              };
              emit(`data: ${JSON.stringify(chunk)}\n\n`);
            } else if (event.type === 'response.output_item.added') {
              if (event.item?.type === 'function_call') {
                const chunk = {
                  choices: [{
                    delta: {
                      tool_calls: [{
                        index: event.output_index || 0,
                        id: event.item.call_id || event.item.id,
                        type: 'function',
                        function: {
                          name: event.item.name,
                          arguments: '',
                        },
                      }],
                    },
                    index: 0,
                  }],
                };
                emit(`data: ${JSON.stringify(chunk)}\n\n`);
              }
            } else if (event.type === 'response.completed') {
              const chunk = {
                choices: [{ delta: {}, index: 0, finish_reason: 'stop' }],
              };
              emit(`data: ${JSON.stringify(chunk)}\n\n`);
              emit('data: [DONE]\n\n');
            } else if (event.type === 'response.failed') {
              const errMsg = event.response?.status_details?.error?.message || 'Unknown error';
              console.error('[gateway] Codex Responses API error:', errMsg);
              const chunk = {
                choices: [{ delta: { content: `\n\n${require('./error-help').text(errMsg, { provider: 'openai' })}` }, index: 0 }],
              };
              emit(`data: ${JSON.stringify(chunk)}\n\n`);
              emit('data: [DONE]\n\n');
            }
          }
        }
      } catch (err) {
        if (!cancelled) console.error('[gateway] Codex stream error:', describeNetworkError(err));
      } finally {
        try { reader.releaseLock(); } catch (_) { /* already released */ }
        try { controller.close(); } catch (_) { /* already closed / cancelled */ }
      }
    },
    // KEEP-ALIVE SAFETY: when the consumer abandons the stream, cancel the
    // upstream body too so the pooled socket is freed instead of staying
    // checked out until the provider finishes generating.
    async cancel() {
      cancelled = true;
      try { if (reader) await reader.cancel(); } catch (_) { /* ignore */ }
    },
  });

  return new Response(readable, {
    status: responsesResponse.status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

// Convert chat messages to Responses API input format
function messagesToResponsesInput(messages) {
  const parts = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        parts.push({ role: 'user', content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const text = msg.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
        if (text) parts.push({ role: 'user', content: text });
      }
    } else if (msg.role === 'assistant') {
      parts.push({ role: 'assistant', content: typeof msg.content === 'string' ? msg.content : '' });
    }
  }
  return parts;
}

// ── Core Fetch with Retries ─────────────────────────────────────────────
// Shared by every provider path. `opts`:
//   agent     - agent name, for telemetry rows only
//   noRetries - fail fast (used by sdk-chat recovery calls, which run their
//               own retry/resume logic and must not stack ours on top)
// The returned Response carries a non-enumerable `__hubConn` (connection
// facts: socket id, reused, ALPN, TLS) for the streaming caller's telemetry.

function tagConn(target, conn) {
  try {
    Object.defineProperty(target, '__hubConn', { value: conn || {}, enumerable: false, configurable: true });
  } catch (_) { /* ignore */ }
  return target;
}

// A 429 for a request that carried a service_tier and says the tier has no capacity (flex "resource unavailable"), or a
// 503 that sheds a flex request (Gemini "UNAVAILABLE ... high demand"), is not retried here: it goes straight to the
// Standard fallback (sendTiered), so a flex request is never resent over and over. A 503 on Fast keeps its retries.
async function isTierCapacity(response, flex) {
  // the same text sendTiered judges later (the thrown error carries the first 500 characters), so both decide alike
  try { return tierLib.tierFallback({ tier: flex ? 'economy' : 'fast', status: response.status, message: `Provider ${response.status}: ${(await response.clone().text()).slice(0, 500)}` }); } catch { return false; }
}

// The error a non-ok provider answer becomes (also a refusal hidden in a 200 stream: settleLocalStream).
function providerError(status, text, retryAfterMs) {
  const err = new Error(`Provider ${status}: ${text.slice(0, 500)}`);
  err.status = status;   // lib/error-help reads it to explain the error in plain words
  err.retryAfterMs = retryAfterMs;
  tagHidden(err, 'detail', text.slice(0, 4000));   // the whole error body (up to 4000 characters), for senders that judge it (localEffortRefusal)
  return err;
}

async function fetchWithRetries(url, fetchOpts, model, signal, opts = {}) {
  const maxAttempts = RATE_LIMIT_MAX_RETRIES + NETWORK_MAX_RETRIES;
  let networkRetries = 0;

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    let response, reqId;
    try {
      ({ response, reqId } = await gatewayFetch(url, { ...fetchOpts, signal }, { flex: !!opts.flex }));
    } catch (fetchErr) {
      // Network-level failure (ECONNRESET, ETIMEDOUT, socket hang up, etc.)
      // A refused connection means nothing is listening (LM Studio off, wrong port): retrying
      // three times with backoff only delays the typed failure the pacing layer wants.
      const refused = /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/.test(describeNetworkError(fetchErr));
      if (refused) console.error(`[gateway] Connection refused (${model}): ${describeNetworkError(fetchErr)} — not retrying`);
      if (!refused && !opts.noRetries && isRetryableError(fetchErr) && networkRetries < NETWORK_MAX_RETRIES) {
        networkRetries++;
        const delay = NETWORK_BASE_DELAY_MS * Math.pow(2, networkRetries - 1);
        console.log(`[gateway] Network error (${model}): ${describeNetworkError(fetchErr)} — retrying in ${(delay / 1000).toFixed(1)}s (network retry ${networkRetries}/${NETWORK_MAX_RETRIES})`);
        await sleep(delay, signal);
        continue;
      }
      telemetry.recordRequest({
        model, agent: opts.agent, ok: false, status: null,
        error: fetchErr, retries: networkRetries, ...connFields(reqId),
      });
      if (!(signal && signal.aborted)) {
        console.error(`[gateway] Network FAILED (${model}) after ${networkRetries} retries: ${describeNetworkError(fetchErr)}`);
      }
      throw fetchErr;
    }

    if (!opts.noRetries && response.status === 429 && attempt < RATE_LIMIT_MAX_RETRIES && !(opts.tierSent && await isTierCapacity(response, opts.flex))) {
      connFields(reqId); // drop tracking entry for the abandoned attempt
      const retryDelay = parseRetryAfter(response) || getBackoffDelay(attempt);
      try { await response.body?.cancel(); } catch (_) { /* free the pooled socket */ }
      console.log(`[gateway] 429 rate limited (${model}) — retrying in ${(retryDelay / 1000).toFixed(1)}s (attempt ${attempt + 1}/${RATE_LIMIT_MAX_RETRIES})`);
      await sleep(retryDelay, signal);
      continue;
    }

    if (!opts.noRetries && isRetryableStatus(response.status) && networkRetries < NETWORK_MAX_RETRIES && !(opts.flex && response.status === 503 && await isTierCapacity(response, true))) {
      connFields(reqId);
      networkRetries++;
      const delay = NETWORK_BASE_DELAY_MS * Math.pow(2, networkRetries - 1);
      try { await response.body?.cancel(); } catch (_) { /* free the pooled socket */ }
      console.log(`[gateway] Server error ${response.status} (${model}) — retrying in ${(delay / 1000).toFixed(1)}s (network retry ${networkRetries}/${NETWORK_MAX_RETRIES})`);
      await sleep(delay, signal);
      continue;
    }

    if (!response.ok) {
      const text = await response.text();
      console.error(`[gateway] Error ${response.status} for ${model}:`, text.slice(0, 500));
      const err = providerError(response.status, text, parseRetryAfter(response));
      telemetry.recordRequest({
        model, agent: opts.agent, ok: false, status: response.status,
        error: err, retries: networkRetries, ...connFields(reqId),
      });
      throw err;
    }

    return tagConn(response, connFields(reqId));
  }
}

// ── Model Quirks ────────────────────────────────────────────────────────
// lib/model-quirks.js: drop params a model rejects (temperature on o-series /
// gpt-5.5+ / codex), rename max_tokens where required, clamp to the model's
// output ceiling, raise to the reasoning floor. Applied against the UPSTREAM
// (prefix-stripped) id so the anchored regexes (^o[0-9], ^gpt-...) match.
// Skipped for local servers: the registry's ceilings were probed against
// hosted vendors and say nothing about what the user's own server allows.
function applyModelQuirks(body, transport) {
  if (LOCAL_SERVER_PROVIDERS.has(transport.provider)) return;
  applyQuirks(body, { direct: transport.provider !== 'gateway' });
}

// ── Monthly spending cap ────────────────────────────────────────────────
// The ONE place every pay-per-use model request passes (chat, stream, consults, workers, research, model tests, plan
// fallback): lib/sdk-chat installs the ledger's monthlyGate here. A refusal is an error carrying the person-facing
// sentence (err.monthlyCap = true); nothing is sent and nothing is booked. options.turnStartedAt = when the turn began.
let spendGate = null;
function setSpendGate(fn) { spendGate = typeof fn === 'function' ? fn : null; }
function spendGuard(transport, model, options) {
  if (!spendGate) return;
  let g = null;
  try { g = spendGate({ provider: transport.provider, model, agent: options.agent, turnStartedAt: options.turnStartedAt }); } catch { g = null; }
  if (g && g.refused) { const e = new Error(g.text); e.monthlyCap = true; throw e; }
}

// A local model pinned to a graphics card that is not there: refuse before anything is counted or sent (lib/local-models cardProblem).
// Entries without a card cost nothing here. Any failure of the check lets the request go on (the engine's start guard still protects).
async function localCardRefusal(provider, modelId, opts = {}) {
  if (provider !== 'local') return null;
  try {
    const why = await require('./local-models').getLocalModels().cardProblem(modelId, opts);
    if (!why) return null;
    return Object.assign(new Error(why), { status: 400, cardMissing: true });
  } catch { return null; }
}

const effortLib = require('./effort');
// A local engine refusing the reasoning effort it was given (400/422/500 naming reasoning_effort / reasoning effort).
// A refusal because two settings clash ("reasoning_effort conflicts with enable_thinking") is not it: nothing is learned.
function localEffortRefusal(err) {
  if (!err || ![400, 422, 500].includes(Number(err.status))) return false;
  const t = String(err.detail || err.message || '');
  if (!/reasoning[ _]effort/i.test(t)) return false;
  return !/conflicts? with/i.test(t);
}

// ── A refusal hidden in a 200 stream (llama-swap with sendLoadingState) ─────────────────────────
// A streaming request that has to load its model gets HTTP 200 and an event stream at once, with "loading" frames
// (data: {"choices":[{"delta":{"reasoning_content":"llama"}}]}, nothing else in them). When the engine then refuses the request
// (HTTP 400), its JSON body is appended to that open stream as a bare line, which parseSSEStream skips: an empty stream.
// settleLocalStream reads up to the first line that decides, throws the error a real error status would have been, or hands on a
// response that gives parseSSEStream every byte read, then the rest live.
function isLoadingFrame(data) {
  let o;
  try { o = JSON.parse(data); } catch { return false; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  const k = Object.keys(o);
  if (k.length !== 1 || k[0] !== 'choices' || !Array.isArray(o.choices) || !o.choices.length) return false;
  return o.choices.every(c => c && typeof c === 'object' && Object.keys(c).length === 1 && c.delta && typeof c.delta === 'object' && Object.keys(c.delta).length === 1 && 'reasoning_content' in c.delta);
}
function hiddenRefusal(text) {
  let o;
  try { o = JSON.parse(String(text).trim()); } catch { return null; }
  if (!o || typeof o !== 'object' || !o.error) return null;
  const e = o.error;
  const code = e && typeof e === 'object' ? e.code : undefined;
  const type = e && typeof e === 'object' ? e.type : undefined;
  const status = typeof code === 'number' && code >= 400 && code <= 599 ? code : (type === 'server_error' || type === 'api_error' ? 500 : 400);
  return providerError(status, String(text).trim());
}
async function settleLocalStream(response, { signal, stallMs } = {}) {
  if (!response || !response.body) return response;
  const stall = Number.isFinite(stallMs) ? stallMs : LOCAL_STREAM_STALL_MS;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const held = [];        // every chunk read, in order
  let pending = null;     // a read still open (after a stall): the passed-on body takes it first
  let buffer = '';
  let ended = false;
  const abortErr = () => { const r = signal && signal.reason; return r instanceof Error ? r : Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }); };
  const cancelAll = async (reason) => { try { await reader.cancel(reason); } catch { /* already closed */ } };
  // one read: { value } | { done } | { stalled } ; an abort throws
  async function readOne() {
    if (signal && signal.aborted) { await cancelAll(); throw abortErr(); }
    const read = pending || reader.read();
    pending = read;
    let timer, onAbort;
    const guards = [];
    if (stall > 0) guards.push(new Promise(r => { timer = setTimeout(() => r({ stalled: true }), stall); }));
    if (signal) guards.push(new Promise((_, rej) => { onAbort = () => rej(abortErr()); signal.addEventListener('abort', onAbort, { once: true }); }));
    try {
      const r = await Promise.race([read, ...guards]);
      if (r && r.stalled === true && !('done' in r)) return r;
      pending = null;
      return r;
    } catch (e) {
      if (signal && signal.aborted) await cancelAll();
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  const passOn = () => {
    let i = 0;
    const out = new Response(new ReadableStream({
      async pull(c) {
        if (i < held.length) { c.enqueue(held[i++]); return; }
        if (ended) { c.close(); return; }
        const read = pending || reader.read();
        pending = null;
        const r = await read;
        if (r.done) { ended = true; c.close(); } else c.enqueue(r.value);
      },
      cancel(reason) { return reader.cancel(reason); },
    }), { status: response.status, statusText: response.statusText, headers: response.headers });
    for (const k of Object.getOwnPropertyNames(response)) if (k.startsWith('__hub')) tagHidden(out, k, response[k]);
    return out;
  };
  const decide = (line) => {   // 'fine' | 'loading' | 'bare' for one complete line
    const l = line.replace(/\r$/, '');
    if (!l.trim()) return 'loading';
    if (l.startsWith(':') || /^(event|id|retry)(:|$)/.test(l)) return 'fine';
    if (/^data:/.test(l)) {
      const data = l.slice(5).trim();
      if (data === '[DONE]') return 'fine';
      return isLoadingFrame(data) ? 'loading' : 'fine';
    }
    return 'bare';
  };
  const fail = async (err) => { await cancelAll(); throw err; };
  for (;;) {
    const r = await readOne();
    if (r.stalled) return passOn();
    let text = '';
    if (r.done) {
      ended = true;
      text = decoder.decode();
      // a last line with no newline at the end of the body
      const last = buffer + text; buffer = '';
      if (last.trim() && decide(last) === 'bare') { const e = hiddenRefusal(last); if (e) throw e; }
      return passOn();
    }
    held.push(r.value);
    buffer += decoder.decode(r.value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (let n = 0; n < lines.length; n++) {
      const d = decide(lines[n]);
      if (d === 'fine') return passOn();
      if (d === 'bare') {
        // read the rest of the body (at most 64 KB) and judge the whole text
        let rest = lines.slice(n + 1).join('\n') + (lines.length > n + 1 ? '\n' : '') + buffer;
        let bytes = Buffer.byteLength(rest);
        while (bytes < 65536) {
          const m = await readOne();
          if (m.stalled) break;
          if (m.done) { ended = true; rest += decoder.decode(); break; }
          held.push(m.value);
          const t = decoder.decode(m.value, { stream: true });
          rest += t; bytes += m.value.length;
        }
        const e = hiddenRefusal(lines[n].replace(/\r$/, '') + '\n' + rest);
        if (e) { console.error('[gateway] Error ' + e.status + ' for a local model (hidden in the stream):', e.message.slice(0, 500)); await fail(e); }
        return passOn();
      }
    }
    // a bare JSON object whose line has no newline yet
    if (buffer.trim().startsWith('{')) { const e = hiddenRefusal(buffer); if (e) await fail(e); }
  }
}

// The graphics card queue (lib/local-card-queue): one model at a time per card, in arrival order; requests for the same model run together. Local provider only.
// Returns the release function (idempotent). A request that has to wait says so (a log line and options.onLocalWait).
async function acquireLocalCard(modelId, options) {
  const agent = options.agent || 'agent';
  let t0 = null;
  const rel = await localCardQueue.shared.acquire(modelId, {
    signal: options.signal,
    onWait: (other) => {
      t0 = Date.now();
      const o = other == null ? 'another local model' : `local/${String(other).replace(/^local\//, '')}`;
      console.log(`[gateway] ${agent}: local/${modelId} waits for the graphics card (${o} is answering)`);
      try {
        const r = options.onLocalWait && options.onLocalWait({ model: `local/${modelId}`, blockedBy: other == null ? null : `local/${String(other).replace(/^local\//, '')}` });
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch { /* the notice is only a courtesy */ }
    },
  });
  if (t0 !== null) console.log(`[gateway] ${agent}: local/${modelId} goes on after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return rel;
}

/** Sends a local/<id> model's body with its effort level, remembering what the engine refuses (lib/effort learnLocal).
 *  On a level refusal: the engine's named levels (if any) give the next try; otherwise the body goes without any level.
 *  A copy is sent every time (the body passed in is never changed), its model name is kept, and only `send` is called. */
async function sendWithLocalEffort(model, body, level, send) {
  if (!/^local\//.test(String(model || '')) || !body || !body.reasoning_effort) return send(body);
  const withoutLevel = (b) => {
    const c = { ...b, chat_template_kwargs: b.chat_template_kwargs ? { ...b.chat_template_kwargs } : undefined };
    delete c.reasoning_effort;
    if (c.chat_template_kwargs) { delete c.chat_template_kwargs.reasoning_effort; if (!Object.keys(c.chat_template_kwargs).length) delete c.chat_template_kwargs; }
    return c;
  };
  try { return await send(body); }
  catch (err) {
    if (!localEffortRefusal(err)) throw err;
    let entry = null;
    try { entry = effortLib.learnLocal(model, body.reasoning_effort, String(err.detail || err.message || '')); } catch { entry = null; }
    console.warn(`[gateway] ${model} refused reasoning effort ${body.reasoning_effort} (${String(err.message || '').slice(0, 120)})`);
    const plain = withoutLevel(body);
    if (entry && entry.levels) {
      const copy = withoutLevel(body);
      try { applyEffort(copy, model, level, 'chat'); return await send(copy); }
      catch (err2) {
        if (!localEffortRefusal(err2)) throw err2;
        try { effortLib.learnLocal(model, copy.reasoning_effort, String(err2.detail || err2.message || '')); } catch { /* nothing learned */ }
        console.warn(`[gateway] ${model} also refused ${copy.reasoning_effort}; asking without a level`);
        return await send(plain);
      }
    }
    return await send(plain);   // the engine named no levels: once, without any level
  }
}

// ── Non-Streaming Chat Completion ───────────────────────────────────────

async function chatCompletion(messages, options = {}) {
  const {
    model = 'claude-sonnet-4-6',
    max_tokens,
    temperature,
    tools,
    system,
  } = options;

  // Resolve transport BEFORE any network work. URL, headers and key all come
  // from the per-provider routing in transportFor()/resolveProvider().
  const transport = transportFor(model);
  const { provider, modelId } = transport;
  const retryOpts = { agent: options.agent };
  // A model on another computer (a link): in-process, nothing billed here, never any fallback to another model.
  if (transport.api === 'linked') return require('./net/linked-models').chat(model, messages, { ...options, agent: options.agent });
  spendGuard(transport, model, options);   // monthly spending cap: refuse a pay-per-use request once it is used up
  { const refused = await localCardRefusal(provider, modelId); if (refused) throw refused; }

  if (transport.api === 'anthropic') {
    // Anthropic Messages API (non-streaming)
    const anthropicMessages = convertToAnthropicMessages(messages);
    // Extract system from messages or from option
    let systemText = system || '';
    for (const msg of messages) {
      if (msg.role === 'system') {
        systemText = (systemText ? systemText + '\n\n' : '') + msg.content;
      }
    }

    const body = {
      model: modelId,
      messages: anthropicMessages,
      max_tokens: max_tokens || 8192,
      stream: false,
    };
    if (systemText) body.system = systemText;
    if (temperature !== undefined) body.temperature = temperature;
    if (tools && tools.length > 0) body.tools = convertToolsToAnthropic(sanitizeTools(tools));
    applyModelQuirks(body, transport);
    applyEffort(body, model, options.effort, 'anthropic');
    applyAnthropicCache(body);

    const safePayload = stripSurrogates(JSON.stringify(body));
    const response = await fetchWithRetries(
      transport.url,
      { method: 'POST', headers: transport.headers, body: safePayload },
      model, options.signal, retryOpts,
    );
    const data = await response.json();
    return anthropicResponseToOpenAI(data);
  }

  // Codex (OpenAI Responses API)
  if (transport.api === 'codex') {
    const input = messagesToResponsesInput(messages);
    const systemText = system || messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
    const body = { model: modelId, input, stream: false };
    if (systemText) body.instructions = systemText;
    if (temperature !== undefined) body.temperature = temperature;
    applyModelQuirks(body, transport);

    const safePayload = stripSurrogates(JSON.stringify(body));
    const response = await fetchWithRetries(
      transport.url,
      { method: 'POST', headers: transport.headers, body: safePayload },
      model, options.signal, retryOpts,
    );
    const data = await response.json();
    // Extract text from output array or top-level output_text
    let text = data.output_text || '';
    if (!text && Array.isArray(data.output)) {
      for (const item of data.output) {
        if (item.type === 'message' && Array.isArray(item.content)) {
          for (const block of item.content) {
            if (block.type === 'output_text' && block.text) text += block.text;
          }
        }
      }
    }
    return {
      choices: [{ message: { role: 'assistant', content: text }, index: 0, finish_reason: 'stop' }],
      model: data.model,
      usage: data.usage || {},
    };
  }

  // OpenAI-compatible providers (openai, lmstudio, google, perplexity, ollama, omlx, gateway)
  const body = { model: modelId, messages: [...messages], stream: false };
  if (max_tokens) {
    if (provider === 'openai' && /^(gpt-[45]|o[134])/.test(modelId)) {
      body.max_completion_tokens = max_tokens;
    } else {
      body.max_tokens = max_tokens;
    }
  }
  if (temperature !== undefined) body.temperature = temperature;
  if (tools && tools.length > 0) body.tools = sanitizeTools(tools);
  if (system) body.messages.unshift({ role: 'system', content: system });
  applyModelQuirks(body, transport);
  if (provider === 'openai') { const k = openAiCacheKey(options.agent); if (k) body.prompt_cache_key = k; }
  applyEffort(body, model, options.effort, 'chat');
  applyNoThinking(body, model, options.noThinking);
  if (provider === 'openrouter') openRouterExtras(body, modelId);
  const tierInfo = applyTier(body, model, options.tier, provider);   // lib/tier: service_tier priority / flex
  const route = effortRoute(transport, provider, body);

  // Responses-only OpenAI models: translate the chat body on the way out and
  // the result back to chat-completion shape on the way in.
  const wireFor = (b) => route.api === 'responses' ? responsesApi.toResponsesBody(b) : b;

  // a request to the local proxy counts as in flight until its answer is read (lib/local-inflight)
  const endLocal = LOCAL_INFLIGHT_PROVIDERS.has(provider) ? localInflight.begin(provider, undefined, modelId, { linked: options.linkedRun === true }) : null;
  let releaseCard = null;
  try {
    if (provider === 'local') releaseCard = await acquireLocalCard(modelId, options);   // one model at a time per card; held over every retry of this call
    const { response, fallback } = await sendWithLocalEffort(model, body, options.effort, (b) => sendWithImageBudget(model, b, (b) => sendTiered({ url: route.url, headers: transport.headers, body: b, wireFor, tierInfo, model, signal: options.signal, retryOpts, agent: options.agent }), { url: route.url, headers: transport.headers, modelId, wireFor, api: route.api, signal: options.signal }));
    const result = route.api === 'responses' ? responsesApi.fromResponsesJSON(await response.json()) : await response.json();
    return fallback && result && typeof result === 'object' ? tagHidden(result, '__hubTierFallback', fallback) : result;
  } catch (err) {
    // the request failed on a model with a card: if the card is gone by now, say that instead of the proxy's error (never retried)
    const refused = await localCardRefusal(provider, modelId, { fresh: true }); if (refused) throw refused;
    throw err;
  } finally { if (releaseCard) releaseCard(); if (endLocal) endLocal(); }
}

// ── Streaming Chat Completion ───────────────────────────────────────────

// A stream only carries token usage when the request asks for it (stream_options.include_usage), so every provider on the
// chat-completions branch is asked: local servers (llama.cpp, LM Studio, Ollama ...) and hosted ones alike. A server that
// refuses the option outright (400/422 naming it) is asked once more without it, and is then remembered for a while so
// the next turn does not pay a refused request first. Same shape as the service-tier refusal above.
const STREAM_USAGE_PROVIDERS = new Set(['openai', 'google', 'lmstudio', 'ollama', 'omlx', 'ninfer', 'local']);
const STREAM_USAGE_REFUSAL_MS = 24 * 60 * 60 * 1000;
const streamUsageRefused = new Map();   // `${provider}|${modelId}` -> time until which the option is not sent
function streamUsageRefusedNow(key, now = Date.now()) {
  const until = streamUsageRefused.get(key);
  if (until && until > now) return true;
  if (until) streamUsageRefused.delete(key);
  return false;
}
function rememberStreamUsageRefusal(key, now = Date.now()) {
  if (streamUsageRefused.size >= 500) { for (const [k, until] of streamUsageRefused) if (until <= now) streamUsageRefused.delete(k); }
  if (streamUsageRefused.size >= 500) streamUsageRefused.clear();
  streamUsageRefused.set(key, now + STREAM_USAGE_REFUSAL_MS);
}
// Only an outright refusal (400/422) whose message names the option; a network error, 5xx, 429 or any other 400 is not it.
function streamUsageRefusal(err) {
  return !!err && [400, 422].includes(Number(err.status)) && /stream_options|include_usage/i.test(String(err.message || ''));
}

async function chatCompletionStream(messages, options = {}, { onLocalWait } = {}) {
  if (onLocalWait) options = { ...options, onLocalWait };   // called when a local model has to wait for the graphics card (acquireLocalCard)
  const {
    model = 'claude-sonnet-4-6',
    max_tokens,
    temperature,
    tools,
    system,
  } = options;

  // Resolve transport BEFORE any network work. URL, headers and key all come
  // from the per-provider routing in transportFor()/resolveProvider().
  const transport = transportFor(model);
  const { provider, modelId } = transport;
  const retryOpts = { agent: options.agent, noRetries: !!options.noRetries };
  // A model on another computer (a link): the answer comes back as the same OpenAI-format SSE stream parseSSEStream reads.
  if (transport.api === 'linked') return require('./net/linked-models').chatStream(model, messages, { ...options, agent: options.agent });
  spendGuard(transport, model, options);   // monthly spending cap: refuse a pay-per-use request once it is used up
  { const refused = await localCardRefusal(provider, modelId); if (refused) throw refused; }

  if (transport.api === 'anthropic') {
    // Anthropic Messages API (streaming) → adapt to OpenAI SSE format
    const anthropicMessages = convertToAnthropicMessages(messages);
    let systemText = system || '';
    for (const msg of messages) {
      if (msg.role === 'system') {
        systemText = (systemText ? systemText + '\n\n' : '') + msg.content;
      }
    }

    const body = {
      model: modelId,
      messages: anthropicMessages,
      max_tokens: max_tokens || 8192,
      stream: true,
    };
    if (systemText) body.system = systemText;
    if (temperature !== undefined) body.temperature = temperature;
    if (tools && tools.length > 0) body.tools = convertToolsToAnthropic(sanitizeTools(tools));
    applyModelQuirks(body, transport);
    applyEffort(body, model, options.effort, 'anthropic');
    // The reasoning panel: ask for the summarized thinking (never an effort level). Refused (400): asked again without it, remembered.
    const thinkingAsked = reasoningWanted(options) && gwReasoning.anthropic(body, provider, modelId);
    applyAnthropicCache(body);

    const send = (b) => fetchWithRetries(
      transport.url,
      { method: 'POST', headers: transport.headers, body: stripSurrogates(JSON.stringify(b)) },
      model, options.signal, retryOpts,
    );
    let response;
    try { response = await send(body); }
    catch (err) {
      if (!thinkingAsked || !gwReasoning.refusal(err)) throw err;
      console.warn(`[gateway ${options.agent || 'agent'}] ${provider}/${modelId} refused visible thinking (${String(err.message || '').slice(0, 160)}); asking without it`);
      response = await send(gwReasoning.without(body, 'thinking'));   // a failure here is the real error: nothing is remembered
      gwReasoning.remember(gwReasoning.keyOf(provider, modelId));
    }
    // Wrap the Anthropic SSE stream in an adapter that emits OpenAI-format events
    return tagConn(createAnthropicStreamAdapter(response), response.__hubConn);
  }

  // Codex (OpenAI Responses API — streaming)
  if (transport.api === 'codex') {
    const input = messagesToResponsesInput(messages);
    const systemText = system || messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
    const body = { model: modelId, input, stream: true };
    if (systemText) body.instructions = systemText;
    if (temperature !== undefined) body.temperature = temperature;
    applyModelQuirks(body, transport);

    const safePayload = stripSurrogates(JSON.stringify(body));
    const response = await fetchWithRetries(
      transport.url,
      { method: 'POST', headers: transport.headers, body: safePayload },
      model, options.signal, retryOpts,
    );
    return tagConn(createResponsesStreamAdapter(response), response.__hubConn);
  }

  // OpenAI-compatible providers
  const body = { model: modelId, messages: [...messages], stream: true };
  // Servers only send token usage on a stream when asked; the ledger needs it to price the turn (see STREAM_USAGE_REFUSAL_MS).
  const usageKey = `${provider}|${modelId}`;
  // Asked of openai and google (as before) and of servers on this computer; other hosted providers are not asked yet, so nothing
  // changes for their ordinary turns (decision 43).
  if (transport.api !== 'responses' && STREAM_USAGE_PROVIDERS.has(provider) && !streamUsageRefusedNow(usageKey)) body.stream_options = { include_usage: true };
  if (max_tokens) {
    if (provider === 'openai' && /^(gpt-[45]|o[134])/.test(modelId)) {
      body.max_completion_tokens = max_tokens;
    } else {
      body.max_tokens = max_tokens;
    }
  }
  if (temperature !== undefined) body.temperature = temperature;
  if (tools && tools.length > 0) body.tools = sanitizeTools(tools);
  if (system) body.messages.unshift({ role: 'system', content: system });
  applyModelQuirks(body, transport);
  if (provider === 'openai') { const k = openAiCacheKey(options.agent); if (k) body.prompt_cache_key = k; }
  applyEffort(body, model, options.effort, 'chat');
  applyNoThinking(body, model, options.noThinking);
  // The reasoning panel (options.reasoningPanel): each route asks in its provider's own form, never raising the effort level.
  const wantReasoning = reasoningWanted(options);
  const reasonKey = gwReasoning.keyOf(provider, modelId);
  let reasonField = null;   // what was added, so a refusal can be asked again without it
  if (wantReasoning && provider === 'google' && gwReasoning.google(body, provider, modelId)) reasonField = 'google';
  const askRouter = wantReasoning && !gwReasoning.refusedNow(reasonKey);
  if (provider === 'openrouter') openRouterExtras(body, modelId, askRouter);
  if (askRouter && provider === 'openrouter' && body.reasoning && body.reasoning.enabled === true) reasonField = 'openrouter';
  const tierInfo = applyTier(body, model, options.tier, provider);   // lib/tier: service_tier priority / flex
  let route = effortRoute(transport, provider, body);
  // OpenAI gives reasoning summaries only on /responses: a reasoning model goes there when the panel is on, tools or not.
  let responsesForReasoning = false;
  if (route.api === 'chat' && gwReasoning.openaiViaResponses(transport, body, wantReasoning)) {
    route = { api: 'responses', url: transport.url.replace(/\/chat\/completions$/, '/responses') };
    responsesForReasoning = true;
  }

  // Responses-only OpenAI models: translate the wire body.
  const wireFor = (b) => route.api === 'responses' ? responsesApi.toResponsesBody(b) : b;

  // a request to the local proxy counts as in flight until its stream is over (parseSSEStream calls the end hidden on the response)
  const endLocal = LOCAL_INFLIGHT_PROVIDERS.has(provider) ? localInflight.begin(provider, undefined, modelId, { linked: options.linkedRun === true }) : null;
  let sent;
  let noteStart = null;   // queues this request's note calls (lib: sendWithImageBudget); run when the stream has ended
  let releaseCard = null;
  const endBoth = () => { if (releaseCard) releaseCard(); if (endLocal) endLocal(); };
  // a local answer that opens with loading frames may hide the engine's refusal in the stream: settleLocalStream throws it like a real error status
  const sendOne = async (y) => {
    const r = await sendTiered({ url: route.url, headers: transport.headers, body: y, wireFor, tierInfo, model, signal: options.signal, retryOpts, agent: options.agent });
    return provider === 'local' ? { ...r, response: await settleLocalStream(r.response, { signal: options.signal }) } : r;
  };
  const sendBody = (b) => sendWithLocalEffort(model, b, options.effort, (x) => {
    noteStart = null;
    return sendWithImageBudget(model, x, sendOne, { url: route.url, headers: transport.headers, modelId, wireFor, api: route.api, signal: options.signal, deferNotes: (fn) => { noteStart = fn; } });
  });
  let reasonDropped = false;
  try {
    if (provider === 'local') releaseCard = await acquireLocalCard(modelId, options);   // one model at a time per card; held over every retry of this call
    let cur = body, usageDropped = false;
    for (;;) {
      try { sent = await sendBody(cur); break; }
      catch (err) {
        if (cur.stream_options && !usageDropped && streamUsageRefusal(err)) {
          console.warn(`[gateway ${options.agent || 'agent'}] ${usageKey} refused stream_options (${String(err.message || '').slice(0, 160)}); asking without it`);
          cur = { ...cur }; delete cur.stream_options; usageDropped = true;
          continue;   // a failure on the retry is the real error: nothing is remembered
        }
        if (reasonField && !reasonDropped && gwReasoning.refusal(err)) {
          console.warn(`[gateway ${options.agent || 'agent'}] ${reasonKey} refused visible reasoning (${String(err.message || '').slice(0, 160)}); asking without it`);
          cur = gwReasoning.without(cur, reasonField); reasonDropped = true;
          continue;
        }
        if (responsesForReasoning && !reasonDropped && gwReasoning.refusal(err, true)) {
          // /responses refused the turn (reasoning summaries need a verified organization on some models): the usual endpoint, as before.
          console.warn(`[gateway ${options.agent || 'agent'}] ${reasonKey} refused /responses for visible reasoning (${String(err.message || '').slice(0, 160)}); asking /chat/completions`);
          route = { api: 'chat', url: transport.url }; responsesForReasoning = false; reasonDropped = true;
          continue;
        }
        throw err;
      }
    }
    if (usageDropped) rememberStreamUsageRefusal(usageKey);
    if (reasonDropped) gwReasoning.remember(reasonKey);
  }
  catch (e) {
    endBoth();
    const refused = await localCardRefusal(provider, modelId, { fresh: true }); if (refused) throw refused;   // the card is gone by now: say so instead of the proxy's error
    throw e;
  }
  const { response, fallback } = sent;
  if (endLocal || noteStart) {
    const startNotes = noteStart;
    tagHidden(response, '__hubLocalEnd', () => { endBoth(); if (startNotes) startNotes(); });   // stream over: no longer in flight, and the note calls may start
  }
  // A flex request that was answered as flex waits longer for silence (not when it fell back to Standard).
  const flexSent = !!(tierInfo && tierInfo.flex && !fallback);

  // Re-emit the Responses SSE as chat-completions SSE so parseSSEStream and
  // the tool loop are unchanged.
  if (route.api === 'responses') {
    const wrapped = tagConn(responsesApi.wrapResponsesStream(response, transport.upstreamModel), response.__hubConn);
    if (flexSent) tagHidden(wrapped, '__hubStallMs', FLEX_WAIT_MS);
    if (fallback) tagHidden(wrapped, '__hubTierFallback', fallback);
    return wrapped;
  }
  if (flexSent) tagHidden(response, '__hubStallMs', FLEX_WAIT_MS);
  if (fallback) tagHidden(response, '__hubTierFallback', fallback);
  // Reasoning written into the reply text: Gemini's thoughts (when asked for) in <thought>, Perplexity's sonar-reasoning in <think>.
  // parseSSEStream moves what is inside the tags to delta.reasoning, where the page's reasoning panel reads it.
  if (reasonField === 'google' && !reasonDropped) tagHidden(response, '__hubThinkTag', 'thought');
  else if (provider === 'perplexity' && gwReasoning.perplexityThinks(modelId)) tagHidden(response, '__hubThinkTag', 'think');

  // Local servers can sit silent for minutes while they process a long prompt;
  // give them a longer idle allowance than hosted providers (see parseSSEStream).
  if (LOCAL_SERVER_PROVIDERS.has(provider)) {
    try {
      Object.defineProperty(response, '__hubStallMs', { value: LOCAL_STREAM_STALL_MS, enumerable: false, configurable: true });
    } catch (_) { /* ignore */ }
  }
  return response;
}

// ── SSE Stream Parser ───────────────────────────────────────────────────

// `outState` (optional) is populated so the CALLER can distinguish a stream
// that ended cleanly from one that was cut off.  This matters: an upstream
// socket that dies mid-generation produces NO exception and NO finish_reason -
// the generator just stops.  To the tool loop that is indistinguishable from
// "the model finished and had nothing more to say", so a truncated turn was
// being recorded as a SUCCESS.  See TRUNCATED-STREAM GUARD in sdk-chat.js.
//
//   outState.sawDone   - explicit `data: [DONE]` sentinel was received
//   outState.eof       - socket reached EOF (may be clean or premature)
//   outState.frames    - count of parsed SSE data frames
//   outState.bytes     - raw bytes read off the wire
//   outState.partial   - trailing bytes left in the buffer (cut mid-frame)
//   outState.stalled   - the stall watchdog below tripped
//
// STALL WATCHDOG: how long we tolerate ZERO bytes arriving mid-stream before
// declaring the connection dead.  This is an IDLE timer, not a total-duration
// cap - a 10-minute response that keeps trickling tokens never trips it.
// Without this, a socket that goes silent (provider hiccup, VPN transition,
// upstream worker death with no FIN/RST) hangs reader.read() FOREVER: no
// exception, no EOF, no finish_reason.  The agent appears frozen with zero
// output until the user aborts.  On trip we bail gracefully (st.stalled=true,
// body cancelled) so the TRUNCATED-STREAM GUARD in sdk-chat.js auto-resumes.
// 0 disables.  Local servers (LM Studio / Ollama / oMLX) get their own, longer
// limit via the response's `__hubStallMs` tag set in chatCompletionStream.
const STREAM_STALL_MS = (() => {
  const n = parseInt(process.env.GATEWAY_STREAM_STALL_MS, 10);
  return Number.isFinite(n) ? n : 120_000;
})();
const LOCAL_STREAM_STALL_MS = (() => {
  const n = parseInt(process.env.GATEWAY_LOCAL_STREAM_STALL_MS, 10);
  return Number.isFinite(n) ? n : 600_000;
})();

async function* parseSSEStream(response, outState) {
  const st = outState || {};
  st.sawDone = false; st.eof = false; st.frames = 0; st.bytes = 0; st.partial = 0;
  st.stalled = false;

  const stallMs = Number.isFinite(response.__hubStallMs) ? response.__hubStallMs : STREAM_STALL_MS;
  st.stallMs = stallMs;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let drained = false; // true only if we consumed the body to its natural end
  // Reasoning inside the reply text (<thought> / <think>): moved to delta.reasoning as the chunks pass (see gateway-reasoning).
  const thinkSplit = response.__hubThinkTag ? gwReasoning.splitThinkTags(response.__hubThinkTag) : null;
  const thinkRest = () => {   // what the tag reader still held when the stream ended
    if (!thinkSplit) return null;
    const r = thinkSplit.flush();
    if (!r.content && !r.reasoning) return null;
    return { choices: [{ index: 0, delta: { ...(r.content ? { content: r.content } : {}), ...(r.reasoning ? { reasoning: r.reasoning } : {}) } }] };
  };

  try {
    while (true) {
      let readResult;
      if (stallMs > 0) {
        let stallTimer;
        const stallSentinel = Symbol('stall');
        const stallPromise = new Promise((resolve) => {
          stallTimer = setTimeout(() => resolve(stallSentinel), stallMs);
        });
        try {
          readResult = await Promise.race([reader.read(), stallPromise]);
        } finally {
          clearTimeout(stallTimer);
        }
        if (readResult === stallSentinel) {
          st.stalled = true;
          console.warn(`[gateway] SSE stream stalled - no bytes for ${stallMs}ms ` +
            `(frames=${st.frames} bytes=${st.bytes}) - cancelling body`);
          break; // finally block cancels the undrained body → socket destroyed, pool safe
        }
      } else {
        readResult = await reader.read();
      }
      const { done, value } = readResult;
      if (done) { drained = true; st.eof = true; break; }

      st.bytes += value.length || 0;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep incomplete line

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6).trim();
          if (data === '[DONE]') { drained = true; st.sawDone = true; const rest = thinkRest(); if (rest) yield rest; return; }
          try {
            const parsed = JSON.parse(data);
            st.frames++;
            yield thinkSplit ? gwReasoning.splitChunk(thinkSplit, parsed) : parsed;
          } catch { /* skip malformed chunks */ }
        }
      }
    }
    // Anything still buffered at EOF is a frame the server never finished
    // writing - a strong signal the connection was severed mid-generation.
    st.partial = buffer.trim().length;
    const rest = thinkRest(); if (rest) yield rest;
  } finally {
    // KEEP-ALIVE SAFETY: if the consumer abandons the stream early - user hit
    // stop, res destroyed, tool loop bailed, an exception unwound - the body
    // is left undrained.  On a POOLED connection that socket stays checked
    // out and can starve the pool; with bare fetch the socket was disposable
    // so this never mattered.  releaseLock() does NOT free it.  Cancel the
    // body so undici drains or destroys the socket and returns it to the pool.
    try { reader.releaseLock(); } catch (_) { /* already released */ }
    if (!drained) {
      try { await response.body.cancel(); } catch (_) { /* already closed */ }
    }
    if (typeof response.__hubLocalEnd === 'function') response.__hubLocalEnd();   // a local request is no longer in flight (lib/local-inflight)
  }
}

// ── Model Listing ───────────────────────────────────────────────────────

let _modelsCache = null;
let _modelsCacheTime = 0;
let _modelsLinkedGen = 0;   // lib/net/linked-models generation() the cached list's linked ids were read at
const MODEL_CACHE_TTL = 300_000; // 5 minutes

// Called when discovery writes a new cache, so a freshly added provider key
// shows its models immediately instead of after the TTL.
function invalidateModelsCache() {
  _modelsCache = null;
  _modelsCacheTime = 0;
}

/**
 * The last model list fetched, or null when there is none younger than maxAgeMs (an hour). Never waits. Past that age
 * the caller waits for a fresh list instead: a list that kept old models long after discovery stopped finding them
 * would offer models nothing can reach.
 */
function cachedModels(maxAgeMs = 60 * 60 * 1000) {
  return Array.isArray(_modelsCache) && Date.now() - _modelsCacheTime < maxAgeMs ? _modelsCache.slice() : null;
}

async function listModels() {
  const now = Date.now();
  if (_modelsCache && (now - _modelsCacheTime) < MODEL_CACHE_TTL) {
    // A link or its shared models changed since the list was built: only the linked ids are read again, the rest stays.
    try {
      const lm = require('./net/linked-models');
      const gen = lm.generation();
      if (gen !== _modelsLinkedGen) {
        const fresh = (await lm.list()).map(e => e.id);
        if (lm.generation() === gen) {
          _modelsCache = _modelsCache.filter(m => !m.startsWith('linked/')).concat(fresh.filter((id, i) => fresh.indexOf(id) === i)).sort();
          _modelsLinkedGen = gen;
        }
      }
    } catch { /* a link that cannot be asked has none */ }
    return _modelsCache;
  }
  const genAtStart = (() => { try { return require('./net/linked-models').generation(); } catch { return 0; } })();

  // Remote providers (anthropic/openai/google/perplexity) come from the
  // discovery cache — their catalogs change rarely and probing costs money.
  // Local providers (LM Studio/Ollama) are ALWAYS probed live below: their
  // catalogs change whenever the user downloads a model, and localhost
  // queries are free. This keeps new downloads visible within 5 minutes
  // (the _modelsCache TTL) instead of the 6-hour discovery cadence.
  //
  // There is deliberately NO hardcoded model list here. A stale guess is
  // worse than a slow answer: it advertises models the user can't reach
  // (wrong provider/no key) and hides ones they can. If discovery hasn't
  // produced a cache yet, we run it now and wait.
  let allModels = [];
  let haveDiscovery = false;
  const readDiscovery = () => {
    try {
      const { getDiscoveredModels } = require('./model-discovery');
      return getDiscoveredModels().filter(m =>
        !m.startsWith('lmstudio/') && !m.startsWith('ollama/') && !m.startsWith('linked/'));   // linked/: added fresh below
    } catch { return []; }
  };

  let discovered = readDiscovery();
  if (discovered.length === 0) {
    // Cold start: no cache on disk yet. Run discovery once and wait for it
    // rather than serving a fabricated list.
    try {
      const { runDiscovery } = require('./model-discovery');
      await runDiscovery();
      discovered = readDiscovery();
    } catch (e) {
      console.error('[gateway] Discovery failed during listModels:', e.message);
    }
  }
  if (discovered.length > 0) { allModels = discovered; haveDiscovery = true; }

  try {
    const lmsResponse = await fetch(`${PROVIDER_URLS.lmstudio}/models`, {
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (lmsResponse.ok) {
      const data = await lmsResponse.json();
      for (const m of (data.data || [])) {
        allModels.push(`lmstudio/${m.id}`);
      }
    }
  } catch { /* LM Studio offline */ }

  try {
    const ollamaResponse = await fetch(`${PROVIDER_URLS.ollama}/models`, {
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (ollamaResponse.ok) {
      const data = await ollamaResponse.json();
      for (const m of (data.data || [])) {
        allModels.push(`ollama/${m.id}`);
      }
    }
  } catch { /* Ollama offline */ }

  // Remote-provider live probes only needed when discovery hasn't run yet
  if (!haveDiscovery) {
    if (getProviderKey('openai')) {
      try {
        const oaiResponse = await fetch(`${getProviderUrl('openai')}/models`, {
          headers: { 'Authorization': `Bearer ${getProviderKey('openai')}` },
          signal: AbortSignal.timeout(5000),
        });
        if (oaiResponse.ok) {
          const data = await oaiResponse.json();
          const chatModels = (data.data || [])
            .filter(m => /^(gpt-[345]|gpt-[345]\.|gpt-4o|o[134])/i.test(m.id) &&
              !/audio|realtime|transcribe|tts|instruct|codex|image|search-api|whisper|translate/i.test(m.id))
            .map(m => `openai/${m.id}`);
          allModels.push(...chatModels);
        }
      } catch { /* OpenAI unreachable */ }
    }

    if (getProviderKey('google')) {
      allModels.push('google/gemini-2.5-flash', 'google/gemini-2.5-pro');
    }
    if (getProviderKey('perplexity')) {
      allModels.push('perplexity/sonar-pro', 'perplexity/sonar');
    }
  }

  // Models on other computers reached over a link (lib/net/linked-models): refreshed here (cached 60 s there, never throws).
  try { for (const e of await require('./net/linked-models').list()) if (!allModels.includes(e.id)) allModels.push(e.id); } catch { /* a link that cannot be asked has none */ }

  const sorted = allModels.sort();

  // Never cache an empty result — that would pin a broken list for the full
  // TTL. Return it uncached so the next call retries.
  if (sorted.length === 0) {
    console.error('[gateway] listModels found no models — not caching, will retry');
    return sorted;
  }
  // Nor a list built from the quick live probes alone (discovery had nothing yet): it is short and would
  // be served for five minutes while discovery finishes. Return it uncached; the next call gets the real list.
  if (!haveDiscovery) {
    console.warn(`[gateway] listModels served ${sorted.length} probed models without a discovery cache — not caching`);
    return sorted;
  }

  _modelsCache = sorted;
  _modelsCacheTime = now;
  _modelsLinkedGen = genAtStart;
  return _modelsCache;
}

// ── Image Support Detection ─────────────────────────────────────────────

function supportsImages(model) {
  const { provider } = resolveProvider(model);
  // Perplexity doesn't accept image content blocks.
  // All other providers: pass images through and let the model decide.
  // LM Studio and Ollama serve many vision-capable models (Qwen3, LLaVA, etc.)
  // — blocking images here silently strips them before the model ever sees them.
  if (provider === 'perplexity') return false;
  // OpenRouter knows each model's inputs; unknown models (not in the catalogue yet) keep their images.
  if (provider === 'openrouter') { try { const m = require('./openrouter').getOpenRouter().info(model); if (m) return !!m.images; } catch { /* no catalogue */ } }
  return true;
}

// ── Pictures per request on a local engine ──────────────────────────────
// A local engine counts the vision tokens of ALL pictures in one request against one budget. A tool loop that views many
// pictures re-sends every earlier one on each call, so the sum passes it (400 media_budget_exceeded). Local providers
// therefore get only the newest pictures; each older one becomes a short text part. Cloud providers are not touched.

const DEFAULT_LOCAL_MAX_IMAGES = 8;
const DROPPED_IMAGE_TEXT = "[earlier picture not re-sent: the local model's picture limit]";
const IMAGE_PART_TYPES = new Set(['image_url', 'input_image', 'image']);
const isImagePart = (p) => !!p && typeof p === 'object' && IMAGE_PART_TYPES.has(p.type);

function countImages(messages) {
  let n = 0;
  for (const m of messages || []) if (m && Array.isArray(m.content)) for (const p of m.content) if (isImagePart(p)) n++;
  return n;
}

/** Pictures one request may carry to this model: maxImages on a local-models entry (local/<id>), else 8. null = not a local engine. */
function localImageBudget(model) {
  let provider, modelId;
  try { ({ provider, modelId } = resolveProvider(model)); } catch { return null; }
  if (!LOCAL_SERVER_PROVIDERS.has(provider)) return null;
  if (provider === 'local') {
    try { const n = require('./local-models').getLocalModels().maxImagesFor(modelId); if (n > 0) return n; } catch { /* no entry: default */ }
  }
  return DEFAULT_LOCAL_MAX_IMAGES;
}

/** Keeps the `budget` newest picture parts (the newest user message's pictures are always kept, even beyond the budget);
 *  older ones become a text part. Returns the same array when nothing is dropped; never mutates the caller's messages. */
function limitImages(messages, budget) {
  if (!Array.isArray(messages) || countImages(messages) <= budget) return messages;
  let protectedIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i] && messages[i].role === 'user') { protectedIdx = i; break; }
  let room = Math.max(0, budget - (protectedIdx >= 0 ? countImages([messages[protectedIdx]]) : 0));
  const out = messages.slice();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (i === protectedIdx || !m || !Array.isArray(m.content) || !countImages([m])) continue;
    const content = m.content.slice();
    for (let j = content.length - 1; j >= 0; j--) {
      if (!isImagePart(content[j])) continue;
      if (room > 0) room--; else content[j] = { type: 'text', text: DROPPED_IMAGE_TEXT };
    }
    out[i] = { ...m, content };
  }
  return out;
}

const mediaBudgetRefusal = (err) => !!err && Number(err.status) === 400 && /media_budget_exceeded/.test(String(err.message || ''));

// ── Look once, note, carry the note (local providers only) ──────────────
// A picture is sent in full only on the step it arrives (tool results after the last assistant message, and everything in
// the newest user message). The conversation request goes FIRST; only after it has completed (for a stream: after the stream
// ended) a short extra call to the same local model describes each new picture, strictly one note call at a time per engine.
// The note is cached by the picture's BYTES plus the serving model and route and replaces the picture in later requests once
// it is ready; an older picture whose note is not ready is sent in full while it fits the budget, and only beyond the budget
// becomes the dropped-picture placeholder (the conversation never waits for a note). Pictures whose
// bytes the hub does not have (http/https URLs) are never reused. limitImages (above) stays as the safety net.

const NOTE_PROMPT = 'Describe this picture for later reference in at most 80 words: people, vehicles and objects, the place, any visible time or camera name, and anything unusual. Plain text only.';
const NOTE_TIMEOUT_MS = 20000;
const NOTE_MAX_UNKNOWN = 3;         // pictures without a note that one request may start a note call for (newest first)
const NOTE_CACHE_MAX = 500;
const IMAGE_NAME_RE = /[^\s"'`()<>[\]{}|,;]+\.(?:jpe?g|png|webp|gif)(?![\w])/gi;

/** Test hooks: describe(part, ctx, signal) -> Promise<string> replaces the real call; timeoutMs replaces the 20 s. */
const noteConfig = { describe: null, timeoutMs: NOTE_TIMEOUT_MS };
const imageNoteCache = {
  map: new Map(),        // key -> note text (insertion order = least recently used first)
  pending: new Map(),    // key -> promise of the note (queued or running; null when it failed)
  get(h) { const v = this.map.get(h); if (v !== undefined) { this.map.delete(h); this.map.set(h, v); } return v; },
  set(h, v) { this.map.delete(h); this.map.set(h, v); while (this.map.size > NOTE_CACHE_MAX) this.map.delete(this.map.keys().next().value); },
  reset() { this.map.clear(); this.pending.clear(); },
};

const sha256 = (s) => require('crypto').createHash('sha256').update(s).digest('hex');

/** The picture's address as written in the part ('' when none). */
function imageData(part) {
  if (!part || typeof part !== 'object') return '';
  const v = part.image_url;
  if (typeof v === 'string') return v;
  if (v && typeof v.url === 'string') return v.url;
  if (part.source && typeof part.source.data === 'string') return part.source.data;
  return '';
}

/** Hash of the picture's BYTES, or null when the hub does not have them (an http/https URL, anything unknown). A data: URL is
 *  hashed by its decoded base64 bytes (a payload that is not canonical base64 by its text, so two different ones never meet). */
function imageBytesHash(part) {
  let s = imageData(part).trim();
  if (!s) return null;
  let payload;
  if (/^data:/i.test(s)) {
    const comma = s.indexOf(',');
    if (comma < 0) return null;
    const head = s.slice(5, comma), rest = s.slice(comma + 1);
    if (/;base64$/i.test(head)) payload = rest; else return sha256('raw:' + rest);
  } else if (part.source && typeof part.source.data === 'string' && part.source.data === s && !/^https?:/i.test(s)) payload = s;
  else return null;
  payload = payload.replace(/\s+/g, '');
  const bytes = Buffer.from(payload, 'base64');
  const canonical = bytes.toString('base64').replace(/=+$/, '') === payload.replace(/=+$/, '');
  return canonical ? sha256(bytes) : sha256('b64:' + payload);
}

/** Cache key of one picture for one engine: sha256(model \n route url \n bytes hash); null when the bytes are not known. */
function noteKey(part, ctx) {
  const h = imageBytesHash(part);
  return h ? sha256(`${ctx.model}\n${ctx.url}\n${h}`) : null;
}

/** The one file name clearly given in the text parts of a message (a tool result naming its picture), or ''. */
function imageNameIn(message) {
  const found = new Set();
  for (const p of Array.isArray(message && message.content) ? message.content : []) {
    if (p && p.type === 'text' && typeof p.text === 'string') for (const m of p.text.matchAll(IMAGE_NAME_RE)) found.add(m[0]);
  }
  return found.size === 1 ? [...found][0] : '';
}

/** The real note call: the same URL, headers and wire shape as a normal request to this model, but straight through
 *  gatewayFetch: no retries, no telemetry record, no spend gate, no tier, no image-budget wrapper. */
async function describeViaModel(part, ctx, signal) {
  let body = { model: ctx.modelId, stream: false, max_tokens: 200, temperature: 0, messages: [{ role: 'user', content: [{ type: 'text', text: NOTE_PROMPT }, part] }] };
  try { applyNoThinking(body, ctx.model, true); } catch { /* optional */ }
  const { response, reqId } = await gatewayFetch(ctx.url, { method: 'POST', headers: ctx.headers, body: stripSurrogates(JSON.stringify(ctx.wireFor ? ctx.wireFor(body) : body)), signal });
  connFields(reqId);   // frees the connection-tracking entry; nothing is recorded
  if (!response.ok) { try { await response.body?.cancel(); } catch { /* ignore */ } return ''; }
  let json = await response.json();
  if (ctx.api === 'responses') json = responsesApi.fromResponsesJSON(json);
  const c = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => (x && x.text) || '').join('') : '';
}

/** One note call, with the per-note timeout (counted from its start) and the conversation's own cancel. Never rejects;
 *  resolves null on failure, timeout or cancel. */
async function runNote(part, ctx, reqSignal) {
  if (reqSignal && reqSignal.aborted) return null;
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (reqSignal) reqSignal.addEventListener('abort', onAbort, { once: true });
  let timer;
  const stop = new Promise(resolve => {
    timer = setTimeout(() => { ac.abort(); resolve(null); }, noteConfig.timeoutMs); if (timer.unref) timer.unref();
    ac.signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  const call = Promise.resolve().then(() => (noteConfig.describe || describeViaModel)(part, ctx, ac.signal)).then(t => String(t || '').trim().slice(0, 800) || null, () => null);
  try { return await Promise.race([call, stop]); }
  finally { clearTimeout(timer); if (reqSignal) reqSignal.removeEventListener('abort', onAbort); }
}

// Note calls run strictly one at a time per engine (route url), after the conversation request that asked for them.
const noteQueues = new Map();   // url -> { running: bool, items: [] }
let noteWork = 0;               // note jobs queued or running, all engines
let noteIdleWaiters = [];
const noteDone = () => { noteWork--; if (noteWork <= 0) { noteWork = 0; const w = noteIdleWaiters; noteIdleWaiters = []; w.forEach(f => f()); } };
/** Resolves when no note call is queued or running (tests; nothing in the app waits for it). */
const notesIdle = () => noteWork <= 0 ? Promise.resolve() : new Promise(r => noteIdleWaiters.push(r));

async function pumpNotes(url) {
  const q = noteQueues.get(url);
  if (!q || q.running) return;
  q.running = true;
  while (q.items.length) {
    const job = q.items.shift();
    let note = null;
    try { note = await runNote(job.part, job.ctx, job.signal); } catch { note = null; }
    if (job.key) {
      if (imageNoteCache.pending.get(job.key) === job.promise) imageNoteCache.pending.delete(job.key);
      if (note) imageNoteCache.set(job.key, note);
    }
    job.resolve(note);
    noteDone();
  }
  q.running = false;
  noteQueues.delete(url);
}

/** Queues the note calls of one request (call it only once the conversation request is done). Jobs of an aborted request are
 *  dropped, a running one is aborted. Pictures with a note or a call under way are skipped; bytes-less (remote URL) pictures
 *  are never cached or shared across requests. */
function enqueueNotes(jobs, ctx, signal) {
  if (!jobs.length || (signal && signal.aborted)) return;
  let q = noteQueues.get(ctx.url);
  if (!q) noteQueues.set(ctx.url, q = { running: false, items: [] });
  for (const j of jobs) {
    if (j.key && (imageNoteCache.map.has(j.key) || imageNoteCache.pending.has(j.key))) continue;
    const job = { part: j.part, key: j.key, ctx, signal };
    job.promise = new Promise(r => { job.resolve = r; });
    if (j.key) imageNoteCache.pending.set(j.key, job.promise);
    noteWork++;
    q.items.push(job);
  }
  pumpNotes(ctx.url);
}

/** Replaces every OLDER picture whose note is ready with that note. An older picture without a ready note (pending, failed,
 *  missing, or an http(s) URL) is sent in full while it fits the budget (limitImages cuts the oldest first). New pictures
 *  (after the last assistant message, plus all in the newest user message) stay and get a background note call.
 *  Never mutates the caller's messages; same array when nothing changes. */
function noteImages(messages, ctx) { return planNotes(messages, ctx).messages; }

/** noteImages plus the note calls to make once the conversation request is done: { messages, jobs: [{ part, key }] }, the new
 *  pictures first (newest first), then up to NOTE_MAX_UNKNOWN older pictures without a note (newest first). Nothing waits:
 *  an older picture whose note is not in the cache (ready) is sent in full for this step (budget permitting). */
function planNotes(messages, ctx) {
  if (!Array.isArray(messages) || !countImages(messages)) return { messages, jobs: [] };
  let lastAssistant = -1, lastUser = -1;
  for (let i = messages.length - 1; i >= 0 && (lastAssistant < 0 || lastUser < 0); i--) {
    const r = messages[i] && messages[i].role;
    if (r === 'assistant' && lastAssistant < 0) lastAssistant = i;
    if (r === 'user' && lastUser < 0) lastUser = i;
  }
  const older = [];   // { i, j, part, key } oldest first
  const fresh = [];   // { part, key } oldest first
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || !Array.isArray(m.content)) continue;
    const isNew = i > lastAssistant || i === lastUser;
    m.content.forEach((p, j) => {
      if (!isImagePart(p)) return;
      const key = noteKey(p, ctx);
      if (isNew) fresh.push({ part: p, key }); else older.push({ i, j, part: p, key });
    });
  }
  // one call per picture within this request (a picture without known bytes is told apart by its address only here)
  const seenIds = new Set();
  const once = (o) => { const id = o.key || 'addr:' + imageData(o.part); if (seenIds.has(id)) return false; seenIds.add(id); return true; };
  const jobs = [];
  for (let k = fresh.length - 1; k >= 0; k--) {   // newest first
    const o = fresh[k];
    if (o.key && (imageNoteCache.map.has(o.key) || imageNoteCache.pending.has(o.key))) { seenIds.add(o.key); continue; }
    if (o.key && once(o)) jobs.push({ part: o.part, key: o.key });   // a remote picture (no bytes, no key) is never reused, so no note is made for it
  }
  if (!older.length) return { messages, jobs };
  let started = 0;
  for (let k = older.length - 1; k >= 0 && started < NOTE_MAX_UNKNOWN; k--) {   // newest first
    const o = older[k];
    if (!o.key || imageNoteCache.map.has(o.key) || imageNoteCache.pending.has(o.key)) continue;   // no bytes (never reused), has a note, or one is on its way
    if (once(o)) { started++; jobs.push({ part: o.part, key: o.key }); }
  }
  const out = messages.slice();
  const contents = new Map();
  for (const o of older) {
    const note = o.key ? imageNoteCache.get(o.key) : undefined;
    if (!note) continue;   // no ready note (pending, failed, missing, or no bytes): the picture stays in full; limitImages cuts by budget
    const name = imageNameIn(messages[o.i]);
    const label = `[picture seen earlier${name ? ', file ' + name : ''}: ${note}]`;
    if (!contents.has(o.i)) contents.set(o.i, messages[o.i].content.slice());
    contents.get(o.i)[o.j] = { type: 'text', text: label };
  }
  if (!contents.size) return { messages, jobs };
  for (const [i, content] of contents) out[i] = { ...messages[i], content };
  return { messages: out, jobs };
}

/** Sends body (OpenAI chat shape) through send(body). To a local engine: older pictures with a ready note become notes (one
 *  without a ready note stays in full while it fits the budget), then the newest-N cut
 *  applies; on a media_budget_exceeded refusal it asks once more with half the pictures, then fails with a plain sentence.
 *  The request goes first and never waits for a note; the note calls for its new pictures are queued once it has completed.
 *  The retry never goes below one picture: a single refused picture is a plain "too large" error without a retry.
 *  ctx = { url, headers, modelId, wireFor, api, signal, deferNotes } for the note calls; with deferNotes(start) the caller
 *  decides when the request counts as completed (a stream: when it has ended) and calls start() then; without it the notes
 *  are queued as soon as send() has returned. signal = the conversation's abort signal (cancels its notes). */
async function sendWithImageBudget(model, body, send, ctx) {
  const budget = localImageBudget(model);
  if (budget == null || !countImages(body.messages)) return send(body);
  const nctx = ctx ? { model, ...ctx } : null;
  const plan = nctx ? planNotes(body.messages, nctx) : { messages: body.messages, jobs: [] };
  const noted = plan.messages;
  const first = limitImages(noted, budget);
  const sentCount = countImages(first);
  const done = (result) => {
    if (nctx && plan.jobs.length) {
      const start = () => enqueueNotes(plan.jobs, nctx, nctx.signal);
      if (typeof nctx.deferNotes === 'function') nctx.deferNotes(start); else start();
    }
    return result;
  };
  const withCause = (msg, cause) => { const e = new Error(msg, { cause }); e.status = 400; return e; };
  let result;
  try { result = await send(first === body.messages ? body : { ...body, messages: first }); }
  catch (err) {
    if (!mediaBudgetRefusal(err)) throw err;
    if (sentCount <= 1) throw withCause('This picture is too large for this local model.', err);   // nothing fewer to try
    const half = Math.max(1, Math.floor(sentCount / 2));
    const second = limitImages(noted, half);
    const n = countImages(second);
    const plain = (cause) => withCause('This local model could not take these pictures, even with fewer of them.', cause);
    if (n >= sentCount) throw withCause('This local model could not take these pictures at once.', err);   // nothing more can be left out
    console.warn(`[gateway] ${model} refused the pictures (media budget); asking again with ${n} instead of ${sentCount}`);
    try { result = await send({ ...body, messages: second }); }
    catch (err2) { throw mediaBudgetRefusal(err2) ? plain(err2) : err2; }
  }
  return done(result);
}

// ── Exports ─────────────────────────────────────────────────────────────

module.exports = {
  localImageBudget, limitImages, sendWithImageBudget, DROPPED_IMAGE_TEXT, noteImages, planNotes, notesIdle, imageNoteCache, noteConfig, NOTE_PROMPT,   // exported for tests
  setSpendGate,
  chatCompletion,
  chatCompletionStream,
  parseSSEStream,
  listModels,
  cachedModels,
  invalidateModelsCache,
  resolveProvider,
  supportsImages,
  GATEWAY_URL,
  getHeaders,
  PROVIDER_URLS,
  transportFor,
  isCyberModel,
  sanitizeTools, // exported for context-size diagnostics (scripts/context-audit.js)
  convertToAnthropicMessages, createAnthropicStreamAdapter, anthropicUsage, applyAnthropicCache, openAiCacheKey, promptCacheSettings, applyEffort, applyNoThinking, effortRoute, sendWithLocalEffort, localEffortRefusal, settleLocalStream, applyTier, sendTiered, tierRefused, FLEX_WAIT_MS,   // exported for tests
};
