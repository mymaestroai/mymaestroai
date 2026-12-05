'use strict';
// Link records (adapter). The record itself (id, name, kind, userId, role, state, created) lives in lib/net/shares.js
// (injected as `store`); our extra fields (peerName, addresses, flagged) live in <dataDir>/net/keys/links-extra.json
// { version:1, links:{ [id]: { peerName, addresses:[], flagged:{at, addresses}|null } } }, written atomically with mode 0600.
// No cache and no module-level state: every call reads the files again; every instance has its own emitter.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const KINDS = ['install', 'device', 'station'];
const ROLES = ['dialer', 'listener'];
const STATES = ['pairing', 'active', 'paused', 'needs-confirm', 'flagged', 'removed', 'ended-by-peer'];

function linkError(code, message) { return Object.assign(new Error(message), { code }); }

/** An account id as a string of at most 64 characters (the users id format), else null. */
function cleanConfirmedBy(v) { return typeof v === 'string' && v.length <= 64 && /^[A-Za-z0-9_-]+$/.test(v) ? v : null; }

function createLinks({ dataDir, store = require('./shares') } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('links: dataDir is required');
  const dir = path.join(dataDir, 'net', 'keys');
  const file = path.join(dir, 'links-extra.json');
  const events = new EventEmitter();

  function readExtras() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw linkError('LINKS_UNREADABLE', 'The links file could not be read.'); }
    let j;
    try { j = JSON.parse(text); } catch { throw linkError('LINKS_CORRUPT', 'The links file is not valid JSON.'); }
    return j && j.links && typeof j.links === 'object' && !Array.isArray(j.links) ? j.links : {};
  }
  function writeExtras(links) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, links }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  const copy = (r) => JSON.parse(JSON.stringify(r));
  const strList = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []);
  const flaggedOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? copy(v) : null);

  function merge(rec, extras) {
    const x = (extras && Object.prototype.hasOwnProperty.call(extras, rec.id) && extras[rec.id]) || {};
    const out = {
      id: rec.id, name: rec.name, kind: rec.kind,
      // userId is the link's own account (kind 'link', made by lib/net/accounts.createForLink), never the person who paired it; empty until such an account exists. Who confirmed the pairing is confirmedBy.
      userId: rec.userId === '' || rec.userId === undefined ? null : rec.userId,
      role: rec.role, state: rec.state, created: rec.created,
      peerName: typeof x.peerName === 'string' ? x.peerName : '',
      addresses: rec.role === 'dialer' ? strList(x.addresses) : [],
      flagged: flaggedOf(x.flagged),
      confirmedBy: cleanConfirmedBy(x.confirmedBy),   // audit only: the account that confirmed the pairing here
    };
    if (Number.isFinite(x.lastConnectedAt) && x.lastConnectedAt >= 0) out.lastConnectedAt = x.lastConnectedAt;   // additive: when a live connection last came up
    return out;
  }

  function list() { const ex = readExtras(); return store.listLinks().map((r) => merge(r, ex)); }
  function get(id) { const r = store.getLink(id); return r ? merge(r, readExtras()) : null; }

  // `id`: the dialer side stores the id the listener side chose at pairing; it must be new here (pairing again is a new link).
  function create({ id: wantId, name, kind, role, state = 'active', peerName, addresses, confirmedBy } = {}) {
    if (typeof name !== 'string' || !name.trim()) throw linkError('BAD_LINK', 'A link needs a name.');
    if (!KINDS.includes(kind)) throw linkError('BAD_LINK', 'Unknown link kind.');
    if (!ROLES.includes(role)) throw linkError('BAD_LINK', 'Unknown link role.');
    if (!STATES.includes(state)) throw linkError('BAD_LINK', 'Unknown link state.');
    const existing = store.listLinks();
    let id;
    if (wantId !== undefined && wantId !== null) {
      if (typeof wantId !== 'string' || !/^lk-[0-9a-f]{16}$/.test(wantId)) throw linkError('BAD_LINK', 'Not a valid link id.');
      if (existing.some((x) => x && x.id === wantId)) throw linkError('LINK_EXISTS', 'A link with this id already exists.');
      id = wantId;
    } else {
      do { id = `lk-${crypto.randomBytes(8).toString('hex')}`; } while (existing.some((x) => x && x.id === id));
    }
    const extras = readExtras();
    // userId is the link's own account (kind 'link', made by lib/net/accounts.createForLink), never the person who paired it; empty until such an account exists. Who confirmed the pairing is confirmedBy.
    store.saveLink({ id, name, kind, userId: null, role, state });
    extras[id] = { peerName: typeof peerName === 'string' ? peerName : '', addresses: role === 'dialer' ? strList(addresses) : [], flagged: null };
    if (cleanConfirmedBy(confirmedBy)) extras[id].confirmedBy = confirmedBy;   // audit only; absent when unknown
    writeExtras(extras);
    events.emit('changed', { type: 'create', id });
    return get(id);
  }

  function update(id, patch) {
    const rec = store.getLink(id);
    if (!rec) return null;
    const p = patch && typeof patch === 'object' ? patch : {};
    const has = (k) => Object.prototype.hasOwnProperty.call(p, k);
    const next = { ...rec };
    let recChanged = false;
    if (has('state')) { if (!STATES.includes(p.state)) throw linkError('BAD_LINK', 'Unknown link state.'); next.state = p.state; recChanged = true; }
    if (has('name')) { if (typeof p.name !== 'string' || !p.name.trim()) throw linkError('BAD_LINK', 'A link needs a name.'); next.name = p.name; recChanged = true; }
    if (has('userId')) { next.userId = p.userId === null || p.userId === undefined ? null : String(p.userId); recChanged = true; }
    const extras = readExtras();
    let exChanged = false;
    const x = { peerName: '', addresses: [], flagged: null, ...(extras[id] || {}) };
    if (has('peerName')) { x.peerName = typeof p.peerName === 'string' ? p.peerName : ''; exChanged = true; }
    if (has('addresses')) { x.addresses = strList(p.addresses); exChanged = true; }
    if (has('flagged')) { x.flagged = flaggedOf(p.flagged); exChanged = true; }
    let quietChange = false;   // lastConnectedAt only records a fact: it is not a change of access, so no 'changed' event
    if (has('lastConnectedAt')) {
      if (!Number.isFinite(p.lastConnectedAt) || p.lastConnectedAt < 0) throw linkError('BAD_LINK', 'lastConnectedAt must be a non-negative number.');
      x.lastConnectedAt = p.lastConnectedAt; exChanged = true;
      quietChange = !recChanged && Object.keys(p).every((k) => k === 'lastConnectedAt');
    }
    if (recChanged) store.saveLink(next);   // the stored record's other fields (kind, role, created, ...) are kept
    if (exChanged) { extras[id] = x; writeExtras(extras); }
    if (!quietChange) events.emit('changed', { type: 'update', id });
    return get(id);
  }

  function remove(id) {
    const rec = store.getLink(id);
    if (!rec) return null;
    store.saveLink({ ...rec, state: 'removed' });   // the record stays; removeLink is never called
    events.emit('changed', { type: 'remove', id });
    return get(id);
  }

  /** Undo a link that never became usable (a pairing commit that failed halfway): the record and its extras go. */
  function forget(id) {
    const gone = store.removeLink(id);
    const extras = readExtras();
    if (extras[id]) { delete extras[id]; writeExtras(extras); }
    events.emit('changed', { type: 'remove', id });
    return gone;
  }

  /** getStrict(id): the stored record (state and the rest, no extras), or null when it is not there; a links file that cannot be read
   *  or parsed throws. For decisions that end access. */
  function getStrict(id) {
    if (typeof store.getLinkStrict !== 'function') throw linkError('LINKS_UNREADABLE', 'No strict read in this link store.');
    return store.getLinkStrict(id);
  }

  return {
    list, get, getStrict, create, update, remove, forget, events,
    on: (...a) => { events.on(...a); return events; },
    off: (...a) => { events.off(...a); return events; },
    once: (...a) => { events.once(...a); return events; },
  };
}

module.exports = { createLinks };
