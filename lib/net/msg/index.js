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
} = {}) {
  const ev = new EventEmitter();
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
    const serve = createServe({ linkId, kind: link.kind, shares: links, rules, tasks, journal, bootId });
    const call = createCall({
      linkId, journal, deliver,
      getLinkName: () => { const l = links.getLink(linkId); return l && l.name ? l.name : ''; },
      bootId, log,
      onUpdate: (u) => ev.emit('remote-update', u),
    });
    const handler = createHandler({ linkId, kind: link.kind, serve, call, log });
    const resetCounter = require('./hello').createResetCounter({ now });
    entry = { call, serve, handler, resetCounter, session: null };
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
        handler: entry.handler, resetCounter: entry.resetCounter, log,
        onPhase: (p, why) => emitLink(conn.linkId, p, why),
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

  function start() {
    if (started || !isOn()) return;
    started = true;
    const { createJournal } = require('./journal');
    journal = deps.journal || createJournal({ dataDir, now });
    onConn = onConnection;
    if (manager && typeof manager.on === 'function') manager.on('connection', onConn);
    // Call sides recover lazily: at the first ready of each link's session (call.onReady).
  }

  function stop() {
    if (!started) return;
    started = false;
    if (manager && onConn && typeof manager.removeListener === 'function') manager.removeListener('connection', onConn);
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

  function onLinkChanged(linkId) {
    if (!journal) return;
    const link = links.getLink(linkId);
    if (link && link.state === 'active') return;
    const entry = perLink.get(linkId);
    if (entry) closeSession(entry, 'link_state');
    try { journal.bumpGeneration(linkId); } catch (e) { log('bump failed'); }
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
    start, stop, activate, onLinkChanged, status, statusAll,
    listRemote: async (linkId) => callOf(linkId).listRemote(),
    send: async ({ linkId, ...rest } = {}) => callOf(linkId).send(rest),
    getRemote: async (linkId, taskId, caller) => callOf(linkId).getRemote(taskId, caller),
    cancelRemote: async (linkId, taskId, caller) => callOf(linkId).cancelRemote(taskId, caller),
    followUpRemote: async (linkId, taskId, caller, text) => callOf(linkId).followUpRemote(taskId, caller, text),
  });
  return ev;
}

module.exports = { createMessenger };
