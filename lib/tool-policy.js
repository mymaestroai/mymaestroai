'use strict';
// Per-agent tool policy: every tool call on every path (Claude SDK hook, gateway loop, Codex
// approval requests, run_job commands) is classified into an action class and decided per agent:
//
//   read          reads, searches, web GETs, hub read tools                       always allow
//   write_inside  writes under the agent's own roots (workspace, team folder, /tmp) always allow
//   delegate      consult, spawn workers, schedule, run_job, tiger team             always allow
//   write_outside writes anywhere else on this machine                             per policy
//   send          anything that leaves the box: email, Telegram, git push, POST to a non-local host,
//                 scp/ssh/rsync to a remote, mutating skill tools (Slack, GitHub, Google...)
//   admin         hub data/, .env, agents.json, another agent's workspace, create_agent
//   destroy       rm -r / rm -f, service stop/restart/kill, reboot, git reset --hard, force push...
//   money         wallet / exchange tools: the wallet firewall decides for wallet agents, deny for all others
//
// Decisions are allow | ask | deny. Defaults come from the agent's role (worker, head, lead, wallet);
// `policy.overrides` in agents.json changes a class, `policy.roots` adds writable roots. An "ask" that
// the owner approved "for 1 hour" is remembered by (agent, class) so one approval covers that kind of
// action for the hour; for send and money the destination is part of the key (same host, same recipient),
// because "email this person" is not "email anyone". (Keying every class by destination meant a shell
// command in a new folder, or one starting with a new word, asked again every time.)
//
// Honest limits: this classifies what the model asks a tool to do. A script that writes files or
// opens sockets from inside `python -c` is seen only as "python". A heredoc body is data unless the
// command runs a shell (bash <<EOF, ... <<EOF | sh, eval "$(cat <<EOF ...)"): then it is commands and every
// line of it is classified; the command substitutions ($( ) and backticks) of an UNQUOTED body always count,
// because bash runs them while it builds the body. What a non-shell program does with a body
// (python3 - <<EOF) is still seen only as that program. A program named by $( ), backticks, a wildcard, a positional
// parameter or a variable the command assigns is at least admin (a plain `NAME=literal; cmd` resolves instead). A
// program named by a variable the command never assigns ("$PY" x.py, $CMD -rf ...) is not caught. It stops accidents
// and injection-driven attempts; a deliberately adversarial agent needs OS-level isolation (next step).
// The same limit holds for the settings files (touchesSettingsFile): a write to one from inside python -c, node -e or a script
// is not seen here; the settings journal records such an edit as an outside edit, with a way to restore it.

const path = require('path');
const os = require('os');
const fs = require('fs');
const { scanCommand, quotedBodies, spaceRedirects, withSpacedRedirects, normalizeSegment, computedProgram, rawWords, dequote, commandWords, commandIndexes, braceExpandRaw, hasBraceExpansion } = require('./shell-scan');

const HUB_ROOT = path.resolve(__dirname, '..');                 // the hub source tree
const { HUB_HOME, expandRoots } = require('./hub-home');   // share/, users/, medical/, legal/: see lib/hub-home
const HOME = os.homedir();

// ── Behaviour change command-check-by-action ─────────────────────────
// ON: the word rules (kill, mail, nc, reboot, git push -f ...) match the PROGRAM a segment runs (and, where a rule says so, one of its
// arguments), not the same word inside a path, a file name, a grep pattern or an echoed text. OFF: the word rules as before (the
// rule names on refusals are always on). Owner-only switch (leadMay false). The policy gate reads it once per decision through
// lib/behaviour-changes (byActionFromChanges below: cached there for 2 seconds, any error: OFF) and passes it to decide() as
// byAction; a caller that passes nothing gets OFF unless a provider was registered (setByActionProvider). The default is OFF without
// reading anything: this module never touches the install's data/ by itself, so the policy tests need no throwaway install.
// Tests force the reading with the byAction option of decide / classifyCommand / classifyTool, or with withByAction.
const BY_ACTION_ID = 'command-check-by-action';
let BY_ACTION_CTX = null;   // true | false while a judgement runs with the switch forced or read once; null outside
let byActionProvider = null;
/** Register where the setting is read when a caller gives no byAction (null: OFF). */
function setByActionProvider(fn) { byActionProvider = typeof fn === 'function' ? fn : null; }
/** The setting as lib/behaviour-changes holds it: true only for an entry that is on in a readable file; any error: OFF. */
function byActionFromChanges() {
  try { return require('./behaviour-changes').isOn(BY_ACTION_ID) === true; } catch { return false; }
}
function byActionSetting() {
  if (!byActionProvider) return false;
  try { return byActionProvider() === true; } catch { return false; }
}
/** Whether the by-action reading is on for the judgement running now (the context's value, else the setting). */
function byActionOn() { return BY_ACTION_CTX === null ? byActionSetting() : BY_ACTION_CTX; }
/** Run fn with the switch fixed: on / off as given, or (undefined) read from the setting once for the whole judgement. */
function withByAction(on, fn) {
  const prev = BY_ACTION_CTX;
  BY_ACTION_CTX = on === undefined || on === null ? (prev === null ? byActionSetting() : prev) : !!on;
  try { return fn(); } finally { BY_ACTION_CTX = prev; }
}

// ── Per-agent allowances (off unless an admin grants them: agent.allowances) ─────────────────────────────────────────
// scratch: recursive delete inside <workspace>/scratch; envPaths: $NAME of the hub's own variables that point into the agent's
// folders is replaced by its value before the command is judged (only in the hub's fresh shell); appendFiles: `>>` and `tee -a`
// onto listed files outside the roots. policyFor builds the effective set (policy.allowances); a command is judged with it
// through the allow option of classifyCommand, which sets ALLOW_CTX for the judgement (like the by-action switch).
let ALLOW_CTX = null;   // { scratch, envPaths, appendFiles, freshShell } while a command is judged with allowances; null otherwise
/** Run fn with the allowances of a judgement: an object sets them, null clears them, undefined keeps the running ones (nested judgements). */
function withAllow(allow, fn) {
  const prev = ALLOW_CTX;
  if (allow !== undefined) {
    const a = allow && typeof allow === 'object' ? allow : null;
    const active = a && (a.scratch || (a.envPaths && Object.keys(a.envPaths).length) || (Array.isArray(a.appendFiles) && a.appendFiles.length));
    ALLOW_CTX = active ? { scratch: a.scratch || null, envPaths: a.envPaths || {}, appendFiles: Array.isArray(a.appendFiles) ? a.appendFiles : [], freshShell: a.freshShell === true } : null;
  }
  try { return fn(); } finally { ALLOW_CTX = prev; }
}
/** The allow option for classifyCommand from a policy's allowances. */
function allowOf(policy, freshShell, boxed = false) {
  const a = policy && policy.allowances;
  // append-only files are not available for an agent in a box in this version: the list is ignored then
  return a && typeof a === 'object' ? { scratch: a.scratch || null, envPaths: a.envPaths || {}, appendFiles: boxed === true ? [] : (a.appendFiles || []), freshShell: freshShell === true } : undefined;
}
const ALLOWANCE_NONE_ROLES = new Set(['member', 'wallet', 'module-turn', 'remote']);
/** The effective allowances of an agent: { scratch: path | null, envPaths: { NAME: path }, appendFiles: [path] }. Nothing for a member's
 *  (or link account's) agent, the wallet agent, a module turn or a net turn, whatever the record holds. No file-system call. */
function allowancesFor(agent, role) {
  const out = { scratch: null, envPaths: {}, appendFiles: [] };
  if (!agent || !agent.name || ALLOWANCE_NONE_ROLES.has(role)) return out;
  const g = agent.allowances;
  if (!g || typeof g !== 'object' || Array.isArray(g)) return out;
  const ws = path.join(HUB_ROOT, 'workspaces', String(agent.name));
  const scratch = path.join(ws, 'scratch');
  if (g.scratch === true) out.scratch = scratch;
  if (Array.isArray(g.appendFiles)) {
    for (const f of g.appendFiles) {
      if (out.appendFiles.length >= 20) break;
      if (typeof f !== 'string' || !f || f.length > 400 || !path.isAbsolute(f) || /[\0\n]/.test(f) || f.split('/').includes('..')) continue;
      const n = path.resolve(f);
      if (!out.appendFiles.includes(n)) out.appendFiles.push(n);
    }
  }
  // only SCRATCH (the hub sets it itself; kept variables are not in a boxed shell and their value may come from the secret store):
  // with the scratch grant, $SCRATCH is judged by the folder it points to (g.envPaths of an old record is ignored)
  if (out.scratch) out.envPaths.SCRATCH = out.scratch;
  return out;
}

/** Why a file may not be listed as an append target ('' when it may). Path rules need no file access; the executable rule stats the file. */
function appendFileRefusal(absPath) {
  const p = typeof absPath === 'string' ? path.resolve(absPath) : '';
  if (!p) return 'the path is empty';
  const wsRoot = path.join(HUB_ROOT, 'workspaces');
  if (isUnder(p, HUB_ROOT) && !isUnder(p, wsRoot)) return 'files inside the hub folder (outside workspaces) cannot be append targets';
  if (isUnder(p, HOME) && p !== HOME && path.relative(HOME, p).split(path.sep).some(c => c.startsWith('.'))) return 'hidden files and folders in the home folder cannot be append targets';
  if (/^\.|rc$|\.(sh|bash|zsh|py|js|mjs|cjs|ts|pl|rb|php|service|timer|desktop|socket|conf|cfg|ini|toml|ya?ml|json)$/i.test(path.basename(p))) return 'start-up, script and settings files (by name) cannot be append targets';
  try { if (fs.statSync(p).mode & 0o111) return 'an executable file cannot be an append target'; } catch { /* missing or unreadable: the state check below says why */ }
  return appendFileState(p);
}

/** Why an existing file cannot be an append target right now ('' when it can): it must exist as a regular file (not a link), with one
 *  name only (no hard link), owned by the hub user, in a folder reached without any link. Used at save and again when a command is judged. */
function appendFileState(absPath) {
  const p = typeof absPath === 'string' ? path.resolve(absPath) : '';
  if (!p) return 'the path is empty';
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return e && e.code === 'ENOENT' ? 'the file must exist' : 'the file could not be checked'; }
  if (st.isSymbolicLink()) return 'a link cannot be an append target';
  if (!st.isFile()) return 'only a regular file can be an append target';
  if (st.nlink !== 1) return 'a file with more than one name (a hard link) cannot be an append target';
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return 'the file must belong to the hub user';
  try { if (fs.realpathSync(path.dirname(p)) !== path.dirname(p)) return 'a file behind a linked folder cannot be an append target'; } catch { return 'the folder of the file could not be checked'; }
  return '';
}

/** The scratch folder path when it is usable now, else null: it is <workspaces>/<name>/scratch, the real path of it is that same path
 *  below the real workspaces folder, neither <name> nor scratch is a link, scratch is a directory and the hub user's own. */
function scratchPathUsable(p0) {
  try {
    if (typeof p0 !== 'string' || !p0) return null;
    const p = path.resolve(p0);
    const wsRoot = path.join(HUB_ROOT, 'workspaces');
    const parts = path.relative(wsRoot, p).split(path.sep);
    if (parts.length !== 2 || !parts[0] || parts[0] === '..' || parts[1] !== 'scratch') return null;
    const wsDir = path.join(wsRoot, parts[0]);
    const a = fs.lstatSync(wsDir);
    if (a.isSymbolicLink() || !a.isDirectory()) return null;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    if (fs.realpathSync(p) !== path.join(fs.realpathSync(wsRoot), parts[0], 'scratch')) return null;
    return p;
  } catch { return null; }
}
/** The scratch folder of an agent (by name) when it is usable now, else null. */
function scratchUsable(agentName) {
  return scratchPathUsable(path.join(HUB_ROOT, 'workspaces', String(agentName || ''), 'scratch'));
}

/** gog's own folder (its Google sign-ins): Go's user config folder + "gogcli". ~/.config/gogcli or $XDG_CONFIG_HOME/gogcli on Linux, ~/Library/Application Support/gogcli on a Mac. */
function gogConfigDirs(home = HOME, env = process.env) {
  const xdg = env.XDG_CONFIG_HOME;
  return [path.join(home, '.config', 'gogcli'), path.join(home, 'Library', 'Application Support', 'gogcli'), ...(xdg && path.isAbsolute(xdg) ? [path.join(xdg, 'gogcli')] : [])];
}

// read_outside: reads of files outside the agent's roots (members: deny; admin-side agents: allow)
// web: WebFetch / WebSearch (members: allowed unless an admin refuses it in Settings, per member or per agent)
const CLASSES = ['read', 'write_inside', 'delegate', 'read_outside', 'web', 'write_outside', 'send', 'admin', 'destroy', 'money'];
const SEVERITY = Object.fromEntries(CLASSES.map((c, i) => [c, i]));
const DECIDED = new Set(['read_outside', 'web', 'write_outside', 'send', 'admin', 'destroy', 'money']);
const DEST_KEYED = new Set(['send', 'money']);   // "approve for 1 hour" is per destination for these, per class for the rest

// The paths written with `..` in the segment or file path being judged right now (dotDotTargets: folded path -> kernelPath),
// set by withDotDot around a judgement. classifyPath, classifyReadPath, isSensitiveRead and settingsFileHit then also judge
// where the file system really takes such a path and keep the stricter answer (a loop or unreadable step: as outside).
let DOT_DOT_CTX = null;
function withDotDot(dd, fn) {
  const prev = DOT_DOT_CTX;
  DOT_DOT_CTX = dd && dd.map && dd.map.size ? dd : null;
  try { return fn(); } finally { DOT_DOT_CTX = prev; }
}
/** The kernelPath result for a folded path in the current judgement, or null. */
function dotDotOf(p) {
  if (!DOT_DOT_CTX || typeof p !== 'string' || !p) return null;
  return DOT_DOT_CTX.map.get(path.resolve(p)) || null;
}
/**
 * judge(real) for a `..` path, for every place its words reach (two words can fold to one path and reach two places),
 * with the context off while it runs (the real path has no `..` left): the answers, worst first by pick; null when p is
 * not a `..` path or every place it reaches is a missing folder. A loop or an unreadable step gives onUnknown.
 */
function judgeReal(p, judge, onUnknown, pick = worstClass) {
  const k = dotDotOf(p);
  if (!k) return null;
  const all = (k.all || [k]).filter(x => x.status !== 'missing');
  if (!all.length) return null;
  const saved = DOT_DOT_CTX;
  DOT_DOT_CTX = null;
  try { return pick(all.map(x => (x.status === 'ok' ? judge(x.path) : onUnknown))); } finally { DOT_DOT_CTX = saved; }
}
const worse = (a, b) => (b == null || SEVERITY[a] >= SEVERITY[b] ? a : b);
const worstClass = (list) => list.reduce((a, b) => worse(a, b));
const firstHit = (list) => list.find(Boolean) || null;   // settingsFileHit / isSensitiveRead: any place that hits

const ROLE_DEFAULTS = {
  // workers, specialists, experimental, temporary workers: nothing leaves the box, nothing outside their roots
  worker: { read_outside: 'allow', web: 'allow', write_outside: 'deny', send: 'deny', admin: 'deny', destroy: 'deny', money: 'deny' },
  // team heads (category primary, not lead): ask before sending or writing outside; never destroy
  head:   { read_outside: 'allow', web: 'allow', write_outside: 'ask', send: 'ask', admin: 'ask', destroy: 'deny', money: 'deny' },
  // lead agent(s): ask for everything decided, including destructive actions
  lead:   { read_outside: 'allow', web: 'allow', write_outside: 'ask', send: 'ask', admin: 'ask', destroy: 'ask', money: 'deny' },
  // wallet agents: the wallet firewall governs money; everything else is a worker
  wallet: { read_outside: 'allow', web: 'allow', write_outside: 'deny', send: 'deny', admin: 'deny', destroy: 'deny', money: 'firewall' },
  // agents owned by a member: nothing leaves the box, writes only in their own folders; grants (phase 3) widen this
  member: { read_outside: 'deny', web: 'allow', write_outside: 'deny', send: 'deny', admin: 'deny', destroy: 'deny', money: 'deny' },
  // a module's agent turn (hub/agent_turn): nothing at all is decided in its favour; only its module's own tools pass (see the classifier below)
  'module-turn': { read_outside: 'deny', web: 'deny', write_outside: 'deny', send: 'deny', admin: 'deny', destroy: 'deny', money: 'deny' },
  // a turn started over a link (lib/net/rules): every decided class denied, whatever the agent's own role; "ask" is "no" (lib/policy-gate)
  remote: { read_outside: 'deny', web: 'deny', write_outside: 'deny', send: 'deny', admin: 'deny', destroy: 'deny', money: 'deny' },
};

// Sensitive team folders under the hub home. Which agents use them is data, not code: an agent is on a team when
// its own folder grants (policy.roots) include the team folder (set on the agent settings page or by Create team).
const TEAM_FOLDERS = ['medical', 'legal'];
/** 'medical' | 'legal' | null, from the agent's own folder grants. */
function teamFolderOf(agent) {
  const roots = expandRoots(agent && agent.policy && agent.policy.roots, HOME).map(r => path.resolve(r));
  for (const t of TEAM_FOLDERS) if (roots.includes(path.join(HUB_HOME, t))) return t;
  return null;
}

const LOCAL_HOST_RE = /^(127\.|10\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|localhost$|::1$|0\.0\.0\.0$|hubhost\b|[a-z0-9-]+\.tail[a-z0-9]+\.ts\.net$)/i;

function roleOf(agent, { isWalletAgent = () => false, isMemberOwned = () => false } = {}) {
  if (!agent) return 'worker';
  if (agent.netTurn === true) return 'remote';   // a turn started over a link: before every other rule, the lead's included
  if (agent.moduleTurn === true) return 'module-turn';   // before every other rule, member included
  if (isWalletAgent(agent.name)) return 'wallet';
  if (agent.owner && isMemberOwned(agent)) return 'member';
  if (agent.lead === true) return 'lead';
  if (agent.category === 'primary') return 'head';
  return 'worker';
}

function defaultRoots(agent, linkOwner = null) {   // linkOwner: the owner's account when policyFor found it is a link account
  const name = agent && agent.name ? String(agent.name) : '';
  const roots = [os.tmpdir(), '/tmp', path.join(HUB_HOME, 'share')];
  if (name) roots.push(path.join(HUB_ROOT, 'workspaces', name));
  if (agent && agent.owner) {
    // An agent a link account owns (ruling R12, review r1): its workspace and its link's folder only; no share/, no shared temp folders.
    // The owner comes from policyFor's member branch (its providers), so no extra read of the accounts here.
    const u = linkOwner;
    if (isLinkUser(u)) {
      let lf = null; try { lf = require('./net/shares').linkFilesDir(u.linkId); } catch { /* none */ }
      return name ? [path.join(HUB_ROOT, 'workspaces', name), ...(lf ? [lf] : [])] : (lf ? [lf] : []);
    }
    roots.push(path.join(HUB_HOME, 'users', String(agent.owner)));   // the owner's own tree (files, team folders)
  }
  if (agent && agent.lead === true) {
    // Maintaining the hub is the lead's job: the source tree and ~/agent-hub are writable without asking.
    // data/, .env and other agents' workspaces stay "admin" (see classifyPath) even inside these roots.
    roots.push(HUB_ROOT, HUB_HOME);
  }
  return [...new Set(roots.map(r => path.resolve(r)))];
}

/** Effective policy for an agent record ({name, category, lead, policy}). */
// ── Member grants ────────────────────────────────────────────────────
// What an admin may open up for member-owned agents, in three layers, each overriding the one before:
//   1. hub default for every member agent   settings.memberPolicy            { web: 'ask', ... }
//   2. per member (all of that member's)    user.grants.policy                { web: 'allow', ... }
//   3. per agent                            agent.policy.overrides            { send: 'ask', ... }
// Only these classes can be granted; changing the hub, destroying things and moving money stay denied for members.
const MEMBER_GRANTABLE = ['web', 'read_outside', 'write_outside', 'send'];
const MEMBER_NEVER = ['admin', 'destroy', 'money'];
const DECISIONS = ['allow', 'ask', 'deny'];

/** Keep only grantable classes with valid decisions; consult = list of agent names (strings, trimmed, unique). */
function sanitizeGrants(g) {
  const out = {};
  if (!g || typeof g !== 'object') return out;
  if (g.policy && typeof g.policy === 'object') {
    const pol = {};
    for (const [k, v] of Object.entries(g.policy)) if (MEMBER_GRANTABLE.includes(k) && DECISIONS.includes(v)) pol[k] = v;
    out.policy = pol;
  }
  if (Array.isArray(g.consult)) out.consult = [...new Set(g.consult.map(x => String(x).trim().toLowerCase()).filter(x => /^[a-z][a-z0-9_-]{0,63}$/.test(x)))];
  return out;
}

// Providers for the hub default and per-member grants; lazily read from settings and auth, injectable for tests.
let memberProviders = null;
function defaultMemberProviders() {
  return {
    memberDefaults: () => { try { return require('./settings').getSetting('memberPolicy') || {}; } catch { return {}; } },
    ownerGrants: (ownerId) => { try { const u = require('./auth').getAuth().getUser(String(ownerId)); return (u && u.grants) || {}; } catch { return {}; } },
    // false when users.json has never been read well (missing, unparsable, unreadable, and no good copy in memory): fail closed
    accountsKnown: () => { try { return require('./auth').getAuth().accountsKnown() !== false; } catch { return false; } },
    // is this owner in the accounts read? (an owner the accounts don't list is refused like unknown accounts)
    ownerKnown: (ownerId) => { try { return !!require('./auth').getAuth().getUser(String(ownerId)); } catch { return false; } },
    // the owner's account record (a link account has kind 'link'); throws when it cannot be read
    ownerUser: (ownerId) => require('./auth').getAuth().getUser(String(ownerId)),
  };
}
function isLinkUser(u) { return !!u && u.kind === 'link'; }
/** { kind: 'link', user } | { kind: 'person' } | { kind: 'unknown' }: is this member-owned agent's owner a link account (a remote install or device)? Any error: 'unknown'. */
function ownerKindOf(agent, prov) {
  try {
    if (typeof prov.ownerUser !== 'function') return { kind: 'person' };
    const u = prov.ownerUser(agent.owner);
    return isLinkUser(u) ? { kind: 'link', user: u } : { kind: 'person' };
  } catch { return { kind: 'unknown' }; }
}
/** The decided classes for an agent a link account owns: no web, send, outside reads or writes unless the link's share grants web or send. Any error: all denied. */
function applyLinkLayer(base, source, linkId, opts) {
  for (const k of MEMBER_GRANTABLE) { base[k] = 'deny'; source[k] = 'link'; }
  try {
    const shares = opts.sharesOf ? { sharesOf: opts.sharesOf } : require('./net/shares');
    const s = shares.sharesOf(linkId);
    const g = (s && s.ownAgentGrants) || {};
    if (g.web === true) { base.web = 'allow'; source.web = 'link-grant'; }
    if (g.send === true) { base.send = 'allow'; source.send = 'link-grant'; }
  } catch { for (const k of MEMBER_GRANTABLE) { base[k] = 'deny'; source[k] = 'link'; } }
}
function setMemberProviders(p) { memberProviders = p; }
// One plain log line per spell of unknown accounts (reset once they are known again).
let unknownAccountsLogged = false;
function noteAccounts(known, log = console.log) {
  if (known) { unknownAccountsLogged = false; return; }
  if (unknownAccountsLogged) return;
  unknownAccountsLogged = true;
  try { log('[policy] The accounts file (users.json) could not be read, so members\' agents are refused web, outside reads and writes, and sending until it can be read again.'); } catch { /* logging never decides */ }
}

function policyFor(agent, opts = {}) {
  let linkOwner = null;   // set by the member branch when a link account owns the agent (its roots: lib/net, ruling R12)
  const role = roleOf(agent, opts);
  const base = { ...ROLE_DEFAULTS[role] };
  const source = {};
  for (const k of Object.keys(base)) source[k] = 'role';
  const ov = (agent && agent.policy && agent.policy.overrides) || {};
  if (role === 'member') {
    const prov = opts.memberDefaults || opts.ownerGrants || opts.ownerUser ? { memberDefaults: opts.memberDefaults || (() => ({})), ownerGrants: opts.ownerGrants || (() => ({})), accountsKnown: opts.accountsKnown, ownerKnown: opts.ownerKnown, ownerUser: opts.ownerUser } : (memberProviders || defaultMemberProviders());
    // Who owns the agent and what that member allows come from users.json. When it has never been read well, or it does not list
    // the agent's owner, a member's (or an unknown owner's) agent is refused every class a grant could open: fail closed, never open.
    // The lead keeps today's answer (refusing its tools would stop your Maestro); any other agent can only lose rights here, never gain them.
    let known = true;
    if (typeof prov.accountsKnown === 'function') { try { known = prov.accountsKnown() !== false; } catch { known = false; } }
    if (typeof prov.accountsKnown === 'function') noteAccounts(known, opts.log);
    let ownerFound = true;
    if (known && typeof prov.ownerKnown === 'function') { try { ownerFound = prov.ownerKnown(agent.owner) === true; } catch { ownerFound = false; } }
    const who = known && ownerFound ? ownerKindOf(agent, prov) : { kind: 'person' };
    if (who.kind === 'link') {
      linkOwner = who.user;
      applyLinkLayer(base, source, who.user.linkId, opts);   // hub memberPolicy, the owner's grants and the agent's overrides are not applied
    } else if (who.kind === 'unknown') {
      for (const k of MEMBER_GRANTABLE) { base[k] = 'deny'; source[k] = 'owner-unknown'; }
    } else if ((!known || !ownerFound) && !(agent && agent.lead === true)) {
      for (const k of MEMBER_GRANTABLE) { base[k] = 'deny'; source[k] = known ? 'owner-unknown' : 'accounts-unreadable'; }
    } else {
      const layers = [['hub', prov.memberDefaults() || {}], ['member', ((prov.ownerGrants(agent.owner) || {}).policy) || {}], ['agent', ov]];
      for (const [src, layer] of layers) for (const [k, v] of Object.entries(layer || {})) if (MEMBER_GRANTABLE.includes(k) && DECISIONS.includes(v)) { base[k] = v; source[k] = src; }
    }
    // The owner's own choices for their agent (lib/own-agents, agent.ownPolicy): they can only make it stricter than what the layers above gave.
    const own = agent && agent.ownPolicy && typeof agent.ownPolicy === 'object' ? agent.ownPolicy : {};
    const rank = { allow: 0, ask: 1, deny: 2 };
    for (const k of MEMBER_GRANTABLE) if (own[k] in rank && rank[own[k]] > (base[k] in rank ? rank[base[k]] : 2)) { base[k] = own[k]; source[k] = 'own'; }
    for (const k of MEMBER_NEVER) { base[k] = 'deny'; source[k] = 'role'; }
  } else if (role !== 'module-turn' && role !== 'remote') {   // a module turn's and a net turn's denials are not overridable
    for (const [k, v] of Object.entries(ov)) if (DECIDED.has(k) && DECISIONS.includes(v)) { base[k] = v; source[k] = 'agent'; }
  }
  // Granted folders with ~, ~<this user> and $HOME filled in; ~<another user> is never granted (lib/hub-home expandRoot)
  const grantedRaw = agent && agent.policy && Array.isArray(agent.policy.roots) ? agent.policy.roots : [];
  const extraRoots = expandRoots(grantedRaw, HOME).map(r => path.resolve(r));
  // May connect to machines on the home network (agent.localNetwork, an admin's switch on the agent card): never for a member's agent or the wallet agent
  const localNetwork = !!(agent && agent.localNetwork === true) && role !== 'member' && role !== 'wallet';
  // The folders this agent keeps its own keys in: its workspace and the folders explicitly granted to it (a temporary worker's
  // grants come from its parent, lib/worker-grants). Not the broad defaults (/tmp, share/ as a whole); none for a member's or the wallet agent.
  const keyRoots = role === 'member' || role === 'wallet' || !(agent && agent.name) ? []
    : [...new Set([path.join(HUB_ROOT, 'workspaces', String(agent.name)),
      ...expandRoots(grantedRaw, HOME).filter((r) => path.isAbsolute(r))].map((r) => path.resolve(r)))];   // a relative root would mean the hub's own folder: not counted
  return { role, rules: base, source, roots: [...new Set([...defaultRoots(agent, linkOwner), ...extraRoots])], localNetwork, keyRoots, allowances: allowancesFor(agent, role) };
}

/** Agents outside its own owner that a member's agent may consult: the member's grant (lower-case names). */
function consultGrantsFor(agent, opts = {}) {
  if (!agent || !agent.owner) return [];
  const prov = opts.ownerGrants ? { ownerGrants: opts.ownerGrants } : (memberProviders || defaultMemberProviders());
  // A link account's agents get no consult grants, whatever users.json says (their grants are the share's); any lookup error: none.
  try { if (typeof prov.ownerUser === 'function' && isLinkUser(prov.ownerUser(agent.owner))) return []; } catch { return []; }
  const g = sanitizeGrants(prov.ownerGrants(agent.owner) || {});
  return g.consult || [];
}

// ── Path classification ─────────────────────────────────────────────

function expandPath(p, cwd) {
  let s = String(p || '').trim().replace(/^['"]|['"]$/g, '');
  if (!s) return null;
  if (s.startsWith('~/') || s === '~') s = path.join(HOME, s.slice(1));
  if (!path.isAbsolute(s)) s = path.resolve(cwd || HUB_ROOT, s);
  return path.resolve(s);
}

function isUnder(p, root) {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// An agent in a box has its own home there (/home/agent): the client's and Codex's sign-in folders in it are protected
// like the host's ~/.claude and ~/.codex. (No sign-in is copied into a box any more; this keeps a future one unreadable.)
const BOX_HOME = '/home/agent';
const BOX_PROTECTED = [path.join(BOX_HOME, '.claude'), path.join(BOX_HOME, '.codex')];
/** A path that starts with the text of a protected folder or file without being inside it (a sibling: ~/.claude.json, data/auth.db-wal,
 *  ~/.claude-notes). OFF: any such sibling counts (as before). ON: a sibling of a FOLDER counts only when the name goes on with a dot
 *  (~/.claude.json, ~/.ssh.bak), so ~/.claude-notes and <data>/transcripts-old are not the protected folder; a sibling of a FILE
 *  (data/auth.db-wal, data/settings.json.bak) counts as before. Kept behind the switch because the dot and file siblings are real
 *  protections (the client's sign-in file, database side files). */
function siblingOf(abs, r, dirRoot) {
  if (!abs.startsWith(r)) return false;
  if (!byActionOn() || !dirRoot) return true;
  const c = abs[r.length];
  return c === undefined || c === '.' || c === '/' || c === path.sep;
}
const inBoxProtected = (abs) => BOX_PROTECTED.some(r => isUnder(abs, r) || siblingOf(abs, r, true));
/** A boxed agent's shell and file tools see the box's home: ~, $HOME and ${HOME} at the start of a word mean /home/agent. */
function boxify(text) {
  return String(text || '').replace(/(^|[\s='"(:])(?:~|\$HOME|\$\{HOME\})(?=\/|\s|$|['")])/g, `$1${BOX_HOME}`);
}

/** The hub-owned secrets and state that a write is "admin" for, wherever an agent's roots say. */
function adminWriteRoots() {
  return [path.join(HUB_ROOT, 'data'), path.join(HUB_ROOT, '.env'), path.join(HUB_ROOT, '.env.local'),
    path.join(HOME, '.ssh'), path.join(HOME, '.gnupg'), ...gogConfigDirs(), path.join(HOME, '.claude'), path.join(HOME, '.codex'), RECORDINGS_DIR];
}

/**
 * The sign-in pass folder of the command lockbox: <hub home>/lockbox/<any agent>/clients and everything below it. A pattern on the
 * path (not a SENSITIVE_READ or adminWriteRoots entry: those also build the lockbox's holes, which must stay as they are). Secret
 * for every agent, its own included; a write there is admin.
 */
function lockboxClientsPlace(abs) {
  const rel = path.relative(path.join(HUB_HOME, 'lockbox'), abs).split(path.sep);
  return rel.length >= 2 && rel[0] !== '' && rel[0] !== '..' && rel[1] === 'clients';
}
/** Would a search of the folder `dir` walk into a lockbox clients folder: dir is the folder, below it, or a parent of one
 *  (the hub home, the lockbox folder, an agent's lockbox folder). tmp and npm below an agent's lockbox folder are not. */
function holdsLockboxClients(dir) {
  const lb = path.join(HUB_HOME, 'lockbox');
  const rel = path.relative(lb, dir);
  if (rel === '') return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return isUnder(lb, dir);
  const parts = rel.split(path.sep);
  return parts.length === 1 || parts[1] === 'clients';
}

/** Class of a write to `p` for an agent with `roots`: write_inside | write_outside | admin. */
function classifyPath(p, opts = {}) {
  const typed = classifyPathAsFolded(p, opts);
  return worse(typed, judgeReal(p, (real) => classifyPathAsFolded(real, opts), 'write_outside'));
}
function classifyPathAsFolded(p, { roots = [], agentName = '', boxed = false } = {}) {
  if (!p) return 'write_inside';
  const abs = path.resolve(p);
  if (boxed && inBoxProtected(abs)) return 'admin';
  // Hub-owned secrets and state, and other agents' workspaces, are "admin" wherever the roots say.
  if (adminWriteRoots().some(r => isUnder(abs, r)) || lockboxClientsPlace(abs)) return 'admin';
  const ws = path.join(HUB_ROOT, 'workspaces');
  if (isUnder(abs, ws)) {
    const rel = path.relative(ws, abs).split(path.sep)[0];
    if (rel && rel !== agentName) return 'admin';
  }
  if (abs === '/' || /^\/(etc|usr|bin|sbin|lib|lib64|boot|dev|proc|sys|var|root)(\/|$)/.test(abs)) return 'admin';
  return roots.some(r => isUnder(abs, r)) ? 'write_inside' : 'write_outside';
}

/** Call recordings (lib/recordings): the people on those calls and the allowed users only, never an agent. */
const RECORDINGS_DIR = path.join(HUB_HOME, 'call-recordings');
const RECORDINGS_NAME = 'call-recordings';
/**
 * True when a tool call names the call-recordings folder: a path (file tools) or any path or the folder's name in a shell
 * command. decide() refuses such a call for every role, whatever its rules say (an "ask" card is never offered).
 */
function touchesRecordings({ tool, input, cwd, agentName } = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const base = cwd || path.join(HUB_ROOT, 'workspaces', agentName || '');
  const hit = (v) => { if (typeof v !== 'string' || !v.trim()) return false; const abs = expandPath(v, base); return !!abs && isUnder(abs, RECORDINGS_DIR); };
  for (const k of ['file_path', 'notebook_path', 'path', 'pattern', 'glob', 'dir', 'directory']) if (hit(inp[k])) return true;
  const text = [inp.command, inp.cmd, inp.script].filter(v => typeof v === 'string').join('\n');
  if (text && (text.includes(RECORDINGS_NAME) || allPathsIn(text, base).concat(inputPaths(text, base)).some(p => isUnder(p, RECORDINGS_DIR)))) return true;
  return false;
}

// ── Protected settings files (always on) ─────────────────────────────
// The files the hub keeps its settings, accounts and wallet state in. An agent never edits them directly: not the lead, not
// with approvals on, not with a policy override. Settings change through the change_setting tool, which checks the change,
// asks the person when it needs their yes and keeps it in the settings journal. Reads are not touched here (SENSITIVE_READ).
// Names are relative to the install's data folder; the wallet files (wallet-state, wallet-allowlist, wallet-executor,
// wallet-hyperliquid, wallet-keystore, wallet-audit) are matched by their "wallet-" prefix. The lockbox's own switches live in
// settings.json (lockboxDefault) and agents.json (a per-agent mode), so they are covered by those two.
const SETTINGS_FILE_NAMES = ['settings.json', 'agents.json', 'users.json', 'connectors.json', 'modules.json', 'local-models.json',
  'research-prefs.json', 'voice-person-prefs.json', 'push/prefs.json', 'behaviour-reviews.json', 'settings-journal.jsonl', 'auth.db',
  'put-aside.json'];   // the record of changes put aside before an update (lib/git-sync putAside)
// The local models folder (data/local-models/: the llama-swap config.yaml the proxy RUNS commands from, its binary in bin/, the llama.cpp
// build, its log and pid) is protected whole, the same way: a write there changes what the proxy runs with no card and no journal.
// Its files are named "local-models/<path inside>" (the folder itself "local-models/"). Local models change through the local_model tool.
const LOCAL_MODELS_DIR = 'local-models';
const isLocalModelsHit = (file) => String(file || '').startsWith(LOCAL_MODELS_DIR + '/');
const SETTINGS_FILE_REFUSAL = (file) => isLocalModelsHit(file)
  ? `Agents do not edit My Maestro's settings files directly (${file}). To add, change or remove a local model, use the local_model tool: it shows the owner a card with the whole entry, keeps the change in the settings journal and rewrites the proxy's config itself. Do not work around it.`
  : `Agents do not edit My Maestro's settings files directly (${file}). To change a setting, use the change_setting tool: it checks the change, asks the person when it needs their yes, and keeps it in the settings journal so it can be restored. For a setting that tool cannot change, tell the person which screen to open. Do not work around it.`;

/** The data folders whose settings files are protected: the install's data/ and the account folder when it was moved. */
// real=false: the folders as written (no file-system call, so judging a path inside data/ never touches data/);
// real=true adds where they really are, for a data folder that is itself a link (asked only when a link was followed).
function settingsDataDirs(real = false) {
  // The account folder comes from the one shared resolver (a relative HUB_AUTH_DIR is taken against the install folder, as lib/auth.js resolveAuthDir does).
  const dirs = [path.join(HUB_ROOT, 'data'), require('./auth').resolveAuthDir()];
  const out = new Set();
  for (const d of dirs) { out.add(d); if (real) { try { out.add(fs.realpathSync(d)); } catch { /* not there yet */ } } }
  return [...out];
}
const insideDir = (abs, d) => abs === d || abs.startsWith(d + path.sep);

/** The protected file a path is (or a temp, backup or sibling the stores write next to it: agents.json.bak, settings.json.tmp-123, auth.db-wal, .users.<hex>.tmp), else null. */
function settingsFileName(abs, real = false) {
  if (typeof abs !== 'string' || !abs) return null;
  const base = path.basename(abs), dir = path.dirname(abs);
  for (const d of settingsDataDirs(real)) {
    const lmDir = path.join(d, LOCAL_MODELS_DIR);
    if (insideDir(abs, lmDir)) return abs === lmDir ? `${LOCAL_MODELS_DIR}/` : `${LOCAL_MODELS_DIR}/${path.relative(lmDir, abs).split(path.sep).join('/')}`;
    const inData = dir === d, inPush = dir === path.join(d, 'push');
    if (!inData && !inPush) continue;
    if (inData && /^wallet-/.test(base)) return base;
    for (const f of SETTINGS_FILE_NAMES) {
      const parts = f.split('/'), name = parts[parts.length - 1];
      if (parts.length === 2 ? !inPush : !inData) continue;
      if (base === name || base.startsWith(name + '.') || base.startsWith(name + '-') || base.startsWith(name + '~')) return f;
      const stem = name.replace(/\.[^.]+$/, '');
      if (base.startsWith('.' + stem + '.') && /\.(tmp|bak)$/.test(base)) return f;
    }
  }
  return null;
}
/** settingsFileName for a path as written, and for where it really lands when a link on the way points into data/. */
function settingsFileHit(p) {
  return settingsFileHitAsFolded(p) || judgeReal(p, settingsFileHitAsFolded, null, firstHit);
}
function settingsFileHitAsFolded(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const abs = path.resolve(p);
  const direct = settingsFileName(abs);
  if (direct) return direct;
  // A path written inside a data folder is judged as written (no links are followed there, so data/ itself is never touched);
  // a path elsewhere may reach a protected file through a link: follow it, and compare with where the data folders really are.
  if (settingsDataDirs().some((d) => insideDir(abs, d))) return null;
  try { const real = fs.realpathSync(abs); if (real !== abs) { const r = settingsFileName(real, true); if (r) return r; } } catch { /* not there yet */ }
  try { const rd = fs.realpathSync(path.dirname(abs)); if (rd !== path.dirname(abs)) { const r = settingsFileName(path.join(rd, path.basename(abs)), true); if (r) return r; } } catch { /* no such folder */ }
  return null;
}
/** Paths a segment writes that pathsIn does not list: every operand of mv (the source is removed), every operand of ln (a link to a
 *  protected file would let a later write reach it under another name, inside data/ where links are not followed), dd of=. */
function extraWriteTargets(seg, cwd) {
  let ws, cmdIdx = null; try { const raw = rawWords(seg); ws = raw.map(dequote); try { cmdIdx = new Set(commandIndexes(raw)); } catch { cmdIdx = null; } } catch { ws = words(seg); }
  const out = [];
  for (let i = 0; i < ws.length; i++) {
    if (/^of=/.test(ws[i])) out.push(...targetPaths(ws[i].slice(3), cwd));
    // mv / ln count only where they are the command (grep mv data/agents.json is a read); when the command words can't be told, any word counts as before
    if (['mv', 'ln'].includes(path.basename(ws[i])) && atCommandPosition(ws, cmdIdx, i)) for (const a of ws.slice(i + 1)) if (!/^-/.test(a) && !/^\d*[<>&]/.test(a)) out.push(...targetPaths(a, cwd));
  }
  return out.filter(Boolean);
}
// A stand-in working folder, a few levels deep so a leading ../ stays under its root: a path that comes back under the root was written relative.
const BLIND_ROOT = path.sep + '__relative_operand__';
const BLIND_CWD = path.join(BLIND_ROOT, 'a', 'a', 'a', 'a', 'a', 'a', 'a', 'a');
/** The protected file a relative operand (relative to the unknown folder: '../data/users.json', 'settings.json') names after a cd that
 *  could not be followed, else null. Refused only when it is written as a data-folder form (data/<name>, ../data/<name>, data/push/prefs.json),
 *  or it is a bare protected name (or push/prefs.json) and the cd's target text mentions data or the install folder (cdMentionsData). */
function blindRelativeHit(rel, cdMentionsData) {
  const parts = String(rel).split(/[\\/]+/).filter(Boolean);
  const base = parts[parts.length - 1];
  if (!base || base === '.' || base === '..') return null;
  const n = parts.length;
  // the local models folder: data/local-models[/...] anywhere in the operand, or local-models[/...] after a cd that mentions data
  const di = parts.findIndex((x, i) => x === 'data' && parts[i + 1] === LOCAL_MODELS_DIR);
  const lmRest = di >= 0 ? parts.slice(di + 2) : cdMentionsData && parts[0] === LOCAL_MODELS_DIR ? parts.slice(1) : null;
  if (lmRest && !lmRest.includes('..')) return `${LOCAL_MODELS_DIR}/${lmRest.join('/')}`;
  for (const d of settingsDataDirs()) {
    if (n >= 2 && parts[n - 2] === 'data') { const f = settingsFileName(path.join(d, base)); if (f) return f; }
    if (n >= 3 && parts[n - 3] === 'data' && parts[n - 2] === 'push') { const f = settingsFileName(path.join(d, 'push', base)); if (f) return f; }
    if (cdMentionsData && (n === 1 || (n === 2 && parts[0] === 'push'))) { const f = settingsFileName(path.join(d, ...parts)); if (f) return f; }
  }
  return null;
}
/** Whether the target text of a cd / pushd / popd that could not be followed mentions data or the install's folder name (cd ~/x/data, cd "$(dirname $0)/data", cd $HUB/data). */
function cdTargetMentionsData(segs, text, scanOk) {
  // The install's folder name counts when it is at least 4 characters and is a whole path part of the target (cd ~/github/x is not
  // an install named hub); so does the moved account folder's basename (HUB_AUTH_DIR) and the variable's own name.
  const names = [path.basename(HUB_ROOT)];
  try { const moved = path.basename(require('./auth').resolveAuthDir()); if (moved) names.push(moved); } catch { /* resolver unavailable: the default names still apply */ }
  const goodNames = names.filter(n => n.length >= 4);
  const mentions = (t) => /data/i.test(t) || /HUB_AUTH_DIR/.test(t) || (goodNames.length > 0 && t.split(/[\s\\/'"`$(){};&|<>=:]+/).some(part => goodNames.includes(part)));
  if (!scanOk) {
    // No word scan: a cd word outside quotes, then the whole command's text is the target text
    return mentions(text);
  }
  for (const seg of segs) {
    let ws, idxs;
    try { ws = rawWords(seg); idxs = commandIndexes(ws); } catch { if (mentions(seg)) return true; continue; }
    for (const k of idxs) {
      if (['cd', 'pushd', 'popd'].includes(path.basename(dequote(ws[k])))) { if (mentions(ws.slice(k + 1).join(' '))) return true; }
    }
  }
  return false;
}
const NESTED_CODE_RUNNERS = new Set(['eval', 'source', '.']);
const NESTED_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
/** The code strings a segment hands to eval, source, or bash / sh / zsh / dash -c: each word after the command, dequoted, and all of them joined. */
// prev: the text of the segment before this one (a shell with no script operand reads it as input when piped: echo '...' | bash);
// full: the whole command (a heredoc body: bash <<EOF ... EOF). Both are visible text only; sh < file has no visible input.
function nestedCodes(seg, prev = null, full = null) {
  const out = [];
  let ws; try { ws = rawWords(seg); } catch { return out; }
  let idxs; try { idxs = commandIndexes(ws); } catch { return out; }
  const quoted = (t) => { for (const m of t.matchAll(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g)) out.push(m[1] !== undefined ? m[1] : m[2]); };
  for (const k of idxs) {
    const b = path.basename(dequote(ws[k]));
    const rest = ws.slice(k + 1);
    const isShell = NESTED_SHELLS.has(b) && rest.some(w => /^-[A-Za-z]*c[A-Za-z]*$/.test(dequote(w)));
    if (NESTED_SHELLS.has(b) && !isShell) {
      // stdin-fed: no script operand (a word that is not an option, a redirection or a redirection's target)
      // -s (alone or inside a cluster: -xs) reads the code from stdin whatever operands follow (bash -s -- a b: they are its arguments)
      let operand = false, hereOrFile = false, readsStdin = false;
      const delims = [];   // the delimiters of the heredocs attached to THIS shell segment (null: written in a form not read)
      for (let i = 0; i < rest.length; i++) {
        const w = dequote(rest[i]);
        if (/^\d*(<<<?|<)$/.test(w)) {
          hereOrFile = true;
          if (/^\d*<<$/.test(w) && i + 1 < rest.length) delims.push(dequote(rest[i + 1]).replace(/^-/, ''));
          i++; continue;
        }
        if (/^\d*[<>&]/.test(w) || /^&>/.test(w)) {
          if (/^\d*<</.test(w)) { hereOrFile = true; if (!/^\d*<<</.test(w)) delims.push(w.replace(/^\d*<<-?/, '') || null); }
          if (/^\d*(>>?|>&|&>>?)$/.test(w)) i++;
          continue;
        }
        if (/^-[A-Za-z]*s[A-Za-z]*$/.test(w)) { readsStdin = true; continue; }
        if (/^-/.test(w)) continue;
        operand = true;
      }
      if (operand && !readsStdin) continue;
      // The previous segment is this shell's input only across a real pipe (prev is null when a ; && || newline or & lies between).
      if (prev) { out.push(prev); quoted(prev); }
      // Heredoc text counts only for a heredoc attached to this shell (cat <<EOF > f ... EOF; bash reads none of it).
      if (full && delims.length) {
        for (const m of full.matchAll(/<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?:\n|$)|$)/g)) {
          if (delims.some(d => d === null || d.replace(/^['"]|['"]$/g, '') === m[2])) out.push(m[3]);
        }
      }
      if (hereOrFile) quoted(rest.join(' '));
      continue;
    }
    if (!isShell && !NESTED_CODE_RUNNERS.has(b)) continue;
    out.push(rest.map(dequote).join(' '));
    for (const w of rest) { const d = dequote(w); if (d !== w) out.push(d); }
    // quoted code inside a larger word (source <(echo "cd x; ..."), source /dev/stdin <<< 'cd x')
    quoted(rest.join(' '));
  }
  return [...new Set(out)];
}
/** A protected name (a settings file's name, wallet-, push/prefs.json) written anywhere in text: the depth limit's last check. */
function mentionsProtectedName(text) {
  const t = String(text);
  if (/wallet-/.test(t)) return 'wallet-';
  if (/local-models(?![\w.-])/.test(t)) return `${LOCAL_MODELS_DIR}/`;
  for (const f of SETTINGS_FILE_NAMES) if (t.includes(f)) return f;
  for (const f of SETTINGS_FILE_NAMES) { const n = f.split('/').pop(); if (t.includes(n)) return f; }
  return null;
}
/** Whether any scanned segment's command word is cd, pushd or popd (a word in quotes or an echoed argument is not). */
function segmentsHaveCd(segs) {
  for (const seg of segs) {
    let ws, idxs;
    try { ws = rawWords(seg); idxs = commandIndexes(ws); } catch { if (/(^|[\s;&|(`{])(cd|pushd|popd)(\s|$)/.test(seg)) return true; continue; }
    if (idxs.some(k => ['cd', 'pushd', 'popd'].includes(path.basename(dequote(ws[k]))))) return true;
  }
  return false;
}
// Nested code visits allowed per command (all levels together); past it the command is refused only if the text left mentions a protected name.
const NESTED_VISIT_BUDGET = 64;
/** Whether text could build or name a protected file: a $, a backtick, "data", ".json" or a protected name. */
function nestedCodeIsRisky(text) { return /\$|`|data|\.json/.test(String(text)) || !!mentionsProtectedName(text); }
/** For each segment: whether the one before it is joined to it by a real pipe |. A separator that is clearly not a pipe
 *  (; && || & newline) gives false; anything not told for sure (segment not found in order, text between it) gives true (fail-closed). */
function pipeBefore(text, segs) {
  const out = [false];
  let cursor = 0, prevEnd = -1;
  for (let k = 0; k < segs.length; k++) {
    const at = text.indexOf(segs[k], cursor);
    if (k > 0) {
      if (at < 0 || prevEnd < 0) out.push(true);
      else { const gap = text.slice(prevEnd, at); out.push(!(gap.length > 0 && /^[\s;&]*$/.test(gap.replace(/\|\|/g, ';')))); }
    }
    if (at >= 0) { cursor = at + segs[k].length; prevEnd = cursor; } else prevEnd = -1;
  }
  return out;
}
/** The protected file a shell command writes (any segment, after the cd and variable tracking classifyCommand uses), else null. */
function commandSettingsFile(command, cwd, depth = 0, inherit = null) {
  const text = String(command || '');
  if (!text.trim()) return null;
  if (!inherit && !SPACED && GLUE_HINT_RE.test(text)) {   // echo x>data/f: also read with the blank before the redirection
    const f = spacedReading(text, (t) => commandSettingsFile(t, cwd));
    if (f) return f;
  }
  const budget = (inherit && inherit.budget) || { left: NESTED_VISIT_BUDGET };
  // Nested code that holds no $, backtick, "data", ".json" or protected name cannot build or name a protected file: it is not charged.
  // Budget used up on entry: the code is refused when it names a protected file or could build one (a computed path), not only by a literal name.
  // This covers a runner built by a variable too: its substituted code enters here as nested code of its own.
  if (!inherit || nestedCodeIsRisky(text)) {
    if (budget.left <= 0) return mentionsProtectedName(text) || (nestedCodeIsRisky(text) && 'a settings file');
    budget.left--;
  }
  let scan = null, track = null, segs;
  try { scan = scanCommand(text); if (scan.ok) { try { track = trackFolders(scan, cwd); } catch { track = null; } } } catch { scan = null; }
  segs = scan && scan.ok ? scan.segments : text.split('\n').flatMap(line => line.split(/&&|\|\||;|\|/));
  // A cd that can't be followed (~, $( ), options, pushd, or a command too complex to follow with a cd in it): the folder a relative
  // write lands in is unknown, so its relative operands are also judged against every data folder, by the protected name.
  // The cd word counts outside quotes only (echo "cd data" is text); a relative operand is then refused only as a data-folder form,
  // or a bare protected name when the cd's target text mentions data or the install folder (blindRelativeHit).
  // Blind is decided from the scanned segments' command words (never from the text with its quotes stripped, which loses a cd that
  // sits in eval / bash -c code); the code those commands run is judged again below, on its own.
  const ownBlind = !!(track ? track.blind : segmentsHaveCd(segs));
  const blind = ownBlind || !!(inherit && inherit.blind);
  const cdData = blind ? ((inherit && inherit.cdData) || (ownBlind && cdTargetMentionsData(segs, text, !!(scan && scan.ok)))) : false;
  let piped = null;   // pipeBefore(text, segs), worked out when a segment first needs it
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k];
    let norm = seg; try { norm = normalizeSegment(seg); } catch { /* as written */ }
    let worlds = track && track.ctx && track.ctx.get(k);
    if (worlds && relocatesOperands(seg)) worlds = worlds.concat([null]);
    for (const t of norm === seg ? [seg] : [seg, norm]) {
      for (const w of worlds || [null]) {
        const s = w ? substituteVars(t, w.vars) : t, c = w ? w.cwd : cwd;
        let dd = null;
        try { dd = dotDotTargets(s, c); } catch { dd = null; }
        const hitHere = withDotDot(dd, () => { for (const p of [...pathsIn(s, c), ...extraWriteTargets(s, c)]) { const f = settingsFileHit(p); if (f) return f; } return null; });
        if (hitHere) return hitHere;
      }
      if (blind) {
        for (const p of [...pathsIn(t, BLIND_CWD), ...extraWriteTargets(t, BLIND_CWD)]) {
          if (typeof p === 'string' && p.startsWith(BLIND_ROOT + path.sep)) { const f = blindRelativeHit(path.relative(BLIND_CWD, p), cdData); if (f) return f; }
        }
      }
    }
    // eval, source, bash -c and the like: their code is a command of its own, with its own cd and its own writes
    // Each nested code is judged in every world of this segment (the folder a preceding cd moved to, its variables substituted)
    // and in the function's own cwd; when the cd could not be followed it also inherits the blind reading.
    // The previous segment is a shell's input only across a real pipe |.
    const prev = k > 0 && (piped || (piped = pipeBefore(text, segs)))[k] ? segs[k - 1] : null;
    // The codes of the segment, computed once (and once more for a variable-substituted form, cached by that form).
    const baseCodes = nestedCodes(seg, prev, text);
    if (depth >= 4) {
      // The depth limit does not fail open: a nested runner still present refuses when its code mentions a protected name.
      for (const code of baseCodes) { const f = mentionsProtectedName(code); if (f) return f; }
      continue;
    }
    // Budget used up: a segment that still runs nested code is refused when its text could build or name a protected file.
    if (budget.left <= 0 && baseCodes.length && nestedCodeIsRisky(seg)) return mentionsProtectedName(seg) || 'a settings file';
    if (!baseCodes.length && !/\$|`/.test(seg)) continue;   // nothing to run, and no variable that could build a runner
    const ws = (track && track.ctx && track.ctx.get(k)) || [];
    const subCodes = new Map();
    const codesIn = (w) => {
      if (!(w && w.vars && w.vars.size)) return baseCodes;
      let sub = seg; try { sub = substituteVars(seg, w.vars); } catch { /* as written */ }
      if (sub === seg) return baseCodes;
      if (!subCodes.has(sub)) subCodes.set(sub, [...baseCodes, ...nestedCodes(sub, prev, text)]);
      return subCodes.get(sub);
    };
    const seen = new Set();
    // The original-folder world joins only when the cd could not be followed (or there was none to follow).
    for (const w of ws.length && !blind ? ws : [...ws, null]) {
      const c = w ? w.cwd : cwd;
      for (const code of codesIn(w)) {
        const key = c + '\0' + code;
        if (seen.has(key)) continue;
        seen.add(key);
        const f = commandSettingsFile(code, c, depth + 1, { blind, cdData, budget });
        if (f) return f;
      }
    }
  }
  return null;
}
/**
 * The protected settings file a tool call writes, else null: a path (Write, Edit, MultiEdit, NotebookEdit) or a shell
 * command's write targets (Bash and run_job). decide() and the gate refuse such a call for every role, whatever its rules say.
 */
function touchesSettingsFile({ tool, input, cwd, agentName } = {}) {
  const bare = stripMcp(String(tool || ''));
  const inp = input && typeof input === 'object' ? input : {};
  const base = cwd || path.join(HUB_ROOT, 'workspaces', agentName || '');
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(bare)) {
    const raw = inp.file_path || inp.notebook_path || '';
    return raw ? settingsFileHit(expandPath(raw, base)) : null;   // folded, as the file tools write it (see classifyTool)
  }
  if (bare === 'Bash' || bare === 'run_job') {
    try { return commandSettingsFile(inp.command, base); } catch { return null; }
  }
  return null;
}

/**
 * A module's key folder (<data>/modules/<id>/keys/ and below) holds private keys the module itself generates (an add-on's
 * encrypted keys, say). Agents' file and shell tools are refused a call that names it, whatever the role, as for the call
 * recordings: a guard against accidental reads (see touchesModuleKeys), not a security boundary.
 */
const MODULE_DATA_DIRS = [...new Set([path.join(HUB_ROOT, 'data', 'modules'), path.join(HUB_HOME, 'data', 'modules')])];
function inModuleKeys(abs) {
  if (!abs) return false;
  let real = null; try { real = require('fs').realpathSync(abs); } catch { /* not there yet: judge the spelling */ }
  return [abs, real].some(a => a && MODULE_DATA_DIRS.some(d => {
    const rel = path.relative(d, a);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const parts = rel.split(path.sep);
    return parts.length >= 2 && parts[1] === 'keys';
  }));
}
/**
 * True when a tool call names a module's keys folder: a path (file tools) or a path or "modules/<id>/keys" in a shell command.
 * A guard against accidental reads, not a security boundary: it matches the text of the call, so a command that names only a
 * parent folder, a glob or a relative path after cd is not caught. The keys themselves are protected by their encryption at rest.
 */
function touchesModuleKeys({ tool, input, cwd, agentName } = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  const base = cwd || path.join(HUB_ROOT, 'workspaces', agentName || '');
  const hit = (v) => { if (typeof v !== 'string' || !v.trim()) return false; return inModuleKeys(expandPath(v, base)); };
  for (const k of ['file_path', 'notebook_path', 'path', 'pattern', 'glob', 'dir', 'directory']) if (hit(inp[k])) return true;
  const text = [inp.command, inp.cmd, inp.script].filter(v => typeof v === 'string').join('\n');
  if (text && (/modules\/[^\s/'"]+\/keys(?![\w.-])/.test(text) || allPathsIn(text, base).concat(inputPaths(text, base)).some(inModuleKeys))) return true;
  return false;
}

/** Secrets and other agents' private state: reading them is an admin action for everyone. */
const SENSITIVE_READ = [
  path.join(HUB_ROOT, '.env'), path.join(HUB_ROOT, 'data', 'users.json'), path.join(HUB_ROOT, 'data', 'auth.db'), path.join(HUB_ROOT, 'data', '.auth-key'),
  path.join(HUB_ROOT, 'data', 'push'), path.join(HUB_ROOT, 'data', 'memory.db'), path.join(HUB_ROOT, 'data', 'conversations'), path.join(HUB_ROOT, 'data', 'ledger.db'),
  // The conversation archive holds every agent's full history (the combined file, the per-agent files, deleted agents' bundles)
  path.join(HUB_ROOT, 'data', 'transcript.db'), path.join(HUB_ROOT, 'data', 'transcripts'), path.join(HUB_ROOT, 'data', 'archived-agents'),
  path.join(HUB_ROOT, 'data', 'settings.json'),
  // Module homes (a module's private keys, database and accounts file live there) and the connector / module settings
  path.join(HUB_ROOT, 'data', 'modules'), path.join(HUB_ROOT, 'data', 'connectors.json'), path.join(HUB_ROOT, 'data', 'modules.json'),
  path.join(HOME, '.claude'), path.join(HOME, '.codex'), path.join(HOME, '.ssh'), path.join(HOME, '.gnupg'), ...gogConfigDirs(),
  RECORDINGS_DIR,
];
// The SENSITIVE_READ entries that are folders (the rest are files): a sibling of one counts only with a dot after the name (siblingOf).
const SENSITIVE_DIRS = new Set([path.join(HUB_ROOT, 'data', 'push'), path.join(HUB_ROOT, 'data', 'conversations'), path.join(HUB_ROOT, 'data', 'transcripts'),
  path.join(HUB_ROOT, 'data', 'archived-agents'), path.join(HUB_ROOT, 'data', 'modules'),
  path.join(HOME, '.claude'), path.join(HOME, '.codex'), path.join(HOME, '.ssh'), path.join(HOME, '.gnupg'), ...gogConfigDirs(), RECORDINGS_DIR]);
const TEMPLATE_NAME_RE = /\.(example|sample|template|dist)$/i;
/** Inside one of the folders an agent keeps its own keys in (its workspace, the folders granted to it), by the path as
 *  given AND by its real path (a link there to ~/.ssh/id_ed25519 is not its own key). A path that doesn't exist yet: as given. */
// a `..` path segment
const DOT_DOT_RE = /(^|[\/\s'"=])\.\.(\/|$|[\s'"])/;
/** The key folders to judge `text` (a command segment or a path as written) against: none when it holds a `..` part, which may
 *  climb out of a linked folder before the path is collapsed. The one rule for the shell check, the Read check and the
 *  lockbox's per-command widening (pathsOf). */
function keyRootsFor(text, keyRoots) { return DOT_DOT_RE.test(String(text == null ? '' : text)) ? null : (keyRoots || null); }
function inKeyRoots(abs, keyRoots) {
  if (!Array.isArray(keyRoots) || !keyRoots.length) return false;
  const inside = (p) => keyRoots.some((r) => isUnder(p, r));
  if (!inside(abs)) return false;
  let real = abs;
  // not there: nothing to read (as given). Any other failure (no permission, too many open files...): where it would be read
  // from is not known, so the key stays protected
  try { real = fs.realpathSync(abs); } catch (e) { return !!(e && e.code === 'ENOENT'); }
  if (real === abs) return true;
  let realRoots = keyRoots;
  try { realRoots = keyRoots.map((r) => { try { return fs.realpathSync(r); } catch { return r; } }); } catch { /* as given */ }
  return realRoots.some((r) => isUnder(real, r)) && !sensitiveByPlace(real);
}
// keyRoots: the agent's own workspace and the folders granted to it (policyFor keyRoots). The key-NAME rule below does not
// apply inside them: a key the owner put in a folder granted to this agent is its own to use. The fixed paths (~/.ssh, data/,
// .env, module homes, recordings...) stay protected everywhere.
function isSensitiveRead(abs, boxed = false, keyRoots = null) {
  return isSensitiveReadAsFolded(abs, boxed, keyRoots) || !!judgeReal(abs, (real) => isSensitiveReadAsFolded(real, boxed, keyRoots), false, firstHit);
}
function isSensitiveReadAsFolded(abs, boxed = false, keyRoots = null) {
  if (boxed === true && inBoxProtected(abs)) return true;
  // Key files by name as well: a bot's `agent-key`, `private.key`, `*.secret` or `id_ed25519` in any workspace is a
  // secret for every agent but its owner (its owner's reads are inside its roots and never reach here as admin).
  // Another process's start environment (/proc/<pid|self|glob>/environ, also per thread) holds the hub's secrets.
  // A template (.env.example, private.key.sample, config.template, .env.dist) is not a secret: the name rules skip it.
  // A wallet keystore is a data file (wallet-keystore.json, a keystore folder), never source or text: the wallet code and
  // its tests (lib/wallet/keystore.js, wallet-keystore.test.js) are not.
  return sensitiveByPlace(abs) || (!TEMPLATE_NAME_RE.test(abs) && KEY_NAME_RE.test(abs) && !inKeyRoots(abs, keyRoots));
}
// A key file by its name: an `agent-key`, `private.key`, `*.pem`, `*.secret` or `id_ed25519`
const KEY_NAME_RE = /(^|\/)([^/]*(private|secret|agent|signing|api)[-_.]?key[^/]*|[^/]+\.(pem|secret|key)|id_(rsa|ed25519|ecdsa)[^/]*)$/i;
/** The fixed places and kinds that are secret wherever they are, for every agent: SENSITIVE_READ (sign-ins, ~/.ssh, hub data,
 *  module homes, recordings), .env files, wallet keystores, another process's start environment. */
function sensitiveByPlace(abs) {
  const template = TEMPLATE_NAME_RE.test(abs);
  const keystore = /wallet.*keystore/.test(abs) && !/\.(c?js|mjs|tsx?|py|md|sh)$/i.test(abs);
  return SENSITIVE_READ.some(r => isUnder(abs, r) || (!template && siblingOf(abs, r, SENSITIVE_DIRS.has(r)))) || (!template && (keystore || /\.env(\.|$)/.test(abs)))
    || /^\/proc\/[^/]+\/(task\/[^/]+\/)?environ$/.test(abs) || lockboxClientsPlace(abs);
}
/**
 * A write target the shell still expands when the command runs, so its text is not where it lands: $NAME, $( ),
 * backticks, a tilde form other than ~ and ~/ (~user, ~-, ~+, ~N: other folders), or a brace group left unexpanded
 * (targetPaths expands braces first; one left over means the expansion was past its bound).
 */
function isComputedTarget(p) {
  return /[$`]/.test(p) || /(^|\/)~(?!\/|$)/.test(p) || /\{[^{}]*(,|\.\.)[^{}]*\}/.test(p);
}
/** The paths a write target names, after bash's brace expansion (each result judged: touch src/{a.js,b.js}, cp
 *  config{,.bak}, and .{,}./x is ../x); a target past the expansion bound stays as written, so it reads as computed. */
function targetPaths(t, cwd) {
  const s = String(t || '');
  if (s.includes('{')) {
    let alts = null;
    try { alts = hasBraceExpansion(s) ? braceExpandRaw(s) : [s]; } catch { alts = null; }
    if (!alts) return [path.isAbsolute(s) ? s : /^~\//.test(s) ? path.join(HOME, s.slice(2)) : `${cwd || HUB_ROOT}/${s}`];
    return alts.map(a => targetPath(a, cwd));
  }
  return [targetPath(s, cwd)];
}
/** The path one (brace-free) write target names: expandPath, after bash's backslash removal (.\./y is ../y); a target
 *  the shell still expands is kept as written, joined to cwd and not normalized (~+/.. must not fold away). */
function targetPath(t, cwd) {
  const s = String(t || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\(.)/g, '$1');
  if (s && (/[$`]/.test(s) || /^~(?!\/|$)/.test(s) || /\{[^{}]*(,|\.\.)[^{}]*\}/.test(s))) return path.isAbsolute(s) ? s : `${cwd || HUB_ROOT}/${s}`;
  return expandPath(s, cwd);
}
/** Class of a WRITE of path p: classifyPath, and for a computed target at least write_outside ($HOME also judged as the home folder). */
function writeClass(p, { roots = [], agentName = '', boxed = false } = {}) {
  const c0 = classifyPath(p, { roots, agentName, boxed });
  if (!isComputedTarget(p)) return c0;
  const home = p.replace(/^.*?\$(\{HOME\}|HOME)(?![A-Za-z0-9_])/, HOME);
  const c1 = home !== p && !isComputedTarget(home) ? classifyPath(home, { roots, agentName, boxed }) : 'write_outside';
  // and every path written inside it ($(echo /etc/passwd), $(echo ~/.ssh/x), ${X:-/etc/x}, \/etc, {/etc/x,y}): it may
  // be where the write lands. Escapes removed, brace pieces split, any path after a character no name holds.
  const flat = String(p).replace(/\\(.)/g, '$1').replace(/[{},]/g, ' ');
  const inner = [...flat.matchAll(/(^|[^A-Za-z0-9._~])(~\/[^\s'"`()$;|&<>]*|\/[^\s'"`()$;|&<>]+)/g)]
    .map(m => classifyPath(m[2].startsWith('~/') ? path.join(HOME, m[2].slice(2)) : m[2], { roots, agentName, boxed }));
  return [c0, c1, 'write_outside', ...inner].sort((a, b) => SEVERITY[b] - SEVERITY[a])[0];
}

/** Class of a READ of path p: read (inside roots), read_outside, or admin (secrets, other agents' state). */
function classifyReadPath(p, opts = {}) {
  const typed = classifyReadPathAsFolded(p, opts);
  return worse(typed, judgeReal(p, (real) => classifyReadPathAsFolded(real, opts), 'read_outside'));
}
function classifyReadPathAsFolded(p, { roots = [], agentName = '', boxed = false, keyRoots = null } = {}) {
  if (!p) return 'read';
  const abs = path.resolve(p);
  if (isSensitiveRead(abs, boxed === true, keyRoots)) {
    // an agent may read its own conversation log / memory via the hub tools, not the raw files
    return 'admin';
  }
  const ws = path.join(HUB_ROOT, 'workspaces');
  if (isUnder(abs, ws)) { const rel = path.relative(ws, abs).split(path.sep)[0]; if (rel && rel !== agentName) return 'read_outside'; }
  return roots.some(r => isUnder(abs, r)) ? 'read' : 'read_outside';
}
/** The files a segment reads through an input redirection (cmd <f, cmd < f, 3<f, done <f, $(<f)), found the way allPathsIn finds an
 *  argument: `cat <f` is judged as `cat f` (cmd <>f reads f too). Not a heredoc, a here-string, <( ), a copied stream (<&3), nor < inside [[ ]] and (( )).
 *  A < glued to a word (cat<f) is seen in the reading with the blank put in. */
const INPUT_WORD_RE = /^(?:\d+|\{\w+\})?<(?:>|(?![<&(]))([\s\S]*)$/;
function inputPaths(seg, cwd) {
  const out = [];
  if (!seg.includes('<')) return out;
  let ws; try { ws = rawWords(seg); } catch { return out; }
  let i = 0;
  while (i < ws.length && FLOW_CONTROL_WORDS.has(ws[i])) i++;
  if (ws[i] === '[[') { while (i < ws.length && ws[i] !== ']]') i++; }
  else if (/^\(\(/.test(ws[i] || '')) { while (i < ws.length && !/\)\)$/.test(ws[i])) i++; }
  for (; i < ws.length; i++) {
    const m = INPUT_WORD_RE.exec(ws[i]);
    if (m) out.push(...allPathsIn(' ' + (m[1] || ws[++i] || ''), cwd));
  }
  return out.filter(p => p !== '/dev/null' && !HARMLESS_DEV_RE.test(p));
}
/** Every path a segment may read: its path-like words, with and without the quoted text, and its input redirections. */
function readPathsIn(s, cwd) { return allPathsIn(unquotedText(s), cwd).concat(allPathsIn(s, cwd), inputPaths(s, cwd)); }
const HOME_VAR_RE = /\$(?:HOME(?![A-Za-z0-9_])|\{HOME\})/;
// The values the command being judged gives HOME itself (HOME=/x; cat $HOME/y): set by withHomeValues around a judgement.
let HOME_VALUES = [];
function withHomeValues(text, fn, tooMany) {
  const prev = HOME_VALUES;
  if (HOME_VAR_RE.test(text) && /(?:^|[\s;&|({'"])HOME=/.test(text)) {
    const own = [...text.matchAll(/(?:^|[\s;&|({'"])HOME=((?:'[^']*'|"[^"]*"|[^\s;&|()'"])+)/g)].map((m) => { try { return dequote(m[1]); } catch { return m[1]; } });
    const all = [...new Set([...prev, ...own.filter(v => path.isAbsolute(v) && !/[$`]/.test(v))])];
    // more values than any real command has are not read one by one: the caller says what that means (tooMany)
    if (all.length > 32) return tooMany(fn);
    HOME_VALUES = all;
  }
  try { return fn(); } finally { HOME_VALUES = prev; }
}
/** The text with $HOME and ${HOME} (not in single quotes, not escaped) written as ~, and once more as each value the command gives
 *  HOME; empty when it names neither. */
function homeForms(text) {
  if (!HOME_VAR_RE.test(text)) return [];
  const t = text.replace(/"(\$HOME|\$\{HOME\})"/g, '$1');
  return ['~', ...HOME_VALUES].map(v => substituteVars(t, new Map([['HOME', v]])));
}
/** Every path-like token in a command (for read classification); $HOME/x counts as ~/x. */
function allPathsIn(seg, cwd) {
  const out = pathTokens(seg, cwd);
  for (const t of homeForms(seg)) for (const p of pathTokens(t, cwd)) if (!out.includes(p)) out.push(p);
  return out;
}
function pathTokens(seg, cwd) {
  const out = [];
  const re = /(?:^|[\s='"])((?:\/|~\/|\.\.\/)[^\s'"|;&<>)]+)/g;
  let m;
  while ((m = re.exec(seg))) { const t = m[1]; if (/^\/\//.test(t)) continue; out.push(expandPath(t, cwd)); }
  return out.filter(Boolean);
}

// ── Shell command classification ─────────────────────────────────────

/** A regex for a program name as a whole shell word of the command text, optionally behind a path ending in "/". Word edges are the
 *  start or end of the text, whitespace, ; & | ( ) ` < > and both quote marks: so `mail -s x`, `/usr/sbin/sendmail`, `x | mail y`,
 *  `bash -c "mail y"` match, while `agent-mail.test.js`, `lib/mail/x.js`, `user.email`, `--mail-from`, `FOO=mail` do not. */
function shellWordRe(names, flags) {
  // $ { } and \ count as edges too, so obfuscations like \kill or kill${IFS}1 still match (the old \b rule caught them)
  return new RegExp('(?<![^\\s;&|()`<>\'"${}\\\\])(?:[^\\s;&|()`<>\'"${}\\\\]*\\/)?(?:' + names + ')(?![^\\s;&|()`<>\'"${}\\\\])', flags);
}
// `find` and its arguments up to a command separator: an escaped \; (the end of -exec) and a quoted ';' do not end it
const FIND_ARGS = "\\bfind\\b(?:\\\\.|'[^']*'|\"[^\"]*\"|[^|;&'\"\\\\])*";
const DESTROY_RE = [
  /(?<![A-Za-z0-9_=.-])rm\s+(-[a-zA-Z]*[rRf][a-zA-Z]*\s+|--recursive|--force)/,   // a flag after an operand: rmFlagLater below; --include=rm is no rm
  /\b(systemctl|service)\b[^|;&]*\b(stop|restart|disable|kill|mask|daemon-reload)\b/,
  shellWordRe('killall5|killall|pkill|kill'),
  // Any mention of these words counts (reboot.target, SuccessAction=reboot-force, D-Bus Reboot, kexec), except the
  // marker file /var/run/reboot-required, which says an installed update waits for a restart and which a security
  // review reads (2026-10-24). init/telinit 0|6 and the sysrq trigger reboot or halt the machine too.
  // ... nor a file of code or text that merely carries the word in its name (test/hub-halt.test.js, reboot.md).
  /\b(shutdown|reboot|poweroff|halt|kexec)\b(?!-required\b)(?!(?:\.test)?\.(?:[cm]?js|ts|md|json|txt|log)\b)/i,
  /^(?:[A-Za-z_]\w*=\S*\s+)*(?:(?:exec|nohup|command|nice|setsid)\s+)*(?:\S*\/)?(?:tel)?init\s+[06]\b/,
  /sysrq-trigger/,
  /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*[fd]|push\b[^|;&]*(--force|-f\b|\+))/,
  /\bgit\s+branch\s+-D\b/,
  /\b(mkfs|fdisk|parted|dd\s+if=)/,
  /\btruncate\s+-s\s*0\b/,
  /\b(drop|truncate)\s+table\b/i,
  /\bdocker\s+(rm|stop|kill|system\s+prune)\b/,
  /\bcrontab\s+-r\b/,
  /\bchmod\s+(-R\s+)?[0-7]*0{2}\b\s+\//,
  /\bcurl\b[^|;&]*\/api\/(restart|hub\/halt)\b/,
  /\btailscale\s+(down|logout)\b/,
  /\bunlink\s+\S/,                          // unlink <file> removes it
  /\bshred\b/,                              // shred overwrites and removes files: any use
  new RegExp(FIND_ARGS + '\\s-delete\\b'),  // find ... -delete (also after an -exec ... \; or a quoted ';')
  new RegExp(FIND_ARGS + '\\s-(?:exec|execdir|ok|okdir)\\s+(?:\\S*\\/)?rm\\b'),   // find ... -exec rm: rm run once per file
];
// The rule name of each DESTROY_RE entry, in the same order (checked by test/tool-policy-actions.test.js).
const DESTROY_RULE = ['delete-recursive', 'service-control', 'kill-process', 'power', 'power', 'power', 'git-history', 'git-history',
  'disk-or-container', 'disk-or-container', 'disk-or-container', 'disk-or-container', 'disk-or-container', 'disk-or-container',
  'disk-or-container', 'disk-or-container', 'disk-or-container', 'disk-or-container', 'disk-or-container', 'disk-or-container'];
const SEND_RE = [
  /\bgog\s+gmail\s+send\b/, /\bgog\s+\S+\s+(send|share|create|update|delete|reply|forward|insert|remove)\b/,
  shellWordRe('mail\\.mailutils|bsd-mailx|heirloom-mailx|sendmail\\.postfix|sendmail\\.sendmail|nullmailer-inject|mailsend-go|mailsend|sendmail|s-nail|ssmtp|esmtp|mhmail|mailx|mail|mutt|msmtp|swaks|nail'),
  /\bgit\s+push\b/, /\bgh\s+(pr\s+(create|merge|comment|review|close)|issue\s+(create|comment|close)|release\s+(create|upload)|repo\s+(create|delete)|api\s+(-X\s*(POST|PUT|PATCH|DELETE)|--method|-f\s|-F\s))/,
  /\b(ssh|scp|sftp|rsync)\b[^|;&]*\S+@\S+/, /\brsync\b[^|;&]*\s\S+:\S*/, /\bscp\b[^|;&]*\s\S+:\S*/,
  /\btailscale\s+(file\s+cp|send)\b/,
  shellWordRe('netcat\\.traditional|netcat\\.openbsd|nc\\.traditional|nc\\.openbsd|ncat\\.nmap|netcat|pwncat|socat|telnet|ncat|nc6|nc'),
  /\bhttp\s+(POST|PUT|PATCH|DELETE)\b/,
  shellWordRe('telegram[\\w-]*', 'i'),
  /\bslack\b.*\b(post|send)\b/i,
  /\b(aws|gcloud|az)\s+\S+\s+(put|cp|sync|upload|publish|send|create|delete)\b/,
  /\bnpm\s+publish\b/, /\bpip\s+upload\b|\btwine\s+upload\b/,
];
// The rule name of each SEND_RE entry, in the same order (checked by test/tool-policy-actions.test.js).
const SEND_RULE = ['account-api', 'account-api', 'send-mail', 'git-push', 'account-api', 'remote-copy', 'remote-copy', 'remote-copy', 'remote-copy',
  'raw-network', 'http-write', 'raw-network', 'account-api', 'account-api', 'account-api', 'account-api'];
// The SEND_RE entries for connecting to another machine (ssh, scp, sftp, rsync): the ones the home-network switch can lift.
const REMOTE_CONNECT_RE = new Set(SEND_RE.filter((re) => /ssh\|scp\|sftp\|rsync|\\brsync\\b|\\bscp\\b/.test(re.source)));

/** An address on the home network: private IPv4 (10/8, 172.16/12, 192.168/16), link-local 169.254/16, loopback, the Tailscale range
 *  100.64/10, IPv6 loopback, unique-local fc00::/7 and link-local fe80::/10. Exact parsing: a name such as 10.example.com is not one. */
function isHomeNetworkIp(ip) {
  const v = require('net').isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === '::1') return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (m) return isHomeNetworkIp(m[1]);
    const head = parseInt(x.split(':')[0] || '0', 16);
    return (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80;
  }
  return false;
}
const homeLookups = new Map();   // name -> { at, home }
const run1500 = (cmd, args) => require('child_process').execFileSync(cmd, args, { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
/** A name or address on the home network: an address by isHomeNetworkIp; localhost; a tailnet name (*.ts.net), a .local name or
 *  a single-label name only when every address it resolves to now (the system's resolver) is a home-network address. Anything
 *  else, or a name that doesn't resolve, is not. */
function isHomeNetworkHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').replace(/%[\w.-]+$/, '').toLowerCase();
  if (!h) return false;
  if (require('net').isIP(h)) return isHomeNetworkIp(h);
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(h)) return false;
  if (h === 'localhost') return true;
  if (!(/\.ts\.net$/.test(h) || h.endsWith('.local') || !h.includes('.'))) return false;
  const hit = homeLookups.get(h);
  if (hit && Date.now() - hit.at < 60000) return hit.home;
  let home = false;
  try {
    const ips = [...new Set(run1500('getent', ['ahosts', h]).split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean))];
    home = ips.length > 0 && ips.every(isHomeNetworkIp);
  } catch { home = false; }   // no answer, no getent (macOS): not known to be home
  homeLookups.set(h, { at: Date.now(), home });
  return home;
}
const sshLookups = new Map();   // target -> { at, home }
/** Where ssh would really connect for a target, from `ssh -G` (its config's HostName, ProxyCommand, ProxyJump applied): home only
 *  when that host is on the home network and no proxy command or jump is set. ssh missing or no answer: not home. */
function sshTargetIsHome(target) {
  const hit = sshLookups.get(target);
  if (hit && Date.now() - hit.at < 60000) return hit.home;
  let home = false;
  try {
    const conf = {};
    for (const line of run1500('ssh', ['-G', '--', target]).split('\n')) { const m = /^(\S+)\s+(.*)$/.exec(line.trim()); if (m) conf[m[1].toLowerCase()] = m[2].trim(); }
    const none = (v) => !v || v.toLowerCase() === 'none';
    home = !!conf.hostname && none(conf.proxycommand) && none(conf.proxyjump) && isHomeNetworkHost(conf.hostname);
  } catch { home = false; }
  sshLookups.set(target, { at: Date.now(), home });
  return home;
}
// -o settings that don't change where ssh connects or what it runs locally (anything else: not certain, so not lifted)
const SSH_SAFE_OPTS = new Set(['port', 'user', 'identityfile', 'identitiesonly', 'stricthostkeychecking', 'userknownhostsfile', 'batchmode',
  'connecttimeout', 'connectionattempts', 'serveraliveinterval', 'serveralivecountmax', 'loglevel', 'passwordauthentication',
  'pubkeyauthentication', 'preferredauthentications', 'compression', 'requesttty', 'addressfamily', 'hashknownhosts', 'checkhostip']);
// One option grammar per program: flags that take no value; options that take one ('ok' = harmless, 'opt' = an -o setting, 'jump' =
// jump hosts, checked like the target). An option not listed here (forwarding, another config file, a control socket, a proxy,
// a subsystem, a batch file...) leaves the command as it was: "send".
const SSH_GRAMMAR = {
  ssh: { flags: '46AaCfGgKkMNnqsTtVvXxYy', vals: { p: 'ok', l: 'ok', i: 'ok', c: 'ok', m: 'ok', e: 'ok', o: 'opt', J: 'jump' } },
  scp: { flags: '346ABCOpqRrsTv', vals: { P: 'ok', l: 'ok', i: 'ok', c: 'ok', o: 'opt', J: 'jump' } },
  sftp: { flags: '46AaCfNpqrv', vals: { P: 'ok', l: 'ok', i: 'ok', c: 'ok', B: 'ok', R: 'ok', o: 'opt', J: 'jump' } },
};
// [user@]host from a target as written: a path after ':' cut off; an IPv6 address's brackets taken off (ssh is given it bare)
const targetOf = (t) => {
  const x = String(t).replace(/^(scp|sftp|ssh|rsync):\/\//, '');
  const m = /^([^@\s/]*@)?\[([^\]]+)\]/.exec(x);
  if (m) return (m[1] || '') + m[2];
  return x.replace(/[:/].*$/, '');
};
const hostOfTarget = (t) => {
  const x = String(t).replace(/^(scp|sftp|ssh|rsync):\/\//, '').replace(/^[^@\s/]*@/, '');
  const m = /^\[([^\]]+)\]/.exec(x);
  return m ? m[1] : x.split(/[:/]/)[0];
};
/** For one command segment: true when it runs ssh, scp, sftp or rsync and every machine it connects to (the host, every jump
 *  host, every remote scp/rsync operand) is on the home network as ssh itself would reach it. False when any target is elsewhere
 *  or the command can't be read with certainty (a variable, an option outside the grammar, rsync's own remote shell, a forward). */
function homeNetworkConnect(seg) {
  let words;
  try { words = rawWords(seg); } catch { return false; }
  let idx;
  try { idx = commandIndexes(words); } catch { return false; }
  if (!idx.length) return false;
  const at = idx[idx.length - 1];
  const prog = path.basename(dequote(words[at]));
  if (!['ssh', 'scp', 'sftp', 'rsync'].includes(prog)) return false;
  if (words.slice(0, at).some((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))) return false;   // RSYNC_RSH=..., SSH_...: settings in front
  const raw = words.slice(at + 1);
  if (raw.some((w) => /[$`]/.test(w))) return false;   // a host from a variable or a substitution can't be told
  const a = raw.map((w) => dequote(w));
  const targets = [];   // [user@]host as ssh would be given it
  const remote = (w) => /^(scp|sftp|ssh|rsync):\/\//.test(w) || /^\[[^\]]+\]:/.test(w) || /^[^/:]+:/.test(w);
  if (prog === 'rsync') {
    for (const w of a) {
      if (/^--(rsh|rsync-path|daemon|config|password-file|connect-program)\b/.test(w) || /^-[a-zA-Z0-9]*e/.test(w) && !/^--/.test(w)) return false;
      if (/^-/.test(w)) continue;
      if (remote(w)) {
        if (/^rsync:\/\//.test(w) || /^[^/:]+::/.test(w)) return false;   // the rsync daemon protocol: not ssh, not checked here
        targets.push(targetOf(w));
      }
    }
  } else {
    const g = SSH_GRAMMAR[prog];
    let host = null;
    for (let i = 0; i < a.length; i++) {
      const w = a[i];
      if (w === '--') { if (host === null && a[i + 1] !== undefined) host = a[i + 1]; break; }
      if (/^-./.test(w)) {
        for (let j = 1; j < w.length; j++) {
          const ch = w[j];
          if (g.flags.includes(ch)) continue;
          const kind = g.vals[ch];
          if (!kind) return false;   // outside the grammar: forwarding, a config file, a socket, a proxy, a subsystem...
          let val = w.slice(j + 1);
          if (!val) { i++; val = a[i]; }
          if (val === undefined) return false;
          if (kind === 'opt') { const key = String(val).split(/[=\s]/)[0].toLowerCase(); if (!SSH_SAFE_OPTS.has(key)) return false; }
              if (kind === 'jump') for (const j2 of String(val).split(',')) targets.push(targetOf(j2));
          break;
        }
        continue;
      }
      if (prog === 'scp') { if (remote(w)) targets.push(targetOf(w)); continue; }
      if (host === null) { host = w; continue; }   // ssh: options may follow the host; the first plain word after it starts the command
      break;
    }
    if (prog !== 'scp') { if (host === null) return false; targets.push(targetOf(host)); }
  }
  return targets.length > 0 && targets.every((t) => t && isHomeNetworkHost(t.replace(/^[^@]*@/, '')) && sshTargetIsHome(t));
}
// Options that take a value, per program (for telling options and their values from hosts and file operands)
const SSH_VALUE_LETTERS = { ssh: 'BbcDEeFIiJLlmOopQRSWw', scp: 'cDFiJlLoPSX', sftp: 'BbcDFiJloPRSs' };
const RSYNC_VALUE_LONG = new Set(['--exclude', '--include', '--exclude-from', '--include-from', '--files-from', '--filter', '--partial-dir',
  '--temp-dir', '--compare-dest', '--copy-dest', '--link-dest', '--backup-dir', '--suffix', '--chmod', '--chown', '--usermap', '--groupmap',
  '--log-file', '--log-file-format', '--out-format', '--bwlimit', '--max-size', '--min-size', '--timeout', '--contimeout', '--port',
  '--sockopts', '--password-file', '--modify-window', '--block-size', '--rsh', '--rsync-path', '--iconv', '--checksum-choice',
  '--compress-choice', '--skip-compress', '--info', '--debug', '--max-delete', '--stop-after', '--stop-at', '--remote-option',
  '--early-input', '--write-batch', '--only-write-batch', '--read-batch', '--protocol', '--checksum-seed', '--compress-level', '--address']);
const RSYNC_VALUE_SHORT = 'efTBM';
const CONNECT_PROGS = new Set(['ssh', 'scp', 'sftp', 'rsync']);
/** The program a segment runs when it is ssh, scp, sftp or rsync ('' otherwise or when it can't be read). */
function connectProg(seg) {
  try {
    const words = rawWords(seg);
    const idx = commandIndexes(words);
    if (!idx.length) return '';
    const prog = path.basename(dequote(words[idx[idx.length - 1]]));
    return CONNECT_PROGS.has(prog) ? prog : '';
  } catch { return ''; }
}
/** For one command segment: true when it runs ssh, scp, sftp or rsync to another machine, with or without user@, or when that
 *  can't be told (a file operand from a variable that isn't known). Not a connection: ssh -V / -G / -Q (they only print),
 *  ssh or sftp with nothing to connect to, scp and rsync between local paths. */
function remoteConnect(seg) {
  let words;
  try { words = rawWords(seg); } catch { return false; }
  let idx;
  try { idx = commandIndexes(words); } catch { return false; }
  if (!idx.length) return false;
  const at = idx[idx.length - 1];
  const prog = path.basename(dequote(words[at]));
  if (!['ssh', 'scp', 'sftp', 'rsync'].includes(prog)) return false;
  const raw = words.slice(at + 1);
  const a = raw.map((w) => dequote(w));
  const remote = (w) => /^(scp|sftp|ssh|rsync):\/\//.test(w) || /^\[[^\]]+\]:/.test(w) || /^[^/:]+:/.test(w);
  const unknown = (r) => /[$`]/.test(r);   // a value only the shell knows: it may name another machine
  if (prog === 'ssh' || prog === 'sftp') {
    // the options before the host, read with the program's own value letters: -V, -G and -Q only print (ssh)
    const vals = SSH_VALUE_LETTERS[prog];
    for (let i = 0; i < a.length; i++) {
      const w = a[i];
      if (w === '--') return i + 1 < a.length;
      if (!/^-./.test(w)) return true;   // the host
      for (let j = 1; j < w.length; j++) {
        const ch = w[j];
        if (prog === 'ssh' && (ch === 'V' || ch === 'G' || ch === 'Q')) return false;
        if (vals.includes(ch)) { if (j === w.length - 1) i++; break; }   // the value: the rest of this word, or the next word
      }
    }
    return false;   // nothing to connect to
  }
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === '--') { return a.slice(i + 1).some((x, k) => remote(x) || unknown(raw[i + 1 + k])); }
    if (/^--/.test(w)) { if (!w.includes('=') && prog === 'rsync' && RSYNC_VALUE_LONG.has(w)) i++; continue; }
    if (/^-./.test(w)) {
      const letters = prog === 'rsync' ? RSYNC_VALUE_SHORT : SSH_VALUE_LETTERS.scp;
      for (let j = 1; j < w.length; j++) if (letters.includes(w[j])) { if (j === w.length - 1) i++; break; }
      continue;
    }
    if (remote(w) || unknown(raw[i])) return true;
  }
  return false;
}
const WRITE_VERB_RE = /(^|\s)(cp|mv|mkdir|touch|tee|ln|install|rmdir|chmod|chown|truncate|unzip|tar\s+(-?x|--extract)|git\s+(checkout|clone|worktree|init|apply|am|stash)|sed\s+-i|patch)\b/;
const RM_PLAIN_RE = /(^|\s)rm\s+(?:(?!-)|--\s)/;   // rm file, or rm -- file (a file named -rf)

/** GNU rm takes its options after operands too (`rm r -rf ~/projects`, which is what `r{m,} -rf ~/projects` expands
 *  to). One pass over the words, so a long command costs linear time. */
function rmFlagLater(code) {
  let inRm = false;
  for (const w of code.split(/\s+/)) {
    // the rm word is exactly rm, ends with /rm, or is \rm (so --include=rm and the like are not an rm)
    if (w === 'rm' || w === '\\rm' || w.endsWith('/rm')) { inRm = true; continue; }
    if (inRm && w === '--') { inRm = false; continue; }     // `--` ends the options: what follows is a file name
    // GNU getopt takes any unambiguous prefix of a long option: --r ... --recursive, --f ... --force
    if (inRm && /^(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?|--f(?:o(?:r(?:c(?:e)?)?)?)?)$/.test(w)) return true;
  }
  return false;
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return null; }
}

/** The owner chose "every agent" for pages on this computer and the home network (settings.webFetch.allowPrivate = 'all'). */
function privateForEveryone() {
  try { const w = require('./settings').getSetting('webFetch'); return !!(w && w.allowPrivate === 'all'); } catch { return false; }
}

/** Whether a host name or address is this computer or the home network. Parsed exactly (no prefix matching: 10.attacker.com
 *  is a public name): an IP address is judged by isPrivateIp (lib/web-fetch, also for IPv4-mapped IPv6); a name is local only
 *  when it is localhost, *.localhost, hubhost, a tailnet name, a single label (a home machine like nas) or ends .local / .lan /
 *  .internal / .home.arpa. An empty host counts as local. */
function isLocalHost(h) {
  let x = String(h || '').toLowerCase().trim().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!x) return true;
  if (require('net').isIP(x)) return require('./web-fetch').isPrivateIp(x);
  if (!/^[a-z0-9.-]+$/.test(x)) return false;   // '?computed', '?unparsed', odd characters: not a name we can call local
  if (x === 'localhost' || x.endsWith('.localhost') || x === 'hubhost') return true;
  if (/^[a-z0-9-]+\.tail[a-z0-9]+\.ts\.net$/.test(x)) return true;
  if (!x.includes('.')) return true;
  return /\.(local|lan|internal)$|\.home\.arpa$/.test(x);
}

const DOWNLOAD_PROGS = new Set(['curl', 'wget', 'http', 'https', 'xh']);
/** The program a segment runs when it is curl, wget, httpie (http, https) or xh, by command position ('' otherwise). */
function downloadProg(seg) {
  try {
    const ws = rawWords(seg);
    const idx = commandIndexes(ws);
    if (!idx.length) return '';
    const prog = path.basename(dequote(ws[idx[idx.length - 1]]));
    return DOWNLOAD_PROGS.has(prog) ? prog : '';
  } catch { return ''; }
}

const CURL_VALUE_SHORT = 'AbcCdDeEFHKmoPQrtTuUwxXyYz';
const CURL_VALUE_LONG = new Set(['--output', '--header', '--user-agent', '--referer', '--user', '--proxy', '--write-out', '--upload-file', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--form', '--cookie', '--cookie-jar', '--cacert', '--cert', '--key', '--config', '--resolve', '--connect-to', '--max-time', '--retry', '--output-dir']);
const WGET_VALUE_SHORT = 'aAbBeiIlOoPQRtTUwY';
const WGET_VALUE_LONG = new Set(['--output-document', '--output-file', '--directory-prefix', '--header', '--user-agent', '--user', '--password', '--post-data', '--post-file', '--tries', '--timeout']);
const HTTPIE_VALUE = new Set(['-o', '--output', '-a', '--auth', '--session', '--verify', '--cert', '--cert-key', '--proxy']);

/** The host named by one URL-ish operand: an http(s) (or other scheme://) URL, a bare dotted name or IPv4 or localhost or
 *  [v6] with optional :port and /path, or '?computed' when it holds $ or a backtick. null when it is no host. */
function operandHost(w) {
  if (/[$`]/.test(w)) return '?computed';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return hostOf(w) || '?unparsed';
  let m = w.match(/^(\[[0-9a-f:.]+\])(?::\d+)?(?:[/?#].*)?$/i);
  if (m) return m[1];
  m = w.match(/^([a-z0-9-]+(?:\.[a-z0-9-]+)+|localhost)(?::\d+)?(?:[/?#].*)?$/i);
  if (!m) return null;
  const last = m[1].split('.').pop();
  return /^\d+(\.\d+){3}$/.test(m[1]) || /^[a-z]{2,}$/i.test(last) || m[1] === 'localhost' ? m[1] : null;
}

/** Hosts a curl / wget / httpie / xh segment downloads from: only the words after the downloader's own command word are read,
 *  with its options skipped together with their values (curl -o FILE, -H HEADER, httpie request items), so an option value is
 *  never a host. Bare host words (curl example.com/x) count, as curl and wget accept them without a scheme. */
function downloadHosts(seg) {
  const hosts = [];
  let ws, at;
  try { ws = rawWords(seg); const idx = commandIndexes(ws); if (!idx.length) return hosts; at = idx[idx.length - 1]; } catch { return hosts; }
  const prog = path.basename(dequote(ws[at]));
  if (!DOWNLOAD_PROGS.has(prog)) return hosts;
  const args = ws.slice(at + 1).map(w => { try { return dequote(w); } catch { return w; } });
  const add = (w) => { const h = operandHost(w); if (h) hosts.push(h); return !!h; };
  const httpie = prog !== 'curl' && prog !== 'wget';
  const shortSet = prog === 'curl' ? CURL_VALUE_SHORT : WGET_VALUE_SHORT;
  const longSet = prog === 'curl' ? CURL_VALUE_LONG : WGET_VALUE_LONG;
  let seenUrl = false, seenMethod = false, endOpts = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    // a redirection is not an operand: skip it and its target
    if (/^\d*[<>]+[&|]?$|^&>>?$/.test(w)) { i++; continue; }
    if (/^\d*[<>]|^&>/.test(w)) continue;
    if (!endOpts && w === '--') { endOpts = true; continue; }
    if (!endOpts && w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq < 0 ? w : w.slice(0, eq);
      if (!httpie && name === '--url') { if (eq >= 0) add(w.slice(eq + 1)); else if (i + 1 < args.length) add(args[++i]); continue; }
      if (eq >= 0) continue;
      if (httpie ? HTTPIE_VALUE.has(name) : longSet.has(name)) i++;
      continue;
    }
    if (!endOpts && w.length > 1 && w[0] === '-') {
      if (httpie) { if (HTTPIE_VALUE.has(w)) i++; continue; }
      for (let k = 1; k < w.length; k++) {
        if (shortSet.includes(w[k])) { if (k === w.length - 1) i++; break; }
      }
      continue;
    }
    if (!httpie) { add(w); continue; }
    if (!seenMethod && !seenUrl && /^[A-Z]+$/.test(w)) { seenMethod = true; continue; }
    if (!seenUrl) { if (add(w)) seenUrl = true; continue; }
    if (/^https?:\/\//i.test(w) && !/[=@]/.test(w.replace(/^https?:\/\/[^/?#]*/, '')) && !/^[A-Za-z0-9-]+:[^/]/.test(w)) { add(w); continue; }
    // other words after the URL are request items (key=value, key:=json, key==query, key@file, Header:value)
  }
  return hosts;
}

/** The first host this segment downloads from that is not local, or null (also null when no downloader runs). */
function webHostOf(seg) {
  if (!downloadProg(seg)) return null;
  return downloadHosts(seg).find(h => !isLocalHost(h)) || null;
}

function curlClass(seg) {
  // wget's own letters mean other things (-d debug, -T timeout, -F force-html); its POST options are read where it is called
  if (downloadProg(seg) === 'wget') return 'read';
  // an smtp(s):// URL or a mail option is a mail send, with or without an upload flag, quoted or not
  if (/\bsmtps?:\/\/|(^|\s)--mail-(from|rcpt|auth)\b/i.test(seg)) return 'send';
  // POST/PUT/PATCH/DELETE or a body means "send" unless every URL in the segment is local.
  const mutating = /\s-X\s*(POST|PUT|PATCH|DELETE)\b|\s--request\s+(POST|PUT|PATCH|DELETE)\b|\s(-d|--data(-\w+)?|-F|--form|-T|--upload-file|--json)\b/i.test(seg);
  if (!mutating) return 'read';
  const urls = seg.match(/https?:\/\/[^\s'"]+/gi) || [];
  if (!urls.length) return 'send';
  const hosts = urls.map(hostOf).filter(Boolean);
  if (hosts.length && hosts.every(h => isLocalHost(h))) return 'write_inside';
  return 'send';
}

// Only the ARGUMENTS of a write verb and the TARGETS of a redirection count as written paths. Scanning a
// whole segment for slash-tokens flagged awk/sed/grep regex literals ("/class=/") and comparisons
// ("NR>s") as writes outside the roots, which parked the lead's read-only commands on approval cards.

/** Quoted ranges [start, end) of single/double quoted strings in seg. */
function quotedRanges(seg) {
  const out = [];
  const re = /'[^']*'|"[^"]*"/g;
  let m;
  while ((m = re.exec(seg))) out.push([m.index, m.index + m[0].length]);
  return out;
}
function insideQuotes(ranges, i) { return ranges.some(([a, b]) => i > a && i < b); }

/** Shell words of seg with quotes removed (quoted words stay whole). */
function words(seg) {
  const out = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(seg))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** Targets of > >> >| &> &>> <> and >&file that are not inside quotes and not fd duplications (2>&1, >&2, >&-). */
function redirectTargets(seg, cwd) { return redirectTargetsOp(seg, cwd).map(x => x.p); }
// `2>/dev/null)` in <(ls 2>/dev/null): the bracket closes the substitution, and the target is no file. Only these streams, plain and
// followed by nothing but closing brackets, are left out; any other target keeps its bracket here, and the command inside the
// substitution is judged as a segment of its own, with the exact path.
const CLOSED_STREAM_RE = /^\/dev\/(?:null|stdout|stderr|tty)\)+$/;
const CLOSED_STREAM_BT_RE = /^\/dev\/(?:null|stdout|stderr|tty)`$/;
// A redirection glued to the word before it (x>/f, <(ls)>/f, <(ls)2>/f) or standing between escaped quotes may go unseen by
// redirectTargetsOp. In a command holding one anywhere, quoted or not (redirectsUnsure), the bracketed stream counts as a strange
// file name as before (stricter): leaving it out must never let such a write through.
const GLUED_REDIRECT_RE = /[^\s\d&<>]\d*(?:<>|>)|(?:>\||[<>&])\s*\d+(?:<>|>)|\\['"]/;
// crontab with anything but a plain -l writes (or edits) a crontab: such a command gets no relief from the closed streams either.
const CRONTAB_WRITE_RE = /\bcrontab\b(?!\s+-l\s*(?:$|[)|;&\n]|\d*>))/;
/** Whether the redirections of a text can't all be told apart: one is glued to a word, or a "..." holds a substitution (its own quotes
 *  then pair up wrongly in quotedRanges). */
function redirectsUnsure(text) {
  if (GLUED_REDIRECT_RE.test(text) || CRONTAB_WRITE_RE.test(text.replace(/['"\\]/g, ''))) return true;
  return quotedRanges(text).some(([a, b]) => text[a] === '"' && /\$\(|`/.test(text.slice(a, b)));
}
let KEEP_PAREN = false;   // set by classifyCommandIn for the whole command (its segments are read one by one)
/** redirectTargets with the operator each target came with ('>>' also for &>>) and the target word as written (quotes removed). */
function redirectTargetsOp(seg, cwd) {
  const ranges = quotedRanges(seg);
  const out = [];
  // The target is the whole word: quoted and unquoted parts side by side (''$HOME/x, "$HOME"/.ssh/x) are one word, with
  // the quotes removed (a $ inside stays, so the target reads as computed).
  const re = /(^|[\s\d&])(>>|>\||>&|>|<>)\s*((?:'[^']*'|"[^"]*"|[^\s|;&<>'"])+)/g;
  const closedOk = !KEEP_PAREN && seg.includes(')') && !redirectsUnsure(seg);
  let m;
  while ((m = re.exec(seg))) {
    const at = m.index + m[1].length;
    if (insideQuotes(ranges, at)) continue;
    if (closedOk && CLOSED_STREAM_RE.test(m[3])) continue;
    if (SPACED && !KEEP_PAREN && CLOSED_STREAM_BT_RE.test(m[3])) continue;   // `ls>/dev/null`: read as it was before the second reading
    const t = m[3].replace(/'([^']*)'|"([^"]*)"/g, (q, a, b) => (a ?? b));
    if (!t || /^&/.test(t) || t === '/dev/null') continue;
    if (m[2] === '>&' && /^(\d+|-)$/.test(t)) continue;
    for (const p of targetPaths(t, cwd)) if (p) out.push({ p, op: m[2], word: t });
  }
  // Read a second time by the lexer's words: the quote pairing above is misled by an escaped quote (echo \" >f \") and does not
  // decode $'...'. Only adds targets.
  for (const r of redirectWords(seg)) for (const p of targetPaths(r.word, cwd)) if (p && !out.some(x => x.p === p)) out.push({ p, op: r.op, word: r.word });
  return out;
}
const REDIRECT_WORD_RE = /^\d*(&>>|&>|>>|>\||>&|<>|>)([\s\S]*)$/;
const LITERAL_TARGET_RE = /^(?:\\[\s\S]|\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s|;&<>()'"\\])+/;
/** The output redirections of a segment by its shell words: [{ op, word }] (op '>>' also for &>>; quotes removed; no /dev/null, no
 *  duplication of a stream). A computed target ($x, $( ), a backtick) is given as redirectTargetsOp reads it. */
function redirectWords(seg) {
  const out = [];
  if (!seg.includes('>')) return out;
  let ws; try { ws = rawWords(seg); } catch { return out; }
  for (let i = 0; i < ws.length; i++) {
    const m = REDIRECT_WORD_RE.exec(ws[i]);
    if (!m || (m[1] === '>' && m[2][0] === '(')) continue;
    const raw = m[2] || ws[++i] || '';
    const computed = /[$`]/.test(raw.replace(/\$'(?:\\[\s\S]|[^'\\])*'/g, ''));
    const c = (computed ? /^(?:'[^']*'|"[^"]*"|[^\s|;&<>'"])+/ : LITERAL_TARGET_RE).exec(raw);
    if (!c) continue;
    let t; try { t = computed ? c[0].replace(/'([^']*)'|"([^"]*)"/g, (q, a, b) => (a ?? b)) : dequote(c[0]); } catch { continue; }
    if (!t || t === '/dev/null' || (computed && CLOSED_STREAM_RE.test(t)) || (m[1] === '>&' && /^(\d+-?|-)$/.test(t))) continue;
    out.push({ op: m[1] === '&>>' ? '>>' : m[1], word: t });
  }
  return out;
}

/** The paths (resolved) a segment appends to that are listed in the allowances' appendFiles, reached only through `>>`, `&>>` or
 *  `tee -a` / `tee --append` (a program of its own, no wrapper): a literal target (no $, backtick, ~, glob, brace, backslash or `..`),
 *  not a link and not behind a linked folder. One entry per such target; empty without the allowance. */
function appendWrites(seg, cwd) {
  const A = ALLOW_CTX;
  if (!A || !A.appendFiles.length) return [];
  const list = new Set(A.appendFiles.filter(f => !appendFileRefusal(f)));
  const out = [];
  const literal = (w) => typeof w === 'string' && w && !/[$`*?[\]{}\\\0\n]/.test(w) && !w.startsWith('~') && !w.split('/').includes('..');
  const plainFile = (p) => !appendFileState(p);
  for (const r of redirectTargetsOp(seg, cwd)) if (r.op === '>>' && literal(r.word) && list.has(r.p) && plainFile(r.p)) out.push(r.p);
  let chain = null;
  try { chain = commandChain(seg); } catch { chain = null; }
  if (chain && chain.length === 1 && chain[0].name === 'tee') {
    let append = false, end = false;
    const files = [];
    for (const a of chain[0].args) {
      if (!end && a === '--') { end = true; continue; }
      if (!end && /^-./.test(a)) { if (a === '--append' || (!a.startsWith('--') && /^-[A-Za-z]*a[A-Za-z]*$/.test(a))) append = true; continue; }
      files.push(a);
    }
    if (append) for (const f of files) {
      if (!literal(f)) continue;
      const p = path.resolve(cwd || HUB_ROOT, f);
      if (list.has(p) && plainFile(p)) out.push(p);
    }
  }
  return out;
}

const LAST_ARG_VERBS = new Set(['cp', 'mv', 'install', 'ln', 'rsync']);
const ALL_ARG_VERBS = new Set(['mkdir', 'touch', 'tee', 'rmdir', 'truncate', 'rm', 'unzip', 'patch']);
const SKIP_FIRST_VERBS = new Set(['chmod', 'chown', 'chgrp']);
const VERB_WORDS = new Set([...LAST_ARG_VERBS, ...ALL_ARG_VERBS, ...SKIP_FIRST_VERBS, 'sed', 'tar', 'git', 'sort', 'dd', 'curl', 'wget']);
const PACKAGE_MANAGERS = new Set(['pip', 'pip3', 'npm', 'pnpm', 'yarn', 'apt', 'apt-get', 'brew', 'uv', 'poetry', 'cargo', 'gem', 'go', 'pipx', 'conda', 'mamba', 'dnf', 'yum', 'zypper', 'snap', 'bun']);

/** Is word i of a segment the command (or a wrapper's command: sudo, env, xargs ...), a word after then / do / else / { / !, or the program of find -exec?
 *  cmdIdx = shell-scan's command word indexes; null when they can't be told (every word then counts). */
function atCommandPosition(ws, cmdIdx, i) {
  if (!cmdIdx || cmdIdx.has(i)) return true;
  return i > 0 && (FLOW_CONTROL_WORDS.has(ws[i - 1]) || /^-(exec|execdir|ok|okdir)$/.test(ws[i - 1]));
}

// verbTargets found a write by a full-path program or a sort -o (1), or one named by an option (2: dd of=, curl -o, wget -O, sed --in-place):
// the segment's reads are judged too, never laxer than the read alone (2: exactly as a segment that only reads)
let NEW_WRITES = 0;
/** curl's arguments as its transfers (--next or -: starts one, and forgets the options before it): [{ dir, outs, remote, urls }].
 *  An option's value is consumed first, so -HAccept:x or -o --next start nothing. */
function curlTransfers(args) {
  const fresh = () => ({ dir: '', outs: [], remote: false, urls: [] });
  const all = [fresh()];
  const cur = () => all[all.length - 1];
  const take = (name, v) => { if (name === '--output' || name === 'o') cur().outs.push(v); else if (name === '--output-dir') cur().dir = v; else if (name === '--url') cur().urls.push(v); };
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === '--next') { all.push(fresh()); continue; }
    if (/^--remote-name(-all)?$/.test(w)) { cur().remote = true; continue; }
    if (/^--./.test(w)) {
      const eq = w.indexOf('='), name = eq < 0 ? w : w.slice(0, eq);
      if (eq >= 0) take(name, w.slice(eq + 1));
      else if (CURL_VALUE_LONG.has(name) || name === '--output-dir' || name === '--url') take(name, args[++i] || '');
      continue;
    }
    if (/^-./.test(w)) {
      for (let k = 1; k < w.length; k++) {
        if (w[k] === ':') all.push(fresh());
        else if (w[k] === 'O') cur().remote = true;
        else if (CURL_VALUE_SHORT.includes(w[k])) { take(w[k], w.slice(k + 1) || args[++i] || ''); break; }
      }
      continue;
    }
    cur().urls.push(w);
  }
  return all;
}
// The computed targets optionTargets found in the segment being read: path as judged -> { folder, rest } (folder: the fixed folder in
// front of the first $ or backtick; null when the target begins with it; own: no folder written, so it is the working folder).
let COMPUTED_OPTION = new Map();
/** The file name each address ends in: 'download' for an unknown one, none for an address without one (wget: index.html). */
function addressNames(urls, none = 'download') {
  return (urls.length ? urls : ['']).map((u) => { const n = u.replace(/[?#].*$/, '').replace(/^[a-z][\w+.-]*:\/\/[^/]*$/i, '').replace(/^.*\//, ''); return !n ? none : /[$`]/.test(n) ? 'download' : n; });
}
/** The files dd, curl or wget write, by their options (args: the words after the program). - is the standard output. */
function optionTargets(prog, args, cwd) {
  const out = [];
  const add = (v) => {
    if (!v || v === '-') return;
    const ps = targetPaths(v, cwd), at = v.search(/[$`]/);
    if (at >= 0) {
      const cut = v.slice(0, at).lastIndexOf('/') + 1;
      const where = at === 0 ? { folder: null } : { folder: cut ? expandPath(v.slice(0, cut), cwd) : path.resolve(cwd || HUB_ROOT), rest: v.slice(cut), own: !cut };
      for (const p of ps) COMPUTED_OPTION.set(p, where);
    }
    out.push(...ps);
  };
  if (prog === 'dd') for (const a of args) { if (/^of=./.test(a)) add(a.slice(3)); }
  else if (prog === 'wget') {
    // -O names the file (and -P is then ignored); -P alone: the last part of each address, in that folder
    const opts = scanOpts(args, { long: [['output-document', 8, 'next'], ['directory-prefix', 11, 'next']], short: { O: 'next', P: 'next' }, takes: WGET_VALUE_SHORT });
    const files = opts.filter(o => o.opt === '-O' || o.opt === '--output-document');
    if (files.length) for (const o of files) add(o.value);
    else for (const o of opts) if (o.value) for (const n of addressNames(args.filter(w => /:\/\//.test(w)), 'index.html')) add(`${o.value}/${n}`);
  }
  else for (const t of curlTransfers(args)) {
    const save = (f) => { if (f && f !== '-') add(t.dir && !path.isAbsolute(f) ? `${t.dir}/${f}` : f); };
    t.outs.forEach(save);
    // -O / --remote-name: the last part of the address, in the working folder (or --output-dir)
    const full = t.urls.filter(u => /:\/\//.test(u)), urls = full.length ? full : t.urls;   // an unlisted option's value (--max-redirs 5) is no address
    if (t.remote) for (const n of addressNames(urls)) save(n);
  }
  return out;
}
/** A target an option names with a variable in it (-o "$d/a.pdf", -o /srv/x/$n) can't be known. It counts as a write when it plainly
 *  names something protected, or when the fixed folder in front of the variable is outside the agent's folders or protected;
 *  otherwise the segment keeps the class it has without it. judge: writeClass for this agent. */
function settledTargets(ps, judge) {
  return ps.flatMap((p) => {
    const c = COMPUTED_OPTION.get(p);
    if (!c || judge(p) === 'admin') return [p];
    if (!c.folder) return [];
    const k = judge(path.join(c.folder, 'file'));
    return k === 'admin' || (k === 'write_outside' && !c.own) ? [`${c.folder.replace(/\/+$/, '')}/${c.rest}`] : [];
  });
}
// the script glued to its option (-es/a/b/, --expression=s/a/b/, --file=f.sed): every plain word is then a file
const sedScriptAttached = (a) => /^-[nrEsuz]*[ef]./.test(a) || /^--(?:e|fi)[a-z-]*=/.test(a);
/** sed -i, -i.bak, -ni, and --in-place[=SUFFIX] (any abbreviation: no other long option of sed starts with an i). */
const isSedInPlace = (a) => /^-[a-zA-Z]*i/.test(a) || (/^--i/.test(a) && '--in-place'.startsWith(a.split('=')[0]));
/** Paths written by the write verbs in seg (verb arguments only). */
function verbTargets(seg, cwd) {
  // words as bash splits them ("."./x is one word ../x), with the quotes removed
  let ws, cmdIdx = null;
  try { const raw = rawWords(seg); ws = raw.map(dequote); try { cmdIdx = new Set(commandIndexes(raw)); } catch { cmdIdx = null; } } catch { ws = words(seg); }
  const out = [];
  let fresh = false;
  for (let i = 0; i < ws.length; i++) {
    // a program run by its full path (/bin/cp) writes like the bare name
    const w = cmdIdx && cmdIdx.has(i) ? path.basename(ws[i]) : ws[i];
    // the rest of the words is copied only for a verb (a chain of 25000 plain words must not cost a copy each)
    if (!VERB_WORDS.has(w)) continue;
    if (w !== ws[i]) { NEW_WRITES = NEW_WRITES || 1; fresh = true; }
    // sort writes only the file its -o / --output names, as the command (or run by busybox)
    if (w === 'sort') {
      if (!atCommandPosition(ws, cmdIdx, i) && !/^(?:.*\/)?(?:busybox|toybox)$/.test(ws[i - 1] || '')) continue;
      for (const o of scanOpts(ws.slice(i + 1), { long: [['output', 1, 'next']], short: { o: 'next' }, takes: 'kStT' })) if (o.value) { NEW_WRITES = NEW_WRITES || 1; fresh = true; out.push(...targetPaths(o.value, cwd)); }
      continue;
    }
    if (w === 'dd' || w === 'curl' || w === 'wget') {
      if (!atCommandPosition(ws, cmdIdx, i) && !/^(?:.*\/)?(?:busybox|toybox)$/.test(ws[i - 1] || '')) continue;
      const t = optionTargets(w, ws.slice(i + 1), cwd);
      if (t.length) { NEW_WRITES = 2; fresh = true; out.push(...t); }
      continue;
    }
    // mv and ln are the verb only as the command (grep mv data/agents.json reads)
    if ((w === 'mv' || w === 'ln') && !atCommandPosition(ws, cmdIdx, i)) continue;
    // `pip install x`, `npm install x`, `apt-get -y install x`: a package manager's subcommand, whose arguments are
    // packages, not files. The folder it runs in is judged instead (npm writes node_modules there); coreutils
    // `install SRC DEST` stays a copy.
    if (w === 'install') {
      let p = i - 1;
      while (p >= 0 && /^-/.test(ws[p])) p--;
      // the manager: a program the segment runs (shell-scan's command words know each wrapper's options: env -i npm
      // install), or a word that is no option's value (uv pip install, eatmydata npm install, python -m pip). Only an
      // option's value is excluded: env -u npm install SRC DEST is coreutils install.
      let progs = [];
      try { progs = commandWords(seg).map(x => path.basename(x.word)); } catch { progs = []; }
      const pm = p >= 0 ? path.basename(ws[p]) : '';
      // A manager name anywhere before install (xvfb-run -a npm install, env -u npm install SRC DEST) is also judged
      // this way: the folder it runs in, every path operand and every --prefix-style value, which covers the copy reading.
      const strict = PACKAGE_MANAGERS.has(pm) && (progs.includes(pm) || p === 0 || !/^-/.test(ws[p - 1]) || ws[p - 1] === '-m');
      const loose = !strict && ws.slice(0, i).some(x => PACKAGE_MANAGERS.has(path.basename(x)));
      if (strict || loose) {
        out.push(cwd);
        // and where it is told to put things: --prefix/--target/--root/... values, and any operand that is a path
        const rest = ws.slice(i + 1);
        for (let j = 0; j < rest.length; j++) {
          const a = rest[j];
          const eq = /^(--prefix|--target|--root|--dir|--global-dir|--install-dir|--path|--modules-folder|-t|-d)=(.+)$/.exec(a);
          if (eq) { out.push(...targetPaths(eq[2], cwd)); continue; }
          if (/^(--prefix|--target|--root|--dir|--global-dir|--install-dir|--path|--modules-folder|-t|-d)$/.test(a) && rest[j + 1]) { out.push(...targetPaths(rest[j + 1], cwd)); j++; continue; }
          if (!/^-/.test(a) && !/^\d*[<>]|^&>/.test(a) && /[/~]|^\.\.?$/.test(a)) out.push(...targetPaths(a, cwd));
        }
        // the copy reading below runs as well (its -t DIR and destination): the manager word may be an option's value or
        // a wrapper's own argument (env -u npm install -t DIR SRC, flock npm install -t DIR SRC); the union only adds
        // targets (pip install requests also judges <folder>/requests, inside the same folder)
      }
    }
    // Redirections are not the verb's arguments (redirectTargets judges a file one writes): 2>&1, >&2, <in, 2> err.log
    // (an operator alone takes the next word with it). `npm install x 2>&1` read 2>&1 as the file install writes.
    let args = [];
    for (let j = i + 1; j < ws.length; j++) {
      if (/^\d*(>>?|>\||>&|<>|<&|<<?<?)$|^&>>?$/.test(ws[j])) { j++; continue; }
      if (/^(\d*(>>?|>\||>&|<>|<&|<)|&>)/.test(ws[j])) continue;
      args.push(ws[j]);
    }
    const nonFlags = (a) => a.filter(x => !/^-/.test(x));
    if (LAST_ARG_VERBS.has(w)) {
      // cp/mv/install/ln -t DIR (also -rt DIR, -tDIR, --target-directory[=]DIR): DIR is where they write
      for (let j = 0; j < args.length; j++) {
        const x = args[j];
        const long = /^--target-directory(?:=(.*))?$/.exec(x);
        if (long && w !== 'rsync') { const d = long[1] !== undefined ? long[1] : args[j + 1]; if (d) out.push(...targetPaths(d, cwd)); continue; }
        const short = /^-[A-Za-z]*?t(.*)$/.exec(x);
        if (short && !x.startsWith('--') && w !== 'rsync') { const d = short[1] || args[j + 1]; if (d) out.push(...targetPaths(d, cwd)); }
      }
      // the operands after brace expansion: bash drops an empty result ({,}), so it can't hide the real destination
      const expanded = nonFlags(args).flatMap((x) => {
        if (!x.includes('{')) return [x];
        let alts = null;
        try { alts = hasBraceExpansion(x) ? braceExpandRaw(x) : [x]; } catch { alts = null; }
        return alts || [x];
      });
      const a = expanded.filter(x => !/^\S+@\S+:/.test(x));
      if (a.length >= 2) out.push(...targetPaths(a[a.length - 1], cwd));
      else if (a.length === 1) out.push(...targetPaths(a[0], cwd));
      break;
    }
    if (ALL_ARG_VERBS.has(w)) { for (const a of nonFlags(args)) out.push(...targetPaths(a, cwd)); break; }
    if (SKIP_FIRST_VERBS.has(w)) { for (const a of nonFlags(args).slice(1)) out.push(...targetPaths(a, cwd)); break; }
    if (w === 'sed' && args.some(isSedInPlace)) { if (!args.some(a => /^-[a-zA-Z]*i/.test(a))) { NEW_WRITES = 2; fresh = true; } const a = nonFlags(args); for (const f of a.slice(args.some(sedScriptAttached) ? 0 : 1)) out.push(...targetPaths(f, cwd)); break; }
    if (w === 'tar' && args.some(a => /^-?[a-zA-Z]*x|^--extract/.test(a))) { const ci = args.indexOf('-C'); if (ci >= 0 && args[ci + 1]) out.push(...targetPaths(args[ci + 1], cwd)); else out.push(cwd); break; }
    if (w === 'git' && /^(clone|worktree|init)$/.test(args[0] || '')) { const a = nonFlags(args.slice(1)).filter(x => !/^(https?:|git@|ssh:)/.test(x) && !/^(add|remove|prune|list)$/.test(x)); if (a.length) out.push(...targetPaths(a[a.length - 1], cwd)); else out.push(cwd); break; }
  }
  return out.filter(p => p && !(fresh && p === '/dev/null'));   // /usr/bin/tee /dev/null, sort -o /dev/null write no file
}

// The terminal and the process's own standard streams are no files to write (like /dev/null, which redirectTargets skips):
// /dev/stdout, /dev/stderr, /dev/tty, /dev/fd/<n> (a stream already open: whatever it points to was judged where it was opened).
const HARMLESS_DEV_RE = /^\/dev\/(stdout|stderr|tty|fd\/\d+)$/;
function pathsIn(seg, cwd, judge = null) {
  COMPUTED_OPTION = new Map();
  const verbs = verbTargets(seg, cwd);
  return [...redirectTargets(seg, cwd), ...(judge && COMPUTED_OPTION.size ? settledTargets(verbs, judge) : verbs)].filter(p => !HARMLESS_DEV_RE.test(p));
}

/** seg with quoted strings blanked, for verb/pattern tests that must not fire on string contents. */
function unquotedText(seg) { return seg.replace(/'[^']*'|"[^"]*"/g, ' '); }

// Quoted strings are data (a grep pattern, an echo, a commit message) unless the segment hands them to an
// interpreter or shell, in which case they are code and the whole text is inspected.
const INTERPRETER_RE = /(^|\s|\|)(bash|sh|zsh|dash|eval|exec|xargs|node\s+-e|node\s+--eval|python3?\s+-c|perl\s+-e|ruby\s+-e|osascript|sudo|env|nohup|timeout|watch|su)\b/;
// Only real CODE interpreters (they run a string as code) get the bare-word rules below. INTERPRETER_RE also lists wrappers (env,
// timeout, nohup, sudo, xargs, exec, watch) that run an ordinary command, so `env -i X=1 node --test test/agent-mail-store.test.js`
// must not be read as code. When in doubt this matches (conservative): anything in the same segment (not crossing | ; &) may sit
// between the program word and the eval flag (options with separate values: node -r x.js -e, python3 -W ignore -c, perl -I lib -e).
// A script argument that merely looks like an eval flag makes the segment count as code, which can only make the classifier stricter.
const CODE_INTERPRETER_RE = new RegExp([
  '(?<![\\w.-])eval(?![\\w-])',
  '(?<![\\w.-])osascript(?![\\w-])',
  '(?<![\\w.-])(?:ba|z|da|k)?sh\\b[^|;&]*?\\s-[A-Za-z]*c(?![\\w-])',                  // bash -c, sh -lc, bash --rcfile /tmp/r -c
  '(?<![\\w.-])node(?:js)?\\b[^|;&]*?\\s(?:-[A-Za-z]*[ep]|--eval|--print)(?![\\w-])',  // node -e, -p, --eval, node -r ./x.js -e
  '(?<![\\w.-])python[\\d.]*\\b[^|;&]*?\\s-[A-Za-z]*c(?![\\w-])',                      // python3 -c, -W ignore -c
  '(?<![\\w.-])perl\\b[^|;&]*?\\s-[A-Za-z]*[eE](?![\\w-])',                          // perl -e, -E, -ne, perl -I lib -e
  '(?<![\\w.-])ruby\\b[^|;&]*?\\s-[A-Za-z]*e(?![\\w-])',
  '(?<![\\w.-])su\\b[^|;&]*?\\s-[A-Za-z]*c(?![\\w-])',
  '(?<![\\w.-])(?:pwsh|powershell)\\b[^|;&]*?\\s-(?:[cC]|[cC]ommand)(?![\\w-])',
].join('|'));
const MAIL_LIB_RE = /\b(smtplib|nodemailer|Net::SMTP|net\/smtp)\b/;
// Interpreter code is arbitrary code (process.kill, os.kill, a mail call, a "nc" in a subprocess list), so there the old bare-word
// rule stays; shell words outside interpreters use shellWordRe (DESTROY_RE / SEND_RE).
const INTERPRETER_DESTROY_RE = [/\b(kill|pkill|killall)\b/];
const INTERPRETER_SEND_RE = [/\b(sendmail|mail|mailx|mutt|msmtp|swaks)\b/, /\b(nc|ncat|netcat|socat|telnet)\b/, /\btelegram/i];
const INTERPRETER_SEND_RULE = ['send-mail', 'raw-network', 'raw-network'];
// `node -e 'const nc = new Set(); nc.has(1)'`: the script's own name, not the program. Only one whole quoted code argument of node or
// python is read, and only when nothing in it can start a program; the text pieces (strings, comments, patterns) are set apart first.
const NAME_WORDS = 'sendmail|mail|mailx|mutt|msmtp|swaks|nc|ncat|netcat|socat|telnet';
const CODE_ARG_RE = /^([^'"`$\\|;&<>()#]*?(?<![\w.-])(node|nodejs|python[\d.]*)(?:\s+-[\w=-]+)*?\s+(?:-[pe]|-pe|--eval|--print|-c)\s+)(?:'([^']*)'|"([^"\\$`]*)")(?=\s|$)/;
const STARTS_PROGRAM_RE = /child_process|\bbinding\b|(?<![.\w$])exec\b|\bexec(?:File|Sync|a|v|l)|[sS]pawn|\bfork|subprocess|[pP]open|\bsystem\b|\bpty\b|\bsh\b|plumbum|\bzx\b|shelljs|\bBun\b|\bDeno\b|\beval\b|\bFunction\b|\bconstructor\b|__builtins__|\bbuiltins\b|__import__|importlib|getattr/;
const JS_TEXT_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|(?<=(?:^|[=(,:[!&|?{};+>\n]|\b(?:return|typeof|instanceof|case|of|in|do|else|void|await|yield|delete|throw|new))\s*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/g;
const PY_TEXT_RE = /#[^\n]*|'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"/g;
/** The segment with the script's own variables and properties that are named like a mail or network program renamed (nc -> v_nc);
 *  unchanged as soon as one such word is anything else (in a text, called without a declaration, imported) or can't be told. */
function ownNamesOut(s) {
  const m = CODE_ARG_RE.exec(s), word = new RegExp(`\\b(?:${NAME_WORDS})\\b`, 'g');
  const src = m && (m[3] !== undefined ? m[3] : m[4]), js = m && m[2].startsWith('node');
  if (!src || src.length > 20000 || src.search(word) < 0 || STARTS_PROGRAM_RE.test(src)) return s;   // a very long script: as before, and fast
  const texts = src.match(js ? JS_TEXT_RE : PY_TEXT_RE) || [];
  if (texts.some(t => t.search(word) >= 0 || (t[0] === '`' && t.includes('${')))) return s;
  const code = src.replace(js ? JS_TEXT_RE : PY_TEXT_RE, t => '\u0001'.repeat(t.length));
  if (/['"`\\]/.test(code) || (js && /[^\w$\]\u0001\s]\s*\//.test(code))) return s;   // a quote left over, or a / that may open a pattern
  const declared = (w) => (js
    ? [`\\b(?:const|let|var)\\s+${w}\\b`, `(?<![.\\w$])${w}\\s*=(?![=>])`, `(?<![.\\w$])${w}\\s*=>`, `\\bfunction\\b[\\w$\\s*]*\\([\\w$\\s,]*(?<![\\w$])${w}\\b`, `\\([\\w$\\s,]*(?<![\\w$])${w}\\b[\\w$\\s,]*\\)\\s*=>`]
    : [`(?<![.\\w])${w}\\s*=(?!=)`, `\\bfor\\s(?:(?!\\bin\\b)[\\w\\s,()])*\\b${w}\\b(?:(?!\\bin\\b)[\\w\\s,()])*\\bin\\b`, `\\bas\\s+${w}\\b`, `\\b(?:def\\s+\\w+\\s*\\(|lambda\\b)[\\w\\s,]*\\b${w}\\b`]).some(p => new RegExp(p).test(code));
  for (const h of code.matchAll(word)) {
    const raw = code.slice(0, h.index), before = raw.trimEnd(), after = code.slice(h.index + h[0].length);
    if (/[$@]$/.test(raw) || /^[$]/.test(after) || /\b(?:import|from)\b(?:[^\n;]*|[^\n;({]*[({][^;)}]*)$/.test(raw)) return s;
    // a property counts as the script's data only: x.mail(...), x.mail.a?.b(...), x.mail[k](...) and x.mail.send may be a mail client
    const prop = /(?<!\.\.)\.$/.test(before) ? !/^(?:\s*(?:\?\.|\.)\s*[\w$]+|\s*(?:\?\.\s*)?\[[^\]]*\]|\s*\])*\s*(?:\?\.\s*)?\(|^\s*\??\.\s*send/i.test(after) : js && /[{,]$/.test(before) && /^\s*:/.test(after);
    if (!prop && (before.endsWith('.') && !before.endsWith('...') || !declared(h[0]))) return s;
  }
  let out = '', at = 0;
  for (const h of code.matchAll(word)) { out += src.slice(at, h.index) + 'v_' + h[0]; at = h.index + h[0].length; }
  const from = m[0].length - 1 - src.length;
  return s.slice(0, from) + out + src.slice(at) + s.slice(from + src.length);
}
// ── "kill" as a word in a text ───────────────────────────────────────────────────────────────────────────────────────
// Two allowances, for a command the lexer read with confidence. Both list what is known to be harmless; anything else is judged as before.
//   1. inertBodies: a quoted heredoc body in a command whose every program only writes, reads or lists files, so nothing in it runs the body.
//   2. killTextsOut: `node -e` / `python3 -c` code with the word in a comment or a string only, and nothing but plain data work around it.
const INERT_PROGS = new Set(['cat', 'tee', 'echo', 'printf', 'mkdir', 'ls', 'cd', 'pwd', 'wc', 'head', 'tail', 'touch', 'chmod', 'true', 'false', 'test', '[', 'stat', 'sha256sum', 'md5sum', 'date', 'diff', 'cmp', 'grep', 'sleep']);
const STEERING_NAME_RE = /PATH|ENV|OPTIONS|^LD_|^IFS$|^BASH|^PS\d|^PROMPT|^SHELL|^PYTHON|^NODE/i;   // a variable that changes which program runs or what it loads
/** The program names of a segment, or null when one can't be told. */
function plainPrograms(seg) {
  const ws = rawWords(seg), at = commandIndexes(ws);
  if (!at.length) return ws.every(w => /^[A-Za-z_]\w*=/.test(w)) ? [] : null;   // only assignments
  const out = at.map(k => (/^[\w./[-]+$/.test(ws[k]) ? ws[k] : null));
  return out.includes(null) ? null : out;
}
// Programs that may stand next to a body that node or python runs from its file (writtenForNode). Each only reads, writes or counts: none
// starts another program with the options let through here.
const FILE_PROGS = new Set([...[...INERT_PROGS].filter(p => p !== 'tee'), 'for', 'done', 'fi', 'read', 'cut', 'tr', 'uniq', 'seq', 'sort', 'basename', 'dirname', 'realpath', 'readlink', 'jq', 'du', 'df', 'rg', 'sed', 'awk']);
const SCRIPT_FILE_RE = /\.(?:[cm]?js|ts|py)$/, DATA_FILE_RE = /\.(?:[cm]?js|ts|py|json|md|txt|html|css|csv)$/;
const NODE_NAME_RE = /^(?:node|nodejs|python3?)$/;
/** Whether a program of FILE_PROGS has an option or script word in this segment that could start a program. */
function startsMore(prog, seg) {
  if (prog === 'sort') return /--comp|\s-[A-Za-z]*o|--output/.test(seg);
  if (prog === 'rg') return /--(?:pre|hostname-bin|search-zip)|\s-[A-Za-z]*z/.test(seg);
  if (prog === 'awk') return /system|getline|[|@]|\s-[^F\s]|--/.test(seg) || /print[^;}]*>/.test(seg);
  if (prog === 'sed') {   // only s/a/b/g and line numbers with p, d or q
    const ws = rawWords(seg).map(w => { try { return dequote(w); } catch { return '?'; } });
    const at = ws.indexOf('sed');
    const script = at < 0 ? null : ws.slice(at + 1).find(w => !/^-[nEr]+$/.test(w));
    return !script || !/^(?:s([/|#,])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gp\d]*|\d+(?:,(?:\d+|\$))?[pdq])$/.test(script) || ws.slice(at + 1).some(w => /^--|^-[^nEr]/.test(w));
  }
  return false;
}
const BROWSER_RE = /^(?:google-chrome(?:-stable)?|chromium(?:-browser)?)$/;
const BROWSER_ARG_RE = /^(?:--(?:headless(?:=new|=old)?|disable-gpu|no-sandbox|hide-scrollbars|mute-audio|no-first-run|(?:screenshot|print-to-pdf|window-size|virtual-time-budget|force-device-scale-factor|user-data-dir|default-background-color|timeout)=[^\s]*)|(?:https?|file):\/\/[^\s]*|\/[^\s]*\.html?)$/;
/** Where in the command's flow the segment k stands when it surely runs there: first in its line, or after && behind nothing but cd and mkdir;
 *  not in a pipe, a group, the background, a loop or a condition. -1 when that isn't so. */
function surelyRunsAt(flow, k) {
  const e = flow.findIndex(ev => ev.seg === k);
  if (e < 0 || flow.slice(0, e).some(ev => ev.op === '(' || (ev.seg !== undefined && FLOW_CONTROL_WORDS.has((/^\s*([^\s;]*)/.exec(String(ev.raw)) || [])[1])))) return -1;
  if (flow[e + 1] && !/^(?:[;\n]|&&)$/.test(flow[e + 1].op || '')) return -1;
  for (let i = e - 1; i >= 0 && !/^[;\n]$/.test(flow[i].op || ''); i -= 2) {
    if (flow[i].op !== '&&' || !flow[i - 1] || !/^\s*(?:cd|mkdir)\s/.test(String(flow[i - 1].raw))) return -1;
  }
  return e;
}
/** The place of the command's quoted heredoc bodies when each only goes into a file (cat > f, tee f), and nothing but node or python, called with
 *  the name of such a file, can run one. The bodies themselves name no way to start or end a program. track: trackFolders of the command. */
function writtenForNode(text, scan, at, track) {
  const segs = scan.segments, deq = (w) => { try { return dequote(w); } catch { return ''; } };
  const moves = segs.map((g, k) => (/(?:^|\s)(?:cd|pushd|popd)(?:\s|$)/.test(g) ? k : -1)).filter(k => k >= 0);
  // every place a name can mean where its segment runs: null when that can't be told
  const placesOf = (k, w) => {
    const worlds = track && track.ctx && track.ctx.get(k);
    const out = new Set();
    for (const x of worlds && worlds.length ? worlds : [null]) {
      const n = deq(x ? substituteVars(w, x.vars) : w);
      if (!n || /[`*?[{(~]/.test(n) || n.includes('$')) return null;
      if (!path.isAbsolute(n) && !x && moves.length) return null;
      out.add(path.resolve(x ? x.cwd : '/', n));
    }
    return out;
  };
  const flow = Array.isArray(scan.flow) ? scan.flow : [];
  const written = new Map(); let first = -1, unsure = false;   // place -> where in the flow it is written first
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k];
    if (!seg.includes('<<')) continue;
    const ws = rawWords(seg), prog = plainPrograms(seg);
    if (!prog || prog.length !== 1 || !/^(?:cat|tee)$/.test(prog[0]) || ws[0] !== prog[0]) return false;
    const rest = seg.replace(/<<-?\s*[^\s;&|<>]+/, ' ').replace(/(?<=^tee\b.*)>\s*\/dev\/null\b/, ' ').trim();   // the command without its heredoc
    const m = (prog[0] === 'cat' ? /^cat\s*>\s*([^\s;&|<>]+)$/ : /^tee\s+([^\s;&|<>-][^\s;&|<>]*)$/).exec(rest);
    const at2 = m && placesOf(k, m[1]);
    if (!at2 || [...at2].some(p => !DATA_FILE_RE.test(p))) return false;
    const when = surelyRunsAt(flow, k);
    if (when < 0) return false;
    if (first < 0) first = k;
    if (at2.size > 1) unsure = true;   // a cd before it may have failed
    for (const p of at2) if (!written.has(p)) written.set(p, when);
  }
  if (!written.size || (unsure && moves.some(k => k > first))) return false;
  const names = new Set([...written.keys()].map(p => path.basename(p)));
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k];
    if (seg.includes('<<')) continue;
    const ps = plainPrograms(seg);
    if (!ps) return false;
    for (const p of ps) {
      const raw = rawWords(seg), ws = raw.map(deq), i = ws.indexOf(p);
      if (NODE_NAME_RE.test(p)) {
        const runs = ps.length === 1 && raw[i + 1] ? placesOf(k, raw[i + 1]) : null;   // no option before the file
        const when = flow.findIndex(ev => ev.seg === k);   // after the file is written
        if (!runs || [...runs].some(f => !written.has(f) || written.get(f) >= when || !SCRIPT_FILE_RE.test(f))) return false;
      } else if (BROWSER_RE.test(p)) {
        if (!seg.replace(/\s\d?>&\d|\s\d?>\s*\/dev\/null\b/g, ' ').trim().split(/\s+/).slice(1).every(w => BROWSER_ARG_RE.test(w.replace(/["']/g, '')))) return false;
        if ([...names].some(n => seg.includes(n))) return false;
      } else if (!FILE_PROGS.has(p) || startsMore(p, seg)) return false;
    }
    // nothing puts another text in the place of a written script
    for (const m of seg.matchAll(/>{1,2}\|?\s*([^\s;&|<>]+)/g)) { const n = deq(m[1]); if (/[$`*?[{(]/.test(n) || names.has(path.basename(n))) return false; }
  }
  return at.every(([a, b]) => { const body = text.slice(a, b); return !STARTS_PROGRAM_RE.test(body) && !ENDS_PROGRAM_RE.test(body); });
}
// a "kill" used as code: a property, a call, a member in brackets or a name taken out of an object; and a computed member of process or os
const ENDS_PROGRAM_RE = /\.\s*(?:_?kill|pkill|killpg)\b|\b(?:_?kill|killpg)\s*[(:=]|\[\s*(['"`])(?:_?kill|killpg)\1|[{,]\s*(?:_?kill|killpg)\s*[,}]|\b(?:process|os|signal|globalThis|global)\s*(?:\?\.\s*)?\[|\bsignal\b|\bimport\s+\*|\bfrom\s+(?:os|signal|posix)\b|\bposix\b|\bcluster\b|\bworker_threads\b|\bctypes\b|\bffi\b|\bpsutil\b|\bvars\s*\(|\bglobals\s*\(|\bReflect\b|=\s*(?:process|os|globalThis|global)\s*(?:[;,)\n]|$)/;
/** trackFolders for the part of the command before its first loop or condition (it follows none): what stands later has no known folder. */
function trackBeforeLoops(scan, cwd, o) {
  const flow = Array.isArray(scan.flow) ? scan.flow : [];
  const at = flow.findIndex(ev => ev.seg !== undefined && FLOW_CONTROL_WORDS.has((/^\s*([^\s;]*)/.exec(String(ev.raw)) || [])[1]));
  if (at < 1 || !/^(?:[;\n]|&&)$/.test(flow[at - 1].op || '')) return null;
  try { return trackFolders({ ...scan, flow: flow.slice(0, at) }, cwd, o); } catch { return null; }
}
/** The places of the command's quoted heredoc bodies when nothing in the command can run them as shell text, else null. */
function inertBodies(text, scan, track = null) {
  if (!scan.ok || !text.includes('<<')) return null;
  const at = quotedBodies(text);
  if (!at || !at.length) return null;
  let outside = '', pos = 0;
  for (const [a, b] of at) { outside += text.slice(pos, a); pos = b; }
  outside += text.slice(pos);
  if ([...(scan.assigned || [])].some(n => STEERING_NAME_RE.test(String(n)))) return null;
  if (/\w\s*\(\s*\)|\bfunction\b/.test(outside)) return null;   // a name may stand for something else
  const only = !/[()`]/.test(outside) && scan.segments.every(seg => { const ps = plainPrograms(seg); return ps && ps.every(p => INERT_PROGS.has(p)); });
  return only || writtenForNode(text, scan, at, track) ? at : null;
}

const KILL_WORDS_RE = /killall5|killall|pkill|kill/g;
// the whole segment: node or python by its plain name, one quoted code argument, then only plain words and redirections (no further option)
const KILL_CODE_RE = /^\s*(node|nodejs|python3?)\s+(?:-e|-p|-pe|--eval|--print|-c)\s+(?:'([^']*)'|"([^"\\$`]*)")((?:\s+(?:\d?>&\d|\d?>{1,2}\s*[\w./~+-]+|[\w./~+][\w./~+:=,-]*))*)\s*$/;
const wordSet = (s) => new Set(s.split(/\s+/));
const JS_KEYWORDS = wordSet('const let var function return if else for of in do while break continue switch case default try catch finally throw new typeof instanceof void delete true false null undefined NaN Infinity');
const JS_GLOBALS = wordSet('Math Number String Boolean Date Map Set Array parseInt parseFloat isNaN isFinite');
const JS_FORMS = {   // a name that may only stand in one of these forms
  console: /^\.(?:log|error|warn|info|table)\s*\(/, JSON: /^\.(?:parse|stringify)\s*\(/, Object: /^\.(?:keys|values|entries|fromEntries|assign|freeze)\s*\(/,
  process: /^\.(?:argv\b(?!\s*=)|stdout\.write\s*\(|exit\s*\(|cwd\s*\(|env\.\w+)/,
};
const JS_MODULES = {
  fs: /^\.(?:readFileSync|existsSync|readdirSync|statSync|lstatSync)\s*\(/, path: /^\.(?:join|resolve|basename|dirname|extname|relative|normalize)\s*\(/,
};
const JS_NEVER_RE = /(?<![\w$])(?:globalThis|global|root|module|exports|eval|Function|Reflect|Proxy|import|with|class|super|constructor|prototype|caller|callee|arguments|this|mainModule|getPrototypeOf|require)(?![\w$])|__/;
const PY_KEYWORDS = wordSet('and or not if elif else for in while break continue pass return def lambda is None True False try except finally raise as with del assert import');
const PY_GLOBALS = wordSet('print len range sorted reversed enumerate zip map filter sum min max abs round int float str bool list dict set tuple repr any all isinstance ord chr hex input next iter Exception ValueError KeyError');
const PY_MODULES = {
  json: /^\.(?:load|loads|dumps)\s*\(/, re: /^\.(?:sub|findall|search|match|fullmatch|split|escape|compile|finditer)\s*\(|^\.[A-Z]+\b/, math: /^\.[a-z]\w*/,
  sys: /^\.(?:argv\b(?!\s*=)|stdin\b(?!\s*=)|stdout\.write\s*\(|exit\s*\()/, os: /^\.(?:path\.(?:join|exists|basename|dirname|isfile|isdir|getsize|abspath|splitext)\s*\(|getcwd\s*\(|listdir\s*\(|environ\.get\s*\()/,
};
const PY_ATTRS = wordSet('get items keys values append extend add pop insert strip lstrip rstrip split rsplit splitlines join replace startswith endswith lower upper title format count find index sort reverse copy update setdefault read readline readlines close group groups start end isdigit isalpha zfill ljust rjust center encode decode');

/** The code with its strings, comments and (JS) patterns blanked, and those pieces; null when the split can't be trusted. */
function splitCodeTexts(src, js) {
  // a character that ends a line or is dropped in one reading and not in the other; HTML-like comments; code points a name may be folded from
  if (/[^\n\t\x20-\x7e]/.test(src.replace(/[\u00a1-\u024f\u2010-\u2027\u2030-\u205e\u2190-\u2bff]|[\ud83c-\ud83e][\udc00-\udfff]/g, '')) || (js && /<!--|-->/.test(src))) return null;
  const texts = [];
  const code = src.replace(js ? JS_TEXT_RE : PY_TEXT_RE, (t, at) => { texts.push({ t, at }); return '\u0001' + '\u0002'.repeat(t.length - 1); });
  if (/[^\n\t\x01\x02\x20-\x7e]|['"`\\]/.test(code) || (js && !onlyDivisions(code))) return null;   // a quote left over, a pattern not seen as one
  for (const { t, at } of texts) {
    const before = code.slice(0, at);
    if (js && t[0] === '`' && t.includes('${')) return null;
    if (js && t[0] === '/' && !/^\/[/*]/.test(t)) {   // a pattern: only where no division can stand, and none that another reading would end elsewhere
      if (!/[(,=:[!&|?]\s*$/.test(before) || /\[[^\]]*\[|v[a-z]*$/.test(t) || t.search(KILL_WORDS_RE) >= 0) return null;
    }
    if (!js && t[0] !== '#' && /\w$/.test(before) && !/(?<!\w)(?:[rRbBuU]|[rR][bB]|[bB][rR])$/.test(before)) return null;   // f'...' holds code
  }
  return { code, texts };
}
/** The names a const / let / var list declares, from its first name on: `a = f(1, 2), b = () => {...}, c`. Ends where the statement surely may end. */
function listedNames(c, from) {
  const out = []; let depth = 0, want = true;
  for (let i = from; i < c.length; i++) {
    const ch = c[i];
    if (want) { const m = /^\s*([A-Za-z_$][\w$]*)/.exec(c.slice(i, i + 200)); if (m) { out.push(m[1]); i += m[0].length - 1; } want = false; if (m) continue; }
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) { if (--depth < 0) break; }
    else if (depth) continue;
    else if (ch === ';') break;
    else if (ch === ',') want = true;
    else if (ch === '\n') {   // the statement goes on only where no line break can end it
      const prev = c.slice(from, i).trimEnd(), next = c.slice(i).trimStart();
      if (!(/(?:[=*&|?:<>,]|(?<!\+)\+|(?<!-)-)$/.test(prev) || /^(?:[,?:.*&|=<>]|\+(?!\+)|-(?!-))/.test(next))) break;
    } else if (/\s/.test(ch) && /^\s+(?:of|in)\s/.test(c.slice(i, i + 8))) break;
  }
  return out;
}
/** Whether every / in JS code (texts blanked) is surely a division: after a number, a name, a ] or the ) of a value. */
function onlyDivisions(code) {
  for (const m of code.matchAll(/\//g)) {
    const prev = code.slice(0, m.index).trimEnd(), last = prev[prev.length - 1] || '';
    if (last === ']') continue;
    if (/[\w$]/.test(last)) { const w = /(\.\s*)?([\w$]+)$/.exec(prev); if (w && !w[1] && !JS_KEYWORDS.has(w[2]) && w[2] !== 'yield' && w[2] !== 'await') continue; return false; }
    if (last !== ')') return false;
    let d = 0, k = prev.length - 1;
    for (; k >= 0; k--) { if (prev[k] === ')') d++; else if (prev[k] === '(' && --d === 0) break; }
    if (k < 0 || /\b(?:if|while|for|with)\s*$/.test(prev.slice(0, k))) return false;
  }
  return true;
}
/** Whether JS code (texts blanked) is only data work: every name declared in it or known, no computed property but a number. */
function plainJs(code, texts) {
  const mods = {};
  const textAt = new Map(texts.map(x => [x.at, x.t]));
  let ok = true;
  // const fs = require("fs"): the name stands for that module; require("fs").readFileSync( may stand in line
  let c = code.replace(/(?:\b(const|let|var)\s+([A-Za-z_]\w*)\s*=\s*)?(?<![\w$.])require\s*\(\s*(\x01\x02*)\s*\)/g, (m, decl, name, t, at) => {
    const lit = /^(['"])(?:node:)?(fs|path)\1$/.exec(textAt.get(at + m.indexOf('\u0001')) || '');
    if (!lit) { ok = false; return m; }
    if (name) { if (mods[name]) ok = false; mods[name] = JS_MODULES[lit[2]]; return ' '.repeat(m.length); }
    if (!JS_MODULES[lit[2]].test(code.slice(at + m.length))) ok = false;
    return '0'.padEnd(m.length);
  });
  if (!ok || JS_NEVER_RE.test(c)) return false;
  c = c.replace(/[\x01\x02]+/g, m => '0'.padEnd(m.length));   // a text: a plain value from here on
  // x[...] with anything but a number, and { [k]: v }
  for (const m of c.matchAll(/\[/g)) {
    const prev = c.slice(0, m.index).trimEnd();
    const word = (/(?<![.\w$])[\w$]+$/.exec(prev) || [''])[0];   // a keyword, not a property that carries its name
    if ((/[\w$)\]}.]$/.test(prev) && (!JS_KEYWORDS.has(word) || /^(?:true|false|null|undefined|NaN|Infinity)$/.test(word))) && !/^\[\s*\d+\s*\]/.test(c.slice(m.index))) return false;
  }
  if (/\]\s*[:(]/.test(c)) return false;
  const declared = new Set();
  for (const m of c.matchAll(/(?<![.\w$])function\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  for (const m of c.matchAll(/(?<![.\w$])(?:const|let|var)\s+/g)) for (const n of listedNames(c, m.index + m[0].length)) declared.add(n);
  for (const m of c.matchAll(/\b(?:const|let|var)\s*[[{]([\w$\s,]*)[\]}]\s*(?:=|of\b)/g)) for (const n of m[1].split(',')) declared.add(n.trim());
  for (const m of c.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/g)) declared.add(m[1]);
  for (const m of c.matchAll(/\(([\w$\s,[\]=]*)\)\s*(?:=>|\{)/g)) if (!/\b(?:if|while|for|switch|catch)\s*$/.test(c.slice(0, m.index))) for (const n of m[1].split(/[,[\]]/)) declared.add(n.split('=')[0].trim());
  for (const m of c.matchAll(/\bcatch\s*\(\s*([\w$]+)\s*\)/g)) declared.add(m[1]);
  for (const m of c.matchAll(/(?<![\w$])[A-Za-z_$][\w$]*/g)) {
    const w = m[0], before = c.slice(0, m.index).trimEnd(), after = c.slice(m.index + w.length);
    if (/(?<!\.\.)\.$/.test(before)) continue;   // a property: its object is judged where it stands
    if (mods[w]) { if (!mods[w].test(after)) return false; continue; }
    if (Object.prototype.hasOwnProperty.call(JS_FORMS, w)) { if (!JS_FORMS[w].test(after)) return false; continue; }
    if (/^\s*:/.test(after) && /[{,]$/.test(before)) continue;   // a key
    if (!JS_KEYWORDS.has(w) && !JS_GLOBALS.has(w) && !declared.has(w)) return false;
  }
  // none of the guarded names is taken over by the code
  return ![...declared].some(n => mods[n] || JS_FORMS[n] || n === 'require');
}
/** The same for Python: every attribute, too, is a known one of texts, lists and dictionaries. */
function plainPy(code) {
  const c = code.replace(/[\x01\x02]+/g, m => '0'.padEnd(m.length));
  if (/__|[@\\]|:=/.test(c) || /\bfrom\b|\bclass\b/.test(c)) return false;
  const mods = new Set();
  for (const m of c.matchAll(/\bimport\b([^\n;]*)/g)) for (const n of m[1].split(',')) { if (!Object.prototype.hasOwnProperty.call(PY_MODULES, n.trim())) return false; mods.add(n.trim()); }
  const rest = c.replace(/\bimport\b[^\n;]*/g, m => ' '.repeat(m.length));
  const declared = new Set();
  for (const m of rest.matchAll(/(?<![\w.])([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*=(?!=)/g)) for (const n of m[1].split(',')) declared.add(n.trim());
  for (const m of rest.matchAll(/\bfor\s+([\w\s,()]*?)\s+in\b/g)) for (const n of m[1].split(/[\s,()]+/)) declared.add(n);
  for (const m of rest.matchAll(/\bas\s+([A-Za-z_]\w*)/g)) declared.add(m[1]);
  for (const m of rest.matchAll(/\b(?:def\s+([A-Za-z_]\w*)\s*\(([\w\s,]*)\)|lambda\b([\w\s,]*)):/g)) for (const n of `${m[1] || ''},${m[2] || ''},${m[3] || ''}`.split(',')) if (n.trim()) declared.add(n.trim());
  for (const m of rest.matchAll(/(?<!\w)[A-Za-z_]\w*/g)) {
    const w = m[0], before = rest.slice(0, m.index).trimEnd(), after = rest.slice(m.index + w.length);
    if (before.endsWith('.')) {
      const root = (/(?<![\w.)\]])([A-Za-z_]\w*)(?:\s*\.\s*\w+)*\s*\.$/.exec(before) || [])[1];
      if (root && mods.has(root)) continue;   // judged with its module
      if (!PY_ATTRS.has(w)) return false;
      continue;
    }
    if (mods.has(w)) { if (!PY_MODULES[w].test(after)) return false; continue; }
    if (w === 'open') { if (!/^\s*\([^,()]*\)/.test(after)) return false; continue; }   // one argument: for reading
    if (/^(?:[rRbBuU]|[rR][bB]|[bB][rR])$/.test(w) && /^0/.test(after)) continue;   // the prefix of a text
    if (!PY_KEYWORDS.has(w) && !PY_GLOBALS.has(w) && !declared.has(w)) return false;
  }
  return ![...declared].some(n => mods.has(n) || Object.prototype.hasOwnProperty.call(PY_MODULES, n) || n === 'open' || PY_GLOBALS.has(n));
}
/** The one code argument of a node / python segment whose code only works on data: { from, src }, else null. A "kill" in it is in a text. */
function plainCode(s) {
  const m = KILL_CODE_RE.exec(s);
  const src = m && (m[2] !== undefined ? m[2] : m[3]), js = m && m[1].startsWith('node');
  if (!src || src.length > 20000 || STARTS_PROGRAM_RE.test(src)) return null;
  const from = s.indexOf(src, s.search(/['"]/) + 1);
  if ((js ? /\s-c\s/ : /\s-(?:e|p|pe|-eval|-print)\s/).test(s.slice(0, from))) return null;
  const sp = splitCodeTexts(src, js);
  return sp && sp.code.search(KILL_WORDS_RE) < 0 && (js ? plainJs(sp.code, sp.texts) : plainPy(sp.code)) ? { from, src } : null;
}
/** The segment with "kill" (pkill, killall) taken out of the strings and comments of its code when that code is plain data work; else unchanged. */
function killTextsOut(s) {
  const p = s.search(KILL_WORDS_RE) < 0 ? null : plainCode(s);
  return p ? s.slice(0, p.from) + p.src.replace(KILL_WORDS_RE, w => '_'.repeat(w.length)) + s.slice(p.from + p.src.length) : s;
}
let KILL_TEXT_OK = false;   // set for the judgement of one command: killTextsCount
/** Whether a "kill" in a text of the command's node / python code can stay a text: nothing else in the command runs or stores anything. */
function killTextsCount(text, scan) {
  if (!scan.ok || text.search(KILL_WORDS_RE) < 0 || text.includes('<<') || [...(scan.assigned || [])].length) return false;
  let code = 0;
  for (const seg of scan.segments) {
    if (KILL_CODE_RE.test(seg)) { if (!plainCode(seg)) return false; code++; continue; }   // a second script must be as harmless
    const ps = plainPrograms(seg);
    if (!ps || !ps.length || ps.some(p => !INERT_PROGS.has(p) || p === 'tee' || p === 'touch' || p === 'chmod')) return false;
    if (/[<>()`$]/.test(unquotedText(seg).replace(/\s\d?>&\d|\s\d?>\s*\/dev\/null\b/g, ''))) return false;   // nothing is written for the code to load
  }
  return code > 0 && !/[()`]/.test(unquotedText(text));
}

/** The rule name of a write class (write_inside has none). */
function ruleOfWrite(cls) { return cls === 'write_outside' ? 'write-outside' : cls === 'admin' ? 'protected-write' : null; }
function codeText(s) { return INTERPRETER_RE.test(s) ? s : unquotedText(s); }

// ── Quoted literal arguments of printf / echo are data (word mode only) ──────────────────────────────────────────────
// `printf '%s\n' '- note: machine reboot at 09:55' >> notes.md` writes a text; the words in it are not commands. In word mode
// (by-action reading off) the quoted literal arguments of a printf / echo segment are left out of the text the word rules read,
// when the WHOLE command is plainly data: no pipe anywhere, no shell, interpreter or wrapper program, no $( ), backtick, process
// substitution, heredoc, backslash, parenthesis or brace. Unquoted words and every other segment are judged as before; redirect
// targets are never taken out (they are judged as writes). DATA_OK is set by classifyCommandIn around the judgement of a command
// the lexer read with confidence, never for the unread-command fallback.
let DATA_OK = false;
// The text is skipped ONLY when every segment's program is on this short allow-list (a file written by printf and then run by any
// other program, a script, make, npm, $SHELL ..., keeps meeting the word rules).
const DATA_ALLOW_PROGS = new Set(['printf', 'echo', 'cat', 'tail', 'head', 'wc', 'ls', 'true', 'test', '[', 'date', 'mkdir', 'touch']);
const DATA_PRINT_PROGS = new Set(['printf', 'echo']);
let DATA_READ = false;   // word mode, command read with confidence, but not plain data: the quoted text of every printf / echo segment counts
/** Whether the command has a way to put text into a file: an unquoted > or a writer program (so a text that is only printed or piped to a reader stays data). */
function writesSomething(text) {
  const u = unquotedText(String(text || ''));
  return />/.test(u) || /(?:^|[\s;&|({])(?:tee|dd|install|cp|mv|sed|awk|ed|ex|vi|vim|python3?|perl|ruby|node)(?![\w.-])/.test(u);
}
/** Whether the segment is a printf / echo (any output: a file, a pipe, a group). */
function isPrintSegment(s) {
  let ws; try { ws = rawWords(String(s).replace(/^[\s({!]+/, '')); } catch { return false; }
  let k = 0;
  if (ws[0] === 'builtin') k = 1;
  const p = ws[k] === undefined ? '' : ws[k].replace(/^\/(?:usr\/)?bin\//, '');
  return DATA_PRINT_PROGS.has(p);
}
/** Whether the program word of a segment is a plain, unquoted name on the allow-list. */
function isDataAllowedSegment(ws) {
  let k = 0;
  if (ws[0] === 'builtin') k = 1;
  const p = ws[k];
  if (p === undefined) return true;   // an empty segment
  if (k === 0 && /^\/(?:usr\/)?bin\/(?:printf|echo)$/.test(p)) return true;   // the two system copies of the print programs
  if (/[\/$.'"]/.test(p[0]) || p.includes('/')) return false;
  if (p === 'git' && k === 0) return gitReadOnlyWords(ws.slice(1));
  if (k === 0 && GREP_PROGS.has(p)) return grepPlainWords(ws.slice(1));
  return DATA_ALLOW_PROGS.has(p);
}
// Read-only git subcommands may stand in a data command (printf 'x' >> n.md && git status): no option that moves the repository,
// loads a configuration or a program (-c, -C, --exec-path, --git-dir, --work-tree, --config-env, --upload-pack, -x), no pager,
// no output file; branch only lists.
const GIT_RO_SUBS = new Set(['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files']);
const GIT_REFUSED_LONG = ['output', 'ext-diff', 'textconv', 'exec-path', 'git-dir', 'work-tree', 'config-env', 'upload-pack', 'receive-pack', 'paginate', 'pager', 'no-pager', 'open-files-in-pager'];
function gitReadOnlyWords(rest) {
  const args = [];
  for (let i = 0; i < rest.length; i++) {
    if (/^\d*[<>]+&?$|^&>>?$/.test(rest[i])) { i++; continue; }
    if (/^(\d*[<>]|&>)/.test(rest[i])) continue;
    if (/[$`*?[{\\]/.test(rest[i])) return false;
    let d; try { d = dequote(rest[i]); } catch { return false; }
    args.push(d);
  }
  const sub = args[0];
  if (!sub || sub.startsWith('-') || !GIT_RO_SUBS.has(sub)) return false;   // an option before the subcommand is a global option: not plain
  const opts = args.slice(1);
  for (const a of opts) {
    if (/^-[A-Za-z]*[cCxp]/.test(a)) return false;
    if (/^--(exec-path|git-dir|work-tree|config-env|upload-pack|receive-pack|paginate|pager|no-pager|output|open-files-in-pager|ext-diff|textconv)(=|$)/.test(a)) return false;
    // git accepts unique abbreviations of long options: refuse any prefix (3+ letters) of a refused option.
    const lm = /^--([A-Za-z][A-Za-z-]*)(?:=|$)/.exec(a);
    if (lm && lm[1].length >= 3 && GIT_REFUSED_LONG.some(o => o.startsWith(lm[1]))) return false;
    if (/^--(ext|out)/.test(a)) return false;
  }
  if (sub === 'branch') {
    for (const a of opts) {
      if (/^-[A-Za-z]*[dDmMuUft]/.test(a)) return false;   // delete, move, upstream, force, track: they change things
      if (/^--(delete|move|copy|set-upstream|unset-upstream|force|edit-description|track|no-track|create-reflog|recurse-submodules)/.test(a)) return false;
    }
    const positional = opts.filter(a => !a.startsWith('-'));
    const listing = opts.some(a => /^(--list|-l|--contains|--no-contains|--merged|--no-merged|--points-at)(=|$)/.test(a));
    if (positional.length && !listing) return false;   // git branch NAME creates a branch
  }
  return true;
}
// grep / rg only search: no --pre (a program run on each file), no -f / --file (patterns from a file the command may have written), no -z.
const GREP_PROGS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
function grepPlainWords(rest) {
  for (const w of rest) {
    if (/[$`*?[{\\]/.test(w) && !/^'[^']*'$/.test(w)) return false;
    let d; try { d = dequote(w); } catch { return false; }
    if (/^\d*[<>]|^&>/.test(w)) continue;
    if (/^--(pre|pre-glob|file|hostname-bin|search-zip|config|engine)(=|$)/.test(d)) return false;
    if (/^-[A-Za-z]*[fz]/.test(d)) return false;
  }
  return true;
}
/** Whether the whole command is plain data around its printf / echo segments (see above). Any doubt: false. */
function dataOnlyOk(text) {
  const t = String(text || '');
  if (/`|\$\(|<<|<\(|>\(|\$'/.test(t)) return false;
  const segs = []; let cur = '', q = null;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { cur += c; if (c === q) q = null; else if (q === '"' && c === '\\') return false; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '\\' || c === '(' || c === ')' || c === '{' || c === '}') return false;
    if (c === '|') { if (t[i + 1] === '|') { i++; segs.push(cur); cur = ''; continue; } return false; }   // a pipe: the word rules stay
    if (c === ';' || c === '&' || c === '\n') { segs.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (q) return false;
  segs.push(cur);
  for (const sg of segs) {
    let ws; try { ws = rawWords(sg); } catch { return false; }
    if (!isDataAllowedSegment(ws)) return false;
  }
  return true;
}
// A text piped into a shell or an interpreter (printf 'reboot' | sh) is code: the quoted words count, in both readings.
const PIPE_CODE_PROGS = /^(?:(?:ba|z|da|k|c|tc|a|mk|rba|ya|po)?sh|fish|eval|source|\.|python[\d.]*|perl|ruby|node(?:js)?|php|lua|tclsh|osascript|pwsh|powershell|xargs|env|sudo|su|doas|nohup|setsid|timeout|exec|busybox)$/;
// a shell given a process substitution as its script: bash <(echo x), source <(echo x), . <(echo x)
const SHELL_READS_SUB_RE = /(?:^|[\s;&|(/])(?:(?:ba|z|da|k|mk|a)?sh|source)(?:\s+[^\s;&|<>()]+){0,12}\s+(?:<\s*)?<\(|(?:^|[;&|(])\s*\.\s+<\(/;
/** Whether some segment of the command that follows a single | runs a shell or interpreter (it would run the text it is fed).
 *  bodies: the places of quoted heredoc bodies that nothing in the command can run (inertBodies). A `$` or a backtick there is plain text, so it
 *  makes no program that can't be told; a shell or interpreter named after a | counts there as everywhere. */
function pipedIntoCode(text, bodies = null) {
  const t = String(text || ''); const segs = []; let cur = '', q = null, afterPipe = false;
  // a pipe goes on over new lines, and into every command of a ( ) or { } group that follows it
  let group = 0;
  let from = 0, at = 0;
  const edges = new Set((bodies || []).flat());
  const flush = (pipeNext) => { segs.push({ s: cur, afterPipe, from, to: at }); cur = ''; from = at + 1; afterPipe = pipeNext || group > 0; };
  for (let i = 0; i < t.length; i++) {
    const c = t[i]; at = i;
    if (edges.has(i)) { q = null; group = 0; flush(false); from = i; }   // into or out of such a body: a quote or a bar in it ends there
    if (q) { cur += c; if (c === q) q = null; else if (q === '"' && c === '\\') { cur += t[i + 1] || ''; i++; } continue; }
    if (c === '\\') { cur += c + (t[i + 1] || ''); i++; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '|') { if (t[i + 1] === '|') { i++; flush(false); } else flush(true); continue; }
    if (c === '\n' && afterPipe && !cur.trim()) continue;
    if (c === ';' || c === '&' || c === '\n') { flush(false); continue; }
    if (c === '(' && (group || (afterPipe && !cur.trim()))) group++;
    else if (c === ')' && group) group--;
    else if (c === '{' && afterPipe && !cur.trim() && /\s/.test(t[i + 1] || '')) { group++; continue; }
    else if (c === '}' && group && !cur.trim()) { group--; continue; }
    cur += c;
  }
  at = t.length; flush(false);
  if (SHELL_READS_SUB_RE.test(unquotedText(t))) return true;
  for (const { s, afterPipe: ap, from: a, to: b } of segs) {
    if (!ap) continue;
    const inert = !!bodies && bodies.some(([x, y]) => a >= x && b <= y);   // the whole piece lies in one such body
    let ws; try { ws = rawWords(s); } catch { return true; }
    for (let w of ws) {
      if (/^[A-Za-z_]\w*=/.test(w)) continue;
      w = w.replace(/^\(+/, '').replace(/\)+$/, '');   // (sh) is sh
      if (!w) continue;
      let d; try { d = dequote(w); } catch { return true; }
      if (PIPE_CODE_PROGS.test(path.basename(d))) return true;
      // in an inert body nothing is expanded, so $, a backtick and a wildcard are text; a word that names a shell or interpreter still counts (`ps | sh`)
      if (/[$`*?[{]/.test(w) && (!inert || w.split(/[^\w.\/-]+/).some(x => x !== '.' && PIPE_CODE_PROGS.test(path.basename(x))))) return true;
      break;   // this segment's program is not code: go on with the next segment
    }
  }
  return false;
}
// ── A file name that carries a power word (reboot-check.mjs) ─────────────────────────────────────────────────────────
// `node reboot-check.mjs` runs or names a file of code or text; the word in its name is no restart. DESTROY_RE's power rule stays as
// it is (reboot-force, $(reboot).js, reboot x.js all count); such names are taken out of the text it reads, and only where nothing in
// the command could cut the name down to the bare word and run that: see fileNamesOk. Both readings; every other rule, and a text
// piped into a shell or interpreter, is read with the names in place.
const POWER_RE = DESTROY_RE[3];
const POWER_NAME_WORD_RE = /\b(?:shutdown|reboot|poweroff|halt|kexec)\b(?!-)/i;
const NAMED_FILE_RE = /^[\w.][\w.-]*\.(?:[cm]?js|ts|md|json|txt|log)$/i;   // the endings the power rule itself lets through
let NAMES_OK = false;   // set by classifyCommandIn around the judgement of a command fileNamesOk accepts
// The exception holds only in a command made of these programs (a list of what is known, never of what is dangerous): they read, copy
// or print, or run a script file. NAME_PIPE_PROGS are the ones that may stand anywhere after a pipe: none of them runs what it reads.
const NAME_PIPE_PROGS = new Set(['cat', 'tac', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'wc', 'sort', 'uniq', 'cut', 'tr', 'nl', 'jq', 'column', 'tee', 'sed', 'awk', 'gawk',
  'echo', 'printf', 'true', 'false', 'test', '[', 'date', 'pwd', 'ls']);
const NAME_PROGS = new Set([...NAME_PIPE_PROGS, 'node', 'nodejs', 'python', 'python3', 'tsx', 'ts-node', 'bash', 'sh', 'zsh', 'dash', 'git', 'cd', 'sleep', 'tree', 'stat', 'file', 'diff', 'cmp',
  'comm', 'basename', 'dirname', 'realpath', 'readlink', 'mkdir', 'touch', 'cp', 'mv', 'sha256sum', 'md5sum', 'timeout', 'nohup', 'nice', 'ionice', 'stdbuf', 'setsid', 'time', 'env', 'command']);
/** Whether w (a plain word) is a path whose LAST part is a file of code or text with the power word followed by `-` in its name. */
function isPowerNamedFile(w) {
  if (w[0] === '-' || !/^[\w.~\/-]+$/.test(w)) return false;
  const cut = w.lastIndexOf('/') + 1, base = w.slice(cut);
  return NAMED_FILE_RE.test(base) && !POWER_NAME_WORD_RE.test(base) && !POWER_RE.test(w.slice(0, cut));
}
/** The text the power rule reads for a segment: without such file names when the command allows it. */
function powerText(text) {
  if (!NAMES_OK || !POWER_RE.test(text)) return text;
  return text.replace(/[^\s;&|()<>'"]+/g, (w) => (isPowerNamedFile(w) ? 'file' : w));
}
/** Whether a command (read with confidence by the lexer) can only use such a file name as a name: no expansion but $?, no backtick,
 *  process substitution or heredoc; every program known (NAME_PROGS, or such a file run as the program), none given code or a command
 *  in its options; from the first pipe on only programs that read; a quoted word with the power word in it is the file name as a whole. */
function fileNamesOk(text, scan) {
  if (EMBED_DEPTH > 0 || !POWER_RE.test(text)) return false;
  if (/\$(?!\?)|`|[<>]\(|<</.test(text)) return false;
  // a system folder in the command: some programs write a file named in an option (sort -o /etc/x), which no rule reads
  if (/\/(?:etc|root|boot|var|proc|sys)(?:\/|\b)/.test(text.replace(/['"\\]/g, ''))) return false;
  const wordOk = (w) => !/['"\\]/.test(w) || !POWER_RE.test(w) || (/^(['"])[^'"]*\1$/.test(w) && isPowerNamedFile(w.slice(1, -1)));
  let piped = false, seen = 0;
  for (const f of scan.flow || []) {
    if (f.op !== undefined) { if (f.op === '|' || f.op === '|&') piped = true; continue; }
    if (f.seg < 0) continue;
    seen++;
    const s = scan.segments[f.seg], ch = commandChain(s);
    if (!ch || !ch.every(p => (piped ? NAME_PIPE_PROGS : NAME_PROGS).has(p.name) || (!piped && isPowerNamedFile(p.name)))) return false;
    if (!rawWords(s).every(wordOk) || embeddedCommands(s).length) return false;
    if (CODE_INTERPRETER_RE.test(s) || CODE_INTERPRETER_RE.test(s.replace(/['"\\]/g, ''))) return false;
  }
  return seen === scan.segments.length;   // a segment the flow does not list (a nested command) was not looked at: not vouched for
}
/** The segment with its quoted literal printf / echo arguments emptied, or the segment itself when it is no such segment. */
function dataArgsOut(s) {
  if (!DATA_OK) return s;
  let ws; try { ws = rawWords(s); } catch { return s; }
  let k = 0;
  if (ws[0] === 'builtin') k = 1;
  const prog = ws[k] === undefined ? '' : ws[k];
  const name = k === 0 && /^\/(?:usr\/)?bin\/(printf|echo)$/.test(prog) ? prog.replace(/^.*\//, '') : prog;
  if (!DATA_PRINT_PROGS.has(name)) return s;
  const out = ws.slice(0, k + 1);
  let skip = false;
  for (const w of ws.slice(k + 1)) {
    if (skip) { skip = false; out.push(w); continue; }
    if (/^\d*[<>]+&?$|^&>>?$/.test(w)) { skip = true; out.push(w); continue; }   // a redirect operator: its target stays
    out.push(/^'[^']*'$/.test(w) || /^"[^"$`\\]*"$/.test(w) ? "''" : w);
  }
  return out.join(' ');
}
/** The texts of a printed segment (printf / echo) the word rules read: as written (\n \r \t as spaces), and with the shell's word joining
 *  done ('reb''oot', "reb"oot, reb'oot' are one word) and the escapes of printf (and echo -e) expanded: \xHH, \NNN / \0NNN octal, \uHHHH, \UHHHHHHHH. */
function printedTexts(s) {
  const out = [s.replace(/\\[nrt]/g, ' ')];
  let joined = null;
  try { joined = rawWords(s).map(dequote).join(' '); } catch { joined = null; }
  if (joined === null) return out;
  const chr = (n) => { try { return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : ' '; } catch { return ' '; } };
  const expand = (t, octal) => t
    .replace(/\\x([0-9A-Fa-f]{1,2})/g, (_, h) => chr(parseInt(h, 16)))
    .replace(/\\u([0-9A-Fa-f]{1,4})/g, (_, h) => chr(parseInt(h, 16)))
    .replace(/\\U([0-9A-Fa-f]{1,8})/g, (_, h) => chr(parseInt(h, 16)))
    .replace(octal, (_, a, b) => chr(parseInt(a || b, 8)))
    .replace(/\\[nrt]/g, ' ');
  out.push(joined.replace(/\\[nrt]/g, ' '));
  let ch = null;
  try { ch = commandChain(s.replace(/^[\s({!]+/, '')); } catch { ch = null; }
  const last = ch && ch.length ? ch[ch.length - 1] : null;
  if (!last || last.name === 'printf') out.push(expand(joined, /\\([0-7]{1,3})()/g));
  if (!last || last.name === 'printf' || (last.name === 'echo' && last.args.some(a => /^-[neE]*e[neE]*$/.test(a)))) out.push(expand(joined, /\\0([0-7]{1,3})|\\([1-7][0-7]{0,2})/g));
  return out;
}
/** ` (the word "x")` for the text a word rule matched, '' when it is empty or long. */
function wordNote(m) {
  const w = m && m[0] ? String(m[0]).trim() : '';
  if (!w || w.length > 40) return '';
  return /\s/.test(w) ? ` (the words "${w}")` : ` (the word "${w}")`;
}

// Privilege escalation at the head of a segment (after any VAR=value prefixes): sudo, doas, pkexec, su.
const SUDO_HEAD_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(sudo|doas|pkexec|su)(?=\s|$)/;
const SUDO_STRIP_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:sudo|doas|pkexec)(?:\s+--?[A-Za-z][-A-Za-z]*(?:=\S+|\s+(?!-)\S+)?)*\s*/;

/** `ps` with the BSD option `e` ("show the environment after the command": ps e, ps eww, ps auxe). `ps -e` (all processes) is not it. */
function psShowsEnvironment(s) {
  const m = s.match(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:\/usr\/bin\/|\/bin\/)?ps(?:\s+(.*))?$/);
  if (!m || !m[1]) return false;
  let skipNext = false;
  for (const a of m[1].trim().split(/\s+/)) {
    if (skipNext) { skipNext = false; continue; }   // the target word of a bare > or < is a file name, not an option word
    if (/[<>]/.test(a)) {
      if (/^&?\d*[<>]+&?$/.test(a)) { skipNext = true; continue; }   // a bare redirection (>, 2>, &>): its target follows
      const head = a.split(/[<>&]|\d+[<>]/)[0];   // an option word with the redirection attached (ps eww>out): judge the word part
      if (head && !head.startsWith('-') && /^[a-zA-Z]+$/.test(head) && head.includes('e')) return true;
      continue;
    }
    if (a.startsWith('-')) break;   // option values after a dash option (ps -u sam) are not BSD option words
    if (/^[a-zA-Z]+$/.test(a) && a.includes('e')) return true;
  }
  return false;
}

/** The segment's words for the `..` lookup: all of them, except the operand of a plain cd / pushd without -P, which bash
 *  takes `..` off as written (cd -L, the default), so it is judged as typed, not through links. Redirections and every
 *  other word stay in (a redirection on a cd opens its file before the cd, the kernel's way). */
function dotDotWords(seg) {
  const ws = rawWords(seg).map(w => { try { return dequote(w); } catch { return w; } });
  if (!['cd', 'pushd'].includes(ws[0])) return ws;
  let physical = false, i = 1;
  for (; i < ws.length; i++) {
    const a = ws[i];
    if (a === '--') { i++; break; }
    if (!/^-[LPe@]+$/.test(a)) break;
    for (const ch of a.slice(1)) { if (ch === 'P') physical = true; else if (ch === 'L') physical = false; }
  }
  if (physical) return ws;
  // the operand: the first word after the options that is not a redirection
  for (let j = i; j < ws.length; j++) {
    if (/^(\d*[<>]+[&|]?|&>>?)$/.test(ws[j])) { j++; continue; }   // a bare redirection operator: its target is the next word
    if (/^\d*[<>]/.test(ws[j]) || /^&>/.test(ws[j])) continue;       // a redirection with its target glued on
    return ws.filter((_, k) => k !== j);
  }
  return ws;
}

/** classifySegmentAsWritten with the segment's `..` paths also judged where the file system takes them (withDotDot). */
function classifySegment(seg, opts) {
  let dd = null;
  try { dd = dotDotOfWords([seg, ...(seg.includes('..') ? homeForms(seg) : [])].flatMap(dotDotWords), opts && opts.cwd); } catch { try { dd = dotDotTargets(seg, opts && opts.cwd); } catch { dd = null; } }
  return withDotDot(dd, () => classifySegmentAsWritten(seg, opts));
}
/** classifySegmentCore, plus: a segment that downloads from a machine that is not local is also web access. The class is the
 *  worse of that and what the segment does (a write, a read of a secret), and `web: host` says so, so a download can't hide a
 *  worse class and decide() can also apply the web rule. */
function classifySegmentAsWritten(seg, opts) {
  const r = withFileRefs(seg, opts, classifySegmentCore(seg, opts));
  if (r.web) return r;
  const host = webHostOf(seg);
  if (!host) return r;
  // Every decided class keeps its own rule (read_outside too: curl -H @/outside/file sends an outside file), and decide()
  // applies the web rule on top; only the always-allowed classes (read, write_inside, delegate) become plain web.
  if (DECIDED.has(r.cls)) return { ...r, web: host };
  return { ...r, cls: 'web', reason: `downloads from ${host}`, web: host };
}
/** curl and httpie read files named with @ (curl -H @f, -d @f, --data-binary @f, -F name=@f; httpie field@f, field=@f):
 *  judge those files as reads (as `cat` would be judged: outside the folders, a secret) and keep the worse class. */
function withFileRefs(seg, opts, r) {
  if (!downloadProg(seg)) return r;
  let refs = [];
  try {
    const ws = rawWords(seg).map(w => { try { return dequote(w); } catch { return w; } });
    for (const w of ws) {
      const m = w.match(/^@(.+)$/) || w.match(/^[^\s=@]+=@(.+)$/) || w.match(/^[A-Za-z0-9_-]+@(\/.+|~.*|\.{1,2}\/.+)$/);
      if (m && m[1] && !/^[a-z]+:\/\//i.test(m[1])) refs.push(m[1].replace(/;.*$/, ''));   // -F 'f=@file;type=text/plain'
    }
  } catch { refs = []; }
  if (!refs.length) return r;
  const q = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`;
  let rr;
  refs = refs.map(p => p.replace(/^\$(?:HOME(?=\/)|\{HOME\})/, '~'));
  try { rr = classifySegmentCore(`cat ${refs.map(q).join(' ')}`, opts); } catch { return r; }
  if (!rr || rr.cls === r.cls || !DECIDED.has(rr.cls)) return r;
  // both are decided on their own (also: [...]): the worse class leads, the other is checked too, so a grant for one
  // (send, web) never opens the other (read_outside)
  const addAlso = (x, c) => (DECIDED.has(c) ? { ...x, also: [...new Set([...(x.also || []), c])] } : x);
  if (SEVERITY[rr.cls] > SEVERITY[r.cls]) return addAlso({ ...r, cls: rr.cls, rule: rr.rule, reason: `${rr.reason} (sent with ${downloadProg(seg)})`, paths: rr.paths || r.paths }, r.cls);
  return addAlso(r, rr.cls);
}

// ── The by-action reading of a segment (behaviour change command-check-by-action, ON) ─────────────────────────────────
// The word rules above (DESTROY_RE, SEND_RE) look at words anywhere in the text. Here a rule fires when its word is the PROGRAM
// the segment runs (shell-scan's command words: after env / sudo / nohup / timeout / xargs / nice / exec ..., by basename, so
// /usr/bin/kill counts) or, where the rule says so, one of that program's arguments. Anything this reading cannot be sure of
// goes back to the word rules for that segment (a computed program word, a program that runs a command it is given as text,
// code from a string: bash -c, eval, python -c, node -e, perl -e, ruby -e, ssh's remote command), and a command the lexer could not
// read is judged by the word rules as a whole (classifyCommand).
const RUNNER_PROGS = new Set(['parallel', 'ssh', 'at', 'batch', 'script', 'setpriv', 'unshare', 'systemd-run', 'sg', 'chrt', 'tmux', 'screen', 'expect',
  'su', 'sshpass', 'kubectl', 'docker', 'podman', 'lxc', 'incus', 'xterm', 'gnome-terminal', 'sudoedit', 'run-parts', 'cron', 'crontab', 'make', 'eval',
  'osascript', 'pwsh', 'powershell', 'ksh', 'fish', 'csh', 'tcsh', 'busybox', 'source', '.', 'trap', 'alias']);
const KILL_PROGS = new Set(['kill', 'pkill', 'killall', 'killall5']);
const POWER_PROGS = new Set(['shutdown', 'reboot', 'poweroff', 'halt', 'kexec']);
const MAIL_PROGS = new Set(['mail.mailutils', 'bsd-mailx', 'heirloom-mailx', 'sendmail.postfix', 'sendmail.sendmail', 'nullmailer-inject', 'mailsend-go', 'mailsend', 'sendmail',
  's-nail', 'ssmtp', 'esmtp', 'mhmail', 'mailx', 'mail', 'mutt', 'msmtp', 'swaks', 'nail']);
const RAW_NET_PROGS = new Set(['netcat.traditional', 'netcat.openbsd', 'nc.traditional', 'nc.openbsd', 'ncat.nmap', 'netcat', 'pwncat', 'socat', 'telnet', 'ncat', 'nc6', 'nc']);
const SERVICE_VERB_RE = /(^|-)(stop|restart|disable|kill|mask)$|^daemon-reload$/;
const POWER_WORD_RE = /(reboot|poweroff|halt|kexec)(?!-required)/i;
const SQL_CLIENTS = new Set(['sqlite3', 'psql', 'mysql', 'mariadb']);
const SQL_DROP_RE = /\b(drop|truncate)\s+table\b/i;
const GH_VERBS = { pr: /^(create|merge|comment|review|close)$/, issue: /^(create|comment|close)$/, release: /^(create|upload)$/, repo: /^(create|delete)$/ };
const GOG_VERBS = new Set(['send', 'share', 'create', 'update', 'delete', 'reply', 'forward', 'insert', 'remove']);
const CLOUD_VERB_RE = /^(put|cp|sync|upload|publish|send|create|delete)(-[\w-]*)?$/;   // aws ec2 create-instance, s3api put-object (the word rule matched the verb before a hyphen too)
// Programs that only read or print what they are given (their arguments are data), or that the by-action rules above know by name.
// Every OTHER program that ends a command's chain (the one the wrappers run: pkexec, firejail, systemd-run, an unknown tool) may run
// a command it is handed as arguments, so the word rules still read its plain arguments (actionFallback): nothing a program we
// have no rule for could run goes unseen.
const DATA_PROGS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'zgrep', 'echo', 'printf', 'cat', 'tac', 'less', 'more', 'head', 'tail', 'man', 'info', 'which', 'whereis', 'type', 'ls',
  'tree', 'stat', 'file', 'wc', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'comm', 'nl', 'awk', 'gawk', 'sed', 'jq', 'yq', 'xxd', 'od', 'strings', 'basename', 'dirname', 'realpath', 'readlink',
  'test', '[', 'true', 'false', 'sleep', 'date', 'id', 'whoami', 'pwd', 'hostname', 'uname', 'ps', 'pgrep', 'pidof', 'top', 'df', 'du', 'free', 'uptime', 'env', 'printenv', 'export', 'cd', 'mkdir', 'touch',
  'cp', 'mv', 'ln', 'tee', 'rm', 'rmdir', 'chown', 'chgrp', 'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'ssh-keygen', 'ssh-add', 'ssh-keyscan', 'git', 'wget', 'ping', 'dig', 'nslookup', 'host', 'sha256sum', 'md5sum']);
const OWN_RULE_PROGS = new Set(['systemctl', 'service', 'init', 'telinit', 'loginctl', 'machinectl', 'busctl', 'dbus-send', 'gdbus', 'qdbus', 'dd', 'truncate', 'docker', 'crontab', 'unlink', 'shred',
  'find', 'curl', 'chmod', 'tailscale', 'gog', 'gh', 'http', 'https', 'xh', 'slack', 'slack-cli', 'aws', 'gcloud', 'az', 'twine', 'ssh', 'scp', 'sftp', 'rsync', 'fdisk', 'parted']);
const isKnownProgram = (n) => KILL_PROGS.has(n) || POWER_PROGS.has(n) || MAIL_PROGS.has(n) || RAW_NET_PROGS.has(n) || SQL_CLIENTS.has(n) || DATA_PROGS.has(n) || OWN_RULE_PROGS.has(n)
  || PACKAGE_MANAGERS.has(n) || n.startsWith('mkfs') || /^telegram/i.test(n);
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);

/** The command words of a segment as [{ name, args }] (name: basename of the dequoted word, args: the dequoted words after it,
 *  redirections taken out), or null when that can't be told: a word that is computed ($, backtick, glob, brace) or no command word. */
function commandChain(seg) {
  let ws, idx;
  try { ws = rawWords(seg); idx = commandIndexes(ws); } catch { return null; }
  if (!idx.length) return null;
  if (idx.some(k => /[$`*?[{]/.test(ws[k]))) return null;
  const out = [];
  for (const k of idx) {
    const args = [];
    const rest = ws.slice(k + 1);
    const plain = [];   // the arguments that are plain words (not a quoted sentence: that is data), for the fallback below
    for (let i = 0; i < rest.length; i++) {
      if (/^\d*[<>]+&?$|^&>>?$/.test(rest[i])) { i++; continue; }   // a bare redirection operator takes the next word with it
      if (/^(\d*[<>]|&>)/.test(rest[i])) continue;
      const d = dequote(rest[i]);
      args.push(d);
      if (d === rest[i] || !/\s/.test(d)) plain.push(d);
    }
    out.push({ name: path.basename(dequote(ws[k])), args, plain });
  }
  return out;
}
/** Whether a NAME=value word stands before the segment's program or among a wrapper's own words (VAR=x cmd, env VAR=x cmd). */
function hasAssignmentWord(seg) {
  let ws, idx;
  try { ws = rawWords(seg); idx = commandIndexes(ws); } catch { return true; }
  const last = idx.length ? idx[idx.length - 1] : ws.length;
  const isIdx = new Set(idx);
  for (let i = 0; i < last; i++) {
    if (isIdx.has(i) || /^(\d*[<>]|&>)/.test(ws[i])) continue;
    let d = ws[i]; try { d = dequote(d); } catch { /* as written */ }
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=([\s\S]*)$/.exec(d);
    // only a variable that holds a command, or a value that computes something ($( ` ; | &), needs the word rules: FOO=1 grep x f is data
    if (m && (m[2] || ENV_COMMAND_VARS.has(m[1]) || /GIT_CONFIG|^LD_|^BASH_/.test(m[1]) || /\$\(|`|[;|&]/.test(m[3]))) return true;
  }
  return false;
}
/** True when this segment must keep the word rules (by-action reading can't be sure): a computed program, a program that runs the
 *  command or code it is handed as text, or code given as a string. */
function needsWordRules(seg, chain) {
  if (!chain) return true;
  if (chain.some(p => RUNNER_PROGS.has(p.name))) return true;
  if (chain.some(p => p.name === 'env')) return true;   // env runs the words after its assignments as a command
  if (hasAssignmentWord(seg)) return true;   // a command-holding variable or a computed value (FOO=1 grep x f stays by action)
  return CODE_INTERPRETER_RE.test(seg) || CODE_INTERPRETER_RE.test(seg.replace(/['"\\]/g, ''));
}
const nonOpts = (a) => a.filter(x => !/^-/.test(x));
/** git's subcommand and the words after it (git -C dir push origin main: 'push', ['origin', 'main']). */
function gitSub(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (GIT_VALUE_OPTS.has(a)) { i++; continue; }
    if (/^-/.test(a)) continue;
    return { sub: a, rest: args.slice(i + 1) };
  }
  return { sub: '', rest: [] };
}
const isForceArg = (a) => a === '-f' || /^--force/.test(a) || /^-[A-Za-z]*f[A-Za-z]*$/.test(a) || a.startsWith('+') || a.includes(':+');
/** A chmod mode that takes every right from group and others (ends in 00: 000, 600, 700) with a target outside roots (or not knowable). */
function chmodDestroys(args, cwd, roots) {
  const a = nonOpts(args);
  if (!a.length || !/^[0-7]*00$/.test(a[0])) return false;
  const targets = a.slice(1);
  if (!targets.length) return false;
  return targets.some(t => {
    if (/[$`*?[{~]/.test(t)) return true;
    const abs = expandPath(t, cwd);
    return !abs || !(roots || []).some(r => isUnder(abs, r));
  });
}
/** { destroy, send }: the first rule (id) a command word of the segment triggers by its action, for each of the two classes; null where none. */
function actionHits(chain, { cwd, roots }) {
  let destroy = null, send = null;
  const d = (rule) => { if (!destroy) destroy = rule; };
  const s = (rule) => { if (!send) send = rule; };
  for (const { name: n, args: a } of chain) {
    if (KILL_PROGS.has(n)) d('kill-process');
    else if (POWER_PROGS.has(n)) d('power');
    else if ((n === 'init' || n === 'telinit') && ['0', '6'].includes(nonOpts(a)[0])) d('power');
    else if (n === 'systemctl') {
      if (a.some(x => POWER_WORD_RE.test(x)) || a.includes('isolate')) d('power');
      else if (a.some(x => SERVICE_VERB_RE.test(x))) d('service-control');
    }
    else if (n === 'service') { if (a.some(x => SERVICE_VERB_RE.test(x))) d('service-control'); }
    else if (['loginctl', 'machinectl', 'busctl', 'dbus-send', 'gdbus', 'qdbus'].includes(n)) { if (a.some(x => POWER_WORD_RE.test(x))) d('power'); }
    else if (n === 'git') {
      const { sub, rest } = gitSub(a);
      if (sub === 'reset' && rest.includes('--hard')) d('git-history');
      else if (sub === 'clean' && rest.some(x => /^-[A-Za-z]*[fd]/.test(x) || x === '--force')) d('git-history');
      else if (sub === 'branch' && rest.some(x => /^-[A-Za-z]*D/.test(x))) d('git-history');
      else if (sub === 'push') { if (rest.some(isForceArg)) d('git-history'); else s('git-push'); }
    }
    else if (n.startsWith('mkfs') || n === 'fdisk' || n === 'parted') d('disk-or-container');
    else if (n === 'dd') { if (a.some(x => x.startsWith('if='))) d('disk-or-container'); }
    else if (n === 'truncate') { if (a.some((x, i) => (x === '-s' && /^0$/.test(a[i + 1] || '')) || /^-s0$|^--size=0$/.test(x))) d('disk-or-container'); }
    else if (n === 'docker') { if (a.some(x => ['rm', 'stop', 'kill'].includes(x)) || (a.includes('system') && a.includes('prune'))) d('disk-or-container'); }
    else if (n === 'crontab') { if (a.some(x => /^-[A-Za-z]*r/.test(x))) d('disk-or-container'); }
    else if (n === 'unlink') { if (nonOpts(a).length) d('disk-or-container'); }
    else if (n === 'shred') d('disk-or-container');
    else if (n === 'find') {
      if (a.includes('-delete') || a.some((x, i) => /^-(exec|execdir|ok|okdir)$/.test(x) && /^(?:.*\/)?rm$/.test(a[i + 1] || ''))) d('disk-or-container');
    }
    else if (n === 'curl') { if (a.some(x => /\/api\/(restart|hub\/halt)\b/.test(x))) d('disk-or-container'); }
    else if (n === 'chmod') { if (chmodDestroys(a, cwd, roots)) d('disk-or-container'); }
    else if (n === 'tailscale') {
      if (a.some(x => x === 'down' || x === 'logout')) d('disk-or-container');
      const na = nonOpts(a);
      if (na[0] === 'send' || (na[0] === 'file' && na[1] === 'cp')) s('remote-copy');
    }
    else if (SQL_CLIENTS.has(n)) { if (SQL_DROP_RE.test(a.join(' '))) d('disk-or-container'); }
    // the send class
    if (MAIL_PROGS.has(n)) s('send-mail');
    else if (RAW_NET_PROGS.has(n) || /^telegram/i.test(n)) s('raw-network');
    else if (n === 'gog') { if (a.some((x, i) => i >= 1 && GOG_VERBS.has(x))) s('account-api'); }
    else if (n === 'gh') {
      const i = a.findIndex(x => Object.hasOwn(GH_VERBS, x));   // own keys only: gh constructor / __proto__ / toString are plain words
      if (i >= 0 && a[i + 1] && GH_VERBS[a[i]].test(a[i + 1])) s('account-api');
      // gh api -X POST / -XPOST / --method (any value, as the word rule) / -f / -F / --field / --raw-field / --input: a request with a body or a write method
      else if (a.includes('api') && a.some((x, j) => (x === '-X' && /^(POST|PUT|PATCH|DELETE)$/i.test(a[j + 1] || '')) || /^-X\s*(POST|PUT|PATCH|DELETE)$/i.test(x)
        || /^--method(=|$)/.test(x) || x === '-f' || x === '-F' || /^--(field|raw-field|input)(=|$)/.test(x))) s('account-api');
    }
    else if (['http', 'https', 'xh'].includes(n)) { if (a.some(x => /^(POST|PUT|PATCH|DELETE)$/.test(x))) s('http-write'); }
    else if (n === 'slack' || n === 'slack-cli') { if (a.some(x => /(^|[^a-z])(post|send)([^a-z]|$)/i.test(x))) s('account-api'); }
    else if (['aws', 'gcloud', 'az'].includes(n)) { if (a.some((x, i) => i >= 1 && CLOUD_VERB_RE.test(x))) s('account-api'); }
    else if (n === 'npm') { if (a.includes('publish')) s('account-api'); }
    else if (['pip', 'pip3', 'twine'].includes(n)) { if (a.includes('upload')) s('account-api'); }
  }
  // The program that ends the chain (the one the wrappers run), when no rule above knows it by name: it may run a command it is handed
  // as arguments (pkexec reboot, firejail git push -f, an unknown tool), so the word rules read its plain arguments.
  const last = chain[chain.length - 1];
  if (last && !isKnownProgram(last.name) && last.plain.length) {
    const text = last.plain.join(' ');
    const ptext = powerText(text);
    for (let i = 0; i < DESTROY_RE.length; i++) if (DESTROY_RE[i].test(DESTROY_RE[i] === POWER_RE ? ptext : text)) d(DESTROY_RULE[i]);
    for (let i = 0; i < SEND_RE.length; i++) if (SEND_RE[i].test(text)) s(SEND_RULE[i]);
  }
  return { destroy, send };
}

/** A drop / truncate table written anywhere in a command that also runs an SQL client (echo "drop table x" | sqlite3 db) is
 *  destroy: the SQL words count inside an SQL client's arguments, and a pipe feeds it through another segment. */
function sqlDropBump(r, segments, text) {
  if (SEVERITY[r.cls] >= SEVERITY.destroy || !SQL_DROP_RE.test(text)) return r;
  for (const seg of segments) {
    const chain = commandChain(seg);
    if (chain && chain.some(p => SQL_CLIENTS.has(p.name))) return { ...r, cls: 'destroy', rule: 'disk-or-container', reason: 'destructive command' };
  }
  return r;
}

// ── Commands a program runs from its own options (hidden in arguments) ────────────────────────────────────────────────
// tar --to-command, git -c core.pager, awk system(), sed's e command, LESSOPEN=|cmd ... : the program runs a command that is
// written in the segment's arguments, not as its program word. embeddedCommands lists them; classifySegmentCore judges each with
// the whole command classifier (nested: depth-limited, like nestedCodes) and the worst class wins, with the inner command's rule.
// Both switch positions. Anything it cannot read for sure (a computed command, a git setting taken from the environment) is admin
// (computed-program): when unsure, stricter.
const EMBED_MAX_DEPTH = 4;
let EMBED_DEPTH = 0;
const ENV_COMMAND_VARS = new Set(['PAGER', 'MANPAGER', 'GIT_PAGER', 'EDITOR', 'VISUAL', 'GIT_EDITOR', 'LESSOPEN', 'LESSCLOSE', 'GIT_SSH_COMMAND', 'GIT_SSH',
  'GIT_EXTERNAL_DIFF', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SUDO_ASKPASS', 'BASH_ENV', 'ENV', 'PROMPT_COMMAND', 'BROWSER', 'GIT_PROXY_COMMAND']);
const EMBED_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/;
const GIT_CMD_KEY_RE = /^(?:core\.(?:pager|editor|sshcommand|fsmonitor|askpass|gitproxy)|diff\.external|diff\..+\.(?:command|textconv)|sequence\.editor|credential\.(?:.+\.)?helper|gpg\.program|gpg\..+\.program|filter\..+\.(?:clean|smudge|process)|merge\..+\.driver|difftool\..+\.cmd|mergetool\..+\.cmd|pager\..+|browser\..+\.cmd|web\.browser|help\.browser|man\..+\.cmd|remote\..+\.(?:uploadpack|receivepack)|uploadpack\.packobjectshook)$/i;
const GIT_REMOTE_SUBS = new Set(['fetch', 'clone', 'push', 'ls-remote', 'pull', 'archive']);
const VIM_PROGS = new Set(['vim', 'vi', 'nvim', 'ex', 'view', 'vimdiff', 'nvi', 'rvim', 'rview', 'gvim', 'gview', 'evim', 'vimx']);
const AWK_PROGS = new Set(['awk', 'gawk', 'mawk', 'nawk']);
const SED_PROGS = new Set(['sed', 'gsed']);
const TAR_PROGS = new Set(['tar', 'gtar', 'bsdtar']);
const embComputed = (where, reason) => ({ where, fixed: { cls: 'admin', rule: 'computed-program', reason } });
/** An option whose value names ONE program the tool runs (rg --pre, scp -S): a known program is judged as that command (rg --pre reboot is
 *  the power rule), anything else (a script path, an unknown tool, a computed word) can't be judged: admin (computed-program). */
function embProgram(where, value, out) {
  const v = String(value).trim();
  if (!v) return;
  const first = path.basename(v.split(/\s+/)[0]);
  if (!/[$`*?[{~]/.test(v) && isKnownProgram(first)) out.push({ where, cmd: v });
  else out.push(embComputed(where, 'the program this option names can not be read'));
}
/** ssh_config style option values that run a command (ssh -o ProxyCommand=cmd). */
function sshOptEmbedded(value, where, out) {
  const m = /^\s*(ProxyCommand|LocalCommand|KnownHostsCommand)\s*[= ]\s*([\s\S]*)$/i.exec(value);
  if (m && m[2].trim()) out.push({ where: `${where} ${m[1]}`, cmd: m[2].trim() });
}
const VIM_BANG_RE = /(?:^|[\s:%.$,\dwr])!\s*(\S[\s\S]*)$/;

/** Option values of one program's arguments. spec: long [[name, minLength of an abbreviation, 'next' | 'attached']], short { letter: 'next' | 'attached' },
 *  takes: the short letters that take a value (a cluster ends at the first of them). 'attached': the value only after = (long) or glued on (short).
 *  Returns [{ opt, value }] (value '' when an 'attached' option has none). */
function scanOpts(args, { long = [], short = {}, takes = '' }) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    const lm = /^--([^=]+)(?:=([\s\S]*))?$/.exec(w);
    if (lm) {
      const spec = long.find(([name, min]) => lm[1].length >= min && name.startsWith(lm[1]));
      if (!spec) continue;
      const opt = '--' + spec[0];
      if (lm[2] !== undefined) out.push({ opt, value: lm[2] });
      else if (spec[2] === 'attached') out.push({ opt, value: '' });
      else if (i + 1 < args.length) out.push({ opt, value: args[++i] });
      continue;
    }
    if (/^-[^-]/.test(w)) {
      for (let j = 1; j < w.length; j++) {
        const L = w[j], mode = short[L];
        if (!mode && !takes.includes(L)) continue;
        const rest = w.slice(j + 1);
        if (mode) {
          if (rest || mode === 'attached') out.push({ opt: '-' + L, value: rest });
          else if (i + 1 < args.length) out.push({ opt: '-' + L, value: args[i + 1] });
        }
        if (!rest && mode !== 'attached') i++;   // the value is the next word
        break;
      }
    }
  }
  return out;
}

// awk program text (outside strings): system("..."), print | "cmd", "cmd" | getline
function awkStrEnd(s, i) { let j = i + 1; while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1; return Math.min(j + 1, s.length); }
/** The expression text that starts at i: up to ; } newline , or an unbalanced ) outside strings. */
function awkExprAt(s, i) {
  let depth = 0, j = i;
  while (j < s.length) {
    const c = s[j];
    if (c === '"') { j = awkStrEnd(s, j); continue; }
    if (c === '(') depth++;
    else if (c === ')') { if (depth === 0) break; depth--; }
    else if (depth === 0 && /[;}\n,]/.test(c)) break;
    j++;
  }
  return s.slice(i, j);
}
function awkExprInfo(expr) {
  const lits = [];
  for (let j = 0; j < expr.length;) {
    if (expr[j] === '"') { const end = awkStrEnd(expr, j); lits.push(expr.slice(j + 1, end - 1).replace(/\\(["\\/])/g, '$1')); j = end; } else j++;
  }
  const t = expr.replace(/^[\s(]+/, '').trim();
  const id = /^([A-Za-z_]\w*)[\s)]*$/.exec(t);
  return { lits, literalFirst: t[0] === '"', ident: id ? id[1] : null };
}
/** Judge an awk command expression: a string literal first (the literals joined: "kill " pid is `kill `), a variable assigned from literals in the program, else computed. */
function awkResolve(prog, expr, where, out, depth = 0) {
  const info = awkExprInfo(expr);
  if (info.literalFirst) { out.push({ where, cmd: info.lits.join('') }); return; }
  if (info.ident && depth < 1) {
    const re = new RegExp('(?<![\\w$.])' + info.ident + '\\s*=(?!=)\\s*', 'g');
    let m, any = false;
    while ((m = re.exec(prog))) { any = true; awkResolve(prog, awkExprAt(prog, m.index + m[0].length), where, out, depth + 1); }
    if (any) return;
  }
  out.push(embComputed(where, 'awk runs a command it builds at run time'));
}
function awkEmbedded(prog, where, out) {
  const re = /(?<![\w$.])system\s*\(/g;
  let m;
  while ((m = re.exec(prog))) awkResolve(prog, awkExprAt(prog, m.index + m[0].length), where + ' system()', out);
  let bound = -1;
  for (let j = 0; j < prog.length; j++) {
    const c = prog[j];
    if (c === '"') { j = awkStrEnd(prog, j) - 1; continue; }
    if (c === ';' || c === '{' || c === '}' || c === '\n') { bound = j; continue; }
    if (c !== '|') continue;
    if (prog[j + 1] === '|') { j++; continue; }
    let k = j + 1;
    if (prog[k] === '&') k++;
    while (k < prog.length && /\s/.test(prog[k])) k++;
    const left = prog.slice(bound + 1, j);
    if (/^getline\b/.test(prog.slice(k))) awkResolve(prog, left.replace(/^\s*(?:(?:while|if|for)\s*)?[\s(]*/, ''), where + ' | getline', out);
    else if (/\b(?:print|printf)\b/.test(left)) awkResolve(prog, awkExprAt(prog, k), where + ' print |', out);
  }
}

/** sed script: the command text of an `e` command, or { unknown: true } for `e` alone / the e flag of s (the pattern space or the replacement is run). */
function sedEmbedded(script, where, out) {
  const n = script.length;
  let i = 0;
  const skipTo = (re) => { while (i < n && !re.test(script[i])) i++; };
  const skipEol = () => { while (i < n && !(script[i] === '\n' && script[i - 1] !== '\\')) i++; };
  const delimited = (d) => { while (i < n && script[i] !== d) i += script[i] === '\\' ? 2 : 1; i++; };
  const addr = (afterComma) => {
    const c = script[i];
    if (c === '$') { i++; return true; }
    if (c >= '0' && c <= '9') { while (/\d/.test(script[i] || '')) i++; if (script[i] === '~') { i++; while (/\d/.test(script[i] || '')) i++; } return true; }
    if (c === '/' || c === '\\') { let d = c; if (c === '\\') { d = script[i + 1]; i += 2; } else i++; delimited(d); while (/[IM]/.test(script[i] || '')) i++; return true; }
    if (afterComma && (c === '+' || c === '~')) { i++; while (/\d/.test(script[i] || '')) i++; return true; }
    return false;
  };
  while (i < n) {
    while (i < n && /[\s;]/.test(script[i])) i++;
    if (i >= n) break;
    if (script[i] === '#') { skipEol(); continue; }
    if (addr(false)) {
      while (/[ \t]/.test(script[i] || '')) i++;
      if (script[i] === ',') { i++; while (/[ \t]/.test(script[i] || '')) i++; addr(true); }
    }
    while (i < n && /[\s!]/.test(script[i])) i++;
    const c = script[i++];
    if (c === undefined) break;
    if (c === '{' || c === '}') continue;
    if (c === 's') {
      const d = script[i++];
      delimited(d); delimited(d);
      while (i < n && /[gpiImMe0-9]/.test(script[i])) { if (script[i] === 'e') out.push(embComputed(where, 'sed runs its output as a command')); i++; }
      if (script[i] === 'w') skipEol();
    } else if (c === 'y') { const d = script[i++]; delimited(d); delimited(d); }
    else if (c === 'e') {
      while (/[ \t]/.test(script[i] || '')) i++;
      const from = i;
      skipEol();
      const t = script.slice(from, i).replace(/\\\n/g, '\n').trim();
      if (t) out.push({ where, cmd: t }); else out.push(embComputed(where, 'sed runs its output as a command'));
    }
    else if ('aic'.includes(c) || 'rRwW'.includes(c)) skipEol();
    else if (c === ':' || 'btT'.includes(c)) skipTo(/[\s;}]/);
    else if ('qQlL'.includes(c)) { while (/\d/.test(script[i] || '')) i++; }
  }
}

/** The commands a segment's programs run from their options and settings: [{ where, cmd } | { where, path } | { where, fixed }]. */
function embeddedCommands(seg) {
  const ws = rawWords(seg), idx = commandIndexes(ws);
  const dq = ws.map(w => { try { return dequote(w); } catch { return w; } });
  const out = [];
  const isRedir = (i) => /^\d*[<>]+&?$|^&>>?$/.test(ws[i]) ? 2 : /^(\d*[<>]|&>)/.test(ws[i]) ? 1 : 0;
  const argsBetween = (a, b) => { const r = []; for (let i = a; i < b; i++) { const k = isRedir(i); if (k === 2) { i++; continue; } if (k) continue; r.push(dq[i]); } return r; };
  // environment settings that name a command: NAME=value words before the program or as an env argument, and export / declare ... NAME=value
  const gitKeys = new Map(), gitVals = new Map();
  const envSetting = (word) => {
    const m = EMBED_ASSIGN_RE.exec(word);
    if (!m) return;
    const [, name, value] = m;
    if (ENV_COMMAND_VARS.has(name)) {
      const v = (/^LESS(?:OPEN|CLOSE)$/.test(name) ? value.replace(/^\|{1,2}-?/, '') : value).trim();
      if (v) out.push({ where: `run from the ${name} setting`, cmd: v });
    } else if (/^GIT_CONFIG_(?:GLOBAL|SYSTEM)$/.test(name)) {
      if (value && value !== '/dev/null') out.push(embComputed(`the ${name} setting`, 'git reads its settings (commands too) from a file named in the environment'));
    } else if (name === 'GIT_CONFIG_PARAMETERS') {
      let any = false;
      for (const p of value.matchAll(/'([^'=]+)=([^']*)'/g)) { any = true; gitConfigItem(p[1], p[2], 'the GIT_CONFIG_PARAMETERS setting', out); }
      if (!any && value.trim()) out.push(embComputed('the GIT_CONFIG_PARAMETERS setting', 'git settings taken from the environment'));
    } else if (/^GIT_CONFIG_KEY_\d+$/.test(name)) gitKeys.set(name.slice(15), value);
    else if (/^GIT_CONFIG_VALUE_\d+$/.test(name)) gitVals.set(name.slice(17), value);
  };
  const last = idx.length ? idx[idx.length - 1] : ws.length;
  const isIdx = new Set(idx);
  for (let i = 0; i < last; i++) { if (!isIdx.has(i) && !isRedir(i)) envSetting(dq[i]); }
  for (let p = 0; p < idx.length; p++) {
    const name = path.basename(dq[idx[p]]);
    const args = argsBetween(idx[p] + 1, p + 1 < idx.length ? idx[p + 1] : ws.length);
    const by = `run by ${name}`;
    if (['export', 'declare', 'typeset', 'readonly', 'local'].includes(name)) { for (const a of args) envSetting(a); }
    else if (TAR_PROGS.has(name)) {
      for (const { opt, value } of scanOpts(args, { long: [['to-command', 4, 'next'], ['checkpoint-action', 12, 'next'], ['use-compress-program', 5, 'next'], ['rsh-command', 3, 'next'], ['rmt-command', 3, 'next'], ['info-script', 4, 'next'], ['new-volume-script', 5, 'next']], short: { I: 'next', F: 'next' }, takes: 'bCfFgHIKLNTVX' })) {
        if (opt === '--checkpoint-action') { const e = value.indexOf('exec='); if (e >= 0 && value.slice(e + 5).trim()) out.push({ where: `${by} ${opt}`, cmd: value.slice(e + 5) }); }
        else if (value.trim()) out.push({ where: `${by} ${opt}`, cmd: value });
      }
      // old style (tar cIf prog a.tar): the letters' values are the next words, in no order we trust: judge them all
      if (args[0] && /^[A-Za-z]+$/.test(args[0]) && /[IF]/.test(args[0])) for (const a of args.slice(1)) if (!/^-/.test(a)) out.push({ where: `${by} ${args[0]}`, cmd: a });
    }
    else if (name === 'zip') {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '-TT') { if (i + 1 < args.length) out.push({ where: `${by} -TT`, cmd: args[++i] }); }
        else if (/^-TT./.test(args[i])) out.push({ where: `${by} -TT`, cmd: args[i].slice(3) });
      }
      for (const { opt, value } of scanOpts(args, { long: [['unzip-command', 4, 'next']] })) if (value.trim()) out.push({ where: `${by} ${opt}`, cmd: value });
    }
    else if (name === 'man' || name === 'info') {
      for (const { opt, value } of scanOpts(args, { long: [['pager', 3, 'next'], ['html', 3, 'attached']], short: { P: 'next', H: 'attached' }, takes: 'CMPSeLmprTE' })) if (value.trim()) out.push({ where: `${by} ${opt}`, cmd: value });
    }
    else if (name === 'rsync') {
      for (const { opt, value } of scanOpts(args, { long: [['rsh', 3, 'next'], ['rsync-path', 3, 'next']], short: { e: 'next' }, takes: 'eBfTM@' })) if (value.trim()) out.push({ where: `${by} ${opt}`, cmd: value });
    }
    else if (name === 'git') gitEmbedded(args, by, out);
    else if (name === 'rg') {
      // --pre PROG runs PROG on every searched file; --hostname-bin PROG runs PROG for the hostname (--pre-glob is a glob: not matched)
      for (const { opt, value } of scanOpts(args, { long: [['pre', 3, 'next'], ['hostname-bin', 4, 'next']] })) embProgram(`${by} ${opt}`, value, out);
    }
    else if (name === 'ag' || name === 'ack') {
      for (const { opt, value } of scanOpts(args, { long: [['pager', 3, 'next']] })) if (value.trim()) out.push({ where: `${by} ${opt}`, cmd: value });
    }
    else if (name === 'sort') {
      for (const { opt, value } of scanOpts(args, { long: [['compress-program', 3, 'next']] })) embProgram(`${by} ${opt}`, value, out);
    }
    else if (name === 'curl') {
      // -K / --config reads more options (a program's output file, a proxy, anything) from a file we can't see: computed
      if (scanOpts(args, { long: [['config', 6, 'next']], short: { K: 'next' }, takes: 'AbcCdDeEFHmoPQrtTuUwxXyYz' }).length) out.push(embComputed(`${by} --config`, 'curl reads more options from a file'));
    }
    else if (name === 'ssh' || name === 'scp' || name === 'sftp') {
      const spec = name === 'ssh' ? { short: { o: 'next', F: 'next' }, takes: 'bcDEeIiJLlmOpQRWw' }
        : name === 'scp' ? { short: { o: 'next', F: 'next', S: 'next' }, takes: 'cDiJlPX' }
          : { short: { o: 'next', F: 'next', S: 'next' }, takes: 'BbcDiJlPRs' };
      for (const { opt, value } of scanOpts(args, spec)) {
        if (opt === '-o') sshOptEmbedded(value, `${by} -o`, out);
        else if (opt === '-S') embProgram(`${by} -S`, value, out);
        else if (opt === '-F' && value.trim()) out.push(embComputed(`${by} -F`, 'ssh reads its settings (commands too) from a file'));
      }
    }
    else if (name === 'ssh-keygen' || name === 'ssh-add') {
      // ssh-keygen -D lib / ssh-add -s lib load a PKCS#11 library (code) from the path given
      const re = name === 'ssh-keygen' ? /^-[A-Za-z]*D/ : /^-[A-Za-z]*s/;
      if (args.some(a => re.test(a))) out.push(embComputed(`${by} (a PKCS#11 library)`, 'the tool loads a program library named on the command line'));
    }
    else if (VIM_PROGS.has(name)) {
      const take = (v, opt) => {
        const m = VIM_BANG_RE.exec(v);
        if (m) out.push({ where: `${by} ${opt}`, cmd: m[1] });
        const calls = []; awkEmbedded(v.replace(/\bsystem(?:list)?\s*\(/g, 'system('), `${by} ${opt}`, calls);
        for (const c of calls) out.push(c.fixed ? embComputed(c.where, 'the editor runs a command it builds at run time') : c);
      };
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-c' || a === '--cmd') { if (i + 1 < args.length) take(args[++i], a); }
        else if (/^-c./.test(a)) take(a.slice(2), '-c');
        else if (/^\+./.test(a)) take(a.slice(1), '+cmd');
      }
    }
    else if (name === 'less') { for (const a of args) if (/^\+./.test(a)) { const m = VIM_BANG_RE.exec(a.slice(1)); if (m) out.push({ where: `${by} +!`, cmd: m[1] }); } }
    else if (AWK_PROGS.has(name)) {
      for (const a of args) if (/system\s*\(|\|/.test(a)) awkEmbedded(a, by, out);
      // -f FILE / --file: the program is in a file we can not see
      // options are read in order: -F / -v / -e / -i / -l (and --field-separator, --assign, --source, --include, --load) take an operand, which may be
      // '--' or '-f...'; a bare '--' that is not an operand, or the first non-option word (the program text), ends the options
      let awkFile = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--' || !/^-./.test(a)) break;
        if (/^--/.test(a)) {
          const m = /^--([^=]+)(=[\s\S]*)?$/.exec(a);
          const nm = m ? m[1] : '';
          const is = l => l === nm || (nm.length >= 3 && l.startsWith(nm));
          // --file, --exec (-E), --include (-i), --load (-l) load code we can not see
          if (['file', 'exec', 'include', 'load'].some(is)) { awkFile = true; if (!m[2]) i++; }
          else if (!m[2] && ['field-separator', 'assign', 'source'].some(is)) i++;
          continue;
        }
        const L = a[1], rest = a.slice(2);
        if ('fEil'.includes(L)) { awkFile = true; if (!rest) i++; }
        else if ('Fve'.includes(L) && !rest) i++;
      }
      if (awkFile) out.push(embComputed(`${by} -f`, 'awk runs a program kept in a file it reads'));
    }
    else if (name === 'gdb') {
      if (args.some(a => /^(?:-ex|-iex|-x|-ix|--eval-command|--init-eval-command|--command|--init-command)(?:=|$)/.test(a))) out.push(embComputed(`${by} -ex`, 'gdb runs commands (shell too) given on its command line or in a file'));
    }
    else if (name === 'emacs' || name === 'emacsclient') {
      if (args.some(a => /^(?:-l|--load|--eval|-eval|--execute|-execute|--funcall|-f|--script|-e)(?:=|$)/.test(a))) out.push(embComputed(`${by} --eval`, 'emacs runs code given on its command line or in a file'));
    }
    else if (SED_PROGS.has(name)) {
      const scripts = [];
      let fileScript = false, pos = null;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--') { if (pos === null && !scripts.length && !fileScript && i + 1 < args.length) pos = args[i + 1]; break; }   // options end here
        const lm = /^--([^=]+)(?:=([\s\S]*))?$/.exec(a);
        if (lm) {
          if ('expression'.startsWith(lm[1]) && lm[1].length >= 3) { const v = lm[2] !== undefined ? lm[2] : args[++i]; if (v !== undefined) scripts.push(v); }
          else if ('file'.startsWith(lm[1]) && lm[1].length >= 3) { fileScript = true; if (lm[2] === undefined) i++; }
          else if ('line-length'.startsWith(lm[1]) && lm[1].length >= 3 && lm[2] === undefined) i++;
          continue;
        }
        if (/^-[^-]/.test(a)) {
          for (let j = 1; j < a.length; j++) {
            const L = a[j], rest = a.slice(j + 1);
            if (L === 'e') { const v = rest || args[++i]; if (v !== undefined) scripts.push(v); break; }
            if (L === 'f') { fileScript = true; if (!rest) i++; break; }
            if (L === 'l') { if (!rest) i++; break; }
            if (L === 'i') break;
          }
          continue;
        }
        if (pos === null) pos = a;
      }
      if (fileScript) out.push(embComputed(`${by} -f`, 'sed runs a script kept in a file it reads'));
      if (!scripts.length && !fileScript && pos !== null) scripts.push(pos);
      for (const sc of scripts) sedEmbedded(sc, `${by} script`, out);
    }
  }
  if (gitKeys.size) for (const [k, key] of gitKeys) gitConfigItem(key, gitVals.get(k) || '', 'the GIT_CONFIG_KEY setting', out);
  return out;
}
function gitConfigItem(key, value, where, out) {
  const k = String(key).trim(), v = String(value);
  if (/^core\.hookspath$/i.test(k)) { if (v && v !== '/dev/null') out.push({ where: `${where} ${k}`, path: v }); return; }   // /dev/null: hooks switched off
  if (/^alias\./i.test(k)) {
    const t = v.trim();
    if (t.startsWith('!')) { if (t.slice(1).trim()) out.push({ where: `${where} ${k}`, cmd: t.slice(1) }); } else if (t) out.push({ where: `${where} ${k}`, cmd: `git ${t}` });
    return;
  }
  if (GIT_CMD_KEY_RE.test(k)) { const t = v.trim().replace(/^!/, ''); if (t) out.push({ where: `${where} ${k}`, cmd: t }); }
}
const gitKeyIsCommand = (key) => /^(?:core\.hookspath|alias\..+)$/i.test(key) || GIT_CMD_KEY_RE.test(key);
function gitEmbedded(args, by, out) {
  const kv = (s, where) => { const e = s.indexOf('='); if (e > 0) gitConfigItem(s.slice(0, e), s.slice(e + 1), where, out); };
  let i = 0, sub = '';
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '-c') { if (i + 1 < args.length) kv(args[++i], `${by} -c`); continue; }
    const ce = /^--config-env(?:=([\s\S]*))?$/.exec(a);
    if (ce) { const v = ce[1] !== undefined ? ce[1] : args[++i]; if (v !== undefined && gitKeyIsCommand(v.split('=')[0])) out.push(embComputed(`${by} --config-env`, 'git takes this command from an environment variable')); continue; }
    if (/^--exec-path=./.test(a)) { out.push(embComputed(`${by} --exec-path`, 'git runs its programs from a folder given on the command line')); continue; }
    if (['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix'].includes(a)) { i++; continue; }
    if (/^-/.test(a)) continue;
    sub = a; i++; break;
  }
  const rest = args.slice(i);
  for (const a of args) if (/^ext::./.test(a)) out.push({ where: `${by} (an ext:: address)`, cmd: a.slice(5) });
  // subcommands that run a command given in their own arguments
  const cmdOpts = (spec) => { for (const { opt, value } of scanOpts(rest, spec)) if (value.trim()) out.push({ where: `${by} ${sub} ${opt}`, cmd: value }); };
  if (sub === 'difftool') cmdOpts({ long: [['extcmd', 3, 'next']], short: { x: 'next' }, takes: 'xtO' });
  else if (sub === 'rebase') cmdOpts({ long: [['exec', 3, 'next']], short: { x: 'next' }, takes: 'xsXSCO' });
  else if (sub === 'grep') cmdOpts({ long: [['open-files-in-pager', 4, 'attached']], short: { O: 'attached' }, takes: 'ABCefm' });
  else if (sub === 'filter-branch') cmdOpts({ long: ['env-filter', 'tree-filter', 'index-filter', 'parent-filter', 'msg-filter', 'commit-filter', 'tag-name-filter'].map(n => [n, 5, 'next']) });
  else if (sub === 'bisect' && rest[0] === 'run' && rest.length > 1) out.push({ where: `${by} bisect run`, cmd: rest.slice(1).join(' ') });
  else if (sub === 'submodule') { const f = rest.indexOf('foreach'); if (f >= 0 && f + 1 < rest.length) out.push({ where: `${by} submodule foreach`, cmd: rest.slice(f + 1).filter(x => x !== '--recursive').join(' ') }); }
  if (!GIT_REMOTE_SUBS.has(sub)) return;
  const spec = { long: [['upload-pack', 3, 'next'], ['receive-pack', 3, 'next'], ['exec', 4, 'next']], short: { u: 'next' }, takes: 'ubo' };
  if (sub === 'clone') { spec.long.push(['config', 3, 'next']); spec.short.c = 'next'; spec.takes += 'cj'; }
  for (const { opt, value } of scanOpts(rest, spec)) {
    if (opt === '--config' || opt === '-c') kv(value, `${by} ${opt}`);
    else if (value.trim()) out.push({ where: `${by} ${opt}`, cmd: value });
  }
}
/** The worse of a segment's own class and the class of every command it runs from its options (the inner command's class and rule win). */
function classifySegmentCore(seg, opts) {
  let r = classifySegmentBase(seg, opts);
  // a secret fed to any program (nc host port </secret), also where the class was decided before the reads were looked at
  if (SEVERITY[r.cls] < SEVERITY.admin && seg.includes('<')) {
    const ins = inputPaths(seg, opts.cwd), kr = keyRootsFor(seg, opts.keyRoots);
    if (ins.some(p => isSensitiveRead(p, opts.boxed === true, kr))) r = { ...r, cls: 'admin', rule: 'secret-read', reason: 'reads outside the allowed folders', paths: ins };
  }
  let emb;
  try { emb = embeddedCommands(seg); } catch { emb = [embComputed('its options', 'could not read the commands this program runs from its options')]; }
  if (!emb.length) return r;
  const q = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`;
  for (const e of emb) {
    let inner;
    if (e.fixed) inner = { ...e.fixed };
    else {
      const cmd = e.path !== undefined ? `touch ${q(e.path)}` : e.cmd;
      if (!String(cmd).trim()) continue;
      if (EMBED_DEPTH >= EMBED_MAX_DEPTH) inner = { cls: 'admin', rule: 'computed-program', reason: 'commands run from options are nested too deep to read' };
      else {
        EMBED_DEPTH++;
        try {
          inner = classifyCommand(cmd, { cwd: opts.cwd, roots: opts.roots, agentName: opts.agentName, boxed: opts.boxed === true, localNetwork: opts.localNetwork === true, keyRoots: opts.keyRoots || null, byAction: byActionOn() });
        } catch { inner = { cls: 'admin', rule: 'computed-program', reason: 'could not read the command run from options' }; }
        finally { EMBED_DEPTH--; }
      }
    }
    // the same class already (the word rules saw it too): the rule stays, the reason says where the command is named
    if (inner && inner.cls === r.cls && DECIDED.has(r.cls) && !String(r.reason || '').includes(e.where)) r = { ...r, reason: `${r.reason || 'embedded command'} (${e.where})` };
    else if (inner && SEVERITY[inner.cls] > SEVERITY[r.cls]) r = { ...inner, reason: `${inner.reason || 'embedded command'} (${e.where})`, ...(inner.web || r.web ? { web: inner.web || r.web } : {}) };
  }
  return r;
}

const RM_SHORT_OK = /^-[rRfdvIi]+$/;
const RM_LONG_OK = new Set(['--recursive', '--force', '--verbose', '--dir', '--one-file-system', '--preserve-root', '--no-preserve-root']);
/** A segment that is exactly one `rm` with recursive or force flags and only literal operands inside the agent's scratch folder
 *  (allowance scratch): { rest, paths } where rest is the segment with the rm taken out (`true` and its redirections), else null.
 *  Every operand: no $, backtick, ~, brace, backslash or `..`; a glob only in the last path component, whose folder is inside
 *  scratch; the scratch folder is a real directory (not a link) and the real folder of each operand is inside its real path.
 *  Any file-system error: null. */
function scratchRm(seg, cwd) {
  const A = ALLOW_CTX;
  if (!A || !A.scratch) return null;
  const scratch = path.resolve(A.scratch);
  let ws;
  try { ws = rawWords(seg); const idx = commandIndexes(ws); if (idx.length !== 1 || idx[0] !== 0) return null; } catch { return null; }
  if (!/^(?:\/(?:usr\/)?bin\/)?rm$/.test(ws[0])) return null;
  const redirs = [], operands = [];
  let end = false, recForce = false;
  for (let i = 1; i < ws.length; i++) {
    const w = ws[i];
    if (/^\d*[<>]+&?$|^&>>?$/.test(w)) { if (i + 1 >= ws.length) return null; redirs.push(w, ws[i + 1]); i++; continue; }
    if (/^(\d*[<>]|&>)/.test(w)) { redirs.push(w); continue; }
    let d;
    try { d = dequote(w); } catch { return null; }
    if (!end && d === '--') { end = true; continue; }
    if (!end && d.length > 1 && d[0] === '-') {
      if (d.startsWith('--')) { if (!RM_LONG_OK.has(d)) return null; if (d === '--recursive' || d === '--force') recForce = true; }
      else { if (!RM_SHORT_OK.test(d)) return null; if (/[rRf]/.test(d)) recForce = true; }
      continue;
    }
    if (/[$`]/.test(w)) return null;
    operands.push(d);
  }
  if (!recForce || !operands.length) return null;
  let realScratch;
  try {
    if (!scratchPathUsable(scratch)) return null;   // under the real workspaces folder, no link on the way, the hub user's own
    realScratch = fs.realpathSync(scratch);
  } catch { return null; }
  const insideReal = (dir) => { try { const r = fs.realpathSync(dir); return r === realScratch || r.startsWith(realScratch + path.sep); } catch { return false; } };
  const paths = [];
  for (const d of operands) {
    if (!d || d.startsWith('~') || /[$`\\{}\0\n;|&()<>]/.test(d) || d.split('/').includes('..')) return null;
    const cut = d.lastIndexOf('/');
    const head = d.slice(0, cut + 1), tail = d.slice(cut + 1);
    if (/[*?[]/.test(head)) return null;
    const glob = /[*?[]/.test(tail);
    const dir = path.resolve(cwd || HUB_ROOT, glob ? (head || '.') : d);
    if (!isUnder(dir, scratch)) return null;
    if (glob) { if (!insideReal(dir)) return null; paths.push(path.join(dir, tail)); continue; }
    if (dir !== scratch) {
      if (!insideReal(path.dirname(dir))) return null;
      // a trailing slash (or /.) makes rm follow a link: the operand itself must also resolve inside scratch
      try { const r = fs.realpathSync(dir); if (!(r === realScratch || r.startsWith(realScratch + path.sep))) return null; } catch (e) { if (!e || e.code !== 'ENOENT') return null; }
    }
    paths.push(dir);
  }
  return { rest: ['true', ...redirs].join(' '), paths };
}
// No scratch allowance for `find ... -delete`: the start path is resolved when the command is checked, so a folder swapped for a link
// before find runs could reach outside scratch. `find ... -delete` stays destroy. (rm -r inside scratch is judged above, scratchRm.)

function classifySegmentBase(seg, { cwd, roots, agentName, boxed = false, localNetwork = false, keyRoots: keyRoots0 = null }) {
  // a `..` anywhere in the segment may climb out of a linked folder before the paths are collapsed: no key exemption then
  const keyRoots = keyRootsFor(seg, keyRoots0);
  const s = seg.trim();
  if (!s || /^#/.test(s)) return { cls: 'read' };
  // A boxed agent's ~ and $HOME are the box's home: read the segment as written and with those spelled out, the worse wins
  if (boxed) {
    const b = boxify(s);
    if (b !== s) {
      const r1 = classifySegment(s, { cwd, roots, agentName, boxed: false, localNetwork, keyRoots }), r2 = classifySegment(b, { cwd, roots, agentName, boxed: true, localNetwork, keyRoots });
      return SEVERITY[r2.cls] > SEVERITY[r1.cls] ? r2 : r1;
    }
  }
  // Running as root is at least an admin action, whatever the command behind it does; the inner command may make it
  // worse (sudo rm -rf / is destroy). `su` opens a root shell: admin with nothing to look inside. The decision
  // layer reserves root for the lead agent (2026-10-16 review, H01/F24; the owner keeps root through the lead).
  const sm = s.match(SUDO_HEAD_RE);
  if (sm) {
    const tool = sm[1];
    const inner = tool === 'su' ? '' : s.replace(SUDO_STRIP_RE, '');
    const r = inner && inner !== s ? classifySegment(inner, { cwd, roots, agentName, boxed, localNetwork, keyRoots }) : { cls: 'read' };
    const cls = SEVERITY[r.cls] > SEVERITY.admin ? r.cls : 'admin';
    // the rule of the worst class: the inner command's when it is worse than admin, else root-command
    return { ...r, cls, rule: SEVERITY[r.cls] > SEVERITY.admin ? r.rule : 'root-command', sudo: true, reason: `runs as root (${tool})${r.reason ? ': ' + r.reason : ''}` };
  }
  if (psShowsEnvironment(s)) return { cls: 'admin', rule: 'process-environment', reason: 'shows other processes\' environments (ps with the e option)' };
  // Allowance scratch: an rm -r / -f whose every operand is inside the agent's scratch folder is taken out of the segment (the rest,
  // `true` and any redirections, is judged as usual); any other rm -r / -f stays destroy below.
  if (ALLOW_CTX && ALLOW_CTX.scratch && !s.includes('\n')) {
    const sr = scratchRm(s, cwd);
    if (sr) {
      const r = classifySegmentBase(sr.rest, { cwd, roots, agentName, boxed, localNetwork, keyRoots: keyRoots0 });
      if (SEVERITY[r.cls] > SEVERITY.write_inside) return r;
      return { cls: 'write_inside', rule: 'scratch-delete', reason: 'deletes inside the scratch folder', paths: sr.paths };
    }
  }
  // By-action reading (behaviour change command-check-by-action, ON): the word rules fire on the program a segment runs, not on a
  // word inside a path or a text; a segment this reading can't be sure of keeps the word rules (wordRules).
  const byAction = byActionOn();
  const chain = byAction ? commandChain(s) : null;
  const wordRules = !byAction || needsWordRules(s, chain);
  const hits = wordRules ? null : actionHits(chain, { cwd, roots });
  // a segment that runs code from a string (bash -c, eval, python -c, node -e, ssh's remote command ...) or can't be read for sure:
  // its quoted text counts, as the word rules read it (the by-action reading reads all of it; the old reading only after wrappers and shells)
  // word mode: a printf / echo that writes a file in a command that also runs a program off the data allow-list (it may run that
  // file: ./x.sh, make, mksh f) keeps its quoted text for the word rules
  const code = wordRules ? (byAction ? s : codeText(s)) : unquotedText(s);
  // only a segment that PRINTS its text (printf / echo, after the wrappers and a leading ( { !) is read: grep 'kill' f > out or sed -i 's/halt/stop/' f only look for the word;
  // a segment whose program can't be told is read as before. Only the destroy rules read it (a write class stays what it is)
  const printsText = () => {
    let ch = null;
    try { ch = commandChain(s.replace(/^[\s({!]+/, '')); } catch { ch = null; }
    if (!ch || !ch.length) return true;
    const last = ch[ch.length - 1].name;
    return last === 'printf' || last === 'echo';
  };
  const readText = !byAction && wordRules && DATA_READ && printsText();
  const dtexts = readText ? printedTexts(s) : null;
  // word mode: the quoted literal arguments of a printf / echo are data (DATA_OK: the whole command is plainly data), not words for the rules
  const wcode = !byAction && wordRules ? dataArgsOut(code) : code;
  const noKillTexts = KILL_TEXT_OK && wordRules ? killTextsOut(s) : s;   // for the kill rules only
  const destroy = (rule, m) => ({ cls: 'destroy', rule, reason: `${RULE_HELP[rule] ? RULE_HELP[rule].reason : 'destructive command'}${wordNote(m)}` });
  if (hits) {
    // the rules kept as written in both readings: rm with -r/-f, and the sysrq trigger (a write to a file, not a program)
    if (DESTROY_RE[0].test(code)) return destroy(DESTROY_RULE[0], DESTROY_RE[0].exec(code));
    if (DESTROY_RE[5].test(code)) return destroy(DESTROY_RULE[5], DESTROY_RE[5].exec(code));
    if (hits.destroy) return destroy(hits.destroy, hits.destroy === 'power' || hits.destroy === 'kill-process' ? { 0: (chain.find(p => KILL_PROGS.has(p.name) || POWER_PROGS.has(p.name)) || {}).name } : null);
  } else {
    const ptext = powerText(wcode);
    const ktext = noKillTexts === s ? wcode : byAction ? noKillTexts : codeText(noKillTexts);
    for (let i = 0; i < DESTROY_RE.length; i++) { const m = DESTROY_RE[i].exec(DESTROY_RE[i] === POWER_RE ? ptext : DESTROY_RULE[i] === 'kill-process' ? ktext : wcode); if (m) return destroy(DESTROY_RULE[i], m); }
    if (dtexts) for (const dcode of dtexts) for (let i = 0; i < DESTROY_RE.length; i++) { const m = DESTROY_RE[i].exec(dcode); if (m) return destroy(DESTROY_RULE[i], m); }
  }
  // a quoted or escaped program word or eval flag ('-e', "node", n\ode) reaches the program unchanged: detect on a dequoted copy too
  const isInterpreter = CODE_INTERPRETER_RE.test(s) || CODE_INTERPRETER_RE.test(s.replace(/['"\\]/g, ''));
  if (isInterpreter) for (const re of INTERPRETER_DESTROY_RE) { const m = re.exec(noKillTexts); if (m) return destroy('destroy-in-code', m); }
  if (rmFlagLater(code)) return destroy('delete-recursive');
  if (RM_PLAIN_RE.test(s)) {
    const ps = pathsIn(s, cwd);
    const cl = ps.map(p => writeClass(p, { roots, agentName, boxed })).sort((a, b) => SEVERITY[b] - SEVERITY[a]);
    const worst = cl[0] || 'write_inside';
    return { cls: worst === 'write_inside' ? 'write_inside' : worst, ...(ruleOfWrite(worst) ? { rule: ruleOfWrite(worst) } : {}), reason: 'rm', paths: ps };
  }
  // An agent allowed to connect to machines on the home network (agent.localNetwork, policyFor): ssh, scp, sftp and rsync whose
  // every remote target is a home-network address are not "send" (the rest of the reading still applies to the segment).
  const homeConnect = localNetwork && homeNetworkConnect(s);
  // ssh, scp, sftp and rsync to another machine are "send" with or without user@ (SEND_RE below only catches user@host forms)
  if (!homeConnect && remoteConnect(s)) return { cls: 'send', rule: 'remote-copy', reason: 'connects to another machine' };
  // when the segment's own program is ssh, scp, sftp or rsync, the parser above has decided; the coarser patterns below are for the rest
  const ownConnect = homeConnect || CONNECT_PROGS.has(connectProg(s));
  // mail libraries named inside interpreter code (python -c, node -e, perl -e, ruby -e, bash -c): only there, never in a file name
  if (isInterpreter && MAIL_LIB_RE.test(s)) return { cls: 'send', rule: 'send-mail', reason: 'leaves the machine' };
  const own = isInterpreter ? ownNamesOut : (x) => x;   // both lists below: without the script's own variables that carry such a name
  if (isInterpreter) for (let i = 0; i < INTERPRETER_SEND_RE.length; i++) { const m = INTERPRETER_SEND_RE[i].exec(own(s)); if (m) return { cls: 'send', rule: INTERPRETER_SEND_RULE[i], reason: `leaves the machine${wordNote(m)}` }; }
  if (hits) { if (hits.send) return { cls: 'send', rule: hits.send, reason: 'leaves the machine' }; }
  else for (let i = 0; i < SEND_RE.length; i++) { const m = (!ownConnect || !REMOTE_CONNECT_RE.has(SEND_RE[i])) ? SEND_RE[i].exec(own(wcode)) : null; if (m) return { cls: 'send', rule: SEND_RULE[i], reason: `leaves the machine${wordNote(m)}` }; }
  const judgeWrite = (p) => writeClass(p, { roots, agentName, boxed });
  if (/(^|\s)(curl|wget|http|xh)\b/.test(s) || downloadProg(s)) {
    if (/\bwget\b/.test(s) && /--post|--body-(data|file)|--method=(POST|PUT|DELETE)/i.test(s)) return { cls: 'send', rule: 'http-write', reason: 'HTTP write' };
    const c = curlClass(s);
    // an smtp(s):// URL or a mail option is a mail send; any other HTTP write is http-write
    // a request to this computer (write_inside) may still save its answer: a file its options name, or a protected one, is judged below
    const saves = () => { NEW_WRITES = 0; const t = pathsIn(s, cwd, judgeWrite); return t.length > 0 && (NEW_WRITES === 2 || t.some(p => judgeWrite(p) === 'admin')); };
    if (c !== 'read' && !(c === 'write_inside' && saves())) return { cls: c, ...(c === 'send' ? { rule: /\bsmtps?:\/\/|(^|\s)--mail-(from|rcpt|auth)\b/i.test(s) ? 'send-mail' : 'http-write' } : {}), reason: 'HTTP write' };
  }
  NEW_WRITES = 0;
  const ps0 = pathsIn(s, cwd, judgeWrite);
  const readsToo = NEW_WRITES;
  const writes = ps0.length > 0 || WRITE_VERB_RE.test(unquotedText(s));
  if (writes) {
    const ps = ps0;
    if (!ps.length) return { cls: 'write_inside', reason: 'write in cwd' };
    // Allowance appendFiles: a listed file reached only through >>, &>> or tee -a is no write outside (never one of the admin class)
    const appends = appendWrites(s, cwd);
    let appendUsed = false;
    const classes = ps.map(p => {
      const c = writeClass(p, { roots, agentName, boxed });
      const k = c === 'admin' ? -1 : appends.indexOf(p);
      if (k < 0) return c;
      appends.splice(k, 1);
      if (c === 'write_outside') { appendUsed = true; return 'write_inside'; }
      return c;
    });
    // the paths outside the agent's folders, named in the refusal (where the write really lands, cd followed)
    const outside = ps.filter((p, i) => classes[i] === 'write_outside' || classes[i] === 'admin').slice(0, 2);
    const ranked = classes.map(c => ({ cls: c, rule: ruleOfWrite(c) }));
    // A copy or archive also READS its sources: a secret there makes the command an admin action
    if (readPathsIn(s, cwd).some(p => isSensitiveRead(p, boxed, keyRoots))) ranked.push({ cls: 'admin', rule: 'secret-read' });
    if (readsToo && readPathsIn(s, cwd).some(p => ((readsToo === 2 && !byAction) || (p !== '/dev/null' && !HARMLESS_DEV_RE.test(p))) && classifyReadPath(p, { roots, agentName, boxed, keyRoots }) === 'read_outside')) ranked.push({ cls: 'read_outside', rule: 'read-outside' });
    const worst = ranked.sort((a, b) => SEVERITY[b.cls] - SEVERITY[a.cls])[0];
    const wrule = worst.rule || (worst.cls === 'write_inside' && appendUsed ? 'append-file' : '');
    return { cls: worst.cls, ...(wrule ? { rule: wrule } : {}), reason: `writes ${require('./plural').plural(ps.length, 'path')}${outside.length ? ': ' + outside.join(', ') : ''}`, paths: ps };
  }
  // A read: secrets are admin for everyone; outside the roots is read_outside (members are denied, others allowed).
  // (by-action reading: /dev/null and the standard streams are no files outside the folders, for a read or a redirect to them)
  const rp = readPathsIn(s, cwd).filter(p => !(byAction && (p === '/dev/null' || HARMLESS_DEV_RE.test(p))));
  if (rp.length) {
    const classes = rp.map(p => classifyReadPath(p, { roots, agentName, boxed, keyRoots }));
    const worst = classes.sort((a, b) => SEVERITY[b] - SEVERITY[a])[0];
    if (worst !== 'read') return { cls: worst, rule: worst === 'admin' ? 'secret-read' : 'read-outside', reason: 'reads outside the allowed folders', paths: rp };
  }
  return { cls: 'read' };
}

const OLD_SPLIT_RE = /\s*(?:&&|\|\||;|\|)\s*(?=(?:[^'"]|'[^']*'|"[^"]*")*$)/;

// ── Following cd (and once-assigned variables) through a command ─────────────────────────────────────────────────
// Today a relative path is judged against the agent's working folder, whatever the command did before it. trackFolders
// follows the top level of the command (shell-scan's flow) as bash runs it and gives each top-level segment the folders
// (and variable values) it can run with: "worlds". It never judges against fewer folders than bash may really use:
// - a cd moves the world only where the rest is reached only when the cd worked: after && (cd x && ...); after ; or a
//   new line the folder before it stays a possibility (a failed cd goes on there);
// - a subshell ( ... ), a pipeline element and a background list (&) keep nothing they changed;
// - NAME=literal (assigned once in the whole command, a plain value) sets $NAME for what follows it;
// - a cd it can't follow (computed target, ~, -, options, pushd/popd, builtin/command cd) adds today's reading (the
//   working folder) to the worlds;
// - anything it can't model (if/for/while/case/{ }/!/functions/trap, eval/source/. anywhere, CDPATH, more than 16 worlds,
//   an unbalanced parenthesis) returns null: the command is judged as today.
const FLOW_CONTROL_WORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function', 'coproc', 'time', '!', '{', '}', 'trap']);
const FLOW_OPAQUE_WORDS = new Set(['eval', 'source', '.', 'enable', 'alias', 'trap', 'shopt']);
const DIR_CHANGERS = new Set(['cd', 'pushd', 'popd', 'exec', 'builtin', 'command']);
// Commands that change a variable without a NAME= the scanner counts (unset B, read $N, let B=0, declare $N=...).
const VAR_CHANGERS = new Set(['unset', 'let', 'read', 'declare', 'typeset', 'local', 'export', 'readonly', 'mapfile', 'readarray', 'getopts']);
// Names the shell itself sets or reads (cd rewrites PWD and OLDPWD; IFS splits; HOME is where a bare cd goes).
const SPECIAL_VARS = new Set(['PWD', 'OLDPWD', 'IFS', 'HOME', 'CDPATH', 'PATH', 'SHELLOPTS', 'ENV', 'OPTIND', 'OPTARG', 'REPLY', 'RANDOM', 'SECONDS', 'LINENO', 'PPID', 'UID', 'EUID', 'GROUPS', 'HOSTNAME', 'SHLVL', 'PS4', 'PROMPT_COMMAND', 'GLOBIGNORE', 'TMPDIR']);
const MAX_WORLDS = 16;
const SAFE_VALUE_RE = /^[A-Za-z0-9_./@:+,=%-]+$/;
const ASSIGN_WORD_RE = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/;

/** Does a segment carry an option that moves where its relative operands land (-t DIR, -C DIR, --chdir, -D DIR ...)? */
function relocatesOperands(seg) {
  let ws;
  try { ws = rawWords(seg).map(dequote); } catch { return true; }
  return ws.some((w) => {
    // a short-option cluster holding t, C or D (cp -rt DIR, mv -vt DIR, ln -sft DIR, -CDIR)
    if (/^-[^-]/.test(w) && /[tCD]/.test(w.slice(1))) return true;
    // a long option or any abbreviation of one GNU getopt accepts (--target-d=DIR, --ch DIR)
    const m = /^--([A-Za-z-]+)/.exec(w);
    return !!m && m[1].length >= 2 && RELOCATING_LONG.some(o => o.startsWith(m[1]));
  });
}
const RELOCATING_LONG = ['target-directory', 'chdir', 'directory', 'prefix', 'target', 'root', 'cwd', 'work-tree', 'git-dir', 'dir', 'destination', 'output-dir'];

/** text with $NAME and ${NAME} (outside single quotes, not escaped) replaced by vars' values; other forms stay. */
function substituteVars(text, vars) {
  if (!vars || !vars.size || !text.includes('$')) return text;
  let out = '', inSq = false, inDq = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && !inSq) { out += text.slice(i, i + 2); i++; continue; }
    if (c === "'" && !inDq) { inSq = !inSq; out += c; continue; }
    if (c === '"' && !inSq) { inDq = !inDq; out += c; continue; }
    if (c === '$' && !inSq) {
      const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(text.slice(i, i + 260));
      const name = m && (m[1] || m[2]);
      if (name && vars.has(name)) {
        out += vars.get(name); i += m[0].length - 1;
        // bounded like shell-scan's substitution candidates: past 64 KB the text stays as written (today's reading)
        if (out.length > 65536) return text;
        continue;
      }
    }
    out += c;
  }
  return out;
}

function trackFolders(scan, cwd, { trustCd = false } = {}) {
  const flow = scan && scan.flow;
  if (!Array.isArray(flow) || !flow.length || !Array.isArray(scan.segments)) return null;
  if (process.env.CDPATH) return null;
  const info = scan.assigned && scan.assigned.info instanceof Map ? scan.assigned.info : new Map();
  // Variables are put in only when nothing can change them unseen: no unset, let, (( )), $(( )), read, printf -v,
  // declare/typeset/local/export/readonly, mapfile/readarray or getopts anywhere, and IFS untouched (it splits $B).
  let varsOK = !info.has('IFS');
  // eval, source, ., alias, trap ... anywhere (code strings and bodies included): something unseen can cd or assign
  for (const x of scan.segments) {
    let norm = x;
    try { norm = normalizeSegment(x); } catch { return null; }
    let plain;
    try { plain = rawWords(x).map(dequote).join(' '); } catch { return null; }
    // CDPATH (also spelt CD''PATH: quotes are removed before bash reads the name) moves a relative cd
    if (/CDPATH/.test(plain) || /CDPATH/.test(x)) return null;
    // arithmetic assigns too: (( )), $(( )), $[ ], [[ ]], a subscript NAME[B=1] (an index is arithmetic), a substring
    // offset ${v:B=1}, an assigning default ${v:=x} / ${v=x}, an indexed ${a[i]} (not [ "$a" = b ], ${x:-y}, ${x%.*})
    if (/\bIFS\b/.test(plain) || /\(\(|\$\[|\[\[|[A-Za-z0-9_]\[[^\]]*\]|\$\{[A-Za-z_][A-Za-z0-9_]*(:?=|:(?![-=?+])|\[)/.test(x)) varsOK = false;
    for (const { word } of commandWords(norm)) {
      const b = path.basename(word);
      if (FLOW_OPAQUE_WORDS.has(b)) return null;
      if (VAR_CHANGERS.has(b) || (b === 'printf' && /(^|\s)-v/.test(plain)) || (b === 'wait' && /(^|\s)-[A-Za-z]*p/.test(plain))) varsOK = false;
    }
  }
  const ORIG = path.resolve(cwd || HUB_ROOT);
  const mk = (c, vars) => ({ cwd: c, vars });
  const key = (w) => w.cwd + '\0' + [...w.vars].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => k + '=' + v).join('\0');
  const uniq = (list) => { const m = new Map(); for (const w of list) m.set(key(w), w); return [...m.values()]; };
  const today = (w, keepVars) => mk(ORIG, keepVars ? w.vars : new Map());
  let blind = false;   // a cd it could not follow: where later relative paths land is unknown
  // Only cds, assignments and harmless builtins (true, :, echo, pwd without a redirection) so far: nothing earlier in the
  // command can have moved, removed or locked a folder, so a cd into a folder that exists now may be taken to succeed.
  let harmlessSoFar = true;
  const HARMLESS = new Set(['cd', 'true', ':', 'echo', 'pwd']);
  const harmlessUnit = (u) => {
    if (u.sub || u.pipe || u.segs.length !== 1) return false;
    let ws, idxs;
    try { ws = rawWords(scan.segments[u.segs[0]]); idxs = commandIndexes(ws); } catch { return false; }
    if (ws.some(x => /^\d*[<>]|^&>/.test(x))) return false;
    if (!idxs.length) return ws.every(x => ASSIGN_WORD_RE.test(x));
    return idxs.length === 1 && HARMLESS.has(path.basename(dequote(ws[idxs[0]])));
  };

  /** The folders a cd to word leads to from world w: bash's logical one (.. taken off the path as written, as cd -L
   *  does) and, where it differs, the physical one (links resolved). null when it can't be told. */
  const cdTargets = (word, w, physical = false) => {
    const sub = substituteVars(word, w.vars);
    if (/[$`*?[\]{}\\]/.test(sub) || /^['"]?~/.test(sub)) return null;
    const t = dequote(sub);
    if (!t || t[0] === '-' || t[0] === '~' || /[\n\0]/.test(t)) return null;
    if (physical && t.split('/').includes('..')) {
      // cd -P: links are followed before `..`, as the kernel does (kernelPath). A loop or an unreadable step: the folder
      // can't be known, so later relative paths are judged from / (outside every agent's folders). A missing folder:
      // as without -P below.
      const k = kernelPath(path.isAbsolute(t) ? t : `${w.cwd}/${t}`);
      if (k.status === 'ok') return [mk(k.path, w.vars)];
      if (k.status !== 'missing') return [mk('/', w.vars)];
    }
    const logical = path.resolve(w.cwd, t);
    let real = logical;
    try { real = fs.realpathSync(logical); } catch { /* not there yet (an earlier mkdir may make it): the path as written */ }
    return real === logical ? [mk(logical, w.vars)] : [mk(logical, w.vars), mk(real, w.vars)];
  };

  /** What one simple command does to the worlds: S after it succeeds, Fl after it fails. */
  const effect = (idx, worlds) => {
    const seg = scan.segments[idx];
    let ws;
    try { ws = rawWords(seg); } catch { return null; }
    if (!ws.length) return { S: worlds, Fl: worlds };
    let idxs;
    try { idxs = commandIndexes(ws); } catch { return null; }
    if (!idxs.length) {
      // NAME=value ... with no command: the shell's own variables
      if (!ws.every(x => ASSIGN_WORD_RE.test(x))) return { S: worlds, Fl: worlds };
      const S = uniq(worlds.map(w => {
        const vars = new Map(w.vars);
        for (const x of ws) {
          const m = ASSIGN_WORD_RE.exec(x);
          const e = info.get(m[1]);
          const value = dequote(x.slice(m[0].length));
          const ok = varsOK && !SPECIAL_VARS.has(m[1]) && !/^BASH/.test(m[1]) && !m[2] && e && e.n === 1 && e.plain && !e.nonlit
            && e.lits.length === 1 && e.lits[0] === value && SAFE_VALUE_RE.test(value);
          if (ok) vars.set(m[1], value); else vars.delete(m[1]);
        }
        return mk(w.cwd, vars);
      }));
      return { S, Fl: S };
    }
    const progs = idxs.map(k => path.basename(dequote(ws[k])));
    if (progs.length === 1 && idxs[0] === 0 && progs[0] === 'cd') {
      let args = ws.slice(1);
      // cd -P <one path with a `..` part> is followed where the kernel takes it (cdTargets); any other cd with options
      // keeps the reading below (options: a cd it can't follow). -L/-P: the last one counts, as in bash.
      let physical = false, rest = args, hadOpt = false;
      while (rest.length && /^-[LPe@]+$/.test(dequote(rest[0]))) {
        hadOpt = true;
        for (const ch of dequote(rest[0]).slice(1)) { if (ch === 'P') physical = true; else if (ch === 'L') physical = false; }
        rest = rest.slice(1);
      }
      if (rest.length && dequote(rest[0]) === '--') rest = rest.slice(1);
      const dotDotIn = (word) => worlds.some(w => { try { return dequote(substituteVars(word, w.vars)).split('/').includes('..'); } catch { return false; } });
      // logical options alone (-L, -e, -@: bash's default cd) are followed like a plain cd
      if (!hadOpt || !physical || (rest.length === 1 && dotDotIn(rest[0]))) args = rest;
      else physical = false;
      if (args.length === 1) {
        const S = [];
        // A cd into a folder that exists and can be entered now is taken to succeed: no shell state is left behind in the
        // old folder (the folder could vanish before the command runs: a small window). Any other cd may fail.
        let sure = trustCd && harmlessSoFar;
        for (const w of worlds) {
          const t = cdTargets(args[0], w, physical);
          if (t) { S.push(...t); if (!t.every(x => enterableDir(x.cwd))) sure = false; }
          else { blind = true; sure = false; S.push(w, today(w, true)); }
        }
        // Fl stays for a || branch (it runs only if the cd fails, and is judged in the old folder); `sure` drops it at a
        // ; or new-line join, where the next command then runs in the new folder only
        return { S: uniq(S), Fl: worlds, cd: !sure, sure };
      }
    }
    if (progs.some(p => DIR_CHANGERS.has(p))) {
      if (progs.some(p => p !== 'exec')) blind = true;   // cd with options or several words, pushd, popd, builtin / command cd
      const S = uniq(worlds.concat(worlds.map(w => today(w, false))));
      return { S, Fl: S, cd: true };
    }
    return { S: worlds, Fl: worlds };
  };

  const ctx = new Map();
  let runIn = [mk(ORIG, new Map())];
  let T = runIn, Fa = [], prevOp = null, listStart = runIn;
  // FaJ: the failure states a ; or new-line join carries on. The same as Fa, except that a cd into a folder that exists
  // and can be entered (effect's `sure`) is taken to succeed there; a || branch still gets Fa (it runs only on failure).
  let FaJ = [];
  let unit = null, lastCd = false, semiCd = false;
  const stack = [];
  const endUnit = () => {
    if (!unit) return true;
    let S, Fl, FlJ, isCd = false;
    if (unit.sub || unit.pipe || unit.segs.length !== 1) { S = Fl = FlJ = unit.start; }
    else { const e = effect(unit.segs[0], unit.start); if (!e) return false; S = e.S; Fl = e.Fl; FlJ = e.sure ? [] : e.Fl; isCd = !!e.cd; }
    if (prevOp === '&&') { T = S; Fa = uniq(Fa.concat(Fl)); FaJ = uniq(FaJ.concat(FlJ)); }
    else if (prevOp === '||') { T = uniq(T.concat(S)); Fa = Fl; FaJ = FlJ; }
    else { T = S; Fa = Fl; FaJ = FlJ; }
    if (!harmlessUnit(unit)) harmlessSoFar = false;
    if (isCd) lastCd = true;   // a cd so far: a later ; new line & or || may leave a failed cd's command in the old folder
    unit = null;
    return true;
  };
  for (const ev of flow) {
    if (ev.seg !== undefined) {
      let first = '';
      try { const ws = rawWords(ev.raw); first = ws.length ? dequote(ws[0]) : ''; } catch { return null; }
      if (FLOW_CONTROL_WORDS.has(first) || ev.seg < 0) return null;
      if (!unit) unit = { start: runIn, segs: [], pipe: false, sub: false };
      unit.segs.push(ev.seg);
      ctx.set(ev.seg, runIn);
      continue;
    }
    const op = ev.op;
    if (op === '|' || op === '|&') { if (!unit) return null; unit.pipe = true; continue; }
    if (op === '(') {
      if (unit) return null;   // `name (` defines a function (or is something this model doesn't follow)
      stack.push({ runIn, T, Fa, FaJ, prevOp, listStart });
      T = runIn; Fa = []; FaJ = []; prevOp = null; listStart = runIn;
      continue;
    }
    if (!endUnit()) return null;
    if (op === ')') {
      const s = stack.pop();
      if (!s) return null;
      ({ runIn, T, Fa, FaJ, prevOp, listStart } = s);
      unit = { start: runIn, segs: [], pipe: false, sub: true };   // the subshell is one command that keeps nothing
      continue;
    }
    if (lastCd && op !== '&&') semiCd = true;
    if (op === '&&') { runIn = T; prevOp = '&&'; }
    else if (op === '||') { runIn = Fa; prevOp = '||'; }
    else if (op === ';' || op === '\n') { runIn = uniq(T.concat(FaJ)); prevOp = null; listStart = runIn; T = runIn; Fa = []; FaJ = []; }
    else if (op === '&') { runIn = listStart; prevOp = null; T = runIn; Fa = []; FaJ = []; }
    else return null;   // ;; ;& ;;& (case) and anything else
    if (runIn.length > MAX_WORLDS || T.length > MAX_WORLDS || Fa.length > MAX_WORLDS) return null;
  }
  if (!endUnit() || stack.length) return null;
  return { ctx, semiCd, blind };
}

// ── A file the command writes and a later segment runs ──────────────────────────────────────────────────────────────
// `awk 'BEGIN{print "x"}' > f; sh f`: whatever the writer program is, the text of the file is not read by any word rule. When a
// later segment of the same command RUNS a file an earlier segment wrote (as the program, as the script of a shell or interpreter,
// awk/sed/make -f, crontab f, source f, sh < f ...), the command is admin (computed-program). Both readings; never lowers a class.
const RUN_SHELL_RE = /^(?:(?:ba|z|da|k|mk|rba|ya|po|c|tc|a)?sh|fish|busybox)$/;
// Narrowed: a file written in the same command and then read by an interpreter (node, python, ruby, perl, php ...) or a compiler is
// classified as before (its own rules), not computed-program. Only shells, source / . and crontab keep the same-command rule.
const RUN_INTERP_RE = /^(?:source|\.|crontab)$/;
// Compilers: the binary they produce with -o is compiler-produced, so running it directly (./prog) is not the same-command rule.
const COMPILER_RE = /^(?:gcc|cc|c\+\+|g\+\+|clang(?:\+\+)?|tcc|go|rustc|javac|java)$/;
const FILE_READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'tac']);
const RUN_F_PROGS = new Set(['awk', 'gawk', 'mawk', 'nawk', 'sed', 'gsed', 'make', 'gmake', 'at', 'batch']);
const RUN_WRITE_HINT_RE = />|(?:^|[\s;&|({])(?:tee|dd|cp|mv|install|sed|gsed)(?![\w.-])|\s-[oO]\b|--output/;
const MAKEFILE_NAMES = new Set(['Makefile', 'makefile', 'GNUmakefile']);
function resolveRunPath(w, cwd) {
  if (typeof w !== 'string' || !w || /[$`*?[\]{}\n\0]/.test(w)) return null;
  return w.startsWith('~/') ? path.join(HOME, w.slice(2)) : path.resolve(cwd, w);
}
/** Output redirections (>, >>, >|, &>, >&file, <>) and input redirections (<) of a segment, outside quotes: { outs: [word], ins: [word] }
 *  (quotes removed). Reads `'x'>f` and `printf x>f&&...` too (no space before the operator). */
function redirectsOf(seg) {
  const outs = [], ins = [];
  const n = seg.length;
  const readWord = (i) => {
    while (i < n && /[ \t]/.test(seg[i])) i++;
    let w = '', j = i;
    while (j < n) {
      const c = seg[j];
      if (c === "'") { const e = seg.indexOf("'", j + 1); if (e < 0) { w += seg.slice(j + 1); j = n; break; } w += seg.slice(j + 1, e); j = e + 1; continue; }
      if (c === '"') { let e = j + 1; while (e < n && seg[e] !== '"') { if (seg[e] === '\\' && e + 1 < n) { w += seg[e + 1]; e += 2; continue; } w += seg[e]; e++; } j = e + 1; continue; }
      if (c === '\\' && j + 1 < n) { w += seg[j + 1]; j += 2; continue; }
      if (/[\s|;&<>()]/.test(c)) break;
      w += c; j++;
    }
    return { w, end: j };
  };
  let q = null;
  for (let i = 0; i < n; i++) {
    const c = seg[i];
    if (q) { if (c === q) q = null; else if (q === '"' && c === '\\') i++; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '>') {
      let j = i + 1;
      if (seg[j] === '(') continue;
      if (seg[j] === '>' || seg[j] === '|') j++;
      else if (seg[j] === '&') {
        const t = readWord(j + 1);
        if (/^(\d+|-)?$/.test(t.w)) { i = t.end - 1; continue; }
        outs.push(t.w); i = t.end - 1; continue;
      }
      const t = readWord(j);
      if (t.w) outs.push(t.w);
      i = Math.max(i, t.end - 1);
      continue;
    }
    if (c === '<') {
      const nx = seg[i + 1];
      if (nx === '<') { i += seg[i + 2] === '<' ? 2 : 1; continue; }
      if (nx === '(' || nx === '&') continue;
      if (nx === '>') { const t = readWord(i + 2); if (t.w) outs.push(t.w); i = Math.max(i + 1, t.end - 1); continue; }
      const t = readWord(i + 1);
      if (t.w) ins.push(t.w);
      i = Math.max(i, t.end - 1);
    }
  }
  return { outs, ins };
}
/** The words of a segment as the shell-scan lexer splits them (leading flow words, ( { ! stripped), or null. */
function runWords(seg) {
  let ws;
  try { ws = rawWords(String(seg).replace(/^[\s({!]+/, '').replace(/[\s)};]+$/, '')); } catch { return null; }
  while (ws.length) { let d; try { d = dequote(ws[0]); } catch { break; } if (FLOW_CONTROL_WORDS.has(d)) ws = ws.slice(1); else break; }
  return ws;
}
/** The files (absolute, per working folder) one segment writes. */
function filesWrittenBy(seg, cwds, compiled = null) {
  if (!RUN_WRITE_HINT_RE.test(seg)) return [];
  const raw = [];   // [word, relativeToDir | null]
  for (const w of redirectsOf(seg).outs) raw.push([w, null]);
  const ws = runWords(seg);
  if (ws) {
    let idx = []; try { idx = commandIndexes(ws); } catch { idx = []; }
    const deq = ws.map(x => { try { return dequote(x); } catch { return x; } });
    for (const k of idx) {
      const name = path.basename(deq[k]);
      const args = [];
      for (let i = k + 1; i < ws.length; i++) {
        if (/^\d*[<>]+&?$|^&>>?$/.test(ws[i])) { i++; continue; }
        if (/^(\d*[<>]|&>)/.test(ws[i])) continue;
        args.push(deq[i]);
      }
      const flags = (a) => a.filter(x => !/^-/.test(x));
      if (name === 'tee') for (const a of flags(args)) raw.push([a, null]);
      if (name === 'dd') for (const a of args) { const m = /^of=(.+)$/.exec(a); if (m) raw.push([m[1], null]); }
      if (name === 'cp' || name === 'mv' || name === 'install') {
        let dir = null;
        for (let j = 0; j < args.length; j++) {
          const x = args[j];
          const lm = /^--target-directory(?:=(.*))?$/.exec(x);
          if (lm) { dir = lm[1] !== undefined ? lm[1] : args[j + 1]; continue; }
          const sm = /^-[A-Za-z]*?t(.*)$/.exec(x);
          if (sm && !x.startsWith('--')) dir = sm[1] || args[j + 1];
        }
        const f = flags(args);
        if (dir) { for (const a of f) raw.push([path.join(dir, path.basename(a)), null]); raw.push([dir, null]); }
        else if (f.length >= 2) {
          const dest = f[f.length - 1], srcs = f.slice(0, -1);
          raw.push([dest, null]);
          // The destination may be a directory, even one an earlier step of this command creates: each source may land inside it under its own name, so both are recorded.
          for (const s of srcs) raw.push([path.join(dest, path.basename(s)), null]);
        }
      }
      if ((name === 'sed' || name === 'gsed') && args.some(a => /^-[A-Za-z]*i|^--in-place/.test(a))) for (const a of flags(args)) raw.push([a, null]);
      for (let j = 0; j < args.length; j++) {
        const a = args[j];
        if (compiled && COMPILER_RE.test(name) && a === '-o' && args[j + 1]) raw.push([args[j + 1], 'compiled']);
        else if ((a === '-o' || a === '-O' || a === '--output' || a === '--output-document' || a === '--output-file') && args[j + 1]) raw.push([args[j + 1], null]);
        const m = /^--output(?:-document|-file)?=(.+)$/.exec(a);
        if (m) raw.push([m[1], null]);
      }
    }
  }
  const out = [];
  for (const [w, kind] of raw) for (const cwd of cwds) {
    const p = resolveRunPath(w, cwd);
    if (!p) continue;
    out.push(p);
    if (compiled) { if (kind === 'compiled') compiled.add(p); else compiled.delete(p); }
  }
  return out;
}
/** Whether the segment runs one of the written files. */
function runsWrittenFile(seg, written, cwds, compiled = new Set()) {
  const ws = runWords(seg);
  if (!ws || !ws.length) return false;
  let idx = []; try { idx = commandIndexes(ws); } catch { return false; }
  const deq = ws.map(x => { try { return dequote(x); } catch { return x; } });
  const hit = (w) => cwds.some(cwd => { const p = resolveRunPath(w, cwd); return !!p && written.has(p); });
  let runner = false;
  for (const k of idx) {
    const word = deq[k], name = path.basename(word);
    if (word.includes('/') && cwds.some(cwd => { const p = resolveRunPath(word, cwd); return !!p && written.has(p) && !compiled.has(p); })) return true;
    const args = [];
    for (let i = k + 1; i < ws.length; i++) {
      if (/^\d*[<>]+&?$|^&>>?$/.test(ws[i])) { i++; continue; }
      if (/^(\d*[<>]|&>)/.test(ws[i])) continue;
      args.push(deq[i]);
    }
    if (name === 'xargs' && args.some(hit)) return true;
    const isRunner = RUN_SHELL_RE.test(name) || RUN_INTERP_RE.test(name);
    // a shell given a script file (sh f, bash -x f): a file written earlier is run; a compiler-built binary given to sh is too
    if (isRunner) { runner = true; if (args.some(hit)) return true; }
    if (RUN_F_PROGS.has(name)) {
      for (let j = 0; j < args.length; j++) {
        const a = args[j];
        if ((a === '-f' || a === '--file' || a === '--makefile') && args[j + 1] && hit(args[j + 1])) return true;
        const m = /^(?:--file=|--makefile=|-f)(.+)$/.exec(a);
        if (m && hit(m[1])) return true;
      }
      if (name === 'make' || name === 'gmake') {
        let dirs = [null];
        for (let j = 0; j < args.length; j++) { const a = args[j]; if ((a === '-C' || a === '--directory') && args[j + 1]) dirs.push(args[j + 1]); const m = /^(?:--directory=|-C)(.+)$/.exec(a); if (m) dirs.push(m[1]); }
        for (const p of written) if (MAKEFILE_NAMES.has(path.basename(p)) && cwds.some(cwd => dirs.some(d => path.dirname(p) === (d === null ? cwd : resolveRunPath(d, cwd))))) return true;
      }
    }
  }
  if (runner) { const { ins } = redirectsOf(seg); if (ins.some(hit)) return true; }
  return false;
}
/** Whether a later segment runs a file an earlier one wrote (segs in order; cwdsOf(k): the folders segment k may run in). */
function runsWrittenInSameCommand(segs, cwdsOf) {
  const written = new Set(), compiled = new Set();
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k];
    if (typeof seg !== 'string') continue;
    const cwds = cwdsOf(k);
    if (written.size && runsWrittenFile(seg, written, cwds, compiled)) return true;
    for (const p of filesWrittenBy(seg, cwds, compiled)) written.add(p);
  }
  return false;
}
/** A shell that runs the contents of a file the checker never sees: `sh < f`, or `cat f | sh` (any reader of a file piped into a shell
 *  that has no script, command string or other argument but -s / -). Whether or not the file was written in the same command. */
function shellRunsFileContents(segs) {
  const info = (seg) => {
    if (typeof seg !== 'string') return null;
    const ws = runWords(seg); if (!ws || !ws.length) return null;
    let idx = []; try { idx = commandIndexes(ws); } catch { return null; }
    const deq = ws.map(x => { try { return dequote(x); } catch { return x; } });
    const out = [];
    for (const k of idx) {
      const name = path.basename(deq[k]), args = [];
      for (let i = k + 1; i < ws.length; i++) {
        if (/^\d*[<>]+&?$|^&>>?$/.test(ws[i])) { i++; continue; }
        if (/^(\d*[<>]|&>)/.test(ws[i])) continue;
        args.push(deq[i]);
      }
      out.push({ name, args });
    }
    return out;
  };
  const shellStdin = (c) => /^(?:(?:ba|z|da|k|mk|rba|ya|po|c|tc|a)?sh)$/.test(c.name) && !c.args.some(a => /^-[A-Za-z]*c/.test(a) && !a.startsWith('--'));
  const SHELL_WORD_RE = /(?:^|[\s;&|({\/'"])(?:(?:ba|z|da|k|mk|rba|ya|po|c|tc|a)?sh)(?![\w.-])/;
  for (let k = 0; k < segs.length; k++) {
    if (typeof segs[k] !== 'string' || !SHELL_WORD_RE.test(segs[k])) continue;   // cheap: no shell named, nothing to judge
    const cs = info(segs[k]); if (!cs) continue;
    for (const c of cs) {
      if (!shellStdin(c)) continue;
      if (redirectsOf(segs[k]).ins.length) return true;
      const bare = c.args.every(a => /^-[A-Za-z]*s[A-Za-z]*$|^-$|^-[A-Za-z]+$|^--(?:login|norc|noprofile|posix)$/.test(a));
      if (!bare || k === 0) continue;
      const prev = info(segs[k - 1]);
      if (prev && prev.some(p => FILE_READERS.has(p.name) && p.args.some(a => !/^-/.test(a)))) return true;
    }
  }
  return false;
}

/** The worst class over a list of segments (sudo anywhere marks the result as run as root). */
function worstOfSegments(segs, opts, assigned, worldsOf = null) {
  let worst = { cls: 'read' };
  let sudo = false, web = null; const also = new Set();
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k];
    // Bash removes quotes from the command word (r''m, 'sudo', $'\x72m') and expands braces in it: read the segment
    // as it is written AND as bash will run it.
    let norm = seg, computed = false;
    try { norm = normalizeSegment(seg); computed = computedProgram(seg, assigned); } catch { computed = true; }
    // A program named by $( ), backticks, a glob (/bin/r[m]) or a variable the command itself assigns (more than once,
    // from something computed, or cut by ${v:1}) can't be known before it runs: at least admin. A program named by a
    // variable the command never assigns ("$PY" x.py) is not caught: a documented limit, see the header.
    if (computed && SEVERITY.admin > SEVERITY[worst.cls]) worst = { cls: 'admin', rule: 'computed-program', reason: 'the program it runs is computed when it runs ($( ), backticks, a wildcard or a variable)' };
    // A top-level segment is judged in every world it can run in (trackFolders: its folder and once-assigned variables);
    // every other segment (substitutions, code strings, heredoc bodies, substitution candidates) as today.
    let worlds = worldsOf && worldsOf.get(k);
    // An option that moves where relative operands land (cp -t DIR, env -C DIR, git -C, sudo -D) is not modelled: such a
    // segment is also judged as before (null = today's reading), so following the cd never makes it laxer.
    if (worlds && relocatesOperands(seg)) worlds = worlds.concat([null]);
    for (const text of norm === seg ? [seg] : [seg, norm]) {
      for (const w of worlds || [null]) {
        const r = w ? classifySegment(substituteVars(text, w.vars), { ...opts, cwd: w.cwd }) : classifySegment(text, opts);
        if (r.sudo) sudo = true;
        if (r.web && !web) web = r.web;
        if (r.also) for (const a of r.also) also.add(a);
        if (SEVERITY[r.cls] > SEVERITY[worst.cls]) worst = r;
      }
    }
  }
  // a file written by one segment and run by a later one: its text was never read (a stricter class stays)
  if (SEVERITY[worst.cls] < SEVERITY.admin) {
    try {
      const base = path.resolve(opts.cwd || HUB_ROOT);
      const cwdsOf = (k) => { const w = worldsOf && worldsOf.get(k); return w ? [...new Set([base, ...w.map(x => x.cwd)])] : [base]; };
      if (runsWrittenInSameCommand(segs, cwdsOf)) worst = { ...worst, cls: 'admin', rule: 'computed-program', reason: 'runs a file it wrote in the same command' };
    } catch { /* the reading above stands */ }
  }
  if (SEVERITY[worst.cls] < SEVERITY.admin) {
    try {
      if (shellRunsFileContents(segs)) worst = { ...worst, cls: 'admin', rule: 'computed-program', reason: 'a shell runs the contents of a file (cat f | sh, sh < f) that were never read' };
    } catch { /* the reading above stands */ }
  }
  if (web && !worst.web) worst = { ...worst, web };   // a download in any segment survives, whatever segment is the worst
  if (also.size) worst = { ...worst, also: [...new Set([...(worst.also || []), ...also])].filter(c => c !== worst.cls) };
  return sudo ? { ...worst, sudo: true, reason: worst.sudo ? worst.reason : `${worst.reason ? worst.reason + '; ' : ''}runs as root (sudo)` } : worst;
}

/** The previous classifier, kept as one of the fail-closed readings: it cuts the command after the first heredoc's
 *  opening line and splits only on && || ; | (never on newlines). */
function legacyClassifyCommand(command, { cwd = HUB_ROOT, roots = [], agentName = '', boxed = false, localNetwork = false, keyRoots = null } = {}) {
  let text = String(command || '');
  // A heredoc body (python3 - <<'EOF' ... EOF) is data for the program, not shell: classify only the
  // command line that introduces it. (Paths the program itself writes are a known limit, see the header.)
  const hd = text.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n]*\n/);
  if (hd) text = text.slice(0, hd.index + hd[0].length);
  // split on pipes and chains but not inside quotes (good enough for classification)
  const segs = text.split(OLD_SPLIT_RE);
  let worst = { cls: 'read' };
  let sudo = false, web = null; const also = new Set();
  for (const seg of segs) {
    const r = classifySegment(seg, { cwd, roots, agentName, boxed, localNetwork, keyRoots });
    if (r.sudo) sudo = true;
    if (r.web && !web) web = r.web;
    if (r.also) for (const a of r.also) also.add(a);
    if (SEVERITY[r.cls] > SEVERITY[worst.cls]) worst = r;
  }
  if (web && !worst.web) worst = { ...worst, web };
  if (also.size) worst = { ...worst, also: [...new Set([...(worst.also || []), ...also])].filter(c => c !== worst.cls) };
  return sudo ? { ...worst, sudo: true, reason: worst.sudo ? worst.reason : `${worst.reason ? worst.reason + '; ' : ''}runs as root (sudo)` } : worst;
}

/** Classify a shell command for an agent. Returns { cls, reason, paths } for the worst segment. The command is
 *  lexed by lib/shell-scan (quotes, substitutions, newlines, heredocs); when the lexer cannot model it with
 *  confidence the result is the worst of the scan, the legacy reading and every physical line, marked uncertain. */
// byAction: true / false forces the by-action reading (behaviour change command-check-by-action) on / off; undefined reads the switch.
// A command the lexer could not read is always judged by the word rules (the strict reading), whatever the switch says.
// allow: the agent's allowances for this judgement ({ scratch, envPaths, appendFiles, freshShell }: allowOf(policy, freshShell));
// absent: none (a nested judgement keeps the running ones). freshShell is true only for the hub's own `bash -c`: envPaths act only then.
function classifyCommand(command, { cwd = HUB_ROOT, roots = [], agentName = '', boxed = false, localNetwork = false, keyRoots = null, byAction, allow } = {}) {
  try { return withAllow(allow, () => withByAction(byAction, () => classifyCommandEnv(command, { cwd, roots, agentName, boxed, localNetwork, keyRoots }))); } catch { return checkerError(); }
}

/** Names in envPaths that the command may use as the hub's own value: not assigned, exported, unset, declared, read or otherwise
 *  named as a bare word anywhere in it (also with its quotes and backslashes removed), and not a ${NAME:=x}-style form. */
function untouchedEnvNames(text, envPaths) {
  const plain = text.replace(/['"\\]/g, '');
  // eval, source and . as a command run text that is not seen here: no name is trusted
  if (/(^|[\s;&|(){}`!])(eval|source)(?![\w-])/.test(plain) || /(^|[;&|(\n{]|\b(?:then|do|else|builtin|command|exec|time|nohup|env|sudo))\s*\.(?=\s|$)/.test(plain)) return [];
  const names = [];
  for (const n of Object.keys(envPaths || {})) {
    const v = envPaths[n];
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) || typeof v !== 'string' || !path.isAbsolute(v) || !SAFE_VALUE_RE.test(v)) continue;
    const bare = new RegExp(`(?<![$\\w{])${n}(?!\\w)`);
    const braceForm = new RegExp(`\\$\\{!?${n}(?!\\})`);
    if (bare.test(text) || bare.test(plain) || braceForm.test(text) || braceForm.test(plain)) continue;
    names.push(n);
  }
  return names;
}
/** text with $NAME and ${NAME} of the allowed envPaths replaced by their values (outside single quotes), as the hub's shell will expand them. */
function substituteEnvPaths(text, envPaths) {
  if (!text.includes('$')) return text;
  const names = untouchedEnvNames(text, envPaths);
  if (!names.length) return text;
  return substituteVars(text, new Map(names.map(n => [n, envPaths[n]])));
}
function classifyCommandEnv(command, o) {
  const A = ALLOW_CTX;
  const text = String(command || '');
  if (A && A.freshShell && Object.keys(A.envPaths).length) {
    let t2 = text;
    try {
      // the hub sets SCRATCH in the shell only when the scratch folder is a real directory (not a link)
      const ep = {};
      for (const n of Object.keys(A.envPaths)) {
        if (n === 'SCRATCH' && !scratchPathUsable(A.envPaths[n])) continue;
        ep[n] = A.envPaths[n];
      }
      t2 = substituteEnvPaths(text, ep);
    } catch { t2 = text; }
    if (t2 !== text) {
      const r = classifyCommandIn(t2, o);
      // a command the lexer could not read is judged as written (the variables stay computed)
      if (!r.uncertain) return !r.rule && (r.cls === 'read' || r.cls === 'write_inside') ? { ...r, rule: 'env-path' } : r;
    }
  }
  return classifyCommandIn(text, o);
}
/** What a classification that threw yields: never an exception, a deny-level (admin) result with a plain reason. */
function checkerError() { return { cls: 'admin', rule: 'checker-error', reason: 'the command checker could not read this command' }; }
function classifyCommandIn(command, o) { return withHomeValues(String(command || ''), () => classifyCommandBoth(command, o), (judge) => {
  const r = judge();   // refused, never milder than what the rest of the command is
  return SEVERITY[r.cls] >= SEVERITY.admin ? r : { ...r, ...checkerError(), reason: 'the command sets HOME too many times to be read' };
}); }
function classifyCommandBoth(command, { cwd, roots, agentName, boxed, localNetwork, keyRoots }) {
  const text = String(command || '');
  const opts = { cwd, roots, agentName, boxed: boxed === true, localNetwork: localNetwork === true, keyRoots };
  const prevKeep = KEEP_PAREN;
  KEEP_PAREN = prevKeep || redirectsUnsure(text);
  try {
    const r = classifyCommandText(text, opts);
    if (SPACED || !GLUE_HINT_RE.test(text)) return r;
    // A redirection glued to a word (echo x>f, tee>log f): bash reads it as if a blank stood before it, so the command is also
    // judged in that form, and the stricter answer counts.
    // (its closed streams, $(ls>/dev/null), are judged segment by segment: every glued redirection has its blank there, in nested
    // code too. The reading above, of the command as written, keeps the whole-command caution.)
    const r2 = spacedReading(text, (t) => { KEEP_PAREN = CRONTAB_WRITE_RE.test(t.replace(/['"\\]/g, '')); return classifyCommandText(t, opts); });
    const [hi, lo] = SEVERITY[r2.cls] > SEVERITY[r.cls] ? [r2, r] : [r, r2];
    // what either reading saw besides its class counts: root, a download, a second class
    const also = [...new Set([...(hi.also || []), ...(lo.also || [])])].filter(c => c !== hi.cls);
    return { ...hi, ...(lo.sudo && !hi.sudo ? { sudo: true } : {}), ...(lo.web && !hi.web ? { web: lo.web } : {}), ...(also.length ? { also } : {}) };
  } finally { KEEP_PAREN = prevKeep; }
}
const GLUE_HINT_RE = /[<>]/;   // only a command without any needs no second reading; the lexer decides what is glued
let SPACED = false;   // inside spacedReading
/** fn(text with the blanks put in), every scan inside it handing out its segments the same way. */
function spacedReading(text, fn) {
  const prev = SPACED;
  SPACED = true;
  try { return withSpacedRedirects(() => fn(spaceRedirects(text))); } finally { SPACED = prev; }
}
function classifyCommandText(text, opts) {
  const { cwd, boxed } = opts;
  let scan, result, track = null;
  try {
    scan = scanCommand(text);
    // a cd into an existing folder may be taken to succeed (trustCd), never for a boxed agent: the box sees its own folders
    if (scan.ok) { try { track = trackFolders(scan, cwd, { trustCd: boxed !== true }); } catch { track = null; } }
    // the by-action reading only when the command was read with confidence; otherwise the word rules for the whole command
    // (the rm and append allowances act only on a command the lexer read with confidence)
    const wordMode = !(byActionOn() && scan.ok);
    const dataOk = scan.ok && wordMode && dataOnlyOk(text);
    result = withAllow(scan.ok ? undefined : null, () => withByAction(byActionOn() && scan.ok, () => {
      const prevData = DATA_OK, prevRead = DATA_READ, prevNames = NAMES_OK; const prevKill = KILL_TEXT_OK; KILL_TEXT_OK = killTextsCount(text, scan); NAMES_OK = scan.ok && fileNamesOk(text, scan); DATA_OK = dataOk; DATA_READ = scan.ok && wordMode && !dataOk && writesSomething(text);
      try {
        const r = worstOfSegments(scan.segments, opts, scan.assigned, track && track.ctx);
        return byActionOn() ? sqlDropBump(r, scan.segments, text) : r;
      } finally { DATA_OK = prevData; DATA_READ = prevRead; NAMES_OK = prevNames; KILL_TEXT_OK = prevKill; }
    }));
  } catch { scan = { ok: false }; result = { cls: 'read' }; }
  // a text piped into a shell or interpreter is code, whatever the reading: the whole text (quoted words too) meets the word rules
  if (scan.ok && SEVERITY[result.cls] < SEVERITY.destroy) {
    try {
      const piped = pipedIntoCode(text);
      // with the quoted bodies set apart, only the kill rule can fall away; every other rule word is judged as before
      const bodies = piped && text.search(KILL_WORDS_RE) >= 0 ? inertBodies(text, scan, track || (text.includes('<<') ? trackBeforeLoops(scan, cwd, { trustCd: boxed !== true }) : null)) : null;
      const killIsText = !!bodies && !pipedIntoCode(text, bodies);
      if (piped) {
        let pr = null;
        for (let i = 0; i < DESTROY_RE.length; i++) { if (killIsText && DESTROY_RULE[i] === 'kill-process') continue; const m = DESTROY_RE[i].exec(text); if (m) { pr = { cls: 'destroy', rule: DESTROY_RULE[i], reason: `${RULE_HELP[DESTROY_RULE[i]] ? RULE_HELP[DESTROY_RULE[i]].reason : 'destructive command'}${wordNote(m)}` }; break; } }
        if (!pr) for (let i = 0; i < SEND_RE.length; i++) { const m = SEND_RE[i].exec(text); if (m) { pr = { cls: 'send', rule: SEND_RULE[i], reason: `leaves the machine${wordNote(m)}` }; break; } }
        if (pr && SEVERITY[pr.cls] > SEVERITY[result.cls]) result = pr;   // only ever more severe; an admin class stays
      }
    } catch { /* the reading above stands */ }
  }
  if (scan.ok) {
    // A write refused after a cd joined with ; (or a new line, & or ||): the cd may fail and the command go on in the
    // working folder, so the write was judged there too. Joining it with && is the fix; say so.
    if (track && track.semiCd && (result.cls === 'write_outside' || result.cls === 'admin')) {
      result = { ...result, reason: `${result.reason ? result.reason + '; ' : ''}a cd joined with ; or a new line may fail and leave the command in ${path.resolve(cwd || HUB_ROOT)}: join it with && (cd <folder> && ...)` };
    }
    return result;
  }
  return withAllow(null, () => withByAction(false, () => classifyUnread(text, opts, scan, result)));
}
/** The strict reading of a command the lexer could not read with confidence (always the word rules, whatever the switch says). */
function classifyUnread(text, opts, scan, result) {
  // Every physical line as a command, read as written and as bash runs it. On one line that already covers the legacy
  // reading (its heredoc cut needs a newline), so the legacy classifier runs only for several lines.
  const multi = text.includes('\n');
  const candidates = multi ? [legacyClassifyCommand(text, opts)] : [];
  const pieces = (multi ? text.split('\n') : [text]).flatMap(line => line.split(OLD_SPLIT_RE));
  candidates.push(worstOfSegments(pieces, opts, scan.assigned));
  // The program word can't be trusted in a command the lexer could not read (`esac) r''m -rf x`): every word is also
  // read with its quotes removed. Only reads stricter, and only here.
  try { candidates.push(worstOfSegments(pieces.map(p => rawWords(p).map(dequote).join(' ')), opts, scan.assigned)); } catch { /* the readings above stand */ }
  // ((a);(b)) is two subshells: the programs in it are read without the brackets that hide their names
  if ((scan.problems || []).includes('ambiguous arithmetic or subshell')) candidates.push(worstOfSegments(pieces.flatMap(p => p.split(/[();|]+|(?<![<>])&(?!>)/)).filter(x => x && x.trim()).map(x => (SPACED ? spaceRedirects(x) : x)), opts, scan.assigned));
  let worst = result;
  for (const r of candidates) if (SEVERITY[r.cls] > SEVERITY[worst.cls]) worst = r;
  const web = [result, ...candidates].map(r => r && r.web).find(Boolean);   // a download seen by any reading survives
  const also = [...new Set([result, ...candidates].flatMap(r => (r && r.also) || []))].filter(c => c !== worst.cls);
  return { ...worst, ...(web ? { web } : {}), ...(also.length ? { also } : {}), uncertain: true };
}

/** A folder that exists and this process may enter (search permission), as a cd into it needs. */
function enterableDir(p) {
  try { return fs.statSync(p).isDirectory() && (fs.accessSync(p, fs.constants.X_OK), true); } catch { return false; }
}

/**
 * kernelPath(abs) -> where the file system really takes an absolute path written with `..` parts: links are followed one
 * component at a time and a `..` applies to the folder actually reached, as the kernel does (path.resolve folds `..`
 * first, so X/link/../f becomes X/f even when X/link points elsewhere). Results:
 *   { status: 'ok', path }       every component exists (or only the last is missing: a file the command would create,
 *                                in the real parent folder);
 *   { status: 'missing' }        an earlier component is not there (ENOENT);
 *   { status: 'loop' }           more than maxLinks links (a link loop);
 *   { status: 'unknown' }        any other lookup error, a file used as a folder, or a relative path.
 */
function kernelPath(p, { maxLinks = 40, fs: f = fs } = {}) {
  const s = String(p == null ? '' : p);
  if (!path.isAbsolute(s)) return { status: 'unknown' };
  let todo = s.split('/').filter(c => c && c !== '.');
  let cur = '/', links = 0;
  while (todo.length) {
    const c = todo.shift();
    if (c === '..') { cur = path.dirname(cur); continue; }
    const next = cur === '/' ? '/' + c : cur + '/' + c;
    let st;
    try { st = f.lstatSync(next); } catch (e) {
      if (!(e && e.code === 'ENOENT')) return { status: 'unknown' };
      return todo.length ? { status: 'missing' } : { status: 'ok', path: next };
    }
    if (st.isSymbolicLink()) {
      if (++links > maxLinks) return { status: 'loop' };
      let t;
      try { t = f.readlinkSync(next); } catch { return { status: 'unknown' }; }
      if (t.startsWith('/')) cur = '/';
      todo = t.split('/').filter(x => x && x !== '.').concat(todo);
      continue;
    }
    if (todo.length && !st.isDirectory()) return { status: 'unknown' };
    cur = next;
  }
  return { status: 'ok', path: cur };
}

/**
 * The `..` paths a segment names: map = { path as expandPath folds it -> kernelPath of the path as written }; plain = the
 * folded paths the segment also names without a `..` (those stay as they are). Two `..` words that fold to one path but
 * reach different places give 'unknown' (nothing is opened for it).
 */
function dotDotTargets(seg, cwd) {
  let words;
  try { words = rawWords(seg).map(w => { try { return dequote(w); } catch { return w; } }); } catch { words = String(seg).split(/\s+/); }
  return dotDotOfWords(words, cwd);
}
/** dotDotTargets for words already split (a file tool's one path is one word, spaces and all). */
function dotDotOfWords(words, cwd) {
  const map = new Map(), plain = new Set();
  for (const w of words) {
    if (typeof w !== 'string') continue;
    for (const t of new Set([w, w.replace(/^[^=]*=/, ''), w.replace(/^\d*[<>]+&?/, '')])) {
      if (!t || !(/[/~]/.test(t) || t === '..')) continue;
      const folded = expandPath(t, cwd);
      if (!folded) continue;
      if (!t.split('/').includes('..')) { plain.add(folded); continue; }
      const raw = t.startsWith('~/') ? HOME + t.slice(1) : path.isAbsolute(t) ? t : `${cwd || HUB_ROOT}/${t}`;
      const k = kernelPath(raw);
      // every place the words reach is kept (all): the policy check judges each and the strictest counts; two different
      // places for one folded path make the entry itself 'unknown', so the widening list opens nothing for it
      const had = map.get(folded);
      const all = had ? had.all.concat(had.all.some(x => x.status === k.status && x.path === k.path) ? [] : [k]) : [k];
      map.set(folded, all.length > 1 ? { status: 'unknown', all } : { ...k, all });
    }
  }
  return { map, plain };
}

const WRITE_RANK = { write_inside: 0, write_outside: 1, admin: 2 };

/**
 * The absolute paths a command names that sit above an agent's baseline, for the command lockbox's per-command
 * widening: writes = paths classifyPath calls write_outside or admin; reads = paths classifyReadPath calls admin.
 * Built from the helpers classifySegment uses (redirectTargets/verbTargets through pathsIn, allPathsIn); it reads the
 * same segments classifyCommand reads, and changes no classification.
 */
function pathsOf(command, o = {}) { return withHomeValues(String(command || ''), () => pathsOfBoth(command, o), (list) => list()); }   // (a refused command: nothing more is listed for it)
function pathsOfBoth(command, o) {
  const text = String(command || '');
  const a = pathsOfText(text, o);
  if (!GLUE_HINT_RE.test(text)) return a;
  const b = spacedReading(text, (t) => pathsOfText(t, o));   // the reading classifyCommand judged too
  return { writes: [...new Set([...a.writes, ...b.writes])], reads: [...new Set([...a.reads, ...b.reads])] };
}
function pathsOfText(text, { cwd = HUB_ROOT, roots = [], agentName = '', keyRoots = null } = {}) {
  const opts = { roots, agentName, keyRoots };   // keyRoots: policyFor's; a key named file there is the agent's own, not above its baseline
  const writes = new Set(), reads = new Set();
  let segs;
  try { const scan = scanCommand(text); segs = scan.ok ? scan.segments : text.split('\n').flatMap(line => line.split(OLD_SPLIT_RE)); } catch { segs = text.split('\n').flatMap(line => line.split(OLD_SPLIT_RE)); }
  for (const seg of segs) {
    let norm = seg;
    try { norm = normalizeSegment(seg); } catch { /* the segment as written stands */ }
    for (const s of norm === seg ? [seg] : [seg, norm]) {
      // the same `..` rule as classifySegment: a segment holding one gets no key exemption, so its key paths widen the box
      const segOpts = { ...opts, keyRoots: keyRootsFor(s, keyRootsFor(seg, keyRoots)) };
      // A path written with `..` is opened where the file system really takes it (kernelPath), and only when the policy
      // check judged it at least as high (cls: the class decide gives, the stricter of the folded and the real path):
      // never wider than what was approved. A missing folder on the way keeps the path as typed; a link loop or an
      // unreadable step opens nothing for it.
      const dd = dotDotTargets(s, cwd);
      const judged = (fn) => withDotDot(dd, fn);
      const place = (p, cls, judge, rank, listed) => {
        const k = dd.map.get(p), out = [];
        if (!k || dd.plain.has(p)) { if (listed(cls)) out.push(p); if (!k) return out; }   // also named without `..`: kept
        if (k.status === 'missing') { if (listed(cls) && !out.includes(p)) out.push(p); return out; }
        if (k.status !== 'ok') return out;
        const real = judge(k.path);
        if (listed(real) && rank(real) <= rank(cls)) out.push(k.path);
        return out;
      };
      const wListed = (c) => c === 'write_outside' || c === 'admin';
      for (const p of pathsIn(s, cwd, (x) => writeClass(x, segOpts))) for (const q of place(p, judged(() => classifyPath(p, segOpts)), (x) => classifyPath(x, segOpts), (c) => WRITE_RANK[c] || 0, wListed)) writes.add(q);
      const rListed = (c) => c === 'admin';
      for (const p of readPathsIn(s, cwd)) for (const q of place(p, judged(() => classifyReadPath(p, segOpts)), (x) => classifyReadPath(x, segOpts), (c) => (c === 'admin' ? 1 : 0), rListed)) reads.add(q);
    }
  }
  return { writes: [...writes], reads: [...reads] };
}

// ── Tool classification (all paths) ──────────────────────────────────

const HUB_READ = new Set(['read_memory', 'read_session_notes', 'read_shared_memory', 'search_shared_memory', 'list_agents', 'team_usage', 'read_tiger_team_archive', 'recall', 'recall_context', 'record_list', 'figure_lookup',
  'list_jobs', 'job_status', 'list_scheduled_tasks', 'comms_channels', 'wallet_status', 'wallet_balances', 'wallet_read_contract', 'wallet_quote_swap',
  'my_agents', 'my_agent_files',   // a person's own lead (lib/own-agents): only that person's agents, and the tool asks the rule
  'board_list', 'board_read']);   // team boards (lib/board-tools): board_read brings other agents' text in, so it is NOT in settings-tool's untainted list
const HUB_WRITE_INSIDE = new Set(['write_memory', 'append_memory', 'write_session_notes', 'write_shared_memory', 'ask_user', 'request_agent', 'rename_me', 'for_owner', 'voice_interrupt_reminder', 'record_write', 'figure_record', 'compress_context', 'generate_image', 'feature_guide',
  'board_post', 'board_create', 'board_members',   // team boards (lib/board-tools): notes and members live in the hub's own data; who may join is checked in the tool
  'create_my_agent', 'change_my_agent', 'delete_my_agent', 'my_team',   // a person's own lead: lib/own-agents decides each call (the switch, a turn that person typed, only their agents); create_agent stays an admin tool
  'approval_advice',   // keeps the agent's advice for its next approval card in memory (lib/approval-advice)
  'mail_draft']);   // a draft waits in the agent's mailbox for the owner; nothing is sent (lib/agent-mail/tools)
// The agent mailbox's readers bring text written by outsiders into the turn, like a fetched web page: class web, and (settings-tool
// taintsTurn: every tool outside the short allowlist taints) the turn is tainted afterwards, so later sensitive actions get the same extra care.
const HUB_MAIL_READ = new Set(['mail_search', 'mail_read']);
const HUB_DELEGATE = new Set(['consult_agent', 'spawn_workers', 'schedule_task', 'cancel_scheduled_task', 'job_cancel', 'start_tiger_team', 'create_task', 'continue_tiger_team']);
const SKILL_READ_RE = /(^|_)(list|get|read|search|fetch|query|check|preview|describe|find|lookup|history|status|show|view)(_|$)/i;
const SKILL_SEND_RE = /send|post|reply|comment|create_issue|create_pull|merge|push|share|invite|publish|email|message|notify|webhook/i;

// Pluggable classifiers (lib/connectors registers one for "<connector>__<tool>" names): consulted before the
// generic skill-name heuristics, first non-null answer wins.
const EXTRA_CLASSIFIERS = [];
function registerToolClassifier(fn) { if (typeof fn === 'function' && !EXTRA_CLASSIFIERS.includes(fn)) EXTRA_CLASSIFIERS.push(fn); return () => { const i = EXTRA_CLASSIFIERS.indexOf(fn); if (i >= 0) EXTRA_CLASSIFIERS.splice(i, 1); }; }

// A module turn's own tools ("<module id>__<tool>", offered by the hub for that turn only): classified read, which is not a decided
// class, so the gate lets the call through; the module's guard and the manifest's classes govern the call itself. Registered here,
// ahead of lib/connectors' classifier, so that the turn's role (which denies every decided class) never blocks its own tools.
// Any other name, or any other agent, is not answered here.
registerToolClassifier(({ tool, agentName }) => {
  try {
    const tw = require('./temporal-workers');
    const v = tw.isModuleTurn(agentName) ? tw.getVirtual(agentName) : null;
    if (!v || !v.moduleTurn) return null;
    return v.moduleTurn.tools.some(t => t.name === tool) ? { cls: 'read', summary: '' } : null;
  } catch { return null; }
});

function stripMcp(name) {
  const m = String(name || '').match(/^mcp__[^_]+(?:_[^_]+)*__(.+)$/);
  return m ? m[1] : String(name || '');
}

function summarize(input, keys) {
  for (const k of keys) { const v = input && input[k]; if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 160); }
  return '';
}

/**
 * classifyTool({ tool, input, agent, policy, cwd }) -> { cls, summary, detail, destKey }
 * tool: SDK built-in name (Bash, Write...), hub MCP name (mcp__agent-hub__consult_agent or consult_agent),
 * or a skill tool (slack__send_message, github__create_issue).
 */
/** The destKey of a WebFetch: the host of an http(s) URL, else 'unparsed' (no scheme, file:, empty, unreadable). */
function webFetchDest(url) {
  try { const u = new URL(String(url || '').trim()); if (/^https?:$/.test(u.protocol) && u.hostname) return u.hostname; } catch { /* unparsed */ }
  return 'unparsed';
}

function classifyTool({ byAction, ...args }) {
  try { return withByAction(byAction, () => classifyToolIn(args)); } catch { return checkerError(); }
}
function classifyToolIn({ tool, input = {}, agentName = '', policy, cwd, boxed = false, freshShell = false }) {
  const name = String(tool || '');
  const bare = stripMcp(name);
  boxed = boxed === true;   // the agent runs in a box: its ~ and $HOME are /home/agent there, and its sign-in folders are protected
  const roots = (policy && policy.roots) || [];
  const wsCwd = cwd || path.join(HUB_ROOT, 'workspaces', agentName || '');
  const inp = input && typeof input === 'object' ? input : {};
  // The hub's own hands (lib/hub-tools) reach a Claude-client agent as the MCP server "hub": mcp__hub__Bash is
  // the same shell as Bash and is classified the same way. (Found by the 2026-10-16 security review, F04: before
  // this the names fell through to the "read" default and hub-hands agents were never gated.)
  const builtin = /^mcp__hub__/.test(name) ? bare : name;

  // Claude client built-ins (and the hub's hands under the same names)
  if (['WebSearch', 'WebFetch'].includes(builtin)) return { cls: 'web', summary: summarize(inp, ['url', 'query']), destKey: builtin === 'WebSearch' ? 'search' : webFetchDest(inp.url) };
  if (['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'].includes(builtin)) {
    const p = inp.file_path || inp.notebook_path || inp.path || '';
    const abs = p ? expandPath(boxed ? boxify(p) : p, wsCwd) : '';
    // a `..` in the path as written may climb out of a linked folder before it is collapsed here: no key exemption then.
    // The file tools themselves fold `..` before they touch the file (lib/hub-tools path.resolve), so the folded path is
    // the one they read: no kernelPath lookup here (that is for shell commands, where the kernel resolves the path).
    const cls = abs ? classifyReadPath(abs, { roots, agentName, boxed, keyRoots: keyRootsFor(p, policy && policy.keyRoots) }) : 'read';
    return { cls, ...(cls === 'admin' ? { rule: 'secret-read' } : cls === 'read_outside' ? { rule: 'read-outside' } : {}), summary: abs || summarize(inp, ['pattern', 'query']), detail: abs ? { path: abs } : undefined, destKey: abs ? path.dirname(abs) : '' };
  }
  if (['TodoWrite', 'TodoRead', 'ToolSearch', 'Monitor', 'ListAgents', 'Skill'].includes(builtin)) return { cls: 'read', summary: '' };
  if (['Agent', 'Task', 'SendMessage', 'Workflow'].includes(builtin)) return { cls: 'delegate', summary: summarize(inp, ['description', 'prompt']) };
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(builtin)) {
    const raw = inp.file_path || inp.notebook_path || '';
    const p = expandPath(boxed ? boxify(raw) : raw, wsCwd);
    // judged as folded: the file tools fold `..` before they write (see the Read branch above)
    const cls = classifyPath(p, { roots, agentName, boxed });
    return { cls, ...(ruleOfWrite(cls) ? { rule: ruleOfWrite(cls) } : {}), summary: p || '(no path)', detail: { path: p }, destKey: p ? path.dirname(p) : '' };
  }
  // Restarting the hub ends every agent's turn: an admin action, never a plain read (review F50).
  if (bare === 'RestartHub') return { cls: 'admin', rule: 'admin-tool', summary: 'restart the hub', detail: { reason: summarize(inp, ['reason', 'resume']) }, destKey: 'RestartHub' };
  if (builtin === 'Bash') {
    const cmd = String(inp.command || '');
    const r = classifyCommand(cmd, { cwd: wsCwd, roots, agentName, boxed, localNetwork: !!(policy && policy.localNetwork), keyRoots: (policy && policy.keyRoots) || null, allow: allowOf(policy, freshShell === true, boxed) });
    const dest = r.cls === 'web' && r.web ? r.web : r.cls === 'send' ? (hostOf((cmd.match(/https?:\/\/[^\s'"]+/) || [''])[0]) || (cmd.match(/--to\s+(\S+)/) || [])[1] || (cmd.match(/\b(\S+@\S+)\b/) || [])[1] || cmd.split(/\s+/)[0]) :
      r.paths && r.paths.length ? path.dirname(r.paths[0]) : cmd.split(/\s+/)[0];
    return { cls: r.cls, ...(r.rule ? { rule: r.rule } : {}), summary: cmd.slice(0, 200), detail: { command: cmd.slice(0, 2000), reason: r.reason, paths: r.paths, ...(r.sudo ? { sudo: true } : {}), ...(r.web ? { webAlso: r.web } : {}) }, ...(r.web ? { webAlso: r.web } : {}), ...(r.also && r.also.length ? { alsoClasses: r.also } : {}), destKey: dest };
  }

  // The sealed web browser (lib/browser-tools): reaches the internet like WebFetch, so the same class; the host is the destination of an open
  if (/^browser_(open|click|type|scroll|back|screenshot|close)$/.test(bare)) return { cls: 'web', summary: summarize(inp, ['url', 'target', 'direction']), destKey: bare === 'browser_open' ? webFetchDest(inp.url) : 'browser' };

  // Hub tools
  if (HUB_MAIL_READ.has(bare)) return { cls: 'web', summary: summarize(inp, ['query', 'id', 'threadId']), destKey: 'mailbox' };
  if (HUB_READ.has(bare)) return { cls: 'read', summary: summarize(inp, ['section', 'topic', 'query', 'id']) };
  if (HUB_WRITE_INSIDE.has(bare)) return { cls: 'write_inside', summary: summarize(inp, ['section', 'topic', 'question']) };
  if (HUB_DELEGATE.has(bare)) return { cls: 'delegate', summary: summarize(inp, ['agent', 'label', 'prompt', 'objective']) };
  // deep_research: asking or changing the person's choice is like ask_user; starting a run hands work to workers (lib/research)
  if (bare === 'deep_research') return inp.action === 'start'
    ? { cls: 'delegate', summary: `deep research: ${summarize(inp, ['question'])}`.trim() }
    : { cls: 'write_inside', summary: summarize(inp, ['question', 'choice']) };
  if (bare === 'run_job') {
    const cmd = String(inp.command || '');
    const r = classifyCommand(cmd, { cwd: wsCwd, roots, agentName, boxed, localNetwork: !!(policy && policy.localNetwork), keyRoots: (policy && policy.keyRoots) || null, allow: allowOf(policy, false, boxed) });
    const cls = SEVERITY[r.cls] > SEVERITY.delegate ? r.cls : 'delegate';
    return { cls, ...(cls === r.cls && r.rule ? { rule: r.rule } : {}), summary: `${inp.name || 'job'}: ${cmd.slice(0, 160)}`, detail: { command: cmd.slice(0, 2000), reason: r.reason, paths: r.paths, ...(r.sudo ? { sudo: true } : {}), ...(r.web ? { webAlso: r.web } : {}) }, ...(r.web ? { webAlso: r.web } : {}), ...(r.also && r.also.length ? { alsoClasses: r.also } : {}), destKey: r.cls === 'web' && r.web ? r.web : r.paths && r.paths.length ? path.dirname(r.paths[0]) : cmd.split(/\s+/)[0] };
  }
  if (bare === 'create_agent') return { cls: 'admin', rule: 'admin-tool', summary: `create agent ${inp.name || ''}`, detail: { name: inp.name, model: inp.model }, destKey: 'create_agent' };
  if (bare === 'comms_send') return { cls: 'send', rule: 'send-tool', summary: `${inp.channel || 'message'} to ${inp.to || '?'}: ${String(inp.text || '').slice(0, 120)}`, detail: { channel: inp.channel, to: inp.to, text: String(inp.text || '').slice(0, 2000) }, destKey: `${inp.channel || ''}:${inp.to || ''}` };
  // mail_send: an email leaves from the agent's own mailbox (class send, one destination per mailbox). The text is never put in the summary or detail.
  if (bare === 'mail_send') {
    const list = (v) => (Array.isArray(v) ? v : (typeof v === 'string' && v ? [v] : [])).map((x) => String(x).slice(0, 120)).slice(0, 10);
    const to = list(inp.to), cc = list(inp.cc), subject = String(inp.subject || '').replace(/[\r\n]+/g, ' ').slice(0, 140);
    return { cls: 'send', rule: 'send-tool', summary: `email "${subject}" to ${[...to, ...cc].join(', ') || '?'}`, detail: { to, cc, subject }, destKey: `mailbox:${agentName}` };
  }
  if (/^wallet_|^hl_/.test(bare)) return { cls: 'money', rule: 'money', summary: summarize(inp, ['coin', 'to', 'amount']), destKey: bare };

  for (const fn of EXTRA_CLASSIFIERS) { try { const r = fn({ tool: bare, input: inp, agentName }); if (r && r.cls) return r; } catch {} }
  // Skill tools (slack__, github__, google_workspace__, ...)
  if (/__/.test(bare) || /^(slack|github|google|gmail|notion|jira|linear)/i.test(bare)) {
    if (SKILL_READ_RE.test(bare)) return { cls: 'read_outside', rule: 'read-outside', summary: `${bare} ${summarize(inp, ['query', 'channel_id', 'owner'])}`.trim(), destKey: bare };   // the admin's external accounts
    if (SKILL_SEND_RE.test(bare)) return { cls: 'send', rule: 'send-tool', summary: summarize(inp, ['channel_id', 'to', 'title', 'text', 'body']), detail: { tool: bare, input: JSON.stringify(inp).slice(0, 2000) }, destKey: `${bare}:${inp.channel_id || inp.to || inp.owner || ''}` };
    return { cls: 'write_outside', rule: 'write-outside', summary: summarize(inp, ['title', 'documentId', 'spreadsheetId', 'name']), detail: { tool: bare, input: JSON.stringify(inp).slice(0, 2000) }, destKey: bare };
  }
  return { cls: 'read', summary: '' };
}

// ── Decision ─────────────────────────────────────────────────────────

/**
 * decide({ agent, tool, input, cwd, allowances, isWalletAgent }) ->
 *   { decision: 'allow'|'ask'|'deny', cls, summary, detail, destKey, allowKey, reason, role }
 */
// Whether an agent runs in a box. The sandbox module registers its own answer (lib/sandbox getSandbox) so the policy
// does not have to know about settings or accounts; an agent that says sandbox: 'container' itself is boxed without it.
let boxedProvider = null;
function setBoxedProvider(fn) { boxedProvider = typeof fn === 'function' ? fn : null; }
function defaultIsBoxed(agent) {
  if (!agent) return false;
  if (agent.sandbox === 'container') return true;
  if (!boxedProvider) return false;
  try { return !!boxedProvider(agent); } catch { return false; }
}

// byAction: true / false forces the by-action reading of shell commands (behaviour change command-check-by-action); undefined reads the switch.
// Every decision that is not an allow names the rule it applies (rule): the one of the worst class, as cls is.
function decide(args) {
  const { byAction } = args || {};
  try { return withByAction(byAction, () => withRule(decideCore(args))); } catch { return { decision: 'deny', ...checkerError() }; }
}
/** The rule name of a decision: the one it carries, else (web, which has no rule of its own) web-access; none for an always-allowed class. */
function withRule(d) {
  if (!d || d.rule) return d;
  if (d.cls === 'web') return { ...d, rule: 'web-access' };
  return d;
}
function decideCore({ agent, tool, input, cwd, allowances = null, isWalletAgent = () => false, isMemberOwned = () => false, isBoxed = defaultIsBoxed, capped = false, rootGranted = false, freshShell = false }) {
  const pol = policyFor(agent, { isWalletAgent, isMemberOwned });
  let boxed = false;
  try { boxed = !!isBoxed(agent); } catch { boxed = false; }
  const c = classifyTool({ tool, input, agentName: agent && agent.name, policy: pol, cwd, boxed, freshShell: freshShell === true });
  let allowKey = DEST_KEYED.has(c.cls) ? `${agent && agent.name}|${c.cls}|${c.destKey || ''}` : `${agent && agent.name}|${c.cls}`;
  // A turn started over a link (role remote, lib/net/rules): only the tools on its level's list pass, whatever their class;
  // everything else is refused here too (the tool lists are the first wall), allowances and grants included.
  if (pol.role === 'remote') {
    let listed = false;
    try { const tw = require('./temporal-workers'); const v = tw.getVirtual(agent && agent.name); listed = !!(v && v.net && require('./net/rules').isAllowedTool(v.net.level, tool)); } catch { listed = false; }
    return listed ? { decision: 'allow', ...c, allowKey, role: pol.role, reason: 'remote policy: a tool on the list of the link\'s level' }
      : { decision: 'deny', ...c, rule: 'remote-tool', allowKey, role: pol.role, reason: 'remote policy: a request from a link may use only the tools of its level' };
  }
  // Call recordings are never an agent's: refused for every role (the lead too), with no approval card.
  if (touchesRecordings({ tool, input, cwd, agentName: agent && agent.name })) return { decision: 'deny', ...c, cls: 'admin', rule: 'call-recordings', allowKey, role: pol.role, reason: `${pol.role} policy: call recordings are not available to agents` };
  // The settings files are never an agent's to edit (always on): refused for every role, the lead too, with no approval card,
  // whatever the rules or overrides say. Settings change through the change_setting tool.
  const settingsFile = touchesSettingsFile({ tool, input, cwd, agentName: agent && agent.name });
  if (settingsFile) return { decision: 'deny', ...c, cls: 'settings_file', rule: 'settings-file', allowKey, role: pol.role, reason: `settings file: ${settingsFile}`, settingsFile };
  // A module's keys folder is never an agent's either.
  if (touchesModuleKeys({ tool, input, cwd, agentName: agent && agent.name })) return { decision: 'deny', ...c, cls: 'admin', rule: 'module-keys', allowKey, role: pol.role, reason: `${pol.role} policy: a module's keys folder is not available to agents` };
  // Root is the lead agent's alone (the owner keeps root on the machine through the lead): every other role is refused
  // outright, whatever its admin rule says, unless the operator granted that agent root for a while (lib/root-grants;
  // never for a member's agent). For the lead, and for a granted agent, it is an admin action: audited by the gate,
  // a card when the owner asks for one (settings.approvalClasses).
  if (c.detail && c.detail.sudo && pol.role !== 'lead') {
    if (!rootGranted || pol.role === 'member') return { decision: 'deny', ...c, rule: 'root-command', allowKey, role: pol.role, reason: `${pol.role} policy: running a command as root (sudo) is reserved for the lead agent${pol.role === 'member' ? '' : '; the operator can grant it for a while on this agent\'s settings page'}` };
    if (allowances && allowances.has(allowKey)) return { decision: 'allow', ...c, rule: 'root-command', allowKey, role: pol.role, reason: 'root granted by the operator; approved earlier for this kind of action' };
    return { decision: 'ask', ...c, rule: 'root-command', allowKey, role: pol.role, reason: `${pol.role} policy: root granted by the operator for a limited time` };
  }
  if (!DECIDED.has(c.cls)) return { decision: 'allow', ...c, allowKey, role: pol.role, reason: 'always allowed' };
  // Web access lets a member's agent read the internet, never this computer or the home network: a page fetch (the
  // Claude client's own WebFetch has no private-address check of its own) to a local or private address is refused,
  // whatever the web rule says. The hub's own WebFetch also refuses it (lib/web-fetch allowPrivateFor).
  if (c.cls === 'web' && pol.role === 'member' && c.destKey && c.destKey !== 'search'
      && (c.destKey === 'unparsed' || (isLocalHost(c.destKey) && !privateForEveryone()))) {
    return { decision: 'deny', ...c, rule: 'member-local-web', allowKey, role: pol.role, reason: c.destKey === 'unparsed' ? 'member policy: a page address that is not an http(s) URL can not be checked' : `member policy: a page on ${c.destKey} is on this computer or the home network` };
  }
  let rule = pol.rules[c.cls];
  if (c.cls === 'money') {
    if (rule === 'firewall') return { decision: 'allow', ...c, allowKey, role: pol.role, reason: 'wallet firewall governs' };
    return { decision: 'deny', ...c, allowKey, role: pol.role, reason: 'no wallet access' };
  }
  const classRule = rule;   // shown in the reason; the decision may be stricter (web and the classes the command also needs)
  // A download inside a command of a worse class (curl ... > file) is also web access: the strictest of the two rules counts
  let alsoWeb = '';
  if (c.webAlso && c.cls !== 'web') {
    const RANK = { allow: 0, ask: 1, deny: 2 };
    const w = pol.rules.web;
    if ((RANK[w] ?? 2) > (RANK[rule] ?? 2)) rule = w;
    alsoWeb = ` (it also downloads from ${c.webAlso}: web = ${w})`;
  }
  // Classes the command also needs on their own (a curl that sends a file from outside its folders: send and read_outside)
  if (Array.isArray(c.alsoClasses)) {
    const RANK = { allow: 0, ask: 1, deny: 2 };
    for (const a of c.alsoClasses) {
      if (!DECIDED.has(a) || a === c.cls || a === 'money') continue;
      const ar = pol.rules[a];
      if ((RANK[ar] ?? 2) > (RANK[rule] ?? 2)) rule = ar;
      alsoWeb += ` (it also needs ${a}: ${ar})`;
    }
  }
  if (capped && rule === 'allow') rule = 'ask';   // over a spend cap: everything decided needs a nod
  // A decision that also needs other classes (web, a file read) has its own approval key, so an approval of the main
  // class alone (a send to this destination) never answers for the rest; stored and looked up under the same key.
  const extra = [...new Set([...(c.webAlso && c.cls !== 'web' ? ['web'] : []), ...(Array.isArray(c.alsoClasses) ? c.alsoClasses : [])])].filter(a => a !== c.cls).sort();
  if (extra.length) allowKey = JSON.stringify([allowKey, extra, c.webAlso || '']);
  if (rule === 'ask' && allowances && allowances.has(allowKey)) return { decision: 'allow', ...c, allowKey, role: pol.role, reason: DEST_KEYED.has(c.cls) ? 'approved earlier for this destination' : 'approved earlier for this kind of action' };
  return { decision: rule, ...c, allowKey, role: pol.role, reason: `${pol.role} policy: ${c.cls} = ${alsoWeb ? classRule : rule}${alsoWeb}` };
}

// Why each rule exists and what to do instead, in plain words (denialText). One entry for every rule id the checker can name.
const RULE_HELP = {
  'delete-recursive': { reason: 'deletes files recursively or by force', alternative: 'Delete single files with plain rm, delete inside your scratch folder (an admin can grant one), or ask your lead.' },
  'service-control': { reason: 'stops, restarts or disables a service', alternative: 'Ask your lead or the owner to restart the service; check it with systemctl status, which is allowed.' },
  'kill-process': { reason: 'stops a running program', alternative: 'Stop your own background work with job_cancel; anything else needs the owner.' },
  'power': { reason: 'shuts down, restarts or halts this computer', alternative: 'Ask the owner; an agent never powers the machine off or restarts it.' },
  'git-history': { reason: 'throws away git history or uncommitted work, or force-pushes', alternative: 'Make a new commit instead (git revert), or ask your lead.' },
  'disk-or-container': { reason: 'wipes or formats storage, stops containers, removes scheduled jobs or deletes data in bulk', alternative: 'Do the smaller step by hand on your own files, or ask your lead.' },
  'destroy-in-code': { reason: 'code that stops running programs (kill, pkill, killall)', alternative: 'Stop your own background work with job_cancel; anything else needs the owner.' },
  'root-command': { reason: 'runs a command as the administrator (root)', alternative: 'Root is for the lead agent only; ask your lead, or the owner can grant it for a while.' },
  'checker-error': { reason: 'the command checker could not read this command', alternative: 'Write the command more simply, or ask your lead.' },
  'computed-program': { reason: 'the program to run is only known when the command runs (built from $( ), backticks, a wildcard or a variable)', alternative: 'Write the program name out in full, for example python3 script.py instead of $PY script.py.' },
  'process-environment': { reason: 'shows the secret settings other programs were started with (ps with the e option)', alternative: 'List processes with ps -ef or ps aux (without e).' },
  'send-mail': { reason: 'sends mail off this computer', alternative: 'Use the mail_send tool if this agent has it, or ask your lead.' },
  'raw-network': { reason: 'opens a raw network connection or sends a chat message by command line', alternative: 'Use the comms_send tool if this agent has it, or ask your lead.' },
  'git-push': { reason: 'sends commits to another computer (git push)', alternative: 'Commit locally and ask your lead to push.' },
  'account-api': { reason: 'changes something in an online account (mail, code hosting, cloud, a package registry or chat)', alternative: 'Ask your lead, or use the tool made for that service if this agent has it.' },
  'remote-copy': { reason: 'connects to or copies files to another machine', alternative: 'Keep the files on this computer, or ask your lead to copy them.' },
  'http-write': { reason: 'sends data to a web address (POST, PUT, upload)', alternative: 'Fetching a page (GET) is allowed; to send data, ask your lead.' },
  'send-tool': { reason: 'sends a message or changes something in an outside service', alternative: 'Ask your lead to send it, or draft it with mail_draft for the owner.' },
  'member-local-web': { reason: 'asks for a page on this computer or the home network', alternative: 'Web access reaches the public internet only; ask the owner if you need a local page.' },
  'web-access': { reason: 'reads from the web', alternative: 'Ask your lead or the owner to allow web access for this agent, or give the page text directly.' },
  'write-outside': { reason: 'writes outside your folders', alternative: 'Write inside your workspace, your Files folder or /tmp, or ask your lead for a folder grant.' },
  'protected-write': { reason: 'touches hub data, keys or credentials', alternative: 'Settings change through change_setting; anything else needs the owner.' },
  'secret-read': { reason: 'reads hub data, keys or credentials', alternative: 'Use the hub tools (read_memory, recall) for your own data; anything else needs the owner.' },
  'read-outside': { reason: 'reads outside your own folders', alternative: 'Read files in your workspace, your Files folder or /tmp, or ask your lead to copy the file there.' },
  'settings-file': { reason: 'edits a hub settings file directly', alternative: 'Use the change_setting tool; it checks the change and keeps a journal.' },
  'call-recordings': { reason: 'opens the call recordings', alternative: 'Call recordings are for the people on the call only; ask the owner.' },
  'module-keys': { reason: 'opens a module\'s private keys', alternative: 'Modules use their own keys; ask the owner if something needs changing.' },
  'money': { reason: 'moves or trades money', alternative: 'Money tools belong to the wallet agent only; ask the owner.' },
  'admin-tool': { reason: 'changes the hub itself (creating agents, restarting the hub)', alternative: 'Ask your lead or the owner.' },
  'remote-tool': { reason: 'is not on the list of tools a request from a link may use', alternative: 'A link can use only the tools of its level; ask the owner of the link to raise it.' },
};
const RULES = Object.keys(RULE_HELP);
// Rules whose refusal text keeps its own wording (the rule name is added, nothing else): the root text and the settings-file text.
const OWN_WORDING_RULES = new Set(['root-command', 'settings-file']);
/** The rule of a refusal: the one it carries, else the one its class implies (the classes that have exactly one), else none. */
function ruleOfDecision(dec) {
  if (dec && dec.rule) return dec.rule;
  return { read_outside: 'read-outside', write_outside: 'write-outside', web: 'web-access', money: 'money' }[dec && dec.cls] || null;
}

/** Text the agent sees when a call is refused or not approved. */
function denialText(dec, { by = 'policy' } = {}) {
  const { decision, cls, role, reason, summary, settingsFile } = dec;
  const rule = ruleOfDecision(dec);
  const tag = rule ? `[DENIED BY POLICY: ${rule}]` : '[DENIED BY POLICY]';
  if (cls === 'settings_file' && settingsFile) return `${tag} ${SETTINGS_FILE_REFUSAL(settingsFile)}`;
  const what = /as root/.test(String(reason || '')) ? 'running a command as root (sudo)'
    : ({ read_outside: 'reading outside your own folders', web: 'web access', write_outside: 'writing outside your allowed folders', send: 'sending anything off this machine', admin: 'reading or changing hub data, credentials or another agent\'s files', destroy: 'a destructive action', money: 'wallet or exchange tools' }[cls] || cls);
  if (by === 'timeout') return `[NOT APPROVED] The owner did not answer the approval request for ${what} within the time limit, so it was not done (${summary}). Say so in your reply and continue without it.`;
  if (by === 'owner') return `[DENIED BY OWNER] The owner declined ${what} (${summary}). Do not retry it; say so in your reply and continue without it.`;
  const hint = cls === 'read_outside' || cls === 'write_outside'
    ? '\nUse absolute paths, or `cd /abs/dir && command` (not `cd dir; command`).' : '';
  // <what> is not allowed for this agent (<role> policy: <cls> = <decision>; <plain reason>; <summary>). <alternative> Do not work around it ...
  // The root text keeps its own wording (the rule name is the only addition).
  const help = rule && !OWN_WORDING_RULES.has(rule) ? RULE_HELP[rule] : null;
  return `${tag} ${what} is not allowed for this agent (${reason}${help && !String(reason || '').includes(help.reason) ? `; ${help.reason}` : ''}; ${summary}). ${help ? help.alternative + ' ' : ''}Do not work around it: report what you need to the agent that asked you, or to the owner.${hint}`;
}

// ── Allowances: "approve this kind for 1 hour" ────────────────────────
function createAllowances({ now = Date.now } = {}) {
  const map = new Map();   // allowKey -> expiresAt
  return {
    add(key, ttlMs = 60 * 60 * 1000) { map.set(key, now() + ttlMs); return map.get(key); },
    has(key) { const t = map.get(key); if (!t) return false; if (t <= now()) { map.delete(key); return false; } return true; },
    list() { const t = now(); return [...map.entries()].filter(([, e]) => e > t).map(([key, expiresAt]) => ({ key, expiresAt: new Date(expiresAt).toISOString() })); },
    clear(key) { if (key) map.delete(key); else map.clear(); },
  };
}

module.exports = {
  CLASSES, DECIDED, ROLE_DEFAULTS, HUB_ROOT, HUB_HOME, TEAM_FOLDERS, teamFolderOf, appendFileRefusal, appendFileState, scratchUsable, scratchPathUsable,
  roleOf, policyFor, defaultRoots, sanitizeGrants, consultGrantsFor, setMemberProviders, MEMBER_GRANTABLE, MEMBER_NEVER, classifyPath, classifyReadPath, isSensitiveRead, holdsLockboxClients, kernelPath, SENSITIVE_READ, adminWriteRoots, touchesRecordings, touchesModuleKeys, RECORDINGS_DIR, touchesSettingsFile, settingsFileHit, SETTINGS_FILE_NAMES, SETTINGS_FILE_REFUSAL, gogConfigDirs, classifyCommand, legacyClassifyCommand, pathsOf, classifyTool, decide, setBoxedProvider, denialText, createAllowances, stripMcp, registerToolClassifier,
  RULE_HELP, RULES, ruleOfDecision, withByAction, byActionOn, byActionFromChanges, setByActionProvider, BY_ACTION_ID, DESTROY_RE, DESTROY_RULE, SEND_RE, SEND_RULE,
};
