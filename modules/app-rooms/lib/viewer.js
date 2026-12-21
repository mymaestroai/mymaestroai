'use strict';
// The owner's live view of a room, module side. The hub forwards a raw websocket upgrade request (admin browser sessions only, already checked) to
// a unix socket this module listens on (mode 0600). For each connection: read the request head, find the room, start
// `docker exec -i <container id> roomctl bridge <6080|6081>` through rooms.bridge() and pipe bytes both ways. Port 6080 is the view-only screen,
// 6081 the one that takes mouse and keys. Nothing from the browser is passed on except a short list of websocket headers.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const MAX_HEAD = 8 * 1024;
const HEAD_MS = 5000;
const MAX_PER_ROOM = 4;
const ROOM_ID_RE = /^[a-z][a-z0-9-]{1,30}$/;   // the same rule as lib/rooms.js
const PATH_RE = /^\/modules\/app-rooms\/ui\/ws\/([a-z][a-z0-9-]{1,30})(?:\?control=([01]))?$/;
// The only request headers that reach the room; Host is rewritten. No cookies, no user, no origin.
const KEEP = ['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol'];
const NOT_FOUND = 'HTTP/1.1 404 Not Found\r\n\r\n';
const BUSY = 'HTTP/1.1 503 Service Unavailable\r\n\r\n';

const oneLine = (s, n = 60) => String(s == null ? '' : s).replace(/[^A-Za-z0-9@._:-]+/g, '?').slice(0, n);

/** The socket path for this module: MODULE_UI_SOCKET, else <MODULE_RUNTIME_DIR>/../ui.sock, else ''. */
function socketPathFrom(env) {
  if (env && typeof env.MODULE_UI_SOCKET === 'string' && env.MODULE_UI_SOCKET) return env.MODULE_UI_SOCKET;
  if (env && typeof env.MODULE_RUNTIME_DIR === 'string' && env.MODULE_RUNTIME_DIR) return path.join(env.MODULE_RUNTIME_DIR, '..', 'ui.sock');
  return '';
}

/** Parses a request head (text up to the blank line). -> { room, control, user, headers } or null. */
function parseHead(text) {
  const lines = text.split('\r\n');
  const m = /^GET (\S+) HTTP\/1\.1$/.exec(lines[0]);
  if (!m) return null;
  const p = PATH_RE.exec(m[1]);
  if (!p) return null;
  const headers = {};
  for (const l of lines.slice(1)) {
    if (!l) continue;
    const i = l.indexOf(':');
    if (i <= 0) return null;
    const k = l.slice(0, i).trim().toLowerCase(), v = l.slice(i + 1).trim();
    if (/[\r\n\0]/.test(v)) return null;
    headers[k] = v;
  }
  if (!/(^|,\s*)upgrade(\s*,|$)/i.test(headers.connection || '') || String(headers.upgrade || '').toLowerCase() !== 'websocket') return null;
  return { room: p[1], control: p[2] === '1' ? 1 : 0, user: headers['x-mm-user'] || '', headers };
}

/** The head that goes to the room's websocket door. */
function forwardHead(parsed) {
  const out = ['GET / HTTP/1.1', 'Host: 127.0.0.1'];
  for (const k of KEEP) if (parsed.headers[k] !== undefined) out.push(`${k}: ${parsed.headers[k]}`);
  return out.join('\r\n') + '\r\n\r\n';
}

/** Makes the socket file: a stale file is removed only when it is a socket of ours. */
function claimSocketPath(sock) {
  let st = null;
  try { st = fs.lstatSync(sock); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (st) {
    if (!st.isSocket() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) throw new Error('the live view socket path is taken by something that is not our socket');
    fs.unlinkSync(sock);
  }
}

function createViewer({ getRooms, log = () => {}, headMs = HEAD_MS, maxPerRoom = MAX_PER_ROOM } = {}) {
  const counts = new Map();

  async function serve(conn) {
    conn.on('error', () => {});
    const deny = (text = NOT_FOUND) => { try { conn.end(text); } catch { /* gone */ } };
    let buf = Buffer.alloc(0);
    const head = await new Promise((resolve) => {
      const timer = setTimeout(() => done(null), headMs);
      const done = (v) => { clearTimeout(timer); conn.removeListener('data', onData); conn.removeListener('close', onClose); conn.pause(); resolve(v); };
      const onClose = () => done(null);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        const i = buf.indexOf('\r\n\r\n');
        if (i >= 0) return done({ text: buf.subarray(0, i).toString('latin1'), rest: buf.subarray(i + 4) });
        if (buf.length > MAX_HEAD) done(null);
      };
      conn.on('data', onData);
      conn.on('close', onClose);
    });
    if (!head || head.text.length > MAX_HEAD) return deny();
    const req = parseHead(head.text);
    if (!req) return deny();

    let child = null;
    let counted = false;
    try {
      const rooms = getRooms();
      const list = await rooms.list();
      const room = Array.isArray(list) ? list.find((r) => r && r.id === req.room) : null;
      if (!room || !room.running) return deny();
      if ((counts.get(req.room) || 0) >= maxPerRoom) return deny(BUSY);
      counts.set(req.room, (counts.get(req.room) || 0) + 1);
      counted = true;
      if (conn.destroyed) { counts.set(req.room, counts.get(req.room) - 1); return; }
      child = await rooms.bridge(req.room, req.control ? 6081 : 6080);
    } catch (e) {
      log('viewer failed:', e && e.message);
    }
    if (!child) {
      if (counted) counts.set(req.room, Math.max(0, (counts.get(req.room) || 1) - 1));
      return deny();
    }
    log(`viewer ${req.room} control=${req.control} user=${oneLine(req.user)}`);

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      counts.set(req.room, Math.max(0, (counts.get(req.room) || 1) - 1));
      try { conn.destroy(); } catch { /* gone */ }
      try { child.stdin.destroy(); } catch { /* gone */ }
      try { child.stdout.destroy(); } catch { /* gone */ }
      try { child.kill(); } catch { /* gone */ }
    };
    child.on('error', close);
    child.on('close', close);
    child.stdin.on('error', close);
    child.stdout.on('error', close);
    conn.on('close', close);
    conn.on('error', close);
    child.stdout.on('end', close);
    child.stdout.on('data', (d) => { if (!conn.write(d)) { child.stdout.pause(); conn.once('drain', () => child.stdout.resume()); } });
    conn.on('data', (d) => { if (!child.stdin.write(d)) { conn.pause(); child.stdin.once('drain', () => conn.resume()); } });
    child.stdin.write(forwardHead(req));
    if (head.rest.length) child.stdin.write(head.rest);
    conn.resume();
  }

  const server = net.createServer((conn) => { serve(conn).catch((e) => { log('viewer failed:', e && e.message); try { conn.destroy(); } catch { /* gone */ } }); });

  /** Listens on the unix socket, mode 0600. */
  function listen(sock) {
    return new Promise((resolve, reject) => {
      try { claimSocketPath(sock); } catch (e) { return reject(e); }
      const old = process.umask(0o177);
      server.once('error', reject);
      server.listen(sock, () => {
        process.umask(old);
        server.removeListener('error', reject);
        try { fs.chmodSync(sock, 0o600); } catch { /* the umask already did it */ }
        resolve();
      });
    });
  }
  return { server, listen, serve, viewers: (room) => counts.get(room) || 0, close: () => new Promise((r) => server.close(() => r())) };
}

module.exports = { createViewer, socketPathFrom, parseHead, forwardHead, claimSocketPath, KEEP, MAX_PER_ROOM };
