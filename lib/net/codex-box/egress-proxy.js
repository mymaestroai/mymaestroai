#!/usr/bin/env node
'use strict';
// Egress allow-list proxy for the Codex box (no dependencies). HTTP CONNECT only, port 443 only, host on the allow-list only;
// everything else (other hosts, other ports, IP literals, plain HTTP requests) gets 403 and is closed. Approach mirrors Kiln's
// share/common/leads/kiln/mmnet-peer/real/allow-proxy.js (CONNECT-only, 403 for the rest, IP literals refused), but takes
// wildcard suffixes (*.openai.com) and an injectable upstream connector so it can be tested without a network.
//
//   node egress-proxy.js            -> listens on $PROXY_PORT (3128) at $PROXY_HOST (0.0.0.0)
//   createProxy({ allow, connect, log }) -> http.Server (call .listen)

const http = require('http');
const net = require('net');

const DEFAULT_ALLOW = Object.freeze(['api.openai.com', 'chatgpt.com', 'auth.openai.com', '*.openai.com', '*.chatgpt.com']);
const FORBIDDEN = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\n\r\n';
const CONNECT_TIMEOUT_MS = 15000;

/** "host:port" or "[v6]:port" -> { host (lowercase, no trailing dot), port } or null. */
function parseTarget(target) {
  if (typeof target !== 'string' || !target || target.length > 300) return null;
  let host, portPart;
  if (target.startsWith('[')) {
    const end = target.indexOf(']');
    if (end < 0 || target[end + 1] !== ':') return null;
    host = target.slice(1, end); portPart = target.slice(end + 2);
  } else {
    const i = target.lastIndexOf(':');
    if (i < 0) return null;
    host = target.slice(0, i); portPart = target.slice(i + 1);
  }
  host = host.toLowerCase().replace(/\.$/, '');
  if (!host || !/^\d{1,5}$/.test(portPart)) return null;
  return { host, port: Number(portPart) };
}

/** Does this host match the allow-list? Exact entries, or "*.suffix" (any depth of subdomain, never the bare suffix). */
function hostAllowed(host, allow = DEFAULT_ALLOW) {
  if (typeof host !== 'string' || !/^[a-z0-9.-]+$/.test(host) || host.startsWith('.') || host.includes('..')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;   // IP literal
  for (const a of allow) {
    const p = String(a).toLowerCase();
    if (p.startsWith('*.')) { if (host.length > p.length - 1 && host.endsWith(p.slice(1))) return true; }
    else if (host === p) return true;
  }
  return false;
}

/** The decision for one CONNECT line target: { ok, host, port, why }. */
function decide(target, allow = DEFAULT_ALLOW) {
  const t = parseTarget(target);
  if (!t) return { ok: false, why: 'malformed' };
  if (t.port !== 443) return { ok: false, ...t, why: 'port' };
  if (!hostAllowed(t.host, allow)) return { ok: false, ...t, why: 'host' };
  return { ok: true, ...t };
}

function createProxy({ allow = DEFAULT_ALLOW, connect = (host, port) => net.connect(port, host), log = () => {} } = {}) {
  const server = http.createServer((req, res) => {   // not CONNECT: plain HTTP is never forwarded
    log('DENY', String(req.headers.host || 'http'), 0);
    res.writeHead(403, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('Forbidden\n');
  });
  server.maxConnections = 64;
  const open = new Set();
  server.on('connect', (req, client, head) => {
    const d = decide(req.url, allow);
    if (!d.ok) { log('DENY', d.host || 'malformed', d.port || 0); try { client.write(FORBIDDEN); } catch {} client.destroy(); return; }
    log('ALLOW', d.host, d.port);
    let up;
    try { up = connect(d.host, d.port); } catch { try { client.write(FORBIDDEN); } catch {} client.destroy(); return; }
    open.add(client); open.add(up);
    const end = () => { open.delete(client); open.delete(up); try { client.destroy(); } catch {} try { up.destroy(); } catch {} };
    if (up.setTimeout) { up.setTimeout(CONNECT_TIMEOUT_MS); up.once('timeout', end); }
    up.once('connect', () => {
      if (up.setTimeout) up.setTimeout(0);
      client.write(ESTABLISHED);
      if (head && head.length) up.write(head);
      up.pipe(client); client.pipe(up);
    });
    up.on('error', end); client.on('error', end); client.on('close', end); up.on('close', end);
  });
  server.on('clientError', (err, socket) => { try { socket.write(FORBIDDEN); } catch {} socket.destroy(); });
  server.closeAll = () => { for (const s of open) { try { s.destroy(); } catch {} } open.clear(); };
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PROXY_PORT || 3128);
  const host = process.env.PROXY_HOST || '0.0.0.0';
  const allow = process.env.PROXY_ALLOW ? process.env.PROXY_ALLOW.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_ALLOW;
  const srv = createProxy({ allow, log: (d, h, p) => console.error(`${d} ${h}:${p}`) });   // hosts only: no headers, no bodies
  srv.on('error', (e) => { console.error('proxy: ' + e.message); process.exit(2); });
  srv.listen(port, host, () => console.error(`egress proxy on ${host}:${port}; allowed: ${allow.join(', ')}`));
  const stop = () => { srv.close(); srv.closeAll(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

module.exports = { createProxy, decide, hostAllowed, parseTarget, DEFAULT_ALLOW };
