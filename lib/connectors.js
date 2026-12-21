'use strict';
// Data connectors: outside services (MyChart, a bank, a CRM, any MCP server) plugged into the hub as DATA, not code.
//
//   data/connectors.json   { version, groups: { <gid>: { label, kdf, check } }, connectors: [ <connector> ] }
//   <connector>            { id, label, kind: 'mcp'|'skill', command, args, skillId, group, protect: 'none'|'own'|'group',
//                            own: { kdf, check } (protect=own), secrets: { NAME: <enc> }, agents: [names],
//                            tools: { <tool>: { cls: 'read'|'write'|'send' } }, sensitive, enabled, dataHome, notes,
//                            createdAt, updatedAt, lastOk, lastError }
//                          module connectors also carry (set only by the module system): rotatingSecret, background (keep the
//                          server running and restart it when it dies), notify (the server may send hub/notify), mediaDir
//                          (a folder made for it and passed as CONNECTOR_MEDIA_DIR), callerIdentity (agent calls carry the
//                          agent's name as __agent), callerFiles (with callerIdentity: they also carry __files, the agent's own
//                          Files folder, or '' when it has none), approvals (the server may send hub/approve: ask the owner), agentTurns
//                          ({ tools, maxConcurrent, perMinute }: the server may send hub/agent_turn, see lib/module-turns),
//                          voice (the server may send hub/voice: the hub's local speech engine), runtimeDir
//                          (the folder of its lockfile install; the server is not started while it is missing)
//
// Owner-controlled on the Connectors page:
//   ACCESS    the lead agent may use every connector; any other agent only when listed in `agents` (default []),
//             and only on its own turns (a consulting agent never reaches another agent's connectors, same rule as
//             wallet tools). A lead that is not listed gets no money-class tools. Temporary workers get nothing.
//             Records saved by older versions with agents: null (every agent) are migrated to [] on load and
//             listed in `openToAllMigrated` until the owner chooses grants.
//   PASSWORD  protect 'own'   = this connector has its own passphrase;
//             protect 'group' = unlocked with the passphrase of its group (e.g. "medical");
//             protect 'none'  = always on (secrets still encrypted at rest, with a key derived from the hub key).
//             Secrets are AES-256-GCM under an scrypt key from the passphrase; the derived key lives in memory only
//             while unlocked and is gone on lock, on the idle timeout, or on restart. Lowering protection needs the
//             current passphrase and is logged.
//   CLASSES   each tool is classified for the tool policy: read (read_outside), write (write_outside) or send;
//             a 'sensitive' connector (patient data, money) classifies its reads as admin, so the owner's policy for
//             the agent decides, and workers and members never get them silently.
//   DATA HOME a folder the connector's data lands in; the agent firewall rules of that folder apply.
//
// kind 'mcp'   = a stdio MCP server the hub starts with a MINIMAL environment plus the decrypted secrets.
// kind 'skill' = one of the built-in skills (skill-manager) wrapped as a connector; once wrapped, the skill leaves the
//                ungated skill path and is reachable only through this connector's grants.
// Tool names are "<connector id>__<tool>". Nothing here knows about any particular service.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const moduleTurnsLib = require('./module-turns');   // hub/agent_turn and hub/voice for modules that declare them

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'connectors.json');
const DEFAULT_KEY_FILE = path.join(__dirname, '..', 'data', '.auth-key');
const KDF = { N: 1 << 15, r: 8, p: 1 };
const MIN_PASSPHRASE = 8;
const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const CHECK = 'agent-hub-connector-v1';
const PROTECT = ['none', 'own', 'group'];
const KINDS = ['mcp', 'skill'];
const TOOL_CLASSES = ['read', 'write', 'send', 'money'];   // money: exchange/wallet actions (wallet agents only; the module's own guard sets the limits)
const DEFAULT_UNLOCK_TTL_MS = 4 * 60 * 60 * 1000;
const CHILD_ENV_KEEP = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'NODE_OPTIONS', 'SHELL', 'USER', 'LOGNAME', 'TZ', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
const READ_RE = /(^|_)(list|get|read|search|fetch|query|check|preview|describe|find|lookup|history|status|show|view)(_|$)/i;
const SEND_RE = /send|post|reply|comment|create_issue|create_pull|merge|push|share|invite|publish|email|message|notify|webhook/i;

function encrypt(key, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(String(plaintext), 'utf8'), c.final()]);
  return { iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), ct: ct.toString('hex') };
}
function decrypt(key, rec, aad) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(rec.iv, 'hex'));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(rec.tag, 'hex'));
  return Buffer.concat([d.update(Buffer.from(rec.ct, 'hex')), d.final()]).toString('utf8');
}
/** The key a connector with protection 'none' is encrypted under (also used by lib/agent-mail/store): read from keyFile (created
 *  with mode 0600 when missing), then a purpose-bound derivation of it, since the file's own key also protects TOTP secrets. */
function loadHubKey(keyFile = DEFAULT_KEY_FILE) {
  let raw;
  try { raw = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex'); }
  catch { raw = crypto.randomBytes(32); fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(keyFile, raw.toString('hex'), { mode: 0o600 }); }
  return Buffer.from(crypto.hkdfSync('sha256', raw, Buffer.alloc(0), 'agent-hub connectors v1', 32));
}
function derive(passphrase, kdf) {
  return crypto.scryptSync(String(passphrase), Buffer.from(kdf.salt, 'hex'), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024 });
}
function newLock(passphrase) {
  if (String(passphrase || '').length < MIN_PASSPHRASE) throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE} characters.`);
  const kdf = { ...KDF, salt: crypto.randomBytes(16).toString('hex') };
  const key = derive(passphrase, kdf);
  return { lock: { kdf, check: encrypt(key, CHECK, 'check') }, key };
}
function openLock(lock, passphrase) {
  if (!lock || !lock.kdf) throw new Error('No lock.');
  const key = derive(passphrase, lock.kdf);
  try { if (decrypt(key, lock.check, 'check') !== CHECK) throw new Error('x'); } catch { throw new Error('Wrong passphrase.'); }
  return key;
}
/** AAD binds a secret to its connector, name and protection scope: a ciphertext cannot be relabelled by editing the file. */
const aadFor = (c, name) => `secret:${c.id}:${name}:${c.protect}:${c.protect === 'group' ? c.group : ''}`;

/**
 * createConnectors({ file, keyFile, skills, McpClient, now, log, publish, unlockTtlMs, setTimer, clearTimer })
 *   skills    = { SKILLS, discoverTools, executeMcpTool } (skill-manager) for kind 'skill'
 *   McpClient = stdio MCP client class (command, args, { env, timeout, redact }) with connect/listTools/callTool/disconnect
 */
function createConnectors({
  file = DEFAULT_FILE,
  keyFile = DEFAULT_KEY_FILE,
  skills = null,
  McpClient = null,
  now = Date.now,
  log = (...a) => console.log('[connectors]', ...a),
  publish = () => {},
  unlockTtlMs = DEFAULT_UNLOCK_TTL_MS,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimer = (t) => clearTimeout(t),
  baseEnv = process.env,
  leadNames = () => [],
  onNotify = async () => ({ ok: false, error: 'Notices are not set up.' }),
  getApprovals = () => null,
  zone = () => require('./timezone').hubZone(),   // the owner's time zone: a hub/approve allow carries the end of that day
  runModuleTurn = (a) => require('./sdk-chat').runModuleTurn(a),   // one restricted agent turn for a module (injected in tests)
  getVoice = () => require('./voice/routes').getVoice(),         // the hub's local speech engine (injected in tests)
  getSetting = (k) => require('./settings').getSetting(k),
  proposeModel = (moduleId, params) => moduleTurnsLib.proposeModel(moduleId, params),   // hub/propose_model (injected in tests)
  getAgentRecord = (name) => (require('./agents').getAgentsSync() || []).find(a => a && a.name === name) || null,   // an agent's record (injected in tests)
  adminIds = () => require('./auth').getAuth().admins().map(u => String(u.id)),                                      // the admin accounts' ids (injected in tests)
  moduleManifest = (id) => require('./modules').getModules().manifestOf(id),                                         // a module's manifest, or null (injected in tests)
  moduleSource = (id) => require('./modules').getModules().sourceOf(id),                                             // 'builtin' (shipped) or 'addon', or null (injected in tests)
} = {}) {
  /** The calling agent's own Files folder as a path, or '' (a member's agent, a team agent, an agent with no record, any error).
   *  The same rule as lib/agents.js ownFilesFolder, with the folder lib/files rootForAgent gives. Nothing is created here. */
  function callerFilesOf(name) {
    try {
      const rec = getAgentRecord(name);
      if (!rec || !rec.name) return '';
      if (rec.owner && !adminIds().includes(String(rec.owner))) return '';   // a member's agent
      if (require('./tool-policy').teamFolderOf(rec)) return '';             // a team agent
      const safe = String(rec.name).replace(/[^a-zA-Z0-9_.-]/g, '_');
      if (!safe || safe === 'common' || /^\.+$/.test(safe)) return '';
      const root = require('./files').getFiles().rootForAgent(rec, { memberOwned: false });
      return typeof root === 'string' && path.isAbsolute(root) ? path.resolve(root) : '';
    } catch { return ''; }
  }
  let notifyHandler = onNotify;
  const restarts = new Map();    // connector id -> { n, timer }: backoff state for a background connector
  const generation = new Map();  // connector id -> n: bumped by stop/remove/lock so a start in flight can tell it was cancelled
  const stopping = new Map();    // connector id -> promise: resolves when the old process has exited (or after 3 s)
  const failures = new Map();    // connector id -> { at, delay }: the last failed start / unexpected exit and the backoff used
  const bump = (id) => generation.set(id, (generation.get(id) || 0) + 1);
  let shuttingDown = false;   // set by shutdown(): nothing starts again after it
  let doc = null;
  const keys = new Map();        // scope ('own:<id>' | 'group:<gid>') -> { key, timer }
  const clients = new Map();     // connector id -> { client, tools }
  const toolCache = new Map();   // connector id -> [mcp tools]
  let hubKey = null;

  // ── storage ──
  function hubKeyBuf() {
    if (hubKey) return hubKey;
    hubKey = loadHubKey(keyFile);
    return hubKey;
  }
  function load() {
    if (doc) return doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { doc = null; }
    if (!doc || typeof doc !== 'object') doc = { version: 1, groups: {}, connectors: [] };
    doc.groups = doc.groups || {}; doc.connectors = Array.isArray(doc.connectors) ? doc.connectors : [];
    // One-time: "every agent" (agents: null) no longer exists. Those connectors become lead-only and are remembered.
    const open = doc.connectors.filter(c => c && c.agents === null);
    if (open.length) {
      for (const c of open) c.agents = [];
      const prev = Array.isArray(doc.openToAllMigrated) ? doc.openToAllMigrated : [];
      doc.openToAllMigrated = [...new Set([...prev, ...open.map(c => c.id)])];
      doc.migratedAt = new Date(now()).toISOString();
      try { save(); } catch (e) { log(`could not save the lead-only migration: ${e.message}`); }
    }
    return doc;
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(load(), null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }
  const stamp = () => new Date(now()).toISOString();
  const find = (id) => load().connectors.find(c => c.id === id) || null;
  const must = (id) => { const c = find(id); if (!c) throw new Error(`No connector "${id}".`); return c; };

  // ── locks (keys in memory, idle timeout) ──
  function scopeOf(c) { return c.protect === 'own' ? `own:${c.id}` : c.protect === 'group' ? `group:${c.group}` : 'hub'; }
  function holdKey(scope, key) {
    const prev = keys.get(scope); if (prev && prev.timer) clearTimer(prev.timer);
    const timer = unlockTtlMs > 0 ? setTimer(() => { if (keys.has(scope)) { log(`${scope} locked again after ${Math.round(unlockTtlMs / 60000)} min idle`); dropKey(scope); publish('connectors_changed', { scope }); } }, unlockTtlMs) : null;
    keys.set(scope, { key, timer, since: stamp() });
  }
  function dropKey(scope) {
    const rec = keys.get(scope); if (!rec) return;
    if (rec.timer) clearTimer(rec.timer);
    keys.delete(scope);
    for (const c of load().connectors) if (scopeOf(c) === scope) stop(c.id);
  }
  function keyFor(c) {
    if (c.protect === 'none') return hubKeyBuf();
    const rec = keys.get(scopeOf(c)); return rec ? rec.key : null;
  }
  const isUnlocked = (c) => c.protect === 'none' || keys.has(scopeOf(c));

  function createGroup(id, label, passphrase) {
    if (!ID_RE.test(String(id))) throw new Error('Group id: lowercase letters, digits and dashes, 2-32 characters.');
    const g = load().groups;
    if (g[id]) throw new Error(`Group "${id}" already exists.`);
    const { lock, key } = newLock(passphrase);
    g[id] = { label: String(label || id), ...lock, createdAt: stamp() };
    holdKey(`group:${id}`, key);
    save(); log(`group "${id}" created and unlocked`); publish('connectors_changed', { group: id });
    return publicGroup(id);
  }
  function deleteGroup(id, passphrase) {
    const g = load().groups;
    if (!g[id]) throw new Error(`No group "${id}".`);
    openLock(g[id], passphrase);
    const users = load().connectors.filter(c => c.group === id && c.protect === 'group');
    if (users.length) throw new Error(`Group "${id}" still protects ${users.map(c => c.id).join(', ')}. Move them first.`);
    delete g[id]; dropKey(`group:${id}`); save(); log(`group "${id}" deleted`); publish('connectors_changed', { group: id });
    return { ok: true };
  }
  function unlockGroup(id, passphrase) {
    const g = load().groups[id]; if (!g) throw new Error(`No group "${id}".`);
    holdKey(`group:${id}`, openLock(g, passphrase));
    const gains = load().connectors.filter(c => c.protect === 'group' && c.group === id && c.enabled);
    log(`group "${id}" unlocked: ${gains.map(c => `${c.id} -> ${c.agents && c.agents.length ? c.agents.join('/') : 'lead only'}`).join('; ') || 'no enabled connectors'}`);
    publish('connectors_changed', { group: id });
    startBackground();   // background modules in this group can run now
    return publicGroup(id);
  }
  function lockGroup(id) { for (const c of load().connectors) if (c.protect === 'group' && c.group === id) { bump(c.id); dropApprovals(c.id); } dropKey(`group:${id}`); log(`group "${id}" locked`); publish('connectors_changed', { group: id }); return publicGroup(id); }
  function unlock(id, passphrase) {
    const c = must(id);
    if (c.protect === 'group') { unlockGroup(c.group, passphrase); return publicConnector(c); }
    if (c.protect === 'own') { holdKey(`own:${id}`, openLock(c.own, passphrase)); log(`"${id}" unlocked -> ${c.agents && c.agents.length ? c.agents.join('/') : 'lead only'}`); publish('connectors_changed', { id }); if (wantsBackground(c)) backgroundStart(c); }
    return publicConnector(c);
  }
  function lock(id) {
    const c = must(id);
    if (c.protect === 'group') { lockGroup(c.group); return publicConnector(c); }
    bump(id); dropKey(`own:${id}`); stop(id); publish('connectors_changed', { id });
    return publicConnector(c);
  }
  function lockAll() { for (const c of load().connectors) bump(c.id); for (const id of [...starting.keys()]) bump(id); for (const s of [...keys.keys()]) dropKey(s); for (const id of [...clients.keys()]) stop(id); publish('connectors_changed', {}); }

  // ── public views ──
  function publicGroup(id) {
    const g = load().groups[id]; if (!g) return null;
    const rec = keys.get(`group:${id}`);
    return { id, label: g.label, unlocked: !!rec, unlockedSince: rec ? rec.since : null, connectors: load().connectors.filter(c => c.group === id).map(c => c.id), createdAt: g.createdAt };
  }
  function publicConnector(c) {
    const live = clients.get(c.id);
    return {
      id: c.id, label: c.label, kind: c.kind, command: c.command || null, args: c.args || [], skillId: c.skillId || null,
      group: c.group || null, protect: c.protect, unlocked: isUnlocked(c), enabled: !!c.enabled, agents: c.agents,
      tools: c.tools || {}, sensitive: !!c.sensitive, dataHome: c.dataHome || null, notes: c.notes || '',
      secretNames: Object.keys(c.secrets || {}), running: !!live, module: c.module || null, toolCount: toolCache.has(c.id) ? toolCache.get(c.id).length : null,
      createdAt: c.createdAt, updatedAt: c.updatedAt, lastOk: c.lastOk || null, lastError: c.lastError || null,
    };
  }
  function list() { return { connectors: load().connectors.map(publicConnector), groups: Object.keys(load().groups).map(publicGroup) }; }
  const wrappedSkillIds = () => new Set(load().connectors.filter(c => c.kind === 'skill' && c.skillId).map(c => c.skillId));

  // ── create / update ──
  function reencrypt(c, oldKey, apply) {
    const plain = {};
    for (const [k, v] of Object.entries(c.secrets || {})) plain[k] = decrypt(oldKey, v, aadFor(c, k));
    apply();
    const nk = keyFor(c); if (!nk) throw new Error('The new protection scope is locked.');
    c.secrets = {}; for (const [k, v] of Object.entries(plain)) c.secrets[k] = encrypt(nk, v, aadFor(c, k));
  }
  /**
   * upsert(spec, { passphrase, newPassphrase }) — create or update. Secrets arrive in clear in spec.secrets and are
   * stored encrypted; changing secrets needs the connector unlocked. Changing protection or group needs `passphrase`
   * for the CURRENT lock (when there is one) and `newPassphrase` for a new 'own' lock.
   */
  function upsert(spec, { passphrase = null, newPassphrase = null, byModule = false } = {}) {
    const id = String(spec.id || '').trim();
    if (!ID_RE.test(id)) throw new Error('Connector id: lowercase letters, digits and dashes, 2-32 characters.');
    const d = load();
    let c = find(id);
    // A module's connector runs its guard (lib/modules/mcp-guard): only the module may change what it runs, which
    // tools it exposes, who gets it, its secrets or whether it is on. Edits here would bypass the module's limits.
    if (c && c.module && !byModule) {
      const locked = ['command', 'args', 'tools', 'agents', 'module', 'kind', 'secrets', 'enabled', 'skillId', 'dataHome', 'rotatingSecret', 'callTimeoutMs', 'background', 'notify', 'mediaDir', 'callerIdentity', 'callerFiles', 'approvals', 'agentTurns', 'voice', 'proposeModel', 'runtimeDir'].filter(k => spec[k] !== undefined);
      if (locked.length) throw new Error(`"${id}" belongs to the ${c.label || id} module; change it on the Modules page (${locked.join(', ')}).`);
    }
    if (!c && spec.module && !byModule) throw new Error('Only a module can create a module connector.');
    const fresh = !c;
    if (fresh) c = { id, createdAt: stamp(), secrets: {}, agents: [], enabled: false, protect: 'none', tools: {} };
    if (spec.label !== undefined) c.label = String(spec.label || id);
    if (!c.label) c.label = id;
    if (spec.kind !== undefined) { if (!KINDS.includes(spec.kind)) throw new Error(`kind must be ${KINDS.join(' or ')}.`); c.kind = spec.kind; }
    if (!c.kind) c.kind = 'mcp';
    if (c.kind === 'mcp') {
      if (spec.command !== undefined) c.command = String(spec.command || '');
      if (spec.args !== undefined) c.args = Array.isArray(spec.args) ? spec.args.map(String) : String(spec.args || '').split(/\s+/).filter(Boolean);
    } else {
      if (spec.skillId !== undefined) c.skillId = String(spec.skillId);
      if (!c.skillId || !(skills && skills.SKILLS && skills.SKILLS[c.skillId])) throw new Error(`Unknown built-in skill "${c.skillId || ''}".`);
      if (d.connectors.some(o => o.id !== id && o.kind === 'skill' && o.skillId === c.skillId)) throw new Error(`Skill "${c.skillId}" is already wrapped by another connector.`);
    }
    if (spec.agents !== undefined) {
      c.agents = spec.agents == null ? [] : [...new Set((Array.isArray(spec.agents) ? spec.agents : String(spec.agents).split(',')).map(s => String(s).trim()).filter(Boolean))];
      if (Array.isArray(d.openToAllMigrated)) d.openToAllMigrated = d.openToAllMigrated.filter(x => x !== id);   // the owner has chosen now
    }
    if (!Array.isArray(c.agents)) c.agents = [];
    if (spec.enabled !== undefined) c.enabled = !!spec.enabled;
    if (spec.sensitive !== undefined) c.sensitive = !!spec.sensitive;
    if (spec.dataHome !== undefined) c.dataHome = spec.dataHome ? String(spec.dataHome) : null;
    if (spec.notes !== undefined) c.notes = String(spec.notes || '').slice(0, 2000);
    if (spec.module !== undefined) c.module = spec.module ? String(spec.module) : null;   // owned by a hub module (lib/modules)
    if (spec.rotatingSecret !== undefined) c.rotatingSecret = c.module && /^[A-Z][A-Z0-9_]{0,63}$/.test(String(spec.rotatingSecret || '')) ? String(spec.rotatingSecret) : null;   // module connectors only: the one secret its server may rewrite
    if (spec.callTimeoutMs !== undefined) c.callTimeoutMs = c.module && Number.isInteger(spec.callTimeoutMs) && spec.callTimeoutMs >= 10000 && spec.callTimeoutMs <= 300000 ? spec.callTimeoutMs : null;   // module connectors only
    if (spec.background !== undefined) c.background = !!(c.module && spec.background);   // module connectors only
    if (spec.notify !== undefined) c.notify = !!(c.module && spec.notify);
    if (spec.mediaDir !== undefined) c.mediaDir = c.module && spec.mediaDir ? String(spec.mediaDir) : null;
    if (spec.callerIdentity !== undefined) c.callerIdentity = !!(c.module && spec.callerIdentity);   // module connectors only: agent calls carry __agent
    if (spec.callerFiles !== undefined) c.callerFiles = !!(c.module && c.callerIdentity && spec.callerFiles);   // module connectors that get __agent only: agent calls also carry __files
    if (spec.approvals !== undefined) c.approvals = !!(c.module && spec.approvals);                  // module connectors only: the server may send hub/approve
    if (spec.agentTurns !== undefined) {   // module connectors only: the server may send hub/agent_turn (its own tools, with limits)
      const at = spec.agentTurns;
      c.agentTurns = c.module && at && typeof at === 'object' && !Array.isArray(at) ? moduleTurnsLib.limitsOf(at) : null;
    }
    if (spec.voice !== undefined) c.voice = !!(c.module && spec.voice === true);   // module connectors only: the server may send hub/voice
    if (spec.proposeModel !== undefined) c.proposeModel = !!(c.module && spec.proposeModel === true);   // module connectors only: the server may send hub/propose_model
    if (spec.runtimeDir !== undefined) c.runtimeDir = c.module && spec.runtimeDir ? String(spec.runtimeDir) : null;   // module connectors only: no start while its lockfile install is missing
    if (spec.tools !== undefined && spec.tools && typeof spec.tools === 'object') {
      const t = {};
      for (const [name, v] of Object.entries(spec.tools)) { const cls = v && v.cls; if (!TOOL_CLASSES.includes(cls) && !(byModule && cls === 'hub')) throw new Error(`Tool "${name}": class must be ${TOOL_CLASSES.join(', ')}.`); t[String(name).slice(0, 80)] = { cls }; }   // hub: only the module system may record a module's turn tool (never in an agent's list)
      c.tools = t;
    }
    // protection / group changes: the current lock must be opened with its passphrase (lowering protection is never silent)
    const wantProtect = spec.protect !== undefined ? spec.protect : c.protect;
    const wantGroup = spec.group !== undefined ? (spec.group || null) : (c.group || null);
    if (wantProtect !== c.protect || (c.protect === 'group' && wantGroup !== c.group)) {
      if (!PROTECT.includes(wantProtect)) throw new Error(`protect must be ${PROTECT.join(', ')}.`);
      if (!fresh && c.protect !== 'none') { if (c.protect === 'own') openLock(c.own, passphrase); else openLock(d.groups[c.group] || null, passphrase); }
      const oldKey = fresh ? null : keyFor(c);
      if (!fresh && !oldKey && c.protect !== 'none') holdKey(scopeOf(c), c.protect === 'own' ? openLock(c.own, passphrase) : openLock(d.groups[c.group], passphrase));
      const before = `${c.protect}${c.group ? `/${c.group}` : ''}`;
      const apply = () => {
        if (wantProtect === 'own') { const { lock: l, key } = newLock(newPassphrase); c.own = l; holdKey(`own:${id}`, key); }
        else delete c.own;
        if (wantProtect === 'group') { if (!d.groups[wantGroup]) throw new Error(`No group "${wantGroup}".`); if (!keys.has(`group:${wantGroup}`)) throw new Error(`Unlock group "${wantGroup}" first.`); }
        c.group = wantGroup; c.protect = wantProtect;
      };
      if (fresh || !Object.keys(c.secrets || {}).length) apply(); else reencrypt(c, keyFor(c), apply);
      if (!fresh) log(`AUDIT "${id}" protection changed ${before} -> ${wantProtect}${wantProtect === 'group' ? `/${wantGroup}` : ''}`);
    } else if (spec.group !== undefined) c.group = wantGroup;
    if (spec.secrets && typeof spec.secrets === 'object') {
      const k = keyFor(c); if (!k) throw new Error(`Unlock "${id}" before changing its secrets.`);
      for (const [name, value] of Object.entries(spec.secrets)) {
        if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) throw new Error(`Secret name "${name}": UPPER_CASE environment-variable style.`);
        if (value === null || value === '') delete c.secrets[name];
        else c.secrets[name] = encrypt(k, String(value), aadFor(c, name));
      }
    }
    c.updatedAt = stamp();
    if (fresh) d.connectors.push(c);
    stop(id);           // restarts with the new settings on next use
    save(); publish('connectors_changed', { id });
    log(`${fresh ? 'created' : 'updated'} "${id}" (${c.kind}, protect ${c.protect}${c.group ? `/${c.group}` : ''}, agents ${c.agents.length ? c.agents.join('/') : 'lead only'}, ${c.enabled ? 'enabled' : 'disabled'})`);
    if (wantsBackground(c)) backgroundStart(c);   // stop(id) above already stopped a disabled one
    return publicConnector(c);
  }
  /** Internal write-back (e.g. a rotated OAuth refresh token): needs the connector unlocked. */
  function setSecret(id, name, value) { return upsert({ id, secrets: { [name]: value } }); }
  /** A module server's rotated secret (a new OAuth refresh token), written without stopping or restarting the connector.
   *  Only the one secret named in the connector's rotatingSecret, only a plausible string, only while unlocked. The value is never logged. */
  function writeBackSecret(id, value) {
    const c = find(id);
    if (!c || !c.module || !c.rotatingSecret) throw new Error('This connector does not take a rotated secret.');
    if (typeof value !== 'string' || value.length < 10 || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('The rotated secret is not usable.');
    const k = keyFor(c); if (!k) throw new Error(`"${id}" is locked.`);
    c.secrets = c.secrets || {};
    c.secrets[c.rotatingSecret] = encrypt(k, value, aadFor(c, c.rotatingSecret));
    c.updatedAt = stamp();
    save();
    log(`"${id}" saved a rotated ${c.rotatingSecret}`);
    return true;
  }
  function remove(id, { byModule = false } = {}) {
    const d = load(); const i = d.connectors.findIndex(c => c.id === id);
    if (i < 0) throw new Error(`No connector "${id}".`);
    if (d.connectors[i].module && !byModule) throw new Error(`"${id}" belongs to a module; remove it on the Modules page.`);
    bump(id); stop(id); dropKey(`own:${id}`); d.connectors.splice(i, 1); toolCache.delete(id); save(); log(`removed "${id}"`); publish('connectors_changed', { id });
    return { ok: true };
  }
  function setGrants(id, agents) { return upsert({ id, agents }); }   // module connectors refuse this (see upsert)

  // ── access ──
  function leads() { try { const l = leadNames(); return Array.isArray(l) ? l.map(String) : []; } catch { return []; } }
  const listed = (c, agentName) => Array.isArray(c.agents) && c.agents.includes(String(agentName));
  function granted(c, agentName) { return leads().includes(String(agentName)) || listed(c, agentName); }
  function availableFor(agentName, { consultationDepth = 0, virtual = false } = {}) {
    if (consultationDepth > 0 || virtual) return [];
    return load().connectors.filter(c => c.enabled && granted(c, agentName) && isUnlocked(c));
  }
  function grantedFor(agentName) { return load().connectors.filter(c => c.enabled && granted(c, agentName)); }

  // ── tool classes for the policy ──
  function classOf(c, toolName, mcpTool = null) {
    const declared = c.tools && c.tools[toolName] && c.tools[toolName].cls;
    let cls = declared || null;
    if (!cls && mcpTool && mcpTool.annotations) { if (mcpTool.annotations.readOnlyHint) cls = 'read'; }
    if (!cls) cls = READ_RE.test(toolName) ? 'read' : SEND_RE.test(toolName) ? 'send' : 'write';
    return cls;
  }
  /** A module that gates its own tools per agent: a module connector whose manifest has a valid levels block, with caller
   *  identity and owner approvals. Its write-class tools are decided by the module (level + approval card), not by write_outside. */
  function selfGated(c, toolName) {
    if (!c || !c.module || c.callerIdentity !== true || c.approvals !== true) return false;
    try {
      if (moduleSource(c.id) !== 'builtin') return false;   // only modules shipped with the hub; an add-on is never exempt
      const lv = require('./modules/manifest').levelsOf(moduleManifest(c.id));
      return !!lv && lv.gatedTools.includes(toolName);
    } catch { return false; }
  }
  /**
   * classifyToolCall({ tool, input }) -> policy class record for "<id>__<tool>" names, or null when not a connector tool.
   * read -> read_outside (admin when the connector is sensitive), write -> write_outside, send -> send. destKey = connector id.
   * Exception: a write tool named in levels.gatedTools of a shipped, self-gated module (see selfGated) -> module_gated, which the policy does not decide (always allowed).
   */
  function classifyToolCall({ tool, input = {} }) {
    const name = String(tool || '');
    const m = name.match(/^([a-z][a-z0-9-]{1,31})__(.+)$/);
    if (!m) return null;
    const c = find(m[1]); if (!c) return null;
    const mt = (toolCache.get(c.id) || []).find(t => sanitize(t.name) === m[2]) || null;
    const toolName = mt ? mt.name : m[2];
    const cls = classOf(c, toolName, mt);
    const summary = `${c.label}: ${toolName} ${Object.values(input || {}).filter(v => typeof v === 'string').map(v => v.slice(0, 60)).slice(0, 3).join(' ')}`.trim().slice(0, 200);
    const detail = { connector: c.id, tool: toolName, input: JSON.stringify(input || {}).slice(0, 2000) };
    if (cls === 'money') return { cls: 'money', summary, detail, destKey: c.id };
    if (cls === 'send') return { cls: 'send', summary, detail, destKey: c.id };
    if (cls === 'write' && selfGated(c, toolName)) return { cls: 'module_gated', summary, detail, destKey: c.id };
    if (cls === 'write') return { cls: 'write_outside', summary, detail, destKey: c.id };
    return { cls: c.sensitive ? 'admin' : 'read_outside', summary, detail, destKey: c.id };
  }

  // ── running an MCP connector ──
  const sanitize = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  function secretsEnv(c) {
    const k = keyFor(c); if (!k) throw new Error(`"${c.id}" is locked.`);
    const env = {}; for (const [name, v] of Object.entries(c.secrets || {})) env[name] = decrypt(k, v, aadFor(c, name));
    return env;
  }
  /** Internal reader for a module's own sign-in (lib/modules): { NAME: value } for the names that are saved. Module
   *  connectors only, and only for the module itself (byModule); a locked connector gives nothing. Values never reach a log. */
  function readSecrets(id, names, { byModule = false } = {}) {
    const c = find(id);
    if (!c || !c.module || !byModule) throw new Error('Secrets are not readable this way.');
    const k = keyFor(c); if (!k) throw new Error(`"${id}" is locked.`);
    const out = {};
    for (const name of names || []) if (c.secrets && c.secrets[name]) out[name] = decrypt(k, c.secrets[name], aadFor(c, name));
    return out;
  }
  function redactor(c) {
    let values = [];
    try { values = Object.values(secretsEnv(c)).filter(v => v && v.length >= 6); } catch {}
    return (s) => { let out = String(s); for (const v of values) out = out.split(v).join('[secret]'); return out; };
  }
  // One start at a time per connector: two first calls at once used to spawn two servers (for a module, two
  // guards with separate spending queues).
  const starting = new Map();
  const approveOpen = new Map();   // connector id -> approvals a module has waiting for the owner (at most 3)
  const approveAsked = new Map();  // connector id -> times (ms) of the approvals it asked in the last hour (1 per 15 s, 20 per hour)
  const liveCalls = new Map();     // __call id -> { connectorId, agent, expiresAt }: the agent tool calls a module may ask approval for
  const APPROVE_GAP_MS = 15 * 1000, APPROVE_HOUR_MS = 60 * 60 * 1000, APPROVE_PER_HOUR = 20, CALL_GRACE_MS = 5000, CALL_EXTRA_MS = 60 * 1000;
  // hub/agent_turn and hub/voice (lib/module-turns): only for a module whose manifest declared them (c.agentTurns, c.voice).
  const agentTurns = moduleTurnsLib.createAgentTurns({
    runTurn: (a) => runModuleTurn(a),
    notify: (id, method, params) => { const live = clients.get(id); if (live && live.client && typeof live.client.notify === 'function') live.client.notify(method, params); },
    now: () => now(),
  });
  const voiceRequests = moduleTurnsLib.createVoiceRequests({ getVoice: () => getVoice(), getSetting: (k) => getSetting(k) });
  /** The module's tools for one agent turn: model-facing name "<id>__<tool>". Only class-hub tools (hidden from every agent's
   *  tool list, so reachable in no other way). Each call carries the hub's capability and the turn's own id (__turn), never the model's. */
  async function moduleTurnTools(c, names, agent, turn) {
    if (!names.length) return [];
    const list = (await start(c)).hubTools || [];
    return names.map((name) => {
      const mt = list.find(t => t.name === name);
      if (!mt) throw Object.assign(new Error(`Tool "${String(name).slice(0, 60)}" is not offered by this module.`), { code: -32602 });
      const cls = classOf(c, name, mt);
      if (cls !== 'hub') throw Object.assign(new Error(`Tool "${String(name).slice(0, 60)}" is not a hub tool.`), { code: -32602 });
      return {
        name: `${c.id}__${sanitize(name)}`, tool: name, connector: c.id, cls,
        description: String(mt.description || '').slice(0, 1000),
        parameters: mt.inputSchema && typeof mt.inputSchema === 'object' ? mt.inputSchema : { type: 'object', properties: {} },
        handler: async (args) => {
          const cur = find(c.id);
          if (!cur || !cur.enabled || !isUnlocked(cur) || !granted(cur, agent)) return 'Error: this tool is not available now.';
          // a picture in the module's result goes to the model too (a module turn only): { text, images } then, else the plain text
          try { const r = await callToolRich(c.id, name, args && typeof args === 'object' && !Array.isArray(args) ? args : {}, { hub: true, agent, turn }); return r.images && r.images.length ? { text: r.text, images: r.images } : r.text; }
          catch (e) { return `Error: ${redactor(cur)(e && e.message || e)}`; }
        },
      };
    });
  }
  const callIdOk = (v) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);
  /** The live agent call behind a hub/approve, or null (unknown id, another connector's, expired). */
  function liveCall(callId, connectorId) {
    if (!callIdOk(callId)) return null;
    const rec = liveCalls.get(callId);
    if (!rec || rec.connectorId !== connectorId) return null;
    if (rec.expiresAt <= now()) { liveCalls.delete(callId); return null; }
    return rec;
  }
  /** Deny every approval a module still has open (its process exited, or it was stopped, switched off or locked): no orphan cards. */
  function dropApprovals(id) {
    try { const ap = getApprovals(); if (ap && typeof ap.cancelOrigin === 'function') ap.cancelOrigin(`module:${id}`); } catch { /* best effort */ }
  }
  // One random secret per hub process. It reaches a module's guard only through its environment and comes back only in
  // callTool(..., { hub: true }) as the __hub argument; agents' calls never carry it.
  const hubSecret = require('crypto').randomBytes(32).toString('hex');
  // Tools an agent can see: the module's manifest classes other than off and hub (0 for a hub-only module).
  const visibleTools = (c) => Object.values(c.tools || {}).filter(x => { const k = x && typeof x === 'object' ? x.cls : x; return k !== 'off' && k !== 'hub'; }).length;
  function start(c) {
    const live = clients.get(c.id); if (live) return Promise.resolve(live);
    if (starting.has(c.id)) return starting.get(c.id);
    const p = startNow(c).finally(() => starting.delete(c.id));
    starting.set(c.id, p);
    return p;
  }
  async function startNow(c) {
    const live = clients.get(c.id); if (live) return live;
    if (c.kind !== 'mcp') return null;
    const gen = generation.get(c.id) || 0;   // taken before any wait: a stop, lock or removal meanwhile cancels this start
    const wait = stopping.get(c.id);
    if (wait) { await wait; if (stopping.get(c.id) === wait) stopping.delete(c.id); const again = clients.get(c.id); if (again) return again; }
    if ((generation.get(c.id) || 0) !== gen || !find(c.id)) { afterCancel(c.id); const err = new Error('It was stopped while starting.'); err.code = 'ECANCELLED'; throw err; }
    if (!McpClient) throw new Error('No MCP client available.');
    if (!c.command) throw new Error(`"${c.id}" has no command.`);
    const env = {};
    for (const k of CHILD_ENV_KEEP) if (baseEnv[k] !== undefined) env[k] = baseEnv[k];
    Object.assign(env, secretsEnv(c), { CONNECTOR_ID: c.id }, c.dataHome ? { CONNECTOR_DATA_HOME: c.dataHome } : {});
    if (c.module && c.runtimeDir && !fs.existsSync(path.join(c.runtimeDir, require('./modules/installer').RUNTIME_MARK))) {   // restored without its installed runtime
      const msg = require('./modules/installer').RUNTIME_NEEDS_INSTALL;
      c.lastError = msg; try { save(); } catch { /* best effort */ }
      const err = new Error(msg); err.code = 'ENEEDSINSTALL'; throw err;
    }
    if (c.module) env.MYMAESTRO_HUB_SECRET = hubSecret;   // the module's guard only; it removes it before starting the module's server
    if (c.module && c.mediaDir) {
      try { fs.mkdirSync(c.mediaDir, { recursive: true, mode: 0o775 }); }
      catch { c.lastError = 'Could not make its folder'; try { save(); } catch { /* best effort */ } throw new Error('Could not make its folder'); }
      const notPlain = () => {
        try {
          const st = fs.lstatSync(c.mediaDir);
          if (st.isSymbolicLink() || !st.isDirectory()) return true;
          return fs.realpathSync(c.mediaDir) !== path.join(fs.realpathSync(path.dirname(c.mediaDir)), path.basename(c.mediaDir));
        } catch { return true; }
      };
      if (notPlain()) { c.lastError = 'Its folder is not a plain folder.'; try { save(); } catch { /* best effort */ } throw new Error('Its folder is not a plain folder.'); }
      env.CONNECTOR_MEDIA_DIR = c.mediaDir;
    }
    const redact = redactor(c);
    const opts = { env, timeout: c.callTimeoutMs || 60000, redact };
    if (c.module) opts.minTools = visibleTools(c);       // a module may list none to agents; do not wait for more
    const client = new McpClient(c.command, c.args || [], opts);
    let cancelled = false;
    try {
      await client.connect();
      const allTools = await client.listTools();
      // A module's class-hub tools never reach an agent's tool list: they are kept apart, for a module turn only (moduleTurnTools).
      const isHubTool = (t) => c.module && classOf(c, t.name, t) === 'hub';
      const tools = allTools.filter(t => !isHubTool(t));
      const hubTools = allTools.filter(isHubTool);
      const cur = find(c.id);
      if ((generation.get(c.id) || 0) !== gen || !cur || !isUnlocked(cur)) {   // disabling stops it (a new generation); setup starts a switched-off module on purpose
        cancelled = true;
        const err = new Error('It was stopped while starting.'); err.code = 'ECANCELLED'; throw err;
      }
      const rec = { client, tools, hubTools, startedAt: now() };
      if (c.module && typeof client.on === 'function') {
        const answer = (fn) => { try { fn(); } catch { /* the process is gone */ } };
        const refreshToken = (msg) => {
          try {
            writeBackSecret(c.id, msg.params && msg.params.value);
          } catch (e) {
            const why = String((e && e.message) || e).slice(0, 120);
            const cc = find(c.id) || c;
            cc.lastError = `Could not save the new sign-in: ${why}. It keeps working until the next restart; sign in again in Data connectors.`.slice(0, 300);
            try { save(); } catch { /* the disk may be the problem: the page still hears about it */ }
            try { publish('connectors_changed', { id: c.id }); } catch { /* best effort */ }
            log(`"${c.id}": a rotated secret was not saved: ${why}`);
            return answer(() => client.respondError(msg.id, -32000, `Could not save: ${why}`));
          }
          const cc = find(c.id);
          if (cc && typeof cc.lastError === 'string' && cc.lastError.startsWith('Could not save the new sign-in')) {   // an earlier failure has now been put right
            cc.lastError = null;
            try { save(); } catch { /* best effort */ }
            try { publish('connectors_changed', { id: c.id }); } catch { /* best effort */ }
          }
          answer(() => client.respond(msg.id, { ok: true }));
        };
        const notice = async (msg) => {
          try {
            const r = await notifyHandler(c.id, msg.params || {});
            answer(() => client.respond(msg.id, r));
          } catch {
            answer(() => client.respondError(msg.id, -32000, 'The notice could not be delivered.'));
          }
        };
        // hub/approve: the module asks the owner a yes/no question on behalf of an agent. Opt-in (manifest "approvals").
        const approve = async (msg) => {
          const cc = find(c.id);
          if (!cc || !cc.enabled || !isUnlocked(cc)) return answer(() => client.respondError(msg.id, -32000, 'This connector is switched off or locked.'));
          const ap = getApprovals();
          if (!ap) return answer(() => client.respondError(msg.id, -32000, 'Approvals are not set up.'));
          const p = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
          const clean = (v, max) => String(v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
          const title = typeof p.title === 'string' ? clean(p.title, 80) : '';
          const detail = p.detail === undefined || p.detail === null ? '' : typeof p.detail === 'string' ? String(p.detail).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '').trim().slice(0, 600) : null;
          const minutes = p.minutes === undefined ? 4 : p.minutes;   // a module call times out after at most 300 s
          if (typeof p.call !== 'string' || !title || detail === null || !Number.isInteger(minutes) || minutes < 1 || minutes > 5) return answer(() => client.respondError(msg.id, -32602, 'hub/approve needs call (the call id), title (text), optional detail (text) and minutes (1 to 5).'));
          // The agent on the card is the hub's own record of who made the tool call, never a name the module sends.
          const live = liveCall(p.call, c.id);
          if (!live) return answer(() => client.respondError(msg.id, -32602, 'This approval is not tied to a live tool call'));
          const agent = live.agent;
          if (!granted(cc, agent)) return answer(() => client.respondError(msg.id, -32000, 'This agent no longer has access to this connector.'));
          const t = now();
          const recent = (approveAsked.get(c.id) || []).filter(x => t - x < APPROVE_HOUR_MS);
          approveAsked.set(c.id, recent);
          if ((recent.length && t - recent[recent.length - 1] < APPROVE_GAP_MS) || recent.length >= APPROVE_PER_HOUR) return answer(() => client.respondError(msg.id, -32000, 'Too many approvals asked; try again later'));
          if ((approveOpen.get(c.id) || 0) >= 3) return answer(() => client.respondError(msg.id, -32000, 'Too many approvals are waiting for the owner.'));
          recent.push(t);
          approveOpen.set(c.id, (approveOpen.get(c.id) || 0) + 1);
          try {
            // The card's recommendation: the policy gate's lead sentence, then the module's own words (its name and the title it sent), cleaned as data.
            const recommend = require('./approval-advice').moduleRecommend({ moduleName: cc.label, action: title });
            const { promise } = ap.request({ agent, tool: c.id, input: { title }, cls: 'module', summary: title, detail: { module: cc.label || c.id, text: detail }, origin: `module:${c.id}`, timeoutMs: minutes * 60000, recommend });
            const r = await promise;
            let decision = r && r.decision === 'allow' ? 'allow' : r && r.by === 'timeout' ? 'timeout' : 'deny';
            if (decision === 'allow') {   // the owner took a while: access is read again, an allow never outlives a change
              const now2 = find(c.id);
              if (!now2 || !now2.enabled || !isUnlocked(now2) || !liveCall(p.call, c.id) || !granted(now2, agent)) decision = 'deny';
            }
            // An allow also says when the owner's day ends (next midnight in the owner's zone), so the module can keep one approval until then.
            let dayEnds;
            if (decision === 'allow') {
              try {
                const tz = require('./timezone'), z = zone(), t2 = now();
                const [y, mo, d] = tz.addDays(tz.localDate(z, t2), 1).split('-').map(Number);
                const ends = tz.zonedToUtcMs(y, mo, d, 0, 0, 0, z);
                if (Number.isFinite(ends) && ends > t2) dayEnds = ends;
              } catch { /* no day end: the module asks every session */ }
            }
            answer(() => client.respond(msg.id, dayEnds !== undefined ? { decision, dayEnds } : { decision }));
          } catch {
            answer(() => client.respondError(msg.id, -32000, 'The approval could not be asked.'));
          } finally { approveOpen.set(c.id, Math.max(0, (approveOpen.get(c.id) || 1) - 1)); }
        };
        // hub/agent_turn, hub/agent_turn_cancel, hub/voice: opt-in by manifest (c.agentTurns, c.voice); see lib/module-turns.
        const fail = (msg, e) => answer(() => client.respondError(msg.id, Number.isInteger(e && e.code) && e.code < 0 ? e.code : -32000, String((e && e.message) || 'The request failed.').slice(0, 300)));
        const agentTurn = async (msg) => {
          const cc = find(c.id);
          if (!cc || !cc.enabled || !isUnlocked(cc)) return answer(() => client.respondError(msg.id, -32000, 'This connector is switched off or locked.'));
          try {
            const r = await agentTurns.handle(c.id, msg.params, {
              agentTurns: cc.agentTurns,
              granted: (agent) => { const now2 = find(c.id); return !!(now2 && now2.enabled && granted(now2, agent)); },
              toolSpecs: (names, agent, turn) => moduleTurnTools(cc, names, agent, turn),
            });
            answer(() => client.respond(msg.id, r));
          } catch (e) { fail(msg, e); }
        };
        const agentTurnCancel = (msg) => { try { answer(() => client.respond(msg.id, agentTurns.cancel(c.id, msg.params))); } catch (e) { fail(msg, e); } };
        const voiceRequest = async (msg) => {
          const cc = find(c.id);
          if (!cc || !cc.enabled || !isUnlocked(cc)) return answer(() => client.respondError(msg.id, -32000, 'This connector is switched off or locked.'));
          try { const r = await voiceRequests.handle(c.id, msg.params); answer(() => client.respond(msg.id, r)); } catch (e) { fail(msg, e); }
        };
        const proposeRequest = async (msg) => {
          const cc = find(c.id);
          if (!cc || !cc.enabled || !isUnlocked(cc)) return answer(() => client.respondError(msg.id, -32000, 'This connector is switched off or locked.'));
          if (cc.proposeModel !== true) return answer(() => client.respond(msg.id, { ok: false, error: 'This add-on is not allowed to suggest models.' }));
          let r;
          try { r = await proposeModel(c.id, msg.params); } catch (e) { r = { ok: false, error: 'The suggestion could not be recorded.' }; }
          answer(() => client.respond(msg.id, r));
        };
        client.on('request', (msg) => {
          if (!msg || msg.id == null) return;
          const cur = clients.get(c.id);
          if (!cur || cur.client !== client) return answer(() => client.respondError(msg.id, -32000, 'This server is no longer the current one.'));
          const cc = find(c.id) || c;
          if (msg.method === 'hub/refresh_token' && cc.rotatingSecret) return refreshToken(msg);
          if (msg.method === 'hub/notify' && cc.notify) return notice(msg);
          if (msg.method === 'hub/approve' && cc.approvals) return approve(msg);
          if (msg.method === 'hub/agent_turn' && cc.agentTurns) return agentTurn(msg);
          if (msg.method === 'hub/agent_turn_cancel' && cc.agentTurns) return agentTurnCancel(msg);
          if (msg.method === 'hub/voice' && cc.voice === true) return voiceRequest(msg);
          if (msg.method === 'hub/propose_model') return proposeRequest(msg);
          answer(() => client.respondError(msg.id, -32601, 'Method not found.'));
        });
      }
      if (typeof client.on === 'function') client.on('exit', (info) => onExit(c.id, client, info));
      clients.set(c.id, rec); toolCache.set(c.id, tools); failures.delete(c.id);
      c.lastOk = stamp(); c.lastError = null; save();
      log(`"${c.id}" started: ${tools.length} tool(s)`);
      return rec;
    } catch (e) {
      gateExit(c.id, client);
      if (cancelled) { afterCancel(c.id); throw e; }
      failures.set(c.id, { at: now(), delay: nextDelay(c.id) });
      c.lastError = `${stamp()} ${redact(e.message || e)}`.slice(0, 300); save();
      throw new Error(redact(e.message || String(e)));
    }
  }
  /** Disconnect a client and keep a gate a new start waits on: the old process has exited, or 3 s (disconnect kills it by 2 s). Gates chain. */
  function gateExit(id, client) {
    try {
      const p = Promise.resolve(client && client.disconnect && client.disconnect()).catch(() => {});
      let timer;
      const own = Promise.race([p, new Promise((r) => { timer = setTimeout(r, 3000); if (timer.unref) timer.unref(); })]).then(() => clearTimeout(timer));
      const prev = stopping.get(id);
      stopping.set(id, prev ? Promise.all([prev, own]).then(() => {}) : own);
    } catch { /* already gone */ }
  }
  /** A cancelled start (settings saved meanwhile) leaves a background module down: start it again if it is still wanted. */
  function afterCancel(id) {
    setImmediate(() => { if (shuttingDown) return; const cc = find(id); if (wantsBackground(cc) && !clients.has(id) && !starting.has(id)) backgroundStart(cc, true); });
  }
  // ── background connectors: keep running, restart with backoff when the server dies ──
  const BACKOFF_MS = [5000, 30000, 120000, 600000];
  const STABLE_MS = 10 * 60 * 1000;
  const wantsBackground = (c) => !!(c && c.module && c.background && c.enabled && isUnlocked(c));
  /** The backoff delay the next failure of this connector would wait (what scheduleRestart will use). */
  function nextDelay(id) { const r = restarts.get(id); return BACKOFF_MS[Math.min(r ? r.n : 0, BACKOFF_MS.length - 1)]; }
  function cancelRestart(id) { const r = restarts.get(id); if (r && r.timer) clearTimer(r.timer); restarts.delete(id); }
  function scheduleRestart(id, { stable = false } = {}) {
    const prev = restarts.get(id);
    if (prev && prev.timer) return;                 // one pending attempt at a time
    const n = stable || !prev ? 0 : prev.n;
    const delay = BACKOFF_MS[Math.min(n, BACKOFF_MS.length - 1)];
    failures.set(id, { at: now(), delay });
    const rec = { n: n + 1, timer: null };
    rec.timer = setTimer(() => {
      rec.timer = null;
      const c = find(id);
      if (!wantsBackground(c) || clients.has(id)) return;
      log(`"${id}" restarting after an unexpected stop (try ${rec.n})`);
      backgroundStart(c, true);
    }, delay);
    if (rec.timer && rec.timer.unref) rec.timer.unref();
    restarts.set(id, rec);
  }
  /** Start a background connector without waiting; a failure is recorded and goes into the same backoff. */
  function backgroundStart(c, retry = false) {
    if (shuttingDown || clients.has(c.id) || starting.has(c.id)) return null;
    if (!retry) cancelRestart(c.id);
    return start(c).then(() => true, (e) => {
      if (e && e.code === 'ECANCELLED') return false;   // stopped on purpose; afterCancel() starts it again if it is still wanted
      if (e && e.code === 'ENEEDSINSTALL') { try { publish('connectors_changed', { id: c.id }); } catch { /* best effort */ } return false; }   // only Install again helps: no restart loop
      const cc = find(c.id);
      if (cc && !cc.lastError) { cc.lastError = `${stamp()} ${String((e && e.message) || e)}`.slice(0, 300); try { save(); } catch { /* best effort */ } }
      try { publish('connectors_changed', { id: c.id }); } catch { /* best effort */ }
      if (wantsBackground(find(c.id))) scheduleRestart(c.id);
      return false;
    });
  }
  function onExit(id, client, info) {
    const live = clients.get(id);
    if (!live || live.client !== client) return;    // a deliberate stop (stop/remove) or a start that failed: nothing to do
    clients.delete(id);
    dropApprovals(id);
    agentTurns.dropModule(id);
    const c = find(id); if (!c) return;
    const code = info && info.code != null ? info.code : (info && info.signal) || 'unknown';
    if (!restarts.has(id)) failures.set(id, { at: now(), delay: nextDelay(id) });
    c.lastError = `It stopped unexpectedly (exit code ${code}).`;
    try { save(); } catch { /* best effort */ }
    try { publish('connectors_changed', { id }); } catch { /* best effort */ }
    log(`"${id}" stopped unexpectedly (exit code ${code})`);
    if (wantsBackground(c)) scheduleRestart(id, { stable: now() - (live.startedAt || 0) >= STABLE_MS });
  }
  /** startBackground([ids]): (only the listed ids, when given) start every enabled, unlocked background module connector that is not running. Returns the ids tried; never throws. */
  function startBackground(ids) {
    const tried = [];
    const only = Array.isArray(ids) ? new Set(ids) : null;   // optional list of ids to consider (default: all)
    try {
      for (const c of load().connectors) {
        if (only && !only.has(c.id)) continue;
        if (!wantsBackground(c) || clients.has(c.id)) continue;
        tried.push(c.id);
        backgroundStart(c);
      }
    } catch (e) { log(`startBackground: ${(e && e.message) || e}`); }
    return tried;
  }
  function stop(id) {
    bump(id);
    cancelRestart(id); failures.delete(id);
    dropApprovals(id);   // also without a running server: a disabled, locked or re-granted connector keeps no open card
    agentTurns.dropModule(id);   // its agent turns end with it
    const live = clients.get(id); if (!live) return;
    clients.delete(id);
    gateExit(id, live.client);
    log(`"${id}" stopped`);
  }
  async function tools(c) {
    if (c.kind === 'skill') { if (!skills) return []; const t = await skills.discoverTools(c.skillId); toolCache.set(c.id, t); return t; }
    return (await start(c)).tools;
  }
  /** call(): the tool's result as text. Images a module tool returns are left out (a note stands in); callRich() carries them. */
  async function call(c, toolName, args, opts = {}) {
    const r = await callRich(c, toolName, args, opts);
    return typeof r === 'string' ? r : r.text;
  }
  async function callRich(c, toolName, args, { timeoutMs, hub, agent, turn } = {}) {
    if (c.kind === 'skill') return skills.executeMcpTool(c.skillId, toolName, args);
    const live = await start(c);
    let callId = null;
    if (c.module) {
      // __agent, __call, __hub and __turn are the hub's words (who is calling, which call, its capability, which module turn): whatever the caller put there is dropped, then added back by the hub.
      const { __agent: _forged, __call: _forgedCall, __hub: _forgedHub, __turn: _forgedTurn, __files: _forgedFiles, ...rest } = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
      args = rest;
      if (hub) {
        args = { ...args, __hub: hubSecret };
        if (typeof turn === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(turn)) args = { ...args, __turn: turn };   // only inside a module turn, from the hub's own record
      }
      else if (agent) {
        if (c.callerIdentity) args = { ...args, __agent: String(agent) };
        if (c.callerIdentity && c.callerFiles) args = { ...args, __files: callerFilesOf(String(agent)) };   // '' when it has no folder of its own; the module checks the folder, the hub never makes it
        if (c.approvals) {   // the id a hub/approve must quote: it ties the card to this call and this agent
          callId = crypto.randomUUID();
          const t = now();
          for (const [k, v] of liveCalls) if (v.expiresAt <= t) liveCalls.delete(k);
          liveCalls.set(callId, { connectorId: c.id, agent: String(agent), expiresAt: t + (timeoutMs > 0 ? timeoutMs : (c.callTimeoutMs || 60000)) + CALL_EXTRA_MS });
          args = { ...args, __call: callId };
        }
      }
    }
    try {
      const r = await (timeoutMs > 0 ? live.client.callTool(toolName, args || {}, { timeout: timeoutMs }) : live.client.callTool(toolName, args || {}));
      return callResult(r, `${c.id}__${sanitize(toolName)}`);
    } finally {
      const rec = callId && liveCalls.get(callId);
      if (rec) rec.expiresAt = Math.min(rec.expiresAt, now() + CALL_GRACE_MS);   // valid until the call returns, plus a few seconds
    }
  }
  // Images in a module tool's result (MCP content parts): at most 2, each at most 5 MB decoded, png/jpeg/webp only.
  // They go to the agent as image content and nowhere else: never to disk, a log or a record. What is recorded is the
  // text, where each image (and each dropped one) is a short note.
  const IMAGE_TYPES = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };
  const IMAGE_MAX = 2, IMAGE_MAX_BYTES = 5 * 1024 * 1024;
  /** { width, height } from an image header, or null when the bytes are not the declared format. */
  function imageInfo(buf, kind) {
    try {
      if (kind === 'png') {
        if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      if (kind === 'jpeg') {
        if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
        let i = 2;
        while (i + 9 < buf.length) {
          if (buf[i] !== 0xff) { i++; continue; }
          const m = buf[i + 1];
          if (m === 0xff) { i++; continue; }
          if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
          if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
          i += 2 + buf.readUInt16BE(i + 2);
        }
        return { width: 0, height: 0 };
      }
      if (kind === 'webp') {
        if (buf.length < 30 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
        const f = buf.toString('latin1', 12, 16);
        if (f === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
        if (f === 'VP8L') { const b = buf.readUInt32LE(21); return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) }; }
        if (f === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
        return { width: 0, height: 0 };
      }
    } catch { /* a truncated header */ }
    return { width: 0, height: 0 };
  }
  /** An MCP result -> { text, images: [{ mime, base64, label }] }. The text never contains image data. */
  function parseResult(r, label = 'image') {
    if (r && Array.isArray(r.content)) {
      const out = []; const images = [];
      for (const p of r.content) {
        if (p && p.type === 'text') { out.push(p.text); continue; }
        if (!p || p.type !== 'image') { out.push(JSON.stringify(p)); continue; }
        const mime = String(p.mimeType || '').toLowerCase();
        const kind = Object.prototype.hasOwnProperty.call(IMAGE_TYPES, mime) ? IMAGE_TYPES[mime] : undefined;   // not "constructor", "__proto__" and the like
        if (!kind) { out.push('[image dropped: only jpeg, png and webp are shown]'); continue; }
        const b64 = typeof p.data === 'string' ? p.data.replace(/\s+/g, '') : '';
        if (!b64 || b64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) { out.push('[image dropped: not valid image data]'); continue; }
        if (images.length >= IMAGE_MAX) { out.push(`[image dropped: at most ${IMAGE_MAX} images per result]`); continue; }
        const bytes = Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
        if (bytes > IMAGE_MAX_BYTES) { out.push(`[image dropped: ${Math.ceil(bytes / 1024)} KB is over the ${IMAGE_MAX_BYTES / 1024 / 1024} MB limit]`); continue; }
        const info = imageInfo(Buffer.from(b64, 'base64'), kind);
        if (!info) { out.push('[image dropped: not valid image data]'); continue; }
        if (!info.width || !info.height) { out.push('[image dropped: its size could not be read]'); continue; }
        out.push(`[image: ${info.width}x${info.height} ${kind}, ${Math.max(1, Math.round(bytes / 1024))} KB]`);
        images.push({ mime, base64: b64, label: `${label} ${images.length + 1}` });
      }
      return { text: out.join('\n'), images };
    }
    return { text: typeof r === 'string' ? r : JSON.stringify(r), images: [] };
  }
  const callResult = (r, label) => parseResult(r, label);
  /** callTool(id, tool, args): one call outside any agent turn (a module's setup check, a hub backup). Same path as an agent's call. timeoutMs replaces the client's 60 s wait for this call only (an upload can take hours). hub: true adds the hub-call capability (__hub) that a module's guard requires for its hub tools; never set for an agent's call. */
  async function callTool(id, toolName, args, { timeoutMs, hub, agent, turn } = {}) {
    const c = must(id);
    if (!isUnlocked(c)) throw new Error(`"${id}" is locked.`);
    return call(c, toolName, args, { timeoutMs, hub: hub === true, agent: hub === true ? undefined : agent, turn: hub === true ? turn : undefined });   // agent: the caller's identity (a module that asked for it gets __agent)
  }
  /** callToolRich(...): the same call as callTool, answering { text, images } (see parseResult). For a module turn only: every other caller keeps callTool's text. */
  async function callToolRich(id, toolName, args, { timeoutMs, hub, agent, turn } = {}) {
    const c = must(id);
    if (!isUnlocked(c)) throw new Error(`"${id}" is locked.`);
    const r = await callRich(c, toolName, args, { timeoutMs, hub: hub === true, agent: hub === true ? undefined : agent, turn: hub === true ? turn : undefined });
    return typeof r === 'string' ? { text: r, images: [] } : r;
  }
  /** request(id, method, params, { timeoutMs, setup }): a JSON-RPC request to a module connector's server (not an agent tool). setup: true is passed only by the public receiver for a path the module lists in receiver.setupPaths; it lets an installed, not yet enabled module be asked, but only with hub/receive and only while its server is already running (the setup steps started it): public traffic never starts a module the owner has not switched on. */
  async function request(id, method, params, { timeoutMs = 10000, setup = false } = {}) {
    const unavailable = () => { const e = new Error(`"${id}" is not available.`); e.code = 'ENOTAVAILABLE'; return e; };
    const usable = () => { const c = find(id); return c && c.module && (setup === true || c.enabled) && isUnlocked(c) ? c : null; };
    const c = usable(); if (!c) throw unavailable();
    if (setup === true && !c.enabled && (method !== 'hub/receive' || !clients.has(id))) throw unavailable();   // a switched-off module is never started by a public request
    if (!clients.has(id)) {   // public traffic must not bypass the crash backoff
      const r = restarts.get(id), f = failures.get(id);
      if ((r && r.timer) || (f && now() - f.at < f.delay)) { const e = new Error('It is restarting; try again shortly.'); e.code = 'EBACKOFF'; throw e; }
    }
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(new Error(`"${id}" timed out after ${timeoutMs}ms.`)); }, timeoutMs); });
    const began = now();
    let expired = false;
    const work = (async () => {
      const live = await start(c);
      if (expired) throw new Error(`"${id}" timed out after ${timeoutMs}ms.`);   // the caller already answered; never send it late
      if (!live || !usable()) throw unavailable();
      return live.client.request(method, params, { timeout: Math.max(1, timeoutMs - (now() - began)) });
    })();
    work.catch(() => {});   // the start keeps going if the deadline wins; its failure is recorded elsewhere
    try { return await Promise.race([work, deadline]); } finally { clearTimeout(timer); }
  }
  /** test(id): start (or discover) and list the tools with their policy classes; the Connectors page's "Test" button. */
  async function test(id) {
    const c = must(id);
    if (!isUnlocked(c)) throw new Error(`"${id}" is locked.`);
    const t = await tools(c);
    return { ok: true, id, tools: t.map(x => ({ name: x.name, cls: classOf(c, x.name, x), description: String(x.description || '').slice(0, 200) })) };
  }

  /**
   * toolSpecsFor(agentName, { consultationDepth }) -> [{ name, connector, tool, description, parameters, handler }]
   * One entry per tool of every connector the agent may use right now (enabled, granted, unlocked). A connector that
   * cannot start contributes nothing and records lastError. Tool names: "<connector id>__<tool>"; a sanitised name
   * that collides with another is refused rather than shadowed.
   */
  async function toolSpecsFor(agentName, { consultationDepth = 0, virtual = false } = {}) {
    const out = []; const seen = new Set();
    for (const c of availableFor(agentName, { consultationDepth, virtual })) {
      const leadOnly = !listed(c, agentName);   // access only as the lead: never money tools
      let t = [];
      try { t = await tools(c); } catch (e) { log(`"${c.id}" unavailable for ${agentName}: ${e.message}`); continue; }
      for (const mt of t) {
        const name = `${c.id}__${sanitize(mt.name)}`;
        if (leadOnly && classOf(c, mt.name, mt) === 'money') continue;
        if (seen.has(name)) { log(`"${c.id}": tool name collision on ${name}; the later one is not exposed`); continue; }
        seen.add(name);
        out.push({
          name, connector: c.id, tool: mt.name, cls: classOf(c, mt.name, mt),
          description: `[${c.label}] ${String(mt.description || mt.name).slice(0, 800)}`,
          parameters: mt.inputSchema || { type: 'object', properties: {} },
          handler: (args) => call(c, mt.name, args, { agent: agentName }),   // the text only
          run: async (args) => {   // { text, images: [{ mime, base64, label }] }: what the agent's turn shows
            const r = await callRich(c, mt.name, args, { agent: agentName });
            return typeof r === 'string' ? { text: r, images: [] } : { text: String(r.text == null ? '' : r.text), images: r.images || [] };
          },
        });
      }
    }
    return out;
  }

  /** One short block for the agent's context: which connectors it may use and which are locked right now. */
  function contextTextFor(agentName, { consultationDepth = 0, virtual = false } = {}) {
    if (consultationDepth > 0 || virtual) return '';   // same rule as the tools: own turns only, never a temporary worker
    const mine = grantedFor(agentName);
    if (!mine.length) return '';
    const lines = mine.map(c => `- ${c.label} (tools "${c.id}__*"): ${isUnlocked(c) ? 'available' : `LOCKED by the owner's passphrase${c.protect === 'group' ? ` (group "${c.group}")` : ''}; ask the owner to unlock it in Settings, Data connectors`}${c.dataHome ? `; its data lives in ${c.dataHome}` : ''}`);
    return `## DATA CONNECTORS (outside services you may use)\n${lines.join('\n')}\nA connector's tools are yours only on your own turns; an agent that consults you cannot reach them through you.`;
  }

  function shutdown() { shuttingDown = true; lockAll(); for (const id of [...restarts.keys()]) cancelRestart(id); }

  /** Setup-checklist items: connectors that used to be open to every agent and are lead-only now. */
  function readinessItems() {
    const ids = Array.isArray(load().openToAllMigrated) ? load().openToAllMigrated : [];
    const names = ids.map(id => find(id)).filter(Boolean).map(c => c.label || c.id);
    if (!names.length) return [];
    return [{ id: 'connectors-open-to-all', level: 'info', title: 'Some data connectors are now lead-only',
      detail: `${names.join(', ')} used to be available to every agent. Now only your lead agent can use them.`,
      fix: 'Choose which other agents may use each one in Settings.', action: { label: 'Open data connectors', href: '/?connectors=1' } }];
  }

  return {
    list, upsert, setSecret, readSecrets, writeBackSecret, remove, setGrants, test, callTool, request, startBackground, setNotifyHandler: (fn) => { notifyHandler = typeof fn === 'function' ? fn : onNotify; }, stop, unlock, lock, lockAll,
    createGroup, deleteGroup, unlockGroup, lockGroup, group: publicGroup,
    availableFor, grantedFor, toolSpecsFor, contextTextFor, readinessItems, classifyToolCall, wrappedSkillIds,
    isUnlocked: (id) => isUnlocked(must(id)), shutdown, MIN_PASSPHRASE, ID_RE,
  };
}

/**
 * zodShapeFromJsonSchema(z, schema) -> a zod shape ({ key: zodType }) for sdk.tool() from an MCP tool's JSON-schema
 * input. Handles object properties of string/number/integer/boolean/enum/array/object; everything else is z.any().
 * Unknown or non-object schemas become { input: z.any().optional() } so the tool is still callable.
 */
function zodShapeFromJsonSchema(z, schema) {
  const one = (sc, depth = 0) => {
    if (!sc || typeof sc !== 'object' || depth > 4) return z.any();
    let t;
    if (Array.isArray(sc.enum) && sc.enum.length && sc.enum.every(v => typeof v === 'string')) t = z.enum(sc.enum);
    else {
      const type = Array.isArray(sc.type) ? sc.type.find(x => x !== 'null') : sc.type;
      if (type === 'string') t = z.string();
      else if (type === 'number' || type === 'integer') t = z.number();
      else if (type === 'boolean') t = z.boolean();
      else if (type === 'array') t = z.array(one(sc.items, depth + 1));
      else if (type === 'object' && sc.properties && typeof sc.properties === 'object') {
        const shape = {}; const req = new Set(Array.isArray(sc.required) ? sc.required : []);
        for (const [k, v] of Object.entries(sc.properties)) { const f = one(v, depth + 1); shape[k] = req.has(k) ? f : f.optional(); }
        t = z.object(shape).passthrough();
      } else t = z.any();
    }
    return sc.description ? t.describe(String(sc.description).slice(0, 500)) : t;
  };
  if (!schema || schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object') return { input: z.any().optional().describe('Arguments object for the tool') };
  const shape = {}; const req = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const [k, v] of Object.entries(schema.properties)) { const f = one(v); shape[k] = req.has(k) ? f : f.optional(); }
  return shape;
}

let singleton = null;
function getConnectors() {
  if (!singleton) {
    let skills = null; try { skills = require('./skills/skill-manager'); } catch {}
    let McpClient = null; try { McpClient = require('./skills/mcp-stdio'); } catch {}
    let publish = () => {}; try { const ev = require('./hub-events').events; publish = (t, d) => ev.publish(t, d); } catch {}
    let ttl = DEFAULT_UNLOCK_TTL_MS; try { const v = Number(require('./settings').getSetting('connectorsUnlockMinutes', 240)); if (Number.isFinite(v) && v >= 0) ttl = v * 60000; } catch {}
    // Flagged leads owned by the owner or an admin, never leadAgentNames()'s fallback to every admin-side primary agent.
    const leadNames = () => { try { return require('./agents').ownerLeadNames(); } catch { return []; } };
    const getApprovals = () => { try { return require('./sdk-chat').getApprovals(); } catch { return null; } };   // the hub's one approvals queue (cards, push)
    singleton = createConnectors({ skills, McpClient, publish, unlockTtlMs: ttl, leadNames, getApprovals });
    try { require('./tool-policy').registerToolClassifier((q) => singleton.classifyToolCall(q)); } catch {}
  }
  return singleton;
}

/**
 * How a connector tool's images reach the agent, on the two paths that show a hands tool's images (lib/hub-tools Read):
 * sdkToolHandler(spec) -> an sdk.tool handler returning MCP content (text, then image parts) for the Claude SDK / client path;
 * gatewayToolHandler(spec, handlers) -> a handler returning the text and queuing the images on handlers.__images, which the
 * gateway loop sends to the model as one user message after the tool batch.
 */
function sdkToolHandler(spec) {
  return async (args) => {
    if (typeof spec.run !== 'function') return { content: [{ type: 'text', text: String(await spec.handler(args || {}) || '(empty)') }] };
    const r = await spec.run(args || {});
    const content = [{ type: 'text', text: String(r.text || '(empty)') }];
    for (const img of r.images || []) content.push({ type: 'image', data: img.base64, mimeType: img.mime });
    return { content };
  };
}
function gatewayToolHandler(spec, handlers) {
  return async (args) => {
    if (typeof spec.run !== 'function') return spec.handler(args || {});
    const r = await spec.run(args || {});
    if (r.images && r.images.length) { if (!handlers.__images) handlers.__images = []; handlers.__images.push({ tool: spec.name, images: r.images }); }
    return r.text;
  };
}

module.exports = { encrypt, decrypt, loadHubKey, DEFAULT_KEY_FILE, createConnectors, getConnectors, zodShapeFromJsonSchema, sdkToolHandler, gatewayToolHandler, MIN_PASSPHRASE, ID_RE, PROTECT, KINDS, TOOL_CLASSES, CHILD_ENV_KEEP };
