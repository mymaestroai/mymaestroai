'use strict';
// One fresh Docker container per work TASK (never reused). It has no network, no capabilities, a read-only root, a size-capped
// tmpfs /work and /tmp, and at most one mount: a read-only copy of the shared knowledge (/knowledge). No host folder is
// mounted read-write.
//
//   const box = createLinkBox({ run, image, hubHome, now, getLimits });
//   await box.available();                                   // docker present and the sandbox image present
//   const { name } = await box.startTask(linkId, taskTag, { knowledgeDir });   // name: mm-link-<linkId>-<taskTag>
//   await box.exec(name, ['sh', '-c', '...'], { input, timeoutMs });            // -> { stdout, stderr, code }
//       a command that runs out of time or prints more than 4 MB is killed in the box (its own process group, see lib/box-exec.js):
//       -> { stdout, stderr, code: null, timedOut: true, timeoutMs, killed } or { ..., overflow: true, killed }; killed is true
//       only when the box confirmed it
//   await box.endTask(name);                                 // docker rm -f, verified gone; throws on failure
//   await box.removeLink(linkId); await box.sweepAll();      // every container labelled for a link / for any link

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawnSync } = require('child_process');
const { IMAGE } = require('../sandbox');
const { TIMEOUT_GRACE_MS, execFiles, wrapScript, killScript, fromExecFile, runBoxed } = require('../box-exec');
const { HUB_HOME } = require('../hub-home');

const ID_RE = /^[a-z0-9-]{6,64}$/;
const TAG_RE = /^[a-z0-9]{8,16}$/;
const INSTALL_RE = /^[0-9a-f]{8}$/;
const NAME_RE = /^mm-link-[0-9a-f]{8}-[a-z0-9-]{6,64}-[a-z0-9]{8,16}$/;   // mm-link-<installTag>-<linkId>-<task>
const PENDING_FIRST_MS = 30 * 1000;
const PENDING_MAX_MS = 10 * 60 * 1000;
const DEFAULT_LIMITS = { cpus: 2, memMb: 3072, pids: 256, workMb: 1024 };
const MAX_OUT = 4 * 1024 * 1024;

// The docker CLI. Always resolves { stdout, stderr, code, overflow } (code 0 on success), like a shell would report it.
// code: the exit number; null when the output went over maxBuffer (overflow: true); 124 when execFile ended the client at its
// timeout, 127 for any other failure (docker missing). stderr says why when the client printed nothing itself.
function defaultRun(args, opts = {}) {
  return new Promise((resolve) => {
    // a test must never reach this computer's real Docker
    if (process.env.NODE_TEST_CONTEXT && process.env.MM_TEST_REAL_DOCKER !== '1') return resolve({ stdout: '', stderr: 'A test tried to use the real Docker: give createLinkBox a run stand-in.', code: 127, overflow: false });
    const child = execFile('docker', args, { timeout: opts.timeout || 60000, maxBuffer: MAX_OUT, env: { PATH: process.env.PATH, HOME: process.env.HOME } }, (err, stdout, stderr) => {
      const r = fromExecFile(err, stdout, stderr);
      const code = r.overflow ? null : (typeof r.code === 'number' ? r.code : (err && err.killed ? 124 : 127));
      resolve({ stdout: r.stdout, stderr: r.stderr || r.error, code, overflow: r.overflow });
    });
    if (opts.input != null && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(opts.input); }
    else if (child.stdin) child.stdin.end();
  });
}

function createLinkBox({ run = defaultRun, image = IMAGE, hubHome = HUB_HOME, now = Date.now, getLimits = () => null, sweepOnFirstUse = false, installTag = null, setTimer = setTimeout, timeoutGraceMs = TIMEOUT_GRACE_MS } = {}) {
  let dockerOk = null;
  const live = new Set();   // names of the containers this process started and has not ended

  const checkId = (id) => {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('link-box: bad link id');
    return id;
  };
  const checkTag = (t) => {
    if (typeof t !== 'string' || !TAG_RE.test(t)) throw new Error('link-box: bad task tag');
    return t;
  };
  const checkName = (n) => {
    const t = instTag();
    if (!t) throw deferredError();
    if (typeof n !== 'string' || !NAME_RE.test(n) || !n.startsWith(`mm-link-${t}-`)) throw new Error('link-box: bad box name');
    return n;
  };
  /** The task tag (12 chars of [a-z0-9]) derived from a task id. */
  const tagOf = (taskId) => crypto.createHash('sha256').update(String(taskId == null ? '' : taskId)).digest('hex').slice(0, 12);
  // 8 hex characters: sha256(net identity install id + '\n' + realpath(hub home)). Two installs restored from one backup differ by
  // their home. Containers of another install on the same Docker are never listed, swept or removed by this one.
  // When either part cannot be established the tag is null: sweeps and removals are deferred and there is no fallback tag.
  let installTagValue = installTag;
  const deferredError = () => Object.assign(new Error('link-box: the install identity is not available yet; try again shortly'), { deferred: true });
  const instTag = () => {
    if (installTagValue) return installTagValue;
    let install = null, real = null;
    try { install = require('./identity').createIdentity({ dataDir: path.join(hubHome, 'data') }).current().install; } catch { install = null; }
    try { real = fs.realpathSync(hubHome); } catch { real = null; }
    if (!install || !real) return null;
    installTagValue = crypto.createHash('sha256').update(String(install) + '\n' + String(real)).digest('hex').slice(0, 8);
    return installTagValue;
  };
  const nameOf = (id, tag) => { const t = instTag(); if (!t) throw deferredError(); return `mm-link-${t}-${checkId(id)}-${checkTag(tag)}`; };
  const mine = (n) => { const t = instTag(); return !!t && typeof n === 'string' && NAME_RE.test(n) && n.startsWith(`mm-link-${t}-`); };
  const pendingFile = () => path.join(hubHome, 'data', 'net', 'link-box-pending.json');
  const linkRoot = (id) => path.join(hubHome, 'data', 'net', 'links', id);

  async function available() {
    if (dockerOk === true) return true;
    try {
      const v = await run(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
      if (v && v.code) throw new Error('no docker');
      const r = await run(['image', 'inspect', image], { timeout: 15000 });
      if (r && r.code) throw new Error('no image');
      dockerOk = true; return true;
    } catch { dockerOk = false; return false; }
  }

  function limitsFor(id) {
    let l = null;
    try { l = getLimits(id); } catch {}
    l = { ...DEFAULT_LIMITS, ...(l || {}) };
    const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
    const hostCpus = Math.max(1, (os.cpus() || []).length || 1);
    const hostMemMb = Math.max(64, Math.floor(os.totalmem() / 1024 / 1024 / 2));
    const memMb = Math.min(Math.floor(num(l.memMb, DEFAULT_LIMITS.memMb)), hostMemMb);
    // /work is a tmpfs inside the container, so it counts against the memory: leave at least 512 MB for the processes
    const workMb = Math.min(Math.floor(num(l.workMb, DEFAULT_LIMITS.workMb)), memMb - 512);
    return {
      cpus: Math.min(num(l.cpus, DEFAULT_LIMITS.cpus), hostCpus),
      memMb, workMb,
      pids: Math.min(Math.floor(num(l.pids, DEFAULT_LIMITS.pids)), 4096),
    };
  }

  // The only host mount there can be: the task's read-only knowledge copy under this link's folder.
  function mountsFor(id, knowledgeDir) {
    const mounts = [];
    if (knowledgeDir != null) {
      const k = path.resolve(String(knowledgeDir));
      const base = linkRoot(id) + path.sep;
      if (!k.startsWith(base) || !/^knowledge-[A-Za-z0-9._-]+$/.test(k.slice(base.length))) throw new Error('link-box: the knowledge folder must be data/net/links/<id>/knowledge-*');
      mounts.push({ src: k, dst: '/knowledge', mode: 'ro' });
    }
    for (const m of mounts) if (m.mode !== 'ro' || m.dst !== '/knowledge') throw new Error('link-box: refusing an unexpected mount');
    return mounts;
  }

  function runArgs(id, tag, mounts) {
    const l = limitsFor(id);
    if (!(l.workMb >= 16)) throw new Error('link-box: not enough memory for a work box');
    const a = [
      'run', '--name', nameOf(id, tag), '-d', '--init', '--network', 'none',
      '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--read-only', '--tmpfs', '/tmp:rw,size=256m,mode=1777', '--tmpfs', `/work:rw,size=${l.workMb}m,mode=1777`,
      '--cpus', String(l.cpus), '--memory', l.memMb + 'm', '--memory-swap', l.memMb + 'm', '--pids-limit', String(l.pids),
      '--label', 'mm.link=' + id, '--label', 'mm.install=' + instTag(), '--label', 'mm.task=' + tag,
    ];
    for (const m of mounts) a.push('-v', `${m.src}:${m.dst}:${m.mode}`);
    a.push(image, 'sleep', 'infinity');
    return a;
  }

  // The link folder is private to the hub (0700) and holds only the knowledge copies. It may not be a symlink.
  function ensureRoot(id) {
    const root = linkRoot(id);
    fs.mkdirSync(path.dirname(root), { recursive: true });
    let st = null;
    try { st = fs.lstatSync(root); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error('link-box: refusing a link folder that is not a plain folder');
    if (!st) fs.mkdirSync(root, { mode: 0o700 });
    fs.chmodSync(root, 0o700);
  }

  // docker rm -f <ref>, the exit code checked, then docker inspect to see it is gone. Throws when it is not.
  async function rmChecked(ref) {
    const r = await run(['rm', '-f', ref], { timeout: 30000 });
    if (!r || r.code) throw new Error('link-box: could not remove the box: ' + String((r && r.stderr) || '').slice(0, 300));
    const g = await isGone(ref);
    if (g === false) throw new Error('link-box: the box is still there after it was removed');
    if (g !== true) throw new Error('link-box: it could not be confirmed that the box is gone');   // null: not confirmed, the caller keeps it pending
  }

  // ── names whose removal failed twice: kept on disk and retried until docker confirms they are gone ──
  const pending = new Set();
  let pendingLoaded = false, pendingTimer = null, pendingDelay = PENDING_FIRST_MS;
  function loadPending() {
    if (pendingLoaded) return;
    pendingLoaded = true;
    try {
      const j = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'));
      for (const n of Array.isArray(j && j.names) ? j.names : []) if (mine(n)) pending.add(n);
    } catch { /* none yet */ }
    if (pending.size) schedulePending();
  }
  function savePending() {
    const f = pendingFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ names: [...pending] }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  }
  // true: docker says there is no such container; false: it is there; null: unknown (timeout, daemon error): keep it pending
  const isGone = async (name) => {
    let i = null;
    try { i = await run(['inspect', '--format', '{{.Id}}', name], { timeout: 15000 }); } catch { return null; }
    if (!i) return null;
    if (i.code === 0) return false;
    return /no such (object|container)/i.test(String(i.stderr || '')) ? true : null;
  };
  const unknownNames = new Set();   // names the last settle could not judge
  const settling = new Map();       // name -> the settle in flight: one settle at a time per name
  // true when the named box is gone now (it is then dropped from the pending set), false when it is still there, null when unknown
  function settlePending(name) {
    if (settling.has(name)) return settling.get(name);
    const p = (async () => {
      let gone = null;
      try { gone = await isGone(name); } catch { gone = null; }
      if (gone === false) { try { await rmChecked(name); gone = await isGone(name); } catch { gone = false; } }
      if (gone === true) { pending.delete(name); live.delete(name); unknownNames.delete(name); try { savePending(); } catch { /* retried with the next change */ } }
      else if (gone === null) unknownNames.add(name); else unknownNames.delete(name);
      return gone;
    })().finally(() => { settling.delete(name); });
    settling.set(name, p);
    return p;
  }
  function schedulePending() {
    if (pendingTimer || !pending.size) return;
    pendingTimer = setTimer(async () => {
      pendingTimer = null;
      for (const n of [...pending]) await settlePending(n);
      if (pending.size) { pendingDelay = Math.min(pendingDelay * 2, PENDING_MAX_MS); schedulePending(); } else pendingDelay = PENDING_FIRST_MS;
    }, pendingDelay);
    if (pendingTimer && pendingTimer.unref) pendingTimer.unref();
  }
  /** A box that could not be removed stays on the list (data/net/link-box-pending.json) and is retried with a growing delay. */
  function keepPending(name) {
    loadPending();
    if (!mine(name)) return;
    pending.add(name);
    try { savePending(); } catch (e) { console.error('[net] link-box pending list could not be saved:', e.message); }
    schedulePending();
  }
  const pendingNames = () => { loadPending(); return [...pending]; };

  // One shared sweep promise per box instance, reset only after a failure (unknown names are retried later and do not count).
  let swept = null;
  function ensureSwept() {
    if (swept) return swept;
    const p = sweepAll().catch(() => ({ removed: 0, failed: 1 })).then((r) => { if (!r || r.failed || r.unknown) { if (swept === p) swept = null; } return r; });
    swept = p;
    return p;
  }
  /** The boot sweep: when it fails, is deferred or leaves unknown names, the shared sweep is retried (30 s, doubling to 10 min) until it is clean. */
  let sweepRetryTimer = null, sweepRetryDelay = PENDING_FIRST_MS;
  async function ensureSweptWithRetry() {
    const r = await ensureSwept();
    if (r && !r.failed && !r.unknown && !r.deferred) { sweepRetryDelay = PENDING_FIRST_MS; return r; }
    if (!sweepRetryTimer) {
      sweepRetryTimer = setTimer(async () => {
        sweepRetryTimer = null;
        sweepRetryDelay = Math.min(sweepRetryDelay * 2, PENDING_MAX_MS);
        await ensureSweptWithRetry().catch(() => {});
      }, sweepRetryDelay);
      if (sweepRetryTimer && sweepRetryTimer.unref) sweepRetryTimer.unref();
    }
    return r;
  }
  async function startTask(linkId, taskTag, { knowledgeDir } = {}) {
    checkId(linkId); checkTag(taskTag);
    const name = nameOf(linkId, taskTag);
    const mounts = mountsFor(linkId, knowledgeDir);
    loadPending();
    if (sweepOnFirstUse) {   // leftovers of a crash go before the first task
      const r = await ensureSwept();
      const t = instTag();
      const mineUnknown = t && [...unknownNames].some((n) => n.startsWith(`mm-link-${t}-${linkId}-`));
      if (!r || r.failed || mineUnknown) throw new Error('Work boxes from an earlier run could not be cleaned up; try again shortly.');
    }
    {   // a box of an earlier task on this exact link that is not confirmed gone yet: wait for its removal
      const t = instTag();
      if (t && [...pending].some((n) => n.startsWith(`mm-link-${t}-${linkId}-`))) throw new Error('Work boxes from an earlier task on this link are still being cleaned up; try again shortly.');
    }
    ensureRoot(linkId);
    const have = await run(['inspect', '--format', '{{.Id}}', name], { timeout: 15000 });
    if (have && have.code === 0) await rmChecked(name);   // always fresh: a box of this name is removed first
    const r = await run(runArgs(linkId, taskTag, mounts), { timeout: 60000 });
    if (r.code) throw new Error('link-box: could not create the box: ' + String(r.stderr).slice(0, 300));
    live.add(name);
    return { name };
  }

  // The command leads its own process group in the box (see lib/box-exec.js). At the time limit, or when it prints more than the
  // client keeps, that group is killed in the box: ending the local docker client alone would leave it running.
  async function exec(name, argv, { input, timeoutMs = 60000 } = {}) {
    checkName(name);
    if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== 'string' || x.includes('\0'))) throw new Error('link-box: bad command');
    const files = execFiles();
    const args = ['exec', '-i', '-u', '10001:10001', '-w', '/work', name, 'setsid', '-w', 'bash', '-c', wrapScript(files, '"$@"'), 'hub', ...argv];
    let thrown = null;
    const start = async (clientTimeout) => {
      try {
        const r = await run(args, { timeout: clientTimeout, input }) || {};
        return { stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), code: r.overflow ? null : (r.code == null ? 0 : r.code), error: '', overflow: !!r.overflow };
      } catch (e) { thrown = e || new Error('link-box: the command could not run'); return { stdout: '', stderr: '', code: 0, error: '', overflow: false }; }
    };
    const kill = async () => {
      const k = await run(['exec', '-u', '10001:10001', name, 'bash', '-c', killScript(files)], { timeout: 15000 });
      return k && k.stdout;
    };
    const r = await runBoxed({ start, kill, timeoutMs, graceMs: timeoutGraceMs });
    if (thrown) throw thrown;
    const base = { stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
    if (r.timedOut) return { ...base, code: null, timedOut: true, killed: !!r.killed, timeoutMs };
    if (r.overflow) return { ...base, code: null, overflow: true, killed: !!r.killed };
    return { ...base, code: r.code == null ? 0 : r.code };
  }

  async function endTask(name) {
    checkName(name);
    await rmChecked(name);
    live.delete(name);
  }

  async function containersOf(filters) {
    const r = await run(['ps', '-a', ...[].concat(filters).flatMap((f) => ['--filter', f]), '-q'], { timeout: 15000 });
    if (!r || r.code) throw new Error('link-box: could not list the boxes: ' + String((r && r.stderr) || '').slice(0, 300));
    return String(r.stdout).split('\n').map(s => s.trim()).filter(s => /^[a-f0-9]{6,64}$/.test(s));
  }
  /** Every container labelled for this link, removed and checked one by one. Throws when any could not be removed. */
  async function removeLink(linkId) {
    checkId(linkId);
    const t = instTag();
    if (!t) throw deferredError();
    const errs = [];
    for (const c of await containersOf(['label=mm.link=' + linkId, 'label=mm.install=' + t])) { try { await rmChecked(c); } catch (e) { errs.push(e.message); } }
    for (const n of [...live]) if (n.startsWith(`mm-link-${t}-${linkId}-`)) live.delete(n);
    for (const n of pendingNames()) if (n.startsWith(`mm-link-${t}-${linkId}-`)) { if ((await settlePending(n)) !== true) errs.push('link-box: a box is still there'); }
    if (errs.length) throw new Error(errs[0]);
  }
  /** At the hub's start: every container labelled mm.link is a leftover of a crash. -> { removed, failed } */
  let bootIds = null;   // the container ids the first successful listing found and still has to remove
  async function sweepAll() {
    const t = instTag();
    if (!t) return { removed: 0, failed: 1, deferred: true };   // no install tag: never fall back to another one
    let removed = 0, failed = 0, unknown = 0;
    // The first successful listing is latched: a retry acts only on what that listing found (plus the pending names), never on a
    // fresh listing, which could hold a container of another link started meanwhile.
    if (!bootIds) bootIds = new Set(await containersOf(['label=mm.link', 'label=mm.install=' + t]));
    for (const c of [...bootIds]) { try { await rmChecked(c); bootIds.delete(c); removed++; } catch { failed++; } }
    for (const n of pendingNames()) {   // the names an earlier run could not remove, even when the label listing missed them
      if (live.has(n)) continue;   // started by this process: never swept
      const g = await settlePending(n);
      if (g === null) unknown++; else if (!g) failed++;
    }
    return unknown ? { removed, failed, unknown } : { removed, failed };
  }
  /** Hub shutdown: remove what this process still has running, synchronously (an exit hook cannot wait). */
  function removeLiveSync() {
    for (const n of [...live]) { try { spawnSync('docker', ['rm', '-f', n], { timeout: 15000, stdio: 'ignore' }); } catch { /* best effort */ } live.delete(n); }
  }

  return { available, startTask, exec, endTask, keepPending, pendingNames, removeLink, sweepAll, ensureSwept, ensureSweptWithRetry, installTag: instTag, removeLiveSync, nameOf, tagOf, limitsFor, liveNames: () => [...live], IMAGE: image };
}

let singleton = null;
let exitHooked = false;
function getLinkBox() {
  if (singleton) return singleton;
  singleton = createLinkBox({ sweepOnFirstUse: !process.env.NODE_TEST_CONTEXT || process.env.MM_TEST_REAL_DOCKER === '1' });
  if (!exitHooked) { exitHooked = true; process.on('exit', () => { try { singleton && singleton.removeLiveSync(); } catch { /* ignore */ } }); }
  return singleton;
}

module.exports = { createLinkBox, getLinkBox, ID_RE, TAG_RE, NAME_RE, DEFAULT_LIMITS };
