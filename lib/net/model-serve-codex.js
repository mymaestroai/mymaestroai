'use strict';
/**
 * One shared-model call answered by this install's ChatGPT subscription (codex-cli/ ids), for lib/net/model-serve.js.
 *
 * The owner's ruling: this side runs ONLY the model call. The caller's tools run on the caller's side; here they are declared to the
 * model as Codex CLIENT-DEFINED tools (thread/start dynamicTools). When the model calls one, Codex sends the server request
 * `item/tool/call`; we record {callId, name, args}, answer it "Not available." (success:false) and end the turn: nothing runs.
 * Every built-in Codex tool is switched off (TOOL_OFF below); should the model reach one anyway (an approval request, or a started
 * shell / file-change / MCP / web-search / sub-agent item) it is DENIED, the turn is interrupted and the call fails with REFUSED.
 * Every call is a FRESH `codex app-server` process with an empty working folder (removed after), read-only sandbox, approvals "never",
 * no MCP servers of ours. The sign-in is the app's own (CODEX_HOME as its Codex agents get it): nothing is copied or read here.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { renderTranscript } = require('./model-serve-claude');

const PREFIX = 'codex-cli/';
const REFUSED = 'refused: the model tried to use a tool of this computer';
const NOT_SIGNED_IN = 'ChatGPT is not signed in on this computer.';
const NOT_AVAILABLE = 'Not available.';
const END_GRACE_MS = 3000;

/**
 * Every feature flag that adds a tool (or reaches outside the folder) in codex-cli 0.173, from `codex features list` (the ones listed
 * `true` there, plus the ones that are false by default so a config file cannot turn them on). Set through thread/start `config`.
 * Not switchable by any key: apply_patch and update_plan (contained by the read-only sandbox + approvalPolicy never; an attempt to
 * change a file arrives as a fileChange approval/item and is denied as a violation).
 */
const TOOL_OFF_FEATURES = Object.freeze([
  'shell_tool', 'unified_exec', 'unified_exec_tty', 'shell_snapshot', 'write_stdin_approval',   // shell / exec_command / write_stdin
  'apps', 'tool_suggest', 'plugins', 'remote_plugin', 'plugin_sharing',                          // apps / connectors / plugin tools
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'computer_use',
  'code_mode', 'code_mode_host', 'code_mode_only', 'multi_agent', 'multi_agent_v2', 'memories',   // code mode, sub-agents, memories
  'view_image', 'image_generation', 'skill_search', 'goals', 'sleep_tool', 'hooks',
  'standalone_web_search', 'web_search_cached', 'web_search_request', 'request_permissions_tool', 'in_app_local_automation',
]);
/** The thread/start `config` overrides: all of the above off, web search disabled, no mcp_servers key at all. */
function toolOffConfig() {
  const features = {};
  for (const k of TOOL_OFF_FEATURES) features[k] = false;
  return { features, web_search: 'disabled', project_doc_max_bytes: 0 };   // 0: no AGENTS.md / project docs reach the model
}

/**
 * Inside the box (lib/net/codex-box) the tool-off list is the SAME full list as locally, the shell family included: the box holds this
 * computer's ChatGPT sign-in file (read-only), so a shell there (`cat /codex-home/auth.json`) would hand the token to the other
 * computer's prompt. Shell / file items stay violations, approvals never.
 */
function boxToolConfig() { return toolOffConfig(); }
/** Sandbox inside the box: Codex's own sandbox (bubblewrap / landlock) cannot start in an unprivileged container without capabilities, and the container (read-only root, tmpfs, no mounts but the sign-in, no route out but the proxy) is the real boundary. */
const BOX_SANDBOX = 'danger-full-access';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const SIGNIN_RE = /not logged in|log ?in|sign(ed)? ?in|authenticat|unauthorized|\b401\b|token.*(expired|invalid|revoked)|refresh token/i;
const isSignInError = (e) => SIGNIN_RE.test(String((e && e.message) || e || ''));
const plain = (m) => new Error(m);
/** Anything token-like out of a text that may go to the other computer: JWTs, Bearer values, access/refresh/id token values. */
function scrubSecrets(text) {
  return String(text == null ? '' : text)
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[removed]')
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [removed]')
    .replace(/((?:access|refresh|id)[_-]?token)(\\?["']?\s*[:=]\s*\\?["']?)[^\s"',;&}\\]+/gi, '$1$2[removed]');
}
const toErr = (e) => {
  const msg = scrubSecrets(String((e && e.message) || e || '').split('\n')[0]).replace(/(?:\/[\w.@-]+){2,}/g, '').trim().slice(0, 200);
  return plain(msg || 'codex call failed');
};

/** B's tools -> Codex dynamicTools (a tool whose name Codex cannot take is not offered). */
function dynamicToolsOf(tools) {
  const out = []; const seen = new Set();
  for (const t of (Array.isArray(tools) ? tools : []).map((x) => (x && x.function ? x.function : x))) {
    if (!t || typeof t.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(t.name) || seen.has(t.name)) continue;
    seen.add(t.name);
    out.push({ type: 'function', name: t.name, description: String(t.description || ''), inputSchema: isObj(t.parameters) ? t.parameters : { type: 'object', properties: {} } });
  }
  return out;
}

/** Items that mean the model used a built-in tool of this computer (a dynamicToolCall is ours; messages / reasoning / plans are text). */
const FORBIDDEN_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'collabAgentToolCall', 'subAgentActivity', 'webSearch', 'imageView', 'imageGeneration']);

/** Denials for the server requests that must never arrive; null = answered with a JSON-RPC error (also a refusal). */
function denialFor(method) {
  switch (method) {
    case 'item/commandExecution/requestApproval': return { decision: 'decline' };
    case 'item/fileChange/requestApproval': return { decision: 'decline' };
    case 'applyPatchApproval':
    case 'execCommandApproval': return { decision: 'denied' };
    case 'mcpServer/elicitation/request': return { action: 'decline' };
    default: return null;   // item/permissions/requestApproval, item/tool/requestUserInput, ...: refused with an error
  }
}

const MCP_PROBLEM = 'ChatGPT models can\'t be shared from this computer while Codex has its own MCP servers set up.';
/**
 * null, or the plain sentence when the Codex home's config.toml sets up MCP servers of its own (Codex would load them and could run
 * them here). Reads ONLY config.toml (never the sign-in file). env = the child env (CODEX_HOME, else HOME/.codex).
 */
function codexHomeProblem(env) {
  const e = env || process.env;
  const home = e.CODEX_HOME || path.join(e.HOME || os.homedir(), '.codex');
  let txt;
  try { txt = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch (err) { return err && err.code === 'ENOENT' ? null : (err && err.code === 'ENOTDIR' ? null : MCP_PROBLEM); }
  return /^\s*\[\s*(?:\[\s*)?["']?mcp_servers["']?\s*[.\]]|^\s*["']?mcp_servers["']?\s*=|^\s*\[\s*(?:\[\s*)?mcp_servers\s*\]/m.test(txt) ? MCP_PROBLEM : null;
}

function codexEnv(env) {
  const childEnvLib = require('../child-env');
  const base = { ...(env || process.env) };
  for (const k of childEnvLib.CLIENT_EXCLUDE.codex) delete base[k];   // an API key never switches Codex off the subscription
  const e = childEnvLib.envForAgent(null, { base, client: 'codex', isLead: () => false, secrets: () => undefined });
  return require('../codex-cli').withNode(e);
}

/**
 * codexChat({ model, messages, tools, system, maxTokens, signal, onDelta, onUsage, appServer, env, bin })
 *  model: 'codex-cli/<id>' or the bare id; messages: OpenAI-style; tools: [{ name, description, parameters }] (OpenAI "function" form accepted).
 *  appServer: test hook, (opts) => client with initialize/request/close/whenExited; opts has onNotification and onServerRequest.
 *  -> { text, calls: [{callId, name, args}], usage: {inputTokens, outputTokens, cacheRead, cacheWrite}, costUsd: null }
 */
async function codexChat({ model, messages, tools, system, maxTokens, signal, onDelta, onUsage, appServer, env, bin, box } = {}) {
  // box: a lib/net/codex-box box ({ acquire() -> { bin, args, env, release() } }). Default: the app's box, so a served call never runs
  // codex on this computer; null = run it locally (a test stand-in via appServer does that unless it passes a box).
  if (box === undefined) box = appServer ? null : require('./codex-box').getCodexBox();
  const FORBID = FORBIDDEN_ITEMS;   // the same in the box: a shell or file item there is a violation too
  let lease = null;
  const specs = dynamicToolsOf(tools);
  const bare = String(model || '').startsWith(PREFIX) ? String(model).slice(PREFIX.length) : String(model || '');
  if (!bare) throw new Error('No ChatGPT model was named for this request.');   // never fall back to Codex's own default model
  const calls = [];
  let text = ''; let sawDelta = false; const streamed = new Set();
  let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
  let violation = false; let signInFail = false; let failure = null;
  let threadId = null; let turnId = null; let ending = false; let turnDone = false;
  let finish; const done = new Promise((r) => { finish = r; });
  let client = null; let cwd = null;

  const emit = (t) => { if (t && typeof onDelta === 'function') { try { onDelta(t); } catch { /* a bad consumer never ends the call */ } } };
  const interrupt = () => {
    if (!client || !threadId || !turnId) return;
    try { Promise.resolve(client.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 5000 })).catch(() => {}); } catch { /* ignore */ }
  };
  // end the turn: ask Codex to stop, and stop waiting for it after a short grace
  const endTurn = () => {
    if (ending) return; ending = true;
    interrupt();
    const t = setTimeout(() => finish('ended'), END_GRACE_MS); if (t.unref) t.unref();
  };
  const violate = () => { violation = true; endTurn(); };

  const onNotification = (method, p) => {
    p = p || {};
    if (p.threadId && threadId && p.threadId !== threadId) return;
    switch (method) {
      case 'item/agentMessage/delta':
        if (calls.length) return;   // text after a captured call is never appended
        if (typeof p.delta === 'string' && p.delta) { sawDelta = true; streamed.add(p.itemId); text += p.delta; emit(p.delta); }
        return;
      case 'item/started':
        if (p.item && FORBID.has(p.item.type)) violate();
        return;
      case 'item/completed': {
        const it = p.item || {};
        if (FORBID.has(it.type)) { violate(); return; }
        if (it.type === 'agentMessage' && typeof it.text === 'string' && it.text && !streamed.has(it.id) && !calls.length) { text += it.text; emit(it.text); }
        return;
      }
      case 'thread/tokenUsage/updated': {
        const t = (p.tokenUsage && p.tokenUsage.total) || {};
        const inp = Number(t.inputTokens) || 0; const cached = Number(t.cachedInputTokens) || 0; const out = Number(t.outputTokens) || 0;
        usage = { inputTokens: Math.max(usage.inputTokens, inp), outputTokens: Math.max(usage.outputTokens, out), cacheRead: Math.max(usage.cacheRead, cached), cacheWrite: 0 };
        if (typeof onUsage === 'function') { try { onUsage({ ...usage }, null); } catch { /* never ends the call */ } }
        return;
      }
      case 'error': {
        const msg = (p.error && p.error.message) || 'Codex error';
        if (!p.willRetry) { if (isSignInError(msg)) signInFail = true; if (!failure) failure = msg; }
        return;
      }
      case 'turn/completed': {
        const t = p.turn || {};
        if (turnId && t.id && t.id !== turnId) return;
        turnDone = true;   // the turn result is final: text gathered so far (maybe no calls) is the answer
        if (t.status === 'failed') { const msg = (t.error && t.error.message) || 'Codex turn failed'; if (isSignInError(msg)) signInFail = true; if (!failure) failure = msg; }
        finish('completed');
        return;
      }
      default:
    }
  };

  const onServerRequest = async (method, p) => {
    p = p || {};
    if (method === 'item/tool/call') {
      const first = !calls.length && !violation;
      if (first && specs.some((s) => s.name === p.tool)) {
        let args = p.arguments;
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
        calls.push({ callId: typeof p.callId === 'string' && p.callId ? p.callId : 'call_' + crypto.randomBytes(8).toString('hex'), name: p.tool, args: isObj(args) ? args : {} });
        if (typeof p.turnId === 'string' && p.turnId) turnId = p.turnId;
        setImmediate(endTurn);   // after the answer below is written
      } else if (first) { violate(); }   // a tool name we never offered
      return { contentItems: [{ type: 'inputText', text: NOT_AVAILABLE }], success: false };
    }
    if (method === 'account/chatgptAuthTokens/refresh') { signInFail = true; if (!failure) failure = 'sign-in expired'; setImmediate(endTurn); return null; }
    violate();   // approvals, user-input, elicitation, permissions...: nothing of this computer may run
    return denialFor(method);
  };

  const ac = signal;
  const onAbort = () => { endTurn(); };
  if (ac) { if (ac.aborted) onAbort(); else ac.addEventListener('abort', onAbort, { once: true }); }

  try {
    let opts;
    if (box) {   // `docker exec -i <fresh box> codex app-server`: the process runs in the box, here is only the docker CLI
      lease = await box.acquire();
      opts = { bin: lease.bin, args: lease.args, cwd: os.tmpdir(), env: lease.env, agentName: 'link-share', onNotification, onServerRequest, scopeWrap: null, memWatch: null };
    } else {
      cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-link-codex-'));
      const childEnv = codexEnv(env);
      const problem = codexHomeProblem(childEnv);
      if (problem) throw plain(problem);
      opts = { bin: bin || require('../codex-cli').resolveBinary(), cwd, env: childEnv, agentName: 'link-share', onNotification, onServerRequest };
      if (!appServer && !opts.bin) throw plain('ChatGPT (Codex) is not installed on this computer.');
    }
    client = appServer ? appServer(opts) : new (require('../codex-cli/app-server').AppServerClient)(opts);
    // An exit is a failure only BEFORE turn/completed (checked when the handler runs, a microtask later, so a turn/completed that arrives in
    // the same tick as the exit wins). After turn/completed, or after a call was captured, the process ending is the normal end.
    const exited = client.whenExited ? client.whenExited().then((e) => { if (turnDone || calls.length) return; failure = failure || (e && e.message) || 'codex exited'; finish('exited'); }) : null;
    void exited;

    await client.initialize('0', { experimentalApi: true });
    const params = {
      cwd: box ? '/work' : cwd, sandbox: box ? BOX_SANDBOX : 'read-only', approvalPolicy: 'never', ephemeral: true,
      config: box ? boxToolConfig() : toolOffConfig(),
      developerInstructions: String(system || '') + (String(system || '') ? '\n\n' : '') +
        'You have no tools on this computer. The only tools you can call are the ones listed as available to you; answer in plain text otherwise.',
    };
    if (bare) params.model = bare;
    if (specs.length) params.dynamicTools = specs;
    const th = await client.request('thread/start', params);
    threadId = th && th.thread && th.thread.id;
    if (!threadId) throw plain('codex gave no thread');
    if (ending) throw plain('canceled');
    const tr = await client.request('turn/start', { threadId, input: [{ type: 'text', text: renderTranscript(messages) }] });
    if (!turnId) turnId = (tr && tr.turn && tr.turn.id) || null;
    if (ending) interrupt();   // a cancel or capture that came while turn/start was in flight
    await done;
  } catch (e) {
    if (!violation && !calls.length) {
      if (signal && signal.aborted) throw withUsage(plain('canceled'), usage);
      if (signInFail || isSignInError(e)) throw withUsage(plain(NOT_SIGNED_IN), usage);
      throw withUsage(toErr(e), usage);
    }
  } finally {
    if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
    if (client) { try { client.close(); } catch { /* ignore */ } }
    if (cwd) { try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* a leftover temp folder is harmless */ } }
    if (lease) { try { await lease.release(); } catch (e) { console.error('[net] codex box could not be removed (the boot sweep retries):', e.message); } }
  }
  if (violation) throw withUsage(plain(REFUSED), usage);
  if (calls.length) return { text, calls, usage, costUsd: null };
  if (signal && signal.aborted) throw withUsage(plain('canceled'), usage);
  if (signInFail) throw withUsage(plain(NOT_SIGNED_IN), usage);
  if (failure) throw withUsage(toErr(failure), usage);
  void sawDelta; void maxTokens;
  return { text, calls, usage, costUsd: null };
}
function withUsage(err, usage) { err.usage = { ...usage }; err.costUsd = null; return err; }

module.exports = { scrubSecrets, codexChat, codexHomeProblem, codexEnv, toolOffConfig, boxToolConfig, BOX_SANDBOX, TOOL_OFF_FEATURES, dynamicToolsOf, REFUSED, NOT_SIGNED_IN, PREFIX };
