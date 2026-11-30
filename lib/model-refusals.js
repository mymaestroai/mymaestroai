'use strict';
// Models whose ability to refuse was removed ("abliterated", "heretic", "uncensored" builds), and what an agent on one can reach.
// refusalsRemoved(modelId, localEntry) -> boolean: an explicit refusalsRemoved true/false on the local-model entry wins both ways;
// otherwise true when the model id, or the local entry's id, name or file path, contains one of the marker words as a whole word
// (a word is letters and digits; "-", "_", ".", "/" and spaces separate words). "abliterat" also matches longer forms (abliterated,
// abliteration). Whole words only, so "heretical", "heretics" or "censored" do not count; "uncensored" and "decensored" do.
// refusalReach(agent, policy) -> short phrases for what the agent can do, from the hub's own permission rules (lib/tool-policy policyFor).

const MARKER_RE = /(?:^|[^a-z0-9])(?:abliterat[a-z]*|ablated|heretic|uncensored|decensored|refusals?[-_. ]?removed)(?=$|[^a-z0-9])/i;

function hasMarker(text) { return typeof text === 'string' && MARKER_RE.test(text); }

function refusalsRemoved(modelId, localEntry) {
  const e = localEntry && typeof localEntry === 'object' ? localEntry : null;
  if (e && typeof e.refusalsRemoved === 'boolean') return e.refusalsRemoved;
  if (hasMarker(String(modelId || ''))) return true;
  return !!e && [e.id, e.name, e.path].some(hasMarker);
}

/** The local-model entry for an agent's model id (local/<id> or a bare id; an alias counts), or null. */
function localEntryFor(modelId, lm) {
  const id = String(modelId || '').replace(/^local\//, '');
  if (!id || id.includes('/')) return null;
  try {
    const reg = lm || require('./local-models').getLocalModels();
    const direct = reg.models && typeof reg.models.get === 'function' ? reg.models.get(id) : null;
    if (direct) return direct;
    const st = typeof reg.state === 'function' ? reg.state() : null;
    return (st && Array.isArray(st.models) ? st.models.find((m) => (m.aliases || []).includes(id)) : null) || null;
  } catch { return null; }
}

/** What the agent can reach, as short phrases; [] when it has no tools. policy: lib/tool-policy policyFor(agent) (given in tests). */
function refusalReach(agent, policy) {
  if (!agent || agent.noTools) return [];
  let p = policy;
  if (!p) { try { p = require('./tool-policy').policyFor(agent); } catch { return null; } }
  const rules = (p && p.rules) || {};
  const can = (k) => rules[k] === 'allow' || rules[k] === 'ask';
  const ask = (k) => rules[k] === 'ask' ? ' after asking you' : '';
  const out = [];
  if (can('web')) out.push('use the web');
  if (can('read_outside')) out.push('read files outside its own folder' + ask('read_outside'));
  if (can('write_outside')) out.push('change files outside its own folder' + ask('write_outside'));
  if (can('send')) out.push('send messages' + ask('send'));
  if (p && p.localNetwork) out.push('connect to devices on your home network');
  if (rules.money === 'firewall') out.push('use the wallet within its limits');
  // Hook for "Keep this agent to itself" (built separately, not in this base): add its phrase here once that switch exists on the agent.
  return out;
}

module.exports = { refusalsRemoved, localEntryFor, refusalReach, hasMarker, MARKER_RE };
