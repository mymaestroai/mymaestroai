'use strict';

/**
 * tasks-view.js: the server side of the Tasks view (GET /api/tasks, the `tasks_changed` event).
 *
 * "Your tasks" are the hand-offs that came from a turn a person typed: the hand-off records the person and their words
 * (originPerson) when it is made. Everything else that is running goes under "other". Each hand-off carries the work
 * that belongs to it (sub-hand-offs, jobs, scheduled tasks, temporary workers) as children, and an ETA read from the
 * "ETA: HH:MM" line of its STATUS.md, or, for a job, from how long the same job took before.
 *
 * Pure: every source is injected (buildTasks takes functions that return plain records), so tests need no real data.
 * A source that throws gives nothing for its kind, never an error. getTasks() wires the real sources lazily.
 */

const fs = require('fs');
const path = require('path');

const DONE_WINDOW_MS = 2 * 3600 * 1000;       // a finished task stays listed this long, as Done
const SCHEDULED_AHEAD_MS = 24 * 3600 * 1000;  // an unlinked scheduled task shows when it is due within this
const STATUS_MAX_BYTES = 64 * 1024;
const WORDS_CHARS = 200;
const MIN_RUNS = 3;
const OPEN_HAND_OFF = new Set(['queued', 'running', 'waiting']);
const OPEN_JOB = new Set(['running', 'cancelling', 'stopping']);
const NO_ETA = () => ({ at: null, late: false, source: null });
const NEUTRAL = { job: 'A background job', worker: 'A temporary worker', scheduled: 'A scheduled task', research: 'A research run' };

const toMs = (v) => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? t : null; };
const safeList = (fn) => { try { const r = fn(); return Array.isArray(r) ? r : []; } catch { return []; } };
const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

// ---- STATUS.md ----------------------------------------------------------------------------------------------------

/** { text, mtimeMs } of <folder>/STATUS.md: a regular file (never a link) inside the folder, at most 64 KB; else null. */
function readStatusFile(folder) {
  try {
    if (!folder || typeof folder !== 'string') return null;
    const file = path.join(folder, 'STATUS.md');
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > STATUS_MAX_BYTES) return null;
    if (fs.realpathSync(file) !== path.join(fs.realpathSync(folder), 'STATUS.md')) return null;
    return { text: fs.readFileSync(file, 'utf8'), mtimeMs: st.mtimeMs };
  } catch { return null; }
}

/** The last "ETA: HH:MM" line of a status text -> { h, m }, or null. */
function parseEtaLine(text) {
  if (typeof text !== 'string') return null;
  let found = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*[-*]?\s*ETA:\s*(\d{1,2}):(\d{2})\b/i.exec(line);
    if (!m) continue;
    const h = Number(m[1]), mi = Number(m[2]);
    found = h <= 23 && mi <= 59 ? { h, m: mi } : null;   // a line that is not a time cancels an earlier one: the newest line wins
  }
  return found;
}

/** The first moment at or after `fromMs` when the wall clock in `tz` reads h:m. */
function nextWallTime(h, m, tz, fromMs) {
  const tl = require('./timezone');
  const day0 = tl.localDate(tz, fromMs);
  for (let i = 0; i < 3; i++) {
    const d = tl.addDays(day0, i);
    const [y, mo, da] = d.split('-').map(Number);
    const ms = tl.zonedToUtcMs(y, mo, da, h, m, 0, tz);
    if (Number.isFinite(ms) && ms >= fromMs) return ms;
  }
  return null;
}

/** ETA from a STATUS.md: the time is in the person's zone and means the next such time at or after (file time - 12 h), so
 *  23:30 written at 23:00 is today and 00:30 written at 23:50 is tomorrow. null when there is no ETA line. */
function etaFromStatus({ text, mtimeMs, tz, now, done }) {
  const hm = parseEtaLine(text);
  if (!hm || !Number.isFinite(mtimeMs)) return null;
  const at = nextWallTime(hm.h, hm.m, tz || 'UTC', mtimeMs - 12 * 3600 * 1000);
  if (at == null) return null;
  return { at, late: !done && now > at, source: 'status' };
}

// ---- jobs ---------------------------------------------------------------------------------------------------------

/** 'cn suite 4' -> 'cn suite': a trailing number and the spaces before it go. */
function stripRunNumber(name) { return String(name == null ? '' : name).replace(/\s*\d+\s*$/, '').trim(); }

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** ETA of a running job: start + the median length of the same owner's earlier finished jobs of the same name (number
 *  removed); at least 3 such runs, else none. */
function jobEta({ job, jobs, now }) {
  try {
    const start = toMs(job.startedAt);
    const base = stripRunNumber(job.name);
    if (start == null || !base) return NO_ETA();
    const runs = [];
    for (const j of jobs || []) {
      if (!j || j.id === job.id || j.status !== 'finished' || j.owner !== job.owner || stripRunNumber(j.name) !== base) continue;
      const a = toMs(j.startedAt), b = toMs(j.endedAt);
      if (a != null && b != null && b >= a && a < start) runs.push(b - a);
    }
    if (runs.length < MIN_RUNS) return NO_ETA();
    const at = start + Math.round(median(runs));
    return { at, late: now > at, source: 'jobs' };
  } catch { return NO_ETA(); }
}

// ---- who asked ----------------------------------------------------------------------------------------------------

/**
 * What a new hand-off records about who asked.
 * typed: { personKey, text, at } when the caller's current turn was typed by a person, else null.
 * parentId/parentRecord: the hand-off the caller's turn belongs to (a hand-off turn), whose person is inherited.
 * -> { originPerson?, parentHandOff? } (an empty object records nothing).
 */
function resolveOrigin({ typed = null, parentId = null, parentRecord = null, personName = () => null } = {}) {
  const out = {};
  if (parentId) {
    out.parentHandOff = String(parentId);
    if (parentRecord && parentRecord.originPerson) out.originPerson = parentRecord.originPerson;
    return out;
  }
  if (typed && typeof typed.personKey === 'string' && typed.personKey) {
    let name = null;
    try { name = personName(typed.personKey) || null; } catch { name = null; }
    out.originPerson = { key: typed.personKey, name, text: clean(typed.text, 4000).slice(0, WORDS_CHARS).trim(), at: Number.isFinite(typed.at) ? typed.at : null };
  }
  return out;
}

// ---- the list -----------------------------------------------------------------------------------------------------

/**
 * @param {{key:string, isAdmin:boolean}} args.viewer
 * @param {object} args.deps  handOffs(), jobs(), workers(), scheduled(), research(): arrays of plain records; display(name);
 *   canAccessAgent(name) (this viewer); isAdmin; now(); readStatus(folder) -> {text, mtimeMs}|null; zoneFor(personKey) -> zone;
 *   personName(key); workerRoot(worker) -> the named agent a worker belongs to (default: its parent).
 */
function buildTasks({ viewer, deps }) {
  const now = deps.now();
  const admin = !!(deps.isAdmin || (viewer && viewer.isAdmin));
  const vkey = viewer && viewer.key ? String(viewer.key) : null;
  const may = (name) => { if (admin) return true; try { return !!deps.canAccessAgent(name); } catch { return false; } };
  const display = (name) => { let d = null; try { d = deps.display ? deps.display(name) : null; } catch { d = null; } return { name, display: d || name }; };
  const readStatus = deps.readStatus || readStatusFile;
  const statusCache = new Map();
  const statusOf = (folder) => { if (!statusCache.has(folder)) { let s = null; try { s = readStatus(folder); } catch { s = null; } statusCache.set(folder, s); } return statusCache.get(folder); };
  const zoneFor = (key) => { try { return (deps.zoneFor && deps.zoneFor(key)) || 'UTC'; } catch { return 'UTC'; } };
  const { statusLineOf } = require('./background-work');

  const handOffs = safeList(deps.handOffs).filter((r) => r && r.id);
  const jobs = safeList(deps.jobs).filter((j) => j && j.id);
  const scheduled = safeList(deps.scheduled).filter((t) => t && t.id);
  const workers = safeList(deps.workers).filter((w) => w && w.id);
  const research = safeList(deps.research).filter((r) => r && r.id);
  const rootOf = (w) => { try { return (deps.workerRoot ? deps.workerRoot(w) : w.parent) || null; } catch { return null; } };

  const isOpenHo = (r) => OPEN_HAND_OFF.has(r.state);
  const shown = (r) => isOpenHo(r) || (toMs(r.endedAt) != null && now - toMs(r.endedAt) <= DONE_WINDOW_MS);
  const byId = new Map(handOffs.filter(shown).map((r) => [r.id, r]));
  const personKeyOf = (r) => (r.originPerson && r.originPerson.key) || (r.reportToOwner === true && r.ownerPersonKey ? String(r.ownerPersonKey) : null);
  const mayHo = (r) => may(r.caller) && may(r.target);

  const hoState = (r) => String(r.state || 'queued');
  const etaOfHandOff = (r, seeStatus) => {
    if (!seeStatus || !r.folder) return NO_ETA();
    const s = statusOf(r.folder);
    if (!s) return NO_ETA();
    return etaFromStatus({ text: s.text, mtimeMs: s.mtimeMs, tz: zoneFor(personKeyOf(r)), now, done: !isOpenHo(r) }) || NO_ETA();
  };

  // ---- which running worker / job / scheduled task / sub-hand-off belongs under which hand-off ----
  const childHos = new Map();     // parent id -> [record]
  for (const r of handOffs) if (r.parentHandOff && byId.has(r.parentHandOff) && byId.has(r.id)) { (childHos.get(r.parentHandOff) || childHos.set(r.parentHandOff, []).get(r.parentHandOff)).push(r); }
  const jobsOf = new Map();
  for (const j of jobs) if (j.handOff && byId.has(j.handOff)) (jobsOf.get(j.handOff) || jobsOf.set(j.handOff, []).get(j.handOff)).push(j);
  const schedOf = new Map();
  for (const t of scheduled) if (t.handOff && byId.has(t.handOff)) (schedOf.get(t.handOff) || schedOf.set(t.handOff, []).get(t.handOff)).push(t);
  const workerClaim = new Map();  // worker id -> hand-off id (a running hand-off of the agent the worker belongs to; newest first)
  for (const r of handOffs.filter((x) => x.state === 'running').sort((a, b) => (toMs(b.createdAt) || 0) - (toMs(a.createdAt) || 0))) {
    for (const w of workers) if (!workerClaim.has(w.id) && rootOf(w) === r.target) workerClaim.set(w.id, r.id);
  }

  const redact = (kind, title) => (admin ? { title, withheld: false } : { title: NEUTRAL[kind], withheld: true });
  const itemJob = (j) => {
    const open = OPEN_JOB.has(j.status);
    const st = open ? 'running' : j.status === 'finished' ? 'done' : (['timed_out', 'lost'].includes(j.status) ? 'failed' : String(j.status || 'done'));
    return { id: j.id, kind: 'job', ...redact('job', String(j.name || 'job')), agent: display(j.owner), state: st, startedAt: toMs(j.startedAt), endedAt: toMs(j.endedAt), eta: open ? jobEta({ job: j, jobs, now }) : NO_ETA(), children: [] };
  };
  const itemSched = (t) => ({ id: t.id, kind: 'scheduled', ...redact('scheduled', String(t.label || 'scheduled task')), agent: display(t.agent), state: 'waiting', startedAt: null, endedAt: null, dueAt: toMs(t.nextRunAt), eta: NO_ETA(), children: [] });
  const itemWorker = (w) => ({ id: w.id, kind: 'worker', ...redact('worker', String(w.label || 'worker')), agent: display(rootOf(w) || w.parent || ''), state: 'running', startedAt: toMs(w.createdAt), endedAt: null, eta: NO_ETA(), children: [] });
  const itemResearch = (r) => ({ id: r.id, kind: 'research', ...redact('research', clean(r.question, 80) || 'research'), agent: display(r.agent), state: 'running', startedAt: toMs(r.startedAt), endedAt: null, eta: NO_ETA(), children: [] });

  const liveSched = (t) => t.status === 'active' || t.status === 'held';
  const jobShown = (j) => OPEN_JOB.has(j.status) || (toMs(j.endedAt) != null && now - toMs(j.endedAt) <= DONE_WINDOW_MS);

  /** The work that belongs to a hand-off, for viewers who may see it; `seen` stops a loop of parents. */
  function childrenOf(r, seen) {
    const out = [];
    for (const c of childHos.get(r.id) || []) if (!seen.has(c.id) && mayHo(c)) out.push(itemHandOff(c, seen));
    for (const j of jobsOf.get(r.id) || []) if (jobShown(j) && may(j.owner)) out.push(itemJob(j));
    for (const t of schedOf.get(r.id) || []) if (liveSched(t) && may(t.agent)) out.push(itemSched(t));
    if (r.state === 'running') for (const w of workers) if (workerClaim.get(w.id) === r.id && may(rootOf(w))) out.push(itemWorker(w));
    return out;
  }
  function itemHandOff(r, seen = new Set()) {
    const next = new Set(seen); next.add(r.id);
    const see = may(r.target);
    const line = see && r.folder ? statusLineOf((statusOf(r.folder) || {}).text) : null;
    return {
      id: r.id, kind: 'hand_off', title: String(r.topic || ''), agent: display(r.target), state: hoState(r), startedAt: toMs(r.startedAt), endedAt: toMs(r.endedAt),
      eta: etaOfHandOff(r, see), withheld: false, ...(line ? { step: line } : {}), children: see ? childrenOf(r, next) : [],
    };
  }
  function taskOf(r) {
    const key = personKeyOf(r);
    const op = r.originPerson || null;
    const see = may(r.target);
    const s = see && r.folder ? statusOf(r.folder) : null;
    const askedAt = toMs(op && op.at) != null ? toMs(op.at) : toMs(r.createdAt);
    const wordsOk = admin || (vkey && key === vkey);
    let name = (op && op.name) || null;
    if (!name && admin) { try { name = deps.personName ? deps.personName(key) : null; } catch { name = null; } }
    return {
      id: r.id, kind: 'hand_off', title: String(r.topic || ''), words: wordsOk && op && op.text ? String(op.text).slice(0, WORDS_CHARS) : null,
      asker: admin ? { key, name: name || null } : null,
      agent: display(r.target), state: hoState(r), step: s ? statusLineOf(s.text) : null, askedAt, endedAt: toMs(r.endedAt),
      eta: etaOfHandOff(r, see), children: see ? childrenOf(r, new Set([r.id])) : [],
    };
  }

  // ---- yours: top-level hand-offs with a person ----
  const top = [...byId.values()].filter((r) => !(r.parentHandOff && byId.has(r.parentHandOff)));
  const yours = [];
  const other = [];
  for (const r of top) {
    const key = personKeyOf(r);
    if (key) {
      if (admin || key === vkey) yours.push(taskOf(r));
      continue;   // another person's task is never in a member's other work
    }
    if (isOpenHo(r) && mayHo(r)) other.push(itemHandOff(r));
  }
  yours.sort((a, b) => b.askedAt - a.askedAt);

  // ---- other: what is running and belongs to no shown hand-off ----
  const linkedHo = (id) => !!id && byId.has(id);
  for (const j of jobs) if (OPEN_JOB.has(j.status) && !linkedHo(j.handOff) && may(j.owner)) other.push(itemJob(j));
  for (const t of scheduled) {
    if (!liveSched(t) || linkedHo(t.handOff) || !may(t.agent)) continue;
    const due = toMs(t.nextRunAt);
    if (due != null && due <= now + SCHEDULED_AHEAD_MS) other.push(itemSched(t));
  }
  for (const r of research) if (['running', 'delivering'].includes(r.state || 'running') && may(r.agent)) other.push(itemResearch(r));
  for (const w of workers) if (!workerClaim.has(w.id) && may(rootOf(w))) other.push(itemWorker(w));
  other.sort((a, b) => (b.startedAt || b.dueAt || 0) - (a.startedAt || a.dueAt || 0));
  return { ok: true, now, yours, other };
}

// ---- the change event -----------------------------------------------------------------------------------------------

/**
 * `tasks_changed`: published when what the Tasks view lists has changed (a hand-off made or moved to another state, a job
 * started or ended, a worker started or released), at most once a second, with { reason } and nothing else, so no agent or
 * person is named in it. poke(reason) is cheap and may be called after every save; `signature()` says whether anything that
 * matters changed since the last event.
 */
function createNotifier({ publish, signature, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, minGapMs = 1000 } = {}) {
  let timer = null;
  let lastAt = null;
  let lastSig = null;
  let reason = 'change';
  function fire() {
    timer = null;
    let sig = null;
    try { sig = signature(); } catch { return; }
    if (sig === lastSig) return;
    lastSig = sig;
    lastAt = now();
    if (publish) { try { publish('tasks_changed', { reason }, { keep: false }); } catch {} }
  }
  function poke(why) {
    if (why) reason = String(why).slice(0, 40);
    if (timer) return;
    const wait = lastAt == null ? 0 : Math.max(0, lastAt + minGapMs - now());
    timer = setTimer(fire, wait);
    if (timer && timer.unref) timer.unref();
  }
  return { poke, _fire: fire, stop() { if (timer) { clearTimer(timer); timer = null; } } };
}

// ---- the real instance, wired lazily (sdk-chat requires this file) ------------------------------------------------------
function realSources() {
  const sdk = require('./sdk-chat');
  const tw = require('./temporal-workers');
  return {
    handOffs: () => [...sdk.getHandOffRunner().items.values()],
    jobs: () => sdk.getJobRunner().tasksRows(),
    workers: () => tw.listVirtual(),
    workerRoot: (v) => {
      let parent = v && v.parent ? String(v.parent) : null;
      for (let i = 0; i < 5 && parent; i++) { const pv = tw.getVirtual(parent); if (!pv) break; parent = pv.parent ? String(pv.parent) : null; }
      return parent;
    },
    scheduled: () => sdk.getScheduledTasks().list('@owner', { includeDone: false }),
    research: () => sdk.researchActiveRuns(),
  };
}

let _notifier = null;
/** The hand-off, job and worker picture as one string: it changes when an item starts, ends or changes state. */
function realSignature() {
  const s = realSources();
  const a = s.handOffs().map((r) => `${r.id}:${r.state}`).sort();
  const b = s.jobs().map((j) => `${j.id}:${j.status}`).sort();
  const c = s.workers().map((w) => w.id).sort();
  return `${a.join(',')}|${b.join(',')}|${c.join(',')}`;
}
function getNotifier() {
  if (_notifier) return _notifier;
  _notifier = createNotifier({ publish: (type, data, opts) => require('./hub-events').events.publish(type, data, opts), signature: realSignature });
  return _notifier;
}
/** Called after every hand-off or job save and every worker change (sdk-chat backgroundRecheck). Never throws. */
function poke(reason) { try { getNotifier().poke(reason); } catch {} }

/** The real deps for one viewer. agents: the roster now; canAccess(name): this viewer's rule. */
function realDeps({ agents, isAdmin, canAccess, now = Date.now }) {
  const s = realSources();
  const names = new Map((agents || []).map((a) => [a.name, a.display || a.name]));
  const tz = require('./timezone');
  const personName = (key) => { try { const u = key && key !== 'owner' ? require('./auth').getAuth().getUser(key) : null; return u && u.name ? String(u.name) : null; } catch { return null; } };
  return {
    ...s, isAdmin: !!isAdmin, canAccessAgent: canAccess, now,
    display: (n) => names.get(n) || n,
    personName,
    zoneFor: (key) => { try { return key && key !== 'owner' ? tz.zoneForUser(key) : tz.hubZone(); } catch { return 'UTC'; } },
    readStatus: readStatusFile,
  };
}

module.exports = { buildTasks, createNotifier, resolveOrigin, parseEtaLine, etaFromStatus, jobEta, stripRunNumber, readStatusFile, nextWallTime, poke, getNotifier, realDeps, DONE_WINDOW_MS, NEUTRAL };
