'use strict';
// restart.js — one way to restart the hub from inside it (the UI button, the RestartHub tool), whatever supervises it.
//
//   systemd (Linux service, user or system scope): the process asks itself to exit with code 75 after a short delay
//     (SIGUSR2 -> graceful shutdown -> exit 75). systemd restarts the unit on the new code whether it has
//     Restart=always or Restart=on-failure, since 75 is a failure code. (A tester found the old script path
//     never worked on systemd installs: safe-restart.sh appended to a root-owned server.log and died silently.)
//   launchd (macOS service installed by setup, label ai.mymaestro.hub, or the older com.agent-hub): launchctl
//     kickstart -k restarts the job on the new code.
//   nothing (started by hand, nohup, or an old restart): scripts/relaunch.js runs detached with the hub's own node
//     binary, environment and arguments; it waits for this process to exit (we signal ourselves), waits for the port,
//     starts the new server and checks /api/health. Its output goes to data/restart.log. (An unsupervised Mac install: the
//     old bash chain failed without a trace and the button reported success because the old server still answered.)
//
// The page proves a restart by comparing the boot id from /api/health before and after; a restart that leaves the
// same process running is reported as a failure with the log, never as success.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { DEFAULT_LABEL } = require('./service-manager');

const EXIT_RESTART = 75;   // EX_TEMPFAIL: "try again later" — systemd's on-failure restarts on it
const SYSTEMD_DELAY_MS = 1500;
const LAUNCHD_LABEL = 'com.agent-hub';
const LAUNCHD_LABELS = [DEFAULT_LABEL, LAUNCHD_LABEL];   // the installer's label first, then the older one

/** True when this process was started by systemd (as a service, user or system scope). */
function underSystemd(env = process.env) { return !!(env.INVOCATION_ID || env.JOURNAL_STREAM || env.NOTIFY_SOCKET); }

/** The launchd job label when this process runs as a macOS launchd service, else null.
 *  launchd names the job in XPC_SERVICE_NAME. Without it, a known label counts only when `launchctl print` shows that
 *  job's pid is this process (or its parent, for a job that starts node through a wrapper): a job that is merely loaded,
 *  stopped, or running another copy is not this hub, and kickstarting it would leave a second server. */
function launchdLabel({ env = process.env, platform = process.platform, uid = (os.userInfo && os.userInfo().uid), execImpl = execFileSync, pid = process.pid, ppid = process.ppid } = {}) {
  if (platform !== 'darwin') return null;
  const fromEnv = String(env.XPC_SERVICE_NAME || '');
  if (LAUNCHD_LABELS.includes(fromEnv) || /^[a-z][\w.-]*agent-hub[\w.-]*$/i.test(fromEnv)) return fromEnv;
  for (const label of LAUNCHD_LABELS) {
    let out = '';
    try { out = String(execImpl('launchctl', ['print', `gui/${uid}/${label}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }) || ''); } catch { continue; }   // not loaded under this label
    const m = /^\s*pid\s*=\s*(\d+)\s*$/m.exec(out);
    if (m && (Number(m[1]) === Number(pid) || Number(m[1]) === Number(ppid))) return label;
  }
  return null;
}

/** A log file the current user can append to: <project>/data/restart.log, else the temp dir. */
function restartLogPath(projectDir, fsImpl = fs) {
  const data = path.join(projectDir, 'data');
  try { fsImpl.mkdirSync(data, { recursive: true }); fsImpl.accessSync(data, fs.constants.W_OK); return path.join(data, 'restart.log'); } catch {}
  return path.join(os.tmpdir(), 'agent-hub-restart.log');
}

/**
 * requestRestart({ projectDir, port, reason, by }) -> { mode: 'systemd'|'launchd'|'relaunch', note, log? } | { error }
 * Never throws. Test hooks: env, platform, spawnImpl, execImpl, setTimeoutImpl, killImpl, fsImpl, argv, pid.
 */
function requestRestart({ projectDir, port = null, reason = '', by = 'owner', env = process.env, platform = process.platform, uid = (os.userInfo && os.userInfo().uid), spawnImpl = null, execImpl = execFileSync, setTimeoutImpl = setTimeout, killImpl = (pid, sig) => process.kill(pid, sig), fsImpl = fs, argv = process.argv.slice(1), pid = process.pid, log = console.log } = {}) {
  const selfExit = () => {
    const t = setTimeoutImpl(() => { try { killImpl(pid, 'SIGUSR2'); } catch (e) { log(`[restart] could not signal myself: ${e.message}`); } }, SYSTEMD_DELAY_MS);
    if (t && t.unref) t.unref();
  };
  if (underSystemd(env)) {
    log(`[restart] ${by}: ${reason || 'restart'} — running under systemd: exiting with code ${EXIT_RESTART} in ${SYSTEMD_DELAY_MS} ms; systemd brings the service back on the new code`);
    selfExit();
    return { mode: 'systemd', note: `the service exits with code ${EXIT_RESTART} in ${SYSTEMD_DELAY_MS / 1000} s and systemd restarts it` };
  }
  const label = launchdLabel({ env, platform, uid, execImpl, pid });
  if (label) {
    const target = `gui/${uid}/${label}`;
    log(`[restart] ${by}: ${reason || 'restart'} — launchd job ${label}: launchctl kickstart -k in ${SYSTEMD_DELAY_MS} ms`);
    const t = setTimeoutImpl(() => { try { execImpl('launchctl', ['kickstart', '-k', target], { stdio: 'ignore', timeout: 10000 }); } catch (e) { log(`[restart] launchctl kickstart failed: ${e.message}`); } }, SYSTEMD_DELAY_MS);
    if (t && t.unref) t.unref();
    return { mode: 'launchd', note: `launchd restarts ${label} in ${SYSTEMD_DELAY_MS / 1000} s` };
  }
  const script = path.join(projectDir, 'scripts', 'relaunch.js');
  if (!fsImpl.existsSync(script)) return { mode: 'relaunch', error: 'scripts/relaunch.js not found' };
  const logFile = restartLogPath(projectDir, fsImpl);
  let fd = 'ignore';
  try { fd = fsImpl.openSync(logFile, 'a'); } catch { fd = 'ignore'; }
  const hubPort = Number(port) || Number(env.PORT) || 8888;
  const spawn = spawnImpl || require('child_process').spawn;
  const relaunchArgs = [script, '--dir', projectDir, '--pid', String(pid), '--port', String(hubPort), '--argv', JSON.stringify(argv.length ? argv : ['server.js'])];
  log(`[restart] ${by}: ${reason || 'restart'} — no supervisor: scripts/relaunch.js takes over (log: ${fd === 'ignore' ? 'none' : logFile}); this process exits in ${SYSTEMD_DELAY_MS} ms`);
  try {
    const child = spawn(process.execPath, relaunchArgs, { cwd: projectDir, detached: true, stdio: ['ignore', fd, fd], env });
    if (child && child.unref) child.unref();
  } catch (e) {
    return { mode: 'relaunch', error: `could not start scripts/relaunch.js: ${e.message}` };
  }
  selfExit();
  return { mode: 'relaunch', note: 'the new server starts within about 10 s; the page confirms by boot id', log: fd === 'ignore' ? null : logFile };
}

/**
 * The hub-wide "a restart is about to happen" gate. Closed by the component watch BEFORE its last quiet check, opened again
 * when that check or the restart request fails. While closed, nothing that starts work (a chat turn from any route or from
 * the hub itself, a sign-in, a job) is accepted: it is refused with HTTP 503 and these words.
 */
const RESTARTING_WORDS = 'Your Maestro is restarting for an update. Send again in a few seconds.';
let restartClosed = false;
const openHooks = [];   // functions called when a CLOSED gate opens again (no restart happened); lib/sdk-chat registers one
const restartGate = {
  close() { restartClosed = true; },
  open() {
    const was = restartClosed;
    restartClosed = false;
    if (was) for (const fn of openHooks.slice()) { try { fn(); } catch { /* a hook never blocks the gate */ } }
  },
  /** Register fn to run whenever the gate goes from closed to open. Returns a function that removes it. */
  onOpen(fn) {
    if (typeof fn !== 'function') return () => {};
    openHooks.push(fn);
    return () => { const i = openHooks.indexOf(fn); if (i >= 0) openHooks.splice(i, 1); };
  },
  isClosed() { return restartClosed; },
  /** The 503 answer body while closed, else null. */
  refusal() { return restartClosed ? { ok: false, restarting: true, error: RESTARTING_WORDS } : null; },
};

/** Last lines of the restart log and the server log, for the page to show when a restart did not happen. */
function restartLogTail(projectDir, { lines = 40, fsImpl = fs } = {}) {
  const out = {};
  for (const [key, p] of [['restart', restartLogPath(projectDir, fsImpl)], ['server', path.join(projectDir, 'server.log')], ['serverData', path.join(projectDir, 'data', 'server.log')]]) {
    try { out[key] = { path: p, tail: fsImpl.readFileSync(p, 'utf8').split('\n').slice(-lines).join('\n') }; } catch { /* absent */ }
  }
  return out;
}

module.exports = { restartGate, RESTARTING_WORDS, requestRestart, underSystemd, launchdLabel, restartLogPath, restartLogTail, EXIT_RESTART, SYSTEMD_DELAY_MS, LAUNCHD_LABEL, LAUNCHD_LABELS };
