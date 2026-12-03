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
const { execFile, spawnSync } = require('child_process');

const CODEX_VERSION = '0.173.0';
const BASE_IMAGE_DEFAULT = process.env.HUB_SANDBOX_IMAGE || 'agent-hub-sandbox:latest';
const CODEX_IMAGE = process.env.HUB_CODEX_BOX_IMAGE || `mm-codex-box:${CODEX_VERSION}`;
const BOX_DIR = __dirname;
const PROXY_PORT = 3128;
const RENEW = 'ChatGPT sign-in on this computer needs renewing.';
const NOT_SIGNED_IN = 'ChatGPT is not signed in on this computer.';
const REFRESH_EVERY_MS = 10 * 60 * 1000;
const MAX_OUT = 4 * 1024 * 1024;
const INSTALL_RE = /^[0-9a-f]{8}$/;
const NAME_RE = /^mm-codex-[0-9a-f]{8}-[a-z0-9]{12}$/;
const LIMITS = Object.freeze({ cpus: 2, memMb: 2048, pids: 256, workMb: 512 });

function defaultRun(args, opts = {}) {
  return new Promise((resolve) => {
    if (process.env.NODE_TEST_CONTEXT && process.env.MM_TEST_REAL_DOCKER !== '1') return resolve({ stdout: '', stderr: 'A test tried to use the real Docker: give createCodexBox a run stand-in.', code: 127 });
    const child = execFile('docker', args, { timeout: opts.timeout || 60000, maxBuffer: MAX_OUT, env: { PATH: process.env.PATH, HOME: process.env.HOME } }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : (err.killed ? 124 : 127)) : 0;
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || (err && !stderr ? err.message : '') || ''), code });
    });
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(); }
  });
}

/** The exact `docker build` argv for the box image (never run here). */
function buildArgv({ image = CODEX_IMAGE, baseImage = BASE_IMAGE_DEFAULT, version = CODEX_VERSION, dir = BOX_DIR } = {}) {
  return ['build', '-t', image, '--build-arg', `BASE_IMAGE=${baseImage}`, '--build-arg', `CODEX_VERSION=${version}`, '-f', path.join(dir, 'Dockerfile'), dir];
}

/** Where the owner's ChatGPT sign-in file is, the way the app's Codex agents get CODEX_HOME. Path only: the file is never opened. */
function authPathFor(env) {
  const e = env || process.env;
  return path.join(e.CODEX_HOME || path.join(e.HOME || os.homedir(), '.codex'), 'auth.json');
}

function createCodexBox({
  run = defaultRun, image = CODEX_IMAGE, baseImage = BASE_IMAGE_DEFAULT, installTag = null,
  uid = typeof process.getuid === 'function' ? process.getuid() : 10001, gid = typeof process.getgid === 'function' ? process.getgid() : 10001,
  authPath = () => authPathFor(require('../model-serve-codex').codexEnv()),
  statFile = (p) => fs.statSync(p),
  loginStatus = null,   // () => { loggedIn, mode } : `codex login status` on this computer (never reads the file)
  refresh = null,       // () => Promise: ask this computer's Codex to renew its sign-in (best effort); rejects with a sign-in problem
  now = Date.now, limits = LIMITS,
} = {}) {
  let tagValue = installTag;
  const tag = () => {
    if (tagValue) return tagValue;
    try { tagValue = require('../link-box').getLinkBox().installTag() || null; } catch { tagValue = null; }
    if (!tagValue) throw Object.assign(new Error('codex-box: the install identity is not available yet; try again shortly'), { deferred: true });
    return tagValue;
  };
  const names = () => ({ net: `mm-codex-net-${tag()}`, out: `mm-codex-out-${tag()}`, proxy: `mm-codex-proxy-${tag()}` });
  const live = new Set();
  let dockerOk = null, lastRefresh = 0;

  async function available() {
    if (dockerOk === true) return true;
    try {
      const v = await run(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
      if (!v || v.code) throw new Error('no docker');
      const r = await run(['image', 'inspect', image], { timeout: 15000 });
      if (!r || r.code) throw new Error('no image');
      dockerOk = true; return true;
    } catch { dockerOk = false; return false; }
  }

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
      image, 'node', '/opt/codex-box/egress-proxy.js'];
  }
  const proxyConnectArgv = () => ['network', 'connect', names().net, names().proxy];
  const exists = async (kind, name) => { const r = await run([kind, 'inspect', name], { timeout: 15000 }); return !!r && r.code === 0; };
  const must = (r, what) => { if (!r || r.code) throw new Error(`codex-box: could not ${what}: ` + String((r && r.stderr) || '').slice(0, 300)); };
  let infraOk = null;
  /** Create the two networks and start the proxy when they are not there yet (idempotent). */
  async function ensureInfra() {
    if (infraOk && now() - infraOk < 60000) return;
    const n = names();
    const [internal, out] = netArgv();
    if (!(await exists('network', n.net))) must(await run(internal, { timeout: 20000 }), 'create the box network');
    if (!(await exists('network', n.out))) must(await run(out, { timeout: 20000 }), 'create the proxy network');
    const r = await run(['inspect', '--format', '{{.State.Running}}', n.proxy], { timeout: 15000 });
    if (!r || r.code !== 0) must(await run(proxyArgv(), { timeout: 60000 }), 'start the egress proxy');
    else if (!/true/.test(r.stdout)) must(await run(['start', n.proxy], { timeout: 30000 }), 'start the egress proxy');
    const c = await run(proxyConnectArgv(), { timeout: 20000 });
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
      image, 'sleep', 'infinity'];
  }

  async function rmChecked(ref) {
    const r = await run(['rm', '-f', ref], { timeout: 30000 });
    if (!r || r.code) throw new Error('codex-box: could not remove the box: ' + String((r && r.stderr) || '').slice(0, 300));
    const i = await run(['inspect', '--format', '{{.Id}}', ref], { timeout: 15000 });
    if (i && i.code === 0) throw new Error('codex-box: the box is still there after it was removed');
    if (!i || !/no such (object|container)/i.test(String(i.stderr || ''))) throw new Error('codex-box: it could not be confirmed that the box is gone');
  }

  /** A fresh box for one call -> { name, bin, args, env, release }. release() removes it (checked; throws when it cannot). */
  async function acquire() {
    if (!(await available())) throw new Error('codex-box: Docker or the Codex box image is not available on this computer');
    const authFile = await prepareSignIn();
    await ensureSwept();   // leftovers of a crash go before the first box of this process (all callers share the one sweep)
    await ensureInfra();
    const name = `mm-codex-${tag()}-${crypto.randomBytes(6).toString('hex')}`;
    const r = await run(runArgs(name, authFile), { timeout: 60000 });
    if (!r || r.code) { try { await rmChecked(name); } catch { /* never created */ } throw new Error('codex-box: could not create the box: ' + String((r && r.stderr) || '').slice(0, 300)); }
    live.add(name);
    let released = false;
    return {
      name, bin: 'docker',
      args: ['exec', '-i', '-w', '/work', name, 'codex', 'app-server'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) },   // the docker CLI's own environment: nothing of Codex's
      async release() { if (released) return; released = true; try { await rmChecked(name); live.delete(name); } catch (e) { throw e; } },
    };
  }

  /** At the hub's start: every container labelled mm.codex of this install is a leftover. -> { removed, failed } */
  async function sweep() {
    const l = await run(['ps', '-a', '--filter', 'label=mm.codex=1', '--filter', 'label=mm.install=' + tag(), '-q'], { timeout: 15000 });
    if (!l || l.code) throw new Error('codex-box: could not list the boxes: ' + String((l && l.stderr) || '').slice(0, 300));
    let removed = 0, failed = 0;
    for (const c of String(l.stdout).split('\n').map((s) => s.trim()).filter((s) => /^[a-f0-9]{6,64}$/.test(s))) { try { await rmChecked(c); removed++; } catch { failed++; } }
    return { removed, failed };
  }
  let swept = null;
  const ensureSwept = () => (swept || (swept = sweep().catch(() => { swept = null; return { removed: 0, failed: 1 }; })));
  function removeLiveSync() { for (const n of [...live]) { try { spawnSync('docker', ['rm', '-f', n], { timeout: 15000, stdio: 'ignore' }); } catch { /* best effort */ } live.delete(n); } }

  return { available, shareReady: available, acquire, sweep, ensureSwept, ensureInfra, runArgs, proxyArgv, netArgv, buildArgv: (o) => buildArgv({ image, baseImage, ...(o || {}) }), removeLiveSync, liveNames: () => [...live], names, image };
}

/** The app's box: the host's `codex login status` and a renewal through the host's own Codex (account/read with refreshToken). */
function hostSignInChecks() {
  const env = () => require('../model-serve-codex').codexEnv();
  const loginStatus = async () => {
    const codexCli = require('../codex-cli');
    const e = env(); const bin = codexCli.resolveBinary(e);
    if (!bin) return { loggedIn: false, mode: null };
    return codexCli.loginStatus({ bin, env: e });
  };
  const refresh = async () => {
    const codexCli = require('../codex-cli');
    const { AppServerClient } = require('../codex-cli/app-server');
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
async function codexShareReady({ run = defaultRun, image = CODEX_IMAGE } = {}) {
  try {
    const v = await run(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
    if (!v || v.code) return false;
    const r = await run(['image', 'inspect', image], { timeout: 15000 });
    return !!r && r.code === 0;
  } catch { return false; }
}

module.exports = { createCodexBox, getCodexBox, codexShareReady, buildArgv, authPathFor, CODEX_IMAGE, CODEX_VERSION, RENEW, NOT_SIGNED_IN, NAME_RE, PROXY_PORT };
