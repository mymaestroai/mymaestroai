'use strict';

// Providers that run on the person's own hardware (mirrors LOCAL_SERVER_PROVIDERS in lib/gateway-client.js, which does not export it).
const LOCAL_USAGE_PROVIDERS = new Set(['lmstudio', 'ollama', 'omlx', 'ninfer', 'local']);
// The usage of one model call when the provider reported none.
//  Real `usage` is returned unchanged. Otherwise nothing is counted unless BOTH hold: the stream ended cleanly (`cleanEnd`: finish
//  reason or [DONE] seen, no error, stall, cut-off or abort) AND the call produced something (`produced`: reply text, raw text, a
//  tool call or a finish reason). A cut-off stream, or one holding only [DONE], gets nothing: it stays unreported and books the
//  whole reservation (and an empty local stream is still retried as empty). Only then:
//  1. llama.cpp's `timings` on its last chunk are the server's own count (prompt_n now + cache_n reused, predicted_n made): used for every turn.
//  2. A net turn on a local model gets the hub's own estimate (what was sent, what came back), marked `estimated`, so the link is
//     billed for what the turn used and not for its whole reservation. Ordinary turns get nothing.
function callUsageFallback({ usage, timings, isNet, provider, cleanEnd, produced, sent, got, estimateTokens }) {
  if (usage) return usage;
  if (!cleanEnd || !produced) return null;
  const fin = (v) => typeof v === 'number' && Number.isFinite(v);
  if (timings && fin(timings.prompt_n) && fin(timings.predicted_n)) {
    const cached = fin(timings.cache_n) ? timings.cache_n : 0;
    return { prompt_tokens: timings.prompt_n + cached, completion_tokens: timings.predicted_n, prompt_tokens_details: { cached_tokens: cached } };
  }
  if (!isNet || !LOCAL_USAGE_PROVIDERS.has(provider) || typeof estimateTokens !== 'function') return null;
  const s = sent || {}; const g = got || {};
  const calls = (g.toolCalls || []).map((c) => (c && (c.name || '')) + (c && typeof c.arguments === 'string' ? c.arguments : JSON.stringify((c && c.arguments) || '')));
  const prompt = String(s.system || '') + JSON.stringify(s.messages || []) + JSON.stringify(s.tools || []);
  const reply = String(g.text || '') + String(g.reasoning || '') + calls.join('');
  return { prompt_tokens: Math.max(1, estimateTokens(prompt)), completion_tokens: Math.max(1, estimateTokens(reply)), estimated: true };
}

module.exports = { callUsageFallback, LOCAL_USAGE_PROVIDERS };
