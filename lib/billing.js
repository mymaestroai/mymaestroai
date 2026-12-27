'use strict';
/**
 * Who pays for a model, decided by its id prefix, so every picker, badge and notice can say it the same way:
 *   claude-sdk/…                      subscription  the Claude Code client on this machine's Claude sign-in (Max/Pro)
 *   codex-cli/…, codex/…              subscription  the Codex client on the ChatGPT subscription
 *   anthropic/…                       api           the Anthropic API key (prepaid credits / monthly invoice)
 *   openai/…, google/…, perplexity/…  api           that provider's API key
 *   openrouter/<vendor>/…             api           the OpenRouter key (one key, many vendors)
 *   lmstudio/ ollama/ omlx/ ninfer/   local         this machine, free
 * The Anthropic API key is never passed to the Claude Code client, so a claude-sdk/ agent cannot drift onto the API
 * bill by accident (lib/sdk-chat strips it from the client's environment).
 */
// The one list of who pays how (the ledger's real-spend figures use these too).
const API_PREFIXES = ['anthropic', 'openai', 'google', 'perplexity', 'openrouter'];
const SUBSCRIPTION_PREFIXES = ['claude-sdk', 'codex-cli', 'codex'];
const LOCAL_PREFIXES = ['lmstudio', 'ollama', 'omlx', 'ninfer', 'local'];
// A model on another computer, reached over a link (lib/net/linked-models): no money on this side (its owner books the tokens).
const LINKED_PREFIXES = ['linked'];
// Turns a plan pays for, as the ledger books them: the Claude client on the Claude sign-in and the Codex CLI on the
// ChatGPT sign-in. Not codex/: lib/gateway-client sends it to the OpenAI API with the OpenAI key, so it is real spend.
// Every other booked provider (API keys, cloud voice engines such as elevenlabs, a custom gateway, unknown) counts as
// money, so a metered provider missing from a list is shown rather than hidden.
const PLAN_PREFIXES = ['claude-sdk', 'codex-cli'];

const KINDS = {
  subscription: { label: 'subscription', long: 'billed to a subscription (Claude Max/Pro sign-in or ChatGPT), not per token' },
  api: { label: 'API credits', long: 'billed per token to the provider API key (prepaid credits or invoice)' },
  local: { label: 'local', long: 'runs on this machine, free' },
  linked: { label: 'linked', long: 'runs on another computer over your link, nothing billed here' },
  unknown: { label: 'unknown', long: 'billing path unknown' },
};

const VENDORS = { 'claude-sdk': 'Anthropic', anthropic: 'Anthropic', 'codex-cli': 'OpenAI', codex: 'OpenAI', openai: 'OpenAI', google: 'Google', perplexity: 'Perplexity', openrouter: 'OpenRouter', lmstudio: 'Local', ollama: 'Local', omlx: 'Local', ninfer: 'Local', local: 'Local', linked: 'Linked' };
const VENDOR_ORDER = ['Anthropic', 'OpenAI', 'Google', 'Perplexity', 'OpenRouter', 'Local'];
const ROUTES = { subscription: 'Subscription', api: 'API', local: 'Local', linked: 'Linked', unknown: '?' };

/**
 * billingOf(model) -> { kind, via, label, long, vendor, route, name, display }
 *   vendor  the company the model belongs to (Anthropic, OpenAI, Google, Perplexity, Local, or the provider id)
 *   route   how it is paid: 'Subscription' | 'API' | 'Local'
 *   display what a picker shows: "gpt-6-astra · API", "claude-fable-5-1 · Subscription (Claude sign-in)"
 *   short   the header's compact form: "claude-fable-5-1 · Subscription"
 */
function billingOf(model) {
  const m = String(model || '');
  const p = m.includes('/') ? m.split('/')[0].toLowerCase() : '';
  let name = m.includes('/') ? m.slice(m.indexOf('/') + 1) : m;
  if (p === 'linked') {   // "qwen3.8-27b on Workshop Maestro": from the last list, else the link's peer name, else "on another Maestro" (never the bare tail)
    try { name = require('./net/linked-models').displayOf(m); } catch { /* the id's own tail */ }
    if (!/ on /.test(String(name))) name = `${m.split('/').slice(2).join('/').replace(/^[^/]+\//, '') || name} on another Maestro`;
  }
  if (p === 'claude-sdk' && name === 'default') name = 'Claude (default)';   // the same words as plainModelName
  let kind = 'unknown', via = p || '';
  if (SUBSCRIPTION_PREFIXES.includes(p)) { kind = 'subscription'; via = p === 'claude-sdk' ? 'Claude sign-in' : 'ChatGPT'; }
  else if (API_PREFIXES.includes(p)) { kind = 'api'; via = `${p} API key`; }
  else if (LOCAL_PREFIXES.includes(p)) { kind = 'local'; via = p === 'local' ? 'Maestro proxy' : p; }
  else if (LINKED_PREFIXES.includes(p)) { kind = 'linked'; via = 'another computer'; }
  const vendor = VENDORS[p] || (p ? p.charAt(0).toUpperCase() + p.slice(1) : 'Other');
  const route = ROUTES[kind];
  const routeShown = kind === 'subscription' ? `${route} (${via})` : kind === 'local' ? `Local (${p === 'local' ? 'Maestro proxy' : p})` : kind === 'linked' ? 'Linked (another computer)' : route;
  const routeShort = kind === 'api' ? 'API $' : route;
  return { kind, via, label: KINDS[kind].label, long: KINDS[kind].long, vendor, route, name, display: `${name} · ${routeShown}`, short: `${name} · ${routeShort}` };
}

/**
 * A model's plain name for people: "claude-sdk/claude-opus-5-5" -> "Opus 5.5", "claude-sdk/claude-sonnet-4-6[1m]" -> "Sonnet 4.6",
 * "claude-sdk/default" -> "Claude (default)"; any other id is what follows its provider prefix.
 */
function plainModelName(id) {
  const s = String(id || '');
  const tail = s.includes('/') ? s.slice(s.indexOf('/') + 1) : s;
  if (s.split('/')[0] !== 'claude-sdk') return tail || s;
  if (tail === 'default') return 'Claude (default)';
  const m = /^claude-([a-z]+)((?:-\d{1,2}){0,2})(?:-\d{8})?(?:\[1m\])?$/i.exec(tail);
  if (!m) return tail;
  const family = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  const ver = m[2] ? m[2].slice(1).split('-').join('.') : '';
  return ver ? `${family} ${ver}` : family;
}

/** Group label for a picker: "claude-sdk · subscription (Claude sign-in)". */
function groupLabel(provider) {
  const b = billingOf(`${provider}/x`);
  return `${provider} · ${b.label}${b.kind === 'subscription' ? ` (${b.via})` : ''}`;
}

/** Environment for the Claude Code client: never the Anthropic API key, so the subscription sign-in is what it uses. */
function clientEnvWithoutApiKey(env) {
  const out = { ...env };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete out[k];
  if (tokenSetAside(env)) delete out.CLAUDE_CODE_OAUTH_TOKEN;   // signed out (lib/claude-signout): no launch-time token either
  return out;
}
/** True while a sign-out has set the settings-file sign-in token aside (lib/claude-signout). */
function tokenSetAside(env) { try { return require('./claude-signout').tokenAside(env); } catch { return false; } }
/** The settings-file sign-in token for the Claude client, or null (none held, or set aside by a sign-out). */
function settingsSignInToken() {
  if (tokenSetAside()) return null;
  try { const hs = require('./hub-secrets'); return hs.has('CLAUDE_CODE_OAUTH_TOKEN') ? hs.get('CLAUDE_CODE_OAUTH_TOKEN') : null; } catch { return null; }
}

/** Environment for a Claude client start: no Anthropic API key, plus the .env-held sign-in token (it lives in the hub's
 *  private store, not in process.env). The .env value wins over a launch-time one, as everywhere in the hub. */
function claudeClientEnv(base = process.env) {
  const out = clientEnvWithoutApiKey(base);
  const t = settingsSignInToken();
  if (t) out.CLAUDE_CODE_OAUTH_TOKEN = t;   // no store, or set aside: the client uses its own sign-in
  return out;
}

/** A Claude client turn on the saved Anthropic API key while the plan is used up (lib/plan-usage refusedFor; settings
 *  planFallback.viaKey): the final environment of that one turn, with the key in and every subscription sign-in out
 *  (the token, any bearer token), so the client bills the key and nothing else. Only for a turn whose client tools are
 *  off (its own shell would inherit this environment); the caller checks that. */
function viaKeyEnv(env, key) {
  const out = { ...env };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) delete out[k];   // no other endpoint: the client's default, Anthropic's own
  out.ANTHROPIC_API_KEY = String(key);
  return out;
}

/** Sort key for vendor groups: the known vendors in a fixed order, others after, alphabetically. */
function vendorRank(vendor) { const i = VENDOR_ORDER.indexOf(vendor); return i < 0 ? VENDOR_ORDER.length : i; }

module.exports = { plainModelName, API_PREFIXES, SUBSCRIPTION_PREFIXES, LOCAL_PREFIXES, LINKED_PREFIXES, PLAN_PREFIXES, billingOf, groupLabel, clientEnvWithoutApiKey, claudeClientEnv, settingsSignInToken, tokenSetAside, viaKeyEnv, vendorRank, KINDS, VENDORS, VENDOR_ORDER, ROUTES };
