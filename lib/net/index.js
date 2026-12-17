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

const fs = require('node:fs');
const path = require('node:path');
const addr = require('./addr');
const { createKeys } = require('./keys');
const { createLinks } = require('./links');
const { createManager } = require('./manager');
const { createLinkListener } = require('./listener');
const { createDialer } = require('./dialer');
const { createPairing } = require('./pairing');

const quiet = (fn) => { try { return fn(); } catch { return undefined; } };

/** The other side's name for an event: a string, control characters removed, trimmed, at most 80 characters; '' when unknown. */
function cleanPeerName(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim().slice(0, 80).trim();
}

/** What a links 'changed' event ({ type, id }) is told to the pages as, or null (a 'create' says nothing: pairing's onLinked covers it). */
function linkEventFor(ev) {
  if (!ev || typeof ev.id !== 'string' || !ev.id) return null;
  if (ev.type === 'remove' || ev.type === 'forget') return { kind: 'removed', linkId: ev.id };
  if (ev.type === 'update') return { kind: 'changed', linkId: ev.id };
  return null;
}

function netError(code, message) { return Object.assign(new Error(message), { code }); }

function createNet({
  dataDir, hubKeyFile, ensureHubKey = null, getSettings = () => ({}), isOn = () => require('./enabled').isOn(), log = () => {}, notify, onActivate, interfaces, now = Date.now,
  keys: keysIn, links: linksIn, pairingLimits, listenerOptions, dialerOptions, selfName,
  // the message layer (lib/net/msg, package M; wired by M2): deliver = the answers' delivery (lib/net/link-tools); the rest are test hooks
  deliver = null, createMessenger: createMessengerIn = null, tasks: tasksIn = null, linkTools: linkToolsIn = null, shares: sharesIn = null,
  busyOf = null,   // (agentName) -> bool: is a turn of that agent running (tests hand a stub; the default reads sdk-chat)
  endedRetryMs = 5000,   // how soon an 'ended-by-peer' that could not be saved is tried again
  publishEvent = () => {},   // (type, data): tells open pages a link was made, changed or removed (getNet wires the hub's event bus)
  pushNotice = null,         // ({ title, body, url }): the admin push notice when the other side changes what it shares (default: lib/push)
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
  let rosterUnhook = null;    // unsubscribe from the hub turn stream (armed with the messenger)
  let refreshing = false;     // a roster refresh is running (its 1 s trailing window is open)
  let refreshPending = false; // a turn event arrived during the window: one more refresh when it closes
  /** The busy state of a shared agent for the roster: 'busy' while a turn runs on this install, 'idle' otherwise. A failure
   *  (the turn registry not loaded, another data folder) reads as idle: the roster still lists the agent, it just shows idle. */
  function busyStateOf(agentName, busySrc = null) {
    let busy = false;
    try {
      // a handed-in busy source (tests) wins; otherwise the option's (if given); otherwise sdk-chat's turn registry
      const fn = busySrc || busyOf || ((n) => { const s = require('../sdk-chat'); return typeof s.isAgentActive === 'function' ? s.isAgentActive(n) === true : false; });
      busy = fn(agentName) === true;
    } catch { busy = false; }
    return busy ? 'busy' : 'idle';
  }
  /** The roster a link sees now: its visible shared agents (the same filter the messenger's default applies) each marked
   *  'busy' while a turn of that agent runs on this install, 'idle' otherwise. */
  function rosterOf(linkId, busySrc = null) {
    const lookupAgent = (n) => { try { return require('../agents').getAgentsSync().find((a) => a && a.name === n) || null; } catch { return null; } };
    return require('./msg/status').visibleRoster({ shares: sharesMod(), rules: require('./rules'), linkId, lookupAgent, stateOf: (n) => busyStateOf(n, busySrc) });
  }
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
        // the roster a link sees, with live busy state: the same visible agents the default builds, but each marked 'busy'
        // while a turn of that agent runs on this install (the default marks every one 'idle', so a busy agent was never reported)
        roster: (linkId) => rosterOf(linkId),
      });
      m.start();
      msg = m;
      quiet(() => { if (typeof m.on === 'function') m.on('remote-roster', (r) => { if (!r || r.cleared !== true) invalidateLinkedLists(); onRemoteRoster(r); }); });   // a peer's share changed: its model list is asked again
      // a link's session came up or dropped: agents on that link's shared models change between OFFLINE and ready
      // (the readiness snapshot is updated BEFORE the event goes out, so a page that re-reads at once sees the new state)
      quiet(() => { if (typeof m.on === 'function') m.on('link', (e) => { noteReadiness(e && e.linkId, e && e.phase); invalidateLinkedLists(); quiet(() => publishEvent('agents_changed', { at: now() })); }); });
      syncReadiness();
      if (lt && typeof lt.bind === 'function') lt.bind(m);
      try {
        // the singleton uses THIS core's own link store, on/off source and data folder (never the real data/ of another install)
        const la = require('./linked-agents');
        // the hub's real data folder uses the real shares module; any other folder (tests, a copy) reads only its own link store
        const ownData = path.resolve(dataDir) === path.resolve(process.env.HUB_NET_DATA_DIR || path.join(__dirname, '..', '..', 'data'));
        const own = sharesIn || (ownData ? sharesMod() : { listLinks: () => links.list(), getLink: (id) => links.get(id) });
        la.configure({ shares: own, isOn, dataFile: path.join(dataDir, 'net', 'linked-agents.json') });
        la.bind(m);
      } catch (e) { say(`linked agents not bound (${(e && (e.code || e.message)) || 'error'})`); }
      // The hub event stream (lib/hub-events onPublish) is the server's listener API: a turn starting or ending changes who is
      // busy, so every published turn_start/turn_end reaches noteAgentActivity. Without it (a core made for another data
      // folder) nothing is armed and the caller can push it through noteAgentActivity instead.
      try {
        const events = require('../hub-events').events;
        if (typeof events.onPublish === 'function') rosterUnhook = events.onPublish(noteAgentActivity);
      } catch { /* no hub event stream here: noteAgentActivity stays usable by a caller */ }
    } catch (e) { say(`message layer not started (${(e && (e.code || e.message)) || 'error'})`); msg = null; }
    return msg;
  }
  /** A turn of a shared agent started or ended (or the hub says so): re-send the roster of every active link, at most one
   *  refresh per second (trailing), so a burst of turn events does not push one roster per event. */
  function noteAgentActivity(ev) {
    if (!msg || !ev || (ev.type !== 'turn_start' && ev.type !== 'turn_end')) return;
    const refreshOnce = () => {
      if (refreshing) return;
      refreshing = true;
      let ids = [];
      try { ids = links.list().filter((l) => l && l.state === 'active').map((l) => l.id); } catch { /* no roster now */ }
      for (const id of ids) quiet(() => msg.refreshRoster(id));
      const t = setTimeout(() => { refreshing = false; if (refreshPending) { refreshPending = false; refreshOnce(); } }, 1000);
      if (t.unref) t.unref();
    };
    if (refreshing) { refreshPending = true; return; }
    refreshOnce();
  }
  // ── the readiness snapshot of lib/net/linked-models (usableNow reads only this map; the agent list asks it for every agent) ──
  /** A link, its session or its shared models changed: the linked model list, the gateway list and the worker catalogue rebuild at their next use. */
  function invalidateLinkedLists() { quiet(() => require('./linked-models').invalidate()); }
  /** One link's state and whether its ready models session is up, from the links store and the message layer. */
  function noteReadiness(linkId, phase) {
    if (typeof linkId !== 'string' || !linkId) return;
    quiet(() => {
      const lm = require('./linked-models');
      const rec = links.get(linkId);
      if (!rec) { lm.forgetLink(linkId); return; }
      const up = !!msg && phase !== 'closed' && typeof msg.hasModels === 'function' && msg.hasModels(linkId) === true;
      lm.noteLink(linkId, { state: rec.state, connected: up });
    });
  }
  /** Every link at once (the message layer started): replaces the snapshot. */
  function syncReadiness() {
    quiet(() => {
      const lm = require('./linked-models');
      lm.setReadiness((links.list() || []).filter((l) => l && l.id).map((l) => ({
        linkId: l.id, state: l.state, connected: !!msg && typeof msg.hasModels === 'function' && msg.hasModels(l.id) === true,
      })));
    });
  }
  function stopMessenger() {
    const m = msg;
    msg = null;
    if (!m) return;
    quiet(() => require('./linked-models').setReadiness([]));   // the message layer is gone: no link is reachable
    invalidateLinkedLists();
    quiet(() => { const lt = linkTools(); if (lt && typeof lt.unbind === 'function') lt.unbind(); });
    quiet(() => { require('./linked-agents').bind(null); });
    quiet(() => { if (rosterUnhook) rosterUnhook(); rosterUnhook = null; });   // no more roster refreshes from the turn stream
    refreshing = false; refreshPending = false;
    try { m.stop(); } catch (e) { say(`message layer stop failed (${(e && e.code) || 'error'})`); }
  }
  /** A link or its share changed: the message layer re-reads it at once (a narrowing fences pending work) and refreshes the roster. */
  function messengerLinkChanged(linkId, narrowed = true) {
    announceRemoval(linkId);
    // an agent on a shared model shows OFFLINE while its link is paused or down: open pages re-read the agent list
    noteReadiness(linkId);   // the snapshot first, then the event
    invalidateLinkedLists();
    quiet(() => publishEvent('agents_changed', { at: now() }));
    // a link that is no longer active (paused, flagged, removed...): its running and queued model tasks fail and in-flight calls abort
    // (the session's onClose does not do this; onReset only on a reset)
    if (typeof linkId === 'string' && linkId) {
      quiet(() => {
        const rec = links.get(linkId);
        if (rec && rec.state !== 'active') require('./model-serve').stopLinkModels(linkId, rec.state === 'removed' ? 'link_removed' : 'link_stopped');
      });
    }
    if (!msg || typeof linkId !== 'string' || !linkId) return;
    quiet(() => msg.onLinkChanged(linkId, { narrowed: narrowed !== false }));
    quiet(() => msg.refreshRoster(linkId));
  }
  // Decision 41: a link removed here while connected tells the other side, with the core's CLOSE frame 'removed', BEFORE anything
  // else closes that connection (the message layer closes its session on the same change, with 'link_state'). close() is
  // synchronous, so the CLOSE frame written here is the one the peer receives. The removal step ('connection') waits for this write,
  // at most 2 s, before it destroys the keys.
  const removedCloses = new Map();   // linkId -> promise of the CLOSE 'removed' write
  function announceRemoval(linkId) {
    if (typeof linkId !== 'string' || !linkId || removedCloses.has(linkId)) return;
    let rec = null;
    try { rec = links.get(linkId); } catch { return; }
    if (!rec || rec.state !== 'removed') return;
    const conn = manager.get(linkId);
    if (!conn || typeof conn.closeFlushed !== 'function') return;
    let p;
    try { p = conn.closeFlushed('removed', 2000); } catch { p = Promise.resolve(false); }
    removedCloses.set(linkId, Promise.resolve(p).catch(() => false));
  }
  const onShareChanged = (linkId, o) => {
    messengerLinkChanged(linkId, !(o && o.narrowed === false));
    // the Links screen reads the link again (the share is shown there)
    try { if (typeof linkId === 'string' && linkId) publishEvent('links_changed', { kind: 'changed', linkId }); } catch { /* the event is a convenience */ }
  };

  // ── what the other side shares with us: the last roster announced per link is kept, so a change is told once ──
  const rosterFile = () => path.join(dataDir, 'net', 'roster-seen.json');
  function readSeen() {
    try { const j = JSON.parse(fs.readFileSync(rosterFile(), 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; }
  }
  function writeSeen(obj) {
    const file = rosterFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try { fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 }); fs.renameSync(tmp, file); }
    catch (e) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw e; }
  }
  const joinNames = (n) => (n.length <= 1 ? (n[0] || '') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`);
  /** 'look' when every just-shared agent is served at look level according to the cached cards, else null (unknown or answer). */
  function levelOfAdded(linkId, slugs) {
    try {
      const recs = require('./linked-agents').list().filter((x) => x.linked && x.linked.linkId === linkId && slugs.includes(x.linked.slug));
      return recs.length === slugs.length && recs.every((x) => x.linked.level === 'look') ? 'look' : null;
    } catch { return null; }
  }
  function onRemoteRoster(r) {
    try {
      if (!isOn() || !r || typeof r.linkId !== 'string' || !r.linkId || !Array.isArray(r.agents)) return;
      const rec = links.get(r.linkId);
      if (!rec || rec.state !== 'active') return;
      const items = r.agents.filter((a) => a && typeof a.slug === 'string' && a.slug);
      if (r.cleared === true) return;   // a closed connection clears the roster: never "stopped sharing everything" (the stored list stays)
      const shownName = new Map(items.map((a) => [a.slug, cleanPeerName(typeof a.display === 'string' && a.display ? a.display : (typeof a.name === 'string' && a.name ? a.name : a.slug))]));
      const seen = readSeen();
      const old = Array.isArray(seen[r.linkId]) ? seen[r.linkId].filter((x) => typeof x === 'string') : [];
      const slugs = items.map((a) => a.slug);
      const added = slugs.filter((x) => !old.includes(x));
      const removed = old.filter((x) => !slugs.includes(x));
      if (!added.length && !removed.length) return;
      writeSeen({ ...seen, [r.linkId]: slugs });
      const nameOf = (x) => shownName.get(x) || cleanPeerName(x);
      const addedNames = added.map(nameOf).slice(0, 20); const removedNames = removed.map(nameOf).slice(0, 20);
      const peerName = cleanPeerName(rec.peerName);
      const who = peerName || 'The other Maestro';
      const finish = () => {
        // the level actually served, when the cards say (linked-agents keeps it from the owning side's card): shown instead of "answer questions only"
        const lv = added.length ? levelOfAdded(r.linkId, added) : null;
        quiet(() => publishEvent('links_changed', { kind: 'peer_shared', linkId: r.linkId, peerName, added: addedNames, removed: removedNames, ...(lv ? { level: lv } : {}) }));
        const body = added.length
          ? `${who} shared ${joinNames(addedNames)} with you: ${lv === 'look' ? 'answer questions and read shared files' : 'answer questions only'}. You can talk to it under Linked in your agent list.`
          : `${who} stopped sharing ${joinNames(removedNames)} with you.`;
        quiet(() => {
          const n = { title: 'Sharing over MyMaestroNet', body, url: `/links#${r.linkId}` };
          if (typeof pushNotice === 'function') { const p = pushNotice(n); if (p && typeof p.catch === 'function') p.catch(() => {}); return; }
          const p = require('../push').getPush().notify(n, { adminsOnly: true, kind: 'security' });
          if (p && typeof p.catch === 'function') p.catch(() => {});
        });
      };
      if (!added.length) return finish();
      // a newly shared agent's card (its level) is read first, for at most 1.5 s; the notice goes out either way
      let laMod = null; try { laMod = require('./linked-agents'); } catch { laMod = null; }
      if (!laMod || typeof laMod.refresh !== 'function' || !msg || typeof msg.listRemote !== 'function') return finish();   // nothing to read the cards through: tell it now
      let timer = null;
      Promise.race([Promise.resolve().then(() => laMod.refresh(r.linkId)).catch(() => {}), new Promise((res) => { timer = setTimeout(res, 1500); if (timer.unref) timer.unref(); })])
        .then(() => { clearTimeout(timer); finish(); }, () => { clearTimeout(timer); finish(); });
    } catch (e) { say(`roster notice failed (${(e && e.code) || 'error'})`); }
  }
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
    onLinked: (info) => onLinked(info),
    // the port this side's link listener runs on, or will run on: the first listen target's port, else the default
    linkPort: () => {
      const running = listenerKey !== null ? listener.ports() : [];
      if (running.length && running[0].port) return running[0].port;
      const t = linkTargets();
      return t.length && Number.isInteger(t[0].port) && t[0].port > 0 ? t[0].port : addr.DEFAULT_PORT;
    },
  });

  // pairing completed on this side: settings first (as before), then one event for the pages; an event failure never breaks pairing
  function onLinked(info) {
    applySettings().catch(() => {});
    try {
      if (info && typeof info.linkId === 'string' && info.linkId) {
        publishEvent('links_changed', { kind: 'linked', linkId: info.linkId, peerName: cleanPeerName(info.peerName), role: info.role === 'dialer' ? 'dialer' : 'listener' });
      }
    } catch { /* the event is a convenience */ }
  }

  let listenerKey = null;     // JSON of the targets the link listener runs on (null: not running)
  let lastFaults = [];        // why the link listener did not come up on the last try (shown until it does)
  let dialerRunning = false;
  let hooked = false;
  let chain = Promise.resolve();
  let again = false;

  const onLinksChanged = (ev) => {
    if (isOn()) schedule();
    if (ev && typeof ev.id === 'string') messengerLinkChanged(ev.id, ev.type !== 'create');   // pause, flag, removal: fenced at once
    try { const data = linkEventFor(ev); if (data) publishEvent('links_changed', data); } catch { /* the event is a convenience */ }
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

  let running = true;   // false between stop() and the next start(): pending peer removals keep their place but wait
  function start() {
    running = true;
    for (const id of ended.keys()) armEnd(id);   // a peer removal not finished before a stop goes on
    return isOn() ? applySettings() : Promise.resolve();
  }
  function stop() {
    // pending peer removals are kept (and their links stay held); their retries wait for the next start of this instance
    running = false;
    for (const e of ended.values()) { if (e.timer) { clearTimeout(e.timer); e.timer = null; } }
    chain = chain.then(stopAll, stopAll).catch(() => {});
    return chain;
  }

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
    const announced = removedCloses.get(linkId);
    if (announced) { removedCloses.delete(linkId); await announced; }   // the CLOSE 'removed' started on the change: written or 2 s, then on
    const conn = manager.get(linkId);
    if (conn) {
      // a live peer is told with the CLOSE frame 'removed' (written before the keys go); never waits longer than 2 s, never stops the removal
      try {
        if (typeof conn.closeFlushed === 'function') await conn.closeFlushed('removed', 2000);
        else conn.close('removed');
      } catch (e) {
        say(`link ${linkId}: closing the connection failed (${(e && e.code) || 'error'})`);
        quiet(() => conn.close('removed'));
      }
    }
    keys.dropLink(linkId);
    return true;
  }

  /** The other side removed this link while connected (its CLOSE frame 'removed'): the link ends here, nothing of it is deleted. */
  // Order matters: nothing more is admitted at once (in memory), then the link's work stops, then the state is saved. The remover
  // destroys its keys right after, so this notice never comes again: each part that fails (a locked budget database, a full disk) is
  // tried again until it is done, across a stop and start of this instance. A pause or any other change meanwhile does not undo it.
  const ended = new Map();   // linkId -> { workDone, timer } while ending is not complete
  // an unreadable links file must throw here, never read as "no such link" (lib/net/links.js getStrict)
  const strictGet = (linkId) => (typeof links.getStrict === 'function' ? links.getStrict(linkId) : links.get(linkId));
  function endStep(linkId) {
    const e = ended.get(linkId);
    if (!e) return;
    e.timer = null;
    if (!e.workDone) {
      try {
        // the same step a local removal runs (lib/net/tasks.js removeLinkTasks: stopLink 'link_removed' and the budget backstop)
        if (tasksIn) { if (typeof tasksIn.stopLink === 'function') tasksIn.stopLink(linkId, 'link_removed'); }
        else require('./tasks').removeLinkTasks(linkId);
        e.workDone = true;
      } catch (err) { say(`link ${linkId}: pending work could not be stopped yet (${(err && err.code) || 'error'}); trying again`); }
    }
    let stateDone = false;
    try {
      const rec = strictGet(linkId);
      // gone, removed here meanwhile, or already ended: nothing to save; any other state (active, paused, flagged, ...) becomes ended-by-peer
      if (!rec || rec.state === 'removed' || rec.state === 'ended-by-peer') stateDone = true;
      else { links.update(linkId, { state: 'ended-by-peer' }); stateDone = true; say(`link ${linkId}: ended by the peer`); }
    } catch (err) { say(`link ${linkId}: could not be set to ended-by-peer yet (${(err && err.code) || 'error'}); trying again`); }
    if (e.workDone && stateDone) {
      ended.delete(linkId);
      manager.release(linkId);
      messengerLinkChanged(linkId);
      applySettings().catch(() => {});
      return;
    }
    if (running) armEnd(linkId);
  }
  function armEnd(linkId) {
    const e = ended.get(linkId);
    if (!e || e.timer) return;
    e.timer = setTimeout(() => endStep(linkId), endedRetryMs);
    if (e.timer.unref) e.timer.unref();
  }
  function onPeerRemoved(linkId) {
    if (ended.has(linkId)) return;   // already being ended: a duplicate changes nothing
    let rec;
    try { rec = strictGet(linkId); } catch (err) { rec = undefined; say(`link ${linkId}: removed by the peer; the link could not be read yet (${(err && err.code) || 'error'})`); }
    // acted on only for a link that is active (or whose record cannot be read right now: the notice came over its pinned connection)
    if (rec === null || (rec && rec.state !== 'active')) { say(`link ${linkId}: removed by the peer, ignored (${rec ? `state ${rec.state}` : 'unknown link'})`); return; }
    manager.hold(linkId);   // in memory first: no connection is admitted for this link from here on, saved or not
    ended.set(linkId, { workDone: false, timer: null });
    endStep(linkId);
  }
  manager.on('peerRemoved', (linkId) => onPeerRemoved(linkId));

  const wasLive = new WeakSet();   // connections that went live (see 'closed' below)
  // every live connection also answers peerName (the other side's name as given at pairing), for the Links page
  manager.on('connection', (conn) => {
    wasLive.add(conn);
    try { links.update(conn.linkId, { lastConnectedAt: now() }); } catch (e) { say(`link ${conn.linkId}: lastConnectedAt not saved (${(e && e.code) || 'error'})`); }
    if (Object.prototype.hasOwnProperty.call(conn, 'peerName')) return;
    Object.defineProperty(conn, 'peerName', { enumerable: true, get() { try { const l = links.get(conn.linkId); return (l && l.peerName) || ''; } catch { return ''; } } });
  });
  // ...and when it closes, so lastConnectedAt is the last moment the link was connected (the Links page's over-a-day hint).
  // Once per connection that really went live; never for a link that is gone, removed or ended, nor for the other side's
  // removal (that link turns ended-by-peer); a failed write only logs.
  manager.on('closed', (conn, reason) => {
    if (!conn || !wasLive.has(conn)) return;
    wasLive.delete(conn);
    if (reason === 'removed') return;
    try {
      const l = links.get(conn.linkId);
      if (!l || l.state === 'removed' || l.state === 'ended-by-peer') return;
      links.update(conn.linkId, { lastConnectedAt: now() });
    } catch (e) { say(`link ${conn.linkId}: lastConnectedAt not saved at close (${(e && e.code) || 'error'})`); }
  });

  // the Links screen learns at once that a link's connection opened or closed (it reads the link again on 'changed')
  const connChanged = (conn) => { try { if (conn && typeof conn.linkId === 'string' && conn.linkId) publishEvent('links_changed', { kind: 'changed', linkId: conn.linkId }); } catch { /* the event is a convenience */ } };
  manager.on('connection', connChanged);
  manager.on('closed', connChanged);

  return { start, stop, applySettings, status, pairing, confirmLive, rekey, connections: manager, removeLinkCore, messenger: () => msg, onLinked, hookForTest: hook,
    // test hooks (the roster and its busy source, with an injected busy source so a test stubs who is busy)
    __roster: (linkId, busySrc = null) => rosterOf(linkId, busySrc), __busyStateOf: (name, busySrc = null) => busyStateOf(name, busySrc),
    noteAgentActivity };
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
    selfName: () => require('./self-name').currentName(),
    // a fresh install has no data/.auth-key until something needs it: the accounts code makes it (lib/auth getAuthKey)
    ensureHubKey: () => require('../auth').getAuthKey(),
    getSettings: () => ({ net: require('../settings').getSetting('net', null) }),
    log: (m) => console.log(m),
    notify: (text) => console.log(`[mmnet] ${text}`),
    // admin pages only: agent-less and not kept in the replay ring (lib/hub-events.js delivers agent-less events to admins)
    publishEvent: (type, data) => { try { require('../hub-events').events.publish(type, data, { keep: false }); } catch { /* none */ } },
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

module.exports = { cleanPeerName, linkEventFor, createNet, getNet, removeLinkCore, registerCoreRemoval };
