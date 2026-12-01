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
const WORST_PRICE = [Math.max(...ledger.PRICES.map((r) => r[1][0])), Math.max(...ledger.PRICES.map((r) => r[1][1]))];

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
  return m.startsWith('claude') ? 'claude-sdk' : 'unknown';
}
function isPaid(model) {
  const p = providerOf(model);
  return !PLAN_PREFIXES.includes(p) && !LOCAL_PREFIXES.includes(p);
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

/** effectiveLimits(share, agent) -> limits | null: the smaller of the link's and the agent's own value per field, else the default. */
function effectiveLimits(link, agent) {
  if (!link || typeof link !== 'object') return null;
  const linkLim = link.limits && typeof link.limits === 'object' ? link.limits : {};
  const entry = Array.isArray(link.agents) ? link.agents.find((a) => a && a.agent === agent) : null;
  const agentLim = entry && entry.limits && typeof entry.limits === 'object' ? entry.limits : {};
  const out = {};
  for (const k of ['rpm', 'concurrent', 'tokensPerDay', 'costPerDay', 'queueMax', 'fileMb', 'gpuMsPerDay', 'bytesPerDay']) {
    const vals = [linkLim[k], agentLim[k]].filter(nonneg);
    if (vals.length) out[k] = Math.min(...vals);
    else if (k in DEFAULT_LIMITS) out[k] = DEFAULT_LIMITS[k];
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
  const l = ledger.peekLedger();
  if (!l) return { cap: null };
  const m = l.monthlySpend();
  const o = l.monthlySpend({ excludeLinks: true });
  return { cap: m.cap, start: m.start, end: m.end, spentOutsideLinks: o.total };
}

function createBudget({ file, now = Date.now, isOn, shares, getLimits, getLinkState, getMonthly, getReservePct } = {}) {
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
      cost_source TEXT, model TEXT, gpu_ms INTEGER, bytes INTEGER, boot TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS reservations_link_day ON reservations(link_id, day); CREATE INDEX IF NOT EXISTS reservations_state ON reservations(state);`);
    // A restart between reserve and settle books the worst case, never nothing.
    d.prepare(`UPDATE reservations SET state = 'settled', settled_at = ?, tokens = est_tokens, cost = est_cost, cost_source = 'restart'
      WHERE state = 'open' AND boot <> ?`).run(now(), boot);
    db = d;
    return db;
  }

  const refuse = (code) => ({ ok: false, code, text: REFUSALS[code] });
  const today = () => ledger.localDay(now());
  const BOOKED_TOKENS = `COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(tokens, est_tokens) ELSE est_tokens END), 0)`;
  const BOOKED_COST = `COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(cost, est_cost) ELSE est_cost END), 0)`;

  function reserve({ linkId, agent, model, estTokens, estCost, paid } = {}) {
    if (!on()) return refuse('off');
    if (typeof linkId !== 'string' || !linkId || linkId.length > 100 || !num(estTokens) || !(estTokens > 0) || !nonneg(estCost)) return refuse('bad-estimate');
    const isPaidReq = paid === undefined ? estCost > 0 : !!paid;
    let state;
    try { state = stateOf(linkId); } catch { return refuse('unreadable'); }
    if (state !== 'active') return refuse('not-active');
    let lim;
    try { lim = limitsOf(linkId, agent); } catch { return refuse('unreadable'); }
    if (!lim) return refuse('no-share');
    try {
      const d = open();
      const tx = d.transaction(() => {
        const t = now();
        const day = today();
        const rate = d.prepare('SELECT COUNT(*) AS n FROM reservations WHERE link_id = ? AND created_at > ?').get(linkId, t - 60000).n;
        if (rate >= lim.rpm) return refuse('rate');
        const open_ = d.prepare("SELECT COUNT(*) AS n FROM reservations WHERE link_id = ? AND state = 'open'").get(linkId).n;
        if (open_ >= lim.concurrent) return refuse('concurrent');
        const sums = d.prepare(`SELECT ${BOOKED_TOKENS} AS tokens, ${BOOKED_COST} AS cost,
          COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(gpu_ms, 0) END), 0) AS gpu,
          COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(bytes, 0) END), 0) AS bytes
          FROM reservations WHERE link_id = ? AND day = ?`).get(linkId, day);
        if (sums.tokens + estTokens > lim.tokensPerDay) return refuse('tokens-per-day');
        if (estCost > 0 && sums.cost + estCost > lim.costPerDay) return refuse('cost-per-day');
        if (num(lim.gpuMsPerDay) && sums.gpu >= lim.gpuMsPerDay) return refuse('gpu-per-day');
        if (num(lim.bytesPerDay) && sums.bytes >= lim.bytesPerDay) return refuse('bytes-per-day');
        if (estCost > 0) {
          let m;
          try { m = monthlyOf(); } catch { return refuse('unreadable'); }
          if (m && m.cap) {
            const pct = pctOf();
            const line = m.cap * (100 - pct) / 100;
            const viaLinks = d.prepare(`SELECT ${BOOKED_COST} AS cost FROM reservations WHERE created_at >= ? AND created_at < ?`).get(m.start, m.end).cost;
            const used = (num(m.spentOutsideLinks) ? m.spentOutsideLinks : 0) + viaLinks;
            if (used + estCost > line) return refuse('install-reserve');
          }
        }
        const id = crypto.randomBytes(8).toString('hex');
        d.prepare(`INSERT INTO reservations (id, link_id, agent, state, created_at, day, est_tokens, est_cost, paid, model, boot)
          VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`).run(id, linkId, agent == null ? null : String(agent), t, day, Math.round(estTokens), estCost, isPaidReq ? 1 : 0, model == null ? null : String(model).slice(0, 200), boot);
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
      const hasIn = num(u.inputTokens), hasOut = num(u.outputTokens), hasCost = num(u.costUsd);
      let tokens, cost, source;
      if (!hasIn && !hasOut && !hasCost) {
        tokens = r.est_tokens; cost = r.est_cost; source = 'reserved';
      } else {
        tokens = hasIn || hasOut ? (hasIn ? u.inputTokens : 0) + (hasOut ? u.outputTokens : 0) : r.est_tokens;
        if (hasCost) { cost = u.costUsd; source = 'reported'; }
        else if (!r.paid) { cost = 0; source = 'estimated'; }
        else {
          const est = ledger.estimateCost(model, hasIn ? u.inputTokens : 0, hasOut ? u.outputTokens : 0);
          if (est != null) { cost = est; source = 'estimated'; }
          else { cost = ((hasIn ? u.inputTokens : 0) * WORST_PRICE[0] + (hasOut ? u.outputTokens : 0) * WORST_PRICE[1]) / 1e6; source = 'worst-case'; }
        }
      }
      d.prepare(`UPDATE reservations SET state = 'settled', settled_at = ?, tokens = ?, cost = ?, cost_source = ?, model = ?, gpu_ms = ?, bytes = ? WHERE id = ?`)
        .run(now(), Math.round(tokens), cost, source, model == null ? null : model, nonneg(u.gpuMs) ? Math.round(u.gpuMs) : null, nonneg(u.bytes) ? Math.round(u.bytes) : null, id);
      return booking(d.prepare('SELECT * FROM reservations WHERE id = ?').get(id));
    }).immediate();
  }

  /** usage(linkId, { day }) -> { day, tokens, cost, gpuMs, bytes, open, reservedTokens, reservedCost, requests } */
  function usage(linkId, { day } = {}) {
    const dy = day || today();
    const r = open().prepare(`SELECT COUNT(*) AS requests,
      ${BOOKED_TOKENS} AS tokens, ${BOOKED_COST} AS cost,
      COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(gpu_ms, 0) END), 0) AS gpuMs,
      COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(bytes, 0) END), 0) AS bytes,
      COALESCE(SUM(CASE WHEN state = 'open' THEN 1 END), 0) AS open,
      COALESCE(SUM(CASE WHEN state = 'open' THEN est_tokens END), 0) AS reservedTokens,
      COALESCE(SUM(CASE WHEN state = 'open' THEN est_cost END), 0) AS reservedCost
      FROM reservations WHERE link_id = ? AND day = ?`).get(linkId, dy);
    return { day: dy, tokens: r.tokens, cost: r.cost, gpuMs: r.gpuMs, bytes: r.bytes, open: r.open, reservedTokens: r.reservedTokens, reservedCost: r.reservedCost, requests: r.requests };
  }

  return { reserve, settle, usage, boot };
}

let shared = null;
function getBudget() { return shared || (shared = createBudget()); }

module.exports = { createBudget, getBudget, estimate, effectiveLimits, DEFAULT_LIMITS, DEFAULT_RESERVE_PCT, WORST_PRICE, REFUSALS };
