'use strict';
// Spend ledger: one row per turn (agent, origin, model, tokens, cost, duration, tools) in
// data/ledger.db. Claude SDK turns report their API-equivalent cost directly (on a Max subscription
// that is what the same traffic would cost on the API, not a bill); gateway and Codex turns get a
// cost from the price table when the model is known, otherwise tokens only.
//
// What is SHOWN as spend is pay-per-use only: every row that a plan does not pay for and that did not run locally
// (lib/billing PLAN_PREFIXES, LOCAL_PREFIXES): API keys, cloud voice engines, a custom gateway, unknown routes. A
// metered provider missing from a list is therefore shown, never hidden. Plan rows (claude-sdk, codex-cli) keep their
// API-equivalent cost in the table, and today()/days() report it separately as planValue, an estimate of what the plan
// covers, never money. Local rows count in turns only. Nothing is changed at write time; the split is made when reading.
//
// Three more columns say which link a row was spent for (link) and who started the turn (caller_kind, caller_id); they are
// empty for a hub's own turns and for rows written before they existed.
//
// Caps are OFF unless configured (settings.ledger.perAgentDailyUsd / hubDailyUsd, USD per calendar
// day, local time) and count pay-per-use spend only. Over a cap, an agent's decided actions (send, write outside...) become "ask"
// for the rest of the day and the reply says so; nothing is silently stopped.

const path = require('path');
const fs = require('fs');

const { PLAN_PREFIXES, LOCAL_PREFIXES } = require('./billing');
// Fixed internal lists, written into the SQL as quoted literals (checked to be plain provider ids).
const sqlList = (list) => list.map((p) => { if (!/^[a-z0-9-]+$/.test(p)) throw new Error(`bad provider id ${p}`); return `'${p}'`; }).join(',');
const PLAN_SQL = `LOWER(COALESCE(provider,'')) IN (${sqlList(PLAN_PREFIXES)})`;
const PAID_SQL = `LOWER(COALESCE(provider,'')) NOT IN (${sqlList([...PLAN_PREFIXES, ...LOCAL_PREFIXES])})`;
// A pay-per-use call that failed and reported neither a cost nor any usage was not billed: it is not a paid turn and not
// "unpriced". A failed call that did report usage may have been billed, so it still counts.
const PAID_TURN_SQL = `${PAID_SQL} AND NOT (ok = 0 AND cost_usd IS NULL AND input_tokens IS NULL AND output_tokens IS NULL)`;

const DB_FILE = process.env.HUB_LEDGER_FILE || path.join(__dirname, '..', 'data', 'ledger.db');

// USD per 1M tokens [input, output]; prefix match on the model id (without provider). Checked against
// platform.claude.com/docs/en/about-claude/pricing on 2026-10-13 (a tester flagged the stale Claude rows).
// Longer prefixes first where a shorter one would otherwise catch them (opus-4-5..4-8 before opus-4).
const PRICES = [
  ['claude-fable-5-1', [10, 50]], ['claude-fable-5', [10, 50]],
  ['claude-opus-5-5', [4, 20]], ['claude-opus-5', [5, 25]],
  ['claude-opus-4-8', [5, 25]], ['claude-opus-4-7', [5, 25]], ['claude-opus-4-6', [5, 25]], ['claude-opus-4-5', [5, 25]], ['claude-opus-4', [15, 75]],
  ['claude-sonnet-5-5', [2, 10]], ['claude-sonnet-5', [3, 15]], ['claude-sonnet-4', [3, 15]],
  ['claude-haiku-5-5', [0.1, 0.5]], ['claude-haiku-4-5', [1, 5]], ['claude-haiku-3-5', [0.8, 4]],
  ['gpt-6', [5, 20]], ['gpt-5.6', [2.5, 10]], ['gpt-5.4-mini', [0.4, 1.6]], ['gpt-5', [1.25, 10]], ['o3-mini', [1.1, 4.4]], ['o3-pro', [20, 80]], ['o3', [2, 8]],
  // Gemini rows checked against ai.google.dev/gemini-api/docs/pricing on 2026-12-06 (standard paid tier; thinking tokens bill as output).
  // gemini-3.8-flash is listed at $0.75/$3.75 until 2026-12-31 and $1.50/$7.50 from 2027-01-01: the later price is kept so a booking is never lower than it could be.
  // gemini-4-argon is deprecated and routes to carbon at the same price from 2026-12-15.
  ['gemini-4-argon', [4, 20]], ['gemini-4-carbon', [4, 20]], ['gemini-4-hydrogen', [1.5, 7.5]], ['gemini-4-neon', [3, 15]], ['gemini-3.8-flash', [1.5, 7.5]],
  ['gemini-pro', [1.25, 10]], ['gemini-2.5-pro', [1.25, 10]], ['gemini-2.5-flash', [0.3, 2.5]], ['gemini-flash', [0.3, 2.5]],
  ['sonar', [1, 1]],
];

// The largest input and the largest output price in the table: the price for a paid model whose price is unknown, where a
// booking must never come out lower than it could have been (lib/net/budget, the /v1 estimate).
const WORST_PRICE = [Math.max(...PRICES.map((r) => r[1][0])), Math.max(...PRICES.map((r) => r[1][1]))];

function priceFor(model) {
  const m = String(model || '').toLowerCase().replace(/^[a-z-]+\//, '').replace(/\[.*$/, '');
  if (/^(lmstudio|ollama|omlx|ninfer|local)\//i.test(String(model || ''))) return [0, 0];   // local: free
  // OpenRouter reports each call's cost (booked as reported); its catalogue prices cover a call that did not.
  if (/^openrouter\//i.test(String(model || ''))) { try { return require('./openrouter').getOpenRouter().pricePerMillion(model); } catch { return null; } }
  for (const [prefix, p] of PRICES) if (m.startsWith(prefix)) return p;
  return null;
}

// Pictures (lib/image-gen): the highest price in USD for ONE picture, per '<provider>/<model>', for the sizes and qualities
// image-gen can ask for (1K or smaller output; it never sets a larger size). Used as the booked cost (costSource 'worst-case')
// and to know that a picture model has a price. Checked on 2026-12-26, page https://ai.google.dev/gemini-api/docs/pricing :
//   gemini-3.1-flash-image: $0.067 per 1K image (0.5K $0.045, 2K $0.101, 4K $0.151; image-gen never asks for more than 1K) + text/image
//     input at $0.50 per 1M tokens (a reference image is a few hundred tokens): rounded up to $0.07.
//   gemini-3-pro-image: $0.134 per 1K/2K image ($0.24 per 4K) + input $0.0011 per reference image: rounded up to $0.14.
// OpenAI's page (https://platform.openai.com/docs/pricing, 2026-12-26) lists no price for gpt-image-1-mini or gpt-image-2 (only
// gpt-image-2.6-* by tokens, not per picture): they have NO known price here and are refused for people with a monthly limit.
const PICTURE_PRICES = new Map([
  ['google/gemini-3.1-flash-image', 0.07],
  ['google/gemini-3-pro-image', 0.14],
]);
/** pictureCost('<provider>/<model>') -> USD per picture (the highest), or null when there is no known price. Exact match only. */
function pictureCost(model) {
  const v = PICTURE_PRICES.get(String(model || '').toLowerCase());
  return typeof v === 'number' ? v : null;
}
/** pricedModel(model) -> true when a text price (priceFor) or a picture price is known. priceFor itself is unchanged. */
function pricedModel(model) { return priceFor(model) !== null || pictureCost(model) !== null; }

// Prompt caching (Anthropic): cache writes bill at 125% of the input price on every model; cache reads at 10%,
// except 2.5% on Fable 5.1 and 5% on Opus 5.5 and Sonnet 5.5 (same pricing page).
const CACHE_WRITE_FACTOR = 1.25;
function cacheReadFactor(model) {
  const m = String(model || '').toLowerCase().replace(/^[a-z-]+\//, '');
  if (m.startsWith('claude-fable-5-1')) return 0.025;
  if (m.startsWith('claude-opus-5-5') || m.startsWith('claude-sonnet-5-5')) return 0.05;
  return 0.1;
}
/** estimateCost(model, inputTokens, outputTokens, { cacheRead, cacheWrite }) -> USD | null (unknown model) */
function estimateCost(model, inputTokens, outputTokens, { cacheRead = 0, cacheWrite = 0 } = {}) {
  const p = priceFor(model);
  if (!p) return null;
  return ((Number(inputTokens) || 0) * p[0] + (Number(cacheRead) || 0) * p[0] * cacheReadFactor(model) + (Number(cacheWrite) || 0) * p[0] * CACHE_WRITE_FACTOR
    + (Number(outputTokens) || 0) * p[1]) / 1e6;
}

function localDay(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Providers billed per use whose monthly credit (for example the API credit that comes with a Claude Max plan) can
// be tracked: settings.apiCredits = { anthropic: { monthlyUsd: 200, resetDay: 1 } }. Spend is the ledger's, so it
// covers calls made through the hub only, at its estimated or reported cost.
const CREDIT_PROVIDERS = ['anthropic', 'openai', 'google', 'openrouter', 'perplexity'];

/** The monthly credit period containing `ts`, as local days: { since, until } (until = the next renewal, exclusive). */
function creditPeriod(resetDay = 1, ts = Date.now()) {
  const r = Math.min(28, Math.max(1, Math.round(Number(resetDay) || 1)));
  const d = new Date(ts);
  const start = new Date(d.getFullYear(), d.getMonth() - (d.getDate() < r ? 1 : 0), r);
  return { since: localDay(start.getTime()), until: localDay(new Date(start.getFullYear(), start.getMonth() + 1, r).getTime()) };
}
function creditPeriodStart(resetDay = 1, ts = Date.now()) { return creditPeriod(resetDay, ts).since; }

/** cleanCredit({ monthlyUsd, resetDay }) -> { monthlyUsd, resetDay } | null (no amount = no credit). Throws on bad input. */
function cleanCredit(c) {
  const raw = c && c.monthlyUsd;
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const amount = Number(String(raw).trim().replace(/^\$/, ''));
  if (!Number.isFinite(amount) || amount < 0) throw new Error('The monthly credit must be a dollar amount, or blank for none.');
  const monthlyUsd = Math.round(amount * 100) / 100;
  if (monthlyUsd === 0) return null;   // also amounts under half a cent
  const day = c.resetDay === undefined || c.resetDay === null || c.resetDay === '' ? 1 : Number(c.resetDay);
  if (!Number.isInteger(day) || day < 1 || day > 28) throw new Error('The credit renews on a day of the month from 1 to 28.');
  return { monthlyUsd, resetDay: day };
}

// ── Monthly spending cap (settings.ledger.monthlyUsd / monthlyResetDay) ─────────────────────────────────────────────
// The month runs from the reset day 00:00 to the next one, in the hub's zone (lib/timezone hubZone), computed on the
// row's ts (not on the server-local `day` column). It counts exactly what the spend figures count: PAID_TURN rows.

/** cleanMonthly({ monthlyUsd, monthlyResetDay }) -> { monthlyUsd: number|null, monthlyResetDay: 1-28 }. Blank or 0 = no cap. Throws plain errors. */
function cleanMonthly(c) {
  c = c || {};
  const raw = c.monthlyUsd;
  let monthlyUsd = null;
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    const amount = Number(String(raw).trim().replace(/^\$/, ''));
    if (!Number.isFinite(amount) || amount < 0) throw new Error('The monthly cap must be a dollar amount, or blank for none.');
    monthlyUsd = Math.round(amount * 100) / 100;
    if (monthlyUsd === 0) monthlyUsd = null;
  }
  const d = c.monthlyResetDay;
  const day = d === undefined || d === null || d === '' ? 1 : Number(d);
  if (!Number.isInteger(day) || day < 1 || day > 28) throw new Error('The month starts on a day from 1 to 28.');
  return { monthlyUsd, monthlyResetDay: day };
}

/** The month containing `ts` in `zone`: { start, end } in ms (end = the next reset, exclusive). */
function monthPeriod(resetDay, ts, zone) {
  const tzm = require('./timezone');
  const r = Math.min(28, Math.max(1, Math.round(Number(resetDay) || 1)));
  const [y, m, d] = tzm.localDate(zone, ts).split('-').map(Number);
  const at = (yy, mm) => { const dt = new Date(Date.UTC(yy, mm - 1, 1)); return tzm.zonedToUtcMs(dt.getUTCFullYear(), dt.getUTCMonth() + 1, r, 0, 0, 0, zone); };
  const sm = d < r ? m - 1 : m;
  return { start: at(y, sm), end: at(y, sm + 1) };
}

function dateWords(ms, zone) {
  const tzm = require('./timezone');
  const yr = (t) => tzm.localDate(zone, t).slice(0, 4);
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tzm.isZone(zone) ? zone : 'UTC', month: 'short', day: 'numeric', ...(yr(ms) !== yr(Date.now()) ? { year: 'numeric' } : {}) }).format(ms); } catch { return new Date(ms).toISOString().slice(0, 10); }
}
const UNREADABLE = "Your Maestro could not read this month's spending, so pay-per-use calls are paused for safety. Agents on a subscription or on this computer keep working.";
const usd = (n) => `$${(Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, '')}`;

function createLedger({ file = DB_FILE, now = Date.now, getCaps = () => ({}), getCredits = () => ({}), getZone = null, publish = () => {}, notify = () => {}, stateFile, getAgents = () => require('./agents').getAgentsSync(), accountOf = null, personRefusalFor = null } = {}) {
  let db = null;
  const spendFile = stateFile === undefined ? path.join(path.dirname(file), 'spend-warnings.json') : stateFile;
  function open() {
    if (db) return db;
    try {
      const Database = require('better-sqlite3');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      db = new Database(file);
      try { fs.chmodSync(file, 0o600); } catch {}
      db.pragma('journal_mode = WAL');
      db.exec(`CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, day TEXT NOT NULL, agent TEXT NOT NULL, origin TEXT, model TEXT, provider TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, cost_source TEXT, duration_ms INTEGER, tools INTEGER, ok INTEGER
      ); CREATE INDEX IF NOT EXISTS turns_day_agent ON turns(day, agent); CREATE INDEX IF NOT EXISTS turns_ts ON turns(ts);`);
      try { if (!db.prepare('PRAGMA table_info(turns)').all().some((c) => c.name === 'tier')) db.exec('ALTER TABLE turns ADD COLUMN tier TEXT'); } catch (e) { console.error('[ledger] tier column:', e.message); }   // lib/tier: fast / economy (null = standard)
      for (const col of ['link', 'caller_kind', 'caller_id', 'owner']) {   // owner: the account whose agent it was (a temporary helper: its agent's), written with the row because helpers are gone later
        try { if (!db.prepare('PRAGMA table_info(turns)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE turns ADD COLUMN ${col} TEXT`); } catch (e) { console.error(`[ledger] ${col} column:`, e.message); }
      }
      try { db.exec('CREATE INDEX IF NOT EXISTS turns_link_ts ON turns(link, ts)'); } catch (e) { console.error('[ledger] link index:', e.message); }
    } catch (e) { console.error('[ledger] disabled:', e.message); db = false; }
    return db;
  }

  // accountOf(agent) -> the account it belongs to, personRefusalFor(agent, model) -> a sentence or null: handed in by lib/sdk-chat (lib/own-agents); without them no row has an owner and nobody has a limit of their own
  const ownerOf = (agent) => { try { return agent && accountOf ? accountOf(String(agent)) || null : null; } catch { return null; } };
  /** record({ agent, origin, model, inputTokens, outputTokens, costUsd, durationMs, tools, ok, tier, priceFactor }) */
  function record(rec) {
    const d = open();
    if (!d) return null;
    const model = String(rec.model || '');
    const provider = model.includes('/') ? model.split('/')[0] : (model.startsWith('claude') ? 'claude-sdk' : 'unknown');
    let cost = rec.costUsd; let source = cost != null && rec.costSource === 'worst-case' ? 'worst-case' : 'reported';
    if (cost == null) {
      // inputTokens is the whole prompt; the cached part of it (rec.cacheRead / rec.cacheWrite) is priced at the cache rates.
      const read = Number(rec.cacheRead) || 0, write = Number(rec.cacheWrite) || 0;
      const uncached = rec.inputTokens == null ? rec.inputTokens : Math.max(0, Number(rec.inputTokens) - read - write);
      // No usage reported at all (a failed call, a provider that sent none): the cost is unknown, not zero.
      const noUsage = rec.inputTokens == null && rec.outputTokens == null && rec.cacheRead == null && rec.cacheWrite == null;
      cost = noUsage ? null : estimateCost(model, uncached, rec.outputTokens, { cacheRead: read, cacheWrite: write });
      if (cost != null && Number.isFinite(Number(rec.priceFactor)) && Number(rec.priceFactor) > 0) cost *= Number(rec.priceFactor);   // lib/tier: the tier the provider reported (Fast 2x, Economy 0.5x); a reported cost already has it
      source = cost == null ? 'none' : 'estimated';
    }
    try {
      const link = typeof rec.link === 'string' && rec.link.trim().length >= 1 && rec.link.trim().length <= 100 ? rec.link.trim() : null;
      const callerKind = ['person', 'token', 'service', 'hub', 'net'].includes(rec.callerKind) ? rec.callerKind : null;
      const callerId = callerKind && typeof rec.callerId === 'string' && rec.callerId.trim().length >= 1 && rec.callerId.trim().length <= 200 ? rec.callerId.trim() : null;
      d.prepare(`INSERT INTO turns (ts, day, agent, origin, model, provider, input_tokens, output_tokens, cost_usd, cost_source, duration_ms, tools, ok, tier, link, caller_kind, caller_id, owner)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        new Date(now()).toISOString(), localDay(now()), String(rec.agent || 'unknown'), rec.origin ? String(rec.origin) : null, model || null, provider,
        rec.inputTokens == null ? null : Math.round(rec.inputTokens), rec.outputTokens == null ? null : Math.round(rec.outputTokens),
        cost == null ? null : Number(cost), source, rec.durationMs == null ? null : Math.round(rec.durationMs), rec.tools == null ? null : Math.round(rec.tools), rec.ok === false ? 0 : 1, rec.tier === 'fast' || rec.tier === 'economy' ? rec.tier : null, link, callerKind, callerId, ownerOf(rec.agent));
    } catch (e) { console.error('[ledger] record failed:', e.message); }
    try { checkSpend(); } catch (e) { console.error('[ledger] spend check failed:', e.message); }
    return { cost, source };
  }

  function today(day = localDay(now())) {
    const d = open();
    if (!d) return { day, total: 0, turns: 0, paidTurns: 0, unpriced: 0, planTurns: 0, planValue: 0, agents: [] };
    const rows = d.prepare(`SELECT agent, COUNT(*) AS turns,
        SUM(CASE WHEN ${PAID_SQL} THEN COALESCE(cost_usd,0) ELSE 0 END) AS cost,
        SUM(CASE WHEN ${PAID_TURN_SQL} THEN 1 ELSE 0 END) AS paid_turns,
        SUM(CASE WHEN ${PAID_TURN_SQL} AND cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced,
        SUM(CASE WHEN ${PLAN_SQL} THEN 1 ELSE 0 END) AS plan_turns,
        SUM(CASE WHEN ${PLAN_SQL} THEN COALESCE(cost_usd,0) ELSE 0 END) AS plan_value,
        SUM(COALESCE(input_tokens,0)) AS input_tokens, SUM(COALESCE(output_tokens,0)) AS output_tokens
      FROM turns WHERE day = ? GROUP BY agent`).all(day);
    // unpriced = pay-per-use calls with no known cost (not in cost): the figure is then a floor, and the page says so.
    const agents = rows.map(r => ({ agent: r.agent, turns: r.turns, cost: r.cost || 0, paidTurns: r.paid_turns || 0, unpriced: r.unpriced || 0, planTurns: r.plan_turns || 0, planValue: r.plan_value || 0, inputTokens: r.input_tokens, outputTokens: r.output_tokens }))
      .sort((a, b) => b.cost - a.cost || b.turns - a.turns);
    const sum = (k) => agents.reduce((s, a) => s + a[k], 0);
    return { day, total: sum('cost'), turns: sum('turns'), paidTurns: sum('paidTurns'), unpriced: sum('unpriced'), planTurns: sum('planTurns'), planValue: sum('planValue'), agents };
  }

  /** Newest first: { day, turns (all), cost (pay-per-use only), planValue (plan turns at API-equivalent prices) } */
  function days(n = 14) {
    const d = open();
    if (!d) return [];
    return d.prepare(`SELECT day, COUNT(*) AS turns,
        SUM(CASE WHEN ${PAID_SQL} THEN COALESCE(cost_usd,0) ELSE 0 END) AS cost,
        SUM(CASE WHEN ${PLAN_SQL} THEN COALESCE(cost_usd,0) ELSE 0 END) AS planValue
      FROM turns GROUP BY day ORDER BY day DESC LIMIT ?`).all(n);
  }

  /** caps: { perAgentDailyUsd: number|null, hubDailyUsd: number|null } (null/0 = unlimited) */
  function caps() {
    const c = getCaps() || {};
    const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
    return { perAgentDailyUsd: num(c.perAgentDailyUsd), hubDailyUsd: num(c.hubDailyUsd) };
  }

  /** overCap(agent) -> { capped: bool, reason: string|null, agentSpend, hubSpend, caps } */
  function overCap(agent) {
    const c = caps();
    const t = today();
    const agentSpend = (t.agents.find(a => a.agent === agent) || {}).cost || 0;
    let reason = null;
    if (c.perAgentDailyUsd && agentSpend >= c.perAgentDailyUsd) reason = `${agent} is over its daily pay-per-use cap ($${agentSpend.toFixed(2)} of $${c.perAgentDailyUsd})`;
    else if (c.hubDailyUsd && t.total >= c.hubDailyUsd) reason = `your Maestro is over its daily pay-per-use cap ($${t.total.toFixed(2)} of $${c.hubDailyUsd})`;
    return { capped: !!reason, reason, agentSpend, hubSpend: t.total, caps: c };
  }

  /**
   * Monthly credits with an amount: [{ provider, monthlyUsd, resetDay, since, until, spent, turns, unpriced }] for the
   * current period. unpriced = calls with no known cost (not in spent). No ledger: nothing, rather than a reassuring $0.
   */
  function credits() {
    const d = open();
    if (!d) return [];
    const out = [];
    for (const provider of CREDIT_PROVIDERS) {
      let c = null;
      try { c = cleanCredit((getCredits() || {})[provider]); } catch { c = null; }
      if (!c) continue;
      const { since, until } = creditPeriod(c.resetDay, now());
      const row = d.prepare(`SELECT COUNT(*) AS turns, SUM(COALESCE(cost_usd,0)) AS cost, SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
        FROM turns WHERE provider = ? AND day >= ? AND day < ? AND day <= ?`).get(provider, since, until, localDay(now()));   // a mis-dated future row never counts
      out.push({ provider, ...c, since, until, spent: row.cost || 0, turns: row.turns || 0, unpriced: row.unpriced || 0 });
    }
    return out;
  }

  // ── monthly cap ──
  const zone = () => { try { return getZone ? getZone() : require('./timezone').hubZone(); } catch { return 'UTC'; } };
  function monthlyCfg() {
    const c = getCaps() || {};
    let m = { monthlyUsd: null, monthlyResetDay: 1 };
    try { m = cleanMonthly(c); } catch { const n = Number(c.monthlyUsd); m = { monthlyUsd: Number.isFinite(n) && n > 0 ? n : null, monthlyResetDay: Number.isInteger(Number(c.monthlyResetDay)) && c.monthlyResetDay >= 1 && c.monthlyResetDay <= 28 ? Number(c.monthlyResetDay) : 1 }; }
    return m;
  }
  /** monthlySpend({ ts, excludeLinks }) (excludeLinks: leave out rows booked for a link) -> { start, end (next reset), total (pay-per-use only), unpriced, turns, cap, pct, over, resetDay, zone } (start/end in ms) */
  function monthlySpend({ ts = now(), excludeLinks = false } = {}) {
    const z = zone();
    const cfg = monthlyCfg();
    const { start, end } = monthPeriod(cfg.monthlyResetDay, ts, z);
    let total = 0, unpriced = 0, turns = 0;
    const d = open();
    if (d) {
      const row = d.prepare(`SELECT COUNT(*) AS turns, SUM(COALESCE(cost_usd,0)) AS cost, SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
        FROM turns WHERE ts >= ? AND ts < ? AND ${PAID_TURN_SQL}${excludeLinks ? ' AND link IS NULL' : ''}`).get(new Date(start).toISOString(), new Date(end).toISOString());
      total = row.cost || 0; unpriced = row.unpriced || 0; turns = row.turns || 0;
    }
    const cap = cfg.monthlyUsd;
    noteCap(start, cap);
    const pct = cap ? (total / cap) * 100 : null;
    return { start, end, total, unpriced, turns, cap, pct, over: !!cap && total >= cap, resetDay: cfg.monthlyResetDay, zone: z };
  }

  let state = null;   // { periods: { "<start iso>": { capReachedAt, warned: { 80: iso, 100: iso } } } }
  function loadState() {
    if (state) return state;
    state = { periods: {} };
    if (spendFile) { try { const j = JSON.parse(fs.readFileSync(spendFile, 'utf8')); if (j && j.periods && typeof j.periods === 'object') state = { periods: j.periods }; } catch {} }
    return state;
  }
  function saveState() {
    if (!spendFile || !state) return;
    const keys = Object.keys(state.periods).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - 6))) delete state.periods[k];
    try { fs.mkdirSync(path.dirname(spendFile), { recursive: true }); const tmp = `${spendFile}.tmp`; fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 }); fs.renameSync(tmp, spendFile); }
    catch (e) { console.error('[ledger] could not save the spend-warning state:', e.message); }
  }
  /** Remember when this cap VALUE was first seen in this period: lowering the cap below what is already spent counts as reaching it now. */
  function noteCap(start, cap) {
    const p = (loadState().periods[new Date(start).toISOString()] ||= { warned: {} });
    if (p.capSeen && p.capSeen.cap === cap) return;
    p.capSeen = { cap, at: now() };
    saveState();
  }
  /** The first moment (ms) this period's paid total reached the cap: the ts of the row that took the running total over it. null when not reached. */
  function capReachedAt(sp = monthlySpend()) {
    if (!sp.cap || !sp.over) return null;
    const key = new Date(sp.start).toISOString();
    const p = (loadState().periods[key] ||= { warned: {} });
    if (p.capReachedAt && p.capFor === sp.cap) return p.capReachedAt;
    let at = null;
    const d = open();
    if (d) {
      let run = 0;
      for (const r of d.prepare(`SELECT ts, COALESCE(cost_usd,0) AS c FROM turns WHERE ts >= ? AND ts < ? AND ${PAID_TURN_SQL} ORDER BY ts, id`).iterate(key, new Date(sp.end).toISOString())) {
        run += r.c; if (run >= sp.cap) { at = Date.parse(r.ts); break; }
      }
    }
    // The cap value may be newer than the row that crossed it (the cap was lowered below what was already spent): reached = now of the change.
    const seen = p.capSeen && p.capSeen.cap === sp.cap ? p.capSeen.at : null;
    p.capReachedAt = at == null ? now() : (seen != null && seen > at ? seen : at); p.capFor = sp.cap;
    saveState();
    return p.capReachedAt;
  }
  /** After each record: 80% and 100% of the monthly cap are announced once per period (hub event spend_warning + push to admins). */
  function checkSpend() {
    if (!monthlyCfg().monthlyUsd) return [];   // no cap set: nothing to announce, and nothing is read (no zone, no state file)
    const sp = monthlySpend();
    if (!sp.cap) return [];
    const st = loadState();
    const key = new Date(sp.start).toISOString();
    const p = (st.periods[key] ||= { warned: {} });
    if (!sp.over && p.capReachedAt) { delete p.capReachedAt; delete p.capFor; }   // the cap was raised above the spend: it can be reached again
    const levels = [80, 100].filter((l) => sp.pct >= l);
    if (!levels.length) return [];
    const top = levels[levels.length - 1];
    if (p.warned[top]) { saveState(); return []; }
    for (const l of levels) if (!p.warned[l]) p.warned[l] = new Date(now()).toISOString();
    if (top === 100) capReachedAt(sp);
    saveState();
    const z = sp.zone;
    const ev = { level: top, total: Math.round(sp.total * 100) / 100, cap: sp.cap, pct: Math.round(sp.pct), since: new Date(sp.start).toISOString(), until: new Date(sp.end).toISOString(), unpriced: sp.unpriced };
    try { publish('spend_warning', ev); } catch {}
    try {
      notify(top === 100
        ? { title: 'Monthly spending cap reached', body: `${usd(sp.total)} of ${usd(sp.cap)} spent. Pay-per-use agents stop answering until ${dateWords(sp.end, z)} or until you raise the cap.`, url: '/mobile', tag: 'spend-100', ts: now() }
        : { title: `Monthly spending at ${ev.pct}% of the cap`, body: `${usd(sp.total)} of ${usd(sp.cap)} spent since ${dateWords(sp.start, z)}.`, url: '/mobile', tag: 'spend-80', ts: now() });
    } catch {}
    return [ev];
  }

  /**
   * monthlyGate({ provider, model, turnStartedAt, agent }) -> null | { refused: true, text }
   * Called before EVERY pay-per-use model request. Plan and local providers always pass; so does a turn that started
   * before the cap was reached. The text is the person-facing sentence (agent name filled in by the caller).
   */
  function monthlyGate({ provider, model, turnStartedAt, agent } = {}) {
    let prov = String(provider || '').toLowerCase();
    if (!prov) { const m = String(model || ''); prov = m.includes('/') ? m.split('/')[0].toLowerCase() : (m.startsWith('claude') ? 'claude-sdk' : 'unknown'); }
    if (PLAN_PREFIXES.includes(prov) || LOCAL_PREFIXES.includes(prov)) return null;
    // A model whose own prefix is local never counts and is never refused, whatever transport carries it
    // (an unknown prefix can fall through to the 'gateway' transport).
    const own = String(model || '').includes('/') ? String(model).split('/')[0].toLowerCase() : '';
    if (own && LOCAL_PREFIXES.includes(own)) return null;
    // A person with full control of their own agents (lib/own-agents): only the models an admin ticked, up to that person's own monthly limit.
    { const why = personRefusal(agent, model, prov); if (why) return { refused: true, text: why }; }
    // No cap set: never read the ledger. A cap set but this month's spend unreadable: refuse (fail closed).
    let cfg;
    try { cfg = monthlyCfg(); } catch { cfg = { monthlyUsd: null }; }
    if (!cfg.monthlyUsd) return null;
    let sp;
    try { if (!open()) throw new Error('ledger unavailable'); sp = monthlySpend(); } catch { return { refused: true, text: UNREADABLE }; }
    if (!sp.cap || !sp.over) return null;
    const reached = capReachedAt(sp);
    const started = Number.isFinite(Number(turnStartedAt)) ? Number(turnStartedAt) : now();
    if (reached != null && started < reached) return null;
    const z = sp.zone;
    return { refused: true, text: `Your monthly pay-per-use cap of ${usd(sp.cap)} is used up (${usd(sp.total)} spent since ${dateWords(sp.start, z)}). ${agentLabel(agent)} uses a pay-per-use model, so it can't answer until ${dateWords(sp.end, z)} or until you raise the monthly cap in Settings.` };
  }

  function personRefusal(agent, model, prov) {
    if (!agent || !personRefusalFor) return null;
    // the id the admin ticks is provider/name; a call that names only the model gets its provider in front
    const m = String(model || ''); const full = m.startsWith(`${prov}/`) || prov === 'unknown' ? m : m.startsWith('claude-sdk/') ? `anthropic/${m.slice('claude-sdk/'.length)}` : m.includes('/') && prov !== 'openrouter' ? m : `${prov}/${m}`;
    try { return personRefusalFor(String(agent), full); } catch { return 'Your Maestro could not check your monthly limit, so this call was not made.'; }
  }
  // What runs now and is not booked yet, per account: key -> { owner, usd }. A turn is booked when it ends; until then its cost so far and an
  // estimate of the call being made count against the person's limit (lib/own-agents), so agents running side by side can't all pass on the last dollars.
  const holds = new Map();
  /** hold(key, agent, usd): set (or replace) what this turn or picture is taking. release(key) after it is booked. */
  function hold(key, agent, usdNow) { const owner = ownerOf(agent); const n = Number(usdNow); if (key && owner && n > 0) holds.set(key, { owner: String(owner), usd: n }); else holds.delete(key); }
  function release(key) { holds.delete(key); }
  function heldFor(userId, exceptKey = null) { let t = 0; for (const [k, h] of holds) if (k !== exceptKey && h.owner === String(userId)) t += h.usd; return t; }
  /** personMonth(user id) -> { total, unpriced, start, end }: what this account's agents and their helpers spent on pay-per-use models in the running
   *  month (the install's own month start). Rows from before the owner was written count by the agents the person owns now. Throws when unreadable. */
  function personMonth(userId, { ts = now() } = {}) {
    const d = open();
    if (!d) throw new Error('ledger unavailable');
    const { start, end } = monthPeriod(monthlyCfg().monthlyResetDay, ts, zone());
    const names = (getAgents() || []).filter((a) => a && String(a.owner || '') === String(userId)).map((a) => a.name);
    const row = d.prepare(`SELECT SUM(COALESCE(cost_usd,0)) AS cost, SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced FROM turns
      WHERE ts >= ? AND ts < ? AND ${PAID_TURN_SQL} AND (owner = ? OR (owner IS NULL AND agent IN (SELECT value FROM json_each(?))))`)
      .get(new Date(start).toISOString(), new Date(end).toISOString(), String(userId), JSON.stringify(names));
    return { total: row.cost || 0, unpriced: row.unpriced || 0, start, end };
  }

  /** The name the person sees for the agent: its record's display, else the name it was given (a temporary worker's label), else 'This agent'. Never throws. */
  function agentLabel(agent) {
    const id = String(agent == null ? '' : agent).trim();
    if (!id) return 'This agent';
    try {
      const list = getAgents();
      const rec = Array.isArray(list) ? list.find((a) => a && a.name === id) : null;
      const shown = rec && typeof rec.display === 'string' ? rec.display.trim() : '';
      if (shown) return shown;
    } catch {}
    return id;
  }

  /** What one link used of this computer's models since a time (ms): calls served to it (agent '_model', caller 'net'). Plan models count as plan value, API models as money, local as neither. */
  function netModelUse(linkId, sinceMs) {
    const zero = { calls: 0, inputTokens: 0, outputTokens: 0, planUsd: 0, moneyUsd: 0 };
    const d = open();
    if (!d || typeof linkId !== 'string' || !linkId) return zero;
    const since = new Date(Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : 0).toISOString();
    const r = d.prepare(`SELECT COUNT(*) AS calls, SUM(COALESCE(input_tokens,0)) AS i, SUM(COALESCE(output_tokens,0)) AS o,
        SUM(CASE WHEN ${PLAN_SQL} THEN COALESCE(cost_usd,0) ELSE 0 END) AS plan,
        SUM(CASE WHEN ${PAID_SQL} THEN COALESCE(cost_usd,0) ELSE 0 END) AS money
      FROM turns WHERE caller_kind = 'net' AND caller_id = ? AND agent = '_model' AND ts >= ?`).get(linkId, since);
    return { calls: r.calls || 0, inputTokens: r.i || 0, outputTokens: r.o || 0, planUsd: r.plan || 0, moneyUsd: r.money || 0 };
  }

  /** True when the database opened (false: the file or its folder cannot be used). */
  function available() { return !!open(); }
  return { record, available, today, days, caps, overCap, credits, monthlySpend, monthlyGate, personMonth, hold, release, heldFor, agentLabel, netModelUse, checkSpend, capReachedAt, estimateCost, priceFor, file };
}

let shared = null;
function getLedger(opts) { if (!shared) shared = createLedger(opts); return shared; }
/** The shared ledger if the hub has already made it, else null (so callers in unit tests never open the real database). */
function peekLedger() { return shared; }

module.exports = { createLedger, getLedger, peekLedger, estimateCost, priceFor, pictureCost, pricedModel, PICTURE_PRICES, WORST_PRICE, cacheReadFactor, localDay, PRICES, CREDIT_PROVIDERS, creditPeriod, creditPeriodStart, cleanCredit, cleanMonthly, monthPeriod };
