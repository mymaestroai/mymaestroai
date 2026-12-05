'use strict';
// The one place that decides what a mailbox's settings may hold: its mode, approved senders, ARC senders and always-CC addresses.
// The settings route (routes.js) and the lead's change_setting (lib/settings-apply, kind 'agent-mail') both go through here, so the
// two ways in cannot disagree. Nothing here is reachable by an agent's own tools: no mail tool calls any of it.
const MAX_APPROVED = 100;
const MAX_CC = 10;
const MODES = ['draft', 'send'];
// The daily send limit of one mailbox (messages per owner-local day): a setting, default 50, whole numbers from 1 to 200.
const DEFAULT_CAP = 50;
const MIN_CAP = 1;
const MAX_CAP = 200;
// The five settings of a mailbox, as the history names them (agent-mail.<agent>.<field>) and where the store shows each one.
const FIELDS = ['mode', 'approved', 'arc', 'cc', 'cap'];
const PUBLIC_KEY = { mode: 'mode', approved: 'approved', arc: 'arcSenders', cc: 'cc', cap: 'cap' };

// A simple RFC 5322 addr-spec: an atext local part (at most 64 characters), an @, and a dotted host of letters, digits and hyphens.
const ADDR_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** One address -> the lower-case bare address, or null when it is not a plain addr-spec. */
function cleanAddress(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (!s || s.length > 254 || s.indexOf('@') > 64) return null;
  return ADDR_RE.test(s) ? s : null;
}

/** A list (an array, or one text with one address per line, or separated by commas or spaces) -> { list } of unique lower-case addresses, or { error }. */
function cleanList(value, { max, what }) {
  let items;
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[\s,;]+/);
  else if (value === null || value === undefined) items = [];
  else return { error: `${what} must be a list of email addresses.` };
  const out = [];
  for (const raw of items) {
    if (typeof raw === 'string' && !raw.trim()) continue;   // a blank line
    const a = cleanAddress(raw);
    if (!a) return { error: `"${String(raw).replace(/[\r\n]+/g, ' ').slice(0, 60)}" is not an email address (${what}).` };
    if (!out.includes(a)) out.push(a);
  }
  if (out.length > max) return { error: `${what}: at most ${max} addresses.` };
  return { list: out };
}

/**
 * validate(body, current) -> { error } or { set: { mode?, approved?, cc?, arc? } } with cleaned values.
 *   body: { mode?, approved?, cc?, arc? }; current: { mode, approved, cc, arcSenders } as the store holds them now.
 *   mode 'send' needs at least one approved address (the approved list as it will be after this change).
 *   arc: the addresses whose ARC switch is on; every one must be on the approved list (as it will be after this change).
 */
function validate(body, current = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const set = {};
  if (b.mode !== undefined) {
    if (!MODES.includes(b.mode)) return { error: 'The mode must be "draft" or "send".' };
    set.mode = b.mode;
  }
  if (b.approved !== undefined) {
    const r = cleanList(b.approved, { max: MAX_APPROVED, what: 'Approved senders' });
    if (r.error) return r;
    set.approved = r.list;
  }
  if (b.cc !== undefined) {
    const r = cleanList(b.cc, { max: MAX_CC, what: 'Always-CC addresses' });
    if (r.error) return r;
    set.cc = r.list;
  }
  if (b.cap !== undefined) {
    // a whole number from 1 to 200 (a number, or text of digits from a form); anything else is refused, never rounded
    const n = typeof b.cap === 'string' && /^\s*\d{1,4}\s*$/.test(b.cap) ? Number(b.cap) : b.cap;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < MIN_CAP || n > MAX_CAP) return { error: `The daily limit must be a whole number from ${MIN_CAP} to ${MAX_CAP}.` };
    set.cap = n;
  }
  const approvedAfter = set.approved || (Array.isArray(current.approved) ? current.approved.map((a) => String(a).toLowerCase()) : []);
  if (b.arc !== undefined) {
    const r = cleanList(b.arc, { max: MAX_APPROVED, what: 'ARC addresses' });
    if (r.error) return r;
    const stray = r.list.find((a) => !approvedAfter.includes(a));
    if (stray) return { error: `"${stray}" is not an approved sender, so it cannot have the ARC switch.` };
    set.arc = r.list;
  }
  const modeAfter = set.mode || (current.mode === 'send' ? 'send' : 'draft');
  if (set.mode === 'send' && !approvedAfter.length) return { error: 'Add at least one approved sender before switching to "Send directly to approved senders".' };
  if (set.approved && !set.approved.length && modeAfter === 'send') return { error: 'The mailbox sends directly, so it needs at least one approved sender. Switch to "Draft only" first.' };
  return { set };
}

/** Write a validated change into the store in ONE store write (store.applySettings: every field is set in memory and the file is
 *  saved once; when the save fails the store is put back as it was). Throws when nothing could be written. */
function applyTo(store, agent, set) {
  const fields = {};
  if (set.mode !== undefined) fields.mode = set.mode;
  if (set.approved !== undefined) fields.approved = set.approved;
  if (set.arc !== undefined) fields.arcSenders = set.arc;
  if (set.cc !== undefined) fields.cc = set.cc;
  if (set.cap !== undefined) fields.cap = set.cap;
  if (!Object.keys(fields).length) return;
  if (store.applySettings(agent, fields) !== true) throw new Error('could not save that');
}

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What the mailbox will hold after applyTo(set): the five fields by their public names, worked out BEFORE the write so the
 *  history line can be recorded first. Taking an address off the approved list also takes it off the ARC list (the store does that). */
function expectedAfter(before, set) {
  const out = { mode: before.mode, approved: [...before.approved], arcSenders: [...before.arcSenders], cc: [...before.cc], cap: before.cap };
  if (set.approved !== undefined) {
    out.approved = [...set.approved];
    const keep = new Set(out.approved.map((a) => a.toLowerCase()));
    out.arcSenders = out.arcSenders.filter((a) => keep.has(a));
  }
  if (set.arc !== undefined) out.arcSenders = [...set.arc];
  if (set.cc !== undefined) out.cc = [...set.cc];
  if (set.cap !== undefined) out.cap = set.cap;
  if (set.mode !== undefined) out.mode = set.mode;
  out.arcSenders.sort();   // the store keeps the ARC list sorted (store.setArc), so the history and the store read the same
  return out;
}

/**
 * The one write of a mailbox's settings WITH its history: one journal line per field that changes (who, which setting, before, after),
 * recorded first (pending), then the store is written, then the lines are committed; a write that fails marks them failed, so the history
 * never shows a change that did not happen. Every way in comes through here: the settings route, the lead's change_setting and Undo.
 * set: a validated change (validate().set). opts: { journal (default: the install's settings journal; a test's own has recordChange,
 * commit, recordFailure), actor ({ kind, user }: the route names the admin; otherwise the running operation's own actor), why }.
 * Returns { ok, changed: [field names], before, after (the mailbox as the store holds it now) } or { ok: false, error }.
 */
function writeWithHistory(store, agent, set, opts = {}) {
  const j = opts.journal || require('../settings-journal');
  const before = store.mailboxPublic(agent);
  // who the agent is and which sign-in the mailbox is under: kept in each history line so Undo can refuse a later connection or agent
  const mbxIdentity = store.identityNow(agent) || '';
  const mbxGen = store.genOf(agent);
  const want = expectedAfter(before, set);
  const changes = [];
  for (const f of FIELDS) {
    const k = PUBLIC_KEY[f];
    if (!sameValue(before[k], want[k])) changes.push({ field: f, key: `agent-mail.${agent}.${f}`, before: before[k], after: want[k] });
  }
  let entries = [];
  if (changes.length) {
    try { entries = j.recordChange('agent-mail', changes.map((c) => ({ key: c.key, before: c.before, after: c.after })), { pending: true, extra: { mbxIdentity, mbxGen }, ...(opts.actor ? { actor: opts.actor } : {}), ...(opts.why ? { why: opts.why } : {}) }); }
    catch (e) { return { ok: false, error: `Nothing was changed: the change history could not be written (${e && e.message ? e.message : 'unknown'}).` }; }
  }
  try { applyTo(store, agent, set); }
  catch (e) { if (entries.length) j.recordFailure(entries); return { ok: false, error: (e && e.message) || 'could not save that' }; }
  const after = store.mailboxPublic(agent);
  if (changes.some((c) => !sameValue(after[PUBLIC_KEY[c.field]], c.after))) {
    if (entries.length) j.recordFailure(entries);
    return { ok: false, error: 'It was not saved: the mailbox kept its own value.' };
  }
  if (entries.length) j.commit(entries);
  return { ok: true, changed: changes.map((c) => c.field), before, after };
}

/** Undo of one mailbox setting (the journal's put-back): the value is checked as a new change against the mailbox as it is now, and
 *  refused in plain words when it would not be valid now (for instance Send directly with no approved sender left). */
function putBack(store, agent, field, value, opts = {}) {
  if (!FIELDS.includes(field)) return { ok: false, error: 'This change cannot be restored from the journal.' };
  // The history line says who the agent was and which sign-in it was made under (opts.expect): a mailbox connected again, or an agent
  // made again under the same name, is not the one the line is about.
  if (opts.expect) {
    const idNow = store.identityNow(agent) || '';
    if (!idNow || typeof opts.expect.identity !== 'string' || opts.expect.identity !== idNow || !Number.isInteger(opts.expect.gen) || opts.expect.gen !== store.genOf(agent)) {
      return { ok: false, error: 'It cannot be put back now: the mailbox was connected again or the agent was replaced.' };
    }
  }
  if (store.statusOf(agent) === 'none') return { ok: false, error: 'This agent has no mailbox connected, so nothing was put back.' };
  const v = validate({ [field]: value }, store.mailboxPublic(agent));
  if (v.error) return { ok: false, error: `It cannot be put back now: ${v.error}` };
  return writeWithHistory(store, agent, v.set, opts);
}

module.exports = { validate, applyTo, writeWithHistory, putBack, expectedAfter, cleanAddress, cleanList, MAX_APPROVED, MAX_CC, MODES, DEFAULT_CAP, MIN_CAP, MAX_CAP, FIELDS, PUBLIC_KEY };
