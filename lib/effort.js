'use strict';
/**
 * Reasoning effort: one per-agent setting (agent.effort), translated for every route the hub uses.
 *   'default' (or unset) = send nothing: the model / client keeps its own default.
 *   'low' | 'medium' | 'high' | 'xhigh' | 'max' = how hard the model thinks before answering.
 * Levels a provider does not have are mapped to the nearest one it has: Claude (client and API) takes all five;
 * OpenAI depends on the model (OpenAI reasoning guide, 2026-11): the GPT-5.6 and GPT-6 families take low..max,
 * gpt-5.5-pro only medium..xhigh, other reasoning models low..xhigh; Codex models take the levels their own
 * catalog lists (`codex debug models`, setCodexLevels), with the same family rule until the catalog is read.
 * A level above a model's top goes down to the top; one below its lowest goes up to the lowest (never refused).
 * Gemini takes low..high; older non-reasoning OpenAI models reject the field, so they get nothing.
 * Local servers (NInfer, LM Studio, Ollama, oMLX) get nothing. The hub's own local models (local/<id>) get
 * `reasoning_effort` low..high (xhigh and max go down to high); a call that names no level gets the model's own
 * default (its `effort` in the local models registry), if one is set. Order: a worker's level, the agent's level, the model's default. "ultra" (Codex: max reasoning with parallel
 * sub-agents) is sent only to a Codex model whose catalog lists it; every other route gets its top level instead
 * (Claude: max, OpenAI: its top, Gemini / OpenRouter: high). A single turn can never ask for it (TURN_LEVELS).
 */

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const LABELS = { default: 'Default', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };

function normalize(v) { const s = String(v || '').toLowerCase().trim(); return LEVELS.includes(s) ? s : 'default'; }

const cap = (level, allowed) => {
  if (allowed.includes(level)) return level;
  const i = LEVELS.indexOf(level);
  for (let j = i; j >= 0; j--) if (allowed.includes(LEVELS[j])) return LEVELS[j];
  return null;
};
// Down to the nearest level the model has; below its lowest level, up to that lowest one (e.g. gpt-5.5-pro: low -> medium).
const fit = (level, allowed) => {
  const c = cap(level, allowed);
  if (c) return c;
  for (const l of LEVELS) if (allowed.includes(l)) return l;
  return null;
};

// Codex model slug -> the hub levels its catalog lists (filled by lib/model-discovery from `codex debug models`).
// Each call replaces the whole snapshot, so a model or level the catalog no longer lists is gone. A model the catalog
// lists with no hub level at all (only none / minimal / ultra) is kept with an empty list: it gets no level.
let codexLevels = new Map();
function setCodexLevels(models) {
  if (!Array.isArray(models)) return;
  const next = new Map();
  for (const m of models) {
    if (!m || !m.id || !Array.isArray(m.levels)) continue;   // no level data for this model: the family rule applies
    const listed = m.levels.map((l) => String(l).toLowerCase());
    next.set(String(m.id).toLowerCase(), LEVELS.filter((l) => listed.includes(l)));
  }
  codexLevels = next;
}

// OpenAI levels by model family (API, and Codex models without catalog data). Version boundaries: gpt-6 matches
// gpt-6, gpt-6-astra and gpt-6.2-sol, never gpt-60.
function openaiLevels(name) {
  if (/^gpt-5\.5-pro(?:$|[-.])/.test(name)) return ['medium', 'high', 'xhigh'];
  if (/^(?:gpt-5\.6|gpt-6)(?:$|[-.])/.test(name)) return ['low', 'medium', 'high', 'xhigh', 'max'];
  return ['low', 'medium', 'high', 'xhigh'];
}

/** Which route a model id takes, for effort purposes. */
function routeOf(model) {
  const m = String(model || '');
  const p = m.includes('/') ? m.split('/')[0] : '';
  const name = (m.includes('/') ? m.slice(m.indexOf('/') + 1) : m).toLowerCase();
  if (p === 'claude-sdk') return { route: 'claude-client', name };
  if (p === 'codex-cli') return { route: 'codex-client', name };
  if (p === 'anthropic') return { route: 'anthropic-api', name };
  if (p === 'local') return { route: 'local-api', name };   // the hub's own llama-swap proxy (lib/local-models)
  if (p === 'openai') return { route: /^(gpt-5|gpt-6|o[1-9])/.test(name) ? 'openai-api' : 'none', name };
  if (p === 'google') return { route: /gemini-(2\.5|[3-9])|gemini-(pro|flash)(-lite)?-latest/.test(name) ? 'gemini-api' : 'none', name };
  if (p === 'openrouter') {   // OpenRouter's catalogue says which models take a reasoning level
    let reasons = false;
    try { const m = require('./openrouter').getOpenRouter().info(name); reasons = !!(m && m.reasoning); } catch { /* no catalogue */ }
    return { route: reasons ? 'openrouter-api' : 'none', name };
  }
  return { route: 'none', name };
}

// The effort set on a local model's entry (lib/local-models effortFor). Tests replace the lookup with setLocalDefault(fn).
const registryDefault = (model) => { try { return require('./local-models').getLocalModels().effortFor(model); } catch { return ''; } };
let localDefaultLookup = registryDefault;
function localDefault(model) { try { return localDefaultLookup(model) || ''; } catch { return ''; } }
function setLocalDefault(fn) { localDefaultLookup = typeof fn === 'function' ? fn : registryDefault; }   // null puts the registry lookup back

/**
 * A worker's own level (spawn_workers `effort`): one of LEVELS except 'ultra', or null when absent / 'default' / anything else.
 * Wins over the agent's setting and over a local model's default.
 */
const WORKER_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
function workerLevel(v) { const s = typeof v === 'string' ? v.toLowerCase().trim() : ''; return WORKER_LEVELS.includes(s) ? s : null; }

/** Does choosing an effort level change anything for this model? (the pickers hide themselves when not) */
function supported(model) { return routeOf(model).route !== 'none'; }

/**
 * forModel(model, level) -> the provider's value, or null (send nothing).
 *   claude-client: Agent SDK query option `effort`
 *   codex-client:  Codex config `model_reasoning_effort`
 *   anthropic-api: Messages API `output_config.effort`
 *   openai-api:    `reasoning_effort` (chat) / `reasoning.effort` (Responses)
 *   gemini-api:    `reasoning_effort` (OpenAI-compatible endpoint)
 *   openrouter-api: `reasoning: { effort }` (lib/openrouter converts it), low..high
 */
function forModel(model, level) {
  let l = normalize(level);
  const { route, name } = routeOf(model);
  if (l === 'default') {   // nothing asked: a local model may carry its own default (its entry's `effort`)
    if (route !== 'local-api') return null;
    l = normalize(localDefault(model));
    if (l === 'default') return null;
  }
  if (route === 'local-api') return cap(l === 'ultra' ? 'max' : l, ['low', 'medium', 'high']);   // body.reasoning_effort; xhigh and max go down to high
  // 'ultra' (Codex: max reasoning plus parallel sub-agents) goes only to a Codex model whose catalog lists it; everywhere else it is Max.
  if (route === 'claude-client' || route === 'anthropic-api') return l === 'ultra' ? 'max' : l;
  const noUltra = l === 'ultra' ? 'max' : l;
  if (route === 'openai-api') return fit(noUltra, openaiLevels(name));
  if (route === 'codex-client') {
    if (codexLevels.has(name)) { const have = codexLevels.get(name); return have.includes(l) ? l : fit(noUltra, have.filter((x) => x !== 'ultra')); }
    return fit(noUltra, openaiLevels(name));
  }
  if (route === 'gemini-api' || route === 'openrouter-api') return cap(noUltra, ['low', 'medium', 'high']);
  return null;
}

/** Does this model take Codex's "ultra" level (a Codex model whose catalog lists it)? Only then does the Advanced picker offer it. */
function ultraFor(model) {
  const { route, name } = routeOf(model);
  return route === 'codex-client' && codexLevels.has(name) && codexLevels.get(name).includes('ultra');
}

/** The one level a person may ask for on a single turn (the Simple page's reasoning picker). Anything else -> null. */
const TURN_LEVELS = ['low', 'medium', 'high', 'max'];
function requestedLevel(v) { const s = typeof v === 'string' ? v.toLowerCase().trim() : ''; return TURN_LEVELS.includes(s) ? s : null; }

/**
 * forTurn(model, requested, agentLevel) -> the provider value for THIS turn. A valid request replaces the agent's
 * stored level only when the model takes a level at all (else it is ignored); the result is still capped by
 * forModel, so nobody can ask for more than the model supports. Never writes the agent's setting.
 */
function forTurn(model, requested, agentLevel) {
  const r = requestedLevel(requested);
  return forModel(model, r && supported(model) ? r : agentLevel);
}

module.exports = { WORKER_LEVELS, workerLevel, setLocalDefault, TURN_LEVELS, requestedLevel, forTurn, LEVELS, LABELS, normalize, routeOf, supported, forModel, setCodexLevels, ultraFor };
