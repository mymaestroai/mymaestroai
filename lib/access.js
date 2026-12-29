'use strict';
// Who may reach what. Three kinds of agent, one owner each:
//   infrastructure  owner null        admin-only (maestro, the worker pool, research/audit agents)
//   personal        owner = an admin  admin-only (GP, Counsel, Home Care and their specialists)
//   member-owned    owner = a member  that member and every admin
// A member sees ONLY the agents they own. Admins see everything and switch owners in the sidebar.
//
// Routes are classified once here (public / session / admin / agent-scoped) so server.js enforces
// one rule at the top instead of 180 ad-hoc checks. Agent-scoped routes name the agent in the path
// (/api/agents/<name>/..., /api/history/<name>, /api/session/<name>) or the body ({ agent }).

const { isIsolated } = require('./isolation');

const PUBLIC_EXACT = new Set(['/', '/login', '/invite', '/setup-admin', '/setup', '/welcome', '/help', '/api/welcome/state', '/api/welcome/restore/upload', '/api/welcome/restore/prepare', '/api/welcome/restore/confirm', '/health', '/manifest.json', '/sw.js', '/favicon.ico', '/mobile', '/mobile.html', '/index.html', '/login.html', '/app.js', '/mobile.js', '/comms-panel.js', '/vendor/qrcode.min.js', '/ui-looks.js', '/password-eye.js',
  '/ui-restart-wait.js',   // every page loads it, the sign-in and welcome pages before sign-in (lib/static-files ALIASES)
  '/ui-twofactor.js',   // login.html and welcome.html load it before sign-in (lib/static-files ALIASES)
  '/ui-recommend.js', '/ui-confirm.js',   // the recommendation line and the in-page confirm card: welcome.html loads them before sign-in (words and page code only; no data)
  '/ui-local-servers.js',   // the model server address field and Test button: welcome.html loads it before sign-in (words and calls only; the routes it calls stay admin-only)
  '/ui-provider-guide.js', '/api/provider-guides',   // the sign-up guides: welcome.html shows them before sign-in; words only, GET only (lib/provider-guides)

  '/api/auth/login', '/api/auth/logout', '/api/auth/status', '/api/auth/totp/verify', '/api/auth/invite', '/api/auth/invite/accept', '/api/auth/setup', '/api/chat/alert', '/api/codex-bridge/rpc']);
const PUBLIC_PREFIXES = ['/icons/', '/looks/'];   // /looks/<id>.css: only the registry's ids exist (lib/static-files); the login and welcome pages need them before sign-in

// API tokens (lib/auth createToken): the routes each scope may call. Anything not listed here is refused for a token.
const TOKEN_ROUTES = {
  chat: [['POST', '/api/chat'], ['POST', '/api/chat/stream']],
  interject: [['POST', '/api/chat/interject'], ['POST', '/api/chat/stop']],
  status: [['GET', '/api/health'], ['GET', '/api/hub/status'], ['GET', '/api/agents/status'], ['GET', /^\/api\/agents\/[^/]+\/turn$/]],
  'wallet-executor': [['POST', '/api/wallet/execute'], ['GET', '/api/wallet/executor']],
  'openai-api': [['GET', '/v1/models'], ['POST', '/v1/chat/completions']],
};
const AGENT_SCOPED = new Set(['chat', 'interject']);
/** tokenAllows(token, pathname, method, { agent }) -> { ok, scope } | { ok: false, reason } */
function tokenAllows(token, pathname, method = 'GET', { agent = null } = {}) {
  const p = String(pathname || '').replace(/\/+$/, '') || '/';
  const m = String(method || 'GET').toUpperCase();
  for (const scope of (token && token.scopes) || []) {
    for (const [mm, pat] of TOKEN_ROUTES[scope] || []) {
      if (mm !== m || !(typeof pat === 'string' ? pat === p : pat.test(p))) continue;
      if (AGENT_SCOPED.has(scope) && !(agent && (token.agents || []).includes(String(agent)))) return { ok: false, reason: `the token may not address agent "${agent || '?'}"` };
      return { ok: true, scope };
    }
  }
  return { ok: false, reason: 'outside the token\'s scopes' };
}

// Member-usable (any signed-in user; the handler filters by access where needed).
const SESSION_EXACT = new Set(['/api/me', '/api/me/timezone', '/api/me/prefs', '/api/settings-records', '/api/settings-journal', '/api/research-pref', '/api/agents', '/api/agents/status', '/api/tasks', '/api/tasks/stop', '/api/events', '/api/push/vapid-public-key', '/api/push/subscribe', '/api/push/unsubscribe', '/api/push/test', '/api/push/status', '/api/notify/prefs', '/api/notify/presence', '/api/hub/status', '/api/health', '/api/claude-signin', '/api/codex-signin', '/api/version', '/api/auth/totp/begin', '/api/auth/totp/confirm', '/api/auth/totp/disable', '/api/auth/totp/recovery-codes', '/api/auth/password', '/api/auth/sessions', '/api/auth/sessions/revoke',
  '/api/share-links',   // share links for one file: a person on a full browser session (the handler, lib/share-links-routes, refuses tokens, the service and half-signed-in sessions)
  '/api/files', '/api/files/upload', '/api/files/download', '/api/files/mkdir', '/api/files/rename',   // Files area: the handler resolves the owner (members: own folder only)
  '/api/files/resolve', '/api/files/recent', '/api/files/zip',   // Files area, easier downloads: the same owner/agent rule in the handler (a path outside the person's folders answers "not found")
  '/api/recall', '/api/recall/context',   // transcript search: the handler checks access to the named agent
  '/api/my-agents', '/api/my-agents/lead', '/api/my-agents/schedules', '/api/my-models',   // a person with full control of their own agents: the handler takes only their own browser session and asks lib/own-agents
  '/api/research/status',   // the deep research runs of one agent (?agent=): the handler answers 404 unless this person may see that agent
  '/api/research/stop', '/api/research/upgrade',   // stop a run / make a quick run thorough: the handler answers 403 unless this person may use the run's agent
  '/api/workers',   // worker history across agents: the handler lists only agents this person may open
  '/api/recordings',   // call recordings: the agents whose list holds the caller (the handler filters; the other /api/recordings/* routes: SESSION_PATH and AGENT_BODY below)
  '/api/voice/status',   // voice: engine state for the pages (enable/disable/retry stay admin-only, by the default below; web files: SESSION_PATH below)
  '/api/voice/first-use',   // POST: a person pressed a voice control; any signed-in person (no token scope) may start the one-time engine fetch
  '/api/faces',   // character packs for the call face view: the list (their files: SESSION_PATH below)
  '/api/agent-mail/outbox']);   // email sends waiting for the owner's OK: the person signed in (an admin, or a member who owns the agent) sees their own; the handler (lib/agent-mail/routes) checks the own browser session

// Agent-scoped: the handler is reached only if the user may access the named agent.
const AGENT_BODY = new Set(['/api/chat', '/api/chat/stream', '/api/chat/interject', '/api/chat/stop', '/api/chat/takeover', '/api/ask_response', '/api/cancel-worker', '/api/voice/tts', '/api/voice/call', '/api/voice/call/decide',
  '/api/recordings/transcript', '/api/recordings/text', '/api/recordings/pause', '/api/recordings/consent', '/api/recordings/trouble']);   // call recordings, the person on the recorded call (lib/recordings/routes: also checks the call and its owner)
// Agent named in the query string (?agent=) or the X-Agent header: for routes whose body is not JSON (audio upload).
const AGENT_QUERY = new Set(['/api/voice/stt', '/api/recordings/segment', '/api/hand-offs']);   // + the jobs an agent handed to others (GET ?agent=<caller>: whoever may read that agent's chat)
// Session routes with a variable tail: the six browser files of the speech detector (the handler serves only listed names).
const SESSION_PATH = [/^\/api\/voice\/web\/[^/]+$/,
  /^\/api\/settings-journal\/sj-[0-9a-f]{10}\/restore$/,   // put one journal value back: any signed-in user reaches the handler, which allows an admin, or a member for their own preferences and their own agents' everyday settings
  /^\/api\/projects\/pj-[0-9a-f]{8}\/not-needed$/,   // a waiting question that needs no answer: any signed-in user reaches the handler, which allows an admin, or a member for their own project
  /^\/api\/share-links\/[0-9a-f]{16}\/revoke$/,   // revoke one of your share links (an admin: any)
  /^\/api\/agent-mail\/outbox\/[0-9a-f]{16}$/,   // answer one email send waiting for your OK (POST { action }): the handler allows only the person the card was for
  /^\/api\/faces\/[a-z0-9-]{1,40}\/download$/,   // fetch a catalogue character pack (GET status, POST start): any signed-in user; the handler checks the catalogue
  // Call recordings, for the allowed users: any signed-in user reaches the handler, which refuses (403 not_allowed) unless the caller's id is on that agent's list. Admins get no exception.
  /^\/api\/recordings\/[^/]+(?:\/[^/]+){1,3}$/, /^\/api\/faces\/[a-z0-9-]{1,40}\/(?:manifest\.json|[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,3})$/];   // + a character pack's files: safe relative segments (no "..", no hidden part, no encoding); the handler serves only the pack's own manifest-listed files (clips, tracks, beak, posters)
const AGENT_PATH = [/^\/api\/history\/([^/]+)$/, /^\/api\/session\/([^/]+)$/, /^\/api\/agents\/([^/]+)\/(files|model|display|icon|records|transcript|compaction|turn|notify|workers|working-on)(\/|$)/, /^\/api\/agents\/([^/]+)$/, /^\/api\/memory\/([^/]+)\/stats$/, /^\/api\/image\/([^/]+)/];

// Everything else under /api, and the admin pages, is admin-only.
const ADMIN_PAGES = new Set(['/tiger-team', '/agent-settings.html', '/users', '/users.html', '/agent-settings', '/modules', '/modules.html', '/modules.js', '/local-models', '/local-models.html', '/changes', '/changes.html']);

// Fixed agent-management routes that look like /api/agents/<name> but are admin actions.
const ADMIN_EXACT = new Set(['/api/agents/create', '/api/agents/clone', '/api/agents/rename', '/api/agents/reload']);

// One exact pattern, never a prefix: /s/<43 characters of base64url>.
const SHARE_LINK_PAGE = /^\/s\/[A-Za-z0-9_-]{43}$/;

function classifyRoute(pathname, method = 'GET') {
  const p = String(pathname || '').replace(/\/+$/, '') || '/';
  if (p === '/v1' || p.startsWith('/v1/')) return { kind: 'api' };   // OpenAI-compatible endpoints: token or admin (server.js gate)
  if (PUBLIC_EXACT.has(p) || PUBLIC_PREFIXES.some(x => p.startsWith(x))) return { kind: 'public' };
  if (!p.startsWith('/api/')) {
    if (SHARE_LINK_PAGE.test(p)) return { kind: 'session', page: true };   // a share link: never public; an unsigned page request is sent to /login?next=... (lib/share-links-routes opens it for its creator only)
    // /modules/<id>/ui(/...) also covers a module's ui websocket /modules/<id>/ui/ws/<rest> (lib/modules/ui-socket checks the admin session itself on the upgrade).
    if (ADMIN_PAGES.has(p) || /^\/oauth\/callback\/[a-z][a-z0-9-]{1,31}$/.test(p) || /^\/modules\/[a-z][a-z0-9-]{1,31}\/ui(\/|$)/.test(p)
      || /^\/remote-desktop(\/.*)?$/.test(p)) return { kind: 'admin', page: true };   // a data connector's sign-in comes back here; a computer's desktop (never a member)
    return { kind: 'session', page: true };   // other static assets and pages: any signed-in user
  }
  if (ADMIN_EXACT.has(p)) return { kind: 'admin' };
  if (SESSION_EXACT.has(p)) return { kind: 'session' };
  if (AGENT_BODY.has(p)) return { kind: 'agent', from: 'body' };
  if (AGENT_QUERY.has(p)) return { kind: 'agent', from: 'query' };
  if (SESSION_PATH.some(re => re.test(p))) return { kind: 'session' };
  for (const re of AGENT_PATH) { const m = p.match(re); if (m) return { kind: 'agent', from: 'path', agent: safeDecode(m[1]) }; }
  return { kind: 'admin' };
}

/** decodeURIComponent that never throws: a bad escape in a path is a bad agent name, not a crash (review F07). */
function safeDecode(s) { try { return decodeURIComponent(s); } catch { return String(s); } }

/** A link account: a remote install or device with no sign-in (user.kind 'link'). Never an admin, whatever its role says. */
function isLinkUser(u) { return !!u && u.kind === 'link'; }
function isAdmin(user) { return !!user && user.role === 'admin' && !isLinkUser(user); }
/** isAdminSession(req): a signed-in admin's own browser session (not a token, the hub's service identity, an agent, or a
 *  sign-in still waiting for its second factor). Routes where only the owner decides take nothing else. */
function isAdminSession(req) {
  return !!(req && req.hubIdentKind === 'user' && !req.hubPendingTotp && !req.hubToken && !req.hubService && req.hubUser && req.hubUser.role === 'admin' && !isLinkUser(req.hubUser));
}

/** ownerOf(agentRecord) -> user id | null (infrastructure) */
function ownerOf(agent) { return agent && agent.owner ? String(agent.owner) : null; }
/** Members an admin has shared this agent with (admins may share any agent, including infrastructure). */
function sharedWith(agent) { return Array.isArray(agent && agent.sharedWith) ? agent.sharedWith.map(String) : []; }
/** A link account reaches its own agents and the agents shared with its link (lib/net/shares), only while MyMaestroNet is on; never sharedWith. Any error: no. */
function linkMayUse(user, agent) {
  try {
    if (!require('./net/enabled').isOn()) return false;
    const shares = require('./net/shares');
    // The account's link must exist, be active and be bound to this very account (review r1): a paused, flagged or removed link reaches nothing.
    const link = shares.getLink(user.linkId);
    if (!link || link.state !== 'active' || String(link.userId) !== String(user.id)) return false;
    if (ownerOf(agent) === user.id) return true;
    return !!shares.shareFor(user.linkId, agent.name);
  } catch { return false; }
}
function memberMayUse(user, agent) {
  if (!user || !agent) return false;
  // A linked agent (lives on another install, lib/net/linked-agents): a member reaches it only when an admin shared it with them; a link account never.
  if (agent.virtual === 'linked') return !isLinkUser(user) && sharedWith(agent).includes(String(user.id));
  if (isLinkUser(user)) return linkMayUse(user, agent);
  return ownerOf(agent) === user.id || sharedWith(agent).includes(user.id);
}
/** mayChangeAgent(user, agent): may this person change the agent (its files, Records, name, icon, model, settings, compression) or
 *  delete it? An admin, or the member who owns it. A member it is only shared with may use it and change nothing about it;
 *  a link account (MyMaestroNet) never changes an agent. */
function mayChangeAgent(user, agent) { return !!user && !isLinkUser(user) && (isAdmin(user) || (!!agent && ownerOf(agent) !== null && ownerOf(agent) === String(user.id))); }
/** The one sentence a refused change gets (the pages show it as it is). */
const OWNER_ONLY_CHANGE = 'Only this agent\'s owner or an admin can change it.';

/**
 * canAccessAgent(user, agentName, { agents, resolveVirtual })
 * agents: array of agent records; resolveVirtual(name) -> { parent } for temporary workers (tw-*).
 */
function canAccessAgent(user, agentName, { agents = [], resolveVirtual = () => null } = {}) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  let name = String(agentName || '');
  // A worker of a worker resolves up to the named agent (a few levels at most).
  for (let i = 0; i < 5; i++) {
    const v = resolveVirtual(name);
    if (!(v && v.parent)) break;
    name = String(v.parent);
  }
  const a = agents.find(x => x.name === name);
  if (!a) return false;
  return memberMayUse(user, a);
}

const CALLER_HIDDEN = 'consulted by another agent';
const TEAM_KINDS = new Set(['build_team', 'team_setup', 'optimize_team']);
/** redactHubTurn(info, mayUse) -> a non-admin's view of what a hub-started turn is ({ kind, from, label?, pausable? }): team kinds read as a plain
 *  'task' with no from or label; `from` only when mayUse(from); the label (a hand-off topic or job name) never. */
function redactHubTurn(info, mayUse) {
  const copy = { ...info };
  if (TEAM_KINDS.has(copy.kind)) { copy.kind = 'task'; copy.from = null; }
  else if (copy.from && !(typeof mayUse === 'function' && mayUse(copy.from))) copy.from = null;
  if ('label' in copy) copy.label = null;
  return copy;
}
/** redactCaller(entry, mayUse) -> a copy of a status entry without the caller's name unless mayUse(caller) is true. */
function redactCaller(entry, mayUse) {
  const copy = { ...entry };
  delete copy.offerPending;   // the Set up teams offer is an admin's card
  delete copy.settingUpTeams;   // and so is the fact that the lead is setting up teams
  delete copy.buildingTeamFor; delete copy.reviewingTeamFor;   // or building or reviewing a team, and for which agent
  if (copy.adminQuestion) copy.pendingQuestion = false;   // an admin-only question (the plan card) is not shown to a member
  delete copy.adminQuestion;
  // and the words for it: a member's view of the activity says only that the agent is working
  if (copy.activity === 'setting up teams' || copy.activity === 'building a team' || copy.activity === 'reviewing a team') copy.activity = 'working';
  if (copy.hubTurn && typeof copy.hubTurn === 'object') copy.hubTurn = redactHubTurn(copy.hubTurn, mayUse);
  if (copy.consultedBy && !mayUse(copy.consultedBy)) {
    delete copy.consultedBy;
    if (typeof copy.activity === 'string' && copy.activity.startsWith('consulted by ')) copy.activity = CALLER_HIDDEN;
  }
  return copy;
}

const TEAM_ORIGINS = new Set(['build_team', 'team_setup', 'optimize_team']);
/** redactTeamTurn(turn) -> for a non-admin: a team-setup/build/review turn (or its turn_start event) as a plain working turn: generic origin, no message text, no team-work keys. */
function redactTeamTurn(turn) {
  // A turn started over a link (R21): a viewer who is not an admin sees that the agent is answering the link, never what was
  // asked or answered. An event of such a turn: only a bare start and end; every other one is dropped. A snapshot: no text.
  if (turn && (turn.netTurn === true || (turn.origin && turn.origin.kind === 'net'))) return redactNetTurn(turn);
  // An event published during a team turn (teamTurn: true, set by hub-events at publish time) or an admin-only question:
  // a member gets only a generic start and end; every other one is dropped (null: the stream skips it).
  if (turn && turn.type && turn.adminOnly === true) return null;
  if (turn && turn.teamTurn === true) {
    if (turn.type === 'turn_start') return redactTeamTurn({ ...turn, teamTurn: undefined, origin: { kind: 'team_setup' } });
    if (turn.type === 'turn_end') {
      const out = { origin: { kind: 'task' } };
      for (const k of ['type', 'seq', 'id', 'ts', 'agent', 'turnId', 'ok', 'status', 'endedAt', 'notify']) if (k in turn) out[k] = turn[k];
      return out;
    }
    if (turn.type) return null;
  }
  const o = turn && turn.origin;
  if (!o || !TEAM_ORIGINS.has(o.kind)) return turn;
  const copy = { ...turn, origin: { kind: 'task' } };
  delete copy.teamTurn;
  delete copy.message; delete copy.prompt; delete copy.images;   // what the team turn was asked, on every shape
  if (!copy.type) {   // a turn snapshot (GET .../turn): nothing the team turn said or asked
    copy.question = null; copy.text = ''; copy.reasoning = ''; copy.reasoningChars = 0; copy.reasoningHidden = 0; copy.activity = []; copy.workers = []; copy.activityLabel = 'working';
    copy.progress = null;   // its step detail can name the tool (team_plan)
    if (copy.ended && typeof copy.ended === 'object') { const { ok, endedAt } = copy.ended; copy.ended = { ok, endedAt }; }   // no error text
    delete copy.settingUpTeams; delete copy.buildingTeamFor; delete copy.reviewingTeamFor;
    return copy;
  }
  delete copy.message;
  delete copy.settingUpTeams;
  delete copy.buildingTeamFor;
  delete copy.reviewingTeamFor;
  if (copy.activity === 'setting up teams' || copy.activity === 'building a team' || copy.activity === 'reviewing a team') copy.activity = 'working';
  return copy;
}

/** redactNetTurn(turn) -> a net turn as a viewer who is not an admin may see it (any doubt: no text). */
function redactNetTurn(turn) {
  const origin = { kind: 'net', ...(turn.origin && typeof turn.origin.linkId === 'string' ? { linkId: turn.origin.linkId } : {}) };
  if (turn.type) {
    const keep = turn.type === 'turn_start' ? ['type', 'seq', 'id', 'ts', 'agent', 'turnId', 'startedAt', 'activity'] : turn.type === 'turn_end' ? ['type', 'seq', 'id', 'ts', 'agent', 'turnId', 'ok', 'status', 'endedAt'] : null;
    if (!keep) return null;
    const out = { origin };
    for (const k of keep) if (k in turn) out[k] = turn[k];
    return out;
  }
  return { active: !!turn.active, turnId: turn.turnId, agent: turn.agent, origin, startedAt: turn.startedAt, message: '', activityLabel: 'answering a request from a link', text: '', activity: [], reasoning: '', reasoningChars: 0, reasoningHidden: 0, workers: [], question: null, progress: null, ...(turn.ended && typeof turn.ended === 'object' ? { ended: { ok: turn.ended.ok, endedAt: turn.ended.endedAt } } : {}) };
}

/** questionForPerson(turn, isPerson) -> the turn, with a remembered question made for one person (question.forUser, a hub-built card
 *  such as local_model's) left out unless isPerson(forUser) is true; the forUser key itself is never served. For every viewer, admins too:
 *  another admin following the agent does not get that person's card. isPerson missing or throwing counts as no. */
function questionForPerson(turn, isPerson) {
  const q = turn && turn.question;
  if (!q || typeof q !== 'object' || !('forUser' in q)) return turn;
  let mine = false;
  try { mine = typeof q.forUser === 'string' && !!q.forUser && typeof isPerson === 'function' && isPerson(q.forUser) === true; } catch { mine = false; }
  if (!mine) return { ...turn, question: null };
  const { forUser, ...rest } = q;
  return { ...turn, question: rest };
}
/** forOwnerForPerson(turn, isPerson) -> the turn with forOwner kept only for a viewer the mark is for: an unscoped mark
 *  (forOwnerFor null) is everyone's, a scoped one only when isPerson(forOwnerFor) is true (missing or throwing counts as no).
 *  The forOwnerFor key itself is never served. */
function forOwnerForPerson(turn, isPerson) {
  if (!turn || typeof turn !== 'object' || !('forOwnerFor' in turn)) return turn;
  const { forOwnerFor, ...rest } = turn;
  if (!rest.forOwner || !forOwnerFor) return rest;
  let mine = false;
  try { mine = typeof forOwnerFor === 'string' && typeof isPerson === 'function' && isPerson(forOwnerFor) === true; } catch { mine = false; }
  if (mine) return rest;
  const { forOwner, ...others } = rest;
  return others;
}
/** redactTurnForViewer(turn, mayUse) -> the turn, with a consultation's caller name hidden when mayUse(caller) is false. */
function redactTurnForViewer(turn, mayUse) {
  const o = turn && turn.origin;
  if (o && o.kind === 'net') return redactNetTurn(turn);   // R21: no text of a link's request for anyone but an admin
  if (o && TEAM_ORIGINS.has(o.kind)) return redactTeamTurn(turn);
  if (turn && turn.question && turn.question.adminOnly === true) turn = { ...turn, question: null };   // an admin's question is not a member's to see
  if (!o || o.kind !== 'consultation' || !o.from || mayUse(o.from)) return turn;
  const copy = { ...turn, origin: { kind: 'consultation' } };
  if (typeof copy.activity === 'string' && copy.activity.startsWith('consulted by ')) copy.activity = CALLER_HIDDEN;
  return copy;
}

/**
 * statusForViewer(user, statuses, { agents, resolveVirtual }) -> a new status map for this viewer.
 * Admin: every entry. Member: entries for agents (and workers of agents) they may use; consultedBy is dropped when the caller is not theirs.
 */
function statusForViewer(user, statuses, { agents = [], resolveVirtual = () => null } = {}) {
  const out = {};
  if (!user) return out;
  const admin = isAdmin(user);
  const opts = { agents, resolveVirtual };
  for (const [name, entry] of Object.entries(statuses || {})) {
    if (admin) { out[name] = { ...entry }; continue; }
    if (!canAccessAgent(user, name, opts)) continue;
    out[name] = redactCaller(entry, (n) => canAccessAgent(user, n, opts));
  }
  return out;
}

/** Agents a user may see. Admins: all (optionally one owner's: ownerFilter 'mine' | 'infra' | <userId>). */
function visibleAgents(user, agents, { ownerFilter = null } = {}) {
  if (!user) return [];
  if (!isAdmin(user)) return (agents || []).filter(a => memberMayUse(user, a));
  if (!ownerFilter) return agents || [];
  if (ownerFilter === 'infra') return agents.filter(a => !ownerOf(a));
  if (ownerFilter === 'mine') return agents.filter(a => !ownerOf(a) || ownerOf(a) === user.id);
  return agents.filter(a => ownerOf(a) === ownerFilter);
}

/**
 * Agents an agent may consult / see in list_agents. Infrastructure agents (no owner) and agents owned by
 * admins form one pool, the admin side; a member's agents see only that member's agents.
 * adminIds: Set of admin user ids (so "owned by an admin" can be told from "owned by a member").
 */
function peersOf(callerName, agents, { resolveVirtual = () => null, adminIds = new Set() } = {}) {
  let name = String(callerName || '');
  const v = resolveVirtual(name);
  if (v && v.parent) name = String(v.parent);
  const me = (agents || []).find(a => a.name === name);
  // An agent kept to itself reaches nobody and nobody reaches it (lib/isolation).
  if (isIsolated(me)) return [];
  const owner = ownerOf(me);
  const adminSide = (a) => !ownerOf(a) || adminIds.has(ownerOf(a));
  if (!owner || adminIds.has(owner)) return (agents || []).filter(a => adminSide(a) && !isIsolated(a));
  return (agents || []).filter(a => ownerOf(a) === owner && !isIsolated(a));
}
function sameOwner(callerName, targetName, agents, opts = {}) {
  return peersOf(callerName, agents, opts).some(a => a.name === String(targetName || ''));
}

/** Owner switcher entries for an admin. */
function ownerEntries(agents, users) {
  const byOwner = new Map();
  for (const a of agents || []) { const o = ownerOf(a) || 'infra'; byOwner.set(o, (byOwner.get(o) || 0) + 1); }
  const out = [];
  for (const u of users || []) out.push({ id: u.id, name: u.name, role: u.role, count: byOwner.get(u.id) || 0 });
  return { infraCount: byOwner.get('infra') || 0, owners: out };
}

// The /v1 gate (server.js), as one decision: null = let it through, else { status, body } to answer with.
// Before the first account only the hub itself (service) or the old HUB_AUTH password login (legacy) may call /v1; everyone else
// is told to finish setup. With accounts: the hub itself, an admin who finished sign-in, or a token with the openai-api scope.
const V1_SETUP_MESSAGE = 'Finish setting up your Maestro first: create the first account on the welcome page.';
function v1Refusal({ hasUsers, service, identKind, user, pendingTotp, token, pathname, method }) {
  if (!hasUsers) {
    if (service || identKind === 'legacy') return null;
    return { status: 401, body: { error: { message: V1_SETUP_MESSAGE, type: 'setup_required' } } };
  }
  if (service || (isAdmin(user) && !pendingTotp) || (token && tokenAllows(token, pathname, method).ok)) return null;
  return { status: 401, body: { error: 'unauthorized', hint: 'use an API token with the openai-api scope (Users page)' } };
}

module.exports = {
  v1Refusal, V1_SETUP_MESSAGE,
  mayChangeAgent, OWNER_ONLY_CHANGE,
  questionForPerson, forOwnerForPerson, redactNetTurn, classifyRoute, tokenAllows, TOKEN_ROUTES, isAdmin, isAdminSession, ownerOf, sharedWith, memberMayUse, isLinkUser, canAccessAgent, redactCaller, redactHubTurn, redactTurnForViewer, redactTeamTurn, statusForViewer, visibleAgents, peersOf, sameOwner, ownerEntries, PUBLIC_EXACT, SESSION_EXACT, AGENT_BODY, AGENT_QUERY, SESSION_PATH, AGENT_PATH, ADMIN_PAGES };
