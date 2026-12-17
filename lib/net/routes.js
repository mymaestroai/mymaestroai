'use strict';
// The /api/net/ routes (MyMaestroNet pairing and the live confirmation). Only a signed-in admin's own browser session.
//
//   POST /api/net/pair/open      { minutes, addresses, kind, name }  -> the window: { windowId, code, invites, expiresAt }
//   GET  /api/net/status                                              -> binding, links (id, name, kind, role, state), live connections, listen ports, pairing
//   GET  /api/net/pair                                                -> the pairing status
//   POST /api/net/pair/redeem    { invite, name }                     -> starts the exchange with an invite
//   POST /api/net/pair/confirm   { password, code, exchangeId, fingerprint } -> this owner's yes for the exchange and fingerprint on screen (account step-up first; 409 'stale' if it is not the current one)
//   POST /api/net/pair/cancel                                          -> ends the window or the exchange
//   POST /api/net/confirm-live   { password, code }                   -> "this copy is the live one" (account step-up first)
//
// While the switch is off every path under /api/net/ answers 404 {error:'not_found'}, before anything else is looked at.

const MAX_BODY = 16 * 1024;

const STATUS = {
  busy: 409, paused: 429, off: 409, 'needs-confirm': 409, not_ready: 409, stale: 409,
  bad_kind: 400, bad_name: 400, bad_invite: 400, loopback_invite: 400, bad_addresses: 400, no_address: 400, connect_failed: 502,
};

function handle(req, res, { pathname, isAdminSession, accountStepUp, readBody, jsonResponse, net, isOn, stillAdmin } = {}) {
  const path = String(pathname || '');
  if (path !== '/api/net' && !path.startsWith('/api/net/')) return false;
  return run(req, res, path, { isAdminSession, accountStepUp, readBody, jsonResponse, net, isOn, stillAdmin }).then(() => true);
}

async function run(req, res, path, { isAdminSession, accountStepUp, readBody, jsonResponse, net, isOn, stillAdmin }) {
  const on = typeof isOn === 'function' ? isOn : () => require('./enabled').isOn();
  const notFound = () => jsonResponse(res, 404, { error: 'not_found' });
  if (!on()) return notFound();
  if (!isAdminSession(req)) return jsonResponse(res, 403, { error: 'Only a signed-in admin can do this.' });

  const method = String(req.method || 'GET').toUpperCase();
  const routes = {
    '/api/net/status': ['GET'],
    '/api/net/pair': ['GET'],
    '/api/net/pair/open': ['POST'],
    '/api/net/pair/redeem': ['POST'],
    '/api/net/pair/confirm': ['POST'],
    '/api/net/pair/cancel': ['POST'],
    '/api/net/confirm-live': ['POST'],
    '/api/net/self-name': ['GET', 'PUT'],
  };
  const allowed = routes[path];
  if (!allowed) return notFound();
  if (!allowed.includes(method)) return jsonResponse(res, 405, { error: 'method_not_allowed' });

  let body = {};
  if (method === 'POST' || method === 'PUT') {
    const declared = Number(req.headers && req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY) return jsonResponse(res, 413, { error: 'The request is too big.' });
    let text;
    try { text = await readBody(req); } catch { return jsonResponse(res, 400, { error: 'The request could not be read.' }); }
    text = String(text || '');
    if (Buffer.byteLength(text) > MAX_BODY) return jsonResponse(res, 413, { error: 'The request is too big.' });
    if (text.trim()) {
      try { body = JSON.parse(text); } catch { return jsonResponse(res, 400, { error: 'The request is not valid JSON.' }); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonResponse(res, 400, { error: 'The request must be a JSON object.' });
    }
  }

  // The session may have ended or the account lost its admin standing while the body arrived: ask again, before any action.
  if ((method === 'POST' || method === 'PUT') && typeof stillAdmin === 'function') {
    let still = false;
    try { still = !!stillAdmin(req); } catch { still = false; }
    if (!still) return jsonResponse(res, 403, { error: 'Sign in again.' });
  }

  const stepUp = () => {
    const ip = req.socket && req.socket.remoteAddress;
    const no = accountStepUp(req.hubUser, { password: body.password, code: body.code }, ip);
    if (no) { jsonResponse(res, 403, { error: String(no), stepUp: true }); return false; }
    return true;
  };

  try {
    if (path === '/api/net/status') return jsonResponse(res, 200, { ok: true, ...net.status() });
    if (path === '/api/net/pair') return jsonResponse(res, 200, { ok: true, ...net.pairing.status() });
    if (path === '/api/net/pair/open') {
      const w = await net.pairing.open({ minutes: body.minutes, addresses: body.addresses === undefined ? [] : body.addresses, kind: body.kind, name: body.name });
      return jsonResponse(res, 200, { ok: true, ...w });
    }
    if (path === '/api/net/pair/redeem') {
      const s = await net.pairing.redeem({ invite: body.invite, name: body.name });
      return jsonResponse(res, 200, { ok: true, ...s });
    }
    if (path === '/api/net/pair/confirm') {
      if (!stepUp()) return undefined;
      const s = await net.pairing.confirm({ exchangeId: body.exchangeId, fingerprint: body.fingerprint, confirmedBy: req.hubUser && req.hubUser.id });
      return jsonResponse(res, 200, { ok: true, ...s });
    }
    if (path === '/api/net/pair/cancel') {
      const s = await net.pairing.cancel();
      return jsonResponse(res, 200, { ok: true, ...s });
    }
    if (path === '/api/net/self-name') {
      const sn = require('./self-name');
      if (method === 'PUT') {
        if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'name')) return jsonResponse(res, 400, { error: 'invalid_name' });
        try { sn.setName(body.name); } catch (e) {
          if (e && e.code === 'invalid_name') return jsonResponse(res, 400, { error: 'invalid_name' });
          throw e;
        }
      }
      const name = sn.currentName();
      const def = sn.defaultName({ users: sn.realUsers() });
      return jsonResponse(res, 200, method === 'PUT' ? { ok: true, name, isDefault: name === def && !sn.rawSetting() } : { ok: true, name, isDefault: !sn.rawSetting(), defaultName: def });
    }
    if (path === '/api/net/confirm-live') {
      if (!stepUp()) return undefined;
      const r = await net.confirmLive();
      return jsonResponse(res, 200, { ok: true, ...r });
    }
  } catch (e) {
    const code = e && e.code;
    const known = typeof code === 'string' && Object.prototype.hasOwnProperty.call(STATUS, code);
    const safe = known || code === 'NO_HUB_KEY';
    if (!safe) require('./route-log').logInternal(path, e);
    return jsonResponse(res, known ? STATUS[code] : (code === 'NO_HUB_KEY' ? 409 : 500), { error: safe ? e.message : 'That did not work.', ...(code ? { code: String(code) } : {}) });
  }
  return notFound();
}

module.exports = { handle, MAX_BODY };
