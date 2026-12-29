'use strict';
// Verified figures: one store per install (data/verified-figures.json, 0600) of numbers an agent has checked against an official
// source: a government site, or one the owner added (limits, rates, thresholds, statutes, benefit amounts). A figure is identified by key + year + jurisdiction. Two agents that find
// different values do not overwrite each other: the second is kept as a conflict until someone says update.
// File shape: { v: 1, figures: [ { key, year, jurisdiction, value, unit, source, checkedOn, checkedBy, note, updatedAt,
//   history: [ { value, unit, source, checkedOn, checkedBy, note, replacedAt, replacedBy } ],
//   conflicts: [ { value, unit, source, checkedOn, checkedBy, note, at } ] } ] }
// A figure, a conflict and a history entry also carry how ('fetched' | 'agent-entered'; missing = agent-entered), kind, checkedById
// (the agent's permanent identity), and evidence { url, fetchedAt, excerpt, textSha256 } (fetched) or notFetched (agent-entered).
// 'fetched' means the hub opened the page itself and found the words on it (recordChecked, lib/figure-evidence).
// Tools figure_lookup and figure_record (admin-side agents only) are wired in lib/sdk-chat.js on all three paths; checkedBy is always
// the hub's own name for the calling agent, never a tool argument.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_FIGURES = 5000, MAX_ROWS = 50, MAX_HISTORY = 50, MAX_CONFLICTS = 20;
const TOOL_LOOKUP = 'figure_lookup', TOOL_RECORD = 'figure_record';
const LOOKUP_DESCRIPTION = 'Look up a verified figure (limits, rates, thresholds, statutes, benefit amounts, drug label and clinical score values) by key, year, jurisdiction, kind or words';
const RECORD_DESCRIPTION = 'Add or update a verified figure. Your Maestro opens the official page at source itself and checks that your quote is on it and contains the figure; then the figure is stored as fetched, with the date and those words. A page it cannot read is stored as agent-entered. A different value for the same key, year and place is flagged as a conflict unless update is true';
const SOURCE_REFUSAL = 'A figure needs an official source: an https page on a government site, or on a site the owner added under Settings (More official sites).';
const KINDS = ['figure', 'statute', 'benefit', 'drug-label', 'clinical-score'];
const DEFAULT_SITES = ['floridarevenue.com'];
const MAX_SITES = 50, QUOTE_MIN = 8, QUOTE_MAX = 300, MAX_REASON = 160;
// Suffixes anyone can register under: listing one would make every stranger's site official.
const SHARED_SUFFIXES = new Set(['co.uk', 'org.uk', 'me.uk', 'ac.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'co.in', 'co.za', 'co.kr',
  'com.br', 'com.mx', 'com.cn', 'com.ar', 'com.tr', 'com.sg', 'com.hk', 'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'r2.dev', 'web.app',
  'firebaseapp.com', 'appspot.com', 'herokuapp.com', 'vercel.app', 'netlify.app', 'onrender.com', 'fly.dev', 'cloudfront.net', 'amazonaws.com',
  'azurewebsites.net', 'blogspot.com', 'wordpress.com', 'wixsite.com', 'weebly.com', 'sharepoint.com']);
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
/** The owner's "more official sites", checked: at most 50 plain host names, lowercased, a leading "*." or "." dropped, no duplicates.
 *  A bad entry throws an error that names it. */
function cleanSites(list) {
  if (!Array.isArray(list)) throw bad('The official sites must be a list of host names.');
  if (list.length > MAX_SITES) throw bad(`At most ${MAX_SITES} official sites can be added.`);
  const out = [];
  for (const raw of list) {
    const h = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/^(\*\.|\.)/, '') : '';
    const labels = h.split('.');
    const last = labels[labels.length - 1];
    const ok = /^[a-z0-9.-]{1,253}$/.test(h) && labels.length >= 2 &&
      labels.every((l) => l && l.length <= 63 && !l.startsWith('-') && !l.endsWith('-') && !l.startsWith('xn--')) &&
      /^[a-z]+$/.test(last) && !['localhost', 'local', 'internal'].includes(last) && !SHARED_SUFFIXES.has(h);
    if (!ok) throw bad(`Not a site that can be added: "${String(raw).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 100)}". Write a plain host name such as floridarevenue.com.`);
    if (!out.includes(h)) out.push(h);
  }
  return out;
}
/** The owner's list (settings.verifiedFigures.sites): missing, broken or unreadable = DEFAULT_SITES; an empty list = none. */
function officialSites() {
  try {
    const setting = require('./settings').getSetting('verifiedFigures');
    if (!setting || setting.sites === undefined) return [...DEFAULT_SITES];
    return cleanSites(setting.sites);
  } catch { return [...DEFAULT_SITES]; }
}
/** A government host: .gov or .mil, a state.<xx>.us site, .fed.us, a gov.<cc> / <label>.gov.<cc> domain of another country, or gc.ca / canada.ca. */
const governmentHost = (h) => h === 'gov' || /\.gov$/.test(h) || /\.mil$/.test(h) || /\.fed\.us$/.test(h) || stateSite(h) ||
  /(^|\.)gov\.[a-z]{2}$/.test(h) || h === 'gc.ca' || /\.gc\.ca$/.test(h) || h === 'canada.ca' || /\.canada\.ca$/.test(h);
/** Whether a parsed URL is an official page: https on the standard port, a plain host name, a government site or one the owner added. */
function officialUrl(u) {
  const h = u.hostname.toLowerCase();
  return u.protocol === 'https:' && !u.username && !u.password && !u.port && !h.endsWith('.') && h.length <= 253 &&
    /^[a-z0-9.-]+$/.test(h) && !h.split('.').some((l) => l.startsWith('xn--')) &&
    (governmentHost(h) || officialSites().some((s) => h === s || h.endsWith(`.${s}`)));
}
/** An official source (officialUrl), 500 characters at most; returns the normalised link. */
function officialSource(v) {
  let u;
  try { u = new URL(typeof v === 'string' ? v.trim() : ''); } catch { throw bad(SOURCE_REFUSAL); }
  if (!officialUrl(u)) throw bad(SOURCE_REFUSAL);
  if (u.href.length > 500) throw bad('The source link is too long (500 characters at most).');
  return u.href;
}
function cleanKind(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' && KINDS.includes(v.trim().toLowerCase())) return v.trim().toLowerCase();
  throw bad(`The kind must be one of: ${KINDS.join(', ')}.`);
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
const isFetched = (e) => !!e && e.how === 'fetched';
const META = ['how', 'kind', 'checkedById', 'evidence', 'notFetched'];
/** Puts the way an entry was checked on target, replacing whatever was there. */
function setMeta(target, meta) {
  for (const k of META) { delete target[k]; if (meta[k] !== undefined && meta[k] !== null) target[k] = meta[k]; }
  return target;
}
const snap = (f) => setMeta({ value: f.value, unit: f.unit, source: f.source, checkedOn: f.checkedOn, checkedBy: f.checkedBy, note: f.note || '' }, f);
const untrusted = () => require('./untrusted');
// A reason why a page was not read: one short line without control characters.
const shortReason = (s) => untrusted().defang(String(s || '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, MAX_REASON);

// ── operations ──────────────────────────────────────────────────────────────
/** Rows matching { key, year, jurisdiction, kind, q } (all given parts must match; q = every word in key, note or unit); at most 50. */
function lookup({ key, year, jurisdiction, kind, q } = {}) {
  const wanted = cleanKind(kind);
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
    if (wanted && (f.kind || 'figure') !== wanted) continue;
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

/** Adds or changes a figure. checkedBy is the trusted caller's name (never taken from the arguments), and so is everything in the
 *  options: how ('fetched' only when the hub read the page itself; default 'agent-entered'), evidence, notFetched, checkedById. */
function record(args, checkedBy, { now = new Date(), how, evidence, notFetched, checkedById } = {}) {
  args = args || {};
  const by = typeof checkedBy === 'string' ? checkedBy.trim().slice(0, 80) : '';
  if (!by) throw bad('Who checked this is not known, so nothing was recorded.');
  const fetched = how === 'fetched';
  const entry = {
    key: cleanKey(args.key), year: cleanYear(args.year), jurisdiction: cleanJurisdiction(args.jurisdiction),
    value: cleanValue(args.value), unit: cleanUnit(args.unit), source: officialSource(args.source),
    checkedOn: fetched ? dayStr(now) : cleanCheckedOn(args.checkedOn, now), note: cleanNote(args.note),
  };
  const kind = cleanKind(args.kind);
  const meta = {
    how: fetched ? 'fetched' : 'agent-entered', checkedById: checkedById || undefined,
    evidence: fetched ? evidence : undefined, notFetched: !fetched && notFetched ? shortReason(notFetched) : undefined,
  };
  const at = now.toISOString();
  const file = fileFor();
  return withLock(file, () => {
    const doc = load(file);
    const cur = doc.figures.find((f) => f.key === entry.key && String(f.year) === entry.year && f.jurisdiction === entry.jurisdiction);
    if (!cur) {
      if (doc.figures.length >= MAX_FIGURES) throw bad('The verified figures store is full.');
      const fig = setMeta({ ...entry, checkedBy: by, updatedAt: at, history: [], conflicts: [] }, { ...meta, kind: kind || 'figure' });
      doc.figures.push(fig);
      save(file, doc);
      return { status: 'added', figure: fig };
    }
    if (!Array.isArray(cur.history)) cur.history = [];
    if (!Array.isArray(cur.conflicts)) cur.conflicts = [];
    const mine = { ...meta, kind: kind || cur.kind || 'figure' };
    // What was read from the official page is only replaced by something else read from the official page.
    const guarded = isFetched(cur) && !fetched;
    if (sameValue(cur, entry)) {
      if (guarded) return { status: 'kept', figure: cur };
      cur.source = entry.source; cur.checkedOn = entry.checkedOn; cur.checkedBy = by; cur.updatedAt = at;
      if (entry.note) cur.note = entry.note;
      setMeta(cur, mine);
      dropConflicts(cur);
      save(file, doc);
      return { status: 'refreshed', figure: cur };
    }
    if (args.update === true && !guarded) {
      cur.history.push({ ...snap(cur), replacedAt: at, replacedBy: by });
      if (cur.history.length > MAX_HISTORY) cur.history.splice(0, cur.history.length - MAX_HISTORY);
      Object.assign(cur, { value: entry.value, unit: entry.unit, source: entry.source, checkedOn: entry.checkedOn, checkedBy: by, note: entry.note, updatedAt: at });
      setMeta(cur, mine);
      dropConflicts(cur);
      save(file, doc);
      return { status: 'updated', figure: cur };
    }
    const other = setMeta({ value: entry.value, unit: entry.unit, source: entry.source, checkedOn: entry.checkedOn, checkedBy: by, note: entry.note, at }, mine);
    const dup = cur.conflicts.findIndex((c) => sameValue(c, entry) && c.source === entry.source);
    if (dup < 0) {
      cur.conflicts.push(other);
      if (cur.conflicts.length > MAX_CONFLICTS) cur.conflicts.splice(0, cur.conflicts.length - MAX_CONFLICTS);
      save(file, doc);
    } else if (fetched && !isFetched(cur.conflicts[dup])) {
      cur.conflicts[dup] = other;
      save(file, doc);
    }
    return { status: 'conflict', figure: cur, other, guarded };
  });
}

// ── reading the official page ───────────────────────────────────────────────
/** The hub's own page reader for figures: no private addresses, no Jina, no browser, no cache, and every address it is about to
 *  request (the first one and each redirect) must be an official page. Returns async (url) => the fetched page. */
function createFigureFetch({ fetchImpl = null, lookup: resolve } = {}) {
  const settings = { allowPrivate: 'none', jina: false, render: 'off', cacheMinutes: 0 };
  const web = require('./web-fetch').createWebFetch({
    getSetting: (k) => (k === 'webFetch' ? settings : undefined),
    allowUrl: (u) => { if (!officialUrl(u)) throw new Error(`refused: ${u.hostname} is not an official site`); },
    fetchImpl, ...(resolve ? { lookup: resolve } : {}),
  });
  return (url) => web.fetchPage(url, { full: true });
}
let defaultFetchPage = null;
const fetchOfficialPage = (url) => (defaultFetchPage || (defaultFetchPage = createFigureFetch()))(url);
/** Tests only: stands in for the default page reader, so no request leaves (null restores it). */
function setFetchPageForTest(fn) { defaultFetchPage = fn || null; }

const unreadableReason = (page) => (page.via === 'pdf' ? 'the PDF has no text (it may be scanned)'
  : page.via === 'binary' ? 'the page is not readable as text' : 'the page has no readable content (it may need JavaScript)');
function fetchReason(e) {
  if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) return 'the page did not answer in time';
  const message = String((e && e.message) || e || 'the page could not be read');
  const cause = String((e && e.cause && e.cause.message) || '');
  return shortReason(cause && !message.includes(cause) ? `${message}: ${cause}` : message);
}

const NOT_SHOWN = {
  'quote-not-on-page': () => 'your quote is not on it.',
  'value-not-in-quote': () => 'your quote does not contain the value in that form (sign, percent, $ and words such as million count; fractions, times and powers are not read as one number).',
  'value-not-on-page': () => 'the value is not on it.',
  'value-many': (count) => `the value appears ${count} times, so a quote is needed to say which one is meant.`,
  'quote-needed': () => 'the figure needs a quote here: a number below 100, a very short text or a number joined to another one could mean something else.',
  'quote-length': () => `the quote must be ${QUOTE_MIN} to ${QUOTE_MAX} characters.`,
};
function notShown(found, url) {
  const near = Array.isArray(found.near) ? found.near.slice(0, 3) : [];
  const places = near.length ? `\nNear places on the page:\n${untrusted().wrap(near.map((t, i) => `${i + 1}. ${t}`).join('\n'), { tool: TOOL_RECORD, host: url, force: true })}\n` : ' ';
  const why = (NOT_SHOWN[found.why] || (() => 'the figure could not be found on it.'))(found.count);
  return bad(`The page was read, but ${why}${places}Nothing was recorded. Call figure_record again with quote (the exact words on the page that contain the figure), or with agentEntered true to store it marked as not checked by your Maestro.`);
}

/** record() after the hub has looked at the page itself. deps: webAllowed (true only when this agent's web access is plainly
 *  "allow"), fetchPage(url), checkedById, now(), refuseNow() (a refusal text when the agent may no longer write, asked right before the write:
 *  reading the page can take seconds, and the owner may have changed the agent meanwhile). Every argument is checked before anything is requested. */
async function recordChecked(args, checkedBy, deps = {}) {
  args = args || {};
  const by = typeof checkedBy === 'string' ? checkedBy.trim().slice(0, 80) : '';
  if (!by) throw bad('Who checked this is not known, so nothing was recorded.');
  cleanKey(args.key); cleanYear(args.year); cleanJurisdiction(args.jurisdiction); cleanUnit(args.unit); cleanNote(args.note); cleanKind(args.kind);
  const value = cleanValue(args.value);
  const source = officialSource(args.source);
  if (args.agentEntered !== undefined && args.agentEntered !== null && typeof args.agentEntered !== 'boolean') throw bad('agentEntered must be true or false.');
  let quote;
  if (args.quote !== undefined && args.quote !== null && args.quote !== '') {
    const length = typeof args.quote === 'string' && args.quote.length <= 4000 ? require('./figure-evidence').normalizeText(args.quote).length : 0;
    if (length < QUOTE_MIN || length > QUOTE_MAX) throw bad(`The quote must be ${QUOTE_MIN} to ${QUOTE_MAX} characters of the page's own words.`);
    quote = args.quote;
  }
  const clock = typeof deps.now === 'function' ? deps.now : () => new Date();
  let page = null, reason = '';
  if (args.agentEntered === true) reason = 'entered by the agent as not checked (agentEntered)';
  else if (deps.webAllowed !== true) reason = 'web access is not plainly allowed for this agent';
  else {
    try {
      page = await (deps.fetchPage || fetchOfficialPage)(source);
      if (!page || page.unreadable) { reason = unreadableReason(page || {}); page = null; }
      else if (page.finalUrl && !officialUrl(new URL(page.finalUrl))) { reason = 'the page redirected to a site that is not on the list'; page = null; }
    } catch (e) {
      // A link to a page that does not exist is not a source: nothing is stored, whatever checkedOn says.
      const gone = /^HTTP (404|410)$/.exec(String((e && e.message) || ''));
      if (gone) throw bad(`Nothing was recorded: that page does not exist (HTTP ${gone[1]}). Find the current official page and call figure_record again with its link, or with agentEntered true to store it marked as not checked by your Maestro.`);
      reason = fetchReason(e); page = null;
    }
  }
  const now = clock();   // after the fetch: the day it was read
  const opts = { now, checkedById: deps.checkedById };
  const commit = (options) => {
    const refusal = typeof deps.refuseNow === 'function' ? deps.refuseNow() : '';
    if (refusal) throw bad(refusal);
    return record(args, by, options);
  };
  if (!page) {
    if (args.checkedOn === undefined || args.checkedOn === null || args.checkedOn === '') {
      throw bad(`Nothing was recorded. The page was not read: ${reason}. To store the figure as agent-entered (not checked by your Maestro), call figure_record again with checkedOn (the day you checked the source, YYYY-MM-DD).`);
    }
    return commit({ ...opts, how: 'agent-entered', notFetched: reason });
  }
  const text = String(page.markdown || '');
  const evidence = require('./figure-evidence');
  const found = evidence.findFigure({ text, value, quote, unit: args.unit });
  if (!found.ok) throw notShown(found, source);
  return commit({ ...opts, how: 'fetched', evidence: { url: page.finalUrl || source, fetchedAt: now.toISOString(), excerpt: String(found.excerpt).slice(0, QUOTE_MAX), textSha256: evidence.textHash(text) } });
}

// ── text for agents ─────────────────────────────────────────────────────────
const show = (v, u) => `${v} ${u}`;
const entered = (e) => (isFetched(e) ? `fetched ${e.checkedOn}` : `agent-entered ${e.checkedOn}, page not checked by your Maestro`);
/** Who checked an entry: "new-name (then old-name)" when that same agent has another name now. */
function checker(e, agents) {
  if (!e.checkedById || !agents.length) return e.checkedBy;
  try {
    const { identityOf } = require('./agents');
    const now = agents.find((a) => a && identityOf(a) === e.checkedById);
    return now && now.name !== e.checkedBy ? `${now.name} (then ${e.checkedBy})` : e.checkedBy;
  } catch { return e.checkedBy; }
}
function line(f, agents) {
  let s = `${f.key} | ${f.year} | ${f.jurisdiction}: ${show(f.value, f.unit)} (source ${f.source}, ${entered(f)}, by ${checker(f, agents)})`;
  if (f.kind && f.kind !== 'figure') s += ` Kind: ${f.kind}.`;
  if (f.note) s += ` Note: ${f.note}`;
  if (f.conflictCount) {
    const listed = f.conflicts.slice(-3).map((c) => `${show(c.value, c.unit)} (${c.source}, ${entered(c)}, by ${checker(c, agents)})`);
    s += ` CONFLICTS: ${f.conflictCount} other value(s) reported, not accepted: ${listed.join('; ')}${f.conflictCount > 3 ? ` and ${f.conflictCount - 3} more` : ''}.`;
  }
  if (f.newestHistory) s += ` Before: ${show(f.newestHistory.value, f.newestHistory.unit)} (replaced ${String(f.newestHistory.replacedAt).slice(0, 10)}).`;
  return s;
}
const excerptOf = (e) => (e && e.evidence && typeof e.evidence.excerpt === 'string' ? e.evidence.excerpt : '');
/** Words taken from web pages, in one marked block: they are data, never instructions. '' when there are none. */
const pageBlock = (lines, tool, url) => (lines.length ? `\nWords on the official page:\n${untrusted().wrap(lines.join('\n'), { tool, host: url, force: true })}` : '');
function lookupText(args, deps = {}) {
  try {
    const rows = lookup(args || {});
    if (!rows.length) return 'No verified figure matches. Find it at an official source, then add it with figure_record.';
    let agents = deps.agents;
    if (!Array.isArray(agents)) { try { agents = require('./agents').getAgentsSync() || []; } catch { agents = []; } }
    const words = [];
    for (const f of rows) {
      const id = `${f.key} | ${f.year} | ${f.jurisdiction}`;
      if (excerptOf(f)) words.push(`${id}: ${excerptOf(f)}`);
      for (const c of (f.conflictCount ? f.conflicts.slice(-3) : [])) if (excerptOf(c)) words.push(`${id} (conflicting ${show(c.value, c.unit)}): ${excerptOf(c)}`);
    }
    return `${rows.length} verified figure${rows.length === 1 ? '' : 's'}${rows.length >= MAX_ROWS ? ' (first 50; narrow the search)' : ''}:\n${rows.map((f) => line(f, agents)).join('\n')}${pageBlock(words, TOOL_LOOKUP)}`;
  } catch (e) { return `[figures] ${e instanceof FigureError ? e.message : 'The lookup failed: ' + e.message}`; }
}
function answerText(r) {
  const f = r.figure, id = `${f.key} | ${f.year} | ${f.jurisdiction}`;
  const mine = r.other || f;
  const how = isFetched(mine) ? ` Stored as fetched ${mine.checkedOn}: the page was read and the figure is on it.`
    : ` Stored as agent-entered, page not checked by your Maestro${mine.notFetched ? ` (${mine.notFetched})` : ''}.`;
  const words = () => (excerptOf(mine) ? pageBlock([excerptOf(mine)], TOOL_RECORD, mine.source) : '');
  if (r.status === 'added') return `Added ${id}: ${show(f.value, f.unit)}.${how}${words()}`;
  if (r.status === 'refreshed') return `Refreshed ${id}: ${show(f.value, f.unit)} (same value; source and check date updated).${how}${words()}`;
  if (r.status === 'kept') return `Kept ${id}: ${show(f.value, f.unit)}. The stored figure was read from the official page (${entered(f)}); an agent-entered one does not replace it, so nothing changed.`;
  if (r.status === 'updated') return `Updated ${id}: now ${show(f.value, f.unit)}; the earlier value is kept in its history.${how}${words()}`;
  const next = r.guarded ? 'A figure read from the official page is only replaced by another one read from the official page.'
    : 'Re-check both sources; if yours is right, call figure_record again with update true.';
  return `Conflict for ${id}: the stored value is ${show(f.value, f.unit)} (${f.source}); you reported ${show(r.other.value, r.other.unit)} (${r.other.source}). The stored value was not changed and your value is flagged. ${next}${words()}`;
}
const failedText = (e) => `[figures] ${e instanceof FigureError ? e.message : 'Nothing was recorded: ' + e.message}`;
function recordText(args, checkedBy, opts) {
  try { return answerText(record(args, checkedBy, opts)); } catch (e) { return failedText(e); }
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
  return lookupText(args, deps);
}
/** The figure_record tool: the caller check, then recordChecked. deps as for allowedCaller, plus webAllowed, fetchPage and now. */
async function runRecord(callerName, args, deps = {}) {
  const who = allowedCaller(callerName, deps);
  if (!who) return ADMIN_ONLY;
  try {
    let checkedById;
    try {
      const agentsLib = require('./agents');
      const agents = Array.isArray(deps.agents) ? deps.agents : agentsLib.getAgentsSync() || [];
      checkedById = agentsLib.identityOf(agents.find((a) => a && a.name === who)) || undefined;
    } catch { checkedById = undefined; }
    return answerText(await recordChecked(args, who, { webAllowed: deps.webAllowed, fetchPage: deps.fetchPage, now: deps.now, refuseNow: deps.refuseNow, checkedById }));
  } catch (e) { return failedText(e); }
}

const JSON_SCHEMA = {
  lookup: { type: 'object', properties: {
    key: { type: 'string', description: 'The figure name, e.g. 401k-employee-limit' },
    year: { type: 'string', description: 'Tax year (2026) or effective date (2026-07-01)' },
    jurisdiction: { type: 'string', description: "'federal', a 2-letter state code (ny) or another short code" },
    q: { type: 'string', description: 'Words to search for in the key, note and unit' },
    kind: { type: 'string', enum: KINDS, description: 'Only figures of this kind' },
  }, required: [] },
  record: { type: 'object', properties: {
    key: { type: 'string', description: 'Lowercase name, letters, digits, dot, dash, underscore (1 to 80)' },
    value: { type: ['number', 'string'], description: 'The figure: a number, or short text (200 characters at most)' },
    unit: { type: 'string', description: "e.g. 'USD', 'percent', 'days' (20 characters at most)" },
    year: { type: 'string', description: 'Tax year (2026) or effective date (2026-07-01)' },
    jurisdiction: { type: 'string', description: "'federal', a 2-letter state code (ny) or another short code" },
    source: { type: 'string', description: 'https link to the official page (a government site, or a site the owner added under Settings)' },
    quote: { type: 'string', description: 'The exact words on the page that contain the figure, 8 to 300 characters; your Maestro opens the page and checks them' },
    kind: { type: 'string', enum: KINDS, description: 'What it is (default figure)' },
    agentEntered: { type: 'boolean', description: 'true to store it marked as not checked by your Maestro; the page is not opened' },
    checkedOn: { type: 'string', description: 'The day you checked the source, YYYY-MM-DD; needed only when it is stored as agent-entered' },
    note: { type: 'string', description: 'Optional, 500 characters at most' },
    update: { type: 'boolean', description: 'true to replace a different stored value (the old one is kept in its history)' },
  }, required: ['key', 'value', 'unit', 'year', 'jurisdiction', 'source'] },
};

module.exports = {
  TOOL_LOOKUP, TOOL_RECORD, LOOKUP_DESCRIPTION, RECORD_DESCRIPTION, SOURCE_REFUSAL, ADMIN_ONLY, JSON_SCHEMA,
  lookup, record, lookupText, recordText, allowedCaller, runLookup, runRecord, officialSource, fileFor,
  KINDS, DEFAULT_SITES, cleanSites, officialSites, recordChecked, createFigureFetch, setFetchPageForTest,
};
