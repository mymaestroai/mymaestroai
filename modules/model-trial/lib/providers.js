'use strict';
// stepFor(modelId, deps) -> step(messages, tools, { maxTokens, stepNo }) -> { text, calls:[{id,name,args}], usage:{in,out}, firstTokenMs, totalMs }
// Mirrors lib/net/model-serve.js: claude-sdk/ -> claudeChat, codex-cli/ -> codexChat, everything else -> gateway streaming completion.
// deps (all optional, for tests): { claude, codex, gateway, now }.
//   deps.claude / deps.codex: async (args) => { text, calls:[{callId,name,args}], usage:{inputTokens,outputTokens} } (call args.onDelta(text) while streaming)
//   deps.gateway: { chatCompletionStream(messages, options) -> response, parseSSEStream(response) -> async iterable of OpenAI chunks }
const path = require('path');

const APP = path.resolve(__dirname, '../../..');
const LOCAL_PREFIXES = ['local/', 'ninfer/', 'ollama/', 'lmstudio/'];
const GATEWAY_PREFIXES = [...LOCAL_PREFIXES, 'anthropic/', 'openai/', 'google/', 'openrouter/'];

function prefixOf(id) { const m = /^([a-z0-9-]+)\//i.exec(String(id || '')); return m ? m[1].toLowerCase() : ''; }
function isLocalModel(id) { const s = String(id || ''); return LOCAL_PREFIXES.some((p) => s.startsWith(p)); }
function cannotTry(id) { return new Error("This model can't be tried here: " + String(id)); }

// Route: 'claude' | 'codex' | 'gateway' | null (linked/ and anything unknown).
function routeOf(id) {
  const s = String(id || '');
  if (s.startsWith('claude-sdk/') && s.length > 'claude-sdk/'.length) return 'claude';
  if (s.startsWith('codex-cli/') && s.length > 'codex-cli/'.length) return 'codex';
  if (GATEWAY_PREFIXES.some((p) => s.startsWith(p) && s.length > p.length)) return 'gateway';
  return null;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// One message's content as plain text (claude/codex take one rendered text transcript, no images).
function plainContent(m) {
  const c = m && m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    if (c.some((p) => p && p.type === 'image')) throw new Error("Images can't be sent to this model here");
    return c.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
  }
  return '';
}
// The Claude and ChatGPT routes build their prompt as one text transcript inside core (lib/net/model-serve-claude.js:211 and
// model-serve-codex.js:250) and take no picture, so a step with an image there makes no call and answers with this marker;
// the vision task's check turns the marker into status 'skipped', detail 'not measured on this route'.
const NOT_MEASURED_MARK = '[model-trial: picture not sent on this route]';
const NOT_MEASURED = 'not measured on this route';
const hasImage = (messages) => (messages || []).some((m) => m && Array.isArray(m.content) && m.content.some((p) => p && p.type === 'image'));
function textMessages(messages) { return (messages || []).map((m) => ({ ...m, content: plainContent(m) })); }

// Harness image parts {type:'image', mime, data} -> OpenAI image_url parts (the gateway converts those for each provider).
function gatewayMessages(messages) {
  return (messages || []).map((m) => {
    if (!Array.isArray(m.content)) return m;
    return { ...m, content: m.content.map((p) => (p && p.type === 'image'
      ? { type: 'image_url', image_url: { url: 'data:' + (p.mime || 'image/png') + ';base64,' + p.data } }
      : p)) };
  });
}

function usageOf(u) {
  const x = u || {};
  return { in: Number(x.inputTokens != null ? x.inputTokens : x.in) || 0, out: Number(x.outputTokens != null ? x.outputTokens : x.out) || 0 };
}

// claude-sdk/ and codex-cli/: one captured-tools call; the first streamed delta is timed.
function subscriptionStep(modelId, fn, now, extra) {
  return async (messages, tools, opts = {}) => {
    if (hasImage(messages)) return { text: NOT_MEASURED_MARK, calls: [], usage: { in: 0, out: 0 }, firstTokenMs: 0, totalMs: 0, finishReason: null, deltas: 0 };
    const t0 = now();
    let first = null; let deltas = 0;
    const res = await fn({
      model: modelId, messages: textMessages(messages), tools: tools || [], system: '', maxTokens: opts.maxTokens, ...extra,
      onDelta: (t) => { if (t) { deltas++; if (first === null) first = now() - t0; } },
    });
    const total = now() - t0;
    const calls = ((res && res.calls) || []).map((c, i) => ({ id: c.callId || c.id || 'call_' + i, name: c.name, args: isObj(c.args) ? c.args : {} }));
    return { text: String((res && res.text) || ''), calls, usage: usageOf(res && res.usage), firstTokenMs: first === null ? total : first, totalMs: total, finishReason: null, deltas };
  };
}

// ---- is the local model loaded? (llama-swap GET /running -> { running: [{ model, state, ... }] }) ----------
const WARM_MESSAGES = [{ role: 'user', content: 'Hi' }];
function proxyBase(env = process.env) { return String(env.MODEL_TRIAL_PROXY || 'http://127.0.0.1:18080').replace(/\/+$/, ''); }
async function fetchRunning(base) {
  try {
    const r = await fetch(base + '/running', { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && Array.isArray(j.running) ? j.running : null;
  } catch { return null; }
}
// loadGuard(modelId, deps) -> { ensure(warm) -> { loadMs: number|null, reloaded } } or null for models that are not local.
// ensure() asks the proxy; when the model is not loaded it runs warm() (a 1-token request) and times it as loadMs.
// loadMs null = the proxy could not be asked (nothing measured). reloaded = it had been loaded earlier in this guard's life.
// deps (tests): { running: async () => [{model,state}] | null, now }
function loadGuard(modelId, deps = {}) {
  if (!isLocalModel(modelId)) return null;
  const now = deps.now || (() => Date.now());
  const running = deps.running || (() => fetchRunning(proxyBase(deps.env)));
  const bare = String(modelId).slice(String(modelId).indexOf('/') + 1);
  let everLoaded = false;
  return {
    async ensure(warm) {
      const list = await running();
      if (!Array.isArray(list)) return { loadMs: null, reloaded: false };
      if (list.some((r) => r && r.model === bare && (!r.state || r.state === 'ready'))) { everLoaded = true; return { loadMs: 0, reloaded: false }; }
      const t0 = now();
      try { await warm(); } catch { /* the real step will report its own error */ }
      const loadMs = now() - t0;
      const reloaded = everLoaded;
      everLoaded = true;
      return { loadMs, reloaded };
    },
  };
}

function gatewayStep(modelId, gw, now) {
  return async (messages, tools, opts = {}) => {
    const t0 = now();
    const resp = await gw.chatCompletionStream(gatewayMessages(messages), {
      model: modelId, max_tokens: opts.maxTokens, ...(tools && tools.length ? { tools } : {}), noRetries: true,
    });
    let text = ''; let first = null; let usage = { in: 0, out: 0 };
    let usageSeen = false; let reasoningChars = 0; let reasoningUsage = null; let deltas = 0; let finishReason = null;
    const acc = [];
    // The local proxy streams its own loading banner (chunks with no id, looks like reasoning) before the model's chunks, which carry an id.
    let idSeen = false; let banner = false; let bannerText = ''; let loadMs = 0;
    for await (const chunk of gw.parseSSEStream(resp)) {
      const hasId = !!(chunk && typeof chunk.id === 'string' && chunk.id);
      if (hasId && !idSeen) { idSeen = true; if (banner) loadMs = now() - t0; }
      if (!idSeen && !hasId && chunk && Array.isArray(chunk.choices) && chunk.choices[0] && chunk.choices[0].delta) {
        const bd = chunk.choices[0].delta;
        const bt = typeof bd.reasoning_content === 'string' ? bd.reasoning_content : (typeof bd.reasoning === 'string' ? bd.reasoning : '');
        if (!banner) { bannerText += bt; if (/^\s*━━━━━/.test(bannerText) || /llama-swap loading model/.test(bannerText)) banner = true; }
        if (banner) continue;
      }
      if (chunk && chunk.usage && Number.isFinite(chunk.usage.prompt_tokens) && Number.isFinite(chunk.usage.completion_tokens)) {
        usage = { in: chunk.usage.prompt_tokens, out: chunk.usage.completion_tokens };
        usageSeen = true;
        const rt = chunk.usage.completion_tokens_details && chunk.usage.completion_tokens_details.reasoning_tokens;
        if (Number.isFinite(rt)) reasoningUsage = rt;
      }
      const ch = chunk && Array.isArray(chunk.choices) && chunk.choices[0] ? chunk.choices[0] : null;
      if (ch && typeof ch.finish_reason === 'string' && ch.finish_reason) finishReason = ch.finish_reason;
      const d = ch ? ch.delta : null;
      if (!d) continue;
      // Reasoning models stream their thinking first (reasoning_content or reasoning): it counts for timing and size, never for the reply.
      const think = typeof d.reasoning_content === 'string' && d.reasoning_content ? d.reasoning_content : (typeof d.reasoning === 'string' ? d.reasoning : '');
      if (think) { if (first === null) first = now() - t0; reasoningChars += think.length; deltas++; }
      if (typeof d.content === 'string' && d.content) { if (first === null) first = now() - t0; text += d.content; deltas++; }
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const i = Number.isInteger(tc.index) ? tc.index : 0;
          const c = acc[i] || (acc[i] = { id: '', name: '', args: '' });
          if (typeof tc.id === 'string' && tc.id) c.id = tc.id;
          if (tc.function) {
            deltas++;
            if (first === null) first = now() - t0;
            if (typeof tc.function.name === 'string') c.name += tc.function.name;
            if (typeof tc.function.arguments === 'string') c.args += tc.function.arguments;
          }
        }
      }
    }
    const total = now() - t0;
    if (banner && !idSeen) loadMs = total;
    if (banner && first !== null) first = Math.max(0, first - loadMs);   // first token counted from when the model itself started
    const calls = acc.filter((c) => c && c.name).map((c, i) => {
      let args = {};
      try { const p = c.args ? JSON.parse(c.args) : {}; args = isObj(p) ? p : { value: p }; } catch { args = {}; }
      return { id: c.id || 'call_' + i, name: c.name, args };
    });
    // Tokens of thinking: the provider's own count when it gives one; all output when nothing but thinking came out; else about 4 characters each.
    const reasoningTokens = reasoningUsage !== null ? reasoningUsage
      : (!reasoningChars ? 0 : (usageSeen && !text && !calls.length && usage.out > 0 ? usage.out : Math.ceil(reasoningChars / 4)));
    return {
      text, calls, usage, firstTokenMs: first === null ? total : first, totalMs: total,
      finishReason, reasoningChars, reasoningTokens, deltas, tokenSource: usageSeen ? 'usage' : 'deltas',
      ...(banner ? { loadMs, loadedInStep: true } : {}),
    };
  };
}

function stepFor(modelId, deps = {}) {
  const route = routeOf(modelId);
  if (!route) throw cannotTry(modelId);
  const now = deps.now || (() => Date.now());
  if (route === 'claude') {
    const fn = deps.claude || ((a) => require(path.join(APP, 'lib/net/model-serve-claude.js')).claudeChat(a));
    return subscriptionStep(modelId, fn, now, {});
  }
  if (route === 'codex') {
    const fn = deps.codex || ((a) => require(path.join(APP, 'lib/net/model-serve-codex.js')).codexChat(a));
    return subscriptionStep(modelId, fn, now, {});
  }
  const gw = deps.gateway || require(path.join(APP, 'lib/gateway-client.js'));
  return gatewayStep(modelId, gw, now);
}

module.exports = { NOT_MEASURED, NOT_MEASURED_MARK, stepFor, routeOf, isLocalModel, prefixOf, loadGuard, proxyBase, WARM_MESSAGES, APP };
