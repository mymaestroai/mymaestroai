'use strict';
// One Docker box per link: the place where a linked agent's "work" tasks run. The box has no network, no
// capabilities, a read-only root, and exactly two mounts: the link's own files folder (/work) and, for the
// task at hand, a read-only copy of the shared knowledge (/knowledge). Nothing else from the host is mounted.
//
//   const box = createLinkBox({ run, image, hubHome, now, getLimits });
//   await box.available();                                   // docker present and the sandbox image present
//   await box.ensure(linkId, { knowledgeDir });              // create or start -> { name }
//   await box.exec(linkId, ['sh', '-c', '...'], { input, timeoutMs, cwd });   // -> { stdout, stderr, code }
//   await box.stop(linkId); await box.remove(linkId); await box.sweepIdle(ms);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { IMAGE } = require('../sandbox');
const { HUB_HOME } = require('../hub-home');

const ID_RE = /^[a-z0-9-]{6,64}$/;
const DEFAULT_LIMITS = { cpus: 2, memMb: 2048, pids: 256 };
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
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

function createLinkBox({ run = defaultRun, image = IMAGE, hubHome = HUB_HOME, now = Date.now, getLimits = () => null } = {}) {
  let dockerOk = null;
  const lastUse = new Map();   // linkId -> ms of the last ensure/exec

  const checkId = (id) => {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('link-box: bad link id');
    return id;
  };
  const nameOf = (id) => 'mm-link-' + checkId(id);
  const linkRoot = (id) => path.join(hubHome, 'data', 'net', 'links', id);
  const filesDir = (id) => path.join(linkRoot(id), 'files');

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
    return {
      cpus: Math.min(num(l.cpus, DEFAULT_LIMITS.cpus), hostCpus),
      memMb: Math.min(Math.floor(num(l.memMb, DEFAULT_LIMITS.memMb)), hostMemMb),
      pids: Math.min(Math.floor(num(l.pids, DEFAULT_LIMITS.pids)), 4096),
    };
  }

  // Every -v source must be the link's files folder or the given knowledge folder under this link: nothing else.
  function mountsFor(id, knowledgeDir) {
    const files = filesDir(id);
    const mounts = [{ src: files, dst: '/work', mode: 'rw' }];
    if (knowledgeDir != null) {
      const k = path.resolve(String(knowledgeDir));
      const base = linkRoot(id) + path.sep;
      if (!k.startsWith(base) || !/^knowledge-[A-Za-z0-9._-]+$/.test(k.slice(base.length))) throw new Error('link-box: the knowledge folder must be data/net/links/<id>/knowledge-*');
      mounts.push({ src: k, dst: '/knowledge', mode: 'ro' });
    }
    for (const m of mounts) {
      if (m.src !== files && !(knowledgeDir != null && m.src === path.resolve(String(knowledgeDir)))) throw new Error('link-box: refusing an unexpected mount');
    }
    return mounts;
  }

  function runArgs(id, mounts) {
    const l = limitsFor(id);
    const a = [
      'run', '--name', nameOf(id), '-d', '--init', '--network', 'none',
      '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--read-only', '--tmpfs', '/tmp:rw,size=256m,mode=1777',
      '--cpus', String(l.cpus), '--memory', l.memMb + 'm', '--pids-limit', String(l.pids),
    ];
    for (const m of mounts) a.push('-v', `${m.src}:${m.dst}:${m.mode}`);
    a.push('--label', 'mm.link=' + id, image, 'sleep', 'infinity');
    return a;
  }

  // -> null (no such box) | { running, mounts: 'src>dst;...' }
  async function inspect(id) {
    const r = await run(['inspect', '--format', '{{.State.Running}}\n{{range .Mounts}}{{.Source}}>{{.Destination}};{{end}}', nameOf(id)], { timeout: 15000 });
    if (!r || r.code) return null;
    const [running, mounts] = String(r.stdout).split('\n');
    return { running: running.trim() === 'true', mounts: (mounts || '').trim() };
  }

  // The link folder is private to the hub (0700); the files folder is 0777 so the box user (10001) can write it.
  // chmod is explicit because the umask applies to mkdir. Neither may be a symlink.
  function ensureDirs(id) {
    const root = linkRoot(id); const files = filesDir(id);
    fs.mkdirSync(path.dirname(root), { recursive: true });
    const prep = (p, mode) => {
      let st = null;
      try { st = fs.lstatSync(p); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
      if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error('link-box: refusing a link folder that is not a plain folder');
      if (!st) fs.mkdirSync(p, { mode });
      fs.chmodSync(p, mode);
    };
    prep(root, 0o700);
    prep(files, 0o777);
  }

  const ensuring = new Map();   // linkId -> in-flight ensure, so two tasks do not both create the box
  async function ensure(linkId, { knowledgeDir } = {}) {
    checkId(linkId);
    const prev = ensuring.get(linkId) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => doEnsure(linkId, knowledgeDir));
    ensuring.set(linkId, next);
    const clear = () => { if (ensuring.get(linkId) === next) ensuring.delete(linkId); };
    next.then(clear, clear);
    return next;
  }
  async function doEnsure(id, knowledgeDir) {
    const mounts = mountsFor(id, knowledgeDir);
    ensureDirs(id);
    const name = nameOf(id);
    const want = mounts.map(m => `${m.src}>${m.dst};`).sort().join('');
    const have = await inspect(id);
    if (have) {
      const same = have.mounts.split(';').filter(Boolean).map(s => s + ';').sort().join('') === want;
      if (same) {
        if (!have.running) { const s = await run(['start', name], { timeout: 30000 }); if (s.code) throw new Error('link-box: could not start the box: ' + String(s.stderr).slice(0, 300)); }
        lastUse.set(id, now());
        return { name };
      }
      await run(['rm', '-f', name], { timeout: 30000 });   // the mounts differ: start over
    }
    const r = await run(runArgs(id, mounts), { timeout: 60000 });
    if (r.code) throw new Error('link-box: could not create the box: ' + String(r.stderr).slice(0, 300));
    lastUse.set(id, now());
    return { name };
  }

  async function exec(linkId, argv, { input, timeoutMs = 60000, cwd } = {}) {
    const name = nameOf(linkId);
    if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== 'string' || x.includes('\0'))) throw new Error('link-box: bad command');
    lastUse.set(linkId, now());
    const args = ['exec', '-i', '-u', '10001:10001', '-w', cwd || '/work', name, ...argv];
    const r = await run(args, { timeout: timeoutMs, input });
    lastUse.set(linkId, now());
    return { stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), code: r.code == null ? 0 : r.code };
  }

  async function stop(linkId) {
    const name = nameOf(linkId);
    lastUse.delete(linkId);
    return run(['stop', '-t', '2', name], { timeout: 30000 });
  }
  async function remove(linkId) {
    const name = nameOf(linkId);
    lastUse.delete(linkId);
    return run(['rm', '-f', name], { timeout: 30000 });
  }

  async function sweepIdle(ms = DEFAULT_IDLE_MS) {
    const stopped = [];
    const r = await run(['ps', '--filter', 'label=mm.link', '--format', '{{.Label "mm.link"}}'], { timeout: 15000 });
    if (!r || r.code) return stopped;
    const t = now();
    for (const id of String(r.stdout).split('\n').map(s => s.trim()).filter(Boolean)) {
      if (!ID_RE.test(id)) continue;
      if (!lastUse.has(id)) { lastUse.set(id, t); continue; }   // a box from before a restart: idle from now on
      if (t - lastUse.get(id) > ms) { await stop(id); stopped.push(id); }
    }
    return stopped;
  }

  return { available, ensure, exec, stop, remove, sweepIdle, nameOf, limitsFor, IMAGE: image };
}

let singleton = null;
function getLinkBox() { return singleton || (singleton = createLinkBox()); }

module.exports = { createLinkBox, getLinkBox, ID_RE, DEFAULT_LIMITS };
