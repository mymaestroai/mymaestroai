'use strict';
/**
 * One shared-model call answered by this install's Claude subscription (claude-sdk/ ids), for lib/net/model-serve.js.
 *
 * The owner's ruling: this side runs ONLY the model call. The caller's tools run on the caller's side; here they are declared to the
 * model (one in-process MCP server, 'linked') but their handlers never run anything: the first tool_use the model makes is captured
 * and the query is aborted. This side exposes no built-in tool, no file, no shell. Every call is a FRESH query with an empty working
 * folder and an empty Claude config folder, so no home settings, CLAUDE.md, skills, hooks or MCP configs load.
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

/**
 * claudeChat({ model, messages, tools, system, maxTokens, signal, linkId, sdk, env, onDelta })
 *  model: 'claude-sdk/<id>' or the bare id; messages: OpenAI-style; tools: [{ name, description, parameters }] (OpenAI "function" form accepted).
 *  -> { text, calls: [{callId, name, args}], usage: {inputTokens, outputTokens, cacheRead, cacheWrite}, costUsd|null }
 */
async function claudeChat({ model, messages, tools, system, maxTokens, signal, linkId, sdk, env, onDelta } = {}) {
  const specs = (Array.isArray(tools) ? tools : []).map((t) => (t && t.function ? t.function : t)).filter((t) => t && typeof t.name === 'string');
  const byMcp = new Map();   // mcp name -> original name
  for (const t of specs) byMcp.set(mcpName(t.name), t.name);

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
  let cwd = null; let cfg = null;
  try {
    cwd = mkTmp('maestro-link-cwd-');
    cfg = mkTmp('maestro-link-cfg-');

    // The handlers never run anything: the first call is recorded and the query is ended. Reached again: an error text only.
    const handlers = specs.map((t) => sdk.tool(t.name, String(t.description || ''), zodShape(z, t.parameters), async (args) => {
      if (calls.length) return { content: [{ type: 'text', text: 'Not available.' }], isError: true };
      capture(t.name, args, null);
      captured = true;
      try { ac.abort(); } catch { /* ignore */ }
      return { content: [{ type: 'text', text: 'Not available.' }], isError: true };
    }));
    const mcpServers = specs.length ? { [SERVER]: sdk.createSdkMcpServer({ name: SERVER, version: '1.0.0', tools: handlers }) } : {};

    let base = env;
    if (!base) { try { base = require('../billing').claudeClientEnv(process.env); } catch { base = { ...process.env }; } }
    const childEnv = { ...base };
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete childEnv[k];
    childEnv.CLAUDE_CONFIG_DIR = cfg;

    let cli = {};
    try { cli = require('../sdk-loader').cliOptions() || {}; } catch { cli = {}; }
    const bare = String(model || '').replace(/^claude-sdk\//, '');
    const options = {
      ...cli,
      abortController: ac,
      model: bare,
      cwd,
      env: childEnv,
      tools: [],
      allowedTools: [...byMcp.keys()],
      disallowedTools: [],
      mcpServers,
      settingSources: [],
      strictMcpConfig: true,
      plugins: [],
      persistSession: false,
      permissionMode: 'acceptEdits',
      maxTurns: MAX_TURNS,
      includePartialMessages: true,
      systemPrompt: String(system || ''),
    };

    let text = ''; let deltaText = ''; let sawDelta = false;
    let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
    let costUsd = null; let resultErr = null; let gotResult = false;
    const useOf = (u) => ({
      inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
      outputTokens: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
    });
    const emit = (t) => { if (t && typeof onDelta === 'function') { try { onDelta(t); } catch { /* a bad consumer never ends the call */ } } };

    try {
      const q = sdk.query({ prompt: renderTranscript(messages), options });
      for await (const msg of q) {
        if (!msg) continue;
        if (msg.type === 'stream_event' && msg.event && msg.event.type === 'content_block_delta' && msg.event.delta && msg.event.delta.type === 'text_delta' && typeof msg.event.delta.text === 'string') {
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
          if (msg.message.usage && !gotResult) usage = useOf(msg.message.usage);
          if (calls.length && !captured) { captured = true; try { ac.abort(); } catch { /* ignore */ } break; }
        } else if (msg.type === 'result') {
          gotResult = true;
          if (msg.usage) usage = useOf(msg.usage);
          if (typeof msg.total_cost_usd === 'number') costUsd = msg.total_cost_usd;   // a fresh query: this call's own cost
          if (msg.is_error) resultErr = String(msg.result || msg.subtype || 'claude call failed');
        }
      }
    } catch (e) {
      // an abort we caused (a captured tool call) is a normal end; a canceled or timed-out call is the caller's to handle
      if (!captured) throw toErr(e);
    }
    if (signal && signal.aborted && !captured) throw plainError('canceled');
    if (resultErr && !calls.length) throw toErr(resultErr);
    return { text: text || deltaText, calls, usage, costUsd };
  } finally {
    if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
    for (const d of [cwd, cfg]) { if (d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* a leftover temp folder is harmless */ } } }
  }
}

module.exports = { claudeChat, renderTranscript, mcpName, SERVER, PREFIX };
