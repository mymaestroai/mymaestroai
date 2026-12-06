'use strict';

/**
 * tasks-view.js: the server side of the Tasks view (GET /api/tasks, the `tasks_changed` event).
 *
 * Version 2 (contract: share/common/leads/beacon/tasks-view-2/contract.md): one list of rows, every top-level task in any
 * state (working, waiting_you, queued, done, failed, stopped: the server decides, the page never infers), plus the scheduled
 * runs coming up. A hand-off records the person who asked and their words (originPerson) when it is made; each row carries
 * the work that belongs to it (sub-hand-offs, jobs, temporary workers, consultations) as children in the same shape, its own
 * latest line (STATUS.md, a job's output, a research stage, the agent's activity) and an ETA read from the "ETA: HH:MM"
 * line of its STATUS.md, or, for a job, from how long the same job took before.
 *
 * Pure: every source is injected (buildTasks takes functions that return plain records), so tests need no real data.
 * A source that throws gives nothing for its kind, never an error. getTasks() wires the real sources lazily.
 */

const fs = require('fs');
const path = require('path');
const { stripQuietLine } = require('./auto-continue-text');

const RETAIN_MS = 7 * 24 * 3600 * 1000;       // an ended hand-off, job or research run stays listed this long (research keeps 24 h itself)
const DONE_WINDOW_MS = RETAIN_MS;              // the older name
const SCHEDULED_AHEAD_MS = 24 * 3600 * 1000;  // an unlinked scheduled task shows when it is due within this
const STATUS_MAX_BYTES = 64 * 1024;
const WORDS_CHARS = 200;
const MIN_RUNS = 3;
const OPEN_HAND_OFF = new Set(['queued', 'running', 'waiting', 'waiting_plan']);
const OPEN_JOB = new Set(['running', 'cancelling', 'stopping']);
const NO_ETA = () => ({ at: null, late: false, source: null });
const NEUTRAL = { job: 'A background job', worker: 'A temporary worker', scheduled: 'A scheduled task', research: 'A research run', hand_off: 'A task', consult: 'A consultation' };
const NOBODY = { name: null, display: 'Another agent' };   // an agent the viewer may not see: never its name, never its display name
const TITLE_CHARS = 80;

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

// ---- reading progress -----------------------------------------------------------------------------------------------

const LINE_CHARS = 200;
const WANTED_HEADINGS = ['now', 'doing', 'running', 'next'];   // the first of these that has a line wins (the work going on now before what comes next)

/** The work's own latest line from a STATUS.md: the LAST content line under a heading named Now, Doing, Running or Next
 *  (case-insensitive; the first of those names that has one), else the last content line of the file. Lines that start with
 *  'ETA:' (after any bullet) are skipped; bullets, checkboxes, bold and backticks are stripped; at most 200 characters. */
function pickStatusLine(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const heading = (l) => /^\s{0,3}#{1,6}\s/.test(l);
  const nameOf = (l) => { const m = /^\s{0,3}#{1,6}\s*(?:\*\*)?\s*([A-Za-z]+)\b/.exec(l); return m ? m[1].toLowerCase() : null; };
  const isEta = (l) => /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s*)?(?:\*\*|__)?\s*ETA\s*:/i.test(l);
  const cleanLine = (l) => {
    let s = l.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s*/, '');
    s = s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/\*\*|`+/g, '').replace(/\s+/g, ' ').trim();
    if (/^[-=*_~\s]*$/.test(s)) return null;   // a rule, a fence, an empty bullet
    if (s.length > LINE_CHARS) s = s.slice(0, LINE_CHARS - 1).trimEnd() + '…';
    return s;
  };
  const lastUnder = new Map();
  let section = null;
  let lastAny = null;
  for (const l of text.split(/\r?\n/)) {
    if (heading(l)) { section = nameOf(l); continue; }
    if (!l.trim() || isEta(l)) continue;
    const c = cleanLine(l);
    if (!c) continue;
    lastAny = c;
    if (section && WANTED_HEADINGS.includes(section)) lastUnder.set(section, c);
  }
  for (const h of WANTED_HEADINGS) if (lastUnder.has(h)) return lastUnder.get(h);
  return lastAny;
}

/** Start of the local day (in `tz`) that holds `now`, as ms. */
function dayStartFor(tz, now) {
  try {
    const tl = require('./timezone');
    const [y, mo, d] = tl.localDate(tz || 'UTC', now).split('-').map(Number);
    const ms = tl.zonedToUtcMs(y, mo, d, 0, 0, 0, tz || 'UTC');
    if (Number.isFinite(ms) && ms <= now) return ms;
  } catch { /* the UTC day below */ }
  return now - (now % 86400000);
}

/** One sentence from a free text (an error): the first sentence, capitalised, ending in a stop, at most n characters. */
function oneSentence(s, n = LINE_CHARS) {
  let t = clean(s, 2000);
  if (!t) return null;
  const m = /^(.+?[.!?])(?:\s|$)/.exec(t);
  if (m) t = m[1];
  t = t[0].toUpperCase() + t.slice(1);
  if (!/[.!?…]$/.test(t)) t += '.';
  if (t.length > n) t = t.slice(0, n - 1).trimEnd() + '…';
  return t;
}

/** Why a job failed, in one sentence. `see`: the viewer may read the job's own note. */
function jobReason(j, see) {
  const note = see && j.note ? oneSentence(j.note) : null;
  if (j.status === 'timed_out') return note ? oneSentence(`Timed out: ${note[0].toLowerCase()}${note.slice(1)}`) : 'Timed out.';
  if (j.status === 'lost') return 'Lost: the process disappeared without an exit code.';
  if (j.memoryKilled) return 'Stopped: it used too much memory.';
  if (j.exitCode !== null && j.exitCode !== undefined && j.exitCode !== 0) return `Exited with code ${j.exitCode}.`;
  return note || 'It failed.';
}

// ---- the list -----------------------------------------------------------------------------------------------------

const HAND_OFF_STATE = { queued: 'queued', running: 'working', waiting: 'working', waiting_plan: 'working', done: 'done', failed: 'failed', cancelled: 'stopped', interrupted: 'stopped' };
const JOB_STATE = { running: 'working', stopping: 'working', cancelling: 'working', finished: 'done', failed: 'failed', timed_out: 'failed', lost: 'failed', cancelled: 'stopped' };
const RESEARCH_STATE = { running: 'working', delivering: 'working', delivered: 'done', failed: 'failed', stopped: 'stopped' };
const ENDED = new Set(['done', 'failed', 'stopped']);

// ---- liveness (view logic only: the records are never changed) ------------------------------------------------------------
const OLDER_MS = 7 * 24 * 60 * 60 * 1000;   // a waiting question nobody touched for 7 days is listed under Older
const STALE_MS = 15 * 60 * 1000;   // a hand-off or project with no sign of life for this long, and nothing running for it, is "no longer running"

/**
 * Is a hand-off the records call running or waiting really going on? Pure.
 * record: { id, state, startedAt, createdAt, progressAt }.
 * signals: { turnRunning: its target agent has a turn running now; turnHandOff: the hand-off that turn belongs to (a string), null
 *   (a turn that is not a hand-off's) or undefined (not known: the turn then counts); jobRunning: a job tied to it is running;
 *   continuation: it has a scheduled task or job still to come; statusMtime, lastTurnEndAt: ms or null }.
 * -> { live, lastSignAt } where lastSignAt is the newest of startedAt, progressAt, STATUS.md time and the last turn end.
 * A hand-off in any other state than running/waiting is not judged here (live: true, nothing to say).
 */
function handOffLive(record, signals, now) {
  const r = record || {};
  const s = signals || {};
  const times = [r.startedAt, r.progressAt, s.statusMtime, s.lastTurnEndAt].map(toMs).filter((x) => x != null);
  const lastSignAt = times.length ? Math.max(...times) : (toMs(r.createdAt) != null ? toMs(r.createdAt) : null);
  if (r.state !== 'running' && r.state !== 'waiting') return { live: true, lastSignAt };
  const ownTurn = !!s.turnRunning && (s.turnHandOff === undefined || s.turnHandOff === r.id);
  const live = ownTurn || !!s.jobRunning || (r.state === 'waiting' && !!s.continuation)
    || (lastSignAt != null && Number.isFinite(now) && now - lastSignAt <= STALE_MS);
  return { live, lastSignAt };
}

/** "3:35 PM" today, else "Dec 1, 3:35 PM", in `tz`. */
function sinceWords(ms, tz, now) {
  if (!Number.isFinite(ms)) return null;
  const zone = tz || 'UTC';
  const fmt = (o) => { try { return new Intl.DateTimeFormat('en-US', { timeZone: zone, ...o }).format(new Date(ms)).replace(/\s+/g, ' ').trim(); } catch { return null; } };
  const time = fmt({ hour: 'numeric', minute: '2-digit' }) || new Date(ms).toISOString().slice(11, 16);
  if (dayStartFor(zone, ms) === dayStartFor(zone, now)) return time;
  return `${fmt({ month: 'short', day: 'numeric' })}, ${time}`;
}
/** A hand-off that stopped on the subscription plan's usage limit: 'Waiting for the plan to reset (resets at 3:35 PM).' */
function planWaitWords(r, tz, now) {
  const at = r && r.planWait && r.planWait.resetsAt ? Date.parse(r.planWait.resetsAt) : NaN;
  const when = Number.isFinite(at) ? sinceWords(at, tz, now) : null;
  return when ? `Waiting for the plan to reset (resets at ${when}).` : 'Waiting for the plan to reset.';
}
/** A queued hand-off that a restart cut short and that starts again by itself. */
const RESUMING_WORDS = 'Resuming after a restart';
const isResumingAfterRestart = (r) => !!r && r.state === 'queued' && r.resumeWhy === 'restart' && r.resumeAt != null;
/** 'No longer running (no activity since Dec 1, 3:35 PM).' */
function noLongerRunning(ms, tz, now) {
  const when = sinceWords(ms, tz, now);
  return when ? `No longer running (no activity since ${when}).` : 'No longer running.';
}

/**
 * GET /api/tasks, version 2 (the contract: share/common/leads/beacon/tasks-view-2/contract.md).
 * @param {{key:string, isAdmin:boolean}} args.viewer
 * @param {object} args.deps  every source is a function returning plain records; one that throws gives nothing for its kind:
 *   handOffs(), jobs(), workers(), scheduled(), research(), turns() (person-typed turns, every person's: the filter is here),
 *   consults() (consultation turns running), consultQueue() (consultations waiting), questions() (ask_user), toolConfirms(),
 *   approvals(), ownerWaiters() (people's messages waiting); activity() -> Map agent -> { text, at };
 *   display(name), icon(name), canAccessAgent(name) (this viewer), isAdmin, now(), zoneFor(personKey),
 *   readStatus(folder) or handOffStatus(record) -> { text, mtimeMs }|null, handOffNext(id) -> { kind, at }|null,
 *   jobLine(job) -> { line, mtimeMs }|null, personName(key), workerRoot(worker).
 */
function buildTasks({ viewer, deps }) {
  const now = deps.now();
  const admin = !!(deps.isAdmin || (viewer && viewer.isAdmin));
  const vkey = viewer && viewer.key ? String(viewer.key) : null;
  const may = (name) => { if (admin) return true; if (!name) return false; try { return !!deps.canAccessAgent(name); } catch { return false; } };
  const displayOf = (name) => { let d = null; try { d = deps.display ? deps.display(name) : null; } catch { d = null; } return d || name; };
  const iconOf = (name) => { let i = null; try { i = deps.icon ? deps.icon(name) : null; } catch { i = null; } return typeof i === 'string' && i ? i : null; };
  const agentFor = (name) => (name && may(name) ? { name, display: displayOf(name), icon: iconOf(name) } : { ...NOBODY, icon: null });
  const shownName = (name) => agentFor(name).display;
  const readStatus = deps.readStatus || readStatusFile;
  const statusCache = new Map();
  const statusOf = (r) => {
    if (!statusCache.has(r.id)) {
      let s = null;
      try { s = deps.handOffStatus ? deps.handOffStatus(r) : (r.folder ? readStatus(r.folder) : null); } catch { s = null; }
      statusCache.set(r.id, s && typeof s.text === 'string' ? s : null);
    }
    return statusCache.get(r.id);
  };
  const zoneFor = (key) => { try { return (deps.zoneFor && deps.zoneFor(key)) || 'UTC'; } catch { return 'UTC'; } };
  const nameOfPerson = (key) => { try { return (deps.personName && deps.personName(key)) || null; } catch { return null; } };
  let activity = new Map();
  try { const a = deps.activity ? deps.activity() : null; if (a instanceof Map) activity = a; else if (a && typeof a === 'object') activity = new Map(Object.entries(a)); } catch { activity = new Map(); }

  const handOffs = safeList(deps.handOffs).filter((r) => r && r.id);
  const jobs = safeList(deps.jobs).filter((j) => j && j.id);
  const scheduled = safeList(deps.scheduled).filter((t) => t && t.id);
  const workers = safeList(deps.workers).filter((w) => w && w.id && w.kind !== 'module-turn');
  const allTurns = safeList(deps.turns).filter((t) => t && t.turnId && t.agent);
  const turns = allTurns.filter((t) => (admin || (vkey && t.personKey === vkey)) && may(t.agent));
  const research = safeList(deps.research).filter((r) => r && r.id);
  const consults = safeList(deps.consults).filter((c) => c && c.agent && c.turnId);
  const queued = safeList(deps.consultQueue).filter((q) => q && q.id && q.to);
  const questions = safeList(deps.questions).filter((q) => q && q.requestId && q.agent);
  const confirms = safeList(deps.toolConfirms).filter((q) => q && q.requestId && q.agent);
  const approvals = admin ? safeList(deps.approvals).filter((a) => a && a.id && a.agent) : [];   // permission approvals: admins answer them, and only they see them
  const waiters = safeList(deps.ownerWaiters).filter((w) => w && w.agent);
  const rootOf = (w) => { try { return (deps.workerRoot ? deps.workerRoot(w) : w.parent) || null; } catch { return null; } };

  const recent = (endedAt) => endedAt != null && now - endedAt <= RETAIN_MS;
  const isOpenHo = (r) => OPEN_HAND_OFF.has(r.state);
  const shownHo = (r) => isOpenHo(r) || recent(toMs(r.endedAt));
  const byId = new Map(handOffs.filter(shownHo).map((r) => [r.id, r]));
  const personKeyOf = (r) => (r.originPerson && r.originPerson.key) || (r.reportToOwner === true && r.ownerPersonKey ? String(r.ownerPersonKey) : null);
  const mayHo = (r) => may(r.caller) && may(r.target);
  const unrecorded = (r) => !admin && !personKeyOf(r);   // no recorded person: a member sees neither its topic nor its step
  const askerName = (key, recorded) => recorded || nameOfPerson(key);
  const sourceOfPerson = (key, recorded) => (key && vkey && key === vkey ? 'You asked' : `${askerName(key, recorded) || 'Someone'} asked`);
  const meta = new WeakMap();   // row -> { agent: the real agent name, which may be withheld from the row }

  function row(fields, agentName) {
    const r = {
      id: '', kind: '', agent: { ...NOBODY, icon: null }, title: '', state: 'working', mine: false, source: '',
      askedAt: null, startedAt: null, endedAt: null, eta: null, statusLine: null, statusFrom: null, statusAt: null,
      question: null, answerTarget: null, reason: null, queuedBehind: null, words: null, asker: null,
      links: { status: false, report: false }, helping: 0, children: [],
      ...fields,
    };
    meta.set(r, { agent: agentName || null });
    return r;
  }
  const etaOut = (e, state) => (state === 'working' && e && e.at != null ? { at: e.at, late: !!e.late } : null);

  // ---- which work belongs under which hand-off or turn ----
  const push = (m, k, v) => (m.get(k) || m.set(k, []).get(k)).push(v);
  const childHos = new Map();
  for (const r of byId.values()) if (r.parentHandOff && byId.has(r.parentHandOff)) push(childHos, r.parentHandOff, r);
  const jobShown = (j) => JOB_STATE[j.status] === 'working' || recent(toMs(j.endedAt));
  const jobsOf = new Map();
  for (const j of jobs) if (j.handOff && byId.has(j.handOff)) push(jobsOf, j.handOff, j);
  const workersOfHo = new Map();
  const workersOfTurn = new Map();
  const claimed = new Set();
  for (const w of workers) {
    if (typeof w.handOff === 'string' && byId.has(w.handOff) && byId.get(w.handOff).state === 'running') { push(workersOfHo, w.handOff, w); claimed.add(w.id); }
    else if (typeof w.turnId === 'string' && turns.some((t) => t.turnId === w.turnId)) { push(workersOfTurn, w.turnId, w); claimed.add(w.id); }
  }
  const hoTurn = new Map();   // a hand-off made in a person-typed turn sits under that turn
  for (const t of turns) {
    for (const r of handOffs) {
      if (r.caller === t.agent && !r.parentHandOff && r.originPerson && r.originPerson.key === t.personKey && t.startedAt != null && toMs(r.originPerson.at) === t.startedAt && !hoTurn.has(r.id)) hoTurn.set(r.id, t);
    }
  }
  const turnOf = (agent, turnId) => turns.find((t) => t.agent === agent && t.turnId === turnId) || null;
  const consultsOfTurn = new Map();
  const claimedConsults = new Set();
  for (const c of consults) { const t = c.parentAgent && c.parentTurnId ? turnOf(c.parentAgent, c.parentTurnId) : null; if (t) { push(consultsOfTurn, t.turnId, c); claimedConsults.add(c.turnId); } }
  const queuedOfTurn = new Map();
  const claimedQueued = new Set();
  for (const q of queued) { const t = q.turnId ? turnOf(q.from, q.turnId) : null; if (t) { push(queuedOfTurn, t.turnId, q); claimedQueued.add(q.id); } }

  // ---- progress ----
  const activityOf = (agent, personKey) => {
    const a = activity.get(agent);
    if (!a || !a.text) return { statusLine: null, statusAt: null };
    let text = clean(a.text, LINE_CHARS);
    if (text === 'replying to you' && personKey && personKey !== vkey) text = 'replying';
    return { statusLine: text ? text[0].toUpperCase() + text.slice(1) : null, statusAt: toMs(a.at) };
  };
  const nextText = (n) => (!n ? null : n.kind === 'task' ? 'Waiting for its next scheduled check' : n.kind === 'job' ? 'Waiting for a background job to finish' : null);
  const queuedBehindHo = (r) => {
    if (isResumingAfterRestart(r)) return RESUMING_WORDS;
    const T = shownName(r.target);
    const busy = handOffs.find((o) => o.id !== r.id && o.target === r.target && o.state === 'running');
    if (busy) {
      const topicOk = may(busy.target) && (admin || (vkey && personKeyOf(busy) === vkey));
      return clean(topicOk ? `Starts when ${T} finishes "${clean(busy.topic, 80)}"` : `Starts when ${T} finishes another task`, 160);
    }
    if (activity.has(r.target)) return clean(`Waits for ${T} to finish its turn`, 160);
    return clean(`Starts when ${T} is free`, 160);
  };

  // ---- rows ----
  function jobRow(j) {
    const state = JOB_STATE[j.status] || 'done';
    const see = may(j.owner);
    let line = null;
    // its output line only for an admin: a member sees the job as "A background job", and raw output can hold paths and commands
    if (admin) { try { line = deps.jobLine ? deps.jobLine(j) : null; } catch { line = null; } }
    return row({
      id: j.id, kind: 'job', agent: agentFor(j.owner), title: admin ? clean(j.name, TITLE_CHARS) || 'job' : NEUTRAL.job, state,
      source: `started by ${shownName(j.owner)}`, startedAt: toMs(j.startedAt), endedAt: ENDED.has(state) ? toMs(j.endedAt) : null,
      eta: etaOut(state === 'working' ? jobEta({ job: j, jobs, now }) : null, state),
      statusLine: line && line.line ? clean(line.line, LINE_CHARS) : null, statusAt: line && line.line ? toMs(line.mtimeMs) : null,
      reason: state === 'failed' ? jobReason(j, admin || see) : null,
      links: { status: !!(line && line.line), report: false },
    }, j.owner);
  }
  function workerRow(w) {
    const root = rootOf(w) || w.parent || '';
    return row({ id: w.id, kind: 'worker', agent: agentFor(root), title: admin ? clean(w.label, TITLE_CHARS) || 'worker' : NEUTRAL.worker, state: 'working', source: `started by ${shownName(root)}`, startedAt: toMs(w.createdAt) }, root);
  }
  function researchRow(r) {
    const state = RESEARCH_STATE[r.state || 'running'] || 'working';
    const label = clean(r.stageLabel, LINE_CHARS);
    return row({
      id: r.id, kind: 'research', agent: agentFor(r.agent), title: admin ? clean(r.question, TITLE_CHARS) || 'research' : NEUTRAL.research, state,
      source: `started by ${shownName(r.agent)}`, startedAt: toMs(r.startedAt), endedAt: ENDED.has(state) ? toMs(r.endedAt) : null,
      // the stage label can carry the question's own words: a member (who sees "A research run") gets a fixed word instead
      statusLine: label ? (admin ? researchProgressWords(r) : 'Researching.') : null, statusAt: label ? toMs(r.stageAt) : null,
      reason: state === 'failed' ? (admin ? oneSentence(r.error) : null) || 'The research run failed.' : null,
    }, r.agent);
  }
  function consultRow(c) {
    const a = activityOf(c.agent, null);
    return row({
      id: 'consult-' + c.turnId, kind: 'consult', agent: agentFor(c.agent), title: admin ? clean(c.text, TITLE_CHARS) || 'A consultation' : NEUTRAL.consult, state: 'working',
      source: `asked by ${shownName(c.from)}`, askedAt: toMs(c.startedAt), startedAt: toMs(c.startedAt), ...a,
      words: admin && c.text ? clean(c.text, WORDS_CHARS) : null,
    }, c.agent);
  }
  function queuedConsultRow(q) {
    return row({
      id: 'consult-' + q.id, kind: 'consult', agent: agentFor(q.to), title: admin ? clean(q.prompt, TITLE_CHARS) || 'A consultation' : NEUTRAL.consult, state: 'queued',
      source: `asked by ${shownName(q.from)}`, askedAt: toMs(q.ts), queuedBehind: clean(`Waits for ${shownName(q.to)} to finish its turn`, 160),
      words: admin && q.prompt ? clean(q.prompt, WORDS_CHARS) : null,
    }, q.to);
  }
  function handOffChildren(r, seen) {
    const out = [];
    for (const c of childHos.get(r.id) || []) if (!seen.has(c.id) && mayHo(c)) out.push(handOffRow(c, seen, false));
    for (const j of jobsOf.get(r.id) || []) if (jobShown(j) && may(j.owner)) out.push(jobRow(j));
    if (r.state === 'running') for (const w of workersOfHo.get(r.id) || []) if (may(rootOf(w))) out.push(workerRow(w));
    return out;
  }
  /** top: a top-level row (who asked decides mine and source); nested: started by its caller. */
  function handOffRow(r, seen = new Set(), top = true) {
    const next = new Set(seen); next.add(r.id);
    const see = may(r.target);
    const hidden = unrecorded(r);
    const state = HAND_OFF_STATE[r.state] || 'queued';
    const key = personKeyOf(r);
    const op = r.originPerson || null;
    const readable = see && !hidden;
    const s = readable ? statusOf(r) : null;
    let statusLine = null, statusAt = null;
    if (readable && r.state === 'waiting_plan') { statusLine = planWaitWords(r, zoneFor(key || vkey), now); statusAt = toMs(r.planWait && r.planWait.since) || toMs(r.startedAt) || null; }
    else if (s) { statusLine = pickStatusLine(s.text); statusAt = statusLine ? toMs(s.mtimeMs) : null; }
    else if (readable && r.state === 'waiting') {
      let n = null;
      try { n = deps.handOffNext ? deps.handOffNext(r) : null; } catch { n = null; }
      statusLine = nextText(n);
      statusAt = statusLine ? Math.max(...[r.startedAt, r.createdAt].map(toMs).filter((x) => x != null), 0) || null : null;
    }
    const eta = readable && s ? etaFromStatus({ text: s.text, mtimeMs: s.mtimeMs, tz: zoneFor(key), now, done: !isOpenHo(r) }) : null;
    const wordsOk = top && (admin || (vkey && key === vkey));
    return row({
      id: r.id, kind: 'hand_off', agent: agentFor(r.target), title: hidden ? NEUTRAL.hand_off : clean(r.topic, 200), state,
      mine: top && !!key && (admin || key === vkey),
      source: top && key ? sourceOfPerson(key, op && op.name) : `started by ${shownName(r.caller)}`,
      askedAt: top && key ? (toMs(op && op.at) != null ? toMs(op.at) : toMs(r.createdAt)) : toMs(r.createdAt),
      startedAt: toMs(r.startedAt), endedAt: ENDED.has(state) ? toMs(r.endedAt) : null,
      eta: etaOut(eta, state), statusLine, statusAt,
      reason: state === 'failed' ? (readable ? oneSentence(r.error) : null) || 'It ended with an error.' : null,
      queuedBehind: state === 'queued' ? queuedBehindHo(r) : null,
      words: wordsOk && op && op.text ? String(op.text).slice(0, WORDS_CHARS) : null,
      asker: top && admin && key ? { key, name: askerName(key, op && op.name) } : null,
      links: { status: !!s, report: readable && !!(r.lastFull || r.best || (r.report && r.report.kind === 'finished')) },
      children: see ? handOffChildren(r, next) : [],
    }, r.target);
  }
  function turnRow(t) {
    const kids = [];
    // the hand-offs made in this turn are the viewer's own: one whose target they may no longer access still shows ("Another agent", no line, no work)
    for (const [hid, tt] of hoTurn) if (tt === t && byId.has(hid)) kids.push(handOffRow(byId.get(hid), new Set(), false));
    for (const w of workersOfTurn.get(t.turnId) || []) if (may(rootOf(w))) kids.push(workerRow(w));
    for (const c of consultsOfTurn.get(t.turnId) || []) if (may(c.agent)) kids.push(consultRow(c));
    for (const q of queuedOfTurn.get(t.turnId) || []) if (may(q.to)) kids.push(queuedConsultRow(q));
    const words = clean(t.text, WORDS_CHARS);
    return row({
      id: 'turn-' + t.turnId, kind: 'turn', agent: agentFor(t.agent), title: clean(words, TITLE_CHARS) || 'Chat', state: 'working', mine: true,
      source: sourceOfPerson(t.personKey, null), askedAt: t.startedAt, startedAt: t.startedAt, ...activityOf(t.agent, t.personKey),
      words: words || null, asker: admin ? { key: t.personKey, name: nameOfPerson(t.personKey) } : null, children: kids,
    }, t.agent);
  }
  function waiterRow(w) {
    const key = w.user || 'owner';
    const A = shownName(w.agent);
    const b = w.behind || {};
    let behind;
    if (b.kind === 'compaction') behind = `Waits for ${A} to finish tidying its memory`;
    else if (b.kind === 'consultation') behind = b.from && may(b.from) ? `Waits for ${A} to finish answering ${shownName(b.from)}` : `Waits for ${A} to finish answering another agent`;
    else if (admin && b.label) behind = `Starts when ${A} finishes "${clean(b.label, 80)}"`;
    else behind = `Waits for ${A} to finish its turn`;
    const own = vkey && key === vkey;
    const nm = own ? null : nameOfPerson(key);
    return row({
      id: `message-${w.agent}-${w.clientId || toMs(w.queuedAt) || w.position}`, kind: 'turn', agent: agentFor(w.agent),
      title: own ? `Your message to ${A}` : nm ? `${nm}'s message to ${A}` : `A message to ${A}`, state: 'queued', mine: true,
      source: sourceOfPerson(key, null), askedAt: toMs(w.queuedAt), queuedBehind: clean(behind, 160),
      words: w.text ? clean(w.text, WORDS_CHARS) : null, asker: admin ? { key, name: nameOfPerson(key) } : null,
    }, w.agent);
  }

  // ---- top level ----
  const rows = [];
  for (const r of byId.values()) {
    if (r.parentHandOff && byId.has(r.parentHandOff)) continue;   // it sits under its parent
    const key = personKeyOf(r);
    if (key) {
      if (hoTurn.has(r.id)) continue;   // it sits under the turn it was made in
      if (admin || key === vkey) rows.push(handOffRow(r));
      continue;   // another person's task is never shown to a member
    }
    if (mayHo(r)) rows.push(handOffRow(r));
  }
  for (const t of turns) rows.push(turnRow(t));
  for (const w of waiters) { const key = w.user || 'owner'; if (may(w.agent) && (admin || (vkey && key === vkey))) rows.push(waiterRow(w)); }
  const linkedHo = (id) => !!id && byId.has(id);
  for (const j of jobs) if (jobShown(j) && !linkedHo(j.handOff) && may(j.owner)) rows.push(jobRow(j));
  for (const r of research) {
    const st = RESEARCH_STATE[r.state || 'running'];
    if (!st || !may(r.agent)) continue;
    if (ENDED.has(st) && !recent(toMs(r.endedAt))) continue;
    rows.push(researchRow(r));
  }
  for (const w of workers) if (!claimed.has(w.id) && may(rootOf(w))) rows.push(workerRow(w));
  for (const c of consults) if (!claimedConsults.has(c.turnId) && may(c.agent) && may(c.from)) rows.push(consultRow(c));
  for (const q of queued) if (!claimedQueued.has(q.id) && may(q.to) && may(q.from)) rows.push(queuedConsultRow(q));

  // ---- waiting for you: questions, tool confirmations, approvals ----
  const runningHoPerson = (agent) => { const r = handOffs.find((o) => o.target === agent && o.state === 'running'); return r ? personKeyOf(r) : null; };
  const personOfAgent = (agent) => { const t = allTurns.find((x) => x.agent === agent); return t ? t.personKey : runningHoPerson(agent); };
  /** May this viewer see (and answer) a question of `agent`? adminOnly: admins only; forUser: that person only; a member: an agent
   *  they may access, and never another person's (the person of the turn or hand-off that is asking). */
  const mayAnswer = (q) => {
    if (q.adminOnly && !admin) return false;
    if (!admin && !may(q.agent)) return false;   // a member who lost access to the agent never sees its questions, even their own
    if (q.forUser) return !!vkey && q.forUser === vkey;
    if (admin) return true;
    const p = personOfAgent(q.agent);
    return !p || p === vkey;
  };
  const pendings = [];
  for (const q of questions) if (mayAnswer(q)) pendings.push({ kind: 'question', id: 'question-' + q.requestId, agent: q.agent, requestId: q.requestId, text: clean(q.question, 200) || 'A question for you', at: toMs(q.at), person: q.forUser || personOfAgent(q.agent) });
  for (const q of confirms) if (admin && mayAnswer(q)) pendings.push({ kind: 'approval', id: 'confirm-' + q.requestId, agent: q.agent, requestId: q.requestId, text: 'Allow a tool to run?', at: toMs(q.at), person: personOfAgent(q.agent) });
  for (const a of approvals) pendings.push({ kind: 'approval', id: 'approval-' + a.id, agent: a.agent, requestId: a.id, text: clean(a.summary, 200) || 'An action needs your approval', at: toMs(a.createdAt), person: null });
  pendings.sort((a, b) => (a.at || 0) - (b.at || 0));
  const RANK = { turn: 0, consult: 1, hand_off: 2 };
  const findRow = (agent) => {
    let best = null;
    const walk = (list, trail) => {
      for (const r of list) {
        const m = meta.get(r);
        const p = trail.concat([r]);
        if (m && m.agent === agent && r.state === 'working' && r.kind in RANK && (!best || RANK[r.kind] < RANK[best[best.length - 1].kind])) best = p;
        walk(r.children, p);
      }
    };
    walk(rows, []);
    return best;
  };
  for (const p of pendings) {
    const at = findRow(p.agent);
    if (at) {
      for (const r of at) {   // the row of the asking agent and every row above it wait for the person
        r.state = 'waiting_you';
        if (!r.question) { r.question = p.text; r.answerTarget = { agent: p.agent, requestId: p.requestId }; }
        r.eta = null;
      }
      continue;
    }
    rows.push(row({
      id: p.id, kind: p.kind, agent: agentFor(p.agent), title: p.text, state: 'waiting_you', question: p.text,
      answerTarget: { agent: p.agent, requestId: p.requestId }, mine: !!p.person && (admin || p.person === vkey),
      source: `asked by ${shownName(p.agent)}`, askedAt: p.at,
    }, p.agent));
  }

  // ---- helpers: counts and a parent's line from its newest working child ----
  const finish = (r) => {
    for (const c of r.children) finish(c);
    r.children.sort((a, b) => (b.startedAt || b.askedAt || 0) - (a.startedAt || a.askedAt || 0));
    r.helping = r.children.filter((c) => c.state === 'working' || c.state === 'waiting_you').length;
    if (!r.statusLine && (r.state === 'working' || r.state === 'waiting_you')) {
      const kid = r.children.filter((c) => (c.state === 'working' || c.state === 'waiting_you') && c.statusLine).sort((a, b) => (b.statusAt || 0) - (a.statusAt || 0))[0];
      if (kid) { r.statusLine = kid.statusLine; r.statusFrom = kid.statusFrom || kid.agent.display; r.statusAt = kid.statusAt; }
    }
  };
  for (const r of rows) finish(r);
  const when = (r) => r.endedAt || r.askedAt || r.startedAt || 0;
  rows.sort((a, b) => (Number(b.mine) - Number(a.mine)) || (when(b) - when(a)));

  // ---- coming up: scheduled runs due within 24 h ----
  const comingUp = [];
  for (const t of scheduled) {
    if (t.status !== 'active' || !may(t.agent)) continue;
    const due = toMs(t.nextRunAt);
    if (due == null || due < now || due > now + SCHEDULED_AHEAD_MS) continue;
    comingUp.push({ id: t.id, agent: agentFor(t.agent), title: admin ? clean(t.label, TITLE_CHARS) || 'scheduled task' : NEUTRAL.scheduled, dueAt: due, source: 'scheduled' });
  }
  comingUp.sort((a, b) => a.dueAt - b.dueAt);

  return { ok: true, v: 2, now, dayStart: dayStartFor(zoneFor(vkey || 'owner'), now), rows, comingUp };
}

// ---- version 3: projects -----------------------------------------------------------------------------------------------

const KIND_WORD = { hand_off: 'Task', job: 'Background job', research: 'Research', consult: 'Review', worker: 'Helper', scheduled: 'Scheduled' };
const LINE_LABEL = { waiting_you: 'Needs your answer:', working: 'Now:', queued: 'Not started:', done: 'Result:', failed: 'Failed:', stopped: 'Stopped:' };
const STATE_ORDER = ['waiting_you', 'working', 'queued', 'done', 'failed', 'stopped'];
const LATE_GRACE_MS = 5 * 60 * 1000;   // a project's ETA is late only 5 minutes after it
const PROJECT_TITLE_CHARS = 60;
const PROJECT_ID_RE = /^pj-[0-9a-f]{8}$/;
const QUESTION_CHARS = 2000;           // "Needs your answer:" shows the question in full

/** A title for the person: projects.cleanTitle (no "Resume:", no hand-off ids), at most 60 characters. */
function plainTitle(s) {
  try { return require('./projects').cleanTitle(s); } catch { return clean(s, PROJECT_TITLE_CHARS); }
}
/** When a scheduled task is due, in words for the person (in `tz`): "today 9:00 AM", "tomorrow 9:00 AM", "Wed 9:00 AM" within the
 *  week, else "Dec 3 9:00 AM". null when there is no time. */
function dueWords(due, tz, now) {
  if (!Number.isFinite(due)) return null;
  const zone = tz || 'UTC';
  const fmt = (o) => { try { return new Intl.DateTimeFormat('en-US', { timeZone: zone, ...o }).format(new Date(due)).replace(/\s+/g, ' ').trim(); } catch { return null; } };
  const time = fmt({ hour: 'numeric', minute: '2-digit' }) || new Date(due).toISOString().slice(11, 16);
  const days = Math.round((dayStartFor(zone, due) - dayStartFor(zone, now)) / 86400000);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  if (days > 1 && days < 7) return `${fmt({ weekday: 'short' })} ${time}`;
  return `${fmt({ month: 'short', day: 'numeric' })} ${time}`;
}
/** The first sentence of a report as the record holds it: headings, rules and empty lines skipped, bullets, bold and backticks
 *  stripped, then oneSentence. null when there is none. */
function firstSentenceOf(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  for (const l of stripQuietLine(text).split(/\r?\n/)) {
    if (!l.trim() || /^\s{0,3}#{1,6}\s/.test(l)) continue;
    let s = l.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s*/, '');
    s = s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/\*\*|`+/g, '').trim();
    if (/^[-=*_~|\s]*$/.test(s)) continue;
    return oneSentence(s);
  }
  return null;
}

/** The one plain sentence for what a research run is doing now (a capital, a full stop). Used by the Tasks view and, through
 *  lib/sdk-chat.js, by the research line above the chat: the same words on every screen. `run` holds stage, stageLabel, stageDone, stageTotal, level. */
function researchProgressWords(run) {
  const r = run || {};
  const stage = String(r.stage || '');
  const total = Math.max(0, Math.floor(Number(r.stageTotal) || 0));
  const done = Math.min(total || Infinity, Math.max(0, Math.floor(Number(r.stageDone) || 0)));
  const ofWords = (d, t) => (t > 0 ? `: ${d} of ${t}` : '');
  switch (stage) {
    case 'quick': {
      if (String(r.level || '') === 'thorough') return 'Searching quickly first.';
      if (total > 0) return `Searching: ${done} of ${total} ${total === 1 ? 'helper has' : 'helpers have'} reported.`;
      return 'Searching.';
    }
    case 'writing': return 'Writing the summary.';
    case 'summary': return 'Summing up the quick search.';
    case 'select': return 'Choosing the sources to read.';
    case 'fetch': return `Fetching sources${ofWords(done, total)}.`;
    case 'read': return `Reading sources${ofWords(done, total)}.`;
    case 'synthesis': return 'Putting the findings together.';
    case 'check': return 'Checking every figure against its source.';
    case 'challenge': return total > 0 ? `Review round ${Math.min(total, done + 1)} of ${total}.` : 'Reviewing the report.';
    case 'document': return 'Writing the report.';
    case 'lead': {
      const raw = String(r.stageLabel || '').replace(/\s+/g, ' ').trim();
      if (/^writing the document$/i.test(raw)) return 'Writing the report.';
      const m = /^(.*?)\s·\s(\d+) sources? opened(?:\s·.*)?$/.exec(raw);
      let step = (m ? m[1] : raw).trim();
      const n = m ? Number(m[2]) : null;
      const ls = /^lead step (\d+)(?: \(ceiling: [^)]*\))?$/i.exec(step);
      if (ls) step = /\(ceiling:/i.test(step) ? `step ${ls[1]}, wrapping up` : `step ${ls[1]}`;
      else if (/^lead: starting$/i.test(step) || !step) step = 'starting';
      step = step.replace(/[.\s]+$/, '');
      if (/^[A-Z][a-z]/.test(step)) step = step.charAt(0).toLowerCase() + step.slice(1);   // "Reading the page" -> "reading the page"; "AWS pricing" stays
      const opened = n === null ? '' : `, ${n} ${n === 1 ? 'source' : 'sources'} opened`;
      return `Lead researcher: ${step}${opened}.`;
    }
    default: return 'Researching.';
  }
}

/** A work item's title without the project's title in front of it ("Tasks view: build it" -> "Build it"); unchanged when nothing
 *  would be left or the title does not start with the project's. */
const GENERIC_PROJECT_WORDS = new Set(['task', 'tasks', 'job', 'jobs', 'research', 'work', 'project', 'projects', 'untitled', 'new', 'misc', 'general', 'other', 'test', 'todo', 'notes', 'stuff', 'chat']);
/** Only a project title with two or more words, or 8 or more characters, that is not a generic word may be stripped from a title. */
function prefixMayBeStripped(p) {
  const words = p.split(/\s+/).filter(Boolean);
  if (words.length === 1 && GENERIC_PROJECT_WORDS.has(words[0].toLowerCase().replace(/[^\w]/g, ''))) return false;
  return words.length >= 2 || p.length >= 8;
}

function withoutProjectPrefix(title, projectTitle) {
  const t = String(title || ''), p = String(projectTitle || '').trim();
  if (!p || !prefixMayBeStripped(p) || t.length <= p.length || t.slice(0, p.length).toLowerCase() !== p.toLowerCase()) return t;
  const rest = t.slice(p.length).replace(/^\s*(?::|\u2013|\u2014|-|\u00B7)\s+|^\s*(?::|\u2013|\u2014)\s*/, '');
  if (rest === t.slice(p.length) || rest.trim().length < 2) return t;
  return rest[0].toUpperCase() + rest.slice(1);
}

/** What a plain sentence never holds: a path, an id (ho-, st-, dr-, pj-, dp- or a job's 8 hex characters), a commit hash. */
const HIDDEN_WORDS = /(?:^|[\s("'`])(?:~|\.{1,2})?\/[\w.-]+|\b(?:ho|st|dr|pj|dp)-[0-9a-f]{8}\b/i;
/** A 7 to 40 character run of hex digits is a commit hash only with at least 2 digits and either 2 letters a-f or 8+ characters, and not a word followed by a number; all digits: 8 or more. */
const isHashWord = (w) => { const d = (w.match(/\d/g) || []).length; if (d === w.length) return w.length >= 8; return !/^[a-f]{3,}\d{1,4}$/i.test(w) && d >= 2 && (w.length - d >= 2 || w.length >= 8); };   // a word then a number (added2024, facade12) is not a hash
// a hex run named as one ("commit abcdef1", "revision", "tip", "sha", "hash", "rev") is always hidden, whatever its shape
const NAMED_HASH = /\b(?:commit|revision|rev|tip|sha|hash)\s+[0-9a-f]{7,40}\b/i;
const hasHiddenWords = (t) => HIDDEN_WORDS.test(t) || NAMED_HASH.test(String(t)) || (String(t).match(/\b[0-9a-f]{7,40}\b/gi) || []).some(isHashWord);

/** A project's one sentence from a hand-off's brief: the record's `brief` text, else <folder>/brief.md (a regular file, at most 4 KB).
 *  Headings and "From agent" lines skipped, ids and a leading "Resume:" stripped, one plain sentence of at most 200 characters. */
function briefSentence(r) {
  let text = typeof r.brief === 'string' ? r.brief : null;
  if (text == null && typeof r.folder === 'string' && r.folder) {
    try {
      const file = path.join(r.folder, 'brief.md');
      const st = fs.lstatSync(file);
      if (st.isFile() && st.size <= 4096 && fs.realpathSync(file) === path.join(fs.realpathSync(r.folder), 'brief.md')) text = fs.readFileSync(file, 'utf8');
    } catch { text = null; }
  }
  if (typeof text !== 'string') return null;
  const lines = text.slice(0, 4096).split(/\r?\n/).map((l) => l.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/\*\*|__|`+/g, '').replace(/\s+/g, ' ').trim());
  const sentenceOf = (t) => {
    t = t.replace(/^\s*resume:\s*(?:ho-[0-9a-f]{8}\b\s*)?/i, '').trim();   // a leading "Resume: <id>" marker is dropped; an id anywhere else hides the sentence
    return t && !hasHiddenWords(t) ? oneSentence(t, 200) : null;
  };
  // "FOR THE OWNER (plain): ..." is written for the person: its sentence (or, with nothing after the label, the next line) wins
  for (let i = 0; i < lines.length; i++) {
    const m = /^for the owner(?:\s*\(plain\))?\s*:\s*(.*)$/i.exec(lines[i]);
    if (!m) continue;
    let rest = m[1];
    if (!rest) { const next = lines.slice(i + 1).find((x) => x && !/^[-=*_~|\s]*$/.test(x)); rest = next || ''; }
    const got = rest ? sentenceOf(rest) : null;
    if (got) return got;
  }
  for (const t of lines) {
    if (!t || /^#{1,6}\s/.test(t) || /^from (?:agent|maestro)\b/i.test(t) || /^from\s+\S+\s*,/i.test(t) || /^[-=*_~|\s]*$/.test(t) || /^for the owner\b/i.test(t)) continue;
    const got = sentenceOf(t);
    if (got) return got;
  }
  return null;
}

/**
 * GET /api/tasks, version 3 (the contract: share/common/leads/beacon/tasks-view-2/contract-v3.md): the work grouped into the
 * projects people asked for, plus housekeeping (work with no project; admins only).
 * deps: every buildTasks source and helper, and projects() (lib/projects list), turnProject(agent) (the project of the agent's
 * running turn, lib/sdk-chat turnProjectOf), reportTurnOf(handOffRecord) (the turn id of the message holding its report, when known).
 */
function buildProjects({ viewer, deps }) {
  const answer = buildAll({ viewer, deps, forceAdmin: false });
  const admin = !!(deps.isAdmin || (viewer && viewer.isAdmin));
  if (admin) return answer;
  // A member's stop decision is made from ALL the open work of the project (an admin view of the same data), so hidden work
  // (helpers, jobs, research, consultations on agents they can't access) is never left running by a partial stop.
  let full;
  try { full = buildAll({ viewer, deps, forceAdmin: true }); } catch { full = null; }
  const mayName = (name) => { if (!name) return false; try { return !!deps.canAccessAgent(name); } catch { return false; } };
  const plans = new Map();
  for (const p of answer.projects) {
    if (String(p.id).startsWith('question-')) continue;
    const list = full && full._pieces ? full._pieces.get(p.id) : null;
    const fullP = full ? full.projects.find((x) => x.id === p.id) : null;
    const visibleIds = new Set((p.work || []).map((it) => it.id));
    let stop = p.stop || null;
    if (stop && stop.why === STOP_WHY.notYours) { for (const it of p.work || []) if (it.stoppable !== undefined) it.stoppable = false; continue; }   // never widened: only the person who asked (or an admin) stops
    if (list && list.length) {
      const blocked = list.find((x) => x.blocked);
      const hidden = list.some((x) => (x.agents || []).some((a) => a && !mayName(a)));
      if (blocked) stop = { can: false, why: visibleIds.has(blocked.itemId) ? (blocked.kind === 'worker' ? STOP_WHY.worker : blocked.kind === 'consult' ? STOP_WHY.consult : STOP_WHY.other) : STOP_WHY.other };
      else if (hidden) stop = { can: false, why: STOP_WHY.other };
      else stop = { can: true, what: stopWhat(list), n: list.length };
      plans.set(p.id, list);
    } else if (fullP && fullP.stop === undefined) stop = null;
    else if (stop && stop.can) stop = { can: false, why: STOP_WHY.other };   // no complete plan (the full build failed or lacks it): never a Stop
    if (stop) p.stop = stop; else delete p.stop;
    const ids = new Set((list || []).filter((x) => !x.blocked).map((x) => x.itemId));
    for (const it of p.work || []) if (it.stoppable !== undefined) it.stoppable = !!(stop && stop.can && ids.has(it.id));
  }
  Object.defineProperty(answer, '_pieces', { value: plans, enumerable: false, configurable: true });
  return answer;
}

function buildAll({ viewer, deps, forceAdmin = false }) {
  const now = deps.now();
  const admin = !!(forceAdmin || deps.isAdmin || (viewer && viewer.isAdmin));
  const vkey = viewer && viewer.key ? String(viewer.key) : null;
  // Records made on an owner turn with no account carry the key 'owner'; they belong to the install's owner account (the earliest
  // admin, lib/auth isOwner), which the caller says with viewer.isOwner. With no accounts at all the viewer's own key is 'owner'.
  const viewerOwner = !!(viewer && viewer.isOwner);
  const mine = (key) => !!vkey && !!key && (key === vkey || (key === 'owner' && viewerOwner));
  const may = (name) => { if (admin) return true; if (!name) return false; try { return !!deps.canAccessAgent(name); } catch { return false; } };
  const displayOf = (name) => { let d = null; try { d = deps.display ? deps.display(name) : null; } catch { d = null; } return d || name; };
  const iconOf = (name) => { let i = null; try { i = deps.icon ? deps.icon(name) : null; } catch { i = null; } return typeof i === 'string' && i ? i : null; };
  const agentFor = (name) => (name && may(name) ? { name, display: displayOf(name), icon: iconOf(name) } : { ...NOBODY, icon: null });
  const shownName = (name) => agentFor(name).display;
  const readStatus = deps.readStatus || readStatusFile;
  const statusCache = new Map();
  const statusOf = (r) => {
    if (!statusCache.has(r.id)) {
      let s = null;
      try { s = deps.handOffStatus ? deps.handOffStatus(r) : (r.folder ? readStatus(r.folder) : null); } catch { s = null; }
      statusCache.set(r.id, s && typeof s.text === 'string' ? s : null);
    }
    return statusCache.get(r.id);
  };
  const zoneFor = (key) => { try { return (deps.zoneFor && deps.zoneFor(key)) || 'UTC'; } catch { return 'UTC'; } };
  const nameOfPerson = (key) => { try { return (deps.personName && deps.personName(key)) || null; } catch { return null; } };
  const turnProject = (agent) => { try { const p = deps.turnProject ? deps.turnProject(agent) : null; return typeof p === 'string' && PROJECT_ID_RE.test(p) ? p : null; } catch { return null; } };
  let activity = new Map();
  try { const a = deps.activity ? deps.activity() : null; if (a instanceof Map) activity = a; else if (a && typeof a === 'object') activity = new Map(Object.entries(a)); } catch { activity = new Map(); }

  const handOffs = safeList(deps.handOffs).filter((r) => r && r.id);
  const jobs = safeList(deps.jobs).filter((j) => j && j.id);
  const scheduled = safeList(deps.scheduled).filter((t) => t && t.id);
  const workers = safeList(deps.workers).filter((w) => w && w.id && w.kind !== 'module-turn');
  const allTurns = safeList(deps.turns).filter((t) => t && t.turnId && t.agent);
  const research = safeList(deps.research).filter((r) => r && r.id);
  const consults = safeList(deps.consults).filter((c) => c && c.agent && c.turnId);
  const queued = safeList(deps.consultQueue).filter((q) => q && q.id && q.to);
  const questions = safeList(deps.questions).filter((q) => q && q.requestId && q.agent);
  const confirms = safeList(deps.toolConfirms).filter((q) => q && q.requestId && q.agent);
  const approvals = admin ? safeList(deps.approvals).filter((a) => a && a.id && a.agent) : [];
  const stored = new Map(safeList(deps.projects).filter((p) => p && typeof p.id === 'string' && PROJECT_ID_RE.test(p.id)).map((p) => [p.id, p]));
  const rootOf = (w) => { try { return (deps.workerRoot ? deps.workerRoot(w) : w.parent) || null; } catch { return null; } };

  const recent = (endedAt) => endedAt != null && now - endedAt <= RETAIN_MS;
  const isOpenHo = (r) => OPEN_HAND_OFF.has(r.state);
  const personKeyOf = (r) => (r.originPerson && r.originPerson.key) || (r.reportToOwner === true && r.ownerPersonKey ? String(r.ownerPersonKey) : null);

  // ---- rule 2: one item per resumed hand-off (continues, else a "Resume" topic joins the newest ended one of the same target and caller) ----
  // Only ever within one person and one project: both records have the same person key and the same project (both none counts as
  // the same). A `continues` whose target some newer hand-off already continues joins the newest of that chain (its head).
  const hoById = new Map(handOffs.map((r) => [r.id, r]));
  const createdOf = (r) => toMs(r.createdAt) || toMs(r.startedAt) || 0;
  const prevOf = new Map();   // newer id -> the id it continues
  const nextOf = new Map();   // older id -> the newer id that continues it
  const taken = new Set();    // ids some newer hand-off continues
  const chainHas = (id, other) => { for (let x = id, i = 0; x && i < 50; x = prevOf.get(x), i++) if (x === other) return true; return false; };
  const projectKeyOf = (r) => (typeof r.project === 'string' && r.project ? r.project : null);
  // one piece of work: the same project (a project is already checked against the person when work joins it, and a resume made in a
  // report turn records no person of its own); with no project on either, the same person
  const samePersonAndProject = (a, b) => {
    const pa = projectKeyOf(a), pb = projectKeyOf(b);
    if (pa || pb) return pa === pb;
    return personKeyOf(a) === personKeyOf(b);
  };
  const linkHo = (newer, older) => { prevOf.set(newer, older); nextOf.set(older, newer); taken.add(older); };
  for (const r of handOffs.slice().sort((a, b) => createdOf(a) - createdOf(b))) {
    const c = typeof r.continues === 'string' ? r.continues : null;
    if (c && c !== r.id && hoById.has(c)) {
      let head = c;
      for (let i = 0; i < 50 && nextOf.has(head); i++) head = nextOf.get(head);
      if (head !== r.id && !taken.has(head) && !chainHas(head, r.id) && samePersonAndProject(r, hoById.get(c)) && samePersonAndProject(r, hoById.get(head))) { linkHo(r.id, head); continue; }
      continue;   // a continues it may not follow: its own item (never the Resume guess either)
    }
    if (!/^\s*resume\b/i.test(String(r.topic || ''))) continue;
    let best = null;
    for (const o of handOffs) {
      if (o.id === r.id || taken.has(o.id) || isOpenHo(o) || o.target !== r.target || o.caller !== r.caller) continue;
      if (!samePersonAndProject(r, o)) continue;
      const e = toMs(o.endedAt);
      if (e == null || createdOf(o) > createdOf(r) || chainHas(o.id, r.id)) continue;
      if (!best || e > toMs(best.endedAt)) best = o;
    }
    if (best) linkHo(r.id, best.id);
  }
  const chains = [];             // each: [newest, ..., oldest]
  const chainOf = new Map();     // any hand-off id -> its chain
  for (const r of handOffs) {
    if (taken.has(r.id)) continue;
    const chain = [r];
    for (let x = prevOf.get(r.id), i = 0; x && i < 50; x = prevOf.get(x), i++) chain.push(hoById.get(x));
    chains.push(chain);
    for (const x of chain) chainOf.set(x.id, chain);
  }
  chains.sort((a, b) => createdOf(a[a.length - 1]) - createdOf(b[b.length - 1]));

  // ---- liveness of each open hand-off (decision A): the newest record of a chain is the one that runs ----
  const liveOfChain = new Map();   // chain -> { live, lastSignAt }
  const staleHo = new Set();       // ids of open records that are no longer running
  const turnRunningFor = (agent) => { if (activity.has(agent)) return true; try { return !!(deps.turnActive && deps.turnActive(agent)); } catch { return false; } };
  for (const chain of chains) {
    const r = chain[0];
    if (!isOpenHo(r) || r.state === 'queued' || r.state === 'waiting_plan') continue;
    const ids = new Set(chain.map((x) => x.id));
    let turnHandOff;
    if (deps.handOffOfTurn) { try { const h = deps.handOffOfTurn(r.target) || null; turnHandOff = h && ids.has(h) ? r.id : h; } catch { turnHandOff = undefined; } }
    let continuation = false;
    if (r.state === 'waiting') {
      try { continuation = deps.hasContinuation ? !!deps.hasContinuation(r.id) : deps.handOffNext ? !!deps.handOffNext(r) : false; } catch { continuation = true; }
    }
    let lastTurnEndAt = null;
    try { lastTurnEndAt = deps.lastTurnEnd ? toMs(deps.lastTurnEnd(r.target)) : null; } catch { lastTurnEndAt = null; }
    const st = statusOf(r);
    const lv = handOffLive(r, {
      turnRunning: turnRunningFor(r.target), turnHandOff,
      jobRunning: jobs.some((j) => JOB_STATE[j.status] === 'working' && ids.has(j.handOff)),
      continuation, statusMtime: st ? toMs(st.mtimeMs) : null, lastTurnEndAt,
    }, now);
    liveOfChain.set(chain, lv);
    if (!lv.live) for (const x of chain) staleHo.add(x.id);
  }

  // ---- rule 1: grouping ----
  const groups = new Map();      // project id -> group
  function groupFor(id, seed) {
    if (groups.has(id)) return groups.get(id);
    const g = { id, store: stored.get(id) || null, seed: seed || {}, items: [], hoRecords: [], leadTurn: null, helpers: new Set() };
    groups.set(id, g);
    return g;
  }
  const seedOfHo = (r) => ({ title: r.topic, what: r.summary || null, lead: r.caller, person: r.originPerson || (personKeyOf(r) ? { key: personKeyOf(r) } : null), at: createdOf(r) });
  const derivedKeys = new Map();   // person key | asked at | caller -> derived id
  const chainGroup = new Map();
  function groupOfChain(chain, depth = 0) {
    if (chainGroup.has(chain)) return chainGroup.get(chain);
    chainGroup.set(chain, null);   // a loop of parents ends here
    let g = null;
    const oldest = chain[chain.length - 1];
    const pj = (chain.find((x) => typeof x.project === 'string' && PROJECT_ID_RE.test(x.project)) || {}).project;
    if (pj) g = groupFor(pj, seedOfHo(oldest));
    // the call said project "none": housekeeping; no project is derived or inherited from its parent
    else if (chain.some((x) => x.noProject === true)) return null;
    if (!g && depth < 10) {
      const parent = (chain.find((x) => x.parentHandOff && chainOf.has(x.parentHandOff)) || {}).parentHandOff;
      if (parent) g = groupOfChain(chainOf.get(parent), depth + 1);
    }
    if (!g) {
      const withPerson = chain.slice().reverse().find((x) => x.originPerson && x.originPerson.key);
      if (withPerson) {
        const op = withPerson.originPerson;
        const key = `${op.key}|${toMs(op.at) != null ? toMs(op.at) : ''}|${withPerson.caller || ''}`;
        if (!derivedKeys.has(key)) derivedKeys.set(key, 'dp-' + oldest.id);
        g = groupFor(derivedKeys.get(key), seedOfHo(withPerson));
      }
    }
    chainGroup.set(chain, g);
    return g;
  }
  const groupOfHoId = (id) => (id && chainOf.has(id) ? groupOfChain(chainOf.get(id)) : null);
  const groupOfPj = (pj, seed) => (typeof pj === 'string' && PROJECT_ID_RE.test(pj) ? groupFor(pj, seed) : null);
  for (const chain of chains) groupOfChain(chain);

  // ---- progress ----
  const activityOf = (agent, personKey) => {
    const a = activity.get(agent);
    if (!a || !a.text || !may(agent)) return { line: null, lineAt: null };
    let text = clean(a.text, LINE_CHARS);
    if (text === 'replying to you' && personKey && personKey !== vkey) text = 'replying';
    return { line: text ? text[0].toUpperCase() + text.slice(1) : null, lineAt: toMs(a.at) };
  };
  const nextText = (n) => (!n ? null : n.kind === 'task' ? 'Waiting for its next scheduled check' : n.kind === 'job' ? 'Waiting for a background job to finish' : null);
  const queuedBehindHo = (r) => {   // the words of a queued project's line (buildTasks has its own, pinned by its tests)
    if (isResumingAfterRestart(r)) return RESUMING_WORDS;
    const T = shownName(r.target);
    const busy = handOffs.find((o) => o.id !== r.id && o.target === r.target && o.state === 'running' && !staleHo.has(o.id));
    if (busy) {
      const topicOk = may(busy.target) && (admin || mine(personKeyOf(busy)));
      return clean(topicOk ? `waits for \u201C${clean(plainTitle(busy.topic) || busy.topic, 80)}\u201D to finish.` : `waits for ${T} to finish another task.`, 160);
    }
    if (activity.has(r.target)) return clean(`waits for ${T} to finish its turn.`, 160);
    return clean(`waits for ${T} to be free.`, 160);
  };

  // ---- items ----
  const meta = new WeakMap();   // item -> { agent (real name), eta, startedAt, open, started, order }
  function item(fields, m) {
    const it = { id: '', kind: '', agent: { ...NOBODY, icon: null }, state: 'working', title: '', line: null, lineAt: null, endedAt: null, dueAt: null, resumed: 0, ...fields };
    meta.set(it, { agent: null, eta: null, startedAt: null, started: false, ...m });
    return it;
  }
  function hoItem(chain, ownProject) {
    const r = chain[0];
    const oldest = chain[chain.length - 1];
    const see = may(r.target);
    const lv = liveOfChain.get(chain);
    const gone = !!lv && !lv.live;   // the record says running, nothing says so: shown as stopped (the record itself is not changed)
    const state = gone ? 'stopped' : HAND_OFF_STATE[r.state] || 'queued';
    const readable = see && (admin || ownProject || mine(personKeyOf(r)));
    const s = readable ? statusOf(r) : null;
    let line = null, lineAt = null;
    if (s) { line = pickStatusLine(s.text); lineAt = line ? toMs(s.mtimeMs) : null; }
    if (state === 'done' && readable) { const f = firstSentenceOf(r.result); if (f) { line = f; lineAt = toMs(r.endedAt); } }
    else if (state === 'failed') { line = (readable ? oneSentence(r.error) : null) || 'It ended with an error.'; lineAt = toMs(r.endedAt); }
    else if (gone) { line = noLongerRunning(lv.lastSignAt, zoneFor(personKeyOf(r) || vkey), now); lineAt = lv.lastSignAt; }
    else if (state === 'stopped' && !line) { line = r.state === 'interrupted' ? (r.report && r.report.cause === 'plan' ? 'Stopped while waiting for the plan to reset.' : 'Interrupted by a restart.') : null; lineAt = toMs(r.endedAt); }
    else if (state === 'queued') { line = queuedBehindHo(r); lineAt = null; }
    else if (readable && r.state === 'waiting_plan') { line = planWaitWords(r, zoneFor(personKeyOf(r) || vkey), now); lineAt = toMs(r.planWait && r.planWait.since); }
    else if (!line && readable && r.state === 'waiting') {
      let n = null;
      try { n = deps.handOffNext ? deps.handOffNext(r) : null; } catch { n = null; }
      line = nextText(n);
      lineAt = line ? Math.max(...[r.startedAt, r.createdAt].map(toMs).filter((x) => x != null), 0) || null : null;
    }
    const eta = readable && s && isOpenHo(r) && !gone ? etaFromStatus({ text: s.text, mtimeMs: s.mtimeMs, tz: zoneFor(personKeyOf(r)), now, done: false }) : null;
    const named = admin || ownProject || mine(personKeyOf(r));
    return item({
      id: oldest.id, kind: KIND_WORD.hand_off, agent: agentFor(r.target), state,
      title: named ? plainTitle(oldest.topic) || plainTitle(r.topic) || 'Task' : NEUTRAL.hand_off,
      line, lineAt, endedAt: gone ? lv.lastSignAt : ENDED.has(state) ? toMs(r.endedAt) : null, resumed: chain.length - 1,
    }, { agent: r.target, eta, startedAt: toMs(r.startedAt) || createdOf(r), started: chain.some((x) => toMs(x.startedAt) != null) || chain.length > 1, record: r });
  }
  function jobItem(j) {
    const state = JOB_STATE[j.status] || 'done';
    let out = null;
    // no job output lines for members (raw output can hold paths and commands)
    if (admin && !forceAdmin) { try { out = deps.jobLine ? deps.jobLine(j) : null; } catch { out = null; } }
    let line = out && out.line ? clean(out.line, LINE_CHARS) : null, lineAt = line ? toMs(out.mtimeMs) : null;
    if (state === 'failed') { line = jobReason(j, admin); lineAt = toMs(j.endedAt); }
    return item({
      id: j.id, kind: KIND_WORD.job, agent: agentFor(j.owner), state, title: admin ? clean(j.name, TITLE_CHARS) || 'job' : NEUTRAL.job,
      line, lineAt, endedAt: ENDED.has(state) ? toMs(j.endedAt) : null,
    }, { agent: j.owner, eta: state === 'working' ? jobEta({ job: j, jobs, now }) : null, startedAt: toMs(j.startedAt), started: true, job: j });
  }
  function workerItem(w) {
    const root = rootOf(w) || w.parent || '';
    return item({ id: w.id, kind: KIND_WORD.worker, agent: agentFor(root), state: 'working', title: admin ? clean(w.label, TITLE_CHARS) || 'worker' : NEUTRAL.worker },
      { agent: root, startedAt: toMs(w.createdAt), started: true });
  }
  function researchItem(r) {
    const state = RESEARCH_STATE[r.state || 'running'] || 'working';
    const label = clean(r.stageLabel, LINE_CHARS);
    let line = label ? (admin ? researchProgressWords(r) : 'Researching.') : null, lineAt = label ? toMs(r.stageAt) : null;
    if (state === 'failed') { line = (admin ? oneSentence(r.error) : null) || 'The research run failed.'; lineAt = toMs(r.endedAt); }
    return item({
      id: r.id, kind: KIND_WORD.research, agent: agentFor(r.agent), state, title: admin ? clean(r.question, TITLE_CHARS) || 'research' : NEUTRAL.research,
      line, lineAt, endedAt: ENDED.has(state) ? toMs(r.endedAt) : null,
    }, { agent: r.agent, startedAt: toMs(r.startedAt), started: true, research: r });
  }
  function consultItem(c) {
    const a = activityOf(c.agent, null);
    return item({ id: 'consult-' + c.turnId, kind: KIND_WORD.consult, agent: agentFor(c.agent), state: 'working', title: admin ? clean(c.text, TITLE_CHARS) || 'A consultation' : NEUTRAL.consult, ...a },
      { agent: c.agent, startedAt: toMs(c.startedAt), started: true });
  }
  function queuedConsultItem(q) {
    return item({ id: 'consult-' + q.id, kind: KIND_WORD.consult, agent: agentFor(q.to), state: 'queued', title: admin ? clean(q.prompt, TITLE_CHARS) || 'A consultation' : NEUTRAL.consult,
      line: clean(`Waits for ${shownName(q.to)} to finish its turn`, 160) }, { agent: q.to, startedAt: toMs(q.ts) });
  }
  function scheduledItem(t, due) {
    return item({ id: t.id, kind: KIND_WORD.scheduled, agent: agentFor(t.agent), state: 'queued', title: admin ? clean(t.label, TITLE_CHARS) || 'scheduled task' : NEUTRAL.scheduled, dueAt: due },
      { agent: t.agent, scheduled: true });
  }

  const groupPersonKey = (g) => {
    if (g.store && g.store.person && g.store.person.key) return String(g.store.person.key);
    const p = g.seed.person;
    return p && p.key ? String(p.key) : null;
  };
  const ownGroup = (g) => !!g && mine(groupPersonKey(g));
  const housekeeping = [];
  const place = (g, it) => { if (g) g.items.push(it); else housekeeping.push(it); };

  for (const chain of chains) {
    const r = chain[0];
    const lv = liveOfChain.get(chain);
    if (lv && !lv.live ? !recent(lv.lastSignAt) : !(isOpenHo(r) || recent(toMs(r.endedAt)))) continue;   // a hand-off no longer running ends at its last sign of life
    const g = groupOfChain(chain);
    if (g) {
      for (const x of chain) g.hoRecords.push(x);
      // a member: a hand-off in their own project shows even when its agent is no longer theirs ("Another agent", no line)
      if (admin || ownGroup(g) || (may(r.caller) && may(r.target))) g.items.push(hoItem(chain, ownGroup(g)));
    } else if (admin) housekeeping.push(hoItem(chain, false));
  }
  for (const j of jobs) {
    if (!(JOB_STATE[j.status] === 'working' || recent(toMs(j.endedAt))) || !may(j.owner)) continue;
    // noProject: the call said project "none" (housekeeping; never inherited from its hand-off)
    place(j.noProject === true ? null : groupOfPj(j.project, { title: j.name, lead: j.owner, at: toMs(j.startedAt) }) || groupOfHoId(j.handOff), jobItem(j));
  }
  for (const w of workers) {
    if (!may(rootOf(w))) continue;
    place(w.noProject === true ? null : groupOfPj(w.project, { title: w.label, lead: rootOf(w), at: toMs(w.createdAt) }) || groupOfHoId(w.handOff), workerItem(w));
  }
  for (const r of research) {
    const st = RESEARCH_STATE[r.state || 'running'];
    if (!st || !may(r.agent) || (ENDED.has(st) && !recent(toMs(r.endedAt)))) continue;
    place(r.noProject === true ? null : groupOfPj(r.project, { title: r.question, lead: r.agent, at: toMs(r.startedAt) }), researchItem(r));
  }
  // decision D: a task waiting for a future time is neither queued nor working: it goes to the Scheduled list (an admin sees every
  // one the view can read, a member those of their own projects). One due now or overdue still counts in its project as before; the
  // 24-hour window is for housekeeping only.
  const laterTasks = [];   // [{ t, due, g }]
  for (const t of scheduled) {
    if (t.status !== 'active' || !may(t.agent)) continue;
    const due = toMs(t.nextRunAt);
    const g = t.noProject === true ? null : groupOfPj(t.project, { title: t.label, lead: t.agent }) || groupOfHoId(t.handOff);
    if (due != null && due > now) { laterTasks.push({ t, due, g }); if (g) (g.laterItems || (g.laterItems = [])).push(scheduledItem(t, due)); continue; }
    if (g) { g.items.push(scheduledItem(t, due)); continue; }
    if (due == null || due < now || due > now + SCHEDULED_AHEAD_MS) continue;
    housekeeping.push(scheduledItem(t, due));
  }
  for (const c of consults) {
    if (!may(c.agent)) continue;
    const g = groupOfPj(turnProject(c.agent), { title: c.text, lead: c.parentAgent || c.from });
    if (g) g.items.push(consultItem(c));
    else if (may(c.from)) housekeeping.push(consultItem(c));
  }
  for (const q of queued) {
    if (!may(q.to)) continue;
    const g = groupOfPj(q.project, { title: q.prompt, lead: q.from });
    if (g) g.items.push(queuedConsultItem(q));
    else if (may(q.from)) housekeeping.push(queuedConsultItem(q));
  }
  // decision C: work outside any project is not hidden from an admin: every live working item and every queued one (not a scheduled
  // task) is its own row, built as a one-item group so it counts, opens and stops like a project. Ended ones stay in housekeeping.
  if (admin) {
    const kept = [];
    for (const it of housekeeping) {
      const m = meta.get(it);
      if ((it.state === 'working' || it.state === 'queued') && !m.scheduled) {
        const g = groupFor('solo-' + it.id, { title: it.title, what: (m.record && m.record.summary) || null, lead: m.agent, at: m.startedAt });
        g.solo = true; g.items.push(it);
      } else kept.push(it);
    }
    housekeeping.length = 0; housekeeping.push(...kept);
  }
  // a stored project with no work listed now still shows while the lead's word (state, result) is recent
  for (const id of stored.keys()) groupFor(id, {});
  // running turns: the lead's own turn on a project makes it "working"; another agent's turn on it counts as helping
  const leadOf = (g) => (g.store && g.store.lead) || g.seed.lead || null;
  for (const agent of activity.keys()) {
    const pj = turnProject(agent);
    if (!pj || !groups.has(pj)) continue;
    const g = groupFor(pj, { lead: agent });
    if (agent === leadOf(g)) {
      const t = allTurns.find((x) => x.agent === agent);
      g.leadTurn = { agent, ...activityOf(agent, t ? t.personKey : null), startedAt: t ? t.startedAt : toMs((activity.get(agent) || {}).at) };
    } else g.helpers.add(agent);
  }

  // ---- questions and approvals waiting for the person (buildTasks' rules) ----
  const runningHoPerson = (agent) => { const r = handOffs.find((o) => o.target === agent && o.state === 'running'); return r ? personKeyOf(r) : null; };
  const personOfAgent = (agent) => { const t = allTurns.find((x) => x.agent === agent); return t ? t.personKey : runningHoPerson(agent); };
  const mayAnswer = (q) => {
    if (q.adminOnly && !admin) return false;
    if (!admin && !may(q.agent)) return false;
    if (q.forUser) return mine(q.forUser);
    if (admin) return true;
    const p = personOfAgent(q.agent);
    return !p || mine(p);
  };
  const pendings = [];
  // person: whom the question is for (q.forUser, else the person of the asking agent's turn or running hand-off)
  for (const q of questions) if (mayAnswer(q)) pendings.push({ agent: q.agent, requestId: q.requestId, text: clean(q.question, QUESTION_CHARS) || 'A question for you', at: toMs(q.at), person: q.forUser || personOfAgent(q.agent) || null });
  for (const q of confirms) if (admin && mayAnswer(q)) pendings.push({ agent: q.agent, requestId: q.requestId, text: 'Allow a tool to run?', at: toMs(q.at), person: q.forUser || personOfAgent(q.agent) || null });
  for (const a of approvals) pendings.push({ agent: a.agent, requestId: a.id, text: clean(a.summary, QUESTION_CHARS) || 'An action needs your approval', at: toMs(a.createdAt), person: null });
  pendings.sort((a, b) => (a.at || 0) - (b.at || 0));
  const pendingOf = new Map();   // group -> the oldest pending question in it
  const unplaced = [];           // questions that belong to no project: each still shows, as its own "Waiting for you" row
  const openItem = (it) => !ENDED.has(it.state) && !meta.get(it).scheduled;
  const hasRunningTurn = (agent) => activity.has(agent) || allTurns.some((x) => x.agent === agent) || consults.some((c) => c.agent === agent);
  for (const p of pendings) {
    // 1. the asking agent's running turn: its project, or none (a typed or hub-started turn with no project: never a guess);
    // 2. no running turn: a project of that agent whose person is the question's person; else none
    let g = null;
    if (hasRunningTurn(p.agent)) {
      const tp = turnProject(p.agent);
      g = tp && groups.has(tp) ? groups.get(tp) : null;
    } else {
      const cands = [...groups.values()].filter((x) => ((leadOf(x) === p.agent && (x.leadTurn || x.items.some(openItem))) || x.items.some((it) => openItem(it) && meta.get(it).agent === p.agent))
        && groupPersonKey(x) === (p.person || null));
      cands.sort((a, b) => Number(!!b.leadTurn && leadOf(b) === p.agent) - Number(!!a.leadTurn && leadOf(a) === p.agent));
      g = cands[0] || null;
    }
    if (!g) { unplaced.push(p); continue; }
    if (!pendingOf.has(g)) pendingOf.set(g, p);
    if (g) for (const it of g.items) if (it.state === 'working' && meta.get(it).agent === p.agent) { it.state = 'waiting_you'; it.line = p.text; it.lineAt = p.at; }
  }

  // ---- roll-up (rule 3), result (rule 4), ETA (rule 5) ----
  const newest = (list, f) => list.slice().sort((a, b) => (f(b) || 0) - (f(a) || 0))[0] || null;
  const chatLink = (agent) => (agent && may(agent) ? { kind: 'chat', agent, turnId: null, requestId: null } : null);
  const refLink = (kind, ref) => (ref && ref.agent && may(ref.agent) ? { kind, agent: ref.agent, turnId: ref.turnId || null, requestId: null } : null);
  /** A done project always has a result sentence: the lead's own result; else the first sentence of the newest report of an ended
   *  hand-off or research run; else "The answer is in the chat with {Lead}." The link is that report's turn when known, else the
   *  lead's chat as a report link (the row then has "Read the report →"). */
  function resultOf(g) {
    const st = g.store;
    const lead = leadOf(g);
    const leadReport = lead && may(lead) ? { kind: 'report', agent: lead, turnId: null, requestId: null } : null;
    if (st && st.result && st.result.text) return { text: st.result.text, at: toMs(st.result.at) || toMs(st.updatedAt), link: refLink('report', st.result.ref) || leadReport };
    const cands = [];
    for (const r of g.hoRecords) {
      if (r.state !== 'done' || !may(r.target)) continue;
      const text = firstSentenceOf(r.result);
      if (text) cands.push({ text, at: toMs(r.endedAt), ho: r });
    }
    for (const it of g.items) {
      const run = meta.get(it).research;
      if (!run || it.state !== 'done') continue;
      const text = firstSentenceOf(typeof run.reportHead === 'string' ? run.reportHead : typeof run.report === 'string' ? run.report : run.result);
      if (text) cands.push({ text, at: toMs(run.endedAt), ho: null });
    }
    const best = newest(cands, (c) => c.at);
    if (best && best.ho) {
      const r = best.ho;
      let turnId = null;
      try { turnId = deps.reportTurnOf ? deps.reportTurnOf(r) || null : null; } catch { turnId = null; }
      // a viewer who may not see the caller gets the lead's chat
      return { text: best.text, at: best.at, link: may(r.caller) ? { kind: 'report', agent: r.caller, turnId, requestId: null } : leadReport };
    }
    if (best) return { text: best.text, at: best.at, link: leadReport };
    return { text: `The answer is in the chat with ${shownName(lead)}.`, at: null, link: leadReport };
  }
  function describe(g) {
    const st = g.store;
    const firstWithSummary = g.items.map((it) => meta.get(it).record).find((r) => r && r.summary);
    let what = (st && st.summary) || g.seed.what || (firstWithSummary ? firstWithSummary.summary : null) || null;
    if (!what && (admin || ownGroup(g))) {
      const oldestHo = g.hoRecords.slice().sort((x, y) => createdOf(x) - createdOf(y))[0];
      what = oldestHo ? briefSentence(oldestHo) : null;
    }
    const titleSrc = (st && st.title) || g.seed.title || (firstWithSummary && firstWithSummary.topic) || '';
    const projectTitle = plainTitle(titleSrc) || (!titleSrc && (admin || ownGroup(g)) ? plainTitle(what) : '') || 'Untitled';
    return { what, projectTitle };
  }
  function project(g) {
    const st = g.store;
    const leadName = leadOf(g);
    const items = g.items;
    const open = items.filter(openItem);
    const working = items.filter((it) => it.state === 'working' || it.state === 'waiting_you');
    const ended = items.filter((it) => ENDED.has(it.state));
    const pend = pendingOf.get(g) || null;
    let set = st && st.state ? st.state : null;
    // decision B: the lead's word "working" counts only while something in the project is live (a working part, a running lead turn);
    // otherwise the state comes from its parts. With no parts at all it holds for STALE_MS after the lead's last update, then "stopped".
    let goneNoParts = false;
    if (set === 'working' && !working.length && !g.leadTurn) {
      if (items.length) set = null;
      else {
        const upd = toMs(st.updatedAt);
        if (upd != null && now - upd <= STALE_MS) { /* just said: still live */ }
        else if ((g.laterItems && g.laterItems.length) || upd == null) return null;   // only a task for a later time (the Scheduled list shows it), or no time to say
        else goneNoParts = true;
      }
    }
    let state, line = null, lineAt = null, link = null, waitingSince = null, resultDone = false;
    const nowLine = () => {
      const w = newest(working.filter((it) => it.line), (it) => it.lineAt);
      if (w) return { text: w.line, at: w.lineAt };
      if (g.leadTurn && g.leadTurn.line) return { text: g.leadTurn.line, at: g.leadTurn.lineAt };
      return { text: null, at: null };
    };
    if (set === 'waiting_you' || pend) {   // a question waiting in the project always shows, whatever state the lead stored
      state = 'waiting_you';
      // a live question comes first (its words and its link); the lead's stored decision only while the lead said waiting_you
      const d = !pend && set === 'waiting_you' && st.decision && st.decision.text ? st.decision : null;
      if (d) { line = { label: LINE_LABEL.waiting_you, text: d.text }; lineAt = toMs(d.at) || toMs(st.updatedAt); waitingSince = lineAt; link = refLink('question', d.ref) || (chatLink(leadName) && { ...chatLink(leadName), kind: 'question' }); }   // always "Go to the question →" (the lead's chat when the decision names no message)
      else if (pend) { line = { label: LINE_LABEL.waiting_you, text: pend.text }; lineAt = pend.at; waitingSince = pend.at; link = { kind: 'question', agent: pend.agent, turnId: null, requestId: pend.requestId }; }
      else { line = { label: LINE_LABEL.waiting_you, text: 'A decision is waiting in the chat.' }; lineAt = toMs(st.updatedAt); waitingSince = lineAt; link = chatLink(leadName) && { ...chatLink(leadName), kind: 'question' }; }
    } else if (goneNoParts) {
      state = 'stopped';
      line = { label: LINE_LABEL.stopped, text: 'No longer running.' }; lineAt = toMs(st.updatedAt);
    } else if (set === 'working' || (!set && (working.length || g.leadTurn))) {
      state = 'working';
      const n = nowLine();
      line = { label: LINE_LABEL.working, text: n.text }; lineAt = n.at;
    } else if (!set && open.length && open.every((it) => it.state === 'queued')) {
      state = 'queued';
      const q = newest(open, (it) => meta.get(it).startedAt);
      line = { label: LINE_LABEL.queued, text: q ? q.line : null }; lineAt = q ? q.lineAt : null;
    } else if (!set && items.some((it) => meta.get(it).scheduled)) {
      // a pending scheduled task: not started yet (even after ended parts), never done
      state = 'queued';
      const dues = items.filter((it) => meta.get(it).scheduled && it.dueAt != null).map((it) => it.dueAt);
      const when = dues.length ? dueWords(Math.min(...dues), zoneFor(vkey || 'owner'), now) : null;
      line = { label: LINE_LABEL.queued, text: when ? `Waits for its scheduled time ${when}` : 'Waits for its scheduled time' };
    } else {
      const last = newest(ended, (it) => it.endedAt);
      // a stored result with no state, nothing open (the branches above) and no lead turn running: done
      resultDone = !set && !!(st && st.result && st.result.text) && !g.leadTurn;
      state = set || (resultDone ? 'done' : last ? last.state : null);
      if (!state) return null;   // nothing in it and no word from the lead: not listed
      if (state === 'done') { const r = resultOf(g); line = { label: LINE_LABEL.done, text: r.text }; lineAt = r.at; link = r.link; }
      else if (state === 'failed') {
        const f = st && set === 'failed' && st.result && st.result.text ? { line: st.result.text, lineAt: toMs(st.updatedAt) } : newest(ended.filter((it) => it.state === 'failed'), (it) => it.endedAt);
        line = { label: LINE_LABEL.failed, text: (f && f.line) || 'It ended with an error.' }; lineAt = f ? f.lineAt : null; link = chatLink(leadName);
      } else {
        const s = st && set === 'stopped' && st.result && st.result.text ? { line: st.result.text, lineAt: toMs(st.updatedAt) } : newest(ended.filter((it) => it.state === 'stopped'), (it) => it.endedAt);
        // no word from the lead: say who stopped it (recorded by the Stop), never "Stopped: Stopped."
        const sb = st && st.stoppedBy && typeof st.stoppedBy.key === 'string' && st.stoppedBy.key ? st.stoppedBy : null;
        const byWords = sb ? (mine(sb.key) ? 'by you.' : `by ${nameOfPerson(sb.key) || 'someone else'}.`) : 'Stopped before it finished.';
        // the lead's own words first; then who stopped it (a piece's last progress line, e.g. "Measuring the pipes", never reads as why it stopped)
        const leadSaid = st && set === 'stopped' && st.result && st.result.text;
        line = { label: LINE_LABEL.stopped, text: leadSaid ? s.line : sb ? byWords : (s && s.line) || byWords };
        lineAt = leadSaid ? s.lineAt : sb && Number.isFinite(sb.at) ? sb.at : s ? s.lineAt : null;
      }
    }
    const lastEnd = Math.max(0, ...ended.map((it) => it.endedAt || 0)) || null;
    const endedAt = !ENDED.has(state) ? null : set ? toMs(st.updatedAt) || lastEnd
      : resultDone ? Math.max(lastEnd || 0, toMs(st.result.at) || toMs(st.updatedAt) || 0) || null
      : lastEnd || (st ? toMs(st.updatedAt) : null);
    if (endedAt != null && !recent(endedAt)) return null;   // rule 8: an ended project shows for 7 days
    // rule 5: the latest ETA of its open parts or the lead's own
    let eta = null;
    if (state === 'working') {
      const ats = open.map((it) => meta.get(it).eta).filter((e) => e && e.at != null).map((e) => e.at);
      if (st && Number.isFinite(st.eta)) ats.push(st.eta);
      if (ats.length) { const at = Math.max(...ats); eta = { at, late: now > at + LATE_GRACE_MS }; }
    }
    const others = new Set();
    for (const it of working) { const a = meta.get(it).agent; if (a && a !== leadName) others.add(a); }
    for (const a of g.helpers) if (a !== leadName) others.add(a);
    const who = [];
    const addWho = (d) => { if (d && !who.includes(d)) who.push(d); };
    addWho(shownName(leadName));
    for (const it of items) addWho(it.agent.display);
    for (const a of g.helpers) addWho(shownName(a));
    const pk = groupPersonKey(g);
    const sp = st && st.person ? st.person : null;
    const seedP = g.seed.person || null;
    const pWords = sp ? sp.words : seedP ? seedP.text || seedP.words : null;
    const pAt = sp ? toMs(sp.at) : seedP ? toMs(seedP.at) : null;
    const person = pk && (admin || mine(pk))
      ? { name: (seedP && seedP.name) || nameOfPerson(pk) || null, words: pWords ? String(pWords).slice(0, WORDS_CHARS) : null, at: pAt, own: mine(pk) }
      : null;
    const { what, projectTitle } = describe(g);
    // a work item's title is its own: "Tasks view: build the projects page" under "Tasks view" is "Build the projects page"
    for (const it of items) it.title = withoutProjectPrefix(it.title, projectTitle);
    const starts = items.map((it) => meta.get(it).startedAt).filter((x) => x != null);
    // work: newest first inside each state
    const stamp = (it) => it.endedAt || it.lineAt || meta.get(it).startedAt || it.dueAt || 0;
    const work = items.slice().sort((a, b) => (STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state)) || (stamp(b) - stamp(a)));
    // a waiting row: who asked (the agent whose turn set the decision, else the lead), the question in full, when, in which turn
    let ask = null;
    if (state === 'waiting_you') {
      const sd = !pend && set === 'waiting_you' && st && st.decision && st.decision.text ? st.decision : null;
      const askerName = pend ? pend.agent : sd && sd.ref && sd.ref.agent ? sd.ref.agent : leadName;
      const askedAt = pend ? pend.at : sd ? lineAt : waitingSince;
      const lastWork = Math.max(0, ...items.map((it) => Math.max(it.lineAt || 0, meta.get(it).startedAt || 0)));
      const active = Math.max(askedAt || 0, st ? toMs(st.updatedAt) || 0 : 0, lastWork);
      ask = {
        asker: askerName && may(askerName) ? askerName : null, askerName: shownName(askerName),
        question: pend ? pend.text : sd ? sd.text : 'A decision is waiting in the chat.',
        askedAt: askedAt != null ? new Date(askedAt).toISOString() : null,
        turnId: sd && sd.ref && sd.ref.turnId ? sd.ref.turnId : null,
        older: !pend && active > 0 && now - active >= OLDER_MS,
      };
      // kind and requestId stay for the pages that read them; agent is always the asker, never the lead when they differ
      ask.link = askerName && may(askerName) ? { kind: 'question', agent: askerName, at: ask.askedAt, turnId: ask.turnId, requestId: pend ? pend.requestId || null : null } : null;
    }
    return {
      id: g.id, title: projectTitle,
      what,
      lead: agentFor(ask ? ask.asker : leadName),
      helping: others.size, state, line, lineAt: lineAt || null, eta,
      waitingSince: state === 'waiting_you' ? waitingSince || null : null,
      startedAt: (st && toMs(st.createdAt)) || (starts.length ? Math.min(...starts) : null) || g.seed.at || null,
      endedAt, person, who, link: link || null, work: g.solo ? [] : work,
      ...(ask || {}),   // asker, askerName, question, askedAt, turnId, older, and the link to the question (the asker's chat)
    };
  }

  const projects = [];
  for (const g of groups.values()) {
    // rule 7: a member sees only the projects they asked for
    if (!admin && !ownGroup(g)) continue;
    const p = project(g);
    if (p) projects.push(p);
  }
  // pieces[projectId]: what a stop would act on (never part of the answer; stopProject reads it)
  const pieces = new Map();
  for (const p of projects) {
    const g = groups.get(p.id);
    if (!g) continue;
    const open = g.items.filter((it) => !ENDED.has(it.state));
    const list = [];
    // a task waiting for a later time is not a row of the project, but stopping the project that still has work going cancels it too
    for (const it of open.length ? open.concat(g.laterItems || []) : open) {
      const m = meta.get(it);
      const r = m.record, run = m.research;
      const agents = [r && r.caller, m.agent, ...(r ? [r.target] : [])].filter((a) => typeof a === 'string' && a);
      if (it.kind === KIND_WORD.hand_off && r && isOpenHo(r)) list.push({ kind: 'hand_off', id: r.id, itemId: it.id, agents: [...new Set(agents)], caller: r.caller, label: 'task' });
      else if (it.kind === KIND_WORD.job && OPEN_JOB.has(m.job && m.job.status)) list.push({ kind: 'job', id: it.id, itemId: it.id, agents: [...new Set(agents)], label: 'background job' });
      else if (it.kind === KIND_WORD.research && run && run.state === 'running') list.push({ kind: 'research', id: it.id, itemId: it.id, agents: [...new Set(agents)], label: 'research run' });
      else if (it.kind === KIND_WORD.scheduled && m.scheduled) list.push({ kind: 'scheduled', id: it.id, itemId: it.id, agents: [...new Set(agents)], label: 'scheduled task' });
      else list.push({ kind: it.kind === KIND_WORD.worker ? 'worker' : it.kind === KIND_WORD.consult ? 'consult' : 'other', id: it.id, itemId: it.id, agents: [...new Set(agents)], label: null, blocked: true });
      it.stoppable = !list[list.length - 1].blocked;
    }
    if (!open.length) continue;
    const blocked = list.find((x) => x.blocked);
    if (!admin && !ownGroup(g)) p.stop = { can: false, why: STOP_WHY.notYours };
    else if (blocked) p.stop = { can: false, why: blocked.kind === 'worker' ? STOP_WHY.worker : blocked.kind === 'consult' ? STOP_WHY.consult : STOP_WHY.other };
    else p.stop = { can: true, what: stopWhat(list), n: list.length };
    pieces.set(p.id, list);
  }
  // a question that belongs to no project still waits for the person: it is never left out of the list
  for (const p of unplaced) {
    const A = shownName(p.agent);
    projects.push({
      id: 'question-' + p.requestId, title: clean(`A question from ${A}`, PROJECT_TITLE_CHARS), what: null, lead: agentFor(p.agent), helping: 0,
      state: 'waiting_you', line: { label: LINE_LABEL.waiting_you, text: p.text }, lineAt: p.at, eta: null, waitingSince: p.at,
      startedAt: p.at, endedAt: null, person: null, who: [A], link: { kind: 'question', agent: p.agent, turnId: null, requestId: p.requestId }, work: [],
    });
  }
  const when = (p) => p.endedAt || p.lineAt || p.startedAt || 0;
  projects.sort((a, b) => when(b) - when(a));
  const hk = admin ? housekeeping.sort((a, b) => (b.endedAt || b.lineAt || meta.get(b).startedAt || b.dueAt || 0) - (a.endedAt || a.lineAt || meta.get(a).startedAt || a.dueAt || 0)) : [];
  // the Scheduled list: tasks waiting for a later time (decision D). An admin: all of them; a member: those of their own projects.
  const tzV = zoneFor(vkey || 'owner');
  const scheduledRows = laterTasks.filter((x) => admin || (x.g && ownGroup(x.g))).sort((a, b) => a.due - b.due).map(({ t, due, g }) => ({
    id: t.id, kind: KIND_WORD.scheduled, title: admin ? clean(t.label, TITLE_CHARS) || 'scheduled task' : NEUTRAL.scheduled,   // a member never gets a task's name (as for jobs and workers)
   
    project: g && !g.solo ? describe(g).projectTitle : null, agent: agentFor(t.agent), dueAt: due, when: dueWords(due, tzV, now), repeats: !!t.type && t.type !== 'once',
  }));
  const answer = { ok: true, v: 3, now, dayStart: dayStartFor(tzV, now), projects, scheduled: scheduledRows, housekeeping: hk };
  Object.defineProperty(answer, '_pieces', { value: pieces, enumerable: false, configurable: true });
  return answer;
}

const STOP_WHY = {
  notYours: 'Only an administrator or the person who asked can stop it.',
  worker: 'A temporary helper is still working on it, and that can\u2019t be stopped from here.',
  consult: 'A consultation is in progress, and that can\u2019t be stopped from here.',
  other: 'Some of the work in it can\u2019t be stopped from here.',
  nothing: 'Nothing in it is still going.',
};
/** "This stops 2 tasks and 1 background job that are still going." from the pieces (label per kind). */
function stopWhat(list) {
  const count = new Map();
  for (const x of list) count.set(x.label, (count.get(x.label) || 0) + 1);
  const parts = [...count].map(([label, n]) => (n === 1 ? `1 ${label}` : `${n} ${label}s`));
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] || 'nothing';
  return `This stops ${text} that ${list.length === 1 ? 'is' : 'are'} still going.`;
}

/**
 * POST /api/tasks/stop: stops what is open in one project, for this viewer. The project is worked out again here (never the page's
 * word). deps (as buildProjects) plus stopHandOff({ caller, id }), stopJob(id), stopResearch(id, { by }) -> { ok, error? },
 * stopScheduled(id): only the existing cancel paths. -> { status, body }.
 *   403 { error }  the viewer may not stop it (a member: not their project, or one they can't see)
 *   409 { error }  nothing is open, or a piece can't be stopped from here (the why)
 *   200 { ok: true, stopped: [{ id, kind }], failed: [{ id, kind, why }] }
 */
function stopProject({ viewer, deps, id }) {
  const admin = !!(deps.isAdmin || (viewer && viewer.isAdmin));
  let answer;
  try { answer = buildProjects({ viewer, deps }); } catch { return { status: 500, body: { error: 'Could not look at the work just now.' } }; }
  const p = typeof id === 'string' ? answer.projects.find((x) => x.id === id) : null;
  if (!p) return admin ? { status: 404, body: { error: 'No such project.' } } : { status: 403, body: { error: STOP_WHY.notYours } };
  if (!p.stop) return { status: 409, body: { error: STOP_WHY.nothing } };
  if (!p.stop.can) return { status: p.stop.why === STOP_WHY.notYours ? 403 : 409, body: { error: p.stop.why } };
  const plan = answer._pieces && answer._pieces.get(id);
  if (!plan || !plan.length) return { status: 409, body: { error: STOP_WHY.other } };   // a Stop is only ever carried out from a complete plan
  const stopped = [], failed = [];
  for (const x of plan) {
    let why = null;
    try {
      if (x.kind === 'hand_off') { if (!deps.stopHandOff) throw new Error('no way to stop it here'); deps.stopHandOff({ caller: x.caller, id: x.id }); }
      else if (x.kind === 'job') { if (!deps.stopJob) throw new Error('no way to stop it here'); deps.stopJob(x.id); }
      else if (x.kind === 'research') {
        if (!deps.stopResearch) throw new Error('no way to stop it here');
        const r = deps.stopResearch(x.id, { by: 'person' });
        if (r && r.ok === false) throw new Error(r.error || 'It could not be stopped.');
      } else if (x.kind === 'scheduled') { if (!deps.stopScheduled) throw new Error('no way to stop it here'); deps.stopScheduled(x.id); }
    } catch (e) { why = clean(e && e.message, 160) || 'It could not be stopped.'; }
    if (why) failed.push({ id: x.id, kind: x.kind, why }); else stopped.push({ id: x.id, kind: x.kind });
  }
  // who stopped it, for the project's line afterwards (a project with no store entry is simply not marked)
  try { if (deps.markStopped && typeof (viewer && viewer.key) === 'string' && viewer.key) deps.markStopped(id, viewer.key.slice(0, 80)); } catch { /* not marked */ }
  return { status: 200, body: { ok: true, stopped, failed } };
}

/**
 * notNeeded({ viewer, deps, id }): the person says a waiting question needs no answer. The project is worked out again for this
 * viewer (the Tasks view's own visibility: an admin any, a member their own, only agents they may see); waiting_you is cleared
 * and decision.dismissedAt recorded. -> { status, body }: 200 { ok:true } | 404 unknown | 403 not theirs.
 */
function notNeeded({ viewer, deps, id }) {
  const admin = !!(deps.isAdmin || (viewer && viewer.isAdmin));
  const pid = typeof id === 'string' ? id : '';
  const store = deps.projectStore && typeof deps.projectStore === 'function' ? deps.projectStore() : null;
  if (!store || !pid || !store.has(pid)) return { status: 404, body: { error: 'No such project.' } };
  let answer;
  try { answer = buildProjects({ viewer, deps }); } catch { return { status: 500, body: { error: 'Could not look at the work just now.' } }; }
  if (!answer.projects.some((x) => x.id === pid)) return admin ? { status: 404, body: { error: 'No such project.' } } : { status: 403, body: { error: 'That is not yours.' } };
  const p = store.get(pid);
  if (!p || p.state !== 'waiting_you') return { status: 200, body: { ok: true } };   // nothing waiting on the stored word: nothing to clear
  const d = p && p.decision && p.decision.text ? { ...p.decision, dismissedAt: Date.now() } : p && p.decision;
  const fields = { state: null };
  if (d) fields.decision = d;
  if (!store.update(pid, fields)) return { status: 500, body: { error: 'Could not save that just now.' } };
  return { status: 200, body: { ok: true } };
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
    turns: () => sdk.personTurnsNow(),
    workerRoot: (v) => {
      let parent = v && v.parent ? String(v.parent) : null;
      for (let i = 0; i < 5 && parent; i++) { const pv = tw.getVirtual(parent); if (!pv) break; parent = pv.parent ? String(pv.parent) : null; }
      return parent;
    },
    scheduled: () => sdk.getScheduledTasks().list('@owner', { includeDone: false }),
    research: () => sdk.researchTaskRuns(),
    consults: () => sdk.consultTurnsNow(),
    consultQueue: () => sdk.consultQueueNow(),
    questions: () => sdk.pendingQuestionsNow(),
    toolConfirms: () => sdk.pendingToolConfirmsNow(),
    approvals: () => sdk.pendingApprovalsNow(),
    ownerWaiters: () => sdk.ownerWaitersNow(),
    activity: () => sdk.agentActivityNow(),
    // version 3 (projects): the projects themselves, and the project each record serves where the plain rows above leave it out
    projects: () => require('./projects').getProjects().list(),
    jobsWithProject: () => { const runner = sdk.getJobRunner(); return runner.tasksRows().map((j) => withProject(j, runner.jobs.get(j.id))); },
    researchWithProject: () => { const runner = sdk.getResearchRunner(); return sdk.researchTaskRuns().map((r) => withProject(r, runner.get(r.id))); },
    scheduledWithProject: () => { const st = sdk.getScheduledTasks(); return st.list('@owner', { includeDone: false }).map((t) => withProject(t, st.tasks.get(t.id))); },
  };
}
/** A plain row with the project id of its record added (only an id of the right shape), noProject when the call said "none", and a
 *  research run's report start (reportHead: the result of a done project). */
function withProject(row, rec) {
  const pj = rec && typeof rec.project === 'string' && /^pj-[0-9a-f]{8}$/.test(rec.project) ? rec.project : null;
  const out = pj ? { ...row, project: pj } : { ...row };
  if (rec && rec.noProject === true) out.noProject = true;
  if (rec && typeof rec.reportHead === 'string' && rec.reportHead) out.reportHead = rec.reportHead;
  return out;
}

let _notifier = null;
/** What the Tasks view lists, as one string: it changes when an item starts, ends or changes state, a question or approval comes or
 *  goes, a consultation is queued, starts or ends, or a person's message waits. A STATUS.md or output line that changes is left to
 *  the page's 30 s refresh (no event for it). */
function realSignature() {
  const s = realSources();
  const ids = (list, f) => safeList(list).map(f).sort().join(',');
  return [
    ids(s.handOffs, (r) => `${r.id}:${r.state}`), ids(s.jobs, (j) => `${j.id}:${j.status}`), ids(s.workers, (w) => w.id),
    ids(s.turns, (t) => t.turnId), ids(s.research, (r) => `${r.id}:${r.state}`), ids(s.consults, (c) => c.turnId), ids(s.consultQueue, (q) => q.id),
    ids(s.questions, (q) => q.requestId), ids(s.toolConfirms, (q) => q.requestId), ids(s.approvals, (a) => a.id), ids(s.ownerWaiters, (w) => `${w.agent}:${w.clientId}:${w.position}`),
    ids(s.projects, (p) => `${p.id}:${p.state}:${p.updatedAt}`),
  ].join('|');
}
function getNotifier() {
  if (_notifier) return _notifier;
  _notifier = createNotifier({ publish: (type, data, opts) => require('./hub-events').events.publish(type, data, opts), signature: realSignature });
  return _notifier;
}
/** Called after every hand-off or job save, every worker change (sdk-chat backgroundRecheck), every turn start and end, every
 *  ask_user question asked or answered, every approval asked or resolved, every consultation queued, started or finished, and every
 *  change of the people's waiting messages. Never throws. */
function poke(reason) { try { getNotifier().poke(reason); } catch {} }

/** The real deps for one viewer. agents: the roster now; canAccess(name): this viewer's rule. */
function realDeps({ agents, isAdmin, canAccess, now = Date.now }) {
  const s = realSources();
  const sdk = require('./sdk-chat');
  const names = new Map((agents || []).map((a) => [a.name, a.display || a.name]));
  const icons = new Map((agents || []).map((a) => [a.name, typeof a.icon === 'string' && a.icon ? a.icon : null]));
  const tz = require('./timezone');
  // 'owner' is the key of records made on an owner turn with no account: with accounts it is the owner account (the earliest admin)
  const personName = (key) => {
    try {
      const a = require('./auth').getAuth();
      let u = null;
      if (key === 'owner') u = a.hasUsers() ? a.admins().slice().sort((x, y) => String(x.createdAt || '').localeCompare(String(y.createdAt || '')))[0] || null : null;
      else if (key) u = a.getUser(key);
      return u && u.name ? String(u.name) : null;
    } catch { return null; }
  };
  return {
    ...s, isAdmin: !!isAdmin, canAccessAgent: canAccess, now,
    display: (n) => names.get(n) || n,
    icon: (n) => icons.get(n) || null,
    personName,
    zoneFor: (key) => { try { return key && key !== 'owner' ? tz.zoneForUser(key) : tz.hubZone(); } catch { return 'UTC'; } },
    readStatus: readStatusFile,
    // STATUS.md through the hand-offs' own safe reader (opened through the open folder, never a link, one link only, 64 KB at most);
    // where the system has no /proc/self/fd the plain reader (a regular file, never a link, inside the folder) does it
    handOffStatus: (r) => { const runner = sdk.getHandOffRunner(); return runner.procFd ? runner.statusWithTime(r.id) : readStatusFile(r.folder); },
    // liveness of a hand-off (decision A): a running turn of its target, the hand-off that turn belongs to, what it still has to come
    turnActive: (agent) => { try { return !!sdk.turnActive(agent); } catch { return false; } },
    handOffOfTurn: (agent) => { try { return sdk.handOffOfTurn(agent) || null; } catch { return undefined; } },
    hasContinuation: (id) => { try { return !!sdk.getHandOffRunner().hasContinuation(id); } catch { return true; } },
    handOffNext: (r) => { try { return r && r.state === 'waiting' ? sdk.getHandOffRunner().nextStepOf(r.id) || null : null; } catch { return null; } },
    jobLine: (j) => sdk.getJobRunner().lastLine(j.id),
    // version 3 (buildProjects): the same sources with each record's project, and the project of each running turn
    jobs: s.jobsWithProject, research: s.researchWithProject, scheduled: s.scheduledWithProject,
    turnProject: (agent) => sdk.turnProjectOf(agent),
    // stopping (POST /api/tasks/stop): the existing cancel paths only
    stopHandOff: ({ caller, id }) => sdk.getHandOffRunner().cancel({ caller, id }),
    stopJob: (id) => sdk.getJobRunner().cancel(id),
    stopResearch: (id, opts) => sdk.getResearchRunner().stop(id, opts),
    stopScheduled: (id) => sdk.getScheduledTasks().action(id, '@owner', 'cancel'),
    projectStore: () => require('./projects').getProjects(),
    markStopped: (id, key) => { try { require('./projects').getProjects().update(id, { stoppedBy: { key, at: Date.now() } }); } catch { /* no store entry: not marked */ } },
  };
}

module.exports = { researchProgressWords, withoutProjectPrefix, hasHiddenWords, buildTasks, buildProjects, stopProject, notNeeded, briefSentence, firstSentenceOf, dueWords, withProject, KIND_WORD, LINE_LABEL, createNotifier, resolveOrigin, parseEtaLine, etaFromStatus, jobEta, stripRunNumber, readStatusFile, nextWallTime, poke, getNotifier, realDeps, pickStatusLine, dayStartFor, oneSentence, jobReason, RETAIN_MS, DONE_WINDOW_MS, NEUTRAL, STALE_MS, handOffLive, noLongerRunning, sinceWords, planWaitWords, RESUMING_WORDS };
