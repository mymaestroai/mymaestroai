#!/usr/bin/env node
'use strict';
/**
 * Throwaway test copy of My Maestro for builders.
 *   node scripts/test-copy.js start [--src DIR] [--minutes N | --seconds N] [--port P] [--owner NAME] [--stand-in URL] [--existing-install] [--keep-going] [--json]
 *   (a copy starts with new-install behaviour-change defaults; --existing-install leaves every new feature pending)
 *   node scripts/test-copy.js list [--all] [--owner NAME]
 *   node scripts/test-copy.js stop <id>
 *   node scripts/test-copy.js clean <id>
 *   node scripts/test-copy.js clean --expired
 * A copy lives in /tmp/mm-testcopy/<id>/ (app/, home/, out/, manifest.json, server.log), runs on its own port as a
 * transient systemd user unit (no systemd user session: start refuses) with a hard time limit, and holds none of the caller's keys. The pure helpers are exported for
 * test/test-copy.test.js; every side effect there is injected.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');

const BASE = '/tmp/mm-testcopy';
// The live install never gets copied: MM_LIVE_INSTALL names it; the default is the usual place under the user's home.
// Any folder with data/agents.json and .env is refused too (checkSrc), wherever it is.
const LIVE_INSTALL = process.env.MM_LIVE_INSTALL || path.join(os.homedir(), 'agent-hub', 'agent-hub-5.1.0');
const EXCLUDED_PORTS = [9999, 9971, 9972, 9981, 18080];
const PORT_FIRST = 9600, PORT_LAST = 9699;
const DEFAULT_SEC = 1200, MAX_SEC = 7200, MIN_SEC = 30;
const ID_RE = /^tc-[0-9a-f]{8}$/;

function fail(msg) { const e = new Error(msg); e.userFacing = true; return e; }

// ── pure helpers ──
function parseArgs(argv) {
  const out = { _: [], flags: {} };
  const valued = new Set(['src', 'minutes', 'seconds', 'port', 'owner', 'stand-in']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      let k = a.slice(2), v;
      const eq = k.indexOf('=');
      if (eq >= 0) { v = k.slice(eq + 1); k = k.slice(0, eq); }
      if (valued.has(k)) {
        if (v === undefined) { v = argv[++i]; if (v === undefined || v.startsWith('--')) throw fail(`--${k} needs a value`); }
        out.flags[k] = v;
      } else out.flags[k] = true;
    } else out._.push(a);
  }
  return { cmd: out._[0] || '', args: out._.slice(1), flags: out.flags };
}

async function pickPort({ wanted, taken = new Set(), isFree }) {
  const bad = (p) => EXCLUDED_PORTS.includes(p) || taken.has(p);
  if (wanted !== undefined && wanted !== null && wanted !== '') {
    const p = Number(wanted);
    if (!Number.isInteger(p) || p < 1024 || p > 65535) throw fail(`port ${wanted} is not usable`);
    if (EXCLUDED_PORTS.includes(p)) throw fail(`port ${p} is reserved and never used by a test copy`);
    if (taken.has(p)) throw fail(`port ${p} belongs to another test copy`);
    if (!(await isFree(p))) throw fail(`port ${p} is in use`);
    return p;
  }
  for (let p = PORT_FIRST; p <= PORT_LAST; p++) {
    if (bad(p)) continue;
    if (await isFree(p)) return p;
  }
  throw fail(`no free port in ${PORT_FIRST}-${PORT_LAST}`);
}

const insideOf = (real, root) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
function copyFilter(srcRoot, fsLike = fs) {
  const root = path.resolve(srcRoot);
  let realRoot = root; try { realRoot = fsLike.realpathSync(root); } catch {}
  const top = new Set(['data', 'workspaces', '.git', 'node_modules', '.client-staging']);
  return (p) => {
    const rel = path.relative(root, path.resolve(p));
    if (!rel) return true;
    const parts = rel.split(path.sep);
    if (top.has(parts[0]) && parts.length >= 1) return false;
    const base = parts[parts.length - 1];
    if (base === '.git' || base === 'node_modules' || base === '.client-staging') return false;
    if (base.startsWith('.env')) return false;
    if (base.endsWith('.log')) return false;
    let st = null; try { st = fsLike.lstatSync(p); } catch {}
    if (st && st.isSymbolicLink()) {
      let real; try { real = fsLike.realpathSync(p); } catch { throw fail(`symlink ${p} cannot be resolved; refusing to copy`); }
      if (!insideOf(real, realRoot)) throw fail(`symlink ${p} points outside the source (${real}); refusing to copy`);
    }
    return true;
  };
}

function limitSeconds({ minutes, seconds } = {}) {
  if (seconds !== undefined && seconds !== null && seconds !== '') {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s < MIN_SEC) throw fail(`--seconds must be at least ${MIN_SEC}`);
    if (s > MAX_SEC) throw fail('the limit is at most 120 minutes');
    return Math.floor(s);
  }
  if (minutes === undefined || minutes === null || minutes === '') return DEFAULT_SEC;
  const m = Number(minutes);
  if (!Number.isFinite(m) || m < 1) throw fail('--minutes must be at least 1');
  if (m > 120) throw fail('the limit is at most 120 minutes');
  return Math.floor(m * 60);
}

function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw fail(`bad id "${String(id).slice(0, 40)}": expected tc- and 8 hex characters`);
  return id;
}
function rootFor(id) { checkId(id); return path.join(BASE, id); }
function ownedPlainDir(p, fsLike, what) {
  let st;
  try { st = fsLike.lstatSync(p); } catch { throw fail(`no ${what} at ${p}`); }
  if (st.isSymbolicLink()) throw fail(`${p} is a symlink; refusing`);
  if (!st.isDirectory()) throw fail(`${p} is not a folder; refusing`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw fail(`${p} is not owned by you; refusing`);
  return st;
}
function safeRoot(id, realpathFn = fs.realpathSync, lstatFn = fs.lstatSync) {
  const root = rootFor(id);
  let real;
  try { real = realpathFn(root); } catch (e) { throw fail(`no test copy folder for ${id}`); }
  if (real !== root) throw fail(`${root} is not a plain folder (resolves to ${real}); refusing`);
  ownedPlainDir(root, { lstatSync: lstatFn }, 'test copy folder');
  return root;
}
/** Create /tmp/mm-testcopy (0700) if missing, then require a real folder, ours, with no group/other access. */
function ensureBase(fsLike = fs) {
  try { fsLike.mkdirSync(BASE, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const st = ownedPlainDir(BASE, fsLike, 'base folder');
  if ((st.mode & 0o077) !== 0) {
    // a folder we own and checked is only tightened, never loosened
    const chmodSync = (typeof fsLike.chmodSync === 'function') ? fsLike.chmodSync : (p, m) => fs.chmodSync(p, m);
    chmodSync(BASE, 0o700);
    const st2 = fsLike.lstatSync(BASE);
    if ((st2.mode & 0o077) !== 0) throw fail(`${BASE} is accessible to other users (mode ${(st2.mode & 0o777).toString(8)}); run: chmod 700 ${BASE}`);
  }
  return BASE;
}

const LOCK_DIR = path.join(BASE, '.ports.lock');
/** Exclusive lock (atomic mkdir) around picking a port and writing the manifest. io: { mkdir, rmdir, stat, sleep, now } */
async function withPortLock(fn, io = {}) {
  const mkdir = io.mkdir || ((p) => fs.mkdirSync(p));
  const rmdir = io.rmdir || ((p) => fs.rmdirSync(p));
  const stat = io.stat || ((p) => fs.statSync(p));
  const sleep = io.sleep || sleepMs;
  const now = io.now || Date.now;
  const deadline = now() + 15000;
  let staleTried = false;
  for (;;) {
    try { mkdir(LOCK_DIR); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (!staleTried) {
        try {
          if (now() - stat(LOCK_DIR).mtimeMs > 60000) { staleTried = true; rmdir(LOCK_DIR); continue; }
        } catch (e2) { if (e2.code === 'ENOENT') continue; }
      }
      if (now() >= deadline) throw fail('another test-copy start holds the port lock; try again in a moment');
      await sleep(200);
    }
  }
  try { return await fn(); } finally { try { rmdir(LOCK_DIR); } catch {} }
}

/** The listener on the port must be a process inside this copy's unit. io: { run, readFile } */
function checkListener({ id, port, run, readFile }) {
  checkId(id);
  const unit = `mm-testcopy-${id}.service`;
  const bad = () => fail(`another program holds port ${port}`);
  let out = '';
  try { out = String(run('ss', ['-ltnpH', `sport = :${port}`]).stdout || ''); } catch { throw bad(); }
  const pids = [...new Set([...out.matchAll(/pid=(\d+)/g)].map(m => m[1]))];
  if (!pids.length) throw bad();
  for (const pid of pids) {
    let cg; try { cg = String(readFile(`/proc/${pid}/cgroup`)); } catch { throw bad(); }
    if (!cg.includes(unit)) throw bad();
  }
}

function launchArgs({ id, app, root, port, limitSec, standIn, execPath }) {
  checkId(id);
  const args = ['--user', `--unit=mm-testcopy-${id}`, '--collect', '--quiet',
    '-p', `RuntimeMaxSec=${limitSec}s`,
    '-p', `StandardOutput=append:${root}/server.log`,
    '-p', `StandardError=append:${root}/server.log`,
    `--working-directory=${app}`,
    '/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', `HOME=${root}/home`, `PORT=${port}`,
    'MM_VOICE_NO_AUTO_INSTALL=1', 'LANG=C.UTF-8'];
  if (standIn) args.push(`LM_STUDIO_URL=${standIn}`);
  args.push('/usr/bin/timeout', '-k', '10', String(limitSec), execPath, 'server.js');
  return args;
}

/** node_modules that resolves into the live install is copied (the copy must never write into the live packages). */
function nodeModulesPlan(real, live = LIVE_INSTALL, fsLike = fs) {
  let l = live; try { l = fsLike.realpathSync(live); } catch {}
  return insideOf(real, live) || insideOf(real, l) ? 'copied' : 'linked';
}

function refuseSrc(p, fsLike = fs) {
  let real;
  try { real = fsLike.realpathSync(p); } catch { throw fail(`source folder ${p} does not exist`); }
  if (real === LIVE_INSTALL || path.resolve(p) === LIVE_INSTALL) throw fail(`${LIVE_INSTALL} is the live install; refusing to copy it`);
  const has = (rel) => { try { fsLike.statSync(path.join(real, rel)); return true; } catch { return false; } };
  return { real, liveLooking: has('data/agents.json') && has('.env') };
}
function checkSrc(p, { allowLive = false, fsLike = fs } = {}) {
  const r = refuseSrc(p, fsLike);
  if (r.liveLooking && !allowLive) throw fail(`${r.real} looks like a live install (data/agents.json and .env); pass --allow-live-looking only if you are sure`);
  return r.real;
}

// ── manifest, stop and clean (side effects injected through `io`) ──
function manifestPath(id) { return path.join(rootFor(id), 'manifest.json'); }
function readManifest(id, io = {}) {
  const read = io.readFile || ((f) => fs.readFileSync(f, 'utf8'));
  let m;
  try { m = JSON.parse(read(manifestPath(id))); } catch { throw fail(`no manifest for ${id}`); }
  if (!m || m.id !== id) throw fail(`manifest does not belong to ${id}`);
  return m;
}
function writeManifest(m, io = {}) {
  const write = io.writeFile || ((f, d) => fs.writeFileSync(f, d, { mode: 0o600 }));
  write(manifestPath(m.id), JSON.stringify(m, null, 2));
}

const defaultRun = (c, a) => { const r = cp.spawnSync(c, a, { encoding: 'utf8' }); return { status: r.status, stdout: r.stdout || '' }; };
const unitOf = (id) => `mm-testcopy-${checkId(id)}.service`;

/** 'running' when systemd says the unit is active/activating, else 'ended'. */
function liveState(id, run = defaultRun) {
  const unit = unitOf(id);
  try {
    const out = String(run('systemctl', ['--user', 'is-active', unit]).stdout || '').trim();
    return out === 'active' || out === 'activating' ? 'running' : 'ended';
  } catch { return 'ended'; }
}
const BUSY = new Set(['active', 'activating', 'deactivating']);

/**
 * Stops only the unit named from the validated id; manifest fields (unit, app, pid) are never used for any action.
 * io: { run(cmd,args)->{status,stdout}, sleep(ms), readFile, writeFile }
 */
async function stopCopy(id, io = {}) {
  checkId(id);
  const m = readManifest(id, io);
  const run = io.run || defaultRun;
  const sleep = io.sleep || sleepMs;
  const unit = unitOf(id);
  const r = run('systemctl', ['--user', 'stop', unit]);
  let state = '';
  for (let i = 0; i < 20; i++) {
    state = String(run('systemctl', ['--user', 'is-active', unit]).stdout || '').trim();
    if (!BUSY.has(state)) break;
    await sleep(500);
  }
  if (BUSY.has(state)) throw fail(`${unit} is still running (${state}) after systemctl stop${r && r.status ? ` (exit ${r.status})` : ''}; manifest left unchanged`);
  m.state = 'stopped'; m.stoppedAt = new Date().toISOString();
  writeManifest(m, io);
  return { id, what: `stopped unit ${unit}` };
}

async function cleanCopy(id, io = {}) {
  checkId(id);
  const realpath = io.realpath || fs.realpathSync;
  const lstat = io.lstat || fs.lstatSync;
  const run = io.run || defaultRun;
  const removed = [];
  const root = safeRoot(id, realpath, lstat);
  readManifest(id, io);
  if (liveState(id, run) === 'running') { await stopCopy(id, io); removed.push('stopped the running copy'); }
  const hasDocker = io.hasDocker !== undefined ? io.hasDocker : (() => { try { return cp.spawnSync('docker', ['--version'], { stdio: 'ignore' }).status === 0; } catch { return false; } })();
  if (hasDocker) {
    const list = () => (run('docker', ['ps', '-aq', '--filter', `label=mm-testcopy=${id}`]).stdout || '').split(/\s+/).filter(x => /^[0-9a-f]{6,64}$/.test(x));
    const ids = list();
    if (ids.length) {
      const r = run('docker', ['rm', '-f', ...ids]);
      const left = list();
      if (r.status !== 0 || left.length) throw fail(`${left.length} docker container(s) of ${id} could not be removed (${left.join(', ') || 'docker rm failed'}); the folder ${root} is kept`);
      removed.push(`${ids.length} docker container(s)`);
    }
  }
  if (safeRoot(id, realpath, lstat) !== path.join(BASE, id)) throw fail('refusing to remove a folder outside ' + BASE);
  (io.rm || ((p) => fs.rmSync(p, { recursive: true })))(root);
  removed.push(root);
  return { id, removed };
}

/** clean every copy whose live state is ended; failures are skipped and reported. io: cleanCopy's, plus manifests() and now() */
async function cleanExpired(io = {}) {
  const run = io.run || defaultRun;
  const now = (io.now || Date.now)();
  const results = [];
  for (const m of (io.manifests || allManifests)()) {
    if (liveState(m.id, run) !== 'ended') continue;
    // a copy that is still being set up (unit not launched yet) is not ended
    if (m.state === 'starting' && now - Date.parse(m.startedAt) < 10 * 60 * 1000) continue;
    try { const r = await cleanCopy(m.id, io); results.push({ id: m.id, ok: true, removed: r.removed }); }
    catch (e) { results.push({ id: m.id, ok: false, error: e.message }); }
  }
  return results;
}

/** ports held by copies that are running now (or still starting up) */
function takenPorts(manifests, run = defaultRun, now = Date.now()) {
  return new Set(manifests.filter(m => m.port && (liveState(m.id, run) === 'running' ||
    (m.state === 'starting' && now - Date.parse(m.startedAt) < 10 * 60 * 1000))).map(m => m.port));
}

// ── start ──
function findSrc(cwd = process.cwd()) {
  let d = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(d, 'server.js')) && fs.existsSync(path.join(d, 'package.json'))) return d;
    const up = path.dirname(d);
    if (up === d) throw fail('no folder with server.js and package.json above ' + cwd + '; pass --src');
    d = up;
  }
}
function portFree(p) {
  const tryHost = (host) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(p, host, () => s.close(() => resolve(true)));
  });
  return tryHost('127.0.0.1').then(a => a ? tryHost('0.0.0.0') : false);
}
function allManifests() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(BASE); } catch { return out; }
  for (const n of names) {
    if (!ID_RE.test(n)) continue;
    try { const m = JSON.parse(fs.readFileSync(path.join(BASE, n, 'manifest.json'), 'utf8')); if (m && m.id === n) out.push(m); } catch {}
  }
  return out;
}
function httpReq(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request(url, { method, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers }, timeout: 10000 }, (res) => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    r.on('error', reject); r.on('timeout', () => r.destroy(new Error('timeout')));
    if (data) r.write(data); r.end();
  });
}
const sleepMs = (ms) => new Promise(r => setTimeout(r, ms));

/** New-install defaults for a copy: the copy's OWN lib/behaviour-changes.js seedNew writes data/behaviour-reviews.json
 *  inside the copy's app folder, exactly as a real new install gets it (every change on, by 'new-install'). Never
 *  overwrites an existing state file; refuses any path that is not inside `app`. Returns { seeded, stateFile }. */
function seedNewInstallDefaults(app) {
  const root = path.resolve(app);
  const inside = (p) => p === root || p.startsWith(root + path.sep);
  const libFile = path.join(root, 'lib', 'behaviour-changes.js');
  const stateFile = path.join(root, 'data', 'behaviour-reviews.json');
  const manifestFile = path.join(root, 'templates', 'behaviour-changes.json');
  for (const p of [libFile, stateFile, manifestFile]) if (!inside(path.resolve(p))) throw fail(`refusing to seed outside the copy: ${p}`);
  const real = fs.realpathSync(libFile), realRoot = fs.realpathSync(root);
  if (!(real === realRoot || real.startsWith(realRoot + path.sep))) throw fail(`the copy's lib/behaviour-changes.js resolves outside the copy: ${real}`);
  const r = require(real).seedNew({ stateFile, manifestFile });
  return { seeded: !!r.seeded, stateFile };
}
/** The start step: new-install defaults unless --existing-install (then nothing is written: every change stays pending). */
function applyDefaults(app, existingInstall) {
  return existingInstall ? { seeded: false, stateFile: null } : seedNewInstallDefaults(app);
}

/** The settings object the copy writes to data/settings.json (one write). New install: the copy's own
 *  lib/selfcheck/new-install.js records selfCheck off, like a real first run; --existing-install records nothing. */
function copySettings(app, existingInstall) {
  const settings = { sandboxDefaults: { member: 'off', admin: 'off' }, clientUpdateRestart: 'off' };
  if (!existingInstall) {
    // The copy's own seeding module, loaded with the same guard as seedNewInstallDefaults. An older clone without
    // the file keeps the defaults (no setting, no error); a file that resolves outside the copy is refused.
    const root = path.resolve(app);
    const libFile = path.join(root, 'lib', 'selfcheck', 'new-install.js');
    if (insideOf(path.resolve(libFile), root)) {
      try {
        const real = fs.realpathSync(libFile), realRoot = fs.realpathSync(root);
        if (!(real === realRoot || real.startsWith(realRoot + path.sep))) throw fail(`the copy's lib/selfcheck/new-install.js resolves outside the copy: ${real}`);
        const { seedNewInstall } = require(real);
        seedNewInstall({ getSetting: (k) => settings[k], updateSettings: (patch) => Object.assign(settings, patch), log: () => {} });
      } catch (e) {
        if (e && e.userFacing) throw e;   // the guard refuses; anything else (older clone) leaves the defaults
      }
    }
  }
  return settings;
}

async function start(flags) {
  const limitSec = limitSeconds({ minutes: flags.minutes, seconds: flags.seconds });
  const srcIn = flags.src ? path.resolve(flags.src) : findSrc();
  const src = checkSrc(srcIn, { allowLive: !!flags['allow-live-looking'] });
  const owner = String(flags.owner || process.env.USER || 'builder').replace(/[^\w.@-]/g, '').slice(0, 40) || 'builder';
  const standIn = flags['stand-in'] && flags['stand-in'] !== true ? String(flags['stand-in']) : '';
  const existingInstall = !!flags['existing-install'];
  const id = 'tc-' + crypto.randomBytes(4).toString('hex');
  const root = rootFor(id), app = path.join(root, 'app');
  const token = crypto.randomBytes(16).toString('hex');
  const url0 = (port) => `http://127.0.0.1:${port}`;
  ensureBase();

  // Pick the port and write the manifest under one lock, so two starts never choose the same port.
  const m = await withPortLock(async () => {
    const taken = takenPorts(allManifests());
    const port = await pickPort({ wanted: flags.port, taken, isFree: portFree });
    fs.mkdirSync(root, { mode: 0o700 });
    fs.chmodSync(root, 0o700);
    for (const d of ['home', 'out']) fs.mkdirSync(path.join(root, d), { recursive: true });
    const now = Date.now();
    const mm = { id, owner, src, root, app, port, unit: `mm-testcopy-${id}`, mode: 'systemd', pid: null, nodeModules: 'none', defaults: existingInstall ? 'existing-install' : 'new-install', startedAt: new Date(now).toISOString(), limitSec, endsAt: new Date(now + limitSec * 1000).toISOString(), url: url0(port), state: 'starting' };
    writeManifest(mm);
    return mm;
  });
  const { port, url } = m;

  try {
    fs.cpSync(src, app, { recursive: true, filter: copyFilter(src), verbatimSymlinks: true });
    let nm = null;
    try { nm = fs.realpathSync(path.join(src, 'node_modules')); } catch {}
    if (nm) {
      if (nodeModulesPlan(nm) === 'copied') {
        console.error('note: node_modules links into the live install; copying it (about 380 MB, a few seconds) so the copy never writes into the live packages.');
        fs.mkdirSync(path.join(app, 'node_modules'), { recursive: true });
        const r = cp.spawnSync('cp', ['-a', '--reflink=auto', nm + '/.', path.join(app, 'node_modules') + '/'], { encoding: 'utf8' });
        if (r.error || r.status !== 0) throw fail(`copying node_modules failed (${r.error ? r.error.message : 'exit ' + r.status}): ${String(r.stderr || '').slice(0, 200)}`);
        m.nodeModules = 'copied';
      } else {
        fs.symlinkSync(nm, path.join(app, 'node_modules'));
        m.nodeModules = 'linked';
      }
    }
    fs.mkdirSync(path.join(app, 'data'), { recursive: true });
    let agents = [];
    try { agents = JSON.parse(fs.readFileSync(path.join(src, 'data', 'agents.example.json'), 'utf8')); } catch {}
    if (standIn) agents = agents.map(a => ({ ...a, model: 'lmstudio/stand-in' }));
    fs.writeFileSync(path.join(app, 'data', 'agents.json'), JSON.stringify(agents, null, 2));
    // Behaviour changes: a copy starts with the new-install defaults (every change on) unless --existing-install,
    // which leaves no state file so the server migrates it as an existing install (every change pending).
    applyDefaults(app, existingInstall);
    // Real keys: lib/sandbox.js reads settings.sandboxDefaults {member, admin}; local models are off by default and
    // their switch is `enabled` in data/local-models.json (lib/local-models.js), not a settings.json key.
    // A copy has no supervisor, so the Claude client update restart (lib/component-watch.js, exit 75) would leave it
    // down; clientUpdateRestart 'off' only stages the update.
    fs.writeFileSync(path.join(app, 'data', 'settings.json'), JSON.stringify(copySettings(app, existingInstall), null, 2));
    fs.writeFileSync(path.join(app, 'data', 'local-models.json'), JSON.stringify({ enabled: false }, null, 2));
    // The setup code goes in a 0600 file the server reads (lib/welcome.js), never on a command line or in the environment.
    fs.writeFileSync(path.join(app, 'data', 'setup-token'), token + '\n', { mode: 0o600 });
    fs.chmodSync(path.join(app, 'data', 'setup-token'), 0o600);
  } catch (e) {
    m.state = 'failed'; try { writeManifest(m); } catch {}
    throw e.userFacing ? e : fail(`copying failed: ${e.message}`);
  }
  writeManifest(m);

  const sd = cp.spawnSync('systemd-run', launchArgs({ id, app, root, port, limitSec, standIn, execPath: process.execPath }), { encoding: 'utf8' });
  if (sd.error || sd.status !== 0) {
    m.state = 'failed'; try { writeManifest(m); } catch {}
    throw fail(`test copies need a systemd user session (systemd-run --user failed: ${String(sd.error ? sd.error.message : sd.stderr).trim().slice(0, 200)}). The folder is left for reading: ${root}`);
  }
  m.state = 'running';
  writeManifest(m);

  try {
    let up = false;
    for (let i = 0; i < 120 && !up; i++) {
      try { const r = await httpReq('GET', url + '/'); up = r.status > 0; } catch { await sleepMs(500); }
    }
    if (!up) throw new Error('the copy did not answer within 60 s');
    checkListener({ id, port, run: defaultRun, readFile: (f) => fs.readFileSync(f, 'utf8') });
    const setupToken = fs.readFileSync(path.join(app, 'data', 'setup-token'), 'utf8').trim();
    const password = crypto.randomBytes(15).toString('base64url').slice(0, 20);
    const r1 = await httpReq('POST', url + '/api/auth/setup', { headers: { Origin: url }, body: { login: 'owner@example.com', name: 'Owner', password, setupToken } });
    if (r1.status !== 200) throw new Error(`setup answered ${r1.status}`);
    const sc = [].concat(r1.headers['set-cookie'] || []);
    if (!sc.length) throw new Error('setup gave no session cookie');
    const [name, ...vparts] = sc[0].split(';')[0].split('=');
    const value = vparts.join('=');
    const r2 = await httpReq('POST', url + '/api/welcome/finish', { headers: { Origin: url, Cookie: `${name}=${value}` }, body: { how: 'skip' } });
    if (r2.status !== 200) throw new Error(`welcome finish answered ${r2.status}`);
    const out = path.join(root, 'out');
    fs.writeFileSync(path.join(out, 'cookie.txt'), `${name}=${value}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(out, 'cookie-header.txt'), `Cookie: ${name}=${value}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(out, 'storage-state.json'), JSON.stringify({ cookies: [{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, secure: false, sameSite: 'Lax', expires: -1 }], origins: [] }, null, 2), { mode: 0o600 });
    fs.writeFileSync(path.join(out, 'password.txt'), password + '\n', { mode: 0o600 });
  } catch (e) {
    let extra = '';
    try { await stopCopy(id); } catch (e2) { extra = ` (could not stop the unit: ${e2.message})`; }
    throw fail(`start failed: ${e.message}${extra}. The folder is kept for reading: ${root}/server.log`);
  }
  return m;
}

function printStart(m, asJson) {
  if (asJson) { console.log(JSON.stringify(m, null, 2)); return; }
  console.log(`test copy ${m.id} is running (node_modules ${m.nodeModules}, defaults ${m.defaults})`);
  console.log(`  url:     ${m.url}`);
  console.log(`  ends at: ${new Date(m.endsAt).toLocaleString()}`);
  console.log(`  files:   ${m.root}/out/cookie-header.txt, ${m.root}/out/storage-state.json`);
  console.log(`  try:     curl -s -H @${m.root}/out/cookie-header.txt ${m.url}/api/me`);
  console.log(`  log:     ${m.root}/server.log`);
  console.log(`  stop:    node ${__filename} stop ${m.id}`);
  console.log(`  clean:   node ${__filename} clean ${m.id}`);
}

function list(flags) {
  let top = null; try { top = findSrc(); } catch {}
  const rows = allManifests().filter(m => flags.all || (flags.owner && m.owner === flags.owner) || (top && m.src && (m.src === top || m.src.startsWith(top + path.sep))));
  if (!rows.length) { console.log('no test copies' + (flags.all ? '' : ' for this folder (use --all)')); return; }
  for (const m of rows) {
    const st = m.state === 'stopped' || Date.parse(m.endsAt) < Date.now() ? 'ended' : liveState(m.id);
    console.log(`${m.id}  owner=${m.owner}  port=${m.port}  ${st}  ends ${new Date(m.endsAt).toLocaleString()}`);
  }
}

const USAGE = [
  'usage: test-copy.js start|list|stop <id>|clean <id>|clean --expired  (see the header of this file)',
  '  start [--src DIR] [--minutes N | --seconds N] [--port P] [--owner NAME] [--stand-in URL] [--existing-install] [--json]',
  '    A copy starts with the new-install defaults (every behaviour change on, as a real new install gets it).',
  '    --existing-install  keep the old behaviour: no defaults are seeded, so every new feature stays pending',
  '                        (use it to prove the new-features card). The JSON output shows defaults: new-install | existing-install.',
].join('\n');
async function main() {
  try {
    const { cmd, args, flags } = parseArgs(process.argv.slice(2));
    if (flags.help || cmd === 'help') console.log(USAGE);
    else if (cmd === 'start') printStart(await start(flags), !!flags.json);
    else if (cmd === 'list') list(flags);
    else if (cmd === 'stop') { const r = await stopCopy(args[0]); console.log(`${r.id}: ${r.what}`); }
    else if (cmd === 'clean' && flags.expired) {
      ensureBase();
      const res = await cleanExpired();
      if (!res.length) console.log('no ended test copies');
      for (const r of res) console.log(r.ok ? `${r.id}: removed ${r.removed.join(', ')}` : `${r.id}: skipped (${r.error})`);
      if (res.some(r => !r.ok)) process.exitCode = 1;
    }
    else if (cmd === 'clean') { const r = await cleanCopy(args[0]); console.log(`${r.id}: removed ${r.removed.join(', ')}`); }
    else { console.log(USAGE); process.exitCode = cmd ? 2 : 0; }
  } catch (e) {
    console.error(e.userFacing ? `error: ${e.message}` : (e.stack || e.message));
    process.exitCode = 1;
  }
}

module.exports = { seedNewInstallDefaults, applyDefaults, copySettings, USAGE, parseArgs, pickPort, copyFilter, limitSeconds, checkId, rootFor, safeRoot, ensureBase, withPortLock, checkListener, launchArgs, nodeModulesPlan, refuseSrc, checkSrc, liveState, takenPorts, stopCopy, cleanCopy, cleanExpired, readManifest, EXCLUDED_PORTS, BASE, LIVE_INSTALL, LOCK_DIR };
if (require.main === module) main();
