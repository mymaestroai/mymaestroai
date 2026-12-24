'use strict';
// Claude and Codex sign-in inside the lockbox. A granted agent's commands get private client folders inside its own
// lockbox folder, and the hub puts a sign-in file there that holds the short-lived access token only (never a refresh
// token, an API key or any other key). The real sign-in folders are only read, never written.
// The agent can write in its own lockbox folder, so every write here goes through folders opened one step at a time
// with O_NOFOLLOW: a link the agent planted is never followed.

const path = require('path');
const os = require('os');
const fsReal = require('fs');
const crypto = require('crypto');

const CLIENTS = ['claude', 'codex'];
const NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const FILES = { claude: '.credentials.json', codex: 'auth.json' };
const ENV_NAMES = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };

function clock(now) {
  if (typeof now === 'function') return Number(now());
  if (now instanceof Date) return now.getTime();
  return Number.isFinite(now) ? now : Date.now();
}

/** The valid, de-duplicated list of granted clients, in CLIENTS order. Bad values are ignored. */
function clientsOf(agent) {
  const list = agent && Array.isArray(agent.lockboxClients) ? agent.lockboxClients : [];
  return CLIENTS.filter(c => list.includes(c));
}

function dirsOf(agentDir) {
  const root = path.join(agentDir, 'clients');
  return { root, claude: path.join(root, 'claude'), codex: path.join(root, 'codex') };
}

/** The variables for the granted clients, each pointing at the agent's private folder. Pure: touches nothing. */
function envFor(agentDir, granted) {
  const d = dirsOf(agentDir);
  const out = {};
  for (const c of CLIENTS) if (Array.isArray(granted) && granted.includes(c)) out[ENV_NAMES[c]] = d[c];
  return out;
}

// ── What to write: the short-lived pass only ─────────────────────────
function readJson(file, fs) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch { return null; }
}

function claudeSignIn({ env, home, fs, now }) {
  const dir = (env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR) || path.join(home, '.claude');
  const j = readJson(path.join(dir, '.credentials.json'), fs);
  const o = j && j.claudeAiOauth && typeof j.claudeAiOauth === 'object' ? j.claudeAiOauth : null;
  if (!o || typeof o.accessToken !== 'string' || !o.accessToken) return null;
  if (typeof o.expiresAt !== 'number' || !Number.isFinite(o.expiresAt) || o.expiresAt <= now) return null;
  const out = { accessToken: o.accessToken, expiresAt: o.expiresAt };
  if (Array.isArray(o.scopes) && o.scopes.every(s => typeof s === 'string')) out.scopes = o.scopes.slice();
  if (typeof o.subscriptionType === 'string') out.subscriptionType = o.subscriptionType;
  if (typeof o.rateLimitTier === 'string') out.rateLimitTier = o.rateLimitTier;
  return JSON.stringify({ claudeAiOauth: out });
}

/** The expiry (milliseconds) of a JWT, or null when the text is not a JWT with a numeric exp. */
function jwtExpiry(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return p && typeof p.exp === 'number' && Number.isFinite(p.exp) ? p.exp * 1000 : null;
  } catch { return null; }
}

function codexSignIn({ env, home, fs, now }) {
  const dir = (env && typeof env.CODEX_HOME === 'string' && env.CODEX_HOME) || path.join(home, '.codex');
  const j = readJson(path.join(dir, 'auth.json'), fs);
  const t = j && j.tokens && typeof j.tokens === 'object' ? j.tokens : null;
  if (!t || typeof t.access_token !== 'string' || !t.access_token) return null;
  if (j.auth_mode !== undefined && j.auth_mode !== 'chatgpt') return null;
  const exp = jwtExpiry(t.access_token);
  if (exp !== null && exp <= now) return null;
  const out = {};
  if (j.auth_mode === 'chatgpt') out.auth_mode = 'chatgpt';
  out.OPENAI_API_KEY = null;
  const tokens = {};
  if (typeof t.id_token === 'string') tokens.id_token = t.id_token;
  tokens.access_token = t.access_token;
  tokens.refresh_token = '';
  if (typeof t.account_id === 'string') tokens.account_id = t.account_id;
  out.tokens = tokens;
  if (typeof j.last_refresh === 'string') out.last_refresh = j.last_refresh;
  return JSON.stringify(out);
}

/** The text to write as the client's sign-in file, or null when there is no usable short-lived pass. */
function signInFor(client, { env = process.env, home = os.homedir(), fs = fsReal, now } = {}) {
  const t = clock(now);
  if (client === 'claude') return claudeSignIn({ env, home, fs, now: t });
  if (client === 'codex') return codexSignIn({ env, home, fs, now: t });
  return null;
}

// ── Writing, never through a link ────────────────────────────────────
class ClientsError extends Error {}
const fail = (msg) => new ClientsError(msg);

function consts(fs) { return (fs && fs.constants) || fsReal.constants; }
const viaFd = (fd, name) => '/proc/self/fd/' + fd + (name ? '/' + name : '');

/** Open one folder, never following a link. Returns the descriptor, or null when it is missing and create is false. */
function openStep(fs, where, label, create) {
  const c = consts(fs);
  const flags = c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW | (c.O_CLOEXEC || 0);
  for (let tries = 0; tries < 3; tries++) {
    try {
      return fs.openSync(where, flags);
    } catch (e) {
      const code = e && e.code;
      if (code === 'ENOENT') {
        if (!create) return null;
        try { fs.mkdirSync(where, { mode: 0o700 }); } catch (e2) { if (!e2 || e2.code !== 'EEXIST') throw fail('could not make the ' + label + ' folder (' + (e2 && e2.code || 'error') + ')'); }
        continue;
      }
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        // Linux answers a link with ENOTDIR when O_DIRECTORY is set; look at the name itself to say which it is.
        let isLink = code === 'ELOOP';
        try { isLink = fs.lstatSync(where).isSymbolicLink(); } catch { /* keep the guess */ }
        throw fail('the ' + label + ' folder is ' + (isLink ? 'a link' : 'not a folder'));
      }
      throw fail('could not open the ' + label + ' folder (' + (code || 'error') + ')');
    }
  }
  throw fail('the ' + label + ' folder keeps changing');
}

/**
 * Walk <hubHome>/lockbox/<agent>[/clients[/<client>]] one folder at a time, each pinned by its descriptor. Calls
 * fn(fd) with the last folder's descriptor, or not at all when a folder is missing and create is false.
 */
function withPinned(fs, hubHome, agentName, steps, create, fn) {
  if (typeof agentName !== 'string' || !NAME_RE.test(agentName)) throw fail('not a valid agent name');
  const fds = [];
  try {
    let cur = path.join(hubHome, 'lockbox');
    let label = 'lockbox';
    for (const step of [null, agentName, ...steps]) {
      const where = step === null ? cur : viaFd(fds[fds.length - 1], step);
      if (step !== null) label = step === agentName ? 'agent' : step;
      const fd = openStep(fs, where, label, create);
      if (fd === null) return false;
      fds.push(fd);
      if (create) { try { fs.fchmodSync(fd, 0o700); } catch (e) { throw fail('could not set the ' + label + ' folder mode (' + (e && e.code || 'error') + ')'); } }
    }
    fn(fds[fds.length - 1]);
    return true;
  } finally {
    for (const fd of fds) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function removeFile(fs, dirFd, name) {
  try { fs.unlinkSync(viaFd(dirFd, name)); } catch (e) {
    if (e && e.code === 'ENOENT') return;
    throw fail('could not remove the ' + name + ' sign-in (' + (e && e.code || 'error') + ')');
  }
}

function writeFileInto(fs, dirFd, name, text, randomBytes) {
  const c = consts(fs);
  const tmpName = '.tmp-' + randomBytes(12).toString('hex');
  const buf = Buffer.from(text, 'utf8');
  let fd = null;
  let made = false;
  try {
    fd = fs.openSync(viaFd(dirFd, tmpName), c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW | c.O_WRONLY | (c.O_CLOEXEC || 0), 0o600);
    made = true;
    let off = 0;
    while (off < buf.length) {
      const n = fs.writeSync(fd, buf, off, buf.length - off);
      if (!(n > 0)) throw new Error('short write');
      off += n;
    }
    fs.closeSync(fd); fd = null;
    fs.renameSync(viaFd(dirFd, tmpName), viaFd(dirFd, name));
    made = false;
  } catch (e) {
    throw fail('could not write the ' + name + ' sign-in (' + (e && e.code || e && e.message || 'error') + ')');
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (made) { try { fs.unlinkSync(viaFd(dirFd, tmpName)); } catch { /* ignore */ } }
  }
}

function tidy(e) {
  if (e instanceof ClientsError) return e;
  return fail('could not prepare the client folders (' + (e && e.code || 'error') + ')');
}

/**
 * Make the folder of each GRANTED client under <hubHome>/lockbox/<agent>/clients and put its sign-in there; return its variable
 * even when there is no usable pass now (missing, expired): then only the sign-in file is removed. Without the variable the client
 * would fall back to the person's own folder in watch mode. A client that is not granted: its sign-in file is removed, no folder
 * is made, no variable. A link or a non-folder on the way throws.
 */
function prepare({ hubHome, agentName, clients = [], env = process.env, home = os.homedir(), fs = fsReal, now, randomBytes = crypto.randomBytes } = {}) {
  const granted = CLIENTS.filter(c => Array.isArray(clients) && clients.includes(c));
  const out = {};
  try {
    for (const client of CLIENTS) {
      const isGranted = granted.includes(client);
      const text = isGranted ? signInFor(client, { env, home, fs, now }) : null;
      withPinned(fs, hubHome, agentName, ['clients', client], isGranted, (fd) => {
        if (text !== null) writeFileInto(fs, fd, FILES[client], text, randomBytes);
        else removeFile(fs, fd, FILES[client]);
      });
    }
  } catch (e) { throw tidy(e); }
  return { env: envFor(path.join(hubHome, 'lockbox', agentName), granted) };
}

/** Remove both sign-in files, the same pinned way. A missing folder is fine; nothing is created. */
function clear({ hubHome, agentName, fs = fsReal } = {}) {
  try {
    for (const client of CLIENTS) {
      withPinned(fs, hubHome, agentName, ['clients', client], false, (fd) => removeFile(fs, fd, FILES[client]));
    }
  } catch (e) { throw tidy(e); }
}

module.exports = { CLIENTS, FILES, ENV_NAMES, clientsOf, dirsOf, signInFor, envFor, prepare, clear };
