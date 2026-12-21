'use strict';
// The gate: who may do what in which room. Look is free; act and drive need the agent's level to allow it AND the owner's yes for a session.
// Copied from the Remote computers gate (same rules, same words), with "room" for "computer". The hub already decides which agents may call the module at
// all, so an agent not listed here simply gets look. One approval covers one room for one agent: a drive approval covers act too, an act approval does not cover drive.

const RANK = { look: 0, act: 1, drive: 2 };
const COVERS = { act: ['act'], drive: ['act', 'drive'] };
const coveredBy = (scopes, want) => [...scopes].some((s) => COVERS[s].includes(want));
const DENY_COOLDOWN_MS = 2 * 60000;
const APPROVE_MINUTES = 4;   // the owner's time to answer; a module call is cut off at 300 s

class GateError extends Error {
  constructor(message, code) { super(message); this.name = 'GateError'; this.code = code; }
}

const text = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * createGate({ levels, noAskAgents, approvalPolicy, sessionMinutes, approve, toast, now, log })
 *   levels: ["agent:level", ...]; noAskAgents: agents whose act/drive session starts without asking (still within their level);
 *   approvalPolicy: '<room>:day' (one approval lasts until the owner's midnight) and '<room>:trust:<agent>';
 *   approve({ call, title, detail, minutes }) -> 'allow' | 'deny' | 'timeout' | { decision, dayEnds }.
 */
function createGate({ levels = [], noAskAgents = [], approvalPolicy = [], sessionMinutes = 30, approve, toast = async () => {}, now = Date.now, log = () => {} } = {}) {
  const table = new Map();   // agent -> level (when an agent is listed twice the lower level counts)
  for (const entry of Array.isArray(levels) ? levels : []) {
    const m = /^([^:\s]{1,64}):(look|act|drive)$/.exec(String(entry).trim());
    if (!m) continue;
    const had = table.get(m[1]);
    if (had === undefined || RANK[m[2]] < RANK[had]) table.set(m[1], m[2]);
  }
  const noAsk = new Set();
  for (const entry of Array.isArray(noAskAgents) ? noAskAgents : []) {
    const name = typeof entry === 'string' ? entry.trim() : '';
    if (/^[^:\s]{1,64}$/.test(name)) noAsk.add(name);
  }
  const dayRooms = new Set();
  const trustedOn = new Map();   // room id -> Set of agents that are not asked in that room
  for (const entry of Array.isArray(approvalPolicy) ? approvalPolicy : []) {
    const m = /^([A-Za-z0-9@$_-]{1,100}):(day|trust:([^:\s]{1,64}))$/.exec(typeof entry === 'string' ? entry.trim() : '');
    if (!m) continue;
    if (m[2] === 'day') dayRooms.add(m[1]);
    else { if (!trustedOn.has(m[1])) trustedOn.set(m[1], new Set()); trustedOn.get(m[1]).add(m[3]); }
  }
  const sessions = new Map();   // 'agent|room id' -> { agent, room: {id, name}, scopes: Map of act / drive -> { until, basis } }
  const denied = new Map();
  const pending = new Map();

  const levelOf = (agent) => table.get(agent) || 'look';
  const liveScopes = (s) => (s ? [...s.scopes].filter(([, v]) => v.until > now()).map(([scope]) => scope) : []);
  const live = (s) => liveScopes(s).length > 0;
  const covered = (s, want) => coveredBy(liveScopes(s), want);

  const can = (scope) => (scope === 'drive' ? 'use the mouse and keyboard in' : 'start and stop the program and pass files in and out of');
  function ask(agent, scope, room, call, day) {
    const name = `${text(room.name, 60) || 'this room'} (${text(room.id, 6)})`;
    const who = text(agent, 40);
    const title = `${who} wants to use ${name}`.slice(0, 80);
    const detail = day ? `For the rest of today ${who} may ${can(scope)} ${name}. Every action is logged. Say no if you did not expect this.` : `For ${sessionMinutes} minutes ${who} may ${can(scope)} ${name}. Every action is logged. Say no if you did not expect this.`;
    return Promise.resolve().then(() => approve({ call, title, detail, minutes: APPROVE_MINUTES })).then((r) => {
      const d = r && typeof r === 'object' ? r.decision : r;
      if (d === 'allow' || d === 'deny' || d === 'timeout') return { decision: d, dayEnds: r && typeof r === 'object' ? r.dayEnds : undefined };
      throw new GateError('The owner could not be asked right now. Try again in a moment.', 'EAPPROVE');
    }, (e) => {
      if (e instanceof GateError) throw e;
      log('approval request failed:', text(e && (e.code || e.message), 80));
      throw new GateError('The owner could not be asked right now. Try again in a moment.', 'EAPPROVE');
    });
  }

  async function require(agent, need, room, opts) {
    const who = typeof agent === 'string' ? agent.trim() : '';
    const call = opts && typeof opts.call === 'string' ? opts.call.trim() : '';
    if (!who) throw new GateError('The hub did not say which agent is calling, so nothing is allowed.', 'EIDENT');
    if (!(need in RANK)) throw new Error('unknown level');
    if (need === 'look') return 'look';
    if (!room || typeof room.id !== 'string' || !room.id) throw new Error('a room is needed');
    const have = levelOf(who);
    if (RANK[have] < RANK[need]) {
      throw new GateError(`${who} may only ${have === 'look' ? 'look (see pictures and facts)' : 'look and start or stop programs and pass files'} in app rooms, and this needs ${need}. The owner can raise it in Data connectors -> App rooms -> Status and limits.`, 'ELEVEL');
    }
    // One card per session: a session is asked for at the agent's own granted level (never more than the level allows), so one yes covers every tool up to it.
    const want = have;
    const key = `${who}|${room.id}`;
    for (;;) {
      const s = sessions.get(key);
      if (covered(s, need)) return basisOf(s, need);
      if (s && !live(s)) sessions.delete(key);
      const global = noAsk.has(who);
      const here = !global && trustedOn.has(room.id) && trustedOn.get(room.id).has(who);
      const quiet = global || here;
      const cool = quiet ? null : denied.get(key);
      if (cool && cool > now()) throw new GateError('The owner said no a moment ago. Do not ask again for a couple of minutes.', 'EDENIED');
      if (cool) denied.delete(key);
      const p = pending.get(key);
      if (p) {
        if (coveredBy([p.scope], want)) { await p.promise; return p.basis; }
        await p.promise.catch(() => {});
        continue;
      }
      if (!call && !quiet) throw new GateError('The hub did not say which call this is, so the owner cannot be asked and nothing is allowed.', 'EIDENT');
      const entry = { scope: want, promise: null, basis: null };
      const day = dayRooms.has(room.id);
      entry.promise = (async () => {
        try {
          if (quiet) log(`session started without asking the owner (${global ? 'no-ask agent' : 'trusted in this room'}): ${text(who, 40)}, ${want}, room ${text(room.id, 6)}`);
          const a = quiet ? { decision: 'allow' } : await ask(who, want, room, call, day);
          const d = a.decision;
          if (d === 'deny') { denied.set(key, now() + DENY_COOLDOWN_MS); throw new GateError('The owner said no.', 'EDENIED'); }
          if (d === 'timeout') throw new GateError('The owner did not answer in time.', 'ETIMEOUT');
          const prior = sessions.get(key);
          const scopes = new Map(liveScopes(prior).map((sc) => [sc, prior.scopes.get(sc)]));
          let until = now() + sessionMinutes * 60000;
          let basis = global ? 'trusted' : here ? 'trusted-here' : 'asked';
          if (!quiet && day) {
            const e = a.dayEnds;
            if (typeof e === 'number' && Number.isFinite(e) && e > now() && e <= now() + 25 * 3600000) { until = e; basis = 'asked-day'; }
            else log(`day approval for room ${text(room.id, 6)} had no usable end of day; it lasts ${sessionMinutes} minutes`);
          }
          entry.basis = basis;
          scopes.set(want, { until, basis });
          sessions.set(key, { agent: who, room: { id: room.id, name: text(room.name, 80) }, scopes });
          try { await toast(room.id, 'My Maestro', `${text(who, 40)} is using this room.`); } catch (e) { log('toast failed:', text(e && (e.code || e.message), 80)); }
        } finally { pending.delete(key); }
      })();
      pending.set(key, entry);
      await entry.promise;
      return entry.basis;
    }
  }
  function basisOf(s, want) {
    let best = null;
    for (const [sc, v] of s.scopes) if (v.until > now() && COVERS[sc].includes(want) && (!best || v.until > best.until)) best = v;
    return best ? best.basis : null;
  }
  function list() {
    const out = [];
    for (const [key, s] of sessions) {
      if (!live(s)) { sessions.delete(key); continue; }
      const alive = liveScopes(s);
      out.push({ agent: s.agent, room: { ...s.room }, level: alive.includes('drive') ? 'drive' : 'act', expiresAt: Math.max(...alive.map((sc) => s.scopes.get(sc).until)) });
    }
    return out;
  }
  function end(agent, roomId) { return sessions.delete(`${agent}|${roomId}`); }
  // True while the agent's approved session for this room is live and covers the level; the last check before anything is sent into the room.
  function stillValid(agent, roomId, need) {
    const who = typeof agent === 'string' ? agent.trim() : '';
    if (!who || !(need in RANK)) return false;
    if (need === 'look') return true;
    const s = sessions.get(`${who}|${roomId}`);
    if (!live(s)) { if (s) sessions.delete(`${who}|${roomId}`); return false; }
    return covered(s, need) && RANK[levelOf(who)] >= RANK[need];
  }
  function allowedBy(agent, roomId, need) {
    const who = typeof agent === 'string' ? agent.trim() : '';
    if (!who || !(need in RANK)) return null;
    if (need === 'look') return 'look';
    const s = sessions.get(`${who}|${roomId}`);
    if (!s || !live(s) || RANK[levelOf(who)] < RANK[need]) return null;
    return basisOf(s, need);
  }

  return { require, levelOf, sessions: list, end, stillValid, allowedBy };
}

module.exports = { createGate, GateError, RANK, DENY_COOLDOWN_MS };
