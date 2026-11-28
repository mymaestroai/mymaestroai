'use strict';
// The lead's follow-up list (behaviour change lead-follow-through): things the lead means to hand out next, kept between turns
// in data/followups.json. When a hand-off ends and an agent is free, the hub starts one short turn that asks the lead to
// hand out the next item (nudgePrompt); at most followUpDailyCap of those a day per lead.
//
// Pure module: the file and the clock come in through createFollowUps({ file, now }) so tests use a temp file.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_TEXT = 500;
const MAX_OPEN = 50;
const MAX_NOTE = 500;
const MAX_AGENT = 80;
const NUDGED_KEEP = 200;
const PRUNE_MS = 30 * 24 * 3600 * 1000;
const DAYS_KEEP = 8;
const MAX_PENDING = 50;
const DEFAULT_CAP = 5;
const MAX_CAP = 50;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const TOOL_SPECS = [
  {
    name: 'followups',
    description: 'Your follow-up list: work you mean to hand out next but cannot yet (every agent is busy, or the first piece must finish first). '
      + 'action "add" puts an item on it (text; agent = who it suits, optional), "list" shows the open items with their ids (include_done "true" shows closed ones too), '
      + '"close" closes an item by id (note = what became of it, optional). When one of your hand-offs ends and an agent is free, the hub reminds you of the next item; '
      + 'hand it out with hand_off, then close it here.',
    params: {
      action: { type: 'string', description: 'add, list or close' },
      text: { type: 'string', description: 'add: the work, in a sentence or two (up to 500 characters)', optional: true },
      agent: { type: 'string', description: 'add: the agent it suits best (optional)', optional: true },
      id: { type: 'string', description: 'close: the item id (fu-...)', optional: true },
      note: { type: 'string', description: 'close: what became of it (optional)', optional: true },
      include_done: { type: 'string', description: 'list: "true" to include closed items', optional: true },
    },
  },
];

function newId() { return 'fu-' + crypto.randomBytes(4).toString('hex'); }
function cut(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

/** The setting followUpDailyCap as stored: an integer 0..50; junk becomes the default 5. */
function cleanDailyCap(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return DEFAULT_CAP;
  return Math.min(MAX_CAP, Math.max(0, Math.round(n)));
}
/** Reminders a day for one lead (0 = no reminders). getSetting(key, default) reads the setting. */
function dailyCap(getSetting) {
  let v; try { v = getSetting('followUpDailyCap', DEFAULT_CAP); } catch { v = DEFAULT_CAP; }
  if (v === undefined || v === null) return DEFAULT_CAP;
  return cleanDailyCap(v);
}

/** The message that starts the lead's reminder turn. free: the agent known to be free ('an agent' when not known). */
function nudgePrompt({ count, free, items } = {}) {
  const n = Number(count) || 0;
  const who = free ? String(free) : 'an agent';
  const lines = [
    `[Follow-up list: started by the hub, not typed by the owner] Your follow-up list has ${n} item(s) and ${who} is free; hand out the next one.`,
    'Open items:',
    ...(Array.isArray(items) ? items : []).slice(0, 5).map((it, i) => `${i + 1}. ${it.text} (${it.id})`),
    `Give the next item to ${who} or to the agent that fits it best with hand_off, then close it with followups (action close). If nothing on the list should go now, say so in one line and hand nothing off.`,
  ];
  return lines.join('\n');
}

function createFollowUps({ file, now = () => Date.now() } = {}) {
  if (!file) throw new Error('createFollowUps: file is required');
  let data = null;
  let loadError = null;

  function blank() { return { version: 1, lists: {}, pending: [] }; }

  function sanitizePending(raw) {
    const out = [];
    if (!Array.isArray(raw)) return out;
    for (const p of raw) {
      if (!isObj(p) || typeof p.lead !== 'string' || !p.lead || typeof p.handOffId !== 'string' || !p.handOffId) continue;
      const at = Number(p.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      if (out.some((q) => q.lead === p.lead && q.handOffId === p.handOffId)) continue;
      out.push({ lead: p.lead, handOffId: p.handOffId, at });
    }
    return out.slice(-MAX_PENDING);
  }

  function sanitizeList(raw) {
    const out = { items: [], nudged: [], days: {} };
    if (!isObj(raw)) return out;
    for (const it of Array.isArray(raw.items) ? raw.items : []) {
      if (!isObj(it) || typeof it.id !== 'string' || typeof it.text !== 'string') continue;
      const item = { id: it.id, text: cut(it.text, MAX_TEXT), createdAt: Number(it.createdAt) || 0 };
      if (typeof it.agent === 'string' && it.agent) item.agent = cut(it.agent, MAX_AGENT);
      if (it.closedAt !== undefined && it.closedAt !== null) item.closedAt = Number(it.closedAt) || 0;
      if (typeof it.note === 'string' && it.note) item.note = cut(it.note, MAX_NOTE);
      out.items.push(item);
    }
    if (Array.isArray(raw.nudged)) out.nudged = raw.nudged.filter((x) => typeof x === 'string').slice(-NUDGED_KEEP);
    if (isObj(raw.days)) for (const [k, v] of Object.entries(raw.days)) if (DAY_RE.test(k) && Number.isFinite(Number(v)) && Number(v) > 0) out.days[k] = Math.floor(Number(v));
    return out;
  }

  function load() {
    if (data) return data;
    data = blank();
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code !== 'ENOENT') loadError = e.message;
      return data;
    }
    try {
      const raw = JSON.parse(text);
      if (!isObj(raw) || !isObj(raw.lists)) throw new Error('the file is not a follow-up list file');
      for (const [lead, l] of Object.entries(raw.lists)) data.lists[lead] = sanitizeList(l);
      data.pending = sanitizePending(raw.pending);
    } catch (e) { loadError = e.message; data = blank(); }
    return data;
  }

  /** Writes the file (atomic, mode 0600). false when it could not, or when the file was unreadable at load (never overwritten). */
  function save() {
    const d = load();
    if (loadError) return false;
    const cutoff = now() - PRUNE_MS;
    for (const l of Object.values(d.lists)) {
      l.items = l.items.filter((it) => !(it.closedAt && it.closedAt < cutoff));
      l.nudged = l.nudged.slice(-NUDGED_KEEP);
      const keep = Object.keys(l.days).sort().slice(-DAYS_KEEP);
      for (const k of Object.keys(l.days)) if (!keep.includes(k)) delete l.days[k];
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      return true;
    } catch { return false; }
  }

  function listOf(lead, create) {
    const d = load();
    if (!d.lists[lead] && create) d.lists[lead] = { items: [], nudged: [], days: {} };
    return d.lists[lead] || null;
  }
  function isOpenItem(it) { return !it.closedAt; }

  /** The lead's open items, oldest first. */
  function open(lead) {
    const l = listOf(lead, false);
    return l ? l.items.filter(isOpenItem).map((it) => ({ ...it })) : [];
  }

  function add(lead, { text, agent } = {}) {
    if (!lead) throw new Error('A follow-up list belongs to an agent.');
    const t = String(text == null ? '' : text).trim();
    if (!t) throw new Error('Say what the follow-up is.');
    if (t.length > MAX_TEXT) throw new Error(`That item is too long (at most ${MAX_TEXT} characters); shorten it.`);
    if (loadError) throw new Error("The follow-up list can't be read, so nothing was added until it is fixed.");
    const l = listOf(lead, true);
    if (l.items.filter(isOpenItem).length >= MAX_OPEN) throw new Error(`The list already has ${MAX_OPEN} open items; close some before adding more.`);
    const item = { id: newId(), text: t, createdAt: now() };
    const a = String(agent == null ? '' : agent).trim();
    if (a) item.agent = cut(a, MAX_AGENT);
    l.items.push(item);
    if (!save()) { l.items.pop(); throw new Error("Couldn't save the follow-up list, so the item was not added."); }
    return { ...item };
  }

  function close(lead, id, note) {
    if (loadError) throw new Error("The follow-up list can't be read, so nothing was closed until it is fixed.");
    const l = listOf(lead, false);
    const key = String(id == null ? '' : id).trim();
    const it = l && l.items.find((x) => x.id === key);
    if (!it) throw new Error(`There is no item "${key}" on your list.`);
    if (it.closedAt) throw new Error(`Item ${key} is already closed.`);
    const before = { closedAt: it.closedAt, note: it.note };
    it.closedAt = now();
    const n = String(note == null ? '' : note).trim();
    if (n) it.note = cut(n, MAX_NOTE);
    if (!save()) { if (before.closedAt === undefined) delete it.closedAt; if (before.note === undefined) delete it.note; throw new Error("Couldn't save the follow-up list, so the item was not closed."); }
    return { ...it };
  }

  /** Whether this hand-off already caused a reminder for the lead. */
  function wasNudged(lead, handOffId) {
    const l = listOf(lead, false);
    return !!l && l.nudged.includes(String(handOffId));
  }
  /** Records the hand-off as reminded, saved before anything else. false when it could not be saved (then no reminder goes). */
  function markNudged(lead, handOffId) {
    if (loadError) return false;
    const l = listOf(lead, true);
    if (l.nudged.includes(String(handOffId))) return true;
    l.nudged.push(String(handOffId));
    if (l.nudged.length > NUDGED_KEEP) l.nudged = l.nudged.slice(-NUDGED_KEEP);
    return save();
  }
  /** Reminders counted for the lead on that local day ('YYYY-MM-DD'). */
  function countOn(lead, day) {
    const l = listOf(lead, false);
    return l && l.days[day] ? l.days[day] : 0;
  }
  /** One more reminder today (counted only after the turn was admitted). */
  function countDay(lead, day) {
    if (loadError || !DAY_RE.test(String(day))) return false;
    const l = listOf(lead, true);
    l.days[day] = (l.days[day] || 0) + 1;
    return save();
  }

  /** A reminder owed for a hand-off whose report turn was admitted (kept until the reminder is decided, so a restart cannot lose it).
   *  Deduped on lead + hand-off; skipped when that hand-off already caused a reminder; the newest 50 are kept. Returns the save result. */
  function addPending(lead, handOffId) {
    if (loadError) return false;
    const l = String(lead == null ? '' : lead); const h = String(handOffId == null ? '' : handOffId);
    if (!l || !h || wasNudged(l, h)) return false;
    const d = load();
    if (d.pending.some((p) => p.lead === l && p.handOffId === h)) return true;
    d.pending.push({ lead: l, handOffId: h, at: now() });
    if (d.pending.length > MAX_PENDING) d.pending = d.pending.slice(-MAX_PENDING);
    return save();
  }
  /** Drops the entry; saves only when something was removed. */
  function removePending(lead, handOffId) {
    if (loadError) return false;
    const d = load();
    const n = d.pending.length;
    d.pending = d.pending.filter((p) => !(p.lead === lead && p.handOffId === String(handOffId)));
    return d.pending.length === n ? false : save();
  }
  /** The reminder's turn was admitted: counts the day AND drops the owed entry in ONE save, so a restart sees both or neither
   *  (a restart before it leaves the entry, and the reminder is given again; see resumeFollowUpNudges). Returns the save result. */
  function given(lead, handOffId, day) {
    if (loadError || !DAY_RE.test(String(day))) return false;
    const l = listOf(lead, true);
    l.days[day] = (l.days[day] || 0) + 1;
    const d = load();
    d.pending = d.pending.filter((p) => !(p.lead === lead && p.handOffId === String(handOffId)));
    return save();
  }
  /** Writes what is in memory again (after a failed save, e.g. a full disk): true when it is on disk. */
  function flush() { return save(); }
  function pendingList() { return load().pending.map((p) => ({ ...p })); }

  /** One followups tool call for `lead`. Always plain text: the result or the refusal. */
  function runTool(lead, args) {
    const a = args || {};
    const action = String(a.action == null ? '' : a.action).trim().toLowerCase();
    try {
      if (action === 'add') {
        const it = add(lead, { text: a.text, agent: a.agent });
        const n = open(lead).length;
        return `Added ${it.id}${it.agent ? ` (suits ${it.agent})` : ''}. ${n} open item${n === 1 ? '' : 's'} on your list.`;
      }
      if (action === 'list') {
        const l = listOf(lead, false);
        const all = l ? l.items : [];
        const showDone = String(a.include_done || '').toLowerCase() === 'true';
        const rows = all.filter((it) => showDone || isOpenItem(it));
        if (!rows.length) return showDone ? 'The follow-up list is empty.' : 'No open follow-ups.';
        return rows.map((it, i) => `${i + 1}. ${it.text} (${it.id})${it.agent ? ` suits ${it.agent}` : ''}${it.closedAt ? ` [closed${it.note ? `: ${it.note}` : ''}]` : ''}`).join('\n');
      }
      if (action === 'close') {
        const it = close(lead, a.id, a.note);
        const n = open(lead).length;
        return `Closed ${it.id}. ${n} open item${n === 1 ? '' : 's'} left.`;
      }
      return 'Say what to do: action add, list or close.';
    } catch (e) { return e.message; }
  }

  return {
    add, close, open, runTool, wasNudged, markNudged, countOn, countDay, given, flush, addPending, removePending, pendingList,
    get loadError() { load(); return loadError; },
    _reload() { data = null; loadError = null; },
  };
}

/** JSON schema for the gateway tool list. */
function jsonSchema(spec) {
  const properties = {}; const required = [];
  for (const [k, p] of Object.entries(spec.params)) { properties[k] = { type: p.type, description: p.description }; if (!p.optional) required.push(k); }
  return { type: 'object', properties, required };
}
/** zod shape for the SDK's MCP tools. */
function zodShape(spec, z) {
  const shape = {};
  for (const [k, p] of Object.entries(spec.params)) { let t = z.string().describe(p.description); if (p.optional) t = t.optional(); shape[k] = t; }
  return shape;
}

let singleton = null;
/** The hub's own list: data/followups.json next to the other state files. */
function getFollowUps(dataDir) {
  if (!singleton) singleton = createFollowUps({ file: path.join(dataDir, 'followups.json') });
  return singleton;
}

module.exports = {
  TOOL_SPECS, createFollowUps, getFollowUps, jsonSchema, zodShape, dailyCap, cleanDailyCap, nudgePrompt,
  MAX_TEXT, MAX_OPEN, PRUNE_MS, DEFAULT_CAP,
};
