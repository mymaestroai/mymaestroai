#!/usr/bin/env node
'use strict';
// Egress proxy for the sealed browser box (no dependencies): the headless browser may reach the PUBLIC internet only.
// Policy: any public destination is allowed; loopback, private, link-local, CGNAT/Tailscale, multicast, reserved and
// documentation ranges (IPv4 and IPv6) are refused, as are local-looking names. The proxy resolves the name itself,
// drops every non-public address and connects to the FIRST remaining one, so the address that was checked is the
// address that is connected to (no DNS rebinding window). Ports: 80 and 443 only unless ALLOW_PORTS widens it;
// BLOCK_PORTS always wins.
//
// Protocols: CONNECT host:port (HTTPS), and plain HTTP proxy requests with an absolute URI (GET http://host/path).
// Anything else gets 400 / 403. Logs one line per decision: host, port, allowed or why refused (never headers or bodies).
//
//   node egress-proxy.js   -> listens on $PROXY_PORT (3128) at $PROXY_HOST (0.0.0.0); $ALLOW_PORTS ('80,443'), $BLOCK_PORTS (''),
//                            $ALLOW_HOSTS ('' or a comma list of 'host' / 'host:port': when non-empty, only those exact
//                            host+port pairs pass; every other check above still applies)
//   createFilteringProxy({ lookup, connect, log, allowPorts, blockPorts, allowHosts }) -> http.Server (call .listen)

const http = require('http');
const net = require('net');
const dns = require('dns');

const CONNECT_TIMEOUT_MS = 30000;
const IDLE_TIMEOUT_MS = 120000;
const MAX_TUNNELS = 64;
const DEFAULT_ALLOW_PORTS = Object.freeze([80, 443]);
const ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\n\r\n';

function statusLine(code, text) { return `HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`; }

// ---------- address classification ----------

function parseV4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.some((n) => n > 255) ? null : o;
}

/** IPv6 text -> 8 groups (numbers), or null. Handles '::' and a trailing dotted IPv4. */
function parseV6(s) {
  s = s.toLowerCase();
  const pct = s.indexOf('%'); if (pct >= 0) s = s.slice(0, pct);   // zone id
  if (!net.isIPv6(s)) return null;
  let tail = [];
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = parseV4(s.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    s = s.slice(0, lastColon + 1) + '0:0';
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill('0'), ...rest];
  } else groups = head;
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (nums.some(Number.isNaN)) return null;
  if (tail.length) { nums[6] = tail[0]; nums[7] = tail[1]; }
  return nums;
}

function classifyV4(o, via) {
  const [a, b, c] = o;
  const r = (why) => (via ? `${why} (${via} ${o.join('.')})` : why);
  if (a === 0) return r('this-network 0.0.0.0/8');
  if (a === 10) return r('private 10.0.0.0/8');
  if (a === 100 && b >= 64 && b <= 127) return r('CGNAT/Tailscale 100.64.0.0/10');
  if (a === 127) return r('loopback 127.0.0.0/8');
  if (a === 169 && b === 254) return r('link-local 169.254.0.0/16');
  if (a === 172 && b >= 16 && b <= 31) return r('private 172.16.0.0/12');
  if (a === 192 && b === 0 && c === 0) return r('reserved 192.0.0.0/24');
  if (a === 192 && b === 0 && c === 2) return r('documentation 192.0.2.0/24');
  if (a === 192 && b === 88 && c === 99) return r('reserved 192.88.99.0/24');
  if (a === 192 && b === 168) return r('private 192.168.0.0/16');
  if (a === 198 && (b === 18 || b === 19)) return r('benchmarking 198.18.0.0/15');
  if (a === 198 && b === 51 && c === 100) return r('documentation 198.51.100.0/24');
  if (a === 203 && b === 0 && c === 113) return r('documentation 203.0.113.0/24');
  if (a >= 224 && a <= 239) return r('multicast 224.0.0.0/4');
  if (a >= 240) return r('reserved 240.0.0.0/4');   // includes 255.255.255.255
  return 'public';
}

/** 'public' for a globally routable address, otherwise the reason it is refused. */
function classifyIp(ip) {
  if (typeof ip !== 'string') return 'not an IP address';
  const v4 = parseV4(ip);
  if (v4) return classifyV4(v4);
  if (net.isIPv4(ip)) return 'not an IP address';
  const g = parseV6(ip);
  if (!g) return 'not an IP address';
  const embedded = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255];
  const first5Zero = g.slice(0, 5).every((x) => x === 0);
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 0) return 'unspecified ::/128';
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'loopback ::1';
  if (first5Zero && g[5] === 0xffff) {
    const r = classifyV4(embedded(g[6], g[7]), 'IPv4-mapped');
    return r === 'public' ? 'public' : r;
  }
  if (first5Zero && g[5] === 0) return 'IPv4-compatible ::/96 (deprecated)';
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    if (g.slice(2, 6).every((x) => x === 0)) {
      const r = classifyV4(embedded(g[6], g[7]), 'NAT64');
      return r === 'public' ? 'public' : r;
    }
    return 'NAT64 other 64:ff9b::/32';
  }
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return 'discard-only 100::/64';
  if (g[0] === 0x2001 && g[1] === 0x0db8) return 'documentation 2001:db8::/32';
  if (g[0] === 0x2002) {
    const r = classifyV4(embedded(g[1], g[2]), '6to4');
    return r === 'public' ? 'public' : r;
  }
  if ((g[0] & 0xfe00) === 0xfc00) return 'unique-local fc00::/7 (includes Tailscale)';
  if ((g[0] & 0xffc0) === 0xfe80) return 'link-local fe80::/10';
  if ((g[0] & 0xff00) === 0xff00) return 'multicast ff00::/8';
  if ((g[0] & 0xe000) !== 0x2000) return 'not global unicast (outside 2000::/3)';
  return 'public';
}

// ---------- this computer and its connected networks ----------
// A global address that belongs to this computer, or lies in a network directly attached to it, must not be reachable
// through the proxy either. Prefixes are held as BigInt (32 bits for IPv4, 128 for IPv6).

const HOST_REASON = 'this computer or its local network';
const REFRESH_MS = 3 * 60 * 1000;

function v4ToBig(o) { return (BigInt(o[0]) << 24n) | (BigInt(o[1]) << 16n) | (BigInt(o[2]) << 8n) | BigInt(o[3]); }
function v6ToBig(g) { let n = 0n; for (const x of g) n = (n << 16n) | BigInt(x); return n; }

/** Text address -> { fam: 4|6, n: BigInt, bits } or null. */
function ipToBig(ip) {
  if (typeof ip !== 'string') return null;
  const v4 = parseV4(ip);
  if (v4) return { fam: 4, n: v4ToBig(v4), bits: 32 };
  const g = parseV6(ip);
  return g ? { fam: 6, n: v6ToBig(g), bits: 128 } : null;
}

function maskLen(mask, fam) {   // netmask text -> prefix length, or null
  const m = ipToBig(mask);
  if (!m || m.fam !== fam) return null;
  let len = 0;
  for (let i = m.bits - 1; i >= 0 && ((m.n >> BigInt(i)) & 1n); i--) len++;
  return len;
}

/** Hosts' own addresses and connected prefixes. opts: getInterfaces (os.networkInterfaces shape), readRoute () -> /proc/net/route text, extra (array of 'addr' or 'addr/len'). */
function createHostGuard(opts = {}) {
  const getInterfaces = opts.getInterfaces || (() => require('os').networkInterfaces());
  const readRoute = opts.readRoute || (() => { try { return require('fs').readFileSync('/proc/net/route', 'utf8'); } catch { return ''; } });
  const extra = Array.isArray(opts.extra) ? opts.extra : [];
  let nets = [];
  let stamp = 0;

  function add(list, text, len) {
    const a = ipToBig(text);
    if (!a) return;
    list.push({ fam: a.fam, n: a.n, bits: a.bits, len: a.bits });                     // the address itself
    if (len != null && len > 0 && len < a.bits && len >= (a.fam === 4 ? 8 : 16)) list.push({ fam: a.fam, n: a.n, bits: a.bits, len });   // its network (a /0../7 is treated as misconfiguration)
  }

  function refresh() {
    const list = [];
    let ifs = {};
    try { ifs = getInterfaces() || {}; } catch { ifs = {}; }
    for (const entries of Object.values(ifs)) {
      for (const e of Array.isArray(entries) ? entries : []) {
        if (!e || typeof e.address !== 'string') continue;
        const addr = e.address.split('%')[0];
        const fam = net.isIPv6(addr) ? 6 : 4;
        let len = null;
        if (typeof e.cidr === 'string' && e.cidr.includes('/')) { const n = Number(e.cidr.split('/')[1]); if (Number.isInteger(n) && n >= 0 && n <= (fam === 4 ? 32 : 128)) len = n; }
        if (len == null && typeof e.netmask === 'string') len = maskLen(e.netmask, fam);
        add(list, addr, len);
      }
    }
    try {   // default gateway (the Docker bridge gateway when running inside a container)
      for (const line of String(readRoute()).split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f.length < 4 || !/^[0-9a-f]{8}$/i.test(f[2]) || !(parseInt(f[3], 16) & 2)) continue;
        const gw = parseInt(f[2], 16);
        if (gw) add(list, [gw & 255, (gw >>> 8) & 255, (gw >>> 16) & 255, (gw >>> 24) & 255].join('.'), null);   // /proc shows it little-endian
      }
    } catch {}
    for (const x of extra) {
      if (typeof x !== 'string') continue;
      const [a, l] = x.split('/');
      add(list, a, l !== undefined && /^\d+$/.test(l) ? Number(l) : null);
    }
    nets = list; stamp = Date.now();
  }

  function hit(a) {
    for (const p of nets) {
      if (p.fam !== a.fam) continue;
      const shift = BigInt(p.bits - p.len);
      if ((a.n >> shift) === (p.n >> shift)) return true;
    }
    return false;
  }

  /** A reason when ip is this computer or inside a connected network (also through IPv4-mapped / NAT64 / 6to4 forms), else null. */
  function contains(ip) {
    if (Date.now() - stamp > REFRESH_MS * 2) refresh();   // safety net when the timer is not running
    const a = ipToBig(typeof ip === 'string' ? ip.split('%')[0] : ip);
    if (!a) return null;
    if (hit(a)) return HOST_REASON;
    if (a.fam === 6) {
      const g = parseV6(ip.split('%')[0]);
      const v4 = (hi, lo) => ({ fam: 4, n: (BigInt(hi) << 16n) | BigInt(lo), bits: 32 });
      let e = null;
      if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) e = v4(g[6], g[7]);
      else if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) e = v4(g[6], g[7]);
      else if (g[0] === 0x2002) e = v4(g[1], g[2]);
      if (e && hit(e)) return `${HOST_REASON} (embedded IPv4)`;
    }
    return null;
  }

  refresh();
  return { refresh, contains, size: () => nets.length };
}

let defaultGuard = null;
function getDefaultGuard() { return defaultGuard || (defaultGuard = createHostGuard()); }

/** 'public' only when the address is globally routable AND not this computer / a connected network. */
function judgeIp(ip, guard) {
  const c = classifyIp(ip);
  if (c !== 'public') return c;
  return guard.contains(ip) || 'public';
}

// ---------- host names ----------

/** A reason string when the NAME must be refused before any lookup, else null. IP literals are not judged here. */
function isBlockedHost(name) {
  if (typeof name !== 'string' || !name) return 'empty host';
  let h = name.toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (!h) return 'empty host';
  if (net.isIP(h) || h.includes(':')) return null;
  if (h === 'localhost' || h.endsWith('.localhost')) return 'localhost name';
  for (const suffix of ['.local', '.internal', '.lan', '.home.arpa', '.ts.net']) {
    if (h.endsWith(suffix)) return `local name (*${suffix})`;
  }
  if (!h.includes('.')) return 'name without a dot';
  if (/^[\d.]+$/.test(h) || /(^|\.)0x[0-9a-f]*(\.|$)/.test(h) || /\.\d+$/.test(h)) return 'numeric host form';   // 0x7f.1, 127.1, 1.2.3.4.5 ...
  if (!/^[a-z0-9_.-]+$/.test(h) || h.includes('..') || h.startsWith('.')) return 'malformed host';
  return null;
}

function parsePorts(v, fallback) {
  if (Array.isArray(v)) return v.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
  return fallback;
}

// ---------- allow list (optional) ----------

const ALLOW_REASON = "not on this room's allow list";
const ALLOW_ENTRY_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** 'Host' / 'Host:8443' / 'Host.' -> 'host:port' (lowercase, port defaults to 443) or null when invalid (IP literals, bad names, bad ports). */
function normalizeAllowEntry(raw) {
  if (typeof raw !== 'string') return null;
  const item = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!item) return null;
  let host = item, port = 443;
  if (item.includes(':')) {
    const i = item.lastIndexOf(':');
    host = item.slice(0, i);
    const portText = item.slice(i + 1);
    if (!/^\d{1,5}$/.test(portText)) return null;
    port = Number(portText);
    if (port < 1 || port > 65535) return null;
  }
  if (host.includes(':') || net.isIP(host)) return null;   // IP literals (v4/v6, bracketed or not) are never allowed on the list
  if (!ALLOW_ENTRY_RE.test(host)) return null;
  return `${host}:${port}`;
}

/** 'a.example.com, b.example.org:8443,93.184.216.1' -> the valid 'host:port' items only. */
function parseAllowHosts(str) {
  const out = [];
  for (const raw of String(str || '').split(',')) {
    const e = normalizeAllowEntry(raw);
    if (e) out.push(e);
  }
  return out;
}

const defaultLookup = (host, opts) => dns.promises.lookup(host, opts);

/**
 * Decide the destination: the pinned IP to connect to, or { refused: reason }.
 * opts.lookup(host, {all:true}) -> Promise<[{address,family}]>; opts.allowPorts / opts.blockPorts are optional port lists.
 * opts.allowHosts: optional array of 'host' / 'host:port'; when non-empty, only exactly listed host+port pass.
 */
async function pickTarget(host, port, opts = {}) {
  const lookup = opts.lookup || defaultLookup;
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { refused: 'bad port' };
  const blockPorts = parsePorts(opts.blockPorts, []);
  const allowPorts = parsePorts(opts.allowPorts, DEFAULT_ALLOW_PORTS);
  if (blockPorts.includes(port)) return { refused: `port ${port} blocked` };
  if (!allowPorts.includes(port)) return { refused: `port ${port} not allowed` };
  if (typeof host !== 'string' || !host) return { refused: 'empty host' };
  let h = host.toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const bad = isBlockedHost(h);
  if (bad) return { refused: bad };
  const allowHosts = Array.isArray(opts.allowHosts) ? opts.allowHosts.map(normalizeAllowEntry).filter(Boolean) : [];
  if (allowHosts.length && !allowHosts.includes(`${h}:${port}`)) return { refused: ALLOW_REASON };
  const guard = opts.hostGuard || (opts.getInterfaces || opts.readRoute || opts.extraHostNetworks
    ? createHostGuard({ getInterfaces: opts.getInterfaces, readRoute: opts.readRoute, extra: opts.extraHostNetworks })
    : getDefaultGuard());
  if (net.isIP(h)) {
    const c = judgeIp(h, guard);
    return c === 'public' ? { ip: h, port } : { refused: c };
  }
  let addrs;
  try { addrs = await lookup(h, { all: true }); } catch (e) { return { refused: 'lookup failed', failed: true }; }
  if (!Array.isArray(addrs)) addrs = addrs ? [addrs] : [];
  const list = addrs.map((a) => (typeof a === 'string' ? a : a && a.address)).filter(Boolean);
  if (!list.length) return { refused: 'lookup failed', failed: true };
  let firstWhy = null;
  for (const ip of list) {
    const c = judgeIp(ip, guard);
    if (c === 'public') return { ip, port };
    if (!firstWhy) firstWhy = c;
  }
  return { refused: `no public address (${firstWhy})` };
}

/** "host:port" or "[v6]:port" (CONNECT target) -> { host, port } or null. */
function parseConnectTarget(target) {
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
  if (!host || !/^\d{1,5}$/.test(portPart)) return null;
  return { host, port: Number(portPart) };
}

const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade'];
function cleanHeaders(headers) {
  const drop = new Set(HOP);
  for (const tok of String(headers.connection || '').split(',')) { const t = tok.trim().toLowerCase(); if (t) drop.add(t); }
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (drop.has(lk) || lk.startsWith('proxy-')) continue;
    out[k] = v;
  }
  return out;
}

function createFilteringProxy({ lookup = defaultLookup, connect = (ip, port) => net.connect({ host: ip, port }), log = () => {}, allowPorts = DEFAULT_ALLOW_PORTS, blockPorts = [], allowHosts = [], getInterfaces, readRoute, extraHostNetworks, refreshMs = REFRESH_MS } = {}) {
  const hostGuard = createHostGuard({ getInterfaces, readRoute, extra: extraHostNetworks });
  const portOpts = { lookup, hostGuard, allowPorts: parsePorts(allowPorts, DEFAULT_ALLOW_PORTS), blockPorts: parsePorts(blockPorts, []), allowHosts: Array.isArray(allowHosts) ? allowHosts : [] };
  const refreshTimer = setInterval(() => hostGuard.refresh(), refreshMs);
  refreshTimer.unref();
  const open = new Set();
  let active = 0;

  /** An upstream socket to the pinned IP with the 30 s connect timeout, then the 120 s idle timeout. */
  function openUpstream(ip, port) {
    const up = connect(ip, port);
    open.add(up);
    const done = () => open.delete(up);
    up.once('close', done);
    if (up.setTimeout) {
      const connected = up.connecting === false;
      up.setTimeout(connected ? IDLE_TIMEOUT_MS : CONNECT_TIMEOUT_MS);
      up.once('connect', () => up.setTimeout(IDLE_TIMEOUT_MS));
      up.on('timeout', () => up.destroy());
    }
    return up;
  }

  const server = http.createServer(async (req, res) => {
    const reply = (code, text) => { if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain', Connection: 'close' }); } res.end(text + '\n'); };
    let u;
    try { u = /^[a-z][a-z0-9+.-]*:\/\//i.test(req.url) ? new URL(req.url) : null; } catch { u = null; }
    if (!u) { log('REFUSE', String(req.headers.host || '-'), 0, 'not an absolute URI'); return reply(400, 'Bad Request: absolute http:// URI required'); }
    if (u.protocol !== 'http:') { log('REFUSE', u.hostname || '-', 0, `scheme ${u.protocol}`); return reply(400, 'Bad Request: only http:// is proxied (https uses CONNECT)'); }
    const port = u.port ? Number(u.port) : 80;
    if (active >= MAX_TUNNELS) { log('REFUSE', u.hostname, port, 'too many connections'); return reply(503, 'Busy'); }
    const t = await pickTarget(u.hostname, port, portOpts);
    if (t.refused) { log('REFUSE', u.hostname, port, t.refused); return reply(t.failed ? 502 : 403, t.failed ? 'Bad Gateway' : 'Forbidden'); }
    log('ALLOW', u.hostname, port, 'http');
    active++;
    let released = false;
    const release = () => { if (!released) { released = true; active--; } };
    res.on('close', release);
    const headers = cleanHeaders(req.headers);
    for (const k of Object.keys(headers)) if (k.toLowerCase() === 'host') delete headers[k];
    headers.host = u.host;   // the name the browser asked for; the connection goes to the pinned IP
    headers.connection = 'close';
    let preq;
    try {
      preq = http.request({
        host: t.ip, port: t.port, method: req.method, path: u.pathname + u.search, headers, setHost: false,   // no agent: createConnection supplies the socket
        createConnection: () => openUpstream(t.ip, t.port),
      });
    } catch { release(); return reply(502, 'Bad Gateway'); }
    preq.on('response', (pres) => {
      res.writeHead(pres.statusCode, pres.statusMessage, cleanHeaders(pres.headers));
      pres.pipe(res);
      pres.on('error', () => res.destroy());
    });
    preq.on('error', () => { release(); if (!res.headersSent) reply(502, 'Bad Gateway'); else res.destroy(); });
    req.on('aborted', () => preq.destroy());
    res.on('close', () => preq.destroy());
    req.pipe(preq);
  });
  server.requestTimeout = 0;   // concurrency is capped per tunnel/request (503), not by maxConnections

  server.on('connect', async (req, client, head) => {
    const fail = (code, text) => { try { client.write(statusLine(code, text)); } catch {} client.destroy(); };
    client.on('error', () => client.destroy());
    client.setTimeout(IDLE_TIMEOUT_MS, () => client.destroy());
    const d = parseConnectTarget(req.url);
    if (!d) { log('REFUSE', '-', 0, 'malformed target'); return fail(400, 'Bad Request'); }
    if (active >= MAX_TUNNELS) { log('REFUSE', d.host, d.port, 'too many connections'); return fail(503, 'Service Unavailable'); }
    active++;
    let released = false;
    const release = () => { if (!released) { released = true; active--; } };
    client.on('close', release);
    const t = await pickTarget(d.host, d.port, portOpts);
    if (t.refused) { log('REFUSE', d.host, d.port, t.refused); release(); return t.failed ? fail(502, 'Bad Gateway') : fail(403, 'Forbidden'); }
    if (client.destroyed) { release(); return; }
    log('ALLOW', d.host, d.port, 'connect');
    let up;
    try { up = openUpstream(t.ip, t.port); } catch { release(); return fail(502, 'Bad Gateway'); }
    const end = () => { release(); try { client.destroy(); } catch {} try { up.destroy(); } catch {} };
    let established = false;
    const onConnect = () => {
      established = true;
      client.write(ESTABLISHED);
      if (head && head.length) up.write(head);
      up.pipe(client); client.pipe(up);
    };
    up.on('error', () => { if (!established) { release(); fail(502, 'Bad Gateway'); try { up.destroy(); } catch {} } else end(); });
    up.on('close', () => { if (!established) { release(); try { client.destroy(); } catch {} } else end(); });
    client.on('close', end);
    if (up.connecting === false) onConnect(); else up.once('connect', onConnect);
  });
  server.on('clientError', (err, socket) => { try { socket.write(statusLine(400, 'Bad Request')); } catch {} socket.destroy(); });
  server.on('close', () => clearInterval(refreshTimer));
  server.hostGuard = hostGuard;
  server.closeAll = () => { for (const s of open) { try { s.destroy(); } catch {} } open.clear(); };
  server.activeCount = () => active;
  return server;
}

/** 'a,b/24,,junk' -> the valid 'addr' / 'addr/len' items only. */
function parseHostNets(str) {
  const out = [];
  for (const raw of String(str || '').split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const [addr, len, ...rest] = item.split('/');
    const fam = net.isIP(String(addr).split('%')[0]);
    if (!fam || rest.length) continue;
    if (len !== undefined && !(/^\d{1,3}$/.test(len) && Number(len) <= (fam === 4 ? 32 : 128))) continue;
    out.push(item);
  }
  return out;
}

if (require.main === module) {
  const port = Number(process.env.PROXY_PORT || 3128);
  const host = process.env.PROXY_HOST || '0.0.0.0';
  const allowPorts = parsePorts(process.env.ALLOW_PORTS || '80,443', DEFAULT_ALLOW_PORTS);
  const blockPorts = parsePorts(process.env.BLOCK_PORTS || '', []);
  const extraHostNetworks = parseHostNets(process.env.HOST_NETS || '');
  const allowHosts = parseAllowHosts(process.env.ALLOW_HOSTS || '');
  console.error(`host networks handed in: ${extraHostNetworks.length}`);
  const srv = createFilteringProxy({ allowPorts, blockPorts, extraHostNetworks, allowHosts, log: (d, h, p, why) => console.error(`${d} ${h}:${p}${why ? ' ' + why : ''}`) });   // hosts only: no headers, no bodies
  srv.on('error', (e) => { console.error('proxy: ' + e.message); process.exit(2); });
  srv.listen(port, host, () => console.error(`browser egress proxy on ${host}:${port}; public internet only; ports ${allowPorts.join(',')}${blockPorts.length ? '; blocked ' + blockPorts.join(',') : ''}${allowHosts.length ? `; allow list (${allowHosts.length} hosts)` : ''}`));
  const stop = () => { srv.close(); srv.closeAll(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

module.exports = { parseHostNets, parseAllowHosts, createFilteringProxy, createHostGuard, classifyIp, isBlockedHost, pickTarget, parseConnectTarget, DEFAULT_ALLOW_PORTS };
