'use strict';
// Piece 1 (design.md section 1): the agents an owner shares through a link to another install, held here as regular agent
// records so the list, Teams, consults and the status map can treat them like any agent. One record per shared agent on each
// link that is active or paused (kind 'install'); nothing is written to agents.json.
//
//   The name is a safe local alias ln_<10 hex of sha256(linkId + "/" + slug)>, stable and matching the agent-name rule
//   ^[a-z][a-z0-9_]*$; the 'linked:<link>/<slug>' form stays the logical id in the record's linked field.
//   Records are cached from messenger.listRemote(linkId) and kept on 'remote-roster' and 'link' events: a paused link, a
//   link that is not in phase 'ready', or a roster state 'offline' shows its agents offline (the cards are kept); a slug
//   absent from a full roster (or a link that is gone) removes its record at once.
//   Per (alias, caller) conversation ids and each linked agent's sharedWith list live in the data file
//   (default <HUB_HOME>/data/net/linked-agents.json): { v:1, people:{<alias>:[user ids]}, contexts:{<alias>:{<caller>:ctx}}, known:[aliases ever shown], mayAsk:[local agents allowed to ask linked agents] }.
//   An unreadable file reads as empty and is never overwritten by a read error (an unreadable file is simply replaced only by a
//   real setSharedWith/setContext/clearContexts, written atomically: tmp + rename).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATES = new Set(['idle', 'busy', 'offline']);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 'ln_' + the first 10 hex of sha256(linkId + "/" + slug): stable, unique per (link, slug), and a valid agent name. */
function aliasOf(linkId, slug) {
  return 'ln_' + crypto.createHash('sha256').update(String(linkId) + '/' + String(slug)).digest('hex').slice(0, 10);
}

function defaultDataFile() {
  try { return path.join(require('../hub-home').HUB_HOME, 'data', 'net', 'linked-agents.json'); }
  catch { return path.join(__dirname, '..', '..', 'data', 'net', 'linked-agents.json'); }
}

function defaultGetSetting(key, defaultValue) {
  try { return require('../settings').getSetting(key, defaultValue); } catch { return defaultValue === undefined ? null : defaultValue; }
}

const clone = (v) => JSON.parse(JSON.stringify(v));

/**
 * Factory (tests use it with fakes; the module export is the singleton createLinkedAgents()).
 * opts: { dataFile, shares: { getLink, listLinks }, getSetting, now } — defaults: <HUB_HOME>/data/net/linked-agents.json,
 * require('./shares'), require('../settings').getSetting, Date.now.
 */
function createLinkedAgents(opts = {}) {
  let dataFile = typeof opts.dataFile === 'string' && opts.dataFile ? opts.dataFile : defaultDataFile();
  let shares = isObj(opts.shares) ? opts.shares : null;
  // Off gate: with injected fakes (tests) always on; the singleton asks the net setting, so nothing is read from disk while it is off.
  let isOnFn = typeof opts.isOn === 'function' ? opts.isOn : (isObj(opts.shares) ? () => true : () => { try { return require('./enabled').isOn(); } catch { return false; } });
  let getSetting = typeof opts.getSetting === 'function' ? opts.getSetting : defaultGetSetting;
  let now = typeof opts.now === 'function' ? opts.now : Date.now;

  const emptyData = () => ({ v: 1, people: {}, contexts: {}, known: [], mayAsk: [] });
  let data = null;
  const records = new Map();   // alias -> record: the cache; list()/get() read only this
  const cards = new Map();     // linkId -> Map(slug -> { name, description }) from the last successful listRemote
  const cardsAt = new Map();   // linkId -> seq of the last successful listRemote (0 before any)
  const roster = new Map();    // linkId -> Map(slug -> idle|busy|offline): the peer's last full roster
  const rosterAt = new Map();  // linkId -> seq of the last full roster patch (0 before any)
  let seq = 0;
  const phase = new Map();     // linkId -> last 'link' phase; only 'ready' is connected
  let messenger = null;
  let bound = [];              // [emitter, event, fn]
  const listeners = [];        // onChange subscribers
  // The data file is read lazily on first use (never at require/creation time, and never while the net is off).
  const ensure = () => { if (!data) data = load(); return data; };

  // ---- data file ----------------------------------------------------------------------------------------------

  /** { v:1, people, contexts } read from dataFile; missing, unreadable or wrongly shaped reads as empty (never throws). */
  function load() {
    const d = emptyData();
    try {
      const j = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      if (isObj(j)) {
        if (isObj(j.people)) {
          for (const k of Object.keys(j.people)) {
            const v = j.people[k];
            if (Array.isArray(v)) {
              const ids = v.filter((x) => typeof x === 'string' && x);
              if (ids.length) d.people[k] = ids;
            }
          }
        }
        if (isObj(j.contexts)) {
          for (const k of Object.keys(j.contexts)) {
            const c = j.contexts[k];
            if (!isObj(c)) continue;
            const o = {};
            for (const ck of Object.keys(c)) if (typeof c[ck] === 'string' && c[ck]) o[ck] = c[ck];
            if (Object.keys(o).length) d.contexts[k] = o;
          }
        }
        if (Array.isArray(j.mayAsk)) d.mayAsk = [...new Set(j.mayAsk.filter((x) => typeof x === 'string' && x))];
        if (Array.isArray(j.known)) d.known = [...new Set(j.known.filter((x) => typeof x === 'string' && x))];
      }
    } catch { /* an unreadable file reads as empty: it is never mistaken for content, and nothing here writes */ }
    return d;
  }

  /** Write a data object atomically (tmp + rename, parent made). Throws when the write fails. */
  function writeData(d) {
    const tmp = `${dataFile}.${process.pid}.${Date.now()}.tmp`;
    let fd = null;
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.writeFileSync(fd, JSON.stringify(d, null, 2), 'utf8');   // writes every byte (a bare writeSync may write fewer and say so only in its return)
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = null;
      fs.renameSync(tmp, dataFile);
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
      try { fs.unlinkSync(tmp); } catch { /* temp already gone */ }
      throw e;
    }
  }
  /** Persist the in-memory data; a failed write is not thrown (used for contexts and the known list: best effort). */
  function save() { try { writeData(ensure()); } catch { /* the in-memory state stands meanwhile */ } }
  /** A permission change: the new state goes to disk first (on a copy); only then does memory take it. A failed write throws
   *  { code: 'save_failed' } and memory is unchanged. */
  function commit(mutate) {
    const cur = ensure();
    const next = JSON.parse(JSON.stringify(cur));
    mutate(next);
    try { writeData(next); } catch (e) { const err = new Error('Could not save the change'); err.code = 'save_failed'; err.cause = e; throw err; }
    data = next;
  }

  // ---- links (through the shares fake or lib/net/shares) ---------------------------------------------------------

  function listLinks() {
    const sh = shares || (() => { try { return require('./shares'); } catch { return null; } })();
    if (!sh || typeof sh.listLinks !== 'function') return [];
    try { const l = sh.listLinks(); return Array.isArray(l) ? l : []; } catch { return []; }
  }

  // ---- the cache and its changes ---------------------------------------------------------------------------------

  /** Two records differ when anything a reader sees differs (names, display, blurb, model, state, sharedWith). */
  function sameRec(a, b) {
    return a.display === b.display && a.blurb === b.blurb && a.model === b.model && a.modelStatus === b.modelStatus
      && a.icon === b.icon && a.virtual === b.virtual && (a.linked && a.linked.level) === (b.linked && b.linked.level)
      && (a.sharedWith || []).join('\u0000') === (b.sharedWith || []).join('\u0000')
      && isObj(a.linked) && isObj(b.linked)
      && a.linked.id === b.linked.id && a.linked.state === b.linked.state && a.linked.peer === b.linked.peer;
  }

  function recordFor(linkId, slug, card, peer, state) {
    const name = aliasOf(linkId, slug);
    return {
      name,
      display: card.name || slug,
      blurb: card.description || '',
      icon: typeof card.icon === 'string' && card.icon ? card.icon : '🔗',   // the owner's emoji from its card (x_maestro); an older peer sends none
      category: 'linked',
      type: 'normal',
      model: 'peer/' + peer,   // 'linked/<model>' is the shared-model namespace (lib/net/linked-models); the peer name here is only a label
      modelStatus: state === 'offline' ? 'offline' : 'ok',
      owner: null,
      sharedWith: (Array.isArray(ensure().people[name]) ? ensure().people[name] : []).slice(),
      virtual: 'linked',
      readOnly: true,
      linked: { id: 'linked:' + linkId + '/' + slug, linkId, slug, peer, state, level: card.level === 'answer' || card.level === 'look' || card.level === 'work' ? card.level : null },
    };
  }

  function fire(ch) {
    for (const fn of listeners.slice()) { try { fn(ch); } catch { /* an observer never breaks the cache */ } }
  }

  /** Rebuild the expected cache from links + cards + roster + phases and diff it against the current one; onChange runs
   *  with { added, removed, changed } when anything the reader sees changed. */
  function recompute() {
    const next = new Map();
    for (const l of listLinks()) {
      if (!l || l.kind !== 'install' || (l.state !== 'active' && l.state !== 'paused')) continue;
      const id = l.id;
      const c = cards.get(id);
      if (!c || !c.size) continue;
      const peer = (typeof l.name === 'string' && l.name.trim()) ? l.name : 'the other install';
      const r = roster.get(id);
      // A slug missing from the full roster is gone only when that roster is newer than the cards: a refresh that found a new
      // agent outranks a roster patch the peer sent before it shared the agent (the peer sends a fresh roster when its share changes).
      const rosterRemoves = (rosterAt.get(id) || 0) > (cardsAt.get(id) || 0) && r;
      const ready = phase.get(id) === 'ready';
      for (const slug of c.keys()) {
        let state;
        if (!ready || l.state === 'paused') state = 'offline';
        else if (r && r.has(slug)) state = r.get(slug);
        else if (rosterRemoves) continue;   // the newest full roster no longer lists the slug: the peer stopped sharing it
        else state = 'idle';
        next.set(aliasOf(id, slug), recordFor(id, slug, c.get(slug), peer, state));
      }
    }
    const added = [], removed = [], changed = [];
    const known = new Set(ensure().known);
    let knownChanged = false;
    for (const [k, r] of next) {
      const old = records.get(k);
      if (!old) {
        // isNew: first time this alias is seen on this install (survives restarts through the data file)
        added.push(Object.assign({}, r, { isNew: !known.has(k) }));
        if (!known.has(k)) { known.add(k); knownChanged = true; }
      } else if (!sameRec(old, r)) changed.push(r);
    }
    for (const [k, old] of records) {
      if (next.has(k)) continue;
      removed.push(Object.assign({}, old, { wasKnown: known.has(k) }));
      if (known.delete(k)) knownChanged = true;   // shared again later = new again
    }
    if (knownChanged) { ensure().known = [...known]; save(); }
    if (!added.length && !removed.length && !changed.length) return;
    for (const k of [...records.keys()]) if (!next.has(k)) records.delete(k);
    for (const [k, r] of next) records.set(k, r);
    fire({ added, removed, changed });
  }

  // ---- messenger events -----------------------------------------------------------------------------------------

  function onRoster(e) {
    if (!isObj(e) || typeof e.linkId !== 'string' || !e.linkId) return;
    const m = new Map();
    if (Array.isArray(e.agents)) for (const a of e.agents) {
      if (isObj(a) && typeof a.slug === 'string' && a.slug && STATES.has(a.state)) m.set(a.slug, a.state);
    }
    seq += 1;
    roster.set(e.linkId, m);
    rosterAt.set(e.linkId, seq);
    recompute();
    // a slug the cards do not know yet is a newly shared agent: read the cards again (its icon, level and name)
    const known = cards.get(e.linkId);
    if (m.size && (!known || [...m.keys()].some((k) => !known.has(k)))) refresh(e.linkId).catch(() => {});
  }

  function onLink(e) {
    if (!isObj(e) || typeof e.linkId !== 'string' || !e.linkId) return;
    const id = e.linkId;
    if (typeof e.phase === 'string') phase.set(id, e.phase);
    if (e.phase === 'ready') {
      rosterAt.set(id, 0);   // the old roster is stale until the peer sends a new one; a slug it omitted is not "gone" yet
      refresh(id).catch(() => {});   // a ready link may share new agents: refresh its cards
    }
    recompute();
  }

  function dropBound() {
    for (const [em, ev, fn] of bound) { try { em.removeListener(ev, fn); } catch { /* already gone */ } }
    bound = [];
  }

  /** Subscribe to the messenger's 'remote-roster' and 'link' events; bind(null) unsubscribes and, with nothing bound,
   *  there are no linked agents to show (the cache is emptied, reported through onChange). */
  function bind(m) {
    dropBound();
    messenger = isObj(m) ? m : null;
    phase.clear();
    seq = 0;
    for (const k of cardsAt.keys()) cardsAt.set(k, 0);
    for (const k of rosterAt.keys()) rosterAt.set(k, 0);
    if (!messenger) {
      if (records.size) {
        const removed = [...records.values()].map((r) => Object.assign({}, r, { wasKnown: ensure().known.includes(r.name) }));
        records.clear();
        fire({ added: [], removed, changed: [] });
      }
      return;
    }
    if (typeof messenger.on === 'function') {
      const f1 = onRoster;
      const f2 = onLink;
      messenger.on('remote-roster', f1);
      messenger.on('link', f2);
      bound = [[messenger, 'remote-roster', f1], [messenger, 'link', f2]];
    }
    recompute();
  }

  function unbind() { bind(null); }

  /** Re-read the cards of one link (or every active or paused install link) through messenger.listRemote; a failed read keeps
   *  the cards of the last successful read, so a paused or disconnected link still shows its agents, offline. Resolves the new list. */
  async function refresh(linkId) {
    const only = typeof linkId === 'string' && linkId ? linkId : null;
    for (const l of listLinks()) {
      if (!l || l.kind !== 'install' || (l.state !== 'active' && l.state !== 'paused')) continue;
      if (only && l.id !== only) continue;
      if (!messenger || typeof messenger.listRemote !== 'function') break;
      try {
        const rows = await messenger.listRemote(l.id);
        if (!Array.isArray(rows)) continue;
        const m = new Map();
        for (const row of rows) {
          if (!isObj(row) || typeof row.slug !== 'string' || !row.slug) continue;
          const c = isObj(row.card) ? row.card : {};
          m.set(row.slug, {
            name: typeof c.name === 'string' && c.name ? c.name : row.slug,
            description: typeof c.description === 'string' ? c.description : '',
            icon: typeof c.icon === 'string' && c.icon ? c.icon : null,
            level: c.level === 'answer' || c.level === 'look' || c.level === 'work' ? c.level : null,
          });
        }
        seq += 1;
        cards.set(l.id, m);
        cardsAt.set(l.id, seq);
      } catch { /* the link is not reachable right now: keep the last cards */ }
    }
    recompute();
    return la.list();
  }

  // ---- the interface ---------------------------------------------------------------------------------------------

  function list() {
    if (!isOnFn()) return [];
    return [...records.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(clone);
  }
  function get(name) {
    const r = records.get(typeof name === 'string' ? name : '');
    return r ? clone(r) : null;
  }
  function isLinked(name) {
    const s = typeof name === 'string' ? name : '';
    return s.startsWith('ln_') && records.has(s);
  }
  function onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    if (!listeners.includes(fn)) listeners.push(fn);
    return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
  }

  function contextFor(name, caller) {
    const c = ensure().contexts[typeof name === 'string' ? name : ''];
    const v = isObj(c) ? c[typeof caller === 'string' ? caller : ''] : undefined;
    return typeof v === 'string' && v ? v : null;
  }
  function setContext(name, caller, ctx) {
    const n = typeof name === 'string' ? name : '';
    const k = typeof caller === 'string' ? caller : '';
    if (!n || !k) return;
    const v = typeof ctx === 'string' ? ctx : '';
    const c = isObj(ensure().contexts[n]) ? ensure().contexts[n] : {};
    if (v) c[k] = v; else delete c[k];
    if (Object.keys(c).length) ensure().contexts[n] = c; else delete ensure().contexts[n];
    save();
  }
  function clearContexts(name) {
    const n = typeof name === 'string' ? name : '';
    commit((d) => { delete d.contexts[n]; });
  }
  function sharedWith(name) {
    const v = ensure().people[typeof name === 'string' ? name : ''];
    return Array.isArray(v) ? v.slice() : [];
  }
  function setSharedWith(name, ids) {
    const n = typeof name === 'string' ? name : '';
    if (!n) return;
    const out = Array.isArray(ids) ? [...new Set(ids.map((x) => (typeof x === 'string' ? x : '')).filter(Boolean))] : [];
    commit((d) => { if (out.length) d.people[n] = out; else delete d.people[n]; });
    const r = records.get(n);
    if (!r) return;
    const sw = sharedWith(n);
    if ((r.sharedWith || []).join('\u0000') === sw.join('\u0000')) return;
    r.sharedWith = sw;
    fire({ added: [], removed: [], changed: [clone(r)] });
  }

  // Which of this install's agents may ask linked agents: its own list in the data file, never a hub setting (settings are
  // shallow-merged and an admin settings save must not be able to set it without the password step).
  function mayAskList() { return ensure().mayAsk.slice(); }
  function setMayAsk(name, allow) {
    const n = typeof name === 'string' ? name : '';
    if (!n) return;
    const has = ensure().mayAsk.includes(n);
    if (allow && !has) commit((d) => { d.mayAsk.push(n); });
    else if (!allow && has) commit((d) => { d.mayAsk = d.mayAsk.filter((x) => x !== n); });
  }
  function mayAsk(agentName) {
    return typeof agentName === 'string' && ensure().mayAsk.includes(agentName);
  }

  function configure(o = {}) {
    if (typeof o.dataFile === 'string' && o.dataFile) dataFile = o.dataFile;
    if (isObj(o.shares)) shares = o.shares;
    if (typeof o.getSetting === 'function') getSetting = o.getSetting;
    if (typeof o.now === 'function') now = o.now;
    if (typeof o.isOn === 'function') isOnFn = o.isOn;
    data = null;   // read again on next use
    records.clear(); cards.clear(); roster.clear(); phase.clear();
    seq = 0;
    for (const k of cardsAt.keys()) cardsAt.set(k, 0);
    for (const k of rosterAt.keys()) rosterAt.set(k, 0);
  }

  const la = { configure, bind, unbind, refresh, aliasOf, list, get, isLinked, onChange, contextFor, setContext, clearContexts, sharedWith, setSharedWith, mayAsk, mayAskList, setMayAsk };
  return la;
}

// The singleton, same pattern as the other lib/net modules (configure is called at net start; tests build their own).
const singleton = createLinkedAgents();
singleton.createLinkedAgents = createLinkedAgents;
module.exports = singleton;
