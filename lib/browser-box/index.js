'use strict';
// The sealed browser for an agent. Each browsing session is ONE throwaway Docker container running Chromium (Playwright, inside the
// image only; the hub itself has no Playwright) driven by driver.js over JSON lines on stdin/stdout. Nothing of this computer is
// reachable from it:
//   - read-only root, no capabilities, no-new-privileges, tmpfs /tmp and /home/browser, non-root (the hub's own uid:gid, never root);
//   - the ONE host mount is the agent's own Files folder + '/browser' (shots/ and downloads/) at /out;
//   - network: a dedicated INTERNAL Docker network (no route out). The only way out is the egress proxy container (egress-proxy.js,
//     same image), reached through BROWSER_PROXY. The proxy refuses private addresses and the hub's own port (BLOCK_PORTS).
// Pattern of lib/net/codex-box (install-tagged names and labels, idempotent network/proxy create + verify, own-leftovers sweep,
// one docker env, automatic image build) and of lib/sandbox.js (the image carries the hash of what it was built from).
//
//   const box = getBrowserBox();
//   if (await box.available()) { const s = await box.session('agent', { outDir }); await s.open('https://example.com'); await s.close(); }

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFile, spawn, spawnSync } = require('child_process');
const { classifyIp } = require('./egress-proxy');

/** The pinned Playwright version (Dockerfile ARG default is the same); it is the image tag. */
const PLAYWRIGHT_VERSION = '1.66.0';
const IMAGE = `mm-browser-box:${PLAYWRIGHT_VERSION}`;
const HASH_LABEL = 'hub.dockerfile';
const BOX_DIR = __dirname;
const HASHED_FILES = Object.freeze(['Dockerfile', 'driver.js', 'egress-proxy.js']);
const PROXY_PORT = 3128;
const DEFAULT_HUB_PORT = 8888;
const IDLE_MS = 10 * 60 * 1000;
const CAP_MS = 30 * 60 * 1000;
const REPLY_MS = 90 * 1000;
const CLOSED = 'The browser closed; open the page again.';
const REMOTE_DOCKER = 'The browser box needs Docker on this computer; a remote Docker is not used.';
const MAX_OUT = 4 * 1024 * 1024;
const LIMITS = Object.freeze({ cpus: 1, memory: '1g', pids: 512, shm: '256m', tmp: '512m', home: '512m' });

/** The ONE environment every docker command of the box gets: the docker CLI's own, pinned to this computer's daemon. */
function dockerEnvFrom(src) {
  const e = src || process.env, out = { PATH: e.PATH, HOME: e.HOME };
  for (const k of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) if (e[k]) out[k] = e[k];
  if (!out.DOCKER_HOST) out.DOCKER_HOST = 'unix:///var/run/docker.sock';
  return out;
}

function defaultRun(args, opts = {}) {
  return new Promise((resolve) => {
    if (process.env.NODE_TEST_CONTEXT && process.env.MM_TEST_REAL_DOCKER !== '1') return resolve({ stdout: '', stderr: 'A test tried to use the real Docker: give createBrowserBox a run stand-in.', code: 127 });
    const child = execFile('docker', args, { timeout: opts.timeout || 60000, maxBuffer: opts.maxBuffer || MAX_OUT, env: opts.env || dockerEnvFrom() }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : (err.killed ? 124 : 127)) : 0;
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || (err && !stderr ? err.message : '') || ''), code });
    });
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(); }
  });
}

/** sha256 over Dockerfile + driver.js + egress-proxy.js (a file that is not there yet is skipped). */
function sourceHash(dir = BOX_DIR) {
  const h = crypto.createHash('sha256');
  for (const f of HASHED_FILES) { try { h.update(f + '\n'); h.update(fs.readFileSync(path.join(dir, f))); h.update('\n'); } catch { /* not there */ } }
  return h.digest('hex');
}

/** The exact `docker build` argv for the image (never run here). */
function buildArgv({ image = IMAGE, dir = BOX_DIR, hash = sourceHash(dir) } = {}) {
  return ['build', '-t', image, '--label', `${HASH_LABEL}=${hash}`, '--build-arg', `PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}`, '-f', path.join(dir, 'Dockerfile'), dir];
}

// ── this computer's own addresses and connected networks (the proxy runs in a container and cannot see them) ──
function parseV6Big(s) {
  let str = String(s).split('%')[0].toLowerCase();
  if (!str.includes(':')) return null;
  const dotted = str.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) { const o = dotted.slice(2).map(Number); if (o.some((x) => x > 255)) return null; str = dotted[1] + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16); }
  const halves = str.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [], tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) { const fill = 8 - head.length - tail.length; if (fill < 1) return null; groups = [...head, ...Array(fill).fill('0'), ...tail]; } else groups = head;
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}
function formatV6(n) {
  const g = []; for (let i = 7; i >= 0; i--) g.push(Number((n >> BigInt(i * 16)) & 0xffffn));
  let bs = -1, bl = 0;
  for (let i = 0; i < 8;) { if (g[i] !== 0) { i++; continue; } let j = i; while (j < 8 && g[j] === 0) j++; if (j - i > bl) { bs = i; bl = j - i; } i = j; }
  const h = (a) => a.map((x) => x.toString(16)).join(':');
  if (bl < 2) return h(g);
  return h(g.slice(0, bs)) + '::' + h(g.slice(bs + bl));
}
function parseV4Big(s) {
  const m = String(s).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const o = m.slice(1).map(Number); if (o.some((x) => x > 255)) return null;
  return o.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
}
const formatV4 = (n) => [24n, 16n, 8n, 0n].map((sh) => String((n >> sh) & 255n)).join('.');
const popcount = (n) => { let c = 0; while (n) { c += Number(n & 1n); n >>= 1n; } return c; };

/** A sorted, de-duplicated list of 'addr' and 'network/len' strings for the addresses of the interfaces that carry a public
 *  one (the egress proxy's own rule, classifyIp === 'public'; it refuses loopback, private, link-local, documentation and the
 *  rest). Private, link-local, loopback and documentation addresses and their prefixes are dropped: the proxy refuses them
 *  anyway, and they change on every container start (Docker bridge 172.x, the fe80 link-local of every veth), which would
 *  change the mm.hostnets label and force the proxy to be replaced, cutting live sessions. */
function hostNetworks(getInterfaces = os.networkInterfaces) {
  const out = new Set();
  const isPublic = (x) => classifyIp(x) === 'public';
  let ifs; try { ifs = getInterfaces() || {}; } catch { ifs = {}; }
  for (const list of Object.values(ifs)) {
    for (const e of Array.isArray(list) ? list : []) {
      if (!e || typeof e.address !== 'string') continue;
      const addr = e.address.split('%')[0];
      const v6 = addr.includes(':');
      const bits = v6 ? 128 : 32;
      const a = v6 ? parseV6Big(addr) : parseV4Big(addr);
      if (a === null || !isPublic(addr)) continue;
      out.add(addr);
      let len = null;
      const cm = typeof e.cidr === 'string' ? e.cidr.match(/\/(\d{1,3})$/) : null;
      if (cm) len = Number(cm[1]);
      else if (typeof e.netmask === 'string') { const m = v6 ? parseV6Big(e.netmask) : parseV4Big(e.netmask); if (m !== null) len = popcount(m); }
      if (len === null || !Number.isInteger(len) || len < 0 || len > bits) continue;
      const mask = len === 0 ? 0n : (((1n << BigInt(len)) - 1n) << BigInt(bits - len));
      const net = v6 ? formatV6(a & mask) : formatV4(a & mask);
      if (!isPublic(net)) continue;   // the network address of the prefix, by the same rule
      out.add(net + '/' + len);
    }
  }
  return [...out].sort();
}

const labelOf = (stdout, key) => { try { const m = JSON.parse(String(stdout || '').trim()); const v = m && typeof m === 'object' ? m[key] : ''; return typeof v === 'string' ? v.trim() : ''; } catch { return ''; } };
const must = (r, what) => { if (!r || r.code) throw new Error(`browser-box: could not ${what}: ` + String((r && r.stderr) || '').slice(0, 300)); };
const safeAgent = (a) => String(a || 'agent').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'agent';

function createBrowserBox({
  run = defaultRun, spawnFn = spawn, image = (process.env.HUB_BROWSER_IMAGE || '').trim() || IMAGE, dir = BOX_DIR, installTag = null, env = process.env, now = Date.now,
  hubPort = () => parseInt(process.env.PORT || String(DEFAULT_HUB_PORT), 10) || DEFAULT_HUB_PORT,
  uid = typeof process.getuid === 'function' ? process.getuid() : 1000, gid = typeof process.getgid === 'function' ? process.getgid() : 1000,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; }, clearTimer = clearTimeout,
  idleMs = IDLE_MS, capMs = CAP_MS, replyMs = REPLY_MS, limits = LIMITS,
  retryMs = 60 * 60 * 1000, buildTimeoutMs = 30 * 60 * 1000, log = (m) => console.log(m), mkdirp = (p) => fs.mkdirSync(p, { recursive: true }),
  randomId = () => crypto.randomBytes(3).toString('hex'),
  getInterfaces = os.networkInterfaces, hostNetsMs = 5 * 60 * 1000,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  const dockerEnv = dockerEnvFrom(env);
  const R = (args, o) => run(args, { ...(o || {}), env: dockerEnv });
  function assertLocalDocker() {
    if (dockerEnv.DOCKER_HOST && !String(dockerEnv.DOCKER_HOST).startsWith('unix://')) throw new Error(REMOTE_DOCKER);
    if (dockerEnv.DOCKER_CONTEXT && dockerEnv.DOCKER_CONTEXT !== 'default') throw new Error(REMOTE_DOCKER);
  }
  let tagValue = installTag;
  const tag = () => {
    if (tagValue) return tagValue;
    try { tagValue = require('../net/link-box').getLinkBox().installTag() || null; } catch { tagValue = null; }
    if (!tagValue) throw Object.assign(new Error('browser-box: the install identity is not available yet; try again shortly'), { deferred: true });
    return tagValue;
  };
  const names = () => ({ net: `mm-browser-net-${tag()}`, out: `mm-browser-out-${tag()}`, proxy: `mm-browser-proxy-${tag()}` });
  const hash = () => sourceHash(dir);

  // ── the image: present, labelled with the hash of what it was built from, built automatically ──
  let okAt = 0, okHash = null;
  const RECHECK_MS = 60 * 1000;
  /** True when Docker answers, the image is there and it was built from the current Dockerfile + driver + proxy. */
  async function available() {
    const want = hash();
    if (okHash === want && now() - okAt < RECHECK_MS) return true;
    try {
      const v = await R(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
      if (!v || v.code) return false;
      const r = await R(['image', 'inspect', '--format', '{{json .Config.Labels}}', image], { timeout: 15000 });
      if (!r || r.code) return false;
      if (labelOf(r.stdout, HASH_LABEL) !== want) return false;   // stale
      okHash = want; okAt = now(); return true;
    } catch { return false; }
  }
  function resetAvailable() { okAt = 0; okHash = null; }

  let building = null, failed = null;   // failed: { hash, at }
  async function buildOnce(reason) {
    try { assertLocalDocker(); } catch (e) { return { built: false, why: e.message }; }
    const want = hash();
    if (failed && failed.hash === want && now() - failed.at < retryMs) return { built: false, why: 'the last build of the browser box failed; it is tried again later' };
    const v = await R(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
    if (!v || v.code) return { built: false, why: 'Docker is not available on this computer' };
    const have = await R(['image', 'inspect', '--format', '{{json .Config.Labels}}', image], { timeout: 15000 });
    if (have && have.code === 0 && labelOf(have.stdout, HASH_LABEL) === want) return { built: false, why: 'the browser box image is already there', image };
    const r = await R(buildArgv({ image, hash: want, dir }), { timeout: buildTimeoutMs, maxBuffer: 16 * 1024 * 1024 });
    if (!r || r.code) {
      failed = { hash: want, at: now() };
      log(`[browser-box] the browser box image ${image} could not be built (${reason || 'start'}); it is tried again later.`);
      return { built: false, why: 'the build failed', image };
    }
    failed = null; resetAvailable();
    log(`[browser-box] built the browser box image ${image} (${reason || 'start'}).`);
    return { built: true, image };
  }
  /** Builds the image when it is missing or stale; one build at a time (callers share the promise); never throws. */
  function ensureImage({ reason } = {}) {
    if (building) return building;
    building = buildOnce(reason).catch(() => ({ built: false, why: 'the check failed' })).finally(() => { building = null; });
    return building;
  }

  // ── the networks and the proxy container ──
  const netArgv = () => { const n = names(); return [
    ['network', 'create', '--internal', '--label', 'mm.browserinfra=' + tag(), n.net],
    ['network', 'create', '--label', 'mm.browserinfra=' + tag(), n.out],
  ]; };
  const hostNetsHash = (list) => crypto.createHash('sha256').update(list.join(',')).digest('hex').slice(0, 16);
  function proxyArgv(list = hostNetworks(getInterfaces)) {
    const n = names();
    return ['run', '--name', n.proxy, '-d', '--init', '--restart', 'unless-stopped', '--network', n.out,
      '--user', '10001:10001', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--cpus', '0.5', '--memory', '256m', '--memory-swap', '256m', '--pids-limit', '128',
      '--label', 'mm.browserinfra=' + tag(), '--label', `${HASH_LABEL}=${hash()}`, '--label', 'mm.blockports=' + hubPort(), '--label', 'mm.hostnets=' + hostNetsHash(list),
      '-e', 'PROXY_PORT=' + PROXY_PORT, '-e', 'PROXY_HOST=0.0.0.0', '-e', 'BLOCK_PORTS=' + hubPort(), '-e', 'HOST_NETS=' + list.join(','),
      image, 'node', '/opt/browser-box/egress-proxy.js'];
  }
  const proxyConnectArgv = () => ['network', 'connect', names().net, names().proxy];
  async function checkNet(name, what, needInternal) {
    const r = await R(['network', 'inspect', '--format', '{{json .}}', name], { timeout: 15000 });
    if (!r || r.code !== 0) return false;
    let j = null;
    try { j = JSON.parse(String(r.stdout || '').trim()); } catch { j = null; }
    if (Array.isArray(j)) j = j[0];
    const ok = !!j && (!needInternal || j.Internal === true) && !!j.Labels && j.Labels['mm.browserinfra'] === tag();
    if (!ok) throw new Error(`browser-box: the ${what} "${name}" already exists but is not this install's sealed network (${needInternal ? 'it must be internal and carry this install\'s label' : 'it must carry this install\'s label'}); it was not used. Remove it and try again.`);
    return true;
  }
  let infraOk = 0;
  /** Create the two networks and start the proxy when they are not there yet (idempotent); existing ones are verified. A proxy built
   *  from an older image/proxy file is replaced (it is this install's own, by label). */
  async function ensureInfra() {
    assertLocalDocker();
    if (infraOk && now() - infraOk < 60000) return;
    const n = names();
    const [internal, out] = netArgv();
    if (!(await checkNet(n.net, 'browser network', true))) must(await R(internal, { timeout: 20000 }), 'create the browser network');
    if (!(await checkNet(n.out, 'proxy network', false))) must(await R(out, { timeout: 20000 }), 'create the proxy network');
    const r = await R(['inspect', '--format', '{{.State.Running}} {{index .Config.Labels "mm.browserinfra"}} {{index .Config.Labels "' + HASH_LABEL + '"}} {{index .Config.Labels "mm.blockports"}} {{index .Config.Labels "mm.hostnets"}}', n.proxy], { timeout: 15000 });
    const nets = hostNetworks(getInterfaces);
    if (!r || r.code !== 0) must(await R(proxyArgv(nets), { timeout: 60000 }), 'start the egress proxy');
    else {
      const [running, inst, h, bp, hn] = String(r.stdout).trim().split(/\s+/);
      if (inst !== tag()) throw new Error(`browser-box: the container "${n.proxy}" already exists but is not this install's proxy; it was not used. Remove it and try again.`);
      if (h !== hash() || bp !== String(hubPort()) || hn !== hostNetsHash(nets)) { /* an older proxy, one that blocks another hub port than this run's, or one that knows other host addresses */ must(await R(['rm', '-f', n.proxy], { timeout: 30000 }), 'replace the egress proxy'); must(await R(proxyArgv(nets), { timeout: 60000 }), 'start the egress proxy'); }
      else if (running !== 'true') must(await R(['start', n.proxy], { timeout: 30000 }), 'start the egress proxy');
    }
    const c = await R(proxyConnectArgv(), { timeout: 20000 });
    if (c && c.code && !/already exists|already connected|endpoint with name/i.test(String(c.stderr))) must(c, 'attach the proxy to the browser network');
    infraOk = now();
  }

  // While a session is live, the host's addresses are compared again every few minutes; a change replaces the proxy.
  let netsTimer = null, netsBusy = false;
  async function refreshHostNets() {
    if (netsBusy) return;
    netsBusy = true;
    try { infraOk = 0; await ensureInfra(); }
    catch (e) { try { log('[browser-box] could not refresh the egress proxy for changed host addresses: ' + String((e && e.message) || e).slice(0, 200)); } catch { /* ignore */ } }
    finally { netsBusy = false; }
  }
  function startNetsTimer() {
    if (netsTimer) return;
    netsTimer = setIntervalFn(() => { refreshHostNets(); }, hostNetsMs);
    if (netsTimer && netsTimer.unref) netsTimer.unref();
  }
  function stopNetsTimer() { if (netsTimer) { try { clearIntervalFn(netsTimer); } catch { /* ignore */ } netsTimer = null; } }

  // ── sessions ──
  /** The `docker run` argv of one session. outDir is the only mount. */
  function runArgs(name, outDir) {
    const n = names();
    const l = { ...LIMITS, ...limits };
    const own = `uid=${uid},gid=${gid}`;
    return ['run', '-i', '--rm', '--name', name, '--network', n.net,
      '--user', `${uid}:${gid}`,   // the hub's own non-root user: it can write /out (the agent's folder) and nothing else
      '--read-only', '--tmpfs', `/tmp:rw,size=${l.tmp},mode=1777`, '--tmpfs', `/home/browser:rw,size=${l.home},mode=0700,${own}`,
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', l.memory, '--memory-swap', l.memory, '--cpus', String(l.cpus), '--pids-limit', String(l.pids), '--shm-size', l.shm,
      '--label', 'mm.browser=1', '--label', 'mm.install=' + tag(),
      '-e', `BROWSER_PROXY=http://${n.proxy}:${PROXY_PORT}`, '-e', 'HOME=/home/browser',
      '--mount', `type=bind,source=${outDir},target=/out`,
      image, 'node', '/opt/browser-box/driver.js'];
  }

  const sessions = new Map();   // agent -> Promise<session> (one per agent)
  const live = new Set();       // container names

  // ── containers whose removal failed: kept and retried (5 s, 15 s, 60 s, then every 5 min) until Docker says they are gone ──
  const RETRY_DELAYS = [5000, 15000, 60000], RETRY_LAST = 5 * 60 * 1000;
  const pendingRm = new Map();   // container name or id -> { attempts, timer }
  const isGone = (r) => !!r && (r.code === 0 || /no such (container|object)/i.test(String(r.stderr || '')));
  async function tryRemove(name) {
    try {
      const r = await R(['rm', '-f', name], { timeout: 30000 });
      if (isGone(r)) return true;
      const i = await R(['inspect', '--format', '{{.Id}}', name], { timeout: 15000 });
      return !!i && i.code !== 0 && /no such (container|object)/i.test(String(i.stderr || ''));
    } catch { return false; }
  }
  function keepPending(name) {
    let p = pendingRm.get(name);
    if (!p) { p = { attempts: 0, timer: null }; pendingRm.set(name, p); }
    if (p.timer) return;
    const delay = p.attempts < RETRY_DELAYS.length ? RETRY_DELAYS[p.attempts] : RETRY_LAST;
    p.timer = setTimer(async () => {
      p.timer = null; p.attempts++;
      if (await tryRemove(name)) pendingRm.delete(name); else keepPending(name);
    }, delay);
    if (p.timer && p.timer.unref) p.timer.unref();
  }
  /** Removes a container; when Docker does not confirm it is gone it is kept in the pending set and retried. Never throws. */
  async function removeContainer(name) {
    const ok = await tryRemove(name);
    if (ok) { const p = pendingRm.get(name); if (p && p.timer) clearTimer(p.timer); pendingRm.delete(name); } else keepPending(name);
    return ok;
  }

  const LINK_ERR = 'The browser folder is a link; the browser will not start.';
  const isDirNoLink = (st) => st && st.isDirectory() && !st.isSymbolicLink();
  /** lstat one path (never following a link); a missing one is made with a plain one-level mkdir (0o700) and looked at again. */
  function ensureRealDir(p, { recursiveIfMissing = false } = {}) {
    let st;
    try { st = fs.lstatSync(p); }
    catch (e) {
      if (!e || e.code !== 'ENOENT') throw new Error(LINK_ERR);
      try { fs.mkdirSync(p, { mode: 0o700, recursive: recursiveIfMissing }); } catch (e2) { if (!e2 || e2.code !== 'EEXIST') throw new Error(LINK_ERR); }
      try { st = fs.lstatSync(p); } catch { throw new Error(LINK_ERR); }
    }
    if (!isDirNoLink(st)) throw new Error(LINK_ERR);
  }
  /** Every component from the agent's Files root down to browser/, browser/shots and browser/downloads is a real directory (no link,
   *  nothing followed); then browser/ is opened without following a link, is owned by this process, and resolves to itself. Synchronous,
   *  and called right before the container is started. Throws; nothing is created behind a link. */
  function verifyOutDir(root, outDir) {
    const want = path.resolve(outDir), base = path.resolve(root);
    const rel = path.relative(base, want);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(LINK_ERR);
    ensureRealDir(base, { recursiveIfMissing: true });
    let cur = base;
    for (const seg of [...rel.split(path.sep), null]) {
      if (seg !== null) { cur = path.join(cur, seg); ensureRealDir(cur); continue; }
      for (const sub of ['shots', 'downloads']) ensureRealDir(path.join(want, sub));
    }
    let fd = null;
    try {
      fd = fs.openSync(want, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      const st = fs.fstatSync(fd);
      if (!st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) throw new Error('not ours');
      if (fs.realpathSync(want) !== path.join(fs.realpathSync(base), rel)) throw new Error('not itself');   // folders above the Files root may be links on some installs; everything below it was checked link-free
    } catch { throw new Error(LINK_ERR); }
    finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  }

  function makeSession(agent, outDir, name) {
    const child = spawnFn('docker', runArgs(name, outDir), { env: dockerEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    live.add(name); startNetsTimer();
    let closed = false, nextId = 0, buf = '', idleT = null, capT = null, closing = null;
    const pending = new Map();   // id -> { resolve, timer }
    const exited = new Promise((r) => { child.once('exit', r); child.once('error', r); });
    const shotPath = (r) => (r && typeof r.screenshot === 'string' && /^[0-9]+\.png$/.test(r.screenshot) ? path.join(outDir, 'shots', r.screenshot) : null);

    function finish() {
      if (closed) return;
      closed = true; live.delete(name); if (!live.size) stopNetsTimer();
      if (idleT) clearTimer(idleT); if (capT) clearTimer(capT);
      for (const [, p] of pending) { clearTimer(p.timer); p.resolve({ ok: false, error: CLOSED }); }
      pending.clear();
      if (sessions.get(agent) && sessions.get(agent).__s === s) sessions.delete(agent);
    }
    child.once('exit', finish); child.once('error', finish);
    if (child.stdin && child.stdin.on) child.stdin.on('error', () => {});
    if (child.stderr && child.stderr.on) child.stderr.on('data', () => {});   // drained, never shown (page content must not leak into logs)
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.length > 8 * 1024 * 1024) buf = '';
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let r = null;
        try { r = JSON.parse(line); } catch { continue; }
        const p = r && pending.get(r.id);
        if (!p) continue;
        pending.delete(r.id); clearTimer(p.timer);
        p.resolve({ ...r, screenshot: shotPath(r) });
      }
    });
    const armIdle = () => { if (idleT) clearTimer(idleT); idleT = setTimer(() => { s.close(); }, idleMs); };
    // the 30-minute cap: the session is killed whatever the driver does (docker kill, then rm -f; a failed removal goes to pending)
    capT = setTimer(() => { s.hardKill(); }, capMs);
    armIdle();

    function send(cmd) {
      if (closed) return Promise.resolve({ ok: false, error: CLOSED });
      armIdle();
      return new Promise((resolve) => {
        const id = ++nextId;
        const timer = setTimer(() => { if (pending.delete(id)) { resolve({ ok: false, error: 'The browser did not answer in time.' }); } }, replyMs);
        pending.set(id, { resolve, timer });
        try { child.stdin.write(JSON.stringify({ id, ...cmd }) + '\n'); }
        catch { pending.delete(id); clearTimer(timer); finish(); resolve({ ok: false, error: CLOSED }); }
      }).then((r) => { if (!closed) armIdle(); return r; });
    }
    const s = {
      agent, name, outDir,
      get closed() { return closed; },
      get closing() { return !!closing; },   // close() (or hardKill) has started and is not done: treat it as unusable
      open: (url) => send({ cmd: 'open', url: String(url == null ? '' : url) }),
      click: (target) => send({ cmd: 'click', target: String(target == null ? '' : target) }),
      type: (target, text, opts) => send({ cmd: 'type', target: String(target == null ? '' : target), text: String(text == null ? '' : text), submit: !!(opts && opts.submit) }),
      scroll: (direction) => send({ cmd: 'scroll', direction: direction === 'up' ? 'up' : 'down' }),
      back: () => send({ cmd: 'back' }),
      screenshot: () => send({ cmd: 'screenshot' }),
      /** Ends the session: asks the driver to close, then removes the container if it is still there. Safe to call twice. */
      close() {
        if (closing) return closing;
        closing = (async () => {
          if (!closed) {
            try { child.stdin.write(JSON.stringify({ id: ++nextId, cmd: 'close' }) + '\n'); } catch { /* gone */ }
            await Promise.race([exited, new Promise((r) => setTimer(r, 5000))]);
          }
          if (!closed) await removeContainer(name);   // a failed removal is kept in the pending set and retried
          finish();
        })();
        return closing;
      },
      /** The cap: no polite wait. Asks the driver once, kills the container, removes it; always ends the session. */
      hardKill() {
        if (closing) return closing;
        closing = (async () => {
          if (!closed) {
            try { child.stdin.write(JSON.stringify({ id: ++nextId, cmd: 'close' }) + '\n'); } catch { /* gone */ }
            try { await R(['kill', name], { timeout: 15000 }); } catch { /* the rm -f below also kills */ }
            await removeContainer(name);
          }
          finish();
        })();
        return closing;
      },
    };
    return s;
  }

  /** The agent's browser session (started when there is none). outDir: absolute; gets shots/ and downloads/. A second call returns the same one. */
  function session(agent, { outDir, root } = {}) {
    const key = String(agent || '');
    const have = sessions.get(key);
    if (have) return have.then((s) => (s.closed || s.closing ? session(agent, { outDir, root }) : s));   // a closing session is not reusable
    const p = (async () => {
      assertLocalDocker();
      if (!outDir || !path.isAbsolute(outDir) || /[,\n\r]/.test(outDir)) throw new Error('browser-box: the output folder must be an absolute path');
      if (uid === 0) throw new Error('browser-box: it never runs as root');
      if (!(await available())) throw new Error('browser-box: Docker or the browser box image is not available on this computer');
      await ensureSwept();
      await ensureInfra();
      // right before the container: no link anywhere from the Files root to browser/{shots,downloads}; browser/ is ours (synchronous, no await after it)
      verifyOutDir(root && path.isAbsolute(root) ? root : path.dirname(outDir), outDir);
      const s = makeSession(key, outDir, `mm-browser-${safeAgent(agent)}-${randomId()}`);
      return s;
    })();
    p.__s = null;
    sessions.set(key, p);
    p.then((s) => { p.__s = s; }, () => { if (sessions.get(key) === p) sessions.delete(key); });
    return p;
  }
  async function closeFor(agent) {
    const k = String(agent || '');
    const p = sessions.get(k);
    if (!p) return false;
    // the map entry goes FIRST (synchronously, only when it is still this promise): a new turn that starts while the
    // session is still closing must get a fresh session, not the closing one
    if (sessions.get(k) === p) sessions.delete(k);
    try { await (await p).close(); } catch { /* never started */ }
    return true;
  }
  async function closeAll() { await Promise.all([...sessions.keys()].map((a) => closeFor(a))); }

  /** First use: this install's leftover session containers (a crash) are removed. */
  async function sweep() {
    const l = await R(['ps', '-a', '--filter', 'label=mm.browser=1', '--filter', 'label=mm.install=' + tag(), '-q'], { timeout: 15000 });
    if (!l || l.code) throw new Error('browser-box: could not list the sessions: ' + String((l && l.stderr) || '').slice(0, 300));
    let removed = 0, failed = 0;
    for (const c of String(l.stdout).split('\n').map((x) => x.trim()).filter((x) => /^[a-f0-9]{6,64}$/.test(x))) {
      if (await removeContainer(c)) removed++; else failed++;   // one that cannot be removed now is retried by the pending set
    }
    return { removed, failed };
  }
  let sweptOk = false, sweeping = null;
  function ensureSwept() {
    if (sweptOk) return Promise.resolve();
    if (!sweeping) sweeping = sweep().then((r) => { if (r.failed) throw new Error('The browser box could not be cleaned up; try again shortly.'); sweptOk = true; }).finally(() => { sweeping = null; });
    return sweeping;
  }
  function removeLiveSync() { for (const n of new Set([...live, ...pendingRm.keys()])) { try { spawnSync('docker', ['rm', '-f', n], { timeout: 15000, stdio: 'ignore', env: dockerEnv }); } catch { /* best effort */ } live.delete(n); } stopNetsTimer(); }

  return { hostNetworks: () => hostNetworks(getInterfaces), refreshHostNets, available, resetAvailable, ensureImage, ensureInfra, ensureSwept, sweep, session, closeFor, closeAll, runArgs, proxyArgv, netArgv, proxyConnectArgv, buildArgv: (o) => buildArgv({ image, dir, ...(o || {}) }), removeLiveSync, liveNames: () => [...live], _pending: () => [...pendingRm.keys()], names, sourceHash: hash, dockerEnv: () => ({ ...dockerEnv }), get image() { return image; } };
}

let singleton = null, exitHooked = false;
function getBrowserBox() {
  if (singleton) return singleton;
  singleton = createBrowserBox();
  if (!exitHooked) { exitHooked = true; process.on('exit', () => { try { singleton && singleton.removeLiveSync(); } catch { /* ignore */ } }); }
  return singleton;
}
/** Fire and forget: builds the image when missing or stale -> Promise<{ built, why? }>, never rejects. */
function ensureBrowserBoxImage(o) {
  try { return getBrowserBox().ensureImage(o || {}); } catch { return Promise.resolve({ built: false, why: 'the check failed' }); }
}

/** Granted agents (agents.json `browser: true`) and Docker answering -> the image is built when missing/stale, then the networks and proxy are made.
 *  Never when no agent has the grant. Never throws. -> { started, why? } */
async function ensureForGrants({ agents, box, reason } = {}) {
  try {
    let list = agents;
    if (!list) list = require('../agents').getAgentsSync();
    if (!Array.isArray(list) || !list.some((a) => a && a.browser === true)) return { started: false, why: 'no agent has the browser' };
    const b = box || getBrowserBox();
    const r = await b.ensureImage({ reason: reason || 'start' });
    if ((r && r.built) || (await b.available())) {
      try { await b.ensureSwept(); } catch { /* leftovers that could not be removed are retried; the next session() tries the sweep again */ }
      await b.ensureInfra(); return { started: true, built: !!r.built }; }
    return { started: false, why: (r && r.why) || 'the image is not there' };
  } catch (e) { return { started: false, why: 'the check failed' }; }
}

module.exports = { hostNetworks, ensureForGrants, createBrowserBox, getBrowserBox, ensureBrowserBoxImage, buildArgv, sourceHash, PLAYWRIGHT_VERSION, IMAGE, HASH_LABEL, CLOSED, IDLE_MS, CAP_MS, PROXY_PORT, REMOTE_DOCKER };
