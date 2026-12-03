'use strict';
// The message for a model call that ended on the output limit with no reply and no tool call (pure).
const fmt = (n) => Number(n).toLocaleString('en-US');
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== undefined && v !== '' ? Number(v) : null);

function describeLengthStop({ model, maxTokens, usage, timings, ctx, retried } = {}) {
  const u = usage || {}, t = timings || {};
  const generated = num(u.completion_tokens) ?? num(t.predicted_n);
  const promptFromTimings = num(t.prompt_n) === null ? null : num(t.prompt_n) + (num(t.cache_n) || 0);
  const prompt = num(u.prompt_tokens) ?? promptFromTimings;
  const retryNote = retried === 2 ? ' Two more tries on the same local model (low effort, then thinking off) ended the same way. Nothing was sent to any other model.'
    : retried ? ' A second try at low effort, asked to answer briefly, ended the same way.' : '';
  if (generated === null) return `${model} used its whole output allowance (${fmt(maxTokens)} tokens) before writing a reply.${retryNote}`;
  const promptText = prompt === null ? '' : ` (prompt ${fmt(prompt)} tokens)`;
  const window = num(ctx);
  const outOfWindow = window !== null && prompt !== null && prompt + generated >= window - 256;
  const tail = outOfWindow
    ? `ran out of the engine's context window of ${fmt(window)} tokens`
    : `stopped at your Maestro's output limit of ${fmt(maxTokens)} tokens`;
  return `${model} spent ${fmt(generated)} tokens thinking on this call without writing a reply, and ${tail}${promptText}.${retryNote}`;
}

const LOCAL_PROVIDERS = ['local', 'lmstudio', 'ollama', 'omlx', 'ninfer'];
const RESCUE_NUDGE = 'You ran out of room while thinking and wrote no reply. Think briefly and answer now: either make the next tool call or give your reply.';
const RESCUE_NOTICE = 'The local model thought too long without answering; trying once more at low effort.';
const WORKER_RETRY_LINE = '(The local model ran out of room thinking once; it was retried at low effort.)';
const RESCUE_NUDGE_2 = 'Answer now without thinking: make the next tool call or give your reply.';
const RESCUE_NOTICE_2 = 'The local model still thought too long; one last try on the same model, asked to answer without thinking.';
const WORKER_RETRY_LINE_2 = '(The local model ran out of room thinking twice; it was retried at low effort and then with thinking off, on the same model.)';

module.exports = { describeLengthStop, LOCAL_PROVIDERS, RESCUE_NUDGE, RESCUE_NOTICE, WORKER_RETRY_LINE, RESCUE_NUDGE_2, RESCUE_NOTICE_2, WORKER_RETRY_LINE_2 };
