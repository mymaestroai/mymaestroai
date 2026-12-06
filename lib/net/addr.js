'use strict';
// Network helpers for MyMaestroNet (copied and adapted from the Stations add-on's lib/net.js).
//   - addresses are the TCP peer only: no header is ever read here;
//   - an IPv6 address is grouped by its /64, so one network counts once (groupOf);
//   - which addresses to listen on comes from the computer's own interfaces (listenTargets);
//   - the invite line "mmnet://<host>:<port>/<CODE>" (formatInvite / parseInvite). It never holds a fingerprint.

const net = require('net');
const os = require('os');

const ALPN_LINK = 'mmnet/1';
const ALPN_PAIR = 'mmnet-pair/1';
const DEFAULT_PORT = 47414;

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O, U (as the Stations pairing code)

const stripZone = (a) => String(a == null ? '' : a).replace(/%.*$/, '');

/** The address as text without an IPv4-in-IPv6 wrapper or a zone: '::ffff:192.0.2.5' -> '192.0.2.5'. '' when it is not an address. */
function normalizeAddress(addr) {
  let a = stripZone(addr).trim().toLowerCase();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (m) a = m[1];
  return net.isIP(a) ? a : '';
}

/** The 8 groups of an IPv6 address as numbers (null when it is not IPv6). */
function ipv6Groups(addr) {
  const a = normalizeAddress(addr);
  if (net.isIP(a) !== 6) return null;
  let head = a;
  let tailV4 = null;
  const dot = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(head);
  if (dot) {
    const p = dot[1].split('.').map(Number);
    tailV4 = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    head = head.slice(0, head.length - dot[1].length) + '0:0';
  }
  const halves = head.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - left.length - right.length;
  const all = halves.length > 1 ? [...left, ...Array(Math.max(0, fill)).fill('0'), ...right] : left;
  if (all.length !== 8) return null;
  const nums = all.map((h) => parseInt(h, 16));
  if (tailV4) { nums[6] = tailV4[0]; nums[7] = tailV4[1]; }
  return nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff) ? null : nums;
}

/** One network address: an IPv4 address as it is, an IPv6 address by its /64 ("2001:db8:0:1::/64"). '' for a non-address. */
function groupOf(addr) {
  const a = normalizeAddress(addr);
  if (!a) return '';
  if (net.isIP(a) === 4) return a;
  const g = ipv6Groups(a);
  return g ? `${g.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64` : '';
}

/** The TCP peer of a socket, normalised ('' when unknown). Never a header. */
function peerAddress(socket) {
  return normalizeAddress(socket && socket.remoteAddress);
}

function isPrivateAddress(addr) {
  const a = normalizeAddress(addr);
  if (!a) return false;
  if (net.isIP(a) === 4) {
    const [p, q] = a.split('.').map(Number);
    return p === 10 || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 169 && q === 254);
  }
  const g = ipv6Groups(a);
  return !!g && ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80);
}

/** Every interface address of this computer: [{ address, family, internal, scopeid, iface, cidr }]. */
function interfaceAddresses(interfaces = os.networkInterfaces) {
  const out = [];
  const all = typeof interfaces === 'function' ? interfaces() : interfaces;
  for (const [iface, list] of Object.entries(all || {})) {
    for (const e of list || []) {
      const family = e.family === 4 || e.family === 'IPv4' ? 4 : 6;
      out.push({ iface, address: String(e.address), family, internal: !!e.internal, scopeid: e.scopeid, cidr: e.cidr || null });
    }
  }
  return out;
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** True for a DNS host name (not an IP address, not all digits and dots). */
function isHostName(h) {
  const s = String(h == null ? '' : h);
  if (!s || s.length > 253 || net.isIP(s)) return false;
  if (/^[0-9.]+$/.test(s)) return false;
  return s.split('.').every((l) => HOST_LABEL.test(l));
}

function parsePort(text, { allowZero = false } = {}) {
  if (!/^\d{1,5}$/.test(String(text))) return null;
  const n = Number(text);
  if (n > 65535 || (n === 0 && !allowZero)) return null;
  return n;
}

/**
 * "host", "host:port", "[v6]:port", "v6" (bare IPv6 has no port) -> { host, port } or null.
 * host is an IPv4 address, an IPv6 address (zone allowed) or a DNS name. port is null when the text names none.
 */
function parseHostPort(text, { allowZero = false } = {}) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return null;
  let host;
  let portText = null;
  if (s.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
    if (!m || net.isIP(stripZone(m[1])) !== 6) return null;
    host = m[1];
    portText = m[2] === undefined ? null : m[2];
  } else if (net.isIP(stripZone(s)) === 6) {
    host = s;
  } else {
    const i = s.lastIndexOf(':');
    host = i === -1 ? s : s.slice(0, i);
    portText = i === -1 ? null : s.slice(i + 1);
    if (net.isIP(host) !== 4 && !isHostName(host)) return null;
  }
  let port = null;
  if (portText !== null) {
    port = parsePort(portText, { allowZero });
    if (port === null) return null;
  }
  return { host, port };
}

/**
 * What the `net.listen` setting means, as { host, port, ipv6Only? } entries to listen on.
 * Entries: 'private' (127.0.0.1 and each private, link-local or unique-local address of the interfaces), 'all' (0.0.0.0 and ::),
 * 'host' or 'host:port' ('[v6]:port' for IPv6). 'private' and 'all' may carry a port too ('private:5000'). The default port is
 * DEFAULT_PORT; port 0 (a free port) is allowed, for tests. An empty or missing list means 'private'. Entries that mean nothing are left out.
 */
function listenTargets(list, interfaces) {
  const entries = Array.isArray(list) ? list : (list == null || list === '' ? [] : String(list).split(','));
  const items = entries.map((e) => String(e == null ? '' : e).trim()).filter(Boolean);
  if (!items.length) items.push('private');
  const out = [];
  const add = (t) => { if (!out.some((o) => o.host === t.host && o.port === t.port)) out.push(t); };
  for (const item of items) {
    const word = /^(private|all)(?::(\d+))?$/i.exec(item);
    if (word) {
      const port = word[2] === undefined ? DEFAULT_PORT : parsePort(word[2], { allowZero: true });
      if (port === null) continue;
      if (word[1].toLowerCase() === 'all') {
        add({ host: '0.0.0.0', port });
        add({ host: '::', port, ipv6Only: true });
        continue;
      }
      add({ host: '127.0.0.1', port });
      for (const e of interfaceAddresses(interfaces)) {
        // a Tailscale interface's own addresses (100.64/10, its IPv6) are bound too; other 100.64/10 addresses are not
        const onTailscale = !!e.iface && TAILSCALE_IFACE.test(e.iface) && !!normalizeAddress(e.address) && !isLinkLocalAddress(normalizeAddress(e.address));
        if (e.internal || !(isPrivateAddress(e.address) || onTailscale)) continue;
        const a = normalizeAddress(e.address);
        const linkLocal6 = e.family === 6 && (ipv6Groups(a)[0] & 0xffc0) === 0xfe80;
        add({ host: linkLocal6 ? `${a}%${e.iface}` : a, port });
      }
      continue;
    }
    const hp = parseHostPort(item, { allowZero: true });
    if (!hp) continue;
    add({ host: hp.host, port: hp.port === null ? DEFAULT_PORT : hp.port });
  }
  return out;
}

// ── the invite line ──
// mmnet://<host>:<port>/<CODE>   host: IPv4, [IPv6] in brackets, or a DNS name; CODE: XXXX-XXXX-XXXX (the pairing code).

function normalizeCode(input) {
  const s = String(input == null ? '' : input).toUpperCase().replace(/[\s-]/g, '');
  if (s.length !== 12) return null;
  for (const ch of s) if (!CODE_ALPHABET.includes(ch)) return null;
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

/** { host, port, code } -> the invite text. Throws a TypeError (code EINVITE) for anything that is not a valid invite. */
function formatInvite({ host, port, code } = {}) {
  const bad = (m) => { const e = new TypeError(m); e.code = 'EINVITE'; return e; };
  const h = String(host == null ? '' : host).trim();
  const p = typeof port === 'number' ? port : Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw bad('invite: bad port');
  const c = normalizeCode(code);
  if (!c) throw bad('invite: bad code');
  let hostText;
  if (net.isIP(h) === 4 || isHostName(h)) hostText = h;
  else if (net.isIP(h) === 6) hostText = `[${h}]`;
  else if (h.startsWith('[') && h.endsWith(']') && net.isIP(h.slice(1, -1)) === 6) hostText = h;
  else throw bad('invite: bad host');
  return `mmnet://${hostText}:${p}/${c}`;
}

/** The invite text -> { host, port, code } (IPv6 host without brackets), or null for anything else. */
function parseInvite(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (s.length > 400) return null;
  const m = /^mmnet:\/\/(\[[^\]/]+\]|[^:/\[\]]+):(\d{1,5})\/([^/?#]+)$/.exec(s);
  if (!m) return null;
  let host = m[1];
  if (host.startsWith('[')) {
    host = host.slice(1, -1);
    if (net.isIP(host) !== 6) return null;
  } else if (net.isIP(host) !== 4 && !isHostName(host)) {
    return null;
  }
  const port = parsePort(m[2]);
  if (port === null) return null;
  if (!/^[0-9A-Za-z]{4}-[0-9A-Za-z]{4}-[0-9A-Za-z]{4}$/.test(m[3])) return null;
  const code = normalizeCode(m[3]);
  if (!code) return null;
  return { host, port, code };
}

// ── which address goes into an invite ──

// 'br-' only as Docker names its bridges: br- plus exactly 12 hex characters (a LAN bridge such as br-lan keeps its address)
const BRIDGE_IFACE = /^(docker0|br-[0-9a-f]{12}$|veth|virbr|cni|flannel|podman|lxcbr)/i;
const TAILSCALE_IFACE = /^tailscale/i;
const KIND_ORDER = ['lan', 'tailscale', 'other'];

/** True for a loopback or "this computer" host: 127.0.0.0/8, ::1, ::ffff:127.x, localhost (any case), 0.0.0.0 and ::. */
function isLoopbackHost(host) {
  let h = String(host == null ? '' : host).trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === 'localhost' || h === 'localhost.') return true;
  const a = normalizeAddress(h);
  if (!a) return false;
  if (net.isIP(a) === 4) return a.split('.')[0] === '127' || a === '0.0.0.0';
  const g = ipv6Groups(a);
  if (!g) return false;
  if (g.slice(0, 7).every((n) => n === 0) && (g[7] === 0 || g[7] === 1)) return true;
  // IPv4-mapped (::ffff:a.b.c.d written in hex groups): by its bits, 127.0.0.0/8 or 0.0.0.0
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return (g[6] >> 8) === 127 || (g[6] === 0 && g[7] === 0);
  return false;
}

function isLinkLocalAddress(a) {
  if (net.isIP(a) === 4) { const [p, q] = a.split('.').map(Number); return p === 169 && q === 254; }
  const g = ipv6Groups(a);
  return !!g && (g[0] & 0xffc0) === 0xfe80;
}

/** 'lan' | 'tailscale' | 'other' for an address on an interface called iface (may be ''), or '' when it is never an invite address. */
function inviteKind(address, iface, internal) {
  const a = normalizeAddress(address);
  if (!a || internal || isLoopbackHost(a) || isLinkLocalAddress(a)) return '';
  if (iface && BRIDGE_IFACE.test(iface)) return '';
  if (iface && TAILSCALE_IFACE.test(iface)) return 'tailscale';
  if (net.isIP(a) === 4) {
    const [p, q] = a.split('.').map(Number);
    if (p === 10 || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168)) return 'lan';
    return 'other';
  }
  const g = ipv6Groups(a);
  if (g && g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0) return 'tailscale';
  return 'other';
}

/**
 * The addresses worth putting in an invite, from the addresses the pairing listener bound: [{ host, kind }] without duplicates,
 * 'lan' first, then 'tailscale', then 'other' (interface order within a kind). Loopback, link-local and container-bridge
 * addresses are never returned. '0.0.0.0' and '::' stand for the interface addresses of their family.
 */
function inviteHosts(boundAddresses, interfaces = os.networkInterfaces) {
  const all = interfaceAddresses(interfaces);
  const found = [];
  const seen = new Set();
  const add = (address, iface, internal) => {
    const host = normalizeAddress(address);
    if (!host || seen.has(host)) return;
    const kind = inviteKind(host, iface, internal);
    if (!kind) return;
    seen.add(host);
    found.push({ host, kind });
  };
  for (const b of Array.isArray(boundAddresses) ? boundAddresses : []) {
    const raw = String(b == null ? '' : b).trim();
    if (raw === '0.0.0.0' || raw === '::') {
      const v = raw === '::' ? 6 : 4;
      for (const e of all) if (e.family === v) add(e.address, e.iface, e.internal);
      continue;
    }
    const n = normalizeAddress(raw);
    if (!n) continue;
    const on = all.find((e) => normalizeAddress(e.address) === n);
    add(n, on ? on.iface : '', on ? on.internal : false);
  }
  return KIND_ORDER.flatMap((k) => found.filter((f) => f.kind === k));
}

module.exports = {
  ALPN_LINK, ALPN_PAIR, DEFAULT_PORT,
  normalizeAddress, groupOf, peerAddress, isPrivateAddress, interfaceAddresses, isHostName, parseHostPort, listenTargets,
  formatInvite, parseInvite, inviteHosts, isLoopbackHost,
};
