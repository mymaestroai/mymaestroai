'use strict';
/**
 * boards-routes.js: the owner's side of team boards (lib/team-boards). Admin only; server.js reads the body, checks the live admin
 * session and calls handle(), which answers { status, body } or null when the path is not a boards path. Pure: the store, the
 * admin check, the events and the "which agents exist" facts are all passed in, so the tests run it without a server.
 *
 *   GET    /api/boards                    -> { ok, on, boards: listAll() }   (on = the behaviour change 'team-boards')
 *   GET    /api/boards/:id/notes?since&limit -> { ok, board, notes }
 *   POST   /api/boards                    {name, purpose, members[], confirm?} -> the owner makes a board. Refused (400) when a member
 *                                         does not exist, is linked or temporary, belongs to another person's agents or is kept to
 *                                         itself. Warnings (a protected team's notes readable by others) come back with saved:false;
 *                                         a second POST with confirm:true saves.
 *   POST   /api/boards/:id/notes          {title, body} -> author 'owner'
 *   POST   /api/boards/:id/members/remove {agent}
 *   POST   /api/boards/:id/archive
 *   DELETE /api/boards/:id
 * Every change publishes 'boards_changed' (no names in it; it only reaches admin pages).
 */

const NAME_MAX = 60;
const PURPOSE_MAX = 300;
const MEMBERS_MAX = 50;

const MATCH = /^\/api\/boards(\/.*)?$/;
/** True when this path belongs to the boards routes. */
function matches(pathname) { return MATCH.test(String(pathname || '').replace(/\/+$/, '') || '/'); }

const out = (status, body) => ({ status, body });
const bad = (text, extra) => out(400, { error: text, ...(extra || {}) });
const plain = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

function statusFor(r) {
  const why = String((r && (r.reason || r.code)) || '');
  return /not[_ ]?found|unknown|no[_ ]such|no[_ ]board/i.test(why) ? 404 : 400;
}
function failure(r, fallback) {
  const text = r && typeof r.text === 'string' && r.text ? r.text : (r && typeof r.error === 'string' && r.error ? r.error : fallback);
  return out(statusFor(r), { error: text, ...(r && r.reason ? { reason: String(r.reason) } : {}) });
}

/**
 * Run the owner's check for each member: refusals (rules 1 to 3) and warnings (de-duplicated, in order).
 * store/lib: the part-A module { ownerCreateCheck }; ctx: the facts it asks about.
 */
function checkMembers(lib, members, ctx) {
  const refused = [];
  const warnings = [];
  for (const name of members) {
    let r;
    try { r = lib.ownerCreateCheck(name, members, ctx); } catch { r = { verdict: 'refuse', reason: `${name} could not be checked.` }; }
    r = r || {};
    if (r.verdict === 'refuse' || r.ok === false) refused.push({ agent: name, reason: plain(r.reason || r.text) || `${name} cannot join a board.` });
    for (const w of Array.isArray(r.warnings) ? r.warnings : []) { const t = plain(w); if (t && !warnings.includes(t)) warnings.push(t); }
  }
  if (!warnings.length && lib && typeof lib.ownerWarnings === 'function') {
    try { for (const w of lib.ownerWarnings(members, ctx) || []) { const t = plain(w); if (t && !warnings.includes(t)) warnings.push(t); } } catch { /* the per-member lines stand */ }
  }
  return { refused, warnings };
}

/**
 * The facts ownerCreateCheck asks about, from the agent list and small injected helpers (all optional, each failing closed to "no").
 * deps: { agents, isVirtual(name), isLinked(name), isAdminId(id), isolated(agent), teamFolderOf(name), keptOnBox(agent) }
 * The owner's check only refuses on rules 1 to 3 and warns on protected teams, so the consult / team facts are open here.
 */
function buildCtx(deps) {
  const d = deps || {};
  const list = Array.isArray(d.agents) ? d.agents : [];
  const rec = (n) => list.find((x) => x && x.name === n) || null;
  const safe = (fn, dflt) => { try { return fn(); } catch { return dflt; } };
  return {
    exists: (n) => !!rec(n),
    linkedOrTemporary: (n) => safe(() => !!(d.isVirtual && d.isVirtual(n)) || !!(d.isLinked && d.isLinked(n)), true),
    ownerOf: (n) => { const r = rec(n); const o = r && r.owner ? String(r.owner) : null; return o && !safe(() => !!(d.isAdminId && d.isAdminId(o)), false) ? o : null; },
    isolated: (n) => safe(() => !!(d.isolated ? d.isolated(rec(n)) : (rec(n) && rec(n).isolated === true)), true),
    protectedTeamOf: (n) => safe(() => (d.teamFolderOf ? d.teamFolderOf(n) : null) || null, null),
    keptOnBox: (n) => safe(() => !!(d.keptOnBox && d.keptOnBox(rec(n))), false),
    consultAllowed: () => true, sameTeam: () => true, reportingLine: () => true,
  };
}

/**
 * handle({ method, pathname, query, body, store, lib, isAdmin, on, ctx, publish })
 *   query: URLSearchParams or plain object; body: the parsed JSON object (or null); store: createBoards() result; lib: the module
 *   (for ownerCreateCheck); isAdmin(): the live admin check; on(): is 'team-boards' on; ctx: the facts for ownerCreateCheck;
 *   publish(type, data): the event bus.
 */
async function handle(a) {
  const pathname = String(a.pathname || '').replace(/\/+$/, '') || '/';
  if (!matches(pathname)) return null;
  if (!a.isAdmin || !a.isAdmin()) return out(403, { error: 'admin_only' });
  const method = String(a.method || 'GET').toUpperCase();
  const store = a.store;
  const on = typeof a.on === 'function' ? !!a.on() : !!a.on;
  const body = a.body && typeof a.body === 'object' ? a.body : {};
  const q = a.query || {};
  const qget = (k) => (typeof q.get === 'function' ? q.get(k) : q[k]);
  const changed = (reason) => { try { if (typeof a.publish === 'function') a.publish('boards_changed', { reason }); } catch { /* events are best effort */ } };
  const offText = 'Team boards are switched off. Turn them on first.';

  if (pathname === '/api/boards') {
    if (method === 'GET') {
      let boards = [];
      try { boards = store.listAll() || []; } catch { return out(500, { error: 'Could not read the boards.' }); }
      return out(200, { ok: true, on, boards });
    }
    if (method !== 'POST') return out(405, { error: 'Method not allowed' });
    if (!on) return out(409, { error: offText });
    const name = plain(body.name);
    const purpose = plain(body.purpose);
    if (!name) return bad('Give the board a name.');
    if (name.length > NAME_MAX) return bad(`The name can be at most ${NAME_MAX} characters.`);
    if (purpose.length > PURPOSE_MAX) return bad(`The purpose can be at most ${PURPOSE_MAX} characters.`);
    if (!Array.isArray(body.members) || body.members.some((m) => typeof m !== 'string' || !m.trim())) return bad('Pick the agents for this board.');
    const members = [...new Set(body.members.map((m) => m.trim()))];
    if (!members.length) return bad('Pick at least one agent for this board.');
    if (members.length > MEMBERS_MAX) return bad(`A board can have at most ${MEMBERS_MAX} agents.`);
    const check = checkMembers(a.lib || store, members, a.ctx || {});
    if (check.refused.length) {
      return bad(check.refused.map((r) => r.reason).join(' '), { refused: check.refused });
    }
    if (check.warnings.length && body.confirm !== true) {
      return out(200, { ok: true, saved: false, warnings: check.warnings });
    }
    if (!a.isAdmin()) return out(403, { error: 'admin_only' });
    let r;
    try { r = store.create({ name, purpose, members, createdBy: 'owner', owner: null }); } catch (e) { return out(500, { error: 'Could not save the board.' }); }
    if (!r || r.ok === false) return failure(r, 'Could not save the board.');
    changed('created');
    return out(200, { ok: true, saved: true, board: r.board, warnings: check.warnings });
  }

  const m = /^\/api\/boards\/([^/]+)(?:\/(notes|archive|members\/remove))?$/.exec(pathname);
  if (!m) return out(404, { error: 'Not found' });
  let id;
  try { id = decodeURIComponent(m[1]); } catch { id = m[1]; }
  const sub = m[2] || '';

  if (sub === 'notes' && method === 'GET') {
    const num = (v) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : undefined; };
    const opts = {};
    const since = num(qget('since')); if (since !== undefined) opts.since = since;
    const limit = num(qget('limit')); if (limit !== undefined) opts.limit = limit;
    let r;
    try { r = store.read(id, opts); } catch { r = null; }
    if (!r || r.ok === false || !r.board) return out(404, { error: 'That board is not there any more.' });
    return out(200, { ok: true, board: r.board, notes: Array.isArray(r.notes) ? r.notes : [] });
  }
  if (sub === 'notes' && method === 'POST') {
    if (!on) return out(409, { error: offText });
    const title = plain(body.title);
    const text = typeof body.body === 'string' ? body.body : '';
    if (!title) return bad('Give the note a title.');
    if (!text.trim()) return bad('Write something in the note.');
    let r;
    try { r = store.post(id, { author: 'owner', title, body: text, refs: [] }); } catch { return out(500, { error: 'Could not save the note.' }); }
    if (!r || r.ok === false) return failure(r, 'Could not save the note.');
    changed('note');
    return out(200, { ok: true, note: r.note });
  }
  if (sub === 'members/remove' && method === 'POST') {
    const agent = plain(body.agent);
    if (!agent) return bad('Say which agent to remove.');
    let r;
    try { r = store.removeMember(id, agent, { by: 'owner' }); } catch { return out(500, { error: 'Could not remove the agent.' }); }
    if (!r || r.ok === false) return failure(r, 'Could not remove the agent.');
    changed('member');
    return out(200, { ok: true });
  }
  if (sub === 'archive' && method === 'POST') {
    let r;
    try { r = store.archive(id, { by: 'owner' }); } catch { return out(500, { error: 'Could not archive the board.' }); }
    if (!r || r.ok === false) return failure(r, 'Could not archive the board.');
    changed('archive');
    return out(200, { ok: true });
  }
  if (!sub && method === 'DELETE') {
    let r;
    try { r = store.remove(id, { by: 'owner' }); } catch { return out(500, { error: 'Could not delete the board.' }); }
    if (!r || r.ok === false) return failure(r, 'Could not delete the board.');
    changed('removed');
    return out(200, { ok: true });
  }
  return out(405, { error: 'Method not allowed' });
}

module.exports = { handle, matches, checkMembers, buildCtx, NAME_MAX, PURPOSE_MAX, MEMBERS_MAX };
