'use strict';
// The nightly system health check: disk, inodes, memory, databases, backups, sign-ins, restarts, logs, clock and local
// models. Part A (probes.js) measures; this file judges, remembers (one JSON state file) and tells (push notices, once per problem).
const fs = require('fs');
const path = require('path');
const { createScheduler } = require('../selfcheck/schedule');

const DEFAULTS = Object.freeze({
  enabled: true, afterStart: true, checkAt: '03:15',
  diskWarnPct: 15, diskWarnGB: 20, diskCritPct: 5, diskCritGB: 5, fullInDays: 14,
  inodeWarnPct: 10, inodeCritPct: 3, backupWarnHours: 36, backupCritHours: 72,
  notify: 'critical', warnNights: 3,
  clearMarginPct: 2, clearMarginGB: 2,   // a disk or file-slot problem clears only this far above its threshold (the larger of the two for disks)
});
const QUIET_MS = 6 * 60 * 60 * 1000;   // a notified problem says "fixed" only once it has been notified this long ago (getting worse always notifies)
const NOTIFY_MODES = ['critical', 'warnings', 'off'];
const GB = 1024 ** 3, MB = 1024 ** 2, KB = 1024;
const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const START_DELAY_MS = 60 * 1000;
const FULL_GAP_MS = 30 * MIN;
const SAMPLE_EVERY_MS = 5 * MIN, SAMPLE_WINDOW_MS = 30 * MIN, SAMPLES_NEEDED = 5;
const KEEP_DAYS = 30, GROWTH_DAYS = 7;
const LEVEL_RANK = { critical: 0, warn: 1, unknown: 2, info: 3, ok: 4 };

const tz = () => require('../timezone');
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function fmtBytes(b) {
  if (!isNum(b)) return 'unknown';
  const a = Math.abs(b);
  if (a >= 1024 * GB) return `${(b / (1024 * GB)).toFixed(1)} TB`;
  if (a >= GB) return `${(b / GB).toFixed(1)} GB`;
  if (a >= MB) return `${Math.round(b / MB)} MB`;
  if (a >= KB) return `${Math.round(b / KB)} KB`;
  return `${Math.round(b)} B`;
}

/** Settings: refuses what it does not know; returns the merged full object. */
function validateSettings(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'settings must be an object' };
  for (const k of Object.keys(obj)) if (!(k in DEFAULTS)) return { ok: false, error: `unknown setting "${k}"` };
  const v = { ...DEFAULTS, ...obj };
  if (typeof v.enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false' };
  if (typeof v.afterStart !== 'boolean') return { ok: false, error: 'afterStart must be true or false' };
  if (typeof v.checkAt !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v.checkAt)) return { ok: false, error: 'checkAt must be a time like 03:15' };
  const range = (k, lo, hi, what) => (isNum(v[k]) && v[k] >= lo && v[k] <= hi ? null : { ok: false, error: `${k} must be a number from ${lo} to ${hi}${what ? ` (${what})` : ''}` });
  const bad = range('diskWarnPct', 0, 100, 'percent') || range('diskCritPct', 0, 100, 'percent') || range('diskWarnGB', 0, 100000, 'GB') || range('diskCritGB', 0, 100000, 'GB')
    || range('inodeWarnPct', 0, 100, 'percent') || range('inodeCritPct', 0, 100, 'percent')
    || range('backupWarnHours', 1, 1000) || range('backupCritHours', 1, 1000) || range('fullInDays', 1, 365) || range('warnNights', 1, 30)
    || range('clearMarginPct', 0, 50, 'percentage points') || range('clearMarginGB', 0, 1000, 'GB');
  if (bad) return bad;
  if (!Number.isInteger(v.warnNights)) return { ok: false, error: 'warnNights must be a whole number from 1 to 30' };
  if (v.diskCritPct > v.diskWarnPct) return { ok: false, error: 'diskCritPct must not be more than diskWarnPct' };
  if (v.diskCritGB > v.diskWarnGB) return { ok: false, error: 'diskCritGB must not be more than diskWarnGB' };
  if (v.inodeCritPct > v.inodeWarnPct) return { ok: false, error: 'inodeCritPct must not be more than inodeWarnPct' };
  if (v.backupCritHours < v.backupWarnHours) return { ok: false, error: 'backupCritHours must not be less than backupWarnHours' };
  if (!NOTIFY_MODES.includes(v.notify)) return { ok: false, error: `notify must be one of: ${NOTIFY_MODES.join(', ')}` };
  const out = {}; for (const k of Object.keys(DEFAULTS)) out[k] = v[k];
  return { ok: true, value: out };
}

// ── Problems other code reports (not measured by a check here) ──
// setExternalProblem(id, { level, title, detail, fix, action }) raises one item (check 'external'); clearExternalProblem(id) removes it. The
// health run includes them (notices as for any item), and the views show the current list at once, without waiting for a run.
// action: one of EXTERNAL_ACTIONS, a button the pages show with the item ('restart': "Restart your Maestro", the Settings restart with its confirm).
const EXTERNAL_LEVELS = new Set(['warn', 'critical', 'info']);
const EXTERNAL_ACTIONS = new Set(['restart']);
const externalProblems = new Map();   // id -> { id, check, level, title, detail, fix, action?, since }
function setExternalProblem(id, { level = 'warn', title, detail = '', fix = '', action = '' } = {}) {
  if (typeof id !== 'string' || !id || typeof title !== 'string' || !title) return false;
  const old = externalProblems.get(id);
  externalProblems.set(id, { id, check: 'external', level: EXTERNAL_LEVELS.has(level) ? level : 'warn', title, detail: String(detail || ''), fix: String(fix || ''), ...(EXTERNAL_ACTIONS.has(action) ? { action } : {}), since: (old && old.since) || new Date().toISOString() });
  return true;
}
function clearExternalProblem(id) { return externalProblems.delete(id); }
const listExternalProblems = () => [...externalProblems.values()].map(i => ({ ...i }));

const emptyState = () => ({ lastRun: null, lastFullRun: null, items: [], readings: { disk: {}, db: {} }, starts: [], notices: {}, lastNightlyDate: null, claudeSignedInAt: null });

function createSystemHealth(deps = {}) {
  const d = {
    probes: {}, stateFile: null, settings: () => undefined, now: () => Date.now(), zone: () => 'America/New_York',
    paths: () => ({ disk: [], bigFolders: [], databases: [], logs: [] }),
    backupState: () => null, signIns: async () => [], localModels: async () => ({ installed: false, answers: null }),
    notify: async () => ({}), log: () => {}, limitMs: 120000,
    nodeSecurity: () => null, platform: process.platform,
    codeChanges: async () => ({ ok: true, files: [], notGit: true }), selfCheckState: () => null,
    ...deps,
  };
  const log = (m) => { try { d.log(m); } catch { /* logging never stops a run */ } };
  const iso = (ms) => new Date(ms).toISOString();
  const zone = () => { try { return d.zone() || 'UTC'; } catch { return 'UTC'; } };
  const today = (ms = d.now()) => tz().localDate(zone(), ms);

  // ── Settings ──
  const warned = new Set();
  function settings() {
    let raw; try { raw = d.settings(); } catch { raw = undefined; }
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const known = {};
    for (const k of Object.keys(obj)) {
      if (Object.prototype.hasOwnProperty.call(DEFAULTS, k)) known[k] = obj[k];
      else if (!warned.has(k)) { warned.add(k); log(`[health] settings: unknown setting "${k}" ignored`); }
    }
    const v = validateSettings(known);
    if (v.ok) return v.value;
    const out = { ...DEFAULTS };
    for (const k of Object.keys(known)) {
      const one = validateSettings({ [k]: known[k] });
      if (one.ok) out[k] = one.value[k];
      else { const m = `${one.error}; the default is used for ${k}`; if (!warned.has(m)) { warned.add(m); log(`[health] settings: ${m}`); } }
    }
    // a combination that does not hold (crit above warn) falls back to the defaults for the pair
    return validateSettings(out).ok ? out : { ...DEFAULTS };
  }

  // ── State file ──
  let state = null;
  function load() {
    if (state) return state;
    const file = d.stateFile;
    let text = null;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) {
      if (e.code !== 'ENOENT') { aside(file, e.message); }
      state = emptyState(); return state;
    }
    try {
      const o = JSON.parse(text);
      if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('not an object');
      state = { ...emptyState(), ...o };
      if (!Array.isArray(state.items)) state.items = [];
      if (!Array.isArray(state.starts)) state.starts = [];
      if (!state.notices || typeof state.notices !== 'object' || Array.isArray(state.notices)) state.notices = {};
      if (!state.readings || typeof state.readings !== 'object' || Array.isArray(state.readings)) state.readings = {};
      if (!state.readings.disk || typeof state.readings.disk !== 'object') state.readings.disk = {};
      if (!state.readings.db || typeof state.readings.db !== 'object') state.readings.db = {};
    } catch (e) { aside(file, e.message); state = emptyState(); }
    return state;
  }
  function aside(file, why) {
    try { fs.copyFileSync(file, `${file}.bad`); log(`[health] ${file} could not be read (${why}); a copy was kept as ${path.basename(file)}.bad and the check starts fresh`); }
    catch (e) { log(`[health] ${file} could not be read (${why}) and could not be copied aside: ${e.message}`); }
  }
  function save() {
    const file = d.stateFile; if (!file) return false;
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`);
    let fd = null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.writeSync(fd, JSON.stringify(load(), null, 2));
      fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
      try { fs.unlinkSync(tmp); } catch { /* never made */ }
      log(`[health] could not save ${file}: ${e.message}`);
      return false;
    }
  }

  // ── Probe wrapper: its own overall time limit; never throws ──
  function guard(fn, ms = d.limitMs) {
    return new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; resolve({ ok: false, error: `ran out of time (${Math.round(ms / 1000)} s)` }); } }, ms);
      const fin = (r) => { if (done) return; done = true; clearTimeout(t); resolve(r); };
      try { Promise.resolve(fn()).then((value) => fin({ ok: true, value }), (e) => fin({ ok: false, error: (e && e.message) || String(e) })); }
      catch (e) { fin({ ok: false, error: (e && e.message) || String(e) }); }
    });
  }

  const mk = (check, id, level, title, detail = '', fix = '') => ({ id, check, level, title, detail, fix, since: null });
  const unknownItem = (check, id, what, why) => mk(check, id, 'unknown', `${what} couldn't be checked`, why ? `The check failed: ${why}.` : '', 'It will be tried again at the next check. If this keeps happening, restart your Maestro.');
  const getPaths = () => {
    let p; try { p = d.paths() || {}; } catch (e) { log(`[health] paths failed: ${e.message}`); p = {}; }
    return { disk: p.disk || [], bigFolders: p.bigFolders || [], databases: p.databases || [], logs: p.logs || [] };
  };

  // ── Daily readings: { date, <field> } per key, one per local date, 30 days ──
  function addReading(map, key, field, value, nowMs) {
    const date = today(nowMs), cutoff = tz().addDays(date, -KEEP_DAYS);
    const list = (Array.isArray(map[key]) ? map[key] : []).filter(r => r && r.date && r.date >= cutoff && r.date !== date);
    list.push({ date, [field]: value });
    list.sort((a, b) => (a.date < b.date ? -1 : 1));
    map[key] = list;
    return list;
  }
  /** The oldest reading within the last 7 days and the days to today; null when under 2 days apart. */
  function oldestWithin(list, field, nowMs) {
    const date = today(nowMs), from = tz().addDays(date, -GROWTH_DAYS);
    const first = list.find(r => r.date >= from && isNum(r[field]));
    if (!first) return null;
    const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${first.date}T00:00:00Z`)) / DAY);
    return days >= 2 ? { first, days } : null;
  }
  const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  /** "2026-11-20" -> "Nov 20" */
  const shortDate = (date) => {
    const p = String(date).split('-');
    return p.length === 3 && isNum(+p[1]) && isNum(+p[2]) ? `${MONTHS_SHORT[+p[1] - 1]} ${+p[2]}` : String(date);
  };
  /** The median of a number list, or null for an empty list. */
  const median = (xs) => {
    if (!xs.length) return null;
    const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  /** The readings within a window of days (including today) and the drop in free space from the previous day, with the days the
      span covers. null when there are under 2 readings. */
  function series(list, field, nowMs, windowDays) {
    const date = today(nowMs), from = tz().addDays(date, -windowDays);
    const rows = list.filter(r => r && r.date >= from && isNum(r[field])).map(r => ({ date: r.date, value: r[field] }));
    if (rows.length < 2) return null;
    const drops = rows.map((r, i) => (i > 0 ? rows[i - 1].value - r.value : 0));
    const span = Math.round((Date.parse(`${rows[rows.length - 1].date}T00:00:00Z`) - Date.parse(`${rows[0].date}T00:00:00Z`)) / DAY);
    return { rows, drops, span, first: rows[0].date };
  }
  /** From the 30-day series, the one-off (if any): a day whose drop in free space is more than 10 GB AND more than three times
      the median drop of the other days. Its drop is left out of the rates, and its size and date are remembered so it can be named. */
  function oneOffOf(m) {
    if (!m) return null;
    const big = m.drops.map((d, i) => (d > 10 * GB ? i : -1)).filter(i => i >= 0);
    if (big.length !== 1) return null;
    const i = big[0];
    const med = median(m.drops.filter((_, j) => j > 0 && j !== i));
    if (med !== null && m.drops[i] > 3 * med) return { size: m.drops[i], date: m.rows[i].date, i };
    return null;
  }
  /** Free space lost per day over the series (the drops added up, the one-off day's drop excluded); null when the readings do not
      span at least 2 days. */
  function rateOf(s, oneOff) {
    if (!s || s.span < 2) return null;
    const kept = s.drops.map((d, i) => (oneOff && s.rows[i].date === oneOff.date ? 0 : d));
    return kept.reduce((a, b) => a + b, 0) / s.span;
  }

  // ── Memory samples (in memory only) ──
  let samples = [];
  const isHeavy = (m) => {
    if (!m) return false;
    // swap half used counts only while memory is also short: idle pages swapped out on a roomy machine (and macOS's
    // small dynamic swap) are no sign of trouble
    const avail = isNum(m.totalBytes) && m.totalBytes > 0 && isNum(m.availableBytes) ? m.availableBytes / m.totalBytes : null;
    const swap = isNum(m.swapTotalBytes) && m.swapTotalBytes > 0 && isNum(m.swapUsedBytes) && m.swapUsedBytes >= 0.5 * m.swapTotalBytes && avail !== null && avail < 0.25;
    const low = avail !== null && avail < 0.1;
    return !!(swap || low);
  };
  async function sampleMemory() {
    const r = await guard(() => d.probes.memory());
    const at = d.now();
    if (r.ok && r.value) samples.push({ at, m: r.value });
    samples = samples.filter(s => at - s.at <= SAMPLE_WINDOW_MS);
    return r.ok;
  }

  // ── The checks ──
  function diskItems(res, set, full, nowMs, st) {
    const items = [], problems = [];
    for (const fs_ of (res && res.filesystems) || []) {
      const labels = fs_.labels || [], key = fs_.key || labels.slice().sort().join('+');
      const where = labels.length ? `Folders on it: ${labels.join(', ')}.` : '';
      // file slots first, on their own numbers: a disk that didn't report its size this time still has its file slots judged
      const inFree = fs_.inodesFreePct;
      if (isNum(inFree)) {
        // a known problem clears only clearMarginPct points above its threshold, so a reading hovering at it stays put
        const was = (st.notices[`health-inodes-${key}`] || {}).level, m = set.clearMarginPct;
        const ic = inFree < set.inodeCritPct || (was === 'critical' && inFree < set.inodeCritPct + m);
        const iw = inFree < set.inodeWarnPct || ((was === 'critical' || was === 'warn') && inFree < set.inodeWarnPct + m);
        const lv = ic ? 'critical' : iw ? 'warn' : 'ok';
        items.push(mk('inodes', `health-inodes-${key}`, lv,
          lv === 'ok' ? `File slots are fine: ${Math.round(inFree)}% free` : `Disk is almost out of file slots: ${Math.round(inFree)}% free`,
          where, lv === 'ok' ? '' : `Delete lots of small files you don't need (old caches, logs, workspaces) on ${labels.join(', ') || 'this disk'}.`));
      } else if (st.notices[`health-inodes-${key}`]) {
        // a known problem whose numbers didn't come this time is not "fixed"
        items.push(unknownItem('inodes', `health-inodes-${key}`, `File slots on ${labels.join(', ') || 'this disk'}`, 'the disk didn\'t report its file slots'));
      }
      if (!(isNum(fs_.totalBytes) && fs_.totalBytes > 0 && isNum(fs_.availBytes) && isNum(fs_.availPct))) {   // a size it doesn't report is never read as "full"
        items.push(unknownItem('disk', `health-disk-${key}`, `Disk space for ${labels.join(', ') || 'a folder'}`, 'the disk didn\'t report its size'));
        continue;
      }
      const list = addReading(st.readings.disk, key, 'availBytes', fs_.availBytes, nowMs);
      // in bytes: "under P% or under G GB" is "under the larger of the two"; a known problem clears only once free space is
      // the margin (the larger of clearMarginPct points and clearMarginGB) above it, so a disk hovering at a threshold stays put
      const tCrit = Math.max(set.diskCritPct / 100 * fs_.totalBytes, set.diskCritGB * GB);
      const tWarn = Math.max(set.diskWarnPct / 100 * fs_.totalBytes, set.diskWarnGB * GB);
      const margin = Math.max(set.clearMarginPct / 100 * fs_.totalBytes, set.clearMarginGB * GB);
      const was = (st.notices[`health-disk-${key}`] || {}).level;
      const crit = fs_.availPct < set.diskCritPct || fs_.availBytes < set.diskCritGB * GB || (was === 'critical' && fs_.availBytes < tCrit + margin);
      const warn = fs_.availPct < set.diskWarnPct || fs_.availBytes < set.diskWarnGB * GB || ((was === 'critical' || was === 'warn') && fs_.availBytes < tWarn + margin);
      let level = crit ? 'critical' : warn ? 'warn' : 'ok';
      let growth = '';
      // the level (warn/critical) follows the 7-day estimate exactly as before: the oldest reading within the last 7 days, at least 2 days old
      const g = oldestWithin(list, 'availBytes', nowMs);
      if (g) {
        const rate = (g.first.availBytes - fs_.availBytes) / g.days;
        if (rate > 0 && fs_.availBytes / rate < set.fullInDays && level === 'ok') level = 'warn';
      }
      // the estimate itself: the daily drops over this week and this month, a one-off write (a day that dropped more than 10 GB and
      // more than three times the median drop of the other days) left out of both rates and named
      const mSeries = series(list, 'availBytes', nowMs, KEEP_DAYS);
      const wSeries = series(list, 'availBytes', nowMs, GROWTH_DAYS);
      const oneOff = oneOffOf(mSeries);
      const wRate = rateOf(wSeries, oneOff);
      const mRate = (mSeries && wSeries && mSeries.first < wSeries.first) ? rateOf(mSeries, oneOff) : null;
      if (wRate && wRate > 0) {
        const daysLeft = fs_.availBytes / wRate;
        if (daysLeft < set.fullInDays) {
          let text = `full in about ${Math.max(1, Math.round(daysLeft))} days at this week's rate`;
          if (mRate && mRate > 0) text += ` (about ${Math.max(1, Math.round(fs_.availBytes / mRate))} days at this month's rate)`;
          if (oneOff) text += `; a one-off ${Math.round(oneOff.size / GB)} GB write on ${shortDate(oneOff.date)} is not counted`;
          growth = `${text}.`;
        }
      }
      const free = `${fmtBytes(fs_.availBytes)} free (${Math.round(fs_.availPct)}%)`;
      const title = level === 'critical' ? `Disk almost full: ${free}` : level === 'warn' ? `Disk getting full: ${free}` : `Disk has room: ${free}`;
      const it = mk('disk', `health-disk-${key}`, level, title, [where, growth].filter(Boolean).join(' '),
        level === 'ok' ? '' : `Clear space on ${labels.join(', ') || 'this disk'}: delete old files, logs or workspaces you don't need, or move them to another disk.`);
      items.push(it);
      if (level !== 'ok') problems.push(it);
    }
    for (const e of (res && res.errors) || []) items.push(unknownItem('disk', `health-disk-error-${e.label}`, `Disk space for ${e.label}`, e.error));
    return { items, problems };
  }

  // ── Operating-system updates ──
  const OS_FIX = {
    apt: 'Run sudo apt upgrade, then restart when convenient.',
    dnf: 'Run sudo dnf upgrade --security, then restart when convenient.',
    zypper: 'Run sudo zypper patch -g security, then restart when convenient.',
    softwareupdate: 'Open System Settings → General → Software Update.',
  };
  const OS_WAIT_DAYS = 7, LISTS_OLD_DAYS = 7;
  const days = (ms) => Math.floor(ms / DAY);
  /** A warning that has waited more than 7 days becomes critical (the notice remembers when it began). */
  function escalate(it, nowMs, st) {
    const n = st.notices[it.id], since = n && Date.parse(n.since);
    if (it.level === 'warn' && Number.isFinite(since) && nowMs - since > OS_WAIT_DAYS * DAY) {
      it.level = 'critical';
      it.title = `${it.title} (waiting ${plural(days(nowMs - since), 'day')})`;
    }
    return it;
  }
  async function osChecks({ nowMs, st, items, attempted, resolvable }) {
    for (const c of ['os-updates', 'os-lists', 'os-restart']) attempted.add(c);
    const what = 'Operating-system updates';
    const r = await guard(() => d.probes.osUpdates({ timeoutMs: Math.max(1000, d.limitMs - 10000) }));
    const o = r.ok && r.value && typeof r.value === 'object' ? r.value : null;
    if (!o || !o.kind) { items.push(unknownItem('os-updates', 'health-os-updates', what, o ? o.error || 'no package manager it recognises' : (r.ok ? 'no answer' : r.error))); return; }
    resolvable.add('os-updates');
    const listAge = isNum(o.listsRefreshedAt) ? nowMs - o.listsRefreshedAt : null;
    const fix = OS_FIX[o.kind] || '';
    const detail = listAge !== null ? `Update lists last refreshed ${days(listAge) < 1 ? "today" : `${plural(days(listAge), "day")} ago`}.` : '';
    if (!isNum(o.security)) items.push(unknownItem('os-updates', 'health-os-updates', what, o.error || 'no answer'));
    else if (isNum(o.critical) && o.critical > 0) items.push(escalate(mk('os-updates', 'health-os-updates', 'critical', `${o.critical} critical security ${o.critical === 1 ? 'update is' : 'updates are'} waiting`, detail, fix), nowMs, st));
    // macOS marks updates "recommended", not "security": named as such, and they stay a warning however long they wait
    else if (o.security > 0 && o.kind === 'softwareupdate') items.push(mk('os-updates', 'health-os-updates', 'warn', `${o.security} recommended ${o.security === 1 ? 'update is' : 'updates are'} waiting`, detail, fix));
    else if (o.security > 0) items.push(escalate(mk('os-updates', 'health-os-updates', 'warn', `${o.security} security ${o.security === 1 ? 'update is' : 'updates are'} waiting`, detail, fix), nowMs, st));
    else items.push(mk('os-updates', 'health-os-updates', 'ok', `No security updates waiting${isNum(o.pending) && o.pending > 0 ? `; ${plural(o.pending, 'other update')}` : ''}`, detail));
    if (listAge !== null) {
      resolvable.add('os-lists');
      if (listAge > LISTS_OLD_DAYS * DAY) items.push(mk('os-lists', 'health-os-lists', 'warn', `The list of available updates is ${plural(days(listAge), 'day')} old`, '', 'Run sudo apt update (or turn on automatic updates), so new security fixes are seen.'));
    }
    if (o.restartRequired === true || o.restartRequired === false) {
      resolvable.add('os-restart');
      if (o.restartRequired) {
        const pk = Array.isArray(o.restartPkgs) ? o.restartPkgs.slice(0, 10) : [];
        items.push(mk('os-restart', 'health-os-restart', 'warn', 'A restart is needed to finish installing updates', pk.length ? `Updated: ${pk.join(', ')}.` : '', 'Restart the computer when convenient; your Maestro comes back by itself if it runs as a service.'));
      } else items.push(mk('os-restart', 'health-os-restart', 'ok', 'No restart needed for updates'));
    }
  }
  function nodeCheck({ nowMs, st, items, attempted, resolvable }) {
    attempted.add('node');
    let ns = null; try { ns = d.nodeSecurity(); } catch (e) { log(`[health] nodeSecurity failed: ${e && e.message}`); }
    if (!ns || typeof ns !== 'object') return;
    resolvable.add('node');
    if (!ns.behind) { items.push(mk('node', 'health-node', 'ok', `Node.js ${ns.version} has the current security fixes`)); return; }
    const detail = [ns.date ? `published ${ns.date}` : '', ns.rated ? `rated ${ns.rated}` : '', ns.floor ? `fixed in ${ns.floor}` : ''].filter(Boolean).join(', ');
    const lv = /critical/i.test(String(ns.rated || '')) ? 'critical' : 'warn';
    items.push(escalate(mk('node', 'health-node', lv, `Node.js ${ns.version} is missing security fixes`, detail ? `${detail[0].toUpperCase()}${detail.slice(1)}.` : '', ns.how || ''), nowMs, st));
  }

  async function runChecks({ full, trigger, nowMs, set, st }) {
    const items = [];            // new items of the checks measured this run
    const attempted = new Set(); // checks this run replaces
    const resolvable = new Set(); // checks that were measured: an absent item means it is gone
    /** The "Claude is signed out" banner item (once per run); `action` makes the pages show a Sign in again button. */
    const pushSignedOut = (detail, check = 'signin') => {
      if (items.some(i => i.id === 'health-claude-signedout')) return;
      let clean = '';
      try { clean = require('../claude-auth').sanitizeSignInDetail(detail).slice(0, 200); } catch { clean = ''; }   // no link, address or long token
      const it = mk(check, 'health-claude-signedout', 'critical', "Claude is signed out on this computer: agents on Claude can't answer", clean,
        'An admin can press Sign in again and follow the steps on the page. No restart is needed.');
      it.action = 'claude-signin';
      items.push(it);
    };
    const P = getPaths();
    const add = (check, list) => { attempted.add(check); for (const i of list) items.push(i); };

    // disk + inodes
    attempted.add('disk'); attempted.add('inodes');
    const dr = await guard(() => d.probes.disk(P.disk));
    if (!dr.ok) { items.push(unknownItem('disk', 'health-disk', 'Disk space', dr.error)); }
    else {
      const { items: di, problems } = diskItems(dr.value, set, full, nowMs, st);
      for (const i of di) items.push(i);
      if (!((dr.value && dr.value.errors) || []).length) { resolvable.add('disk'); resolvable.add('inodes'); }
      if (full && problems.length) {
        const fr = await guard(() => d.probes.folderSizes(P.bigFolders));
        if (fr.ok && Array.isArray(fr.value)) {
          const top = fr.value.filter(f => f && isNum(f.bytes)).sort((a, b) => b.bytes - a.bytes).slice(0, 5);
          if (top.length) for (const p of problems) p.detail = [p.detail, `Largest: ${top.map(f => `${f.label} ${fmtBytes(f.bytes)}`).join(', ')}.`].filter(Boolean).join(' ');
        } else if (!fr.ok) log(`[health] folder sizes failed: ${fr.error}`);
      }
    }

    // memory
    attempted.add('memory');
    const mr = await guard(() => d.probes.memory());
    if (!mr.ok || !mr.value) items.push(unknownItem('memory', 'health-memory', 'Memory', mr.ok ? 'no answer' : mr.error));
    else {
      resolvable.add('memory');
      const m = mr.value;
      const recent = samples.filter(s => nowMs - s.at <= SAMPLE_WINDOW_MS);
      const sustained = recent.length >= SAMPLES_NEEDED && recent.every(s => isHeavy(s.m));
      const nums = `${fmtBytes(m.availableBytes)} of ${fmtBytes(m.totalBytes)} free${isNum(m.swapTotalBytes) && m.swapTotalBytes > 0 ? `; swap ${fmtBytes(m.swapUsedBytes)} of ${fmtBytes(m.swapTotalBytes)} used` : ''}.`;
      items.push(sustained
        ? mk('memory', 'health-memory', 'warn', 'Memory has been tight for the last 30 minutes', nums, 'Close programs you don\'t need, or restart your Maestro. If it keeps happening, add memory.')
        : mk('memory', 'health-memory', 'ok', 'Memory is fine', nums));
    }

    // sign-ins
    attempted.add('signin');
    const sr = await guard(() => d.signIns());
    if (!sr.ok || !Array.isArray(sr.value)) items.push(unknownItem('signin', 'health-signin', 'Sign-ins', sr.ok ? 'no answer' : sr.error));
    else {
      resolvable.add('signin');
      for (const s of sr.value) {
        if (!s || !(s.agents > 0)) continue;
        const id = `health-signin-${s.id}`;
        if (s.signedIn === false) {
          const signedOutItem = mk('signin', id, 'critical', `${s.name} is not signed in: ${plural(s.agents, 'agent')} can't answer`, '', `Open Settings and sign in to ${s.name} again.`);
          if (s.id === 'codex') signedOutItem.action = 'chatgpt-signin';   // the pages show a Sign in to ChatGPT button
          items.push(signedOutItem);
          // the pages filter health-signin-* out of banners; this item carries the Sign in again action
          if (s.id === 'claude') pushSignedOut('The Claude client on this computer has no sign-in.');
        }
        else if (s.signedIn === null || s.signedIn === undefined) items.push(unknownItem('signin', id, `The ${s.name} sign-in`, 'no answer'));
        else items.push(mk('signin', id, 'ok', `${s.name} is signed in`, ''));
      }
    }

    // the Maestro's own files (cheap, so quick runs look too)
    attempted.add('code');
    const cr0 = await guard(() => d.codeChanges(), 15000);
    if (!cr0.ok || !cr0.value || typeof cr0.value !== 'object') items.push(unknownItem('code', 'health-code', "Your Maestro's own files", cr0.ok ? 'no answer' : cr0.error));
    else {
      resolvable.add('code');
      const files = Array.isArray(cr0.value.files) ? cr0.value.files.map(String) : [];
      if (cr0.value.notGit) items.push(mk('code', 'health-code', 'info', "This install isn't a git checkout, so changed files can't be checked"));
      else if (files.length) {
        const first = files.slice(0, 3).join(', '), more = files.length > 3 ? ` (and ${files.length - 3} more)` : '';
        items.push(mk('code', 'health-code', 'warn', `Your Maestro's own files were changed on this computer: ${first}${more}`,
          `Changed: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ` (and ${files.length - 10} more)` : ''}. The next update will stop until they are put aside, and a change like this can break after an update.`,
          "Send the change to the project as an idea, or put it aside: Settings → Update → Put my changes aside (it is kept in git's stash, not deleted)."));
      } else items.push(mk('code', 'health-code', 'ok', "Your Maestro's own files are as shipped"));
    }

    // a self-check whose agents couldn't run (the self-check's own failures are its business: it notifies them itself)
    attempted.add('selfcheck');
    let sc = null, scFailed = false;
    try { sc = d.selfCheckState(); } catch (e) { scFailed = true; log(`[health] selfCheckState failed: ${e && e.message}`); }
    if (scFailed) items.push(unknownItem('selfcheck', 'health-selfcheck', 'The self-check', 'its last run could not be read'));
    else if (sc && typeof sc === 'object') {
      resolvable.add('selfcheck');
      const LBL = { lead: 'lead agents', host: 'ordinary agents on this computer', boxed: 'agents in a box', shared: 'agents shared with a member' };
      // only a turn that threw (decision D4): untried steps and check files that couldn't be set up are the self-check's own
      // business; a run stored before the 'threw' mark is read by its "Couldn't run:" note
      const allErrs = Object.entries(sc.classes || {}).filter(([, r]) => r && r.status === 'error' && (r.threw === true || /^Couldn't run: /.test(String(r.note || ''))));
      const why = (r) => String(r.note || 'no reason given').replace(/^Couldn't run: /, '');
      // a class that failed because the Claude client is signed out gets its own item, with the "Sign in again" action
      // (only the Claude client's own sentence counts, never generic words like "invalid API key"; and when the self-check
      // state says which model ran the class, only a claude-sdk/ model counts)
      // Provider provenance: a named model decides (only claude-sdk/ counts); with no named model ('auto' or nothing) only
      // the sentences that can come from no other provider count.
      const isSignedOut = (r) => {
        const text = why(r);
        const classModel = typeof r?.model === 'string' ? r.model.trim() : '';
        const runModel = typeof sc.model === 'string' ? sc.model.trim() : '';
        const model = classModel || runModel;
        if (model && model !== 'auto') {
          return model.startsWith('claude-sdk/') &&
            require('../claude-auth').CLAUDE_SIGNIN_RE.test(text);
        }
        return /\bclaude auth login\b|\byour claude\.ai login expired\b/i.test(text);
      };
      // a signed-out failure from before the owner's latest in-app Claude sign-in is stale: ignored, and not an error either
      const signedInAt = isNum(st.claudeSignedInAt) ? st.claudeSignedInAt : 0;
      const finishedAt = Date.parse(sc.finishedAt);
      const staleSignedOut = (r) => signedInAt > 0 && Number.isFinite(finishedAt) && finishedAt <= signedInAt && isSignedOut(r);
      const signedOut = allErrs.filter(([, r]) => isSignedOut(r) && !staleSignedOut(r));
      const errs = allErrs.filter(([, r]) => !isSignedOut(r) && !staleSignedOut(r));
      if (signedOut.length) pushSignedOut(why(signedOut[0][1]), 'selfcheck');
      if (errs.length) {
        const at = Date.parse(sc.finishedAt || sc.startedAt);
        const when = Number.isFinite(at) ? ` Checked ${(() => { try { return tz().stamp(at, zone()); } catch { return new Date(at).toISOString(); } })()}.` : '';
        items.push(mk('selfcheck', 'health-selfcheck', 'critical', `Agents couldn't run in the self-check: ${why(errs[0][1])}`,
          `${errs.slice(0, 3).map(([k, r]) => `${LBL[k] || k}: ${why(r)}`).join('; ')}.${when}`,
          "Your agents may not be answering. Open Settings → Status → Self-check; if a recent change to your Maestro's files caused it, put the change aside (Settings → Update)."));
      } else if (!signedOut.length) items.push(mk('selfcheck', 'health-selfcheck', 'ok', 'The last self-check ran'));
    }

    // problems other code reported (quick runs too): an absent one is gone
    attempted.add('external'); resolvable.add('external');
    for (const i of listExternalProblems()) items.push({ ...i, since: null });

    if (!full) return { items, attempted, resolvable };

    // operating-system updates and the Node.js security watch (full runs only; on macOS the slow softwareupdate waits for a full run that isn't the start run)
    if (typeof d.probes.osUpdates === 'function' && !(d.platform === 'darwin' && trigger === 'start')) await osChecks({ nowMs, st, items, attempted, resolvable });
    nodeCheck({ nowMs, st, items, attempted, resolvable });

    // databases
    attempted.add('db'); resolvable.add('db');
    for (const entry of P.databases) {
      // { file, name } (name = its path inside data/, so two files with one name in different folders stay apart), or a path
      const file = entry && typeof entry === 'object' ? entry.file : entry;
      const base = entry && typeof entry === 'object' && entry.name ? String(entry.name) : path.basename(String(file)), id = `health-db-${base}`;
      const r = await guard(() => d.probes.dbCheck(file));
      if (!r.ok || !r.value) { items.push(unknownItem('db', id, `The ${base} database`, r.ok ? 'no answer' : r.error)); continue; }
      const v = r.value;
      if (v.ok === false) items.push(mk('db', id, 'critical', `A database is damaged: ${base}`, String(v.result || '').slice(0, 300), 'Restore it from a backup: Settings → Backups. Don\'t delete it.'));
      else if (v.ok === null || v.ok === undefined) items.push(unknownItem('db', id, `The ${base} database`, v.result));
      else {
        let detail = isNum(v.bytes) ? `Size ${fmtBytes(v.bytes)}.` : '';
        if (isNum(v.bytes)) {
          const list = addReading(st.readings.db, base, 'bytes', v.bytes, nowMs);
          const g = oldestWithin(list, 'bytes', nowMs);
          if (g) detail += ` ${v.bytes >= g.first.bytes ? 'Grew' : 'Shrank'} ${fmtBytes(Math.abs(v.bytes - g.first.bytes))} in the last ${g.days} days.`;
        }
        items.push(mk('db', id, 'ok', `Database is fine: ${base}`, detail));
      }
    }

    // backups
    attempted.add('backups'); resolvable.add('backups');
    let bs = null; try { bs = d.backupState(); } catch (e) { log(`[health] backupState failed: ${e.message}`); }
    if (bs) {
      if (bs.enabled === false) items.push(mk('backups', 'health-backups', 'info', 'Nightly backups are off', '', 'Turn them on in Settings → Backups.'));
      else {
        // with no backup yet, the wait counts from when backups were set up (as the backup page's own check does), so a
        // fresh setup isn't an alarm before its first night
        const last = bs.lastOkAt ? Date.parse(bs.lastOkAt) : NaN, setUp = bs.setUpAt ? Date.parse(bs.setUpAt) : NaN;
        const from = Number.isFinite(last) ? last : setUp;
        const ageH = Number.isFinite(from) ? Math.max(0, nowMs - from) / HOUR : Infinity;
        const fix = 'Open Settings → Backups and run a backup now. If it fails, read the reason there.';
        const what = Number.isFinite(last) ? `The last backup was ${Math.floor(ageH)} hours ago` : Number.isFinite(setUp) ? `No backup has finished in the ${Math.floor(ageH)} hours since backups were set up` : 'No backup has finished yet';
        const lv = ageH >= set.backupCritHours ? 'critical' : ageH >= set.backupWarnHours ? 'warn' : 'ok';
        items.push(mk('backups', 'health-backups', lv, lv === 'ok' ? `Backups are working: ${what.toLowerCase()}` : what, lv === 'ok' ? '' : `Backups should finish at least every ${set.backupWarnHours} hours.`, lv === 'ok' ? '' : fix));
      }
    }

    // restarts
    attempted.add('restarts'); resolvable.add('restarts');
    const n24 = st.starts.filter(t => isNum(t) && nowMs - t <= DAY).length;
    const rl = n24 >= 20 ? 'critical' : n24 >= 6 ? 'warn' : 'ok';
    items.push(mk('restarts', 'health-restarts', rl, `Your Maestro restarted ${plural(n24, 'time')} in the last 24 hours`, rl === 'ok' ? '' : 'Something keeps stopping it.', rl === 'ok' ? '' : 'Look at the log for the reason it stops, or ask for help.'));

    // logs
    attempted.add('logs');
    const lr = await guard(() => d.probes.fileSizes(P.logs));
    if (!lr.ok || !Array.isArray(lr.value)) items.push(unknownItem('logs', 'health-logs', 'The log files', lr.ok ? 'no answer' : lr.error));
    else {
      resolvable.add('logs');
      const files = lr.value.filter(f => f && isNum(f.bytes));
      const unreadable = lr.value.filter(f => f && !isNum(f.bytes) && !f.missing);   // a missing log is fine; one it couldn't read says nothing
      const total = files.reduce((a, f) => a + f.bytes, 0);
      const big = files.filter(f => f.bytes > GB).sort((a, b) => b.bytes - a.bytes);
      if (big.length) items.push(mk('logs', 'health-logs', 'warn', `A log file is very large: ${path.basename(big[0].path)} ${fmtBytes(big[0].bytes)}`, `All logs together: ${fmtBytes(total)}.${big.length > 1 ? ` ${big.length} files are over 1 GB.` : ''}`, 'Delete or archive the old log file, then restart your Maestro.'));
      else if (unreadable.length) items.push(unknownItem('logs', 'health-logs', 'The log files', `${unreadable.map(f => path.basename(f.path)).join(', ')} couldn't be read`));
      else {
        const top = files.slice().sort((a, b) => b.bytes - a.bytes)[0];
        items.push(mk('logs', 'health-logs', 'ok', `Logs are a normal size: ${fmtBytes(total)} together`, top ? `Largest: ${path.basename(top.path)} ${fmtBytes(top.bytes)}.` : ''));
      }
    }

    // clock
    attempted.add('clock');
    const cr = await guard(() => d.probes.clock());
    if (!cr.ok || !cr.value) items.push(unknownItem('clock', 'health-clock', 'The clock', cr.ok ? 'no answer' : cr.error));
    else {
      resolvable.add('clock');
      if (cr.value.synced === false) items.push(mk('clock', 'health-clock', 'warn', 'This computer\'s clock isn\'t synced', 'A wrong clock breaks schedules and sign-ins.', 'Turn on automatic time in the computer\'s date and time settings.'));
      else if (cr.value.synced === true) items.push(mk('clock', 'health-clock', 'ok', 'The clock is synced'));
      else if (st.notices['health-clock']) items.push(unknownItem('clock', 'health-clock', 'The clock', 'it didn\'t say whether it is synced'));   // not "fixed" without an answer
      else items.push(mk('clock', 'health-clock', 'info', 'This computer doesn\'t report clock sync'));
    }

    // local models
    attempted.add('local-models');
    const lm = await guard(() => d.localModels());
    if (!lm.ok || !lm.value) items.push(unknownItem('local-models', 'health-local-models', 'The local models', lm.ok ? 'no answer' : lm.error));
    else {
      resolvable.add('local-models');
      if (lm.value.installed) {
        if (lm.value.answers === false) items.push(mk('local-models', 'health-local-models', 'warn', 'Your local models aren\'t answering', 'They are installed but don\'t reply.', 'Start the local model program, or restart your Maestro.'));
        else if (lm.value.answers === null || lm.value.answers === undefined) items.push(unknownItem('local-models', 'health-local-models', 'The local models', 'no answer'));
        else items.push(mk('local-models', 'health-local-models', 'ok', 'Local models are answering'));
      }
    }
    return { items, attempted, resolvable };
  }

  // ── Notices ──
  async function send(payload, urgency) {
    try { await d.notify(payload, { urgency }); return true; }
    catch (e) { log(`[health] notice "${payload.title}" not delivered: ${(e && e.message) || e}; it will be tried again at the next check`); return false; }
  }

  async function judge(items, resolvable, { nightly, nowMs, set, st }) {
    const date = today(nowMs);
    const seen = new Set();
    for (const it of items) {
      seen.add(it.id);
      let n = st.notices[it.id];
      if (it.level === 'warn' || it.level === 'critical') {
        // a problem that cleared while its "fixed" was held back (clearedAt) and is back: within 6 hours of its notice it is the
        // same problem (not told again unless worse); later it is a new problem and is told again
        if (n && n.clearedAt) {
          const at = Date.parse(n.notifiedAt);
          if (Number.isFinite(at) && nowMs - at < QUIET_MS) n.clearedAt = null;
          else { delete st.notices[it.id]; n = null; }
        }
        const fresh = () => ({ level: it.level, since: iso(nowMs), nights: 0, notifiedLevel: null, notifiedAt: null, title: it.title, check: it.check, lastNightDate: null, clearedAt: null });
        if (!n) n = st.notices[it.id] = fresh();
        n.level = it.level; n.title = it.title; n.check = it.check;
        it.since = n.since;
        if (nightly && n.lastNightDate !== date) { n.nights = (n.nights || 0) + 1; n.lastNightDate = date; }
        if (it.level === 'critical') {
          if (set.notify !== 'off' && n.notifiedLevel !== 'critical') {
            if (await send({ title: `Health: ${it.title}`, body: [it.detail, it.fix].filter(Boolean).join("\n"), url: '/?health=1', tag: `health-${it.id}` }, 'high')) { n.notifiedLevel = 'critical'; n.notifiedAt = iso(d.now()); }
          }
        } else if (set.notify === 'warnings' && n.nights >= set.warnNights && !n.notifiedLevel) {
          if (await send({ title: `Health: ${it.title}`, body: [it.detail, it.fix].filter(Boolean).join("\n"), url: '/?health=1', tag: `health-${it.id}` }, 'normal')) { n.notifiedLevel = 'warn'; n.notifiedAt = iso(d.now()); }
        }
      } else if (it.level === 'ok' || it.level === 'info') {
        if (n) await resolve(it.id, n, set, st);
      } else if (n) it.since = n.since;   // unknown: nothing changes
    }
    for (const [id, n] of Object.entries(st.notices)) {
      if (seen.has(id)) continue;
      if (resolvable.has(n.check)) await resolve(id, n, set, st);
    }
  }
  async function resolve(id, n, set, st) {
    if (n.notifiedLevel && set.notify !== 'off') {
      // at most one change per item in 6 hours: a problem notified less than 6 hours ago stays open (no "fixed" yet); if it
      // comes back meanwhile it is the same problem and is not told again, unless it gets worse
      const at = Date.parse(n.notifiedAt);
      if (Number.isFinite(at) && d.now() - at < QUIET_MS) {
        // held open, but cleared: its level no longer holds the clearing margin, and a return is judged by clearedAt
        if (!n.clearedAt) n.clearedAt = iso(d.now());
        n.level = 'ok';
        return;
      }
      const ok = await send({ title: 'Health: fixed', body: `Back to normal: ${n.title}.`, url: '/?health=1', tag: `health-${id}` }, 'normal');
      if (!ok) return;   // kept: the next run tells again
    }
    delete st.notices[id];
  }

  // ── A run ──
  let running = null;
  async function doRun(trigger, full) {
    const set = settings(), st = load(), startedAt = d.now();
    const r = await runChecks({ full, trigger, nowMs: startedAt, set, st });
    const carried = (st.items || []).filter(i => i && !r.attempted.has(i.check));
    const items = [...carried, ...r.items];
    await judge(items, r.resolvable, { nightly: trigger === 'nightly', nowMs: startedAt, set, st });
    items.sort((a, b) => (LEVEL_RANK[a.level] - LEVEL_RANK[b.level]) || (a.id < b.id ? -1 : 1));
    const lastRun = { startedAt: iso(startedAt), finishedAt: iso(d.now()), trigger, full: !!full };
    st.items = items; st.lastRun = lastRun; if (full) st.lastFullRun = lastRun;
    save();
  }
  // A run asked for while one is going is kept (one at most) and starts, as a quick run, when the running one ends: the
  // asker (the self-check, right after its run) wants the newest state judged, and the running one may have read it before.
  let pending = null;
  function run({ trigger = 'manual', full = true } = {}) {
    if (running) { if (!pending && (trigger === 'selfcheck' || trigger === 'signin')) pending = { trigger, full: false }; return running; }
    if (!settings().enabled) return Promise.resolve(view());
    running = doRun(trigger, full !== false)
      .catch((e) => { log(`[health] run failed: ${(e && e.stack) || e}`); })
      .then(() => {
        running = null;
        const next = pending; pending = null;
        if (next && settings().enabled) run(next).catch(() => {});
        return view();
      });
    return running;
  }
  const isRunning = () => !!running;
  /** The owner just signed in to Claude here: a stored self-check failure that finished before now no longer counts. Never throws. */
  function noteClaudeSignedIn(atMs = Date.now()) {
    try {
      const at = Number(atMs);
      const s = load();
      s.claudeSignedInAt = Number.isFinite(at) && at > 0 ? at : Date.now();
      save();
      return true;
    } catch { return false; }
  }

  // ── What people see ──
  // The stored items, with the problems other code reports as they are NOW (raised or cleared since the last run).
  function liveItems(st) {
    const stored = (st.items || []).filter(Boolean);
    const sinceOf = new Map(stored.filter(i => i.check === 'external').map(i => [i.id, i.since]));
    const ext = listExternalProblems().map(i => ({ ...i, since: sinceOf.get(i.id) || i.since || null }));
    if (!ext.length && !sinceOf.size) return stored;
    return stored.filter(i => i.check !== 'external').concat(ext)
      .sort((a, b) => ((LEVEL_RANK[a.level] ?? 9) - (LEVEL_RANK[b.level] ?? 9)) || (a.id < b.id ? -1 : 1));
  }
  function view() {
    const st = load();
    const items = liveItems(st).map(i => {
      const n = st.notices[i.id];
      return { id: i.id, check: i.check, level: i.level, title: i.title, detail: i.detail || '', fix: i.fix || '', ...(i.action ? { action: i.action } : {}), since: i.since || null, notified: !!(n && n.notifiedLevel) };
    });
    return {
      settings: settings(), running: isRunning(), lastRun: st.lastRun || null, items,
      critical: items.filter(i => i.level === 'critical').length, warnings: items.filter(i => i.level === 'warn').length,
    };
  }
  const problems = () => liveItems(load()).filter(i => i.level === 'warn' || i.level === 'critical');
  const readinessItems = () => problems().filter(i => !i.id.startsWith('health-signin-')).map(i => ({ id: i.id, level: i.level, title: i.title, detail: i.detail || '', fix: i.fix || '', action: i.action || null }));
  const briefItems = () => problems().map(i => ({ id: i.id, level: i.level, title: i.title, detail: i.detail || '', fix: i.fix || '', since: i.since || null }));
  const bannerItems = () => problems().filter(i => i.level === 'critical' && !i.id.startsWith('health-signin-')).map(i => ({ id: i.id, level: i.level, title: i.title, detail: i.detail || '', fix: i.fix || '', action: i.action || null, since: i.since || null }));

  // ── Scheduling ──
  let startTimer = null, sampleTimer = null;
  const sched = createScheduler({
    now: () => d.now(), zone, settings,
    getStored: () => { const s = load(); return { lastRun: s.lastFullRun, lastNightlyDate: s.lastNightlyDate }; },
    setStored: (p) => { const s = load(); if ('lastNightlyDate' in p) s.lastNightlyDate = p.lastNightlyDate; save(); },
    isRunning, run: (a) => run({ trigger: a.trigger, full: true }), log, label: 'health', slotField: 'checkAt',
  });

  function stop() {
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    if (sampleTimer) { clearInterval(sampleTimer); sampleTimer = null; }
    sched.stop();
  }
  function start() {
    stop();
    const st = load(), nowMs = d.now();
    st.starts = [...st.starts.filter(t => isNum(t) && nowMs - t <= 7 * DAY), nowMs];
    save();
    const set = settings();
    // the nightly schedule and the memory samples are always armed: each looks at "enabled" when it fires, so checks
    // turned on later in Settings run that night without a restart
    sched.schedule();
    sampleTimer = setInterval(() => { if (settings().enabled) sampleMemory().catch(() => {}); }, SAMPLE_EVERY_MS);
    if (sampleTimer.unref) sampleTimer.unref();
    if (!set.enabled) return;
    if (set.afterStart) {
      startTimer = setTimeout(() => {
        startTimer = null;
        const last = load().lastFullRun, t = last ? Date.parse(last.startedAt) : NaN;
        const full = !(t > 0) || d.now() - t >= FULL_GAP_MS;
        Promise.resolve(run({ trigger: 'start', full })).catch(e => log(`[health] start run failed: ${e && e.message}`));
      }, START_DELAY_MS);
      if (startTimer.unref) startTimer.unref();
    }
  }

  return { run, isRunning, noteClaudeSignedIn, settings, view, readinessItems, briefItems, bannerItems, start, stop, sampleMemory };
}

/** The sign-in routes call this: records the time on the server's health instance. Never throws. */
function noteClaudeSignedIn(atMs = Date.now()) {
  try { return require('./wire').getSystemHealth().noteClaudeSignedIn(atMs); } catch { return false; }
}

module.exports = { createSystemHealth, noteClaudeSignedIn, validateSettings, DEFAULTS, setExternalProblem, clearExternalProblem, listExternalProblems };
