'use strict';
// approval_advice: the agent's honest advice for an approval card it is about to cause (design 8d).
//
//   approval_advice { tool, action, recommend: 'allow'|'deny', why }
//
// The hub keeps the advice in memory per agent + turn for two minutes and uses it ONCE: the next approval card from the same
// agent, in the same turn, for the same tool (exact tool name) shows "Recommended by <agent name>: Approve|Deny" with the why.
// Anything else (expired, another agent, another turn, another tool, already used) gets the generic default: "Approve only if
// you asked for this. It <what the rule says it does>." Nothing is pre-selected and the card waits exactly as before.
// Nothing here reads or writes data/: the advice lives only in memory and is lost on a restart.

const LIFE_MS = 2 * 60 * 1000;
const WHY_MAX = 200;
const TURN_ENDED = 'That turn has ended; nothing was noted.';
const PER_TURN_MAX = 20;   // advice kept per agent + turn (a turn that asks for more drops its oldest)

const DESCRIPTION = 'When you are about to do something that may need the owner\'s approval (writing outside your folders, sending, spending, deleting, admin actions), first call approval_advice saying what you will do and your honest advice. '
  + 'tool: the exact name of the tool you are about to use (for example Bash or Write). action: one plain sentence on what you will do. recommend: allow if the owner should approve it, deny if they should not. why: one plain sentence (at most 200 characters) giving your reason. '
  + 'The advice shows on the approval card for your next call of that tool in this turn, once, within two minutes; the owner still decides. It does not approve anything and does nothing else.';
const PARAMETERS = {
  type: 'object',
  properties: {
    tool: { type: 'string', description: 'The exact name of the tool you are about to use (for example Bash or Write)' },
    action: { type: 'string', description: 'One plain sentence: what you will do' },
    recommend: { type: 'string', enum: ['allow', 'deny'], description: 'allow: the owner should approve it; deny: the owner should not' },
    why: { type: 'string', description: 'One plain sentence, at most 200 characters: your honest reason' },
  },
  required: ['tool', 'action', 'recommend', 'why'],
};
const TOOL = { name: 'approval_advice', description: DESCRIPTION, parameters: PARAMETERS };
/** The tool's zod shape for the Claude client path (the caller passes its own z). */
function zodShape(z) {
  return {
    tool: z.string().describe(PARAMETERS.properties.tool.description),
    action: z.string().describe(PARAMETERS.properties.action.description),
    recommend: z.enum(['allow', 'deny']).describe(PARAMETERS.properties.recommend.description),
    why: z.string().describe(PARAMETERS.properties.why.description),
  };
}

/** One plain sentence: whitespace collapsed, cut at a word boundary with an ellipsis when over WHY_MAX. */
function cleanWhy(v) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (s.length <= WHY_MAX) return s;
  const room = s.slice(0, WHY_MAX - 1);
  const sp = room.lastIndexOf(' ');
  return (sp > WHY_MAX * 0.5 ? room.slice(0, sp) : room).replace(/[\s.,;:!?-]+$/, '') + '…';
}
// The hub's own hands, built from lib/hub-tools TOOL_NAMES (the list the hub's MCP server "hub" serves). Each answers to two names:
// the bare one (Write: the gateway loop and Codex) and the client's (mcp__hub__Write). Nothing else is ever aliased: a tool of any
// other server keeps its full name, so advice for mcp__alpha__lookup never matches mcp__beta__lookup, or mcp__x__Write vs Write.
const HUB_PREFIX = 'mcp__hub__';
const FALLBACK_HUB_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
let hubAliases = null;   // Map: either name of a hub tool -> its mcp__hub__<Name> form
function aliasTable() {
  if (hubAliases) return hubAliases;
  let names = FALLBACK_HUB_TOOLS;
  try { const n = require('./hub-tools').TOOL_NAMES; if (Array.isArray(n) && n.length) names = n; } catch { /* the fallback list is the same eight names */ }
  hubAliases = new Map();
  for (const n of names) { hubAliases.set(n, HUB_PREFIX + n); hubAliases.set(HUB_PREFIX + n, HUB_PREFIX + n); }
  return hubAliases;
}
/** The identity advice is filed and matched under: the full tool name, except that the hub's own tools (alias table) share one form. */
function toolKey(tool) {
  const t = String(tool == null ? '' : tool).trim();
  return aliasTable().get(t) || t;
}

/**
 * Whether approval_advice is offered (and accepted) for this agent's turn right now: only when an approval card can actually be raised.
 * One check for all three tool lists and the call itself; it is policy-gate's cardPossible, the same conditions the gate tests before it
 * raises a card (cards on, a lead or head agent, not a link or module turn, not member-owned, not a check agent). A consultation turn is
 * the agent's own turn as far as the gate is concerned (it raises the card for the agent by name), so it is offered there as well.
 */
function offered(ctx) {
  try { return require('./policy-gate').cardPossible(ctx || {}) === true; } catch { return false; }
}

function createAdviceStore({ now = Date.now, lifeMs = LIFE_MS } = {}) {
  const byTurn = new Map();   // `${agent}\n${turnId}` -> [{ tool, action, choice, why, at }]
  const keyOf = (agent, turnId) => `${agent}\n${turnId}`;
  function sweep() {
    const t = now();
    for (const [k, list] of byTurn) {
      const keep = list.filter((e) => t - e.at < lifeMs);
      if (keep.length) byTurn.set(k, keep); else byTurn.delete(k);
    }
  }
  /**
   * record(agent, turnId, { tool, action, recommend, why }, { current }) -> { ok: true } | { ok: false, error }
   * turnId: the turn id captured when the tool call started. current: the agent's turn id now; when it is given and differs, that turn
   * has ended and nothing is kept (a delayed call never lands in the next turn).
   */
  function record(agent, turnId, { tool, action, recommend, why } = {}, { current } = {}) {
    if (!agent || !turnId) return { ok: false, error: 'No turn is running, so the advice has nothing to attach to.' };
    if (current !== undefined && current !== turnId) return { ok: false, error: TURN_ENDED };
    const t = toolKey(tool);
    if (!t) return { ok: false, error: 'Name the tool you are about to use.' };
    const rec = String(recommend == null ? '' : recommend).trim().toLowerCase();
    if (rec !== 'allow' && rec !== 'deny') return { ok: false, error: 'recommend must be allow or deny.' };
    const w = cleanWhy(why);
    if (!w) return { ok: false, error: 'Give your reason in one plain sentence.' };
    sweep();
    const k = keyOf(agent, turnId);
    const list = (byTurn.get(k) || []).filter((e) => e.tool !== t);   // a newer advice for the same tool replaces the older one
    list.push({ tool: t, action: cleanWhy(action), choice: rec, why: w, at: now() });
    while (list.length > PER_TURN_MAX) list.shift();
    byTurn.set(k, list);
    return { ok: true };
  }
  /**
   * take(agent, turnId, tool, { current }) -> { choice: 'allow'|'deny', why, action } or null; the advice is used up by taking it.
   * turnId: captured when the gated call started; current: the agent's turn id now. Given and different: the turn ended, no advice.
   */
  function take(agent, turnId, tool, { current } = {}) {
    if (!agent || !turnId) return null;
    if (current !== undefined && current !== turnId) return null;
    sweep();
    const k = keyOf(agent, turnId);
    const list = byTurn.get(k);
    if (!list) return null;
    const t = toolKey(tool);
    const i = list.findIndex((e) => e.tool === t);
    if (i < 0) return null;
    const [e] = list.splice(i, 1);
    if (!list.length) byTurn.delete(k);
    return { choice: e.choice, why: e.why, action: e.action };
  }
  function size() { sweep(); let n = 0; for (const l of byTurn.values()) n += l.length; return n; }
  return { record, take, size };
}

// What a rule does, for the person on the card ("It <reason>."), by class when the rule has no words of its own.
const CLASS_REASON = {
  write_outside: 'writes outside the agent\'s own folders',
  read_outside: 'reads outside the agent\'s own folders',
  send: 'sends something out of this computer',
  money: 'spends or moves money',
  destroy: 'deletes or stops something',
  admin: 'changes administrator settings or hub data',
  web: 'reads from the web',
  module: 'asks you a question for an add-on',
};
const GENERIC_REASON = 'does something that needs your say-so';
/** The plain reason of an approval's rule: the command checker's own words (lib/tool-policy RULE_HELP), else a short one per class. */
function plainReason(dec) {
  let reason = '';
  try {
    const tp = require('./tool-policy');
    const rule = tp.ruleOfDecision(dec || {});
    const help = rule && tp.RULE_HELP ? tp.RULE_HELP[rule] : null;
    if (help && help.reason) reason = String(help.reason);
  } catch { reason = ''; }
  if (reason) {
    // the checker's words speak to the agent ("outside your folders"): the card speaks to the person
    return reason.replace(/\byour own folders\b/g, 'the agent\'s own folders').replace(/\byour folders\b/g, 'the agent\'s folders').replace(/\byour\b/g, 'the agent\'s');
  }
  return CLASS_REASON[dec && dec.cls] || GENERIC_REASON;
}
/** The card's default recommendation when no advice applies. */
function defaultRecommend(dec) {
  return { choice: 'allow', label: 'Approve', why: `Approve only if you asked for this. It ${plainReason(dec)}.`, by: null };
}
const MODULE_REASON_MAX = 140, MODULE_NAME_MAX = 40;
const INVISIBLE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]+', 'g');
/** Text a module sent, as one plain line: control characters, markup (tags, markdown marks, backticks) and extra spaces removed, cut at max. */
function plainModuleText(v, max) {
  if (typeof v !== 'string') return '';
  let s = v.replace(/<[^>]*>?/g, ' ').replace(INVISIBLE, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_~#>|\\[\]{}<]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > max) {
    const room = s.slice(0, max - 1), sp = room.lastIndexOf(' ');
    s = (sp > max * 0.5 ? room.slice(0, sp) : room).replace(/[\s.,;:!?-]+$/, '') + '…';
  }
  return s;
}
/**
 * The card's default recommendation for a module's approval: the generic lead sentence is fixed, the "It ..." part is the module's own
 * words (its display name and what it asks to do), cleaned as data and cut to MODULE_REASON_MAX characters. Empty -> the generic text.
 */
function moduleRecommend({ moduleName, action } = {}) {
  const act = plainModuleText(action, MODULE_REASON_MAX);
  if (!act) return defaultRecommend({ cls: 'module' });
  const name = plainModuleText(moduleName, MODULE_NAME_MAX) || 'an add-on';
  const head = `is ${name} asking: `;
  const room = Math.max(20, MODULE_REASON_MAX - head.length);
  const reason = (head + plainModuleText(act, room)).replace(/[\s.,;:!?-]+$/, '');
  return { choice: 'allow', label: 'Approve', why: `Approve only if you asked for this. It ${reason}${reason.endsWith('…') ? '' : '.'}`, by: null };
}
/** Advice taken from the store -> the card's recommendation. */
function adviceRecommend(advice, by) {
  return { choice: advice.choice, label: advice.choice === 'deny' ? 'Deny' : 'Approve', why: advice.why, by: by ? String(by) : null };
}

const shared = createAdviceStore();

module.exports = {
  createAdviceStore, record: shared.record, take: shared.take, size: shared.size,
  TOOL, DESCRIPTION, PARAMETERS, zodShape, plainReason, defaultRecommend, moduleRecommend, plainModuleText, adviceRecommend, cleanWhy, toolKey, offered, TURN_ENDED, LIFE_MS, WHY_MAX,
};
