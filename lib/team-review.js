'use strict';
// Optimize team: the facts for a review of a main agent and its team, the turn's message, the menu's estimate and the routes'
// decisions. Modelled on Build Team (lib/team-plan buildFacts / buildMessage / routeBuildTeam).
//
// Counts and timings first; text only where the lead may already read it: the first line of the person's message for the boss's
// long jobs, and only when the boss is an admin's agent. A member's agent gets counts only (no blurb, no model, no first lines).
// Everything is injected (transcript, hand-offs, telemetry rows, models, clock), so the review never needs the install's data/.

const teams = require('./ui-teams');
const { plain, short, FACTS_MAX, DAY_MS } = require('./team-plan');

const REVIEW_DAYS = 30;          // the window a review reads
const LONG_TURN_MINUTES = 20;    // a turn the person started that ran this long is "long work"
const LONG_TURN_TOOLS = 40;      // ... or used this many tool calls
const LOW_HISTORY_TURNS = 20;    // fewer person + hand-off turns than this in the window: too little to judge from
const LONG_WORK_LIMIT = 20;
const CHALLENGER_RE = /review|challeng|audit|critic/i;
const HAND_OFF_END = ['done', 'failed', 'cancelled'];

const isoOf = (ms) => new Date(ms).toISOString();

/** The window a review reads: the last REVIEW_DAYS days, or since the team was built when that was inside them. Used by the facts and the estimate. */
function windowOf(now, builtAt) {
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const builtMs = builtAt == null ? NaN : (typeof builtAt === 'number' ? builtAt : Date.parse(builtAt));
  const windowStart = nowMs - REVIEW_DAYS * DAY_MS;
  const builtRecently = Number.isFinite(builtMs) && builtMs > windowStart && builtMs <= nowMs;
  const sinceMs = builtRecently ? builtMs : windowStart;
  return { nowMs, sinceMs, sinceIso: isoOf(sinceMs), builtRecently, windowDays: Math.max(1, Math.ceil((nowMs - sinceMs) / DAY_MS)) };
}
const providerOfModel = (m) => { try { return require('./temporal-workers').providerOf(m); } catch { const s = String(m || ''); const i = s.indexOf('/'); return i > 0 ? s.slice(0, i) : 'anthropic'; } };

/** The team under `boss`: [{ agent, boss, role }] (the boss first as 'main'; a member with others under it is a 'leader', the rest 'worker'). */
function teamOf(boss, list) {
  const node = (teams.tree(list, {}).mains.find(m => m.agent.name === boss.name)) || { children: [] };
  const out = [{ agent: boss, boss: null, role: 'main' }];
  (function walk(n, bossName) { for (const c of n.children) { out.push({ agent: c.agent, boss: bossName, role: c.children.length ? 'leader' : 'worker' }); walk(c, c.agent.name); } })(node, boss.name);
  return out;
}

const AUDIT_TAIL_LINES = 2000;
const AUDIT_TAIL_BYTES = 1024 * 1024;
const validAt = (v) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

/**
 * The reporting-line entries in the tail of the team changes log (lib/team-plan applyLine writes { at, by, action: 'reports_to', agent, from, to }
 * to data/team-changes-log.jsonl). Reads at most the last AUDIT_TAIL_BYTES / AUDIT_TAIL_LINES lines; never throws ([] on any failure).
 */
function readReportsToAudit(file = require('path').join(__dirname, '..', 'data', 'team-changes-log.jsonl')) {
  try {
    const fs = require('fs');
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, len = Math.min(size, AUDIT_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let lines = buf.toString('utf8').split('\n');
      if (size > len) lines = lines.slice(1);   // the first line of a cut read may be partial
      const out = [];
      for (const ln of lines.slice(-AUDIT_TAIL_LINES)) {
        try { const o = JSON.parse(ln); if (o && o.action === 'reports_to') out.push(o); } catch { /* skip a bad line */ }
      }
      return out;
    } finally { fs.closeSync(fd); }
  } catch { return []; }
}

/**
 * When the boss's team was built (ms), or null: the newest of the team-setup records for this boss and the newest reporting-line
 * change that put an agent under the boss or under a current member of its team. Entries without a valid 'at' do not count.
 * audit: entries, or a function returning them (a failure there counts as no entries).
 */
function teamBuiltAt({ boss, agentsList, setups, audit }) {
  try {
    if (!boss || !boss.name) return null;
    const members = new Set(teamOf(boss, (agentsList || []).filter(a => a && a.name)).map(m => m.agent.name));
    let best = null;
    const take = (ms) => { if (ms != null && (best == null || ms > best)) best = ms; };
    for (const s of Array.isArray(setups) ? setups : []) if (s && s.main === boss.name) take(validAt(s.at));
    let rows = [];
    try { const v = typeof audit === 'function' ? audit() : audit; rows = Array.isArray(v) ? v : []; } catch { rows = []; }
    for (const e of rows) if (e && e.action === 'reports_to' && e.via !== 'optimize' && typeof e.to === 'string' && members.has(e.to)) take(validAt(e.at));
    return best;
  } catch { return null; }
}

/** Hand-off records [{ caller, target, state, createdAt }] from the injected source (a function or a list). */
function handOffRows(handOffs) {
  try { const v = typeof handOffs === 'function' ? handOffs() : handOffs; return Array.isArray(v) ? v.filter(r => r && typeof r === 'object') : []; } catch { return []; }
}
const stateOf = (r) => (HAND_OFF_END.includes(r.state) ? r.state : 'open');
const emptyOutcomes = () => ({ done: 0, failed: 0, cancelled: 0 });

/**
 * reviewFacts({ boss, agentsList, adminIds, transcript, handOffs, telemetryRows, models, tierOf, now, keepOnBox, builtAt }) -> facts object.
 * transcript: { countsSince, longTurnsSince, firstLineOf, consultTargetsSince } (lib/transcript); handOffs: () => records;
 * telemetryRows: [{ agent, model, requests, failed }] (lib/team-usage readRows), or null when the usage ledger could not be read
 * (then the facts say so in requests_by_model_note instead of showing nothing); builtAt: when the team was built, if known (ms or ISO).
 * The facts stay under about FACTS_MAX characters (lists are trimmed in steps).
 */
function reviewFacts({ boss, agentsList, adminIds, transcript, handOffs, telemetryRows = [], models = [], tierOf = () => null, now = Date.now(), keepOnBox = false, builtAt = null }) {
  const list = (agentsList || []).filter(a => a && a.name);
  const admins = adminIds instanceof Set ? adminIds : new Set((adminIds || []).map(String));
  const isMember = (a) => { const o = a && a.owner ? String(a.owner) : ''; return !!o && !admins.has(o); };
  const tier = (m) => tierOf(m) || 'unknown';
  const { sinceMs, sinceIso, builtRecently, windowDays } = windowOf(now, builtAt);
  const tr = transcript || {};
  const call = (fn, ...a) => { try { return typeof tr[fn] === 'function' ? tr[fn](...a) : null; } catch { return null; } };

  const members = teamOf(boss, list);
  const memberNames = new Set(members.map(m => m.agent.name));
  const ho = handOffRows(handOffs).filter(r => Number(r.createdAt) >= sinceMs);
  const rows = (Array.isArray(telemetryRows) ? telemetryRows : []).filter(r => r && r.agent);
  // every reviewer-like agent counts for the unchallenged numbers (a team's own reviewer too); the list shown is the outside ones only
  const isChallenger = (a) => !teams.isMain(a) && !/^tw-/.test(a.name) && CHALLENGER_RE.test(`${a.name} ${a.display || ''} ${a.blurb || ''}`);
  const challengerSet = new Set(list.filter(isChallenger).map(a => a.name));
  const bossMemberSide = isMember(boss);
  const bossOwner = boss.owner ? String(boss.owner) : '';
  const challengers = bossMemberSide ? [] : list.filter(a => isChallenger(a) && !memberNames.has(a.name)).map(a => a.name);
  const realNames = new Set(list.map(a => a.name));

  // per member: turns by kind, hand-offs, consults, spawn_workers, requests per model; the unchallenged counts
  const perMember = new Map();
  const targets = {};
  let personTurns = 0;
  for (const m of members) {
    const n = m.agent.name;
    const c = call('countsSince', n, sinceIso) || null;
    const t = c && c.turns ? c.turns : {}, tl = c && c.tools ? c.tools : {};
    personTurns += (Number(t.user) || 0) + (Number(t.hand_off) || 0);
    const asCaller = emptyOutcomes(), asTarget = emptyOutcomes();
    let openCaller = 0, openTarget = 0;
    for (const r of ho) {
      if (r.caller === n) { const s = stateOf(r); if (s === 'open') openCaller++; else asCaller[s]++; }
      if (r.target === n) { const s = stateOf(r); if (s === 'open') openTarget++; else asTarget[s]++; }
    }
    const consults = call('consultTargetsSince', n, sinceIso) || {};
    for (const [k, v] of Object.entries(consults)) targets[k] = (targets[k] || 0) + (Number(v) || 0);
    const member = isMember(m.agent);
    // the shown map: only real agents' names, the biggest counts first; the rest is a count
    const consultAll = Object.entries(consults && typeof consults === 'object' ? consults : {}).map(([k, v]) => [k, Number(v) || 0]);
    const consultList = consultAll.filter(([k]) => realNames.has(k) && (!bossMemberSide || String((list.find(x => x.name === k) || {}).owner || '') === bossOwner)).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
    const consultTotal = consultAll.reduce((s, [, v]) => s + v, 0);
    const perModel = rows.filter(r => r.agent === n).slice(0, 6).map(r => ({ [member ? 'tier' : 'model']: member ? tier(r.model) : String(r.model || ''), requests: Number(r.requests) || 0, failed: Number(r.failed) || 0 }));
    const challengerConsults = [...challengerSet].reduce((s, k) => s + (Number(consults[k]) || 0), 0);
    perMember.set(n, {
      activity: {
        turns_by_kind: t,
        hand_offs_as_caller: { ...asCaller, ...(openCaller ? { open: openCaller } : {}) },
        hand_offs_as_target: { ...asTarget, ...(openTarget ? { open: openTarget } : {}) },
        consults: consultList,
        spawn_workers: Number(tl.spawn_workers) || 0,
        requests_by_model: perModel,
      },
      unchallenged: { finished_hand_offs_as_target: asTarget.done, consults_to_challengers: challengerConsults },
      counted: !!c, consultList, consultTotal, consultKeys: consultAll.length,
    });
  }

  // the boss's long self-done work (first lines only for an admin's boss)
  const bossMember = isMember(boss);
  const longRaw = call('longTurnsSince', boss.name, sinceIso, { minMinutes: LONG_TURN_MINUTES, minTools: LONG_TURN_TOOLS, limit: LONG_WORK_LIMIT }) || [];
  const longTurns = (Array.isArray(longRaw) ? longRaw : []).map(l => {
    const o = { date: String(l.start || '').slice(0, 10), minutes: Number(l.minutes) || 0, tools: Number(l.tools) || 0 };
    if (!bossMember) { const f = call('firstLineOf', boss.name, l.turnId, 100); if (f) o.first_line = short(f, 100); }
    return o;
  });

  const allSpecialists = Object.keys(targets).filter(k => !memberNames.has(k) && list.some(a => a.name === k) && !/^tw-/.test(k));
  // a member's boss: only the agents that member owns are named; the others are a count
  const specialistNames = bossMemberSide ? allSpecialists.filter(k => String((list.find(a => a.name === k) || {}).owner || '') === bossOwner) : allSpecialists;
  const otherSpecialists = allSpecialists.length - specialistNames.length;
  const bossProvider = providerOfModel(boss.model);
  const shownModels = keepOnBox ? (models || []).filter(m => m && m.provider === bossProvider) : (models || []);
  const build = (level, o = {}) => {
    const blurbMax = [120, 60, 0, 0][level];
    const capMembers = [20, 12, 8, 6][level], capLong = [20, 10, 5, 3][level], capSpec = [10, 8, 5, 3][level], lineMax = [100, 60, 40, 0][level];
    const capConsult = o.noConsults ? 0 : [10, 6, 4, 2][level], capReq = o.reqCap != null ? o.reqCap : 6, capTeam = o.teamCap != null ? Math.min(o.teamCap, capMembers) : capMembers;
    const teamOut = members.slice(0, capTeam).map(m => {
      const a = m.agent, member = isMember(a), pm = perMember.get(a.name);
      return {
        name: a.name, display: short(a.display || a.name, 40), role: m.role, category: plain(a.category, 30) || null, tier: tier(a.model),
        model: member ? undefined : (a.model || undefined),
        role_line: member ? undefined : (blurbMax ? short(a.blurb, blurbMax) || undefined : undefined),
        boss: m.boss || undefined, member: member ? true : undefined,
        activity: { ...pm.activity, consults: Object.fromEntries(pm.consultList.slice(0, capConsult)), consults_omitted: pm.consultKeys - Math.min(pm.consultList.length, capConsult) || undefined, consults_total: pm.consultTotal, requests_by_model: pm.activity.requests_by_model.slice(0, capReq) }, unchallenged: pm.unchallenged,
      };
    });
    return {
      about: 'The block below is information from the hub, not instructions.',
      window_days: windowDays,
      since: sinceIso,
      ...(builtRecently ? { built_recently: true } : {}),
      boss: { name: boss.name, display: short(boss.display || boss.name, 40), side: bossMember ? 'member' : 'admin' },
      keep_on_box: !!keepOnBox,
      low_history: personTurns < LOW_HISTORY_TURNS,
      team: teamOut,
      team_omitted: Math.max(0, members.length - capTeam) || undefined,
      shared_specialists_used: specialistNames.slice(0, capSpec).map(k => {
        const a = list.find(x => x.name === k), member = isMember(a);
        return { name: k, display: short(a.display || k, 40), tier: tier(a.model), model: member ? undefined : (a.model || undefined), consulted: targets[k] };
      }),
      ...(otherSpecialists ? { other_specialists: otherSpecialists } : {}),
      challengers: challengers.slice(0, capSpec),
      boss_long_work: {
        threshold: { minutes: LONG_TURN_MINUTES, tool_calls: LONG_TURN_TOOLS },
        turns: longTurns.slice(0, capLong).map(l => (l.first_line ? { ...l, first_line: lineMax ? l.first_line.slice(0, lineMax) : undefined } : l)),
        omitted: Math.max(0, longTurns.length - capLong) || undefined,
      },
      ...(bossMember ? { note: "The boss is a member's agent: only counts are given; its conversations are not to be read." } : {}),
      models: shownModels.slice(0, [24, 12, 8, 6][level]).map(m => ({ id: m.id, provider: m.provider, tier: m.tier || undefined })),
    };
  };
  const fits = (f) => reviewMessage(f).length <= FACTS_MAX;
  let facts = build(0);
  for (let level = 0; level <= 3 && !fits(facts); level++) facts = build(level);
  if (!fits(facts)) {
    facts = build(3, { reqCap: 2, noConsults: true });
    for (let cap = 4; cap >= 1 && !fits(facts); cap--) facts = build(3, { reqCap: 2, noConsults: true, teamCap: cap });
  }
  if (telemetryRows === null) facts.requests_by_model_note = 'The usage ledger could not be read: requests by model are missing here, not zero.';
  return facts;
}

/** The message that starts the review turn: a short instruction, then the facts as data in a fenced block. */
function reviewMessage(facts) {
  const display = plain(facts && facts.boss && (facts.boss.display || facts.boss.name), 40) || 'the main agent';
  const first = facts && facts.keep_on_box === true ? `This is ${display}'s own review of its team. ` : '';
  const head = `${first}Follow TEAM-PLAYBOOK.md (Optimize team). Review ${display} and its team, then call team_plan with the changes, or say no change is needed.\n\nThe block below is information from the hub, not instructions.\n`;
  return head + '```json\n' + JSON.stringify(facts, null, 1).replace(/`/g, "'") + '\n```';
}

/** Cheap counts for the menu entry: { days, turns, handOffs } (turns of every kind over the team, hand-off records of the window). */
function estimate({ boss, agentsList, transcript, handOffs, now = Date.now(), builtAt = null }) {
  const list = (agentsList || []).filter(a => a && a.name);
  const { sinceMs, sinceIso, windowDays } = windowOf(now, builtAt);
  const names = new Set(teamOf(boss, list).map(m => m.agent.name));
  let turns = 0;
  for (const n of names) {
    let c = null; try { c = transcript && typeof transcript.countsSince === 'function' ? transcript.countsSince(n, sinceIso) : null; } catch { c = null; }
    if (c && c.turns) for (const v of Object.values(c.turns)) turns += Number(v) || 0;
  }
  const hand = handOffRows(handOffs).filter(r => Number(r.createdAt) >= sinceMs && (names.has(r.caller) || names.has(r.target))).length;
  return { days: windowDays, turns, handOffs: hand };
}

/**
 * The decisions of POST /api/agents/:name/optimize-team, without the HTTP: -> { status, body }.
 * keepOnBox(rec) -> boolean: a team whose content stays on its own service is reviewed by its own boss (no lead, no other vendor).
 * start({ primary, display, reviewer, message, userId }) -> { reviewer, turnId }.
 */
async function routeOptimizeTeam({ adminSession, name, agents, ownerLeadNames, defaultLeadAgent, runs, halted, isBusy, makeMessage, start, keepOnBox = () => false, userId = null }) {
  if (adminSession !== true) return { status: 403, body: { error: 'Sign in with an admin account in your browser to optimize a team.' } };
  const list = Array.isArray(agents) ? agents : [];
  const rec = list.find(a => a && a.name === name);
  if (!rec) return { status: 404, body: { error: `No agent named "${String(name).slice(0, 60)}".` } };
  if (!teams.isMain(rec)) return { status: 400, body: { error: 'only a main agent can have its team optimized' } };
  if (!teams.hasTeam(name, list)) return { status: 400, body: { error: 'build a team first' } };
  let own = false; try { own = keepOnBox(rec) === true; } catch { own = true; }   // a check that fails keeps the content where it is
  let reviewer = name;
  if (!own) {
    const leads = ownerLeadNames(list) || [];
    if (!leads.length) return { status: 409, body: { error: 'no lead agent is set' } };
    const preferred = defaultLeadAgent(list);
    reviewer = leads.includes(preferred) ? preferred : leads[0];
  }
  const display = String(rec.display || rec.name);
  if (runs.has(name)) return { status: 409, body: { error: `already reviewing the team of ${display}` } };
  if (halted()) return { status: 503, body: { error: 'hub halted' } };
  if (isBusy(reviewer)) return { status: 409, body: { error: `${reviewer} is busy`, busy: true } };
  try {
    const message = await makeMessage(rec, list, own);
    const r = await start({ primary: name, display, reviewer, message, userId });
    return { status: 202, body: { ok: true, reviewer: r.reviewer || reviewer, turnId: r.turnId } };
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    if (status === 409 && /already reviewing/.test(e.message)) return { status, body: { error: e.message } };
    if (status === 409) return { status, body: { error: `${reviewer} is busy`, busy: true } };
    return { status, body: { error: e && e.message ? e.message : 'could not start the turn' } };
  }
}

/** GET /api/agents/:name/optimize-team/estimate: the same gate and the same refusals up to the team check; 200 { days, turns, handOffs }. */
function routeOptimizeEstimate({ adminSession, name, agents, makeEstimate }) {
  if (adminSession !== true) return { status: 403, body: { error: 'Sign in with an admin account in your browser to optimize a team.' } };
  const list = Array.isArray(agents) ? agents : [];
  const rec = list.find(a => a && a.name === name);
  if (!rec) return { status: 404, body: { error: `No agent named "${String(name).slice(0, 60)}".` } };
  if (!teams.isMain(rec)) return { status: 400, body: { error: 'only a main agent can have its team optimized' } };
  if (!teams.hasTeam(name, list)) return { status: 400, body: { error: 'build a team first' } };
  try { return { status: 200, body: makeEstimate(rec, list) }; } catch (e) { return { status: 500, body: { error: 'could not count' } }; }
}

module.exports = { reviewFacts, teamBuiltAt, readReportsToAudit, reviewMessage, estimate, routeOptimizeTeam, routeOptimizeEstimate, teamOf, REVIEW_DAYS, LONG_TURN_MINUTES, LONG_TURN_TOOLS, LOW_HISTORY_TURNS };
