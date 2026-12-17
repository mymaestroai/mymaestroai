'use strict';
// Verified figures: one store per install (data/verified-figures.json, 0600) of numbers an agent has checked against an official
// government source (tax limits, rates, thresholds). A figure is identified by key + year + jurisdiction. Two agents that find
// different values do not overwrite each other: the second is kept as a conflict until someone says update.
// File shape: { v: 1, figures: [ { key, year, jurisdiction, value, unit, source, checkedOn, checkedBy, note, updatedAt,
//   history: [ { value, unit, source, checkedOn, checkedBy, note, replacedAt, replacedBy } ],
//   conflicts: [ { value, unit, source, checkedOn, checkedBy, note, at } ] } ] }
// Tools figure_lookup and figure_record (admin-side agents only) are wired in lib/sdk-chat.js on all three paths; checkedBy is always
// the hub's own name for the calling agent, never a tool argument.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_FIGURES = 5000, MAX_ROWS = 50, MAX_HISTORY = 50, MAX_CONFLICTS = 20;
const TOOL_LOOKUP = 'figure_lookup', TOOL_RECORD = 'figure_record';
const LOOKUP_DESCRIPTION = 'Look up a verified figure (tax limits, rates, thresholds) by key, year, jurisdiction or words';
const RECORD_DESCRIPTION = 'Add or update a verified figure with its official source link and the date you checked it; a different value for the same key, year and place is flagged as a conflict unless update is true';
const SOURCE_REFUSAL = 'A figure needs an official government source (https, .gov or a state site).';
const ADMIN_ONLY = '[figures] Only admin-side agents may use the verified figures.';

function fileFor() {
  return process.env.VERIFIED_FIGURES_FILE || path.join(__dirname, '..', 'data', 'verified-figures.json');
}

class FigureError extends Error {}
const bad = (m) => new FigureError(m);

// ── file: lock, read, atomic write ──────────────────────────────────────────
// A lock is only useful across processes (all writes run synchronously in one hub process). It is tried once and
// never waited on: a live other pid is refused, a dead one's stale lock file is moved aside and the claim retried once.
// The lock path is never unlinked by a waiting writer: unlinking a path that a third writer has already re-created
// would delete their live lock and let two programs write at once.
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Runs fn with the store's lock held (a lock file holding this process's pid, so two programs cannot both write). */
function withLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const busy = () => bad('The figures table is busy; try again in a moment.');
  const claim = () => {
    try { const fd = fs.openSync(lock, 'wx', 0o600); try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); } return true; } catch (e) { if (e.code !== 'EEXIST') throw e; return false; }
  };
  if (!claim()) {
    let stale = false, enoent = false;
    let judged = null;   // the ino and content of the lock as we judged it stale
    try {
      // One open for the inode and the content, so both describe the same file: separate reads of the path could mix an old
      // lock's inode (reused by the file system) with a newer lock's content and make a live lock look like the stale one.
      const fd = fs.openSync(lock, 'r');
      let st, content;
      try { st = fs.fstatSync(fd); content = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
      const pid = parseInt(content, 10);
      // No pid yet: another writer may have just created it; only a lock left without a pid for 10 s counts as stale.
      if (!Number.isInteger(pid) || pid <= 0) stale = Date.now() - st.mtimeMs > 10000;
      else stale = !pidAlive(pid);
      if (stale) judged = { ino: st.ino, content };
    } catch (e) {
      if (e && e.code === 'ENOENT') enoent = true;   // gone between the failed claim and this read: try claiming once more
    }
    if (enoent) {
      // The lock disappeared (its holder finished). We must never unlink the path here: a fresh lock may already sit at it.
      if (!claim()) throw busy();
    } else if (stale) {
      // Take the stale lock over atomically: move it to a side name, then prove the file we moved is still the one
      // we judged stale (same inode, same content) before removing it.
      const renamed = `${lock}.stale-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
      let moved = true;
      try { fs.renameSync(lock, renamed); }
      catch (e) { if (e.code !== 'ENOENT') throw e; moved = false; }   // someone else already moved it away
      let same = false;
      if (moved) {
        try {
          const st2 = fs.statSync(renamed);
          same = st2.ino === judged.ino && fs.readFileSync(renamed, 'utf8') === judged.content;
        } catch (e) { if (e.code !== 'ENOENT') throw e; }   // the side file is already gone: nothing of ours is left
      }
      // Nothing moved: claim once. Once claimed, nothing may throw before the try/finally below releases the lock.
      if (!moved) {
        if (!claim()) throw busy();
      } else if (same) {
        try { fs.unlinkSync(renamed); } catch { /* already gone */ }
        if (!claim()) throw busy();
      } else {
        // The lock we moved was not what we judged: a fresh lock replaced the stale one before the move. Never delete a
        // live lock; put it back at the path only if the path is free (linkSync fails atomically with EEXIST if taken).
        try {
          fs.linkSync(renamed, lock);
          try { fs.unlinkSync(renamed); } catch { /* best effort */ }
        } catch (e) { if (e.code !== 'EEXIST') throw e; }   // the path is re-taken by another writer: leave both files
        throw busy();
      }
    } else {
      throw busy();   // a live other pid (or an unreadable lock) holds the table
    }
  }
  try {
    return fn();
  } finally {
    // Only remove the lock if it still holds this process's pid (never another writer's).
    try { if (fs.readFileSync(lock, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lock); } catch { /* ignore */ }
  }
}

function load(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { v: 1, figures: [] }; throw e; }
  let doc;
  try { doc = JSON.parse(raw); } catch { throw bad('The verified figures file cannot be read, so nothing was changed.'); }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.figures)) throw bad('The verified figures file cannot be read, so nothing was changed.');
  return { v: 1, figures: doc.figures.filter((f) => f && typeof f === 'object') };
}

function save(file, doc) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    // Write the whole buffer: a single writeSync may return short, and only a complete file may be renamed into place.
    const buf = Buffer.from(JSON.stringify(doc, null, 2), 'utf8');
    let off = 0;
    while (off < buf.length) {
      const n = fs.writeSync(fd, buf, off, buf.length - off);
      if (n <= 0) throw new Error(`The verified figures file could not be written (write at byte ${off} made no progress).`);
      off += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(tmp); } catch { /* not left behind */ }   // the old table stays intact
    throw e;
  }
  try { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* best effort */ }
}

// ── checks ──────────────────────────────────────────────────────────────────
const dayStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const utcDayStr = (d) => d.toISOString().slice(0, 10);
function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function cleanKey(v) {
  const k = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!/^[a-z0-9._-]{1,80}$/.test(k)) throw bad('The key must be 1 to 80 characters: lowercase letters, digits, dot, dash, underscore.');
  return k;
}
function cleanYear(v) {
  const y = typeof v === 'number' ? String(v) : (typeof v === 'string' ? v.trim() : '');
  if (/^\d{4}$/.test(y)) return y;
  if (validDate(y)) return y;
  throw bad('The year must be a 4-digit tax year (2026) or an effective date (2026-07-01).');
}
function cleanJurisdiction(v) {
  const j = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!/^[a-z0-9-]{2,12}$/.test(j)) throw bad("The jurisdiction must be 'federal', a 2-letter state code, or a short code (2 to 12 letters, digits, dash).");
  return j;
}
function cleanValue(v) {
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw bad('The value must be a number or short text.'); return v; }
  if (typeof v === 'string' && v.trim() && v.trim().length <= 200) return v.trim();
  throw bad('The value must be a number or short text (200 characters at most).');
}
function cleanUnit(v) {
  if (typeof v === 'string' && v.trim() && v.trim().length <= 20) return v.trim();
  throw bad("The unit is needed (for example 'USD', 'percent', 'days'; 20 characters at most).");
}
function cleanNote(v) {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'string' || v.length > 500) throw bad('The note must be text of 500 characters at most.');
  return v.trim();
}
// Two-letter US state and territory codes (the .state.<xx>.us rule accepts nothing else).
const US_STATE_OR_TERRITORY = new Set(['al', 'ak', 'az', 'ar', 'ca', 'co', 'ct', 'de', 'dc', 'fl', 'ga', 'hi', 'id', 'il',
  'in', 'ia', 'ks', 'ky', 'la', 'me', 'md', 'ma', 'mi', 'mn', 'ms', 'mo', 'mt', 'ne', 'nv', 'nh', 'nj', 'nm', 'ny',
  'nc', 'nd', 'oh', 'ok', 'or', 'pa', 'ri', 'sc', 'sd', 'tn', 'tx', 'ut', 'vt', 'va', 'wa', 'wv', 'wi', 'wy',
  'as', 'gu', 'mp', 'pr', 'vi']);
/** A US state site: state.<xx>.us or *.state.<xx>.us, nothing else under .us (a bare ca.us is not a state site). */
const stateSite = (h) => { const m = h.match(/(?:^|\.)state\.([a-z]{2})\.us$/); return !!m && US_STATE_OR_TERRITORY.has(m[1]); };
/** An official government source: https, host .gov or .mil or a state.<xx>.us site, .fed.us, a gov.<cc> / <label>.gov.<cc> domain of another country, or gc.ca / canada.ca. */
function officialSource(v) {
  let u;
  try { u = new URL(typeof v === 'string' ? v.trim() : ''); } catch { throw bad(SOURCE_REFUSAL); }
  const h = u.hostname.toLowerCase();
  const ok = u.protocol === 'https:' && !u.username && !u.password && !h.endsWith('.') && h.length <= 253 &&
    /^[a-z0-9.-]+$/.test(h) && !h.split('.').some((l) => l.startsWith('xn--')) &&
    (h === 'gov' || /\.gov$/.test(h) || /\.mil$/.test(h) || /\.fed\.us$/.test(h) || stateSite(h) ||
      /(^|\.)gov\.[a-z]{2}$/.test(h) || h === 'gc.ca' || /\.gc\.ca$/.test(h) || h === 'canada.ca' || /\.canada\.ca$/.test(h));
  if (!ok) throw bad(SOURCE_REFUSAL);
  if (u.href.length > 500) throw bad('The source link is too long (500 characters at most).');
  return u.href;
}
function cleanCheckedOn(v, now) {
  if (!validDate(v)) throw bad('checkedOn must be a date, YYYY-MM-DD.');
  const maxOk = [dayStr(now), utcDayStr(now)].sort().pop();
  if (v > maxOk) throw bad('checkedOn cannot be in the future.');
  const oldest = new Date(now.getTime() - 400 * 86400000);
  if (v < utcDayStr(oldest) && v < dayStr(oldest)) throw bad('checkedOn is more than 400 days old; check the source again and use today\'s date.');
  return v;
}

const sameValue = (a, b) => String(a.value) === String(b.value) && a.unit === b.unit;
// A value (and unit) that becomes the current value is no longer a conflict; the other reported values stay.
const dropConflicts = (fig) => { fig.conflicts = fig.conflicts.filter((c) => !sameValue(c, fig)); };
const snap = (f) => ({ value: f.value, unit: f.unit, source: f.source, checkedOn: f.checkedOn, checkedBy: f.checkedBy, note: f.note || '' });

// ── operations ──────────────────────────────────────────────────────────────
/** Rows matching { key, year, jurisdiction, q } (all given parts must match; q = every word in key, note or unit); at most 50. */
function lookup({ key, year, jurisdiction, q } = {}) {
  const k = key ? cleanKey(key) : null;
  const y = year !== undefined && year !== null && year !== '' ? cleanYear(year) : null;
  const j = jurisdiction ? cleanJurisdiction(jurisdiction) : null;
  const words = typeof q === 'string' ? q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10) : [];
  const doc = load(fileFor());
  const rows = [];
  for (const f of doc.figures) {
    if (k && f.key !== k) continue;
    if (y && String(f.year) !== y) continue;
    if (j && f.jurisdiction !== j) continue;
    if (words.length) {
      const hay = `${f.key} ${f.note || ''} ${f.unit || ''}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
    }
    const history = Array.isArray(f.history) ? f.history : [];
    rows.push({ ...f, conflictCount: Array.isArray(f.conflicts) ? f.conflicts.length : 0, newestHistory: history.length ? history[history.length - 1] : null });
    if (rows.length >= MAX_ROWS) break;
  }
  return rows;
}

/** Adds or changes a figure. checkedBy is the trusted caller's name (never taken from the arguments). */
function record(args, checkedBy, { now = new Date() } = {}) {
  args = args || {};
  const by = typeof checkedBy === 'string' ? checkedBy.trim().slice(0, 80) : '';
  if (!by) throw bad('Who checked this is not known, so nothing was recorded.');
  const entry = {
    key: cleanKey(args.key), year: cleanYear(args.year), jurisdiction: cleanJurisdiction(args.jurisdiction),
    value: cleanValue(args.value), unit: cleanUnit(args.unit), source: officialSource(args.source),
    checkedOn: cleanCheckedOn(args.checkedOn, now), note: cleanNote(args.note),
  };
  const at = now.toISOString();
  const file = fileFor();
  return withLock(file, () => {
    const doc = load(file);
    const cur = doc.figures.find((f) => f.key === entry.key && String(f.year) === entry.year && f.jurisdiction === entry.jurisdiction);
    if (!cur) {
      if (doc.figures.length >= MAX_FIGURES) throw bad('The verified figures store is full.');
      const fig = { ...entry, checkedBy: by, updatedAt: at, history: [], conflicts: [] };
      doc.figures.push(fig);
      save(file, doc);
      return { status: 'added', figure: fig };
    }
    if (!Array.isArray(cur.history)) cur.history = [];
    if (!Array.isArray(cur.conflicts)) cur.conflicts = [];
    if (sameValue(cur, entry)) {
      cur.source = entry.source; cur.checkedOn = entry.checkedOn; cur.checkedBy = by; cur.updatedAt = at;
      if (entry.note) cur.note = entry.note;
      dropConflicts(cur);
      save(file, doc);
      return { status: 'refreshed', figure: cur };
    }
    if (args.update === true) {
      cur.history.push({ ...snap(cur), replacedAt: at, replacedBy: by });
      if (cur.history.length > MAX_HISTORY) cur.history.splice(0, cur.history.length - MAX_HISTORY);
      Object.assign(cur, { value: entry.value, unit: entry.unit, source: entry.source, checkedOn: entry.checkedOn, checkedBy: by, note: entry.note, updatedAt: at });
      dropConflicts(cur);
      save(file, doc);
      return { status: 'updated', figure: cur };
    }
    const dup = cur.conflicts.find((c) => sameValue(c, entry) && c.source === entry.source);
    if (!dup) {
      cur.conflicts.push({ value: entry.value, unit: entry.unit, source: entry.source, checkedOn: entry.checkedOn, checkedBy: by, note: entry.note, at });
      if (cur.conflicts.length > MAX_CONFLICTS) cur.conflicts.splice(0, cur.conflicts.length - MAX_CONFLICTS);
      save(file, doc);
    }
    return { status: 'conflict', figure: cur, other: { value: entry.value, unit: entry.unit, source: entry.source, checkedOn: entry.checkedOn } };
  });
}

// ── text for agents ─────────────────────────────────────────────────────────
const show = (v, u) => `${v} ${u}`;
function line(f) {
  let s = `${f.key} | ${f.year} | ${f.jurisdiction}: ${show(f.value, f.unit)} (source ${f.source}, checked ${f.checkedOn} by ${f.checkedBy})`;
  if (f.note) s += ` Note: ${f.note}`;
  if (f.conflictCount) s += ` CONFLICTS: ${f.conflictCount} other value(s) reported, not accepted.`;
  if (f.newestHistory) s += ` Before: ${show(f.newestHistory.value, f.newestHistory.unit)} (replaced ${String(f.newestHistory.replacedAt).slice(0, 10)}).`;
  return s;
}
function lookupText(args) {
  try {
    const rows = lookup(args || {});
    if (!rows.length) return 'No verified figure matches. Find it at an official government source, then add it with figure_record.';
    return `${rows.length} verified figure${rows.length === 1 ? '' : 's'}${rows.length >= MAX_ROWS ? ' (first 50; narrow the search)' : ''}:\n${rows.map(line).join('\n')}`;
  } catch (e) { return `[figures] ${e instanceof FigureError ? e.message : 'The lookup failed: ' + e.message}`; }
}
function recordText(args, checkedBy, opts) {
  try {
    const r = record(args, checkedBy, opts);
    const f = r.figure, id = `${f.key} | ${f.year} | ${f.jurisdiction}`;
    if (r.status === 'added') return `Added ${id}: ${show(f.value, f.unit)}.`;
    if (r.status === 'refreshed') return `Refreshed ${id}: ${show(f.value, f.unit)} (same value; source and check date updated).`;
    if (r.status === 'updated') return `Updated ${id}: now ${show(f.value, f.unit)}; the earlier value is kept in its history.`;
    return `Conflict for ${id}: the stored value is ${show(f.value, f.unit)} (${f.source}); you reported ${show(r.other.value, r.other.unit)} (${r.other.source}). The stored value was not changed and your value is flagged. Re-check both sources; if yours is right, call figure_record again with update true.`;
  } catch (e) { return `[figures] ${e instanceof FigureError ? e.message : 'Nothing was recorded: ' + e.message}`; }
}

// ── who may use the tools ───────────────────────────────────────────────────
/** The agent name to count as the caller, or '' when it may not use the tools: an admin-side agent (no owner, or an admin's) or a
 *  temporary worker of one. A member-owned agent, an unknown name or any lookup error is refused (fails closed). */
function allowedCaller(callerName, deps = {}) {
  try {
    let agents = deps.agents;
    if (!Array.isArray(agents)) agents = require('./agents').getAgentsSync() || [];
    const admins = deps.adminIds || new Set();
    let who = String(callerName || '');
    const parent = typeof deps.parentOf === 'function' ? deps.parentOf(who) : undefined;
    if (parent === null) return '';                // a hub-internal check agent has no parent
    if (parent) who = String(parent);
    const rec = agents.find((a) => a && a.name === who);
    if (!rec) return '';
    if (rec.owner && !admins.has(String(rec.owner))) return '';   // a member's agent
    return who;
  } catch { return ''; }
}
function runLookup(callerName, args, deps) {
  if (!allowedCaller(callerName, deps)) return ADMIN_ONLY;
  return lookupText(args);
}
function runRecord(callerName, args, deps, opts) {
  const who = allowedCaller(callerName, deps);
  if (!who) return ADMIN_ONLY;
  return recordText(args, who, opts);
}

const JSON_SCHEMA = {
  lookup: { type: 'object', properties: {
    key: { type: 'string', description: 'The figure name, e.g. 401k-employee-limit' },
    year: { type: 'string', description: 'Tax year (2026) or effective date (2026-07-01)' },
    jurisdiction: { type: 'string', description: "'federal', a 2-letter state code (ny) or another short code" },
    q: { type: 'string', description: 'Words to search for in the key, note and unit' },
  }, required: [] },
  record: { type: 'object', properties: {
    key: { type: 'string', description: 'Lowercase name, letters, digits, dot, dash, underscore (1 to 80)' },
    value: { type: ['number', 'string'], description: 'The figure: a number, or short text (200 characters at most)' },
    unit: { type: 'string', description: "e.g. 'USD', 'percent', 'days' (20 characters at most)" },
    year: { type: 'string', description: 'Tax year (2026) or effective date (2026-07-01)' },
    jurisdiction: { type: 'string', description: "'federal', a 2-letter state code (ny) or another short code" },
    source: { type: 'string', description: 'https link to the official government page (.gov, .mil, .us or a state site)' },
    checkedOn: { type: 'string', description: 'The day you checked the source, YYYY-MM-DD' },
    note: { type: 'string', description: 'Optional, 500 characters at most' },
    update: { type: 'boolean', description: 'true to replace a different stored value (the old one is kept in its history)' },
  }, required: ['key', 'value', 'unit', 'year', 'jurisdiction', 'source', 'checkedOn'] },
};

module.exports = {
  TOOL_LOOKUP, TOOL_RECORD, LOOKUP_DESCRIPTION, RECORD_DESCRIPTION, SOURCE_REFUSAL, ADMIN_ONLY, JSON_SCHEMA,
  lookup, record, lookupText, recordText, allowedCaller, runLookup, runRecord, officialSource, fileFor,
};
