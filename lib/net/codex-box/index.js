'use strict';
// The sealed box for a served ChatGPT-subscription (codex-cli/) call. Each call runs `codex app-server` INSIDE a fresh Docker
// container; Codex may use its own tools there, but nothing of this computer is reachable from it:
//   - read-only root, no capabilities, no-new-privileges, tmpfs /work /tmp /codex-home (size-capped), no host folder mounted;
//   - the ONE host mount is the owner's ChatGPT sign-in file, read-only, at /codex-home/auth.json (CODEX_HOME=/codex-home, so no
//     config.toml, AGENTS.md, skills or MCP servers exist inside);
//   - network: a dedicated INTERNAL Docker network (no route out). The only way out is the egress proxy container (egress-proxy.js,
//     CONNECT to the OpenAI / ChatGPT hosts on 443 only), reached through HTTPS_PROXY.
// Container pattern as lib/net/link-box.js (install-tagged names, labels, removal checked on every end path, boot sweep).
//
//   const box = getCodexBox();
//   if (await box.available()) { const lease = await box.acquire(); /* lease.bin, lease.args */ await lease.release(); }

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { HUB_HOME } = require('../../hub-home');
const { execFile, spawnSync } = require('child_process');

/** Only the fallback: the box's Codex is the HOST's installed Codex (hostCodexVersion); this is used when that can't be read. */
const CODEX_VERSION = '0.173.0';
/** The Codex version the app's codex-cli agents use (the installed package's version), or null. */
function hostCodexVersion() {
  try { const v = require('../../codex-cli/update').installedCodexVersion(); return /^[0-9][0-9A-Za-z.+-]*$/.test(String(v || '')) ? String(v) : null; } catch { return null; }
}
const boxVersion = () => hostCodexVersion() || CODEX_VERSION;
/** The image tag for a version: HUB_CODEX_BOX_IMAGE overrides; otherwise mm-codex-box:<version>. */
const imageFor = (version) => process.env.HUB_CODEX_BOX_IMAGE || `mm-codex-box:${version || boxVersion()}`;
const BASE_IMAGE_DEFAULT = process.env.HUB_SANDBOX_IMAGE || 'agent-hub-sandbox:latest';
/** How codex app-server starts INSIDE the box: without its own bubblewrap sandbox (the container is the sandbox). Never used on the host. */
// Process-start switches (codex 0.173), box only: no plugin catalog / remote installed-plugin sync / plugin bundle downloads, no apps.
const BOX_APP_SERVER_ARGS = Object.freeze(['-c', 'sandbox_mode="danger-full-access"',
  '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false', '-c', 'features.plugin_sharing=false', '-c', 'features.apps=false',
  'app-server']);
// Codex's own switch (read by the binary) that keeps the app-server from opening its remote-control websocket. Box only.
const BOX_NO_REMOTE_CONTROL_ENV = 'CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED=1';
const CODEX_IMAGE = imageFor(CODEX_VERSION);   // the fallback-version tag (kept for callers that need a constant); live code uses imageFor()
const BOX_DIR = __dirname;
const PROXY_PORT = 3128;
const RENEW = 'ChatGPT sign-in on this computer needs renewing.';
const NOT_SIGNED_IN = 'ChatGPT is not signed in on this computer.';
const REMOTE_DOCKER = 'The ChatGPT box needs Docker on this computer; a remote Docker is not used.';
const REFRESH_EVERY_MS = 10 * 60 * 1000;
const MAX_OUT = 4 * 1024 * 1024;
const INSTALL_RE = /^[0-9a-f]{8}$/;
const NAME_RE = /^mm-codex-[0-9a-f]{8}-[a-z0-9]{12}$/;
const LIMITS = Object.freeze({ cpus: 2, memMb: 2048, pids: 256, workMb: 512 });

/** (RUST_LOG, RUST_BACKTRACE and every other variable of Codex are never copied: debug logging prints the sign-in tokens.) */
/** The ONE environment every docker command of the box gets (create, remove, sweep, network, proxy, exec): the docker CLI's own, nothing of Codex's. */
function dockerEnvFrom(src) {
  const e = src || process.env, out = { PATH: e.PATH, HOME: e.HOME };
  for (const k of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) if (e[k]) out[k] = e[k];
  // Pin the daemon: an explicit DOCKER_HOST overrides any context saved by `docker context use` in Docker's config, so a box can only
  // ever start on this computer's own daemon (its sign-in mount must be this computer's file). A non-unix host is refused in acquire().
  if (!out.DOCKER_HOST) out.DOCKER_HOST = LOCAL_DOCKER_SOCKET;
  return out;
}
const LOCAL_DOCKER_SOCKET = 'unix:///var/run/docker.sock';

function defaultRun(args, opts = {}) {
  return new Promise((resolve) => {
    if (process.env.NODE_TEST_CONTEXT && process.env.MM_TEST_REAL_DOCKER !== '1') return resolve({ stdout: '', stderr: 'A test tried to use the real Docker: give createCodexBox a run stand-in.', code: 127 });
    const child = execFile('docker', args, { timeout: opts.timeout || 60000, maxBuffer: opts.maxBuffer || MAX_OUT, env: opts.env || dockerEnvFrom() }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : (err.killed ? 124 : 127)) : 0;
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || (err && !stderr ? err.message : '') || ''), code });
    });
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(); }
  });
}

/** The exact `docker build` argv for the box image (never run here). */
function buildArgv({ version = boxVersion(), image = imageFor(version), baseImage = BASE_IMAGE_DEFAULT, dir = BOX_DIR } = {}) {
  return ['build', '-t', image, '--build-arg', `BASE_IMAGE=${baseImage}`, '--build-arg', `CODEX_VERSION=${version}`, '-f', path.join(dir, 'Dockerfile'), dir];
}

/** Where the owner's ChatGPT sign-in file is, the way the app's Codex agents get CODEX_HOME. Path only: the file is never opened. */
function authPathFor(env) {
  const e = env || process.env;
  return path.join(e.CODEX_HOME || path.join(e.HOME || os.homedir(), '.codex'), 'auth.json');
}

function createCodexBox({
  run = defaultRun, image: imageOpt = null, hostVersion = boxVersion, baseImage = BASE_IMAGE_DEFAULT, installTag = null,
  uid = typeof process.getuid === 'function' ? process.getuid() : 10001, gid = typeof process.getgid === 'function' ? process.getgid() : 10001,
  authPath = () => authPathFor(require('../model-serve-codex').codexEnv()),
  statFile = (p) => fs.statSync(p),
  loginStatus = null,   // () => { loggedIn, mode } : `codex login status` on this computer (never reads the file)
  refresh = null,       // () => Promise: ask this computer's Codex to renew its sign-in (best effort); rejects with a sign-in problem
  now = Date.now, limits = LIMITS,
  hubHome = HUB_HOME, env = process.env, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), sweepBackoffMs = [500, 2000],
} = {}) {
  const img = () => imageOpt || imageFor(hostVersion());
  const dockerEnv = dockerEnvFrom(env);   // built once: every runner call and the docker exec of app-server get exactly this
  const R = (args, o) => run(args, { ...(o || {}), env: dockerEnv });
  /** A remote Docker (a DOCKER_HOST that is not a unix socket, or a non-default DOCKER_CONTEXT) is refused before ANY docker command runs. */
  function assertLocalDocker() {
    if (dockerEnv.DOCKER_HOST && !String(dockerEnv.DOCKER_HOST).startsWith('unix://')) throw new Error(REMOTE_DOCKER);
    if (dockerEnv.DOCKER_CONTEXT && dockerEnv.DOCKER_CONTEXT !== 'default') throw new Error(REMOTE_DOCKER);
  }
  let tagValue = installTag;
  const tag = () => {
    if (tagValue) return tagValue;
    try { tagValue = require('../link-box').getLinkBox().installTag() || null; } catch { tagValue = null; }
    if (!tagValue) throw Object.assign(new Error('codex-box: the install identity is not available yet; try again shortly'), { deferred: true });
    return tagValue;
  };
  const names = () => ({ net: `mm-codex-net-${tag()}`, out: `mm-codex-out-${tag()}`, proxy: `mm-codex-proxy-${tag()}` });
  const live = new Set();
  let dockerOk = null, okImage = null, checkedAt = 0, lastRefresh = 0;
  const RECHECK_MS = 60 * 1000;

  /** True when Docker and this version's box image are there. A yes is kept for that image; a no is re-checked after 60 s (a box built later is picked up). */
  async function available() {
    const want = img();
    if (dockerOk === true && okImage === want) return true;
    if (dockerOk === false && okImage === want && now() - checkedAt < RECHECK_MS) return false;
    try {
      const v = await R(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
      if (!v || v.code) throw new Error('no docker');
      const r = await R(['image', 'inspect', want], { timeout: 15000 });
      if (!r || r.code) throw new Error('no image');
      dockerOk = true; okImage = want; checkedAt = now(); return true;
    } catch { dockerOk = false; okImage = want; checkedAt = now(); return false; }
  }
  /** Forget the cached answer (a build just finished): the next available() asks Docker again. */
  function resetAvailable() { dockerOk = null; okImage = null; checkedAt = 0; }

  // ── the networks and the proxy container ──
  const netArgv = () => { const n = names(); return [
    ['network', 'create', '--internal', '--label', 'mm.codexinfra=' + tag(), n.net],
    ['network', 'create', '--label', 'mm.codexinfra=' + tag(), n.out],
  ]; };
  /** The proxy: same image, `node egress-proxy.js`; on the internal box network (the boxes reach it by name) and on a normal bridge. */
  function proxyArgv() {
    const n = names();
    return ['run', '--name', n.proxy, '-d', '--init', '--restart', 'unless-stopped', '--network', n.out,
      '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
      '--cpus', '0.5', '--memory', '128m', '--memory-swap', '128m', '--pids-limit', '128',
      '--label', 'mm.codexinfra=' + tag(), '-e', 'PROXY_PORT=' + PROXY_PORT, '-e', 'PROXY_HOST=0.0.0.0',
      img(), 'node', '/opt/codex-box/egress-proxy.js'];
  }
  const proxyConnectArgv = () => ['network', 'connect', names().net, names().proxy];
  const must = (r, what) => { if (!r || r.code) throw new Error(`codex-box: could not ${what}: ` + String((r && r.stderr) || '').slice(0, 300)); };
  /** An existing network is only used when it is this install's own (label) and, for the box network, really internal. Never reused or joined otherwise. */
  async function checkNet(name, what, needInternal) {
    const r = await R(['network', 'inspect', '--format', '{{json .}}', name], { timeout: 15000 });
    if (!r || r.code !== 0) return false;   // not there
    let j = null;
    try { j = JSON.parse(String(r.stdout || '').trim()); } catch { j = null; }
    if (Array.isArray(j)) j = j[0];
    const ok = !!j && (!needInternal || j.Internal === true) && !!j.Labels && j.Labels['mm.codexinfra'] === tag();
    if (!ok) throw new Error(`codex-box: the ${what} "${name}" already exists but is not this install's sealed network (${needInternal ? 'it must be internal and carry this install\'s label' : 'it must carry this install\'s label'}); it was not used. Remove it and try again.`);
    return true;
  }
  let infraOk = null;
  /** Create the two networks and start the proxy when they are not there yet (idempotent); existing ones are verified. */
  async function ensureInfra() {
    if (infraOk && now() - infraOk < 60000) return;
    const n = names();
    const [internal, out] = netArgv();
    if (!(await checkNet(n.net, 'box network', true))) must(await R(internal, { timeout: 20000 }), 'create the box network');
    if (!(await checkNet(n.out, 'proxy network', false))) must(await R(out, { timeout: 20000 }), 'create the proxy network');
    const r = await R(['inspect', '--format', '{{.State.Running}}', n.proxy], { timeout: 15000 });
    if (!r || r.code !== 0) must(await R(proxyArgv(), { timeout: 60000 }), 'start the egress proxy');
    else if (!/true/.test(r.stdout)) must(await R(['start', n.proxy], { timeout: 30000 }), 'start the egress proxy');
    const c = await R(proxyConnectArgv(), { timeout: 20000 });
    if (c && c.code && !/already exists|already connected|endpoint with name/i.test(String(c.stderr))) must(c, 'attach the proxy to the box network');
    infraOk = now();
  }

  // ── the sign-in: path only, never its content ──
  async function prepareSignIn() {
    const p = authPath();
    let st = null;
    try { st = statFile(p); } catch { st = null; }
    if (!st || !(st.isFile ? st.isFile() : true)) throw new Error(NOT_SIGNED_IN);
    if (loginStatus) {
      let s = null;
      try { s = await loginStatus(); } catch { s = null; }
      if (!s || !s.loggedIn || (s.mode && s.mode !== 'chatgpt')) throw new Error(RENEW);
    }
    if (refresh && now() - lastRefresh > REFRESH_EVERY_MS) {   // close to expiring is for Codex to judge: ask it to renew, here, before the box starts
      try { await refresh(); lastRefresh = now(); } catch { throw new Error(RENEW); }
    }
    return p;
  }

  /** The `docker run` argv of one box. The auth file is the only mount. */
  function runArgs(name, authFile) {
    const t = tag(), n = names();
    const l = { ...LIMITS, ...limits };
    const proxy = `http://${n.proxy}:${PROXY_PORT}`;
    const own = `uid=${uid},gid=${gid}`;
    return ['run', '--name', name, '-d', '--init', '--network', n.net,
      '--user', `${uid}:${gid}`,   // the host user: the sign-in file (0600) must be readable inside
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
      '--tmpfs', '/tmp:rw,size=128m,mode=1777', '--tmpfs', `/work:rw,size=${l.workMb}m,mode=0700,${own}`, '--tmpfs', `/codex-home:rw,size=32m,mode=0700,${own}`,
      '--cpus', String(l.cpus), '--memory', l.memMb + 'm', '--memory-swap', l.memMb + 'm', '--pids-limit', String(l.pids),
      '-e', 'CODEX_HOME=/codex-home', '-e', 'HOME=/work',
      '-e', 'HTTPS_PROXY=' + proxy, '-e', 'HTTP_PROXY=' + proxy, '-e', 'https_proxy=' + proxy, '-e', 'http_proxy=' + proxy, '-e', 'NO_PROXY=',
      '--label', 'mm.codex=1', '--label', 'mm.install=' + t,
      '-v', `${authFile}:/codex-home/auth.json:ro`,
      img(), 'sleep', 'infinity'];
  }

  async function rmChecked(ref) {
    await R(['rm', '-f', ref], { timeout: 30000 });   // its exit status never decides (the container may never have existed); the inspect is the authority
    const i = await R(['inspect', '--format', '{{.Id}}', ref], { timeout: 15000 });
    if (i && i.code === 0) throw new Error('codex-box: the box is still there after it was removed');
    if (!i || !/no such (object|container)/i.test(String(i.stderr || ''))) throw new Error('codex-box: it could not be confirmed that the box is gone');
  }

  // ── names whose removal is not confirmed yet: kept in data/net/codex-box-pending.json (as link-box-pending.json), retried on the next acquire / sweep ──
  const pending = new Set();
  let pendingLoaded = false;
  const pendingFile = () => path.join(hubHome, 'data', 'net', 'codex-box-pending.json');
  const mine = (n) => typeof n === 'string' && NAME_RE.test(n) && n.startsWith(`mm-codex-${tag()}-`);
  function loadPending() {
    if (pendingLoaded) return;
    pendingLoaded = true;
    try { const j = JSON.parse(fs.readFileSync(pendingFile(), 'utf8')); for (const n of Array.isArray(j && j.names) ? j.names : []) if (mine(n)) pending.add(n); } catch { /* none yet */ }
  }
  function savePending() {
    const f = pendingFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ names: [...pending] }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  }
  function keepPending(name) {
    loadPending();
    if (!mine(name)) return;
    pending.add(name);
    try { savePending(); } catch (e) { console.error('[net] codex-box pending list could not be saved:', e.message); }
  }
  /** Retry every pending removal; the names that are confirmed gone leave the list. -> how many are still pending */
  async function settlePending() {
    loadPending();
    for (const n of [...pending]) {
      try { await rmChecked(n); pending.delete(n); live.delete(n); try { savePending(); } catch { /* retried with the next change */ } } catch { /* stays pending */ }
    }
    return pending.size;
  }

  const CLEANUP_FAILED = 'The ChatGPT box could not be cleaned up; try again shortly.';

  /** A fresh box for one call -> { name, bin, args, env, release }. release() removes it (checked; throws when it cannot, and then the name stays pending). */
  async function acquire() {
    assertLocalDocker();   // before ANY docker command (available, sweep, infra, run): the box only runs on this computer's own Docker
    if (!(await available())) throw new Error('codex-box: Docker or the Codex box image is not available on this computer');
    const authFile = await prepareSignIn();
    await ensureSwept();   // leftovers of a crash go before the first box of this process (all callers share the one sweep)
    if (await settlePending()) throw new Error(CLEANUP_FAILED);
    await ensureInfra();
    const name = `mm-codex-${tag()}-${crypto.randomBytes(6).toString('hex')}`;
    const r = await R(runArgs(name, authFile), { timeout: 60000 });
    if (!r || r.code) {
      try { await rmChecked(name); } catch { keepPending(name); }   // confirmed gone (never created), else kept pending for a retry
      throw new Error('codex-box: could not create the box: ' + String((r && r.stderr) || '').slice(0, 300));
    }
    live.add(name);
    let released = false, releasing = null;
    return {
      name, bin: 'docker',
      // Inside the box only: the container is the sandbox (read-only root, no capabilities, no host mounts but the read-only sign-in,
      // egress only through the proxy), and Codex's own bubblewrap sandbox can't start without capabilities, so Codex is told not to use
      // it. Its shell and file tools stay switched off by the thread config. Codex on the host never gets this (BOX_APP_SERVER_ARGS only here).
      args: ['exec', '-i', '-w', '/work', '-e', BOX_NO_REMOTE_CONTROL_ENV, name, 'codex', ...BOX_APP_SERVER_ARGS],
      env: { ...dockerEnv },   // the same docker environment as every other call of this box
      release() {
        if (released) return Promise.resolve();
        if (!releasing) {
          releasing = (async () => {
            try { await rmChecked(name); released = true; live.delete(name); pending.delete(name); try { savePending(); } catch { /* retried */ } }
            catch (e) { keepPending(name); throw e; }   // not confirmed gone: stays live + pending, a retry really retries
            finally { releasing = null; }
          })();
        }
        return releasing;
      },
    };
  }

  /** At the hub's start: every container labelled mm.codex of this install is a leftover (plus the names still pending). -> { removed, failed } */
  async function sweep() {
    const l = await R(['ps', '-a', '--filter', 'label=mm.codex=1', '--filter', 'label=mm.install=' + tag(), '-q'], { timeout: 15000 });
    if (!l || l.code) throw new Error('codex-box: could not list the boxes: ' + String((l && l.stderr) || '').slice(0, 300));
    let removed = 0, failed = 0;
    for (const c of String(l.stdout).split('\n').map((s) => s.trim()).filter((s) => /^[a-f0-9]{6,64}$/.test(s))) { try { await rmChecked(c); removed++; } catch { failed++; } }
    loadPending();
    const before = pending.size;
    failed += await settlePending();
    removed += before - pending.size;
    return { removed, failed };
  }
  // A sweep that reported any failure (or threw) is NOT cached as done: acquire retries it with backoff, then refuses in plain words.
  let sweptOk = false, sweeping = null;
  function ensureSwept() {
    if (sweptOk) return Promise.resolve();
    if (!sweeping) {
      sweeping = (async () => {
        for (let i = 0; i <= sweepBackoffMs.length; i++) {
          if (i > 0) await sleep(sweepBackoffMs[i - 1]);
          try { const r = await sweep(); if (r && !r.failed) { sweptOk = true; return; } } catch { /* retried */ }
        }
        throw new Error(CLEANUP_FAILED);
      })().finally(() => { sweeping = null; });
    }
    return sweeping;
  }
  function removeLiveSync() { for (const n of [...live]) { try { spawnSync('docker', ['rm', '-f', n], { timeout: 15000, stdio: 'ignore', env: dockerEnv }); } catch { /* best effort */ } live.delete(n); } }

  return { available, shareReady: available, acquire, sweep, ensureSwept, ensureInfra, runArgs, proxyArgv, netArgv, resetAvailable, buildArgv: (o) => buildArgv({ baseImage, ...(imageOpt ? { image: imageOpt } : {}), ...(o || {}) }), removeLiveSync, liveNames: () => [...live], pendingNames: () => { loadPending(); return [...pending]; }, dockerEnv: () => ({ ...dockerEnv }), names, get image() { return img(); } };
}

/** The app's box: the host's `codex login status` and a renewal through the host's own Codex (account/read with refreshToken). */
function hostSignInChecks() {
  const env = () => require('../model-serve-codex').codexEnv();
  const loginStatus = async () => {
    const codexCli = require('../../codex-cli');
    const e = env(); const bin = codexCli.resolveBinary(e);
    if (!bin) return { loggedIn: false, mode: null };
    return codexCli.loginStatus({ bin, env: e });
  };
  const refresh = async () => {
    const codexCli = require('../../codex-cli');
    const { AppServerClient } = require('../../codex-cli/app-server');
    const e = env(); const bin = codexCli.resolveBinary(e);
    if (!bin) throw new Error('not installed');
    const c = new AppServerClient({ bin, cwd: os.tmpdir(), env: e, agentName: 'link-share-refresh' });
    try {
      await c.initialize('0');
      const r = await c.request('account/read', { refreshToken: true }, { timeoutMs: 30000 });
      if (r && r.account == null && r.requiresOpenaiAuth) throw new Error('signed out');
    } catch (err) {
      if (/unsupported|unknown (variant|field)|invalid params|method not found/i.test(String(err && err.message))) return;   // an older Codex: no renewal call; login status already said signed in
      throw err;
    } finally { try { c.close(); } catch {} }
  };
  return { loginStatus, refresh };
}

let singleton = null, exitHooked = false;
function getCodexBox() {
  if (singleton) return singleton;
  singleton = createCodexBox(hostSignInChecks());
  if (!exitHooked) { exitHooked = true; process.on('exit', () => { try { singleton && singleton.removeLiveSync(); } catch { /* ignore */ } }); }
  return singleton;
}

/** True only when Docker is there and the box image exists. `run` is injectable (a test never reaches the real Docker). */
async function codexShareReady({ run = defaultRun, image = imageFor() } = {}) {
  try {
    const v = await run(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
    if (!v || v.code) return false;
    const r = await run(['image', 'inspect', image], { timeout: 15000 });
    return !!r && r.code === 0;
  } catch { return false; }
}

// ── building the image, automatically, never blocking ──
/** The builder: `ensure({ reason })` builds mm-codex-box:<host Codex version> in the background when Docker and the base image are there
 *  and the tagged image is not. One build at a time (callers share the promise); a failed build is retried after an hour or on a new
 *  Codex version. Never throws. Older tags are never removed. */
function createImageBuilder({
  run = defaultRun, hostVersion = boxVersion, baseImage = BASE_IMAGE_DEFAULT, env = process.env, now = Date.now,
  retryMs = 60 * 60 * 1000, onBuilt = null, log = (m) => console.log(m), dir = BOX_DIR, timeoutMs = 30 * 60 * 1000,
} = {}) {
  const dockerEnv = dockerEnvFrom(env);
  const R = (args, o) => run(args, { ...(o || {}), env: dockerEnv });
  let building = null, failed = null;   // failed: { image, at }
  async function once(reason) {
    if ((dockerEnv.DOCKER_HOST && !String(dockerEnv.DOCKER_HOST).startsWith('unix://')) || (dockerEnv.DOCKER_CONTEXT && dockerEnv.DOCKER_CONTEXT !== 'default')) return { built: false, why: REMOTE_DOCKER };
    const version = hostVersion() || CODEX_VERSION;
    const image = imageFor(version);
    if (failed && failed.image === image && now() - failed.at < retryMs) return { built: false, why: 'the last build of the ChatGPT box failed; it is tried again later' };
    const v = await R(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
    if (!v || v.code) return { built: false, why: 'Docker is not available on this computer' };
    const have = await R(['image', 'inspect', image], { timeout: 15000 });
    if (have && have.code === 0) return { built: false, why: 'the ChatGPT box image is already there', image };
    const base = await R(['image', 'inspect', baseImage], { timeout: 15000 });
    if (!base || base.code) return { built: false, why: 'the sandbox image is not built yet' };
    const r = await R(buildArgv({ version, image, baseImage, dir }), { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    if (!r || r.code) {
      failed = { image, at: now() };
      log(`[codex-box] the ChatGPT box image ${image} could not be built (${reason || 'start'}); it is tried again later.`);
      return { built: false, why: 'the build failed', image };
    }
    failed = null;
    log(`[codex-box] built the ChatGPT box image ${image} (${reason || 'start'}).`);
    try { if (onBuilt) onBuilt(image); } catch { /* the 60 s re-check covers it */ }
    return { built: true, image };
  }
  function ensure({ reason } = {}) {
    if (building) return building;
    building = once(reason).catch(() => ({ built: false, why: 'the check failed' })).finally(() => { building = null; });
    return building;
  }
  return { ensure };
}
let builder = null;
/** Fire and forget: `ensureCodexBoxImage({ reason })` -> Promise<{ built, why? }>, never rejects. */
function ensureCodexBoxImage(o) {
  try {
    if (!builder) builder = createImageBuilder({ onBuilt: () => { try { if (singleton) singleton.resetAvailable(); } catch { /* ignore */ } } });
    return builder.ensure(o || {});
  } catch { return Promise.resolve({ built: false, why: 'the check failed' }); }
}

module.exports = { createCodexBox, getCodexBox, createImageBuilder, ensureCodexBoxImage, hostCodexVersion, imageFor, codexShareReady, buildArgv, authPathFor, CODEX_IMAGE, CODEX_VERSION, RENEW, NOT_SIGNED_IN, REMOTE_DOCKER, NAME_RE, PROXY_PORT, BOX_APP_SERVER_ARGS };
