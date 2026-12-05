'use strict';
/**
 * gateway-reasoning.js - visible reasoning on the gateway routes (the reasoning panel above a reply).
 *
 * The Claude client asks for visible thinking itself (lib/sdk-chat). The gateway routes (API keys, OpenRouter, Gemini ...)
 * have to ask each provider in its own form. The caller passes `reasoningPanel: true` in the options of chatCompletionStream
 * (lib/sdk-chat does, for every chat turn, never for Tiger Team members); nothing is asked otherwise. There is no setting:
 * a model that can show its reasoning is always asked to. Every function here only ADDS a "show me the reasoning" field, never an effort level, and only for a
 * model that takes it:
 *
 *   anthropic/   thinking { type: 'adaptive', display: 'summarized' } on Claude 5 and Opus/Sonnet 4.6+, at the start of a
 *                turn only (a tool step needs the earlier thinking blocks back, which the hub does not keep), with the
 *                default temperature and room in max_tokens
 *   openai/      the turn goes to /responses (reasoning.summary 'auto' is added by lib/openai-responses) when the model
 *                is a reasoning model, tools or no tools, effort or none
 *   google/      extra_body.google.thinking_config.include_thoughts: true (the OpenAI-compatible endpoint)
 *   openrouter/  reasoning { enabled: true } for a model whose catalogue lists reasoning: its default effort when no level is set (lib/openrouter requestExtras)
 *   perplexity/  nothing to ask: sonar-reasoning* put <think>...</think> in the reply text; splitThinkTags moves it
 *   local/       nothing to ask: the engine sends reasoning_content, which the page already reads
 *
 * A provider that answers 400 to the field is asked once more without it (the caller does that) and the model is
 * remembered here for a day, so the next turn does not pay a refused request first.
 */

const { quirks } = require('./model-quirks');

const REFUSAL_MS = 24 * 60 * 60 * 1000;
const refused = new Map();   // `${provider}|${modelId}` -> time until which the field is not sent

function keyOf(provider, modelId) { return `${provider}|${modelId}`; }
function refusedNow(key, now = Date.now()) {
  const until = refused.get(key);
  if (until && until > now) return true;
  if (until) refused.delete(key);
  return false;
}
function remember(key, now = Date.now()) {
  if (refused.size >= 500) { for (const [k, until] of refused) if (until <= now) refused.delete(k); }
  if (refused.size >= 500) refused.clear();
  refused.set(key, now + REFUSAL_MS);
}
function forget() { refused.clear(); }   // tests

/** Did the provider refuse the reasoning field itself? A 400/422 whose words name it (`loose`: any 400/403/404/422, for the
 *  OpenAI /responses detour, whose refusals read "organization must be verified", "unsupported value" ...). */
function refusal(err, loose = false) {
  const st = Number(err && err.status);
  if (loose) return [400, 403, 404, 422].includes(st);
  return [400, 422].includes(st) && /thinking|reasoning|summar|thought|include_thoughts|extra_body|adaptive|display/i.test(String((err && err.message) || ''));
}

// Claude models that think adaptively and take display:'summarized' (same set as lib/sdk-chat adaptiveThinking, API ids).
function adaptiveClaude(modelId) {
  return /claude-(opus|sonnet|fable|haiku)-5|claude-(opus|sonnet)-4[-.]([6-9]|1\d)/i.test(String(modelId || ''));
}
const THINKING_ROOM = 4096;   // thinking is spent out of max_tokens: a smaller budget leaves no room for the answer

/** Does the Anthropic request start a turn (the last message is the person's, not a tool result)? */
function startsTurn(anthropicMessages) {
  const last = Array.isArray(anthropicMessages) ? anthropicMessages[anthropicMessages.length - 1] : null;
  if (!last || last.role !== 'user') return false;
  if (!Array.isArray(last.content)) return true;
  return !last.content.some((b) => b && b.type === 'tool_result');
}

/** anthropic/: adds `thinking`. Returns true when it was added. */
function anthropic(body, provider, modelId) {
  if (!adaptiveClaude(modelId) || !quirks(modelId).visibleReasoning || refusedNow(keyOf(provider, modelId))) return false;
  if (body.temperature !== undefined) return false;   // thinking needs the default temperature: the person's own setting wins
  if (!(body.max_tokens >= THINKING_ROOM)) return false;
  if (body.tool_choice && body.tool_choice.type && !['auto', 'none'].includes(body.tool_choice.type)) return false;   // no forced tools with thinking
  if (!startsTurn(body.messages)) return false;
  body.thinking = { type: 'adaptive', display: 'summarized' };
  return true;
}

/** google/: adds the thoughts switch for the Gemini models that think. Returns true when added. */
function google(body, provider, modelId) {
  if (!/gemini-(2\.5|[3-9])|gemini-(pro|flash)(-lite)?-latest/i.test(String(modelId || ''))) return false;
  if (!quirks(modelId).visibleReasoning || refusedNow(keyOf(provider, modelId))) return false;
  const g = { ...((body.extra_body && body.extra_body.google) || {}) };
  g.thinking_config = { ...(g.thinking_config || {}), include_thoughts: true };
  body.extra_body = { ...(body.extra_body || {}), google: g };
  return true;
}

/** OpenAI: should this chat turn go to /responses to get reasoning summaries? */
function openaiViaResponses(transport, body, wanted) {
  if (!wanted || transport.provider !== 'openai' || transport.api !== 'chat') return false;
  if (!/\/chat\/completions$/.test(String(transport.url || ''))) return false;
  const q = quirks(transport.modelId);
  if (!q.reasoning || !q.visibleReasoning) return false;
  return !refusedNow(keyOf('openai', transport.modelId));
}

/** Strip what applyX added, for the retry without it. */
function without(body, field) {
  const plain = { ...body };
  if (field === 'thinking') delete plain.thinking;
  else if (field === 'google') {
    const g = { ...((plain.extra_body && plain.extra_body.google) || {}) };
    if (g.thinking_config) { g.thinking_config = { ...g.thinking_config }; delete g.thinking_config.include_thoughts; if (!Object.keys(g.thinking_config).length) delete g.thinking_config; }
    const eb = { ...plain.extra_body };
    if (Object.keys(g).length) eb.google = g; else delete eb.google;
    if (Object.keys(eb).length) plain.extra_body = eb; else delete plain.extra_body;
  } else if (field === 'openrouter') {
    if (plain.reasoning && typeof plain.reasoning === 'object') {
      const r = { ...plain.reasoning }; delete r.enabled;
      if (Object.keys(r).length) plain.reasoning = r; else delete plain.reasoning;
    }
  }
  return plain;
}

// ── Reasoning written into the reply text ───────────────────────────────
// Gemini's OpenAI-compatible endpoint (with thoughts on) wraps them in <thought>...</thought>; Perplexity's
// sonar-reasoning models in <think>...</think>. The tags can arrive split across chunks.

/** perplexity: models that reason inside the reply text. */
function perplexityThinks(modelId) { return /^sonar-(reasoning|deep-research)/i.test(String(modelId || '')); }

function splitThinkTags(tag) {
  const open = `<${tag}>`, close = `</${tag}>`;
  let inside = false, pending = '', trimNext = false;
  const heldLen = (s, word) => { for (let n = Math.min(word.length - 1, s.length); n > 0; n--) if (word.startsWith(s.slice(s.length - n))) return n; return 0; };
  /** feed(text) -> { content, reasoning } for what is certain so far; flush() -> the rest. */
  function feed(text, final = false) {
    let s = pending + String(text || ''); pending = '';
    let content = '', reasoning = '';
    for (;;) {
      if (trimNext && !inside) { s = s.replace(/^\s+/, ''); if (s) trimNext = false; }
      const word = inside ? close : open;
      const i = s.indexOf(word);
      if (i >= 0) {
        if (inside) reasoning += s.slice(0, i); else content += s.slice(0, i);
        s = s.slice(i + word.length);
        if (inside) trimNext = true;
        inside = !inside;
        continue;
      }
      const hold = final ? 0 : heldLen(s, word);
      const emit = s.slice(0, s.length - hold);
      pending = s.slice(s.length - hold);
      if (inside) reasoning += emit; else content += emit;
      break;
    }
    return { content, reasoning };
  }
  return { feed, flush: () => feed('', true) };
}

/** Rewrites one parsed chat chunk in place: tagged text in delta.content moves to delta.reasoning. */
function splitChunk(splitter, chunk) {
  const d = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
  if (!d || typeof d.content !== 'string' || !d.content) return chunk;
  const { content, reasoning } = splitter.feed(d.content);
  if (content) d.content = content; else delete d.content;
  if (reasoning) d.reasoning = (typeof d.reasoning === 'string' ? d.reasoning : '') + reasoning;
  return chunk;
}

module.exports = { keyOf, refusedNow, remember, forget, refusal, adaptiveClaude, startsTurn, anthropic, google, openaiViaResponses, without, perplexityThinks, splitThinkTags, splitChunk, THINKING_ROOM };
