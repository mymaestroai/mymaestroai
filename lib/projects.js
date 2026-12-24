'use strict';
// Projects (data/projects.json): what a person asked for, so the Tasks view can group the work behind it. Every new hand-off,
// job, scheduled task, research run and temporary worker records the project it serves (lib/sdk-chat projectForWork); this
// file only keeps the projects themselves.
//
// Project: { id: 'pj-' + 8 hex, title (60 at most), summary (200 at most) | null, person: { key, words (200 at most), at, ref } | null,
//            lead, createdAt, updatedAt (ms), state, decision, result, eta, design }
//   - design (lib/design-record): null | { none: true } | { folder (absolute), at, custom, seed, mark (digests of the four files),
//     changedAt | null, remindedAt | null }; an update holding only design does not move updatedAt;
//   - ref = { agent, turnId }: the chat message to jump to;
//   - state: null (rolled up from its parts) | 'waiting_you' | 'done' | 'failed' | 'stopped' | 'working';
//   - decision / result: { text (a decision 2000 at most, a result 200 at most), ref } | null; eta: ms | null.
// A project not updated for 30 days is dropped when the file is loaded, unless its design record has changed. Written atomically (a temp file, then rename), mode 0600.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const designRecord = require('./design-record');

const TITLE_MAX = 60;
const SUMMARY_MAX = 200;
const WORDS_MAX = 200;
const DECISION_MAX = 2000;   // a decision is the question the person must answer: kept whole (the Tasks view's QUESTION_CHARS)
const DROP_MS = 30 * 24 * 60 * 60 * 1000;
const STATES = [null, 'waiting_you', 'done', 'failed', 'stopped', 'working'];
const ID_RE = /^pj-[0-9a-f]{8}$/;
const UPDATABLE = ['state', 'decision', 'result', 'eta', 'title', 'summary', 'stoppedBy', 'design'];
const DESIGN_FOLDER_MAX = 1000;
const DIGEST_RE = /^[0-9a-f]{64}$/;

/** Runs of whitespace become one space, trimmed, cut to `max` characters. */
function clean(v, max) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/\s+/g, ' ').trim().slice(0, max);
}
/** A title for the person: a leading "Resume:" and hand-off ids (ho-xxxxxxxx) are dropped, then cleaned to 60 characters. */
function cleanTitle(v) {
  let s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3 && /^resume\s*:\s*/i.test(s); i++) s = s.replace(/^resume\s*:\s*/i, '');
  s = s.replace(/\(?\bho-[0-9a-f]{8}\b\)?/gi, ' ').replace(/\s+/g, ' ').replace(/^[\s:,;.-]+|[\s:,;-]+$/g, '').trim();
  return s.slice(0, TITLE_MAX).trim();
}
function cleanRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  const agent = typeof ref.agent === 'string' && ref.agent ? ref.agent.slice(0, 64) : null;
  const turnId = typeof ref.turnId === 'string' && ref.turnId ? ref.turnId.slice(0, 120) : null;
  return agent || turnId ? { agent, turnId } : null;
}
function cleanPerson(p) {
  if (!p || typeof p !== 'object' || typeof p.key !== 'string' || !p.key) return null;
  return { key: p.key.slice(0, 64), words: clean(p.words, WORDS_MAX), at: Number.isFinite(p.at) ? p.at : null, ref: cleanRef(p.ref) };
}
/** decision / result: { text, ref } (a plain string is taken as the text), null clears; undefined when not acceptable. A decision
 *  keeps up to DECISION_MAX characters (the Tasks view shows the question in full, never cut); a result up to SUMMARY_MAX. */
function cleanNote(v, max = SUMMARY_MAX) {
  if (v === null) return null;
  if (typeof v === 'string') { const text = clean(v, max); return text ? { text, ref: null } : null; }
  if (v && typeof v === 'object') {
    const text = clean(v.text, max);
    // at (ms, optional): when the lead set it (the project tool), so the Tasks view says since when a decision waits
    return text ? { text, ref: cleanRef(v.ref), ...(Number.isFinite(v.at) ? { at: v.at } : {}), ...(Number.isFinite(v.dismissedAt) ? { dismissedAt: v.dismissedAt } : {}) } : null;
  }
  return undefined;
}
/** Digests of the four design files: { file: sha256 hex | null }; undefined when not acceptable. */
function cleanDigests(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const f of designRecord.FILES) {
    const d = Object.prototype.hasOwnProperty.call(v, f) ? v[f] : null;
    if (d !== null && !(typeof d === 'string' && DIGEST_RE.test(d))) return undefined;
    out[f] = d;
  }
  for (const k of Object.keys(v)) if (!designRecord.FILES.includes(k)) return undefined;
  return out;
}
/** design: null | { none: true } | { folder, at, custom, seed, mark, changedAt, remindedAt }; undefined when not acceptable. */
function cleanDesign(v) {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  if (v.none === true) return { none: true };
  if (typeof v.folder !== 'string' || !v.folder || v.folder.length > DESIGN_FOLDER_MAX || v.folder.includes('\0') || !path.isAbsolute(v.folder)) return undefined;
  if (!Number.isFinite(v.at) || typeof v.custom !== 'boolean') return undefined;
  const seed = cleanDigests(v.seed), mark = cleanDigests(v.mark);
  if (!seed || !mark) return undefined;
  const ms = (x) => (x === null || x === undefined ? null : Number.isFinite(x) ? x : undefined);
  const changedAt = ms(v.changedAt), remindedAt = ms(v.remindedAt);
  if (changedAt === undefined || remindedAt === undefined) return undefined;
  return { folder: v.folder, at: v.at, custom: v.custom, seed, mark, changedAt, remindedAt };
}
const copy = (p) => (p ? JSON.parse(JSON.stringify(p)) : null);

/** The store. { file, now } are injectable (tests); file defaults to <install>/data/projects.json. */
function createProjects({ file = path.join(__dirname, '..', 'data', 'projects.json'), now = Date.now, log = (...a) => console.warn('[projects]', ...a) } = {}) {
  const items = new Map();
  let loadError = null;   // the file exists but can't be read: nothing is written over it

  function load() {
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') { loadError = e.message; log('could not read projects:', e.message); } return; }
    const cutoff = now() - DROP_MS;
    let dropped = 0, kept = false;
    for (const p of (data && Array.isArray(data.projects) ? data.projects : [])) {
      if (!p || typeof p.id !== 'string' || !ID_RE.test(p.id)) continue;
      if (!Number.isFinite(p.updatedAt)) { dropped++; continue; }
      const d = cleanDesign(p.design === undefined ? null : p.design);
      p.design = d === undefined ? null : d;
      if (p.updatedAt < cutoff) {
        // an old project stays when its design record was changed (by a person or an agent); a blank record or none does not
        const dd = p.design;
        if (dd && dd.folder && !dd.changedAt) {
          let changed = [];
          try { changed = designRecord.changedFiles(dd.seed, designRecord.digests(dd.folder)); } catch { changed = []; }
          if (changed.length) { dd.changedAt = now(); kept = true; }
        }
        if (!(dd && dd.folder && dd.changedAt)) { dropped++; continue; }
      }
      items.set(p.id, p);
    }
    if (dropped || kept) save();
  }
  /** Writes the file; false when it could not. */
  function save() {
    if (loadError) return false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ projects: [...items.values()] }, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      return true;
    } catch (e) { log('could not save projects:', e.message); return false; }
  }

  /** A new project; null when it could not be saved (nothing is kept then). */
  function create({ title, summary = null, person = null, lead = null } = {}) {
    let id;
    do { id = 'pj-' + crypto.randomBytes(4).toString('hex'); } while (items.has(id));
    const at = now();
    const s = clean(summary, SUMMARY_MAX);
    const p = {
      id, title: cleanTitle(title) || 'Untitled', summary: s || null, person: cleanPerson(person),
      lead: typeof lead === 'string' && lead ? lead.slice(0, 64) : null, createdAt: at, updatedAt: at,
      state: null, decision: null, result: null, eta: null, design: null,
    };
    items.set(id, p);
    if (!save()) { items.delete(id); return null; }
    return copy(p);
  }
  function get(id) { return copy(items.get(String(id || '')) || null); }
  function has(id) { return typeof id === 'string' && items.has(id); }
  function list() { return [...items.values()].map(copy); }
  /** Only state, decision, result, eta, title, summary, stoppedBy and design; a state outside STATES refuses the whole change. -> project | null */
  function update(id, fields = {}) {
    const p = items.get(String(id || ''));
    if (!p || !fields || typeof fields !== 'object') return null;
    const next = { ...p };
    let other = false;   // an update holding only design keeps updatedAt (the Tasks view sorts by it)
    for (const k of UPDATABLE) {
      if (!Object.prototype.hasOwnProperty.call(fields, k)) continue;
      const v = fields[k];
      if (k !== 'design') other = true;
      if (k === 'design') { const d = cleanDesign(v); if (d === undefined) return null; next.design = d; }
      else if (k === 'state') { if (!STATES.includes(v)) return null; next.state = v; }
      else if (k === 'decision' || k === 'result') { const n = cleanNote(v, k === 'decision' ? DECISION_MAX : SUMMARY_MAX); if (n === undefined) return null; next[k] = n; }
      else if (k === 'eta') { if (v !== null && !Number.isFinite(v)) return null; next.eta = v; }
      else if (k === 'title') { const t = cleanTitle(v); if (!t) return null; next.title = t; }
      else if (k === 'stoppedBy') {
        if (v === null) { next.stoppedBy = null; continue; }
        if (!v || typeof v !== 'object' || typeof v.key !== 'string' || !v.key.trim() || !Number.isFinite(v.at)) return null;
        next.stoppedBy = { key: v.key.slice(0, 80), at: v.at };
      }
      else if (k === 'summary') { const s = clean(v, SUMMARY_MAX); next.summary = s || null; }
    }
    if (other || !Object.prototype.hasOwnProperty.call(fields, 'design')) next.updatedAt = now();
    items.set(p.id, next);
    if (!save()) { items.set(p.id, p); return null; }
    return copy(next);
  }
  /** updatedAt refreshed. -> project | null */
  function touch(id) {
    const p = items.get(String(id || ''));
    if (!p) return null;
    const was = p.updatedAt;
    p.updatedAt = now();
    if (!save()) { p.updatedAt = was; return null; }
    return copy(p);
  }

  load();
  return { create, get, has, list, update, touch, file };
}

let _inst = null;
/** The hub's one store (data/projects.json). */
function getProjects() { if (!_inst) _inst = createProjects(); return _inst; }

module.exports = { createProjects, getProjects, cleanTitle, cleanDesign, STATES, ID_RE, TITLE_MAX, SUMMARY_MAX, WORDS_MAX, DECISION_MAX, DROP_MS };
