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

const RETAIN_MS = 7 * 24 * 3600 * 1000;       // an ended hand-off, job or research run stays listed this long (research keeps 24 h itself)
const DONE_WINDOW_MS = RETAIN_MS;              // the older name
const SCHEDULED_AHEAD_MS = 24 * 3600 * 1000;  // an unlinked scheduled task shows when it is due within this
const STATUS_MAX_BYTES = 64 * 1024;
const WORDS_CHARS = 200;
const MIN_RUNS = 3;
const OPEN_HAND_OFF = new Set(['queued', 'running', 'waiting']);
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

const HAND_OFF_STATE = { queued: 'queued', running: 'working', waiting: 'working', done: 'done', failed: 'failed', cancelled: 'stopped', interrupted: 'stopped' };
const JOB_STATE = { running: 'working', stopping: 'working', cancelling: 'working', finished: 'done', failed: 'failed', timed_out: 'failed', lost: 'failed', cancelled: 'stopped' };
const RESEARCH_STATE = { running: 'working', delivering: 'working', delivered: 'done', failed: 'failed', stopped: 'stopped' };
const ENDED = new Set(['done', 'failed', 'stopped']);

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
  const workers = safeList(deps.workers).filter((w) => w && w.id);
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
      statusLine: label ? (admin ? label : 'Researching') : null, statusAt: label ? toMs(r.stageAt) : null,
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
    if (s) { statusLine = pickStatusLine(s.text); statusAt = statusLine ? toMs(s.mtimeMs) : null; }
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
  };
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
  const personName = (key) => { try { const u = key && key !== 'owner' ? require('./auth').getAuth().getUser(key) : null; return u && u.name ? String(u.name) : null; } catch { return null; } };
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
    handOffNext: (r) => { try { return r && r.state === 'waiting' ? sdk.getHandOffRunner().nextStepOf(r.id) || null : null; } catch { return null; } },
    jobLine: (j) => sdk.getJobRunner().lastLine(j.id),
  };
}

module.exports = { buildTasks, createNotifier, resolveOrigin, parseEtaLine, etaFromStatus, jobEta, stripRunNumber, readStatusFile, nextWallTime, poke, getNotifier, realDeps, pickStatusLine, dayStartFor, oneSentence, jobReason, RETAIN_MS, DONE_WINDOW_MS, NEUTRAL };
