'use strict';
// One fresh Docker container per work TASK (never reused). It has no network, no capabilities, a read-only root, a size-capped
// tmpfs /work and /tmp, and at most one mount: a read-only copy of the shared knowledge (/knowledge). No host folder is
// mounted read-write.
//
//   const box = createLinkBox({ run, image, hubHome, now, getLimits });
//   await box.available();                                   // docker present and the sandbox image present
//   const { name } = await box.startTask(linkId, taskTag, { knowledgeDir });   // name: mm-link-<linkId>-<taskTag>
//   await box.exec(name, ['sh', '-c', '...'], { input, timeoutMs });            // -> { stdout, stderr, code }
//   await box.endTask(name);                                 // docker rm -f, verified gone; throws on failure
//   await box.removeLink(linkId); await box.sweepAll();      // every container labelled for a link / for any link

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawnSync } = require('child_process');
const { IMAGE } = require('../sandbox');
const { HUB_HOME } = require('../hub-home');

const ID_RE = /^[a-z0-9-]{6,64}$/;
const TAG_RE = /^[a-z0-9]{8,16}$/;
const NAME_RE = /^mm-link-[a-z0-9-]{6,64}-[a-z0-9]{8,16}$/;
const DEFAULT_LIMITS = { cpus: 2, memMb: 3072, pids: 256, workMb: 1024 };
const MAX_OUT = 4 * 1024 * 1024;

// The docker CLI. Always resolves { stdout, stderr, code } (code 0 on success), like a shell would report it.
function defaultRun(args, opts = {}) {
  return new Promise((resolve) => {
    // a test must never reach this computer's real Docker
    if (process.env.NODE_TEST_CONTEXT && process.env.MM_TEST_REAL_DOCKER !== '1') return resolve({ stdout: '', stderr: 'A test tried to use the real Docker: give createLinkBox a run stand-in.', code: 127 });
    const child = execFile('docker', args, { timeout: opts.timeout || 60000, maxBuffer: MAX_OUT, env: { PATH: process.env.PATH, HOME: process.env.HOME } }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : (err.killed ? 124 : 127)) : 0;
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || (err && !stderr ? err.message : '') || ''), code });
    });
    if (opts.input != null && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(opts.input); }
    else if (child.stdin) child.stdin.end();
  });
}

function createLinkBox({ run = defaultRun, image = IMAGE, hubHome = HUB_HOME, now = Date.now, getLimits = () => null, sweepOnFirstUse = false } = {}) {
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
    if (typeof n !== 'string' || !NAME_RE.test(n)) throw new Error('link-box: bad box name');
    return n;
  };
  /** The task tag (12 chars of [a-z0-9]) derived from a task id. */
  const tagOf = (taskId) => crypto.createHash('sha256').update(String(taskId == null ? '' : taskId)).digest('hex').slice(0, 12);
  const nameOf = (id, tag) => `mm-link-${checkId(id)}-${checkTag(tag)}`;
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
      '--label', 'mm.link=' + id, '--label', 'mm.task=' + tag,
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
    const i = await run(['inspect', '--format', '{{.Id}}', ref], { timeout: 15000 });
    if (i && i.code === 0) throw new Error('link-box: the box is still there after it was removed');
  }

  let swept = null;
  async function startTask(linkId, taskTag, { knowledgeDir } = {}) {
    checkId(linkId); checkTag(taskTag);
    const name = nameOf(linkId, taskTag);
    const mounts = mountsFor(linkId, knowledgeDir);
    if (sweepOnFirstUse) { if (!swept) swept = sweepAll().catch(() => ({ removed: 0, failed: 1 })); await swept; }   // leftovers of a crash go before the first task
    ensureRoot(linkId);
    const have = await run(['inspect', '--format', '{{.Id}}', name], { timeout: 15000 });
    if (have && have.code === 0) await rmChecked(name);   // always fresh: a box of this name is removed first
    const r = await run(runArgs(linkId, taskTag, mounts), { timeout: 60000 });
    if (r.code) throw new Error('link-box: could not create the box: ' + String(r.stderr).slice(0, 300));
    live.add(name);
    return { name };
  }

  async function exec(name, argv, { input, timeoutMs = 60000 } = {}) {
    checkName(name);
    if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== 'string' || x.includes('\0'))) throw new Error('link-box: bad command');
    const args = ['exec', '-i', '-u', '10001:10001', '-w', '/work', name, ...argv];
    const r = await run(args, { timeout: timeoutMs, input });
    return { stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), code: r.code == null ? 0 : r.code };
  }

  async function endTask(name) {
    checkName(name);
    await rmChecked(name);
    live.delete(name);
  }

  async function containersOf(filter) {
    const r = await run(['ps', '-a', '--filter', filter, '-q'], { timeout: 15000 });
    if (!r || r.code) throw new Error('link-box: could not list the boxes: ' + String((r && r.stderr) || '').slice(0, 300));
    return String(r.stdout).split('\n').map(s => s.trim()).filter(s => /^[a-f0-9]{6,64}$/.test(s));
  }
  /** Every container labelled for this link, removed and checked one by one. Throws when any could not be removed. */
  async function removeLink(linkId) {
    checkId(linkId);
    const errs = [];
    for (const c of await containersOf('label=mm.link=' + linkId)) { try { await rmChecked(c); } catch (e) { errs.push(e.message); } }
    for (const n of [...live]) if (n.startsWith(`mm-link-${linkId}-`)) live.delete(n);
    if (errs.length) throw new Error(errs[0]);
  }
  /** At the hub's start: every container labelled mm.link is a leftover of a crash. -> { removed, failed } */
  async function sweepAll() {
    let removed = 0, failed = 0;
    for (const c of await containersOf('label=mm.link')) { try { await rmChecked(c); removed++; } catch { failed++; } }
    live.clear();
    return { removed, failed };
  }
  /** Hub shutdown: remove what this process still has running, synchronously (an exit hook cannot wait). */
  function removeLiveSync() {
    for (const n of [...live]) { try { spawnSync('docker', ['rm', '-f', n], { timeout: 15000, stdio: 'ignore' }); } catch { /* best effort */ } live.delete(n); }
  }

  return { available, startTask, exec, endTask, removeLink, sweepAll, removeLiveSync, nameOf, tagOf, limitsFor, liveNames: () => [...live], IMAGE: image };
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
