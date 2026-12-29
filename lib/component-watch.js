'use strict';
/**
 * The component watch: notices new releases of the software My Maestro relies on. Codex (the ChatGPT client) is updated
 * by itself (a release a day old, Codex idle, with a way back); a newer Claude client is staged and applied by itself with
 * a restart once the hub is quiet (setting clientUpdateRestart 'auto' | 'off'); the local engines are only reported.
 * Both announce themselves to the pages with the hub_update event.
 * State: data/component-watch.json (mode 600, written atomically).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(ROOT, 'data', 'component-watch.json');
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const FIRST_DELAY_MS = 10 * 60 * 1000;
const FIRST_SOON_MS = 60 * 1000;   // a new install (no account yet) or a Claude client never checked
const MAX_RETRIES = 6;
const VERSION_RE = /^[vb]?[0-9][0-9A-Za-z.+-]{0,40}$/;   // 'b' is llama.cpp's tag prefix

const URLS = {
  codex: 'https://registry.npmjs.org/@openai%2fcodex',
  claude: 'https://registry.npmjs.org/@anthropic-ai%2fclaude-agent-sdk',
  'llama-swap': 'https://api.github.com/repos/mostlygeek/llama-swap/releases/latest',
  // the build releases (bNNNNN) are prereleases and "latest" is a differently named release: the newest few releases, highest build tag
  // (newestBuildTag). Not per_page=30 (each release has dozens of assets: megabytes) and not the tags endpoint (sorted by name: the
  // bNNNNN build tags are not on its first page)
  'llama.cpp': 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=5',
};
const NAMES = {
  codex: 'Codex (the ChatGPT client)',
  claude: 'Claude client',
  'llama-swap': 'llama-swap',
  'llama.cpp': "llama.cpp (your Maestro's build)",
};
const ORDER = ['codex', 'claude', 'llama-swap', 'llama.cpp'];

const validVersion = (v) => (typeof v === 'string' && VERSION_RE.test(v) ? v : null);

/** The llama-server is the hub's own build: the Build llama.cpp button's ('hub build'), or one an engine update made (<…>/llama.cpp-bNNNNN or llama.cpp-bNNNNN-rN, then /build/bin/llama-server). */
function hubBuild(srv) {
  return !!(srv && (srv.source === 'hub build' || /[\\/]llama\.cpp-b\d+(?:-r\d+)?[\\/]build[\\/]bin[\\/]llama-server$/.test(String(srv.path || ''))));
}
/** The newest build release of llama.cpp in a GitHub release list (entries with `tag_name`; `name` is accepted too):
 *  the highest non-draft bNNNNN tag by its number (b10000 > b9999), or null. */
function newestBuildTag(list) {
  const tags = (Array.isArray(list) ? list : []).filter(r => r && r.draft !== true && /^b\d+$/.test(String(r.tag_name || r.name || ''))).map(r => String(r.tag_name || r.name));
  return tags.length ? tags.sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0] : null;
}
/** Numeric compare per dot-separated part; a leading v or b (tags) is ignored. -> negative, 0 or positive (NaN-safe: bad = 0) */
function compareVersions(a, b) {
  const parts = (s) => String(s == null ? '' : s).replace(/^[^0-9]*/, '').split('.').map(p => { const n = parseInt(p, 10); return Number.isFinite(n) ? n : 0; });
  const pa = parts(a); const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** From an npm registry document: { latest, cooled } (newest stable, newest stable published >= 24 h before now). */
function pickNpm(doc, nowMs) {
  const time = doc && typeof doc === 'object' && doc.time && typeof doc.time === 'object' ? doc.time : null;
  if (!time) return null;
  let latest = null; let cooled = null;
  for (const [v, iso] of Object.entries(time)) {
    if (!validVersion(v) || v.includes('-') || !/^[0-9]/.test(v)) continue;
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) continue;
    if (!latest || compareVersions(v, latest) > 0) latest = v;
    if (t <= nowMs - DAY_MS && (!cooled || compareVersions(v, cooled) > 0)) cooled = v;
  }
  return latest ? { latest, cooled } : null;
}

const MAX_BODY = 30 * 1024 * 1024;   // the npm document of a busy package is large; anything beyond this is not read

function defaultFetchJson(url, fetchImpl = (typeof fetch === 'function' ? fetch : null)) {
  return (async () => {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 15000);
      try {
        const r = await fetchImpl(url, { signal: ctl.signal, headers: { 'User-Agent': 'MyMaestroAI-component-watch', Accept: 'application/json' } });
        if (!r || !r.ok) return null;
        const len = Number(r.headers && typeof r.headers.get === 'function' ? r.headers.get('content-length') : NaN);
        if (Number.isFinite(len) && len > MAX_BODY) return null;
        const text = await r.text();
        if (typeof text !== 'string' || text.length > MAX_BODY) return null;
        return JSON.parse(text);
      } finally { clearTimeout(timer); }
    } catch { return null; }
  })();
}

/** Is the Codex that runs here the one this hub installed (inside its own prefix)? */
function defaultCodexManaged() {
  try {
    const { resolveBinary, withNode } = require('./codex-cli');
    const { codexPrefix } = require('./codex-cli/setup');
    const bin = resolveBinary(withNode(process.env));
    if (!bin) return false;
    const prefix = path.resolve(codexPrefix(process.env));
    return path.resolve(bin).startsWith(prefix + path.sep);
  } catch { return false; }
}

const NOT_MANAGED = 'This Codex is not the one your Maestro installed; update it the way it was installed.';

function defaultClaudeInstalled() {
  try {
    let p;
    try { p = require.resolve('@anthropic-ai/claude-agent-sdk/package.json', { paths: [ROOT] }); } catch { p = path.join(ROOT, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'); }
    const v = JSON.parse(fs.readFileSync(p, 'utf8')).version;
    return typeof v === 'string' ? v : null;
  } catch { return null; }
}

function createComponentWatch(deps = {}) {
  const d = deps;
  const guard = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
  const stateFile = d.stateFile || STATE_FILE;
  const fetchJson = d.fetchJson || defaultFetchJson;
  const now = d.now || (() => Date.now());
  const log = d.log || (() => {});
  const setTimer = d.setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; });
  const clearTimer = d.clearTimer || ((t) => clearTimeout(t));
  const setting = () => guard(() => (d.setting ? d.setting() : require('./settings').getSetting('componentUpdates', {})) || {}, {});
  const codexInstalled = () => guard(() => (d.codexInstalled ? d.codexInstalled() : require('./codex-cli/update').installedCodexVersion()), null);
  const codexInUse = () => guard(() => (d.codexInUse ? !!d.codexInUse() : false), false);
  const codexManaged = () => guard(() => (d.codexManaged ? !!d.codexManaged() : defaultCodexManaged()), false);
  // Under test the real Codex installer, updater and recovery are never the default: a test must pass its own (fails closed).
  const underTest = () => { try { return !!require('./claude-signin-guard').underTest(); } catch { return true; } };
  const recoverFn = (o) => (d.recoverCodex ? d.recoverCodex(o) : underTest() ? Promise.resolve({ recovered: false, error: 'the real Codex recovery is never used under test' }) : require('./codex-cli/update').recoverCodex(o));
  const updateLockActive = () => guard(() => !!require('./codex-cli/update-lock').active(), false);
  const claudeInstalled = () => guard(() => (d.claudeInstalled ? d.claudeInstalled() : defaultClaudeInstalled()), null);
  const claudeOffered = () => guard(() => (d.claudeOffered ? d.claudeOffered() : null), null);
  const installDir = d.installDir || ROOT;
  const clientStaging = () => (d.clientStaging || require('./client-staging'));
  // Is any agent working? An error counts as busy (a client must never be staged or a restart asked in the middle of a turn).
  const agentsBusy = () => { try { const a = d.activeAgents ? d.activeAgents() : require('./hub-events').events.activeAgents(); return !Array.isArray(a) || a.length > 0; } catch { return true; } };
  // clientUpdateRestart: 'auto' (default: a staged client is applied by itself when the hub is quiet) | 'off' (stage only, the notice stays)
  const restartSetting = () => guard(() => { const v = String((d.clientUpdateRestart ? d.clientUpdateRestart() : require('./settings').getSetting('clientUpdateRestart', 'auto')) || 'auto'); return v === 'off' ? 'off' : 'auto'; }, 'auto');
  // A deep research run in progress? Unknowable (no way to ask, or an error) counts as busy.
  const researchBusy = () => { try { return d.researchBusy ? !!d.researchBusy() : true; } catch { return true; } };
  // A Claude or ChatGPT sign-in attempt running? An error counts as busy.
  const SIGNIN_ACTIVE = ['starting', 'installing', 'link', 'checking'];
  const signInBusy = () => {
    try {
      if (d.signInBusy) return !!d.signInBusy();
      for (const mod of ['./claude-signin', './codex-signin']) {
        const st = require(mod).getSignIn().state();
        if (st && SIGNIN_ACTIVE.includes(st.state)) return true;
      }
      return false;
    } catch { return true; }
  };
  // Work that would stop with a restart (the hub's own jobs); the server answers it, the default is none.
  const restartBlocked = () => { try { return d.restartBlocked ? !!d.restartBlocked() : false; } catch { return true; } };
  const quiet = () => !agentsBusy() && !researchBusy() && !signInBusy() && !restartBlocked();
  const publishEvent = (type, data) => { try { if (d.publish) d.publish(type, data); else require('./hub-events').events.publish(type, data, { keep: false }); } catch (e) { log(`could not publish ${type}: ${(e && e.message) || e}`); } };
  const requestRestartFn = (o) => {
    if (d.requestRestart) return d.requestRestart(o);
    if (require('./claude-signin-guard').underTest()) throw new Error('a restart is never asked under test');
    return require('./restart').requestRestart(o);
  };
  // The hub-wide restart gate (lib/restart): closed from just before the last quiet check until the process exits.
  const gate = () => (d.restartGate || require('./restart').restartGate);
  const installCodexFn = (o) => (d.installCodex ? d.installCodex(o) : underTest() ? Promise.resolve({ ok: false, bin: null, error: 'the real Codex installer is never used under test' }) : require('./codex-cli/setup').installCodexAsync(o));
  const updateCodexFn = (o) => (d.updateCodex ? d.updateCodex(o) : underTest() ? Promise.resolve({ ok: false, from: null, to: null, rolledBack: false, error: 'the real Codex updater is never used under test' }) : require('./codex-cli/update').updateCodex(o));
  const discover = async () => {
    try {
      if (d.discover) return await d.discover();
      const md = require('./model-discovery');
      await md.runDiscovery({ again: true });
      return md.getDiscoveredModels();
    } catch (e) { log(`discovery failed: ${e && e.message}`); return null; }
  };
  const codexModels = () => guard(() => {
    const list = d.codexModels ? d.codexModels() : (require('./model-discovery').getDiscoveredModels()['codex-cli'] || []);
    return (Array.isArray(list) ? list : []).map(m => (m && typeof m === 'object' ? m.id : m)).filter(x => typeof x === 'string');
  }, []);
  const localStatus = async () => {
    try {
      if (d.localStatus) return await d.localStatus();
      const st = await require('./local-models').getLocalModels().status();
      // The hub's own llama.cpp build reports its build number ("version: 1.1.0-dev (build 6123, commit abc)", or "version: 6123 (abc)" in
      // older builds), which the releases tag as b6123.
      const srv = st && (st.detect || st).llamaServer;
      if (srv && srv.path && hubBuild(srv) && !srv.version) {
        srv.version = await new Promise((resolve) => {
          try {
            require('child_process').execFile(srv.path, ['--version'], { encoding: 'utf8', timeout: 10000 }, (err, stdout, stderr) => {
              const out = `${stdout || ''}\n${stderr || ''}`;
              const m = /\bbuild\s+(\d+)/i.exec(out) || /version:\s*(\d+)/.exec(out);
              resolve(m ? `b${m[1]}` : null);
            });
          } catch { resolve(null); }
        });
      }
      return st;
    } catch { return null; }
  };

  let state = null;          // { components: { id: {...} }, retries }
  let unreadable = false;
  let running = null;
  let updating = false;
  let retryTimer = null;
  let firstTimer = null;
  let dailyTimer = null;

  function load() {
    if (state) return state;
    state = { components: {}, retries: 0 };
    let raw = null;
    try { raw = fs.readFileSync(stateFile, 'utf8'); } catch { return state; }
    try {
      const j = JSON.parse(raw);
      if (j && typeof j === 'object' && j.components && typeof j.components === 'object') {
        const comps = {};
        for (const [k, v] of Object.entries(j.components)) if (v && typeof v === 'object' && !Array.isArray(v)) comps[k] = v;   // only plain objects
        state = { components: comps, retries: Number(j.retries) || 0 };
      } else unreadable = true;
    } catch { unreadable = true; }
    return state;
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      if (unreadable) {
        try { fs.copyFileSync(stateFile, `${stateFile}.bad`); } catch { /* keep going */ }
        unreadable = false;
      }
      const tmp = `${stateFile}.tmp-${process.pid}`;
      const fd = fs.openSync(tmp, 'w', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(state, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, stateFile);
    } catch (e) { log(`could not save the state: ${e && e.message}`); }
  }
  const rec = (id) => { const s = load(); return (s.components[id] = s.components[id] || {}); };

  async function fetchLatest(id) {
    const doc = await (async () => { try { return await fetchJson(URLS[id]); } catch { return null; } })();
    if (!doc) return null;
    if (id === 'codex' || id === 'claude') return pickNpm(doc, now());
    const tag = validVersion(id === 'llama.cpp' ? newestBuildTag(doc) : doc && doc.tag_name);
    return tag ? { latest: tag, cooled: null } : null;
  }

  async function refreshOne(id, installed) {
    const c = rec(id);
    c.installed = installed;
    c.checkedAt = now();
    const got = await fetchLatest(id);
    if (got) {
      c.latest = got.latest;
      c.cooled = got.cooled;
    }
    c.fresh = !!got;   // this check reached the registry: only then may an update start from it (review r4: offline retries)
    return c;
  }

  const codexMode = () => { const m = String(setting().codex || 'auto'); return m === 'notify' || m === 'off' ? m : 'auto'; };
  const newerCooled = (c) => !!(c && c.installed && c.cooled && compareVersions(c.cooled, c.installed) > 0);

  async function runUpdate() {
    const c = rec('codex');
    const beforeModels = codexModels();
    const from = c.installed;
    let r;
    publishEvent('hub_update', { phase: 'updating', what: 'codex', version: c.cooled || null });
    try { r = await updateCodexFn({ before: new Date(now() - DAY_MS) }); } catch (e) { r = { ok: false, error: `Codex update failed: ${(e && e.message) || e}` }; }
    r = r || { ok: false, error: 'Codex update failed.' };
    publishEvent('hub_update', r.ok ? { phase: 'done', what: 'codex', version: r.to || c.cooled || null } : { phase: 'failed', what: 'codex' });
    if (r.ok) { try { Promise.resolve(d.ensureCodexBox ? d.ensureCodexBox({ reason: 'codex-updated' }) : require('./net/codex-box').ensureCodexBoxImage({ reason: 'codex-updated' })).catch(() => {}); } catch { /* the box image is built later */ } }   // the box follows the host's Codex version (background)
    await discover();
    const afterModels = codexModels();
    const unlocks = afterModels.filter(m => !beforeModels.includes(m));
    c.installed = codexInstalled() || c.installed;
    c.waiting = null;
    c.lastUpdate = { at: now(), from: r.from || from || null, to: r.to || null, ok: !!r.ok, rolledBack: !!r.rolledBack, error: r.error || null, unlocks: r.ok ? unlocks : [] };
    // Only a release that was installed and then failed is not tried again; a copy, npm or network failure is not the
    // release's fault, so the next check tries again.
    if (!r.ok && r.to && r.from && r.to !== r.from) c.failedFor = c.cooled || null; else c.failedFor = null;
    return r;
  }

  const CLAUDE_READY = (v) => `Claude client ${v} is ready; it starts with your Maestro's next restart.`;
  const CLAUDE_FAILED = (v, keeps) => `Claude client ${v} could not be installed; your Maestro keeps ${keeps}.`;
  let stagingNow = false;
  let codexInstallTried = false;

  /** Keep the Claude client's notice true: ready (staged, waiting for a restart) or gone (applied or dropped). */
  function syncClaudeNotice(c) {
    let ready = null; try { ready = clientStaging().readReady(installDir); } catch { ready = null; }
    let failed = null; try { failed = clientStaging().readFailed ? clientStaging().readFailed(installDir) : null; } catch { failed = null; }
    if (ready && c.installed && compareVersions(ready.version, c.installed) > 0) { c.notice = CLAUDE_READY(ready.version); c.stagedVersion = ready.version; }
    else if (failed && c.installed && compareVersions(failed.version, c.installed) > 0) { c.notice = CLAUDE_FAILED(failed.version, c.installed); c.stagedVersion = null; }
    else { c.notice = null; c.stagedVersion = null; }
    return ready;
  }
  /** A client version whose apply failed (failed.json) is never staged or applied again; a newer one is fine. */
  const clientFailed = (version) => { try { return !!(clientStaging().isFailedVersion && clientStaging().isFailedVersion(installDir, version)); } catch { return false; } };

  /** A newer Claude client than the installed one (and than any staged): stage it in the background, only while idle. */
  function maybeStageClaude(c) {
    if (!c.fresh || !c.latest || !c.installed || compareVersions(c.latest, c.installed) <= 0) { c.waiting = null; return; }
    if (c.stagedVersion && compareVersions(c.latest, c.stagedVersion) <= 0) return;   // this or a newer one is already waiting
    if (clientFailed(c.latest)) { c.waiting = null; syncClaudeNotice(c); return; }   // it failed to install before: not tried again (a newer one is)
    if (stagingNow) return;
    if (agentsBusy()) { c.waiting = 'an agent is working'; scheduleRetry(); return; }
    c.waiting = null;
    stagingNow = true;
    const version = c.latest;
    (async () => {
      try {
        const r = await clientStaging().stageClient({ installDir, version, run: d.runNpm || null, log });
        if (r && r.ok) { syncClaudeNotice(rec('claude')); save(); try { maybeApplyClaude(); } catch { /* none */ } }
        else if (r && !r.skipped) log(`Claude client ${version} could not be staged: ${r.error}`);
      } catch (e) { log(`Claude client staging failed: ${(e && e.message) || e}`); }
      finally { stagingNow = false; }
    })();
  }

  /** At the first check after start: a Codex that is missing is installed (in the background, only while idle, off when Codex updates are off). */
  function maybeInstallCodex() {
    if (codexInstallTried) return;
    if (codexMode() === 'off' || codexInstalled()) { codexInstallTried = true; return; }
    if (agentsBusy() || codexInUse() || updating || updateLockActive()) return;   // idle later: the next check tries again
    codexInstallTried = true;
    updating = true;
    (async () => {
      try {
        const r = await installCodexFn({ before: new Date(now() - DAY_MS) });
        log(r && r.ok ? 'Codex was missing and is now installed.' : `Codex was missing; installing it failed: ${(r && r.error) || 'unknown'}`);
      } catch (e) { log(`Codex install failed: ${(e && e.message) || e}`); }
      finally { updating = false; }
    })();
  }

  const QUIET_RECHECK_MS = 60 * 1000;   // not quiet: look again every minute (one timer, never more)
  const UPDATING_PAUSE_MS = 3000;       // "updating" is shown this long before "restarting"
  const RESTART_WATCHDOG_MS = 90 * 1000;   // a restart that has not ended this process by then failed silently
  let applyTimer = null;
  let applying = false;
  let started = false;
  const armApply = (ms) => {
    if (applyTimer) return;
    applyTimer = setTimer(() => { applyTimer = null; try { maybeApplyClaude(); } catch { /* none */ } }, ms);
    if (applyTimer && applyTimer.unref) applyTimer.unref();
  };

  /**
   * A staged Claude client (ready.json, newer than the installed one) is applied by itself, once the hub is quiet:
   * hub_update 'updating' -> 3 s -> hub_update 'restarting' -> the restart (as the Restart button asks it). The start
   * applies the staged client (server.js applyStaged). With clientUpdateRestart 'off' nothing here happens (the notice stays).
   * -> { state: 'off' | 'nothing staged' | 'waiting' | 'applying' }
   */
  function maybeApplyClaude() {
    if (restartSetting() === 'off') return { state: 'off' };
    if (applying) return { state: 'applying' };
    let ready = null; try { ready = clientStaging().readReady(installDir); } catch { ready = null; }
    const installed = claudeInstalled();
    if (!ready || !ready.version || !installed || compareVersions(ready.version, installed) <= 0) return { state: 'nothing staged' };
    if (clientFailed(ready.version)) return { state: 'failed before' };   // never applied again
    if (!quiet()) { armApply(QUIET_RECHECK_MS); return { state: 'waiting' }; }
    applying = true;
    const version = ready.version;
    publishEvent('hub_update', { phase: 'updating', what: 'claude', version });
    const t = setTimer(() => {
      // The gate closes BEFORE the last quiet check: from here no turn, sign-in or job starts, so "quiet" cannot be undone
      // between the check and the exit. Anything that began during the pause: gate open again, look again in a minute.
      gate().close();
      let isQuiet = false; try { isQuiet = quiet(); } catch { isQuiet = false; }
      if (!isQuiet) { gate().open(); applying = false; publishEvent('hub_update', { phase: 'failed', what: 'claude', version }); armApply(QUIET_RECHECK_MS); return; }
      publishEvent('hub_update', { phase: 'restarting', what: 'claude', version });
      let r = null;
      try { r = requestRestartFn({ projectDir: installDir, port: d.port || null, reason: `Claude client ${version} is ready`, by: 'component-watch' }); } catch (e) { r = { error: String((e && e.message) || e) }; }
      if (r && r.error) {
        log(`the restart for Claude client ${version} could not be asked: ${r.error}`);
        gate().open();
        applying = false;
        publishEvent('hub_update', { phase: 'failed', what: 'claude', version });
        armApply(QUIET_RECHECK_MS);
      }
      // else: the process exits; applying stays true until it does. If this process is still alive RESTART_WATCHDOG_MS later,
      // the restart failed silently: the gate opens again, the pages drop the bar, and it counts as a failed attempt.
      else {
        const w = setTimer(() => {
          if (!applying) return;
          log(`the restart for Claude client ${version} did not happen within ${RESTART_WATCHDOG_MS / 1000} s`);
          try { gate().open(); } catch { /* none */ }
          applying = false;
          try { const cs = clientStaging(); if (cs.countFailedAttempt) cs.countFailedAttempt(installDir, version, 'the restart did not happen'); } catch { /* none */ }
          publishEvent('hub_update', { phase: 'failed', what: 'claude', version });
          try { syncClaudeNotice(rec('claude')); save(); } catch { /* none */ }
          armApply(QUIET_RECHECK_MS);
        }, RESTART_WATCHDOG_MS);
        if (w && w.unref) w.unref();
      }
    }, UPDATING_PAUSE_MS);
    if (t && t.unref) t.unref();
    return { state: 'applying' };
  }

  function scheduleRetry() {
    const s = load();
    if (retryTimer || s.retries >= MAX_RETRIES) return;
    s.retries += 1;
    retryTimer = setTimer(() => { retryTimer = null; check({ reason: 'retry' }).catch(() => {}); }, HOUR_MS);
    if (retryTimer && retryTimer.unref) retryTimer.unref();
  }

  async function doCheck({ reason, allowUpdate }) {
    const s = load();
    if (reason === 'daily') s.retries = 0;   // a long busy spell must not end the hourly retries for good
    // Codex
    const mode = codexMode();
    const cv = mode === 'off' ? null : codexInstalled();
    if (updating || updateLockActive()) { /* an update is under way (the package may be half there): it records its own outcome */ }
    else if (mode === 'off' || !cv) { delete s.components.codex; }
    else {
      const c = await refreshOne('codex', cv);
      c.managed = codexManaged();
      if (mode === 'auto' && c.managed && c.fresh && allowUpdate && newerCooled(c) && !updating) {
        if (c.failedFor === c.cooled) { /* this release already failed its check: not tried again by itself */ }
        else if (codexInUse()) { c.waiting = 'Codex is in use'; scheduleRetry(); }
        else {
          updating = true;
          try { await runUpdate(); } finally { updating = false; }
          s.retries = 0;
        }
      } else if (!newerCooled(c)) { c.waiting = null; s.retries = 0; }
      if (c.waiting && !codexInUse() && !newerCooled(c)) c.waiting = null;
    }
    // Claude client
    const clv = claudeInstalled();
    if (!clv) delete s.components.claude;
    else {
      const c = await refreshOne('claude', clv);
      // the Claude client a pending My Maestro update would bring (lib/claude-offered; may answer with a promise)
      let off = null; try { off = await claudeOffered(); } catch { off = null; }
      c.offered = validVersion(off) || null;
      syncClaudeNotice(c);
      if (allowUpdate) maybeStageClaude(c);
    }
    if (reason === 'start' && allowUpdate) maybeInstallCodex();
    // Local engines
    const st = await localStatus();
    const det = st && (st.detect || st);
    const swap = det && det.llamaSwap;
    if (swap && swap.path) {
      const c = await refreshOne('llama-swap', validVersion(swap.version) || null);
      c.pinned = validVersion(swap.pinned) || null;
    } else delete s.components['llama-swap'];
    const srv = det && det.llamaServer;
    if (srv && srv.path && hubBuild(srv)) {
      await refreshOne('llama.cpp', validVersion(srv.version || srv.build) || null);
    } else delete s.components['llama.cpp'];
    s.lastCheck = { at: now(), reason };
    save();
    if (allowUpdate) { try { maybeApplyClaude(); } catch { /* none */ } }   // a client staged earlier (or just now) is applied once quiet
    return items();
  }

  function check({ reason = 'daily', allowUpdate = true } = {}) {
    if (running) return running;
    running = doCheck({ reason, allowUpdate }).catch((e) => { log(`check failed: ${e && e.message}`); return items(); }).finally(() => { running = null; });
    return running;
  }

  /** A refusal that is known at once, from the last check's stored data (no network). -> { ok: true } | { ok: false, error } */
  function canUpdateCodexNow() {
    if (codexMode() === 'off') return { ok: false, error: 'Codex updates are switched off in Settings.' };
    if (updating || running || updateLockActive()) return { ok: false, error: 'A check or an update is already running. Try again in a minute.' };
    const cv = codexInstalled();
    if (!cv) return { ok: false, error: 'Codex is not installed here.' };
    if (!codexManaged()) return { ok: false, error: NOT_MANAGED };
    const stored = load().components.codex;
    if (!newerCooled({ installed: cv, cooled: stored && stored.cooled })) return { ok: false, error: 'There is no newer Codex release that is a day old yet.' };
    if (codexInUse()) return { ok: false, error: 'Codex is in use right now. Try again when it is idle.' };
    return { ok: true };
  }

  async function updateCodexNow() {
    const mode = codexMode();
    if (mode === 'off') return { ok: false, error: 'Codex updates are switched off in Settings.' };
    if (updating || running || updateLockActive()) return { ok: false, error: 'A check or an update is already running. Try again in a minute.' };
    const cv = codexInstalled();
    if (!cv) return { ok: false, error: 'Codex is not installed here.' };
    if (!codexManaged()) return { ok: false, error: NOT_MANAGED };
    updating = true;
    // a refusal after the start is also written to lastUpdate, so the page that waits for the outcome sees it
    const refuse = (c, error) => { c.lastUpdate = { at: now(), from: cv, to: null, ok: false, rolledBack: false, error, unlocks: [] }; save(); return { ok: false, error }; };
    try {
      const c = await refreshOne('codex', cv);
      // like the automatic path: only from a check that reached the registry (review r5)
      if (!c.fresh) return refuse(c, "Couldn't reach the npm registry to look for a newer Codex. Try again when this computer is online.");
      if (!newerCooled(c)) return refuse(c, 'There is no newer Codex release that is a day old yet.');
      if (codexInUse()) { c.waiting = 'Codex is in use'; return refuse(c, 'Codex is in use right now. Try again when it is idle.'); }
      const r = await runUpdate();
      save();
      return r;
    } catch (e) {
      const error = `Codex update failed: ${(e && e.message) || e}`;
      try { return refuse(rec('codex'), error); } catch { return { ok: false, error }; }
    } finally { updating = false; }
  }

  function items() {
    const s = load();
    const mode = codexMode();
    const out = [];
    for (const id of ORDER) {
      const c = s.components[id];
      if (!c) continue;
      if (id === 'codex' && mode === 'off') continue;
      const installed = validVersion(c.installed) || null;
      const latest = validVersion(c.latest) || null;
      const behind = !!(installed && latest && compareVersions(latest, installed) > 0);
      let how; let action = 'notify';
      if (id === 'codex') {
        action = mode === 'notify' || c.managed === false ? 'notify' : 'auto';
        how = c.managed === false ? NOT_MANAGED
          : action === 'auto' ? 'Your Maestro updates it by itself once a release is a day old and Codex is idle.' : 'Update it in Settings → Status (Update Codex now).';
      } else if (id === 'claude') {
        const off = validVersion(c.offered);
        how = off && installed && compareVersions(off, installed) > 0
          ? `The pending My Maestro update brings Claude client ${off}: install it with Update in Settings → Status.`
          : 'It arrives with My Maestro updates; the current update does not include it yet.';
      } else if (id === 'llama-swap') {
        how = `My Maestro pins llama-swap ${validVersion(c.pinned) || 'a tested version'} (checked by its sha256) and moves to newer releases in its own updates.`;
      } else {
        how = 'Rebuild data/local-models/llama.cpp from the newest release (git pull, then cmake --build build --config Release), then restart local models.';
      }
      const item = { id, name: NAMES[id], installed, latest, behind, action, how, waiting: c.waiting || null, lastUpdate: c.lastUpdate || null };
      if (id === 'claude' && c.notice) item.notice = c.notice;   // staged and waiting for the next start
      out.push(item);
    }
    return out;
  }

  function start() {
    stop();   // (also clears `started`; set again below)
    // One recovery before the first check: an update that was stopped half way never leaves the install without Codex.
    // It holds the update lock (lib/codex-cli/update-lock), so Codex turns and an Update Codex now wait for it (review r4).
    const lock = require('./codex-cli/update-lock');
    if (lock.begin()) {
      (async () => {
        try {
          const r = await recoverFn({});
          if (r && r.recovered) log('Codex was put back from the kept copy after an interrupted update.');
          else if (r && r.error) log(`Codex recovery check failed: ${r.error}`);
        } catch (e) { log(`Codex recovery check failed: ${(e && e.message) || e}`); }
        finally { lock.end(); }
      })();
    }
    // The very first check is soon (60 s) when no account exists yet or the Claude client was never checked: a new install
    // gets its Codex and the newest Claude client without waiting; otherwise 10 minutes.
    const noAccount = guard(() => (d.hasUsers ? !d.hasUsers() : false), false);   // hasUsers: the server passes its account check
    const neverChecked = !(load().components.claude && load().components.claude.checkedAt);
    const firstDelay = noAccount || neverChecked ? FIRST_SOON_MS : FIRST_DELAY_MS;
    firstTimer = setTimer(() => {
      firstTimer = null;
      check({ reason: 'start' }).catch(() => {});
      dailyTimer = setTimer(function tick() {
        check({ reason: 'daily' }).catch(() => {});
        dailyTimer = setTimer(tick, DAY_MS);
        if (dailyTimer && dailyTimer.unref) dailyTimer.unref();
      }, DAY_MS);
      if (dailyTimer && dailyTimer.unref) dailyTimer.unref();
    }, firstDelay);
    if (firstTimer && firstTimer.unref) firstTimer.unref();
    started = true;
  }
  function stop() {
    for (const t of [firstTimer, dailyTimer, retryTimer, applyTimer]) if (t) { try { clearTimer(t); } catch { /* none */ } }
    firstTimer = dailyTimer = retryTimer = applyTimer = null;
    started = false;
  }

  return { check, updateCodexNow, canUpdateCodexNow, items, start, stop, maybeApplyClaude };
}

let singleton = null;
function getComponentWatch() {
  if (!singleton) singleton = createComponentWatch({ log: (m) => console.log(`[component-watch] ${m}`) });
  return singleton;
}

module.exports = { createComponentWatch, getComponentWatch, compareVersions, pickNpm, defaultFetchJson, STATE_FILE, URLS, newestBuildTag, hubBuild };
