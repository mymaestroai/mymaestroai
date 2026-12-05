'use strict';
// MyMaestroNet dialer: keeps one connection up for every active link of role 'dialer', and opens the pairing connection.
//
//   TLS 1.3 only, ALPN mmnet/1, a certificate on both sides. The server's key is checked by the SHA-256 of its DER SPKI against the
//   pin of the link (peer, or peerNext = viaNext), never by name or date. No session is ever passed in or kept.
//
// createDialer({ keys, links, manager, log, now, backoff, ... }) -> { start(), stop(), dialNow(linkId) }
// connectPair({ host, port, keys, pairId })                      -> Promise<TLSSocket>

const crypto = require('crypto');
const tls = require('tls');
const { ALPN_LINK, ALPN_PAIR, parseHostPort, DEFAULT_PORT } = require('./addr');

const quiet = (fn) => { try { return fn(); } catch { return undefined; } };

const spkiHash = (cert) => {
  try { return crypto.createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest(); } catch { return null; }
};
const hexEq = (buf, hex) => {
  if (!buf || typeof hex !== 'string' || !/^[0-9a-f]{64}$/i.test(hex)) return false;
  const want = Buffer.from(hex, 'hex');
  return want.length === buf.length && crypto.timingSafeEqual(want, buf);
};

function tlsOptions(t) {
  return { key: t.key, cert: t.cert, ...(t.passphrase ? { passphrase: t.passphrase } : {}) };
}

function createDialer({
  keys, links, manager, log = () => {}, now = Date.now, backoff = {},
  random = Math.random, tickMs = 5000, connectTimeoutMs = 10000, livedResetMs = 60000,
} = {}) {
  if (!keys) throw new Error('createDialer: keys is required');
  if (!links) throw new Error('createDialer: links is required');
  if (!manager) throw new Error('createDialer: manager is required');
  const B = { minMs: 1000, maxMs: 60000, ...backoff };
  const say = (m) => { quiet(() => log(`[mmnet] ${m}`)); };

  const state = new Map();   // linkId -> { timer, sock, busy, delay, openedAt }
  let running = false;
  let tick = null;
  let onChanged = null;

  const entryOf = (id) => {
    let e = state.get(id);
    if (!e) { e = { timer: null, sock: null, busy: false, delay: B.minMs, openedAt: 0 }; state.set(id, e); }
    return e;
  };
  const jitter = (ms) => Math.max(0, Math.round(ms * (0.8 + 0.4 * random())));

  /** An active link of role 'dialer' with a pin and an address, keys bound to this install. (Not: has a live conn; that is checked apart.) */
  function wanted(link) {
    if (!link || link.role !== 'dialer' || link.state !== 'active') return false;
    if (keys.bindingState() !== 'ok') return false;
    return Array.isArray(link.addresses) && link.addresses.length > 0;
  }
  function live(id) { return !!manager.get(id); }

  function schedule(id, ms) {
    if (!running) return;
    const e = entryOf(id);
    if (e.timer) clearTimeout(e.timer);
    e.timer = setTimeout(() => { e.timer = null; attempt(id).catch(() => {}); }, ms);
    if (e.timer.unref) e.timer.unref();
  }

  /** One connection to one address; resolves true when the socket was handed to the manager. */
  function connectOnce(link, addr, pin, e) {
    return new Promise((resolve) => {
      const hp = parseHostPort(addr);
      if (!hp) { resolve(false); return; }
      let t;
      try { t = keys.tls(link.id); } catch (err) { say(`link key unavailable (${(err && err.code) || 'error'})`); resolve(false); return; }
      let done = false;
      let sock;
      const finish = (ok) => { if (done) return; done = true; clearTimeout(timer); resolve(ok); };
      const timer = setTimeout(() => { quiet(() => sock.destroy()); finish(false); }, connectTimeoutMs);
      if (timer.unref) timer.unref();
      try {
        sock = tls.connect({
          host: hp.host,
          port: hp.port === null ? DEFAULT_PORT : hp.port,
          servername: pin.route,
          ALPNProtocols: [ALPN_LINK],
          ...tlsOptions(t),
          minVersion: 'TLSv1.3',
          maxVersion: 'TLSv1.3',
          rejectUnauthorized: false,   // checked below, by the pin
          checkServerIdentity: () => undefined,
          // never a session: none is passed in, and 'session' events are ignored
        });
      } catch { finish(false); return; }
      e.sock = sock;
      sock.on('error', () => {});
      sock.once('close', () => { if (e.sock === sock) e.sock = null; finish(false); });
      sock.once('secureConnect', () => {
        try {
          if (!running) { sock.destroy(); return; }
          if (sock.getProtocol() !== 'TLSv1.3' || sock.alpnProtocol !== ALPN_LINK || sock.isSessionReused()) { sock.destroy(); return; }
          const cert = sock.getPeerX509Certificate();
          const got = cert ? spkiHash(cert) : null;
          let viaNext = false;
          if (hexEq(got, pin.peer)) viaNext = false;
          else if (pin.peerNext && hexEq(got, pin.peerNext)) viaNext = true;
          else { say(`link ${link.id}: the server's key does not match the pin; refused`); sock.destroy(); return; }
          e.openedAt = now();
          e.adopted = sock;
          sock.once('close', () => onLiveClosed(link.id, sock));
          manager.adopt(sock, { linkId: link.id, role: 'dialer', viaNext });
          finish(true);
        } catch { quiet(() => sock.destroy()); }
      });
    });
  }

  function onLiveClosed(id, sock) {
    const e = state.get(id);
    if (!e || e.adopted !== sock) return;
    e.adopted = null;
    if (now() - e.openedAt >= livedResetMs) e.delay = B.minMs;
    const wait = jitter(e.delay);
    e.delay = Math.min(B.maxMs, e.delay * 2);
    schedule(id, wait);
  }

  /** One round: the addresses of the link in turn. Never two at once for one link. */
  async function attempt(id) {
    if (!running) return false;
    const e = entryOf(id);
    if (e.busy) return false;
    const link = links.get(id);
    if (!wanted(link) || live(id) || e.adopted) return false;
    const pin = keys.pin(id);
    if (!pin || !pin.route || !pin.peer) return false;
    e.busy = true;
    let ok = false;
    try {
      for (const addr of link.addresses) {
        if (!running) break;
        ok = await connectOnce(link, addr, pin, e);
        if (ok) break;
      }
    } finally {
      e.busy = false;
    }
    if (!ok && running) {
      const wait = jitter(e.delay);
      e.delay = Math.min(B.maxMs, e.delay * 2);
      schedule(id, wait);
    }
    return ok;
  }

  /** Start work for the links that need it; drop timers and half-open attempts for the ones that do not. */
  function sync() {
    if (!running) return;
    let list = [];
    try { list = links.list() || []; } catch { list = []; }
    const seen = new Set();
    for (const link of list) {
      seen.add(link.id);
      const e = state.get(link.id);
      if (!wanted(link)) { if (e) cancel(link.id, false); continue; }
      if (live(link.id)) continue;
      const cur = entryOf(link.id);
      if (!cur.timer && !cur.busy && !cur.adopted) schedule(link.id, 0);
    }
    for (const id of [...state.keys()]) if (!seen.has(id)) cancel(id, true);
  }

  /** Stop the timer and the attempt in progress of a link (a live, adopted socket belongs to the manager and is left alone). */
  function cancel(id, drop) {
    const e = state.get(id);
    if (!e) return;
    if (e.timer) { clearTimeout(e.timer); e.timer = null; }
    if (e.sock && e.sock !== e.adopted) quiet(() => e.sock.destroy());
    if (drop && !e.adopted) state.delete(id);
  }

  function start() {
    if (running) return;
    running = true;
    onChanged = () => sync();
    if (typeof links.on === 'function') links.on('changed', onChanged);
    tick = setInterval(sync, tickMs);
    if (tick.unref) tick.unref();
    sync();
  }

  function stop() {
    running = false;
    if (tick) { clearInterval(tick); tick = null; }
    if (onChanged && typeof links.removeListener === 'function') links.removeListener('changed', onChanged);
    onChanged = null;
    for (const [id, e] of state) {
      if (e.timer) { clearTimeout(e.timer); e.timer = null; }
      if (e.sock) quiet(() => e.sock.destroy());
      state.delete(id);
    }
  }

  /** Dial now (once), unless the link has a live conn, is not a dialer, or is busy. Resolves true when a connection was adopted. */
  async function dialNow(id) {
    if (!running) return false;
    const e = entryOf(id);
    if (e.busy) return false;
    if (e.timer) { clearTimeout(e.timer); e.timer = null; }
    return attempt(id);
  }

  return { start, stop, dialNow };
}

/** The pairing connection: ALPN mmnet-pair/1, the pending key as client certificate, no pin (the pairing exchange binds the keys). */
function connectPair({ host, port, keys, pairId, connectTimeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    let t;
    try { t = keys.pendingTls(pairId); } catch (e) { reject(e); return; }
    let done = false;
    let sock;
    const fail = (err) => { if (done) return; done = true; clearTimeout(timer); quiet(() => sock && sock.destroy()); reject(err); };
    const timer = setTimeout(() => fail(Object.assign(new Error('pairing connection timed out'), { code: 'ETIMEDOUT' })), connectTimeoutMs);
    if (timer.unref) timer.unref();
    try {
      sock = tls.connect({
        host,
        port: port === undefined || port === null ? DEFAULT_PORT : port,
        ALPNProtocols: [ALPN_PAIR],
        ...tlsOptions(t),
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
      });
    } catch (e) { fail(e); return; }
    sock.once('error', fail);
    sock.once('close', () => fail(Object.assign(new Error('pairing connection closed'), { code: 'ECONNRESET' })));
    sock.once('secureConnect', () => {
      if (sock.getProtocol() !== 'TLSv1.3' || sock.alpnProtocol !== ALPN_PAIR || sock.isSessionReused()) {
        fail(Object.assign(new Error('pairing connection refused'), { code: 'EPROTO' }));
        return;
      }
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeListener('error', fail);
      sock.on('error', () => {});
      resolve(sock);
    });
  });
}

module.exports = { createDialer, connectPair };
