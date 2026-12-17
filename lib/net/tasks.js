'use strict';
// MyMaestroNet task API (in-process): a peer's request becomes a task that runs as ONE net turn of one of this hub's agents.
// States: submitted (substate queued | admitted), working, completed, failed, canceled, rejected. Rows live in data/net/tasks.db
// (better-sqlite3, file 0600, folder 0700). The task id is issued here ('tk_' + 24 hex); a caller's own id is never used.
//
// Nothing here touches disk, starts a timer or listens until the network is on AND a task is started or init() is called:
// requiring the module does nothing. The sdk-chat side (startNetTurn, abortTask, deliverFollowUp, isBusy, personWaiting) is handed in
// with configure(deps), so this file never requires sdk-chat.
//
// Fairness: a queued task is dispatched only when its agent is free, no person is waiting for that agent, and no earlier task of
// that agent is queued ahead of it (oldest first). A queued task never interjects into another turn and never stands in for anyone.
// A dispatcher tick (every 2 s, unref'd, only while queued tasks exist) dispatches and expires queued tasks past their deadline.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const TICK_MS = 2000;
const MIN = 60 * 1000;
// Time limits (ruling R22): the request's own limits, or the protocol v1 defaults when it gives none (60 s waiting, 120 s
// running), capped by the share's (runTtlMs: default 15 minutes, never above 2 hours; waiting in the queue: at most 10 minutes).
const PROTOCOL_QUEUE_MS = 60 * 1000;
const PROTOCOL_RUN_MS = 120 * 1000;
const QUEUE_CAP_MS = 10 * MIN;
const RUN_TTL = { def: 15 * MIN, max: 120 * MIN };   // the share's runTtlMs
const QUEUE_MAX_PER_LINK = 5;
const QUEUE_MAX_PER_AGENT = 20;
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'rejected']);
const LEVELS = ['answer', 'look', 'work'];
const LINK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;    // a link id that is also safe as a folder name (audit log)
const AUDIT_MAX_BYTES = 5 * 1024 * 1024;       // the audit log is rotated once past this (one older file kept)
const ADMIT_MS = 30 * 1000;                    // a turn that is not admitted within this fails (the dispatcher never waits on it)
const MESSAGE_MAX = 64 * 1024;                 // characters of a request's message
// What a net turn is reserved for before it starts (package C books the real use at settle): the message plus room for the
// agent's own context, and a ceiling on what it writes. Conservative on purpose; the budget books unknown prices at its worst case.
const RESERVE_CONTEXT_TOKENS = 30000;
const RESERVE_OUTPUT_TOKENS = 16000;
const ID_OK = (v) => typeof v === 'string' && v.length > 0 && v.length <= 80 && !/[\u0000-\u001f\u007f]/.test(v);

const clampMs = (v, { def, max }) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(1000, Math.round(n))) : def; };
const ownMs = (v, def) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.max(1000, Math.round(n)) : def; };
/** R22: how long a request may wait in the queue: its own limit (protocol default 60 s), never above 10 minutes. */
const effectiveQueueMs = (reqMs) => Math.min(ownMs(reqMs, PROTOCOL_QUEUE_MS), QUEUE_CAP_MS);
const str = (v, n = 80) => (typeof v === 'string' ? v.slice(0, n) : '');
const iso = (ms) => new Date(ms).toISOString();
const jparse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

function createTasks({ dataDir, deps = {}, now = Date.now, setTimer = null } = {}) {
  const ev = new EventEmitter();
  const timers = new Map();      // task id -> run-deadline timer handle
  const reservations = new Map(); // task id -> the budget handle of its spend reservation (settled exactly once)
  const admitting = new Set();   // agents with a task between "turn requested" and "admitted"
  let db = null;
  let ticker = null;
  let dispatching = false;
  let recovered = false;

  const dep = () => deps;
  const startTimer = (fn, ms) => {
    if (typeof setTimer === 'function') return setTimer(fn, ms);
    const h = setTimeout(fn, ms);
    if (h && h.unref) h.unref();
    return h;
  };
  const stopTimer = (h) => {
    if (!h) return;
    try { if (typeof h.cancel === 'function') h.cancel(); else if (typeof h.clear === 'function') h.clear(); else clearTimeout(h); } catch { /* ignore */ }
  };
  const isOn = () => {
    try { return typeof deps.isOn === 'function' ? !!deps.isOn() : require('./enabled').isOn(); } catch { return false; }
  };
  const file = () => path.join(dataDir, 'net', 'tasks.db');

  // ── the link layer (lib/net/shares.js, package D): every check re-reads it; a missing module or file shares nothing ──
  const sharesLib = () => { try { return require('./shares'); } catch { return null; } };
  function getLink(linkId) {
    try { if (typeof deps.getLink === 'function') return deps.getLink(linkId); const s = sharesLib(); return s && typeof s.getLink === 'function' ? s.getLink(linkId) : null; } catch { return null; }
  }
  function shareFor(linkId, agent) {
    try { if (typeof deps.shareFor === 'function') return deps.shareFor(linkId, agent); const s = sharesLib(); return s && typeof s.shareFor === 'function' ? s.shareFor(linkId, agent) : null; } catch { return null; }
  }
  /** R22: how long a net turn may run: its own limit (protocol default 120 s), never above the share's runTtlMs for the link
   *  (default 15 min, max 2 h) nor the one the share sets for this agent: the smallest applies. */
  function effectiveRunMs(reqMs, linkId, agent) {
    let ms = Math.min(ownMs(reqMs, PROTOCOL_RUN_MS), clampMs(limitsOf(linkId).runTtlMs, RUN_TTL));
    try {
      const e = shareFor(linkId, agent);
      const a = e && e.limits && typeof e.limits === 'object' ? Number(e.limits.runTtlMs) : NaN;
      if (Number.isFinite(a) && a > 0) ms = Math.min(ms, Math.max(1000, Math.round(a)));
    } catch { /* the link's limit stands */ }
    return ms;
  }
  function limitsOf(linkId) {
    try {
      if (typeof deps.limitsFor === 'function') return deps.limitsFor(linkId) || {};
      const s = sharesLib(); const all = s && typeof s.sharesOf === 'function' ? s.sharesOf(linkId) : null;
      return (all && all.limits && typeof all.limits === 'object') ? all.limits : {};
    } catch { return {}; }
  }
  /** null when this link may use this agent now; else the reason. Only an 'active' link with a share for the agent may start anything. */
  function accessProblem(linkId, agent) {
    const link = getLink(linkId);
    if (!link || link.state !== 'active') return 'link_not_active';
    if (!shareFor(linkId, agent)) return 'not_shared';
    return null;
  }

  // ── spend (lib/net/budget.js, package C): a net turn never starts without a reservation; it is settled exactly once ──
  const budgetLib = () => {
    try { if (deps.budget && typeof deps.budget.reserve === 'function') return { b: deps.budget, estimate: deps.budget.estimate || null }; } catch { /* fall through */ }
    try { const m = require('./budget'); return { b: m.getBudget(), estimate: m.estimate }; } catch { return null; }
  };
  /** Reserve before the turn: { ok:true } or { ok:false, reason }. No budget module, or no model to price: no turn (fail closed). */
  async function reserveFor(id, row, req) {
    const lib = budgetLib();
    if (!lib || !lib.b || typeof lib.b.reserve !== 'function') return { ok: false, reason: 'unavailable' };
    // The model the turn will really run on: the request's, else the share's serving model (which always wins in the net turn,
    // R5), else the agent's own. The share's model is handed to the turn too, so a share changed after this reservation is
    // refused there (the net rules refuse a model the share does not give) instead of running on a model nobody priced.
    let model = null;
    let shareModel = null;
    try { const sh = shareFor(row.link_id, row.agent); if (sh && typeof sh.model === 'string' && sh.model) shareModel = sh.model; } catch { /* none */ }
    try { model = (req.net && typeof req.net.model === 'string' && req.net.model) ? req.net.model : shareModel || (typeof deps.modelOf === 'function' ? await deps.modelOf(row.agent) : null); } catch { model = null; }
    const inputTokens = Math.ceil(String(req.message || '').length / 3) + RESERVE_CONTEXT_TOKENS;
    // No price, no turn: a missing or failing estimate is refused (an estimate of $0 would let a paid turn through on any headroom).
    if (typeof lib.estimate !== 'function') return { ok: false, reason: 'budget_unpriced' };
    let est;
    try { est = lib.estimate({ model, inputTokens, maxOutputTokens: RESERVE_OUTPUT_TOKENS }); } catch { est = null; }
    if (!est || typeof est !== 'object' || !(Number.isFinite(est.estTokens) && est.estTokens > 0) || !(Number.isFinite(est.estCost) && est.estCost >= 0)) return { ok: false, reason: 'budget_unpriced' };
    let r;
    try { r = lib.b.reserve({ linkId: row.link_id, agent: row.agent, model, estTokens: est.estTokens, estCost: est.estCost, paid: est.paid }); } catch { r = null; }
    // One request alone above the whole daily cost limit: the reason carries both amounts (lib/net/budget.js overLimitReason), so the other side can say them
    if (r && r.ok !== true && r.code === 'estimate-over-limit' && Number.isFinite(r.estimate) && Number.isFinite(r.limit)) return { ok: false, reason: require('./budget').overLimitReason(r.estimate, r.limit) };
    if (!r || r.ok !== true || !r.handle) return { ok: false, reason: `budget_${String((r && (r.code || r.reason || r.error)) || 'refused').replace(/[^a-z0-9_-]/gi, '').slice(0, 30) || 'refused'}` };
    reservations.set(id, { lib, handle: r.handle });
    return { ok: true, shareModel: req.net && req.net.model ? null : shareModel, pricedModel: typeof model === 'string' && model ? model : null };
  }
  /**
   * Settle the reservation once; only the first call does anything.
   * usage: what the turn reported. Without it the budget books the whole reservation (a turn that ran, or may have run,
   * never books less than it can prove). Only release: true (no work began: the start threw, admission was refused,
   * the task went back to the queue, or it ended before the start) books nothing.
   */
  const RELEASE = Object.freeze({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
  function settleFor(id, usage, { release = false } = {}) {
    const res = reservations.get(id);
    if (!res || res.inFlight) return;   // in flight: runNow settles it once the admission outcome is known
    reservations.delete(id);
    const u = release ? RELEASE : (usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : {});
    // No work began: the budget's own release() books nothing (its settle() never books less than the reservation for a
    // report of zero). A budget without release() (an older or stand-in one) gets the zero report as before.
    try {
      if (release && typeof res.lib.b.release === 'function') res.lib.b.release(res.handle);
      else res.lib.b.settle(res.handle, u);
    } catch { /* the budget recovers open reservations itself */ }
  }

  // ── the link's audit log: data/net/links/<id>/audit.jsonl (who asked, agent, task, state, sizes, usage; never message text) ──
  function audit(r, extra) {
    try {
      if (!r || !dataDir || !LINK_ID_RE.test(String(r.link_id || ''))) return;
      const dir = path.join(dataDir, 'net', 'links', r.link_id);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const f = path.join(dir, 'audit.jsonl');
      try { if (fs.statSync(f).size > AUDIT_MAX_BYTES) fs.renameSync(f, f + '.1'); } catch { /* none yet */ }
      const req = jparse(r.request_json);
      const res = jparse(r.result_json);
      const line = { at: iso(now()), taskId: r.task_id, caller: r.caller, agent: r.agent, state: r.state, ...(r.substate ? { substate: r.substate } : {}),
        ...(r.reason ? { reason: r.reason } : {}),
        // what the owner reads in this log for a request that was over the daily cost limit on its own: the same sentence the asking side gets
        ...(() => { try { const o = require('./budget').parseOverLimit(r.reason); return o ? { words: require('./budget').overLimitWords(o) } : {}; } catch { return {}; } })(),
        ...(r.turn_id ? { turnId: r.turn_id } : {}),
        sizes: { ...(req && typeof req.message === 'string' ? { message: req.message.length } : {}), ...(req && Array.isArray(req.attachments) ? { attachments: req.attachments.length } : {}), ...(res && typeof res.text === 'string' ? { result: res.text.length } : {}) },
        ...(r.usage_json ? { usage: jparse(r.usage_json) } : {}), ...(extra || {}) };
      fs.appendFileSync(f, JSON.stringify(line) + '\n', { mode: 0o600 });
    } catch { /* the audit line never breaks a task */ }
  }

  /** Open the db. create=false: only when the file already exists (so a read never creates it). Restart recovery runs on the first open. */
  function open(create) {
    if (db) return db;
    if (!dataDir) return null;
    const f = file();
    if (!create && !fs.existsSync(f)) return null;
    const Database = require('better-sqlite3');
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    try { fs.chmodSync(path.dirname(f), 0o700); } catch { /* best effort */ }
    db = new Database(f);
    try { fs.chmodSync(f, 0o600); } catch { /* best effort */ }
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY, link_id TEXT NOT NULL, share_id TEXT, caller TEXT NOT NULL, agent TEXT NOT NULL, context_id TEXT,
      turn_id TEXT, state TEXT NOT NULL, substate TEXT, queue_deadline INTEGER, run_deadline INTEGER, result_json TEXT, usage_json TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, reason TEXT, request_json TEXT
    ); CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state, agent);`);
    if (!recovered) { recovered = true; recover(); }
    return db;
  }

  /** At start-up: whatever was working (or being admitted) cannot be continued by this process. Queued rows stay queued. */
  function recover() {
    const t = now();
    const rows = db.prepare(`SELECT task_id FROM tasks WHERE state = 'working' OR (state = 'submitted' AND substate = 'admitted')`).all();
    for (const r of rows) db.prepare(`UPDATE tasks SET state='failed', substate=NULL, reason='callee_restarted', request_json=NULL, updated_at=? WHERE task_id=?`).run(t, r.task_id);
  }

  const rowOf = (id) => (db && typeof id === 'string' ? db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(id) : null);

  function update(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE task_id = ?`).run(...keys.map((k) => fields[k]), now(), id);
    const r = rowOf(id);
    audit(r);
    try { ev.emit('state', { taskId: id, state: r.state, substate: r.substate || null, reason: r.reason || null }); } catch { /* a listener must not break the task */ }
    if (TERMINAL.has(r.state)) {
      try { ev.emit('result', { taskId: id, state: r.state, result: accessProblem(r.link_id, r.agent) ? null : jparse(r.result_json) }); } catch { /* ignore */ }
      const h = timers.get(id); if (h) { stopTimer(h); timers.delete(id); }
      settleFor(id, jparse(r.usage_json));
    }
    return r;
  }

  function queuePos(r) {
    if (!(r.state === 'submitted' && r.substate === 'queued')) return null;
    return db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE agent = ? AND state='submitted' AND substate='queued' AND rowid <= (SELECT rowid FROM tasks WHERE task_id = ?)`).get(r.agent, r.task_id).n;
  }
  const queuedCount = () => (db ? db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE state='submitted' AND substate='queued'`).get().n : 0);
  const openCount = () => (db ? db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE state IN ('submitted','working')`).get().n : 0);

  function agentFree(agent) {
    const d = dep();
    if (admitting.has(agent)) return false;
    try { if (d.isBusy && d.isBusy(agent)) return false; } catch { return false; }
    try { if (d.personWaiting && d.personWaiting(agent)) return false; } catch { return false; }
    try { if (d.onCall && d.onCall(agent)) return false; } catch { return false; }   // the agent's person is on a live voice call with it: the call comes first
    return true;
  }

  // ── the dispatcher ─────────────────────────────────────────────────────────────────────────────────────────────────
  function ensureTicker() {
    if (ticker || !db || openCount() === 0) return;
    ticker = startTimer(() => { ticker = null; tick().catch(() => {}).then(ensureTicker); }, TICK_MS);
  }

  /** One dispatcher pass: live checks on running tasks, expire queued tasks past their deadline, then start the oldest queued task
   *  of each free agent. It never waits for a turn to be admitted (each start runs on its own, bounded by ADMIT_MS). */
  async function tick() {
    if (!db || dispatching) return;
    dispatching = true;
    try {
      const t = now();
      // Running work follows the switch and the link's current state and share (a paused link or a narrowed share stops it).
      for (const r of db.prepare(`SELECT * FROM tasks WHERE state='working'`).all()) {
        const why = !isOn() ? 'off' : accessProblem(r.link_id, r.agent);
        if (why) { update(r.task_id, { state: 'failed', substate: null, reason: why, request_json: null }); try { dep().abortTask && dep().abortTask(r.agent, r.turn_id); } catch { /* ignore */ } }
      }
      for (const r of db.prepare(`SELECT task_id FROM tasks WHERE state='submitted' AND substate='queued' AND queue_deadline IS NOT NULL AND queue_deadline <= ?`).all(t)) {
        update(r.task_id, { state: 'failed', substate: null, reason: 'queue_expired', request_json: null });
      }
      const agents = db.prepare(`SELECT DISTINCT agent FROM tasks WHERE state='submitted' AND substate='queued'`).all().map((r) => r.agent);
      for (const agent of agents) {
        const head = db.prepare(`SELECT * FROM tasks WHERE agent = ? AND state='submitted' AND substate='queued' ORDER BY rowid LIMIT 1`).get(agent);
        if (!head) continue;
        if (!isOn()) { update(head.task_id, { state: 'failed', substate: null, reason: 'off', request_json: null }); continue; }
        if (!agentFree(agent)) continue;
        runNow(head).catch(() => {});   // not awaited: one slow admission never holds up other agents' work
      }
    } finally { dispatching = false; }
    ensureTicker();
  }

  // ── running a task ─────────────────────────────────────────────────────────────────────────────────────────────────
  async function runNow(row) {
    if (!row || TERMINAL.has(row.state)) return row;   // ended before it ran (a listener of start()'s 'admitted' event canceled it): it stands
    const id = row.task_id;
    const d = dep();
    const req = jparse(row.request_json);
    if (!req || !req.net) { update(id, { state: 'failed', substate: null, reason: 'lost_request', request_json: null }); return rowOf(id); }
    const problem = accessProblem(row.link_id, row.agent);   // re-read now: a paused link or a narrowed share applies to queued work
    if (problem) { update(id, { state: 'failed', substate: null, reason: problem, request_json: null }); return rowOf(id); }
    if (typeof d.startNetTurn !== 'function') { update(id, { state: 'failed', substate: null, reason: 'unavailable', request_json: null }); return rowOf(id); }
    // Spend first: no reservation, no turn (the reservation is released if the turn is not admitted).
    admitting.add(row.agent);
    let resv;
    try { resv = await reserveFor(id, row, req); } finally { admitting.delete(row.agent); }
    // Canceled or stopped while reserving: the cancel stands (a refusal never overwrites it), a reservation made meanwhile is released.
    if (TERMINAL.has(rowOf(id).state)) { settleFor(id, null, { release: true }); return rowOf(id); }
    if (!resv.ok) { update(id, { state: 'failed', substate: null, reason: resv.reason, request_json: null }); return rowOf(id); }

    // While the admission is in flight a cancel or a removed link ends the task at once, but its reservation waits for the
    // outcome: released when admission is refused (no work began), booked when a turn started or the outcome stays unknown.
    // Marked before the 'admitted' event: a listener that cancels inside it finds the reservation held, and no turn starts.
    const resvEntry = reservations.get(id);
    if (resvEntry) resvEntry.inFlight = true;
    const landed = () => { if (resvEntry) resvEntry.inFlight = false; };
    admitting.add(row.agent);
    update(id, { state: 'submitted', substate: 'admitted', queue_deadline: null });
    if (TERMINAL.has(rowOf(id).state)) {   // canceled by a listener of that event: nothing started
      admitting.delete(row.agent);
      landed();
      settleFor(id, null, { release: true });
      return rowOf(id);
    }
    let h; let adm; let timedOut = false;
    try {
      // the share's model, as priced (the net rules refuse the turn if the share no longer gives it)
      h = d.startNetTurn({ agent: row.agent, message: req.message, net: { ...req.net, taskId: id, ...(resv.shareModel ? { model: resv.shareModel } : {}) },
        ...(resv.pricedModel ? { pricedModel: resv.pricedModel } : {}) });   // the turn refuses (409, priced again) if its model is not this one
      let tm = null;
      adm = await Promise.race([h.admitted, new Promise((r) => { tm = startTimer(() => { timedOut = true; r(null); }, ADMIT_MS); })]);
      stopTimer(tm);
    } catch (e) {
      admitting.delete(row.agent);
      landed();
      if (!h) settleFor(id, null, { release: true });   // the start itself threw: no work began (a failed admission may have, and books the reservation)
      if (!TERMINAL.has(rowOf(id).state)) update(id, { state: 'failed', substate: null, reason: 'start_failed', request_json: null });   // a cancel meanwhile stands
      settleFor(id, null);   // canceled meanwhile: booked now (nothing if already settled)
      return rowOf(id);
    }
    admitting.delete(row.agent);
    landed();

    if (timedOut) {
      // Never admitted in time: the task fails now; a turn admitted later for it is stopped at once. The outcome is unknown: booked.
      if (!TERMINAL.has(rowOf(id).state)) update(id, { state: 'failed', substate: null, reason: 'admission_timeout', request_json: null });   // a cancel meanwhile stands
      settleFor(id, null);
      Promise.resolve(h.admitted).then((late) => { if (late && late.ok && late.turnId) { try { d.abortTask && d.abortTask(row.agent, late.turnId); } catch { /* ignore */ } } }, () => {});
      setImmediate(() => { dispatchSoon(); });
      return rowOf(id);
    }
    const cur = rowOf(id);
    if (TERMINAL.has(cur.state)) {   // canceled, timed out or stopped while it was being admitted: a turn that did start is stopped
      if (adm && adm.ok && adm.turnId) { try { d.abortTask && d.abortTask(row.agent, adm.turnId); } catch { /* ignore */ } }
      const began = !!(adm && (adm.ok === true || adm.error === 'not_a_net_turn'));
      settleFor(id, null, { release: !began });   // refused: released; a turn started (then stopped): booked
      return cur;
    }
    if (!adm || adm.ok !== true || !adm.turnId) {
      const status = adm && adm.status;
      // Admission refused: no work began, so the reservation is released. not_a_net_turn means a turn did start (and was stopped): booked.
      if (!(adm && adm.ok === true) && !(adm && adm.error === 'not_a_net_turn')) settleFor(id, null, { release: true });
      if (adm && adm.ok === true) update(id, { state: 'failed', substate: null, reason: 'not_a_net_turn', request_json: null });   // admitted without a net turn id: never 'working'
      else if (status === 409 || status === 429 || status === 423 || status === undefined) {
        // The agent was taken between the check and the turn (a race): back to the queue with the deadline it was given at submission
        // (never a fresh one) and only within the caps, or refused when the caller wanted no queue.
        if (req.onBusy === 'queue') {
          const expires = Number.isFinite(req.queueExpiresAt) ? req.queueExpiresAt : row.created_at + effectiveQueueMs(req.queueTtlMs);
          if (expires <= now()) update(id, { state: 'failed', substate: null, reason: 'queue_expired', request_json: null });
          else if (queueFull(row.link_id, row.agent)) update(id, { state: 'failed', substate: null, reason: 'queue_full', request_json: null });
          else { update(id, { state: 'submitted', substate: 'queued', queue_deadline: expires }); ensureTicker(); }   // released above; running again makes a new one
        } else update(id, { state: 'rejected', substate: null, reason: 'busy', request_json: null });
      } else update(id, { state: 'failed', substate: null, reason: adm && adm.error === 'not_a_net_turn' ? 'not_a_net_turn' : adm && adm.error === 'unavailable' ? 'unavailable' : `refused_${Number.isInteger(status) ? status : 'unknown'}`, request_json: null });
      return rowOf(id);
    }

    const turnId = adm.turnId;
    const deadline = now() + effectiveRunMs(req.runTtlMs, row.link_id, row.agent);   // R22: the smallest of the request's and the share's
    update(id, { state: 'working', substate: null, turn_id: turnId, run_deadline: deadline });
    timers.set(id, startTimer(() => onRunTimeout(id), Math.max(1, deadline - now())));
    ensureTicker();   // the live checks (switch, link state, share) run every tick while work is open
    try {
      if (typeof h.onDelta === 'function') h.onDelta((text) => {
        const now_ = rowOf(id);   // no reply text after a cancel, a timeout or a stopped link: only while this very turn is the task's
        if (!now_ || now_.state !== 'working' || now_.turn_id !== turnId) return;
        try { ev.emit('delta', { taskId: id, text: String(text == null ? '' : text) }); } catch { /* ignore */ }
      });
    } catch { /* ignore */ }
    Promise.resolve(h.done).then((out) => finish(id, out), () => finish(id, { ok: false, text: '' })).catch(() => {});
    return rowOf(id);
  }

  function onRunTimeout(id) {
    timers.delete(id);
    if (!db) return;
    const r = rowOf(id);
    if (!r || r.state !== 'working') return;
    update(id, { state: 'failed', substate: null, reason: 'run_timeout', request_json: null });   // first: the turn's end then finds a finished task
    try { dep().abortTask && dep().abortTask(r.agent, r.turn_id); } catch { /* ignore */ }
    setImmediate(() => { dispatchSoon(); });
  }

  function finish(id, out) {
    if (!db) return;
    const r = rowOf(id);
    if (!r || TERMINAL.has(r.state)) { dispatchSoon(); return; }   // canceled or timed out meanwhile: the answer is dropped
    const ok = !!(out && out.ok !== false);
    const text = out && typeof out.text === 'string' ? out.text : '';
    update(id, {
      state: ok ? 'completed' : 'failed', substate: null, reason: ok ? null : 'turn_failed', request_json: null,
      result_json: JSON.stringify({ text }), usage_json: out && out.usage ? JSON.stringify(out.usage) : null,
    });
    dispatchSoon();
  }

  function dispatchSoon() { if (db && queuedCount() > 0) tick().catch(() => {}); }

  /** The link's queue cap (share limits, default 5) or the per-agent cap is reached. */
  function queueFull(linkId, agent) {
    const lim = limitsOf(linkId);
    const perLink = Number.isInteger(lim.queueMax) && lim.queueMax >= 0 ? lim.queueMax : QUEUE_MAX_PER_LINK;
    const linkQueued = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE link_id = ? AND state='submitted' AND substate='queued'`).get(linkId).n;
    const agentQueued = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE agent = ? AND state='submitted' AND substate='queued'`).get(agent).n;
    return linkQueued >= perLink || agentQueued >= QUEUE_MAX_PER_AGENT;
  }

  // ── the API ────────────────────────────────────────────────────────────────────────────────────────────────────────
  // A link id and a caller label are kept exactly as given (never cut): longer or with control characters is a bad request.
  function netOk(net) { return !!(net && typeof net === 'object' && ID_OK(net.linkId) && ID_OK(net.caller)); }

  /** start({ agent, net, message, attachments, onBusy, queueTtlMs, runTtlMs }) -> { taskId, state, substate?, queuePos?, reason? } */
  async function start({ agent, net, message, attachments, onBusy, queueTtlMs, runTtlMs } = {}) {
    if (!isOn()) return { state: 'rejected', reason: 'off' };
    if (typeof agent !== 'string' || !agent || !netOk(net) || typeof message !== 'string' || !message) return { state: 'rejected', reason: 'bad_request' };
    if (message.length > MESSAGE_MAX) return { state: 'rejected', reason: 'too_large' };
    // Files over a link come with a later package; until a net turn can receive them, a request with attachments is refused
    // rather than run without them.
    if (attachments !== undefined && !(Array.isArray(attachments) && attachments.length === 0)) return { state: 'rejected', reason: 'attachments_unsupported' };
    const problem = accessProblem(net.linkId, agent);
    if (problem) return { state: 'rejected', reason: problem };
    // Net turns run on the gateway and Claude client routes; an agent on the Codex client needs a serving model named in its share.
    try {
      const route = typeof deps.routeOf === 'function' ? await deps.routeOf(agent) : null;
      if (route === 'codex' && !(typeof net.model === 'string' && net.model)) return { state: 'rejected', reason: 'unsupported_route' };
    } catch { return { state: 'rejected', reason: 'unavailable' }; }
    if (!open(true)) return { state: 'rejected', reason: 'unavailable' };
    const id = `tk_${crypto.randomBytes(12).toString('hex')}`;
    const t = now();
    const cleanNet = { ...net, linkId: net.linkId, caller: net.caller, taskId: id };
    if (!LEVELS.includes(cleanNet.level)) delete cleanNet.level;
    const mode = onBusy === 'queue' ? 'queue' : 'reject';
    const req = { message, net: cleanNet, onBusy: mode, queueTtlMs, runTtlMs, queueExpiresAt: t + effectiveQueueMs(queueTtlMs) };   // the queue deadline is fixed at submission (R22)
    const insert = (state, substate, reason, qd) => db.prepare(`INSERT INTO tasks (task_id, link_id, share_id, caller, agent, context_id, state, substate, queue_deadline, reason, request_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, cleanNet.linkId, str(net.shareId) || null, cleanNet.caller, agent, str(net.contextId) || null, state, substate, qd || null, reason || null,
      state === 'rejected' ? null : JSON.stringify(req), t, t);
    const announce = (r) => { audit(r); try { ev.emit('state', { taskId: id, state: r.state, substate: r.substate || null, reason: r.reason || null }); } catch { /* ignore */ } };

    const earlierQueued = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE agent = ? AND state='submitted' AND substate='queued'`).get(agent).n > 0;
    if (!earlierQueued && agentFree(agent)) {
      admitting.add(agent);   // held from here, so a second start() in the same instant sees this agent as taken
      insert('submitted', 'admitted');
      announce(rowOf(id));
      admitting.delete(agent);
      const r = await runNow(rowOf(id));
      return summary(r);
    }
    if (mode === 'reject') { insert('rejected', null, 'busy'); announce(rowOf(id)); return summary(rowOf(id)); }

    if (queueFull(cleanNet.linkId, agent)) { insert('rejected', null, 'queue_full'); announce(rowOf(id)); return summary(rowOf(id)); }
    insert('submitted', 'queued', null, req.queueExpiresAt);
    announce(rowOf(id));
    ensureTicker();
    return summary(rowOf(id));
  }

  function summary(r) {
    const out = { taskId: r.task_id, state: r.state };
    if (r.substate) out.substate = r.substate;
    const pos = queuePos(r); if (pos) out.queuePos = pos;
    if (r.reason) out.reason = r.reason;
    return out;
  }

  /** The task when it belongs to this link AND this caller, else null. */
  function owned(taskId, net) {
    if (!netOk(net)) return null;
    if (!open(false)) return null;
    const r = rowOf(taskId);
    return r && r.link_id === net.linkId && r.caller === net.caller ? r : null;
  }

  function get(taskId, net) {
    const r = owned(taskId, net);
    if (!r) return null;
    // The result is given only while the link may still use this agent (a paused link or a narrowed share sees the state, not the words).
    const mayRead = !accessProblem(r.link_id, r.agent);
    const out = { taskId: r.task_id, state: r.state, substate: r.substate || null, reason: r.reason || null, contextId: r.context_id || null,
      result: mayRead ? jparse(r.result_json) : null, usage: mayRead ? jparse(r.usage_json) : null, createdAt: r.created_at, updatedAt: r.updated_at };
    const pos = queuePos(r); if (pos) out.queuePos = pos;
    return out;
  }

  function followUp(taskId, text, net) {
    const r = owned(taskId, net);
    if (!r) return { error: 'not_found' };
    if (TERMINAL.has(r.state)) return { error: 'finished' };
    if (r.state !== 'working' || !r.turn_id) return { error: 'not_running' };   // queued (or still being admitted): nothing is held for later
    if (typeof text !== 'string' || !text.trim()) return { error: 'empty' };
    const problem = accessProblem(r.link_id, r.agent);
    if (problem) return { error: problem };
    try {
      if (typeof dep().deliverFollowUp !== 'function') return { error: 'unavailable' };
      const out = dep().deliverFollowUp(r.agent, r.turn_id, r.task_id, text, net.linkName);
      return out && out.ok ? { ok: true } : { error: (out && out.error) || 'not_delivered' };
    } catch (e) { return { error: 'not_delivered' }; }
  }

  function cancel(taskId, net) {
    const r = owned(taskId, net);
    if (!r) return { error: 'not_found' };
    if (TERMINAL.has(r.state)) return { error: 'finished' };
    update(r.task_id, { state: 'canceled', substate: null, reason: 'canceled', request_json: null });   // first: the turn's end then finds a finished task
    if (r.state === 'working') { try { dep().abortTask && dep().abortTask(r.agent, r.turn_id); } catch { /* ignore */ } }
    setImmediate(() => { dispatchSoon(); });
    return { ok: true, state: 'canceled' };
  }

  /** A paused or removed link (or "stop all links"): its queued tasks are dropped and its running turns stopped. Returns the count. */
  function stopLink(linkId, reason = 'link_stopped') {
    if (!open(false)) return 0;
    const why = typeof reason === 'string' && /^[a-z_]{1,40}$/.test(reason) ? reason : 'link_stopped';
    const rows = linkId === '*' ? db.prepare(`SELECT * FROM tasks WHERE state IN ('submitted','working')`).all()
      : db.prepare(`SELECT * FROM tasks WHERE link_id = ? AND state IN ('submitted','working')`).all(String(linkId || ''));
    for (const r of rows) {
      update(r.task_id, { state: r.state === 'working' ? 'failed' : 'canceled', substate: null, reason: why, request_json: null });
      if (r.state === 'working' || r.substate === 'admitted') { try { dep().abortTask && dep().abortTask(r.agent, r.turn_id); } catch { /* ignore */ } }
    }
    if (rows.length) setImmediate(() => { dispatchSoon(); });
    return rows.length;
  }

  function init() {
    if (!open(true)) return false;
    ensureTicker();
    return true;
  }
  function configure(more) { Object.assign(deps, more || {}); }
  function close() {
    for (const h of timers.values()) stopTimer(h);
    timers.clear();
    stopTimer(ticker); ticker = null;
    if (db) { try { db.close(); } catch { /* ignore */ } db = null; }
  }

  return Object.assign(ev, { start, get, followUp, cancel, stopLink, init, configure, tick, close, file });
}

/** R17: removing a link runs this step (through lib/net/removal.js when it is there): the link's queued tasks are canceled
 *  and its running net turns stopped. Returns how many tasks it ended. */
function removeLinkTasks(linkId) {
  if (typeof linkId !== 'string' || !linkId || linkId === '*') return 0;   // one link at a time here; '*' is stop-all, not removal
  const n = getTasks().stopLink(linkId, 'link_removed');
  // Backstop (package C): whatever of this link is still reserved is booked at its reservation, so nothing of a removed
  // link holds a slot or vanishes from the month. Opens nothing when links were never used. A budget that cannot be
  // written (its database locked or broken) throws to the removal registry, which keeps the step and runs it again.
  let budgetMod = null;
  try { budgetMod = require('./budget'); } catch { /* no budget module */ }
  if (budgetMod) { const b = budgetMod.getBudget(); if (b && typeof b.closeLink === 'function') b.closeLink(linkId); }
  return n;
}

// The hub's own instance: data/net/tasks.db under the hub's data folder. Nothing is touched until it is used.
let shared = null;
function getTasks() {
  if (!shared) shared = createTasks({ dataDir: process.env.HUB_NET_DATA_DIR || path.join(__dirname, '..', '..', 'data'), deps: pendingDeps });
  return shared;
}
const pendingDeps = {};
/** configure(deps): called by sdk-chat at load with its __net functions (and later with limitsFor / allowed from the link layer). */
function configure(deps) { Object.assign(pendingDeps, deps || {}); }

module.exports = { createTasks, getTasks, configure, removeLinkTasks, TERMINAL: [...TERMINAL] };
// Register the removal step when the registry exists (package D); requiring it touches no disk.
try { const removal = require('./removal'); if (removal && typeof removal.onRemove === 'function') removal.onRemove('tasks', removeLinkTasks); } catch { /* not built yet: Maestro wires removeLinkTasks */ }
