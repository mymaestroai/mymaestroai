'use strict';
// The Links screen's server side: /api/net/links (list), /api/net/links/<id> (one link) and POST .../pause, .../resume, .../remove.
// handle() answers the request itself and returns true; any other path returns false (not handled). Link records and shares are read and
// written only through lib/net/shares.js (R9, R17). Counts come from numbers only: no text of the audit file ever leaves here.

const fs = require('fs');
const path = require('path');

const ID_RE = /^[a-z0-9-]{6,64}$/;
const BASE = '/api/net/links';
const DAY = 24 * 60 * 60 * 1000;
const MAX_AUDIT_BYTES = 32 * 1024 * 1024;   // a larger audit file is read from its end (the newest lines are the ones counted)

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function viewOf(link, net) {
  let conn = null;
  try { conn = net && net.connections && typeof net.connections.get === 'function' ? net.connections.get(link.id) : null; } catch { conn = null; }
  const since = conn && Number.isFinite(conn.openedAt) ? conn.openedAt : null;
  const known = !!(net && net.connections && typeof net.connections.get === 'function');   // without the connection core nobody knows
  return {
    id: link.id, name: link.name, kind: link.kind, role: link.role, state: link.state,
    created: Number.isFinite(link.created) ? link.created : 0,
    connected: known ? !!conn : null, connectedSince: conn ? since : null,
    peerName: conn && typeof conn.peerName === 'string' && conn.peerName ? conn.peerName.slice(0, 80) : (typeof link.peerName === 'string' ? link.peerName.slice(0, 80) : ''),   // live, else the name kept at pairing
    lastConnected: Number.isFinite(link.lastConnectedAt) ? link.lastConnectedAt : null,   // additive: when a live connection last came up
  };
}

// What lib/net/links.js keeps beside each record (the name the other side gave at pairing, when it last connected), read
// through links.js itself; the store lives in <data>/net, so its parent is links.js's dataDir. Unreadable: the plain record.
function extrasOf(shares) {
  try {
    const nd = typeof shares.netDir === 'function' ? shares.netDir() : '';
    if (!nd || path.basename(nd) !== 'net') return null;
    const m = new Map();
    for (const l of require('./links').createLinks({ dataDir: path.dirname(nd), store: shares }).list()) m.set(l.id, l);
    return m;
  } catch { return null; }
}
const withExtras = (m, l) => {
  const x = m && m.get(l.id);
  return x ? { ...l, peerName: x.peerName, lastConnectedAt: x.lastConnectedAt } : l;
};

// A removed link is not listed (the owner's ruling): once its removal is done it is gone from every Links screen. Clean-up
// steps that failed are kept by lib/net/removal.js in <net dir>/removal-pending.json until the next start; while any is kept
// for a link that is no longer listed, the list says so in one line. Unreadable file: nothing is said (it cannot be known).
function cleanupPending(listedIds) {
  try {
    const removal = require('./removal');
    const file = path.join(removal.netDir(), 'removal-pending.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = j && Array.isArray(j.pending) ? j.pending : [];
    return list.some((p) => p && typeof p.linkId === 'string' && !listedIds.has(p.linkId));
  } catch { return false; }
}

function zeros() { return { total: 0, completed: 0, failed: 0, refused: 0 }; }

function readAudit(shares, id) {
  let file;
  try { file = path.join(path.dirname(shares.linkFilesDir(id)), 'audit.jsonl'); } catch { return ''; }
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, MAX_AUDIT_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch { return ''; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } } }
}

function atOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
  return null;
}

// One request = one task: the audit file has a line per step of a task (submitted, working, completed...). A task counts once, in the
// period of its FIRST line (when it was asked); its outcome is its LATEST line's state. A line without a task id counts as its own task.
function countsOf(shares, id, now) {
  const out = { day: zeros(), week: zeros() };
  const text = readAudit(shares, id);
  if (!text) return out;
  const tasks = new Map();   // key -> { first, lastAt, state }
  let anon = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (!isObj(j)) continue;
    const at = atOf(j.at);
    if (at === null || at > now + 60000) continue;
    const tid = typeof j.taskId === 'string' && j.taskId ? 't:' + j.taskId : typeof j.task === 'string' && j.task ? 't:' + j.task : 'a:' + (anon++);
    const s = typeof j.state === 'string' ? j.state.toLowerCase() : '';
    const t = tasks.get(tid);
    if (!t) tasks.set(tid, { first: at, lastAt: at, state: s });
    else { if (at < t.first) t.first = at; if (at >= t.lastAt) { t.lastAt = at; t.state = s; } }
  }
  for (const t of tasks.values()) {
    const age = now - t.first;
    if (age > 7 * DAY) continue;
    const s = t.state;
    const key = s === 'completed' ? 'completed' : s === 'failed' || s === 'canceled' || s === 'cancelled' ? 'failed' : (s.startsWith('refus') || s === 'rejected') ? 'refused' : null;
    for (const [period, limit] of [['day', DAY], ['week', 7 * DAY]]) {
      if (age > limit) continue;
      out[period].total++;
      if (key) out[period][key]++;
    }
  }
  return out;
}

function agentNames(loader) {
  const map = new Map();
  try {
    const fn = loader || require('../agents').loadAgentsFromDisk;
    const list = fn();
    if (Array.isArray(list)) for (const a of list) if (isObj(a) && typeof a.name === 'string') map.set(a.name, typeof a.display === 'string' && a.display ? a.display : a.name);
  } catch { /* names fall back to the agent name */ }
  return map;
}

function shareView(shares, id, loader) {
  let s = null;
  try { s = shares.sharesOf(id, { anyState: true }); } catch { s = null; }
  if (!s) return { agents: [], models: 0, files: false };
  const names = agentNames(loader);
  return {
    agents: (s.agents || []).map((e) => ({ agent: e.agent, display: names.get(e.agent) || e.agent, level: e.level, knowledge: e.knowledge })),
    models: Array.isArray(s.models) ? s.models.length : 0,
    files: isObj(s.files) && Object.values(s.files).some((v) => v === true),   // { send, receive } (the store fills in false for each)
  };
}

// A plain name for people: Claude ids as "Opus 5.5", any other id the part after its provider.
const modelDisplay = (id) => require('../billing').plainModelName(id);
const kindOf = (id) => {
  const p = String(id).split('/')[0];
  if (p === 'claude-sdk' || p === 'codex-cli') return 'subscription';
  return require('../billing').API_PREFIXES.includes(p) ? 'api' : 'local';
};
const isCodexId = (id) => /^codex-cli\/[A-Za-z0-9_.:\/\[\]-]{1,160}$/.test(String(id));
const pick3 = (l) => ({ concurrent: l.concurrent, tokensPerDay: l.tokensPerDay, rpm: l.rpm });

/** The models this install shares on a link, with their effective limits: [{ id, display, limits: { concurrent, tokensPerDay, rpm } }]. */
function sharedModels(shares, id) {
  let s = null;
  try { s = shares.sharesOf(id, { anyState: true }); } catch { s = null; }
  const ids = s && Array.isArray(s.models) ? s.models.filter((m) => typeof m === 'string') : [];
  return ids.map((m) => ({ id: m, display: modelDisplay(m), limits: pick3(shares.modelLimitsFor(s, m)) }));
}
/** What can be said of each model's availability: Map id -> { available, why? }. Missing dep or a failure: all available. */
function availabilityOf(deps, ids) {
  try {
    const r = typeof deps.modelAvailability === 'function' ? deps.modelAvailability(ids) : null;
    return r instanceof Map ? r : new Map();
  } catch { return new Map(); }
}
/** True when the sealed ChatGPT box can run here (Docker reachable and the box image built). deps.codexBox is injectable; the box caches a true answer. */
async function codexBoxReady(deps) {
  try { const box = deps.codexBox || require('./codex-box').getCodexBox(); return (await box.available()) === true; } catch { return false; }
}
/** This computer's models the form lists: [{ id, display, kind, available, why? }], no repeats, sorted by id. Any model this computer
 *  can run; */
function localList(shares, list, avail = new Map(), codexReady = false) {
  const seen = new Set();
  for (const m of Array.isArray(list) ? list : []) if (typeof m === 'string' && m && (shares.isShareableModel(m) || isCodexId(m))) seen.add(m);
  return [...seen].sort().map((m) => {
    const a = avail.get(m);
    const base = { id: m, display: modelDisplay(m), kind: kindOf(m) };
    if (!shares.isShareableModel(m)) return { ...base, available: false, why: "can't be shared yet" };   // a codex id the store would refuse: shown, never tickable
    if (isCodexId(m) && !codexReady) return { ...base, available: false, why: 'ChatGPT models can be shared once this computer has finished setting up their safe box' };   // ChatGPT subscription: needs the sealed box here
    return a && a.available === false
      ? { ...base, available: false, why: String(a.why || 'it cannot be loaded on this computer') }
      : { ...base, available: true };
  });
}

/** What a card shows the page: the title, its rows and whether confirming needs the account check. */
function cardView(a) {
  const rows = a && a.change && Array.isArray(a.change.details) ? a.change.details : [];
  return { title: String((a && a.question) || ''), rows: rows.map((r) => ({ label: String(r.label), value: String(r.value) })), stepUp: !!(a && a.stepUp === true) };
}
const expectOf = (card) => require('crypto').createHash('sha256').update(JSON.stringify(card)).digest('hex').slice(0, 32);

// POST /api/net/links/<id>/share-models: the change goes through the share tool's own propose path (never written here). The first call
// (no matching `expect`) only shows the card: the tool's ask is answered "Cancel", so nothing is applied, and the route says needsConfirm.
// The second call carries the card's `expect` hash (and the password/code when the card needs them): the ask is answered "Confirm".
async function shareModels(req, res, { deps, json, shares, id }) {
  const body = await bodyOf(req, deps.readBody);
  if (!body) return json(res, 400, { error: 'The request could not be read.' });
  // after the wait for the body: still this admin's own session, still on
  const isOn = deps.isOn || require('./enabled').isOn;
  if (!isOn()) return json(res, 404, { error: 'not_found' });
  const live = () => !!deps.isAdminSession && deps.isAdminSession(req) && (typeof deps.sessionLive !== 'function' || deps.sessionLive(req) === true);
  if (!live()) return json(res, 403, { error: 'Only a signed-in admin can do this.' });
  if (!isObj(body.models)) return json(res, 400, { error: 'models must be an object: { add, remove, limits }.' });
  // a model that cannot load here is never added to a share (removing and lowering limits stay allowed)
  if (Array.isArray(body.models.add)) {
    const adds = body.models.add.filter((m) => typeof m === 'string');
    if (adds.some((m) => isCodexId(m) && !shares.isShareableModel(m))) return json(res, 400, { error: shares.CODEX_NOT_SHAREABLE });
    // a ChatGPT subscription model is added only where the sealed box can run it (one check, however many are added)
    if (adds.some((m) => isCodexId(m)) && !(await codexBoxReady(deps))) return json(res, 400, { error: shares.CODEX_BOX_MISSING });
    const avail = availabilityOf(deps, adds);
    for (const m of adds) {
      const a = avail.get(m);
      if (a && a.available === false) return json(res, 400, { error: modelDisplay(m) + ' is not available on this computer, so it cannot be shared.' });
    }
  }
  const given = (k) => typeof body[k] === 'string' && body[k] !== '';
  const expect = typeof body.expect === 'string' ? body.expect : '';
  // the account check first, whenever the confirming call carries the password or code; applied only if the card turns out to need it
  let stepNo = null; let stepChecked = false;
  if (expect && (given('password') || given('code'))) {
    stepChecked = true;
    const ip = req.socket && req.socket.remoteAddress;
    stepNo = typeof deps.accountStepUp === 'function' ? deps.accountStepUp(req.hubUser, { password: body.password, code: body.code }, ip) : 'Your Maestro could not check it is you.';
  }
  // the share as it is just before the tool runs: a confirmation is good only for the share the card was made from
  const shareHash = () => {
    let s = null;
    try { s = shares.sharesOf(id, { anyState: true }); } catch { s = null; }
    return require('crypto').createHash('sha256').update(s ? JSON.stringify(s) : 'null').digest('hex').slice(0, 16);
  };
  const [expectCard, expectShare] = expect.split('.');
  const before = shareHash();
  if (expect && (expectShare === undefined || expectShare !== before)) {
    return json(res, 409, { error: 'The share changed since you reviewed it. Review the change again.', stale: true });
  }
  let shown = null; let stepFail = null;
  const ask = async (a) => {
    const card = cardView(a);
    const hash = expectOf(card);
    if (!expect || expectCard !== hash) { shown = { card, expect: hash + '.' + before }; return 'Cancel'; }
    if (card.stepUp && (!stepChecked || stepNo)) { stepFail = stepNo ? String(stepNo) : 'Enter your password (and two-factor code) to confirm.'; return 'Cancel'; }
    return 'Confirm';
  };
  const tool = typeof deps.shareTool === 'function' ? deps.shareTool() : require('./share-tool').createShareTool({ shares, ...(deps.codexBox ? { codexBox: deps.codexBox } : {}) });
  const personKey = typeof deps.personKey === 'function' ? deps.personKey(req) : null;
  const ctx = {
    agentName: 'owner', personKey: personKey || 'owner', ask, fromScreen: true,
    stillOffered: () => live() && isOn(),
    onDone: (r) => { try { if (typeof deps.onShareDone === 'function') deps.onShareDone(r); } catch { /* the change is made; the page's line is a convenience */ } },
  };
  const text = await tool.run({ action: 'propose', link: id, models: body.models, reason: 'Changed on the Links screen' }, ctx);
  if (stepFail) return json(res, 403, { error: stepFail, stepUp: true });
  if (shown) return json(res, 200, { needsConfirm: true, card: shown.card, expect: shown.expect });
  const t = String(text || '');
  if (/^Applied/.test(t)) return json(res, 200, { ok: true, text: t.replace(' The owner was notified.', '') });
  if (t === 'Nothing to change.') return json(res, 200, { ok: true, same: true, text: t });
  return json(res, 400, { error: t || 'The change could not be made.' });
}

/** What the other side shares with us right now, from the message layer's roster: [{ name, state }] (names cleaned, at most 20); [] when unknown. */
function theirsOf(net, id) {
  try {
    const m = net && typeof net.messenger === 'function' ? net.messenger() : null;
    const list = m && typeof m.remoteRoster === 'function' ? m.remoteRoster(id) : [];
    return (Array.isArray(list) ? list : []).slice(0, 20).map((a) => ({
      name: String((a && (a.display || a.name || a.slug)) || '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim().slice(0, 80).trim(),
      state: a && typeof a.state === 'string' ? a.state : 'idle',
    })).filter((a) => a.name);
  } catch { return []; }
}

const MAX_BODY = 16 * 1024;
async function bodyOf(req, readBody) {
  if (typeof readBody !== 'function') return {};
  let text = '';
  try { text = String((await readBody(req)) || ''); } catch { return null; }
  if (Buffer.byteLength(text) > MAX_BODY) return null;
  if (!text.trim()) return {};
  try { const j = JSON.parse(text); return isObj(j) ? j : null; } catch { return null; }
}

async function act(req, res, { deps, json, shares, net, id, link, action }) {
  if (action === 'pause') {
    if (link.state !== 'active') return json(res, 409, { error: 'Only a link that is in use can be paused.' });
    const saved = shares.saveLink({ ...link, state: 'paused' });
    liveApply(net, id, 'paused');   // the open connection of a paused link closes now (never dialed or accepted while paused: R8)
    return json(res, 200, { ok: true, link: viewOf(saved, net) });
  }
  if (action === 'resume') {
    // a paused link: no extra proof (narrowing never needs it, widening back to what it was is the owner's own pause undone).
    // A link stopped for safety (flagged: two live connections on one key, or too many forced re-syncs) gives access back: the account
    // check, as confirm-live. A copied or restored one (needs-confirm) is confirmed with confirm-live, never here.
    if (link.state !== 'paused' && link.state !== 'flagged') return json(res, 409, { error: 'Only a paused link, or one stopped for safety, can be resumed.' });
    if (link.state === 'flagged') {
      const body = await bodyOf(req, deps.readBody);
      if (!body) return json(res, 400, { error: 'The request could not be read.' });
      // after the wait for the body: still this admin's own session, and the link still stopped for safety
      if (!deps.isAdminSession || !deps.isAdminSession(req)) return json(res, 403, { error: 'Only a signed-in admin can do this.' });
      if (typeof deps.accountStepUp !== 'function') return json(res, 403, { error: 'Your Maestro could not check it is you.', stepUp: true });
      const ip = req.socket && req.socket.remoteAddress;
      const no = deps.accountStepUp(req.hubUser, { password: body.password, code: body.code }, ip);
      if (no) return json(res, 403, { error: String(no), stepUp: true });
      let now = null;
      try { now = shares.getLink(id); } catch { now = null; }
      if (!now || now.state !== 'flagged') return json(res, 409, { error: 'This link changed meanwhile. Open it again.' });
      link = now;
    }
    const saved = shares.saveLink({ ...link, state: 'active' });
    liveApply(net, id, 'resumed');   // the connection core starts listening or dialing for it again
    return json(res, 200, { ok: true, link: viewOf(saved, net) });
  }
  // remove (R17): the link is removed at once and durably; then its clean-up steps run. A step that failed is tried again at the next start.
  if (link.state === 'removed') return json(res, 409, { error: 'This link is already removed.' });
  let r;
  try { r = await shares.removeLink(id); } catch (e) { require('./route-log').logInternal('/api/net/links/:id/remove', e); return json(res, 500, { error: 'The link could not be removed.' }); }
  const failed = r && Array.isArray(r.failed) ? r.failed.length : 0;
  return json(res, 200, { ok: true, removed: !!(r && r.removed), failed });
}

// Tell the live connection core (lib/net index: connections, applySettings) about a state change, when it is running here.
function liveApply(net, id, what) {
  if (!net) return;
  if (what === 'paused') { try { const c = net.connections && net.connections.get(id); if (c && typeof c.close === 'function') c.close('paused'); } catch { /* already gone */ } }
  // applySettings() of the real core returns a promise: a rejection is the core's own trouble (it logs it), never an unhandled one here
  try { if (typeof net.applySettings === 'function') { const p = net.applySettings(); if (p && typeof p.catch === 'function') p.catch(() => {}); } } catch { /* the core logs its own trouble */ }
}

/** handle(req, res, { pathname, isAdminSession, readBody, jsonResponse, net, isOn, shares, now, agents }) -> true when answered, false when the path is not ours. */
function handle(req, res, deps = {}) {
  const pathname = String(deps.pathname || '');
  if (pathname !== BASE && !pathname.startsWith(BASE + '/')) return false;
  const json = deps.jsonResponse;
  const isOn = deps.isOn || require('./enabled').isOn;
  if (!isOn()) { json(res, 404, { error: 'not_found' }); return true; }
  if (!deps.isAdminSession || !deps.isAdminSession(req)) { json(res, 403, { error: 'Only a signed-in admin can do this.' }); return true; }
  const shares = deps.shares || require('./shares');
  const net = deps.net || null;
  const method = String(req.method || 'GET').toUpperCase();
  const notFound = () => { json(res, 404, { error: 'not_found' }); return true; };
  const rest = pathname.slice(BASE.length).replace(/^\//, '');
  const parts = rest === '' ? [] : rest.split('/');

  if (parts.length === 0) {
    if (method !== 'GET') return notFound();
    let links = [];
    try { links = shares.listLinks(); } catch { links = []; }
    const ex = extrasOf(shares);
    links = links.filter((l) => isObj(l) && typeof l.id === 'string' && l.state !== 'removed')
      .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
      .map((l) => ({ ...viewOf(withExtras(ex, l), net), share: { agents: shareView(shares, l.id, deps.agents).agents.map((a) => ({ agent: a.agent, display: a.display, level: a.level })) }, theirs: theirsOf(net, l.id) }));
    json(res, 200, { ok: true, links, cleanupPending: cleanupPending(new Set(links.map((l) => l.id))) });
    return true;
  }

  const id = parts[0];
  if (!ID_RE.test(id) || parts.length > 2) return notFound();
  let link = null;
  try { link = shares.getLink(id); } catch { link = null; }   // an unreadable store: nothing to show
  if (!link) return notFound();

  if (parts.length === 1) {
    if (method !== 'GET') return notFound();
    if (link.state === 'removed') return notFound();   // a removed link has no screen (it is not listed either)
    const answer = async (local) => {
      // the box check is made once, and only when a ChatGPT subscription model is in the list (never one docker call per model)
      const codexReady = (Array.isArray(local) ? local : []).some((m) => typeof m === 'string' && isCodexId(m)) ? await codexBoxReady(deps) : false;
      // the model list may have been waited for: still on, still this admin's own live session
      if (!isOn()) return json(res, 404, { error: 'not_found' });
      if (!deps.isAdminSession(req) || (typeof deps.sessionLive === 'function' && deps.sessionLive(req) !== true)) return json(res, 403, { error: 'Only a signed-in admin can do this.' });
      const shareable = localList(shares, local, availabilityOf(deps, [...new Set((Array.isArray(local) ? local : []).filter((m) => typeof m === 'string'))]), codexReady);
      let modelUse = null;
      try { if (typeof deps.modelUse === 'function') { const n = typeof deps.now === 'number' ? deps.now : Date.now(); const day = new Date(n); day.setHours(0, 0, 0, 0); modelUse = { today: deps.modelUse(id, day.getTime()), week: deps.modelUse(id, n - 7 * 86400000) }; } } catch { modelUse = null; }
      const d = shares.modelLimitsFor(null, '');   // no share, no entry: the defaults (MODEL_LIMIT_DEFAULTS)
      json(res, 200, {
        ok: true, link: viewOf(withExtras(extrasOf(shares), link), net), share: shareView(shares, id, deps.agents), theirs: theirsOf(net, id), counts: countsOf(shares, id, typeof deps.now === 'number' ? deps.now : Date.now()),
        models: sharedModels(shares, id), localModels: shareable, shareableModels: shareable, modelDefaults: { concurrent: d.concurrent, tokensPerDay: d.tokensPerDay, rpm: d.rpm }, modelUse,
      });
    };
    let found = [];
    try { found = typeof deps.localModels === 'function' ? deps.localModels() : []; } catch { found = []; }
    if (found && typeof found.then === 'function') {   // the model list may be fetched: answer when it is here (an unreachable list is empty)
      found.then((l) => l, () => []).then(answer).catch((e) => { require('./route-log').logInternal('/api/net/links/:id', e); try { json(res, 500, { error: 'not_found' }); } catch { /* answered */ } });
    } else answer(found).catch((e) => { require('./route-log').logInternal('/api/net/links/:id', e); try { json(res, 500, { error: 'not_found' }); } catch { /* answered */ } });
    return true;
  }

  const action = parts[1];
  if (action === 'share-models' && method === 'POST' && parts.length === 2) {
    if (link.state === 'removed') return notFound();
    shareModels(req, res, { deps, json, shares, id }).catch((e) => { require('./route-log').logInternal('/api/net/links/:id/share-models', e); try { json(res, 500, { error: 'The change could not be made.' }); } catch { /* already answered */ } });
    return true;
  }
  if (!['pause', 'resume', 'remove'].includes(action) || method !== 'POST') return notFound();
  // The answer is sent when the work is done (removal runs its clean-up steps first); handle() has claimed the request either way.
  act(req, res, { deps, json, shares, net, id, link, action }).catch((e) => { require('./route-log').logInternal(`/api/net/links/:id/${action}`, e); try { json(res, 500, { error: 'The link could not be changed.' }); } catch { /* already answered */ } });
  return true;
}

module.exports = { handle, countsOf, viewOf, liveApply };
