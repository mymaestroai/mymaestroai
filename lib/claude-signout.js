'use strict';
// claude-signout.js — sign the Claude client on this computer out, so it can be signed in with a different account.
//
// What it does, in order:
//   1. The client's sign-in file (<CLAUDE_CONFIG_DIR or ~/.claude>/.credentials.json) is COPIED aside first, as
//      credentials-signed-out-<time>.json (mode 0600, in the same folder; the newest KEEP are kept, only files of that
//      name pattern are ever pruned). Nothing else in the folder is touched.
//   2. A sign-in token held in the install's settings file (CLAUDE_CODE_OAUTH_TOKEN in the hub's private store) is SET
//      ASIDE, never deleted or copied: a small marker file beside the client's own sign-in (<config folder>/
//      mymaestro-token-aside.json) tells lib/billing.js not to give it to the client any more. useTokenAgain() removes it.
//   3. The client's own `auth logout` runs (it removes the sign-in file, or the Keychain item on a Mac), with the same HOME
//      and CLAUDE_CONFIG_DIR as agent turns and without any token or API key in its environment.
// Claude agents stop answering until someone signs in again. Nothing here logs a token, a file's contents or the client's output.

const fs = require('fs');
const path = require('path');

const KEEP = 3;
const COPY_RE = /^credentials-signed-out-\d{8}T\d{6}Z(?:-\d+)?\.json$/;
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

/** Copy the sign-in file aside (never follow a link, never overwrite). -> true when a copy was made. */
function copyAside(dir, nowMs, fsx = fs) {
  const src = path.join(dir, '.credentials.json');
  let st;
  try { st = fsx.lstatSync(src); } catch { return false; }
  if (!st.isFile()) return false;   // a link or anything else: not ours to copy
  const data = fsx.readFileSync(src);
  // an empty sign-in (the client leaves one after a cancelled sign-in) is not worth a copy: it would push a real one out
  try { const o = JSON.parse(String(data)).claudeAiOauth; if (o && !o.accessToken && !o.refreshToken) return false; } catch { /* not JSON we know: copy it as it is */ }
  const base = 'credentials-signed-out-' + stamp(nowMs);
  let name = base + '.json';
  for (let i = 1; fsx.existsSync(path.join(dir, name)); i++) name = base + '-' + i + '.json';
  const fd = fsx.openSync(path.join(dir, name), 'wx', 0o600);
  try { fsx.writeSync(fd, data); fsx.fsyncSync(fd); } finally { fsx.closeSync(fd); }
  // the newest KEEP copies stay; older ones of our own pattern go
  try {
    const mine = fsx.readdirSync(dir).filter((n) => COPY_RE.test(n)).sort();
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP))) fsx.unlinkSync(path.join(dir, old));
  } catch { /* the copy is made; pruning waits for the next time */ }
  return true;
}

function writeMarker(nowMs, env, fsx = fs) {
  const file = markerFile(env);
  fsx.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fsx.writeFileSync(tmp, JSON.stringify({ aside: true, at: new Date(nowMs).toISOString() }) + '\n', { mode: 0o600 });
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

module.exports = { signOut, tokenAside, useTokenAgain, copyAside, configDir, setMarkerForTests, KEEP, COPY_RE };
