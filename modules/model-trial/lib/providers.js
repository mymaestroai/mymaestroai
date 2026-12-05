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
    const t0 = now();
    let first = null;
    const res = await fn({
      model: modelId, messages: textMessages(messages), tools: tools || [], system: '', maxTokens: opts.maxTokens, ...extra,
      onDelta: (t) => { if (first === null && t) first = now() - t0; },
    });
    const total = now() - t0;
    const calls = ((res && res.calls) || []).map((c, i) => ({ id: c.callId || c.id || 'call_' + i, name: c.name, args: isObj(c.args) ? c.args : {} }));
    return { text: String((res && res.text) || ''), calls, usage: usageOf(res && res.usage), firstTokenMs: first === null ? total : first, totalMs: total };
  };
}

function gatewayStep(modelId, gw, now) {
  return async (messages, tools, opts = {}) => {
    const t0 = now();
    const resp = await gw.chatCompletionStream(gatewayMessages(messages), {
      model: modelId, max_tokens: opts.maxTokens, ...(tools && tools.length ? { tools } : {}), noRetries: true,
    });
    let text = ''; let first = null; let usage = { in: 0, out: 0 };
    const acc = [];
    for await (const chunk of gw.parseSSEStream(resp)) {
      if (chunk && chunk.usage && Number.isFinite(chunk.usage.prompt_tokens) && Number.isFinite(chunk.usage.completion_tokens)) {
        usage = { in: chunk.usage.prompt_tokens, out: chunk.usage.completion_tokens };
      }
      const d = chunk && Array.isArray(chunk.choices) && chunk.choices[0] ? chunk.choices[0].delta : null;
      if (!d) continue;
      if (typeof d.content === 'string' && d.content) { if (first === null) first = now() - t0; text += d.content; }
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const i = Number.isInteger(tc.index) ? tc.index : 0;
          const c = acc[i] || (acc[i] = { id: '', name: '', args: '' });
          if (typeof tc.id === 'string' && tc.id) c.id = tc.id;
          if (tc.function) {
            if (first === null) first = now() - t0;
            if (typeof tc.function.name === 'string') c.name += tc.function.name;
            if (typeof tc.function.arguments === 'string') c.args += tc.function.arguments;
          }
        }
      }
    }
    const total = now() - t0;
    const calls = acc.filter((c) => c && c.name).map((c, i) => {
      let args = {};
      try { const p = c.args ? JSON.parse(c.args) : {}; args = isObj(p) ? p : { value: p }; } catch { args = {}; }
      return { id: c.id || 'call_' + i, name: c.name, args };
    });
    return { text, calls, usage, firstTokenMs: first === null ? total : first, totalMs: total };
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

module.exports = { stepFor, routeOf, isLocalModel, prefixOf, APP };
