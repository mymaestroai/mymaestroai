'use strict';
// MyMaestroNet pairing: the exchange that makes a link (design: "Pairing protocol").
//
//   listener side (L): the owner opens a window (up to 10 minutes). A pairing listener runs on the chosen addresses with a pending
//                      key, the invite lines `mmnet://host:port/CODE` are handed out. CPace responder.
//   dialer side (D):   redeem(invite): connects, CPace initiator.
//   Messages: newline-delimited JSON, each at most 16 KiB.
//     D->L pair_start {n, Ya}   L->D pair_answer {Yb, tag}   D->L pair_confirm {tag}   (CPace; a wrong code ends here)
//     D->L names {sealed}       L->D names {sealed}           (sealed {name} / {name, kind}, AES-256-GCM under the session key)
//     both then show the same fingerprint (a party in the middle makes two different ones) and wait for their owner:
//     either side confirmed {sealed {role, fp}}, then L commits (onActivate, record, keys, pin), sends linked {sealed {linkId, route}},
//     D commits the same way and sends done. Any failure drops the pending keys and writes nothing.
//   One pairing at a time on this hub (a window or a redeem).
//
// createPairing({ keys, links, getTargets, log, now, onActivate, limits, selfName, interfaces, guard, onLinked })
//   open({ minutes, addresses, kind, name })  -> Promise<{ windowId, code, invites, expiresAt }>
//   redeem({ invite, name, kind })            -> Promise<status>   (the exchange goes on in the background)
//   status() / confirm({ exchangeId, fingerprint }) / cancel() / stop()
//   confirm names the exchange and the fingerprint the owner saw (both from status()); anything else is refused as 'stale'.
//   cancel() and stop() end whatever runs AND make an open() or redeem() still waiting on a slow step end itself ('cancelled').

const crypto = require('node:crypto');
const addr = require('./addr');
const codeLib = require('./pairing/code');
const session = require('./pairing/session');
const fpLib = require('./pairing/fingerprint');
const { createPairListener } = require('./listener');
const { connectPair } = require('./dialer');

const MAX_LINE = 16 * 1024;
const KINDS = ['install', 'device', 'station'];
const LIMITS = {
  maxMinutes: 10,
  failTotal: 5,          // wrong codes in failWindowMs: pairing pauses
  failGroup: 3,          // wrong codes from one address group: that group is refused for the rest of the window
  failWindowMs: 15 * 60 * 1000,
  firstMs: 10000,        // a connection must send its first message within this
  stepMs: 15000,         // every network step of the exchange
  listener: {},          // limits and timeouts handed to the pairing listener (tests)
  listenerTimeouts: {},
};

const MESSAGES = {
  busy: 'A pairing is already going on. Finish or cancel it first.',
  paused: 'Pairing is paused after too many wrong codes. Try again in a few minutes.',
  off: 'MyMaestroNet is off.',
  'needs-confirm': 'This copy of the hub must first be confirmed as the live one.',
  bad_kind: 'The kind must be install, device or station.',
  bad_name: 'The name must be 1 to 80 characters.',
  bad_invite: 'That is not a pairing invite.',
  loopback_invite: 'This link points at the computer it is pasted into. On the other computer, open Add a link and copy one of its lines that says Same home network or Over Tailscale.',
  bad_addresses: 'The addresses are not valid.',
  no_address: 'There is no address to wait on for the pairing.',
  not_ready: 'There is nothing to confirm right now.',
  stale: 'That pairing is no longer the one on screen. Look at the fingerprint again.',
  connect_failed: 'The other side could not be reached.',
  wrong_code: 'The code is not right.',
  closed: 'The other side ended the pairing.',
  cancelled_by_peer: 'The other side cancelled.',
  timeout: 'The other side took too long.',
  expired: 'The pairing window ended.',
  too_long: 'The other side sent a message that is too long.',
  bad_message: 'The other side sent something that does not belong in a pairing.',
  fingerprint_mismatch: 'The two sides do not show the same fingerprint.',
  activate_failed: 'The link could not be set up.',
  commit_failed: 'The link could not be saved.',
  link_id: 'The link could not be saved under the agreed name.',
  cancelled: 'Cancelled.',
};

function perr(code, message) { return Object.assign(new Error(message || MESSAGES[code] || code), { code }); }
// Off in the product. The test machines of this module pair over 127.0.0.x and switch it on in their own process.
const loopbackInvitesAllowed = () => process.env.MMNET_ALLOW_LOOPBACK_INVITE === '1';
const quiet = (fn) => { try { return fn(); } catch { return undefined; } };
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const hex = (b) => Buffer.from(b).toString('hex');

function spkiOfSocket(sock) {
  try { return sock.getPeerX509Certificate().publicKey.export({ type: 'spki', format: 'der' }); } catch { return null; }
}
function exporterOf(sock) {
  try { const e = sock.exportKeyingMaterial(32, session.EXPORTER_LABEL); return e && e.length === 32 ? Buffer.from(e) : null; } catch { return null; }
}

/** Newline-delimited JSON on a socket; a line over 16 KiB or not a JSON object calls onProblem. */
function attachLines(sock, onMsg, onProblem) {
  let pending = Buffer.alloc(0);
  let dead = false;
  const bad = (why) => { if (!dead) { dead = true; onProblem(why); } };
  sock.on('data', (chunk) => {
    if (dead) return;
    pending = Buffer.concat([pending, chunk]);
    let i;
    while (!dead && (i = pending.indexOf(0x0a)) !== -1) {
      const line = pending.subarray(0, i);
      pending = pending.subarray(i + 1);
      if (line.length > MAX_LINE) return bad('too_long');
      if (line.length === 0) continue;
      let msg;
      try { msg = JSON.parse(line.toString('utf8')); } catch { return bad('bad_message'); }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') return bad('bad_message');
      onMsg(msg);
    }
    if (!dead && pending.length > MAX_LINE) bad('too_long');
  });
}
function send(sock, obj) {
  const text = JSON.stringify(obj);
  if (Buffer.byteLength(text) > MAX_LINE) throw perr('too_long');
  if (!sock || sock.destroyed) throw perr('closed');
  sock.write(text + '\n');
}
/** A last message (optional); the socket is closed once what was written is out, and at the latest after a short wait. */
function bye(sock, obj) {
  if (!sock || sock.destroyed || sock._mmByeDone) return;
  sock._mmByeDone = true;
  try { if (obj) sock.write(JSON.stringify(obj) + '\n'); } catch { /* gone */ }
  const t = setTimeout(() => quiet(() => sock.destroy()), 400);
  if (t.unref) t.unref();
  quiet(() => sock.end(() => { clearTimeout(t); quiet(() => sock.destroy()); }));
}
/** A message on a socket that is closed right after by closeRun / endAttempt. */
function tell(sock, obj) { try { if (sock && !sock.destroyed && !sock._mmByeDone) sock.write(JSON.stringify(obj) + '\n'); } catch { /* gone */ } }

// Controls that hide or reorder text: C1 controls, bidi controls, zero-width characters.
const INVISIBLE = /[\u0080-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
const INVISIBLE_ONE = new RegExp(INVISIBLE.source);   // for .test: a /g regex keeps lastIndex between calls
/** A name: what our own owner types is refused when it holds such characters (strip: false); a name the peer sends has them
 *  taken out (strip: true). ASCII controls are always refused. */
function cleanName(v, { required = false, strip = false } = {}) {
  if (v === undefined || v === null || v === '') { if (required) throw perr('bad_name'); return ''; }
  if (typeof v !== 'string') throw perr('bad_name');
  const s = (strip ? v.replace(INVISIBLE, '') : v).trim();
  if ((required && !s) || s.length > 80 || /[\u0000-\u001f]/.test(s) || (!strip && INVISIBLE_ONE.test(s))) throw perr('bad_name');
  return s;
}
/** The name this side sends: selfName is a string or a function; empty or a throw falls back to 'Another Maestro'. */
function resolveSelfName(selfName) {
  let v;
  try { v = typeof selfName === 'function' ? selfName() : selfName; } catch { v = ''; }
  return typeof v === 'string' && v.trim() ? v : 'Another Maestro';
}
const hostPort = (host, port) => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

function createPairing({
  keys, links, getTargets, log = () => {}, now = Date.now, onActivate, limits = {}, selfName = 'Another Maestro',
  interfaces, guard, onLinked, connect = connectPair, listen = createPairListener,
  linkPort = () => addr.DEFAULT_PORT,   // the port the link listener of this side runs on (the dialer stores the invite host with it)
} = {}) {
  if (!keys) throw new Error('createPairing: keys is required');
  if (!links) throw new Error('createPairing: links is required');
  const L = { ...LIMITS, ...limits };
  const say = (m) => quiet(() => log(`[mmnet] ${m}`));

  let cur = { state: 'idle', role: null };   // what status() shows (kept after the end, until the next pairing starts)
  let run = null;                            // the window or the redeem in progress
  let starting = false;                      // open() or redeem() between its checks and its run
  let failures = [];                         // [{ at }] wrong codes, newest last
  let pausedUntil = 0;
  let generation = 0;                        // bumped by cancel() and stop(): an open() or redeem() that took an older number ends itself

  const prune = () => { const t = now() - L.failWindowMs; failures = failures.filter((f) => f.at > t); };
  const isPaused = () => pausedUntil > now();

  function status() {
    const s = { state: cur.state, role: cur.role };
    if (cur.state === 'paused' && !isPaused()) s.state = 'idle';
    if (s.state === 'compare' || s.state === 'waiting-peer') { s.fingerprint = cur.fingerprint; if (cur.exchangeId) s.exchangeId = cur.exchangeId; }
    for (const k of ['peerName', 'kind', 'linkId', 'expiresAt', 'error', 'reason', 'windowId']) if (cur[k] !== undefined && cur[k] !== null) s[k] = cur[k];
    if (cur.role === 'listener') { prune(); s.failures = failures.length; }
    if (s.state === 'paused') s.pausedUntil = pausedUntil;
    if (s.state === 'compare' || s.state === 'waiting-peer') s.selfName = sentName(xOf(run));   // the name this side sent (or will send) for this exchange
    if (run && run.peerConfirmed && (s.state === 'compare' || s.state === 'waiting-peer')) s.peerConfirmed = true;
    return s;
  }

  const xOf = (r) => (r ? (r.role === 'listener' ? r.att : r) : null);   // the exchange object (confirm() does the same)
  /** The name for one exchange: resolved once per exchange object and reused for the sealed 'names' message and status(). */
  function sentName(x) { if (!x) return resolveSelfName(selfName); if (typeof x.sentName !== 'string') x.sentName = resolveSelfName(selfName); return x.sentName; }

  function checkGuard() {
    if (typeof guard === 'function') { const why = guard(); if (why) throw perr(why === true ? 'off' : String(why)); }
  }
  const busy = () => starting || !!run;

  // ───────────── ending ─────────────

  function setCur(patch) { cur = { ...cur, ...patch }; }

  /** Ends a run: timers, sockets, the listener, the pending key (unless it became a link key). Returns a promise (the listener closing). */
  function closeRun(r, state, reason) {
    if (!r || r.closed) return Promise.resolve();
    r.closed = true;
    for (const k of ['windowTimer', 'overallTimer']) if (r[k]) { clearTimeout(r[k]); r[k] = null; }
    if (r.att) endAttempt(r, r.att);
    if (r.sock) bye(r.sock);
    if (r.sess) quiet(() => r.sess.destroy());
    if (!r.adopted) quiet(() => keys.dropPending(r.pairId));
    if (run === r) run = null;
    const patch = { state, fingerprint: undefined, exchangeId: undefined };
    if (reason) { patch.reason = reason; patch.error = MESSAGES[reason] || reason; }
    else { patch.reason = undefined; patch.error = undefined; }
    setCur(patch);
    return r.listener ? Promise.resolve(r.listener.stop()).catch(() => {}) : Promise.resolve();
  }

  function endAttempt(w, att) {
    if (att.done) return;
    att.done = true;
    for (const k of ['timer']) if (att[k]) { clearTimeout(att[k]); att[k] = null; }
    quiet(() => att.release && att.release());
    bye(att.sock);
    quiet(() => att.sess.destroy());
    if (w.att === att) w.att = null;
  }

  function countFailure(w, group) {
    failures.push({ at: now() });
    prune();
    const n = (w.groupFails.get(group) || 0) + 1;
    w.groupFails.set(group, n);
    if (n >= L.failGroup) w.blocked.add(group);
    if (failures.length >= L.failTotal) {
      pausedUntil = now() + L.failWindowMs;
      failures = [];
      say('pairing paused after too many wrong codes');
      return true;
    }
    return false;
  }

  /** A listener-side attempt ends without a link. The window stays open for another try, unless it paused or the link was already written. */
  function failAttempt(w, att, reason, { count = false } = {}) {
    if (att.done) return;
    const committing = att.step === 'linking';
    if (att.linkId) rollbackLink(att.linkId);
    endAttempt(w, att);
    if (w.closed) return;
    if (committing) { closeRun(w, 'failed', reason); return; }
    const paused = count ? countFailure(w, att.group) : false;
    if (paused) { closeRun(w, 'paused', 'paused'); return; }
    setCur({ state: 'open', fingerprint: undefined, exchangeId: undefined, peerName: undefined, kind: undefined, reason, error: MESSAGES[reason] || reason });
    if (run === w) w.peerConfirmed = false;
  }

  function rollbackLink(linkId) {
    quiet(() => (typeof links.forget === 'function' ? links.forget(linkId) : links.remove(linkId)));
    quiet(() => keys.dropLink(linkId));
    return true;
  }

  // ───────────── the listener side ─────────────

  async function open({ minutes = 10, addresses = [], kind, name } = {}) {
    checkGuard();
    if (busy()) throw perr('busy');
    prune();
    if (isPaused()) throw perr('paused');
    if (!KINDS.includes(kind)) throw perr('bad_kind');
    const label = cleanName(name);
    if (!Array.isArray(addresses) || addresses.length > 16 || addresses.some((a) => typeof a !== 'string' || a.length > 300)) throw perr('bad_addresses');
    let mins = Number(minutes);
    if (!Number.isFinite(mins) || mins <= 0) mins = L.maxMinutes;
    mins = Math.min(mins, L.maxMinutes);
    starting = true;
    const gen = generation;   // taken before the first await
    const alive = () => gen === generation;
    let w = null;
    let pairId = null;
    let listener = null;
    try {
      const pend = await keys.newPending();
      pairId = pend.pairId;
      if (!alive()) throw perr('cancelled');
      const parsed = codeLib.parseCode(codeLib.generateCode().code);
      w = {
        role: 'listener', id: crypto.randomBytes(8).toString('hex'), pairId: pend.pairId, fp: pend.fp,
        code: parsed.code, number: parsed.pairingNumber, secret: parsed.secret,
        kind, name: label, expiresAt: now() + Math.round(mins * 60000),
        att: null, groupFails: new Map(), blocked: new Set(), closed: false, adopted: false,
      };
      let targets = (typeof getTargets === 'function' ? await getTargets(addresses) : addr.listenTargets(addresses, interfaces)) || [];
      if (!alive()) throw perr('cancelled');
      targets = targets.filter((t) => t && typeof t.host === 'string');
      if (!targets.length) throw perr('no_address');
      const start = async (list) => {
        const l = listen({ keys, pairId: w.pairId, targets: list, onSocket: (sock, info) => onPairSocket(w, sock, info), limits: L.listener, timeouts: L.listenerTimeouts, log });
        listener = l;
        await l.start();
        if (!alive()) throw perr('cancelled');
        return l;
      };
      listener = await start(targets);
      const bound = listener.ports();
      if (bound.length < targets.length) {
        // a target that did not bind (the usual one: the port of the link listener is taken) gets a free port instead
        const again = targets.map((t) => (bound.some((p) => p.address === t.host && (t.port === 0 || p.port === t.port)) ? t : { ...t, port: 0 }));
        await listener.stop();
        if (!alive()) { listener = null; throw perr('cancelled'); }
        listener = await start(again);
      }
      w.listener = listener;
      const boundPorts = listener.ports();
      const portOf = (host) => {
        const exact = boundPorts.find((p) => addr.normalizeAddress(p.address) === host);
        if (exact) return exact.port;
        const wild = boundPorts.find((p) => p.address === (host.includes(':') ? '::' : '0.0.0.0'));
        return wild ? wild.port : 0;
      };
      const inviteList = [];
      for (const { host, kind } of addr.inviteHosts(boundPorts.map((p) => p.address), interfaces)) {
        let line;
        try { line = addr.formatInvite({ host, port: portOf(host), code: w.code }); } catch { continue; }
        if (!inviteList.some((i) => i.line === line)) inviteList.push({ line, host, kind });
      }
      if (loopbackInvitesAllowed()) {
        // tests only: the test machines pair over 127.0.0.x, so the bound loopback addresses follow the real ones
        for (const p of boundPorts) {
          const host = addr.normalizeAddress(p.address);
          if (!host || host === '0.0.0.0' || !addr.isLoopbackHost(host)) continue;
          let line;
          try { line = addr.formatInvite({ host, port: p.port, code: w.code }); } catch { continue; }
          if (!inviteList.some((i) => i.line === line)) inviteList.push({ line, host, kind: 'other' });
        }
      }
      const invites = inviteList.map((i) => i.line);
      if (!invites.length) throw perr('no_address');
      if (!alive()) throw perr('cancelled');
      w.windowTimer = setTimeout(() => { w.windowTimer = null; onWindowEnd(w); }, Math.max(1, w.expiresAt - now()));
      if (w.windowTimer.unref) w.windowTimer.unref();
      run = w;
      cur = { state: 'open', role: 'listener', windowId: w.id, kind, expiresAt: w.expiresAt };
      say(`pairing window open (${invites.length} address(es))`);
      return { windowId: w.id, code: w.code, invites, inviteList, expiresAt: w.expiresAt };
    } catch (e) {
      if (w) w.closed = true;
      if (listener) await Promise.resolve().then(() => listener.stop()).catch(() => {});
      if (pairId) quiet(() => keys.dropPending(pairId));
      throw e;
    } finally { starting = false; }
  }

  function onWindowEnd(w) {
    if (w.closed) return;
    closeRun(w, w.att ? 'failed' : 'cancelled', 'expired');
  }

  function onPairSocket(w, sock, { address, group, release }) {
    const refuse = () => { quiet(release); quiet(() => sock.destroy()); };
    if (w.closed || run !== w || w.att || w.blocked.has(group) || isPaused()) return refuse();
    const peerSpki = spkiOfSocket(sock);
    const exporter = exporterOf(sock);
    if (!peerSpki || !exporter) return refuse();
    const peerFp = sha256(peerSpki);
    let sess;
    try { sess = session.listenerSide({ listenerFp: w.fp, dialerFp: peerFp, exporter, secret: w.secret }); } catch { return refuse(); }
    const att = { exchangeId: crypto.randomBytes(8).toString('hex'), sock, sess, group, address, release, peerFp, exporter, step: 'start', done: false, queue: Promise.resolve(), confirmedLocal: false, peerConfirmed: false, timer: null };
    w.att = att;
    w.peerConfirmed = false;
    setCur({ state: 'exchanging', error: undefined, reason: undefined, peerName: undefined });
    const arm = (ms, reason, count) => {
      if (att.timer) clearTimeout(att.timer);
      att.timer = setTimeout(() => { att.timer = null; failAttempt(w, att, reason, { count }); }, ms);
      if (att.timer.unref) att.timer.unref();
    };
    att.arm = arm;
    arm(L.firstMs, 'timeout', false);
    sock.on('error', () => {});
    sock.once('close', () => {
      if (att.done) return;
      // a close before the dialer's confirmation is a wrong code (or a probe); later it is a cancel
      if (att.step === 'start') return failAttempt(w, att, 'closed', { count: false });
      if (att.step === 'answered') return failAttempt(w, att, 'wrong_code', { count: true });
      if (att.step === 'linking') return failAttempt(w, att, 'closed');
      return failAttempt(w, att, 'cancelled_by_peer');
    });
    attachLines(sock, (msg) => {
      att.queue = att.queue.then(() => handleListener(w, att, msg)).catch((e) => {
        const code = e && e.code === 'confirm_failed' ? 'wrong_code' : (e && e.code);
        const wrong = att.step === 'start' || att.step === 'answered';
        failAttempt(w, att, MESSAGES[code] ? code : 'bad_message', { count: wrong });
      });
    }, (why) => failAttempt(w, att, why, { count: att.step === 'start' || att.step === 'answered' }));
  }

  async function handleListener(w, att, msg) {
    if (att.done || w.closed) return;
    if (msg.t === 'cancel') { failAttempt(w, att, 'cancelled_by_peer'); return; }
    switch (att.step) {
      case 'start': {
        if (msg.t !== 'pair_start') throw perr('bad_message');
        quiet(att.release);
        if (codeLib.parsePairingNumber(msg.n) !== w.number) throw perr('wrong_code');
        const ans = att.sess.answer({ Ya: msg.Ya });
        send(att.sock, { t: 'pair_answer', Yb: ans.Yb, tag: ans.tag });
        att.step = 'answered';
        att.arm(L.stepMs, 'timeout', true);
        return;
      }
      case 'answered': {
        if (msg.t !== 'pair_confirm') throw perr('bad_message');
        att.sess.confirm({ tag: msg.tag });
        send(att.sock, { t: 'names', sealed: att.sess.sealPayload({ name: sentName(att), kind: w.kind }) });
        att.step = 'confirmed';
        att.arm(L.stepMs, 'timeout', false);
        return;
      }
      case 'confirmed': {
        if (msg.t !== 'names') throw perr('bad_message');
        const p = att.sess.openPayloadJson(msg.sealed);
        att.peerName = cleanName(p && p.name, { strip: true });
        att.fingerprint = fpLib.displayFingerprint(fpLib.linkFingerprint(w.fp, att.peerFp, att.exporter));
        att.fpHex = hex(fpLib.linkFingerprint(w.fp, att.peerFp, att.exporter));
        att.step = 'compare';
        if (att.timer) { clearTimeout(att.timer); att.timer = null; }
        setCur({ state: 'compare', fingerprint: att.fingerprint, exchangeId: att.exchangeId, peerName: att.peerName || undefined, kind: w.kind });
        return;
      }
      case 'compare': {
        if (msg.t !== 'confirmed') throw perr('bad_message');
        checkConfirmed(att.sess, msg, 'dialer', att.fpHex);
        att.peerConfirmed = true;
        w.peerConfirmed = true;
        await maybeCommitListener(w, att);
        return;
      }
      case 'linking': {
        if (msg.t === 'failed') { failAttempt(w, att, 'closed'); return; }
        if (msg.t !== 'done') throw perr('bad_message');
        const linkId = att.linkId;
        if (att.timer) { clearTimeout(att.timer); att.timer = null; }
        w.adopted = true;
        await closeRun(w, 'linked');
        setCur({ linkId, peerName: att.peerName || undefined, kind: w.kind });
        say(`paired as listener (${linkId})`);
        quiet(() => onLinked && onLinked({ linkId, role: 'listener', peerName: att.peerName || '' }));
        return;
      }
      default: throw perr('bad_message');
    }
  }

  function checkConfirmed(sess, msg, role, fpHex) {
    const p = sess.openPayloadJson(msg.sealed);
    if (!p || p.role !== role) throw perr('bad_message');
    if (p.fp !== fpHex) throw perr('fingerprint_mismatch');
  }

  async function maybeCommitListener(w, att) {
    if (att.done || att.step !== 'compare' || !att.confirmedLocal || !att.peerConfirmed) return;
    att.step = 'linking';
    if (att.timer) { clearTimeout(att.timer); att.timer = null; }
    let linkId = `lk-${crypto.randomBytes(8).toString('hex')}`;
    const route = `m${crypto.randomBytes(16).toString('hex')}`;
    const peerName = att.peerName || '';
    let stage = 'activate_failed';
    try {
      if (typeof onActivate === 'function') await onActivate({ linkId, kind: w.kind, role: 'listener', peerName });
      if (att.done || w.closed) throw perr('closed');
      stage = 'commit_failed';
      const rec = links.create({ id: linkId, name: w.name || peerName || 'Another Maestro', kind: w.kind, role: 'listener', peerName, addresses: [], state: 'active', confirmedBy: att.confirmedBy });
      if (rec && typeof rec.id === 'string') linkId = rec.id;
      att.linkId = linkId;
      keys.adoptPending(w.pairId, linkId);
      w.adopted = true;
      keys.setPin(linkId, { peer: hex(att.peerFp), route });
      let port = addr.DEFAULT_PORT;
      try { const p = Number(linkPort()); if (Number.isInteger(p) && p > 0 && p < 65536) port = p; } catch { /* the default port */ }
      // port: the link listener's; windowPort: the port of the pairing socket this dialer reached (the dialer compares them)
      const windowPort = Number(att.sock.localPort);
      send(att.sock, { t: 'linked', sealed: att.sess.sealPayload({ linkId, route, port, ...(Number.isInteger(windowPort) && windowPort > 0 ? { windowPort } : {}) }) });
    } catch (e) {
      say(`pairing commit failed (${(e && e.code) || 'error'})`);
      if (att.linkId) rollbackLink(att.linkId);
      att.linkId = null;
      tell(att.sock, { t: 'failed' });
      await closeRun(w, 'failed', e && e.code === 'closed' ? 'closed' : stage);
      return;
    }
    att.arm(L.stepMs, 'timeout', false);
  }

  // ───────────── the dialer side ─────────────

  async function redeem({ invite, name } = {}) {
    checkGuard();
    if (busy()) throw perr('busy');
    const inv = addr.parseInvite(invite);
    if (!inv) throw perr('bad_invite');
    if (addr.isLoopbackHost(inv.host) && !loopbackInvitesAllowed()) throw perr('loopback_invite');
    const pc = codeLib.parseCode(inv.code);
    if (!pc) throw perr('bad_invite');
    const label = cleanName(name);
    starting = true;
    const gen = generation;   // taken before the first await
    const alive = () => gen === generation;
    let r = null;
    let pairId = null;
    try {
      const pend = await keys.newPending();
      pairId = pend.pairId;
      if (!alive()) throw perr('cancelled');
      r = {
        role: 'dialer', exchangeId: crypto.randomBytes(8).toString('hex'), pairId: pend.pairId, fp: pend.fp, host: inv.host, port: inv.port, name: label,
        step: 'connecting', closed: false, adopted: false, confirmedLocal: false, peerConfirmed: false, queue: Promise.resolve(), timer: null,
        expiresAt: now() + L.maxMinutes * 60000,
      };
      let sock;
      try { sock = await connect({ host: inv.host, port: inv.port, keys, pairId: r.pairId }); }
      catch (e) { if (!alive()) throw perr('cancelled'); throw perr('connect_failed'); }
      r.sock = sock;
      if (!alive()) { quiet(() => sock.destroy()); throw perr('cancelled'); }
      // a host name that resolved to this computer: judged by the address actually connected to, not by a second lookup
      if (!loopbackInvitesAllowed() && addr.isLoopbackHost(addr.peerAddress(sock))) { quiet(() => sock.destroy()); throw perr('loopback_invite'); }
      const peerSpki = spkiOfSocket(sock);
      const exporter = exporterOf(sock);
      if (!peerSpki || !exporter) { quiet(() => sock.destroy()); throw perr('connect_failed'); }
      r.peerFp = sha256(peerSpki);
      r.exporter = exporter;
      r.sess = session.dialerSide({ listenerFp: r.peerFp, dialerFp: r.fp, exporter, secret: pc.secret });
      const first = r.sess.start();
      run = r;
      cur = { state: 'exchanging', role: 'dialer', expiresAt: r.expiresAt };
      sock.on('error', () => {});
      sock.once('close', () => {
        if (r.closed || r.finishing) return;
        closeRun(r, 'failed', r.step === 'started' ? 'wrong_code' : 'closed');
      });
      attachLines(sock, (msg) => {
        r.queue = r.queue.then(() => handleDialer(r, msg)).catch((e) => dialerFail(r, e));
      }, (why) => dialerFail(r, perr(why)));
      r.overallTimer = setTimeout(() => { r.overallTimer = null; closeRun(r, 'failed', 'expired'); }, Math.max(1, r.expiresAt - now()));
      if (r.overallTimer.unref) r.overallTimer.unref();
      armDialer(r, L.stepMs);
      send(sock, { t: 'pair_start', n: pc.pairingNumber, Ya: first.Ya });
      r.step = 'started';
      return status();
    } catch (e) {
      const reason = e && MESSAGES[e.code] ? e.code : null;
      if (r && !r.closed) await closeRun(r, 'failed', reason || 'connect_failed');
      else if (r) quiet(() => keys.dropPending(r.pairId));
      else if (pairId) quiet(() => keys.dropPending(pairId));
      if (reason && r) cur = { state: 'failed', role: 'dialer', reason, error: MESSAGES[reason] };
      throw e;
    } finally { starting = false; }
  }

  function armDialer(r, ms) {
    if (r.timer) clearTimeout(r.timer);
    r.timer = setTimeout(() => { r.timer = null; closeRun(r, 'failed', 'timeout'); }, ms);
    if (r.timer.unref) r.timer.unref();
  }

  function dialerFail(r, e) {
    if (r.closed) return;
    const code = e && e.code;
    let reason = MESSAGES[code] ? code : 'bad_message';
    if (code === 'confirm_failed') reason = r.step === 'started' ? 'wrong_code' : 'bad_message';
    if (r.linkId) rollbackLink(r.linkId);
    if (r.step === 'linking' || r.step === 'compare') tell(r.sock, { t: 'failed' });
    closeRun(r, 'failed', reason);
  }

  async function handleDialer(r, msg) {
    if (r.closed) return;
    if (msg.t === 'cancel') { await closeRun(r, 'cancelled', 'cancelled_by_peer'); return; }
    switch (r.step) {
      case 'started': {
        if (msg.t !== 'pair_answer') throw perr('bad_message');
        const out = r.sess.answer({ Yb: msg.Yb, tag: msg.tag });   // confirm_failed: the code is wrong
        send(r.sock, { t: 'pair_confirm', tag: out.tag });
        // this install's own name; the label our owner typed (r.name) names the link on this side only and is never sent
        send(r.sock, { t: 'names', sealed: r.sess.sealPayload({ name: sentName(r) }) });
        r.step = 'confirmed';
        armDialer(r, L.stepMs);
        return;
      }
      case 'confirmed': {
        if (msg.t !== 'names') throw perr('bad_message');
        const p = r.sess.openPayloadJson(msg.sealed);
        if (!p || !KINDS.includes(p.kind)) throw perr('bad_message');
        r.kind = p.kind;
        r.peerName = cleanName(p.name, { strip: true });
        const f = fpLib.linkFingerprint(r.peerFp, r.fp, r.exporter);
        r.fingerprint = fpLib.displayFingerprint(f);
        r.fpHex = hex(f);
        r.step = 'compare';
        if (r.timer) { clearTimeout(r.timer); r.timer = null; }
        setCur({ state: 'compare', fingerprint: r.fingerprint, exchangeId: r.exchangeId, peerName: r.peerName || undefined, kind: r.kind });
        return;
      }
      case 'compare': {
        if (msg.t === 'confirmed') { checkConfirmed(r.sess, msg, 'listener', r.fpHex); r.peerConfirmed = true; return; }
        if (msg.t !== 'linked') throw perr('bad_message');
        if (!r.confirmedLocal || !r.peerConfirmed) throw perr('bad_message');
        r.step = 'linking';
        await commitDialer(r, msg);
        return;
      }
      default: throw perr('bad_message');
    }
  }

  async function commitDialer(r, msg) {
    const p = r.sess.openPayloadJson(msg.sealed);
    const linkId = p && p.linkId;
    const route = p && p.route;
    // the link listener's port; the pairing window may have used another one (its port was taken by the link listener)
    const linkPortGiven = p && Number.isInteger(p.port) && p.port > 0 && p.port < 65536 ? p.port : null;
    if (!linkPortGiven) throw perr('bad_message');
    // the address stored: exactly what this side dialed (it may be a forwarder) when the window ran on the link port, else the invite host with the link port
    const windowPort = p && Number.isInteger(p.windowPort) ? p.windowPort : null;
    const dialAddress = windowPort !== null && windowPort === linkPortGiven ? hostPort(r.host, r.port) : hostPort(r.host, linkPortGiven);
    if (typeof linkId !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(linkId) || typeof route !== 'string' || !/^m[0-9a-f]{32}$/.test(route)) throw perr('bad_message');
    r.finishing = true;
    let stage = 'activate_failed';
    try {
      if (typeof onActivate === 'function') await onActivate({ linkId, kind: r.kind, role: 'dialer', peerName: r.peerName || '' });
      if (r.closed) throw perr('closed');
      stage = 'commit_failed';
      const rec = links.create({ id: linkId, name: r.name || r.peerName || 'Another Maestro', kind: r.kind, role: 'dialer', peerName: r.peerName || '', addresses: [dialAddress], state: 'active', confirmedBy: r.confirmedBy });
      r.linkId = rec && rec.id;
      if (r.linkId !== linkId) throw perr('link_id');
      keys.adoptPending(r.pairId, linkId);
      r.adopted = true;
      keys.setPin(linkId, { peer: hex(r.peerFp), route });
    } catch (e) {
      say(`pairing commit failed (${(e && e.code) || 'error'})`);
      if (r.linkId) rollbackLink(r.linkId);
      if (r.adopted) quiet(() => keys.dropLink(linkId));
      r.linkId = null;
      tell(r.sock, { t: 'failed' });
      await closeRun(r, 'failed', e && (e.code === 'link_id' || e.code === 'closed') ? e.code : stage);
      return;
    }
    tell(r.sock, { t: 'done' });
    const { peerName, kind } = r;
    await closeRun(r, 'linked');
    setCur({ linkId, peerName: peerName || undefined, kind });
    say(`paired as dialer (${linkId})`);
    quiet(() => onLinked && onLinked({ linkId, role: 'dialer', peerName: peerName || '' }));
  }

  // ───────────── both sides ─────────────

  const plainFp = (v) => (typeof v === 'string' ? v.replace(/[\s-]/g, '').toUpperCase() : null);
  async function confirm({ exchangeId, fingerprint, confirmedBy } = {}) {
    const r = run;
    if (!r || cur.state !== 'compare') throw perr('not_ready');
    const att = r.role === 'listener' ? r.att : r;
    if (!att || att.step !== 'compare' || att.confirmedLocal) throw perr('not_ready');
    // the owner confirms THIS exchange with THIS fingerprint on screen; nothing goes to the peer otherwise
    // the fingerprint is required and must be this exchange's (each exchange has a new key on at least one side, so an older or
    // replaced exchange never has the same one); the exchange id, when the page sends it, must match too
    if (exchangeId !== undefined && exchangeId !== null && exchangeId !== att.exchangeId) throw perr('stale');
    const shown = plainFp(fingerprint);
    if (!shown || shown !== plainFp(att.fingerprint)) throw perr('stale');
    const sock = r.role === 'listener' ? att.sock : r.sock;
    const sess = att.sess || r.sess;
    send(sock, { t: 'confirmed', sealed: sess.sealPayload({ role: r.role === 'listener' ? 'listener' : 'dialer', fp: att.fpHex }) });
    att.confirmedLocal = true;
    att.confirmedBy = confirmedBy;   // the account that confirmed here: kept for the link's audit field
    setCur({ state: 'waiting-peer' });
    if (r.role === 'listener') {
      att.queue = att.queue.then(() => maybeCommitListener(r, att)).catch((e) => failAttempt(r, att, MESSAGES[e && e.code] ? e.code : 'commit_failed'));
      await att.queue;
    }
    return status();
  }

  async function cancel() {
    generation++;
    const r = run;
    if (!r) return status();
    const sock = r.role === 'listener' ? (r.att && r.att.sock) : r.sock;
    if (r.linkId) rollbackLink(r.linkId);
    if (r.att && r.att.linkId) rollbackLink(r.att.linkId);
    tell(sock, { t: 'cancel' });
    r.finishing = true;
    await closeRun(r, 'cancelled', 'cancelled');
    return status();
  }

  /** Like cancel(), for a shutdown: works with no window or redeem published yet (an open() or redeem() still waiting ends itself, 'cancelled'). */
  async function stop() { return cancel(); }

  return { open, redeem, status, confirm, cancel, stop };
}

module.exports = { createPairing, cleanName, resolveSelfName, LIMITS, MAX_LINE };
