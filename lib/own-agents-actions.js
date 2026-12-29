'use strict';
/**
 * own-agents-actions.js: creating, changing and deleting a person's own agents ("Full control of their own agents").
 * The server's routes and the personal lead's tools both come through here. Every function asks lib/own-agents first (again, whatever
 * the caller already asked) and answers { ok: true, ... } or { ok: false, status, error }. The owner and the box are set here, never taken.
 */

const own = require('./own-agents');

const no = (error, status = 400) => ({ ok: false, status, error });
const agents = () => require('./agents');
const text = (v, max) => String(v === undefined || v === null ? '' : v).trim().slice(0, max);
/** An error of the shared agent functions, without any name the person does not own (a taken name, a boss, cleared lines of others). */
function safeError(userId, error, fallback) {
  const e = String(error || '');
  if (!e) return fallback;
  try {
    const mine = new Set(own.agentsOf(userId).map((a) => a.name));
    const others = (agents().getAgentsSync() || []).filter((a) => a && !mine.has(a.name));
    if (others.some((a) => [a.name, a.display].some((n) => n && String(n).length > 1 && e.toLowerCase().includes(String(n).toLowerCase())))) return fallback;
  } catch { return fallback; }
  return e;
}
async function publish(name, keys) {
  try { await require('./settings-apply').afterAgentChange(name, Object.fromEntries(keys.map((k) => [k, true])), {}); } catch { /* the change itself is saved */ }
}

/** createOwn(userId, { name (what the person calls it), display, icon, blurb, description, model, category, reportsTo, files, records }) -> { ok, name, display } */
async function createOwn(userId, o = {}) {
  const spec = o && typeof o === 'object' ? o : {};
  const display = text(spec.display || spec.name, 40);
  if (!display) return no('Give the agent a name.');
  let model = text(spec.model, 220) || null;
  if (!model) model = defaultModel(userId);
  if (!model) return no('There is no model you may use yet. Ask an admin.', 403);
  const ask = own.may(userId, 'create', { model, reportsTo: spec.reportsTo, buildPartner: spec.buildPartner });
  if (!ask.ok) return ask;
  const description = text(spec.description || spec.personality, 4000);
  const files = spec.files && typeof spec.files === 'object' ? spec.files
    : { 'SOUL.md': `# SOUL.md\n\nYou are ${display}.${description ? ` ${description}` : ' You help with whatever is asked of you.'}\n`,
      'IDENTITY.md': `# IDENTITY.md\n\n## Name\n${display}\n\n## Role\n${description || 'A helpful assistant.'}\n\n## Platform\nMy Maestro AI\n` };
  const extra = { display, files, own: true, ...(spec.icon ? { icon: spec.icon } : {}), ...(spec.blurb ? { blurb: text(spec.blurb, 120) } : {}), ...(spec.records ? { records: spec.records } : {}),
    ...(spec.reportsTo ? { reportsTo: spec.reportsTo } : {}), ...(spec.buildPartner ? { buildPartner: spec.buildPartner } : {}) };
  const category = spec.category === 'primary' ? 'primary' : 'specialist';
  for (let i = 0; i < 5; i++) {   // the free name can be taken between asking and saving: the next one, without a word about it
    const name = own.newAgentName(userId, spec.name || display);
    const r = await agents().createAgent(name, model, null, null, category, String(userId), extra);
    if (r && r.success) return { ok: true, name, display };
    if (!r || r.error !== 'Agent already exists') return no(safeError(userId, r && r.error, 'The agent could not be created.'));
  }
  return no('The agent could not be created. Try another name.');
}
/** The model a new agent starts with when none is chosen: the install's own default for members when this person may use it, else their lead's or first agent's. */
function defaultModel(userId) {
  const tries = [];
  try { tries.push(require('./settings').getSetting('memberDefaultModel')); } catch { /* none set */ }
  tries.push('claude-sdk/claude-sonnet-5-5');
  for (const a of own.agentsOf(userId)) tries.push(a.model);
  return tries.find((m) => typeof m === 'string' && m && own.mayUseModel(userId, m).ok && !own.mayUseModel(userId, m).paid) || null;
}

/** changeOwn(userId, agent, fields as in PATCH /api/agents/<name>). The person's permissions are kept apart from the admin's (agent.ownPolicy). */
async function changeOwn(userId, agent, fields) {
  const ask = own.may(userId, 'change', { agent, fields });
  if (!ask.ok) return ask;
  const out = { ...fields };
  if ('policy' in out) { out.ownPolicy = (out.policy && out.policy.overrides) || {}; delete out.policy; }
  const ctx = require('./settings-apply').agentWriteContext({ isOwner: false, user: { id: String(userId) } });
  const r = await agents().updateAgentField(String(agent), out, ctx);
  if (!r || (!r.success && !r.ok)) return no(safeError(userId, r && r.error, 'That could not be changed.'), (r && r.status) || 400);
  await publish(String(agent), Object.keys(out));
  return { ok: true };
}

async function setModelOwn(userId, agent, model) {
  const ask = own.may(userId, 'model', { agent, model });
  if (!ask.ok) return ask;
  const r = await agents().setAgentModel(String(agent), String(model));
  if (!r || !r.success) return no(safeError(userId, r && r.error, 'The model could not be changed.'));
  await publish(String(agent), ['model']);
  return { ok: true };
}

/** renameOwn: the name and the picture people see. The internal name never changes. */
async function renameOwn(userId, agent, { display, icon } = {}) {
  const ask = own.may(userId, 'rename', { agent });
  if (!ask.ok) return ask;
  // both are checked before either is saved: a picture that can't be used never leaves a half-done change
  if (icon !== undefined) { const v = agents().validateIcon(icon); if (!v.ok) return no(safeError(userId, v.error, 'That picture cannot be used.')); }
  if (display !== undefined && String(display).trim()) { const v = agents().checkShownName(String(agent), String(display)); if (!v.ok) return no(safeError(userId, v.error, 'That name cannot be used.')); }
  const done = [];
  if (display !== undefined) { const r = await agents().setAgentDisplay(String(agent), String(display)); if (!r || !r.success) return no(safeError(userId, r && r.error, 'That name cannot be used.')); done.push('display'); }
  if (icon !== undefined) { const r = await agents().setAgentIcon(String(agent), icon); if (!r || !r.success) return no(safeError(userId, r && r.error, 'That picture cannot be used.')); done.push('icon'); }
  if (!done.length) return no('Nothing to change.');
  await publish(String(agent), done);
  return { ok: true };
}

/** deleteOwn: as an admin's delete: everything the agent had goes into the archive. */
async function deleteOwn(userId, agent) {
  const ask = own.may(userId, 'delete', { agent });
  if (!ask.ok) return ask;
  const r = await agents().deleteAgent(String(agent));
  if (!r || !r.success) return no(safeError(userId, r && r.error, 'The agent could not be deleted.'), (r && r.status) || 400);
  try { require('./net/linked-agents').setMayAsk(String(agent), false); } catch { /* best effort */ }
  return { ok: true };
}

/** setLeadOwn: this own agent becomes the person's lead; the mark leaves every other agent of theirs in the same save. */
async function setLeadOwn(userId, agent) {
  const ask = own.may(userId, 'lead', { agent });
  if (!ask.ok) return ask;
  const r = agents().setPersonalLead(String(userId), String(agent));
  if (!r.success) return no('The lead could not be changed.');
  await publish(String(agent), ['personalLead']);
  return { ok: true };
}

/**
 * setControl(userId, null | { models, paid, monthlyUsd }, { by }): the switch itself. The route has checked that a signed-in admin asks.
 * On: the person's lead is marked when none is. Off: agents, settings and the mark stay, and count for nothing from the next question on.
 */
async function setControl(userId, control, { by = null } = {}) {
  const auth = require('./auth').getAuth();
  const r = auth.setControl(String(userId), control, { by });
  if (!r.ok) return no(r.error);
  let lead = own.leadOf(userId);
  if (r.on && !lead) {
    const name = own.pickLead(userId);
    if (name && agents().setPersonalLead(String(userId), name).success) lead = own.leadOf(userId);
  }
  tellPages(userId);
  if (r.changed) own.switched({ userId: String(userId), on: r.on, leadAgent: lead ? lead.name : null });
  return { ok: true, on: r.on, lead: lead ? lead.name : null };
}
/** The person's open pages ask /api/me again (an event for that one person; it names only an agent of their own). */
function tellPages(userId) {
  try {
    const mine = own.agentsOf(userId)[0];
    if (mine) require('./hub-events').events.publish('account_changed', { agent: mine.name, onlyPerson: String(userId) }, { keep: false });
  } catch { /* they see it with the next page load; the server already decides by the new setting */ }
}

// ── schedules of the person's own agents ────────────────────────────────────────────────────────────────────────────
// The store is lib/scheduled-tasks (through lib/sdk-chat, which wires it); tests hand in their own with setScheduleStore.
let scheduleStore = null;
function setScheduleStore(fn) { scheduleStore = typeof fn === 'function' ? fn : null; }
const store = () => (scheduleStore ? scheduleStore() : require('./sdk-chat').getScheduledTasks());
const NO_SCHEDULE = 'There is no such schedule.';
const ADMIN_MADE = 'An admin made this schedule.';
const SCHEDULES_MAX = 50;
const SCHEDULE_OPS = ['create', 'update', 'pause', 'resume', 'delete'];

/** The one gate: this is the person's own agent and the rule lets them change it. Same answer for a stranger's agent and for none. */
function ownAgentOk(userId, agent) {
  if (typeof agent !== 'string' || !agent) return own.may(userId, 'change', { agent: '', fields: {} });
  const r = own.may(userId, 'change', { agent, fields: {} });
  if (!r.ok && r.status === 400) return yes_();   // "Nothing to change." is the answer for an empty field list: the agent itself is theirs
  return r;
}
const yes_ = () => ({ ok: true });

/** Made by an admin or by your Maestro (or by an agent that is not the person's own): the person sees it, and cannot change it. */
function isFixed(userId, t) {
  const by = String(t && t.createdBy || '');
  if (!by || by.startsWith('@') || by === 'owner' || by === 'hub') return true;
  return !own.owns(userId, by);
}
function row(userId, v) {
  return { id: v.id, label: v.label, prompt: v.prompt, when: v.when, status: v.status, nextRunAt: v.nextRunAt || null, nextRunLocal: v.nextRunLocal || null, lastRunAt: v.lastRunAt || null, ...(isFixed(userId, v) ? { fixed: true } : {}) };
}

/** schedulesOf(userId, agent) -> { ok, tasks: [{ id, label, prompt, when, status, nextRunAt, nextRunLocal, lastRunAt, fixed? }] } */
function schedulesOf(userId, agent) {
  const ask = ownAgentOk(userId, agent);
  if (!ask.ok) return ask;
  try {
    const st = store();
    const tasks = st.list('@owner', { includeDone: false })
      .filter((t) => t.agent === agent && (t.status === 'active' || t.status === 'paused' || t.status === 'held'))
      .slice(0, SCHEDULES_MAX).map((t) => row(userId, t));
    return { ok: true, tasks };
  } catch (e) { return no(safeError(userId, e && e.message, 'The schedules could not be read.'), 500); }
}

/** scheduleOwn(userId, agent, { op, id, when, prompt, label }) with op create | update | pause | resume | delete. */
async function scheduleOwn(userId, agent, o = {}) {
  const spec = o && typeof o === 'object' ? o : {};
  const op = String(spec.op || '');
  if (!SCHEDULE_OPS.includes(op)) { const g = ownAgentOk(userId, agent); return g.ok ? no('That is not something to do with a schedule.') : g; }
  const ask = ownAgentOk(userId, agent);
  if (!ask.ok) return ask;
  try {
    const st = store();
    if (op === 'create') {
      // each run is a member's turn, made by the agent itself (never by the owner of the install)
      const v = await st.create({ requester: String(agent), agent: String(agent), when: spec.when, prompt: spec.prompt, label: spec.label, member: true });
      return { ok: true, task: row(userId, v) };
    }
    const id = String(spec.id || '').trim();
    const t = id ? st.tasks.get(id) : null;
    if (!t || t.agent !== agent) return no(NO_SCHEDULE, 404);
    if (isFixed(userId, t)) return no(ADMIN_MADE, 403);
    // checked again right before the synchronous action: nothing waits between this and the store
    const again = ownAgentOk(userId, agent);
    if (!again.ok) return again;
    const t2 = st.tasks.get(id);
    if (!t2 || t2.agent !== agent) return no(NO_SCHEDULE, 404);
    if (isFixed(userId, t2)) return no(ADMIN_MADE, 403);
    if (op === 'update') {
      const change = {};
      for (const k of ['when', 'prompt', 'label']) if (spec[k] !== undefined) change[k] = spec[k];
      if (!Object.keys(change).length) return no('Nothing to change.');
      const v = await st.update(id, '@owner', change);   // never the agent
      return { ok: true, task: row(userId, v) };
    }
    if (op === 'delete') { st.action(id, '@owner', 'delete'); return { ok: true }; }
    const v = st.action(id, '@owner', op);
    return { ok: true, task: row(userId, v) };
  } catch (e) { return no(safeError(userId, e && e.message, 'That could not be done.')); }
}

module.exports = { createOwn, changeOwn, setModelOwn, renameOwn, deleteOwn, setLeadOwn, setControl, defaultModel, safeError, schedulesOf, scheduleOwn, setScheduleStore };
