'use strict';
// MyMaestroNet listeners (adapted from the Stations add-on's lib/listener.js).
//
//   TLS 1.3 only, a certificate on both sides, no session tickets and no resumption: every connection makes fresh keys and is checked again.
//   A certificate is checked by the SHA-256 of its DER SPKI against the pin of the link, never by name or date.
//   A socket that fails any check is destroyed; nothing is written to it.
//
//   Pre-authentication limits (as the Stations listener): at most 64 such sockets in all and 8 per address group (an IPv6 /64 is one
//   group), 16 of the 64 places only for groups an active link has connected from, 10 s for the TLS handshake and an absolute timer
//   (10 s from the end of the handshake) for the request. A place is released exactly once.
//
// createLinkListener({ keys, links, manager, getTargets, isAllowed, limits, timeouts, log }) -> { start(), stop(), retry(), ports(), faults() }
// createPairListener({ keys, pairId, targets, onSocket, limits, timeouts, log })             -> { start(), stop(), retry(), ports(), faults() }

const crypto = require('crypto');
const tls = require('tls');
const { ALPN_LINK, ALPN_PAIR, DEFAULT_PORT, groupOf, peerAddress } = require('./addr');

const LIMITS = { total: 64, perGroup: 8, reserve: 16 };
const TIMEOUTS = { handshakeMs: 10000, requestMs: 10000 };

const spkiHash = (cert) => {
  try { return crypto.createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest(); } catch { return null; }
};
const hexEq = (buf, hex) => {
  if (!buf || typeof hex !== 'string' || !/^[0-9a-f]{64}$/i.test(hex)) return false;
  const want = Buffer.from(hex, 'hex');
  return want.length === buf.length && crypto.timingSafeEqual(want, buf);
};
const quiet = (fn) => { try { return fn(); } catch { return undefined; } };

/** The pre-authentication places: admit / release / absolute request timer. */
function createGate({ limits, timeouts, isReserved }) {
  const L = { ...LIMITS, ...limits };
  const T = { ...TIMEOUTS, ...timeouts };
  const pre = new Set();
  const info = new Map();      // raw -> { group, released, timer }
  const perGroup = new Map();

  function admit(raw) {
    const group = groupOf(peerAddress(raw)) || 'unknown';
    const used = perGroup.get(group) || 0;
    if (pre.size >= L.total) return false;
    if (used >= L.perGroup) return false;
    if (L.reserve > 0 && pre.size >= L.total - L.reserve && !isReserved(group)) return false;
    pre.add(raw);
    perGroup.set(group, used + 1);
    const rec = { group, released: false, timer: null };
    info.set(raw, rec);
    rec.timer = setTimeout(() => { rec.timer = null; quiet(() => raw.destroy()); }, T.handshakeMs);
    if (rec.timer.unref) rec.timer.unref();
    return true;
  }
  function release(raw) {
    const rec = info.get(raw);
    if (!rec || rec.released) return;
    rec.released = true;
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    pre.delete(raw);
    info.delete(raw);
    const n = (perGroup.get(rec.group) || 1) - 1;
    if (n <= 0) perGroup.delete(rec.group); else perGroup.set(rec.group, n);
  }
  /** The absolute deadline of the request: the socket is destroyed at the end of it unless its place was released first. */
  function armRequestTimer(raw, sock) {
    const rec = info.get(raw);
    if (!rec || rec.released) return;
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = setTimeout(() => { rec.timer = null; quiet(() => sock.destroy()); quiet(() => raw.destroy()); }, T.requestMs);
    if (rec.timer.unref) rec.timer.unref();
  }
  function destroyAll() { for (const raw of [...pre]) quiet(() => raw.destroy()); }
  return { admit, release, armRequestTimer, destroyAll, stats: () => ({ pre: pre.size, groups: new Map(perGroup) }), T };
}

/** The part both listeners share: one tls.Server per target, the faults list, the pre-auth wiring. */
function createCore({ makeServerOptions, onSecure, getTargets, isAllowed, gate, log, tag }) {
  const servers = [];      // { server, address, port }
  const faultMap = new Map(); // target key -> why it is not listening (a target that listens has no entry)
  let wanted = [];         // the targets start() asked for; retry() tries the ones without a running server again
  let wantedKnown = false;
  const allSockets = new Set();
  let started = false;
  const say = (m) => { quiet(() => log(`[mmnet] ${m}`)); };

  function makeServer() {
    const server = tls.createServer({
      ...makeServerOptions(),
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: false,   // verified by us, by the pin
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      handshakeTimeout: gate.T.handshakeMs,
    });
    // no session resumption of any kind: nothing is stored, nothing is resumed
    server.on('newSession', (id, data, cb) => cb());
    server.on('resumeSession', (id, cb) => cb(null, null));
    server.on('connection', (raw) => {
      raw.on('error', () => {});
      let ok = false;
      try { ok = gate.admit(raw) && (!isAllowed || isAllowed(peerAddress(raw)) !== false); } catch { ok = false; }
      if (!ok) { gate.release(raw); quiet(() => raw.destroy()); return; }
      raw.once('close', () => gate.release(raw));
    });
    server.on('secureConnection', (sock) => {
      const raw = sock._parent || sock;
      allSockets.add(sock);
      sock.on('error', () => {});
      sock.once('close', () => { allSockets.delete(sock); gate.release(raw); });
      gate.armRequestTimer(raw, sock);
      try { onSecure(sock, raw); } catch (e) { say(`${tag} connection failed (${(e && e.code) || 'error'})`); quiet(() => sock.destroy()); }
    });
    server.on('tlsClientError', (err, s) => { quiet(() => s.destroy()); });
    return server;
  }

  function faultText(target, port, e) {
    if (e && e.code === 'EADDRINUSE') return `Port ${port} is in use by another program on ${target.host}`;
    if (e && e.code === 'EADDRNOTAVAIL') return `This computer has no address ${target.host} to listen on`;
    if (e && e.code === 'EACCES') return `Port ${port} on ${target.host} may not be used by this program`;
    return `Could not listen on ${target.host} port ${port} (${(e && e.code) || 'error'})`;
  }

  function listenOne(target) {
    return new Promise((resolve) => {
      const port = Number.isInteger(target.port) ? target.port : DEFAULT_PORT;
      let server;
      const tkey = `${target.host}:${port}`;
      try { server = makeServer(); } catch (e) { faultMap.set(tkey, `The ${tag} key could not be loaded (${(e && e.code) || 'error'})`); resolve(null); return; }
      const onError = (e) => {
        server.removeListener('listening', onListening);
        const text = faultText(target, port, e);
        faultMap.set(tkey, text);
        say(text);
        quiet(() => server.close());
        resolve(null);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        server.on('error', (e) => say(`listener error (${(e && e.code) || 'error'})`));
        const a = server.address();
        const entry = { server, address: target.host, port: a && typeof a === 'object' ? a.port : port };
        servers.push(entry);
        faultMap.delete(tkey);
        say(`listening on ${target.host}:${entry.port}`);
        resolve(entry);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ port, host: target.host, ...(target.ipv6Only ? { ipv6Only: true } : {}) });
    });
  }

  async function start() {
    if (started) return;
    started = true;
    faultMap.clear();
    wanted = [];
    wantedKnown = false;
    await resolveTargets();
    await Promise.all(wanted.map(listenOne));
  }

  async function resolveTargets() {
    try { wanted = (await getTargets()) || []; wantedKnown = true; faultMap.delete('targets'); }
    catch (e) { faultMap.set('targets', `The addresses to listen on could not be worked out (${(e && e.code) || 'error'})`); }
  }

  const running = (t) => servers.some((s) => s.address === t.host && (!Number.isInteger(t.port) || t.port === 0 || s.port === t.port));

  /** Tries again every wanted target that has no running server (a port that was held, an address that came up late). Servers that run are left alone. */
  async function retry() {
    if (!started) return;
    if (!wantedKnown) await resolveTargets();
    const todo = wanted.filter((t) => !running(t));
    for (const t of todo) {
      const port = Number.isInteger(t.port) ? t.port : DEFAULT_PORT;
      faultMap.delete(`${t.host}:${port}`);
    }
    await Promise.all(todo.map(listenOne));
  }

  function stop() {
    started = false;
    const list = servers.splice(0);
    for (const s of allSockets) quiet(() => s.destroy());
    allSockets.clear();
    gate.destroyAll();
    return Promise.all(list.map((s) => new Promise((resolve) => { try { s.server.close(() => resolve()); } catch { resolve(); } })));
  }

  return { start, stop, retry, ports: () => servers.map((s) => ({ address: s.address, port: s.port })), faults: () => [...faultMap.values()] };
}

function createLinkListener({ keys, links, manager, getTargets = () => [], isAllowed = null, limits = {}, timeouts = {}, log = () => {} } = {}) {
  if (!keys) throw new Error('createLinkListener: keys is required');
  if (!links) throw new Error('createLinkListener: links is required');
  if (!manager) throw new Error('createLinkListener: manager is required');
  const reservedGroups = new Set();   // address groups an active link has connected from (in memory)
  const gate = createGate({ limits, timeouts, isReserved: (g) => reservedGroups.has(g) });
  const ctxCache = new Map();         // linkId -> { sig, ctx }
  const say = (m) => { quiet(() => log(`[mmnet] ${m}`)); };

  /** The link a route (the SNI name) stands for, or null: it must be active, role 'listener', and the keys bound to this install. */
  function linkFor(route) {
    if (typeof route !== 'string' || !route) return null;
    if (keys.bindingState() !== 'ok') return null;
    const linkId = keys.linkForRoute(route);
    if (!linkId) return null;
    const rec = links.get(linkId);
    if (!rec || rec.state !== 'active' || rec.role !== 'listener') return null;
    return linkId;
  }

  function SNICallback(servername, cb) {
    let ctx = null;
    try {
      const linkId = linkFor(servername);
      if (linkId) {
        const t = keys.tls(linkId);
        const sig = crypto.createHash('sha256').update(String(t.cert)).update('\0').update(String(t.key)).digest('hex');
        const hit = ctxCache.get(linkId);
        if (hit && hit.sig === sig) ctx = hit.ctx;
        else {
          // the context chosen here replaces the server's: it must carry the same no-ticket option and TLS 1.3 bounds
          ctx = tls.createSecureContext({ key: t.key, cert: t.cert, ...(t.passphrase ? { passphrase: t.passphrase } : {}), secureOptions: crypto.constants.SSL_OP_NO_TICKET, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' });
          ctxCache.set(linkId, { sig, ctx });
        }
      }
    } catch { ctx = null; }
    if (!ctx) { cb(new Error('unknown')); return; }
    cb(null, ctx);
  }

  function onSecure(sock, raw) {
    const address = peerAddress(sock);
    const group = groupOf(address);
    if (sock.getProtocol() !== 'TLSv1.3' || sock.isSessionReused() || sock.alpnProtocol !== ALPN_LINK) { sock.destroy(); return; }
    const route = sock.servername;
    const linkId = linkFor(route);
    if (!linkId) { sock.destroy(); return; }
    const peerCert = sock.getPeerX509Certificate();
    const got = peerCert ? spkiHash(peerCert) : null;
    const pin = keys.pin(linkId);
    if (!got || !pin) { sock.destroy(); return; }
    let viaNext = false;
    if (hexEq(got, pin.peer)) viaNext = false;
    else if (pin.peerNext && hexEq(got, pin.peerNext)) viaNext = true;
    else { say(`a client with an unknown key was refused (${address})`); sock.destroy(); return; }
    if (group) reservedGroups.add(group);
    // the manager owns the socket from here: its place before authentication is free
    gate.release(raw);
    manager.adopt(sock, { linkId, role: 'listener', viaNext });
  }

  const core = createCore({
    makeServerOptions: () => ({
      SNICallback,
      // an ALPN the client does not offer from our list is refused in the handshake
      ALPNCallback: ({ protocols }) => (Array.isArray(protocols) && protocols.includes(ALPN_LINK) ? ALPN_LINK : undefined),
    }),
    onSecure, getTargets, isAllowed, gate, log, tag: 'link',
  });
  return { ...core, stats: () => gate.stats() };
}

function createPairListener({ keys, pairId, targets = [], onSocket, limits = {}, timeouts = {}, log = () => {} } = {}) {
  if (!keys) throw new Error('createPairListener: keys is required');
  if (!pairId) throw new Error('createPairListener: pairId is required');
  if (typeof onSocket !== 'function') throw new Error('createPairListener: onSocket is required');
  const gate = createGate({ limits: { reserve: 0, ...limits }, timeouts, isReserved: () => false });

  function onSecure(sock, raw) {
    if (sock.getProtocol() !== 'TLSv1.3' || sock.isSessionReused() || sock.alpnProtocol !== ALPN_PAIR) { sock.destroy(); return; }
    // the dialer must have presented its pending key; the pairing exchange binds the keys, so there is no pin to compare here
    if (!sock.getPeerX509Certificate()) { sock.destroy(); return; }
    const address = peerAddress(sock);
    // The place before authentication stays until the pairing code calls release() (after its first message); the absolute
    // request timer destroys the socket at the end of requestMs otherwise.
    onSocket(sock, { address, group: groupOf(address), release: () => gate.release(raw) });
  }

  const core = createCore({
    makeServerOptions: () => {
      const t = keys.pendingTls(pairId);
      return {
        key: t.key, cert: t.cert, ...(t.passphrase ? { passphrase: t.passphrase } : {}),
        ALPNCallback: ({ protocols }) => (Array.isArray(protocols) && protocols.includes(ALPN_PAIR) ? ALPN_PAIR : undefined),
      };
    },
    onSecure, getTargets: () => targets, isAllowed: null, gate, log, tag: 'pairing',
  });
  return { ...core, stats: () => gate.stats() };
}

module.exports = { createLinkListener, createPairListener, LIMITS, TIMEOUTS };
