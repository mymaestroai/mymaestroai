'use strict';

// File transfer engine (protocol-v1 "File state and flow control"): receiver and sender halves for one link.
// Storage: table `transfers` in the link's msg journal database (better-sqlite3, opened by the caller with WAL / synchronous FULL)
// and files under `dir` (0700; files 0600). Receiver methods are synchronous; the sender is promise based.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CHUNK = 8192;
const WINDOW = 4;
const HEX32 = /^[0-9a-f]{32}$/;     // transfer ids and file ids
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_ACTIVE = 2;                            // active inbound transfers per generation
const MAX_OUT = 2;                               // active outbound sends per engine
const INACTIVITY_MS = 24 * 60 * 60 * 1000;       // partial with no progress
const MODEL_TTL_MS = 30 * 60 * 1000;             // published single-use model files
const STALL_MS = 30000;
const SWEEP_MS = 60000;
const UPLOAD_DEADLINE_MS = 600000;               // one send, from its start to the receiver's end: never longer
const METHOD = Object.freeze({
  begin: 'x_maestro/files.begin', resume: 'x_maestro/files.resume',
  end: 'x_maestro/files.end', abort: 'x_maestro/files.abort'
});

function fail(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const chunkCount = (size) => Math.ceil(size / CHUNK);
const isUint = (n) => Number.isSafeInteger(n) && n >= 0;

function validName(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\0') || Buffer.byteLength(name) > 255) return false;
  return true;
}

function fsyncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function createTransfers({ db, dir, now = Date.now, linkId, generation = 0, limits = {}, log, timers, stallMs = STALL_MS, sweepMs = SWEEP_MS, uploadDeadlineMs = UPLOAD_DEADLINE_MS, onExpire } = {}) {
  if (!db) throw fail('no_db', 'db required');
  if (!dir) throw fail('no_dir', 'dir required');
  if (!linkId) throw fail('no_link', 'linkId required');
  const fileMax = Number.isSafeInteger(limits.fileMax) ? limits.fileMax : 25000000;
  const linkQuota = Number.isSafeInteger(limits.linkQuota) ? limits.linkQuota : 128 * 1024 * 1024;
  const T = Object.assign({ setTimeout, clearTimeout, setInterval, clearInterval }, timers || {});
  const note = (...a) => { if (typeof log === 'function') { try { log(...a); } catch (_) { /* logging never breaks a transfer */ } } };

  // onExpire(transfer, name): the engine ended a transfer (or dropped an unclaimed model file) on its own: sweep, inactivity or boot
  const expired = (row) => { if (typeof onExpire === 'function') { try { onExpire(row.transfer, row.name); } catch (e) { note('transfer onExpire failed', e && e.code); } } };

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) { /* best effort */ }

  db.exec(`
    CREATE TABLE IF NOT EXISTS transfers(
      link_id TEXT NOT NULL, generation INTEGER NOT NULL, transfer TEXT NOT NULL, direction TEXT NOT NULL,
      name TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, next INTEGER NOT NULL,
      state TEXT NOT NULL, file_id TEXT, created INTEGER NOT NULL,
      granted INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(link_id, generation, transfer, direction));
    CREATE INDEX IF NOT EXISTS transfers_file ON transfers(link_id, file_id);`);
  {
    // databases created before credit tracking / inactivity expiry
    const cols = db.prepare('PRAGMA table_info(transfers)').all().map((c) => c.name);
    if (!cols.includes('granted')) db.exec('ALTER TABLE transfers ADD COLUMN granted INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('touched')) {
      db.exec('ALTER TABLE transfers ADD COLUMN touched INTEGER NOT NULL DEFAULT 0');
      db.exec('UPDATE transfers SET touched=created WHERE touched=0');
    }
  }

  const q = {
    get: db.prepare("SELECT * FROM transfers WHERE link_id=? AND generation=? AND transfer=? AND direction='in'"),
    insert: db.prepare("INSERT INTO transfers(link_id,generation,transfer,direction,name,size,sha256,next,state,file_id,created,granted,touched) VALUES(?,?,?,'in',?,?,?,0,'partial',NULL,?,?,?)"),
    setNext: db.prepare("UPDATE transfers SET next=?, granted=?, touched=? WHERE link_id=? AND generation=? AND transfer=? AND direction='in' AND state='partial'"),
    setState: db.prepare("UPDATE transfers SET state=?, file_id=COALESCE(?, file_id) WHERE link_id=? AND generation=? AND transfer=? AND direction='in'"),
    setGranted: db.prepare("UPDATE transfers SET granted=? WHERE link_id=? AND generation=? AND transfer=? AND direction='in' AND state='partial'"),
    touch: db.prepare("UPDATE transfers SET touched=? WHERE link_id=? AND generation=? AND transfer=? AND direction='in'"),
    stale: db.prepare("SELECT * FROM transfers WHERE link_id=? AND direction='in' AND state='partial' AND touched<=?"),
    modelOld: db.prepare("SELECT * FROM transfers WHERE link_id=? AND direction='in' AND state='published' AND name IN ('model-request','model-result') AND touched<=?"),
    delRow: db.prepare("DELETE FROM transfers WHERE link_id=? AND generation=? AND transfer=? AND direction='in'"),
    delAborted: db.prepare("DELETE FROM transfers WHERE link_id=? AND direction='in' AND state='aborted'"),
    active: db.prepare("SELECT COUNT(*) AS n FROM transfers WHERE link_id=? AND generation=? AND direction='in' AND state IN ('partial','publishing')"),
    used: db.prepare("SELECT COALESCE(SUM(size),0) AS n FROM transfers WHERE link_id=? AND state IN ('partial','publishing','published')"),
    nameOf: db.prepare("SELECT name FROM transfers WHERE link_id=? AND transfer=? AND direction='in' ORDER BY generation DESC LIMIT 1"),
    byFile: db.prepare("SELECT * FROM transfers WHERE link_id=? AND file_id=? AND direction='in'"),
    delFile: db.prepare("DELETE FROM transfers WHERE link_id=? AND file_id=? AND direction='in'"),
    unfinished: db.prepare("SELECT * FROM transfers WHERE link_id=? AND direction='in' AND state IN ('partial','publishing')")
  };

  const partPath = (gen, transfer) => path.join(dir, `p-${gen}-${transfer}.part`);
  const filePath = (fileId) => path.join(dir, fileId);
  const getRow = (transfer) => (typeof transfer === 'string' && HEX32.test(transfer) ? q.get.get(linkId, generation, transfer) : undefined);
  const unlink = (p) => { try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') note('transfer unlink failed', e.code); } };

  // the limit this receiver has granted is persisted in row.granted; it never shrinks except by an explicit rewind grant
  function raised(row) {
    const count = chunkCount(row.size);
    const next = Math.min(row.next, count);
    return Math.min(count, Math.max(row.granted, next + WINDOW));
  }
  const errCredit = (transfer, error) => ({ credit: { transfer, next: 0, limit: 0, error } });

  function dropPartial(row, state = 'aborted') {
    unlink(partPath(row.generation, row.transfer));
    q.setState.run(state, null, row.link_id, row.generation, row.transfer);
  }

  // ---------- receiver ----------

  function begin(p) {
    const { transfer, name, size, sha256 } = p || {};
    if (typeof transfer !== 'string' || !HEX32.test(transfer) || !validName(name) || !isUint(size) || typeof sha256 !== 'string' || !HEX64.test(sha256)) {
      return { error: 'invalid_params' };
    }
    const row = getRow(transfer);
    if (row) {
      if (row.name !== name || row.size !== size || row.sha256 !== sha256) return { error: 'invalid_params' };
      if (row.state === 'aborted') return { error: 'denied' };
      return { transfer, chunkBytes: CHUNK, next: row.state === 'partial' ? row.next : chunkCount(size) };
    }
    if (size > fileMax) return { error: 'file_too_large' };
    sweep();
    if (q.active.get(linkId, generation).n >= MAX_ACTIVE) return { error: 'busy' };
    if (q.used.get(linkId).n + size > linkQuota) return { error: 'quota' };
    // reserve first (row), then touch the disk
    const t = now();
    q.insert.run(linkId, generation, transfer, name, size, sha256, t, Math.min(WINDOW, chunkCount(size)), t);
    try {
      const fd = fs.openSync(partPath(generation, transfer), 'w', 0o600);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (e) {
      q.setState.run('aborted', null, linkId, generation, transfer);
      note('transfer begin failed', e.code);
      return { error: 'storage' };
    }
    return { transfer, chunkBytes: CHUNK, next: 0 };
  }

  function chunk(p) {
    const { transfer, index, sha256, data } = p || {};
    const row = getRow(transfer);
    if (!row || row.state !== 'partial') return errCredit(transfer, 'invalid_params');
    const kill = (error) => { dropPartial(row); return errCredit(transfer, error); };
    const count = chunkCount(row.size);
    if (!isUint(index) || typeof sha256 !== 'string' || !HEX64.test(sha256) || typeof data !== 'string') return kill('invalid_params');
    // a stale in-flight chunk after a rewind is ignored: no credit change, no kill
    if (index < row.next) return { ignored: true, credit: { transfer, next: row.next, limit: row.granted } };
    // overrun, excess credit (beyond the granted limit) or out of order (only the next index is accepted)
    if (index >= count || index >= row.granted || index > row.next) return kill('invalid_params');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data) return kill('integrity');
    const expect = index === count - 1 ? row.size - index * CHUNK : CHUNK;
    if (bytes.length > expect) return kill('invalid_params');
    if (bytes.length !== expect || sha256Hex(bytes) !== sha256) return kill('integrity');
    try {
      const fd = fs.openSync(partPath(generation, transfer), 'r+');
      try {
        fs.writeSync(fd, bytes, 0, bytes.length, index * CHUNK);
        fs.fsyncSync(fd);          // data is durable before the verified prefix advances
      } finally { fs.closeSync(fd); }
    } catch (e) {
      note('transfer write failed', e.code);
      return kill('storage');
    }
    const next = index + 1;
    const limit = raised(Object.assign({}, row, { next }));
    q.setNext.run(next, limit, now(), linkId, generation, transfer);
    return { credit: { transfer, next, limit } };
  }

  function resume(p) {
    const { transfer, sha256 } = p || {};
    const row = getRow(transfer);
    if (!row || row.state === 'aborted' || (sha256 !== undefined && sha256 !== row.sha256)) return { error: 'invalid_params' };
    if (row.state !== 'partial') return { next: chunkCount(row.size), chunkBytes: CHUNK };
    // truncate any uncommitted tail beyond the verified prefix
    try {
      const keep = Math.min(row.next * CHUNK, row.size);
      const fd = fs.openSync(partPath(generation, transfer), 'r+');
      try { fs.ftruncateSync(fd, keep); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (e) {
      note('transfer resume failed', e.code);
      dropPartial(row);
      return { error: 'storage' };
    }
    return { next: row.next, chunkBytes: CHUNK };
  }

  // grant(transfer) -> current credit {transfer,next,limit}; grant(transfer,{rewind:true}) sets limit = next+min(4,remaining) and marks rewind
  function grant(transfer, opts) {
    const row = getRow(transfer);
    if (!row) return { transfer, next: 0, limit: 0, error: 'invalid_params' };
    if (row.state === 'aborted') return { transfer, next: 0, limit: 0, error: 'denied' };
    if (row.state !== 'partial') return { transfer, next: chunkCount(row.size), limit: chunkCount(row.size) };
    const count = chunkCount(row.size);
    const next = Math.min(row.next, count);
    const rewind = !!(opts && opts.rewind);
    const limit = rewind ? next + Math.min(WINDOW, count - next) : raised(row);
    if (limit !== row.granted) q.setGranted.run(limit, linkId, generation, transfer);
    const c = { transfer, next, limit };
    if (rewind) c.rewind = true;
    return c;
  }

  function end(p) {
    const { transfer, sha256 } = p || {};
    const row = getRow(transfer);
    if (!row || row.state === 'aborted' || typeof sha256 !== 'string' || sha256 !== row.sha256) return { error: 'invalid_params' };
    if (row.state === 'published') return { fileId: row.file_id, sha256: row.sha256, size: row.size };
    const part = partPath(generation, transfer);
    const count = chunkCount(row.size);
    if (row.state === 'partial' && row.next !== count) return { error: 'invalid_params' };
    let fileId = row.file_id;
    if (row.state === 'partial') {
      let buf;
      try { buf = fs.readFileSync(part); } catch (e) { dropPartial(row); return { error: 'storage' }; }
      if (buf.length !== row.size || sha256Hex(buf) !== row.sha256) { dropPartial(row); return { error: 'integrity' }; }
      fileId = crypto.randomBytes(16).toString('hex');
      q.setState.run('publishing', fileId, linkId, generation, transfer);   // publication intent, so a restart completes or removes it
    }
    try {
      if (fs.existsSync(part)) {
        const fd = fs.openSync(part, 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(part, filePath(fileId));
        fsyncDir(dir);
      }
    } catch (e) {
      note('transfer publish failed', e.code);
      dropPartial(row);
      return { error: 'storage' };
    }
    q.setState.run('published', fileId, linkId, generation, transfer);
    q.touch.run(now(), linkId, generation, transfer);   // publication time, for the single-use model file retention
    return { fileId, sha256: row.sha256, size: row.size };
  }

  function abort(p) {
    const row = getRow((p || {}).transfer);
    if (!row || row.state === 'aborted' || row.state === 'published') return { aborted: false };
    dropPartial(row);
    return { aborted: true };
  }

  const purposeOk = (row, opts) => !(opts && opts.purpose !== undefined && row.name !== opts.purpose);

  // a file is consumed only by the link and generation that received it; an older generation's file waits for the sweep
  function read(fileId, sha256, opts) {
    if (typeof fileId !== 'string' || !HEX32.test(fileId) || typeof sha256 !== 'string') return null;
    const row = q.byFile.get(linkId, fileId);
    if (!row || row.generation !== generation || row.state !== 'published' || row.sha256 !== sha256 || !purposeOk(row, opts)) return null;
    let buf;
    try { buf = fs.readFileSync(filePath(fileId)); } catch (_) { return null; }
    if (buf.length !== row.size || sha256Hex(buf) !== sha256) return null;
    return buf;
  }

  /** The stored name of a transfer of this link (any generation), or null. */
  function nameOf(transfer) {
    if (typeof transfer !== 'string' || !HEX32.test(transfer)) return null;
    const row = q.nameOf.get(linkId, transfer);
    return row ? row.name : null;
  }

  // remove(fileId, {purpose}) is current-generation only; {anyGeneration:true} is for internal cleanup (task end, caller cleanup)
  function remove(fileId, opts) {
    if (typeof fileId !== 'string' || !HEX32.test(fileId)) return false;
    const row = q.byFile.get(linkId, fileId);
    if (!row || row.state !== 'published' || !purposeOk(row, opts)) return false;
    if (row.generation !== generation && !(opts && opts.anyGeneration === true)) return false;
    unlink(filePath(fileId));
    q.delFile.run(linkId, fileId);
    return true;
  }

  // published single-use model files older than 30 minutes: file and row are deleted (the quota is freed)
  function dropModelFiles(t) {
    let n = 0;
    for (const row of q.modelOld.all(linkId, t - MODEL_TTL_MS)) {
      if (row.file_id) unlink(filePath(row.file_id));
      q.delRow.run(linkId, row.generation, row.transfer);
      expired(row);
      n += 1;
    }
    return n;
  }

  // running expiry: partials with no progress for 24 h are aborted (file deleted, reservation and slot released)
  function sweep(t = now()) {
    let n = 0;
    for (const row of q.stale.all(linkId, t - INACTIVITY_MS)) { dropPartial(row); expired(row); n += 1; }
    return n + dropModelFiles(t);
  }

  function expireOnBoot() {
    let n = 0;
    q.delAborted.run(linkId);   // tombstones of earlier runs
    for (const row of q.unfinished.all(linkId)) {
      // a publication that got as far as the rename completes; everything else is removed
      if (row.state === 'publishing' && row.file_id && fs.existsSync(filePath(row.file_id))) {
        q.setState.run('published', row.file_id, linkId, row.generation, row.transfer);
        q.touch.run(now(), linkId, row.generation, row.transfer);
        continue;
      }
      unlink(partPath(row.generation, row.transfer));
      q.setState.run('aborted', null, linkId, row.generation, row.transfer);
      expired(row);
      n += 1;
    }
    dropModelFiles(now());
    return n;
  }

  let sweepTimer = null;
  function start() {
    if (sweepTimer) return;
    sweepTimer = T.setInterval(() => { try { sweep(); } catch (e) { note('transfer sweep failed', e && e.code); } }, sweepMs);
    if (sweepTimer && typeof sweepTimer.unref === 'function') sweepTimer.unref();
  }
  function stop() {
    if (sweepTimer) { T.clearInterval(sweepTimer); sweepTimer = null; }
  }

  // ---------- sender ----------

  const senders = new Map();   // transfer -> state (running sends)
  const queue = [];            // sends waiting for one of the MAX_OUT slots

  function pump(s) {
    while (!s.done && s.began && s.sent < s.limit && s.sent < s.count) {
      const index = s.sent;
      const bytes = s.bytes.subarray(index * CHUNK, Math.min(s.bytes.length, (index + 1) * CHUNK));
      let ok;
      try {
        ok = s.sendChunk({ transfer: s.transfer, index, sha256: sha256Hex(bytes), data: bytes.toString('base64') });
      } catch (e) { return finish(s, e); }
      if (ok === false) return;     // not accepted by the wire; retried on the next credit or resume
      s.sent = index + 1;
    }
  }

  function clearStall(s) {
    if (s.timer) { T.clearTimeout(s.timer); s.timer = null; }
  }
  // credit progress (or the begin reply) restarts the stall clock: 30 s -> resume once -> 30 s -> 'stalled'
  function progress(s) {
    s.resumed = false;
    armStall(s);
  }
  function armStall(s) {
    clearStall(s);
    if (s.done || !s.began) return;
    s.timer = T.setTimeout(() => onStall(s), stallMs);
    if (s.timer && typeof s.timer.unref === 'function') s.timer.unref();
  }
  function bestEffortAbort(s) {
    Promise.resolve().then(() => s.rpc(METHOD.abort, { transfer: s.transfer })).catch(() => {});
  }
  function onStall(s) {
    s.timer = null;
    if (s.done) return;
    if (!s.resumed) {
      s.resumed = true;
      armStall(s);
      resumeSend(s.transfer);
      return;
    }
    bestEffortAbort(s);   // sent before finish() lets a queued send begin, so the receiver's slot is free first
    finish(s, fail('stalled'));
  }

  function finish(s, err, value) {
    if (s.done) return;
    s.done = true;
    clearStall(s);
    if (s.deadline) { T.clearTimeout(s.deadline); s.deadline = null; }
    senders.delete(s.transfer);
    if (err) s.job.reject(err); else s.job.resolve(value);
    drain();
  }

  function drain() {
    while (senders.size < MAX_OUT && queue.length) startJob(queue.shift());
  }

  function checkEnd(s) {
    if (s.done || s.ending || !s.began || s.acked !== s.count) return;
    s.ending = true;
    Promise.resolve().then(() => s.rpc(METHOD.end, { transfer: s.transfer, sha256: s.sha256 })).then((reply) => {
      if (reply && reply.error) throw fail(reply.error);
      finish(s, null, reply);
    }).catch((e) => finish(s, e));
  }

  function callRpc(s, method, params) {
    return Promise.resolve().then(() => s.rpc(method, params)).then((reply) => {
      if (reply && reply.error) throw fail(typeof reply.error === 'string' ? reply.error : 'rpc_error');
      return reply;
    });
  }

  function startJob(job) {
    const { name, buf, rpc, sendChunk } = job;
    const transfer = crypto.randomBytes(16).toString('hex');
    const s = {
      transfer, name, bytes: buf, size: buf.length, count: chunkCount(buf.length), sha256: sha256Hex(buf), rpc, sendChunk, job,
      sent: 0, limit: 0, acked: 0, best: 0, began: false, ending: false, done: false, timer: null, resumed: false, deadline: null
    };
    job.s = s;
    senders.set(transfer, s);   // registered before begin so an early credit is not lost
    // the overall deadline of this send, whatever the receiver's credits say
    s.deadline = T.setTimeout(() => {
      s.deadline = null;
      if (s.done) return;
      bestEffortAbort(s);
      finish(s, fail('stalled', 'upload deadline'));
    }, uploadDeadlineMs);
    if (s.deadline && typeof s.deadline.unref === 'function') s.deadline.unref();
    callRpc(s, METHOD.begin, { transfer, name, size: s.size, sha256: s.sha256 }).then((reply) => {
      if (s.done) return;
      const next = reply && isUint(reply.next) ? Math.min(reply.next, s.count) : 0;
      s.began = true;
      s.best = Math.max(s.best, next);
      s.sent = Math.max(s.sent, next);
      s.acked = Math.max(s.acked, next);
      progress(s);
      pump(s);
      checkEnd(s);
    }).catch((e) => finish(s, e));
  }

  // send({name, bytes, rpc, sendChunk, signal?}) -> Promise<{fileId, sha256, size}>; at most two run at once, the rest queue
  function send({ name, bytes, rpc, sendChunk, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return reject(fail('invalid_params', 'bytes required'));
      if (typeof rpc !== 'function' || typeof sendChunk !== 'function') return reject(fail('invalid_params', 'rpc and sendChunk required'));
      if (signal && signal.aborted) return reject(fail('aborted'));
      const job = { name, buf: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), rpc, sendChunk, s: null };
      const onAbort = () => {
        if (job.s) {
          if (job.s.done) return;
          bestEffortAbort(job.s);
          finish(job.s, fail('aborted'));
          return;
        }
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        job.reject(fail('aborted'));
      };
      const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };
      job.resolve = (v) => { cleanup(); resolve(v); };
      job.reject = (e) => { cleanup(); reject(e); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (senders.size < MAX_OUT) startJob(job); else queue.push(job);
    });
  }

  // the wiring calls this when the session closes: every pending send (running or queued) rejects with `code` and is forgotten
  function failAll(code) {
    const waiting = queue.splice(0);
    for (const job of waiting) job.reject(fail(code || 'closed'));
    for (const s of Array.from(senders.values())) finish(s, fail(code || 'closed'));
  }

  function onCredit(body) {
    const s = body && senders.get(body.transfer);
    if (!s || s.done) return;
    if (body.error) return finish(s, fail(body.error));
    if (!isUint(body.next) || !isUint(body.limit) || body.limit < body.next || body.limit > body.next + WINDOW) return;
    const next = Math.min(body.next, s.count);
    // only a credit that advances the receiver's verified prefix restarts the stall clock and the retry budget
    if (next > s.best) { s.best = next; progress(s); }
    s.limit = Math.min(body.limit, s.count);   // absolute, not additive
    if (body.rewind) s.sent = next; else s.sent = Math.max(s.sent, next);
    s.acked = body.rewind ? next : Math.max(s.acked, next);
    pump(s);
    checkEnd(s);
  }

  // asks the receiver where it is after a lost credit or a new connection; the receiver's fresh grant then restarts the cursor
  function resumeSend(transfer) {
    const s = senders.get(transfer);
    if (!s || s.done) return Promise.resolve(false);
    return callRpc(s, METHOD.resume, { transfer, sha256: s.sha256 }).then((reply) => {
      if (s.done) return false;
      const next = reply && isUint(reply.next) ? Math.min(reply.next, s.count) : 0;
      s.sent = next;
      s.acked = next;
      s.limit = next;   // nothing may be sent until the receiver's fresh credit arrives
      checkEnd(s);
      return true;
    }).catch((e) => { finish(s, e); return false; });
  }

  function cancel(transfer) {
    const s = senders.get(transfer);
    if (!s || s.done) return Promise.resolve(false);
    const sent = Promise.resolve().then(() => s.rpc(METHOD.abort, { transfer })).then(() => true, () => true);
    finish(s, fail('canceled'));
    return sent;
  }

  const receiver = { begin, chunk, resume, end, abort, grant, read, remove, nameOf, expireOnBoot, sweep, start, stop };
  const sender = { send, onCredit, resumeSend, cancel, failAll };
  // nested (receiver / sender) is the shape the wiring uses; the flat names stay for the engine's own tests
  return Object.assign({ receiver, sender }, receiver, sender);
}

module.exports = { createTransfers, CHUNK_BYTES: CHUNK, WINDOW, FILE_ID: HEX32, HEX64 };
