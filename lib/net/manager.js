'use strict';
// One live connection per link (see design: lib/net/manager.js).

const { EventEmitter } = require('node:events');
const { createConn } = require('./conn');

const EXPORTER_LABEL = 'EXPORTER-MyMaestroNet-v1';

// Host part of an address, without port; IPv4-mapped IPv6 equals the plain IPv4 address.
function hostOf(addr) {
  if (typeof addr !== 'string' || !addr) return null;
  let h = addr.trim();
  const br = /^\[([^\]]+)\](?::\d+)?$/.exec(h);
  if (br) h = br[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(h)) h = h.replace(/:\d+$/, '');
  h = h.toLowerCase();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (m) h = m[1];
  return h;
}

const QUARANTINE_RETRY_MS = 30000;

function createManager({ links, keys, log, now, probeMs = 2000, notify, quarantineRetryMs = QUARANTINE_RETRY_MS } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const logf = typeof log === 'function' ? log : () => {};
  const mgr = new EventEmitter();
  const live = new Map();    // linkId -> conn
  const epochs = new Map();  // linkId -> last epoch handed out
  const queues = new Map();  // linkId -> promise tail (adopts for one link run one at a time)
  const all = new Set();     // every conn not yet closed (live or waiting)
  const quarantined = new Set();   // links flagged here whose 'flagged' state is not saved yet: refused at once, whatever the stored state says
  let retryTimer = null;

  function keyOpsFor(linkId) {
    return {
      beginReplace: () => keys.beginReplace(linkId),
      signCurrent: (d) => keys.signWith(linkId, 'current', d),
      signNext: (d) => keys.signWith(linkId, 'next', d),
      finishReplace: () => keys.finishReplace(linkId),
      abortReplace: () => keys.abortReplace(linkId),
      offerPeerNext: (hex) => keys.offerPeerNext(linkId, hex),
    };
  }

  function persistFlag(linkId, addresses) {
    links.update(linkId, { state: 'flagged', flagged: { at: clock(), addresses } });
  }
  function retryQuarantine() {
    retryTimer = null;
    for (const [linkId, addresses] of [...pendingFlags]) {
      try {
        const rec = links.get(linkId);
        // a link that is gone needs nothing; any other stored state (active, needs-confirm, paused, ...) is overwritten:
        // the quarantine and the pending flag stay until 'flagged' is really saved
        if (rec && rec.state !== 'removed') persistFlag(linkId, addresses);
      } catch (e) { logf('net manager: saving flagged for ' + linkId + ' failed again: ' + (e && e.message)); continue; }
      pendingFlags.delete(linkId);
      quarantined.delete(linkId);
    }
    if (pendingFlags.size) armRetry();
  }
  function armRetry() {
    if (retryTimer) return;
    retryTimer = setTimeout(retryQuarantine, quarantineRetryMs);
    if (retryTimer.unref) retryTimer.unref();
  }
  const pendingFlags = new Map();   // linkId -> addresses, still to be saved as flagged

  function linkState(linkId) {
    let rec = null;
    try { rec = links.get(linkId); } catch { rec = null; }
    return rec ? rec.state : null;
  }

  function destroySocket(socket) { try { socket.destroy(); } catch { /* ignore */ } }

  function makeLive(conn, viaNext) {
    live.set(conn.linkId, conn);
    mgr.emit('connection', conn);
    if (viaNext) {
      try { keys.promotePeerNext(conn.linkId); } catch (e) { logf('net manager: promotePeerNext failed: ' + (e && e.message)); }
    }
    let due = false;
    try { const p = keys.pin(conn.linkId); due = !!(p && p.rekeyDue); } catch { due = false; }
    if (due && !conn.closed) {
      conn.rekey().catch((e) => logf('net manager: rekey failed: ' + (e && e.message)));
    }
  }

  async function decide(conn, viaNext) {
    const linkId = conn.linkId;
    if (conn.closed) return;
    const state = linkState(linkId);
    if (state !== 'active' || quarantined.has(linkId)) { conn.close('refused'); return; }
    const old = live.get(linkId);
    if (!old || old.closed) { makeLive(conn, viaNext); return; }
    const answered = await old.ping(probeMs);
    if (conn.closed) return;                      // the newcomer died while waiting
    const nowOld = live.get(linkId);
    if (!answered || nowOld !== old || old.closed) {
      if (!old.closed) old.close('replaced');
      if (live.get(linkId) === old) live.delete(linkId);
      const st = linkState(linkId);
      if (st !== 'active' || quarantined.has(linkId)) { conn.close('refused'); return; }
      makeLive(conn, viaNext);
      return;
    }
    const a = hostOf(old.remoteAddress);
    const b = hostOf(conn.remoteAddress);
    if (a && b && a === b) {
      old.close('replaced');
      if (live.get(linkId) === old) live.delete(linkId);
      makeLive(conn, viaNext);
      return;
    }
    // Two live connections from different hosts: someone else may hold the key.
    const addresses = [old.remoteAddress, conn.remoteAddress];
    quarantined.add(linkId);   // first in memory: nothing is admitted for this link from here on, even if saving fails
    old.close('duplicate');
    conn.close('duplicate');
    live.delete(linkId);
    let saved = true;
    try { persistFlag(linkId, addresses); quarantined.delete(linkId); }
    catch (e) {
      saved = false;
      logf('net manager: links.update failed: ' + (e && e.message));
      pendingFlags.set(linkId, addresses);
      armRetry();
    }
    let name = linkId;
    try { const rec = links.get(linkId); if (rec && rec.name) name = rec.name; } catch { /* ignore */ }
    if (typeof notify === 'function') {
      try { notify(`MyMaestroNet link "${name}" was closed: two live connections from different addresses (${addresses.join(', ')}). The link is marked flagged.${saved ? '' : ' The change could not be saved yet; the link stays blocked and saving is tried again.'}`); } catch { /* ignore */ }
    }
    mgr.emit('flagged', { linkId, addresses });
  }

  function adopt(socket, { linkId, role, viaNext = false } = {}) {
    const state = linkState(linkId);
    if (state !== 'active' || quarantined.has(linkId)) { destroySocket(socket); return null; }
    let exporter;
    try {
      exporter = socket.exportKeyingMaterial(32, EXPORTER_LABEL, Buffer.alloc(0));
      if (!Buffer.isBuffer(exporter) || exporter.length !== 32) throw new Error('exporter is not 32 bytes');
    } catch (e) {
      logf('net manager: no exporter: ' + (e && e.message));
      destroySocket(socket);
      return null;
    }
    const epoch = (epochs.get(linkId) || 0) + 1;
    epochs.set(linkId, epoch);
    const conn = createConn({ socket, linkId, role, epoch, exporter, keyOps: keyOpsFor(linkId), log, now: clock });
    all.add(conn);
    conn.on('close', (reason, info) => {
      all.delete(conn);
      if (live.get(linkId) === conn) live.delete(linkId);
      mgr.emit('closed', conn, reason);
      if (info && info.fromPeer === true && reason === 'removed') mgr.emit('peerRemoved', conn.linkId, conn);
    });
    const prev = queues.get(linkId) || Promise.resolve();
    const task = prev.then(() => decide(conn, viaNext)).catch((e) => {
      logf('net manager: adopt failed: ' + (e && e.message));
      conn.close('internal');
    });
    queues.set(linkId, task);
    task.then(() => { if (queues.get(linkId) === task) queues.delete(linkId); });
    return conn;
  }

  function get(linkId) {
    const c = live.get(linkId);
    return c && !c.closed ? c : null;
  }

  function closeAll(reason = 'shutdown') {
    for (const c of [...all]) c.close(reason);
    live.clear();
  }

  function list() {
    return [...live.values()].filter((c) => !c.closed).map((c) => ({
      linkId: c.linkId, role: c.role, epoch: c.epoch, openedAt: c.openedAt, remoteAddress: c.remoteAddress,
    }));
  }

  /** hold(linkId): nothing is admitted for the link from now on (in memory), whatever its stored state says; release(linkId) ends that
   *  (a link that is also waiting for its 'flagged' to be saved stays quarantined). Used while a state that ends access is not saved yet. */
  function hold(linkId) { quarantined.add(linkId); const c = live.get(linkId); if (c && !c.closed) c.close('refused'); }
  function release(linkId) { if (!pendingFlags.has(linkId)) quarantined.delete(linkId); }

  return Object.assign(mgr, { adopt, get, closeAll, list, hold, release });
}

module.exports = { createManager, hostOf };
