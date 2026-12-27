'use strict';
/**
 * own-agents.js: "Full control of their own agents", a switch per person (users[].control, set by an admin on the Users page).
 *
 * The ONE place that decides what a member with the switch may do with the agents they OWN. Routes, tools and pages ask here and
 * decide nothing themselves. Everything fails closed: an unreadable accounts file, an unknown person, a link account, a disabled
 * account or an admin gives "no" (an admin's rights come from lib/access, never from here).
 *
 * users[].control = { on: true, models: null | [ids], paid: [ids], monthlyUsd: number | null }
 *   models  null = every model on the Claude subscription and on this computer; a list = only those of them
 *   paid    pay-per-use models the admin ticked; usable only with a monthlyUsd above 0, and up to it
 * agents[].ownPolicy = { web: 'deny', ... }: the person's own, stricter choices (lib/tool-policy takes the stricter of it and everything else).
 * agents[].personalLead = true: that person's own lead (at most one). It is NEVER lead: true, and lib/agents isLeadAgent is false for it.
 */

const access = require('./access');
const { billingOf } = require('./billing');

const MODEL_ID = /^[a-z0-9][a-z0-9._-]*\/[^\s\u0000-\u001f"'<>`\\]{1,200}$/i;
const LIST_MAX = 300;
const USD_MAX = 100000;

// ── what this module reads (replaced as a whole in tests: setDeps) ───────────────────────────────────────────────────
function defaultDeps() {
  return {
    accountsKnown: () => require('./auth').getAuth().accountsKnown() !== false,
    getUser: (id) => require('./auth').getAuth().getUser(String(id)),
    getAgents: () => require('./agents').getAgentsSync() || [],
    getSetting: (k) => require('./settings').getSetting(k),
    parentOf: (name) => { const v = require('./temporal-workers').getVirtual(name); return v && v.parent ? String(v.parent) : null; },
    isWorker: (name) => require('./temporal-workers').isVirtual(name),
    // dollars this person's agents (and their helpers) spent on pay-per-use models in the running month; throws when it can't be read
    spentUsd: (userId) => require('./ledger').getLedger().personMonth(String(userId)).total,
    heldUsd: (userId, exceptKey = null) => { const l = require('./ledger').peekLedger(); return l ? l.heldFor(String(userId), exceptKey) : 0; },   // replies and pictures still running, not booked yet
    priced: (model) => require('./ledger').pricedModel(model),   // no known price: the limit could not be kept, so the model is refused
    // the running turn of an agent, by the hub's trusted signals only: { typedBy: user id | null, depth, tainted } (set by lib/sdk-chat)
    turnOf: () => null,
  };
}
let deps = defaultDeps();
function setDeps(d) { deps = d ? { ...defaultDeps(), ...d } : defaultDeps(); }
/** lib/sdk-chat hands over how a running turn is read; nothing else may. */
function setTurnReader(fn) { deps = { ...deps, turnOf: fn }; }

const no = (error, status = 403) => ({ ok: false, status, error });
const yes = (more) => ({ ok: true, ...(more || {}) });

// ── the person ──────────────────────────────────────────────────────────────────────────────────────────────────────
function userOf(who) {
  try {
    if (deps.accountsKnown() === false) return null;
    const id = who && typeof who === 'object' ? who.id : who;
    if (id === null || id === undefined || id === '') return null;
    return deps.getUser(String(id)) || null;   // always the stored account, never the object a caller holds (the switch may have changed)
  } catch { return null; }
}
/** The stored setting in its one valid shape; null when the switch is off or the value makes no sense. */
function cleanControl(v) {
  if (!v || typeof v !== 'object' || v.on !== true) return null;
  const ids = (x) => (Array.isArray(x) ? [...new Set(x.filter((m) => typeof m === 'string' && MODEL_ID.test(m)))].slice(0, LIST_MAX) : []);
  const usd = Number(v.monthlyUsd);
  return {
    on: true,
    models: Array.isArray(v.models) ? ids(v.models).filter((m) => ['plan', 'local'].includes(payOf(m))) : null,
    paid: ids(v.paid).filter((m) => payOf(m) === 'paid'),
    monthlyUsd: v.monthlyUsd !== null && v.monthlyUsd !== undefined && Number.isFinite(usd) && usd > 0 ? Math.min(USD_MAX, Math.round(usd * 100) / 100) : null,
  };
}
/** controlOf(user or id) -> { on, models, paid, monthlyUsd } for a member with the switch on, else null. */
function controlOf(who) {
  const u = userOf(who);
  if (!u || u.disabled || u.role !== 'member' || access.isLinkUser(u)) return null;
  return cleanControl(u.control);
}
function hasControl(who) { return controlOf(who) !== null; }

// ── the person's agents ─────────────────────────────────────────────────────────────────────────────────────────────
function recordOf(agent) {
  if (agent && typeof agent === 'object') return agent;
  try { return deps.getAgents().find((a) => a && a.name === String(agent || '')) || null; } catch { return null; }
}
/** Owned by this person: never shared with them, never a linked agent. */
function owns(userId, agent) {
  const a = recordOf(agent);
  return !!a && a.virtual !== 'linked' && access.ownerOf(a) !== null && access.ownerOf(a) === String(userId);
}
function agentsOf(who) {
  const u = userOf(who);
  if (!u) return [];
  try { return deps.getAgents().filter((a) => owns(u.id, a)); } catch { return []; }
}
/** personOf(agent name) -> the id of the person with the switch whose agent this is (a temporary helper counts as the agent that started it), else null. */
function personOf(agentName) {
  try {
    let name = String(agentName && typeof agentName === 'object' ? agentName.name : agentName || '');
    for (let i = 0; i < 5; i++) { const p = deps.parentOf(name); if (!p) break; name = p; }
    const a = recordOf(name);
    const owner = a ? access.ownerOf(a) : null;
    return owner && a.virtual !== 'linked' && hasControl(owner) ? owner : null;
  } catch { return null; }
}
/** The account that owns an agent (a temporary helper: the agent it works for), whoever that is; null for the install's own. For the ledger row. */
function accountOf(agentName) {
  try {
    let name = String(agentName || '');
    for (let i = 0; i < 5; i++) { const p = deps.parentOf(name); if (!p) break; name = p; }
    const a = recordOf(name);
    return a ? access.ownerOf(a) : null;
  } catch { return null; }
}
/** The person's own lead: { name, display } or null. */
function leadOf(who) {
  const u = userOf(who);
  if (!u || !hasControl(u)) return null;
  const a = agentsOf(u).find((x) => isPersonalLead(x));
  return a ? { name: a.name, display: a.display || a.name } : null;
}
/** Is this agent a person's own lead right now? The mark alone is not enough: the owner has the switch, and it is no lead of the install. */
function isPersonalLead(agent) {
  const a = recordOf(agent);
  return !!a && a.personalLead === true && a.lead !== true && a.isolated !== true && a.virtual !== 'linked' && !!access.ownerOf(a) && hasControl(access.ownerOf(a));
}
/** Which of the person's agents becomes their lead when the switch goes on: the marked one, else their main agent, else their first. Name or null. */
function pickLead(who) {
  const mine = agentsOf(who).filter((a) => a.isolated !== true && a.lead !== true);
  const first = mine.find((a) => a.personalLead === true) || mine.find((a) => /_assistant$/.test(a.name) && a.category === 'primary') || mine.find((a) => a.category === 'primary') || mine[0];
  return first ? first.name : null;
}

// ── models ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/** payOf(model) -> 'plan' (the Claude sign-in) | 'local' | 'codex' | 'linked' | 'paid'. Anything not known to be free counts as paid, as in the ledger. */
function payOf(model) {
  const m = String(model || '');
  const p = m.includes('/') ? m.split('/')[0].toLowerCase() : '';
  if (p === 'claude-sdk') return 'plan';
  if (p === 'codex-cli') return 'codex';
  const kind = billingOf(m).kind;
  return kind === 'local' ? 'local' : kind === 'linked' ? 'linked' : 'paid';
}
const CODEX_WHY = 'Models on a ChatGPT plan aren\'t available for your own agents.';
const CODEX_WHY_ADMIN = 'Models on a ChatGPT plan aren\'t available here, because they would run outside the agents\' closed box.';
const LINKED_WHY = 'Models on another computer are not available for your own agents.';
/**
 * mayUseModel(who, model) -> { ok: true, paid } | { ok: false, status, error }. The rule only; whether the money is used up is
 * paidRefusal(). Same answer for an agent, a new agent and a temporary helper.
 */
function mayUseModel(who, model, c = controlOf(who)) {
  if (!c) return no('Your account may not choose models. Ask an admin of your Maestro.');
  const m = String(model || '');
  if (!MODEL_ID.test(m)) return no('That is not a model name.', 400);
  const pay = payOf(m);
  if (pay === 'codex') return no(CODEX_WHY);
  if (pay === 'linked') return no(LINKED_WHY);
  if (pay === 'paid') {
    if (!c.paid.includes(m)) return no('That model costs money for each use, and an admin has not allowed it for you.');
    if (!c.monthlyUsd) return no('That model costs money for each use, and an admin has not set a monthly limit for you yet.');
    let known = false; try { known = deps.priced(m) === true; } catch { known = false; }
    if (!known) return no('The price of that model is not known, so your monthly limit could not be kept. Choose another model.');
    return yes({ paid: true });
  }
  if (c.models && !c.models.includes(m)) return no('An admin has not allowed that model for you.');
  return yes({ paid: false });
}
/** Which of this person's agents could not run on their present model under `control` (what the admin is about to save): [{ name, display, model, why }]. */
function stoppedBy(who, control) {
  const c = cleanControl({ ...(control || {}), on: true });
  return agentsOf(who).map((a) => ({ a, r: mayUseModel(who, a.model, c) })).filter((x) => !x.r.ok).map((x) => ({ name: x.a.name, display: x.a.display || x.a.name, model: x.a.model || null, why: x.r.error }));
}
/** modelsFor(who, available ids) -> [{ id, paid }] in the given order: what a picker shows this person. */
function modelsFor(who, available) {
  const out = [];
  for (const id of Array.isArray(available) ? available : []) { const r = mayUseModel(who, id); if (r.ok) out.push({ id, paid: r.paid }); }
  return out;
}
const usd = (n) => `$${Number(n).toFixed(2)}`;
/**
 * paidRefusal(who, model) -> the plain sentence when a pay-per-use call must not be sent now, else null. Asked before EVERY such call
 * for an agent or helper of a person with the switch. An unreadable ledger refuses. Nothing moves to another model by itself.
 */
function paidRefusal(who, model) {
  if (['plan', 'local'].includes(payOf(model))) return null;
  const r = mayUseModel(who, model);
  if (!r.ok) return r.error;
  const c = controlOf(who);
  let spent, held = 0;
  try { const id = String(userOf(who).id); spent = Number(deps.spentUsd(id)); held = deps.heldUsd ? Number(deps.heldUsd(id)) : 0; } catch { spent = NaN; }
  if (!Number.isFinite(spent + held)) return 'Your Maestro could not read what you have spent this month, so models that cost money are paused for you. Models included in the plan and models on this computer keep working.';
  if (spent >= c.monthlyUsd) return `Your monthly limit of ${usd(c.monthlyUsd)} for models that cost money is used up (${usd(spent)} so far). Choose another model for this agent, or ask an admin to raise the limit.`;
  if (spent + held > c.monthlyUsd + 1e-9) return `The next reply could go over your monthly limit of ${usd(c.monthlyUsd)} for models that cost money (${usd(spent)} spent so far, and other work is still running). Try again when it is done, choose another model for this agent, or ask an admin to raise the limit.`;
  return null;
}

/**
 * moneyLeft(agent name, key) -> null when no such limit applies to this agent, else the dollars its person has left this month after what is
 * booked and what else is running (key: this turn's own hold, not counted). 0 when it can't be read.
 */
function moneyLeft(agentName, key = null) {
  const person = personOf(agentName);
  if (!person) return null;
  try {
    const id = String(person), c = controlOf(person);
    const left = Number(c.monthlyUsd) - Number(deps.spentUsd(id)) - (deps.heldUsd ? Number(deps.heldUsd(id, key)) : 0);
    return Number.isFinite(left) ? Math.max(0, left) : 0;
  } catch { return 0; }
}

// ── permissions: never wider than what the admin gave this person ───────────────────────────────────────────────────
const PERMISSIONS = ['web', 'read_outside', 'write_outside', 'send'];
const STRICT = { allow: 0, ask: 1, deny: 2 };
/** The widest decision this person may set for a class: the install's rule for members, then the admin's choice for this person, then the
 *  admin's choice on this one agent (agent.policy). The person's own choices live apart (agent.ownPolicy) and only ever make it stricter. */
function widest(who, cls, agent = null) {
  const u = userOf(who);
  if (!u || !PERMISSIONS.includes(cls)) return 'deny';
  let v = cls === 'web' ? 'allow' : 'deny';   // lib/tool-policy ROLE_DEFAULTS.member
  try {
    const hub = (deps.getSetting('memberPolicy') || {})[cls];
    if (hub in STRICT) v = hub;
    const mine = ((u.grants && u.grants.policy) || {})[cls];
    if (mine in STRICT) v = mine;
    const a = agent ? recordOf(agent) : null;
    const one = ((a && a.policy && a.policy.overrides) || {})[cls];
    if (one in STRICT) v = one;
  } catch { return 'deny'; }
  return v;
}
const stricter = (a, b) => (STRICT[a] >= STRICT[b] ? a : b);

// ── what may be changed on an own agent ─────────────────────────────────────────────────────────────────────────────
// Everything else (box, lockbox, wallet, tools of the host, home network, computers, recordings, allowances, environment
// variables, sharing, owner, lead, folders ...) stays an admin's, also for a personal lead.
const PLAIN_FIELDS = ['blurb', 'maxContextMessages', 'maxOutputTokens', 'contextBudget', 'compaction', 'minimalContext', 'recordsMaxBytes',
  'effort', 'tier', 'teamRole', 'teamGuidance', 'callDisplay'];
const FIELDS = new Set([...PLAIN_FIELDS, 'category', 'reportsTo', 'buildPartner', 'policy', 'voice']);
const adminOnly = (f) => no(`only an admin can change: ${f}`);
function fieldAllowed(userId, agent, field, value) {
  if (!FIELDS.has(field)) return adminOnly(field);
  if (PLAIN_FIELDS.includes(field)) return yes();
  if (field === 'category') return ['primary', 'specialist'].includes(value) ? yes() : no('An agent is a main agent or a specialist.', 400);
  if (field === 'reportsTo' || field === 'buildPartner') {
    if (value === null || value === '' || value === undefined) return yes();
    return typeof value === 'string' && owns(userId, value) ? yes() : no('You have no agent with that name.', 404);   // the same words for a stranger's agent and for none
  }
  if (field === 'policy') {
    const v = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    if (!v || Object.keys(v).some((k) => k !== 'overrides')) return adminOnly('policy');
    const ov = v.overrides === undefined || v.overrides === null ? {} : v.overrides;
    if (typeof ov !== 'object' || Array.isArray(ov)) return no('The permissions could not be read.', 400);
    for (const [k, d] of Object.entries(ov)) {
      if (!PERMISSIONS.includes(k) || !(d in STRICT)) return adminOnly(`the permission ${k}`);
      if (STRICT[d] < STRICT[widest(userId, k, agent)]) return no('You can make this stricter than an admin set it for you, never wider.');
    }
    return yes();
  }
  if (field === 'voice') {
    // a voice on this computer only (a cloud voice costs money and sends the words away): 'local' engines, and a cloud voice only to be cleared
    if (value === null || value === undefined || value === '') return yes();
    const why = no('Your agents can use the voices on this computer. A cloud voice is an admin\'s choice.');
    if (typeof value !== 'object' || Array.isArray(value)) return no('The voice could not be read.', 400);
    for (const [k, v] of Object.entries(value)) {
      if (k === 'voice') { if (v !== null && typeof v !== 'string') return why; } else if (k === 'stt' || k === 'tts') { if (v !== 'local') return why; } else if (k === 'cloudVoice') { if (v !== null && v !== '') return why; } else return why;
    }
    return yes();
  }
  return adminOnly(field);
}

/**
 * may(who, action, detail) -> { ok: true } | { ok: false, status, error }
 * Actions and their detail:
 *   'create'    { model, reportsTo, buildPartner }     a new agent (it always belongs to this person and runs in a box)
 *   'change'    { agent, fields: { field: value } }    settings of an own agent (PATCH shape)
 *   'model'     { agent, model }                       another model for an own agent
 *   'rename'    { agent }   'delete' { agent }   'files' { agent }   (display name, icon; deletion; its instructions and Records)
 *   'lead'      { agent }                              make this own agent the person's lead
 *   'team'      { agents }                             build or change a team: every agent named is their own
 *   'helper'    { agent, model }                       a temporary helper started by an own agent
 *   'handoff' | 'job' | 'schedule' | 'board'  { agent, target | targets }   among their own agents
 * Not listed = no. The answer never tells whether an agent of someone else exists.
 */
const NONE = 'You have no agent with that name.';
function may(who, action, detail = {}) {
  const u = userOf(who);
  if (!u || !hasControl(u)) return no('Your account does not have full control of its own agents. An admin can switch it on (Users page).');
  const d = detail && typeof detail === 'object' ? detail : {};
  const list = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]);
  const mine = (names) => names.length > 0 && names.every((n) => typeof n === 'string' && owns(u.id, n));
  switch (action) {
    case 'create': {
      for (const k of ['reportsTo', 'buildPartner']) { const r = fieldAllowed(u.id, null, k, d[k]); if (!r.ok) return r; }
      return d.model === undefined || d.model === null || d.model === '' ? yes() : mayUseModel(u, d.model);
    }
    case 'change': {
      if (!owns(u.id, d.agent)) return no(NONE, 404);
      const f = d.fields && typeof d.fields === 'object' && !Array.isArray(d.fields) ? Object.entries(d.fields) : [];
      if (!f.length) return no('Nothing to change.', 400);
      for (const [k, v] of f) { const r = fieldAllowed(u.id, d.agent, k, v); if (!r.ok) return r; }
      return yes();
    }
    case 'model': return owns(u.id, d.agent) ? mayUseModel(u, d.model) : no(NONE, 404);
    case 'helper': return !owns(u.id, d.agent) ? no(NONE, 404) : d.model ? mayUseModel(u, d.model) : yes();
    case 'rename': case 'files': return owns(u.id, d.agent) ? yes() : no(NONE, 404);
    case 'delete': return !owns(u.id, d.agent) ? no(NONE, 404) : isPersonalLead(d.agent) ? no('This is your lead agent. Make another of your agents the lead first, then you can delete this one.', 409) : yes();
    case 'lead': { const a = recordOf(d.agent); return a && owns(u.id, a) && a.isolated !== true && a.lead !== true ? yes() : no(NONE, 404); }
    case 'team': return mine(list(d.agents)) ? yes() : no(NONE, 404);
    case 'handoff': case 'job': case 'schedule': case 'board':
      return owns(u.id, d.agent) && list(d.targets === undefined ? d.target : d.targets).every((n) => typeof n === 'string' && owns(u.id, n)) ? yes() : no(NONE, 404);
    default: return no('That is an admin\'s to do.');
  }
}

/**
 * actingFor(agentName) -> { ok: true, userId, tainted } | { ok: false, status, error }: may this agent, in the turn it is in right now,
 * create, change or delete agents for its person? Only a person's own lead, in a turn that person typed in their own browser (no
 * schedule, hand-off, consultation, job notice, token), never a temporary helper. Ask again at every tool call.
 * tainted: outside text (a page, a file, pasted text) came into the turn. Then every change, and a deletion always, needs the
 * person's own click on a card first.
 */
function actingFor(agentName) {
  const name = String(agentName || '');
  try {
    if (deps.isWorker(name)) return no('A temporary helper cannot do this.');
    const a = recordOf(name);
    if (!isPersonalLead(a)) return no('Only a person\'s own lead agent can do this.');
    const owner = access.ownerOf(a);
    const t = deps.turnOf(name);
    if (!t || t.typedBy !== owner || (Number(t.depth) || 0) > 0) return no('This works only in a message you type yourself.');
    return yes({ userId: owner, tainted: t.tainted !== false });
  } catch { return no('This could not be checked, so it was not done.'); }
}

/** A free internal name for a new agent of this person: their sign-in name as prefix, a number when taken. It never says that a name is taken. */
function newAgentName(who, wanted) {
  const u = userOf(who);
  const clean = (s, n) => String(s || '').split('@')[0].toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, n);
  const pre = clean(u && u.login, 16) || 'member';
  const base = `${/^[a-z]/.test(pre) ? pre : `m${pre}`}_${clean(wanted, 20) || 'helper'}`;
  const taken = new Set(deps.getAgents().map((a) => a.name));
  for (let n = 1; n < 1000; n++) { const name = n === 1 ? base : `${base}${n}`; if (!taken.has(name)) return name; }
  return `${base}${Date.now().toString(36)}`;
}

/**
 * paidRefusalForAgent(agent name, model) -> the sentence, or null: the one question lib/ledger monthlyGate asks before every
 * pay-per-use call (chat, helpers, research, pictures, paid search, cloud voices). Agents of everyone else: null, as before.
 */
function paidRefusalForAgent(agentName, model) {
  if (!agentName) return null;
  const person = personOf(agentName);
  if (person) return paidRefusal(person, model);
  // accounts that can't be read: whose limit applies is not known, so an agent that belongs to an account spends nothing until they can
  try {
    if (deps.accountsKnown() !== false) return null;
    return accountOf(agentName) ? 'Your Maestro could not read the accounts, so models that cost money are paused for this agent.' : null;
  } catch { return null; }
}
/** turnRefusal(agent name, model) -> the sentence when this person's agent may not run on its model (any more), else null. Asked at every turn start. */
function turnRefusal(agentName, model) {
  const person = personOf(agentName);
  if (!person) return null;
  const r = mayUseModel(person, model);
  if (!r.ok) return `${r.error} Choose another model for this agent.`;
  return r.paid ? paidRefusal(person, model) : null;
}
/** The models this agent's helpers and research may run on, from the available ones; null = not such a person's agent (the older rules apply). */
function helperModels(agentName, available) {
  const person = personOf(agentName);
  return person ? modelsFor(person, available).map((m) => m.id) : null;
}

// ── the switch going on or off ──────────────────────────────────────────────────────────────────────────────────────
const switchHooks = [];
/** onSwitch(fn): fn({ userId, on, leadAgent }) after an admin switched it on or off and it is saved. A failing hook never undoes the switch. */
function onSwitch(fn) { if (typeof fn === 'function') switchHooks.push(fn); }
function switched(info) { for (const fn of switchHooks) { try { Promise.resolve(fn({ ...info })).catch((e) => console.error('[own-agents] switch hook:', e && e.message)); } catch (e) { console.error('[own-agents] switch hook:', e && e.message); } } }

/** What the person's own pages may know (GET /api/me): never another person's anything. */
function viewFor(who, available = null) {
  const c = controlOf(who);
  if (!c) return null;
  const lead = leadOf(who);
  let spent = null;
  if (c.monthlyUsd) { try { spent = Number(deps.spentUsd(String(userOf(who).id))); if (!Number.isFinite(spent)) spent = null; } catch { spent = null; } }
  return { on: true, lead: lead ? lead.name : null, monthlyUsd: c.monthlyUsd, spentUsd: spent, codexNote: CODEX_WHY,
    widest: Object.fromEntries(PERMISSIONS.map((k) => [k, widest(who, k)])), ...(available ? { models: modelsFor(who, available) } : {}) };
}

module.exports = {
  controlOf, hasControl, cleanControl, personOf, accountOf, stoppedBy, agentsOf, owns, leadOf, isPersonalLead, pickLead, may, actingFor,
  payOf, mayUseModel, modelsFor, paidRefusal, paidRefusalForAgent, moneyLeft, turnRefusal, helperModels, onSwitch, switched, widest, stricter, newAgentName, viewFor, PERMISSIONS, FIELDS, CODEX_WHY, CODEX_WHY_ADMIN, setDeps, setTurnReader,
};
