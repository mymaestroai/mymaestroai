'use strict';

/**
 * welcome.js — first-run setup (the /welcome page) and the one-time setup code that guards it.
 *
 * Until the first admin account exists, creating it needs the setup code the installer prints (data/setup-token, or
 * HUB_SETUP_TOKEN for scripted installs), so no other program on the machine can claim the hub. The Welcome page
 * then connects one way for agents to think (a Claude or ChatGPT subscription, an API key, or a local model), proves it with a
 * real request, and gives the lead agent that model. Everything here is reusable by `mymaestro` (scripts/hub-cli.js).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HUB_DIR = path.join(__dirname, '..');
const PRODUCT = 'My Maestro AI';

// The API providers the Welcome page offers (Perplexity is added later in Settings: it is not a good first brain for a
// lead agent). Each lists its models, which proves the key without spending.
const API_PROVIDERS = {
  anthropic: {
    label: 'Anthropic (Claude API)', keyUrl: 'https://console.anthropic.com/settings/keys',
    list: (key) => ({ url: 'https://api.anthropic.com/v1/models?limit=100', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }),
    chat: (id) => /^claude-/.test(id),
    rank: (id) => versionScore(id) * 10 + (/sonnet/.test(id) ? 30 : /opus/.test(id) ? 20 : /fable/.test(id) ? 10 : 0),   // newest first; Sonnet is the everyday default
  },
  openai: {
    label: 'OpenAI (GPT API)', keyUrl: 'https://platform.openai.com/api-keys',
    list: (key) => ({ url: 'https://api.openai.com/v1/models', headers: { Authorization: `Bearer ${key}` } }),
    chat: (id) => /^(gpt-\d|o\d)/.test(id) && !/(audio|realtime|transcribe|tts|image|search|embed|codex|instruct)/.test(id),
    rank: (id) => versionScore(id) * 10 + (/^gpt-/.test(id) ? 20 : 0) - (/(mini|nano)/.test(id) ? 100 : 0) - (/\d{4}-\d{2}-\d{2}/.test(id) ? 50 : 0),
  },
  google: {
    label: 'Google (Gemini API)', keyUrl: 'https://aistudio.google.com/apikey',
    list: (key) => ({ url: 'https://generativelanguage.googleapis.com/v1beta/openai/models', headers: { Authorization: `Bearer ${key}` } }),
    chat: (id) => /^gemini-/.test(id) && !/(embed|image|tts|audio|live|vision)/.test(id),
    rank: (id) => versionScore(id) * 10 + (/pro/.test(id) ? 30 : /flash/.test(id) ? 15 : 20) - (/(lite|preview|exp)/.test(id) ? 50 : 0),   // newest generation first
  },
  // OpenRouter: one key, many vendors. Its model list is public, so the key is proved by OpenRouter's free key check.
  openrouter: { label: 'OpenRouter (many vendors, one key)', keyUrl: 'https://openrouter.ai/keys' },
};

// Local engines the Welcome page looks for, in order. The hub's own proxy (Local models page) comes first.
const LOCAL_ENGINES = [
  { provider: 'local', label: 'Local models (your Maestro\'s own proxy)' },
  { provider: 'lmstudio', label: 'LM Studio' },
  { provider: 'ollama', label: 'Ollama' },
  { provider: 'omlx', label: 'oMLX' },
  { provider: 'ninfer', label: 'NInfer' },
];
const LOCAL_ENV = ['LM_STUDIO_URL', 'OLLAMA_URL', 'OMLX_URL', 'NINFER_URL', 'LOCAL_MODELS_URL'];

/** A rough "newer is bigger" score from the version in a model id (gpt-6 > gpt-5.5 > gpt-5; claude-opus-5-5 > -5).
 *  Only short numbers count: dates, snapshot suffixes (-0613) and preview stamps (-10-2025) are ignored. */
function versionScore(id) {
  // One pass per kind, full dates first: "gpt-5-2025-08-07" must not lose its "5" to the month-year rule.
  const s = String(id).replace(/-?\d{4}-\d{2}-\d{2}/g, '').replace(/\d{8}/g, '').replace(/-\d{1,2}-\d{4}\b/g, '').replace(/-\d{4}\b/g, '');
  const nums = (s.match(/(?<![\d.])\d{1,2}(\.\d{1,2})?(?![\d])/g) || []).slice(0, 2);
  let score = 0, scale = 10;
  for (const n of nums) { score += parseFloat(n) * scale; scale /= 10; }
  return Math.min(score, 99);
}

// The newest Opus in a list of 'claude-sdk/<id>' models, by version (claude-opus-5-5 is 5.5, claude-opus-5 is 5.0; a date suffix
// such as -20250514 is not a version). null when the list has none: then the caller keeps its own default.
function newestOpus(models) {
  let best = null, bestV = null;
  for (const m of Array.isArray(models) ? models : []) {
    const r = /^claude-sdk\/claude-opus-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(String(m || ''));
    if (!r) continue;
    const v = [Number(r[1]), Number(r[2] || 0)];
    if (!bestV || v[0] > bestV[0] || (v[0] === bestV[0] && v[1] > bestV[1])) { best = m; bestV = v; }
  }
  return best;
}

// ── "At the machine itself" (the kiosk): the first account needs no setup code ──
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip'];
/** The host part of a Host header, lower case, without the port ('[::1]:3000' -> '[::1]'); '' when it is not a plain host. */
function hostOnly(h) {
  const s = String(h || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[')) { const m = s.match(/^(\[[0-9a-f:.]+\])(?::\d{1,5})?$/); return m ? m[1] : ''; }
  const m = s.match(/^([a-z0-9.-]+)(?::\d{1,5})?$/);
  return m ? m[1] : '';
}
/**
 * True for a request made at the machine itself: the connection comes from loopback, nothing says it was relayed (no
 * proxy or Tailscale header) and the address typed is 127.0.0.1, localhost or [::1]. Says nothing about accounts.
 */
function isAtMachine(req) {
  try {
    if (!req || typeof req !== 'object') return false;
    const sock = req.socket || req.connection;
    const addr = sock && sock.remoteAddress;
    if (typeof addr !== 'string' || !LOOPBACK_ADDRS.has(addr.toLowerCase())) return false;
    const headers = req.headers || {};
    for (const k of Object.keys(headers)) {
      const key = k.toLowerCase();
      if (PROXY_HEADERS.includes(key) || key.startsWith('tailscale-')) return false;
    }
    let host;
    for (const k of Object.keys(headers)) if (k.toLowerCase() === 'host') host = headers[k];
    if (Array.isArray(host)) return false;
    return LOCAL_HOSTS.has(hostOnly(host));
  } catch { return false; }
}

/** Setting firstRunTwoFactor: 'ask' (default: two-factor is part of first run) or 'later' (left to the reminder bar). */
function firstRunTwoFactor(value) { return value === 'later' ? 'later' : 'ask'; }

function createWelcome(deps = {}) {
  const dataDir = deps.dataDir || path.join(HUB_DIR, 'data');
  const workspacesDir = deps.workspacesDir || path.join(HUB_DIR, 'workspaces');
  const env = deps.env || require('./hub-secrets').envView();   // READ view only (HUB_SETUP_TOKEN lives in the store, not process.env); never passed to a child
  const childEnv = deps.env || process.env;   // what may reach a child process (codex, the Claude client)
  const settings = () => deps.settings || require('./settings');
  const claudeAuth = () => deps.claudeAuth || require('./claude-auth');
  const codex = () => deps.codex || require('./codex-cli');
  const doFetch = deps.fetch || ((...a) => fetch(...a));
  const tokenFile = path.join(dataDir, 'setup-token');

  // ── The one-time setup code ──
  function readToken() {
    if (env.HUB_SETUP_TOKEN) return String(env.HUB_SETUP_TOKEN).trim();
    try { return fs.readFileSync(tokenFile, 'utf8').trim(); } catch { return ''; }
  }
  /** The code that must accompany the first-admin request; created once (0600) and kept until that admin exists. */
  function ensureSetupToken() {
    const existing = readToken();
    if (existing) return existing;
    const t = crypto.randomBytes(24).toString('base64url');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenFile, t + '\n', { mode: 0o600 });
    try { fs.chmodSync(tokenFile, 0o600); } catch { /* filesystem without modes */ }
    return t;
  }
  function checkSetupToken(given) {
    const t = readToken();
    if (!t || !given) return false;
    const a = Buffer.from(String(given).trim());
    const b = Buffer.from(t);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  function clearSetupToken() { try { fs.unlinkSync(tokenFile); } catch { /* already gone */ } }

  // ── Progress: started when the first account is made on the Welcome page, finished at Maestro's first answer (or
  // when the owner skips). While it is unfinished, "/" sends the administrator back to /welcome, which picks the step
  // from what is already done: a closed tab, or one Claude's sign-in page replaced, resumes where it stopped.
  const progressFile = path.join(dataDir, 'welcome.json');
  function progress() {
    try { return JSON.parse(fs.readFileSync(progressFile, 'utf8')) || {}; } catch { return {}; }
  }
  function saveProgress(p) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(progressFile, JSON.stringify(p, null, 2) + '\n', { mode: 0o600 });
  }
  function markStarted() {
    const p = progress();
    if (!p.startedAt) saveProgress({ ...p, startedAt: new Date().toISOString() });
  }
  function markFinished(how = 'done') {
    const p = progress();
    if (!p.finishedAt) saveProgress({ ...p, finishedAt: new Date().toISOString(), how: how === 'skip' ? 'skip' : 'done' });
  }
  function unfinished() { const p = progress(); return !!p.startedAt && !p.finishedAt; }
  function markClaudeOk() { saveProgress({ ...progress(), claudeOkAt: new Date().toISOString() }); }
  function markChatGPTOk() { saveProgress({ ...progress(), chatgptOkAt: new Date().toISOString() }); }

  // ── The setup interview's own place: the lead agent keeps it in its Record setup-interview.md, whose first line is
  // "Status: in progress" or "Status: complete" (templates/workspaces/maestro/SETUP-INTERVIEW.md). The Welcome page's
  // "You're all set" screen points back to the interview until it is complete. 'unknown' = no Record or no status line
  // (an older playbook, or the interview never started).
  function interviewStatus(leadName) {
    if (!/^[a-z0-9_-]+$/i.test(String(leadName || ''))) return 'unknown';
    let text = '';
    try { text = fs.readFileSync(path.join(workspacesDir, String(leadName), 'records', 'setup-interview.md'), 'utf8').slice(0, 4000); }
    catch { return 'unknown'; }
    const m = text.match(/^[\s>*_-]*status[*_]*\s*:[*_\s]*(complete|in progress)\b/im);
    return !m ? 'unknown' : (m[1].toLowerCase() === 'complete' ? 'complete' : 'in-progress');
  }

  // Claude is ready to think when it is really signed in (the token the client uses exists) or a Welcome check passed.
  // Having the `claude` program alone does not count: installed but signed out, a resumed setup used to skip the AI step.
  function claudeReady() {
    try { const a = claudeAuth(); if (typeof a.hasSignIn === 'function' && a.hasSignIn()) return true; } catch { /* not installed */ }
    if (progress().claudeOkAt) return true;
    try { const w = (settings().get() || {}).welcome; if (w && w.provider === 'claude') return true; } catch { /* no settings */ }   // a check passed before claudeOkAt existed
    return false;
  }

  // ChatGPT counts once a check passed and Codex is still here. A stored sign-in alone does not: it may be an API key's,
  // and until a check passes the lead agent is still on its Claude default.
  function chatgptReady() {
    try { return !!progress().chatgptOkAt && !!codex().resolveBinary(env); } catch { return false; }
  }

  // ── Is there a way for agents to think? ──
  function localConfigured() {
    let s = {};
    try { s = settings().get() || {}; } catch { /* no settings yet */ }
    if (['lmstudio', 'ollama', 'omlx', 'ninfer'].some(p => s.providers && s.providers[p] && s.providers[p].url)) return true;
    if (LOCAL_ENV.some(k => env[k])) return true;
    try { if (JSON.parse(fs.readFileSync(path.join(dataDir, 'local-models.json'), 'utf8')).enabled) return true; } catch { /* not set up */ }
    const w = s.welcome && s.welcome.provider;   // a local engine connected on the Welcome page (the hub's proxy has no URL)
    return !!w && LOCAL_ENGINES.some(e => e.provider === w);
  }
  function hasProvider() {
    let key = false, claude = false;
    try { key = settings().hasAnyApiKey(); } catch { /* settings unreadable */ }
    claude = claudeReady();
    return key || claude || chatgptReady() || localConfigured();
  }
  function providerSummary() {
    const out = {};
    for (const p of Object.keys(API_PROVIDERS)) { try { out[p] = !!settings().getProviderKey(p); } catch { out[p] = false; } }
    try { out.claude = claudeAuth().hasSdkCredentials(); } catch { out.claude = false; }   // on this computer (maybe signed out)
    out.claudeReady = claudeReady();
    try { out.chatgpt = !!env.HOME && !!codex().resolveBinary(env); } catch { out.chatgpt = false; }   // Codex is on this computer (maybe signed out)
    out.chatgptReady = chatgptReady();
    out.local = localConfigured();
    return out;
  }

  async function getJson(url, headers = {}, timeoutMs = 12000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await doFetch(url, { headers, signal: ctrl.signal });
      let body = null; try { body = await r.json(); } catch { /* not JSON */ }
      return { status: r.status, body };
    } finally { clearTimeout(timer); }
  }

  /** Save an API key, then prove it by listing the provider's models (no tokens spent). */
  async function connectApiKey(provider, apiKey) {
    const p = API_PROVIDERS[provider];
    if (!p) return { ok: false, error: 'Choose Anthropic, OpenAI, Google or OpenRouter.' };
    const key = String(apiKey || '').replace(/\s+/g, '');
    if (key.length < 16) return { ok: false, error: 'That does not look like a complete key. Copy the whole key and paste it again.' };
    if (provider === 'openrouter') return connectOpenRouter(key);
    let r;
    try { const req = p.list(key); r = await getJson(req.url, req.headers); }
    catch (e) { return { ok: false, error: `Could not reach ${p.label}. Check this computer's internet connection.`, detail: e.message }; }
    if (r.status === 401 || r.status === 403) return { ok: false, error: `${p.label} refused this key. Check that you copied all of it, and that the key is active.`, detail: `HTTP ${r.status}` };
    if (r.status !== 200) return { ok: false, error: `${p.label} answered with an error (HTTP ${r.status}). Try again in a minute.`, detail: JSON.stringify(r.body || {}).slice(0, 300) };
    const ids = ((r.body && r.body.data) || []).map(m => String(m.id || '').replace(/^models\//, '')).filter(Boolean);
    const models = ids.filter(p.chat).sort((a, b) => p.rank(b) - p.rank(a));
    if (!models.length) return { ok: false, error: `The key works, but ${p.label} lists no chat models for it. Check the account's plan or region.` };
    settings().updateSettings({ providers: { [provider]: { apiKey: key } } });
    remember(provider);
    return { ok: true, provider, label: p.label, models: models.slice(0, 40).map(id => `${provider}/${id}`), suggested: `${provider}/${models[0]}` };
  }

  // OpenRouter: the key check is free (account details), the model list comes from its public catalogue. The first agent
  // (the lead agent runs the setup interview, a tool-heavy job) is offered the newest Claude Sonnet, else GPT, else the
  // first model of the default offer.
  async function connectOpenRouter(key) {
    const or = deps.openrouter || require('./openrouter').getOpenRouter();
    const chk = await or.checkKey(key);
    if (!chk.ok) return { ok: false, error: chk.error, detail: chk.detail || (chk.status ? `HTTP ${chk.status}` : '') };
    settings().updateSettings({ providers: { openrouter: { apiKey: key } } });
    remember('openrouter');
    await or.refresh();
    const tools = or.catalog().filter(m => m.tools && !m.id.includes(':'));
    const newest = (re) => tools.filter(m => re.test(m.id)).sort((a, b) => b.created - a.created)[0];
    const lead = newest(/^anthropic\/claude-sonnet/) || newest(/^openai\/gpt-[5-9]/) || null;
    const offer = or.chosen();
    const ids = [...new Set([...(lead ? [lead.id] : []), ...offer])];
    if (!ids.length) return { ok: false, error: 'The key works, but OpenRouter listed no models that can use tools. Try again in a minute.' };
    // deps.runDiscovery: tests pass a stand-in, so a test never refreshes the real hub's model list (data/discovered-models.json)
    try { Promise.resolve((deps.runDiscovery || (() => require('./model-discovery').runDiscovery({ again: true })))()).catch(() => {}); } catch { /* the pickers catch up on the next discovery */ }
    return { ok: true, provider: 'openrouter', label: API_PROVIDERS.openrouter.label, models: ids.slice(0, 40).map(id => `openrouter/${id}`), suggested: `openrouter/${ids[0]}`, credit: chk.remaining };
  }

  // A client that is on this computer but could not start: one sentence, the same as the sign-in's own (lib/claude-signin.js, lib/codex-signin.js WORDS.failed.broken)
  const BROKEN_WORDS = {
    claude: "Claude isn't working on this computer yet. Press the blue Sign in with Claude button to fix it.",
    chatgpt: "ChatGPT isn't working on this computer yet. Press the blue Sign in with ChatGPT button to fix it.",
  };
  const CLAUDE_FALLBACK = ['claude-sdk/default', 'claude-sdk/opus', 'claude-sdk/sonnet', 'claude-sdk/haiku'];
  /** The Claude models this sign-in offers: the client's own list, 'default' first; a fixed short list if it cannot be read in time. */
  async function claudeModels(limitMs) {
    let timer;
    try {
      const find = deps.sdkModels || (() => require('./model-discovery').discoverSdkModels());
      const found = await Promise.race([
        Promise.resolve().then(() => find()),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), limitMs); }),
      ]);
      const ids = (Array.isArray(found) ? found : []).map(m => String((m && m.id) || '').trim()).filter(Boolean).map(id => `claude-sdk/${id}`);
      const list = [...new Set(ids)];
      if (!list.length) return [...CLAUDE_FALLBACK];
      return ['claude-sdk/default', ...list.filter(m => m !== 'claude-sdk/default')];
    } catch { return [...CLAUDE_FALLBACK]; }
    finally { clearTimeout(timer); }
  }

  /** Prove the Claude subscription sign-in with one tiny request through the same client the agents use. */
  async function checkClaude({ timeoutMs = 90000, sdkModelsTimeoutMs = 20000, signal, probeOnly = false } = {}) {
    let sdk, cliOptions;
    try { const loader = deps.sdkLoader || require('./sdk-loader'); sdk = await loader.loadSdk(); cliOptions = loader.cliOptions; }
    catch (e) { return { ok: false, state: 'missing', error: 'The Claude client library is missing from this install. Run: mymaestro doctor', detail: e.message }; }
    // The subscription, not an API key: strip any key from the client's environment (lib/billing).
    let clientEnv;
    try { clientEnv = (deps.clientEnv || require('./billing').claudeClientEnv)(childEnv); }
    catch (e) { return { ok: false, state: 'error', error: 'Could not prepare the Claude client.', detail: e.message }; }
    const abortController = new AbortController();
    const cancelled = () => ({ ok: false, state: 'cancelled' });
    const onAbort = () => abortController.abort();
    if (signal?.aborted) return cancelled();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => abortController.abort(), timeoutMs);
    try {
      const q = sdk.query({ prompt: 'Reply with exactly: OK', options: { ...require('./client-isolation').mergeInto({ model: 'haiku', maxTurns: 1, permissionMode: 'acceptEdits', tools: [], env: clientEnv, abortController }, require('./client-isolation').isolationFor({ internal: true })), ...(cliOptions ? cliOptions() : {}) } });
      for await (const msg of q) {
        if (signal?.aborted) return cancelled();
        if (msg.type !== 'result') continue;
        const text = String(msg.result || '');
        // The sign-in only needs to know Claude answers: no bookkeeping, model discovery or model list.
        if (!msg.is_error && probeOnly) {
          return { ok: true, state: 'ready', model: 'claude-sdk/default' };
        }
        if (!msg.is_error) { remember('claude'); try { markClaudeOk(); } catch { /* best effort */ } const models = await claudeModels(sdkModelsTimeoutMs);
          // deps.runDiscovery: tests pass a stand-in, so a test never refreshes the real hub's model list; the hub's own pickers list the Claude models right away
          try { Promise.resolve((deps.runDiscovery || (() => require('./model-discovery').runDiscovery({ again: true })))()).catch(() => {}); } catch { /* the pickers catch up on the next discovery */ }
          return { ok: true, state: 'ready', model: 'claude-sdk/default', suggested: newestOpus(models) || 'claude-sdk/default', models }; }
        return classifyClaude(text);
      }
      return { ok: false, state: 'unknown', error: 'Claude did not answer. Try again in a minute.' };
    } catch (e) {
      if (signal?.aborted) return cancelled();
      if (abortController.signal.aborted) return { ok: false, state: 'timeout', error: 'Claude took too long to answer. Check the internet connection and try again.' };
      return classifyClaude(e.message || String(e));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  function classifyClaude(text) {
    const t = String(text);
    if (/log ?in|sign ?in|not logged|invalid api key|authenticat|credential|oauth|\/login/i.test(t)) return { ok: false, state: 'signed-out', error: 'Claude is not signed in on this computer yet. Follow the steps above; when you come back to this page it checks again by itself (or press Check).', detail: t.slice(0, 300) };
    if (/usage limit|rate limit|limit reached|quota|credit balance/i.test(t)) return { ok: false, state: 'limit', error: 'Claude answered, but your plan\'s usage limit is reached right now. It will work once the limit resets.', detail: t.slice(0, 300) };
    // Only a program that could not be started is 'broken' ('not found' is left out: an API "model not found" is not a broken install).
    if (/ENOENT|spawn/i.test(t)) return { ok: false, state: 'broken', error: BROKEN_WORDS.claude, detail: t.slice(0, 300) };   // found on this computer, could not start: the blue button repairs it
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|fetch failed/i.test(t)) return { ok: false, state: 'network', error: 'Could not reach Claude. Check this computer\'s internet connection.', detail: t.slice(0, 300) };
    return { ok: false, state: 'error', error: 'Claude answered with an error.', detail: t.slice(0, 300) };
  }

  // ── A ChatGPT subscription, through the Codex client ──
  /** For Settings: where the subscription stands, without spending anything. */
  async function chatgptStatus() {
    try {
      const c = codex();
      const st = await c.loginStatus({ bin: c.resolveBinary(childEnv), env: childEnv });
      return { ok: true, installed: st.installed, signedIn: !!st.loggedIn && st.mode === 'chatgpt', mode: st.mode || null };
    } catch (e) { return { ok: false, installed: false, signedIn: false, mode: null, error: 'Could not ask ChatGPT.', detail: e.message }; }
  }
  /** Prove the ChatGPT sign-in with one tiny request through the client the agents use, and offer its models. */
  async function checkChatGPT({ timeoutMs = 90000 } = {}) {
    const c = codex();
    try {
      const bin = c.resolveBinary(childEnv);
      const st = await c.loginStatus({ bin, env: childEnv });
      if (!st.installed) return { ok: false, state: 'missing', error: 'ChatGPT is not on this computer yet. Run the command above in a terminal, then press Check.' };
      if (!st.loggedIn) return { ok: false, state: 'signed-out', error: 'ChatGPT is not signed in yet. Finish the command above in a terminal, then press Check.', detail: st.detail };
      if (st.mode !== 'chatgpt') return { ok: false, state: 'api-key', error: 'ChatGPT is signed in with an API key, not your ChatGPT subscription. Run the command above to sign in with ChatGPT.', detail: st.detail };
      const found = await c.discoverModels({ bin, env: childEnv });
      if (!found.length) return { ok: false, state: 'no-models', error: "ChatGPT is signed in but isn't ready yet. Wait a minute, then press the blue Sign in with ChatGPT button again." };
      const model = found[0].id;
      const r = await c.askOneWord({ bin, env: childEnv, model, timeoutMs });
      if (r.timedOut) return { ok: false, state: 'timeout', error: 'ChatGPT took too long to answer. Check the internet connection and try again.' };
      if (!r.ok) return classifyChatGPT(r.error);
      remember('chatgpt');
      try { markChatGPTOk(); } catch { /* best effort */ }
      // deps.runDiscovery: tests pass a stand-in, so a test never refreshes the real hub's model list
      try { Promise.resolve((deps.runDiscovery || (() => require('./model-discovery').runDiscovery({ again: true })))()).catch(() => {}); } catch { /* the pickers catch up on the next discovery */ }
      return { ok: true, state: 'ready', provider: 'chatgpt', label: 'ChatGPT', models: found.slice(0, 40).map(m => `codex-cli/${m.id}`), suggested: `codex-cli/${model}` };
    } catch (e) { return classifyChatGPT(e.message || String(e)); }
  }
  function classifyChatGPT(text) {
    const t = String(text);
    if (/usage limit|rate limit|limit reached|quota|too many requests|\b429\b/i.test(t)) return { ok: false, state: 'limit', error: 'ChatGPT answered, but your plan\'s usage limit is reached right now. It will work once the limit resets.', detail: t.slice(0, 300) };
    if (/not logged|log ?in|sign ?in|unauthori[sz]ed|\b401\b|token/i.test(t)) return { ok: false, state: 'signed-out', error: 'ChatGPT\'s sign-in has stopped working. Run the command above again, then press Check.', detail: t.slice(0, 300) };
    if (/ENOENT|spawn/i.test(t)) return { ok: false, state: 'broken', error: BROKEN_WORDS.chatgpt, detail: t.slice(0, 300) };   // found on this computer, could not start: the blue button repairs it
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|fetch failed|stream disconnected/i.test(t)) return { ok: false, state: 'network', error: 'Could not reach ChatGPT. Check this computer\'s internet connection.', detail: t.slice(0, 300) };
    return { ok: false, state: 'error', error: 'ChatGPT answered with an error.', detail: t.slice(0, 300) };
  }

  /** Look for local engines with at least one model loaded or listed. */
  async function findLocal() {
    const found = [];
    for (const e of LOCAL_ENGINES) {
      let url = '';
      try { url = settings().getProviderUrl(e.provider); } catch { /* unknown */ }
      if (!url) continue;
      try {
        const r = await getJson(`${url.replace(/\/+$/, '')}/models`, {}, 2500);
        const ids = ((r.body && r.body.data) || []).map(m => String(m.id || '')).filter(Boolean);
        if (r.status === 200 && ids.length) found.push({ provider: e.provider, label: e.label, url, models: ids.slice(0, 30).map(id => `${e.provider}/${id}`) });
      } catch { /* not running */ }
    }
    return found;
  }
  /** Use a local engine: record its address so the hub counts it as configured. */
  function connectLocal(provider, url) {
    if (!LOCAL_ENGINES.some(e => e.provider === provider)) return { ok: false, error: 'Unknown local engine.' };
    if (provider !== 'local' && url) settings().updateSettings({ providers: { [provider]: { url } } });
    remember(provider);
    return { ok: true };
  }

  function remember(provider) {
    try { settings().updateSettings({ welcome: { provider, at: new Date().toISOString() } }); } catch { /* best effort */ }
  }

  return { PRODUCT, API_PROVIDERS, LOCAL_ENGINES, ensureSetupToken, checkSetupToken, clearSetupToken, readToken, tokenFile, progress, markStarted, markFinished, interviewStatus, unfinished, progressFile, claudeReady, chatgptReady, hasProvider, providerSummary, localConfigured, connectApiKey, checkClaude, classifyClaude, chatgptStatus, checkChatGPT, classifyChatGPT, findLocal, connectLocal, versionScore };
}

let _instance = null;
function getWelcome() { if (!_instance) _instance = createWelcome(); return _instance; }

/** The chatgpt-status answer for an admin's own browser session: when signed in, plus { account: { email, plan } | null }.
 *  Anyone else gets the answer unchanged (no account key). Only the two display facts, never a token. */
function withChatgptAccount(status, isAdmin, read) {
  if (!isAdmin || !status || status.signedIn !== true) return status;
  let account = null;
  try { account = (read || require('./claude-account-info').readCodexAccount)() || null; } catch { account = null; }
  return { ...status, account };
}

module.exports = { createWelcome, getWelcome, versionScore, newestOpus, PRODUCT, isAtMachine, firstRunTwoFactor, withChatgptAccount };
