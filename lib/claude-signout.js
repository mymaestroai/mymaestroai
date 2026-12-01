'use strict';
// claude-signout.js — sign the Claude client on this computer out, so it can be signed in with a different account.
//
// What it does, in order:
//   1. The client's sign-in file (<CLAUDE_CONFIG_DIR or ~/.claude>/.credentials.json) is COPIED aside first, into
//      signed-out/credentials-<time>.json beside it (folder 0700, file 0600; the newest KEEP by the time in the name are
//      kept). Nothing else is touched. A copy that cannot be made completely stops the sign-out before anything changes.
//   2. A sign-in token held in the install's settings file (CLAUDE_CODE_OAUTH_TOKEN in the hub's private store) is SET
//      ASIDE, never deleted or copied: a small marker file beside the client's own sign-in (<config folder>/
//      mymaestro-token-aside.json) tells lib/billing.js not to give it to the client any more. useTokenAgain() removes it.
//   3. The client's own `auth logout` runs (it removes the sign-in file, or the Keychain item on a Mac), with the same HOME
//      and CLAUDE_CONFIG_DIR as agent turns and without any token or API key in its environment.
// Claude agents stop answering until someone signs in again. Nothing here logs a token, a file's contents or the client's output.

const fs = require('fs');
const path = require('path');

const KEEP = 3;
const COPY_RE = /^credentials-(\d{8}T\d{6})Z(?:-(\d+))?\.json$/;
const MARKER_NAME = 'mymaestro-token-aside.json';
let markerOverride = null;
function markerFile(env) { return markerOverride || path.join(configDir(env || process.env), MARKER_NAME); }
function setMarkerForTests(file) { markerOverride = file ? String(file) : null; tokenAsideCache = null; }

let tokenAsideCache = null;   // { mtimeMs, value }
/** True while a sign-out has set the settings-file token aside. Read on every client start; cheap (one stat). */
function tokenAside(env) {
  const file = markerFile(env);
  let st;
  try { st = fs.statSync(file); } catch { return false; }
  if (tokenAsideCache && tokenAsideCache.file === file && tokenAsideCache.mtimeMs === st.mtimeMs) return tokenAsideCache.value;
  let value = false;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')).aside === true; } catch { value = true; }   // unreadable: stay signed out
  tokenAsideCache = { file, mtimeMs: st.mtimeMs, value };
  return value;
}

function configDir(env) { return env.CLAUDE_CONFIG_DIR || path.join(env.HOME || '', '.claude'); }
function stamp(ms) { return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); }

const COPY_DIR = 'signed-out';   // beside the sign-in file, mode 0700: only our copies live there
/** The time written into a copy's name (ms), or NaN for a name that is not ours. */
function copyTime(name) {
  const m = COPY_RE.exec(name);
  if (!m) return NaN;
  const t = m[1];
  return Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(9, 11), +t.slice(11, 13), +t.slice(13, 15)) + (m[2] ? +m[2] : 0);
}

/** Copy the sign-in file aside. -> true when a copy was made, false when there is no sign-in to keep (no file, or an empty
 *  one). Throws for anything else (a link, not a regular file, a read or write that failed or came out short): the sign-out
 *  then stops before anything changes. */
function copyAside(dir, nowMs, fsx = fs) {
  const src = path.join(dir, '.credentials.json');
  let fd;
  try { fd = fsx.openSync(src, fsx.constants.O_RDONLY | (fsx.constants.O_NOFOLLOW || 0)); } catch (e) {
    if (e && e.code === 'ENOENT') return false;   // no sign-in file: nothing to keep
    throw e;
  }
  let data;
  try {
    if (!fsx.fstatSync(fd).isFile()) throw new Error('the sign-in file is not a regular file');
    data = fsx.readFileSync(fd);
  } finally { fsx.closeSync(fd); }
  // an empty sign-in (the client leaves one after a cancelled sign-in) is not worth a copy: it would push a real one out
  try { const o = JSON.parse(String(data)).claudeAiOauth; if (o && !o.accessToken && !o.refreshToken) return false; } catch { /* not JSON we know: copy it as it is */ }
  const cdir = path.join(dir, COPY_DIR);
  fsx.mkdirSync(cdir, { recursive: true, mode: 0o700 });
  try { fsx.chmodSync(cdir, 0o700); } catch { /* best effort */ }
  const base = 'credentials-' + stamp(nowMs);
  let name = base + '.json';
  for (let i = 1; fsx.existsSync(path.join(cdir, name)); i++) name = base + '-' + i + '.json';
  const out = fsx.openSync(path.join(cdir, name), 'wx', 0o600);
  try {
    let off = 0;
    while (off < data.length) { const n = fsx.writeSync(out, data, off, data.length - off); if (!(n > 0)) throw new Error('short write'); off += n; }
    fsx.fsyncSync(out);
    if (fsx.fstatSync(out).size !== data.length) throw new Error('the copy is not complete');
  } finally { fsx.closeSync(out); }
  // the newest KEEP copies stay, by the time in their names; nothing that is not ours is touched
  try {
    const mine = fsx.readdirSync(cdir).filter((n) => Number.isFinite(copyTime(n))).sort((a, b) => copyTime(a) - copyTime(b));
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP))) fsx.unlinkSync(path.join(cdir, old));
  } catch { /* the copy is made; pruning waits for the next time */ }
  return true;
}

function writeMarker(nowMs, env, fsx = fs) {
  const file = markerFile(env);
  fsx.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + require('crypto').randomBytes(8).toString('hex');
  const fd = fsx.openSync(tmp, 'wx', 0o600);   // a fresh file of our own: never follows a link, never truncates one
  try { fsx.writeSync(fd, JSON.stringify({ aside: true, at: new Date(nowMs).toISOString() }) + '\n'); fsx.fsyncSync(fd); } finally { fsx.closeSync(fd); }
  fsx.renameSync(tmp, file);
  tokenAsideCache = null;
}

/**
 * signOut({ env, bin, run, hasEnvToken, now }) -> { ok, copied, tokenSetAside, error? }
 *   env: the client's environment as for agent turns (lib/billing claudeClientEnv); bin: the client program;
 *   run(bin, args, env) -> Promise<{ code }> runs it (injected; the routes pass the guarded spawn);
 *   hasEnvToken: whether the install's settings file holds a sign-in token.
 */
async function signOut({ env, bin, run, hasEnvToken = false, now = Date.now } = {}) {
  if (!env || !bin || typeof run !== 'function') return { ok: false, error: 'The Claude client was not found on this computer.' };
  const t = now();
  const dir = configDir(env);
  let copied = false;
  try { copied = copyAside(dir, t); } catch { return { ok: false, error: 'The sign-in file could not be copied aside, so nothing was changed.' }; }
  let tokenSetAside = false;
  if (hasEnvToken) {
    try { writeMarker(t, env); tokenSetAside = true; } catch { return { ok: false, copied, error: 'The sign-in in the settings file could not be set aside, so the client stays signed in.' }; }
  }
  const clean = { ...env };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete clean[k];
  let r;
  try { r = await run(bin, ['auth', 'logout'], clean); } catch { r = { code: 1 }; }
  try { require('./claude-auth').clearTokenCache(); } catch { /* the cache expires by itself */ }
  if (!r || r.code !== 0) return { ok: false, copied, tokenSetAside, error: 'The Claude client did not sign out. Try again, or sign in with a different account directly.' };
  return { ok: true, copied, tokenSetAside };
}

/** Give the settings-file sign-in back to the client (undo step 2). -> true when a marker was removed. */
function useTokenAgain(env) {
  try { fs.unlinkSync(markerFile(env)); tokenAsideCache = null; return true; } catch { tokenAsideCache = null; return false; }
}

module.exports = { signOut, tokenAside, useTokenAgain, copyAside, configDir, setMarkerForTests, KEEP, COPY_RE, COPY_DIR, copyTime };
