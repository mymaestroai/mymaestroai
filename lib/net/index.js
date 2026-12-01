'use strict';
// MyMaestroNet: the pieces put together.
//
//   createNet({ dataDir, hubKeyFile, getSettings, isOn, log, notify, onActivate, interfaces })
//     -> { start(), stop(), applySettings(), status(), pairing, confirmLive(), rekey(linkId), connections }
//   getNet() -> the one instance of the hub (real data folder; nothing is made on disk while the switch is off)
//
// Nothing listens and nothing dials unless isOn() AND there is a reason: a window open (the pairing listener, owned by pairing.js),
// an active link of role 'listener' (the link listener), an active link of role 'dialer' (the dialer). When the keys do not belong
// to this install (binding 'needs-confirm') every active link becomes 'needs-confirm' and nothing listens or dials.
// With the switch off, every call here is quiet: no file is read or made.

const path = require('node:path');
const addr = require('./addr');
const { createKeys } = require('./keys');
const { createLinks } = require('./links');
const { createManager } = require('./manager');
const { createLinkListener } = require('./listener');
const { createDialer } = require('./dialer');
const { createPairing } = require('./pairing');

const quiet = (fn) => { try { return fn(); } catch { return undefined; } };

function netError(code, message) { return Object.assign(new Error(message), { code }); }

function createNet({
  dataDir, hubKeyFile, ensureHubKey = null, getSettings = () => ({}), isOn = () => require('./enabled').isOn(), log = () => {}, notify, onActivate, interfaces, now = Date.now,
  keys: keysIn, links: linksIn, pairingLimits, listenerOptions, dialerOptions, selfName,
  // the message layer (lib/net/msg, package M; wired by M2): deliver = the answers' delivery (lib/net/link-tools); the rest are test hooks
  deliver = null, createMessenger: createMessengerIn = null, tasks: tasksIn = null, linkTools: linkToolsIn = null, shares: sharesIn = null,
} = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('net: dataDir must be an absolute path');
  const say = (m) => quiet(() => log(`[mmnet] ${m}`));
  const keys = keysIn || createKeys({ dataDir, hubKeyFile, ensureHubKey, now });
  const links = linksIn || createLinks({ dataDir, now });
  const manager = createManager({ links, keys, log, now, notify });

  const listenList = () => {
    const s = quiet(() => getSettings()) || {};
    const n = s.net && typeof s.net === 'object' ? s.net : {};
    return Array.isArray(n.listen) ? n.listen.filter((x) => typeof x === 'string') : [];
  };
  const linkTargets = () => addr.listenTargets(listenList(), interfaces);

  const listener = createLinkListener({ keys, links, manager, getTargets: linkTargets, log, ...(listenerOptions || {}) });
  const dialer = createDialer({ keys, links, manager, log, now, ...(dialerOptions || {}) });

  // ── the message layer (package M) on top of the connections: made while links are on, stopped with everything else ──
  let msg = null;
  const linkTools = () => { if (linkToolsIn) return linkToolsIn; try { return require('./link-tools'); } catch { return null; } };
  const sharesMod = () => sharesIn || require('./shares');
  /** Does this core run a message layer: a task store handed in, or the hub's own data folder (where the shared store lives)? */
  function messengerExpected() {
    if (tasksIn) return true;
    const sharedDir = path.resolve(process.env.HUB_NET_DATA_DIR || path.join(__dirname, '..', '..', 'data'));
    return path.resolve(dataDir) === sharedDir;
  }
  /** The running messenger, made and started on first need while links are on; null when off. A failure is logged, never thrown. */
  function ensureMessenger() {
    if (msg || !isOn()) return msg;
    try {
      // the hub's one task store lives in its own data folder (lib/net/tasks.js getTasks); a core made on another folder (tests, a copy)
      // never opens it: the message layer stays off there unless a tasks instance is handed in
      if (!messengerExpected()) { say('message layer not started (no task store for this data folder)'); return null; }
      const lt = linkTools();
      if (lt && typeof lt.configure === 'function') lt.configure({ dataDir });   // before start: pending answers may be delivered during it
      const tasks = tasksIn || (() => { const t = require('./tasks').getTasks(); t.init(); return t; })();
      const create = createMessengerIn || require('./msg/index').createMessenger;
      const m = create({
        dataDir, manager, links: sharesMod(), rules: require('./rules'), tasks, isOn, now, log: say,
        deliver: deliver || (async (x) => { const t = linkTools(); if (!t || typeof t.deliver !== 'function') throw netError('unavailable', 'no delivery'); return t.deliver(x); }),
      });
      m.start();
      msg = m;
      if (lt && typeof lt.bind === 'function') lt.bind(m);
    } catch (e) { say(`message layer not started (${(e && (e.code || e.message)) || 'error'})`); msg = null; }
    return msg;
  }
  function stopMessenger() {
    const m = msg;
    msg = null;
    if (!m) return;
    quiet(() => { const lt = linkTools(); if (lt && typeof lt.unbind === 'function') lt.unbind(); });
    try { m.stop(); } catch (e) { say(`message layer stop failed (${(e && e.code) || 'error'})`); }
  }
  /** A link or its share changed: the message layer re-reads it at once (a narrowing fences pending work) and refreshes the roster. */
  function messengerLinkChanged(linkId, narrowed = true) {
    if (!msg || typeof linkId !== 'string' || !linkId) return;
    quiet(() => msg.onLinkChanged(linkId, { narrowed: narrowed !== false }));
    quiet(() => msg.refreshRoster(linkId));
  }
  const onShareChanged = (linkId, o) => messengerLinkChanged(linkId, !(o && o.narrowed === false));
  // Called by pairing before a link turns active: the message layer's journal row first (a missing row would be lost state), then the
  // caller's own hook. A messenger that cannot record the link fails the pairing (no active link without its journal).
  async function activateLink(info) {
    const m = ensureMessenger();
    // a core on another data folder with no task store handed in has no message layer by design (as before package M): it pairs
    // without one; on the hub's own folder (or with a store handed in) a messenger that did not start fails the pairing
    if (!m && messengerExpected()) throw netError('unavailable', 'the message layer is not running');
    if (m) m.activate({ linkId: info.linkId, kind: info.kind, role: info.role });
    if (typeof onActivate === 'function') return onActivate(info);
    return undefined;
  }

  const pairing = createPairing({
    keys, links, log, now, onActivate: activateLink, selfName, interfaces, limits: pairingLimits,
    getTargets: (addresses) => addr.listenTargets(Array.isArray(addresses) && addresses.length ? addresses : listenList(), interfaces),
    guard: () => {
      if (!isOn()) return 'off';
      let binding;
      try { binding = keys.bindingState(); } catch { binding = 'needs-confirm'; }
      return binding === 'needs-confirm' ? 'needs-confirm' : null;
    },
    onLinked: () => { applySettings().catch(() => {}); },
    // the port this side's link listener runs on, or will run on: the first listen target's port, else the default
    linkPort: () => {
      const running = listenerKey !== null ? listener.ports() : [];
      if (running.length && running[0].port) return running[0].port;
      const t = linkTargets();
      return t.length && Number.isInteger(t[0].port) && t[0].port > 0 ? t[0].port : addr.DEFAULT_PORT;
    },
  });

  let listenerKey = null;     // JSON of the targets the link listener runs on (null: not running)
  let lastFaults = [];        // why the link listener did not come up on the last try (shown until it does)
  let dialerRunning = false;
  let hooked = false;
  let chain = Promise.resolve();
  let again = false;

  const onLinksChanged = (ev) => {
    if (isOn()) schedule();
    if (ev && typeof ev.id === 'string') messengerLinkChanged(ev.id, ev.type !== 'create');   // pause, flag, removal: fenced at once
  };
  let shareUnhook = null;
  function schedule() {
    if (again) return;
    again = true;
    setImmediate(() => { again = false; applySettings().catch(() => {}); });
  }
  function hook() {
    if (hooked) return;
    hooked = true;
    if (typeof links.on === 'function') links.on('changed', onLinksChanged);
    // share changes (lib/net/shares.js onChange: setShare, saveLink, removeLink, dropShare, forgetAgent) reach the message layer at once
    quiet(() => { const s = sharesMod(); if (!shareUnhook && typeof s.onChange === 'function') shareUnhook = s.onChange(onShareChanged); });
  }
  function unhook() {
    if (!hooked) return;
    hooked = false;
    if (typeof links.removeListener === 'function') links.removeListener('changed', onLinksChanged);
    else if (typeof links.off === 'function') links.off('changed', onLinksChanged);
    if (typeof shareUnhook === 'function') quiet(shareUnhook);
    shareUnhook = null;
  }

  async function stopServices() {
    if (dialerRunning) { dialer.stop(); dialerRunning = false; }
    if (listenerKey !== null) { listenerKey = null; await listener.stop(); }
    manager.closeAll('stopped');
  }

  async function stopAll() {
    unhook();
    await stopServices();
    await pairing.stop();   // also ends an open() or redeem() that has not published its run yet
    stopMessenger();        // sessions and the message layer's database closed; nothing is lost (pending answers wait)
  }

  /** Closes every live connection whose link is not 'active' now (paused, needs-confirm, flagged, removed, pairing, or gone). */
  function closeInactive(list) {
    const active = new Set(list.filter((l) => l && l.state === 'active').map((l) => l.id));
    for (const c of manager.list()) {
      if (active.has(c.linkId)) continue;
      const conn = manager.get(c.linkId);
      if (conn) quiet(() => conn.close('not_active'));
    }
  }

  async function doApply() {
    if (!isOn()) { await stopAll(); return; }
    hook();
    let binding;
    try { binding = keys.bindingState(); } catch { binding = 'needs-confirm'; }
    if (binding === 'needs-confirm') {
      let list = [];
      try { list = links.list(); } catch (e) { say(`links could not be read (${(e && e.code) || 'error'})`); }
      for (const l of list) {
        if (l.state !== 'active') continue;
        try { links.update(l.id, { state: 'needs-confirm' }); } catch (e) { say(`link ${l.id} could not be set to needs-confirm (${(e && e.code) || 'error'})`); }
      }
      await stopServices();
      await pairing.cancel();
      return;
    }
    let list = [];
    let listed = false;
    try { list = links.list(); listed = true; } catch (e) { say(`links could not be read (${(e && e.code) || 'error'})`); }
    if (listed) closeInactive(list);   // only when the links were really read: an unreadable file must not close everything
    ensureMessenger();   // before the listener and the dialer: every connection they open finds the message layer listening
    const active = list.filter((l) => l && l.state === 'active');
    const needListener = active.some((l) => l.role === 'listener');
    const needDialer = active.some((l) => l.role === 'dialer');
    if (needListener) {
      const key = JSON.stringify(linkTargets());
      if (listenerKey !== key) {
        if (listenerKey !== null) await listener.stop();
        listenerKey = key;
        await listener.start();
        // a target that did not bind (the port still held by a closing pairing window, or by another program) is tried
        // again on the next pass (the 15 s look, a links change): never left half-started for good
        const faults = listener.faults();
        lastFaults = faults;
        if (faults.length) say(`link listener not fully up (${faults.join('; ')}); trying the missing addresses again on the next pass`);
      } else if (listener.faults().length) {
        // a target that did not bind (the port still held by a closing pairing window, or by another program) is tried
        // again on each pass; the servers that run are never restarted for it
        await listener.retry();
        lastFaults = listener.faults();
      } else lastFaults = [];
    } else if (listenerKey !== null) { listenerKey = null; await listener.stop(); }
    if (needDialer && !dialerRunning) { dialerRunning = true; dialer.start(); }
    else if (!needDialer && dialerRunning) { dialerRunning = false; dialer.stop(); }
  }

  /** Looks at the switch, the keys and the links again and starts or stops what has to run. Safe to call at any time. */
  function applySettings() {
    chain = chain.then(doApply, doApply).catch((e) => { say(`apply failed (${(e && e.code) || 'error'})`); });
    return chain;
  }

  function start() { return isOn() ? applySettings() : Promise.resolve(); }
  function stop() { chain = chain.then(stopAll, stopAll).catch(() => {}); return chain; }

  function status() {
    if (!isOn()) return { on: false };
    let binding = 'needs-confirm';
    try { binding = keys.bindingState(); } catch { /* shown as needs-confirm */ }
    let list = [];
    try { list = links.list(); } catch { list = []; }
    return {
      on: true,
      binding,
      listening: listenerKey === null ? [] : listener.ports(),
      faults: listenerKey === null ? lastFaults.slice() : listener.faults(),
      links: list.map((l) => ({ id: l.id, name: l.name, kind: l.kind, role: l.role, state: l.state })),
      connections: manager.list(),
      pairing: pairing.status(),
    };
  }

  /** The owner says this copy is the live one: keys get replaced on the next connection, and links that were waiting go active again. */
  async function confirmLive() {
    if (!isOn()) throw netError('off', 'MyMaestroNet is off.');
    await keys.confirmLive();
    const restored = [];
    for (const l of links.list()) {
      if (l.state !== 'needs-confirm') continue;
      let hasKeys = false;
      try { hasKeys = !!keys.pin(l.id) && !!keys.spki(l.id); } catch { hasKeys = false; }
      if (!hasKeys) continue;
      links.update(l.id, { state: 'active' });
      restored.push(l.id);
    }
    await applySettings();
    return { restored };
  }

  async function rekey(linkId) {
    if (!isOn()) throw netError('off', 'MyMaestroNet is off.');
    const conn = manager.get(linkId);
    if (!conn) throw netError('no_connection', 'This link has no live connection to change keys on.');
    await conn.rekey();
    return true;
  }

  /** The core's part of removing a link: its live connection closes and its keys and pin are erased. */
  async function removeLinkCore(linkId) {
    const conn = manager.get(linkId);
    if (conn) quiet(() => conn.close('removed'));
    keys.dropLink(linkId);
    return true;
  }

  // every live connection also answers peerName (the other side's name as given at pairing), for the Links page
  manager.on('connection', (conn) => {
    if (Object.prototype.hasOwnProperty.call(conn, 'peerName')) return;
    Object.defineProperty(conn, 'peerName', { enumerable: true, get() { try { const l = links.get(conn.linkId); return (l && l.peerName) || ''; } catch { return ''; } } });
  });

  return { start, stop, applySettings, status, pairing, confirmLive, rekey, connections: manager, removeLinkCore, messenger: () => msg };
}

/** Registers the core's removal step with the removal registry, when there is one. `reg` is for tests; by default lib/net/removal.js is looked for. */
function registerCoreRemoval(inst, reg) {
  if (reg === undefined) {
    try { reg = require('./removal'); } catch (e) { if (e && e.code !== 'MODULE_NOT_FOUND') throw e; }
  }
  if (reg && typeof reg.onRemove === 'function') {
    reg.onRemove('connection', async (linkId) => { await inst.removeLinkCore(linkId); });
    return true;
  }
  return false;
}

/** removeLinkCore(linkId[, net]): the same step on a given instance, or on the hub's one instance once it exists. */
async function removeLinkCore(linkId, inst) {
  const n = inst || singleton;
  if (!n) return false;
  return n.removeLinkCore(linkId);
}

// ───────────── the one instance of the hub ─────────────

let singleton = null;
let applyTimer = null;

function getNet() {
  if (singleton) return singleton;
  const dataDir = path.join(__dirname, '..', '..', 'data');
  const hubKeyFile = quiet(() => path.join(require('../auth').resolveAuthDir(), '.auth-key'));
  const net = createNet({
    dataDir,
    hubKeyFile,
    // a fresh install has no data/.auth-key until something needs it: the accounts code makes it (lib/auth getAuthKey)
    ensureHubKey: () => require('../auth').getAuthKey(),
    getSettings: () => ({ net: require('../settings').getSetting('net', null) }),
    log: (m) => console.log(m),
    notify: (text) => console.log(`[mmnet] ${text}`),
  });
  const rawStart = net.start;
  const rawStop = net.stop;
  singleton = Object.assign({}, net, {
    start() {
      // the switch is looked at again every 15 seconds; with it off, a look does nothing and touches no file
      if (!applyTimer) {
        applyTimer = setInterval(() => { net.applySettings().catch(() => {}); }, 15000);
        if (applyTimer.unref) applyTimer.unref();
      }
      return rawStart();
    },
    stop() {
      if (applyTimer) { clearInterval(applyTimer); applyTimer = null; }
      return rawStop();
    },
  });
  registerCoreRemoval(singleton);   // once: the singleton is made once per process
  return singleton;
}

module.exports = { createNet, getNet, removeLinkCore, registerCoreRemoval };
