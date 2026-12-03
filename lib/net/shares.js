'use strict';
// Which agents a remote link (another install, a device) may use, and on what terms.
// Two JSON files in NET_DIR: links.json ({ links: [...] }) and shares.json ({ shares: { <linkId>: {...} } }).
// Reads re-read the files on every call (a narrowed share applies at once). A missing file is empty; an unreadable or
// wrongly shaped file reads as empty (nothing shared: fail closed) and every write refuses (throws) so it is never overwritten.

const fs = require('fs');
const path = require('path');

const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'net');
let NET_DIR = DEFAULT_DIR;
let agentsLoader = null;

function setDirForTests(dir) { NET_DIR = dir ? String(dir) : DEFAULT_DIR; require('./removal').setDirForTests(dir || null); }
function netDir() { return NET_DIR; }
function setAgentsLoaderForTests(fn) { agentsLoader = typeof fn === 'function' ? fn : null; }

const LINKS_FILE = () => path.join(NET_DIR, 'links.json');
const SHARES_FILE = () => path.join(NET_DIR, 'shares.json');

const KINDS = ['install', 'device', 'station'];
const ROLES = ['dialer', 'listener'];
const LEVELS = ['answer', 'look', 'work'];
const KNOWLEDGE = ['persona', 'set', 'full'];
const ON_BUSY = ['queue', 'reject'];
const LIMIT_KEYS = ['rpm', 'concurrent', 'tokensPerDay', 'costPerDay', 'queueMax', 'fileMb', 'runTtlMs'];
// A limit a share leaves unset (Maestro's ruling R11): 6 requests a minute, 1 at a time, 200,000 tokens a day, $1 a day,
// a queue of 5, 25 MB per file; and (ruling R22) a turn runs at most 15 minutes (runTtlMs, 1 second to 2 hours).
// sharesOf(linkId).limits is always complete.
const DEFAULT_LIMITS = Object.freeze({ rpm: 6, concurrent: 1, tokensPerDay: 200000, costPerDay: 1, queueMax: 5, fileMb: 25, runTtlMs: 15 * 60 * 1000 });
const RUN_TTL_RANGE = [1000, 2 * 60 * 60 * 1000];
// Link states (ruling R8). Only 'active' gives access; saveLink refuses anything else.
const STATES = ['pairing', 'active', 'paused', 'needs-confirm', 'flagged', 'removed', 'ended-by-peer'];
// Models that run through the Codex client (ruling R5): such an agent is shared only with a serving model on another route.
const CODEX_ROUTE = /^codex(-cli)?\//;
const AGENT_RE = /^[a-z][a-z0-9_]*$/;
const MODEL_RE = /^[a-z0-9][a-z0-9_.-]{0,40}\/[A-Za-z0-9_.:/\[\]-]{1,160}$/;
// A link may share any model this install can run: local ones, the Claude subscription (claude-sdk/) and API-key models.
// ChatGPT subscription models (codex-cli/) are shareable: the sealed per-call box (lib/net/codex-box) serves these calls. Adding one also
// needs that box to be available on this computer (checked where a share is applied: CODEX_BOX_MISSING). Never linked/ ones (no re-sharing).
const CODEX_SHARING = true;
const LOCAL_PROVIDERS = ['local', 'ninfer', 'ollama', 'lmstudio'];
const isLocalModel = (id) => LOCAL_PROVIDERS.includes(String(id).split('/')[0]);
const API_KEY_PROVIDERS = require('../billing').API_PREFIXES;   // anthropic, openai, google, perplexity, openrouter
const isShareableModel = (id) => {
  if (typeof id !== 'string' || !MODEL_RE.test(id)) return false;
  const p = id.split('/')[0];
  return LOCAL_PROVIDERS.includes(p) || p === 'claude-sdk' || (p === 'codex-cli' && CODEX_SHARING) || API_KEY_PROVIDERS.includes(p);
};
const CODEX_NOT_SHAREABLE = "ChatGPT subscription models can't be shared yet: they would run their own tools on this computer.";
const CODEX_BOX_MISSING = "ChatGPT subscription models can be shared only from a computer where Docker runs and the sealed box for them is built. Nothing was shared.";
const MODEL_LIMIT_KEYS = ['concurrent', 'tokensPerDay', 'rpm', 'queueMax'];
// rpm: calls a minute for this model on this link (a worker's tool loop makes one call per step); queueMax: places in its queue.
const MODEL_LIMIT_DEFAULTS = Object.freeze({ concurrent: 1, tokensPerDay: 2000000, rpm: 30, queueMax: 3 });
const LINK_ID_RE = /^[a-z0-9-]{6,64}$/;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// Ruling R19: a share holds only these keys, at every level; anything else is refused (never dropped quietly).
const SHARE_KEYS = ['agents', 'models', 'workers', 'files', 'events', 'actions', 'ownAgentsMax', 'ownAgentGrants', 'limits', 'modelLimits'];
const ENTRY_KEYS = ['agent', 'level', 'knowledge', 'knowledgeSet', 'connectors', 'model', 'onBusy', 'limits'];
const WORKER_KEYS = ['allowed', 'models', 'maxAtOnce'];   // workers: may the link start workers here, on which models, how many at once (0..8)
const FILE_KEYS = ['send', 'receive'];                    // files: may files go to the link / come from it (sizes: limits.fileMb)
function onlyKeys(obj, keys, where) {
  const extra = Object.keys(obj).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error(`A share cannot hold ${extra.map((k) => `"${k}"`).join(', ')}${where ? ` ${where}` : ''}.`);
}

// ---- file access -----------------------------------------------------------------------------------------------

/** { ok: true, data } (data null when the file is missing) or { ok: false } when unreadable or wrongly shaped. */
function readFile(file, key, wantArray) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { return e && e.code === 'ENOENT' ? { ok: true, data: null } : { ok: false, error: e.message }; }
  try {
    const j = JSON.parse(text);
    if (!isObj(j)) return { ok: false, error: `${path.basename(file)} is not an object` };
    const v = j[key];
    if (wantArray ? !Array.isArray(v) : !isObj(v)) return { ok: false, error: `${path.basename(file)} has no valid "${key}"` };
    return { ok: true, data: v };
  } catch (e) { return { ok: false, error: e.message }; }
}

function readLinksStrict() {
  const r = readFile(LINKS_FILE(), 'links', true);
  if (!r.ok) throw new Error(`Cannot read links.json (${r.error}); not changing it.`);
  return r.data || [];
}
function readSharesStrict() {
  const r = readFile(SHARES_FILE(), 'shares', false);
  if (!r.ok) throw new Error(`Cannot read shares.json (${r.error}); not changing it.`);
  return r.data || {};
}

function writeAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, JSON.stringify(obj, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    try { fs.unlinkSync(tmp); } catch { /* temp already gone */ }
    throw e;
  }
}

/** Ruling R12: the files that travel over a link live only here, hub-owned: <data>/net/links/<linkId>/files. Throws on a bad id. */
function linkFilesDir(linkId) {
  const id = String(linkId == null ? '' : linkId);
  if (!LINK_ID_RE.test(id)) throw new Error('bad link id');
  return path.join(NET_DIR, 'links', id, 'files');
}

// ---- links -----------------------------------------------------------------------------------------------------

function listLinks() {
  const r = readFile(LINKS_FILE(), 'links', true);
  if (!r.ok || !r.data) return [];
  return r.data.filter(isObj).map((l) => ({ ...l }));
}
function getLink(linkId) {
  const id = String(linkId == null ? '' : linkId);
  return listLinks().find((l) => l.id === id) || null;
}
/** getLinkStrict(linkId): as getLink, but an unreadable or malformed links.json throws instead of reading as "no such link"
 *  (decisions that end access must not mistake a read error for a link that is gone). A missing file is no links. */
function getLinkStrict(linkId) {
  const id = String(linkId == null ? '' : linkId);
  const l = readLinksStrict().find((x) => isObj(x) && x.id === id);
  return l ? { ...l } : null;
}
function linkForUser(userId) {
  if (userId == null || userId === '') return null;
  const u = String(userId);
  return listLinks().find((l) => l.userId != null && String(l.userId) === u) || null;
}

const revOf = (l) => (isObj(l) && Number.isInteger(l.rev) && l.rev > 0 ? l.rev : 0);
/** The link's revision (it grows with every change to the link or its share), or null when there is no such link. */
function linkRev(linkId) {
  const l = getLink(linkId);
  return l ? revOf(l) : null;
}

// onChange(fn) -> unsubscribe: fn(linkId, { narrowed }) runs after a successful saveLink, setShare, removeLink, dropShare or forgetAgent
// (the message layer re-reads the link at once: a narrowing fences its pending work). A listener never breaks a save.
const changeListeners = [];
function onChange(fn) {
  if (typeof fn !== 'function') return () => {};
  if (!changeListeners.includes(fn)) changeListeners.push(fn);
  return () => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); };
}
function notifyChange(linkId, o) { for (const fn of changeListeners.slice()) { try { fn(linkId, o); } catch { /* never breaks a save */ } } }

function saveLink(link) {
  if (!isObj(link)) throw new Error('A link must be an object.');
  const id = typeof link.id === 'string' ? link.id.trim() : '';
  if (!LINK_ID_RE.test(id)) throw new Error('Link id must be 6-64 characters: a-z, 0-9, dash.');
  const name = typeof link.name === 'string' ? link.name.trim() : '';
  if (!name || name.length > 80) throw new Error('Link name must be 1-80 characters.');
  if (!KINDS.includes(link.kind)) throw new Error(`Link kind must be one of ${KINDS.join(', ')}.`);
  if (!ROLES.includes(link.role)) throw new Error(`Link role must be one of ${ROLES.join(', ')}.`);
  // userId is the link's own account (kind 'link', made by lib/net/accounts.createForLink), never the person who paired it; empty until such an account exists. Who confirmed the pairing is confirmedBy.
  const userId = link.userId == null ? '' : String(link.userId).trim();
  const state = link.state === undefined || link.state === null ? 'pairing' : String(link.state).trim();
  if (!STATES.includes(state)) throw new Error(`Link state must be one of ${STATES.join(', ')}.`);
  const created = Number.isFinite(link.created) ? link.created : Date.now();
  const rec = { id, name, kind: link.kind, userId, role: link.role, state, created, rev: 1 };
  if (Number.isFinite(link.removedAt)) rec.removedAt = link.removedAt;
  const links = readLinksStrict();
  const i = links.findIndex((l) => isObj(l) && l.id === id);
  if (i >= 0 && links[i].kind !== rec.kind) throw new Error('A link keeps the kind it was paired as (install, device or station).');   // ruling R13
  if (i >= 0 && links[i].state === 'removed' && rec.state !== 'removed') throw new Error('A removed link stays removed; pairing again makes a new link.');   // ruling R17
  if (i >= 0 && Number.isFinite(links[i].removedAt) && !Number.isFinite(rec.removedAt)) rec.removedAt = links[i].removedAt;
  if (i >= 0 && typeof links[i].workCheckedAt === 'string') rec.workCheckedAt = links[i].workCheckedAt;   // the work-level account check stays with the link
  if (i >= 0) rec.rev = revOf(links[i]) + 1;   // the revision counts every change to the link; a rev the caller passes is ignored
  if (i >= 0) links[i] = rec; else links.push(rec);
  writeAtomic(LINKS_FILE(), { links });
  notifyChange(id, { narrowed: i >= 0 });   // a new link only adds; any change to an existing one may narrow
  return { ...rec };
}

/** markWorkChecked(linkId): the owner passed the account check for turning on level 'work' on this link; later work changes on it
 *  need only Confirm. Stored on the link record (workCheckedAt, ISO time); not a change to the share, so the revision stays. */
function markWorkChecked(linkId) {
  const id = String(linkId == null ? '' : linkId);
  const links = readLinksStrict();
  const i = links.findIndex((l) => isObj(l) && l.id === id);
  if (i < 0 || links[i].state === 'removed') return false;
  links[i] = { ...links[i], workCheckedAt: new Date().toISOString() };
  writeAtomic(LINKS_FILE(), { links });
  return true;
}

/** removeLink(linkId) -> Promise<{ removed, failed }> (ruling R17): the link becomes 'removed' at once and durably (all access ends
 *  there), then the removal steps the packages registered (lib/net/removal.js) run in order; a failed step runs again at the next
 *  start. The link record stays, state 'removed'. An unknown link: { removed: false }. */
async function removeLink(linkId) {
  const id = String(linkId == null ? '' : linkId);
  const links = readLinksStrict();
  const i = links.findIndex((l) => isObj(l) && l.id === id);
  if (i < 0) return { removed: false, failed: [] };
  if (links[i].state !== 'removed') { links[i] = { ...links[i], state: 'removed', removedAt: Date.now(), rev: revOf(links[i]) + 1 }; writeAtomic(LINKS_FILE(), { links }); }
  notifyChange(id, { narrowed: true });   // access ends now, before the removal steps run
  require('./accounts');   // D's own steps (its agents, its account, its share) register on load
  const r = await require('./removal').runSteps(id, { ...links[i] });
  return { removed: true, failed: r.failed };
}
function bumpRev(links, id) {
  const i = links.findIndex((l) => isObj(l) && l.id === id);
  if (i < 0) return;
  links[i] = { ...links[i], rev: revOf(links[i]) + 1 };
  writeAtomic(LINKS_FILE(), { links });
}
/** dropShare(linkId): the link's share leaves shares.json (a removal step). No file: nothing to do. */
function dropShare(linkId) {
  const id = String(linkId == null ? '' : linkId);
  if (!fs.existsSync(SHARES_FILE())) return false;
  const shares = readSharesStrict();
  if (!Object.prototype.hasOwnProperty.call(shares, id)) return false;
  const links = readLinksStrict();   // unreadable: refuse before anything changes
  delete shares[id];
  bumpRev(links, id);   // the revision first, as in setShare
  writeAtomic(SHARES_FILE(), { shares });
  notifyChange(id, { narrowed: true });
  return true;
}

// ---- validation ------------------------------------------------------------------------------------------------

function strList(v, what) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${what} must be an array.`);
  const out = [];
  for (const x of v) {
    if (typeof x !== 'string') throw new Error(`${what} must hold strings.`);
    const t = x.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}
/** knowledgeSet and connectors items (review r1): one line each, 1..80 characters, at most 20 items. */
function itemList(v, what) {
  const bad = new Error(`${what}: each item one line of at most 80 characters, at most 20 items.`);
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) {
    // eslint-disable-next-line no-control-regex
    for (const x of v) if (typeof x === 'string' && (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(x) || x.trim().length > 80)) throw bad;
  }
  const out = strList(v, what);
  if (out.length > 20) throw bad;
  return out;
}
function modelList(v, what) {
  const l = strList(v, what);
  for (const m of l) if (!MODEL_RE.test(m)) throw new Error(`${what}: bad model "${m}".`);
  return l;
}
/** The share's own models: any this computer can run, except linked ones. */
function sharedModelList(v) {
  const l = modelList(v, 'models');
  for (const m of l) {
    if (!isShareableModel(m)) throw new Error(m.startsWith('codex-cli/') && !CODEX_SHARING ? CODEX_NOT_SHAREABLE : 'Cannot share "' + m + '": only models this computer runs itself can be shared (not models from another computer).');
  }
  return l;
}
/** modelLimits: keyed by a shared model; entries for models not in `models` are dropped. Stored values only (defaults are not stored). */
function modelLimitsOf(v, models) {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new Error('modelLimits must be an object.');
  const out = {};
  for (const id of Object.keys(v)) {
    const e = v[id];
    if (!isObj(e)) throw new Error(`modelLimits.${id} must be an object.`);
    onlyKeys(e, MODEL_LIMIT_KEYS, `in modelLimits.${id}`);
    const o = {};
    if (e.concurrent !== undefined && e.concurrent !== null) {
      if (!Number.isInteger(e.concurrent) || e.concurrent < 1 || e.concurrent > 8) throw new Error(`modelLimits.${id}.concurrent must be a whole number from 1 to 8.`);
      o.concurrent = e.concurrent;
    }
    if (e.tokensPerDay !== undefined && e.tokensPerDay !== null) {
      if (!Number.isInteger(e.tokensPerDay) || e.tokensPerDay < 1000 || e.tokensPerDay > 100000000) throw new Error(`modelLimits.${id}.tokensPerDay must be a whole number from 1,000 to 100,000,000.`);
      o.tokensPerDay = e.tokensPerDay;
    }
    if (e.rpm !== undefined && e.rpm !== null) {
      if (!Number.isInteger(e.rpm) || e.rpm < 1 || e.rpm > 600) throw new Error(`modelLimits.${id}.rpm must be a whole number from 1 to 600.`);
      o.rpm = e.rpm;
    }
    if (e.queueMax !== undefined && e.queueMax !== null) {
      if (!Number.isInteger(e.queueMax) || e.queueMax < 0 || e.queueMax > 20) throw new Error(`modelLimits.${id}.queueMax must be a whole number from 0 to 20.`);
      o.queueMax = e.queueMax;
    }
    if (models.includes(id)) out[id] = o;   // a limit for a model that is not shared is dropped
  }
  return out;
}
/** The effective { concurrent, tokensPerDay, rpm, queueMax } for one shared model (defaults 1, 2,000,000, 30 and 3). */
function modelLimitsFor(share, modelId) {
  const e = share && isObj(share.modelLimits) && isObj(share.modelLimits[modelId]) ? share.modelLimits[modelId] : {};
  return {
    concurrent: Number.isInteger(e.concurrent) ? e.concurrent : MODEL_LIMIT_DEFAULTS.concurrent,
    tokensPerDay: Number.isInteger(e.tokensPerDay) ? e.tokensPerDay : MODEL_LIMIT_DEFAULTS.tokensPerDay,
    rpm: Number.isInteger(e.rpm) && e.rpm >= 1 && e.rpm <= 600 ? e.rpm : MODEL_LIMIT_DEFAULTS.rpm,
    queueMax: Number.isInteger(e.queueMax) && e.queueMax >= 0 && e.queueMax <= 20 ? e.queueMax : MODEL_LIMIT_DEFAULTS.queueMax,
  };
}
function limitsOf(v, what) {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new Error(`${what} must be an object.`);
  onlyKeys(v, LIMIT_KEYS, `in ${what}`);
  const out = {};
  for (const k of LIMIT_KEYS) {
    if (v[k] === undefined || v[k] === null) continue;
    if (typeof v[k] !== 'number' || !Number.isFinite(v[k]) || v[k] < 0) throw new Error(`${what}.${k} must be a number, zero or more.`);
    if (k === 'runTtlMs' && (v[k] < RUN_TTL_RANGE[0] || v[k] > RUN_TTL_RANGE[1])) throw new Error(`${what}.runTtlMs must be between 1 second and 2 hours (in milliseconds).`);
    out[k] = v[k];
  }
  return out;
}
function workersOf(v) {
  if (v === undefined || v === null) return { allowed: false, models: [], maxAtOnce: 0 };
  if (!isObj(v)) throw new Error('workers must be an object.');
  onlyKeys(v, WORKER_KEYS, 'in workers');
  if (v.allowed !== undefined && typeof v.allowed !== 'boolean') throw new Error('workers.allowed must be true or false.');
  const max = v.maxAtOnce === undefined ? 0 : v.maxAtOnce;
  if (!Number.isInteger(max) || max < 0 || max > 8) throw new Error('workers.maxAtOnce must be a whole number from 0 to 8.');
  return { allowed: v.allowed === true, models: modelList(v.models, 'workers.models'), maxAtOnce: max };
}
function filesOf(v) {
  if (v === undefined || v === null) return { send: false, receive: false };
  if (!isObj(v)) throw new Error('files must be an object.');
  onlyKeys(v, FILE_KEYS, 'in files');
  for (const k of FILE_KEYS) if (v[k] !== undefined && typeof v[k] !== 'boolean') throw new Error(`files.${k} must be true or false.`);
  return { send: v.send === true, receive: v.receive === true };
}

function normalizeEntry(e) {
  if (!isObj(e)) return null;
  onlyKeys(e, ENTRY_KEYS, `for ${typeof e.agent === 'string' ? e.agent : 'an agent'}`);
  const agent = typeof e.agent === 'string' ? e.agent.trim() : '';
  if (!AGENT_RE.test(agent)) return null;
  const level = e.level === undefined ? 'answer' : e.level;
  if (!LEVELS.includes(level)) throw new Error(`Bad level for ${agent}.`);
  const knowledge = e.knowledge === undefined ? 'persona' : e.knowledge;
  if (!KNOWLEDGE.includes(knowledge)) throw new Error(`Bad knowledge for ${agent}.`);
  const onBusy = e.onBusy === undefined ? 'queue' : e.onBusy;
  if (!ON_BUSY.includes(onBusy)) throw new Error(`Bad onBusy for ${agent}.`);
  let model = null;
  if (e.model !== undefined && e.model !== null) {
    if (typeof e.model !== 'string' || !MODEL_RE.test(e.model.trim())) throw new Error(`Bad model for ${agent}.`);
    model = e.model.trim();
  }
  const out = {
    agent, level, knowledge,
    connectors: itemList(e.connectors, `${agent} connectors`),
    model, onBusy,
    limits: limitsOf(e.limits, `${agent} limits`),
  };
  if (e.knowledgeSet !== undefined && e.knowledgeSet !== null) out.knowledgeSet = itemList(e.knowledgeSet, `${agent} knowledgeSet`);
  return out;
}

function validateShare(obj, { checkAgents = true, linkKind = null } = {}) {
  try {
    if (!isObj(obj)) throw new Error('A share must be an object.');
    onlyKeys(obj, SHARE_KEYS, '');
    if (obj.agents !== undefined && obj.agents !== null && !Array.isArray(obj.agents)) throw new Error('agents must be an array.');
    const agents = [];
    for (const raw of obj.agents || []) {
      const e = normalizeEntry(raw);
      if (e && !agents.some((a) => a.agent === e.agent)) agents.push(e);
    }
    if (checkAgents) for (const e of agents) {
      // review r1: only an agent that exists and may be shared can be put in a share (a name kept for later would expose whatever takes it)
      if (!shareable(e.agent)) throw new Error(`${e.agent} cannot be shared: it does not exist, or it is an agent that is never shared (a wallet agent, one kept to itself, one whose data stays on this computer, or one a person or a link owns).`);
      const why = codexProblem(e); if (why) throw new Error(why);
    }
    const models = sharedModelList(obj.models);
    let max = 0;
    if (obj.ownAgentsMax !== undefined && obj.ownAgentsMax !== null) {
      max = obj.ownAgentsMax;
      if (!Number.isInteger(max) || max < 0 || max > 20) throw new Error('ownAgentsMax must be a whole number from 0 to 20.');
    }
    const g = obj.ownAgentGrants;
    if (g !== undefined && g !== null && !isObj(g)) throw new Error('ownAgentGrants must be an object.');
    if (isObj(g)) onlyKeys(g, ['web', 'send'], 'in ownAgentGrants');
    for (const k of ['web', 'send']) if (g && g[k] !== undefined && typeof g[k] !== 'boolean') throw new Error(`ownAgentGrants.${k} must be true or false.`);
    const share = {
      agents,
      models,
      modelLimits: modelLimitsOf(obj.modelLimits, models),
      workers: workersOf(obj.workers),
      files: filesOf(obj.files),
      events: strList(obj.events, 'events'),
      actions: strList(obj.actions, 'actions'),
      ownAgentsMax: max,
      ownAgentGrants: { web: !!(g && g.web === true), send: !!(g && g.send === true) },
      limits: limitsOf(obj.limits, 'limits'),
    };
    // Ruling R13: events and actions are for devices and stations, never for another install.
    if (linkKind === 'install' && (share.events.length || share.actions.length)) throw new Error('Events and actions can be shared only with a device or a station, not with another install.');
    if (linkKind !== null && !KINDS.includes(linkKind)) throw new Error(`Link kind must be one of ${KINDS.join(', ')}.`);
    return { ok: true, share };
  } catch (e) { return { ok: false, error: e.message }; }
}

// ---- shares ----------------------------------------------------------------------------------------------------

/** The link's share, normalized, limits complete. Null unless the link is active (review r1: a paused, flagged or removed link's share grants
 *  nothing, own-agent limits and grants included); { anyState: true } reads it whatever the state (status display only). */
function sharesOf(linkId, { anyState = false } = {}) {
  const id = String(linkId == null ? '' : linkId);
  const r = readFile(SHARES_FILE(), 'shares', false);
  if (!r.ok || !r.data || !Object.prototype.hasOwnProperty.call(r.data, id)) return null;
  const link = getLink(id);
  if (!link || (!anyState && link.state !== 'active')) return null;
  const v = validateShare(r.data[id], { checkAgents: false, linkKind: link.kind });   // the Codex rule is checked per agent at use (shareFor)
  if (!v.ok) return null;   // a share that does not validate shares nothing
  v.share.limits = { ...DEFAULT_LIMITS, ...v.share.limits };
  return v.share;
}

function setShare(linkId, share) {
  const id = String(linkId == null ? '' : linkId);
  const links = readLinksStrict();
  const link = links.find((l) => isObj(l) && l.id === id);
  if (!link) throw new Error('No such link.');
  const v = validateShare(share, { linkKind: link.kind });
  if (!v.ok) throw new Error(v.error);
  const shares = readSharesStrict();
  const hadShare = Object.prototype.hasOwnProperty.call(shares, id);
  shares[id] = v.share;
  bumpRev(links, id);   // the revision first (review r3): a failed revision write leaves the share as it was, never a change with no new revision
  writeAtomic(SHARES_FILE(), { shares });
  notifyChange(id, { narrowed: hadShare });   // a first share only adds; replacing one may narrow
  return v.share;
}

// ---- which agents may be shared at all -------------------------------------------------------------------------

function loadAgents() {
  const fn = agentsLoader || require('../agents').loadAgentsFromDisk;
  const l = fn();
  if (!Array.isArray(l)) throw new Error('agents list unavailable');
  return l;
}

// The floor's "never shareable" test (ruling R4) lives in lib/net/rules.js notShareable(agentRecord): wallet agents, agents
// kept to themselves, agents whose data is kept on this computer. It answers '' for "may be shared" and the reason otherwise.
// The same three checks run here too (through lib/isolation as well as the agent's own flag): either one saying no is no,
// and a floor that cannot be loaded or throws means nothing is shareable.
function floorNotShareable(agent) {
  let why;
  try { why = require('./rules').notShareable(agent); } catch { return true; }
  if (why !== '') return true;
  try { return localNotShareable(agent); } catch { return true; }
}
function localNotShareable(agent) {
  const name = agent.name;
  if (require('../isolation').isIsolated(agent)) return true;
  if (require('../wallet/tools').isWalletAgent(name)) return true;
  if (require('../tool-policy').teamFolderOf(agent)) return true;
  const ac = require('../settings').getSetting('autoClassifier', null);
  const keep = isObj(ac) && Array.isArray(ac.keepOnBox) ? ac.keepOnBox.map(String) : [];
  return keep.includes(name);
}

/** Ruling R5: why a share entry for an agent on the Codex client cannot stand, or null. Unknown agents: null (shareable decides). */
function codexProblem(entry) {
  const agent = loadAgents().find((a) => a && a.name === entry.agent);
  if (!agent) return null;
  // the effective serving route (review r1): the share's model when it names one, else the agent's own
  const serving = entry.model || String(agent.model || '');
  if (!CODEX_ROUTE.test(serving)) return null;
  if (entry.model) return `The ChatGPT (Codex) client cannot answer for another install. Choose a model for ${agent.display || agent.name} on another route (for example a Claude or OpenAI model).`;
  return `${agent.display || agent.name} runs on the ChatGPT (Codex) client, which cannot answer for another install. Choose a model for this share on another route (for example a Claude or OpenAI model) to share it.`;
}

let ownerLookupForTests = null;
function setOwnerLookupForTests(fn) { ownerLookupForTests = typeof fn === 'function' ? fn : null; }
function ownerLookup(id) { return ownerLookupForTests ? ownerLookupForTests(id) : require('../auth').getAuth().getUser(id); }

/** forgetAgent(name): a deleted or renamed agent leaves every share (review r1: a later agent of that name is not shared by an old decision).
 *  No shares file: nothing to do (nothing is created). An unreadable file throws (it shares nothing meanwhile). */
function forgetAgent(name) {
  const n = String(name || '');
  if (!fs.existsSync(SHARES_FILE())) return false;
  const shares = readSharesStrict();
  let changed = false;
  const touched = [];
  for (const id of Object.keys(shares)) {
    const s = shares[id];
    if (isObj(s) && Array.isArray(s.agents)) {
      const kept = s.agents.filter((e) => !(isObj(e) && e.agent === n));
      if (kept.length !== s.agents.length) { s.agents = kept; changed = true; touched.push(id); }
    }
  }
  if (changed) writeAtomic(SHARES_FILE(), { shares });
  // each touched link's revision grows too (review r3), so an older undo of that link no longer applies; best effort: the agent is
  // already out of every share, which is the part that matters
  if (changed) { try { const links = readLinksStrict(); for (const id of touched) bumpRev(links, id); } catch { /* links file unreadable: shares already narrowed */ } }
  for (const id of touched) notifyChange(id, { narrowed: true });   // the agent's live work over each of these links is fenced at once
  return changed;
}

function shareable(agentOrName) {
  try {
    let agent = agentOrName;
    if (typeof agentOrName === 'string') agent = loadAgents().find((a) => a && a.name === agentOrName);
    if (!isObj(agent) || typeof agent.name !== 'string' || !agent.name) return false;
    const name = agent.name;
    if (name.startsWith('tw-')) return false;
    if (floorNotShareable(agent)) return false;
    if (agent.owner != null && agent.owner !== '') {
      // review r1: the owner is resolved through the accounts, not links.json (a removed link's agents stay unshareable); only the
      // house's agents (no owner) and an admin's are shareable: never a member's (a person's private agent) or a link's, nor an owner
      // that cannot be resolved.
      const u = ownerLookup(String(agent.owner));
      if (!u || u.kind === 'link' || u.disabled || u.role !== 'admin') return false;
    }
    return true;
  } catch { return false; }
}

function shareFor(linkId, agentName) {
  try {
    const link = getLink(linkId);
    if (!link || link.state !== 'active') return null;
    const share = sharesOf(link.id);
    if (!share) return null;
    const entry = share.agents.find((a) => a.agent === agentName);
    if (!entry) return null;
    if (!shareable(agentName)) return null;
    if (codexProblem(entry)) return null;
    return JSON.parse(JSON.stringify(entry));
  } catch { return null; }
}

module.exports = {
  setDirForTests, setAgentsLoaderForTests, netDir,
  listLinks, getLink, getLinkStrict, linkForUser, linkRev,
  sharesOf, shareable, shareFor, validateShare, modelLimitsFor, isLocalModel, isShareableModel, CODEX_NOT_SHAREABLE, CODEX_BOX_MISSING, DEFAULT_LIMITS, STATES,
  setShare, saveLink, markWorkChecked, removeLink, dropShare, linkFilesDir, forgetAgent, setOwnerLookupForTests, onChange,
};
