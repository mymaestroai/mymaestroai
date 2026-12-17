'use strict';
// One authenticated MyMaestroNet connection over a TLS 1.3 socket (see design: lib/net/conn.js).

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Duplex } = require('node:stream');
const frame = require('./frame');

const { T } = frame;
const APP_CHUNK = 256 * 1024;
const CONTROL_BUFFER_MAX = 256 * 1024; // bytes waiting in the socket's write queue before we give up on a peer that does not read
const PING_LIMIT = 10;                 // incoming PINGs allowed per window
const PING_WINDOW_MS = 1000;
const REKEY_INTERVAL_MS = 60 * 1000;   // at most one incoming REKEY per this time
const REKEY_CONTEXT = Buffer.from('mymaestronet-rekey-v1', 'utf8');
const B64 = 'base64url';

function b64(buf) { return Buffer.from(buf).toString(B64); }
function hmac(key, ...parts) {
  const h = crypto.createHmac('sha256', key);
  for (const p of parts) h.update(p);
  return h.digest();
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest(); }
function macEqual(a, b) {
  return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && crypto.timingSafeEqual(a, b);
}
function fromB64(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  return Buffer.from(s, B64);
}

function createConn({ socket, linkId, role, epoch = 1, exporter, keyOps, log, now, rekeyTimeoutMs = 10000,
  controlBufferMax = CONTROL_BUFFER_MAX, pingLimit = PING_LIMIT, pingWindowMs = PING_WINDOW_MS, rekeyIntervalMs = REKEY_INTERVAL_MS } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const logf = typeof log === 'function' ? log : () => {};
  const ops = keyOps || {};
  const emitter = new EventEmitter();
  const pings = new Map(); // nonce -> { resolve, timer }
  let rekeyState = null;   // { newSpki, resolve, reject, timer } while one of ours is in flight
  let closed = false;
  let closeReason = null;
  let peerClosed = false;   // closed by the peer's CLOSE frame (closeFromPeer), not by us, the socket or an error
  let paused = false;
  const remoteAddress = socket.remoteAddress;
  const openedAt = clock();

  let controlPending = 0;   // bytes of control frames handed to the socket and not flushed yet
  let pingTimes = [];       // arrival times of incoming PINGs inside the window
  let lastRekeyAt = null;   // when the last incoming REKEY arrived

  function sendRaw(type, payload) {
    if (closed || socket.destroyed || !socket.writable) return false;
    // only control frames count (a large APP transfer on a slow link is normal): bytes of ours written but not yet flushed
    const buf = frame.encode(type, payload);
    if (controlPending + buf.length > controlBufferMax) { logf('net conn: peer does not read, closing'); close('backpressure'); return false; }
    controlPending += buf.length;
    try { socket.write(buf, () => { controlPending -= buf.length; }); return true; } catch { controlPending -= buf.length; return false; }
  }

  // ---- the APP duplex ----
  const stream = new Duplex({
    allowHalfOpen: true,
    autoDestroy: false,
    emitClose: false,
    read() {
      if (paused) { paused = false; try { socket.resume(); } catch { /* closed */ } }
    },
    write(chunk, _enc, cb) {
      if (closed || socket.destroyed || !socket.writable) return cb(new Error('connection closed'));
      let off = 0;
      const step = (err) => {
        if (err) return cb(err);
        if (closed || socket.destroyed) return cb(new Error('connection closed'));
        if (off >= chunk.length) return cb();
        const end = Math.min(off + APP_CHUNK, chunk.length);
        const piece = chunk.subarray(off, end);
        off = end;
        try { socket.write(frame.encode(T.APP, piece), step); } catch (e) { cb(e); }
      };
      step();
    },
  });

  function onApp(payload) {
    if (closed) return;
    if (!stream.push(payload)) {
      if (!paused) { paused = true; try { socket.pause(); } catch { /* closed */ } }
    }
  }

  // ---- control handlers ----
  function onPing(j) {
    const t = clock();
    pingTimes = pingTimes.filter((x) => t - x < pingWindowMs);
    pingTimes.push(t);
    if (pingTimes.length > pingLimit) { logf('net conn: ping flood'); close('ping_flood'); return; }
    if (typeof j.n !== 'string' || j.n.length === 0 || j.n.length > 256) return;
    sendRaw(T.PONG, { n: j.n, mac: b64(hmac(exporter, 'pong', j.n)) });
  }

  function onPong(j) {
    if (typeof j.n !== 'string') return;
    const p = pings.get(j.n);
    if (!p) return; // unknown nonce: ignored
    const got = fromB64(j.mac);
    const ok = got && macEqual(got, hmac(exporter, 'pong', j.n));
    pings.delete(j.n);
    clearTimeout(p.timer);
    if (!ok) logf('net conn: PONG with a wrong mac');
    p.resolve(!!ok);
  }

  // Public key of the certificate that authenticated THIS TLS session. getPeerX509Certificate() is read once at
  // creation and cached: on a client socket Node answers it only once. Fallback: the raw DER from getPeerCertificate(true).
  let peerPubKey = null;
  function peerKey() {
    if (peerPubKey) return peerPubKey;
    try {
      const x = typeof socket.getPeerX509Certificate === 'function' ? socket.getPeerX509Certificate() : null;
      if (x) peerPubKey = x.publicKey;
    } catch { /* fall through */ }
    if (!peerPubKey) {
      try {
        const raw = socket.getPeerCertificate(true).raw;
        if (raw) peerPubKey = new crypto.X509Certificate(raw).publicKey;
      } catch { /* none */ }
    }
    return peerPubKey;
  }
  peerKey();

  function rekeyData(newSpki) { return Buffer.concat([REKEY_CONTEXT, exporter, newSpki]); }

  async function onRekey(j) {
    const t = clock();
    if (lastRekeyAt !== null && t - lastRekeyAt < rekeyIntervalMs) { logf('net conn: rekey flood'); close('rekey_flood'); return; }
    lastRekeyAt = t;
    const newSpki = fromB64(j.spki);
    const sigOld = fromB64(j.sigOld);
    const sigNew = fromB64(j.sigNew);
    let ok = false;
    try {
      if (newSpki && newSpki.length && sigOld && sigNew) {
        const peerPub = peerKey();
        const newKey = crypto.createPublicKey({ key: newSpki, format: 'der', type: 'spki' });
        const det = newKey.asymmetricKeyDetails || {};
        if (peerPub && newKey.asymmetricKeyType === 'ec' && det.namedCurve === 'prime256v1') {
          const data = rekeyData(newSpki);
          ok = crypto.verify('sha256', data, { key: peerPub, dsaEncoding: 'der' }, sigOld)
            && crypto.verify('sha256', data, { key: newKey, dsaEncoding: 'der' }, sigNew);
        }
      }
    } catch (e) { logf('verify threw ' + e.message); ok = false; }
    if (!ok) { logf('net conn: bad rekey'); close('bad_rekey'); return; }
    if (closed) return;
    try {
      await ops.offerPeerNext(sha256(newSpki).toString('hex'));
    } catch (e) {
      logf('net conn: offerPeerNext failed: ' + (e && e.message));
      close('rekey_failed');
      return;
    }
    sendRaw(T.REKEY_ACK, { mac: b64(hmac(exporter, 'rekey-ack', sha256(newSpki))) });
  }

  function onRekeyAck(j) {
    const st = rekeyState;
    if (!st) return;
    const got = fromB64(j.mac);
    if (!got || !macEqual(got, hmac(exporter, 'rekey-ack', sha256(st.newSpki)))) {
      st.reject(new Error('bad rekey ack'));
      return;
    }
    st.resolve(true);
  }

  function onFrame(f) {
    switch (f.type) {
      case T.APP: onApp(f.payload); break;
      case T.PING: onPing(f.json); break;
      case T.PONG: onPong(f.json); break;
      case T.REKEY: onRekey(f.json).catch(() => close('internal')); break;
      case T.REKEY_ACK: onRekeyAck(f.json); break;
      case T.CLOSE: closeFromPeer(typeof f.json.reason === 'string' ? f.json.reason.slice(0, 64) : 'peer'); break;
      default: break;
    }
  }

  const decoder = frame.createDecoder(onFrame, (err) => {
    logf('net conn: protocol error: ' + (err && err.message));
    close('protocol');
  });

  function onData(chunk) {
    try { decoder.push(chunk); } catch { close('protocol'); }
  }
  function onSocketError(err) {
    logf('net conn: socket error: ' + (err && err.message));
    if (emitter.listenerCount('error') > 0) { try { emitter.emit('error', err); } catch { /* listener threw */ } }
    finish('error');
  }
  function onSocketClose() { finish(closeReason || 'socket'); }
  socket.on('data', onData);
  socket.on('error', onSocketError);
  socket.on('close', onSocketClose);
  socket.on('end', () => finish('end'));

  function finish(reason, fromPeer = false) {
    if (closed) return;
    closed = true;
    closeReason = reason;
    peerClosed = fromPeer === true;
    for (const [n, p] of pings) { clearTimeout(p.timer); p.resolve(false); pings.delete(n); }
    if (rekeyState) rekeyState.reject(new Error('connection closed'));
    try { stream.push(null); } catch { /* ignore */ }
    try { socket.destroy(); } catch { /* ignore */ }
    emitter.emit('close', reason, { fromPeer: peerClosed });
  }

  function closeFromPeer(reason) {
    if (closed) return;
    finish(reason, true);
  }

  function close(reason = 'closed') {
    if (closed) return;
    closed = true;
    closeReason = reason;
    for (const [n, p] of pings) { clearTimeout(p.timer); p.resolve(false); pings.delete(n); }
    if (rekeyState) rekeyState.reject(new Error('connection closed'));
    try { stream.push(null); } catch { /* ignore */ }
    try {
      if (!socket.destroyed && socket.writable) {
        socket.end(frame.encode(T.CLOSE, { reason: String(reason).slice(0, 64) }));
        const t = setTimeout(() => { try { socket.destroy(); } catch { /* ignore */ } }, 500);
        if (t.unref) t.unref();
        socket.once('close', () => clearTimeout(t));
        socket.once('finish', () => { setTimeout(() => { try { socket.destroy(); } catch { /* ignore */ } }, 100).unref(); });
      } else {
        socket.destroy();
      }
    } catch { try { socket.destroy(); } catch { /* ignore */ } }
    emitter.emit('close', reason, { fromPeer: false });
  }

  /** Same close as close(reason); resolves true once the CLOSE frame is written (socket 'finish'), false when already closed, not
   *  writable, or timeoutMs passed first. Never rejects; never waits longer than timeoutMs. */
  function closeFlushed(reason = 'closed', timeoutMs = 2000) {
    if (closed) return Promise.resolve(false);
    const writable = !socket.destroyed && socket.writable;
    if (!writable) { close(reason); return Promise.resolve(false); }
    return new Promise((resolve) => {
      let timer = null;
      let settled = false;
      const settle = (v) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { socket.removeListener('finish', onFinish); socket.removeListener('close', onGone); } catch { /* ignore */ }
        resolve(v);
      };
      const onFinish = () => settle(true);
      const onGone = () => settle(false);
      const ms = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 2000;
      timer = setTimeout(() => settle(false), ms);
      if (timer.unref) timer.unref();
      try { socket.once('finish', onFinish); socket.once('close', onGone); } catch { /* ignore */ }
      try { close(reason); } catch { settle(false); }
    });
  }

  function ping(timeoutMs = 2000) {
    if (closed) return Promise.resolve(false);
    const n = b64(crypto.randomBytes(16));
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pings.delete(n); resolve(false); }, timeoutMs);
      if (timer.unref) timer.unref();
      pings.set(n, { resolve, timer });
      if (!sendRaw(T.PING, { n })) { pings.delete(n); clearTimeout(timer); resolve(false); }
    });
  }

  async function rekey(timeoutMs = rekeyTimeoutMs) {
    if (closed) throw new Error('connection closed');
    if (rekeyState) throw new Error('rekey already in progress');
    const st = { newSpki: null, resolve: null, reject: null, timer: null };
    const done = new Promise((resolve, reject) => { st.resolve = resolve; st.reject = reject; });
    done.catch(() => {}); // never an unhandled rejection
    rekeyState = st;
    let began = false;
    try {
      const begun = await ops.beginReplace();
      began = true;
      st.newSpki = Buffer.from(begun.spki);
      const data = rekeyData(st.newSpki);
      const sigOld = await ops.signCurrent(data);
      const sigNew = await ops.signNext(data);
      st.timer = setTimeout(() => st.reject(new Error('rekey timeout')), timeoutMs);
      if (st.timer.unref) st.timer.unref();
      if (!sendRaw(T.REKEY, { spki: b64(st.newSpki), sigOld: b64(sigOld), sigNew: b64(sigNew) })) throw new Error('connection closed');
      await done;
      clearTimeout(st.timer);
      await ops.finishReplace();
      return true;
    } catch (e) {
      clearTimeout(st.timer);
      if (began) { try { await ops.abortReplace(); } catch { /* ignore */ } }
      throw e;
    } finally {
      if (rekeyState === st) rekeyState = null;
    }
  }

  Object.defineProperties(emitter, {
    stream: { value: stream, enumerable: true },
    linkId: { value: linkId, enumerable: true },
    role: { value: role, enumerable: true },
    epoch: { value: epoch, enumerable: true },
    openedAt: { value: openedAt, enumerable: true },
    remoteAddress: { value: remoteAddress, enumerable: true },
    closed: { get() { return closed; }, enumerable: true },
    closeReason: { get() { return closeReason; }, enumerable: true },
    closedByPeer: { get() { return peerClosed; }, enumerable: true },
    closeFlushed: { value: closeFlushed },
    exporter: { value: Buffer.from(exporter), enumerable: true },
    ping: { value: ping },
    rekey: { value: rekey },
    close: { value: close },
  });
  return emitter;
}

module.exports = { createConn };
