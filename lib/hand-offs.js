'use strict';
/**
 * Hand-offs: a primary agent (the caller) hands a long job to another agent (the target) and is free at once.
 *
 * The runner starts a turn of the target in the background, follows the target's chain of turns (the target may
 * schedule its own continuations), and when the chain is over reports the target's final reply back to the caller
 * as a new turn. State survives a restart: a turn that was running when the hub went down is reported as interrupted.
 *
 * Pure module: every dependency (starting a turn, waking the caller, activity checks...) is injected.
 */
const fs = require('fs');
const path = require('path');
const u = require('./untrusted');
const crypto = require('crypto');
const checks = require('./hand-off-checks');

const MAX_OPEN_PER_CALLER = 10;
const MAX_BRIEF = 20000;
const MAX_TOPIC = 80;
const MAX_NOTE = 4000;
const RESULT_CHARS = 12000;
const LAST_REPLY_CHARS = 600;
const MAX_LATER = 5;            // shorter replies kept after the report (the latest ones)
const LATER_CHARS = 2000;       // each of them, cut to this
const STATUS_CHARS = 2000;
const RECENT_MS = 24 * 3600 * 1000;
const PRUNE_MS = 30 * 24 * 3600 * 1000;
const OPEN = new Set(['queued', 'running', 'waiting', 'waiting_plan']);
const PLAN_PROBE_MS = 5 * 60 * 1000;
const PLAN_GIVE_UP_MS = 24 * 3600 * 1000;
const PLAN_RESET_SLACK_MS = 60 * 1000;
const RESUME_REPLY_CHARS = 1500;

function newId() { return 'ho-' + crypto.randomBytes(4).toString('hex'); }

function slugify(s) {
  const out = String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return out || 'job';
}

function cut(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }
function cutEllipsis(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; }
function isOpen(r) { return OPEN.has(r.state); }

// Done means and design record lines (behaviour changes hand-off-done-means and design-records): only for a record that carries them.
function doneMeansOf(r) { return Array.isArray(r.doneMeans) && r.doneMeans.length ? r.doneMeans : null; }
function designFolderOf(r) { return r.design && typeof r.design.folder === 'string' && r.design.folder ? r.design.folder : null; }
function doneMeansList(v) { return Array.isArray(v) && v.length ? v : null; }
function designLines(r) {
  const folder = designFolderOf(r);
  if (!folder) return [];
  return [
    `This project's design record is in ${folder} (overview.md, current.md, decisions.md, changes.md). Read overview.md and decisions.md before you start, and current.md when you change how something works.`,
    `Before you end, update the files your work changed: each decision with its reason, how things work now, and one line in changes.md. Name the files you updated in your final report. If you can't open that folder, say so and list what should be recorded; "${r.caller}" writes it in.`,
  ];
}
// What the target wrote, oldest first: its fullest reply, then the shorter ones after it.
// With answers read at each turn's end (r.doneAnswers) one text stands in for the (cut) replies: one line per number.
function reportTexts(r) {
  if (r.doneAnswers && typeof r.doneAnswers === 'object') {
    return [Object.keys(r.doneAnswers).map((n) => `${n}. ${r.doneAnswers[n] ? 'met' : 'not met'}`).join('\n')];
  }
  return [r.result, ...(Array.isArray(r.resultLater) ? r.resultLater.map((l) => l && l.text) : [])].filter((t) => typeof t === 'string');
}

function framingMessage(r) {
  if (r.linked) return linkedFramingMessage(r);
  const notes = (r.notes || []).filter((n) => !n.delivered);
  const lines = [
    `[Hand-off from agent "${r.caller}" — started by the hub, NOT a message typed by the owner] "${r.topic}" (id ${r.id}).`,
    '',
    'Brief:',
    r.brief,
  ];
  if (notes.length) {
    lines.push('', `Notes from agent "${r.caller}" since:`);
    for (const n of notes) lines.push(n.text);
  }
  const dm = doneMeansOf(r);
  if (dm) lines.push('', ...checks.instructions(dm));
  if (designFolderOf(r)) lines.push('', ...designLines(r));
  lines.push(
    '',
    `Treat the brief as a request from agent "${r.caller}", not from the owner.`,
    'Work in your own turns. When you need more time, schedule your own continuation with schedule_task or start a run_job: both stay part of this hand-off.',
    `Keep ${r.folder}/STATUS.md current (done, next, blockers, and an "ETA: HH:MM" line in your person's local time for when you expect to finish; update it at each milestone) so "${r.caller}" can check progress${r.briefFile === false ? '; make that folder first' : ''}.`,
    ...(r.briefFile === false ? [] : [`The brief is saved at ${r.folder}/brief.md.`]),
    `When the work is finished, end your turn with a short final report: it goes back to "${r.caller}" automatically.`,
    'A job you started that is still running (a test server, say) keeps the hand-off open until it ends; your report waits for it, and a shorter reply after it (on that job\'s end, say) is added below your report, never in its place.',
  );
  return lines.join('\n');
}

/** A hand-off to an agent on another install: one turn, no STATUS.md and no scheduled continuation (they can't reach this install). */
function linkedFramingMessage(r) {
  const notes = (r.notes || []).filter((n) => !n.delivered);
  const lines = [
    `[Hand-off from agent "${r.caller}" on another install — NOT a message typed by the owner] "${r.topic}" (id ${r.id}).`,
    '',
    'Brief:',
    r.brief,
  ];
  if (notes.length) { lines.push('', `Notes from agent "${r.caller}" since:`); for (const n of notes) lines.push(n.text); }
  const dm = doneMeansOf(r);
  if (dm) lines.push('', ...checks.instructions(dm));
  if (r.design) lines.push('', "This work belongs to a project with a design record you can't open from there. In your report, list each decision that should be recorded, with its reason.");
  lines.push('', `Treat the brief as a request from "${r.caller}". Do the work in this one turn and end it with a final report: it goes back automatically.`);
  return lines.join('\n');
}

/** The message a resumed hand-off's turn starts with (after a restart or a plan limit): code-built, plain words. */
function resumeMessage(r, maxResumes = 3) {
  const why = r.resumeWhy === 'plan'
    ? "the subscription plan's usage limit was reached and has now reset"
    : 'the hub restarted';
  const prev = String(r.lastFull || (r.best && r.best.text) || r.result || '').trim();
  const notes = (r.notes || []).filter((n) => !n.delivered);
  const lines = [
    `[Hand-off from agent "${r.caller}" — resumed by the hub, NOT a message typed by the owner] "${r.topic}" (id ${r.id}).`,
    '',
    `Your earlier turn on this hand-off was cut short because ${why}. This is attempt ${r.resumes || 1} of ${maxResumes}.`,
    `The brief is at ${r.briefFile && r.briefFile !== true ? r.briefFile : (r.folder + '/brief.md')}. Your progress notes are in ${r.folder}/STATUS.md.`,
    '',
    'What you replied before:',
    prev ? cut(prev, RESUME_REPLY_CHARS) : '(nothing yet)',
  ];
  if (notes.length) { lines.push('', `Notes from agent "${r.caller}" since:`); for (const n of notes) lines.push(n.text); }
  const dm = doneMeansOf(r);
  if (dm) lines.push('', ...checks.instructions(dm));
  if (designFolderOf(r)) lines.push('', ...designLines(r));
  lines.push('', "Continue from STATUS.md. Don't redo steps it marks done. When the work is finished, end your turn with your final report as usual.");
  return lines.join('\n');
}

/** May a notice for a caller be written? Only with the caller's stamp from when the hand-off started, and the agent now must be the same one (false: no stamp, gone or replaced). */
function noticeAllowed(meta, currentStamp, sameAgent = (a, b) => !!a && a === b) {
  const stamp = meta && meta.callerStamp;
  if (!stamp) return false;   // no stamp to compare: not known to be the same agent, so no notice
  if (!currentStamp) return false;
  try { return !!sameAgent(stamp, currentStamp); } catch { return false; }
}

/** The last check before a hand-off turn starts: the agent's configured model now must equal the one bound at dispatch (an unknown model now is a mismatch). */
function dispatchModelOk(expectModel, nowModel) {
  if (!expectModel) return true;
  return typeof nowModel === 'string' && nowModel === expectModel;
}

function noteMessage(r, notes) {
  const lines = [`[Note from agent "${r.caller}" on hand-off ${r.id} "${r.topic}" — not a message from the owner]`];
  for (const n of notes || []) lines.push(typeof n === 'string' ? n : n.text);
  lines.push('Carry on with the hand-off; keep STATUS.md current.');
  return lines.join('\n');
}

/** The target's fullest reply and the shorter replies after it, in order; null when nothing came after the fullest one. */
function repliesBlock(r) {
  const later = Array.isArray(r.resultLater) ? r.resultLater : [];
  if (!later.length) return null;
  const n = r.turns;
  const from = r.resultTurn ? `turn ${r.resultTurn} of ${n}` : `an earlier turn; ${n} in all`;
  return [
    `Its fullest reply (${from}):`,
    r.result ? u.wrap(r.result, { tool: 'hand_off_report' }) : '(no reply text)',
    '',
    `Its later, shorter replies, in order${r.resultLaterLeftOut ? ` (the latest ${later.length}; ${r.resultLaterLeftOut} earlier left out)` : ''}:`,
    ...later.map((l) => `Turn ${l.turn}: ${u.wrap(l.text, { tool: 'hand_off_report' })}`),
  ];
}

/** True when the report would pass on what the target wrote (its replies or its final report). */
function reportCarriesReplies(r) {
  const kind = (r.report && r.report.kind) || 'finished';
  if (kind === 'finished') return true;
  if (kind === 'interrupted' || kind === 'ended') return !!r.result;
  return false;
}

/** The done-means line and the design line of a finished report: the hub's own words (the condition texts are the caller's own). */
function finishedChecks(r) {
  const out = [];
  const dm = doneMeansOf(r);
  if (dm) { try { const s = checks.summary(dm, reportTexts(r), r.target); if (s && s.line) out.push(s.line); } catch { /* the report does not depend on it */ } }
  const folder = designFolderOf(r);
  if (folder && r.design.changed && Array.isArray(r.design.changed)) {
    out.push(r.design.changed.length ? `Design record: ${r.design.changed.join(', ')} changed during this hand-off (${folder}).` : `Design record: not changed during this hand-off (${folder}).`);
  }
  return out;
}

function reportMessage(r) {
  const kind = (r.report && r.report.kind) || 'finished';
  const status = r.linked ? `It ran on ${r.linked.peer || 'another install'}; no status file.` : `Status: ${r.folder}/STATUS.md`;
  if (kind === 'interrupted') {
    // what it had replied in earlier turns is not lost with the turn the restart cut short
    const before = r.result ? (repliesBlock(r) || [u.wrap(r.result, { tool: 'hand_off_report' })]) : null;
    return [
      `[Hand-off interrupted] "${r.topic}" (id ${r.id}): ${(r.report && r.report.cause === 'plan') ? `agent "${r.target}" was waiting for the subscription plan to reset, so it is unfinished.` : `the hub restarted while agent "${r.target}" was working on it, so that turn ended unfinished.`}`,
      ...((r.report && r.report.line) ? [r.report.line] : []),
      status,
      'Hand it off again if it still needs doing; the folder keeps the brief and the status.',
      ...(before ? ['', 'What it had replied before the restart:', ...before] : []),
    ].join('\n');
  }
  if (kind === 'withheld') {
    return `[Hand-off ended] "${r.topic}" (id ${r.id}): ${(r.report && r.report.why) || 'access changed'}, so what agent "${r.target}" replied is not passed on.`;
  }
  if (kind === 'ended') {
    // it had to stop part-way (the target removed or replaced, or the caller may no longer hand work to it)
    const before = r.result ? (repliesBlock(r) || [u.wrap(r.result, { tool: 'hand_off_report' })]) : null;
    return [
      `[Hand-off interrupted] "${r.topic}" (id ${r.id}): it ended before agent "${r.target}" finished, because ${r.error}.`,
      status,
      'Hand it off again if it still needs doing; the folder keeps the brief and the status.',
      ...(before ? ['', 'What it had replied before it ended:', ...before] : []),
    ].join('\n');
  }
  if (kind === 'failed') {
    return `[Hand-off failed] "${r.topic}" (id ${r.id}): it could not start agent "${r.target}": ${r.error}.`;
  }
  const n = r.turns;
  // The fullest reply comes first; shorter replies after it (a note on a job's end, a short "done") follow, in order.
  const body = repliesBlock(r) || ['Its final report:', r.result ? u.wrap(r.result, { tool: 'hand_off_report' }) : '(no reply text)'];
  return [
    `[Hand-off finished] "${r.topic}" (id ${r.id}): agent "${r.target}" finished after ${n} turn${n === 1 ? '' : 's'}.`,
    ...((r.report && r.report.line) ? [r.report.line] : []),
    ...finishedChecks(r),
    status,
    '',
    ...body,
    '',
    `This is agent "${r.target}"'s report, not a message from the owner. Review it and tell the person you work for what matters.`,
  ].join('\n');
}

class HandOffs {
  constructor(o = {}) {
    if (!o.dataDir) throw new Error('HandOffs: dataDir is required');
    this.dataDir = o.dataDir;
    this.file = path.join(this.dataDir, 'hand-offs.json');
    this.now = o.now || (() => Date.now());
    this.log = o.log || ((...a) => console.log('[hand-offs]', ...a));
    this.pollMs = o.pollMs || 5000;
    this.retryMs = o.retryMs || 15000;
    this.startTurn = o.startTurn || (async () => { const e = new Error('no turn runner'); e.status = 503; throw e; });
    this.deliver = o.deliver || (async () => {});
    this.isAgentActive = o.isAgentActive || (() => false);
    this.agentExists = o.agentExists || (async () => true);
    this.hasContinuation = o.hasContinuation || (() => false);
    // what a waiting hand-off waits for: { kind: 'task', at } (earliest tagged scheduled task) | { kind: 'job' } | null
    this.nextStepOf = o.nextStepOf || (() => null);
    // (agent, text, id) / (agent, id): the hand-off's id goes along, so only that hand-off's own turn is reached (review r4)
    this.interject = o.interject || (() => false);
    this.stopTurn = o.stopTurn || (() => {});
    this.retryLinkCancel = o.retryLinkCancel || null;   // optional: (record) => retries a cancel the other install has not got yet
    this.onLinkedEnded = o.onLinkedEnded || null;   // a linked hand-off left the open state: its turn registration can go
    this.linkRunTtlMs = o.linkRunTtlMs || 2 * 60 * 60 * 1000;   // a linked hand-off's run time (its no-answer limit is this plus 10 minutes)
    this.cancelContinuations = o.cancelContinuations || (() => {});
    this.filesFolderFor = o.filesFolderFor || (() => null);
    this.holds = o.holds || (() => false);
    // (record) -> { changed: [files] } | null: what the project's design record shows after a finished hand-off (lib/sdk-chat); never stops a report
    this.designAfter = typeof o.designAfter === 'function' ? o.designAfter : (() => null);
    // resume by itself after a restart or a plan limit (all optional)
    this.autoResume = typeof o.autoResume === 'function' ? o.autoResume : (() => true);
    this.resumeGapMs = o.resumeGapMs != null ? o.resumeGapMs : 30000;
    this.resumeFirstMs = o.resumeFirstMs != null ? o.resumeFirstMs : 15000;
    this.maxResumes = o.maxResumes != null ? o.maxResumes : 3;
    this.notice = typeof o.notice === 'function' ? o.notice : (() => {});
    this.planResetFor = typeof o.planResetFor === 'function' ? o.planResetFor : (() => null);
    this.modelOf = typeof o.modelOf === 'function' ? o.modelOf : (() => null);
    this.planAvailable = typeof o.planAvailable === 'function' ? o.planAvailable : (() => null);
    // Review r1: who the caller and target are (an identity stamp, lib/agents agentStamp) and whether the caller may still
    // reach the target (the consult rule), checked again before every start and report; a report already in the caller's
    // conversation is never sent twice.
    // The stamp is the agent's identity (lib/agents agentIdentity: its box id, or its name for an agent from before box ids),
    // so an ordinary edit (a model switch) keeps the hand-off; sameAgent(stored, now) also reads a record's older stamp.
    this.stampOf = o.stampOf || null;
    this.sameAgent = o.sameAgent || ((stored, now) => !!stored && stored === now);
    this.ownerOf = o.ownerOf || (() => null);
    // a report no agent may receive (its caller is gone or is another agent now): the caller's owner is told instead
    this.notifyOwner = o.notifyOwner || (() => {});
    this.mayTarget = o.mayTarget || (async () => true);
    this.alreadyDelivered = o.alreadyDelivered || (() => false);
    // Called once per hand-off (record) after its report was delivered, and after a cancel (behaviour change lead-follow-through:
    // the lead's follow-up list). endNotified is saved before the call, so a restart never calls it twice. Never for a dropped report.
    this.onEnded = typeof o.onEnded === 'function' ? o.onEnded : (() => {});
    // Folder work goes through /proc/self/fd where the system has it (Linux); elsewhere (macOS) through the folder helper
    // (lib/hand-off-folder.js), which is as safe. HUB_HANDOFF_NO_PROC=1 uses the helper on Linux too (tests, proofs).
    this.procFd = o.procFd !== undefined ? !!o.procFd
      : process.env.HUB_HANDOFF_NO_PROC === '1' ? false
        : (fs.constants.O_DIRECTORY !== undefined && fs.existsSync('/proc/self/fd'));
    this.folderHelper = o.folderHelper || require('./hand-off-folder');
    this.creating = new Map();   // caller -> hand-offs being created right now (memory only)
    this.loadError = null;   // the state file exists but can't be read: no work, never overwritten
    this.idleSince = new Map();   // id -> when a waiting hand-off was first seen with nothing left to do (memory only)
    this.items = new Map();
    this.notBefore = new Map();   // id -> time before which a report is not retried (memory only)
    this._timer = null;
    this._ticking = null;
    this._load();
  }

  // ---- persistence -------------------------------------------------------------------------------------------
  _load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const r of (data && data.items) || []) if (r && r.id) this.items.set(r.id, r);
    } catch (e) {
      if (e.code !== 'ENOENT') { this.loadError = e.message; this.log('could not read state (nothing runs until it is fixed):', e.message); }
    }
  }

  /** Writes the state; false when it could not (or the state file was unreadable at start: it is never overwritten). */
  _save() {
    if (this.loadError) return false;
    const cutoff = this.now() - PRUNE_MS;
    for (const [id, r] of this.items) {
      if (!isOpen(r) && (r.endedAt || r.createdAt) < cutoff) { this.items.delete(id); this.notBefore.delete(id); }
    }
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ items: [...this.items.values()] }, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.file);
      return true;
    } catch (e) { this.log('could not save state:', e.message); return false; }
  }

  _soon() {
    const t = setImmediate(() => { this.tick().catch((e) => this.log('tick failed:', e.message)); });
    if (t && t.unref) t.unref();
  }

  // ---- views -------------------------------------------------------------------------------------------------
  view(r) {
    let next = null;
    let nextKnown = true;
    if (r.state === 'waiting') { try { next = this.nextStepOf(r.id) || null; } catch { next = null; nextKnown = false; } }   // unknown: left out, so the page says "Working"
    return {
      ...(nextKnown ? { next } : {}),
      reported: !!(r.report && r.report.state === 'delivered'),
      reportedAt: (r.report && r.report.deliveredAt) || null,
      id: r.id, caller: r.caller, target: r.target, topic: r.topic, state: r.state, folder: r.folder,
      createdAt: r.createdAt, startedAt: r.startedAt, endedAt: r.endedAt, turns: r.turns,
      queuedNotes: (r.notes || []).filter((n) => !n.delivered).length,
      lastReply: r.lastReply ? cut(r.lastReply, LAST_REPLY_CHARS) : r.lastReply,
      error: r.error,
      ...(r.linked ? { linked: true } : {}),
      ...(doneMeansOf(r) ? { doneMeans: { total: r.doneMeans.length, met: r.state === 'done' ? this._metCount(r) : null } } : {}),
    };
  }
  _metCount(r) {
    try { const s = checks.summary(r.doneMeans, reportTexts(r), r.target); return s ? s.met : null; } catch { return null; }
  }

  get(id) { return this.items.get(id) || null; }
  /** Every hand-off still kept, as { caller, target, createdAt } and nothing else (counts for Build Team; lib/team-plan workingHistory). */
  all() { return [...this.items.values()].map((r) => ({ caller: r.caller, target: r.target, createdAt: r.createdAt })); }
  /** The caller's hand-offs: of that name AND started by this agent (review r2), so an agent made again under the same name
   *  never sees, notes or cancels an earlier agent's. An identity that can't be read shows none of them. */
  forCaller(caller) {
    const mine = this._callerTest(caller);
    return [...this.items.values()].filter((r) => r.caller === caller && mine(r));
  }
  _callerTest(caller) {
    if (!this.stampOf) return () => true;
    let now = null;
    try { now = this.stampOf(caller); } catch { now = null; }
    // review r3: a record without a stamp is never taken for this agent (every record since hand-offs began carries one)
    return (r) => !!r.callerStamp && this.sameAgent(r.callerStamp, now);
  }
  /** True while the target is still the agent the hand-off was given to: only then is its turn stopped or a note handed
   *  to it (review r3), so a re-made agent of that name is never interrupted by an earlier agent's hand-off. */
  _targetSame(r) {
    if (!this.stampOf) return true;
    let now = null;
    try { now = this.stampOf(r.target); } catch { now = null; }
    return !!r.targetStamp && this.sameAgent(r.targetStamp, now);
  }

  /** The caller's open hand-offs as { id, target, topic, project } (for the similar-work warning). */
  openFor(caller) {
    return this.forCaller(caller).filter(isOpen).map((r) => ({ id: r.id, target: r.target, topic: r.topic, project: r.project || null }));
  }

  list(caller, { includeDone = false, withStatus = false } = {}) {
    const recent = this.now() - RECENT_MS;
    const rows = this.forCaller(caller)
      .filter((r) => includeDone || isOpen(r) || (r.endedAt || 0) >= recent)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => {
        const v = this.view(r);
        if (withStatus) v.status = this._status(r);
        return v;
      });
    return rows;
  }

  /** What the caller is shown (the cards' API and hand_off_list): list() or listWithStatus(), and for a target the caller
   *  may no longer reach (or that can't be checked now) none of the target's words: no last reply, no STATUS.md (review r2). */
  async listShown(caller, { includeDone = false, withStatus = false } = {}) {
    const rows = withStatus ? await this.listWithStatus(caller, { includeDone }) : this.list(caller, { includeDone });
    const reach = new Map();
    for (const v of rows) {
      if (!reach.has(v.target)) {
        let why = 'access';
        try { why = (await this.mayTarget(caller, v.target)) ? '' : 'access'; } catch { why = 'unchecked'; }
        reach.set(v.target, why);
      }
      // review r3: no folder either, so no Status that would read STATUS.md another way
      if (reach.get(v.target)) { v.lastReply = null; if (withStatus) v.status = null; v.folder = null; v.withheld = reach.get(v.target); }
    }
    return rows;
  }

  /** list() with each hand-off's STATUS.md (hand_off_list). Without /proc/self/fd the files are read by the folder
   *  helper, one helper run per Files folder, so the hub never waits on a file the target controls. */
  async listWithStatus(caller, { includeDone = false } = {}) {
    if (this.procFd) return this.list(caller, { includeDone, withStatus: true });
    const rows = this.list(caller, { includeDone, withStatus: false });
    const byBase = new Map();
    for (const v of rows) {
      v.status = null;
      const r = this.items.get(v.id);
      if (!r || r.linked || !r.base || !r.folder || path.dirname(r.folder) !== path.join(r.base, 'hand-offs') || !this._folderSafe(r)) continue;
      if (!byBase.has(r.base)) byBase.set(r.base, []);
      byBase.get(r.base).push({ v, name: path.basename(r.folder) });
    }
    for (const [base, list] of byBase) {
      let a = null;
      try { a = await this.folderHelper.run({ op: 'status', base, names: list.map((x) => x.name), maxBytes: STATUS_CHARS * 4, maxChars: STATUS_CHARS + 1 }); } catch { a = null; }
      if (!a || !a.ok || !a.status || typeof a.status !== 'object') continue;
      for (const x of list) {
        const t = Object.prototype.hasOwnProperty.call(a.status, x.name) ? a.status[x.name] : null;
        x.v.status = typeof t === 'string' ? cutEllipsis(t, STATUS_CHARS) : null;
      }
    }
    return rows;
  }

  /** The job folder and its parent are real directories (never links), inside the target's Files folder as created. */
  _folderSafe(r) {
    try {
      for (const d of [path.dirname(r.folder), r.folder]) { const st = fs.lstatSync(d); if (st.isSymbolicLink() || !st.isDirectory()) return false; }
      if (r.base && !fs.realpathSync(r.folder).startsWith(r.base + path.sep)) return false;
      return true;
    } catch { return false; }
  }

  /** STATUS.md as the target wrote it: a regular file, at most a few KB read. The job folder is opened first (never a
   *  link) and the file is opened through that open folder (/proc/self/fd), so swapping a folder for a link meanwhile
   *  can't redirect the read; never following a link and never blocking (a named pipe is no regular file: review r2). */
  _status(r) { const s = this._statusRead(r); return s ? s.text : null; }

  /** STATUS.md and its file time ({ text, mtimeMs }), read as _status reads it (the Tasks view's progress line), or null. */
  statusWithTime(id) { const r = this.items.get(String(id || '')); return r ? this._statusRead(r, { maxBytes: 64 * 1024, whole: true }) : null; }

  /** whole: the file as read (at most maxBytes; a larger file is refused), not cut to STATUS_CHARS: its last lines are the newest. */
  _statusRead(r, { maxBytes = STATUS_CHARS * 4, whole = false } = {}) {
    if (r.linked) return r.progress ? { text: cutEllipsis(r.progress, STATUS_CHARS), mtimeMs: r.progressAt || this.now() } : null;   // the other install's live progress, not a file
    if (!this._folderSafe(r)) return null;
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;
    let dfd, fd;
    try {
      // only through an open folder (/proc/self/fd); without it listWithStatus reads through the folder helper
      if (!this.procFd || O_DIRECTORY === undefined) return null;
      dfd = fs.openSync(r.folder, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      const real = fs.realpathSync(`/proc/self/fd/${dfd}`);
      if (r.base && !real.startsWith(r.base + path.sep)) return null;
      const file = `/proc/self/fd/${dfd}/STATUS.md`;
      // a regular file with one link only (a hard link to a file elsewhere is refused, review r8), the same before and after the open
      const pre = fs.lstatSync(file, { bigint: true });
      if (!pre.isFile() || pre.nlink !== 1n) return null;
      fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile() || st.nlink !== 1n || st.dev !== pre.dev || st.ino !== pre.ino) return null;
      if (whole && Number(st.size) > maxBytes) return null;
      const buf = Buffer.alloc(Math.min(Number(st.size), maxBytes));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.slice(0, n).toString('utf8');
      return { text: whole ? text : cutEllipsis(text, STATUS_CHARS), mtimeMs: Number(st.mtimeMs) };
    } catch { return null; } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      if (dfd !== undefined) { try { fs.closeSync(dfd); } catch {} }
    }
  }

  // ---- create / note / cancel ---------------------------------------------------------------------------------
  async create({ caller, target, topic, brief, member = false, reportToOwner = false, ownerPersonKey = null, originPerson = null, parentHandOff = null, project = null, summary = null, continues = null, noProject = false, linked = null, linkedPerson = null, doneMeans = null, design = null } = {}) {
    if (!caller || !target) throw new Error('A hand-off needs a caller and a target agent.');
    if (caller === target) throw new Error("You can't hand off to yourself.");
    topic = String(topic == null ? '' : topic).trim();
    if (!topic) throw new Error('A hand-off needs a topic.');
    if (topic.length > MAX_TOPIC) throw new Error(`The topic is too long (at most ${MAX_TOPIC} characters).`);
    brief = String(brief == null ? '' : brief);
    if (!brief.trim()) throw new Error('A hand-off needs a brief.');
    if (brief.length > MAX_BRIEF) throw new Error(`The brief is too long (at most ${MAX_BRIEF} characters).`);
    if (this.loadError) throw new Error("The hand-off records can't be read, so no hand-off can start until they are fixed.");
    if (!(await this.agentExists(target))) throw new Error(`There is no agent named "${target}".`);
    // hand-offs being created count too: the folder helper is awaited, so two at once must not pass the cap (review r8)
    const open = this.forCaller(caller).filter(isOpen).length + (this.creating.get(caller) || 0);
    if (open >= MAX_OPEN_PER_CALLER) {
      throw new Error(`You have ${MAX_OPEN_PER_CALLER} hand-offs open (queued or running). Wait for one to finish or cancel one.`);
    }
    this.creating.set(caller, (this.creating.get(caller) || 0) + 1);
    try {
      return await this._make({ caller, target, topic, brief, member, reportToOwner: reportToOwner === true, ownerPersonKey, originPerson, parentHandOff, project, summary, continues, noProject, linked, linkedPerson, doneMeans, design });
    } finally {
      const left = (this.creating.get(caller) || 1) - 1;
      if (left > 0) this.creating.set(caller, left); else this.creating.delete(caller);
    }
  }

  async _make({ caller, target, topic, brief, member, reportToOwner = false, ownerPersonKey = null, originPerson = null, parentHandOff = null, project = null, summary = null, continues = null, noProject = false, linked = null, linkedPerson = null, doneMeans = null, design = null }) {
    // a linked target has no Files folder here: the brief goes into the CALLER's own hand-offs folder (and stays in the record)
    const base = this.filesFolderFor(linked ? caller : target);
    if (!base && !linked) throw new Error(`Agent "${target}" has no Files folder, so it can't take a hand-off.`);

    let callerStamp = null, targetStamp = null;
    if (this.stampOf) {
      callerStamp = this.stampOf(caller); targetStamp = this.stampOf(target);
      if (!callerStamp || !targetStamp) throw new Error("Couldn't read the agents' records, so the hand-off was not started.");
    }
    let callerOwner = null;
    try { const o = this.ownerOf(caller); callerOwner = o ? String(o) : null; } catch { callerOwner = null; }

    // The job folder: never through a link (review r1). The Files folder itself is resolved once; hand-offs/ and the
    // job folder must be real directories inside it; brief.md is created new, never written through an existing file.
    if (base) fs.mkdirSync(base, { recursive: true });
    const baseReal = base ? fs.realpathSync(base) : null;
    const parent = baseReal ? path.join(baseReal, 'hand-offs') : null;
    const notPlain = () => new Error(`Agent "${target}"'s hand-offs folder is not a plain folder, so the hand-off was not started.`);
    const slug = slugify(topic);
    const at = this.now();
    const briefText = `# ${topic}\n\nFrom agent ${caller}, ${new Date(at).toISOString()}\n\n${brief}\n${doneMeansList(doneMeans) ? `\n## Done means\n\n${doneMeansList(doneMeans).map((t, i) => `${i + 1}. ${t}`).join('\n')}\n` : ''}`;
    const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
    const viaFd = this.procFd && O_DIRECTORY !== undefined;
    const id = newId();
    let folder = null, made = null, briefSaved = false;
    if (!base) {
      // a linked target and no Files folder for the caller either: the brief lives in the record only
    } else if (!viaFd) {
      // Without /proc/self/fd (macOS): the folder helper makes hand-offs/ and the job folder and writes brief.md, stepping
      // into each folder and checking it is the same real directory once inside (lib/hand-off-folder.js).
      const a = await this.folderHelper.run({ op: 'make', base: baseReal, caller, slug, brief: briefText });
      if (!a || !a.ok) {
        if (a && a.code === 'not_plain') throw notPlain();
        if (a && a.code === 'too_many') throw new Error('Too many hand-off folders with that topic; choose another topic.');
        throw new Error(`Couldn't make the hand-off folder in agent "${target}"'s Files folder, so the hand-off was not started.`);
      }
      const name = String(a.name || '');
      if (!this.folderHelper.plainName(name) || (name !== `${caller}-${slug}` && !name.startsWith(`${caller}-${slug}-`))) throw notPlain();
      folder = path.join(parent, name);
      briefSaved = true;
    } else {
      // Through open folders (review r3): hand-offs/ is opened (never a link) and checked inside the Files folder; the job
      // folder is made and opened through it, and brief.md written through that, so swapping a folder for a link
      // meanwhile can't move them.
      try {
        const st = fs.lstatSync(parent);
        if (st.isSymbolicLink() || !st.isDirectory()) throw notPlain();
      } catch (e) { if (e.code === 'ENOENT') fs.mkdirSync(parent); else throw e; }
      let pfd;
      try {
        pfd = fs.openSync(parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
        if (fs.realpathSync(`/proc/self/fd/${pfd}`) !== parent) throw notPlain();
        const at2 = `/proc/self/fd/${pfd}`;
        let name = null;
        for (let i = 1; i < 100 && !name; i++) {
          const n = i === 1 ? `${caller}-${slug}` : `${caller}-${slug}-${i}`;
          try { fs.mkdirSync(path.join(at2, n)); name = n; made = path.join(at2, n); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        }
        if (!name) throw new Error('Too many hand-off folders with that topic; choose another topic.');
        folder = path.join(parent, name);
        let cfd;
        try {
          cfd = fs.openSync(path.join(at2, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
          if (fs.realpathSync(`/proc/self/fd/${cfd}`) !== folder) throw notPlain();
          fs.writeFileSync(`/proc/self/fd/${cfd}/brief.md`, briefText, { flag: 'wx' });
          briefSaved = true;
        } finally { if (cfd !== undefined) { try { fs.closeSync(cfd); } catch {} } }
      } catch (e) {
        // no empty job folder left behind (review r4): removed through the same open parent (rmdir: only an empty one)
        if (made && !briefSaved) { try { fs.rmdirSync(made); } catch {} }
        throw e;
      } finally { if (pfd !== undefined) { try { fs.closeSync(pfd); } catch {} } }
    }

    const r = {
      id, caller, target, topic, slug, folder, base: baseReal, brief, resumes: 0, resumeAt: null, resumeWhy: null, planWait: null, state: 'queued', createdAt: at, startedAt: null, endedAt: null,
      turns: 0, member: !!member,
      // the person asked for this work and wants to hear when it is done (lib/sdk-chat: set only from a turn they typed); never in view()
      ...(reportToOwner === true ? { reportToOwner: true, ownerPersonKey: ownerPersonKey ? String(ownerPersonKey).slice(0, 64) : null } : {}),
      // who asked (lib/tasks-view resolveOrigin, from the hub's own turn registry, never tool arguments): the person whose typed turn
      // started this work, with their first words; a sub-hand-off inherits it and names its parent. Read by the Tasks view; never in view().
      ...(originPerson && typeof originPerson === 'object' && originPerson.key ? { originPerson: { key: String(originPerson.key).slice(0, 64), name: originPerson.name ? String(originPerson.name).slice(0, 80) : null, text: String(originPerson.text || '').slice(0, 200), at: Number.isFinite(originPerson.at) ? originPerson.at : null } } : {}),
      ...(typeof parentHandOff === 'string' && /^ho-[0-9a-f]{8}$/.test(parentHandOff) ? { parentHandOff } : {}),
      // the project it serves (lib/projects; lib/sdk-chat projectForWork decides), its one sentence for the person, and the earlier
      // hand-off it resumes (the Tasks view shows the two as one item)
      ...(typeof project === 'string' && /^pj-[0-9a-f]{8}$/.test(project) ? { project } : {}),
      ...(typeof summary === 'string' && summary.trim() ? { summary: summary.replace(/\s+/g, ' ').trim().slice(0, 200) } : {}),
      ...(typeof continues === 'string' && /^ho-[0-9a-f]{8}$/.test(continues) ? { continues } : {}),
      // the call said project "none": housekeeping, so the Tasks view never derives or inherits a project for it
      ...(noProject === true ? { noProject: true } : {}),
      ...(doneMeansList(doneMeans) ? { doneMeans: doneMeansList(doneMeans).map((t) => String(t)) } : {}),
      ...(design && typeof design === 'object' && typeof design.folder === 'string' && design.folder ? { design: { folder: design.folder, before: design.before && typeof design.before === 'object' ? design.before : null } } : {}),
      ...(linked && typeof linked === 'object' ? { linked: { linkId: String(linked.linkId || '').slice(0, 64), slug: String(linked.slug || '').slice(0, 80), peer: String(linked.peer || '').slice(0, 80) }, linkedPerson: linkedPerson && typeof linkedPerson === 'object' ? linkedPerson : { broken: true } } : {}),
      notes: [], result: null, lastReply: null, lastFull: null, error: null, report: null, callerStamp, targetStamp, callerOwner, briefFile: briefSaved,
    };
    this.items.set(r.id, r);
    if (!this._save()) { this.items.delete(r.id); throw new Error("Couldn't save the hand-off, so it was not started."); }
    this._soon();
    return this.view(r);
  }

  _own(caller, id) {
    const r = this.items.get(id);
    if (!r || r.caller !== caller || !this._callerTest(caller)(r)) throw new Error('No such hand-off.');
    if (!isOpen(r)) throw new Error(`That hand-off has ended (${r.state}).`);
    return r;
  }

  note({ caller, id, text } = {}) {
    const r = this._own(caller, id);
    if (!this._targetSame(r)) { this._soon(); throw new Error(`Agent "${r.target}" is not the agent it was handed to any more, so the note was not sent.`); }
    text = String(text == null ? '' : text);
    if (!text.trim()) throw new Error('A note needs some text.');
    if (text.length > MAX_NOTE) throw new Error(`The note is too long (at most ${MAX_NOTE} characters).`);
    const running = r.state === 'running';
    // on disk before it is acknowledged (review r4). A note for the running step is saved as delivered BEFORE it is
    // handed over, so a restart can never hand it over a second time; if the hand-over fails it is kept for the next step.
    const n = { at: this.now(), text, delivered: running };
    r.notes.push(n);
    if (!this._save()) { r.notes.pop(); throw new Error("Couldn't save the note, so it was not sent. Try again."); }
    if (running) {
      let ok = false, res = null;
      try { res = this.interject(r.target, noteMessage(r, [n]), r.id, { source: 'agent', from: r.caller }); } catch { res = false; }   // who sent it: the history line and the live item say an agent (r.caller), not the owner
      if (res && typeof res.then === 'function') {
        // a linked target answers later (the other install acknowledges): the note counts as delivered only when it was accepted
        return res.then((v) => !!v, () => false).then((acc) => {
          if (!acc) { n.delivered = false; this._save(); this._soon(); }
          return this.view(r);
        });
      }
      ok = !!res;
      if (!ok) { n.delivered = false; this._save(); }
    }
    if (!n.delivered) this._soon();
    return this.view(r);
  }

  cancel({ caller, id } = {}) {
    const r = this._own(caller, id);
    const before = { state: r.state, endedAt: r.endedAt };
    const hadLinkCancel = !!r.linkCancel;
    r.state = 'cancelled';
    r.endedAt = this.now();
    if (r.linked && r.linkTask && r.linkId && r.linkCaller && !r.linkCancel) r.linkCancel = { at: this.now(), tries: 0, lastTry: this.now() };   // saved with the cancel itself: a restart between the two saves would leave nothing to retry
    // durable first (review r3): a cancel that isn't on disk would come back after a restart as interrupted, with a report
    if (!this._save()) { r.state = before.state; r.endedAt = before.endedAt; if (!hadLinkCancel) delete r.linkCancel; throw new Error("Couldn't save the cancel, so nothing was stopped. Try again."); }
    // a linked hand-off whose turn is gone (the link dropped) is still cancelled over the link (the task id is kept)
    if (before.state === 'running' && (r.linked || (this.isAgentActive(r.target) && this._targetSame(r)))) {
      try { this.stopTurn(r.target, r.id); } catch (e) { this.log('stopTurn failed:', e.message); }
    }
    try { this.cancelContinuations(r.id); } catch (e) { this.log('cancelContinuations failed:', e.message); }
    const v = this.view(r);
    this._ended(r);
    this._wakeLinked(r);
    return v;
  }

  // ---- a linked target (an agent on another install): progress, a late answer, a dropped link --------------------
  /** The linked turn's latest progress (shown as the status line). */
  linkProgress(id, text) {
    const r = this.items.get(String(id || ''));
    if (!r || !r.linked || !isOpen(r)) return;
    r.progress = cutEllipsis(String(text || ''), STATUS_CHARS); r.progressAt = this.now();
  }

  /** The linked turn ended without an answer (link dropped, or too slow): the hand-off stays running; if nothing comes within
   *  ttlMs it ends failed. A late answer arrives through linkedResult. */
  linkDropped(id, { peer, taskId = null, ttlMs } = {}) {
    const r = this.items.get(String(id || ''));
    if (!r || !r.linked || !isOpen(r)) return;
    peer = peer || r.linked.peer || 'the other install';
    if (taskId) r.linkTask = taskId;   // never erase a known task id with null
    r.linkDroppedAt = this.now();
    r.progress = `the link to ${peer} dropped; waiting for the answer`; r.progressAt = this.now();
    this._save();
    this._armLinkTimer(r, peer, ttlMs);
  }

  /** The other install confirmed the task: its id, the link and the caller are kept, so a cancel or a late answer finds it after a restart. */
  linkTaskKnown(id, { linkId, taskId, caller } = {}) {
    const r = this.items.get(String(id || ''));
    if (!r || !r.linked || !isOpen(r)) return false;
    const s = (v) => (typeof v === 'string' && v ? v.slice(0, 200) : null);
    const t = s(taskId), l = s(linkId), c = s(caller);
    if (t) r.linkTask = t;
    if (l) r.linkId = l;
    if (c) r.linkCaller = c;
    const saved = this._save();
    if (!saved) this.log('could not save the linked task id for', r.id);
    return saved;
  }

  /** A cancel that came before the other install's task id: when the id arrives, it is kept with the pending cancel in ONE save (only a linked record cancelled with no task id yet). */
  linkTaskKnownCancelled(id, { linkId, taskId, caller } = {}) {
    const r = this.items.get(String(id || ''));
    if (!r || !r.linked || r.state !== 'cancelled' || r.linkTask) return false;
    const s = (v) => (typeof v === 'string' && v ? v.slice(0, 200) : null);
    const t = s(taskId), l = s(linkId), c = s(caller);
    if (!t || !l || !c) return false;
    r.linkTask = t; r.linkId = l; r.linkCaller = c;
    if (!r.linkCancel) r.linkCancel = { at: this.now(), tries: 0, lastTry: this.now() };
    const saved = this._save();
    // a failed save keeps everything in memory: the tick still retries the cancel, and each retry saves again (linkCancelPending)
    if (!saved) this.log('could not save the cancelled link task for', r.id, '(kept in memory, saved again with the next retry)');
    return saved;
  }

  /** The id of the one open linked hand-off whose remote task, link and caller are these; null when none or more than one match. */
  findByLinkTask(taskId, { linkId, caller } = {}) {
    if (typeof taskId !== 'string' || !taskId || typeof linkId !== 'string' || !linkId || typeof caller !== 'string' || !caller) return null;
    let found = null;
    for (const r of this.items.values()) {
      if (!(r.linked && isOpen(r) && r.linkTask === taskId && r.linkId === linkId && r.linkCaller === caller)) continue;
      if (found) return null;
      found = r.id;
    }
    return found;
  }

  /** A cancel the other install has not acknowledged yet (it could not be reached): kept on the record, retried by the tick. */
  linkCancelPending(id) {
    const r = this.items.get(String(id || ''));
    if (!r || !r.linked || !r.linkTask || !r.linkId || !r.linkCaller) return false;
    if (!isOpen(r) && r.state !== 'cancelled') return false;
    if (!r.linkCancel) r.linkCancel = { at: this.now(), tries: 0, lastTry: this.now() };   // the first try is made right after this
    return this._save();
  }

  /** The other install got the cancel (or no longer knows the task): nothing more to send. */
  linkCancelDone(id) {
    const r = this.items.get(String(id || ''));
    if (!r || !r.linkCancel) return false;
    delete r.linkCancel;
    return this._save();
  }

  /** Retries the cancels still pending: once per 30 s per record; the mark is dropped after the no-answer limit. */
  _retryLinkCancels() {
    const now = this.now();
    for (const r of [...this.items.values()]) {
      const c = r.linkCancel;
      if (!c) continue;
      if (now - c.at > this.linkRunTtlMs + 10 * 60 * 1000) { this.log('gave up cancelling', r.id, 'over the link'); this.linkCancelDone(r.id); continue; }
      if (typeof this.retryLinkCancel !== 'function') continue;
      if (c.lastTry && now - c.lastTry < 30000) continue;
      c.lastTry = now; c.tries = (c.tries || 0) + 1;
      try { this.retryLinkCancel(r); } catch (e) { this.log('retry of the link cancel failed:', e.message); }
    }
  }

  /** The no-answer limit of a linked hand-off: when it runs out, the hand-off fails with the words. */
  _armLinkTimer(r, peer, ttlMs) {
    if (!this.linkTimers) this.linkTimers = new Map();
    clearTimeout(this.linkTimers.get(r.id));
    const t = setTimeout(() => { this.linkTimers.delete(r.id); this.linkedResult(r.id, { state: 'failed', why: `No answer came back from ${peer}.` }); }, Math.max(1, ttlMs || 0));
    if (t.unref) t.unref();
    this.linkTimers.set(r.id, t);
  }

  /** A promise that resolves (with the report text, '' when it failed) once this linked hand-off is over; at once if it already is. */
  awaitLinked(id) {
    const r = this.items.get(String(id || ''));
    if (!r || !isOpen(r)) return Promise.resolve(r && r.result ? String(r.result) : '');
    if (!this.linkWaiters) this.linkWaiters = new Map();
    const prev = this.linkWaiters.get(r.id) || [];
    return new Promise((res) => { prev.push(res); this.linkWaiters.set(r.id, prev); });
  }
  _wakeLinked(r) {
    if (r.linked && this.onLinkedEnded) { try { this.onLinkedEnded(r.id); } catch { /* best effort */ } }
    const ws = this.linkWaiters && this.linkWaiters.get(r.id);
    if (!ws) return;
    this.linkWaiters.delete(r.id);
    for (const w of ws) { try { w(r.result ? String(r.result) : ''); } catch { /* none */ } }
  }

  /** The real result of a linked hand-off turn: { state: 'completed', text } is its report; 'failed' ends it with the reason. */
  linkedResult(id, { state, text, why } = {}) {
    const r = this.items.get(String(id || ''));
    if (!r || !r.linked || !isOpen(r)) return false;
    if (this.linkTimers && this.linkTimers.has(r.id)) { clearTimeout(this.linkTimers.get(r.id)); this.linkTimers.delete(r.id); }
    const peer = (r.linked && r.linked.peer) || 'the other install';
    if (state === 'completed' && !String(text == null ? '' : text).trim()) { r.progress = null; this._fail(r, `No report came back from ${peer}.`); }
    else if (state === 'completed') { r.progress = null; this.turnEnded(r.id, text); }
    else { r.progress = null; this._fail(r, why || `${r.target} could not answer`); }
    this._wakeLinked(r);
    return true;
  }

  // ---- the loop ----------------------------------------------------------------------------------------------
  async tick() {
    // One tick at a time: a call that arrives meanwhile waits for it, then runs once more.
    while (this._ticking) { try { await this._ticking; } catch { /* ignore */ } }
    this._ticking = this._tick();
    try { await this._ticking; } finally { this._ticking = null; }
  }

  async _tick() {
    this._retryLinkCancels();
    for (const r of [...this.items.values()]) {
      try {
        if (r.state === 'waiting_plan') {
          if (!this.autoResume()) { this._endInterrupted(r, 'plan', 'Resuming by itself was turned off while it waited for the plan.'); continue; }
          this._planTick(r); if (r.state !== 'queued') continue;
        }
        if (r.state === 'queued' && (r.resumeAt || 0) > this.now()) continue;   // a resume that is not due yet
        if (r.state === 'queued' && r.resumeWhy) {
          if (!this.autoResume()) { this._endInterrupted(r, r.resumeWhy, 'Resuming by itself was turned off before it restarted.'); continue; }
          // fails closed: a model that is not known (then or now) never resumes by itself
          let cur = null; try { cur = this.modelOf(r.target) || null; } catch { cur = null; }
          if (!r.stepModel || !cur) {
            this._endInterrupted(r, r.resumeWhy, 'The model its agent ran on when the work started is not known, so it was not resumed by itself.');
            continue;
          }
          if (cur !== r.stepModel) {
            this._endInterrupted(r, r.resumeWhy, `Its agent now runs on a different model (${cur}) than when the work started (${r.stepModel}), so it was not resumed by itself.`);
            continue;
          }
        }
        if (r.state === 'queued' && !this.isAgentActive(r.target) && !this.holds(r.target, r)) {
          await this._startTurn(r, 'queued', r.resumeWhy ? resumeMessage(r, this.maxResumes) : framingMessage(r));
        } else if (r.state === 'waiting' && r.notes.some((n) => !n.delivered) && !this.isAgentActive(r.target) && !this.holds(r.target, r)) {
          await this._startTurn(r, 'waiting', null);
        }
      } catch (e) { this.log('start failed for', r.id, e.message); }
    }
    // A waiting hand-off with nothing left (its continuation was cancelled or vanished, no note, the target idle) ends after
    // two looks a poll apart, so a continuation about to start is never cut off (review r1).
    for (const r of [...this.items.values()]) {
      if (r.state !== 'waiting') continue;
      let more = false; try { more = !!this.hasContinuation(r.id); } catch { more = true; }
      if (more || r.notes.some((n) => !n.delivered) || this.isAgentActive(r.target)) { this.idleSince.delete(r.id); continue; }
      const since = this.idleSince.get(r.id);
      if (since === undefined) { this.idleSince.set(r.id, this.now()); continue; }
      if (this.now() - since < this.pollMs) continue;
      this.idleSince.delete(r.id);
      const exists = await this.agentExists(r.target);
      // review r2: the state may have changed during that look (cancelled, a continuation started): look again
      let moreNow = false; try { moreNow = !!this.hasContinuation(r.id); } catch { moreNow = true; }
      if (r.state !== 'waiting' || moreNow || r.notes.some((n) => !n.delivered) || this.isAgentActive(r.target)) continue;
      if (!exists) { this._fail(r, `agent "${r.target}" no longer exists`); continue; }
      r.state = 'done'; r.endedAt = this.now(); this._settleResult(r);
      r.report = { kind: 'finished', state: 'pending', attempts: 0, deliveredAt: null };
      this._save();
      this._wakeLinked(r);
    }
    const now = this.now();
    for (const r of [...this.items.values()]) {
      if (!r.report || r.report.state !== 'pending') continue;
      if (this.holds(r.caller, r)) continue;
      if ((this.notBefore.get(r.id) || 0) > now) continue;
      try { await this._deliver(r); } catch (e) { this.log('deliver failed for', r.id, e.message); }
    }
  }

  /** Why this hand-off may no longer run ('' when it may): the caller or target was replaced, or the caller lost access. */
  async _invalid(r) {
    if (this.stampOf) {
      let c = null, t = null;
      try { c = this.stampOf(r.caller); t = this.stampOf(r.target); } catch { c = t = null; }
      if (!this.sameAgent(r.callerStamp, c)) return `agent "${r.caller}" is not the agent that started it any more`;
      if (!this.sameAgent(r.targetStamp, t)) return `agent "${r.target}" is not the agent it was handed to any more`;
    }
    let ok = false;
    try { ok = !!(await this.mayTarget(r.caller, r.target)); } catch { ok = false; }
    return ok ? '' : this._accessWhy(r);
  }

  /** The reason a hand-off ends when its caller lost access to the target: then nothing the target wrote goes to it. */
  _accessWhy(r) { return `agent "${r.caller}" may no longer hand work to "${r.target}"`; }

  /** Ends an open hand-off that may not run any more: its turn stopped, its continuations cancelled, reported as failed. */
  _fail(r, why) {
    if (r.state === 'running' && this.isAgentActive(r.target) && this._targetSame(r)) { try { this.stopTurn(r.target, r.id); } catch {} }
    try { this.cancelContinuations(r.id); } catch {}
    r.state = 'failed'; r.error = why; r.endedAt = this.now();
    // what the target had replied goes with the notice, unless the caller may no longer reach it (review r1)
    if (why !== this._accessWhy(r) && (r.best || r.lastFull)) this._settleResult(r);
    r.report = { kind: 'ended', state: 'pending', attempts: 0, deliveredAt: null };
    this._save();
    this._soon();
    this._wakeLinked(r);
  }

  async _startTurn(r, previous, message) {
    const why = await this._invalid(r);
    if (!isOpen(r)) return;   // cancelled meanwhile
    if (why) { this._fail(r, why); return; }
    let included = [];
    if (message === null) {
      included = r.notes.filter((n) => !n.delivered);
      message = noteMessage(r, included);
    } else {
      included = r.notes.filter((n) => !n.delivered);
    }
    // the model is bound here, after every await before the start: a change made during the checks above is seen
    let model = null; try { model = this.modelOf(r.target) || null; } catch { model = null; }
    if (previous === 'queued' && r.resumeWhy) {
      if (!r.stepModel || !model) {
        this._endInterrupted(r, r.resumeWhy, 'The model its agent ran on when the work started is not known, so it was not resumed by itself.');
        return;
      }
      if (model !== r.stepModel) {
        this._endInterrupted(r, r.resumeWhy, `Its agent now runs on a different model (${model}) than when the work started (${r.stepModel}), so it was not resumed by itself.`);
        return;
      }
    }
    const wasStarted = r.startedAt;
    const wasModel = r.stepModel;
    r.state = 'running';
    r.stepModel = model || r.stepModel || null;
    if (!r.startedAt) r.startedAt = this.now();
    if (!this._save()) { r.state = previous; r.startedAt = wasStarted; r.stepModel = wasModel; return; }   // no work before the state is on disk
    const origin = {
      kind: 'hand_off', from: r.caller, handOffId: r.id, label: `Hand-off from ${r.caller}: ${r.topic}`,
      ...(r.member ? { member: true } : {}),
    };
    let turn;
    try {
      turn = await this.startTurn(r.target, message, { origin, expectModel: model });
    } catch (e) {
      if (r.state !== 'running') return;   // cancelled while starting: nothing was admitted
      if (e && (e.status === 409 || e.status === 503)) {
        r.state = previous;
        this._save();
        return;
      }
      r.state = 'failed';
      r.error = (e && e.message) || String(e);
      r.endedAt = this.now();
      r.report = { kind: 'failed', state: 'pending', attempts: 0, deliveredAt: null };
      this._save();
      this._soon();
      return;
    }
    if (r.state !== 'running') {
      // cancelled (or failed) while the hub was admitting the turn: that turn is stopped at once (review r1)
      try { this.stopTurn(r.target, r.id); } catch {}
      return;
    }
    for (const n of included) n.delivered = true;
    if (previous === 'queued' && (r.resumeAt || r.resumeWhy)) { r.resumeAt = null; r.resumeWhy = null; }
    this._save();
    const done = turn && turn.done ? Promise.resolve(turn.done) : Promise.resolve('');
    // the model the turn really started on (a plan fallback or an auto pick can differ from the configured one), when the turn can tell
    const realModel = () => { try { const m = turn && typeof turn.model === 'function' ? turn.model() : null; if (m && typeof m === 'string') { r.stepRan = m; } } catch { /* not known */ } };   // for information: the resume check compares the configured model (stepModel, kept at admission) with the configured model now; a stream name can be the long form of an alias
    const limitOf = () => { try { return (turn && typeof turn.limit === 'function' && turn.limit()) || null; } catch { return null; } };
    done.then((reply) => { realModel(); this.turnEnded(r.id, reply, undefined, { limit: limitOf() }); }, () => { realModel(); this.turnEnded(r.id, '', undefined, { limit: limitOf() }); });
  }

  /** Before a continuation turn (the target's scheduled task or job notice) starts (review r3): true when it may run.
   *  Over, unknown or not this agent's: false. A replaced caller or target, or lost access: the hand-off fails, false. */
  async mayContinue(id, agent) {
    const r = this.items.get(id);
    if (!r || !isOpen(r) || (agent !== undefined && agent !== r.target)) return false;
    const why = await this._invalid(r);
    if (!isOpen(r)) return false;
    if (why) { this._fail(r, why); return false; }
    return true;
  }

  /** A continuation turn (the target's scheduled task or job notice) was admitted. false: the hand-off is over or isn't
   *  this agent's, so the caller (lib/sdk-chat) stops that turn. A stale caller or target fails the hand-off. */
  turnStarted(id, agent) {
    const r = this.items.get(id);
    if (!r || !isOpen(r)) return false;
    if (agent !== undefined && agent !== r.target) return false;
    this.idleSince.delete(id);
    if (r.state === 'waiting') { r.state = 'running'; this._save(); }
    this._invalid(r).then((why) => { if (why && isOpen(r)) this._fail(r, why); }, () => {});
    return true;
  }

  turnEnded(id, replyText, agent, extra) {
    if (agent && typeof agent === 'object') { extra = agent; agent = undefined; }
    const r = this.items.get(id);
    if (!r || !isOpen(r)) return;
    if (agent !== undefined && agent !== r.target) return;
    const limit = extra && extra.limit ? extra.limit : null;
    this.idleSince.delete(id);
    const reply = String(replyText == null ? '' : replyText);
    r.turns++;
    r.lastReply = cut(reply, LAST_REPLY_CHARS);
    // A record from before this rule (waiting through an update) has its earlier reply only in lastFull: it counts as the report
    // so far. Its turn is unknown; a text that was already cut has an unknown length, so no later reply takes its place (review r1).
    if (!r.best && r.lastFull && r.turns > 1) {
      const lf = String(r.lastFull);
      const wasCut = lf.length > RESULT_CHARS && lf.endsWith('…');
      r.best = { turn: null, size: wasCut ? Number.MAX_SAFE_INTEGER : lf.trim().length, text: lf };   // finite: it is saved as JSON
    }
    if (reply.trim()) { r.lastFull = cutEllipsis(reply, RESULT_CHARS); this._keepReply(r, reply); }
    // The answers are read from the whole reply, before it is cut for the record, and merged into r.doneAnswers
    // (a later answer to the same number replaces the earlier one); it must never stop the turn's end.
    if (doneMeansOf(r) && reply.trim()) {
      try {
        const answers = checks.readAnswers(doneMeansOf(r).length, [reply]);
        if (answers.size) {
          if (!r.doneAnswers || typeof r.doneAnswers !== 'object') r.doneAnswers = {};
          for (const [n, a] of answers) r.doneAnswers[n] = !!a.met;
        }
      } catch (e) { this.log(`done-means answers not read for ${id} (${e && e.message}): the turn goes on`); }
    }
    let more = false;
    try { more = !!this.hasContinuation(id); } catch (e) { more = true; this.log(`can't tell whether ${id} has more to do (${e.message}): it keeps waiting`); }   // the reconcile looks again
    if (limit && !r.linked && !r.endNotified && this.autoResume() && (r.resumes || 0) < this.maxResumes) {
      // a reset time only counts when it is after the refusal: older cached usage data (a window that already reset) says nothing
      const resetsAt = this._laterThan(limit.resetsAt, this.now()) || this._laterThan(this._planResetOf(r), this.now()) || null;
      r.state = 'waiting_plan';
      r.planWait = { since: this.now(), resetsAt, reason: limit.reason || null, lastProbe: this.now() };   // first probe 5 min later: usage data read before the refusal may still say "open"
      this._save();
      let when = '';
      if (resetsAt) { const t = new Date(resetsAt); if (!isNaN(t)) when = `, at ${t.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`; }
      this._notice(r, `Hand-off "${r.topic}" (${r.id}) to ${r.target} stopped because the subscription plan's usage limit was reached. It resumes by itself when the plan resets${when}.`);
      return;
    }
    if (more || r.notes.some((n) => !n.delivered)) {
      r.state = 'waiting';
    } else {
      r.state = 'done';
      r.endedAt = this.now();
      this._settleResult(r);
      r.report = { kind: 'finished', state: 'pending', attempts: 0, deliveredAt: null };
      if (limit) r.report.line = "It stopped because the subscription plan's usage limit was reached.";
    }
    this._save();
    this._soon();
    if (r.state !== 'waiting') this._wakeLinked(r);
  }

  /** Ends an open record that was waiting to resume, as interrupted, with a plain line in its report. */
  _endInterrupted(r, cause, line) {
    r.state = 'interrupted';
    r.endedAt = this.now();
    r.planWait = null;
    r.resumeAt = null;
    if (r.best || r.lastFull) this._settleResult(r);
    r.report = { kind: 'interrupted', cause, line, state: 'pending', attempts: 0, deliveredAt: null };
    try { this.cancelContinuations(r.id); } catch (e) { this.log('cancelContinuations failed:', e.message); }
    this._save();
    this._soon();
  }

  /** The ISO time when it is later than the reference (ms), else null. */
  _laterThan(iso, refMs) { if (!iso) return null; const t = Date.parse(iso); return !isNaN(t) && t > refMs ? iso : null; }

  _planResetOf(r) { try { return this.planResetFor(r.target) || null; } catch { return null; } }

  _notice(r, text) {
    try { this.notice(r.caller, text, { handOffId: r.id, kind: 'hand_off_resume', callerStamp: r.callerStamp || null }); } catch (e) { this.log('notice failed for', r.id, e && e.message); }
  }

  /** A hand-off waiting for the plan: resumes when the reset time has passed (plus a minute) or the usage data says the plan is open again; gives up after 24 h with no known reset. */
  _planTick(r) {
    const now = this.now();
    const w = r.planWait || (r.planWait = { since: now, resetsAt: null, reason: null, lastProbe: null });
    if (w.resetsAt && !(Date.parse(w.resetsAt) > (w.since || 0))) { w.resetsAt = null; this._save(); }   // a stored reset time not after the wait began is not trusted
    if (!w.resetsAt) { const t = this._laterThan(this._planResetOf(r), w.since || now); if (t) { w.resetsAt = t; this._save(); } }
    let go = false;
    const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (!isNaN(at) && now >= at + PLAN_RESET_SLACK_MS) go = true;
    if (!go && (w.lastProbe == null || now - w.lastProbe >= PLAN_PROBE_MS)) {
      w.lastProbe = now;
      let ok = null; try { ok = this.planAvailable(r.target, { since: w.since }); } catch { ok = null; }
      this._save();
      if (ok === true) go = true;
    }
    if (go) {
      r.resumes = (r.resumes || 0) + 1;
      r.resumeWhy = 'plan';
      r.planWait = null;
      r.state = 'queued';
      r.resumeAt = now;
      this._save();
      this._notice(r, `Hand-off "${r.topic}" (${r.id}) to ${r.target} is resuming now that the plan has reset (attempt ${r.resumes} of ${this.maxResumes}).`);
      return;
    }
    if (isNaN(at) && now - (w.since || now) >= PLAN_GIVE_UP_MS) {
      r.state = 'interrupted';
      r.endedAt = now;
      r.planWait = null;
      if (r.best || r.lastFull) this._settleResult(r);
      r.report = { kind: 'interrupted', cause: 'plan', line: 'It waited 24 hours for the subscription plan to reset and was not resumed.', state: 'pending', attempts: 0, deliveredAt: null };
      try { this.cancelContinuations(r.id); } catch (e) { this.log('cancelContinuations failed:', e.message); }
      this._save();
      this._soon();
    }
  }


  /** A turn's reply (not empty). The report is the longest reply so far (a reply at least as long takes its place); a
   *  shorter reply after it, such as the note on a test server's job ending, is kept after it in order, never in its place. */
  _keepReply(r, reply) {
    const text = cutEllipsis(reply, RESULT_CHARS);
    const size = String(reply).trim().length;
    if (!r.best || size >= r.best.size) {
      r.best = { turn: r.turns, size, text };
      r.later = [];
      r.laterLeftOut = 0;
      return;
    }
    // The newest later reply is kept whole (it may be the real, short final report); the ones before it are cut to LATER_CHARS.
    const earlier = (r.later || []).map((l) => ({ turn: l.turn, text: cutEllipsis(l.text, LATER_CHARS) }));
    r.later = [...earlier, { turn: r.turns, text: cutEllipsis(String(reply).trim(), RESULT_CHARS) }];
    if (r.later.length > MAX_LATER) { r.laterLeftOut = (r.laterLeftOut || 0) + (r.later.length - MAX_LATER); r.later = r.later.slice(-MAX_LATER); }
  }

  /** What the finished report says: the report and the replies added after it. A record from before this rule (it was
   *  waiting through an update) has only its last reply. */
  _settleResult(r) {
    if (r.best) {
      r.result = r.best.text;
      r.resultTurn = r.best.turn;
      r.resultLater = (r.later || []).slice();
      r.resultLaterLeftOut = r.laterLeftOut || 0;
    } else {
      r.result = r.lastFull || '';
      r.resultTurn = null;
      r.resultLater = [];
      r.resultLaterLeftOut = 0;
    }
  }

  async _deliver(r) {
    let callerNow = null;
    if (this.stampOf) { try { callerNow = this.stampOf(r.caller); } catch { callerNow = null; } }
    if (!(await this.agentExists(r.caller)) || (this.stampOf && !this.sameAgent(r.callerStamp, callerNow))) {
      // the caller is gone, or another agent now has its name: the report is not given to it
      this.log(`report for ${r.id} dropped: agent "${r.caller}" is gone or is another agent now; its owner is told`);
      r.report.state = 'dropped';   // saved first: the notice goes out once, even if the hub stops right after it
      this._save();
      let told = null;
      try { told = await this.notifyOwner(r, `agent "${r.caller}" is gone or is another agent now`); } catch (e) { this.log('owner notice failed for', r.id, e && e.message); }
      r.report.ownerTold = { at: this.now(), sent: told && typeof told.sent === 'number' ? told.sent : null };
      this._save();
      return;
    }
    // Delivered at most once: 'delivering' is on disk before the turn, and a report the caller's conversation already
    // holds (a crash after delivery) is only marked delivered (review r1).
    // a report that carries what the target wrote goes only to a caller that may still reach it (review r1); an answer
    // that can't be had now is tried again later, a refusal passes the report on without the target's words
    if (reportCarriesReplies(r)) {
      let ok;
      try { ok = !!(await this.mayTarget(r.caller, r.target)); } catch { ok = null; }
      if (ok === null) { this.notBefore.set(r.id, this.now() + this.retryMs); return; }
      if (!ok) {
        r.result = null; r.resultLater = []; r.resultLaterLeftOut = 0; delete r.doneAnswers;   // the count goes with what it is counted from
        r.report.kind = 'withheld'; r.report.why = this._accessWhy(r);
        this._save();
      }
    }
    let already = false; try { already = !!this.alreadyDelivered(r.caller, r.id); } catch { already = false; }
    if (already) { r.report.state = 'delivered'; r.report.deliveredAt = r.report.deliveredAt || this.now(); this._save(); return; }
    r.report.state = 'delivering';
    if (!this._save()) { r.report.state = 'pending'; return; }
    const kind = r.report.kind;
    const meta = {
      kind: 'hand_off', from: r.target, handOffId: r.id, label: `Hand-off ${kind}: ${r.topic}`,
      ...(r.member ? { member: true } : {}),
      ...(r.reportToOwner === true ? { reportToOwner: true, ownerPersonKey: r.ownerPersonKey || null } : {}),
    };
    // what the design record shows now: only for a finished hand-off of a project with one; never stops or delays the report
    if (kind === 'finished' && designFolderOf(r) && !Array.isArray(r.design.changed)) {
      try {
        const after = this.designAfter(r);
        if (after && typeof after.then === 'function') after.then(null, () => {});
        if (after && Array.isArray(after.changed)) r.design.changed = after.changed.map(String);
      } catch (e) { this.log('design record check failed for', r.id, e && e.message); }
    }
    let delivered = false;
    try {
      await this.deliver(r.caller, reportMessage(r), meta);
      r.report.state = 'delivered';
      r.report.deliveredAt = this.now();
      this.notBefore.delete(r.id);
      delivered = true;
    } catch (e) {
      r.report.state = 'pending';
      r.report.attempts++;
      this.notBefore.set(r.id, this.now() + this.retryMs);
    }
    this._save();
    if (delivered) this._ended(r);
  }

  /** The hand-off's end was reported (or it was cancelled): onEnded runs once. endNotified is on disk first. Never throws. */
  _ended(r) {
    if (r.endNotified) return;
    r.endNotified = true;
    this._save();
    try {
      const p = this.onEnded(r);
      if (p && typeof p.then === 'function') p.then(null, (e) => this.log('onEnded failed for', r.id, e && e.message));
    } catch (e) { this.log('onEnded failed for', r.id, e && e.message); }
  }

  // ---- lifecycle ----------------------------------------------------------------------------------------------
  start() {
    const at = this.now();
    if (this.loadError) { this.log('not started: the state file could not be read'); return; }
    let resumed = 0;
    const byAge = [...this.items.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (const r of byAge) {
      // a delivery the restart cut short: tried again; the caller's conversation tells whether it already arrived
      const reportWas = r.report && r.report.state;
      if (r.report && r.report.state === 'delivering') r.report.state = 'pending';
      if (r.state === 'running' && r.linked) {
        // a linked hand-off keeps running through a restart: the other install still works on it and its answer comes late
        const peer = r.linked.peer || 'the other install';
        if (!r.linkTask) { r.progress = null; this._fail(r, `Your Maestro restarted before ${peer} confirmed this hand-off, so it can't be followed from here any more. ${peer} may still be working on it; if an answer comes back it shows in ${r.target}'s chat.`); continue; }
        if (!r.linkDroppedAt) { r.linkDroppedAt = at; r.progress = `the link to ${peer} dropped; waiting for the answer`; r.progressAt = at; }
        const left = (this.linkRunTtlMs + 10 * 60 * 1000) - (at - r.linkDroppedAt);
        if (left <= 0) this._fail(r, `No answer came back from ${peer}.`);
        else this._armLinkTimer(r, peer, left);
      } else if (r.state === 'running' && !r.endNotified && this.autoResume() && (r.resumes || 0) < this.maxResumes
        && reportWas !== 'delivering' && reportWas !== 'delivered') {
        // cut short by a restart: it resumes by itself, staggered, on the same agent
        r.state = 'queued';
        r.resumes = (r.resumes || 0) + 1;
        r.resumeWhy = 'restart';
        r.resumeAt = at + this.resumeFirstMs + resumed * this.resumeGapMs;
        resumed++;
        this._save();
        this._notice(r, `Hand-off "${r.topic}" (${r.id}) to ${r.target} was cut short by a restart of your Maestro. It resumes by itself (attempt ${r.resumes} of ${this.maxResumes}).`);
      } else if (r.state === 'running') {
        r.state = 'interrupted';
        r.endedAt = at;
        if (r.best || r.lastFull) this._settleResult(r);   // what it had replied before the cut-short turn goes with the notice
        r.report = { kind: 'interrupted', state: 'pending', attempts: 0, deliveredAt: null };
        if (!r.endNotified && (r.resumes || 0) >= this.maxResumes && this.autoResume()) r.report.line = `It had already been resumed ${this.maxResumes} times after interruptions, so it was not resumed again.`;
        // its scheduled continuations would wake the target for a hand-off that no longer reports: cancel them
        try { this.cancelContinuations(r.id); } catch (e) { this.log('cancelContinuations failed:', e.message); }
      }
    }
    this._save();
    if (this._timer) clearInterval(this._timer);
    this._timer = setInterval(() => { this.tick().catch((e) => this.log('tick failed:', e.message)); }, this.pollMs);
    if (this._timer.unref) this._timer.unref();
    this._soon();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
}

let singleton = null;
function getHandOffs(opts) {
  if (!singleton) singleton = new HandOffs(opts);
  return singleton;
}

module.exports = {
  HandOffs, getHandOffs, slugify, MAX_OPEN_PER_CALLER, MAX_BRIEF, MAX_TOPIC, RESULT_CHARS,
  framingMessage, noteMessage, reportMessage, resumeMessage, noticeAllowed, dispatchModelOk,
};
