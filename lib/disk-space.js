'use strict';
/**
 * disk-space.js: finds what can be cleared to free disk space, and removes only that, only on an explicit id.
 *
 *   createDiskSpace({ hubHome, dataDir, homeDir, tmpDir, modelsFolder, now, log, agentsList, sessionIds, modelUsage,
 *                     backupKeep, jobsList, workspacesDir?, terminal? })
 *     -> { scan(opts), remove(ids, by), emptyRemoved(by), removalLogPath }
 *   defaultDeps()  the real wiring (model-files listing, backup keep rule, jobs, agents, Claude folder naming). Never called by tests.
 *
 * Every location is injected. Categories (ids are sha256(category \0 real category root \0 relative path \0 dev:ino \0 bytes \0 newest change time), 16 hex):
 *   models-removed, models-unused, backups-old, job-logs, claude-sessions, temp, hub-logs, caches.
 * Safety, enforced in scan AND again in remove: the top entry of an item is never a symlink; its real path is inside its category
 * root's real path (every parent resolved); a deny check refuses workspaces, conversations, Records, share, medical, legal, users
 * and the data folder (except <data>/jobs/<id>). remove() takes ids only and re-scans; paths from a caller are never used.
 * Sizes are walked with lstat (nothing followed), capped at 200,000 entries and 20 s per scan (`approx: true` when capped).
 * `sessionIds` is accepted for callers that have it; the claude-sessions rule works from folder names only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const MAX_ENTRIES = 200000;
const MAX_MS = 20000;
const JOB_DAYS = 14;
const LOG_DAYS = 14;
const TEMP_HOURS = 24;
const TERMINAL_JOBS = ['finished', 'failed', 'cancelled', 'timed_out', 'lost'];
const DENY_NAMES = new Set(['share', 'medical', 'legal', 'users', 'records', 'workspaces', 'conversations']);

const LABELS = {
  'models-removed': 'Local model files already set aside',
  'models-unused': 'Local model files no local model uses',
  'backups-old': 'Old backups beyond the keep rule',
  'job-logs': 'Finished job logs older than 14 days',
  'claude-sessions': 'Claude session files of removed agents',
  temp: 'Leftover temporary files',
  'hub-logs': 'Old Maestro log files',
  caches: 'Download caches (npm, pip)',
};
const ORDER = Object.keys(LABELS);

const lstatOf = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const realOf = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const readdir = (p) => { try { return fs.readdirSync(p); } catch { return []; } };
const inside = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const strictlyInside = (child, parent) => child !== parent && inside(child, parent);
/** id = sha256(category \0 real path of the category root \0 rel \0 dev:ino \0 bytes \0 newest change time): a different file at the same path, or the
 *  same file rewritten or grown after the preview, gets a new id, so the old confirmation fails. */
const idOf = (category, rootReal, rel, dev, ino, bytes, mtimeMs, snap) => crypto.createHash('sha256').update(`${category}\0${rootReal}\0${rel}\0${dev}:${ino}\0${snap ? `snap\0${snap}` : `${bytes}\0${Math.floor(mtimeMs)}`}`).digest('hex').slice(0, 16);

/** Mount points from the text of /proc/self/mountinfo (field 5, octal escapes such as \040 decoded). */
function parseMountPoints(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const f = line.split(' ');
    if (f.length < 5 || !f[4]) continue;
    const bytes = [], raw = Buffer.from(f[4], 'utf8');
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0x5c && i + 3 < raw.length && /^[0-7]{3}$/.test(raw.slice(i + 1, i + 4).toString('latin1'))) { bytes.push(parseInt(raw.slice(i + 1, i + 4).toString('latin1'), 8)); i += 3; }
      else bytes.push(raw[i]);
    }
    out.push(Buffer.from(bytes).toString('utf8'));
  }
  return out;
}

/** The exact names of the temporary folders and files this program makes in the temp folder (each followed by its random part). */
const TEMP_NAMES = [
  /^hub-read-[A-Za-z0-9]{6}$/,                                        // lib/hub-tools.js: mkdtemp 'hub-read-'
  /^maestro-link-cwd-[A-Za-z0-9]{6}$/,                                // lib/net/model-serve-claude.js: mkdtemp 'maestro-link-cwd-'
  /^maestro-link-codex-[A-Za-z0-9]{6}$/,                              // lib/net/model-serve-codex.js: mkdtemp 'maestro-link-codex-'
  /^mm-localimg-(?:\d+|x)-[0-9a-f]{12}$/,                             // lib/image-gen.js defaultWorkParent: 'mm-localimg-<uid>-<12 hex>' (not mkdtemp)
  /^hub-fetch-\d+-\d+-[a-z0-9]{1,6}\.pdf$/,                           // lib/web-fetch.js: 'hub-fetch-<pid>-<time>-<random>.pdf' (a file, not mkdtemp)
];
/** The Claude client's folder name for a working folder, as lib/sdk-chat.js SDK_SESSION_DIR builds it. */
const mangle = (p) => '-' + path.resolve(p).replace(/\//g, '-').replace(/^-/, '').replace(/\./g, '-');

/** Walks a folder with lstat, never following a link. Shares a budget { entries, deadline, capped }. */
function walkSize(abs, st, budget) {
  let bytes = 0, newest = st.mtimeMs, approx = false;
  const snap = [];
  const stack = [[abs, st, '.']];
  while (stack.length) {
    const [p, s, rel] = stack.pop();
    snap.push([rel, s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : s.isFile() ? 'f' : 'o', s.dev, s.ino, s.size, s.mtimeMs]);
    if (!s.isDirectory()) { bytes += s.size; if (s.mtimeMs > newest) newest = s.mtimeMs; continue; }
    if (s.mtimeMs > newest) newest = s.mtimeMs;
    for (const name of readdir(p)) {
      if (budget.entries >= budget.maxEntries || Date.now() > budget.deadline) { budget.capped = true; approx = true; stack.length = 0; break; }
      budget.entries++;
      const c = path.join(p, name), cs = lstatOf(c);
      if (cs) stack.push([c, cs, rel === '.' ? name : rel + '/' + name]);
    }
  }
  return { bytes, newest, approx, snap };
}

/** sha256 of the sorted snapshot (relative path, type, dev, ino, size, mtimeMs of every entry, the top included). */
function snapHash(snap) {
  const h = crypto.createHash('sha256');
  for (const e of [...snap].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) h.update(e.join('\0') + '\n');
  return h.digest('hex');
}

function createDiskSpace(deps = {}) {
  const hubHome = path.resolve(deps.hubHome);
  const dataDir = path.resolve(deps.dataDir);
  const homeDir = path.resolve(deps.homeDir);
  const tmpDir = path.resolve(deps.tmpDir);
  const modelsFolder = deps.modelsFolder ? path.resolve(deps.modelsFolder) : path.join(hubHome, 'models');
  const workspacesDir = path.resolve(deps.workspacesDir || path.join(hubHome, 'workspaces'));
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const uidOf = () => (typeof deps.uid === 'function' ? deps.uid() : typeof deps.uid === 'number' ? deps.uid : (typeof process.getuid === 'function' ? process.getuid() : null));
  const agentsList = deps.agentsList || (() => []);
  const modelUsage = deps.modelUsage || (() => []);
  const backupKeep = deps.backupKeep || ((names) => new Set(names));
  const jobsList = deps.jobsList || (() => []);
  const terminal = deps.terminal ? new Set(deps.terminal) : new Set(TERMINAL_JOBS);
  const removalLogPath = path.join(dataDir, 'disk-space-removals.jsonl');
  const safe = (fn, dflt) => { try { const v = fn(); return v === undefined ? dflt : v; } catch (e) { log(`disk-space: ${e.message}`); return dflt; } };

  const roots = {
    'models-removed': path.join(modelsFolder, '.removed'),
    'models-unused': modelsFolder,
    'backups-old': path.join(hubHome, 'backups'),
    'job-logs': path.join(dataDir, 'jobs'),
    'claude-sessions': path.join(homeDir, '.claude', 'projects'),
    temp: tmpDir,
    'hub-logs': path.join(hubHome, 'logs'),
    caches: homeDir,
  };
  const denyRoots = () => [workspacesDir, path.join(dataDir, 'conversations'), path.join(hubHome, 'share')]
    .flatMap((d) => [d, realOf(d)]).filter(Boolean);
  const dataReal = () => realOf(dataDir) || dataDir;

  /**
   * The one check for a candidate { category, root, abs, rel }, run in scan and again right before a delete.
   * Returns { ok, real, st } or { ok:false, why }.
   */
  function validate(c) {
    const st = lstatOf(c.abs);
    if (!st) return { ok: false, why: 'gone' };
    if (st.isSymbolicLink()) return { ok: false, why: 'is a link' };
    const rootReal = realOf(c.root);
    if (!rootReal) return { ok: false, why: 'category folder missing' };
    if (c.category === 'models-removed') { const rs = lstatOf(c.root); if (!rs || rs.isSymbolicLink() || !rs.isDirectory()) return { ok: false, why: 'set-aside folder is a link' }; }
    const real = realOf(c.abs);
    if (!real || !strictlyInside(real, rootReal)) return { ok: false, why: 'outside its folder' };
    if (real !== path.join(rootReal, c.rel)) return { ok: false, why: 'a parent is a link' };
    if (denied(real, c, rootReal)) return { ok: false, why: 'protected' };
    return { ok: true, real, st, rootReal };
  }

  /** True for anything that must never be proposed or removed. */
  function denied(real, c, rootReal) {
    const dr = dataReal();
    if (inside(real, dr)) {
      const jobOk = c && c.category === 'job-logs' && path.dirname(real) === path.join(dr, 'jobs') && real !== path.join(dr, 'jobs');
      if (!jobOk) return true;
    }
    if (dr && inside(dr, real)) return true;
    for (const d of denyRoots()) if (inside(real, d) || inside(d, real)) return true;
    const rel = rootReal ? path.relative(rootReal, real) : (c && c.rel) || '';
    for (const part of rel.split(path.sep)) if (DENY_NAMES.has(part.toLowerCase())) return true;
    return false;
  }

  const entriesOf = (dir) => safe(() => fs.readdirSync(dir, { withFileTypes: true }), []).map((e) => e.name);

  function candidates() {
    const out = [];
    const add = (category, root, abs, extra = {}) => { if (path.relative(root, abs).split(path.sep).some((x) => x.startsWith('.mm-clear-'))) return; out.push({ category, root, abs, rel: path.relative(root, abs), ...extra }); };
    // 1
    for (const n of entriesOf(roots['models-removed'])) add('models-removed', roots['models-removed'], path.join(roots['models-removed'], n));
    // 2
    for (const u of safe(() => modelUsage(), [])) {
      if (!u || u.used || typeof u.relPath !== 'string') continue;
      const rp = u.relPath;
      if (!rp || path.isAbsolute(rp) || rp.split(/[\\/]/).some((x) => x === '..' || x === '' || x === '.removed')) continue;
      add('models-unused', modelsFolder, path.join(modelsFolder, rp));
    }
    // 3
    const bdir = roots['backups-old'];
    const names = entriesOf(bdir).filter((n) => !n.startsWith('.'));
    if (names.length) {
      const kept = safe(() => backupKeep(names), null);
      if (kept) for (const n of names) if (!kept.has(n)) add('backups-old', bdir, path.join(bdir, n));
    }
    // 4
    const cutoff = now() - JOB_DAYS * DAY;
    for (const j of safe(() => jobsList(), [])) {
      if (!j || !terminal.has(j.status) || !/^[A-Za-z0-9._-]+$/.test(String(j.id || '')) || j.id === '.' || j.id === '..') continue;
      const ended = Date.parse(j.endedAt);
      if (!Number.isFinite(ended) || ended > cutoff) continue;
      add('job-logs', roots['job-logs'], path.join(roots['job-logs'], j.id));
    }
    // 5
    const pdir = roots['claude-sessions'];
    let agentsOk = true;      // fail closed: if the agent list cannot be read, no removed-agent folder is proposed
    const agents = safe(() => { try { return agentsList(); } catch (e) { agentsOk = false; throw e; } }, []).map((a) => String(a && a.name !== undefined ? a.name : a));
    const wsPrefix = mangle(workspacesDir) + '-';
    const live = agents.map((a) => mangle(path.join(workspacesDir, a)));
    // only the folders of removed agents are proposed; a '-tmp-' folder is never proposed (it is listed in notSafe instead)
    for (const n of entriesOf(pdir)) {
      const removedAgent = n.startsWith(wsPrefix) && !live.some((l) => n === l || n.startsWith(l + '-'));
      if (removedAgent && agents.length > 0 && agentsOk) add('claude-sessions', pdir, path.join(pdir, n));
    }
    // 6
    const young = now() - TEMP_HOURS * HOUR;
    for (const n of entriesOf(tmpDir)) if (TEMP_NAMES.some((re) => re.test(n))) add('temp', tmpDir, path.join(tmpDir, n), { minMtime: young, gated: true });
    add('temp', hubHome, path.join(hubHome, '.client-staging'), { minMtime: young, gated: true });
    // 7
    const logRe = /\.log(\.\d+|\.old)?$/;
    for (const dir of [roots['hub-logs'], hubHome]) {
      for (const e of safe(() => fs.readdirSync(dir, { withFileTypes: true }), [])) {
        if (e.isFile() && logRe.test(e.name)) add('hub-logs', dir, path.join(dir, e.name), { logAge: true, gated: true });
      }
    }
    // 8
    for (const rel of [path.join('.npm', '_cacache'), path.join('.cache', 'pip')]) add('caches', homeDir, path.join(homeDir, rel));
    return out;
  }

  function collect(opts = {}) {
    const budget = { entries: 0, maxEntries: opts.maxEntries || MAX_ENTRIES, deadline: Date.now() + (opts.maxMs || MAX_MS), capped: false };
    const nowMs = now();
    const items = [], seen = new Set();
    for (const c of candidates()) {
      const v = validate(c);
      if (!v.ok) continue;
      const w = walkSize(c.abs, v.st, budget);
      if (w.approx) continue;              // a capped walk: the folder cannot be bound to a full snapshot, so it is never proposed
      const isDir = v.st.isDirectory();
      const snap = isDir ? snapHash(w.snap) : null;
      const snapMap = isDir ? new Map(w.snap.map((e) => [e[0], { type: e[1], dev: e[2], ino: e[3], size: e[4], mtimeMs: e[5] }])) : null;
      const mtimeMs = c.category === 'job-logs' || c.category === 'backups-old' ? v.st.mtimeMs : w.newest;
      const id = idOf(c.category, v.rootReal, c.rel, v.st.dev, v.st.ino, w.bytes, mtimeMs, snap);
      if (seen.has(id)) continue;       // one id is never two items
      if (c.minMtime !== undefined && mtimeMs > c.minMtime) continue;
      if (c.logAge && (nowMs - mtimeMs < Math.max(LOG_DAYS * DAY, DAY) || mtimeMs > nowMs - DAY)) continue;
      items.push({
        id, category: c.category, label: LABELS[c.category], path: c.abs, bytes: w.bytes,
        mtimeMs, ageDays: Math.max(0, Math.floor(((nowMs - mtimeMs) / DAY) * 10) / 10), ...(w.approx ? { approx: true } : {}),
        _c: { ...c, dev: v.st.dev, ino: v.st.ino, snap, snapMap, size: v.st.size, fileMtimeMs: v.st.mtimeMs },
      });
      seen.add(id);
    }
    return { items, budget };
  }

  const publicItem = ({ _c, ...rest }) => rest;

  function notSafeList(items, opts) {
    // a category root is "covered" (its contents are proposed there), except the claude-sessions root: its '-tmp-'
    // folders are never proposed, so they must take part in this list instead
    const covered = (p) => items.some((i) => inside(p, i.path)) || Object.values(roots).some((r) => inside(p, r) && r !== homeDir && r !== tmpDir && r !== roots['claude-sessions']);
    const seen = new Set(), cand = [];
    const dirs = (base, depth) => {
      for (const n of entriesOf(base)) {
        const p = path.join(base, n), st = lstatOf(p);
        if (!st || !st.isDirectory()) continue;
        if (!seen.has(p)) { seen.add(p); cand.push(p); }
        if (depth > 1) dirs(p, depth - 1);
      }
    };
    dirs(hubHome, 2); dirs(dataDir, 1); dirs(homeDir, 1);
    for (const n of entriesOf(roots['claude-sessions'])) {
      if (!n.startsWith('-tmp-')) continue;
      const p = path.join(roots['claude-sessions'], n), st = lstatOf(p);
      if (!st || !st.isDirectory()) continue;
      if (!seen.has(p)) { seen.add(p); cand.push(p); }
    }
    const budget = { entries: 0, maxEntries: opts.maxEntries || MAX_ENTRIES, deadline: Date.now() + (opts.maxMs || MAX_MS), capped: false };
    const out = [];
    for (const p of cand) {
      if (path.basename(p).startsWith('.mm-clear-') || covered(p)) continue;
      const st = lstatOf(p);
      if (!st) continue;
      const w = walkSize(p, st, budget);
      out.push({ path: p, bytes: w.bytes, ...(w.approx ? { approx: true } : {}) });
    }
    const top = out.sort((a, b) => b.bytes - a.bytes).slice(0, 10);
    // holding folders left by a refused removal are always listed (never offered), found directly in any category root
    const rec = [], recSeen = new Set();
    for (const r of new Set(Object.values(roots))) {
      for (const n of entriesOf(r)) {
        if (!n.startsWith('.mm-clear-')) continue;
        const p = path.join(r, n), st = lstatOf(p);
        if (!st || !st.isDirectory() || recSeen.has(p)) continue;
        recSeen.add(p);
        const w = walkSize(p, st, budget);
        rec.push({ path: p, bytes: w.bytes, recovery: true, ...(w.approx ? { approx: true } : {}) });
      }
    }
    return [...top, ...rec];
  }

  function scan(opts = {}) {
    const { items, budget } = collect(opts);
    const byCategory = {};
    for (const k of ORDER) byCategory[k] = 0;
    let safeBytes = 0;
    for (const i of items) { byCategory[i.category] += i.bytes; safeBytes += i.bytes; }
    const pub = items.map(publicItem);
    const categories = ORDER.map((k) => ({ category: k, label: LABELS[k], bytes: byCategory[k], items: pub.filter((i) => i.category === k) }));
    return { items: pub, categories, notSafe: notSafeList(items, opts), totals: { safeBytes, byCategory }, approx: budget.capped, scannedAt: now() };
  }

  /** Appends one record to the removal log. Returns false when it could not be written. */
  function appendLog(rec) {
    try { fs.mkdirSync(dataDir, { recursive: true }); fs.appendFileSync(removalLogPath, JSON.stringify(rec) + '\n', { mode: 0o600 }); return true; }
    catch (e) { log(`disk-space: removal log not written: ${e.message}`); return false; }
  }

  // Folder removal is descriptor-relative (Linux /proc/self/fd): links are unlinked and never followed, anything on another device is skipped (state.foreign).
  const DIR_FLAGS = () => fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const fdPath = (fd, name) => '/proc/self/fd/' + fd + (name === undefined ? '' : '/' + name);

  const typeOf = (s) => (s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : s.isFile() ? 'f' : 'o');
  /** True when the entry is still the one the scan saw (directories: type, device, inode; others also size and full-precision mtime). */
  const confirmed = (e, cs) => !!e && e.type === typeOf(cs) && e.dev === cs.dev && e.ino === cs.ino && (e.type === 'd' || (e.size === cs.size && e.mtimeMs === cs.mtimeMs));

  /** Empties the directory open as fd, never resolving a path twice: every name is reached through the fd of its parent, every
   *  child directory is opened with O_NOFOLLOW and checked (fstat) to be the one lstat showed. Only entries present in the confirmed
   *  map (relative path -> { type, dev, ino, size, mtimeMs }) and still unchanged are deleted; anything else is left in place
   *  (state.changed is set to its relative path) and the directory holding it is kept. Returns true when it is empty. */
  /** Durably writes <holding>/recovery.json (tmp file, fsync, rename, fsync of the folder). deps.writeRecovery(holding, obj) replaces it in tests. */
  function writeRecoveryFile(holding, obj) {
    if (typeof deps.writeRecovery === 'function') return deps.writeRecovery(holding, obj);
    const tmp = path.join(holding, 'recovery.json.tmp');
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(obj, null, 2));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path.join(holding, 'recovery.json'));
    let dfd = null;
    try {
      dfd = fs.openSync(holding, 'r');
      fs.fsyncSync(dfd);
    } catch (e) { if (!e || (e.code !== 'EINVAL' && e.code !== 'EPERM')) throw e; } finally { if (dfd !== null) { try { fs.closeSync(dfd); } catch { /* ignore */ } } }
  }
  const RECOVERY_NOTE = 'Kept aside by Clear space; move these back by hand if you need them.';
  /** Adds one entry to the mapping and writes it durably BEFORE the rename it describes; throws when it cannot be written. */
  function mapBeforeMove(rec, staged, was) {
    rec.entries.push({ staged, was });
    try { writeRecoveryFile(rec.holding, { item: rec.item, entries: rec.entries, note: RECOVERY_NOTE }); }
    catch (e) { rec.entries.pop(); throw new Error('the recovery list could not be written'); }
  }

  function clearFd(fd, dev, state, map, rel) {
    let all = true;
    for (const name of fs.readdirSync(fdPath(fd))) {
      const cp = fdPath(fd, name);
      const crel = rel === '.' ? name : rel + '/' + name;
      let cs;
      try { cs = fs.lstatSync(cp); } catch (e) { if (e && e.code === 'ENOENT') continue; throw e; }
      if (cs.dev !== dev) { state.foreign = true; all = false; continue; }
      if (!confirmed(map.get(crel), cs)) { if (state.changed === undefined) state.changed = crel; all = false; continue; }
      // every confirmed entry is first moved into the staging folder, checked there against the snapshot, and only then removed:
      // nothing is ever removed by its original name
      const sn = String(state.n = (state.n || 0) + 1);
      mapBeforeMove(state.rec, 'staged/' + sn, crel);
      if (typeof deps.beforeDir === 'function' && cs.isDirectory()) deps.beforeDir(crel);
      if (!cs.isDirectory() && typeof deps.beforeLeaf === 'function') deps.beforeLeaf(crel);
      const sp = fdPath(state.stageFd, sn);
      (state.staged || (state.staged = new Map())).set(sn, crel);
      fs.renameSync(cp, sp);
      const want = map.get(crel);
      if (cs.isDirectory()) {
        let done = false, ok = false;
        let cfd = null;
        try { cfd = fs.openSync(sp, DIR_FLAGS()); } catch { cfd = null; }
        if (cfd !== null) {
          try {
            const fst = fs.fstatSync(cfd);
            if (want && want.type === 'd' && fst.isDirectory() && fst.dev === want.dev && fst.ino === want.ino) {
              ok = true;
              done = clearFd(cfd, dev, state, map, crel);
            }
          } finally { fs.closeSync(cfd); }
        }
        if (ok && done) {
          try { fs.rmdirSync(sp); } catch { done = false; }   // only when empty
        }
        if (!ok || !done) { if (state.changed === undefined) state.changed = crel; all = false; }
      } else {
        let ss = null;
        try { ss = fs.lstatSync(sp); } catch { ss = null; }
        if (ss && confirmed(want, ss)) fs.unlinkSync(sp);
        else { if (state.changed === undefined) state.changed = crel; all = false; }
      }
    }
    return all;
  }

  /** Removes the confirmed entries of the tree at p (a directory already moved into our holding folder). Returns true when p is gone. */
  function wipeDir(p, st, state, map) {
    const fd = fs.openSync(p, DIR_FLAGS());
    let done = false;
    try {
      if (!sameFile(fs.fstatSync(fd), st)) throw new Error('changed while removing');
      done = clearFd(fd, st.dev, state, map, '.');
    } finally { fs.closeSync(fd); }
    if (!done) return false;
    fs.rmdirSync(p);
    return true;
  }

  /** True when directories can be walked through /proc/self/fd (checked once; deps.procFd overrides it for tests). */
  let procOk = null;
  function procFdUsable() {
    if (typeof deps.procFd === 'boolean') return deps.procFd;
    if (procOk !== null) return procOk;
    procOk = false;
    let fd = null;
    try {
      if (process.platform === 'linux') {
        fs.readdirSync('/proc/self/fd');
        fd = fs.openSync(path.parse(hubHome).root, DIR_FLAGS());
        fs.readdirSync(fdPath(fd));
        procOk = true;
      }
    } catch { procOk = false; } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
    return procOk;
  }

  /** Mount points from /proc/self/mountinfo (or deps.mountInfo() for tests); null when it cannot be read (then only the device checks apply). */
  const readMounts = () => {
    try { return parseMountPoints(typeof deps.mountInfo === 'function' ? deps.mountInfo() : fs.readFileSync('/proc/self/mountinfo', 'utf8')); }
    catch { return null; }
  };
  const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;

  function removeItems(items, by, opts = {}) {
    const snapLimits = { maxEntries: opts.maxEntries || deps.snapMaxEntries || MAX_ENTRIES, maxMs: opts.maxMs || deps.snapMaxMs || MAX_MS };
    const removed = [], failed = [];
    let freedBytes = 0, logError;
    const who = by === undefined ? null : by;
    for (const it of items) {
      const c = it._c;
      const base = { by: who, category: it.category, path: it.path, bytes: it.bytes };
      const stamp = () => new Date(now()).toISOString();
      const refuse = (why, error) => {
        if (!appendLog({ at: stamp(), ...base, phase: 'done', ok: false, error: error || why })) logError = 'the removal log could not be written';
        failed.push({ id: it.id, ok: false, why, path: it.path });
      };
      const v = validate(c);      // fresh lstat / realpath / deny right before deleting
      if (!v.ok) { refuse('gone or no longer safe', v.why); continue; }
      if (!sameFile(v.st, c)) { refuse('gone or no longer safe', 'replaced since the scan'); continue; }
      const uid = uidOf();
      if (uid !== null && uid !== undefined && v.st.uid !== uid) { refuse('not owned by this user'); continue; }
      const rootSt = lstatOf(v.rootReal);
      if (!rootSt || rootSt.dev !== v.st.dev) { refuse('on another disk'); continue; }

      const isDir = v.st.isDirectory();
      if (isDir) {
        if (!procFdUsable()) { refuse('folders can only be cleared on Linux'); continue; }
        const mounts = readMounts();
        if (!mounts) { refuse('mounted folders could not be checked'); continue; }
        if (mounts.some((m) => m === v.real || m.startsWith(v.real + '/'))) { refuse('a mounted folder is inside'); continue; }
      }

      if (!appendLog({ at: stamp(), ...base, phase: 'start' })) logError = 'the removal log could not be written';
      let holding = null, error = null, gone = false, foreign = false, state0 = null, recMap = null;
      try {
        holding = fs.mkdtempSync(path.join(v.rootReal, '.mm-clear-'));
        fs.chmodSync(holding, 0o700);
        const moved = path.join(holding, 'x');
        recMap = { holding, item: it.path, entries: [] };
        mapBeforeMove(recMap, 'x', '.');
        fs.renameSync(v.real, moved);
        const ms = lstatOf(moved);
        // nothing is ever put back: a refused or changed item stays in the holding folder (the failure names it)
        // something else was at the path between the check and the move
        if (!sameFile(ms, v.st)) throw new Error('changed while removing');
        const state = { foreign: false, rec: recMap };
        state0 = state;
        if (isDir) {
          // the moved tree must be exactly what was confirmed (same entry/time limits as the scan)
          const w = walkSize(moved, ms, { entries: 0, maxEntries: snapLimits.maxEntries, deadline: Date.now() + snapLimits.maxMs, capped: false });
          if (w.approx) throw new Error('too large to check again');
          if (snapHash(w.snap) !== c.snap) throw new Error('changed since you confirmed it');
          if (typeof deps.beforeWipe === 'function') deps.beforeWipe(moved);
          const stagePath = path.join(holding, 'staged');
          fs.mkdirSync(stagePath, 0o700);
          state.stageFd = fs.openSync(stagePath, DIR_FLAGS());
          try {
            if (!sameFile(fs.fstatSync(state.stageFd), lstatOf(stagePath))) throw new Error('changed while removing');
            gone = wipeDir(moved, ms, state, c.snapMap);
          } finally { fs.closeSync(state.stageFd); }
          try { fs.rmdirSync(stagePath); } catch { if (gone) { gone = false; if (state.changed === undefined) state.changed = 'staged'; } }   // only when empty
          if (!gone && state.changed !== undefined) throw new Error('changed since you confirmed it');
        } else {
          if (ms.size !== c.size || ms.mtimeMs !== c.fileMtimeMs || ms.dev !== c.dev || ms.ino !== c.ino) throw new Error('changed since you confirmed it');
          if (typeof deps.beforeWipe === 'function') deps.beforeWipe(moved);
          fs.unlinkSync(moved); gone = true;
        }
        foreign = state.foreign;
        if (gone) {
          // the mapping goes first so the folder can be removed
          for (const n of ['recovery.json', 'recovery.json.tmp']) { try { fs.unlinkSync(path.join(holding, n)); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; } }
          fs.rmdirSync(holding); holding = null;
        }
      } catch (e) { error = e.message || String(e); }
      if (holding && !gone) {
        // a list of what was kept aside, so it can be moved back by hand
        try {
          const entries = [];
          const left = state0 && state0.staged ? state0.staged : new Map();
          for (const [n, was] of left) { if (lstatOf(path.join(holding, 'staged', n))) entries.push({ staged: 'staged/' + n, was }); }
          let xLeft = !!lstatOf(path.join(holding, 'x'));
          if (xLeft && isDir && state0 && state0.staged) { try { xLeft = fs.readdirSync(path.join(holding, 'x')).length > 0; } catch { /* keep */ } }
          if (xLeft) entries.push({ staged: 'x', was: '.' });
          if (entries.length) writeRecoveryFile(holding, { item: it.path, entries, note: RECOVERY_NOTE });
          else { for (const n of ['recovery.json', 'recovery.json.tmp']) { try { fs.unlinkSync(path.join(holding, n)); } catch { /* none */ } } }
        } catch (e) { log(`disk-space: recovery list not written: ${e.message}`); }
      }
      if (!error && foreign) error = 'another disk inside';
      const ok = gone && !error;
      const rec = { at: stamp(), ...base, phase: 'done', ok };
      if (error) rec.error = error;
      if (holding) rec.holding = holding;
      if (!appendLog(rec)) logError = 'the removal log could not be written';
      if (ok) { removed.push({ id: it.id, category: it.category, path: it.path, bytes: it.bytes }); freedBytes += it.bytes; }
      else failed.push({ id: it.id, ok: false, why: error || 'not removed', path: it.path, ...(holding ? { holding } : {}) });
    }
    return { removed, failed, freedBytes, ...(logError ? { logError } : {}) };
  }

  function remove(ids, by, opts = {}) {
    const list = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];
    if (new Set(list).size !== list.length) return { removed: [], failed: [{ ok: false, why: 'duplicate ids' }], freedBytes: 0 };
    const { items } = collect(opts);
    const byId = new Map(items.map((i) => [i.id, i]));
    const found = [], unknown = [];
    for (const id of list) { const it = byId.get(id); if (it) found.push(it); else unknown.push({ id, ok: false, why: 'gone or no longer safe' }); }
    const r = removeItems(found, by, opts);
    return { ...r, failed: [...unknown, ...r.failed] };
  }

  function emptyRemoved(by) {
    const { items } = collect();
    return removeItems(items.filter((i) => i.category === 'models-removed'), by);
  }

  return { scan, remove, emptyRemoved, removalLogPath };
}

/** The real wiring. Not used by tests: it reads the live install. */
/** opts.backupSchedule: () => the backup schedule setting ({ keepNightly, keepWeekly }), as the server's backup service reports it.
 *  Without it nothing is proposed as an old backup (the keep rule is unknown, so everything is kept). */
function defaultDeps(opts = {}) {
  const os = require('os');
  const { HUB_HOME, HUB_ROOT } = require('./hub-home');
  const dataDir = path.join(HUB_ROOT, 'data');
  const homeDir = process.env.HOME || os.homedir();
  const mf = require('./model-files');
  const lmState = () => require('./local-models').getLocalModels().state();
  const modelsFolder = () => path.resolve(lmState().modelsFolder);
  return {
    hubHome: HUB_HOME,
    dataDir,
    homeDir,
    tmpDir: os.tmpdir(),
    get modelsFolder() { return modelsFolder(); },
    workspacesDir: path.join(HUB_ROOT, 'workspaces'),
    now: Date.now,
    log: (m) => console.log(m),
    agentsList: () => require('./agents').getAgentsSync().map((a) => ({ name: a.name })),
    sessionIds: () => { try { return Object.values(JSON.parse(fs.readFileSync(path.join(dataDir, 'agent-sessions.json'), 'utf8'))).map((v) => v && v.sessionId).filter(Boolean); } catch { return []; } },
    modelUsage: () => {
      const s = lmState(), models = (s.models || []);
      return mf.listFiles(s, models).files.map((f) => ({ relPath: f.name, used: f.usedBy !== 'not used' || f.partial === true }));
    },
    backupKeep: (names) => {
      const schedule = require('./backup/schedule');
      const records = require('./backup/places').index(HUB_ROOT);
      const byName = new Map(records.map((r) => [r.name, r]));
      if (typeof opts.backupSchedule !== 'function') return new Set(names);
      const norm = schedule.normalize(opts.backupSchedule());
      const here = names.filter((n) => byName.has(n)).map((n) => ({ name: n, created: byName.get(n).created }));
      const keep = schedule.toKeep(here, { keepNightly: norm.keepNightly, keepWeekly: norm.keepWeekly });
      for (const n of names) if (!byName.has(n)) keep.add(n);        // not a backup this computer made: kept
      return keep;
    },
    jobsList: () => { const r = require('./jobs').peekJobRunner(); return r ? r.tasksRows() : []; },
    terminal: [...require('./jobs').TERMINAL],
  };
}

module.exports = { createDiskSpace, parseMountPoints, defaultDeps, mangle, LABELS, CATEGORIES: ORDER };
