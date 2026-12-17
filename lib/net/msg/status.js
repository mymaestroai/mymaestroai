'use strict';
/**
 * x_maestro/status.patch (protocol-v1, capability status1): the serving side sends the roster of agents the link may see,
 * the other side keeps it. A roster is a list of { slug, state: idle|busy|offline }. The first chunk of up to 16 carries
 * full:true (it replaces everything the receiver knew, so stale slugs disappear, an empty roster is allowed); the rest carry
 * full:false and merge by slug.
 */

const CHUNK = 16;
const MAX_ROSTER = 1024;   // what a receiver keeps per link, however much a peer sends
const METHOD = 'x_maestro/status.patch';
const STATES = ['idle', 'busy', 'offline'];
const K_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** [{ slug, state }] -> chunks [{ full, agents }]: ascending by slug, first chunk full:true, never more than CHUNK agents. */
function chunksOf(roster) {
  const seen = new Set();
  const list = [];
  for (const a of Array.isArray(roster) ? roster : []) {
    if (!a || typeof a.slug !== 'string' || !K_RE.test(a.slug) || seen.has(a.slug)) continue;
    seen.add(a.slug);
    list.push({ slug: a.slug, state: STATES.includes(a.state) ? a.state : 'idle' });
  }
  list.sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
  const out = [{ full: true, agents: list.slice(0, CHUNK) }];
  for (let i = CHUNK; i < list.length; i += CHUNK) out.push({ full: false, agents: list.slice(i, i + CHUNK) });
  return out;
}

/** Send the whole roster on a ready session (lane 2, unstored). Returns the number of chunks sent. */
function sendRoster(session, roster) {
  const chunks = chunksOf(roster);
  for (const c of chunks) session.notify(METHOD, { full: c.full, agents: c.agents }, { lane: 2 });
  return chunks.length;
}

/** The patch params when they are exactly {full:B, agents:[{slug,state}]} with at most 16 distinct slugs, else null. */
function validPatch(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const keys = Object.keys(p);
  if (keys.length !== 2 || !keys.includes('full') || !keys.includes('agents') || typeof p.full !== 'boolean') return null;
  if (!Array.isArray(p.agents) || p.agents.length > CHUNK) return null;
  const seen = new Set();
  for (const a of p.agents) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).length !== 2) return null;
    if (typeof a.slug !== 'string' || !K_RE.test(a.slug) || !STATES.includes(a.state) || seen.has(a.slug)) return null;
    seen.add(a.slug);
  }
  return p;
}

/** The roster a peer last sent. apply() returns true when a patch was accepted; onChange(list) runs after each change. */
function createRosterReceiver({ onChange } = {}) {
  let map = new Map();
  const list = () => Array.from(map, ([slug, state]) => ({ slug, state })).sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
  const changed = (meta) => { try { if (onChange) onChange(list(), meta); } catch (_) { /* observers never break the link */ } };
  return {
    apply(params) {
      const p = validPatch(params);
      if (!p) return false;
      const next = p.full ? new Map() : new Map(map);
      for (const a of p.agents) next.set(a.slug, a.state);
      if (next.size > MAX_ROSTER) return false;
      map = next;
      changed({ cleared: false });
      return true;
    },
    clear() { if (map.size === 0) return; map = new Map(); changed({ cleared: true }); },
    list,
  };
}

/** The roster this install shows a link today: the slugs shared with it that still exist and may be shared, each with
 *  stateOf(slug) (default idle). shares: shareFor/sharesOf (as in lib/net/shares); rules.notShareable; lookupAgent(name). */
function visibleRoster({ shares, rules, lookupAgent, linkId, stateOf }) {
  let list = null;
  try { list = shares.sharesOf(linkId); } catch (_) { list = null; }
  const out = [];
  for (const e of (list && Array.isArray(list.agents) ? list.agents : [])) {
    const n = e && e.agent;
    if (typeof n !== 'string' || out.some((x) => x.slug === n)) continue;
    try {
      if (!shares.shareFor(linkId, n)) continue;
      const a = lookupAgent(n);
      if (!a || rules.notShareable(a)) continue;
      out.push({ slug: n, state: stateOf ? stateOf(n) : 'idle' });
    } catch (_) { /* not visible */ }
  }
  return out;
}

module.exports = { METHOD, CHUNK, chunksOf, sendRoster, validPatch, createRosterReceiver, visibleRoster };
