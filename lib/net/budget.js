'use strict';
// Budget for requests that arrive over links: what a link may use is reserved BEFORE the work starts and settled
// AFTER it ends. The reservation uses the size estimate (worst case), so a request that is dropped half way, or a
// restart between the two steps, books the worst case and never nothing. Limits per link and per agent (requests per
// minute, running at once, tokens / cost / GPU time / bytes per day) and the share of the monthly cap that is kept for
// the owner are all checked in one immediate SQLite transaction, so two callers (or two processes) can never both
// pass the same remaining budget. Only a link in state 'active' may reserve. Limits come from the link's share
// (lib/net/shares.js sharesOf, re-read on every call); a limit the share leaves out gets DEFAULT_LIMITS, never "unlimited".
// Data: data/net/budget.db (mode 0600). Nothing is opened or written while links are off.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const { PLAN_PREFIXES, LOCAL_PREFIXES } = require('../billing');
const ledger = require('../ledger');

const HUB_DIR = path.join(__dirname, '..', '..');
const DEFAULT_FILE = () => process.env.HUB_NET_BUDGET_FILE || path.join(HUB_DIR, 'data', 'net', 'budget.db');
const DEFAULT_LIMITS = { rpm: 6, concurrent: 1, tokensPerDay: 200000, costPerDay: 1, queueMax: 5, fileMb: 25 };
const DEFAULT_RESERVE_PCT = 20;
// Largest input and largest output price (USD per 1M tokens) in the ledger table: used for a paid model with no price.
const WORST_PRICE = ledger.WORST_PRICE;

const DAILY = 'This link has used its daily allowance.';
const REFUSALS = {
  off: 'Links are switched off.',
  'no-share': 'This link has no share.',
  'not-active': 'This link is not active.',
  unreadable: 'Your Maestro could not read the limits, so the request was refused for safety.',
  'bad-estimate': 'The request had no usable size estimate.',
  rate: 'This link has made too many requests in the last minute. Try again shortly.',
  concurrent: 'This link already has as many requests running as its share allows.',
  'tokens-per-day': DAILY,
  'cost-per-day': DAILY,
  'estimate-over-limit': 'One request is estimated at more than the whole daily cost limit of this link, so it can never be taken.',
  'gpu-per-day': DAILY,
  'bytes-per-day': DAILY,
  'install-reserve': "Your Maestro keeps the rest of this month's spending for its owner, so requests over links are paused until the month resets.",
};

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const nonneg = (v) => num(v) && v >= 0;

function providerOf(model) {
  const m = String(model || '').toLowerCase();
  const i = m.indexOf('/');
  if (i > 0) return m.slice(0, i);
  // A bare id goes where the gateway client sends it (a bare claude-* id is the Anthropic API, which is paid).
  try { return String(require('../gateway-client').resolveProvider(String(model || '')).provider || 'unknown').toLowerCase(); } catch { return 'unknown'; }
}
function isPaid(model) {
  const p = providerOf(model);
  return !PLAN_PREFIXES.includes(p) && !LOCAL_PREFIXES.includes(p) && p !== 'linked';   // a linked model is paid for by nobody here
}

/** estimate({ model, inputTokens, maxOutputTokens }) -> { estTokens, estCost, paid } */
function estimate({ model, inputTokens, maxOutputTokens } = {}) {
  if (!nonneg(inputTokens) || !nonneg(maxOutputTokens) || !(maxOutputTokens > 0)) throw new Error('estimate needs inputTokens >= 0 and maxOutputTokens > 0');
  const paid = isPaid(model);
  let estCost = 0;
  if (paid) {
    const p = ledger.priceFor(model) || WORST_PRICE;
    estCost = (inputTokens * p[0] + maxOutputTokens * p[1]) / 1e6;
  }
  return { estTokens: inputTokens + maxOutputTokens, estCost, paid };
}

const LIMIT_KEYS = ['rpm', 'concurrent', 'tokensPerDay', 'costPerDay', 'queueMax', 'fileMb', 'gpuMsPerDay', 'bytesPerDay'];
/** effectiveLimits(share, agent) -> { link, agent } | null. link: every field (the link's value, else the default); agent: only the fields the agent's entry sets. Both are checked, separately. */
function effectiveLimits(link, agent) {
  if (!link || typeof link !== 'object') return null;
  const linkLim = link.limits && typeof link.limits === 'object' ? link.limits : {};
  const entry = Array.isArray(link.agents) ? link.agents.find((a) => a && a.agent === agent) : null;
  const agentLim = entry && entry.limits && typeof entry.limits === 'object' ? entry.limits : {};
  const out = { link: {}, agent: {} };
  for (const k of LIMIT_KEYS) {
    if (nonneg(linkLim[k])) out.link[k] = linkLim[k];
    else if (k in DEFAULT_LIMITS) out.link[k] = DEFAULT_LIMITS[k];
    if (nonneg(agentLim[k])) out.agent[k] = agentLim[k];
  }
  return out;
}

// lib/net/shares.js (the link and share store) is read on every call; a missing module or a throw refuses ('unreadable').
const sharesStore = (shares) => () => shares || require('./shares');
const limitsFrom = (store) => (linkId, agent) => effectiveLimits(store().sharesOf(linkId), agent);
const linkStateFrom = (store) => (linkId) => { const l = store().getLink(linkId); return l && typeof l.state === 'string' ? l.state : null; };
function defaultGetReservePct() { const n = require('../settings').getSetting('net', {}); return n && typeof n === 'object' ? n.ownerReservePct : undefined; }
/** The owner's share of the monthly cap that links may never use: an integer 0-100, else DEFAULT_RESERVE_PCT. */
const cleanPct = (v) => (Number.isInteger(v) && v >= 0 && v <= 100 ? v : DEFAULT_RESERVE_PCT);

function defaultGetMonthly() {
  const raw = require('../settings').getSetting('ledger', {});
  let cap;
  try { cap = ledger.cleanMonthly(raw).monthlyUsd; } catch (e) {
    const blank = !raw || typeof raw !== 'object' || raw.monthlyUsd == null || String(raw.monthlyUsd).trim() === '';
    if (blank) return { cap: null };
    throw e;
  }
  if (!cap) return { cap: null };
  const l = ledger.peekLedger();
  if (!l || (l.available && !l.available())) throw new Error('the ledger cannot be read');
  const m = l.monthlySpend();
  const o = l.monthlySpend({ excludeLinks: true });
  return { cap: m.cap, start: m.start, end: m.end, total: m.total, spentOutsideLinks: o.total };
}

// When a process started (Linux: field 22 of /proc/<pid>/stat, in clock ticks since boot); null where it cannot be read.
// Stored with the pid, so a new process that got the same pid is never taken for the one that made the reservation.
function procStart(pid) {
  try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st.slice(st.lastIndexOf(')') + 2).split(' ')[19] || null; } catch { return null; }
}
const defaultIsAlive = (pid, started) => {
  try { process.kill(pid, 0); } catch (e) { if (e && e.code === 'ESRCH') return false; }   // EPERM: it exists
  if (started == null) return true;
  const now = procStart(pid);
  return now == null || now === started;
};
const MIGRATIONS = [['pid', 'INTEGER'], ['pid_start', 'TEXT'], ['est_gpu_ms', 'INTEGER NOT NULL DEFAULT 0'], ['est_bytes', 'INTEGER NOT NULL DEFAULT 0']];

function createBudget({ file, now = Date.now, isOn, shares, getLimits, getLinkState, getMonthly, getReservePct, pid = process.pid, isAlive = defaultIsAlive } = {}) {
  const pidStart = procStart(pid);
  const fileOf = () => file || DEFAULT_FILE();
  const on = isOn || (() => require('./enabled').isOn());
  const store = sharesStore(shares);
  const limitsOf = getLimits || limitsFrom(store);
  const stateOf = getLinkState || linkStateFrom(store);
  const monthlyOf = getMonthly || defaultGetMonthly;
  const pctOf = () => cleanPct((getReservePct || defaultGetReservePct)());
  const boot = crypto.randomBytes(8).toString('hex');
  let db = null;

  function open() {
    if (db) return db;
    const f = fileOf();
    const Database = require('better-sqlite3');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const d = new Database(f);
    try { fs.chmodSync(f, 0o600); } catch {}
    d.pragma('journal_mode = WAL');
    d.pragma('busy_timeout = 5000');
    d.exec(`CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY, link_id TEXT NOT NULL, agent TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, settled_at INTEGER,
      day TEXT NOT NULL, est_tokens INTEGER NOT NULL, est_cost REAL NOT NULL, paid INTEGER NOT NULL, tokens INTEGER, cost REAL,
      cost_source TEXT, model TEXT, gpu_ms INTEGER, bytes INTEGER, boot TEXT NOT NULL, pid INTEGER, pid_start TEXT,
      est_gpu_ms INTEGER NOT NULL DEFAULT 0, est_bytes INTEGER NOT NULL DEFAULT 0
    ); CREATE INDEX IF NOT EXISTS reservations_link_day ON reservations(link_id, day); CREATE INDEX IF NOT EXISTS reservations_state ON reservations(state);`);
    const have = new Set(d.prepare('PRAGMA table_info(reservations)').all().map((c) => c.name));
    for (const [name, type] of MIGRATIONS) if (!have.has(name)) d.exec(`ALTER TABLE reservations ADD COLUMN ${name} ${type}`);
    d.transaction(() => sweep(d)).immediate();
    db = d;
    return db;
  }
  // A restart between reserve and settle books the worst case, never nothing. Only the rows of a process that is gone (by pid
  // and its start time): a row of another boot whose process is still alive is that process's own open request. Run when the
  // database opens and again inside every reserve, so a process that died while this one runs never holds a slot.
  function sweep(d) {
    const rows = d.prepare("SELECT id, pid, pid_start FROM reservations WHERE state = 'open' AND boot <> ?").all(boot);
    if (!rows.length) return;
    const upd = d.prepare(`UPDATE reservations SET state = 'settled', settled_at = ?, tokens = est_tokens, cost = est_cost, cost_source = 'restart',
      gpu_ms = est_gpu_ms, bytes = est_bytes WHERE id = ? AND state = 'open'`);
    for (const r of rows) {
      let dead = r.pid == null || r.pid === pid;
      if (!dead) { try { dead = !isAlive(r.pid, r.pid_start); } catch { dead = false; } }
      if (dead) upd.run(now(), r.id);
    }
  }

  const refuse = (code, extra) => ({ ok: false, code, text: REFUSALS[code], ...(extra || {}) });
  const today = () => ledger.localDay(now());
  const BOOKED_TOKENS = `COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(tokens, est_tokens) ELSE est_tokens END), 0)`;
  const BOOKED_COST = `COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(cost, est_cost) ELSE est_cost END), 0)`;

  const BOOKED_GPU = `COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(gpu_ms, est_gpu_ms) ELSE est_gpu_ms END), 0)`;
  const BOOKED_BYTES = `COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(bytes, est_bytes) ELSE est_bytes END), 0)`;

  function reserve({ linkId, agent, model, estTokens, estCost, paid, estGpuMs, estBytes } = {}) {
    if (!on()) return refuse('off');
    if (typeof linkId !== 'string' || !linkId || linkId.length > 100 || !num(estTokens) || !(estTokens > 0) || !nonneg(estCost)) return refuse('bad-estimate');
    // Not told: a request for a paid model (or with a price) is paid, whatever its estimate.
    const isPaidReq = paid === undefined ? (estCost > 0 || (model != null && isPaid(model))) : !!paid;
    const gpuGiven = nonneg(estGpuMs), bytesGiven = nonneg(estBytes);
    const gpuEst = gpuGiven ? Math.ceil(estGpuMs) : 0;
    const bytesEst = bytesGiven ? Math.ceil(estBytes) : 0;
    let state;
    try { state = stateOf(linkId); } catch { return refuse('unreadable'); }
    if (state !== 'active') return refuse('not-active');
    let lim;
    try { lim = limitsOf(linkId, agent); } catch { return refuse('unreadable'); }
    if (!lim) return refuse('no-share');
    // A getLimits that returns one flat object means link limits only.
    const scopes = [{ where: 'link_id = ?', args: [linkId], L: lim.link && typeof lim.link === 'object' ? lim.link : lim }];
    const agentL = lim.link && typeof lim.link === 'object' ? lim.agent : null;
    if (agentL && typeof agentL === 'object' && Object.keys(agentL).length) scopes.push({ where: 'link_id = ? AND agent IS ?', args: [linkId, agent == null ? null : String(agent)], L: agentL });
    // Where GPU time or bytes are limited, a request must say how much it may use (0 is an answer; nothing is not).
    if (scopes.some((s) => num(s.L.gpuMsPerDay)) && !gpuGiven) return refuse('bad-estimate');
    if (scopes.some((s) => num(s.L.bytesPerDay)) && !bytesGiven) return refuse('bad-estimate');
    try {
      const d = open();
      const tx = d.transaction(() => {
        sweep(d);
        const t = now();
        const day = today();
        const money = isPaidReq || estCost > 0;
        for (const { where, args, L } of scopes) {
          // model calls (agent '_model') are rate-limited per model by lib/net/model-serve.js itself; every other check still applies.
          // Transfer reservations (agent '_files') skip the rpm AND concurrent checks: they ride beside the model chat's own reservation.
          if (num(L.rpm) && agent !== '_model' && agent !== '_files') {
            const rate = d.prepare(`SELECT COUNT(*) AS n FROM reservations WHERE ${where} AND created_at > ? AND COALESCE(cost_source, '') <> 'released'`).get(...args, t - 60000).n;
            if (rate >= L.rpm) return refuse('rate');
          }
          if (num(L.concurrent) && agent !== '_files') {
            const open_ = d.prepare(`SELECT COUNT(*) AS n FROM reservations WHERE ${where} AND state = 'open'`).get(...args).n;
            if (open_ >= L.concurrent) return refuse('concurrent');
          }
          const sums = d.prepare(`SELECT ${BOOKED_TOKENS} AS tokens, ${BOOKED_COST} AS cost, ${BOOKED_GPU} AS gpu, ${BOOKED_BYTES} AS bytes
            FROM reservations WHERE ${where} AND day = ?`).get(...args, day);
          // The link-wide tokensPerDay is meant for agent requests; a model call is held to its per-model limit (model-serve.js) instead.
          if (num(L.tokensPerDay) && !(agent === '_model' && where === 'link_id = ?') && sums.tokens + estTokens > L.tokensPerDay) return refuse('tokens-per-day');
          // One request alone estimated above the whole daily limit (whatever was spent): not "used up", it can never fit.
          if (money && num(L.costPerDay) && estCost > L.costPerDay) return refuse('estimate-over-limit', { estimate: estCost, limit: L.costPerDay });
          if (money && num(L.costPerDay) && (sums.cost + estCost > L.costPerDay || (estCost === 0 && sums.cost >= L.costPerDay))) return refuse('cost-per-day');
          if (num(L.gpuMsPerDay) && (sums.gpu + gpuEst > L.gpuMsPerDay || sums.gpu >= L.gpuMsPerDay)) return refuse('gpu-per-day');
          if (num(L.bytesPerDay) && bytesEst > 0 && sums.bytes + bytesEst > L.bytesPerDay) return refuse('bytes-per-day');
        }
        if (money) {
          let m;
          try { m = monthlyOf(); } catch { return refuse('unreadable'); }
          if (m && m.cap) {
            const pct = pctOf();
            const line = m.cap * (100 - pct) / 100;
            // Link spend this month = what was settled this month (by settle time, so a request made before the reset counts in the
            // month its cost landed in, as in the ledger) plus every request still open, whenever it was made. Taken on top of the
            // larger of the ledger's whole paid month and its spend outside links, so neither a missing nor a lower ledger row hides any.
            const settledHere = d.prepare(`SELECT COALESCE(SUM(COALESCE(cost, est_cost)), 0) AS c FROM reservations WHERE state = 'settled' AND settled_at >= ? AND settled_at < ?`).get(m.start, m.end).c;
            const openNow = d.prepare("SELECT COALESCE(SUM(est_cost), 0) AS c FROM reservations WHERE state = 'open'").get().c;
            const total = num(m.total) ? m.total : 0, outside = num(m.spentOutsideLinks) ? m.spentOutsideLinks : 0;
            const used = Math.max(total, outside + settledHere) + openNow;
            if (used + estCost > line || (estCost === 0 && used >= line)) return refuse('install-reserve');
          }
        }
        const id = crypto.randomBytes(8).toString('hex');
        d.prepare(`INSERT INTO reservations (id, link_id, agent, state, created_at, day, est_tokens, est_cost, paid, model, boot, pid, pid_start, est_gpu_ms, est_bytes)
          VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, linkId, agent == null ? null : String(agent), t, day, Math.ceil(estTokens), estCost, isPaidReq ? 1 : 0, model == null ? null : String(model).slice(0, 200), boot, pid, pidStart, gpuEst, bytesEst);
        return { ok: true, handle: { id, linkId, agent, estTokens, estCost, paid: isPaidReq } };
      });
      return tx.immediate();
    } catch { return refuse('unreadable'); }
  }

  const booking = (r) => ({ tokens: r.tokens, cost: r.cost, costSource: r.cost_source });

  function settle(handleOrId, usage) {
    const id = handleOrId && typeof handleOrId === 'object' ? handleOrId.id : handleOrId;
    if (typeof id !== 'string') return null;
    try { return settleTx(id, usage); } catch (e) { console.error('[net-budget] settle failed:', e.message); return null; }   // the open row stays and is booked at its reservation on the next start
  }
  function settleTx(id, usage) {
    const d = open();
    return d.transaction(() => {
      const r = d.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
      if (!r) return null;
      if (r.state === 'settled') return booking(r);
      const u = usage && typeof usage === 'object' ? usage : {};
      const model = u.model != null ? String(u.model).slice(0, 200) : r.model;
      // A usage value counts only when it is a finite number >= 0; settle never books less than it can prove.
      // No real call reads zero input: a report of 0 input is no report of the input side.
      const hasIn = nonneg(u.inputTokens) && u.inputTokens > 0, hasOut = nonneg(u.outputTokens), hasCost = nonneg(u.costUsd);
      const both = hasIn && hasOut;
      // Paid when the reservation said so or the model the usage names is paid; a plan or local call books no money, even when
      // its client reports an API-equivalent cost.
      const paid = !!r.paid || (u.model != null && isPaid(u.model));
      const sum = both ? u.inputTokens + u.outputTokens : 0;
      let tokens, cost, source;
      // A reported cost of 0 with no tokens is no report (a refusal's zero, a provider that said nothing): the reservation is booked.
      if (hasCost && (u.costUsd > 0 || sum > 0)) {
        cost = paid ? u.costUsd : 0; source = paid ? 'reported' : 'estimated';
        tokens = sum > 0 ? sum : r.est_tokens;
      } else if (sum > 0) {
        tokens = sum;
        const factor = nonneg(u.priceFactor) && u.priceFactor > 0 ? u.priceFactor : 1;
        if (!paid) { cost = 0; source = 'estimated'; }
        else {
          const cr = nonneg(u.cacheRead) ? u.cacheRead : 0, cw = nonneg(u.cacheWrite) ? u.cacheWrite : 0;
          const est = ledger.estimateCost(model, Math.max(0, u.inputTokens - cr - cw), u.outputTokens, { cacheRead: cr, cacheWrite: cw });
          if (est != null) { cost = est * factor; source = 'estimated'; }
          else { cost = (u.inputTokens * WORST_PRICE[0] + u.outputTokens * WORST_PRICE[1]) / 1e6 * (factor > 1 ? factor : 1); source = 'worst-case'; }
        }
      } else {
        tokens = r.est_tokens; cost = r.est_cost; source = 'reserved';
      }
      d.prepare(`UPDATE reservations SET state = 'settled', settled_at = ?, tokens = ?, cost = ?, cost_source = ?, model = ?, gpu_ms = ?, bytes = ? WHERE id = ?`)
        .run(now(), Math.round(tokens), cost, source, model == null ? null : model, nonneg(u.gpuMs) ? Math.round(u.gpuMs) : r.est_gpu_ms, nonneg(u.bytes) ? Math.round(u.bytes) : r.est_bytes, id);
      return booking(d.prepare('SELECT * FROM reservations WHERE id = ?').get(id));
    }).immediate();
  }

  /** usage(linkId, { day }) -> { day, tokens, cost, gpuMs, bytes, open, reservedTokens, reservedCost, requests } */
  function usage(linkId, { day } = {}) {
    const dy = day || today();
    if (!on()) return { day: dy, tokens: 0, cost: 0, gpuMs: 0, bytes: 0, open: 0, reservedTokens: 0, reservedCost: 0, requests: 0, off: true };
    const r = open().prepare(`SELECT COALESCE(SUM(CASE WHEN COALESCE(cost_source, '') <> 'released' THEN 1 END), 0) AS requests,
      ${BOOKED_TOKENS} AS tokens, ${BOOKED_COST} AS cost,
      ${BOOKED_GPU} AS gpuMs, ${BOOKED_BYTES} AS bytes,
      COALESCE(SUM(CASE WHEN state = 'open' THEN 1 END), 0) AS open,
      COALESCE(SUM(CASE WHEN state = 'open' THEN est_tokens END), 0) AS reservedTokens,
      COALESCE(SUM(CASE WHEN state = 'open' THEN est_cost END), 0) AS reservedCost
      FROM reservations WHERE link_id = ? AND day = ?`).get(linkId, dy);
    return { day: dy, tokens: r.tokens, cost: r.cost, gpuMs: r.gpuMs, bytes: r.bytes, open: r.open, reservedTokens: r.reservedTokens, reservedCost: r.reservedCost, requests: r.requests };
  }

  /**
   * closeLink(linkId) -> number of reservations closed. For a link that is being removed: every request of it still open is
   * booked at its reservation (it may have run), so nothing of it holds a slot or vanishes from the month. Normally each one
   * was already settled when its task ended; this is the backstop. Opens nothing while links are off.
   */
  function closeLink(linkId) {
    if (typeof linkId !== 'string' || !linkId) return 0;
    if (!db && !on() && !fs.existsSync(fileOf())) return 0;   // links off and never used: nothing to close, nothing created
    const d = open();
    return d.prepare(`UPDATE reservations SET state = 'settled', settled_at = ?, tokens = est_tokens, cost = est_cost, cost_source = 'removed',
      gpu_ms = est_gpu_ms, bytes = est_bytes WHERE link_id = ? AND state = 'open'`).run(now(), linkId).changes;
  }

  /**
   * release(handle) -> booking | null. For a request that never started (admission refused, cancelled before its turn
   * began): books nothing (tokens, cost, GPU time and bytes 0, cost_source 'released') and does not count toward the rate.
   * Only the in-process caller that knows no model ran may call it; anything that ran, or may have run, is settle()d.
   * Already settled: the stored booking, unchanged.
   */
  function release(handleOrId) {
    const id = handleOrId && typeof handleOrId === 'object' ? handleOrId.id : handleOrId;
    if (typeof id !== 'string') return null;
    try {
      const d = open();
      return d.transaction(() => {
        const r = d.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
        if (!r) return null;
        if (r.state === 'settled') return booking(r);
        d.prepare(`UPDATE reservations SET state = 'settled', settled_at = ?, tokens = 0, cost = 0, cost_source = 'released', gpu_ms = 0, bytes = 0 WHERE id = ?`).run(now(), id);
        return booking(d.prepare('SELECT * FROM reservations WHERE id = ?').get(id));
      }).immediate();
    } catch (e) { console.error('[net-budget] release failed:', e.message); return null; }
  }

  return { reserve, settle, release, usage, closeLink, boot };
}

let shared = null;
function getBudget() { return shared || (shared = createBudget()); }

// The 'estimate-over-limit' refusal travels as ONE reason string (the wire allows only [A-Za-z0-9_.-], 64 characters):
// 'budget_estimate-over-limit_<estimate in cents>_<limit in cents>' (+ '_model' when a model was asked, not an agent).
const OVER = 'budget_estimate-over-limit';
const cents = (usd) => Math.min(1e12, Math.max(0, Math.round(usd * 100)));
function overLimitReason(estimate, limit, { model = false } = {}) {
  return `${OVER}_${Math.max(cents(estimate), Math.floor(cents(limit)) + 1)}_${cents(limit)}${model ? '_model' : ''}`;
}
/** -> { estimate, limit, model } in dollars, or null when the reason is not this refusal. */
function parseOverLimit(reason) {
  const m = /^budget_estimate-over-limit_(\d{1,13})_(\d{1,13})(_model)?$/.exec(String(reason || ''));
  return m ? { estimate: Number(m[1]) / 100, limit: Number(m[2]) / 100, model: !!m[3] } : null;
}
const usd2 = (n) => '$' + Number(n).toFixed(2);
/** The sentence for both sides. what: 'agent' | 'model'. */
function overLimitWords({ estimate, limit, model = false }) {
  return `One request to this ${model ? 'model' : 'agent'} is estimated at ${usd2(estimate)}, more than this link's daily limit of ${usd2(limit)}; the other install's owner can raise the limit.`;
}

module.exports = { createBudget, getBudget, estimate, effectiveLimits, DEFAULT_LIMITS, DEFAULT_RESERVE_PCT, WORST_PRICE, REFUSALS, overLimitReason, parseOverLimit, overLimitWords };
