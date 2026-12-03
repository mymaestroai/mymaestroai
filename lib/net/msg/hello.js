'use strict';

const crypto = require('crypto');

const VERSIONS = [1];
const VERSION_FLOOR = 1;
const CAPS = ['agents1', 'status1', 'follow1', 'models1', 'models2', 'workers1', 'files1', 'events1', 'actions1', 'stream1'];
const PHASE_CAPS = ['agents1', 'status1', 'follow1', 'models1', 'models2'];
const KINDS = ['install', 'device', 'station'];
const INSTALL_FORBIDDEN_CAPS = ['events1', 'actions1'];

const ID_RE = /^[0-9a-f]{32}$/;
const H_RE = /^[0-9a-f]{64}$/;
const K_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function isId(v) { return typeof v === 'string' && ID_RE.test(v); }
function isH(v) { return typeof v === 'string' && H_RE.test(v); }
function isN(v) { return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER; }
function isK(v) { return typeof v === 'string' && K_RE.test(v); }

function fail(code, message, why) {
  const e = new Error(message);
  e.code = code;
  if (why !== undefined) e.why = why;
  return e;
}
function badHello(msg) { return fail('bad_hello', 'bad_hello: ' + msg); }
function close(why) { return fail('close', 'close: ' + why, why); }

function randomId() {
  return crypto.randomBytes(16).toString('hex');
}

function buildHello({ link, role, snapshot, caps, nonce }) {
  const s = snapshot || {};
  const body = {
    link,
    role,
    versions: VERSIONS.slice(),
    caps: Array.isArray(caps) ? caps.slice() : caps,
    nonce,
    tx: s.tx,
    first: s.first,
    next: s.next,
  };
  if (s.rx != null) body.rx = s.rx;
  body.ack = s.rx != null ? s.ack : 0;
  body.reset = s.reset;
  return body;
}

const REQUIRED_KEYS = ['link', 'role', 'versions', 'caps', 'nonce', 'tx', 'first', 'next', 'ack', 'reset'];

function validateHello(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw badHello('not an object');
  const proto = Object.getPrototypeOf(body);
  if (proto !== Object.prototype && proto !== null) throw badHello('not a plain object');
  const keys = Object.keys(body);
  const allowed = new Set(REQUIRED_KEYS.concat(['rx']));
  for (const k of keys) if (!allowed.has(k)) throw badHello('unexpected key');
  for (const k of REQUIRED_KEYS) if (!Object.prototype.hasOwnProperty.call(body, k)) throw badHello('missing key ' + k);
  if (!isId(body.link)) throw badHello('link');
  if (body.role !== 'dialer' && body.role !== 'listener') throw badHello('role');
  if (!Array.isArray(body.versions) || body.versions.length < 1 || body.versions.length > 8) throw badHello('versions');
  for (const v of body.versions) if (!isN(v)) throw badHello('versions entry');
  if (new Set(body.versions).size !== body.versions.length) throw badHello('versions duplicate');
  if (!Array.isArray(body.caps) || body.caps.length > 32) throw badHello('caps');
  for (const c of body.caps) if (!isK(c)) throw badHello('caps entry');
  if (new Set(body.caps).size !== body.caps.length) throw badHello('caps duplicate');
  if (!isId(body.nonce)) throw badHello('nonce');
  if (!isId(body.tx)) throw badHello('tx');
  if (!isN(body.first) || body.first < 1) throw badHello('first');
  if (!isN(body.next) || body.next < 1) throw badHello('next');
  if (body.first > body.next) throw badHello('first > next');
  const hasRx = Object.prototype.hasOwnProperty.call(body, 'rx');
  if (hasRx && !isId(body.rx)) throw badHello('rx');
  if (!isN(body.ack)) throw badHello('ack');
  if (!hasRx && body.ack !== 0) throw badHello('ack without rx');
  if (typeof body.reset !== 'boolean') throw badHello('reset');
  return body;
}

function negotiate({ local, peer }) {
  if (!local || !peer) throw close('missing hello');
  if (!KINDS.includes(local.kind)) throw close('unknown kind');
  if (peer.link !== local.link) throw close('link mismatch');
  if (peer.role === local.role) throw close('same role');
  const peerVersions = Array.isArray(peer.versions) ? peer.versions : [];
  const localVersions = Array.isArray(local.versions) ? local.versions : [];
  const floor = isN(local.floor) ? local.floor : VERSION_FLOOR;
  const common = localVersions.filter((v) => peerVersions.includes(v) && isN(v) && v >= floor);
  if (common.length === 0) throw close('no common version');
  const version = Math.max.apply(null, common);
  const peerCaps = Array.isArray(peer.caps) ? peer.caps : [];
  const localCaps = Array.isArray(local.caps) ? local.caps : [];
  let caps = CAPS.filter((c) => localCaps.includes(c) && peerCaps.includes(c));
  if (local.kind === 'install') caps = caps.filter((c) => !INSTALL_FORBIDDEN_CAPS.includes(c));
  return { version, caps };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function toBytes(b, name) {
  if (Buffer.isBuffer(b)) return b;
  if (b instanceof Uint8Array) return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  throw new TypeError(name + ' must be bytes');
}

function checkExporter(exporter) {
  if (!Buffer.isBuffer(exporter) || exporter.length !== 32) throw new TypeError('exporter must be a 32-byte Buffer');
}

function readyProof({ exporter, role, dialerHelloBytes, listenerHelloBytes }) {
  checkExporter(exporter);
  if (typeof role !== 'string' || role.length === 0 || !/^[\x01-\x7f]+$/.test(role)) throw new TypeError('role');
  const data = Buffer.concat([
    Buffer.from(role, 'ascii'),
    Buffer.from([0]),
    sha256(toBytes(dialerHelloBytes, 'dialerHelloBytes')),
    sha256(toBytes(listenerHelloBytes, 'listenerHelloBytes')),
  ]);
  return crypto.createHmac('sha256', exporter).update(data).digest('hex');
}

function hexEqual(a, b) {
  if (!isH(a) || !isH(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function verifyReady({ exporter, localRole, peerProof, localProof, dialerHelloBytes, listenerHelloBytes }) {
  try {
    if (!isH(peerProof)) return false;
    if (localRole !== 'dialer' && localRole !== 'listener') return false;
    if (isH(localProof) && hexEqual(peerProof, localProof)) return false;
    const peerRole = localRole === 'dialer' ? 'listener' : 'dialer';
    const expected = readyProof({ exporter, role: peerRole, dialerHelloBytes, listenerHelloBytes });
    return hexEqual(peerProof, expected);
  } catch (e) {
    return false;
  }
}

function pongProof(exporter, token) {
  checkExporter(exporter);
  if (typeof token !== 'string') throw new TypeError('token');
  return crypto.createHmac('sha256', exporter).update(Buffer.from('pong:' + token, 'ascii')).digest('hex');
}

function verifyPong(exporter, token, proof) {
  try {
    if (!isH(proof)) return false;
    return hexEqual(proof, pongProof(exporter, token));
  } catch (e) {
    return false;
  }
}

function decideResume({ local, peerHello, persisted }) {
  const p = persisted || {};
  const issued = Array.isArray(p.issuedEpochs) ? p.issuedEpochs : [];
  const watermark = isN(p.peerAckWatermark) ? p.peerAckWatermark : 0;
  const lastPeerTx = p.lastPeerTx == null ? null : p.lastPeerTx;
  const pendingPeerTx = p.pendingPeerTx == null ? null : p.pendingPeerTx;
  const pendingOwnTx = p.pendingOwnTx == null ? null : p.pendingOwnTx;
  const peerHasRx = peerHello.rx != null;

  // a (epochs recorded as pending in the agreed reset round are valid: the peer may have applied ours before the cut)
  if (peerHasRx && !issued.includes(peerHello.rx) && peerHello.rx !== pendingOwnTx) {
    return { action: 'needs-confirm', why: 'peer names an epoch we never issued' };
  }
  // b
  if (peerHasRx && peerHello.rx === local.tx && peerHello.ack < watermark) {
    return { action: 'needs-confirm', why: 'peer ack regressed' };
  }
  // b2: the peer once acknowledged our current epoch but now names none and does not ask for a reset: it lost its journal
  // (a deleted or restored database) and would otherwise take the pristine path and dispatch frames it already admitted
  if (!peerHasRx && watermark > 0 && peerHello.reset !== true) {
    return { action: 'needs-confirm', why: 'peer lost its receive history without a reset' };
  }
  // c
  if (lastPeerTx !== null && peerHello.tx !== lastPeerTx && local.rx === lastPeerTx &&
      peerHello.reset !== true && peerHello.tx !== pendingPeerTx) {
    return { action: 'needs-confirm', why: 'peer epoch went backwards or changed without reset' };
  }
  // d
  if (local.reset === true || peerHello.reset === true) {
    return { action: 'reset', why: 'reset requested' };
  }
  // e
  const ourRxNull = local.rx == null;
  const okEpochOurs = (!ourRxNull && local.rx === peerHello.tx) ||
    (local.pristine === true && ourRxNull && peerHello.first === 1);
  const ourAck = ourRxNull ? 0 : local.ack;
  const okOurs = okEpochOurs && isN(ourAck) && peerHello.first - 1 <= ourAck && ourAck < peerHello.next;
  // f
  const okEpochPeer = (peerHasRx && peerHello.rx === local.tx) || (!peerHasRx && local.first === 1);
  const okPeer = okEpochPeer && peerHello.first !== undefined && local.first - 1 <= peerHello.ack && peerHello.ack < local.next;
  // g
  if (okOurs && okPeer) return { action: 'resume', why: 'epochs and watermarks agree' };
  return { action: 'reset', why: 'gap or epoch mismatch' };
}

function createResetCounter({ now } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const WINDOW = 3600000;
  let stamps = [];
  function prune() {
    const t = clock();
    stamps = stamps.filter((s) => t - s < WINDOW);
  }
  return {
    note() { prune(); stamps.push(clock()); },
    count() { prune(); return stamps.length; },
    isFlagged() { prune(); return stamps.length >= 4; },
  };
}

module.exports = {
  VERSIONS, VERSION_FLOOR, CAPS, PHASE_CAPS, KINDS, INSTALL_FORBIDDEN_CAPS,
  randomId, buildHello, validateHello, negotiate,
  readyProof, verifyReady, pongProof, verifyPong,
  decideResume, createResetCounter,
};
