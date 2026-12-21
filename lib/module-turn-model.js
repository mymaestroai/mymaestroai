'use strict';
// The model of a module's agent turn when the module names one (hub/agent_turn `model`, manifest agentTurns.models).
// Pure: everything it needs about the install is passed in, so tests need no gateway, ledger or settings.
//
//   resolveTurnModel({ requested, available, ownModel, kept, barredLinked, memberAllowed, deps }) -> { model }, or throws an Error
//   whose .code (and message) is one of:
//     unsupported_route   a Codex model (the CLI or the Responses API one)
//     model_unavailable   the install cannot run a model of that name (or auto:hands found nothing it may use)
//     local_only          the agent's own model is local, or it is kept on this box (medical/legal team, keep-on-box): only a local model
//     no_local_vision     auto:hands, local-only agent, and no local model that can take pictures
//     model_barred        a model on another computer for an agent that may never use one, or a member's agent outside its allowed models
//
// requested is a model id, or 'auto:hands': for an agent that must stay local, a local model that takes pictures; otherwise the fastest
// picture-capable model on a subscription route (the Claude client, "fast" tier by the worker catalogue's note: for example a Haiku), else
// the fastest picture-capable API model (same note, cheapest by the ledger's price). "Fast" is the catalogue's own wording (noteFor), never an id.
//
// deps: { isCodex(id), isLocal(id), isLinked(id), isVision(id), kindOf(id) -> 'subscription'|'api'|'local'|'linked'|..., noteOf(id), priceOf(id) -> [in, out] | null, resolve(requested, available) -> { model } | { error } }

const AUTO = 'auto:hands';
const fail = (code) => Object.assign(new Error(code), { code });

/** Numbers of an id as a sort key ("claude-haiku-4-5" -> [4, 5]); an id without any sorts last among its kind. */
function versionKey(id) { return (String(id).match(/\d+(\.\d+)?/g) || []).map(Number); }
function newerFirst(a, b) {
  const ka = versionKey(a), kb = versionKey(b);
  if (!ka.length !== !kb.length) return ka.length ? -1 : 1;
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) { const d = (kb[i] || 0) - (ka[i] || 0); if (d) return d; }
  return String(a).localeCompare(String(b));
}

function resolveTurnModel({ requested, available, ownModel, kept = false, barredLinked = false, memberAllowed = null, deps }) {
  const want = String(requested || '').trim();
  if (!want) throw fail('model_unavailable');
  const avail = (Array.isArray(available) ? available : []).map(String);
  const localOnly = !!kept || !!(ownModel && deps.isLocal(ownModel));
  const may = (id) => !deps.isCodex(id) && !(deps.isLinked(id) && barredLinked) && !(memberAllowed && !memberAllowed.includes(id));
  if (want === AUTO) {
    const pool = avail.filter(may);
    if (localOnly) {
      const local = pool.filter(id => deps.isLocal(id) && deps.isVision(id));
      if (!local.length) throw fail('no_local_vision');
      return { model: local[0] };
    }
    const fast = pool.filter(id => !deps.isLinked(id) && deps.isVision(id) && /\bfast\b/i.test(String(deps.noteOf(id) || '')));
    const cost = (id) => { const p = deps.priceOf(id); return p ? p[0] + p[1] : Infinity; };
    const subscription = fast.filter(id => deps.kindOf(id) === 'subscription').sort((a, b) => (cost(a) - cost(b)) || newerFirst(a, b));
    if (subscription.length) return { model: subscription[0] };
    const api = fast.filter(id => deps.kindOf(id) === 'api').sort((a, b) => (cost(a) - cost(b)) || newerFirst(a, b));
    if (api.length) return { model: api[0] };
    // nothing fast and picture-capable: the agent's own model, when it may be used (never a guess at another)
    if (ownModel && may(ownModel) && deps.isVision(ownModel)) return { model: ownModel };
    throw fail('model_unavailable');
  }
  if (deps.isCodex(want)) throw fail('unsupported_route');
  const r = deps.resolve(want, avail);
  if (!r || r.error || !r.model) throw fail('model_unavailable');
  const model = r.model;
  if (deps.isCodex(model)) throw fail('unsupported_route');
  if (localOnly && !deps.isLocal(model)) throw fail('local_only');
  if (deps.isLinked(model) && barredLinked) throw fail('model_barred');
  if (memberAllowed && !memberAllowed.includes(model)) throw fail('model_barred');
  return { model };
}

module.exports = { resolveTurnModel, AUTO, newerFirst };
