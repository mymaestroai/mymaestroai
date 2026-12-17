'use strict';
// The system health check's HTTP routes as a pure handler (server.js calls it; tests call it directly). Admin only.
//   GET  /api/system-health           -> view()
//   POST /api/system-health/run       -> 202 { started: true } | 409 { error: 'running' | 'disabled' }
//   PUT  /api/system-health/settings  -> 200 { settings } | 400 { error }
// Clear space (lib/disk-space): only a signed-in admin's own session, checked live (liveAdmin), never a service or a token:
//   GET  /api/system-health/disk-space                       -> the scan (categories, items with ids, notSafe, totals)
//   POST /api/system-health/disk-space/preview { ids }       -> { token, items:[{id,path,bytes}], totalBytes }
//   POST /api/system-health/disk-space/remove { token }      -> { removed, failed, freedBytes }
//   POST /api/system-health/disk-space/empty-removed/preview -> the same, for what the models' set-aside folder holds
//   POST /api/system-health/disk-space/empty-removed/remove { token }
// A token is random, works once, for 5 minutes, for the session that asked and the exact ids it showed. Remove takes the token only
// (an `ids` list sent with it must be exactly the previewed one); the paths are never taken from the caller.
// The health module is given by the caller as a function: health(); the disk-space module as diskSpace().
const crypto = require('crypto');

const TOKEN_MS = 5 * 60 * 1000;
const MAX_TOKENS = 200;
const DISK = '/api/system-health/disk-space';
const DISK_ROUTES = new Set([DISK, `${DISK}/preview`, `${DISK}/remove`, `${DISK}/empty-removed/preview`, `${DISK}/empty-removed/remove`]);
const tokens = new Map();   // token -> { sessionId, kind, key, ids, at }

const keyOf = (ids) => [...ids].sort().join('\n');
function sweep(nowMs) {
  for (const [t, v] of tokens) if (nowMs - v.at > TOKEN_MS) tokens.delete(t);
  while (tokens.size > MAX_TOKENS) tokens.delete(tokens.keys().next().value);
}

/** Resolves a token for { sessionId, kind, ids }: the record (and the token is used up), or { why }. A wrong session leaves it alone. */
function useToken(token, { sessionId, kind, ids }, nowMs) {
  const rec = typeof token === 'string' ? tokens.get(token) : null;
  if (!rec) return { why: 'unknown or used token' };
  if (nowMs - rec.at > TOKEN_MS) { tokens.delete(token); return { why: 'the confirmation expired' }; }
  if (rec.sessionId !== sessionId || rec.kind !== kind) return { why: 'the token is not for this request' };
  if (ids && keyOf(ids) !== rec.key) return { why: 'the token is for other items' };
  tokens.delete(token);
  return { rec };
}

async function diskRoute({ p, m, body, diskSpace, liveAdmin, sessionId, by, now, log }) {
  const forbidden = { status: 403, body: { error: 'admin_only' } };
  let live = false;
  try { live = typeof liveAdmin === 'function' && liveAdmin() === true; } catch { live = false; }
  if (!live || !sessionId || typeof diskSpace !== 'function') return forbidden;
  const nowMs = now();
  try {
    const ds = diskSpace();
    if (p === DISK) return { status: 200, body: ds.scan() };
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    if (!b) return { status: 400, body: { error: 'invalid JSON' } };
    const empty = p.startsWith(`${DISK}/empty-removed/`);
    const kind = empty ? 'empty' : 'ids';
    if (p.endsWith('/preview')) {
      const items = ds.scan().items;
      let chosen;
      if (empty) chosen = items.filter((i) => i.category === 'models-removed');
      else {
        if (!Array.isArray(b.ids) || !b.ids.length || b.ids.some((x) => typeof x !== 'string' || !x)) return { status: 400, body: { error: 'ids must be a list of item ids' } };
        const byId = new Map(items.map((i) => [i.id, i]));
        const want = [...new Set(b.ids)];
        const missing = want.filter((id) => !byId.has(id));
        if (missing.length) return { status: 400, body: { error: 'gone or no longer safe', ids: missing } };
        chosen = want.map((id) => byId.get(id));
      }
      const out = chosen.map((i) => ({ id: i.id, path: i.path, bytes: i.bytes }));
      sweep(nowMs);
      const token = crypto.randomBytes(24).toString('hex');
      tokens.set(token, { sessionId, kind, key: keyOf(out.map((i) => i.id)), ids: out.map((i) => i.id), at: nowMs });
      return { status: 200, body: { token, items: out, totalBytes: out.reduce((s, i) => s + (i.bytes || 0), 0) } };
    }
    // remove
    const r = useToken(b.token, { sessionId, kind, ids: Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === 'string') : null }, nowMs);
    if (!r.rec) return { status: 403, body: { error: 'confirmation_required', why: r.why } };
    // what was shown is what goes: the previewed ids, never everything the folder holds now
    return { status: 200, body: ds.remove(r.rec.ids, by) };
  } catch (e) {
    log(`[health] ${m} ${p} failed: ${e && e.message}`);
    return { status: 500, body: { error: 'clearing space could not be done' } };
  }
}

/**
 * handle({ method, pathname, admin, body, health, validateSettings, saveSettings, log, diskSpace, liveAdmin, sessionId, by, now })
 * -> { status, body } or null when the route is not ours. `body` is the parsed JSON (null = it did not parse).
 */
async function handle({ method, pathname, admin, body = {}, health, validateSettings, saveSettings, log = () => {}, diskSpace, liveAdmin, sessionId, by, now = Date.now } = {}) {
  const p = String(pathname || '').replace(/\/+$/, '');
  const m = String(method || 'GET').toUpperCase();
  if (DISK_ROUTES.has(p)) {
    if ((p === DISK) !== (m === 'GET') || (p !== DISK && m !== 'POST')) return null;
    if (admin !== true) return { status: 403, body: { error: 'admin_only' } };
    return diskRoute({ p, m, body, diskSpace, liveAdmin, sessionId, by, now, log });
  }
  if (p !== '/api/system-health' && p !== '/api/system-health/run' && p !== '/api/system-health/settings') return null;
  const known = (p === '/api/system-health' && m === 'GET') || (p === '/api/system-health/run' && m === 'POST') || (p === '/api/system-health/settings' && m === 'PUT');
  if (!known) return null;
  if (admin !== true) return { status: 403, body: { error: 'admin_only' } };
  try {
    const sc = health();
    if (p === '/api/system-health') return { status: 200, body: sc.view() };
    if (p === '/api/system-health/run') {
      if (sc.isRunning()) return { status: 409, body: { error: 'running' } };
      if (!sc.settings().enabled) return { status: 409, body: { error: 'disabled' } };
      // Runs in the background; a failure is logged, never lost silently.
      Promise.resolve().then(() => sc.run({ trigger: 'manual' })).catch((e) => log(`[health] manual run failed: ${e && e.message}`));
      return { status: 202, body: { started: true } };
    }
    // settings: a partial object on top of what is saved; unknown keys and bad values are refused by validateSettings
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { error: 'invalid JSON' } };
    const r = validateSettings({ ...sc.settings(), ...body });
    if (!r.ok) return { status: 400, body: { error: r.error } };
    saveSettings(r.value);
    return { status: 200, body: { settings: sc.settings() } };
  } catch (e) {
    log(`[health] ${m} ${p} failed: ${e && e.message}`);
    return { status: 500, body: { error: 'the health check could not answer' } };
  }
}

module.exports = { handle, TOKEN_MS };
