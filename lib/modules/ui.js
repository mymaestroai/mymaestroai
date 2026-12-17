'use strict';
/**
 * A module's admin page and actions (manifest.ui):
 *   GET  /modules/<id>/ui/            the page (static files from the folder of ui.page, a few extensions only)
 *   GET  /modules/<id>/ui/<file>
 *   POST /api/modules/<id>/action/<name>   -> the module's JSON-RPC "hub/action" { name, args, user, secure }
 * Both are for a signed-in admin's own browser session only. The pieces here are plain functions (secure(), resolveFile(),
 * pageHeaders(), isAdminBrowser()) so they can be tested without a server; createUiRoutes() ties them to a modules instance.
 * Core never logs action args.
 */

const fs = require('fs');
const path = require('path');

const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const ACTION_RE = /^[a-z][a-z0-9_]{0,40}$/;
const MAX_ACTION_BODY = 64 * 1024;
const MAX_FILE = 8 * 1024 * 1024;
const ACTION_TIMEOUT_MS = 15000;

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const FORWARDING = ['forwarded', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'via'];

/** The headers of a served file: exactly these, the type from the extension (never sniffed). */
function pageHeaders(ext) {
  return {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
}

const normAddr = (a) => String(a || '').replace(/^::ffff:/i, '').toLowerCase();

/**
 * secure(req, { port, trustedProxies }) -> boolean. True only when the request
 *  1. arrived over TLS at the hub's own listener (req.socket.encrypted), or
 *  2. came from the hub's own computer: loopback peer, Host 127.0.0.1:<port> | localhost:<port> | [::1]:<port> (the hub's own port),
 *     Origin present and exactly http://<that host>, Sec-Fetch-Site absent or same-origin, and no forwarding header at all, or
 *  3. came from a peer listed in trustedProxies (setting modules.trustedProxies) that says x-forwarded-proto: https (exactly).
 */
function secure(req, { port, trustedProxies = [] } = {}) {
  const sock = (req && req.socket) || {};
  const h = (req && req.headers) || {};
  if (sock.encrypted) return true;
  const peer = String(sock.remoteAddress || '');
  if (LOOPBACK.has(peer)) {
    const host = h.host;
    const okHost = typeof host === 'string' && Number.isInteger(port) && [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host);
    if (okHost && h.origin === `http://${host}` && (h['sec-fetch-site'] === undefined || h['sec-fetch-site'] === 'same-origin') && !FORWARDING.some(k => h[k] !== undefined)) return true;
  }
  const list = Array.isArray(trustedProxies) ? trustedProxies.map(x => normAddr(String(x).trim())).filter(Boolean) : [];
  return !!peer && list.includes(normAddr(peer)) && h['x-forwarded-proto'] === 'https';
}

/** A signed-in admin's own browser session: not the hub service identity, not an API token, not a session owing its two-factor code, not a member. */
function isAdminBrowser(req, isAdmin = (u) => !!u && u.role === 'admin') {
  return !!req && req.hubIdentKind === 'user' && !req.hubPendingTotp && !req.hubToken && !req.hubService && !!req.hubUser && isAdmin(req.hubUser) === true;
}

const inside = (base, target) => { const r = path.relative(base, target); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

/**
 * resolveFile(moduleDir, page, rel) -> { file, ext } or { status: 404 }. rel is the URL path after /modules/<id>/ui/ (still percent-encoded);
 * empty means the page itself. Only files below the folder of `page`, only the allowed extensions, no hidden names, no links
 * (the real path must stay inside the real folder). A page kept in the module's root folder serves the page file alone.
 */
function resolveFile(moduleDir, page, rel) {
  const none = { status: 404 };
  try {
    let raw = String(rel || '');
    if (raw.length > 300) return none;
    try { raw = decodeURIComponent(raw); } catch { return none; }
    const pageRel = String(page || '');
    const pageDirRel = path.posix.dirname(pageRel);
    const segs = raw === '' ? [path.posix.basename(pageRel)] : raw.split('/');
    for (const s of segs) if (s === '' || s === '.' || s === '..' || s.startsWith('.') || /[\\\0]/.test(s)) return none;
    const ext = path.extname(segs[segs.length - 1]).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(TYPES, ext)) return none;
    const base = path.resolve(moduleDir, ...(pageDirRel === '.' ? [] : pageDirRel.split('/')));
    const file = path.resolve(base, ...segs);
    if (!inside(base, file)) return none;
    if (pageDirRel === '.' && path.relative(base, file) !== path.posix.basename(pageRel)) return none;
    const realBase = fs.realpathSync(base), real = fs.realpathSync(file);
    if (!inside(realBase, real)) return none;
    if (path.relative(realBase, real).split(path.sep).join('/') !== segs.join('/')) return none;   // a link anywhere on the way changes the real path
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > MAX_FILE) return none;
    return { file: real, ext };
  } catch { return none; }
}

function json(res, status, data) {
  if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

/** Reads a request body up to `max` bytes: { text } or { fail: 'big' | 'aborted' }. */
function readCapped(req, max) {
  return new Promise((resolve) => {
    const cl = req.headers && req.headers['content-length'];
    if (cl !== undefined && /^\d+$/.test(String(cl)) && Number(cl) > max) return resolve({ fail: 'big' });
    const chunks = []; let n = 0, done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    req.on('data', (c) => { if (done) return; n += c.length; if (n > max) { finish({ fail: 'big' }); return; } chunks.push(c); });
    req.on('end', () => finish({ text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => finish({ fail: 'aborted' }));
    req.on('close', () => finish({ fail: 'aborted' }));
  });
}

/**
 * createUiRoutes({ uiOf, request, getSetting, port, isAdmin })
 *   uiOf(id) -> null (no such module, broken, or no ui) | { dir, ui: { page, actions }, active } (active: installed and switched on)
 *   request(id, method, params, { timeoutMs }) -> the module's answer (lib/connectors request)
 *   getSetting(key) -> a hub setting (modules.trustedProxies); port() or number: the hub's own port
 */
function createUiRoutes({ uiOf, request, getSetting = () => undefined, port, isAdmin, log = () => {} }) {
  const portNow = () => (typeof port === 'function' ? port() : port);
  // The list setting modules.trustedProxies, as a flat key or as { modules: { trustedProxies } } in data/settings.json; default empty.
  const trusted = () => {
    try {
      const flat = getSetting('modules.trustedProxies');
      if (Array.isArray(flat)) return flat;
      const nested = getSetting('modules');
      return nested && typeof nested === 'object' && Array.isArray(nested.trustedProxies) ? nested.trustedProxies : [];
    } catch { return []; }
  };

  /** GET|HEAD /modules/<id>/ui/<rest>. Returns true when it answered (the path was one of these). */
  function matchPage(pathname) {
    const m = /^\/modules\/([a-z][a-z0-9-]{1,31})\/ui(?:\/(.*))?$/.exec(String(pathname || ''));
    return m ? { id: m[1], rest: m[2] === undefined ? null : m[2] } : null;
  }

  function sendPlain(res, status, text, headers = {}) {
    if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(text);
  }

  async function handlePage(req, res, hit) {
    if (!isAdminBrowser(req, isAdmin)) {
      if (req.hubUser && !req.hubService && !req.hubToken && !req.hubPendingTotp && req.method === 'GET') return sendPlain(res, 403, 'Only an admin can open this page.');
      return sendPlain(res, 403, 'Sign in with an admin account in your browser.');
    }
    const method = String(req.method || '').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return sendPlain(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
    // The hub's router drops trailing slashes from the path before matching, so a request for /modules/<id>/ui/ arrives here with
    // rest null: the raw request line tells it apart from /modules/<id>/ui, which is sent to the address with the slash (relative
    // links on the page need it). Without this check that redirect would point at itself.
    if (hit.rest === null) {
      const raw = String(req.url || '').split('?')[0];
      if (!raw.endsWith('/')) { res.writeHead(302, { Location: `/modules/${hit.id}/ui/`, 'Cache-Control': 'no-store' }); return res.end(); }
      hit = { ...hit, rest: '' };
    }
    let u = null;
    try { u = uiOf(hit.id); } catch { u = null; }
    if (!u || !u.active || !u.ui) return sendPlain(res, 404, 'Not found');
    const r = resolveFile(u.dir, u.ui.page, hit.rest);
    if (r.status) return sendPlain(res, r.status, 'Not found');
    let body;
    try { body = fs.readFileSync(r.file); } catch { return sendPlain(res, 404, 'Not found'); }
    res.writeHead(200, { ...pageHeaders(r.ext), 'Content-Length': String(body.length) });
    res.end(method === 'HEAD' ? undefined : body);
  }

  /** POST /api/modules/<id>/action/<name> */
  async function handleAction(req, res, { id, name }) {
    if (!isAdminBrowser(req, isAdmin)) return json(res, 403, { error: 'Sign in with an admin account in your browser to use a module page.' });
    if (String(req.method || '').toUpperCase() !== 'POST') return json(res, 405, { error: 'Use POST.' });
    if (!ID_RE.test(String(id)) || !ACTION_RE.test(String(name))) return json(res, 404, { error: 'No such action.' });
    let u = null;
    try { u = uiOf(id); } catch { u = null; }
    if (!u || !u.ui) return json(res, 404, { error: 'No such module page.' });
    if (!u.active) return json(res, 409, { error: 'That module is not installed and switched on.' });
    if (!Array.isArray(u.ui.actions) || !u.ui.actions.includes(name)) return json(res, 400, { error: `"${name}" is not an action of this module.` });
    const got = await readCapped(req, MAX_ACTION_BODY);
    if (got.fail === 'big') return json(res, 413, { error: 'That request is too large (64 KiB at most).' });
    if (got.fail) return json(res, 400, { error: 'The request was cut off.' });
    let body = {};
    if (got.text.trim()) { try { body = JSON.parse(got.text); } catch { return json(res, 400, { error: 'The request is not valid JSON.' }); } }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'The request must be a JSON object.' });
    const args = body.args === undefined ? {} : body.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return json(res, 400, { error: 'args must be a JSON object.' });
    const user = { id: String(req.hubUser.id), name: String(req.hubUser.name || req.hubUser.login || req.hubUser.id) };
    const sec = secure(req, { port: portNow(), trustedProxies: trusted() });
    try {
      const result = await request(id, 'hub/action', { name, args, user, secure: sec }, { timeoutMs: ACTION_TIMEOUT_MS });
      return json(res, 200, { ok: true, result: result === undefined ? null : result });
    } catch (e) {
      const msg = String((e && e.message) || e);
      log(`[modules] ${id} action ${name} failed`);   // never the args
      if (e && (e.code === 'ENOTAVAILABLE' || e.code === 'EBACKOFF')) return json(res, 409, { error: 'That module is not available right now.' });
      const m = /^MCP error (-?\d+): ([\s\S]*)$/.exec(msg);
      if (m) return json(res, 400, { error: m[2].slice(0, 500) || 'The module refused that action.' });   // the module answered with an error: its words
      return json(res, 502, { error: /timed out/i.test(msg) ? 'The module did not answer in time.' : 'The module could not be reached.' });
    }
  }

  return { matchPage, handlePage, handleAction };
}

module.exports = { createUiRoutes, secure, isAdminBrowser, resolveFile, pageHeaders, readCapped, CSP, TYPES, MAX_ACTION_BODY, ACTION_TIMEOUT_MS };
