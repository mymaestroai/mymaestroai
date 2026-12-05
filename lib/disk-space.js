'use strict';
/**
 * disk-space.js: finds what can be cleared to free disk space, and removes only that, only on an explicit id.
 *
 *   createDiskSpace({ hubHome, dataDir, homeDir, tmpDir, modelsFolder, now, log, agentsList, sessionIds, modelUsage,
 *                     backupKeep, jobsList, workspacesDir?, terminal? })
 *     -> { scan(opts), remove(ids, by), emptyRemoved(by), removalLogPath }
 *   defaultDeps()  the real wiring (model-files listing, backup keep rule, jobs, agents, Claude folder naming). Never called by tests.
 *
 * Every location is injected. Categories (ids are sha256(category \0 path relative to the category root), 16 hex):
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
  'claude-sessions': 'Claude session files of removed agents and test copies',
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
const idOf = (category, rel) => crypto.createHash('sha256').update(`${category}\0${rel}`).digest('hex').slice(0, 16);
/** The Claude client's folder name for a working folder, as lib/sdk-chat.js SDK_SESSION_DIR builds it. */
const mangle = (p) => '-' + path.resolve(p).replace(/\//g, '-').replace(/^-/, '').replace(/\./g, '-');

/** Walks a folder with lstat, never following a link. Shares a budget { entries, deadline, capped }. */
function walkSize(abs, st, budget) {
  let bytes = 0, newest = st.mtimeMs, approx = false;
  const stack = [[abs, st]];
  while (stack.length) {
    const [p, s] = stack.pop();
    if (!s.isDirectory()) { bytes += s.size; if (s.mtimeMs > newest) newest = s.mtimeMs; continue; }
    if (s.mtimeMs > newest) newest = s.mtimeMs;
    for (const name of readdir(p)) {
      if (budget.entries >= budget.maxEntries || Date.now() > budget.deadline) { budget.capped = true; approx = true; stack.length = 0; break; }
      budget.entries++;
      const c = path.join(p, name), cs = lstatOf(c);
      if (cs) stack.push([c, cs]);
    }
  }
  return { bytes, newest, approx };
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
    return { ok: true, real, st };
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
    const add = (category, root, abs, extra = {}) => out.push({ category, root, abs, rel: path.relative(root, abs), ...extra });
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
    for (const n of entriesOf(pdir)) {
      const tmpCopy = n.startsWith('-tmp-');
      const removedAgent = n.startsWith(wsPrefix) && !live.some((l) => n === l || n.startsWith(l + '-'));
      if (tmpCopy || (removedAgent && agents.length > 0 && agentsOk)) add('claude-sessions', pdir, path.join(pdir, n));
    }
    // 6
    const young = now() - TEMP_HOURS * HOUR;
    for (const n of entriesOf(tmpDir)) if (/^(hub-|maestro-link-|mm-localimg-)/.test(n) || /\.part$/.test(n)) add('temp', tmpDir, path.join(tmpDir, n), { minMtime: young });
    add('temp', hubHome, path.join(hubHome, '.client-staging'), { minMtime: young });
    // 7
    const logRe = /\.log(\.\d+|\.old)?$/;
    for (const dir of [roots['hub-logs'], hubHome]) {
      for (const e of safe(() => fs.readdirSync(dir, { withFileTypes: true }), [])) {
        if (e.isFile() && logRe.test(e.name)) add('hub-logs', dir, path.join(dir, e.name), { logAge: true });
      }
    }
    // 8
    for (const rel of [path.join('.npm', '_cacache'), path.join('.cache', 'pip')]) add('caches', homeDir, path.join(homeDir, rel));
    return out;
  }

  function collect(opts = {}) {
    const budget = { entries: 0, maxEntries: opts.maxEntries || MAX_ENTRIES, deadline: Date.now() + (opts.maxMs || MAX_MS), capped: false };
    const nowMs = now();
    const items = [];
    for (const c of candidates()) {
      const v = validate(c);
      if (!v.ok) continue;
      const w = walkSize(c.abs, v.st, budget);
      const mtimeMs = c.category === 'job-logs' || c.category === 'backups-old' ? v.st.mtimeMs : w.newest;
      if (c.minMtime !== undefined && mtimeMs > c.minMtime) continue;
      if (c.logAge && (nowMs - mtimeMs < Math.max(LOG_DAYS * DAY, DAY) || mtimeMs > nowMs - DAY)) continue;
      items.push({
        id: idOf(c.category, c.rel), category: c.category, label: LABELS[c.category], path: c.abs, bytes: w.bytes,
        mtimeMs, ageDays: Math.max(0, Math.floor(((nowMs - mtimeMs) / DAY) * 10) / 10), ...(w.approx ? { approx: true } : {}),
        _c: c,
      });
    }
    return { items, budget };
  }

  const publicItem = ({ _c, ...rest }) => rest;

  function notSafeList(items, opts) {
    const covered = (p) => items.some((i) => inside(p, i.path)) || Object.values(roots).some((r) => inside(p, r) && r !== homeDir && r !== tmpDir);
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
    const budget = { entries: 0, maxEntries: opts.maxEntries || MAX_ENTRIES, deadline: Date.now() + (opts.maxMs || MAX_MS), capped: false };
    const out = [];
    for (const p of cand) {
      if (covered(p)) continue;
      const st = lstatOf(p);
      if (!st) continue;
      const w = walkSize(p, st, budget);
      out.push({ path: p, bytes: w.bytes, ...(w.approx ? { approx: true } : {}) });
    }
    return out.sort((a, b) => b.bytes - a.bytes).slice(0, 10);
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

  function appendLog(rec) {
    try { fs.mkdirSync(dataDir, { recursive: true }); fs.appendFileSync(removalLogPath, JSON.stringify(rec) + '\n', { mode: 0o600 }); }
    catch (e) { log(`disk-space: removal log not written: ${e.message}`); }
  }

  function removeItems(items, by) {
    const removed = [], failed = [];
    let freedBytes = 0;
    for (const it of items) {
      const c = it._c;
      const rec = { at: new Date(now()).toISOString(), by: by === undefined ? null : by, category: it.category, path: it.path, bytes: it.bytes, ok: false };
      const v = validate(c);      // fresh lstat / realpath / deny right before deleting
      if (!v.ok) { rec.error = v.why; appendLog(rec); failed.push({ id: it.id, ok: false, why: 'gone or no longer safe', path: it.path }); continue; }
      try {
        fs.rmSync(c.abs, { recursive: true, force: true });
        rec.ok = true; appendLog(rec);
        removed.push({ id: it.id, category: it.category, path: it.path, bytes: it.bytes });
        freedBytes += it.bytes;
      } catch (e) {
        rec.error = e.message; appendLog(rec);
        failed.push({ id: it.id, ok: false, why: e.message, path: it.path });
      }
    }
    return { removed, failed, freedBytes };
  }

  function remove(ids, by) {
    const list = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];
    const { items } = collect();
    const byId = new Map(items.map((i) => [i.id, i]));
    const found = [], unknown = [];
    for (const id of new Set(list)) { const it = byId.get(id); if (it) found.push(it); else unknown.push({ id, ok: false, why: 'gone or no longer safe' }); }
    const r = removeItems(found, by);
    return { removed: r.removed, failed: [...unknown, ...r.failed], freedBytes: r.freedBytes };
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

module.exports = { createDiskSpace, defaultDeps, mangle, LABELS, CATEGORIES: ORDER };
