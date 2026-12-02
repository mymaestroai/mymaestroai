'use strict';
// One authenticated message session over a paired stream: hello and ready proofs, resume or reset,
// stored (journaled) and unstored RPC frames, native control. Fail closed: anything unexpected closes
// the session with conn.close(reason) and no diagnostics on the wire. Frame bodies are never logged.
const crypto = require('crypto');
const frameMod = require('./frame');
const helloMod = require('./hello');

const HELLO_DEADLINE_MS = 5000;
const SYNC_DEADLINE_MS = 30000;
const IDLE_PING_MS = 10000;
const PONG_MS = 5000;
const ACK_TIMEOUT_MS = 5000;
const ACK_DELAY_MS = 50;
const ACK_EVERY = 8;
const UNSTORED_TIMEOUT_MS = 5000;
const TIMED_OUT_KEEP = 256;
const MAX_ACTIVE_RPCS = 32;
const MAX_UNACKED = 32;   // stored frames sent and not yet acknowledged (one more slot is kept for a cancellation)
// live (lane 2, unstored) deltas: queued bytes per task and in total, and how long the reader may stall (protocol "Admission and scheduling")
const LIVE_LIMITS = Object.freeze({ perTask: 256 * 1024, total: 1024 * 1024, stallMs: 30000 });
// send priority of a stored frame before its first transmission: cancellation, urgent, ordinary reliable work
const PRIO_CANCEL = 0, PRIO_URGENT = 1, PRIO_ORDINARY = 2;

const ID_RE = /^[0-9a-f]{32}$/;
const H_RE = /^[0-9a-f]{64}$/;
const K_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const isId = (v) => typeof v === 'string' && ID_RE.test(v);
const isH = (v) => typeof v === 'string' && H_RE.test(v);
const isN = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const exact = (o, keys) => isPlain(o) && Object.keys(o).length === keys.length &&
  keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));

const CODES = { unsupported: -32601, invalid_request: -32600, invalid_params: -32602, internal_error: -32603, outcome_unknown: -32007,
  integrity: -32009, result_too_large: -32011 };

/** True when the other side's strict parser accepts these body bytes (frame.parseStrict). */
function bodyParses(bytes) { try { frameMod.parseStrict(bytes); return true; } catch (_) { return false; } }

/** A body the strict parser refused, read leniently ONLY to find what it was (its id and whether it is a response). Nothing
 *  of it is dispatched or delivered. */
function laxShape(bytes) {
  let o;
  try { o = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch (_) { return { shape: 'invalid', id: null }; }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return { shape: 'invalid', id: null };
  const id = typeof o.id === 'string' && /^[0-9a-f]{32}$/.test(o.id) ? o.id : null;
  const hasMethod = typeof o.method === 'string';
  const isResp = !hasMethod && (Object.prototype.hasOwnProperty.call(o, 'result') || Object.prototype.hasOwnProperty.call(o, 'error'));
  return { shape: isResp ? 'response' : hasMethod ? (id ? 'request' : 'notification') : 'invalid', id };
}

/** A body the strict parser refused, parsed again with only the size limits lifted (string bytes, item counts): an object
 *  when the body is sound apart from its size, null when it is broken in its structure (protocol case 15: duplicate keys,
 *  nesting, UTF-8, surrogates, NaN). The whole body is checked, not only up to the first fault. */
function sizeOnlyBody(bytes) { try { return frameMod.parseStrict(bytes, { relaxSize: true }); } catch (_) { return null; } }

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function wireLink(linkId) {
  return crypto.createHash('sha256').update(Buffer.from('mmnet-link:' + String(linkId), 'ascii')).digest('hex').slice(0, 32);
}

function mkErr(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

// 'request' | 'notification' | 'response' | null
function rpcShape(body) {
  if (!isPlain(body) || body.jsonrpc !== '2.0') return null;
  const n = Object.keys(body).length;
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  if (has('method')) {
    if (typeof body.method !== 'string' || body.method.length === 0 || !isPlain(body.params)) return null;
    if (has('id')) return n === 4 && isId(body.id) ? 'request' : null;
    return n === 3 ? 'notification' : null;
  }
  if (!has('id') || !isId(body.id) || n !== 3) return null;
  if (has('result') && !has('error')) return isPlain(body.result) ? 'response' : null;
  if (has('error') && !has('result')) {
    const e = body.error;
    return exact(e, ['code', 'message']) && Number.isInteger(e.code) && typeof e.message === 'string' && K_RE.test(e.message)
      ? 'response' : null;
  }
  return null;
}

function createSession(opts) {
  const { conn, linkId, kind, role, journal, handler } = opts;
  if (role !== 'dialer' && role !== 'listener') throw new TypeError('role');
  if (!helloMod.KINDS.includes(kind)) throw new TypeError('kind');
  const monotonic = opts.monotonic || (() => performance.now());
  const now = opts.now || Date.now;
  const setTimer = opts.setTimer || setTimeout;
  const clearTimer = opts.clearTimer || clearTimeout;
  const resetCounter = opts.resetCounter || helloMod.createResetCounter({ now });
  // dispatches still running in this process, shared by every session of the link: a reconnect must not mistake one
  // for a crash (outcome_unknown), and its reply goes out on whichever session is current when it ends
  const inFlight = opts.inFlight || new Map();   // 'epoch:seq' -> Set of callbacks run once the reply is durable
  const randomId = helloMod.randomId;
  const liveLimits = Object.assign({}, LIVE_LIMITS, opts.liveLimits || {});
  const peerRole = role === 'dialer' ? 'listener' : 'dialer';

  let phase = 'init';
  let closed = false;
  let started = false;
  let readyAt = null;
  let lastPongMs = null;

  let decoder = null;
  let myHelloBytes = null, peerHelloBytes = null, peerHello = null, negotiated = null;
  let myProof = null, offeredCaps = null;
  let agreedEpoch = null;
  let resetRound = null, resetCause = 'reset requested';
  let sentSynced = false, peerSynced = null;
  let unacked = 0, lastAckSent = 0;
  let pingToken = null;
  let ackWatchBase = 0;

  const timers = new Set();
  let helloTimer = null, progressTimer = null, idleTimer = null, pongTimer = null, ackTimer = null, ackWatch = null;
  const pending = new Map(); // rpc id -> { resolve, reject, timer, stored, lane }
  const timedOut = new Set();
  const inboxMem = new Map(); // seq -> entry awaiting dispatch
  // stored frames waiting for their first transmission. They have no sequence number yet: the writer assigns it when it
  // pops the highest-priority one (cancel, urgent, ordinary; first in first out within a class).
  const outQueue = []; // { m, prio, onFail? }
  let pumpScheduled = false;
  const liveBytesByKey = new Map(); // task -> queued live bytes
  const liveCeased = new Set();     // tasks whose live deltas stopped for this connection (stalled reader)
  let liveBytes = 0, liveDropped = 0, liveTimer = null;
  let dispatching = false;
  let activeUnstored = 0;   // unstored requests being answered (at most MAX_ACTIVE_RPCS per link)

  const lanes = [[], [], [], []];
  let writing = false;

  function setT(fn, ms) {
    const t = setTimer(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  }
  function clearT(t) {
    if (t === null || t === undefined) return;
    timers.delete(t);
    clearTimer(t);
  }

  function logLine(msg) {
    try {
      if (typeof opts.log === 'function') opts.log(msg);
      else if (opts.log && typeof opts.log.info === 'function') opts.log.info(msg);
    } catch (_) { /* logging never breaks the session */ }
  }

  function ctx() {
    let generation;
    try { const j = journal.get(linkId); generation = j ? j.generation : undefined; } catch (_) { generation = undefined; }
    return { linkId, kind, generation, version: negotiated ? negotiated.version : undefined,
      caps: negotiated ? negotiated.caps.slice() : [], session: api };
  }

  function setPhase(p, why) {
    phase = p;
    try { if (opts.onPhase) opts.onPhase(p, why); } catch (_) { /* observer errors are ignored */ }
  }

  // ---- writer: one frame at a time, lane 0 first -------------------------------------------
  // Order at each frame boundary: native control, stored frames not yet sent (cancel, urgent, ordinary), then lanes 1 to 3.
  function pump() {
    if (writing || closed) return;
    let item = lanes[0].shift() || nextStored();
    for (let l = 1; l < 4 && !item; l++) item = lanes[l].shift();
    if (!item) return;
    if (item.live !== undefined) liveSent(item);
    writing = true;
    const after = () => { writing = false; pump(); };
    let ok;
    try { ok = conn.stream.write(item.bytes); } catch (_) { writing = false; close('transport'); return; }
    if (ok) setImmediate(after); else conn.stream.once('drain', () => setImmediate(after));
  }
  function enqueue(enc, front) {
    if (closed) return;
    const q = lanes[enc.frame.lane];
    if (front) q.unshift(enc); else q.push(enc);
    pump();
  }
  function sendEnc(spec, front) {
    let enc;
    try { enc = frameMod.encodeFrame(spec); } catch (e) {
      if (e && e.code === 'body_invalid') { logLine('frame not sent: its body would not parse'); return null; }   // that message only
      close('internal'); return null;
    }
    enqueue(enc, front);
    return enc;
  }
  function sendCtl(type, bodyObj, front) {
    return sendEnc({ lane: 0, type, id: randomId(), bodyObj }, front);
  }
  function sendUnstoredRpc(lane, bodyObj) {
    // a response whose body the other side would refuse goes out as result_too_large for that one request instead
    if (isPlain(bodyObj) && typeof bodyObj.id === 'string' && !bodyObj.method && !bodyParses(Buffer.from(JSON.stringify(bodyObj)))) {
      bodyObj = errorResponse(bodyObj.id, CODES.result_too_large, 'result_too_large');
    }
    return sendEnc({ lane, type: 'rpc', id: randomId(), bodyObj });
  }
  // a stored row (from journal.storeOutbound or outboundFrom): same id, lane, epoch, seq and body bytes
  function encodeRow(row) {
    let bytes = Buffer.from(row.body);
    if (!bodyParses(bytes)) {
      // A row stored before the sender checked its bodies (or by an older version): it would be refused by the other side's
      // strict parser and, before this fix, close the session and come back at every reconnect. It is rewritten in place
      // (same epoch, seq and id) into something that parses: a response becomes result_too_large for its request, anything
      // else a notification the other side refuses and acknowledges. An older peer never admitted the old bytes (its decoder
      // failed on them) and a current one acknowledges what it admits, so a rewritten row is only ever sent to a peer that has
      // no digest for it: no identity conflict.
      const lx = laxShape(bytes);
      const repl = lx.shape === 'response' && lx.id
        ? errorResponse(lx.id, CODES.result_too_large, 'result_too_large')
        : { jsonrpc: '2.0', method: 'x_maestro/dropped', params: {} };
      bytes = Buffer.from(JSON.stringify(repl));
      try {
        if (row.epoch !== undefined && typeof journal.replaceOutbound === 'function') {
          journal.replaceOutbound(linkId, row.epoch, row.seq, bytes, frameMod.contentDigest(row.type || 'rpc', row.lane, bytes));
        }
      } catch (_) { close('internal'); return null; }
      logLine('stored frame rewritten: its body would not parse');
      row = Object.assign({}, row, { body: bytes });
    }
    let enc;
    try {
      const bodyObj = JSON.parse(bytes.toString('utf8'));
      enc = frameMod.encodeFrame({ lane: row.lane, type: row.type, id: row.id, bodyObj, epoch: row.epoch, seq: row.seq });
    } catch (_) { close('internal'); return null; }
    if (!enc.bodyBytes.equals(bytes)) { close('internal'); return null; }
    return enc;
  }
  function sendRow(row) {   // a retransmission: keeps its sequence number
    if (closed) return;
    const enc = encodeRow(row);
    if (enc) enqueue(enc);
  }

  // First transmission of a stored frame: the sequence number is assigned here, in send-priority order (case 119).
  function queueStored(m, prio, onFail) {
    outQueue.push({ m, prio, onFail });
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => { pumpScheduled = false; pump(); });   // frames queued in the same turn are ordered by class
  }
  function nextStored() {
    if (outQueue.length === 0) return null;
    let best = 0;
    for (let i = 1; i < outQueue.length; i++) if (outQueue[i].prio < outQueue[best].prio) best = i;
    const it = outQueue[best];
    let loc;
    try {
      loc = journal.storeOutbound(linkId, it.m, { urgent: it.m.lane === 0 });
    } catch (e) {
      if (e && e.code === 'window_full') return null;   // waits for an ack
      outQueue.splice(best, 1);
      if (it.onFail) it.onFail(e); else close('internal');
      return null;
    }
    outQueue.splice(best, 1);
    const enc = encodeRow({ id: it.m.id, lane: it.m.lane, type: 'rpc', body: it.m.bodyBytes, epoch: loc.epoch, seq: loc.seq });
    if (!enc) return null;
    armAckWatch();
    if (typeof it.m.onStored === 'function') { try { it.m.onStored(); } catch (_) { /* marking only */ } }
    return enc;
  }

  // ---- timers -------------------------------------------------------------------------------
  function armProgress() {
    clearT(progressTimer);
    progressTimer = setT(() => close('sync_timeout'), SYNC_DEADLINE_MS);
  }
  function armIdle() {
    if (closed || (phase !== 'ready' && phase !== 'reconciling')) return;
    clearT(idleTimer);
    idleTimer = null;
    if (pingToken !== null) return;
    idleTimer = setT(onIdle, IDLE_PING_MS);
  }
  function onIdle() {
    idleTimer = null;
    if (closed || pingToken !== null) return;
    pingToken = randomId();
    sendCtl('ping', { token: pingToken });
    pongTimer = setT(() => close('pong_timeout'), PONG_MS);
  }
  function outstandingRows() {
    const j = journal.get(linkId);
    return j ? { out: j.next - 1 > j.peer_ack, ack: j.peer_ack } : { out: false, ack: 0 };
  }
  function armAckWatch() {
    if (closed || ackWatch !== null || (phase !== 'ready' && phase !== 'reconciling')) return;
    const s = outstandingRows();
    if (!s.out) return;
    ackWatchBase = s.ack;
    ackWatch = setT(() => {
      ackWatch = null;
      const n = outstandingRows();
      if (n.out && n.ack === ackWatchBase) return close('ack_timeout');
      armAckWatch();
    }, ACK_TIMEOUT_MS);
  }

  // ---- close --------------------------------------------------------------------------------
  function close(reason) {
    if (closed) return;
    closed = true;
    const prior = phase;
    if (prior !== 'needs-confirm' && prior !== 'flagged') phase = 'closed';
    for (const t of Array.from(timers)) clearTimer(t);
    timers.clear();
    helloTimer = progressTimer = idleTimer = pongTimer = ackTimer = ackWatch = liveTimer = null;
    for (const l of lanes) l.length = 0;
    outQueue.length = 0;
    inboxMem.clear();
    for (const [, p] of pending) {
      try { p.reject(mkErr(p.stored ? 'outcome_unknown' : 'unavailable')); } catch (_) { /* ignore */ }
    }
    pending.clear();
    try { if (conn.stream && decoderListener) conn.stream.removeListener('data', decoderListener); } catch (_) { /* ignore */ }
    logLine('net session closed: ' + reason);
    try { if (started && handler.onClose) handler.onClose(ctx()); } catch (_) { /* handler errors are ignored */ }
    if (phase === 'closed') { try { if (opts.onPhase) opts.onPhase('closed', reason); } catch (_) { /* ignore */ } }
    try { conn.close(reason); } catch (_) { /* ignore */ }
  }

  // ---- start --------------------------------------------------------------------------------
  let decoderListener = null;
  function start() {
    if (started || closed) return;
    started = true;
    if (!Buffer.isBuffer(conn.exporter) || conn.exporter.length !== 32) return close('no_exporter');
    setPhase('hello');
    decoder = frameMod.createDecoder({
      onFrame: onRecord,
      onError: () => close('bad_frame'),
    });
    decoderListener = (chunk) => { if (!closed) decoder.push(chunk); };
    conn.stream.on('data', decoderListener);
    conn.stream.on('error', () => close('transport'));
    conn.stream.on('end', () => close('transport'));
    conn.stream.on('close', () => close('transport'));
    if (typeof conn.on === 'function') conn.on('close', () => close('transport'));
    helloTimer = setT(() => close('hello_timeout'), HELLO_DEADLINE_MS);

    try {
      if (!journal.get(linkId)) { // lost state on an active link: never the pristine path
        journal.activate(linkId);
        journal.markResetPending(linkId, { lost: true });
      }
      offeredCaps = helloMod.PHASE_CAPS.filter((c) => !(kind === 'install' && helloMod.INSTALL_FORBIDDEN_CAPS.includes(c)));
      const snap = journal.snapshot(linkId);
      lastAckSent = snap.ack;
      const body = helloMod.buildHello({ link: wireLink(linkId), role, snapshot: snap, caps: offeredCaps, nonce: randomId() });
      const enc = sendEnc({ lane: 0, type: 'hello', id: randomId(), bodyObj: body });
      if (enc) myHelloBytes = enc.bodyBytes;
    } catch (_) { close('internal'); }
  }

  function onRecord(rec) {
    if (closed) return;
    let d;
    try { d = frameMod.decodeFrame(rec); } catch (_) { return close('bad_frame'); }
    armIdle();
    try { route(d); } catch (_) { close('internal'); }
  }

  function route(d) {
    if (closed) return;
    if (phase === 'hello') return routeHello(d);
    if (phase === 'resetting') return routeResetting(d);
    if (phase === 'reconciling' || phase === 'ready') return routeLive(d);
  }

  // ---- hello and ready ----------------------------------------------------------------------
  function handleStop(d) {
    try { if (opts.onStop) opts.onStop(); } catch (_) { /* the stop is honoured regardless */ }
    // one reserved slot: an unsent 'stopped' is replaced by the one for the latest stop, so stops never pile up behind
    // a blocked writer (protocol "Lanes and scheduling", case 76)
    const q0 = lanes[0];
    for (let i = q0.length - 1; i >= 0; i--) if (q0[i].frame.type === 'stopped') q0.splice(i, 1);
    sendCtl('stopped', { request: d.frame.id }, true);
  }

  function routeHello(d) {
    const type = d.frame.type;
    if (type === 'stop') return handleStop(d);
    if (!peerHello) {
      if (type !== 'hello') return close('pre_ready');
      return onPeerHello(d);
    }
    if (type === 'hello') return close('hello_twice');
    if (type !== 'ready') return close('pre_ready');
    return onPeerReady(d);
  }

  function onPeerHello(d) {
    let body, neg;
    try { body = helloMod.validateHello(d.body); } catch (_) { return close('bad_hello'); }
    try {
      neg = helloMod.negotiate({
        local: { link: wireLink(linkId), role, versions: [1], floor: 1, caps: offeredCaps, kind },
        peer: body,
      });
    } catch (e) { return close((e && e.why) || 'negotiate'); }
    peerHello = body;
    peerHelloBytes = d.bodyBytes;
    negotiated = neg;
    const dialerBytes = role === 'dialer' ? myHelloBytes : peerHelloBytes;
    const listenerBytes = role === 'dialer' ? peerHelloBytes : myHelloBytes;
    myProof = helloMod.readyProof({ exporter: conn.exporter, role, dialerHelloBytes: dialerBytes, listenerHelloBytes: listenerBytes });
    sendCtl('ready', { version: neg.version, proof: myProof });
  }

  function onPeerReady(d) {
    const b = d.body;
    if (!exact(b, ['version', 'proof']) || !isN(b.version) || !isH(b.proof)) return close('bad_ready');
    if (b.version !== negotiated.version) return close('bad_version');
    const dialerBytes = role === 'dialer' ? myHelloBytes : peerHelloBytes;
    const listenerBytes = role === 'dialer' ? peerHelloBytes : myHelloBytes;
    const ok = helloMod.verifyReady({
      exporter: conn.exporter, localRole: role, peerProof: b.proof, localProof: myProof,
      dialerHelloBytes: dialerBytes, listenerHelloBytes: listenerBytes,
    });
    if (!ok) return close('bad_proof');
    afterProofs();
  }

  function afterProofs() {
    clearT(helloTimer);
    helloTimer = null;
    const j = journal.get(linkId);
    const snap = journal.snapshot(linkId);
    let pendingPeerTx = null, pendingOwnTx = null;
    try {
      const pend = j.reset_json ? JSON.parse(j.reset_json) : {};
      pendingPeerTx = pend.peerTx || null;
      pendingOwnTx = (role === 'dialer' ? pend.dialTx : pend.listenTx) || null;   // proposed in the recorded round, maybe not applied
    } catch (_) { pendingPeerTx = null; pendingOwnTx = null; }
    const decision = helloMod.decideResume({
      local: snap,
      peerHello,
      persisted: {
        issuedEpochs: j.epochs.issued,
        peerAckWatermark: j.peer_ack,
        lastPeerTx: j.rx,
        pendingPeerTx,
        pendingOwnTx,
      },
    });
    if (peerHello.reset === true) {
      resetCounter.note();
      if (resetCounter.isFlagged()) {
        setPhase('flagged', 'reset rate');
        try { if (opts.onFlagged) opts.onFlagged('reset rate'); } catch (_) { /* ignore */ }
        return close('flagged');
      }
    }
    if (decision.action === 'needs-confirm') {
      setPhase('needs-confirm', decision.why);
      try { if (opts.onNeedsConfirm) opts.onNeedsConfirm(decision.why); } catch (_) { /* ignore */ }
      return close('needs_confirm');
    }
    if (decision.action === 'reset') return startReset(decision.why);
    if (decision.action === 'resume') return startReconcile();
    return close('internal');
  }

  // ---- reset round (only the dialer coordinates) --------------------------------------------
  function startReset(why) {
    resetCause = why === 'reset requested' ? 'reset requested' : 'gap';
    setPhase('resetting', why);
    armProgress();
    if (role !== 'dialer') return;
    const round = randomId(), dialTx = randomId(), listenTx = randomId();
    resetRound = { round, dialTx, listenTx, applied: false };
    journal.markResetPending(linkId, { round, dialTx, listenTx, peerTx: listenTx });
    sendCtl('reset_begin', { round, dialTx, listenTx });
  }

  function applyResetOnce(tx, rx) {
    if (journal.snapshot(linkId).tx !== tx) {
      journal.applyReset(linkId, { tx, rx, cause: resetCause });
      for (const it of outQueue.splice(0)) { try { if (it.onFail) it.onFail(mkErr('unavailable')); } catch (_) { /* ignore */ } }
      inboxMem.clear();
    }
    resetRound.applied = true;
    try { if (handler.onReset) handler.onReset(ctx()); } catch (_) { /* handler errors are ignored */ }
  }

  function routeResetting(d) {
    const { type } = d.frame, b = d.body;
    armProgress();
    switch (type) {
      case 'stop': return handleStop(d);
      case 'ping': return onPing(d);
      case 'pong': return onPong(d);
      case 'reset_begin': {
        if (role !== 'listener') return close('bad_reset');
        if (!exact(b, ['round', 'dialTx', 'listenTx']) || !isId(b.round) || !isId(b.dialTx) || !isId(b.listenTx) ||
            b.dialTx === b.listenTx) return close('bad_reset');
        if (resetRound && resetRound.round !== b.round) return close('bad_reset');
        if (!resetRound) {
          resetRound = { round: b.round, dialTx: b.dialTx, listenTx: b.listenTx, applied: false };
          journal.markResetPending(linkId, { round: b.round, dialTx: b.dialTx, listenTx: b.listenTx, peerTx: b.dialTx });
        } else if (resetRound.dialTx !== b.dialTx || resetRound.listenTx !== b.listenTx) return close('bad_reset');
        if (!resetRound.applied) applyResetOnce(b.listenTx, b.dialTx);
        return void sendCtl('reset_ok', { round: b.round });
      }
      case 'reset_ok': {
        if (role !== 'dialer' || !resetRound || !exact(b, ['round']) || b.round !== resetRound.round) return close('bad_reset');
        if (!resetRound.applied) applyResetOnce(resetRound.dialTx, resetRound.listenTx);
        return void sendCtl('reset_done', { round: b.round });
      }
      case 'reset_done': {
        if (role !== 'listener' || !resetRound || !resetRound.applied || !exact(b, ['round']) || b.round !== resetRound.round) {
          return close('bad_reset');
        }
        journal.clearResetPending(linkId);
        return void sendCtl('reset_end', { round: b.round });
      }
      case 'reset_end': {
        if (role !== 'dialer' || !resetRound || !resetRound.applied || !exact(b, ['round']) || b.round !== resetRound.round) {
          return close('bad_reset');
        }
        journal.clearResetPending(linkId);
        return close('reset_done');
      }
      default: return close('unexpected_type');
    }
  }

  // ---- reconcile ----------------------------------------------------------------------------
  function startReconcile() {
    setPhase('reconciling');
    agreedEpoch = peerHello.tx;
    const snap = journal.snapshot(linkId);
    if (peerHello.rx != null && peerHello.rx === snap.tx) {
      const r = journal.ackOutbound(linkId, snap.tx, peerHello.ack);
      if (!r.ok) return close('bad_ack');
    }
    armProgress();
    for (const row of journal.outboundFrom(linkId, peerHello.ack + 1)) sendRow(row);
    const s2 = journal.snapshot(linkId);
    sendCtl('synced', { tx: s2.tx, through: s2.next - 1 });
    sentSynced = true;
    armIdle();
    armAckWatch();
    maybeReady();
  }

  function onPeerSynced(d) {
    const b = d.body;
    if (phase !== 'reconciling' || peerSynced) return close('bad_synced');
    if (!exact(b, ['tx', 'through']) || !isId(b.tx) || !isN(b.through)) return close('bad_synced');
    if (b.tx !== agreedEpoch) return close('wrong_epoch');
    peerSynced = b;
    armProgress();
    maybeReady();
  }

  function maybeReady() {
    if (closed || phase !== 'reconciling' || !sentSynced || !peerSynced) return;
    if (journal.snapshot(linkId).ack < peerSynced.through) return;
    clearT(progressTimer);
    progressTimer = null;
    readyAt = now();
    setPhase('ready');
    try { if (handler.onReady) handler.onReady(ctx()); } catch (_) { /* handler errors are ignored */ }
    if (closed) return;
    recover();
    armIdle();
    armAckWatch();
    pumpDispatch();
  }

  // crash recovery: needs an optional journal.pendingInbound(linkId) listing undelivered inbox rows
  function recover() {
    if (typeof journal.pendingInbound !== 'function') return;
    let rows;
    try { rows = journal.pendingInbound(linkId); } catch (_) { return; }
    for (const row of rows || []) {
      if (row.epoch !== agreedEpoch) continue;
      if (row.decision === 'terminal' || row.decision === 'refused') {
        // a reply that was decided but may not have reached the outbox before the restart
        if (row.reply) sendStoredReply(row.lane, Buffer.from(row.reply), () => journal.setDecision(linkId, row.epoch, row.seq, 'answered'));
        else journal.setDecision(linkId, row.epoch, row.seq, 'answered');
      } else if (row.decision === 'dispatching' && inFlight.has(row.epoch + ':' + row.seq)) {
        // still running under an earlier session of this process: send its reply here once it is durable
        inFlight.get(row.epoch + ':' + row.seq).add(() => {
          if (closed) return;   // a later session picks the terminal row up in its own recover()
          let cur;
          try { cur = (journal.pendingInbound(linkId) || []).find((r) => r.epoch === row.epoch && r.seq === row.seq); } catch (_) { return; }
          if (cur && cur.decision === 'terminal' && cur.reply) sendStoredReply(row.lane, Buffer.from(cur.reply), () => journal.setDecision(linkId, row.epoch, row.seq, 'answered'));
        });
      } else if (row.decision === 'dispatching') {
        // crossed its dispatch boundary before the restart: never run again (outcome_unknown, case 23)
        const bytes = Buffer.from(JSON.stringify(errorResponse(row.id, CODES.outcome_unknown, 'outcome_unknown')));
        journal.setDecision(linkId, row.epoch, row.seq, 'unknown', bytes);
        sendStoredReply(row.lane, bytes, () => journal.setDecision(linkId, row.epoch, row.seq, 'answered'));
      } else if ((row.decision === 'admitted' || row.decision === 'notify') && !inboxMem.has(row.seq) && row.intent) {
        const e = { kind: row.decision === 'notify' ? 'notify' : 'rpc', epoch: row.epoch, seq: row.seq, id: row.id, lane: row.lane };
        e.cancel = e.kind === 'rpc' && e.lane === 0;
        if (e.kind === 'notify') {
          try { e.body = JSON.parse(Buffer.from(row.intent).toString('utf8')); } catch (_) { continue; }
        } else e.intent = Buffer.from(row.intent);
        inboxMem.set(row.seq, e);
      }
    }
  }

  // ---- live routing -------------------------------------------------------------------------
  function routeLive(d) {
    const { type } = d.frame;
    switch (type) {
      case 'rpc': return d.frame.epoch !== undefined ? onStoredRpc(d) : onUnstoredRpc(d);
      case 'synced': return onPeerSynced(d);
      case 'ack': return onAck(d);
      case 'gap': return onGap(d);
      case 'ping': return onPing(d);
      case 'pong': return onPong(d);
      case 'stop': return handleStop(d);
      case 'credit': case 'chunk': return onTransferFrame(d);
      case 'hello': case 'ready': return close('hello_again');
      default: return close('unexpected_type');
    }
  }

  // Native credit (lane 0) and chunk (lane 3): never stored, never acknowledged. They go to handler.onCredit / handler.onChunk
  // (body, ctx); a returned credit body (the receiver's answer to a chunk, or to a credit) is sent back at once. Only while ready,
  // only when files1 or models1 was negotiated and the handler takes them; anything else is unexpected and closes.
  function onTransferFrame(d) {
    const { type } = d.frame;
    const fn = type === 'credit' ? handler.onCredit : handler.onChunk;
    if (phase !== 'ready') return close('pre_ready');
    if (typeof fn !== 'function' || !negotiated || !(negotiated.caps.includes('files1') || negotiated.caps.includes('models1'))) {
      return close('unexpected_type');
    }
    let out;
    try { out = fn.call(handler, d.body, ctx()); } catch (_) { logLine(type + ' handler failed'); return; }
    if (out && typeof out.then === 'function') {
      out.then((r) => { if (r && !closed) sendCredit(r); }, () => logLine(type + ' handler failed'));
    } else if (out) sendCredit(out);
  }

  // ---- stored admission ---------------------------------------------------------------------
  function onStoredRpc(d) {
    const { frame } = d;
    if (phase !== 'reconciling' && phase !== 'ready') return close('pre_ready');
    if (frame.epoch !== agreedEpoch) return close('wrong_epoch');
    // A stored RESPONSE refused by the strict parser only for its size (a string over 8192 bytes, too many items) is admitted
    // (and so acknowledged, never sent again) as refused, and fails its own request once: the session stays (decision 44).
    // Any other body the parser refuses (duplicate keys, bad nesting, bad UTF-8, lone surrogates, NaN: protocol case 15) is not
    // admitted and closes the session as before; a response among them still fails its request once first.
    const big = d.bodyError ? sizeOnlyBody(d.bodyBytes) : null;
    const bigId = big && rpcShape(big) === 'response' && isId(big.id) ? big.id : null;
    if (d.bodyError && !bigId) {
      const lax = laxShape(d.bodyBytes);
      if (lax.shape === 'response' && lax.id) failRequest(lax.id, 'integrity', true, frame.lane);
      return close('bad_frame');
    }
    const body = d.bodyError ? null : d.body;
    const shape = d.bodyError ? 'bad' : rpcShape(body);
    const lane = frame.lane;
    let capturedIntent = null;
    const decide = () => {
      if (shape === 'bad') {   // a size-refused response: acknowledged, nothing of it runs; its call keeps the outcome (restart-safe)
        const call = typeof journal.getCall === 'function' ? journal.getCall(bigId) : null;
        if (call && call.link_id === linkId && typeof journal.setCallError === 'function') journal.setCallError(bigId, 'result_too_large');
        return { decision: 'refused' };
      }
      if (shape === 'response') {
        // A reply to one of our SendMessage calls is saved with its call in the same transaction that admits (and so acks)
        // it: a restart before the calling route is stored loses nothing, and a failed write leaves the frame unacked so the
        // peer sends it again. recover() turns the saved reply into the route.
        const call = typeof journal.getCall === 'function' ? journal.getCall(body.id) : null;
        if (call && call.link_id === linkId && call.method === 'SendMessage' &&
            Object.prototype.hasOwnProperty.call(body, 'result') && isPlain(body.result)) {
          journal.setCallReply(body.id, body.result);
        } else if (call && call.link_id === linkId && Object.prototype.hasOwnProperty.call(body, 'error') && isPlain(body.error) &&
            typeof journal.setCallError === 'function') {
          // an error reply is kept with its call too: a restart before the caller settles it still settles it (recover)
          journal.setCallError(body.id, typeof body.error.message === 'string' && /^[a-z_]{1,32}$/.test(body.error.message) ? body.error.message : 'failed');
        }
        return { decision: 'terminal' };
      }
      if (shape === 'notification') {
        if (body.method !== 'x_maestro/tasks.update') return { decision: 'refused' };
        const cls = handler.classify(body.method);
        if (!cls || !cls.stored || cls.lane !== lane) return { decision: 'refused' };
        // same capability rule as a request: any of agents1 / models1 / workers1 (protocol: tasks.update is implicit with any task capability)
        if (typeof handler.capAllowed === 'function' && !handler.capAllowed(body.method, ctx().caps)) return { decision: 'refused' };
        return { decision: 'notify', intent: d.bodyBytes };
      }
      if (shape !== 'request' || body.id !== frame.id) {
        return { decision: 'refused', reply: Buffer.from(JSON.stringify(errorResponse(frame.id, CODES.invalid_request, 'invalid_request'))) };
      }
      const cls = handler.classify(body.method);
      if (!cls || !cls.stored) {
        return { decision: 'refused', reply: Buffer.from(JSON.stringify(errorResponse(frame.id, CODES.unsupported, 'unsupported'))) };
      }
      if (cls.lane !== lane) {
        return { decision: 'refused', reply: Buffer.from(JSON.stringify(errorResponse(frame.id, CODES.invalid_request, 'invalid_request'))) };
      }
      const a = handler.admitStored(body, ctx());
      capturedIntent = a.intent;
      return { decision: a.decision, intent: a.intent, reply: a.reply ? Buffer.from(JSON.stringify(a.reply)) : undefined };
    };
    let r;
    try {
      r = journal.admitInbound(linkId, { epoch: frame.epoch, seq: frame.seq, id: frame.id, lane, digest: d.digest }, decide);
    } catch (_) { return close('internal'); }
    switch (r.status) {
      case 'conflict': return close('identity_conflict');
      case 'wrong_epoch': return close('wrong_epoch');
      case 'out_of_window': return close('out_of_window');
      case 'below_watermark':
        try { journal.markResetPending(linkId, { gap: true }); } catch (_) { /* close anyway */ }
        return close('below_watermark');
      case 'history_full':   // the dedup history reached its limit: reset on the next hello, before any frame is lost (case 28)
        try { journal.markResetPending(linkId, { history: true }); } catch (_) { /* close anyway */ }
        return close('history_full');
      case 'duplicate': return sendAck(true);
      case 'admitted': break;
      default: return close('internal');
    }
    unacked++;
    if (phase === 'reconciling') armProgress();
    if (r.reply) sendStoredReply(lane, Buffer.from(r.reply), () => journal.setDecision(linkId, frame.epoch, frame.seq, 'answered'));
    if (r.decision === 'admitted' || r.decision === 'notify') {
      const e = { kind: r.decision === 'notify' ? 'notify' : 'rpc', epoch: frame.epoch, seq: frame.seq, id: frame.id, lane, started: false };
      e.cancel = e.kind === 'rpc' && lane === 0;   // lane 0 stored requests are CancelTask
      if (e.kind === 'notify') e.body = body; else e.intent = Buffer.from(capturedIntent || Buffer.alloc(0));
      inboxMem.set(frame.seq, e);
    }
    if (!r.contiguous) {
      const want = journal.missingFrom(linkId);
      if (want !== null && want !== undefined) sendCtl('gap', { epoch: agreedEpoch, want });
    }
    scheduleAck(lane);
    if (shape === 'response') deliverResponse(body, true, lane);
    if (shape === 'bad') failRequest(bigId, 'result_too_large', true, lane);
    pumpDispatch();
    if (phase !== 'ready') maybeReady();
  }

  function scheduleAck(lane) {
    if (lane === 0 || unacked >= ACK_EVERY) return sendAck(true);
    if (ackTimer === null) ackTimer = setT(() => { ackTimer = null; sendAck(false); }, ACK_DELAY_MS);
  }
  function sendAck(force) {
    if (closed) return;
    clearT(ackTimer);
    ackTimer = null;
    unacked = 0;
    const s = journal.snapshot(linkId);
    if (s.rx === null || s.rx === undefined) return;
    if (!force && s.ack === lastAckSent) return;
    lastAckSent = s.ack;
    sendCtl('ack', { epoch: s.rx, through: s.ack });
  }

  // ---- replies, stored and unstored ---------------------------------------------------------
  // A stored reply (or stored notification): its inbox row is marked 'answered' only once the reply is in the outbox, so a
  // restart before that re-sends it from the persisted reply (recover) instead of losing it.
  function safeReply(bodyBytes) {
    if (bodyParses(bodyBytes)) return bodyBytes;
    const lx = laxShape(bodyBytes);
    return lx.id ? Buffer.from(JSON.stringify(errorResponse(lx.id, CODES.result_too_large, 'result_too_large'))) : null;
  }
  function sendStoredReply(lane, bodyBytes, onStored) {
    bodyBytes = safeReply(bodyBytes);
    if (!bodyBytes) { logLine('stored frame not sent: its body would not parse'); return; }
    const m = { id: randomId(), lane, type: 'rpc', bodyBytes, digest: frameMod.contentDigest('rpc', lane, bodyBytes), onStored };
    queueStored(m, lane === 0 ? PRIO_CANCEL : PRIO_ORDINARY);
  }
  function normalizeResp(id, resp) {
    let out;
    if (isPlain(resp) && Object.prototype.hasOwnProperty.call(resp, 'error') && !Object.prototype.hasOwnProperty.call(resp, 'result')) {
      out = { jsonrpc: '2.0', id, error: resp.error };
    } else if (isPlain(resp) && Object.prototype.hasOwnProperty.call(resp, 'result') && !Object.prototype.hasOwnProperty.call(resp, 'error')) {
      out = { jsonrpc: '2.0', id, result: resp.result };
    } else out = errorResponse(id, CODES.internal_error, 'internal_error');
    try { JSON.stringify(out); } catch (_) { out = errorResponse(id, CODES.internal_error, 'internal_error'); }
    return out;
  }

  // ---- dispatch -----------------------------------------------------------------------------
  function pumpDispatch() {
    if (closed || (phase !== 'ready' && phase !== 'reconciling')) return;
    // CancelTask runs as soon as it is durably admitted: across a gap, before synced, beside a running dispatch (case 119)
    for (const e of Array.from(inboxMem.values())) {
      if (e.started || !e.cancel) continue;
      e.started = true;
      runEntry(e).then(() => { if (inboxMem.get(e.seq) === e) inboxMem.delete(e.seq); });
    }
    if (dispatching || phase !== 'ready') return;
    const ack = journal.snapshot(linkId).ack;
    let pick = null;
    for (const e of inboxMem.values()) if (!e.started && e.seq <= ack && (!pick || e.seq < pick.seq)) pick = e;
    if (!pick) return;
    pick.started = true;
    dispatching = true;
    runEntry(pick).then(() => {
      inboxMem.delete(pick.seq);
      dispatching = false;
      pumpDispatch();
    });
  }
  async function runEntry(e) {
    try {
      if (e.kind === 'notify') {
        try { if (handler.onNotification) handler.onNotification(e.body, ctx()); } catch (_) { /* ignore */ }
        journal.setDecision(linkId, e.epoch, e.seq, 'terminal');
        return;
      }
      const key = e.epoch + ':' + e.seq;
      inFlight.set(key, new Set());
      let waiters;
      try {
        journal.setDecision(linkId, e.epoch, e.seq, 'dispatching');
        let resp = null;
        try { resp = await handler.dispatch(e.intent, ctx()); } catch (_) { resp = null; }
        const bytes = safeReply(Buffer.from(JSON.stringify(normalizeResp(e.id, resp)))) ||
          Buffer.from(JSON.stringify(errorResponse(e.id, CODES.internal_error, 'internal_error')));
        journal.setDecision(linkId, e.epoch, e.seq, 'terminal', bytes);   // the reply is durable before it is queued
        if (!closed) sendStoredReply(e.lane, bytes, () => journal.setDecision(linkId, e.epoch, e.seq, 'answered'));
      } finally {
        waiters = inFlight.get(key);
        inFlight.delete(key);
      }
      for (const fn of waiters || []) { try { fn(); } catch (_) { /* ignore */ } }
    } catch (_) {
      close('internal');
    }
  }

  // ---- unstored frames ----------------------------------------------------------------------
  function onUnstoredRpc(d) {
    const { frame } = d;
    if (phase !== 'ready') return close('pre_ready');
    if (d.bodyError) {
      // an unstored response we cannot read fails its own request once; it is never admitted, and the session stays (decision
      // 44). Any other unreadable body closes the session as before (protocol case 15).
      const big = sizeOnlyBody(d.bodyBytes);
      if (big && rpcShape(big) === 'response' && isId(big.id)) return failRequest(big.id, 'result_too_large', false, frame.lane);
      // broken in its structure (protocol case 15): its request fails once if it can be named, and the session closes
      const lax = laxShape(d.bodyBytes);
      if (lax.shape === 'response' && lax.id) failRequest(lax.id, 'integrity', false, frame.lane);
      return close('bad_frame');
    }
    const body = d.body;
    const shape = rpcShape(body);
    const lane = frame.lane;
    if (shape === 'response') return deliverResponse(body, false, lane);
    if (shape === 'notification') {
      try { if (handler.onNotification) handler.onNotification(body, ctx()); } catch (_) { /* ignore */ }
      return;
    }
    if (shape !== 'request' || body.id !== frame.id) return close('bad_rpc');
    const cls = handler.classify(body.method);
    if (!cls) return void sendUnstoredRpc(lane, errorResponse(frame.id, CODES.unsupported, 'unsupported'));
    if (cls.stored || cls.lane !== lane) return void sendUnstoredRpc(lane, errorResponse(frame.id, CODES.invalid_request, 'invalid_request'));
    if (activeUnstored >= MAX_ACTIVE_RPCS) return void sendUnstoredRpc(lane, errorResponse(frame.id, -32003, 'busy'));
    activeUnstored++;
    (async () => {
      let resp = null;
      try { resp = await handler.handleUnstored(body, ctx()); } catch (_) { resp = null; }
      activeUnstored--;
      if (closed || phase !== 'ready') return;
      sendUnstoredRpc(lane, normalizeResp(frame.id, resp));
    })();
  }

  /** A response we could not read fails its request once with reason; an unknown id is dropped (never a close). */
  function failRequest(id, reason, stored, lane) {
    const body = errorResponse(id, CODES[reason] || CODES.internal_error, reason);
    if (pending.has(id) || stored) return deliverResponse(body, stored, lane);
  }
  function deliverResponse(body, stored, lane) {
    const p = pending.get(body.id);
    if (!p) {
      if (stored) {   // a stored reply to a request of an earlier session or before a restart: the caller side handles it
        try { if (handler.onLateResponse) handler.onLateResponse(body, ctx()); } catch (_) { /* ignore */ }
        return;
      }
      if (timedOut.has(body.id)) return;
      return close('unmatched_reply');
    }
    if (p.stored !== stored || p.lane !== lane) return close('unmatched_reply');
    pending.delete(body.id);
    clearT(p.timer);
    if (Object.prototype.hasOwnProperty.call(body, 'error')) {
      const e = mkErr(body.error.message);
      e.rpcCode = body.error.code;
      p.reject(e);
    } else p.resolve(body.result);
  }

  // ---- native control in reconciling/ready --------------------------------------------------
  function onAck(d) {
    const b = d.body;
    if (!exact(b, ['epoch', 'through']) || !isId(b.epoch) || !isN(b.through)) return close('bad_control');
    const before = journal.get(linkId).peer_ack;
    const r = journal.ackOutbound(linkId, b.epoch, b.through);
    if (!r || !r.ok) return close('bad_ack');
    if (journal.get(linkId).peer_ack > before) {
      clearT(ackWatch);
      ackWatch = null;
      armAckWatch();
      if (phase === 'reconciling') armProgress();
    }
    pump();   // the window may have opened
  }

  function onGap(d) {
    const b = d.body;
    if (!exact(b, ['epoch', 'want']) || !isId(b.epoch) || !isN(b.want) || b.want < 1) return close('bad_control');
    if (b.epoch !== journal.snapshot(linkId).tx) return close('wrong_epoch');
    const rows = journal.outboundFrom(linkId, b.want);
    if (rows.length === 0 || rows[0].seq !== b.want) {
      try { journal.markResetPending(linkId, { gap: true }); } catch (_) { /* close anyway */ }
      return close('gap_unavailable');
    }
    for (const row of rows) sendRow(row);
  }

  function onPing(d) {
    const b = d.body;
    if (!exact(b, ['token']) || !isId(b.token)) return close('bad_control');
    sendCtl('pong', { token: b.token, proof: helloMod.pongProof(conn.exporter, b.token) }, true);
  }

  function onPong(d) {
    const b = d.body;
    if (!exact(b, ['token', 'proof']) || !isId(b.token) || !isH(b.proof)) return close('bad_control');
    if (pingToken === null || b.token !== pingToken) return close('bad_pong');
    if (!helloMod.verifyPong(conn.exporter, b.token, b.proof)) return close('bad_pong');
    pingToken = null;
    clearT(pongTimer);
    pongTimer = null;
    lastPongMs = monotonic();
    armIdle();
  }

  // ---- outgoing requests --------------------------------------------------------------------
  function request(method, params, o) {
    const options = o || {};
    return new Promise((resolve, reject) => {
      if (closed || phase !== 'ready') return reject(mkErr('unavailable'));
      const lane = options.lane === undefined ? 1 : options.lane;
      if (typeof method !== 'string' || method.length === 0 || !isPlain(params) || ![0, 1, 2].includes(lane)) {
        return reject(mkErr('invalid_params'));
      }
      const id = options.id === undefined ? randomId() : options.id;
      if (!isId(id) || pending.has(id)) return reject(mkErr('invalid_params'));
      const bodyObj = { jsonrpc: '2.0', id, method, params };
      const stored = options.stored === true;
      const p = { resolve, reject, timer: null, stored, lane };
      if (!bodyParses(Buffer.from(JSON.stringify(bodyObj)))) return reject(mkErr('result_too_large'));   // nothing stored or sent
      try {
        if (stored) {
          // size check with the longest possible epoch/seq before anything is stored
          frameMod.encodeFrame({ lane, type: 'rpc', id, bodyObj, epoch: '0'.repeat(32), seq: Number.MAX_SAFE_INTEGER });
          const bodyBytes = Buffer.from(JSON.stringify(bodyObj));
          let used;
          try { const j = journal.get(linkId); used = j.next - 1 - j.peer_ack + outQueue.length; } catch (_) { return reject(mkErr('unavailable')); }
          if (used >= (lane === 0 ? MAX_UNACKED + 1 : MAX_UNACKED)) return reject(mkErr('busy'));
          pending.set(id, p);
          const prio = lane === 0 ? PRIO_CANCEL : options.priority === 'urgent' ? PRIO_URGENT : PRIO_ORDINARY;
          queueStored({ id, lane, type: 'rpc', bodyBytes, digest: frameMod.contentDigest('rpc', lane, bodyBytes) }, prio,
            (err) => { if (pending.delete(id)) reject(mkErr(err && err.code === 'unavailable' ? 'unavailable' : 'outcome_unknown')); });
        } else {
          const enc = frameMod.encodeFrame({ lane, type: 'rpc', id, bodyObj });
          const ms = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : UNSTORED_TIMEOUT_MS;
          pending.set(id, p);
          p.timer = setT(() => {
            if (!pending.delete(id)) return;
            timedOut.add(id);
            if (timedOut.size > TIMED_OUT_KEEP) timedOut.delete(timedOut.values().next().value);
            reject(mkErr('unavailable'));
          }, ms);
          enqueue(enc);
        }
      } catch (_) {
        pending.delete(id);
        clearT(p.timer);
        reject(mkErr('invalid_params'));
      }
    });
  }

  /** A stored notification (x_maestro/tasks.update state changes): journaled and acknowledged like a stored request. */
  function notifyStored(method, params, o) {
    if (closed || phase !== 'ready') return false;
    const lane = o && o.lane !== undefined ? o.lane : 1;
    if (typeof method !== 'string' || !method || !isPlain(params) || ![0, 1, 2].includes(lane)) return false;
    const bodyBytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method, params }));
    try { frameMod.encodeFrame({ lane, type: 'rpc', id: randomId(), bodyObj: JSON.parse(bodyBytes.toString('utf8')), epoch: '0'.repeat(32), seq: Number.MAX_SAFE_INTEGER }); } catch (_) { return false; }
    sendStoredReply(lane, bodyBytes);
    return true;
  }

  /** An unstored notification. With { lane: 2, live: <task id> } it is a live delta: bounded per task and in total while it waits
   *  for a slow reader, dropped under pressure, and stopped for that task once the reader stalled. Returns false when it was not queued. */
  function notify(method, params, o) {
    if (closed || phase !== 'ready') return false;
    const lane = o && o.lane !== undefined ? o.lane : 1;
    if (typeof method !== 'string' || !method || !isPlain(params) || ![0, 1, 2].includes(lane)) return false;
    const key = lane === 2 && o && o.live !== undefined ? String(o.live) : undefined;
    try {
      const enc = frameMod.encodeFrame({ lane, type: 'rpc', id: randomId(), bodyObj: { jsonrpc: '2.0', method, params } });
      if (key !== undefined) {
        const n = enc.bytes.length;
        if (liveCeased.has(key)) return false;
        if ((liveBytesByKey.get(key) || 0) + n > liveLimits.perTask || liveBytes + n > liveLimits.total) { liveDropped++; return false; }
        enc.live = key;
        liveBytes += n;
        liveBytesByKey.set(key, (liveBytesByKey.get(key) || 0) + n);
        if (liveTimer === null) armLiveStall();
      }
      enqueue(enc);
      return true;
    } catch (_) { return false; /* best effort */ }
  }

  // ---- live deltas: memory stays bounded for a stalled reader; the final result goes through the stored path ----
  function liveSent(item) {   // the writer took a live frame: it is no longer queued
    const n = item.bytes.length, left = (liveBytesByKey.get(item.live) || 0) - n;
    if (left > 0) liveBytesByKey.set(item.live, left); else liveBytesByKey.delete(item.live);
    liveBytes = Math.max(0, liveBytes - n);
    clearT(liveTimer);
    liveTimer = null;
    if (lanes[2].some((x) => x.live !== undefined)) armLiveStall();   // progress was made: the stall clock restarts
  }
  function armLiveStall() {
    liveTimer = setT(() => {
      liveTimer = null;
      // nothing live was written for stallMs: stop the deltas of every task waiting, drop what is queued
      lanes[2] = lanes[2].filter((x) => { if (x.live === undefined) return true; liveCeased.add(x.live); return false; });
      liveBytes = 0;
      liveBytesByKey.clear();
    }, liveLimits.stallMs);
  }

  // ---- file transfer frames: native, never stored, never acknowledged -----------------------------------
  const MAX_CHUNKS_QUEUED = 16;   // lane 3 chunks waiting to be written: the sender's credit window (2 transfers x 4) never reaches it
  /** A native credit on lane 0. Returns false when it was not queued (closed, not ready, or an invalid body). */
  function sendCredit(body) {
    if (closed || phase !== 'ready' || !frameMod.validCredit(body)) return false;
    return !!sendCtl('credit', body);
  }
  /** A native chunk on lane 3. Returns false when it was not queued (closed, not ready, invalid body, or too many chunks waiting). */
  function sendChunk(body) {
    if (closed || phase !== 'ready' || !frameMod.validChunk(body) || lanes[3].length >= MAX_CHUNKS_QUEUED) return false;
    return !!sendEnc({ lane: 3, type: 'chunk', id: randomId(), bodyObj: body });
  }

  function status() {
    let inboxGap = null;
    try { if (!closed) inboxGap = journal.missingFrom(linkId); } catch (_) { inboxGap = null; }
    return {
      phase, version: negotiated ? negotiated.version : undefined, caps: negotiated ? negotiated.caps.slice() : [],
      readyAt, lastPongMs, outstanding: pending.size, inboxGap,
      live: { bytes: liveBytes, dropped: liveDropped, ceased: liveCeased.size },
    };
  }

  const api = {
    start, request, notify, notifyStored, sendCredit, sendChunk, close, status,
    get phase() { return phase; },
    get generation() { try { const j = journal.get(linkId); return j ? j.generation : undefined; } catch (_) { return undefined; } },
    get version() { return negotiated ? negotiated.version : undefined; },
    get caps() { return negotiated ? negotiated.caps.slice() : []; },
  };
  return api;
}

module.exports = { createSession, wireLink };
