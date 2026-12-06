'use strict';
// createMessenger: owns the journal, one session per active link, and the caller side objects.

const { EventEmitter } = require('events');
const crypto = require('crypto');
const path = require('path');

const LINK_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
// The engine's own per-file ceiling is only a backstop: the per-name limit (model-request/model-result 8,000,000 bytes; other names
// the share's limits.fileMb, default 25 MB) is applied by serve before the engine sees the begin. The link's transfer quota 128 MiB.
const TRANSFER_LIMITS = Object.freeze({ fileMax: 1000000000, linkQuota: 128 * 1024 * 1024 });

function fail(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function createMessenger({
  dataDir, manager, links, rules, tasks, isOn = () => require('../enabled').isOn(),
  now = Date.now, log = () => {}, deliver = async () => {}, deps = {},
  // roster(linkId) -> [{ slug, state: idle|busy|offline }]: the agents shown to that link right now (status.patch). The default is
  // every agent shared with the link that still exists and may be shared, all idle; pass a function to report busy/offline.
  roster = null,
  autoSubscribe = true,   // ask each ready link that offers status1 for its roster
  // acceptModelResult(linkId, name, size) -> boolean: does the caller side take a 'model-result' transfer now? Default: refuse.
  acceptModelResult = null,
} = {}) {
  const ev = new EventEmitter();
  const lookupAgent = deps.getAgent || ((name) => { try { return require('../../agents').getAgentsSync().find((a) => a && a.name === name) || null; } catch (_) { return null; } });
  const bootId = crypto.randomBytes(16).toString('hex');
  const perLink = new Map(); // linkId -> { call, serve, handler, resetCounter, session }
  let journal = null;
  let started = false;
  let onConn = null;
  let modelResultHook = typeof acceptModelResult === 'function' ? acceptModelResult : null;
  const engines = new Map();   // linkId -> { gen, engine }: one transfer engine per link and authorization generation
  const expired = new Set();   // links whose partials were expired since this start
  let ownDb = null;

  // The engine keeps its `transfers` table in the message journal's database: the journal's handle when it exposes one, else a
  // second handle on the same file (WAL; the journal is the only other writer).
  function transferDb() {
    if (deps.transferDb) return deps.transferDb;
    if (journal && journal.db) return journal.db;
    if (!ownDb && dataDir) {
      const Database = require('better-sqlite3');
      ownDb = new Database(path.join(dataDir, 'net', 'tasks.db'));
      ownDb.pragma('journal_mode = WAL');
      ownDb.pragma('synchronous = FULL');
      ownDb.pragma('foreign_keys = ON');
      ownDb.pragma('busy_timeout = 5000');
    }
    return ownDb;
  }

  /** The transfer engine of a link (lib/net/msg/transfer.js createTransfers), or null when it cannot be built. A new authorization
   *  generation gets a new engine; the first engine of a link in this process expires its partials (expireOnBoot) once. */
  function engineFor(linkId) {
    if (!journal || typeof linkId !== 'string' || !LINK_ID_RE.test(linkId) || linkId === '.' || linkId === '..') return null;
    let generation;
    try { const j = journal.get(linkId); generation = j ? j.generation : undefined; } catch (e) { generation = undefined; }
    if (generation === undefined) return null;
    const cur = engines.get(linkId);
    if (cur && cur.gen === generation) return cur.engine;
    if (cur) { retire(cur.engine); engines.delete(linkId); }   // an earlier generation: its senders fail, its timer stops
    try {
      const create = deps.createTransfers || require('./transfer').createTransfers;
      const engine = create({
        db: transferDb(), dir: path.join(dataDir, 'net', 'links', linkId, 'model-files'), now, linkId, generation,
        limits: Object.assign({}, TRANSFER_LIMITS), log,
        // a transfer the engine expires on its own (sweep, inactivity, boot): the serving layer frees its budget handle and result place
        onExpire: (transfer, name) => {
          const cur = perLink.get(linkId);
          if (cur && cur.serve && typeof cur.serve.expireTransfer === 'function') cur.serve.expireTransfer(transfer, name);
        },
      });
      if (typeof engine.start === 'function') engine.start();   // its sweep timer
      // the wire the engine's sender uses: the link's current session, lanes and stored flags from the method table
      Object.defineProperty(engine, 'wire', { enumerable: true, configurable: true, value: wireOf(linkId) });
      if (!expired.has(linkId)) { expired.add(linkId); engine.receiver.expireOnBoot(); }
      engines.set(linkId, { gen: generation, engine });
      return engine;
    } catch (e) { log('transfers unavailable'); return null; }
  }

  /** An engine goes away: its in-flight sends fail 'unavailable' and its sweep timer stops. */
  function retire(engine, { stop = true } = {}) {
    try { if (engine && engine.sender && typeof engine.sender.failAll === 'function') engine.sender.failAll('unavailable'); } catch (e) { log('failAll failed'); }
    if (stop) { try { if (engine && typeof engine.stop === 'function') engine.stop(); } catch (e) { log('engine stop failed'); } }
  }
  /** The link's session is gone: every transfer this side was sending fails 'unavailable' (the timer keeps running). */
  function failSends(linkId) {
    const cur = engines.get(linkId);
    if (cur) retire(cur.engine, { stop: false });
  }

  /** { rpc(method, params), sendChunk(body) } over the link's current session (looked up at each use). */
  function wireOf(linkId) {
    const cur = () => { const e = perLink.get(linkId); return e && e.session && e.session.phase === 'ready' ? e : null; };
    return {
      rpc: (method, params) => {
        const entry = cur();
        if (!entry) return Promise.reject(fail('unavailable', 'no ready session'));
        const m = String(method).startsWith('x_maestro/') ? String(method) : 'x_maestro/' + method;
        const c = entry.handler.classify(m);
        return entry.session.request(m, params, { lane: c ? c.lane : 1, stored: c ? c.stored : false });
      },
      sendChunk: (body) => { const e = perLink.get(linkId); const s = e && e.session; return !!s && s.sendChunk(body) === true; },
    };
  }

  function lazy(name, field) {
    if (deps[field]) return deps[field];
    if (name === 'session') return require('./session').createSession;
    if (name === 'rpc') return require('./rpc').createHandler;
    return require('./serve').createServe;
  }

  function rosterOf(linkId) {
    if (typeof roster === 'function') return roster(linkId);
    return require('./status').visibleRoster({
      shares: links, rules, linkId,
      lookupAgent,
    });
  }

  function emitLink(linkId, phase, reason) {
    ev.emit('link', { linkId, phase, reason, at: now() });
  }

  function closeSession(entry, reason) {
    if (entry && entry.session) {
      const s = entry.session;
      entry.session = null;
      try { s.close(reason); } catch (e) { log('close failed'); }
      if (entry.linkId) failSends(entry.linkId);
    }
  }

  function build(linkId, link) {
    let entry = perLink.get(linkId);
    if (entry) return entry;
    const { createCall } = require('./call');
    const createServe = lazy('serve', 'createServe');
    const createHandler = lazy('rpc', 'createHandler');
    const serve = createServe({
      linkId, kind: link.kind, shares: links, rules, tasks, journal, bootId, dataDir, modelDeps: deps.modelDeps, log,
      transfers: () => engineFor(linkId),
      // the caller side of this link decides (call.acceptModelResult: only while a model task of the link waits for its result);
      // setAcceptModelResult replaces that decision
      // serve calls it only after the receiver took the begin, and binds the allowance to the transfer id (a retry of the same id
      // never asks again); a failed or aborted transfer hands the allowance back through releaseModelResult(transfer)
      acceptModelResult: (name, size, transfer) => {
        if (modelResultHook) return modelResultHook(linkId, name, size, transfer) === true;
        const cur = perLink.get(linkId);
        return !!cur && cur.call.acceptModelResult(name, size, transfer) === true;
      },
      releaseModelResult: (transfer) => {
        const cur = perLink.get(linkId);
        if (cur && cur.call && typeof cur.call.releaseModelResult === 'function') cur.call.releaseModelResult(transfer);
      },
      resultPublished: (transfer, fileId, sha256) => {
        const cur = perLink.get(linkId);
        if (cur && cur.call && typeof cur.call.noteModelResultFile === 'function') cur.call.noteModelResultFile(transfer, fileId, sha256);
      },
      budget: deps.budget || (deps.modelDeps && deps.modelDeps.budget) || undefined,
    });
    const call = createCall({
      linkId, journal, deliver, rules, getAgent: lookupAgent,
      getLinkName: () => { const l = links.getLink(linkId); return l && l.name ? l.name : ''; },
      bootId, log,
      sendFile: (id, f, o) => sendFile(id, f, o),
      readFile: (id, fileId, sha256, opts) => { const eng = engineFor(id); return eng && eng.receiver ? eng.receiver.read(fileId, sha256, opts) : null; },
      removeFile: (id, fileId, opts) => { const eng = engineFor(id); return eng && eng.receiver ? eng.receiver.remove(fileId, opts) : false; },
      abortTransfer: (id, transfer) => {
        const eng = engineFor(id);
        if (eng && eng.receiver) { try { eng.receiver.abort({ transfer }); } catch { /* the sweep expires it */ } }
        const cur = perLink.get(id);
        if (cur && cur.serve && typeof cur.serve.expireTransfer === 'function') cur.serve.expireTransfer(transfer, 'model-result');   // frees its _files reservation
      },
      onUpdate: (u) => ev.emit('remote-update', u),
    });
    const handler = createHandler({
      linkId, kind: link.kind, serve, call, log,
      roster: () => rosterOf(linkId),
      onRoster: (agents, meta) => ev.emit('remote-roster', { linkId, agents, at: now(), cleared: !!(meta && meta.cleared) }),
    });
    const resetCounter = require('./hello').createResetCounter({ now });
    entry = { linkId, call, serve, handler, resetCounter, inFlight: new Map(), session: null };
    perLink.set(linkId, entry);
    return entry;
  }

  function onConnection(conn) {
    try {
      const link = links.getLink(conn.linkId);
      if (!link || link.state !== 'active') { conn.close('inactive'); return; }
      const createSession = lazy('session', 'createSession');
      const entry = build(conn.linkId, link);
      closeSession(entry, 'replaced');
      const session = createSession({
        conn, linkId: conn.linkId, kind: link.kind, role: conn.role || link.role, journal,
        handler: entry.handler, resetCounter: entry.resetCounter, inFlight: entry.inFlight, log,
        onPhase: (p, why) => {
          emitLink(conn.linkId, p, why);
          // this session ended by itself (transport, timeout...): its sends fail. A replaced session is already handled, and a
          // newer session in the entry is never touched by an older one's close.
          if (p === 'closed' && (!entry.session || entry.session === session)) failSends(conn.linkId);
          if (p === 'ready' && autoSubscribe) setImmediate(() => subscribeStatus(conn.linkId, true).catch(() => {}));
        },
        onNeedsConfirm: (why) => {
          const cur = links.getLink(conn.linkId) || link;
          links.saveLink(Object.assign({}, cur, { state: 'needs-confirm' }));
          emitLink(conn.linkId, 'needs-confirm', why);
        },
        onFlagged: (why) => {
          const cur = links.getLink(conn.linkId) || link;
          links.saveLink(Object.assign({}, cur, { state: 'flagged' }));
          emitLink(conn.linkId, 'flagged', why);
        },
      });
      entry.session = session;
      entry.call.attach(session);
      session.start();
    } catch (e) {
      log('connection failed');
      try { conn.close('internal'); } catch (e2) { /* ignore */ }
    }
  }

  // Serving side: A's task events become x_maestro/tasks.update for the link that asked, only while that link is active, its
  // session ready and the task's authorization generation current (protocol case 114; a narrowed share or a pause mints a new
  // generation). State changes are stored (lane 1, revision +1); deltas are live text (lane 2, unstored). If nothing can be
  // sent now the caller learns the result through GetTask when it next connects.
  const WIRE = (st) => 'TASK_STATE_' + String(st || '').toUpperCase().replace(/-/g, '_');
  function onTaskEvent(kind, e) {
    try {
      if (!journal || !e || typeof e.taskId !== 'string') return;
      // A's events name its own task id; the route maps it to the wire id this install issued
      const route = (typeof journal.getRouteByLocal === 'function' && journal.getRouteByLocal(e.taskId)) || journal.getRoute(e.taskId);
      if (!route || route.direction !== 'serving' || !route.context_id) return;
      const wireId = route.task_id;
      const entry = perLink.get(route.link_id);
      const s = entry && entry.session;
      const link = links.getLink(route.link_id);
      if (!link || link.state !== 'active' || !s || s.phase !== 'ready') return;
      const j = journal.get(route.link_id);
      if (!j || j.generation !== route.generation) return;
      if (kind === 'delta') {
        const text = String(e.text == null ? '' : e.text).slice(0, 4096);
        if (!text) return;
        s.notify('x_maestro/tasks.update', { requestId: route.request_id, revision: route.revision, event: { artifactUpdate: {
          taskId: wireId, contextId: route.context_id, artifact: { artifactId: wireId, parts: [{ text }] }, append: true, lastChunk: false } } }, { lane: 2, live: wireId });
        return;
      }
      const revision = journal.bumpRevision(wireId);
      const metadata = {};
      if (e.substate) metadata.substate = e.substate;
      if (typeof e.reason === 'string' && /^[a-z_]{1,32}$/.test(e.reason)) metadata.reason = e.state === 'rejected' ? (e.reason === 'quota' ? 'quota' : 'busy') : e.reason;
      s.notifyStored('x_maestro/tasks.update', { requestId: route.request_id, revision, event: { statusUpdate: {
        taskId: wireId, contextId: route.context_id, status: { state: WIRE(e.state) }, ...(Object.keys(metadata).length ? { metadata } : {}) } } }, { lane: 1 });
    } catch (err) { log('task update not sent'); }   // never the task's text
  }
  const onState = (e) => onTaskEvent('state', e);
  const onDelta = (e) => onTaskEvent('delta', e);

  function start() {
    if (started || !isOn()) return;
    started = true;
    const { createJournal } = require('./journal');
    journal = deps.journal || createJournal({ dataDir, now });
    onConn = onConnection;
    if (manager && typeof manager.on === 'function') manager.on('connection', onConn);
    if (tasks && typeof tasks.on === 'function') { tasks.on('state', onState); tasks.on('delta', onDelta); }
    // Call sides recover lazily: at the first ready of each link's session (call.onReady).
  }

  function stop() {
    if (!started) return;
    started = false;
    if (manager && onConn && typeof manager.removeListener === 'function') manager.removeListener('connection', onConn);
    if (tasks && typeof tasks.removeListener === 'function') { tasks.removeListener('state', onState); tasks.removeListener('delta', onDelta); }
    onConn = null;
    for (const entry of perLink.values()) {
      closeSession(entry, 'stopping');
      entry.call.detach();
    }
    perLink.clear();
    for (const { engine } of engines.values()) retire(engine);
    engines.clear();
    expired.clear();
    if (ownDb) { try { ownDb.close(); } catch (e) { /* ignore */ } ownDb = null; }
    if (journal && typeof journal.close === 'function') journal.close();
    journal = null;
  }

  function activate({ linkId } = {}) {
    if (!journal) throw fail('unavailable', 'messenger not started');
    journal.activate(linkId);
  }

  /** After a saveLink or a share change. A link that is no longer active: its session closes. A change that may narrow
   *  what the link reaches mints a new authorization generation, so updates of earlier work are never pushed under the new
   *  permissions (the caller can still ask GetTask, which checks live). Only a change known not to narrow anything (a
   *  rename) passes { narrowed: false }. */
  function onLinkChanged(linkId, { narrowed = true } = {}) {
    if (!journal) return;
    const link = links.getLink(linkId);
    if (link && link.state === 'active') {
      if (narrowed !== false) { try { if (journal.get(linkId)) journal.bumpGeneration(linkId); } catch (e) { log('bump failed'); } }
      return;
    }
    const entry = perLink.get(linkId);
    if (entry) closeSession(entry, 'link_state');
    try { journal.bumpGeneration(linkId); } catch (e) { log('bump failed'); }
  }

  /** Ask the other install for its roster (status.subscribe): it arrives as 'remote-roster' events and through remoteRoster(). */
  async function subscribeStatus(linkId, enabled = true) {
    const entry = perLink.get(linkId);
    const s = entry && entry.session;
    if (!s || s.phase !== 'ready' || !s.caps.includes('status1')) return false;
    const r = await s.request('x_maestro/status.subscribe', { enabled: enabled !== false }, { lane: 2 });
    return !!(r && r.enabled);
  }
  /** The roster the other install last sent, [{ slug, state }] by slug; empty when none or the connection ended. */
  function remoteRoster(linkId) {
    const entry = perLink.get(linkId);
    return entry ? entry.handler.remoteRoster() : [];
  }
  /** The visible roster of a link changed (an agent started or stopped, a share changed): send it again if the link subscribed. */
  function refreshRoster(linkId) {
    const entry = perLink.get(linkId);
    return !!(entry && entry.handler.pushRoster(entry.session));
  }

  function callOf(linkId) {
    const entry = perLink.get(linkId);
    if (!entry) throw fail('unavailable', 'no link session');
    return entry.call;
  }

  /** Send bytes to the other install as a model transfer (name 'model-request' or 'model-result') through this link's engine.
   *  Resolves { fileId, sha256, size }, the handle the other side's end returned. */
  async function sendFile(linkId, { name, bytes } = {}, { signal } = {}) {
    const entry = perLink.get(linkId);
    const s = entry && entry.session;
    if (!s || s.phase !== 'ready') throw fail('unavailable', 'no ready session');
    const eng = engineFor(linkId);
    if (!eng || !eng.sender) throw fail('unavailable', 'transfers off');
    // reserve the bytes against the link budget before anything goes out (agent '_files': the rpm and concurrent checks skip it); settled when
    // the other side's end answered, released when the transfer failed
    const size = bytes ? bytes.length : 0;
    const bg = deps.budget || (deps.modelDeps && deps.modelDeps.budget) || (() => { try { return require('../budget').getBudget(); } catch (e) { return null; } })();
    let res = null;
    try { res = bg ? bg.reserve({ linkId, agent: '_files', estTokens: 1, estCost: 0, paid: false, estGpuMs: 0, estBytes: size }) : null; } catch (e) { res = null; }
    // the budget's link limits describe what the OTHER side may make this install do: an install with no share record for the link
    // (it only uses a linked model) sends its own request without a reservation; any other refusal still refuses
    if (res && !res.ok && res.code === 'no-share') res = { ok: true, handle: null };
    if (!res || !res.ok) throw fail('quota', 'link budget');
    let out;
    try { out = await eng.sender.send({ name, bytes, rpc: eng.wire.rpc, sendChunk: eng.wire.sendChunk, signal }); } catch (e) {
      try { if (res.handle) bg.release(res.handle); } catch (e2) { /* the budget sweeps what is left */ }
      throw e;
    }
    try { if (res.handle) bg.settle(res.handle, { bytes: size }); } catch (e) { /* ignore */ }
    return out;
  }

  function status(linkId) {
    const entry = perLink.get(linkId);
    if (!entry || !entry.session || !journal) return { phase: 'closed' };
    return Object.assign({}, entry.session.status(), { resets: { lastHour: journal.resetsInLastHour(linkId) } });
  }
  function statusAll() {
    const out = {};
    for (const id of perLink.keys()) out[id] = status(id);
    return out;
  }

  Object.assign(ev, {
    start, stop, activate, onLinkChanged, status, statusAll, subscribeStatus, remoteRoster, refreshRoster,
    listRemote: async (linkId) => callOf(linkId).listRemote(),
    // models1 (lib/net/linked-models): the other install's shared models, and one inference on one of them
    modelsList: async (linkId, after) => callOf(linkId).modelsList(after),
    modelsChat: async (linkId, params, opts) => callOf(linkId).modelsChat(params, opts),
    /** Close a model session on the other install (fire and forget; never throws). */
    modelsSessionClose: async (linkId, id) => { try { return await callOf(linkId).modelsSessionClose(id); } catch { return false; } },
    /** Does the ready session of this link offer models2 (model sessions)? */
    hasModels2: (linkId) => { const e = perLink.get(linkId); const s = e && e.session; return !!(s && s.phase === 'ready' && s.caps.includes('models2')); },
    /** Does the ready session of this link offer models1? false when there is none. */
    hasModels: (linkId) => { const e = perLink.get(linkId); const s = e && e.session; return !!(s && s.phase === 'ready' && s.caps.includes('models1')); },
    /** The transfer engine of a link (null when off); sendFile(linkId, { name, bytes }) sends one model transfer through it. */
    transfers: engineFor, sendFile,
    /** The caller side's say on an inbound 'model-result' transfer: fn(linkId, name, size) -> true to accept. Absent: refused. */
    setAcceptModelResult: (fn) => { modelResultHook = typeof fn === 'function' ? fn : null; },
    send: async ({ linkId, ...rest } = {}) => callOf(linkId).send(rest),
    getRemote: async (linkId, taskId, caller) => callOf(linkId).getRemote(taskId, caller),
    cancelRemote: async (linkId, taskId, caller) => callOf(linkId).cancelRemote(taskId, caller),
    /** The task_route row's identity for a calling task: { caller, slug, agent } (agent from the parsed destination), else null. */
    routeOf: (taskId) => {
      try {
        if (!journal || typeof journal.getRoute !== 'function') return null;
        const r = journal.getRoute(taskId);
        if (!r || r.direction !== 'calling') return null;
        const dest = r.destination && typeof r.destination === 'object' ? r.destination : null;
        return { caller: r.caller, slug: r.slug, agent: dest && typeof dest.agent === 'string' ? dest.agent : null };
      } catch (_) { return null; }
    },
    followUpRemote: async (linkId, taskId, caller, text) => callOf(linkId).followUpRemote(taskId, caller, text),
  });
  return ev;
}

module.exports = { createMessenger };
