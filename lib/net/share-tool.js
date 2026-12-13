'use strict';
// The lead's `net_share` tool: the owner's lead may propose (card), narrow (at once, undoable), pause, resume or remove a link's share.
// Everything that widens goes through a card the hub writes (cardFor), never text the agent wrote, and is applied only after the
// owner says yes and the turn may still change shares. classify() decides how big a change is; finalClass() is the one switch for
// whether a big change also needs an account step-up.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const recommendArgs = require('../recommend-args');
const defaultShares = () => require('./shares');

const ACTIONS = ['list', 'propose', 'narrow', 'pause', 'resume', 'remove'];
const CHANGE_FIELDS = ['agent', 'level', 'knowledge', 'knowledgeSet', 'connectors', 'model', 'models', 'onBusy', 'limits', 'linkLimits', 'ownAgentsMax', 'ownAgentGrants', 'dropAgent'];
function sameText(args) { const named = Object.keys(args || {}).filter((k) => CHANGE_FIELDS.includes(k) && args[k] !== undefined); if (named.length) return 'Nothing to change.'; const had = Object.keys(args || {}).filter((k) => args[k] !== undefined).join(', ') || 'nothing'; return `Nothing to change: this call named no change (it had only: ${had}). To share a model, pass models: { add: ["local/<id>"] }; to share an agent, pass agent and level.`; }
const LIMIT_KEYS = ['rpm', 'concurrent', 'tokensPerDay', 'costPerDay', 'queueMax', 'fileMb'];
const LIMIT_PROPS = Object.fromEntries(LIMIT_KEYS.map((k) => [k, { type: 'number' }]));

const TOOL = {
  name: 'net_share',
  description: "Share this install's agents with a linked install or device (MyMaestroNet), only when the owner asks. Actions: list (links and what each may use); propose (add an agent to a link's share or widen it: the owner confirms on a card the hub writes); narrow (take something away: applied at once, the owner can undo); pause or resume a link; remove a link (a card first). Give reason: one sentence in your own words for the card. " + recommendArgs.SENTENCE,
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
      models: {
        type: 'object',
        description: "Share or stop sharing this computer's models with the link; the other side's agents and workers can then use them. Any model this computer can run may be shared: local ones (local/, ninfer/, ollama/, lmstudio/), the Claude subscription (claude-sdk/) and API-key models (anthropic/, openai/, google/, openrouter/, perplexity/); their use counts against this computer's Claude or ChatGPT plan or API spending. ChatGPT subscription models (codex-cli/) can be shared only from a computer where Docker runs and the sealed box for them is built. Models that come from another computer (linked/) never can. Adding a model or raising its limit needs the owner's card; removing or lowering applies at once.",
        properties: {
          add: { type: 'array', items: { type: 'string' }, description: 'Model ids to share, like local/qwen3.8-27b.' },
          remove: { type: 'array', items: { type: 'string' }, description: 'Model ids to stop sharing.' },
          limits: { type: 'object', description: 'Per model id: { concurrent (1 to 8), tokensPerDay (1,000 to 100,000,000), rpm (1 to 600 calls a minute), queueMax (0 to 20 queue places) }. Defaults: 1 at a time, 2,000,000 tokens a day, 30 calls a minute, a queue of 3.', additionalProperties: { type: 'object', properties: { concurrent: { type: 'integer', minimum: 1, maximum: 8 }, tokensPerDay: { type: 'integer', minimum: 1000, maximum: 100000000 }, rpm: { type: 'integer', minimum: 1, maximum: 600 }, queueMax: { type: 'integer', minimum: 0, maximum: 20 } } } },
        },
      },
      dropAgent: { type: 'boolean', description: 'narrow only: take the agent out of the share.' },
      reason: { type: 'string', description: 'One sentence, in your own words, for the card.' },
      ...recommendArgs.yesNoProps('propose, resume, remove (the ones that show a card):'),
    },
    required: ['action'],
  },
};

// ---- limits and classes ----------------------------------------------------------------------------------------

const BASE_LIMITS = () => defaultShares().DEFAULT_LIMITS;
const LIMIT_BOUND = Object.freeze({ rpm: 60, concurrent: 10, tokensPerDay: 2000000, costPerDay: 10, queueMax: 50, fileMb: 250 });

// (kept for callers; the step-up rule is stepUpNeeded below)
const CARD_ONLY = false;
function finalClass(cls) { return cls === 'stepup' && CARD_ONLY ? 'confirm' : cls; }
// Owner decision: one Confirm on the card applies a share, a widening or a raised limit. The account check (password and code) is asked
// only when a change turns on level 'work' for an agent on a link that has not passed that check for work yet (links.json: workCheckedAt).
const stepUpNeeded = (why, link) => Array.isArray(why) && why.includes(WORK_WORDS) && !(link && Number.isFinite(Date.parse(link.workCheckedAt)));

const WORK_WORDS = "level work (it may run commands in a box on this computer: no network, only the link's folder and a read-only copy of what you share)";
const WORK_FULL = 'Work with full knowledge is not offered yet.';
const WORK_DOCKER = 'Work needs Docker on this computer.';
const LEVEL_RANK = { answer: 0, look: 1, work: 2 };
const KNOW_RANK = { persona: 0, set: 1, full: 2 };
const MODEL_LIMIT_KEYS = ['concurrent', 'tokensPerDay', 'rpm', 'queueMax'];
const MODEL_LIMIT_PART = { concurrent: (v) => `${Number(v).toLocaleString('en-US')} at a time`, tokensPerDay: (v) => `${Number(v).toLocaleString('en-US')} tokens a day`,
  rpm: (v) => `${Number(v).toLocaleString('en-US')} calls a minute`, queueMax: (v) => `a queue of ${Number(v).toLocaleString('en-US')}` };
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
      if (ae.level === 'work') add('stepup', WORK_WORDS);
      if (ae.level === 'work' && ae.knowledge === 'full') add('refused', WORK_FULL);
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
        if (ae.level === 'work') { add('stepup', WORK_WORDS); if (ae.knowledge === 'full') add('refused', WORK_FULL); }
        else add('stepup', 'level look (it may look things up)');
      } else add('narrow', `level lowered to ${ae.level}: ${ae.agent}`);
    }
    // knowledge
    if (ae.knowledge !== be.knowledge) {
      if (ae.knowledge === 'full' && ae.level === 'work') add('refused', WORK_FULL);   // raising knowledge to full on a work share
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
  // models: adding one or raising a limit widens (card and account check); removing one or lowering a limit narrows
  const bModels = list(b.models); const aModels = list(a.models);
  const sharesLim = (share, id) => defaultShares().modelLimitsFor(share, id);
  for (const id of bModels) if (!aModels.includes(id)) add('narrow', `model no longer shared: ${id}`);
  for (const id of aModels) {
    if (!bModels.includes(id)) { add('stepup', `model shared: ${id}`); continue; }
    const bl = sharesLim(b, id); const al = sharesLim(a, id);
    for (const k of MODEL_LIMIT_KEYS) {
      if (al[k] > bl[k]) add('stepup', `model limit raised: ${id}, ${MODEL_LIMIT_PART[k](al[k])}`);
      else if (al[k] < bl[k]) add('narrow', `model limit lowered: ${id}, ${MODEL_LIMIT_PART[k](al[k])}`);
    }
  }
  // keys this tool does not edit
  for (const k of ['workers', 'files', 'events', 'actions']) {
    if (JSON.stringify(b[k] === undefined ? null : b[k]) !== JSON.stringify(a[k] === undefined ? null : a[k])) add('confirm', `${k} changed`);
  }
  return { cls: SEVERITY[top], why };
}

// ---- wording ---------------------------------------------------------------------------------------------------

const num = (n) => Number(n).toLocaleString('en-US');
const money = (n) => (Number.isInteger(n) ? `$${num(n)}` : `$${Number(n).toFixed(2)}`);
const KIND_WORDS = { install: 'another install', device: 'a device', station: 'a station' };

const LIMIT_PART = {
  rpm: (v) => `${num(v)} requests a minute`, concurrent: (v) => `${num(v)} at a time`, tokensPerDay: (v) => `${num(v)} tokens a day`,
  costPerDay: (v) => `${money(v)} a day`, queueMax: (v) => `a queue of ${num(v)}`, fileMb: (v) => `${num(v)} MB per file`,
};
function limitsText(l) { return LIMIT_KEYS.map((k) => LIMIT_PART[k](l[k])).join(', '); }
/** An entry's own limits only ("the link's limits" when it has none): a change to the link-wide limits does not touch it. */
function ownLimitsText(l) {
  const parts = LIMIT_KEYS.filter((k) => l && typeof l[k] === 'number').map((k) => LIMIT_PART[k](l[k]));
  return parts.length ? parts.join(', ') : "the link's limits";
}
const quoted = (items) => list(items).map((s) => `"${s}"`).join(', ');
/** How the card and notices name an agent: "<Display> (agent: <name>)" when the display name differs from the name. */
function shown(lab, n) { let d; try { d = lab(n); } catch { d = n; } return d && d !== n ? `${d} (agent: ${n})` : n; }
const cut = (s, n = 240) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
function effLimits(entry, linkLimits) { return { ...BASE_LIMITS(), ...(linkLimits || {}), ...((entry && entry.limits) || {}) }; }
const clean80 = (v) => (typeof v === 'string' ? v : String(v == null ? '' : v)).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim().slice(0, 80).trim();
const LEVEL_WORDS = { answer: 'answer questions only', look: 'answer questions and look things up (read-only tools)', work: 'do work for the other side' };
const DO_TEXT = { answer: 'answer questions only', look: 'answer questions and look things up (read-only tools)', work: 'do work for the other side' };
function knowsText(e) {
  if (e.knowledge === 'full') return 'everything it knows (Records, memory, files)';
  if (e.knowledge === 'set') { const s = list(e.knowledgeSet); return s.length ? `its personality and: ${quoted(s)}` : 'its personality and: nothing chosen yet'; }
  return 'its personality only (no Records, no memory)';
}
function ownText(share) {
  const g = share.ownAgentGrants || {};
  return `up to ${share.ownAgentsMax || 0} agents; web: ${g.web ? 'on' : 'off'}; send: ${g.send ? 'on' : 'off'}`;
}
/** The six lines of an entry as [label, text] pairs (the Limits line is the entry's own limits only). */
function entryLines(e) {
  return [
    ['What it may do', DO_TEXT[e.level] || e.level],
    ['What it knows', knowsText(e)],
    ['Connectors', list(e.connectors).length ? quoted(e.connectors) : 'none'],
    ['Model', e.model || 'its own model'],
    ['When busy', e.onBusy === 'reject' ? 'says it is busy' : 'waits in a queue'],
    ['Limits', ownLimitsText(e.limits)],
  ];
}

const WILL_NOT_GET = 'It cannot change your agents or settings, see your other agents, reach your files, ask you anything or act on this computer outside its own box. It never gets wallet agents, agents kept to themselves or agents whose data stays on this computer.';
const NOTE_TEXT = 'Anything the shared agent can read may appear in its answers to the other side.';
const WILL_NOT_GET_MODEL = 'The other side can only send requests to the shared models and get their answers. It cannot reach your agents, files, settings or tools, or run anything on this computer.';
const NOTE_MODEL_TEXT = 'A shared model sees only what the other side sends it, never your agents, Records or files.';
const HEADER = 'Sharing over MyMaestroNet';

function linkRowText(link) { return `${link.name} (${KIND_WORDS[link.kind] || link.kind}, link ${link.id})`; }
const linkQ = (link) => `"${link.name}" (link ${link.id})`;
const MAX_ROWS = 10; const FIXED_ROWS = 4;   // Link, Will not get, Note, Asked by are always on a share card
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
    const name = shown(lab, ae.agent);
    const aLines = entryLines(ae);
    if (!be) { rows.push({ kind: 'added', agent: ae.agent, label: `May use: ${name}`, lines: aLines.map(([l, t]) => `${l}: ${t}`), applied: [`${name}: added (${aLines.map(([, t]) => t).join('; ')})`] }); continue; }
    const bLines = entryLines(be);
    const lines = []; const applied = [];
    aLines.forEach(([l, t], i) => {
      if (t !== bLines[i][1]) { lines.push(`${l}: ${bLines[i][1]} -> ${t}`); applied.push(`${name}, ${l[0].toLowerCase()}${l.slice(1)}: ${bLines[i][1]} -> ${t}`); }
      else lines.push(`${l}: ${t}`);
    });
    if (applied.length) rows.push({ kind: 'changed', agent: ae.agent, label: `May use: ${name}`, lines, applied });
  }
  for (const be of list(before.agents)) {
    if (!list(after.agents).some((e) => e.agent === be.agent)) {
      const name = shown(lab, be.agent);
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
  // models: one row for each model shared, stopped, or whose limits changed; more than 3 become one summary row "N models"
  const mItems = modelChanges(before, after);
  if (mItems.length <= 3) for (const m of mItems) rows.push({ kind: 'model', label: m.label, lines: [m.line], applied: [m.applied] });
  else rows.push({ kind: 'models', label: `${mItems.length} models`, lines: mItems.map((m) => m.line), applied: mItems.map((m) => m.applied) });
  return rows;
}
function modelLimitsText(share, id) { const l = defaultShares().modelLimitsFor(share, id); return MODEL_LIMIT_KEYS.map((k) => MODEL_LIMIT_PART[k](l[k])).join(', '); }
/** A Claude plan or an API-key model costs this computer's owner: say so on the card (local models cost nothing). */
function costNote(id) {
  const p = String(id).split('/')[0];
  if (p === 'claude-sdk') return ', and its use counts against this computer\'s Claude plan';
  if (p === 'codex-cli') return ', and its use counts against this computer\'s ChatGPT plan';
  if (['anthropic', 'openai', 'google', 'perplexity', 'openrouter'].includes(p)) return ', and its use is billed to this computer\'s API spending';
  return '';
}
/** What changed in the shared models: [{ label, line (the card), applied }]. */
function modelChanges(before, after) {
  const bM = list(before.models); const aM = list(after.models); const out = [];
  for (const id of aM) {
    if (!bM.includes(id)) out.push({ label: 'Share a model', line: `Share the model ${id}: the other side's prompts will run on this computer${costNote(id)} (${modelLimitsText(after, id)})`, applied: `Model ${id}: now shared (${modelLimitsText(after, id)})` });
    else {
      const bt = modelLimitsText(before, id); const at = modelLimitsText(after, id);
      if (bt !== at) out.push({ label: 'Model limits', line: `Limits for ${id}: ${bt} -> ${at}`, applied: `Model ${id}, limits: ${bt} -> ${at}` });
    }
  }
  for (const id of bM) if (!aM.includes(id)) out.push({ label: 'Stop sharing a model', line: `Stop sharing the model ${id}`, applied: `Model ${id}: no longer shared` });
  return out;
}

/** How many rows a share card would have; a card never cuts a row, so the tool refuses a change with more than MAX_ROWS. */
function cardRowCount(before, after) {
  const rows = changeRows(before || { agents: [] }, after || { agents: [] });
  return FIXED_ROWS + rows.length + (rows.some((r) => r.kind === 'linkLimits') ? 0 : 1);   // + the Link limits row when it is not a change row
}

/** One-line summary of every part of a share: "Helper (answer); models: a, b; workers allowed; files: send/receive; events: ...;
 *  actions: ...; its own agents: up to 2", or "nothing shared" when all are empty. At most 240 characters, cut with "…". */
function shareSummary(share, lab) {
  const s = share || {};
  const parts = [];
  const agents = list(s.agents);
  if (agents.length) parts.push(agents.map((e) => `${shown(lab, e.agent)} (${e.level})`).join(', '));
  if (list(s.models).length) parts.push(`models: ${s.models.join(', ')}`);
  if (s.workers && s.workers.allowed) parts.push('workers allowed');
  const f = s.files || {};
  if (f.send || f.receive) parts.push(`files: ${[f.send ? 'send' : '', f.receive ? 'receive' : ''].filter(Boolean).join('/')}`);
  if (list(s.events).length) parts.push(`events: ${s.events.join(', ')}`);
  if (list(s.actions).length) parts.push(`actions: ${s.actions.join(', ')}`);
  if (s.ownAgentsMax) parts.push(`its own agents: up to ${s.ownAgentsMax}`);
  return parts.length ? cut(parts.join('; ')) : 'nothing shared';
}

const CARD_MAX_VALUE = 2000; const CARD_MAX_LABEL = 40;   // lib/sdk-chat cleanChange cuts a detail value at 2000 and a label at 40
/** True when a card's detail rows would reach the page whole: at most 10 rows, every label <= 40 and every value <= 2000 characters. */
function cardFits(details) {
  const d = Array.isArray(details) ? details : [];
  return d.length <= MAX_ROWS && d.every((r) => r && String(r.label).length <= CARD_MAX_LABEL && String(r.value).length <= CARD_MAX_VALUE);
}
const TOO_MUCH = 'Too much for one card. Propose it in smaller steps.';
/** The fixed card's change object (lib/sdk-chat cleanChange): its details are the rows the page draws. */
function changeFor({ name, before, after, details, yesLabel, stepUp }) {
  return {
    name: cut(name, 160), agent: null, before: cut(before), after: cut(after),
    meaning: `Nothing changes until you confirm.${stepUp ? ' Confirming asks for your password (and two-factor code).' : ''}`,
    details, restart: false, recordId: '', restartKind: '', yesLabel, noLabel: 'Leave as is',
  };
}

function cardFor({ link, before, after, cls, why, reason, agentLabel, fromScreen }) {
  const lab = typeof agentLabel === 'function' ? agentLabel : (n) => n;
  const b = before || { agents: [] }; const a = after || { agents: [] };
  const rows = changeRows(b, a, lab);
  // a change that touches only the shared models (or the link-wide limits) gets model wording: every row is a model
  // row or a link-limits row, and no agent is added, changed or removed (the agent lists stay exactly the same)
  const modelOnly = rows.some((r) => r.kind === 'model' || r.kind === 'models')
    && rows.every((r) => r.kind === 'model' || r.kind === 'models' || r.kind === 'linkLimits')
    && JSON.stringify(list(b.agents)) === JSON.stringify(list(a.agents));
  const wng = modelOnly ? WILL_NOT_GET_MODEL : WILL_NOT_GET;
  const note = modelOnly ? NOTE_MODEL_TEXT : NOTE_TEXT;
  const added = rows.find((r) => r.kind === 'added');
  const question = added && rows.filter((r) => r.kind === 'added' || r.kind === 'changed').length === 1
    ? `Share ${shown(lab, added.agent)} with ${linkQ(link)}?`
    : `Change what ${linkQ(link)} may use?`;
  const details = [{ label: 'Link', value: linkRowText(link) }];
  for (const r of rows) details.push({ label: r.label, value: r.lines.join('\n') });
  // every limit with its number on every share card: unchanged link limits are shown as they stand (a change has its own row above)
  if (!rows.some((r) => r.kind === 'linkLimits')) details.push({ label: 'Link limits', value: limitsText({ ...BASE_LIMITS(), ...(a.limits || {}) }) });
  details.push({ label: 'Will not get', value: wng });
  details.push({ label: 'Note', value: note });
  details.push({ label: 'Asked by', value: fromScreen === true ? 'you, on the Links screen' : reasonRowText(reason) });
  const stepUp = stepUpNeeded(why, link);
  const change = changeFor({ name: `Sharing with "${link.name}" (link ${link.id})`, before: shareSummary(b, lab), after: shareSummary(a, lab), details, yesLabel: 'Share', stepUp });
  return { header: HEADER, question, details, yesLabel: 'Share', stepUp, change };
}

function entryText(e, linkLimits) {
  const parts = [DO_TEXT[e.level] || e.level, knowsText(e)];
  if (list(e.connectors).length) parts.push(`connectors: ${quoted(e.connectors)}`);
  parts.push(limitsText(effLimits(e, linkLimits)));
  return parts.join('; ');
}
/** The parts of a share in words: { agents, mw (models and workers), rest (files, events, actions) } as lists of sentences. */
function shareBits(share, lab) {
  const s = share || {};
  const agents = []; const mw = []; const rest = [];
  if (list(s.agents).length) agents.push(s.agents.map((e) => `${shown(lab, e.agent)} (${entryText(e, s.limits)})`).join(', '));
  if (list(s.models).length) mw.push(`models: ${s.models.join(', ')}`);
  const w = s.workers || {};
  if (w.allowed) mw.push(`workers: allowed (up to ${w.maxAtOnce || 0} at once${list(w.models).length ? `; models: ${w.models.join(', ')}` : ''})`);
  const f = s.files || {};
  if (f.send || f.receive) rest.push(`files: ${[f.send ? 'send' : '', f.receive ? 'receive' : ''].filter(Boolean).join(' and ')}`);
  if (list(s.events).length) rest.push(`events: ${s.events.join(', ')}`);
  if (list(s.actions).length) rest.push(`actions: ${s.actions.join(', ')}`);
  const g = s.ownAgentGrants || {};
  const own = s.ownAgentsMax ? `up to ${s.ownAgentsMax} (web: ${g.web ? 'on' : 'off'}; send: ${g.send ? 'on' : 'off'})` : 'none';
  return { agents, mw, rest, own, empty: !agents.length && !mw.length && !rest.length && !s.ownAgentsMax };
}
/** Every part of the share, not only the agents: models, workers, files, events, actions and its own agents. */
function describeLink(link, share, agentLabel) {
  const lab = typeof agentLabel === 'function' ? agentLabel : (n) => n;
  const head = `${link.name} (${KIND_WORDS[link.kind] || link.kind}, ${link.state})`;
  const b = shareBits(share, lab);
  const bits = [...b.agents, ...b.mw, ...b.rest];
  if (b.empty) return `${head}: shares nothing.`;
  return `${head}: ${bits.length ? `${bits.join('. ')}. ` : ''}Its own agents: ${b.own}.`;
}
/** The "Shares" rows of a resume card: one row when it fits, else split in three; null when even that does not fit. */
function sharesRows(link, share, lab) {
  const one = [{ label: 'Shares', value: describeLink(link, share, lab) }];
  if (cardFits(one)) return one;
  const b = shareBits(share, lab);
  const rows = [
    { label: 'Shares: agents', value: b.agents.join('. ') || 'none' },
    { label: 'Shares: models and workers', value: b.mw.join('. ') || 'none' },
    { label: 'Shares: files, events, own agents', value: [...b.rest, `its own agents: ${b.own}`].join('. ') },
  ];
  return rows.every((r) => cardFits([r])) ? rows : null;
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
  const named = (n) => shown(lab, n);   // "<Display> (agent: <name>)" when they differ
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
  const revNow = (id) => { try { return typeof shares.linkRev === 'function' ? shares.linkRev(id) : null; } catch { return null; } };
  function record(ctx, action, link, before, after, cls, undoable) {
    const at = now();
    // linkState and shareAfter: the state this change left behind; undo only undoes it while that is still the state (and nothing came after)
    const now1 = shares.getLink(link.id);
    const entry = { id: crypto.randomBytes(6).toString('hex'), at, by: ctx.agentName, person: ctx.personKey, action, link: link.id, before, after, cls, linkState: now1 ? now1.state : 'removed', shareAfter: currentShare(link.id), rev: revNow(link.id) };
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
  const NO_LINK = 'No such link. Use list to see the links and their ids.';
  /** The id, else a name (any case, not removed) that matches exactly one link: { link } or { error }. */
  function findLink(ref) {
    const t = typeof ref === 'string' ? ref.trim() : '';
    if (!t) return { error: NO_LINK };
    const all = shares.listLinks();
    const byId = all.find((l) => l.id === t);
    if (byId) return { link: byId };
    const named1 = all.filter((l) => l.state !== 'removed' && String(l.name).toLowerCase() === t.toLowerCase());
    if (named1.length > 1) return { error: `More than one link is called "${t}": use its id (${named1.map((l) => l.id).join(', ')}).` };
    return named1.length ? { link: named1[0] } : { error: NO_LINK };
  }

  /** Build the "after" share from the arguments. Returns { error } or { link, before, after, drop }. */
  function prepare(args, mode) {
    const found = findLink(args.link);
    if (found.error) return { error: found.error };
    const link = found.link;
    if (link.state === 'removed' || link.state === 'pairing') return { error: `That link is ${link.state === 'removed' ? 'removed' : 'still pairing'}, so its share cannot be changed.` };
    const before = currentShare(link.id);
    const raw = clone(before);
    const agent = typeof args.agent === 'string' ? args.agent.trim() : '';
    const given = ENTRY_FIELDS.filter((k) => args[k] !== undefined);
    if (!agent && (given.length || args.dropAgent === true)) return { error: 'Say which agent (agent) that change is for.' };
    if (args.dropAgent === true && mode !== 'narrow') return { error: 'dropAgent works with narrow only.' };
    for (const k of ['limits', 'linkLimits', 'ownAgentGrants']) if (args[k] !== undefined && !isObj(args[k])) return { error: `${k} must be an object.` };
    // Only the limits this tool classifies and shows on the card may be set through it. Any other key of the share's limits
    // (the run time, runTtlMs) is refused here: merged unseen, it would be a widening no card ever showed.
    for (const k of ['limits', 'linkLimits']) {
      const extra = isObj(args[k]) ? Object.keys(args[k]).filter((x) => !LIMIT_KEYS.includes(x)) : [];
      if (extra.length) return { error: `${k} can set only ${LIMIT_KEYS.join(', ')} here (not ${extra.join(', ')}).` };
    }
    if (args.models !== undefined) {
      const m = args.models;
      if (!isObj(m)) return { error: 'models must be an object: { add, remove, limits }.' };
      const extra = Object.keys(m).filter((x) => !['add', 'remove', 'limits'].includes(x));
      if (extra.length) return { error: `models can hold only add, remove and limits (not ${extra.join(', ')}).` };
      for (const k of ['add', 'remove']) if (m[k] !== undefined && (!Array.isArray(m[k]) || m[k].some((x) => typeof x !== 'string'))) return { error: `models.${k} must be a list of model ids.` };
      if (m.limits !== undefined && !isObj(m.limits)) return { error: 'models.limits must be an object keyed by model id.' };
      const cur = list(raw.models);
      const gone = list(m.remove).map((x) => x.trim());
      const nope = gone.filter((x) => !cur.includes(x));
      if (nope.length) return { error: `${nope.join(', ')} ${nope.length > 1 ? 'are' : 'is'} not shared with this link.` };
      raw.models = cur.filter((x) => !gone.includes(x));
      for (const x of list(m.add)) { const id = x.trim(); if (!raw.models.includes(id)) raw.models.push(id); }
      if (m.limits !== undefined) {
        const lost = Object.keys(m.limits).filter((id) => !raw.models.includes(id));
        if (lost.length) return { error: `Limits can be set only for a model that is shared (not ${lost.join(', ')}).` };
        raw.modelLimits = { ...(raw.modelLimits || {}) };
        for (const id of Object.keys(m.limits)) raw.modelLimits[id] = { ...(raw.modelLimits[id] || {}), ...(isObj(m.limits[id]) ? m.limits[id] : {}) };
      }
    }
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
      // a fixed card: only the hub's change object (with its detail rows) reaches the page; the buttons are Confirm and Cancel
      answer = await ctx.ask({
        question: card.question, options: ['Confirm', 'Cancel'], header: card.header,
        allow_skip: false, fixed: true, adminOnly: true, forUser: ctx.personKey, kind: 'net_share',
        reason: typeof args.reason === 'string' ? args.reason : '', reasonFrom: 'agent', stepUp: card.stepUp === true, yesLabel: 'Confirm', change: card.change,
        recommend: recommendArgs.forCard(args, { yes: 'Confirm', no: 'Cancel', options: ['Confirm', 'Cancel'], yesLabel: card.change && card.change.yesLabel, noLabel: card.change && card.change.noLabel, fixed: true }), ...extra,
      });
    } catch (e) { return { text: `The card could not be shown (${e.message}), so nothing changed.` }; }
    if (answer === 'Confirm') return { yes: true };
    if (answer === 'NO_ANSWER') return { text: 'Nobody answered, so nothing changed.' };
    return { text: 'The owner did not confirm, so nothing changed.' };
  }
  const offered = (ctx) => { try { return typeof ctx.stillOffered === 'function' && ctx.stillOffered() === true; } catch { return false; } };

  /** Tells the page that showed the card what was done: ctx.onDone({ requestId, linkId, text, undoId }) once. Never throws, never carries a key or code. */
  function doneFor(ctx, p, rec) {
    try {
      if (!ctx || typeof ctx.onDone !== 'function') return;
      const names = list(p.after.agents).filter((e) => !list(p.before.agents).some((b) => b.agent === e.agent && JSON.stringify(b) === JSON.stringify(e)));
      const parts = names.map((e) => `${clean80(lab(e.agent) || e.agent)} with ${clean80(p.link.name || p.link.peerName || '')}, ${LEVEL_WORDS[e.level] || e.level}`);
      let text;
      if (!names.length) text = `Shared: changes to ${clean80(p.link.name || p.link.peerName || '')}`;
      else if (names.length === 1) text = `Shared: ${parts[0]}`;
      else {
        const nm = names.map((e) => clean80(lab(e.agent) || e.agent));
        const lv = [...new Set(names.map((e) => LEVEL_WORDS[e.level] || e.level))];
        text = `Shared: ${nm.slice(0, -1).join(', ')} and ${nm[nm.length - 1]} with ${clean80(p.link.name || p.link.peerName || '')}, ${lv.join(' / ')}`;
      }
      const undoId = rec && rec.ok && rec.entry && canUndo(rec.entry.id).ok ? rec.entry.id : null;
      let requestId = null;
      try { if (typeof ctx.requestId === 'function') requestId = ctx.requestId() || null; else if (typeof ctx.requestId === 'string') requestId = ctx.requestId; } catch { requestId = null; }
      ctx.onDone({ requestId, linkId: p.link.id, text, undoId });
    } catch { /* the page's feedback never undoes the change */ }
  }

  async function workAvailable() {
    try { const box = deps.linkBox || require('./link-box').getLinkBox(); return (await box.available()) === true; } catch { return false; }
  }
  // a ChatGPT subscription model is added only where the sealed box can run it (removing or narrowing never needs the box)
  async function codexBoxReady() {
    try { const box = deps.codexBox || require('./codex-box').getCodexBox(); return (await box.available()) === true; } catch { return false; }
  }
  async function propose(args, ctx) {
    const p = prepare(args, 'propose');
    if (p.error) return p.error;
    const had = list(p.before.models);
    if (list(p.after.models).some((m) => typeof m === 'string' && m.startsWith('codex-cli/') && !had.includes(m)) && !(await codexBoxReady())) return shares.CODEX_BOX_MISSING;
    const firstShare = p.before.agents.length === 0 && p.after.agents.length > 0;
    const c = classify(p.before, p.after, { firstShare });
    if (c.cls === 'refused') return `Not offered: ${c.why.join(' ')}`;
    if (c.cls === 'same') return sameText(args);
    if (c.cls === 'narrow') return applyNarrow(ctx, p, 'narrow');
    // work (new agent, or raised to work) needs Docker here: checked where the path is async (classify is sync)
    if (c.why.includes(WORK_WORDS) && !(await workAvailable())) return `Not offered: ${WORK_DOCKER}`;
    if (cardRowCount(p.before, p.after) > MAX_ROWS) return 'Too many changes for one card. Propose them a few at a time.';
    const card = cardFor({ link: p.link, before: p.before, after: p.after, cls: c.cls, why: c.why, reason: args.reason, agentLabel: lab, fromScreen: !!(ctx && ctx.fromScreen === true) });
    if (!cardFits(card.details)) return TOO_MUCH;
    const r = await ask(ctx, card, args);
    if (!r.yes) return r.text;
    if (!offered(ctx)) return 'Nothing changed: this turn can no longer change shares.';
    const link = shares.getLink(p.link.id);
    if (!link || link.state === 'removed' || link.state === 'pairing') return 'Nothing changed: that link is no longer available.';
    if (JSON.stringify(currentShare(p.link.id)) !== JSON.stringify(p.before)) return 'The share changed while the card was open, so nothing was applied. Propose it again.';
    const v = shares.validateShare(toStore(p.after), { linkKind: link.kind });
    if (!v.ok) return `Not applied: ${v.error}`;
    try { shares.setShare(p.link.id, toStore(p.after)); } catch (e) { return `Could not apply: ${e.message}`; }
    if (card.stepUp === true && typeof shares.markWorkChecked === 'function') { try { shares.markWorkChecked(p.link.id); } catch { /* the change is made; the next work change asks again */ } }
    const { lines, rows } = summaryOf(p.before, p.after);
    const rec = record(ctx, 'propose', p.link, p.before, p.after, c.cls, true);   // undoable: undo puts the earlier share back (only ever less access)
    doneFor(ctx, p, rec);
    const added = rows.find((x) => x.kind === 'added');
    const e = added && p.after.agents.find((x) => x.agent === added.agent);
    notify(added && e ? `${named(e.agent)} now shared with "${p.link.name}" (${DO_TEXT[e.level]})` : `"${p.link.name}": ${lines.join('; ')}`, rec.entry.id);
    return `Applied: ${lines.join('; ')}. The owner was notified.${rec.ok ? '' : ' (the change log could not be written)'}`;
  }

  async function narrow(args, ctx) {
    const p = prepare(args, 'narrow');
    if (p.error) return p.error;
    const c = classify(p.before, p.after, { firstShare: false });
    if (c.cls === 'same') return sameText(args);
    if (c.cls !== 'narrow') return 'That is not only narrower. Use propose.';
    return applyNarrow(ctx, p, 'narrow');
  }

  async function pause(args, ctx) {
    const found = findLink(args.link);
    if (found.error) return found.error;
    const link = found.link;
    if (link.state !== 'active') return 'Only an active link can be paused.';
    try { shares.saveLink({ ...link, state: 'paused' }); } catch (e) { return `Could not pause: ${e.message}`; }
    const rec = record(ctx, 'pause', link, { state: 'active' }, { state: 'paused' }, 'narrow', true);
    notify(`"${link.name}" paused. Undo it on the Links screen.`, rec.entry.id);
    return `Paused "${link.name}" at once. The owner can undo it for 24 hours.${rec.ok ? '' : ' (the change log could not be written)'}`;
  }

  async function resume(args, ctx) {
    const found = findLink(args.link);
    if (found.error) return found.error;
    const link = found.link;
    if (link.state !== 'paused') return 'Only a paused link can be resumed.';
    const shown1 = currentShare(link.id);   // what the card shows; resuming turns exactly this on
    const shareRows = sharesRows(link, shown1, lab);
    if (!shareRows) return TOO_MUCH;
    const details = [
      { label: 'Link', value: linkRowText(link) },
      ...shareRows,
      { label: 'Will not get', value: WILL_NOT_GET },
      { label: 'Note', value: NOTE_TEXT },
    ];
    if (!cardFits(details)) return TOO_MUCH;
    const summary = shareSummary(shown1, lab);
    const card = {
      header: HEADER, question: `Resume ${linkQ(link)}?`, yesLabel: 'Resume', stepUp: false, details,
      change: changeFor({ name: `Resuming "${link.name}" (link ${link.id})`, before: `paused: ${summary}`, after: `active: ${summary}`, details, yesLabel: 'Resume', stepUp: false }),
    };
    const r = await ask(ctx, card, args);
    if (!r.yes) return r.text;
    if (!offered(ctx)) return 'Nothing changed: this turn can no longer change shares.';
    const now1 = shares.getLink(link.id);
    if (!now1 || now1.state !== 'paused') return 'Nothing changed: the link is no longer paused.';
    if (JSON.stringify(currentShare(link.id)) !== JSON.stringify(shown1)) return 'The share changed while the card was open, so the link was not resumed.';
    try { shares.saveLink({ ...now1, state: 'active' }); } catch (e) { return `Could not resume: ${e.message}`; }
    const rec = record(ctx, 'resume', link, { state: 'paused' }, { state: 'active' }, 'confirm', false);
    notify(`"${link.name}" resumed.`, rec.entry.id);
    return `Resumed "${link.name}". The owner was notified.${rec.ok ? '' : ' (the change log could not be written)'}`;
  }

  async function remove(args, ctx) {
    const found = findLink(args.link);
    if (found.error) return found.error;
    const link = found.link;
    if (link.state === 'removed') return 'That link is already removed.';
    // the removal card's reason row: the same sentence as reasonRowText, but without its attribution
    const t = typeof args.reason === 'string' ? args.reason.replace(/\s+/g, ' ').trim() : '';
    const reasonText = !t ? 'no reason given' : (() => { const m = /^.*?[.!?](?=\s|$)/.exec(t); let s = m ? m[0] : t; if (s.length > 200) s = `${s.slice(0, 199)}…`; return `"${s}"`; })();
    const sharedNow = shareSummary(currentShare(link.id), lab) === 'nothing shared' ? 'Nothing is shared.' : shareSummary(currentShare(link.id), lab);
    const details = [
      { label: 'Link', value: linkRowText(link) },
      { label: 'Shared now', value: sharedNow },
      { label: 'Ends', value: 'Everything shared over this link stops at once: the agents and models you share with them, the agents and models they share with you, and asks in both directions. Agents this link made here are archived and its account is removed. You can pair again later.' },
      { label: 'Asked by', value: ctx && ctx.fromScreen === true ? 'you, on the Links screen' : reasonText },
    ];
    const card = {
      header: HEADER, question: `Remove the link ${linkQ(link)}?`, yesLabel: 'Remove link', stepUp: false, details,
      change: changeFor({ name: `Removing "${link.name}" (link ${link.id})`, before: `${link.state}: ${shareSummary(currentShare(link.id), lab)}`, after: 'removed', details, yesLabel: 'Remove link', stepUp: false }),
    };
    if (!cardFits(card.details)) return TOO_MUCH;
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

  const CHANGED_SINCE = { ok: false, text: 'It changed since, so it was not undone.' };
  // The conditions an undo must meet before it is tried: undo() and the list's canUndo (annotate) use this one gate, so the list's
  // advice and the real undo cannot drift. -> { e, link, current } or { ok: false, text }.
  function undoGate(log, id) {
    const at = log.findIndex((x) => x.id === id);
    const e = log[at];
    if (!e) return { ok: false, text: 'No such change.' };
    // an id that is not unique (a damaged or copied log) is refused: the change on screen must be the one undone
    if (log.filter((x) => x && x.id === id).length !== 1) return { ok: false, text: 'No such change.' };
    if (e.action !== 'narrow' && e.action !== 'pause' && e.action !== 'propose') return { ok: false, text: 'Only a share change or a pause can be undone.' };
    if (!Number.isFinite(e.undoUntil) || now() > e.undoUntil) return { ok: false, text: 'The time to undo it (24 hours) has passed.' };
    if (log.some((x) => x.action === 'undo' && x.undoes === id)) return { ok: false, text: 'It was already undone.' };
    const link = shares.getLink(e.link);
    if (!link || link.state === 'removed') return { ok: false, text: 'That link is gone, so it was not undone.' };
    // undo only the very last thing done to this link, and only while the link is exactly as that change left it
    if (log.slice(at + 1).some((x) => x.link === e.link)) return CHANGED_SINCE;
    const wantState = e.linkState || (e.action === 'pause' ? 'paused' : 'active');
    if (link.state !== wantState) return CHANGED_SINCE;
    // bound to the revision in the shared store: any save of the link or its share since (from another screen too) ends the undo
    if (!Number.isInteger(e.rev) || shares.linkRev(link.id) !== e.rev) return CHANGED_SINCE;
    const current = currentShare(link.id);
    const wantShare = e.shareAfter || (e.action === 'narrow' ? e.after : null);
    if (wantShare && JSON.stringify(current) !== JSON.stringify(wantShare)) return CHANGED_SINCE;
    return { e, link, current };
  }
  // Everything undo() checks BEFORE it applies anything, in one place (undo, doneFor and the list use it).
  // -> { ok: false, text } refused; { ok: false, needsStepUp: true, text, ... } allowed only with a step-up; { ok: true, ... } allowed.
  function canUndo(id, log = readLog()) {
    const g = undoGate(log, id);
    if (!g.e) return { ok: false, text: g.text };
    const { e, link, current } = g;
    const restored = e.action === 'pause' ? current : (normShare(e.before) || e.before);
    const c = classify(current, restored, { firstShare: list(current.agents).length === 0 && list(restored.agents).length > 0 });
    if (c.cls === 'refused') return { ok: false, text: `It cannot be undone: ${c.why.join(' ')}` };
    // a share given just now is taken back only: what is put back must be nothing more than what is shared now
    if (e.action === 'propose' && c.cls !== 'narrow' && c.cls !== 'same') return { ok: false, text: 'It cannot be undone: that would give more access than there is now.' };
    // a pause restores no share; everything else is checked again as a new one would be: an agent that has since become
    // unshareable (kept to itself, a wallet agent, ...) is not brought back
    if (e.action !== 'pause') {
      const v = shares.validateShare(toStore(e.before), { linkKind: link.kind });
      if (!v.ok) return { ok: false, text: `It cannot be undone: ${v.error}` };
    }
    if (stepUpNeeded(c.why, link)) return { ok: false, needsStepUp: true, text: 'Undoing this gives back more than a card allows: enter your password (and two-factor code).', e, link, current };
    return { ok: true, needsStepUp: false, text: '', e, link, current };
  }
  async function undo(id, { person, steppedUp } = {}) {
    try {
      const g = canUndo(id);
      if (!g.ok && !(g.needsStepUp && steppedUp === true)) return g.needsStepUp ? { ok: false, needsStepUp: true, text: g.text } : { ok: false, text: g.text };
      const { e, link } = g;
      if (e.action === 'pause') {
        shares.saveLink({ ...link, state: 'active' });
      } else {
        // the earlier share is checked again as a new one would be: an agent that has since become unshareable is not brought back
        const v = shares.validateShare(toStore(e.before), { linkKind: link.kind });
        if (!v.ok) return { ok: false, text: `It cannot be undone: ${v.error}` };
        shares.setShare(link.id, toStore(e.before));
        // like propose: the check was required (canUndo flagged it) and passed for this undo -> the link is now checked for work
        if (g.needsStepUp === true && typeof shares.markWorkChecked === 'function') { try { shares.markWorkChecked(link.id); } catch { /* the undo is made */ } }
      }
      const entry = { id: crypto.randomBytes(6).toString('hex'), at: now(), by: 'owner', person: person == null ? '' : String(person), action: 'undo', undoes: id, link: e.link, before: e.after, after: e.before, cls: 'same', linkState: (shares.getLink(link.id) || {}).state || 'removed', shareAfter: currentShare(link.id), rev: revNow(link.id) };
      const logged = appendLog(entry);
      notify(`"${link.name}": the earlier ${e.action === 'pause' ? 'pause' : e.action === 'propose' ? 'share change' : 'narrowing'} was undone.`, entry.id);
      return { ok: true, text: `Undone.${logged ? '' : ' (the change log could not be written)'}` };
    } catch (err) { return { ok: false, text: `Could not undo: ${err.message}` }; }
  }

  // The words of a logged change, as the card and notices put them (changeRows' applied lines; display names as on the card).
  const isShare = (x) => isObj(x) && !('state' in x && Object.keys(x).length === 1);
  function wordsOf(entry) {
    const a = entry && entry.action;
    if (a === 'pause') return ['The link was paused.'];
    if (a === 'resume') return ['The link was resumed.'];
    if (a === 'remove') return ['The link was removed.'];
    if (a === 'undo' && !isShare(entry.before)) return ['Put back: the link is active again.'];
    if (!isShare(entry.before) || !isShare(entry.after)) return [];
    const b = normShare(entry.before) || emptyShare(); const f = normShare(entry.after) || emptyShare();
    const lines = changeRows(b, f, lab).flatMap((r) => r.applied);
    return a === 'undo' ? lines.map((l) => `Put back: ${l}`) : lines;
  }
  /** The list's view of logged changes: each entry as it is, plus words (wordsOf), canUndo (undoGate: advice only, undo() decides)
   *  byDisplay (the asking agent's display name) and undoWords (what an undo would put back). */
  function annotate(entries) {
    const log = readLog();
    return (Array.isArray(entries) ? entries : []).map((x) => {
      if (!isObj(x)) return x;
      let words = []; let undoable = false;
      try { words = wordsOf(x); } catch { words = []; }
      try { const cu = canUndo(x.id, log); undoable = !!(cu.ok || cu.needsStepUp); } catch { undoable = false; }
      let byDisplay = '';   // who asked: the agent's display name ('' when the owner did it or the line names no agent)
      try { byDisplay = typeof x.by === 'string' && x.by && x.by !== 'owner' ? String(lab(x.by)) : ''; } catch { byDisplay = ''; }
      // undoWords: what an undo would put back, in the same words (the change read backwards); [] when it cannot be said
      let undoWords = [];
      try { if (undoable) undoWords = x.action === 'pause' ? ['The link is active again.'] : wordsOf({ action: x.action, before: x.after, after: x.before }); } catch { undoWords = []; }
      return { ...x, words, canUndo: undoable, byDisplay, undoWords };
    });
  }

  return { run, undo, canUndo, annotate };
}

module.exports = { TOOL, classify, CARD_ONLY, finalClass, LIMIT_BOUND, cardFor, cardRowCount, cardFits, shareSummary, describeLink, createShareTool, setLogDirForTests };
