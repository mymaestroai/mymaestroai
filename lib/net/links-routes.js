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
  return {
    id: link.id, name: link.name, kind: link.kind, role: link.role, state: link.state,
    created: Number.isFinite(link.created) ? link.created : 0,
    connected: !!conn, connectedSince: conn ? since : null,
    peerName: conn && typeof conn.peerName === 'string' ? conn.peerName.slice(0, 80) : '',
  };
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

function countsOf(shares, id, now) {
  const out = { day: zeros(), week: zeros() };
  const text = readAudit(shares, id);
  if (!text) return out;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (!isObj(j)) continue;
    const at = atOf(j.at);
    if (at === null || at > now + 60000) continue;
    const age = now - at;
    if (age > 7 * DAY) continue;
    const s = typeof j.state === 'string' ? j.state.toLowerCase() : '';
    const key = s === 'completed' ? 'completed' : s === 'failed' ? 'failed' : (s.startsWith('refus') || s === 'rejected') ? 'refused' : null;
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
    files: isObj(s.files) && Object.keys(s.files).length > 0,
  };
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
    links = links.filter((l) => isObj(l) && typeof l.id === 'string')
      .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
      .map((l) => ({ ...viewOf(l, net), share: { agents: shareView(shares, l.id, deps.agents).agents.map((a) => ({ level: a.level })) } }));
    json(res, 200, { ok: true, links });
    return true;
  }

  const id = parts[0];
  if (!ID_RE.test(id) || parts.length > 2) return notFound();
  let link = null;
  try { link = shares.getLink(id); } catch { link = null; }   // an unreadable store: nothing to show
  if (!link) return notFound();

  if (parts.length === 1) {
    if (method !== 'GET') return notFound();
    json(res, 200, { ok: true, link: viewOf(link, net), share: shareView(shares, id, deps.agents), counts: countsOf(shares, id, typeof deps.now === 'number' ? deps.now : Date.now()) });
    return true;
  }

  const action = parts[1];
  if (!['pause', 'resume', 'remove'].includes(action) || method !== 'POST') return notFound();
  try {
    if (action === 'pause') {
      if (link.state !== 'active') { json(res, 409, { error: 'Only a link that is in use can be paused.' }); return true; }
      const saved = shares.saveLink({ ...link, state: 'paused' });
      json(res, 200, { ok: true, link: viewOf(saved, net) });
    } else if (action === 'resume') {
      // a paused link, or one stopped for safety after the owner checked the other side (R8 flagged); a copied or restored one is confirmed with confirm-live
      if (link.state !== 'paused' && link.state !== 'flagged') { json(res, 409, { error: 'Only a paused link, or one stopped for safety, can be resumed.' }); return true; }
      const saved = shares.saveLink({ ...link, state: 'active' });
      json(res, 200, { ok: true, link: viewOf(saved, net) });
    } else {
      if (link.state === 'removed') { json(res, 409, { error: 'This link is already removed.' }); return true; }
      shares.removeLink(id);
      json(res, 200, { ok: true });
    }
  } catch (e) {
    json(res, 500, { error: 'The link could not be changed.' });
  }
  return true;
}

module.exports = { handle, countsOf, viewOf };
