'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const WINDOW = 32;
// dedup history (the inbox rows of the current receive epoch) is kept until the epoch is retired; before it outgrows these
// limits admission answers 'history_full' and the session asks for a reset (protocol "Admission and scheduling", case 28)
const DEDUP_LIMITS = Object.freeze({ rows: 100000, bytes: 32 * 1024 * 1024 });

function fail(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function createJournal({ dataDir, now = Date.now, randomId = () => crypto.randomBytes(16).toString('hex'), dedupLimits } = {}) {
  if (!dataDir) throw fail('no_data_dir', 'dataDir required');
  const limits = Object.assign({}, DEDUP_LIMITS, dedupLimits || {});
  const usage = new Map();   // link -> { epoch, rows, bytes } of the dedup history, counted once and then kept up to date
  const netDir = path.join(dataDir, 'net');
  fs.mkdirSync(netDir, { recursive: true, mode: 0o700 });
  const db = new Database(path.join(netDir, 'tasks.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS journal(
      link_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, tx TEXT NOT NULL,
      next INTEGER NOT NULL, peer_ack INTEGER NOT NULL, pristine INTEGER NOT NULL,
      rx TEXT, rx_ack INTEGER NOT NULL, reset_json TEXT, epochs_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox(
      link_id TEXT NOT NULL, epoch TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL,
      lane INTEGER NOT NULL, type TEXT NOT NULL, body BLOB NOT NULL, digest TEXT NOT NULL,
      generation INTEGER NOT NULL,
      PRIMARY KEY(link_id,epoch,seq), UNIQUE(link_id,epoch,id));
    CREATE TABLE IF NOT EXISTS inbox(
      link_id TEXT NOT NULL, generation INTEGER NOT NULL, epoch TEXT NOT NULL, seq INTEGER NOT NULL,
      id TEXT NOT NULL, lane INTEGER NOT NULL, digest TEXT NOT NULL, decision TEXT NOT NULL,
      intent BLOB, reply BLOB,
      PRIMARY KEY(link_id,epoch,seq), UNIQUE(link_id,epoch,id));
    CREATE TABLE IF NOT EXISTS task_route(
      task_id TEXT PRIMARY KEY, link_id TEXT NOT NULL, direction TEXT NOT NULL,
      generation INTEGER NOT NULL, request_id TEXT NOT NULL, caller TEXT NOT NULL,
      boot_id TEXT NOT NULL, revision INTEGER NOT NULL, destination TEXT,
      delivery TEXT NOT NULL, effect TEXT, context_id TEXT, local_id TEXT, slug TEXT);
    CREATE TABLE IF NOT EXISTS contexts(
      link_id TEXT NOT NULL, caller TEXT NOT NULL, context_id TEXT NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY(link_id, caller, context_id));
    CREATE TABLE IF NOT EXISTS calls(
      rpc_id TEXT PRIMARY KEY, link_id TEXT NOT NULL, method TEXT NOT NULL, meta TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reset_log(
      link_id TEXT NOT NULL, at INTEGER NOT NULL, cause TEXT NOT NULL);
  `);
  // a database made before local_id existed (development copies) gains the column; then the index
  const routeCols = db.prepare('PRAGMA table_info(task_route)').all().map((c) => c.name);
  if (!routeCols.includes('local_id')) db.exec('ALTER TABLE task_route ADD COLUMN local_id TEXT');
  if (!routeCols.includes('slug')) db.exec('ALTER TABLE task_route ADD COLUMN slug TEXT');   // the asked agent of a calling route
  db.exec('CREATE INDEX IF NOT EXISTS task_route_local ON task_route(local_id)');

  const q = {
    getJournal: db.prepare('SELECT * FROM journal WHERE link_id = ?'),
    insJournal: db.prepare(`INSERT INTO journal(link_id,generation,tx,next,peer_ack,pristine,rx,rx_ack,reset_json,epochs_json)
      VALUES(?,?,?,?,?,?,?,?,?,?)`),
    minSeq: db.prepare('SELECT MIN(seq) AS m FROM outbox WHERE link_id = ? AND epoch = ?'),
    countWin: db.prepare('SELECT COUNT(*) AS c FROM outbox WHERE link_id = ? AND epoch = ? AND seq > ?'),
    insOut: db.prepare(`INSERT INTO outbox(link_id,epoch,seq,id,lane,type,body,digest,generation)
      VALUES(?,?,?,?,?,?,?,?,?)`),
    setNext: db.prepare('UPDATE journal SET next = ? WHERE link_id = ?'),
    outFrom: db.prepare('SELECT * FROM outbox WHERE link_id = ? AND epoch = ? AND seq >= ? ORDER BY seq'),
    setPeerAck: db.prepare('UPDATE journal SET peer_ack = ? WHERE link_id = ?'),
    delOutUpTo: db.prepare('DELETE FROM outbox WHERE link_id = ? AND epoch = ? AND seq <= ?'),
    inBySeq: db.prepare('SELECT * FROM inbox WHERE link_id = ? AND epoch = ? AND seq = ?'),
    inById: db.prepare('SELECT * FROM inbox WHERE link_id = ? AND epoch = ? AND id = ?'),
    insIn: db.prepare(`INSERT INTO inbox(link_id,generation,epoch,seq,id,lane,digest,decision,intent,reply)
      VALUES(?,?,?,?,?,?,?,?,?,?)`),
    setRx: db.prepare('UPDATE journal SET rx = ?, rx_ack = ?, pristine = 0 WHERE link_id = ?'),
    setDecision: db.prepare('UPDATE inbox SET decision = ?, reply = COALESCE(?, reply) WHERE link_id = ? AND epoch = ? AND seq = ?'),
    gapAbove: db.prepare('SELECT 1 AS x FROM inbox WHERE link_id = ? AND epoch = ? AND seq > ? LIMIT 1'),
    histUsage: db.prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(id) + LENGTH(digest) + COALESCE(LENGTH(intent), 0) + COALESCE(LENGTH(reply), 0)), 0) AS bytes
      FROM inbox WHERE link_id = ? AND epoch = ?`),
    hasSeq: db.prepare('SELECT 1 AS x FROM inbox WHERE link_id = ? AND epoch = ? AND seq = ?'),
    setReset: db.prepare('UPDATE journal SET reset_json = ? WHERE link_id = ?'),
    applyReset: db.prepare(`UPDATE journal SET tx = ?, next = 1, peer_ack = 0, rx = ?, rx_ack = 0,
      pristine = 0, epochs_json = ? WHERE link_id = ?`),
    delOutAll: db.prepare('DELETE FROM outbox WHERE link_id = ?'),
    replOut: db.prepare('UPDATE outbox SET body = ?, digest = ? WHERE link_id = ? AND epoch = ? AND seq = ?'),
    insReset: db.prepare('INSERT INTO reset_log(link_id,at,cause) VALUES(?,?,?)'),
    bumpGen: db.prepare('UPDATE journal SET generation = generation + 1 WHERE link_id = ?'),
    resets: db.prepare('SELECT COUNT(*) AS c FROM reset_log WHERE link_id = ? AND at > ?'),
    insRoute: db.prepare(`INSERT INTO task_route(task_id,link_id,direction,generation,request_id,caller,boot_id,revision,destination,delivery,effect,context_id,local_id,slug)
      VALUES(?,?,?,?,?,?,?,1,?,'pending',NULL,?,?,?)`),
    getRouteLocal: db.prepare("SELECT * FROM task_route WHERE local_id = ? AND direction = 'serving'"),
    insCtx: db.prepare('INSERT OR IGNORE INTO contexts(link_id,caller,context_id,created) VALUES(?,?,?,?)'),
    hasCtx: db.prepare('SELECT 1 AS x FROM contexts WHERE link_id = ? AND caller = ? AND context_id = ?'),
    insCall: db.prepare('INSERT INTO calls(rpc_id,link_id,method,meta,created) VALUES(?,?,?,?,?)'),
    getCall: db.prepare('SELECT * FROM calls WHERE rpc_id = ?'),
    delCall: db.prepare('DELETE FROM calls WHERE rpc_id = ?'),
    callsFor: db.prepare('SELECT * FROM calls WHERE link_id = ? ORDER BY created'),
    setCallMeta: db.prepare('UPDATE calls SET meta = ? WHERE rpc_id = ?'),
    pendingIn: db.prepare(`SELECT * FROM inbox WHERE link_id = ? AND epoch = ? AND decision IN ('admitted','dispatching','notify','terminal','refused') ORDER BY seq`),
    getRoute: db.prepare('SELECT * FROM task_route WHERE task_id = ?'),
    routesFor: db.prepare('SELECT * FROM task_route WHERE link_id = ? AND direction = ? ORDER BY task_id'),
    bumpRev: db.prepare('UPDATE task_route SET revision = revision + 1 WHERE task_id = ?'),
    raiseRev: db.prepare('UPDATE task_route SET revision = ? WHERE task_id = ? AND revision < ?'),
    revOf: db.prepare('SELECT revision FROM task_route WHERE task_id = ?'),
    delivered: db.prepare("UPDATE task_route SET delivery = 'delivered' WHERE task_id = ?"),
  };

  function parseRow(r) {
    if (!r) return null;
    const out = Object.assign({}, r);
    const e = JSON.parse(r.epochs_json);
    out.epochs = { issued: e.issued || [], retired: e.retired || [] };
    return out;
  }
  function requireRow(linkId) {
    const r = q.getJournal.get(linkId);
    if (!r) throw fail('no_journal', 'no journal for link');
    return r;
  }
  function routeOut(r) {
    if (!r) return null;
    return Object.assign({}, r, { destination: r.destination === null ? null : JSON.parse(r.destination) });
  }

  const activateTx = db.transaction((linkId) => {
    if (q.getJournal.get(linkId)) throw fail('exists', 'journal exists');
    const tx = randomId();
    q.insJournal.run(linkId, 1, tx, 1, 0, 1, null, 0, null, JSON.stringify({ issued: [tx], retired: [] }));
  });

  const storeTx = db.transaction((linkId, m, urgent) => {
    const j = requireRow(linkId);
    const limit = urgent ? WINDOW + 1 : WINDOW;
    const used = q.countWin.get(linkId, j.tx, j.peer_ack).c;
    if (used >= limit) throw fail('window_full', 'send window full');
    const seq = j.next;
    q.insOut.run(linkId, j.tx, seq, m.id, m.lane, m.type, Buffer.from(m.bodyBytes), m.digest, j.generation);
    q.setNext.run(seq + 1, linkId);
    return { epoch: j.tx, seq };
  });

  const ackTx = db.transaction((linkId, epoch, through) => {
    const j = requireRow(linkId);
    if (epoch !== j.tx) return { ok: false, reason: 'wrong_epoch' };
    if (through > j.next - 1) return { ok: false, reason: 'impossible' };
    if (through < j.peer_ack) return { ok: true };
    q.setPeerAck.run(through, linkId);
    q.delOutUpTo.run(linkId, j.tx, through);
    return { ok: true };
  });

  function historyUsage(linkId, epoch) {
    let u = usage.get(linkId);
    if (!u || u.epoch !== epoch) { u = Object.assign({ epoch }, q.histUsage.get(linkId, epoch)); usage.set(linkId, u); }
    return u;
  }
  const byteLen = (b) => (b == null ? 0 : Buffer.byteLength(b));
  const admitTx = db.transaction((linkId, f, decide) => {
    const j = requireRow(linkId);
    if (j.rx !== null && j.rx !== f.epoch) return { status: 'wrong_epoch' };
    const bySeq = q.inBySeq.get(linkId, f.epoch, f.seq);
    const byId = q.inById.get(linkId, f.epoch, f.id);
    if (bySeq || byId) {
      if (bySeq && byId && bySeq.seq === byId.seq && bySeq.id === f.id) {
        if (bySeq.digest === f.digest) {
          return { status: 'duplicate', decision: bySeq.decision, reply: bySeq.reply };
        }
        return { status: 'conflict' };
      }
      return { status: 'conflict' };
    }
    if (f.seq <= j.rx_ack) return { status: 'below_watermark' };
    if (f.seq > j.rx_ack + WINDOW) return { status: 'out_of_window' };
    const u = historyUsage(linkId, f.epoch);
    if (u.rows + 1 > limits.rows || u.bytes >= limits.bytes) return { status: 'history_full' };
    const d = decide();
    q.insIn.run(linkId, j.generation, f.epoch, f.seq, f.id, f.lane, f.digest, d.decision,
      d.intent == null ? null : d.intent, d.reply == null ? null : d.reply);
    let ack = j.rx_ack;
    while (q.hasSeq.get(linkId, f.epoch, ack + 1)) ack++;
    q.setRx.run(f.epoch, ack, linkId);
    return { status: 'admitted', decision: d.decision, reply: d.reply == null ? null : d.reply, ack, contiguous: f.seq <= ack,
      bytes: f.id.length + f.digest.length + byteLen(d.intent) + byteLen(d.reply) };
  });

  const removeTx = db.transaction((linkId) => {
    usage.delete(linkId);
    for (const t of ['journal', 'outbox', 'inbox', 'task_route', 'reset_log', 'contexts', 'calls']) db.prepare(`DELETE FROM ${t} WHERE link_id = ?`).run(linkId);
  });

  const resetTx = db.transaction((linkId, r) => {
    const j = requireRow(linkId);
    const e = JSON.parse(j.epochs_json);
    const issued = (e.issued || []).concat([r.tx]);
    const retired = (e.retired || []).concat([j.tx]);
    q.applyReset.run(r.tx, r.rx == null ? null : r.rx, JSON.stringify({ issued, retired }), linkId);
    usage.delete(linkId);
    q.delOutAll.run(linkId);
    // the inbox of every earlier receive epoch goes too: its frames are refused as wrong_epoch from now on, so its rows (request
    // bodies, intents, replies) serve nothing and would only grow. A dispatch still running finds its row gone and sends nothing.
    db.prepare('DELETE FROM inbox WHERE link_id = ? AND epoch IS NOT ?').run(linkId, r.rx == null ? null : r.rx);
    q.insReset.run(linkId, now(), r.cause);
  });

  const putRouteTx = db.transaction((r) => {
    q.insRoute.run(r.taskId, r.linkId, r.direction, r.generation, r.requestId, r.caller, r.bootId,
      r.destination == null ? null : JSON.stringify(r.destination), r.contextId == null ? null : r.contextId,
      r.localId == null ? null : r.localId, typeof r.slug === 'string' ? r.slug : null);
  });
  const routeFromCallTx = db.transaction((r, rpcId) => {
    putRouteTx(r);
    q.delCall.run(rpcId);
  });
  const bumpRevTx = db.transaction((taskId) => {
    q.bumpRev.run(taskId);
    const r = q.revOf.get(taskId);
    if (!r) throw fail('no_route', 'no route');
    return r.revision;
  });
  const bumpGenTx = db.transaction((linkId) => {
    requireRow(linkId);
    q.bumpGen.run(linkId);
    return q.getJournal.get(linkId).generation;
  });

  return {
    activate(linkId) { activateTx(linkId); },
    get(linkId) { return parseRow(q.getJournal.get(linkId)); },
    snapshot(linkId) {
      const j = requireRow(linkId);
      const m = q.minSeq.get(linkId, j.tx).m;
      return {
        tx: j.tx,
        first: m == null ? j.next : m,
        next: j.next,
        rx: j.rx,
        ack: j.rx_ack,
        reset: j.reset_json !== null,
        pristine: j.pristine === 1 && j.rx === null,
      };
    },
    storeOutbound(linkId, m, opts) { return storeTx(linkId, m, !!(opts && opts.urgent === true)); },
    /** Rewrite one stored outbound frame's body in place (same epoch, seq, id): only for a body the other side cannot parse. */
    replaceOutbound(linkId, epoch, seq, bodyBytes, digest) { return q.replOut.run(Buffer.from(bodyBytes), digest, linkId, epoch, seq).changes === 1; },
    outboundFrom(linkId, fromSeq) {
      const j = requireRow(linkId);
      return q.outFrom.all(linkId, j.tx, fromSeq);
    },
    ackOutbound(linkId, epoch, through) { return ackTx(linkId, epoch, through); },
    admitInbound(linkId, frame, decide) {
      const r = admitTx(linkId, frame, decide);
      if (r.status === 'admitted') { const u = historyUsage(linkId, frame.epoch); u.rows++; u.bytes += r.bytes; }
      return r;
    },
    setDecision(linkId, epoch, seq, decision, reply) {
      const u = usage.get(linkId);
      if (u && u.epoch === epoch) u.bytes += byteLen(reply);
      q.setDecision.run(decision, reply == null ? null : reply, linkId, epoch, seq);
    },
    missingFrom(linkId) {
      const j = requireRow(linkId);
      if (j.rx === null) return null;
      if (q.hasSeq.get(linkId, j.rx, j.rx_ack + 1)) return null;
      return q.gapAbove.get(linkId, j.rx, j.rx_ack + 1) ? j.rx_ack + 1 : null;
    },
    markResetPending(linkId, obj) { requireRow(linkId); q.setReset.run(JSON.stringify(obj), linkId); },
    clearResetPending(linkId) { q.setReset.run(null, linkId); },
    applyReset(linkId, r) { resetTx(linkId, r); },
    bumpGeneration(linkId) { return bumpGenTx(linkId); },
    resetsInLastHour(linkId) { return q.resets.get(linkId, now() - 3600000).c; },
    putRoute(r) { putRouteTx(r); },
    /** Store a calling route and retire its call record in one transaction. */
    routeFromCall(r, rpcId) { routeFromCallTx(r, rpcId); },
    getRoute(taskId) { return routeOut(q.getRoute.get(taskId)); },
    // the serving route of a task by the task layer's own id (its wire id is task_id: 32 hex, issued here)
    getRouteByLocal(localId) { return routeOut(q.getRouteLocal.get(localId)); },
    routesFor(linkId, direction) { return q.routesFor.all(linkId, direction).map(routeOut); },
    bumpRevision(taskId) { return bumpRevTx(taskId); },
    /** Set the revision to rev when it is below; true when it was raised. One statement, whatever the gap. */
    raiseRevision(taskId, rev) { return q.raiseRev.run(rev, taskId, rev).changes === 1; },
    markDelivered(taskId) { q.delivered.run(taskId); },
    removeLink(linkId) { removeTx(linkId); },
    // contexts this install issued to a (link, caller): a request may only continue one of these
    putContext(linkId, caller, contextId) { q.insCtx.run(linkId, caller, contextId, now()); },
    hasContext(linkId, caller, contextId) { return !!q.hasCtx.get(linkId, caller, contextId); },
    // outgoing stored requests, kept until their reply is handled (a reply may come after a reconnect or a restart)
    putCall(linkId, rpcId, method, meta) { q.insCall.run(rpcId, linkId, method, JSON.stringify(meta || {}), now()); },
    getCall(rpcId) { const r = q.getCall.get(rpcId); return r ? Object.assign({}, r, { meta: JSON.parse(r.meta) }) : null; },
    deleteCall(rpcId) { q.delCall.run(rpcId); },
    /** Keep an error reply's reason with its call (admitted in the same transaction): recover() settles the call with it. */
    setCallError(rpcId, reason) {
      const r = q.getCall.get(rpcId);
      if (!r) return;
      const m = JSON.parse(r.meta);
      m.error = String(reason || 'failed');
      q.setCallMeta.run(JSON.stringify(m), rpcId);
    },
    /** Keep an admission reply with its call when its route could not be stored yet: recover() converts it later. */
    setCallReply(rpcId, reply) {
      const r = q.getCall.get(rpcId);
      if (!r) return;
      const m = JSON.parse(r.meta);
      m.reply = reply;
      q.setCallMeta.run(JSON.stringify(m), rpcId);
    },
    callsFor(linkId) { return q.callsFor.all(linkId).map((r) => Object.assign({}, r, { meta: JSON.parse(r.meta) })); },
    // inbox rows of the current receive epoch still owed work after a restart (crash recovery)
    pendingInbound(linkId) { const j = requireRow(linkId); return j.rx === null ? [] : q.pendingIn.all(linkId, j.rx); },
    close() { db.close(); },
  };
}

const TABLES = ['journal', 'outbox', 'inbox', 'task_route', 'reset_log', 'contexts', 'calls'];
/** removeLinkRows({ dataDir, linkId }): every row of the link in this layer's tables (the removal step 'conversations', R23).
 *  Opens the database only when it exists; the `tasks` table (another package's) is not touched. */
function removeLinkRows({ dataDir, linkId }) {
  const file = path.join(dataDir, 'net', 'tasks.db');
  if (!fs.existsSync(file)) return;
  const db = new Database(file);
  try {
    const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    db.transaction(() => { for (const t of TABLES) if (have.has(t)) db.prepare(`DELETE FROM ${t} WHERE link_id = ?`).run(linkId); })();
  } finally { db.close(); }
}

module.exports = { createJournal, removeLinkRows };
