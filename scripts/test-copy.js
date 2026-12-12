#!/usr/bin/env node
'use strict';
/**
 * Throwaway test copy of My Maestro for builders.
 *   node scripts/test-copy.js start [--src DIR] [--minutes N | --seconds N] [--port P] [--owner NAME] [--stand-in URL] [--keep-going] [--json]
 *   node scripts/test-copy.js list [--all] [--owner NAME]
 *   node scripts/test-copy.js stop <id>
 *   node scripts/test-copy.js clean <id>
 * A copy lives in /tmp/mm-testcopy/<id>/ (app/, home/, out/, manifest.json, server.log), runs on its own port as a
 * transient user unit with a hard time limit, and holds none of the caller's keys. The pure helpers are exported for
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

function copyFilter(srcRoot) {
  const root = path.resolve(srcRoot);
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
function safeRoot(id, realpathFn = fs.realpathSync) {
  const root = rootFor(id);
  let real;
  try { real = realpathFn(root); } catch (e) { throw fail(`no test copy folder for ${id}`); }
  if (real !== root) throw fail(`${root} is not a plain folder (resolves to ${real}); refusing`);
  return root;
}

function launchArgs({ id, app, root, port, token, limitSec, standIn, execPath }) {
  checkId(id);
  const args = ['--user', `--unit=mm-testcopy-${id}`, '--collect', '--quiet',
    '-p', `RuntimeMaxSec=${limitSec}s`,
    '-p', `StandardOutput=append:${root}/server.log`,
    '-p', `StandardError=append:${root}/server.log`,
    `--working-directory=${app}`,
    '--setenv=PATH=/usr/local/bin:/usr/bin:/bin',
    `--setenv=HOME=${root}/home`,
    `--setenv=PORT=${port}`,
    `--setenv=HUB_SETUP_TOKEN=${token}`,
    '--setenv=MM_VOICE_NO_AUTO_INSTALL=1'];
  if (standIn) args.push(`--setenv=LM_STUDIO_URL=${standIn}`);
  args.push('/usr/bin/timeout', '-k', '10', String(limitSec), execPath, 'server.js');
  return args;
}
function detachedEnv({ root, port, token, standIn }) {
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: path.join(root, 'home'), PORT: String(port), HUB_SETUP_TOKEN: token, MM_VOICE_NO_AUTO_INSTALL: '1' };
  if (standIn) env.LM_STUDIO_URL = standIn;
  return env;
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

function ownsPid(pid, app, readlinkFn = (f) => fs.realpathSync(f)) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    const cwd = readlinkFn(`/proc/${pid}/cwd`);
    let a = app; try { a = fs.realpathSync(app); } catch {}
    return cwd === app || cwd === a;
  } catch { return false; }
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

/** io: { run(cmd,args)->{status,stdout}, kill(pid,sig), readlink, sleep(ms), isAlive(pid), readFile, writeFile, realpath } */
async function stopCopy(id, io = {}) {
  checkId(id);
  const m = readManifest(id, io);
  const run = io.run || ((c, a) => { const r = cp.spawnSync(c, a, { encoding: 'utf8' }); return { status: r.status, stdout: r.stdout || '' }; });
  const sleep = io.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
  const kill = io.kill || ((pid, sig) => process.kill(pid, sig));
  const isAlive = io.isAlive || ((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  let what;
  if (m.mode === 'systemd') {
    if (m.unit !== `mm-testcopy-${id}`) throw fail(`manifest unit "${m.unit}" is not mm-testcopy-${id}; refusing`);
    run('systemctl', ['--user', 'stop', `mm-testcopy-${id}.service`]);
    what = `stopped unit mm-testcopy-${id}.service`;
  } else if (m.mode === 'detached') {
    if (!ownsPid(m.pid, m.app, io.readlink)) {
      if (m.pid && isAlive(m.pid)) throw fail('pid no longer belongs to this copy');
      what = 'process already gone';
    } else {
      kill(m.pid, 'SIGTERM');
      for (let i = 0; i < 10 && isAlive(m.pid); i++) await sleep(500);
      if (isAlive(m.pid) && ownsPid(m.pid, m.app, io.readlink)) kill(m.pid, 'SIGKILL');
      what = `stopped pid ${m.pid}`;
    }
  } else throw fail(`manifest mode "${m.mode}" is unknown`);
  m.state = 'stopped'; m.stoppedAt = new Date().toISOString();
  writeManifest(m, io);
  return { id, what };
}

function isRunning(m, io = {}) {
  const run = io.run || ((c, a) => { const r = cp.spawnSync(c, a, { encoding: 'utf8' }); return { status: r.status, stdout: r.stdout || '' }; });
  try {
    if (m.mode === 'systemd') return run('systemctl', ['--user', 'is-active', `${m.unit}.service`]).stdout.trim() === 'active';
    return ownsPid(m.pid, m.app, io.readlink);
  } catch { return false; }
}

async function cleanCopy(id, io = {}) {
  checkId(id);
  const realpath = io.realpath || fs.realpathSync;
  const removed = [];
  const root = safeRoot(id, realpath);
  const m = readManifest(id, io);
  if (isRunning(m, io)) { await stopCopy(id, io); removed.push('stopped the running copy'); }
  const run = io.run || ((c, a) => { const r = cp.spawnSync(c, a, { encoding: 'utf8' }); return { status: r.status, stdout: r.stdout || '' }; });
  const hasDocker = io.hasDocker !== undefined ? io.hasDocker : (() => { try { return cp.spawnSync('docker', ['--version'], { stdio: 'ignore' }).status === 0; } catch { return false; } })();
  if (hasDocker) {
    const r = run('docker', ['ps', '-aq', '--filter', `label=mm-testcopy=${id}`]);
    const ids = (r.stdout || '').split(/\s+/).filter(x => /^[0-9a-f]{6,64}$/.test(x));
    if (ids.length) { run('docker', ['rm', '-f', ...ids]); removed.push(`${ids.length} docker container(s)`); }
  }
  if (safeRoot(id, realpath) !== path.join(BASE, id)) throw fail('refusing to remove a folder outside ' + BASE);
  (io.rm || ((p) => fs.rmSync(p, { recursive: true })))(root);
  removed.push(root);
  return { id, removed };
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

async function start(flags) {
  const limitSec = limitSeconds({ minutes: flags.minutes, seconds: flags.seconds });
  const srcIn = flags.src ? path.resolve(flags.src) : findSrc();
  const src = checkSrc(srcIn, { allowLive: !!flags['allow-live-looking'] });
  const owner = String(flags.owner || process.env.USER || 'builder').replace(/[^\w.@-]/g, '').slice(0, 40) || 'builder';
  const standIn = flags['stand-in'] && flags['stand-in'] !== true ? String(flags['stand-in']) : '';
  const id = 'tc-' + crypto.randomBytes(4).toString('hex');
  const taken = new Set(allManifests().filter(m => m.state !== 'stopped' && m.port).map(m => m.port));
  const port = await pickPort({ wanted: flags.port, taken, isFree: portFree });
  const root = rootFor(id), app = path.join(root, 'app');
  fs.mkdirSync(BASE, { recursive: true });
  fs.mkdirSync(root, { mode: 0o700 });
  fs.chmodSync(root, 0o700);
  for (const d of ['home', 'out']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.cpSync(src, app, { recursive: true, filter: copyFilter(src), verbatimSymlinks: true });
  try { const nm = fs.realpathSync(path.join(src, 'node_modules')); fs.symlinkSync(nm, path.join(app, 'node_modules')); } catch {}
  fs.mkdirSync(path.join(app, 'data'), { recursive: true });
  let agents = [];
  try { agents = JSON.parse(fs.readFileSync(path.join(src, 'data', 'agents.example.json'), 'utf8')); } catch {}
  if (standIn) agents = agents.map(a => ({ ...a, model: 'lmstudio/stand-in' }));
  fs.writeFileSync(path.join(app, 'data', 'agents.json'), JSON.stringify(agents, null, 2));
  // Real keys: lib/sandbox.js reads settings.sandboxDefaults {member, admin}; local models are off by default and
  // their switch is `enabled` in data/local-models.json (lib/local-models.js), not a settings.json key.
  fs.writeFileSync(path.join(app, 'data', 'settings.json'), JSON.stringify({ sandboxDefaults: { member: 'off', admin: 'off' } }, null, 2));
  fs.writeFileSync(path.join(app, 'data', 'local-models.json'), JSON.stringify({ enabled: false }, null, 2));

  const token = crypto.randomBytes(16).toString('hex');
  const url = `http://127.0.0.1:${port}`;
  const now = Date.now();
  const m = { id, owner, src, root, app, port, unit: `mm-testcopy-${id}`, mode: 'systemd', pid: null, startedAt: new Date(now).toISOString(), limitSec, endsAt: new Date(now + limitSec * 1000).toISOString(), url, state: 'starting' };
  writeManifest(m);

  let launched = false;
  const logFd = () => fs.openSync(path.join(root, 'server.log'), 'a', 0o600);
  const sd = cp.spawnSync('systemd-run', launchArgs({ id, app, root, port, token, limitSec, standIn, execPath: process.execPath }), { encoding: 'utf8' });
  if (!sd.error && sd.status === 0) {
    launched = true;
    const r = cp.spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', m.unit], { encoding: 'utf8' });
    m.pid = parseInt((r.stdout || '').trim(), 10) || null;
  } else {
    const fd = logFd();
    const child = cp.spawn('/usr/bin/timeout', ['-k', '10', String(limitSec), process.execPath, 'server.js'], { cwd: app, env: detachedEnv({ root, port, token, standIn }), detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    m.mode = 'detached'; m.unit = null; m.pid = child.pid; launched = true;
    console.log('note: systemd-run --user is not available; started detached (it may die with your shell).');
  }
  m.state = 'running';
  writeManifest(m);

  try {
    let up = false;
    for (let i = 0; i < 120 && !up; i++) {
      try { const r = await httpReq('GET', url + '/'); up = r.status > 0; } catch { await sleepMs(500); }
    }
    if (!up) throw new Error('the copy did not answer within 60 s');
    const password = crypto.randomBytes(15).toString('base64url').slice(0, 20);
    const r1 = await httpReq('POST', url + '/api/auth/setup', { headers: { Origin: url }, body: { login: 'owner@example.com', name: 'Owner', password, setupToken: token } });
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
    try { await stopCopy(id); } catch {}
    throw fail(`start failed: ${e.message}. The folder is kept for reading: ${root}/server.log`);
  }
  return m;
}

function printStart(m, asJson) {
  if (asJson) { console.log(JSON.stringify(m, null, 2)); return; }
  console.log(`test copy ${m.id} is running (${m.mode})`);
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
    const st = m.state === 'stopped' ? 'ended' : (isRunning(m) ? 'running' : 'ended');
    console.log(`${m.id}  owner=${m.owner}  port=${m.port}  ${st}  ends ${new Date(m.endsAt).toLocaleString()}`);
  }
}

async function main() {
  try {
    const { cmd, args, flags } = parseArgs(process.argv.slice(2));
    if (cmd === 'start') printStart(await start(flags), !!flags.json);
    else if (cmd === 'list') list(flags);
    else if (cmd === 'stop') { const r = await stopCopy(args[0]); console.log(`${r.id}: ${r.what}`); }
    else if (cmd === 'clean') { const r = await cleanCopy(args[0]); console.log(`${r.id}: removed ${r.removed.join(', ')}`); }
    else { console.log('usage: test-copy.js start|list|stop <id>|clean <id>  (see the header of this file)'); process.exitCode = cmd ? 2 : 0; }
  } catch (e) {
    console.error(e.userFacing ? `error: ${e.message}` : (e.stack || e.message));
    process.exitCode = 1;
  }
}

module.exports = { parseArgs, pickPort, copyFilter, limitSeconds, checkId, rootFor, safeRoot, launchArgs, detachedEnv, refuseSrc, checkSrc, ownsPid, stopCopy, cleanCopy, readManifest, EXCLUDED_PORTS, BASE, LIVE_INSTALL };
if (require.main === module) main();
