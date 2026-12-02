'use strict';
// createMessenger: owns the journal, one session per active link, and the caller side objects.

const { EventEmitter } = require('events');
const crypto = require('crypto');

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
} = {}) {
  const ev = new EventEmitter();
  const lookupAgent = deps.getAgent || ((name) => { try { return require('../../agents').getAgentsSync().find((a) => a && a.name === name) || null; } catch (_) { return null; } });
  const bootId = crypto.randomBytes(16).toString('hex');
  const perLink = new Map(); // linkId -> { call, serve, handler, resetCounter, session }
  let journal = null;
  let started = false;
  let onConn = null;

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
    }
  }

  function build(linkId, link) {
    let entry = perLink.get(linkId);
    if (entry) return entry;
    const { createCall } = require('./call');
    const createServe = lazy('serve', 'createServe');
    const createHandler = lazy('rpc', 'createHandler');
    const serve = createServe({ linkId, kind: link.kind, shares: links, rules, tasks, journal, bootId, dataDir, modelDeps: deps.modelDeps, log });
    const call = createCall({
      linkId, journal, deliver, rules, getAgent: lookupAgent,
      getLinkName: () => { const l = links.getLink(linkId); return l && l.name ? l.name : ''; },
      bootId, log,
      onUpdate: (u) => ev.emit('remote-update', u),
    });
    const handler = createHandler({
      linkId, kind: link.kind, serve, call, log,
      roster: () => rosterOf(linkId),
      onRoster: (agents) => ev.emit('remote-roster', { linkId, agents, at: now() }),
    });
    const resetCounter = require('./hello').createResetCounter({ now });
    entry = { call, serve, handler, resetCounter, inFlight: new Map(), session: null };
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
    /** Does the ready session of this link offer models1? false when there is none. */
    hasModels: (linkId) => { const e = perLink.get(linkId); const s = e && e.session; return !!(s && s.phase === 'ready' && s.caps.includes('models1')); },
    send: async ({ linkId, ...rest } = {}) => callOf(linkId).send(rest),
    getRemote: async (linkId, taskId, caller) => callOf(linkId).getRemote(taskId, caller),
    cancelRemote: async (linkId, taskId, caller) => callOf(linkId).cancelRemote(taskId, caller),
    followUpRemote: async (linkId, taskId, caller, text) => callOf(linkId).followUpRemote(taskId, caller, text),
  });
  return ev;
}

module.exports = { createMessenger };
