'use strict';
// The lead's `net_share` tool: the owner's lead may propose (card), narrow (at once, undoable), pause, resume or remove a link's share.
// Everything that widens goes through a card the hub writes (cardFor), never text the agent wrote, and is applied only after the
// owner says yes and the turn may still change shares. classify() decides how big a change is; finalClass() is the one switch for
// whether a big change also needs an account step-up.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const defaultShares = () => require('./shares');

const ACTIONS = ['list', 'propose', 'narrow', 'pause', 'resume', 'remove'];
const LIMIT_KEYS = ['rpm', 'concurrent', 'tokensPerDay', 'costPerDay', 'queueMax', 'fileMb'];
const LIMIT_PROPS = Object.fromEntries(LIMIT_KEYS.map((k) => [k, { type: 'number' }]));

const TOOL = {
  name: 'net_share',
  description: "Share this install's agents with a linked install or device (MyMaestroNet), only when the owner asks. Actions: list (links and what each may use); propose (add an agent to a link's share or widen it: the owner confirms on a card the hub writes); narrow (take something away: applied at once, the owner can undo); pause or resume a link; remove a link (a card first). Give reason: one sentence in your own words for the card.",
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS },
      link: { type: 'string', description: 'The link id (or its name) from list.' },
      agent: { type: 'string', description: 'The agent name.' },
      level: { type: 'string', enum: ['answer', 'look', 'work'] },
      knowledge: { type: 'string', enum: ['persona', 'set', 'full'] },
      knowledgeSet: { type: 'array', items: { type: 'string' } },
      connectors: { type: 'array', items: { type: 'string' } },
      model: { type: 'string' },
      onBusy: { type: 'string', enum: ['queue', 'reject'] },
      limits: { type: 'object', properties: LIMIT_PROPS, description: 'Limits for this agent entry.' },
      linkLimits: { type: 'object', properties: LIMIT_PROPS, description: 'Link-wide limits.' },
      ownAgentsMax: { type: 'integer', minimum: 0, maximum: 20 },
      ownAgentGrants: { type: 'object', properties: { web: { type: 'boolean' }, send: { type: 'boolean' } } },
      dropAgent: { type: 'boolean', description: 'narrow only: take the agent out of the share.' },
      reason: { type: 'string', description: 'One sentence, in your own words, for the card.' },
    },
    required: ['action'],
  },
};

// ---- limits and classes ----------------------------------------------------------------------------------------

const BASE_LIMITS = () => defaultShares().DEFAULT_LIMITS;
const LIMIT_BOUND = Object.freeze({ rpm: 60, concurrent: 10, tokensPerDay: 2000000, costPerDay: 10, queueMax: 50, fileMb: 250 });

// Option A (owner may choose later): a card alone, no account step-up. The ONE place to switch it: finalClass.
const CARD_ONLY = false;
function finalClass(cls) { return cls === 'stepup' && CARD_ONLY ? 'confirm' : cls; }

const LEVEL_RANK = { answer: 0, look: 1, work: 2 };
const KNOW_RANK = { persona: 0, set: 1, full: 2 };
const SEVERITY = ['same', 'narrow', 'confirm', 'stepup', 'refused'];
const LIMIT_WORDS = { rpm: 'requests a minute', concurrent: 'at a time', tokensPerDay: 'tokens a day', costPerDay: 'dollars a day', queueMax: 'queue places', fileMb: 'MB per file' };

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const list = (v) => (Array.isArray(v) ? v : []);

function classify(before, after, { firstShare = false } = {}) {
  const b = before || {}; const a = after || {};
  let top = 0;
  const why = [];
  const add = (cls, text) => { top = Math.max(top, SEVERITY.indexOf(cls)); if (text && !why.includes(text)) why.push(text); };
  const bEntries = list(b.agents); const aEntries = list(a.agents);
  const aLink = { ...BASE_LIMITS(), ...(a.limits || {}) };
  const bLink = { ...BASE_LIMITS(), ...(b.limits || {}) };

  if (firstShare) add('stepup', 'first agent shared with this link');

  const raised = (k, v) => {
    if (v > LIMIT_BOUND[k]) add('stepup', `limit raised beyond 10 times the default: ${LIMIT_WORDS[k]} ${v}`);
    else add('confirm', `limit raised: ${LIMIT_WORDS[k]} ${v}`);
  };
  const lowered = (k, v) => add('narrow', `limit lowered: ${LIMIT_WORDS[k]} ${v}`);

  for (const be of bEntries) if (!aEntries.some((e) => e.agent === be.agent)) add('narrow', `agent removed: ${be.agent}`);

  for (const ae of aEntries) {
    const be = bEntries.find((e) => e.agent === ae.agent);
    const lim = ae.limits || {};
    if (!be) {
      add('confirm', `new agent: ${ae.agent}`);
      if (ae.level === 'work') add('refused', 'Work level is not offered over a link yet.');
      if (ae.level === 'look') add('stepup', 'level look (it may look things up)');
      if (ae.knowledge === 'set') add('stepup', 'knowledge: a chosen set of things');
      for (const s of list(ae.knowledgeSet)) add('stepup', `knowledge item added: ${s}`);
      if (ae.knowledge === 'full') add('stepup', 'knowledge: everything it knows');
      for (const c of list(ae.connectors)) add('stepup', `connector added: ${c}`);
      for (const k of LIMIT_KEYS) if (typeof lim[k] === 'number' && lim[k] > LIMIT_BOUND[k]) raised(k, lim[k]);
      continue;
    }
    // level
    if (ae.level !== be.level) {
      if (LEVEL_RANK[ae.level] > LEVEL_RANK[be.level]) {
        if (ae.level === 'work') add('refused', 'Work level is not offered over a link yet.');
        else add('stepup', 'level look (it may look things up)');
      } else add('narrow', `level lowered to ${ae.level}: ${ae.agent}`);
    }
    // knowledge
    if (ae.knowledge !== be.knowledge) {
      if (KNOW_RANK[ae.knowledge] > KNOW_RANK[be.knowledge]) add('stepup', ae.knowledge === 'full' ? 'knowledge: everything it knows' : 'knowledge: a chosen set of things');
      else add('narrow', `knowledge lowered to ${ae.knowledge}: ${ae.agent}`);
    }
    const bs = list(be.knowledgeSet); const as = list(ae.knowledgeSet);
    for (const s of as) if (!bs.includes(s)) add('stepup', `knowledge item added: ${s}`);
    for (const s of bs) if (!as.includes(s)) add('narrow', `knowledge item removed: ${s}`);
    // connectors
    const bc = list(be.connectors); const ac = list(ae.connectors);
    for (const c of ac) if (!bc.includes(c)) add('stepup', `connector added: ${c}`);
    for (const c of bc) if (!ac.includes(c)) add('narrow', `connector removed: ${c}`);
    // model, busy behaviour
    if ((ae.model || null) !== (be.model || null)) add('confirm', `model changed: ${ae.agent}`);
    if (ae.onBusy !== be.onBusy) add('confirm', `when busy changed: ${ae.agent}`);
    // entry limits
    const bl = be.limits || {};
    for (const k of LIMIT_KEYS) {
      const bv = bl[k]; const av = lim[k];
      if (bv === undefined && av === undefined) continue;
      if (bv === undefined) { if (av < aLink[k]) lowered(k, av); else raised(k, av); }
      else if (av === undefined) { const eff = aLink[k]; if (eff > bv) raised(k, eff); else lowered(k, eff); }
      else if (av < bv) lowered(k, av);
      else if (av > bv) raised(k, av);
    }
  }

  // link-wide limits
  for (const k of LIMIT_KEYS) {
    if (aLink[k] < bLink[k]) lowered(k, aLink[k]);
    else if (aLink[k] > bLink[k]) raised(k, aLink[k]);
  }
  // its own agents
  const bMax = Number.isInteger(b.ownAgentsMax) ? b.ownAgentsMax : 0; const aMax = Number.isInteger(a.ownAgentsMax) ? a.ownAgentsMax : 0;
  if (aMax > bMax) add('stepup', `its own agents raised to ${aMax}`);
  else if (aMax < bMax) add('narrow', `its own agents lowered to ${aMax}`);
  for (const g of ['web', 'send']) {
    const bg = !!(b.ownAgentGrants && b.ownAgentGrants[g]); const ag = !!(a.ownAgentGrants && a.ownAgentGrants[g]);
    if (ag && !bg) add('stepup', `its own agents may use ${g === 'web' ? 'the web' : 'send'}`);
    else if (!ag && bg) add('narrow', `its own agents may no longer use ${g === 'web' ? 'the web' : 'send'}`);
  }
  // keys this tool does not edit
  for (const k of ['models', 'workers', 'files', 'events', 'actions']) {
    if (JSON.stringify(b[k] === undefined ? null : b[k]) !== JSON.stringify(a[k] === undefined ? null : a[k])) add('confirm', `${k} changed`);
  }
  return { cls: SEVERITY[top], why };
}

// ---- wording ---------------------------------------------------------------------------------------------------

const num = (n) => Number(n).toLocaleString('en-US');
const money = (n) => (Number.isInteger(n) ? `$${num(n)}` : `$${Number(n).toFixed(2)}`);
const KIND_WORDS = { install: 'another install', device: 'a device', station: 'a station' };

function limitsText(l) {
  return `${num(l.rpm)} requests a minute, ${num(l.concurrent)} at a time, ${num(l.tokensPerDay)} tokens a day, ${money(l.costPerDay)} a day, a queue of ${num(l.queueMax)}, ${num(l.fileMb)} MB per file`;
}
function effLimits(entry, linkLimits) { return { ...BASE_LIMITS(), ...(linkLimits || {}), ...((entry && entry.limits) || {}) }; }
const DO_TEXT = { answer: 'answer questions only', look: 'answer questions and look things up (read-only tools)', work: 'do work for the other side' };
function knowsText(e) {
  if (e.knowledge === 'full') return 'everything it knows (Records, memory, files)';
  if (e.knowledge === 'set') { const s = list(e.knowledgeSet); return s.length ? `its personality and: ${s.join(', ')}` : 'its personality and: nothing chosen yet'; }
  return 'its personality only (no Records, no memory)';
}
function ownText(share) {
  const g = share.ownAgentGrants || {};
  return `up to ${share.ownAgentsMax || 0} agents; web: ${g.web ? 'on' : 'off'}; send: ${g.send ? 'on' : 'off'}`;
}
/** The six lines of an entry as [label, text] pairs, with the link-wide limits it falls back on. */
function entryLines(e, linkLimits) {
  return [
    ['What it may do', DO_TEXT[e.level] || e.level],
    ['What it knows', knowsText(e)],
    ['Connectors', list(e.connectors).length ? e.connectors.join(', ') : 'none'],
    ['Model', e.model || 'its own model'],
    ['When busy', e.onBusy === 'reject' ? 'says it is busy' : 'waits in a queue'],
    ['Limits', limitsText(effLimits(e, linkLimits))],
  ];
}

const WILL_NOT_GET = 'It cannot change your agents or settings, see your other agents, reach your files, ask you anything or act on this computer outside its own box. It never gets wallet agents, agents kept to themselves or agents whose data stays on this computer.';
const NOTE_TEXT = 'Anything the shared agent can read may appear in its answers to the other side.';
const HEADER = 'Sharing over MyMaestroNet';

function linkRowText(link) { return `${link.name} (${KIND_WORDS[link.kind] || link.kind})`; }
function reasonRowText(reason) {
  const t = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  if (!t) return 'no reason given';
  const m = /^.*?[.!?](?=\s|$)/.exec(t);
  let s = m ? m[0] : t;
  if (s.length > 200) s = `${s.slice(0, 199)}…`;
  return `"${s}" (the lead's own words)`;
}

/** What differs between two normalized shares, as rows the card shows and the result repeats. */
function changeRows(before, after, label) {
  const lab = typeof label === 'function' ? label : (n) => n;
  const bLink = { ...BASE_LIMITS(), ...(before.limits || {}) }; const aLink = { ...BASE_LIMITS(), ...(after.limits || {}) };
  const rows = [];
  for (const ae of list(after.agents)) {
    const be = list(before.agents).find((e) => e.agent === ae.agent);
    const name = lab(ae.agent) || ae.agent;
    const aLines = entryLines(ae, aLink);
    if (!be) { rows.push({ kind: 'added', agent: ae.agent, label: `May use: ${name}`, lines: aLines.map(([l, t]) => `${l}: ${t}`), applied: [`${name}: added (${aLines.map(([, t]) => t).join('; ')})`] }); continue; }
    const bLines = entryLines(be, bLink);
    const lines = []; const applied = [];
    aLines.forEach(([l, t], i) => {
      if (t !== bLines[i][1]) { lines.push(`${l}: ${bLines[i][1]} -> ${t}`); applied.push(`${name}, ${l[0].toLowerCase()}${l.slice(1)}: ${bLines[i][1]} -> ${t}`); }
      else lines.push(`${l}: ${t}`);
    });
    if (applied.length) rows.push({ kind: 'changed', agent: ae.agent, label: `May use: ${name}`, lines, applied });
  }
  for (const be of list(before.agents)) {
    if (!list(after.agents).some((e) => e.agent === be.agent)) {
      const name = lab(be.agent) || be.agent;
      rows.push({ kind: 'removed', agent: be.agent, label: `No longer shared: ${name}`, lines: [`${name} is taken out of the share`], applied: [`${name}: no longer shared`] });
    }
  }
  if (limitsText(bLink) !== limitsText(aLink)) {
    const t = `${limitsText(bLink)} -> ${limitsText(aLink)}`;
    rows.push({ kind: 'linkLimits', label: 'Link limits', lines: [t], applied: [`Link limits: ${t}`] });
  }
  if (ownText(before) !== ownText(after)) {
    const t = `${ownText(before)} -> ${ownText(after)}`;
    rows.push({ kind: 'own', label: 'Its own agents', lines: [t], applied: [`Its own agents: ${t}`] });
  }
  return rows;
}

function cardFor({ link, before, after, cls, reason, agentLabel }) {
  const lab = typeof agentLabel === 'function' ? agentLabel : (n) => n;
  const b = before || { agents: [] }; const a = after || { agents: [] };
  const rows = changeRows(b, a, lab);
  const added = rows.find((r) => r.kind === 'added');
  const question = added && rows.filter((r) => r.kind === 'added' || r.kind === 'changed').length === 1
    ? `Share ${lab(added.agent) || added.agent} with "${link.name}"?`
    : `Change what "${link.name}" may use?`;
  const details = [{ label: 'Link', value: linkRowText(link) }];
  for (const r of rows) details.push({ label: r.label, value: r.lines.join('\n') });
  details.push({ label: 'Will not get', value: WILL_NOT_GET });
  details.push({ label: 'Note', value: NOTE_TEXT });
  details.push({ label: 'Asked by', value: reasonRowText(reason) });
  return { header: HEADER, question, details: details.slice(0, 10), yesLabel: 'Share', stepUp: finalClass(cls) === 'stepup' };
}

function entryText(e, linkLimits) {
  const parts = [DO_TEXT[e.level] || e.level, knowsText(e)];
  if (list(e.connectors).length) parts.push(`connectors: ${e.connectors.join(', ')}`);
  parts.push(limitsText(effLimits(e, linkLimits)));
  return parts.join('; ');
}
function describeLink(link, share, agentLabel) {
  const lab = typeof agentLabel === 'function' ? agentLabel : (n) => n;
  const head = `${link.name} (${KIND_WORDS[link.kind] || link.kind}, ${link.state})`;
  if (!share || !list(share.agents).length) return `${head}: shares nothing.`;
  const parts = share.agents.map((e) => `${lab(e.agent) || e.agent} (${entryText(e, share.limits)})`);
  const own = share.ownAgentsMax ? `up to ${share.ownAgentsMax} (web: ${share.ownAgentGrants && share.ownAgentGrants.web ? 'on' : 'off'}; send: ${share.ownAgentGrants && share.ownAgentGrants.send ? 'on' : 'off'})` : 'none';
  return `${head}: ${parts.join(', ')}. Its own agents: ${own}.`;
}

// ---- the tool --------------------------------------------------------------------------------------------------

let logDirForTests = null;
function setLogDirForTests(dir) { logDirForTests = dir ? String(dir) : null; }

const DAY_MS = 24 * 60 * 60 * 1000;
const ENTRY_FIELDS = ['level', 'knowledge', 'knowledgeSet', 'connectors', 'model', 'onBusy', 'limits'];

function createShareTool(deps = {}) {
  const shares = deps.shares || defaultShares();
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const notifyFn = typeof deps.notify === 'function' ? deps.notify : () => {};
  const labelFn = typeof deps.agentLabel === 'function' ? deps.agentLabel : (n) => n;
  const lab = (n) => { try { return labelFn(n) || n; } catch { return n; } };
  const notify = (text, id) => { try { const p = notifyFn(text, id); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch { /* the owner is told when possible */ } };

  const logFile = () => path.join(logDirForTests || (typeof shares.netDir === 'function' ? shares.netDir() : defaultShares().netDir()), 'share-changes.jsonl');
  function appendLog(entry) {
    try {
      const file = logFile();
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      return true;
    } catch { return false; }
  }
  function readLog() {
    let text;
    try { text = fs.readFileSync(logFile(), 'utf8'); } catch { return []; }
    const out = [];
    for (const line of text.split('\n')) { if (!line.trim()) continue; try { const j = JSON.parse(line); if (isObj(j)) out.push(j); } catch { /* skip a damaged line */ } }
    return out;
  }
  function record(ctx, action, link, before, after, cls, undoable) {
    const at = now();
    const entry = { id: crypto.randomBytes(6).toString('hex'), at, by: ctx.agentName, person: ctx.personKey, action, link: link.id, before, after, cls };
    if (undoable) entry.undoUntil = at + DAY_MS;
    return { entry, ok: appendLog(entry) };
  }

  const emptyShare = () => normShare({});
  function normShare(raw) {
    const v = shares.validateShare(raw, { checkAgents: false });
    if (!v.ok) return null;
    v.share.limits = { ...BASE_LIMITS(), ...v.share.limits };
    return v.share;
  }
  const currentShare = (id) => normShare(shares.sharesOf(id, { anyState: true }) || {}) || emptyShare();
  function toStore(norm) {
    const s = clone(norm);
    for (const k of LIMIT_KEYS) if (s.limits && s.limits[k] === BASE_LIMITS()[k]) delete s.limits[k];
    return s;
  }
  function findLink(ref) {
    const t = typeof ref === 'string' ? ref.trim() : '';
    if (!t) return null;
    const all = shares.listLinks();
    return all.find((l) => l.id === t) || all.find((l) => l.state !== 'removed' && String(l.name).toLowerCase() === t.toLowerCase()) || null;
  }

  /** Build the "after" share from the arguments. Returns { error } or { link, before, after, drop }. */
  function prepare(args, mode) {
    const link = findLink(args.link);
    if (!link) return { error: 'No such link. Use list to see the links and their ids.' };
    if (link.state === 'removed' || link.state === 'pairing') return { error: `That link is ${link.state === 'removed' ? 'removed' : 'still pairing'}, so its share cannot be changed.` };
    const before = currentShare(link.id);
    const raw = clone(before);
    const agent = typeof args.agent === 'string' ? args.agent.trim() : '';
    const given = ENTRY_FIELDS.filter((k) => args[k] !== undefined);
    if (!agent && (given.length || args.dropAgent === true)) return { error: 'Say which agent (agent) that change is for.' };
    if (args.dropAgent === true && mode !== 'narrow') return { error: 'dropAgent works with narrow only.' };
    for (const k of ['limits', 'linkLimits', 'ownAgentGrants']) if (args[k] !== undefined && !isObj(args[k])) return { error: `${k} must be an object.` };
    const drop = args.dropAgent === true;
    if (agent) {
      if (!/^[a-z][a-z0-9_]*$/.test(agent)) return { error: `${agent} is not a valid agent name.` };
      let e = raw.agents.find((x) => x.agent === agent);
      if (!e) {
        if (mode === 'narrow') return { error: `${agent} is not shared with this link. Use propose to add it.` };
        e = { agent, level: 'answer', knowledge: 'persona', connectors: [], model: null, onBusy: 'queue', limits: {} };
        raw.agents.push(e);
      }
      if (!drop) {
        for (const k of ['level', 'knowledge', 'knowledgeSet', 'connectors', 'onBusy']) if (args[k] !== undefined) e[k] = args[k];
        if (args.model !== undefined) e.model = args.model === '' ? null : args.model;
        if (args.limits !== undefined) e.limits = { ...e.limits, ...args.limits };
      }
    }
    if (args.linkLimits !== undefined) raw.limits = { ...raw.limits, ...args.linkLimits };
    if (args.ownAgentsMax !== undefined) raw.ownAgentsMax = args.ownAgentsMax;
    if (args.ownAgentGrants !== undefined) raw.ownAgentGrants = { ...raw.ownAgentGrants, ...args.ownAgentGrants };
    if (drop) raw.agents = raw.agents.filter((x) => x.agent !== agent);
    const v = shares.validateShare(raw, { linkKind: link.kind, checkAgents: mode !== 'narrow' });
    if (!v.ok) return { error: v.error };
    v.share.limits = { ...BASE_LIMITS(), ...v.share.limits };
    return { link, before, after: v.share, drop };
  }

  function summaryOf(before, after) {
    const rows = changeRows(before, after, lab);
    return { rows, lines: rows.flatMap((r) => r.applied) };
  }

  async function applyNarrow(ctx, p, action) {
    let stored;
    try { stored = shares.setShare(p.link.id, toStore(p.after)); } catch (e) { return `Could not apply: ${e.message}`; }
    void stored;
    const { lines } = summaryOf(p.before, p.after);
    const rec = record(ctx, action, p.link, p.before, p.after, 'narrow', true);
    notify(`"${p.link.name}": ${lines.join('; ')}. Undo it on the Links screen.`, rec.entry.id);
    return `Applied at once: ${lines.join('; ')}. The owner can undo it for 24 hours.${rec.ok ? '' : ' (the change log could not be written)'}`;
  }

  async function ask(ctx, card, args, extra = {}) {
    let answer;
    try {
      answer = await ctx.ask({
        question: card.question, options: ['Leave as is', card.yesLabel], yesLabel: card.yesLabel, header: card.header,
        allow_skip: false, choicesOnly: true, adminOnly: true, forUser: ctx.personKey, kind: 'net_share',
        reason: typeof args.reason === 'string' ? args.reason : '', reasonFrom: 'agent', details: card.details, stepUp: card.stepUp === true, ...extra,
      });
    } catch (e) { return { text: `The card could not be shown (${e.message}), so nothing changed.` }; }
    if (answer === card.yesLabel) return { yes: true };
    if (answer === 'NO_ANSWER') return { text: 'Nobody answered, so nothing changed.' };
    return { text: 'The owner did not confirm, so nothing changed.' };
  }
  const offered = (ctx) => { try { return typeof ctx.stillOffered === 'function' && ctx.stillOffered() === true; } catch { return false; } };

  async function propose(args, ctx) {
    const p = prepare(args, 'propose');
    if (p.error) return p.error;
    const firstShare = p.before.agents.length === 0 && p.after.agents.length > 0;
    const c = classify(p.before, p.after, { firstShare });
    if (c.cls === 'refused') return `Not offered: ${c.why.join(' ')}`;
    if (c.cls === 'same') return 'Nothing to change.';
    if (c.cls === 'narrow') return applyNarrow(ctx, p, 'narrow');
    const card = cardFor({ link: p.link, before: p.before, after: p.after, cls: c.cls, reason: args.reason, agentLabel: lab });
    const r = await ask(ctx, card, args);
    if (!r.yes) return r.text;
    if (!offered(ctx)) return 'Nothing changed: this turn can no longer change shares.';
    const link = shares.getLink(p.link.id);
    if (!link || link.state === 'removed' || link.state === 'pairing') return 'Nothing changed: that link is no longer available.';
    if (JSON.stringify(currentShare(p.link.id)) !== JSON.stringify(p.before)) return 'The share changed while the card was open, so nothing was applied. Propose it again.';
    const v = shares.validateShare(toStore(p.after), { linkKind: link.kind });
    if (!v.ok) return `Not applied: ${v.error}`;
    try { shares.setShare(p.link.id, toStore(p.after)); } catch (e) { return `Could not apply: ${e.message}`; }
    const { lines, rows } = summaryOf(p.before, p.after);
    const rec = record(ctx, 'propose', p.link, p.before, p.after, c.cls, false);
    const added = rows.find((x) => x.kind === 'added');
    const e = added && p.after.agents.find((x) => x.agent === added.agent);
    notify(added && e ? `${lab(e.agent)} now shared with "${p.link.name}" (${DO_TEXT[e.level]})` : `"${p.link.name}": ${lines.join('; ')}`, rec.entry.id);
    return `Applied: ${lines.join('; ')}. The owner was notified.${rec.ok ? '' : ' (the change log could not be written)'}`;
  }

  async function narrow(args, ctx) {
    const p = prepare(args, 'narrow');
    if (p.error) return p.error;
    const c = classify(p.before, p.after, { firstShare: false });
    if (c.cls === 'same') return 'Nothing to change.';
    if (c.cls !== 'narrow') return 'That is not only narrower. Use propose.';
    return applyNarrow(ctx, p, 'narrow');
  }

  async function pause(args, ctx) {
    const link = findLink(args.link);
    if (!link) return 'No such link. Use list to see the links and their ids.';
    if (link.state !== 'active') return 'Only an active link can be paused.';
    try { shares.saveLink({ ...link, state: 'paused' }); } catch (e) { return `Could not pause: ${e.message}`; }
    const rec = record(ctx, 'pause', link, { state: 'active' }, { state: 'paused' }, 'narrow', true);
    notify(`"${link.name}" paused. Undo it on the Links screen.`, rec.entry.id);
    return `Paused "${link.name}" at once. The owner can undo it for 24 hours.${rec.ok ? '' : ' (the change log could not be written)'}`;
  }

  async function resume(args, ctx) {
    const link = findLink(args.link);
    if (!link) return 'No such link. Use list to see the links and their ids.';
    if (link.state !== 'paused') return 'Only a paused link can be resumed.';
    const card = {
      header: HEADER, question: `Resume "${link.name}"?`, yesLabel: 'Resume', stepUp: false,
      details: [
        { label: 'Link', value: linkRowText(link) },
        { label: 'Shares', value: describeLink(link, currentShare(link.id), lab) },
        { label: 'Will not get', value: WILL_NOT_GET },
        { label: 'Note', value: NOTE_TEXT },
      ],
    };
    const r = await ask(ctx, card, args);
    if (!r.yes) return r.text;
    if (!offered(ctx)) return 'Nothing changed: this turn can no longer change shares.';
    const now1 = shares.getLink(link.id);
    if (!now1 || now1.state !== 'paused') return 'Nothing changed: the link is no longer paused.';
    try { shares.saveLink({ ...now1, state: 'active' }); } catch (e) { return `Could not resume: ${e.message}`; }
    const rec = record(ctx, 'resume', link, { state: 'paused' }, { state: 'active' }, 'confirm', false);
    notify(`"${link.name}" resumed.`, rec.entry.id);
    return `Resumed "${link.name}". The owner was notified.${rec.ok ? '' : ' (the change log could not be written)'}`;
  }

  async function remove(args, ctx) {
    const link = findLink(args.link);
    if (!link) return 'No such link. Use list to see the links and their ids.';
    if (link.state === 'removed') return 'That link is already removed.';
    const card = {
      header: HEADER, question: `Remove the link "${link.name}"?`, yesLabel: 'Remove link', stepUp: false,
      details: [
        { label: 'Link', value: linkRowText(link) },
        { label: 'What removal does', value: 'The link stops at once and for good: its running requests stop, its share is deleted, the agents it made here are archived and its account is deleted. Pairing again makes a new link.' },
        { label: 'Asked by', value: reasonRowText(args.reason) },
      ],
    };
    const r = await ask(ctx, card, args);
    if (!r.yes) return r.text;
    if (!offered(ctx)) return 'Nothing changed: this turn can no longer change shares.';
    const before = { state: link.state, share: currentShare(link.id) };
    let res;
    try { res = await shares.removeLink(link.id); } catch (e) { return `Could not remove: ${e.message}`; }
    if (!res || !res.removed) return 'Nothing was removed: no such link.';
    const rec = record(ctx, 'remove', link, before, { state: 'removed' }, 'confirm', false);
    notify(`"${link.name}" removed.`, rec.entry.id);
    const failed = list(res.failed);
    return `Removed: ${link.name}.${failed.length ? ' Some clean-up steps will run again at the next start.' : ''}${rec.ok ? '' : ' (the change log could not be written)'}`;
  }

  async function listLinks() {
    const links = shares.listLinks().filter((l) => l.state !== 'removed');
    if (!links.length) return 'No links yet.';
    return links.map((l) => `${describeLink(l, (shares.sharesOf(l.id, { anyState: true }) ? currentShare(l.id) : null), lab)} (link id: ${l.id})`).join('\n\n');
  }

  async function run(args, ctx = {}) {
    try {
      const a = isObj(args) ? args : {};
      if (!ACTIONS.includes(a.action)) return `Unknown action. Use one of: ${ACTIONS.join(', ')}.`;
      if (a.action === 'list') return await listLinks();
      switch (a.action) {
        case 'propose': return await propose(a, ctx);
        case 'narrow': return await narrow(a, ctx);
        case 'pause': return await pause(a, ctx);
        case 'resume': return await resume(a, ctx);
        default: return await remove(a, ctx);
      }
    } catch (e) { return `net_share failed: ${e && e.message ? e.message : e}`; }
  }

  async function undo(id, { person } = {}) {
    try {
      const log = readLog();
      const e = log.find((x) => x.id === id);
      if (!e) return { ok: false, text: 'No such change.' };
      if (e.action !== 'narrow' && e.action !== 'pause') return { ok: false, text: 'Only a narrowing or a pause can be undone.' };
      if (!Number.isFinite(e.undoUntil) || now() > e.undoUntil) return { ok: false, text: 'The time to undo it (24 hours) has passed.' };
      if (log.some((x) => x.action === 'undo' && x.undoes === id)) return { ok: false, text: 'It was already undone.' };
      const link = shares.getLink(e.link);
      if (!link || link.state === 'removed') return { ok: false, text: 'That link is gone, so it was not undone.' };
      if (e.action === 'pause') {
        if (link.state !== 'paused') return { ok: false, text: 'It changed since, so it was not undone.' };
        shares.saveLink({ ...link, state: 'active' });
      } else {
        if (JSON.stringify(currentShare(link.id)) !== JSON.stringify(e.after)) return { ok: false, text: 'It changed since, so it was not undone.' };
        // the earlier share is checked again as a new one would be: an agent that has since become unshareable is not brought back
        const v = shares.validateShare(toStore(e.before), { linkKind: link.kind });
        if (!v.ok) return { ok: false, text: `It cannot be undone: ${v.error}` };
        shares.setShare(link.id, toStore(e.before));
      }
      const entry = { id: crypto.randomBytes(6).toString('hex'), at: now(), by: 'owner', person: person == null ? '' : String(person), action: 'undo', undoes: id, link: e.link, before: e.after, after: e.before, cls: 'same' };
      const logged = appendLog(entry);
      notify(`"${link.name}": the earlier ${e.action === 'pause' ? 'pause' : 'narrowing'} was undone.`, entry.id);
      return { ok: true, text: `Undone.${logged ? '' : ' (the change log could not be written)'}` };
    } catch (err) { return { ok: false, text: `Could not undo: ${err.message}` }; }
  }

  return { run, undo };
}

module.exports = { TOOL, classify, CARD_ONLY, finalClass, LIMIT_BOUND, cardFor, describeLink, createShareTool, setLogDirForTests };
