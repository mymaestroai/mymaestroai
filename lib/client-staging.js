'use strict';
/**
 * The Claude client kept current without touching a running hub.
 *
 * While no agent is working, lib/component-watch stages a newer @anthropic-ai/claude-agent-sdk (and its native client
 * sub-package) in <install>/.client-staging with the hub's own npm (--ignore-scripts, so no install script runs), then
 * writes ready.json. Nothing in node_modules changes until the next start: server.js calls applyStaged() before the SDK
 * is loaded, which moves the staged folders in (the old ones are put aside and come back if any move fails).
 * applied.json records the applied version, so an Update's `npm ci` (lib/git-sync) cannot silently put an older client
 * back: restageApplied() re-stages the applied copy for the next start.
 *
 * No real npm ever runs under test: without an injected runner, staging needs the explicit opt-in of
 * lib/claude-signin-guard (realAllowed()), which a test run can never give.
 */
const fs = require('fs');
const path = require('path');

const PKG = '@anthropic-ai/claude-agent-sdk';
const SCOPE = '@anthropic-ai';
const BASE = 'claude-agent-sdk';
const DIR_NAME = '.client-staging';
const OLD_NAME = '.client-old';
const VERSION_RE = /^[0-9][0-9A-Za-z.+-]{0,40}$/;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

const stagingDir = (installDir) => path.join(installDir, DIR_NAME);
const readyFile = (installDir) => path.join(stagingDir(installDir), 'ready.json');
const appliedFile = (installDir) => path.join(stagingDir(installDir), 'applied.json');
const oldDir = (installDir) => path.join(stagingDir(installDir), OLD_NAME);
const stagedScope = (installDir) => path.join(stagingDir(installDir), 'node_modules', SCOPE);
const liveScope = (installDir) => path.join(installDir, 'node_modules', SCOPE);

/** Numeric compare per dot-separated part; a prerelease tail is ignored. -> -1, 0 or 1 */
function compareVersions(a, b) {
  const parts = (s) => String(s == null ? '' : s).replace(/^[^0-9]*/, '').split(/[-+]/)[0].split('.').map(p => { const n = parseInt(p, 10); return Number.isFinite(n) ? n : 0; });
  const pa = parts(a); const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
const validVersion = (v) => (typeof v === 'string' && VERSION_RE.test(v) ? v : null);

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  // Written, flushed to disk, then renamed and the folder flushed: a power cut leaves the old file or the new one, never half.
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(obj, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* some systems cannot sync a folder */ }
}
const rmQuiet = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* none */ } };
const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };

/** The version of the Claude Agent SDK in <dir>/node_modules (or a scope folder), else null. */
function versionIn(scopeDir) {
  const j = readJson(path.join(scopeDir, BASE, 'package.json'));
  return j && validVersion(j.version) ? j.version : null;
}
const installedVersion = (installDir) => versionIn(liveScope(installDir));

/** The version package-lock.json pins for the SDK, else null. */
function lockVersion(lockPath) {
  const j = readJson(lockPath);
  const e = j && j.packages && j.packages[`node_modules/${PKG}`];
  return e && validVersion(e.version) ? e.version : null;
}

/** The staged version waiting for the next start: { package, version, at } or null. */
function readReady(installDir) {
  const j = readJson(readyFile(installDir));
  return j && validVersion(j.version) ? j : null;
}

/** Names of the SDK folders (the package and its native client sub-packages) directly inside a scope folder. */
function sdkFolders(scopeDir) {
  try { return fs.readdirSync(scopeDir).filter(n => n === BASE || n.startsWith(`${BASE}-`)).sort(); } catch { return []; }
}

/** The environment npm runs with: an allow-list (no keys, tokens or desktop session), this Node first on PATH. */
const NPM_ENV_KEEP = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_\w+|TERM|TZ|TMPDIR|TMP|TEMP|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS|XDG_(CACHE|CONFIG)_HOME|npm_config_\w+|NPM_CONFIG_\w+)$/;
function npmEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (NPM_ENV_KEEP.test(k) && !/auth|token|password|secret/i.test(k)) env[k] = v;
  env.PATH = path.dirname(process.execPath) + path.delimiter + (process.env.PATH || '');
  return env;
}
/** The npm next to the Node running the hub, else npm on PATH (the way lib/git-sync finds it). HUB_NPM overrides. */
function npmCommand() {
  if (process.env.HUB_NPM) return process.env.HUB_NPM;
  const local = path.join(path.dirname(process.execPath), 'npm');
  return fs.existsSync(local) ? local : 'npm';
}
/** The real runner: (npm, args, { cwd, timeout }) -> Promise (rejects with a short message). The program is always this
 *  install's npm (npmCommand()), whatever is passed first: the only program this file starts. */
function defaultRun(_npm, args, { cwd, timeout = INSTALL_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    require('child_process').execFile(npmCommand(), args, { cwd, env: npmEnv(), timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout || ''));
      const line = String(stderr || '').split('\n').map(l => l.replace(/^npm (?:error|ERR!)\s?/, '').trim()).filter(Boolean)[0];
      reject(new Error((err.killed ? 'npm took too long' : (line || err.message)).slice(0, 300)));
    });
  });
}

/** Drop the unused libc copy of the native client under a node_modules (or install) folder; never throws. */
function trimQuiet(dir, log = (m) => console.log(m)) {
  try { require('./trim-platform-deps').trimPlatformDeps(dir, { log: (m) => { try { log(m); } catch { /* none */ } } }); } catch { /* never fails the caller */ }
}

const realAllowed = () => { try { return !!require('./claude-signin-guard').realAllowed(); } catch { return false; } };

let staging = false;   // one staging at a time

/**
 * Stage `version` of the Claude client in <install>/.client-staging. Never runs a real npm unless the opt-in was given
 * (or a runner is injected). -> { ok, version } | { ok: false, error, skipped? }. Never throws.
 * run(cmd, args, { cwd, timeout }) -> Promise; the injected one stands in for npm in tests.
 */
async function stageClient({ installDir, version, run = null, npm = null, log = () => {} } = {}) {
  try {
    if (!installDir || !validVersion(version)) return { ok: false, error: 'no version to stage' };
    if (!run && !realAllowed()) return { ok: false, skipped: true, error: 'staging needs the explicit opt-in (not under test)' };
    if (staging) return { ok: false, skipped: true, error: 'a staging is already running' };
    const have = installedVersion(installDir);
    if (have && compareVersions(version, have) <= 0) return { ok: false, skipped: true, error: 'not newer than the installed client' };
    const ready = readReady(installDir);
    if (ready && compareVersions(version, ready.version) <= 0) return { ok: false, skipped: true, error: 'this or a newer client is already staged' };
    if (isFailedVersion(installDir, version)) return { ok: false, skipped: true, error: 'this version could not be installed before; it is not tried again' };
    staging = true;
    try {
      const dir = stagingDir(installDir);
      rmQuiet(path.join(dir, 'node_modules'));
      rmQuiet(path.join(dir, 'package.json'));
      fs.mkdirSync(dir, { recursive: true });
      const args = ['install', `${PKG}@${version}`, '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--prefix', dir];
      await (run || defaultRun)(npm || npmCommand(), args, { cwd: dir, timeout: INSTALL_TIMEOUT_MS });
      const got = versionIn(stagedScope(installDir));
      if (got !== version) throw new Error(`the staged client is ${got || 'missing'}, not ${version}`);
      // npm put both libc copies of the native client in; the unused one goes BEFORE ready.json, so the load check after the
      // swap proves the copy that is kept (never fails the staging)
      trimQuiet(path.join(dir, 'node_modules'), log);
      writeJsonAtomic(readyFile(installDir), { package: PKG, version, at: Date.now() });
      log(`Claude client ${version} staged for the next start`);
      return { ok: true, version };
    } finally { staging = false; }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

/** Move one folder with a copy fallback (another device). The copy lands under a ".partial" name first, so a half copy never
 *  sits where the real folder belongs. */
function moveDir(from, to) {
  try { fs.renameSync(from, to); } catch (e) {
    if (e && e.code !== 'EXDEV') throw e;
    const part = `${to}.partial`;
    rmQuiet(part);
    fs.cpSync(from, part, { recursive: true, force: false, errorOnExist: true });
    fs.renameSync(part, to);
    rmQuiet(from);
  }
}

const failedFile = (installDir) => path.join(stagingDir(installDir), 'failed.json');
const swapFile = (installDir) => path.join(stagingDir(installDir), 'swap.json');
const MAX_APPLY_ATTEMPTS = 2;   // automatic apply attempts per version (counted in ready.json, then kept in failed.json)

/** The version whose apply failed and is not tried again: { version, at, reason, attempts? } or null. */
function readFailed(installDir) {
  const j = readJson(failedFile(installDir));
  return j && validVersion(j.version) ? j : null;
}
/** True when `version` is the failed version or older: it is never staged or applied again (a newer one is fine). */
function isFailedVersion(installDir, version) {
  const f = readFailed(installDir);
  return !!(f && compareVersions(version, f.version) <= 0);
}
/** The plain-words notice for a version that could not be installed. */
const failedNotice = (version, keeps) => `Claude client ${version} could not be installed; your Maestro keeps ${keeps || 'the client it has'}.`;

function writeFailed(installDir, version, reason, attempts) {
  try { writeJsonAtomic(failedFile(installDir), { version, at: Date.now(), reason: String(reason || 'failed').slice(0, 300), attempts: attempts || 0 }); } catch { /* the ready.json removal below still stops a loop */ }
  rmQuiet(readyFile(installDir));
}

/** A restart for the staged `version` was asked and did not happen: count it as an apply attempt (in ready.json); at the cap
 *  the version is marked failed (failed.json) and ready.json goes, as applyStaged does. Never throws. */
function countFailedAttempt(installDir, version, reason) {
  try {
    const ready = readReady(installDir);
    if (!ready || ready.version !== version) return { counted: false };
    const attempts = (Number(ready.attempts) || 0) + 1;
    if (attempts >= MAX_APPLY_ATTEMPTS) { writeFailed(installDir, version, reason || 'the restart did not happen', attempts); return { counted: true, failed: true }; }
    writeJsonAtomic(readyFile(installDir), { ...ready, attempts });
    return { counted: true, attempts };
  } catch { return { counted: false }; }
}

/** The client the hub will load from node_modules/@anthropic-ai, checked without running it: the SDK package at `version` with
 *  its entry file, and this platform's native client of that version, present and executable (the same places
 *  lib/claude-signin findClient looks). -> { ok: true } | { ok: false, reason } */
function verifyClient(installDir, version, { platform = process.platform, arch = process.arch } = {}) {
  try {
    const scope = liveScope(installDir);
    const sdkDir = path.join(scope, BASE);
    const pkg = readJson(path.join(sdkDir, 'package.json'));
    if (!pkg || pkg.name !== PKG) return { ok: false, reason: 'the SDK package is missing' };
    if (pkg.version !== version) return { ok: false, reason: `the SDK package is ${pkg.version || 'unknown'}, not ${version}` };
    const entry = path.join(sdkDir, typeof pkg.main === 'string' && pkg.main ? pkg.main : 'sdk.mjs');
    try { if (!fs.statSync(entry).isFile()) throw new Error('not a file'); } catch { return { ok: false, reason: 'the SDK entry file is missing' }; }
    const names = platform === 'linux' ? [`${BASE}-linux-${arch}`, `${BASE}-linux-${arch}-musl`] : [`${BASE}-${platform}-${arch}`];
    const files = platform === 'win32' ? ['claude.exe', 'claude'] : ['claude'];
    for (const n of names) {
      for (const base of [scope, path.join(sdkDir, 'node_modules', SCOPE)]) {
        for (const f of files) {
          const p = path.join(base, n, f);
          try {
            if (!fs.statSync(p).isFile()) continue;
            fs.accessSync(p, fs.constants.X_OK);
          } catch { continue; }
          const nv = readJson(path.join(base, n, 'package.json'));
          if (nv && nv.version && nv.version !== version) continue;   // an older native client left from the previous version
          return { ok: true };
        }
      }
    }
    return { ok: false, reason: 'the native client for this computer is missing' };
  } catch (e) { return { ok: false, reason: String((e && e.message) || e).slice(0, 120) }; }
}

/** The entry file of the live SDK (package.json main, else sdk.mjs). */
function sdkEntry(installDir) {
  const sdkDir = path.join(liveScope(installDir), BASE);
  const pkg = readJson(path.join(sdkDir, 'package.json'));
  return path.join(sdkDir, pkg && typeof pkg.main === 'string' && pkg.main ? pkg.main : 'sdk.mjs');
}

/** The real load check: a separate node process imports the live SDK entry (by absolute file URL) and exits 0 only if the
 *  import works. A failed import or a timeout -> { ok: false, reason }. */
function defaultLoadCheck(installDir, entry) {
  try {
    const url = require('url').pathToFileURL(entry).href;
    const code = `import(${JSON.stringify(url)}).then(() => process.exit(0), (e) => { console.error(String((e && e.message) || e).slice(0, 200)); process.exit(1); });`;
    const r = require('child_process').spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      timeout: 20000, cwd: installDir, env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' }, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (r.error) return { ok: false, reason: r.error.code === 'ETIMEDOUT' ? 'the client took too long to load' : `the client could not be started (${String(r.error.message).slice(0, 80)})` };
    if (r.status !== 0) return { ok: false, reason: `the client did not load: ${String(r.stderr || '').trim().split('\n')[0].slice(0, 160) || `exit ${r.status}`}` };
    return { ok: true };
  } catch (e) { return { ok: false, reason: String((e && e.message) || e).slice(0, 120) }; }
}

/** Does `version` satisfy the semver `range`? A small local subset of the npm grammar: exact '1.2.3' / '=1.2.3' / 'v1.2.3',
 *  any ('', '*', 'x', 'X'), x-ranges ('1', '1.x', '1.2.x', '1.2.*'), '^', '~', comparators '>=' '>' '<=' '<' (a space after
 *  the operator is allowed), space-separated AND sets, '||' OR sets and hyphen ranges 'a - b' (partial ends as npm reads
 *  them). An installed prerelease or build-tagged version satisfies only a range naming exactly that version (fail closed);
 *  tags in a range are ignored and versions compare by their numeric core. Anything it cannot parse
 *  (a tag, a URL, 'npm:' aliases, garbage) or a version that is not x.y.z -> false (fail closed). Never throws. */
function satisfies(version, range) {
  try {
    if (typeof version !== 'string' || typeof range !== 'string') return false;
    const vm = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(version);
    if (!vm) return false;
    // A prerelease (or build-tagged) installed version satisfies only a range that names exactly that version: npm's own rules
    // for prereleases are wider, but a release candidate may lack what the client needs, so this fails closed (not applied).
    if (/[-+]/.test(version.trim().replace(/^v/, ''))) {
      const want = range.trim().replace(/^=\s*/, '').replace(/^v/, '');
      return want === version.trim().replace(/^v/, '');
    }
    // A range that names a prerelease (e.g. exactly 2.0.0-rc.1, or >=2.0.0-beta) is not supported: fails closed, so a stable
    // installed version never passes for a pinned release candidate. (A hyphen range 'a - b' has spaces and is not affected.)
    if (/\d-[0-9A-Za-z]/.test(range)) return false;
    const v = [Number(vm[1]), Number(vm[2]), Number(vm[3])];
    const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
    const W = (s) => s === undefined || s === 'x' || s === 'X' || s === '*';
    // a partial version -> [major, minor, patch] with null for a wildcard / missing part (wildcards only at the end)
    const parsePartial = (s) => {
      const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
      if (!m) return null;
      const p = [m[1], m[2], m[3]].map(x => (W(x) ? null : Number(x)));
      if ((p[0] === null && (p[1] !== null || p[2] !== null)) || (p[1] === null && p[2] !== null)) return null;
      return p;
    };
    const ANY = []; const NONE = [{ op: '<', v: [0, 0, 0] }];
    // the next version above a partial: 1 -> 2.0.0, 1.2 -> 1.3.0
    const bump = (p) => (p[1] === null ? [p[0] + 1, 0, 0] : [p[0], p[1] + 1, 0]);
    const fill = (p) => [p[0], p[1] === null ? 0 : p[1], p[2] === null ? 0 : p[2]];
    // one comparator -> a list of { op, v } constraints (all must hold), or null when unparseable
    const comparator = (c) => {
      const m = /^(>=|<=|>|<|=|\^|~>?|)(.*)$/.exec(c);
      const op = m[1]; const p = parsePartial(m[2]);
      if (!p) return null;
      const full = p[2] !== null;
      if (p[0] === null) return (op === '<' || op === '>') ? NONE : ANY;
      switch (op) {
        case '': case '=':
          return full ? [{ op: '=', v: p }] : [{ op: '>=', v: fill(p) }, { op: '<', v: bump(p) }];
        case '>=': return [{ op: '>=', v: fill(p) }];
        case '>': return full ? [{ op: '>', v: p }] : [{ op: '>=', v: bump(p) }];
        case '<': return [{ op: '<', v: fill(p) }];
        case '<=': return full ? [{ op: '<=', v: p }] : [{ op: '<', v: bump(p) }];
        case '~': case '~>':
          return [{ op: '>=', v: fill(p) }, { op: '<', v: p[1] === null ? [p[0] + 1, 0, 0] : [p[0], p[1] + 1, 0] }];
        case '^': {
          const lo = fill(p); let hi;
          if (p[0] > 0 || p[1] === null) hi = [p[0] + 1, 0, 0];
          else if (p[1] > 0 || p[2] === null) hi = [0, p[1] + 1, 0];
          else hi = [0, 0, p[2] + 1];
          return [{ op: '>=', v: lo }, { op: '<', v: hi }];
        }
        default: return null;
      }
    };
    const test1 = (k) => {
      const d = cmp(v, k.v);
      return k.op === '=' ? d === 0 : k.op === '>=' ? d >= 0 : k.op === '>' ? d > 0 : k.op === '<=' ? d <= 0 : d < 0;
    };
    const sets = range.split('||');
    let parsedAll = true; let ok = false;
    for (const raw of sets) {
      const s = raw.trim();
      let cons = [];
      const hy = /^(\S+)\s+-\s+(\S+)$/.exec(s);
      if (hy) {
        const a = parsePartial(hy[1]); const b = parsePartial(hy[2]);
        if (!a || !b) { parsedAll = false; continue; }
        if (a[0] !== null) cons.push({ op: '>=', v: fill(a) });
        if (b[0] !== null) cons.push(b[2] !== null ? { op: '<=', v: b } : { op: '<', v: bump(b) });
      } else if (s !== '') {
        const parts = s.replace(/(>=|<=|>|<|=|\^|~>?)\s+/g, '$1').split(/\s+/);
        for (const c of parts) {
          const k = comparator(c);
          if (!k) { cons = null; break; }
          cons.push(...k);
        }
        if (!cons) { parsedAll = false; continue; }
      }
      if (cons.every(test1)) ok = true;
    }
    // an OR list with any unparseable part fails closed as a whole (we cannot tell what was meant)
    return parsedAll && ok;
  } catch { return false; }
}

/** The SDK's own peer dependencies (the staged SDK's package.json): name -> { range, optional }. */
function sdkPeerSpec(installDir) {
  const pj = readJson(path.join(stagedScope(installDir), BASE, 'package.json')) || {};
  const meta = pj.peerDependenciesMeta || {};
  const out = new Map();
  for (const [n, range] of Object.entries(pj.peerDependencies || {})) {
    out.set(n, { range: typeof range === 'string' ? range : String(range), optional: !!(meta[n] && meta[n].optional) });
  }
  return out;
}

/** The packages the staged SDK needs, found the Node way inside the staged tree: the SDK's dependencies and
 *  optionalDependencies, then each one's (dependencies, optionalDependencies and peerDependencies), recursively. The SDK
 *  folders themselves are skipped.
 *  Only the SDK's OWN peer dependencies are the host's: they are never copied to the SDK's top level (the SDK must share the
 *  host's instances, e.g. the zod the hub passes in). Each required one (not optional in peerDependenciesMeta) must be at the
 *  LIVE top level at a version that satisfies the SDK's range. A closure package that depends on an SDK peer name and would
 *  find it at the staged top level (not nested in its own folder) resolves the host's copy once moved, so the host's version
 *  must satisfy that package's range too. Peers declared by other packages are ordinary: followed and copied with the closure.
 *  -> { ok: true, dirs: [folder...], peers: [name...], hostUsed: [{ name, version }] }
 *   | { ok: false, missing: name } | { ok: false, peerProblem: sentence } */
function stagedClosure(installDir) {
  const liveRoot = path.join(installDir, 'node_modules');
  const liveVersion = (n) => { const j = readJson(path.join(liveRoot, ...n.split('/'), 'package.json')); return j && typeof j.version === 'string' ? j.version : null; };
  const clip = (s) => String(s).slice(0, 80);
  const sdkPeers = sdkPeerSpec(installDir);
  for (const [n, { range, optional }] of sdkPeers) {
    if (optional) continue;
    const have = liveVersion(n);
    if (!have) return { ok: false, peerProblem: `the peer dependency ${clip(n)} (${clip(range)}) is missing from the installed packages` };
    if (!satisfies(have, range)) return { ok: false, peerProblem: `the peer dependency ${clip(n)} needs ${clip(range)}; the installed version is ${clip(have)}` };
  }
  const r = closureWalk(installDir, new Set(sdkPeers.keys()));
  if (r.missing) return { ok: false, missing: r.missing };
  const hostUsed = new Map();
  for (const u of r.hostUses) {
    const have = liveVersion(u.name);
    if (!have) {
      if (u.optional) continue;
      return { ok: false, peerProblem: `${clip(u.by)} needs ${clip(u.name)} ${clip(u.range)} (a peer dependency of the client, so the installed copy is used), but it is missing from the installed packages` };
    }
    if (!satisfies(have, u.range)) return { ok: false, peerProblem: `${clip(u.by)} needs ${clip(u.name)} ${clip(u.range)} (a peer dependency of the client, so the installed copy is used); the installed version is ${clip(have)}` };
    hostUsed.set(u.name, have);
  }
  return { ok: true, dirs: r.dirs, peers: [...sdkPeers.keys()], hostUsed: [...hostUsed].map(([name, version]) => ({ name, version })) };
}

/** One walk of the staged tree for stagedClosure. A name in `hostNames` (the SDK's own peers) that resolves to the staged
 *  top level (or nowhere) is not followed: it will be the host's copy; each such use is noted with the user's range.
 *  -> { dirs, hostUses: [{ name, by, range, optional }], missing: first required name not found | null } */
function closureWalk(installDir, hostNames) {
  const top = stagingDir(installDir);
  const sdkDir = path.join(stagedScope(installDir), BASE);
  const resolveDep = (name, fromDir) => {
    let d = fromDir;
    for (;;) {
      if (path.basename(d) !== 'node_modules') {
        const c = path.join(d, 'node_modules', name);
        if (exists(path.join(c, 'package.json'))) return c;
      }
      if (path.resolve(d) === path.resolve(top)) return null;
      const up = path.dirname(d);
      if (up === d) return null;
      d = up;
    }
  };
  const isSdk = (dir) => path.dirname(dir) === stagedScope(installDir) && (path.basename(dir) === BASE || path.basename(dir).startsWith(`${BASE}-`));
  const stagedRoot = path.join(top, 'node_modules');
  const atTop = (dir) => {
    const rel = path.relative(stagedRoot, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const parts = rel.split(path.sep);
    return parts.length === 1 || (parts.length === 2 && parts[0].startsWith('@'));
  };
  const seen = new Set(); const dirs = [];
  const hostUses = [];
  let missing = null;
  const root = readJson(path.join(sdkDir, 'package.json')) || {};
  const queue = [];
  const str = (r) => (typeof r === 'string' ? r : String(r));
  // the SDK's own peers are not followed (they are the host's); every other package's peers are ordinary dependencies
  const enqueue = (pj, from, withPeers) => {
    const by = typeof pj.name === 'string' ? pj.name : path.basename(from);
    for (const [n, r] of Object.entries(pj.dependencies || {})) queue.push({ n, from, optional: false, range: str(r), by });
    for (const [n, r] of Object.entries(pj.optionalDependencies || {})) queue.push({ n, from, optional: true, range: str(r), by });
    if (withPeers) {
      const meta = pj.peerDependenciesMeta || {};
      for (const [n, r] of Object.entries(pj.peerDependencies || {})) queue.push({ n, from, optional: !!(meta[n] && meta[n].optional), range: str(r), by });
    }
  };
  enqueue(root, sdkDir, false);
  while (queue.length) {
    const { n, from, optional, range, by } = queue.shift();
    const dir = resolveDep(n, from);
    // an SDK peer name not nested in the user's own tree: once moved it resolves the host's copy at the live top level
    if (hostNames.has(n) && (!dir || atTop(dir))) { hostUses.push({ name: n, by, range, optional }); continue; }
    if (!dir) { if (optional) continue; if (!missing) missing = n; continue; }
    if (isSdk(dir) || seen.has(dir)) continue;
    seen.add(dir); dirs.push(dir);
    enqueue(readJson(path.join(dir, 'package.json')) || {}, dir, true);
  }
  return { dirs, hostUses, missing };
}

/** Copy EVERY closure package that sits at the staged top level into the staged SDK's own node_modules (whatever the live
 *  version), so the staged resolution tree moves whole with the SDK folder; packages nested deeper travel inside their parent.
 *  The SDK's own peers (`peers`, names) are never copied: they are the host's. Never writes into the live node_modules.
 *  -> count copied */
function copyClosureIntoSdk(installDir, dirs, peers = []) {
  const stagedRoot = path.join(stagingDir(installDir), 'node_modules');
  const peerSet = new Set(peers);
  const nested = path.join(stagedScope(installDir), BASE, 'node_modules');
  let copied = 0;
  for (const dir of dirs) {
    const rel = path.relative(stagedRoot, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep);
    const isTop = parts.length === 1 || (parts.length === 2 && parts[0].startsWith('@'));
    if (!isTop) continue;
    if (peerSet.has(parts.join('/'))) continue;
    const dest = path.join(nested, ...parts);
    if (exists(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(dir, dest, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, preserveTimestamps: true });
    copied++;
  }
  return copied;
}

/**
 * Put every move of an interrupted or failed swap back, whatever step it stopped at (each move is looked at on its own, so
 * it works for any mix of done and not-done moves). -> { ok: true } | { ok: false, error }; never throws.
 */
function rollbackSwap(swap) {
  const isNew = (d) => { const j = readJson(path.join(d, 'package.json')); return !!(j && j.version === swap.version); };
  const errors = [];
  for (const m of [...swap.moves].reverse()) {
    try {
      rmQuiet(`${m.to}.partial`); if (m.aside) rmQuiet(`${m.aside}.partial`);
      // the new folder is in place: it goes back to the staging folder
      if (exists(m.to) && isNew(m.to)) {
        if (exists(m.from)) rmQuiet(m.from);
        moveDir(m.to, m.from);
      }
      // the old folder was set aside: it goes back to its place
      if (m.aside && exists(m.aside)) {
        if (exists(m.to)) rmQuiet(m.to);   // a half-removed original: the set-aside copy is the whole one
        moveDir(m.aside, m.to);
      }
    } catch (e) { errors.push(`${path.basename(m.to)}: ${String((e && e.message) || e).slice(0, 100)}`); }
  }
  return errors.length ? { ok: false, error: errors.join('; ') } : { ok: true };
}

/** A swap.json whose paths all stay inside the install's staging and scope folders, else null. */
function readSwap(installDir) {
  const j = readJson(swapFile(installDir));
  if (!j || !validVersion(j.version) || !Array.isArray(j.moves) || !j.moves.length) return null;
  const inside = (p, root) => typeof p === 'string' && path.resolve(p).startsWith(path.resolve(root) + path.sep);
  const ok = j.moves.every(m => m && inside(m.from, stagedScope(installDir)) && inside(m.to, liveScope(installDir)) && (m.aside === null || inside(m.aside, oldDir(installDir))));
  return ok ? j : null;
}

/** The clean-up of a committed (verified) swap, in an order any kill can resume: ready.json, the set-aside copies, the
 *  other leftovers, and swap.json last. */
function finishCleanup(installDir, version, step = () => {}) {
  const ready = readJson(readyFile(installDir));
  const sameReady = !ready || ready.version === version;
  if (sameReady) rmQuiet(readyFile(installDir));
  step('ready-removed');
  rmQuiet(oldDir(installDir));
  step('old-removed');
  const f = readFailed(installDir);
  if (f && compareVersions(version, f.version) >= 0) rmQuiet(failedFile(installDir));
  if (sameReady) rmQuiet(path.join(stagingDir(installDir), 'node_modules'));
  step('leftovers-removed');
  rmQuiet(swapFile(installDir));
}

/**
 * At the very start (before the SDK is loaded): when ready.json names a version newer than the installed one, move the
 * staged SDK folders into node_modules/@anthropic-ai (the old ones go aside to .client-staging/.client-old and come
 * back if anything fails), record applied.json, remove ready.json. Never throws; logs one line.
 * All or nothing: swap.json lists every move before the first one; any failure, or a client that does not check out
 * afterwards (verifyClient), puts the whole set back; a failed apply writes failed.json (never tried again, its notice
 * is lib/component-watch's) and removes ready.json. The set-aside copies and swap.json go only after a verified swap.
 * -> { applied: bool, version?, reason?, failed?, rollbackFailed? }
 */
function applyStaged({ installDir, log = (m) => console.log(m), verify = null, loadCheck = null, afterStep = null } = {}) {
  const step = (name) => { if (afterStep) afterStep(name); };   // a test hook: throwing stands in for the process exiting here
  const say = (m) => { try { log(`[client-staging] ${m}`); } catch { /* none */ } };
  try {
    if (!installDir) return { applied: false, reason: 'no install folder' };
    const live = liveScope(installDir);
    const old = oldDir(installDir);
    // A swap that was killed half way (swap.json is only deleted after a verified swap): the WHOLE set goes back first. The
    // staged copy stays, so the next attempt (counted in ready.json, at most MAX_APPLY_ATTEMPTS) starts clean.
    if (exists(swapFile(installDir))) {
      const swap = readSwap(installDir);
      if (swap && swap.committed === true) {
        // verified before the kill: only the clean-up is left, never a roll back
        try { if (!readJson(appliedFile(installDir)) || readJson(appliedFile(installDir)).version !== swap.version) writeJsonAtomic(appliedFile(installDir), { package: PKG, version: swap.version, at: Date.now() }); } catch { /* the apply stands */ }
        finishCleanup(installDir, swap.version, step);
        say('an interrupted Claude client clean-up was finished');
      } else if (swap) {
        const rb = rollbackSwap(swap);
        if (!rb.ok) {
          say(`an interrupted Claude client swap could not be rolled back (${rb.error}); the set-aside copies are kept`);
          return { applied: false, reason: 'rollback failed', rollbackFailed: rb.error };
        }
        rmQuiet(old); rmQuiet(swapFile(installDir));
        say('an interrupted Claude client swap was rolled back');
      } else rmQuiet(swapFile(installDir));   // not a swap this install made: ignored (the set-aside check below still runs)
    }
    // a start that was killed half way: whatever is set aside and missing from the live folder goes back first
    if (exists(old)) {
      for (const n of sdkFolders(old)) {
        if (!exists(path.join(live, n))) { try { fs.mkdirSync(live, { recursive: true }); moveDir(path.join(old, n), path.join(live, n)); } catch { /* left aside */ } }
      }
      rmQuiet(old);
    }
    const ready = readReady(installDir);
    if (!ready) { if (exists(readyFile(installDir))) rmQuiet(readyFile(installDir)); return { applied: false, reason: 'nothing staged' }; }
    const have = installedVersion(installDir);
    const staged = stagedScope(installDir);
    if (have && compareVersions(ready.version, have) <= 0) {
      rmQuiet(readyFile(installDir));
      say(`staged Claude client ${ready.version} is not newer than ${have}; dropped`);
      return { applied: false, reason: 'not newer' };
    }
    if (versionIn(staged) !== ready.version) {
      rmQuiet(readyFile(installDir));
      say(`staged Claude client ${ready.version} is incomplete; dropped`);
      return { applied: false, reason: 'incomplete' };
    }
    // A version that failed before is never tried again; at most MAX_APPLY_ATTEMPTS automatic attempts per version.
    if (isFailedVersion(installDir, ready.version)) {
      rmQuiet(readyFile(installDir));
      say(`Claude client ${ready.version} failed before; not tried again`);
      return { applied: false, reason: 'failed before' };
    }
    const attempts = Number(ready.attempts) || 0;
    if (attempts >= MAX_APPLY_ATTEMPTS) {
      writeFailed(installDir, ready.version, 'the apply was tried twice and did not finish', attempts);
      say(`Claude client ${ready.version} could not be installed after ${attempts} tries; the installed ${have || 'client'} stays`);
      return { applied: false, reason: 'too many attempts', failed: true };
    }
    // The attempt is counted BEFORE anything moves, so a kill in the middle still counts.
    try { writeJsonAtomic(readyFile(installDir), { ...ready, attempts: attempts + 1 }); }
    catch (e) {
      writeFailed(installDir, ready.version, `could not record the attempt (${String((e && e.message) || e).slice(0, 80)})`, attempts);
      return { applied: false, reason: 'move failed', failed: true };
    }
    const fail = (reason, why, rb) => {
      writeFailed(installDir, ready.version, rb && !rb.ok ? `${why}; the old client could not be put back (${rb.error})` : why, attempts + 1);
      const out = { applied: false, reason, failed: true };
      if (rb && !rb.ok) { out.rollbackFailed = rb.error; say(`could not put the old Claude client back: ${rb.error}; the set-aside copies are kept in the staging folder`); }
      say(`could not apply Claude client ${ready.version} (${why}); the installed ${have || 'client'} stays`);
      return out;
    };
    // The staged SDK's resolution tree travels with it whole: every package the SDK needs that the staged tree holds at its
    // top level is copied into the SDK's own node_modules (whatever the live version), so the one folder move brings them all
    // and none of them resolves a dependency from the live top level. The SDK's own peers are the host's: never copied; each
    // required one must be at the live top level at a version in the SDK's range, and a closure package that depends on one
    // gets the host's copy, which must be in that package's range too. A required dependency missing from the staged tree, or
    // a host peer missing or at a version outside a range, means the staged client is incomplete.
    try {
      const closure = stagedClosure(installDir);
      if (!closure.ok && closure.peerProblem) return fail('the staged client is incomplete', closure.peerProblem, null);
      if (!closure.ok) return fail('the staged client is incomplete', `the dependency ${String(closure.missing).slice(0, 80)} is missing from the staged client`, null);
      for (const u of closure.hostUsed || []) say(`${u.name} is a peer dependency of the client; the installed ${u.version} is used`);
      const copied = copyClosureIntoSdk(installDir, closure.dirs, closure.peers);
      if (copied) say(`copied ${copied} dependencies into the client's own folder`);
    } catch (e) {
      return fail('move failed', `could not prepare the client's dependencies: ${String((e && e.message) || e).slice(0, 100)}`, null);
    }
    const names = sdkFolders(staged);
    const moves = names.map(n => ({ from: path.join(staged, n), to: path.join(live, n), aside: exists(path.join(live, n)) ? path.join(old, n) : null }));
    // The whole swap is written down BEFORE the first move, so a kill at any step can be undone in full at the next start.
    try {
      fs.mkdirSync(live, { recursive: true });
      fs.mkdirSync(old, { recursive: true });
      writeJsonAtomic(swapFile(installDir), { version: ready.version, moves });
    } catch (e) {
      rmQuiet(swapFile(installDir)); rmQuiet(old);
      return fail('move failed', `could not record the swap: ${String((e && e.message) || e).slice(0, 100)}`, null);
    }
    const swap = { version: ready.version, moves };
    try {
      for (const m of moves) {
        if (m.aside) moveDir(m.to, m.aside);
        moveDir(m.from, m.to);
      }
    } catch (e) {
      const rb = rollbackSwap(swap);
      if (rb.ok) { rmQuiet(old); rmQuiet(swapFile(installDir)); }   // on a failed rollback the aside copies and swap.json stay
      return fail('move failed', String((e && e.message) || e).slice(0, 120), rb);
    }
    // The client must load: the SDK package, its entry and this computer's native client (never run here).
    let verdict;
    try { verdict = (verify || verifyClient)(installDir, ready.version); } catch (e) { verdict = { ok: false, reason: String((e && e.message) || e).slice(0, 100) }; }
    // ... and it must import: a separate node process loads the live SDK entry (fails closed: an error or timeout rolls back).
    if (verdict && verdict.ok === true) {
      try { verdict = (loadCheck || defaultLoadCheck)(installDir, sdkEntry(installDir), ready.version); } catch (e) { verdict = { ok: false, reason: String((e && e.message) || e).slice(0, 100) }; }
    }
    if (!verdict || verdict.ok !== true) {
      const rb = rollbackSwap(swap);
      if (rb.ok) { rmQuiet(old); rmQuiet(swapFile(installDir)); }
      return fail('verification failed', `the new client did not check out: ${(verdict && verdict.reason) || 'unknown'}`, rb);
    }
    // Verified: the swap is COMMITTED first (so a kill during the clean-up never rolls the verified client back), then the
    // clean-up runs; swap.json goes last.
    try { writeJsonAtomic(swapFile(installDir), { ...swap, committed: true }); }
    catch (e) {
      const rb = rollbackSwap(swap);
      if (rb.ok) { rmQuiet(old); rmQuiet(swapFile(installDir)); }
      return fail('move failed', `could not record the commit: ${String((e && e.message) || e).slice(0, 100)}`, rb);
    }
    step('committed');
    try { writeJsonAtomic(appliedFile(installDir), { package: PKG, version: ready.version, at: Date.now() }); } catch { /* the apply itself stands */ }
    step('applied');
    finishCleanup(installDir, ready.version, step);
    say(`Claude client ${have ? `${have} -> ` : ''}${ready.version} applied`);
    return { applied: true, version: ready.version };
  } catch (e) {
    say(`apply skipped (${String((e && e.message) || e).slice(0, 120)})`);
    return { applied: false, reason: 'error' };
  }
}

/**
 * After an Update swapped node_modules (lib/git-sync): when the applied client is newer than the lockfile's, keep it for
 * the next start by staging it again from the packages that are being replaced (oldModules) — ready.json then makes
 * applyStaged() put it back. -> { restaged: bool, version? }. Never throws.
 */
function restageApplied({ installDir, oldModules, lockPath = path.join(installDir || '', 'package-lock.json') } = {}) {
  try {
    const applied = readJson(appliedFile(installDir));
    if (!applied || !validVersion(applied.version)) return { restaged: false };
    const lock = lockVersion(lockPath);
    if (lock && compareVersions(applied.version, lock) <= 0) return { restaged: false };
    const from = path.join(oldModules, SCOPE);
    if (versionIn(from) !== applied.version) return { restaged: false };   // the copy to keep is not there
    const to = stagedScope(installDir);
    rmQuiet(path.join(stagingDir(installDir), 'node_modules'));
    fs.mkdirSync(to, { recursive: true });
    for (const n of sdkFolders(from)) moveDir(path.join(from, n), path.join(to, n));
    writeJsonAtomic(readyFile(installDir), { package: PKG, version: applied.version, at: Date.now() });
    return { restaged: true, version: applied.version };
  } catch { return { restaged: false }; }
}

/**
 * The installer's path: put the newest Claude client straight into node_modules (the hub is not running, so no staging).
 * -> { ok, version, from } | { ok: false, error }. Needs the opt-in or an injected runner, like stageClient.
 */
async function installLatestDirect({ installDir, run = null, npm = null } = {}) {
  try {
    if (!run && !realAllowed()) return { ok: false, error: 'needs the explicit opt-in (not under test)' };
    const from = installedVersion(installDir);
    await (run || defaultRun)(npm || npmCommand(), ['install', `${PKG}@latest`, '--no-save', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: installDir, timeout: INSTALL_TIMEOUT_MS });
    const version = installedVersion(installDir);
    if (!version) return { ok: false, error: 'the client is not in node_modules after the install' };
    trimQuiet(installDir);   // the unused libc copy npm just put in goes (never fails the install)
    return { ok: true, version, from };
  } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 300) }; }
}

module.exports = { PKG, DIR_NAME, MAX_APPLY_ATTEMPTS, compareVersions, satisfies, installedVersion, lockVersion, readReady, readFailed, isFailedVersion, failedNotice, countFailedAttempt, verifyClient, stageClient, applyStaged, restageApplied, installLatestDirect, defaultRun, stagingDir, readyFile, appliedFile, failedFile, swapFile };
