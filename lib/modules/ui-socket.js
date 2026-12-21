'use strict';
// A module's admin-page websocket (manifest ui.socket): WS /modules/<id>/ui/ws/<rest>[?query].
// Only a signed-in admin's browser session may open one (the same identity rules as lib/remote-desktop.js: no API token, no member,
// no hub service), from the hub's own origin, for a module that is installed and switched on. Core then connects to the module's
// unix socket <module data folder>/ui.sock and pipes the upgrade and both directions. The module never sees a cookie or an
// Authorization header: only a short whitelist of handshake headers and `X-MM-User: <user id>`.
//
// Every dependency is injected (see createUiSocket) so the route is tested without a hub.

const fs = require('fs');
const net = require('net');
const path = require('path');

const ROUTE_RE = /^\/modules\/([a-z][a-z0-9-]{1,31})\/ui\/ws(?:\/|$)/;
const REST_RE = /^[A-Za-z0-9._~/-]{1,200}$/;
const QUERY_MAX = 400;
const MAX_PER_MODULE = 4;
const RECHECK_MS = 30000;
const IDLE_MS = 30 * 60000;
const HEAD_WAIT_MS = 15000;
const MAX_HEAD = 16 * 1024;
const SOCK_NAME = 'ui.sock';

function clean(v) { return String(v === undefined ? '' : v).replace(/[\r\n]/g, ' ').slice(0, 512); }

function refuseSocket(socket, code, reason) {
  const msg = `HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;
  try { socket.end(msg, () => { try { socket.destroy(); } catch { /* gone */ } }); } catch { try { socket.destroy(); } catch { /* gone */ } }
}

/** The one place that says whether <dir>/ui.sock may be connected to: a socket (never a link), ours, no group/other write. -> { path } or { error }. */
function checkSocketPath(dataDir, uid) {
  const dirSt = (() => { try { return fs.lstatSync(dataDir); } catch { return null; } })();
  if (!dirSt || !dirSt.isDirectory() || dirSt.isSymbolicLink()) return { error: 'no data folder' };
  const p = path.join(dataDir, SOCK_NAME);
  let st;
  try { st = fs.lstatSync(p); } catch { return { error: 'no socket' }; }
  if (st.isSymbolicLink() || !st.isSocket()) return { error: 'not a socket' };
  if (uid !== null && st.uid !== uid) return { error: 'not ours' };
  if (st.mode & 0o022) return { error: 'writable by others' };
  return { path: p };
}

function createUiSocket(deps = {}) {
  const d = deps;
  const setTimer = d.setRepeat || ((fn, ms) => { const t = setInterval(fn, ms); if (t && t.unref) t.unref(); return t; });
  const stopTimer = d.clearRepeat || ((t) => clearInterval(t));
  const now = d.now || (() => Date.now());
  const log = d.log || (() => {});
  const recheckMs = Number(d.recheckMs) > 0 ? Number(d.recheckMs) : RECHECK_MS;
  const idleMs = Number(d.idleMs) > 0 ? Number(d.idleMs) : IDLE_MS;
  const uid = d.uid !== undefined ? d.uid : (typeof process.getuid === 'function' ? process.getuid() : null);
  const open = new Map();   // module id -> Set of live browser sockets
  const connect = d.connect || ((p) => net.connect({ path: p }));

  function routeOf(req) {
    let u;
    try { u = new URL(req.url || '/', 'http://x'); } catch { return null; }
    const m = ROUTE_RE.exec(u.pathname);
    if (!m) return null;
    return { id: m[1], pathname: u.pathname, search: u.search };
  }

  /** -> { user } or { code }. Same rules as remote-desktop person(): a signed-in admin's browser session, nothing else. */
  function person(req) {
    let id = null;
    try { id = d.identify(req) || {}; } catch { id = {}; }
    if (id.service || id.token) return { code: 403 };
    if (!id.user) return { code: 401 };
    if (id.pendingTotp) return { code: 401 };
    if (!d.isAdmin(id.user)) return { code: 403 };
    return { user: id.user };
  }

  function originOk(req) {
    const origin = String(req.headers.origin || '').toLowerCase();
    if (!origin) return false;
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite && fetchSite !== 'same-origin') return false;
    const host = String(req.headers.host || '').toLowerCase();
    return !!host && (origin === `https://${host}` || origin === `http://${host}`);
  }

  function upgrade(req, socket, head) {
    const r = routeOf(req);
    if (!r) return false;
    try { socket.on('error', () => {}); } catch { /* none */ }
    try { relay(req, socket, head, r); } catch { refuseSocket(socket, 502, 'Bad Gateway'); }
    return true;
  }

  function relay(req, socket, head, r) {
    if (!d.tailnetOk(req)) return refuseSocket(socket, 403, 'Forbidden');
    if (String(req.method || 'GET') !== 'GET') return refuseSocket(socket, 400, 'Bad Request');
    if (!originOk(req)) return refuseSocket(socket, 403, 'Forbidden');
    const p = person(req);
    if (p.error || !p.user) return refuseSocket(socket, p.code, p.code === 401 ? 'Unauthorized' : 'Forbidden');
    // The module: installed, switched on, and it asked for a ui socket.
    let u = null; let man = null;
    try { u = d.uiOf(r.id); man = d.manifestOf(r.id); } catch { u = null; }
    if (!u || !u.active || !man || !man.ui || man.ui.socket !== true) return refuseSocket(socket, 404, 'Not Found');
    const rest = r.pathname.slice(`/modules/${r.id}/ui/ws/`.length);
    if (!REST_RE.test(rest) || rest.split('/').some((s) => s === '..')) return refuseSocket(socket, 404, 'Not Found');
    if (r.search.length > QUERY_MAX || !/^[\x21-\x7e]*$/.test(r.search)) return refuseSocket(socket, 404, 'Not Found');
    const h = req.headers;
    if (!/(^|,)\s*websocket\s*(,|$)/i.test(String(h.upgrade || '')) || !/upgrade/i.test(String(h.connection || '')) || !h['sec-websocket-key'] || !h['sec-websocket-version']) return refuseSocket(socket, 400, 'Bad Request');
    const set = open.get(r.id) || new Set();
    if (set.size >= MAX_PER_MODULE) return refuseSocket(socket, 429, 'Too Many Requests');
    const where = checkSocketPath(d.dataDirOf(r.id), uid);
    if (where.error) { try { log(`[ui-socket] ${r.id}: ${where.error}`); } catch { /* none */ } return refuseSocket(socket, 502, 'Bad Gateway'); }

    const userId = String(p.user.id);
    const still = () => {
      if (socket.destroyed) return false;
      let a = null; let uu = null;
      try { a = d.uiOf(r.id); uu = d.manifestOf(r.id); } catch { return false; }
      if (!a || !a.active || !uu || !uu.ui || uu.ui.socket !== true) return false;
      const q = person(req);
      if (q.error || !q.user || String(q.user.id) !== userId) return false;
      try { return d.stillAdmin ? !!d.stillAdmin(userId) : true; } catch { return false; }   // unknown standing: closed
    };

    set.add(socket); open.set(r.id, set);
    const up = connect(where.path);
    let closed = false; let headSeen = false; let headTimer = null; let ticker = null; let last = now();
    const closeBoth = () => {
      if (closed) return; closed = true;
      if (ticker) { try { stopTimer(ticker); } catch { /* none */ } ticker = null; }
      if (headTimer) { clearTimeout(headTimer); headTimer = null; }
      const s = open.get(r.id);
      if (s) { s.delete(socket); if (!s.size) open.delete(r.id); }
      try { socket.destroy(); } catch { /* gone */ }
      try { up.destroy(); } catch { /* gone */ }
    };
    const bad = () => { if (closed) return; try { socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* gone */ } closeBoth(); };
    up.on('error', () => (headSeen ? closeBoth() : bad()));
    up.on('close', () => (headSeen ? closeBoth() : bad()));
    socket.on('error', closeBoth);
    socket.on('close', closeBoth);
    ticker = setTimer(() => {
      if (!still()) return closeBoth();
      if (now() - last > idleMs) closeBoth();
    }, recheckMs);
    headTimer = setTimeout(() => { if (!headSeen) bad(); }, HEAD_WAIT_MS);
    if (headTimer.unref) headTimer.unref();

    // Only what the contract lists: never the browser's Cookie, Origin, Authorization.
    const lines = [`GET ${r.pathname}${r.search} HTTP/1.1`, `Host: ${clean(h.host)}`,
      `Upgrade: ${clean(h.upgrade)}`, `Connection: ${clean(h.connection)}`, `Sec-WebSocket-Key: ${clean(h['sec-websocket-key'])}`, `Sec-WebSocket-Version: ${clean(h['sec-websocket-version'])}`];
    if (h['sec-websocket-protocol']) lines.push(`Sec-WebSocket-Protocol: ${clean(h['sec-websocket-protocol'])}`);
    if (h['sec-websocket-extensions']) lines.push(`Sec-WebSocket-Extensions: ${clean(h['sec-websocket-extensions'])}`);
    lines.push(`X-MM-User: ${clean(userId)}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);

    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > MAX_HEAD) { up.removeListener('data', onData); bad(); } return; }
      up.removeListener('data', onData);
      const headBuf = buf.subarray(0, end + 4);
      const restBuf = buf.subarray(end + 4);
      const status = Number((headBuf.toString('latin1').match(/^HTTP\/1\.[01] (\d{3})/) || [])[1]);
      if (status !== 101) return bad();
      headSeen = true;
      if (headTimer) { clearTimeout(headTimer); headTimer = null; }
      if (!still()) return closeBoth();
      // Not the module's whole head: only what the websocket handshake needs (never a Set-Cookie).
      const keep = { upgrade: 'Upgrade', connection: 'Connection', 'sec-websocket-accept': 'Sec-WebSocket-Accept', 'sec-websocket-extensions': 'Sec-WebSocket-Extensions', 'sec-websocket-protocol': 'Sec-WebSocket-Protocol' };
      const out = ['HTTP/1.1 101 Switching Protocols'];
      const seen = new Set();
      for (const line of headBuf.toString('latin1').split('\r\n').slice(1)) {
        const i = line.indexOf(':');
        if (i < 1) continue;
        const k = line.slice(0, i).trim().toLowerCase();
        if (keep[k] && !seen.has(k)) { seen.add(k); out.push(`${keep[k]}: ${clean(line.slice(i + 1).trim())}`); }
      }
      socket.write(`${out.join('\r\n')}\r\n\r\n`);
      last = now();
      if (restBuf.length) socket.write(restBuf);
      if (head && head.length) up.write(head);
      socket.on('data', () => { last = now(); });
      up.on('data', () => { last = now(); });
      socket.pipe(up);
      up.pipe(socket);
    };
    up.on('data', onData);
  }

  function count(id) { const s = open.get(id); return s ? s.size : 0; }
  function closeAll(id) { for (const s of Array.from(open.get(id) || [])) { try { s.destroy(); } catch { /* gone */ } } }
  return { upgrade, count, closeAll, routeOf };
}

module.exports = { createUiSocket, checkSocketPath, SOCK_NAME, MAX_PER_MODULE, ROUTE_RE };
