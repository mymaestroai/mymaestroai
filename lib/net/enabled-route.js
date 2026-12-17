'use strict';
// POST /api/net/enabled { on: true | false } — the links switch on the Links section of Settings.
// A signed-in admin's own browser session only (no token, no service identity, no half-signed-in 2FA). The change goes through
// lib/settings-apply (record OPT-1110, settings.net.enabled): it sets only that key, so the rest of settings.net is kept, and the
// change is journaled. Afterwards the connection core looks at the switch again at once, so links start or stop with no restart.
//
// handle(req, res, deps) -> Promise<boolean> (true: this route answered)
// deps: { pathname, readBody, jsonResponse, isAdminSession, stillAdmin, apply, record, applyNet, isOn }

const MAX_BODY = 4 * 1024;
const RECORD_ID = 'OPT-1110';

async function handle(req, res, deps = {}) {
  const { pathname, readBody, jsonResponse } = deps;
  if (pathname !== '/api/net/enabled') return false;
  if (String(req.method || '').toUpperCase() !== 'POST') { jsonResponse(res, 405, { error: 'method_not_allowed' }); return true; }
  const isAdminSession = deps.isAdminSession || ((q) => require('../access').isAdminSession(q));
  const refuse = () => jsonResponse(res, 403, { error: 'Only a signed-in admin can do this.' });
  if (!isAdminSession(req)) { refuse(); return true; }

  let body;
  try {
    const text = String((await readBody(req)) || '');
    if (Buffer.byteLength(text) > MAX_BODY) { jsonResponse(res, 413, { error: 'The request is too big.' }); return true; }
    body = JSON.parse(text || '{}');
  } catch { jsonResponse(res, 400, { error: 'The request is not valid JSON.' }); return true; }
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.on !== 'boolean') {
    jsonResponse(res, 400, { error: 'on must be true or false.' });
    return true;
  }
  // the body was awaited: the session may have changed meanwhile, so check again (and the account as it is now)
  if (!isAdminSession(req) || (typeof deps.stillAdmin === 'function' && !deps.stillAdmin(req))) { refuse(); return true; }

  const apply = deps.apply || ((a) => require('../settings-apply').apply(a));
  const record = deps.record || require('../settings-records').byId(RECORD_ID);
  if (!record) { jsonResponse(res, 500, { error: 'The links setting is not available.' }); return true; }
  const r = await apply({
    record, value: body.on, user: req.hubUser, isAdmin: true, ownSession: true,
    actor: { kind: 'person', user: req.hubUser && req.hubUser.id },
  });
  if (!r || !r.ok) { jsonResponse(res, 400, { error: (r && r.error) || 'could not change that' }); return true; }
  // starts or stops the listener, dialer and connections now (the core also looks again every 15 seconds)
  try { const p = deps.applyNet && deps.applyNet(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch { /* the core logs its own trouble */ }
  const isOn = deps.isOn || (() => require('./enabled').isOn());
  jsonResponse(res, 200, { ok: true, enabled: isOn() });
  return true;
}

module.exports = { handle, RECORD_ID };
