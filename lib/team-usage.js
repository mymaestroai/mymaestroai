'use strict';
// How the install's agents were used lately, from the usage ledger (the turns table lib/ledger keeps in data/ledger.db), as
// counts only: per agent the turns, failures, models and the plan/paid money at API prices (plan turns are what subscription
// turns would have cost on the API, not a bill), who started the turns, and the temporary workers under the agent that
// started them. Nothing from any conversation is read here, so a member's agent appears with the same counts as any other
// (marked "member's agent"). Used by the lead-only team_usage tool, by the team review (lib/team-review, through readRows)
// and by the lead's weekly proposal turns (lib/behaviour-review).
const fs = require('fs');
const path = require('path');

const MAX_AGENTS = 30;
const MAX_CHARS = 3000;
const TOOL_NAME = 'team_usage';
const TOOL_DESCRIPTION = 'Lead only: how agents were used over the last days, from the usage ledger: turns, failures, models, who started the turns, cost at API prices (plan turns are not a bill), and temporary workers under the agent that started them. Counts only. For deciding whether a permanent worker would help or an agent uses too big a model for routine work.';

const CALL_ORIGINS = ['voice', 'image', 'model-test'];   // single calls, not turns
const isTemporary = (name) => /^tw-/.test(String(name || ''));
const isModule = (name) => /^mt-/.test(String(name || ''));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;
const usd = (n) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
const moneyText = (n) => (n > 0 && n < 0.005 ? 'under $0.01' : usd(n));

/** The ledger file lib/ledger uses (computed here; lib/ledger is never called). */
function ledgerFile() {
  return process.env.HUB_LEDGER_FILE || path.join(__dirname, '..', 'data', 'ledger.db');
}

/**
 * The ledger rows of the last `hours`, grouped by agent, model, provider and origin:
 * [{ agent, model, provider (lower case), origin, turns, failed (ok = 0), cost (SUM of COALESCE(cost_usd, 0)), unpriced (count of cost_usd IS NULL) }].
 * Opens the file read-only and closes its own handle; an injected db stays open. `now` is a function or a number, default Date.now.
 * The window is `ts >= new Date(nowMs - hours * 3600000).toISOString()` (ISO text), never SQLite's datetime('now').
 * -> { ok: true, rows } or { ok: false, reason: 'missing' } (no file yet) / { ok: false, reason: 'unreadable' } (any other error).
 */
function readUsage(hours, { db = null, dbPath = null, now } = {}) {
  let own = null;
  try {
    const nowMs = now === undefined || now === null ? Date.now() : (typeof now === 'function' ? now() : Number(now));
    const sinceIso = new Date(nowMs - hours * 3600000).toISOString();
    let d = db;
    if (!d) {
      const file = dbPath || ledgerFile();
      if (!fs.existsSync(file)) return { ok: false, reason: 'missing' };
      const Database = require('better-sqlite3');
      own = new Database(file, { readonly: true, fileMustExist: true });
      d = own;
    }
    const rows = d.prepare(`SELECT COALESCE(agent, '') AS agent, model, LOWER(COALESCE(provider, '')) AS provider, origin,
        COUNT(*) AS turns, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed, SUM(COALESCE(cost_usd, 0)) AS cost,
        SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
      FROM turns WHERE ts >= ? GROUP BY agent, model, provider, origin`).all(sinceIso);
    return { ok: true, rows };
  } catch { return { ok: false, reason: 'unreadable' }; } finally { if (own) { try { own.close(); } catch { /* closed */ } } }
}

/** For the team review and server.js: [{ agent, model, requests, failed }] for the last `hours`, biggest `requests` first,
 *  without the voice / image / model-test rows. null (not []) when the usage ledger could not be read. */
function readRows(hours, opts = {}) {
  const res = readUsage(hours, opts);
  if (!res.ok) return null;
  const sums = new Map();   // agent + model, over every origin and provider
  for (const r of res.rows) {
    if (CALL_ORIGINS.includes(String(r.origin || ''))) continue;
    const key = JSON.stringify([r.agent, r.model]);
    const sum = sums.get(key) || { agent: r.agent, model: r.model, requests: 0, failed: 0 };
    sum.requests += Number(r.turns) || 0;
    sum.failed += Number(r.failed) || 0;
    sums.set(key, sum);
  }
  return [...sums.values()].sort((a, b) => b.requests - a.requests || String(a.agent).localeCompare(String(b.agent)) || String(a.model || '').localeCompare(String(b.model || '')));
}

/** The provider of a row: its own column, else the part of the model id before the first '/'. */
const providerOfRow = (r) => (r.provider ? String(r.provider).toLowerCase() : (() => { const s = String(r.model || ''); return (s.includes('/') ? s.slice(0, s.indexOf('/')) : s).toLowerCase(); })());
/** 'plan' (a subscription the ledger prices at API rates), 'local' (this machine, no money) or 'paid' (billed per use). */
function moneyKind(provider) {
  const { PLAN_PREFIXES, LOCAL_PREFIXES } = require('./billing');
  const p = String(provider || '').toLowerCase();
  if (PLAN_PREFIXES.includes(p)) return 'plan';
  if (LOCAL_PREFIXES.includes(p)) return 'local';
  return 'paid';
}
const TW_RE = /^tw-(.*)-(\d+)-([0-9a-f]+)$/i;
/** How a worker's name shortens its parent's (lib/temporal-workers): letters and digits only, first 16, lower case. */
const shortOf = (name) => String(name || '').replace(/[^a-z0-9]/gi, '').slice(0, 16).toLowerCase();
const byCount = (pairs) => [...pairs].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
/** The `cap` biggest of [key, count] pairs, written by `text`, then "+N more". */
function topText(pairs, cap = 4, text = (k, n) => `${k} x${n}`) {
  const all = byCount(pairs);
  const head = all.slice(0, cap).map(([k, n]) => text(k, n)).join(', ');
  return all.length > cap ? `${head}, +${all.length - cap} more` : head;
}
const count = (m, key, n) => m.set(key, (m.get(key) || 0) + n);
/** "plan $1.20, paid $0.30"; a part that is 0 is left out. */
const moneyParts = ({ plan, paid }) => [plan ? `plan ${moneyText(plan)}` : '', paid ? `paid ${moneyText(paid)}` : ''].filter(Boolean).join(', ');

const newEntry = () => ({ turns: 0, failed: 0, plan: 0, paid: 0, models: new Map(), origins: new Map(), originModels: new Map(), calls: new Map() });

/** Adds one grouped ledger row to an entry. A voice, image or model-test row is a call: it counts only there and in the money. */
function addRow(e, r) {
  const n = Number(r.turns) || 0, origin = String(r.origin || '');
  const kind = moneyKind(providerOfRow(r));
  if (kind !== 'local') e[kind] += Number(r.cost) || 0;
  if (CALL_ORIGINS.includes(origin)) { count(e.calls, origin, n); return; }
  const model = r.model || '(no model)', by = origin || 'unmarked';
  e.turns += n;
  e.failed += Number(r.failed) || 0;
  count(e.models, model, n);
  count(e.origins, by, n);
  if (by === 'schedule' || by === 'task') {
    if (!e.originModels.has(by)) e.originModels.set(by, new Map());
    count(e.originModels.get(by), model, n);
  }
}

/** The text of an entry after its label, for every kind of line. */
function bodyText(e, { sep = '; ', startedBy = false } = {}) {
  const models = topText(e.models);
  const origins = startedBy ? topText(e.origins, 4, (origin, n) => {
    const own = e.originModels.get(origin);
    return own ? `${origin} ${n} (${topText(own, 2)})` : `${origin} ${n}`;
  }) : '';
  const calls = CALL_ORIGINS.filter((k) => e.calls.get(k)).map((k) => `${e.calls.get(k)} ${k} ${e.calls.get(k) === 1 ? 'call' : 'calls'}`).join(', ');
  return [
    `${plural(e.turns, 'turn')}, ${e.failed} failed`,
    moneyParts(e),
    models && `models: ${models}`,
    origins && `started by: ${origins}`,
    calls && `also ${calls}`,
  ].filter(Boolean).join(sep);
}

/** The entry of `key` in `map`, made on first use. */
const entryOf = (map, key) => map.get(key) || map.set(key, newEntry()).get(key);

/** The ledger rows as entries (agents, worker groups by short name, module turns, workers of unknown starter) and the notes' facts. */
function collect(rows) {
  const own = new Map(), workers = new Map(), modules = newEntry(), unknown = newEntry();
  let unpriced = 0, codex = false;
  for (const r of rows) {
    const name = String(r.agent || ''), provider = providerOfRow(r);
    if (!CALL_ORIGINS.includes(String(r.origin || ''))) {
      if (moneyKind(provider) !== 'local') unpriced += Number(r.unpriced) || 0;
      if (provider === 'codex-cli') codex = true;
    }
    if (isModule(name)) addRow(modules, r);
    else if (!isTemporary(name)) addRow(entryOf(own, name), r);
    else {
      const m = TW_RE.exec(name);
      addRow(m ? entryOf(workers, shortOf(m[1])) : unknown, r);
    }
  }
  return { own, workers, modules, unknown, unpriced, codex };
}

/** One { name (for ties), text, plan, paid, turns } per line of the summary, in no particular order. */
function buildLines({ own, workers, modules, unknown }, agents, admins) {
  const byShort = new Map();   // short name -> the agents' names that give it
  for (const a of agents) {
    if (!a || !a.name || isTemporary(a.name) || isModule(a.name)) continue;
    const short = shortOf(a.name);
    byShort.set(short, [...new Set([...(byShort.get(short) || []), a.name])]);
  }
  const lines = [];
  const add = (name, label, body, ...entries) => {
    const sum = (key) => entries.reduce((s, e) => s + e[key], 0);
    lines.push({ name, text: `- ${label}: ${body}`, plan: sum('plan'), paid: sum('paid'), turns: sum('turns') });
  };

  const names = new Set(own.keys());
  const workersOf = new Map();   // agent name -> the entry of its own workers
  for (const [short, group] of workers) {
    const matched = byShort.get(short) || [];
    if (matched.length === 1) { workersOf.set(matched[0], group); names.add(matched[0]); continue; }
    const whose = matched.length ? `of ${matched.join(' or ')}` : `of an agent that is gone (${short})`;
    add(`temporary workers ${whose}`, `temporary workers ${whose}`, bodyText(group), group);
  }
  for (const name of names) {
    const a = agents.find((x) => x && x.name === name);
    const tags = [a && a.category, a && a.owner && !admins.has(String(a.owner)) ? "member's agent" : null].filter(Boolean);
    const label = `${name || '(unnamed)'}${tags.length ? ` (${tags.join(', ')})` : ''}`;
    const mine = own.get(name) || newEntry(), group = workersOf.get(name);
    const body = bodyText(mine, { startedBy: true }) + (group ? `; temporary workers: ${bodyText(group, { sep: ', ' })}` : '');
    add(name, label, body, mine, ...(group ? [group] : []));
  }
  for (const [label, e] of [['module and link turns', modules], ['temporary workers, starter unknown', unknown]]) {
    if (e.turns || e.calls.size) add(label, label, bodyText(e), e);
  }
  return lines;
}

/** Sorted by the better of the rank by cost and the rank by turns, then cost, turns and name: the dearest and the busiest stay on top. */
function rankLines(lines) {
  const cost = (l) => l.plan + l.paid;
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  const ranks = (value) => new Map([...lines].sort((a, b) => value(b) - value(a) || byName(a, b)).map((l, i) => [l, i]));
  const byCost = ranks(cost), byTurns = ranks((l) => l.turns);
  const best = (l) => Math.min(byCost.get(l), byTurns.get(l));
  return [...lines].sort((a, b) => best(a) - best(b) || cost(b) - cost(a) || b.turns - a.turns || byName(a, b));
}

/** The line that stands for the dropped ones, with their sums. */
function moreText(dropped) {
  const sum = (key) => dropped.reduce((s, l) => s + l[key], 0);
  const money = moneyParts({ plan: sum('plan'), paid: sum('paid') });
  return `and ${dropped.length} more: ${plural(sum('turns'), 'turn')}${money ? `, ${money}` : ''}`;
}

/** head, as many lines as fit in `room` characters (at most MAX_AGENTS), the "and N more" line and the notes. */
function fitText(head, lines, notes, room) {
  for (let n = Math.min(MAX_AGENTS, lines.length); ; n--) {
    const dropped = lines.slice(n);
    const text = [head, ...lines.slice(0, n).map((l) => l.text), ...(dropped.length ? [moreText(dropped)] : []), ...notes].join('\n');
    if (text.length <= room || n === 0) return text;
  }
}

/** The long waits on workers (lib/long-waits), counts only, as lines; [] when there are none. */
function longWaitLines(agents, admins, deps) {
  try {
    const isLeadFn = deps.isLead || ((n, a, ad) => require('./agents').isLeadAgent(n, a, ad));
    const isLead = (n) => { try { return !!isLeadFn(n, agents, admins); } catch { return true; } };
    const ev = require('./long-waits').evidence({ agents, file: deps.longWaitsFile, zone: deps.zone, isLead, isVirtual: isTemporary });
    if (!ev.length) return [];
    return ['Long waits on workers (this week, no build partner):', ...ev.map((e) => `- ${e.agent}: ${e.count} times, longest ${e.longest} min (${e.dates.join(', ')})`)];
  } catch { return []; }
}

/** `text` followed by as many of the waits lines as fit in MAX_CHARS (the title never stands alone). */
function withWaits(text, waits) {
  for (let n = waits.length; n > 1; n--) {
    const out = [text, ...waits.slice(0, n)].join('\n');
    if (out.length <= MAX_CHARS) return out;
  }
  return text;
}

/** Text, at most MAX_CHARS characters (the waits section included). deps: { db | dbPath, agents, adminIds, now }. */
function usageSummary({ hours = 168 } = {}, deps = {}) {
  const res = readUsage(hours, deps);
  let agents = deps.agents;
  if (!Array.isArray(agents)) { try { agents = require('./agents').getAgentsSync() || []; } catch { agents = []; } }
  const admins = deps.adminIds || adminIdsNow();
  const waits = longWaitLines(agents, admins, deps);
  const days = hours % 24 === 0 ? plural(hours / 24, 'day') : plural(hours, 'hour');
  if (!res.ok) {
    const why = res.reason === 'missing'
      ? 'there is no usage ledger on this computer yet, so nothing is counted here.'
      : 'the usage ledger could not be read, so nothing is counted here. This does not mean the agents were idle.';
    return withWaits(`Agent use over the last ${days}: ${why}`, waits);
  }
  const head = `Agent use over the last ${days} (counts only). "Plan" is what subscription turns would have cost at API prices, not a bill; "paid" was billed per use.`;
  if (!res.rows.length) return withWaits(`${head} no turns recorded.`, waits);

  const facts = collect(res.rows);
  const lines = rankLines(buildLines(facts, agents, admins));
  const one = facts.unpriced === 1;
  const notes = [
    ...(facts.unpriced ? [`${plural(facts.unpriced, 'turn')} ${one ? 'has' : 'have'} no known price and ${one ? 'is' : 'are'} not in the sums.`] : []),
    ...(facts.codex ? ['Codex turns that failed are not in the ledger.'] : []),
  ];
  const waitLength = waits.length ? waits.join('\n').length + 1 : 0;
  return withWaits(fitText(head, lines, notes, MAX_CHARS - waitLength), waits);
}

function adminIdsNow() {
  try { return new Set(require('./auth').getAuth().admins().map((u) => String(u.id))); } catch { return new Set(); }
}

/** The team_usage tool body. Refuses unless the caller is an admin-side lead agent (a temporary worker counts as its parent). */
function runTeamUsage(callerName, args = {}, deps = {}) {
  let agents = deps.agents;
  if (!Array.isArray(agents)) { try { agents = require('./agents').getAgentsSync() || []; } catch { agents = []; } }
  const admins = deps.adminIds || adminIdsNow();
  let who = callerName;
  try {
    const parent = typeof deps.parentOf === 'function' ? deps.parentOf(callerName) : undefined;
    if (parent === null) return '[team_usage] Only a lead agent may use this.';       // a hub-internal check agent: no parent
    if (parent) who = parent;
  } catch { return '[team_usage] Only a lead agent may use this.'; }
  const isLead = deps.isLead || ((n, a, ad) => require('./agents').isLeadAgent(n, a, ad));
  let ok = false;
  try {
    const rec = agents.find((a) => a && a.name === who);
    ok = !!rec && (!rec.owner || admins.has(String(rec.owner))) && !!isLead(who, agents, admins);
  } catch { ok = false; }
  if (!ok) return '[team_usage] Only a lead agent may use this.';
  let days = Number(args && args.days);
  if (!Number.isFinite(days) || days < 1) days = 7;
  days = Math.min(30, Math.floor(days));
  return usageSummary({ hours: days * 24 }, { ...deps, agents, adminIds: admins });
}

module.exports = { usageSummary, runTeamUsage, readRows, readUsage, TOOL_NAME, TOOL_DESCRIPTION, MAX_AGENTS, MAX_CHARS };