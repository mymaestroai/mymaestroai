'use strict';
/**
 * Hub job runner: long-running commands that outlive an agent's turn.
 *
 * Why this exists. The hub starts a fresh SDK process for every reply and that process, with
 * every child it spawned, dies when the reply ends. A command an agent started with `&`, `nohup`
 * or the Bash tool's run_in_background flag is killed the moment the agent stops talking, and
 * nobody is told (2026-09-22: auditor's backtest died 18 s after its turn ended; the agent had
 * reported it as running). Even a correctly detached job could not wake its agent when it ended.
 *
 * What this does. `run()` writes the command to a script under data/jobs/<id>/ and launches it
 * through a small bash wrapper that records the pid and, on exit, the exit code. The wrapper is
 * started as a transient systemd user scope (`systemd-run --user --scope`) so it sits in its own
 * cgroup: it survives the agent's turn AND a hub restart (the hub unit has KillMode=control-group).
 * Where scopes cannot be made (no user bus, linger off, no systemd) it falls back to `setsid`, which survives the turn only:
 * such a job stops if the hub restarts, and says so (restartWarning, the restart route, the readiness list). The scope probe
 * runs with the user bus variables derived when missing, and is asked again at a job start after a failure. A poll
 * loop notices the exit file and hands a "[Job finished]" message to the `notify` callback, which
 * the hub wires to POST /api/chat so the notified agent wakes in a NEW turn with the exit code and
 * output tail, and reports in its own chat. Delivery waits while that agent is busy.
 *
 * Hand-back. A job carries `reportTo`: the agent that consulted the owner (set by the hub from the
 * consultation, or by the tool call). The owner is always the one woken with the raw result, so it
 * can analyse it; when that wake-up turn ends, the hub forwards the owner's reply to `reportTo` as
 * a new turn in the master's chat. If the hub restarts mid-turn the master still gets a notice.
 *
 * On start-up the registry is reloaded: jobs that ended while the hub was down are finalized and
 * announced; jobs whose process is gone without an exit file are marked `lost` and announced too,
 * so a killed job is never silently forgotten.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const u = require('./untrusted');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');
const { DOCKER_KEEP } = require('./child-env');

const DEFAULT_DATA_DIR = path.join(__dirname, '..', 'data');
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,79}$/;
const MAX_COMMAND = 20000;
const MAX_RUNNING_PER_OWNER = 4;
const DEFAULT_TIMEOUT_MIN = 6 * 60;
const MAX_TIMEOUT_MIN = 24 * 60;
const TAIL_LINES = 40;
const TAIL_BYTES = 6000;
const RETRY_MS = 15000;
const MAX_DELIVERY_ATTEMPTS = 240; // 1 h of retries at RETRY_MS, per notification
const FOR_OWNER_REMINDER = 'If the person you work for must see your reply, call for_owner; otherwise it stays folded in their chat.';
const TERMINAL = new Set(['finished', 'failed', 'cancelled', 'timed_out', 'lost']);
const START_GRACE_MS = 30000;   // a job without a pid file this long after its start (or 10 polls, if longer) never started
// systemd-run --scope --unit=hub-job-<id> makes hub-job-<id>.scope; systemctl reads a bare name as a .service.
function scopeUnit(unit) { return /\.(scope|service)$/.test(unit) ? unit : `${unit}.scope`; }
// Shown on a job while systemd can't say whether its scope is still running; cleared when it answers again.
const UNKNOWN_NOTE = "Status unknown: this computer's service manager (systemd) isn't answering, so your Maestro can't tell yet whether this job is still running.";

function newId() { return crypto.randomBytes(4).toString('hex'); }
function sq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }
function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return `${m}m ${r}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Read the last `lines` lines (at most `bytes` bytes) of a file. */
function tailFile(file, lines = TAIL_LINES, bytes = TAIL_BYTES) {
  let fd;
  try {
    const size = fs.statSync(file).size;
    if (size === 0) return '';
    fd = fs.openSync(file, 'r');
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1);
    if (!(lines > 0)) return '';
    const arr = text.replace(/\n+$/, '').split('\n');
    return (arr.length > lines ? arr.slice(-lines) : arr).join('\n');
  } catch { return ''; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const RESTART_WARNING = 'stops if your Maestro restarts';
const PROBE_BACKOFF_MS = 60000;   // after a failed scope probe, the next job start may ask again once this has passed

/**
 * The environment systemd-run --user needs to find the user's service manager. A hub started from a boot-time user
 * service may lack XDG_RUNTIME_DIR / DBUS_SESSION_BUS_ADDRESS: derive them (only when missing, only when the path exists).
 */
function probeEnv(env = process.env, { uid = (process.getuid ? process.getuid() : null), exists = fs.existsSync } = {}) {
  const out = { ...env };
  if (!out.XDG_RUNTIME_DIR && uid !== null && exists(`/run/user/${uid}`)) out.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  if (!out.DBUS_SESSION_BUS_ADDRESS && out.XDG_RUNTIME_DIR && exists(`${out.XDG_RUNTIME_DIR}/bus`)) out.DBUS_SESSION_BUS_ADDRESS = `unix:path=${out.XDG_RUNTIME_DIR}/bus`;
  return out;
}

/** Probe whether transient user scopes can be created from this process. */
function detectSpawnMode({ env = process.env, uid, exists, spawn = spawnSync } = {}) {
  try {
    const r = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { stdio: 'ignore', timeout: 5000, env: probeEnv(env, { uid, exists }) });
    return r.status === 0 ? 'systemd' : 'setsid';
  } catch { return 'setsid'; }
}

/** Is linger on for this user (read-only: loginctl show-user)? 'yes' | 'no' | null when it can't be read. */
function lingerState(user, run = spawnSync) {
  try {
    const r = run('loginctl', ['show-user', user, '-p', 'Linger'], { encoding: 'utf8', timeout: 3000 });
    const m = r && r.status === 0 && /Linger=(yes|no)/.exec(String(r.stdout || ''));
    return m ? m[1] : null;
  } catch { return null; }
}

/** The same probe without blocking: resolves 'systemd' or 'setsid' (a timeout or any failure is 'setsid'). */
function detectSpawnModeAsync({ env = process.env, uid, exists, execFile: ef = execFile } = {}) {
  return new Promise((resolve) => {
    try {
      ef('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { timeout: 5000, killSignal: 'SIGKILL', env: probeEnv(env, { uid, exists }) }, (err) => resolve(err ? 'setsid' : 'systemd'));
    } catch { resolve('setsid'); }
  });
}

/** The same linger read without blocking: 'yes' | 'no' | null. */
function lingerStateAsync(user, ef = execFile) {
  return new Promise((resolve) => {
    try {
      ef('loginctl', ['show-user', user, '-p', 'Linger'], { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL' }, (err, stdout) => {
        const m = !err && /Linger=(yes|no)/.exec(String(stdout || ''));
        resolve(m ? m[1] : null);
      });
    } catch { resolve(null); }
  });
}

/** The scope's systemd Result ('oom-kill', 'success', ...) or null. Read while the scope is still loaded (host jobs run without
 *  --collect for that); it is NOT cleared here: the job's final state is saved first, then resetScope() clears the failed scope. */
function readScopeResult(unit) {
  return new Promise((resolve) => {
    try {
      execFile('systemctl', ['--user', 'show', unit, '-p', 'Result', '--value'], { timeout: 5000, killSignal: 'SIGKILL', env: probeEnv(), encoding: 'utf8' }, (err, stdout) => {
        resolve(err ? null : String(stdout || '').trim() || null);
      });
    } catch { resolve(null); }
  });
}

/** `systemctl --user reset-failed <scope>`: a finished host job's failed scope would otherwise stay listed. Errors ignored. */
function resetScope(unit) {
  return new Promise((resolve) => {
    try { execFile('systemctl', ['--user', 'reset-failed', unit], { timeout: 5000, killSignal: 'SIGKILL', env: probeEnv() }, () => resolve()); } catch { resolve(); }
  });
}

/** Resident memory (bytes) of a job without systemd: its process group, everything below its pid, and every pid seen before
 *  (lib/mem-watch: one `ps -A` per call; `ps -g` would match sessions, not process groups). null when ps can't be read. */
function readGroupRss(pid, seen) {
  return require('./mem-watch').sample(pid, pid, seen);
}

/** How many of a job's counted processes are still alive (the shared sampler's table); null when ps can't be read. */
function readLiveMembers(pid, seen) {
  return require('./mem-watch').liveMembers(pid, pid, seen);
}

/** The pids of those processes (verified against their birth identity in the same table read); null when ps can't be read. */
function readMemberPids(pid, seen) {
  return require('./mem-watch').memberPids(pid, pid, seen);
}

const STOP_WAIT_MS = 15000;  // the no-systemd watchdog's job: how long its processes get to exit before the job is finished anyway
const STOP_KILL_MS = 3000;   // ... and how long after the stop its surviving members get SIGKILL instead of SIGTERM

const DEFAULT_BOX_CANCEL_SECONDS = 60;
// A boxed job's wrapper bounds each docker call with `timeout`; where that is missing, with this supervisor (lim.pl in the job
// folder). It owns the call as its child and reaps it only after signalling it, so the pid it signals can never be someone
// else's (a shell loop can't promise that: bash may reap the child while it sleeps). TERM past the limit, KILL 2 s later;
// exits with the call's own status (124 when it had to stop it). One last look before the TERM keeps the own status of a call
// that ended just at the limit; deadlines use the monotonic clock. The call writes its output (stdout and stderr together, as
// every caller asks) into a temporary file that the supervisor prints at the end, so nothing left behind can hold the caller's
// pipe open; a call stuck even after KILL (uninterruptible I/O) is left to the system after 1 s. So its waits for the call end
// within its seconds + 3 s (printing the output then takes as long as the caller takes to read it; every caller is a $(...),
// which reads as it comes). Not SIGALRM: docker (a Go program) ignores it.
const LIM_PL = [
  'use strict; use warnings; use POSIX ":sys_wait_h"; use Time::HiRes qw(clock_gettime CLOCK_MONOTONIC sleep); use File::Temp qw(tempfile);',
  'my $t = shift @ARGV;',
  'sub now { clock_gettime(CLOCK_MONOTONIC) }',
  'my ($fh, $out) = tempfile(); close $fh;',
  'my $pid = fork(); unless (defined $pid) { unlink $out; exit 125; }',
  'if ($pid == 0) { open(STDOUT, ">", $out) or exit 127; open(STDERR, ">&", \\*STDOUT) or exit 127; exec { $ARGV[0] } @ARGV; exit 127; }',
  'sub code { my $s = shift; return ($s & 127) ? 128 + ($s & 127) : ($s >> 8); }',
  'sub done { my $c = shift; if (open(my $in, "<", $out)) { local $/; my $d = <$in>; print $d if defined $d; close $in; } unlink $out; exit $c; }',
  'my $end = now() + $t;',
  'while (now() < $end) { done(code($?)) if waitpid($pid, WNOHANG) == $pid; sleep 0.1; }',
  'done(code($?)) if waitpid($pid, WNOHANG) == $pid;',
  'kill "TERM", $pid;',
  'my $grace = now() + 2;',
  'while (now() < $grace) { done(124) if waitpid($pid, WNOHANG) == $pid; sleep 0.1; }',
  'kill "KILL", $pid;',
  'my $last = now() + 1;',
  'while (now() < $last) { done(124) if waitpid($pid, WNOHANG) == $pid; sleep 0.1; }',
  'done(124);',
].join('\n') + '\n';
const cancelledNote = (boxNoAnswer, seconds) => boxNoAnswer
  ? `Cancelled, but the agent's box did not answer for ${seconds} seconds, so the command may still be running inside it.`
  : 'Cancelled on request.';
/** How a job that was 'cancelling' ends: a timeout-cancel (endReason 'timeout') is timed_out with the limit note (plus the box
 *  warning when the box did not answer); anything else is cancelled (cancelledNote). */
const cancelVerdict = (j, boxNoAnswer, seconds) => j.endReason === 'timeout'
  ? { status: 'timed_out', note: `Killed by the hub after the ${j.timeoutMinutes}-minute limit.` + (boxNoAnswer ? ` The agent's box did not answer the stop for ${seconds} seconds, so the command may still be running inside it.` : '') }
  : { status: 'cancelled', note: cancelledNote(boxNoAnswer, seconds) };
const OOM_KILL_NOTE = 'a process in this job was killed because the computer ran short of memory';
function memoryNote(bytes, bestEffort = false) {
  const { gbText } = require('./mem-limit');
  return bytes
    ? `stopped: it used more than ${gbText(bytes)} of memory (${bestEffort ? 'best effort, checked every few seconds' : 'its limit'}). Raise the limit in Settings or make the job use less.`
    : 'stopped: it ran out of memory. Make the job use less.';
}

const LINGER_TTL_MS = 10 * 60 * 1000;
const RESTARTING_REFUSAL = 'Your Maestro is restarting; start it again in a minute.';

/**
 * The restart route's gate: null when nothing is at risk or the person confirmed exactly the jobs now at risk; else the answer
 * that lists the jobs. A confirmation is { confirm: true, jobs: [ids the page showed] } and covers only those jobs (order does
 * not matter). { confirm: true } without a list counts only when no unprotected job is running.
 */
function restartGate(runner, body) {
  const jobs = runner.runningUnprotected();
  if (!jobs.length) return null;
  if (body && body.confirm === true && Array.isArray(body.jobs)) {
    const named = new Set(body.jobs.map(String));
    if (named.size === jobs.length && jobs.every(j => named.has(j.id))) return null;
  }
  const names = jobs.map(j => `"${j.name}" (${j.id})`).join(', ');
  return {
    status: 'confirm', needsConfirm: true, jobs,
    message: `${jobs.length === 1 ? 'This job' : 'These jobs'} ${jobs.length === 1 ? 'is' : 'are'} running and will stop if your Maestro restarts: ${names}. Restart anyway?`,
  };
}

class JobRunner {
  /**
   * @param {object} o
   * @param {string} [o.dataDir]
   * @param {(agent:string, message:string, onReply?:(text:string)=>void)=>Promise<void>} o.notify
   *        wake an agent with a message in a new turn; resolve once accepted, reject to retry later;
   *        call onReply (when given) with the agent's full reply when that turn ends
   * @param {(agent:string)=>boolean} [o.isAgentActive]                 delivery waits while this is true
   * @param {(agent:string)=>Promise<boolean>} [o.agentExists]
   * @param {(agent:string)=>Promise<string>} [o.defaultCwd]            per-agent default working directory
   * @param {()=>(string|null)} [o.haltRefusal]   non-null (the refusal text) while the hub is halted: run() refuses and notices wait
   * @param {'auto'|'systemd'|'setsid'} [o.spawnMode]
   * @param {(owner:string)=>object} [o.envFor]   the environment a job's process gets (default: the hub's own)
   */
  constructor(o = {}) {
    this.dataDir = o.dataDir || DEFAULT_DATA_DIR;
    this.dir = path.join(this.dataDir, 'jobs');
    this.indexFile = path.join(this.dir, 'index.json');
    this.notify = o.notify || (async () => {});
    this.isAgentActive = o.isAgentActive || (() => false);
    this.agentExists = o.agentExists || (async () => true);
    // mayReport(from, to, { consultedBy }) -> { ok, reason }: may the job owner's report wake agent `to`? (default: yes)
    this.mayReport = o.mayReport || (async () => ({ ok: true }));
    this.haltRefusal = o.haltRefusal || (() => null);
    // One pacer for every wake after Resume (lib/resume-pacer): one at a time, 30 s apart from the last actual dispatch.
    this.pacer = o.pacer || require('./resume-pacer').getResumePacer(path.join(this.dataDir, 'resume-pacer.json'), o.now || (() => Date.now()));
    this.defaultCwd = o.defaultCwd || (async () => process.cwd());
    // onFinish(job) -> a sentence for the job's notice or '': called once as a job ends (_finish). Default: lib/model-files jobFinished
    // (registers the model a finished download job was started for; it does nothing for any other job).
    // It also looks for a local engine update's record (lib/engine-update jobFinished: a built and tested llama.cpp is switched on when idle).
    this.onFinish = typeof o.onFinish === 'function' ? o.onFinish : (j) => [require('./model-files').jobFinished(j, { dataDir: this.dataDir }), require('./engine-update').jobFinished(j, { dataDir: this.dataDir })].filter(Boolean).join(' ');
    // boxFor(owner) -> null (the job runs on the host) or { name, mounts } for a sandboxed owner: the job then runs
    // inside that container (docker exec), never on the host (2026-10-16 review, F05).
    this.boxFor = o.boxFor || (async () => null);
    this.envFor = typeof o.envFor === 'function' ? o.envFor : null;
    // lockboxFor({ agentName, tool, command, cwd, sandboxed }) -> the command lockbox's decision (lib/lockbox/wire); null = no lockbox.
    this.lockboxFor = o.lockboxFor || null;
    this.spawnMode = o.spawnMode && o.spawnMode !== 'auto' ? o.spawnMode : null;
    this._fixedMode = !!this.spawnMode;                  // an explicit mode is never probed again
    this._probe = o.probe || (() => detectSpawnMode());   // the first probe (start-up, before any job) stays synchronous
    this._probeAsync = o.probeAsync || (o.probe ? async () => o.probe() : () => detectSpawnModeAsync());   // retries never block
    this.probeBackoffMs = o.probeBackoffMs === undefined ? PROBE_BACKOFF_MS : o.probeBackoffMs;
    this._probedAt = null;
    this._probing = null;    // the one retry probe in flight (concurrent callers share it)
    this._lingerAsync = o.lingerAsync || ((user) => lingerStateAsync(user));
    this.lingerTtlMs = o.lingerTtlMs === undefined ? LINGER_TTL_MS : o.lingerTtlMs;
    this._linger = null;     // { value, at }: the last linger answer
    this._lingering = null;  // the linger read in flight
    this._refuseAttempts = new Set();   // accepted restart attempts still pending
    this._refuseJobs = false;   // set once a restart is accepted: no new job may start
    this.pollMs = o.pollMs || 3000;
    // The total time a boxed job's cancel (its wrapper's term()) may spend waiting for Docker before it gives up.
    this.boxCancelSeconds = typeof o.boxCancelSeconds === 'number' && Number.isFinite(o.boxCancelSeconds) && o.boxCancelSeconds > 0 ? Math.min(86400, Math.max(4, Math.ceil(o.boxCancelSeconds))) : DEFAULT_BOX_CANCEL_SECONDS;
    // unitActive(unit) -> (a promise of) is the job's systemd scope active? true, false (systemctl says inactive or no such
    // unit), or null when it can't tell (no user bus, a timeout). Asked only while a job has no pid file yet, and never in a
    // way that blocks the hub: a systemctl that hangs is killed after 5 s and counts as "can't tell".
    this.unitActive = o.unitActive || ((unit) => new Promise((resolve) => {
      try {
        execFile('systemctl', ['--user', 'is-active', '--quiet', unit], { timeout: 5000, killSignal: 'SIGKILL', env: probeEnv() }, (err) => {
          if (!err) return resolve(true);
          resolve(err.code === 3 || err.code === 4 ? false : null);   // a timeout or a missing systemctl has no numeric code
        });
      } catch { resolve(null); }
    }));
    // The memory limit (lib/mem-limit), read at every job start: bytes, or null for no limit.
    this.memLimit = o.memLimit || (() => require('./mem-limit').limitBytes());
    // scopeResult(unit) -> (a promise of) the scope's systemd Result ('oom-kill', 'success', ...) or null; read before the scope is collected.
    this.scopeResult = o.scopeResult || ((unit) => readScopeResult(unit));
    // rssBytes(pgid) -> (a promise of) the resident memory of the process group in bytes, or null when it can't be read.
    this.rssBytes = o.rssBytes || ((pid, seen) => readGroupRss(pid, seen));
    // liveMembers(pid, seen) -> how many counted processes are alive (null: unknown); memberPids(pid, seen) -> their pids (null: unknown);
    // signal(pid, sig) sends one signal (tests pass their own).
    this.liveMembers = o.liveMembers || ((pid, seen) => readLiveMembers(pid, seen));
    this.memberPids = o.memberPids || ((pid, seen) => readMemberPids(pid, seen));
    // memberState(pid, seen) -> { count, pids } from ONE fresh table (null: unreadable); used unless a test injects liveMembers/memberPids.
    this.memberState = o.memberState || ((o.liveMembers || o.memberPids) ? null : ((pid, seen) => require('./mem-watch').memberState(pid, pid, seen)));
    this._signal = o.signal || ((pid, sig) => process.kill(pid, sig));
    this._resetQueue = [];   // scopes of finished host jobs, cleared (reset-failed) once the final state is saved
    this._memSeen = new Map();   // jobId -> Map pid -> start time the no-systemd watchdog has counted (reparented ones stay counted)
    this.resetScope = o.resetScope || ((unit) => resetScope(unit));
    this._spawn = o.spawn || spawn;
    this.retryMs = o.retryMs || RETRY_MS;
    this.now = o.now || (() => Date.now());
    this.log = o.log || ((...a) => console.log('[jobs]', ...a));
    this.jobs = new Map();
    this.pending = [];       // notifications waiting for delivery: { jobId, agent, message, attempts, notBefore }
    this._timer = null;
    this._polling = false;
    // Agents on a voice call (lib/voice/call): a job notice or report for such an agent waits in `pending` until the call
    // ends or the person says now (it does not count toward MAX_DELIVERY_ATTEMPTS). "Skip" never drops one (that would break
    // the job's report chain): lib/voice/call treats skip as "after the call" (state 'later'), so there is no onSkip here.
    this.voiceCall = o.voiceCall || null;
    if (this.voiceCall) {
      this.voiceCall.registerProducer('job_notice', { kick: () => this._tick() });
      this.voiceCall.registerProducer('job_report', { kick: () => this._tick() });
    }
    fs.mkdirSync(this.dir, { recursive: true });
    this._load();
  }

  // 'systemd' once seen is kept for good. A 'setsid' answer may only mean the probe ran too early (user bus not up yet), so with
  // { retry: true } (a job start, the readiness check) it is asked again once the back-off has passed.
  // The first probe (before any job, at start-up) is synchronous. A retry never blocks: it runs in the background and the NEXT
  // caller sees its answer; this call answers with what is known now.
  mode({ retry = false } = {}) {
    if (!this.spawnMode) { this.spawnMode = this._probe(); this._probedAt = this.now(); }
    else if (retry && !this._fixedMode && this.spawnMode !== 'systemd' && this.now() - this._probedAt >= this.probeBackoffMs) {
      this.retryProbe();
    }
    return this.spawnMode;
  }

  /** The background retry of the scope probe. Concurrent callers get the same promise (one probe in flight). Never rejects. */
  retryProbe() {
    if (this._probing) return this._probing;
    this._probedAt = this.now();
    const p = (async () => {
      let m = null;
      try { m = await this._probeAsync(); } catch { m = null; }
      if ((m === 'systemd' || m === 'setsid') && !this._fixedMode && this.spawnMode !== 'systemd') this.spawnMode = m;
      this._probedAt = this.now();
    })().finally(() => { if (this._probing === p) this._probing = null; });
    this._probing = p;
    return p;
  }

  /** The last known linger answer ('yes' | 'no' | null); asks again in the background when it is older than 10 minutes. */
  lingerCached(user) {
    if (!this._linger || this.now() - this._linger.at >= this.lingerTtlMs) this.refreshLinger(user);
    return this._linger ? this._linger.value : null;
  }

  /** One linger read in flight at a time; its answer is kept for 10 minutes. Never rejects. */
  refreshLinger(user) {
    if (this._lingering) return this._lingering;
    const p = (async () => {
      let v = null;
      try { v = await this._lingerAsync(user); } catch { v = null; }
      this._linger = { value: v === 'yes' || v === 'no' ? v : null, at: this.now() };
    })().finally(() => { if (this._lingering === p) this._lingering = null; });
    this._lingering = p;
    return p;
  }

  /**
   * From now on no new job starts (a restart attempt was accepted); allowNewJobs(attempt) undoes it when that attempt could not
   * be started. Admission re-opens only when no accepted attempt is still pending.
   */
  refuseNewJobs(attempt) { this._refuseJobs = true; this._refuseAttempts.add(attempt); }
  /** A failed attempt leaves the accepted set; admission re-opens only when no accepted attempt is still pending. No timer re-opens it. */
  allowNewJobs(attempt) {
    this._refuseAttempts.delete(attempt);
    if (this._refuseAttempts.size > 0) return false;
    this._refuseJobs = false;
    return true;
  }

  /** Running jobs that a restart of your Maestro would stop (setsid mode). */
  runningUnprotected() {
    return [...this.jobs.values()].filter(j => j.status === 'running' && j.mode !== 'systemd')
      .map(j => ({ id: j.id, name: j.name, owner: j.owner }));
  }

  /** The one readiness line when jobs cannot be made to survive a restart; [] where scopes work. */
  readinessItems({ linger, user = (() => { try { return os.userInfo().username; } catch { return ''; } })(), platform = process.platform } = {}) {
    if (this.mode({ retry: true }) === 'systemd') return [];
    const l = linger === undefined ? this.lingerCached(user) : linger;   // last known answer; a refresh runs in the background
    let fix;
    if (platform !== 'linux') fix = 'This computer has no systemd, so wait for running jobs to finish before you restart your Maestro.';
    else if (l === 'no') fix = `Run once in a terminal: sudo loginctl enable-linger ${user} — then restart your Maestro.`;
    else fix = 'Your Maestro cannot reach this account\'s systemd user bus: start it with XDG_RUNTIME_DIR=/run/user/<your user id> (and DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/<your user id>/bus) set, or run `loginctl enable-linger` for this account, then restart your Maestro.';
    return [{ id: 'jobs-restart', level: 'warn', title: `Background jobs ${RESTART_WARNING}`, detail: 'Jobs agents start with run_job cannot be kept outside your Maestro here, so a restart (the Restart button, an update, a reboot) ends them.', fix }];
  }

  // ── persistence ──────────────────────────────────────────────────────
  _load() {
    try {
      const doc = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      for (const j of doc.jobs || []) this.jobs.set(j.id, j);
      for (const p of doc.pending || []) this.pending.push({ ...p, notBefore: 0 });
    } catch {}
  }
  /** true only after the registry is on disk (the rename went through); false on any failure. */
  _save() {
    if (this._stopped) return false;
    // in-memory flags and statusNote (a live observation) are never saved
    const doc = { jobs: [...this.jobs.values()].map(({ _spawnFailed, _childExited, _childCode, _deadSince, _stopping, _signaled, statusNote, ...j }) => j), pending: this.pending.map(p => ({ kind: p.kind, jobId: p.jobId, agent: p.agent, message: p.message, attempts: p.attempts, ...(p.idSuffix ? { idSuffix: p.idSuffix } : {}) })) };
    const tmp = this.indexFile + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(doc, null, 1)); fs.renameSync(tmp, this.indexFile); return true; }
    catch (e) { this.log(`could not save the job registry: ${e.message}`); return false; }   // never let a timer tick throw
  }
  _jobDir(id) { return path.join(this.dir, id); }

  // ── lifecycle ─────────────────────────────────────────────────────────
  /** Reconcile jobs that changed while the hub was down, then start polling. */
  start() {
    this._stopped = false;
    this._reconcile();
    if (!this._timer) {
      this._timer = setInterval(() => this._tick().catch(e => this.log('tick error:', e.message)), this.pollMs);
      if (this._timer.unref) this._timer.unref();
    }
    return this;
  }
  stop() { if (this._timer) clearInterval(this._timer); this._timer = null; this._stopped = true; }

  _reconcile() {
    let changed = false;
    for (const j of this.jobs.values()) {
      if (j.reportTo && j.notifiedAt && !j.replyAt && !j.reportedAt && !this.pending.some(p => p.jobId === j.id)) {
        // The owner was woken before the restart but its reply never came back: tell the master anyway.
        j.replyAt = new Date(this.now()).toISOString();
        this.pending.push({ kind: 'report', jobId: j.id, agent: j.reportTo, message: this.reportMessage(j, null), attempts: 0, notBefore: 0 });
        changed = true;
      }
      if (j.status === 'stopping') {   // the hub restarted while the watchdog's stop was being waited out: the polls pick it up again
        this._stoppingSeen(j);   // from the verified members on the record (pid + identity); the root pid is never adopted afresh
        continue;
      }
      if (j.status !== 'running' && j.status !== 'cancelling') continue;
      if (this._finalizeIfExited(j)) { changed = true; continue; }
      // start-up never waits for systemctl: a job that needs systemd's answer is "can't tell" here, and the polls decide
      if (this._judge(j, this._needsScope(j) ? null : false) === false) {
        if (j.status === 'cancelling') { this._finish(j, { ...this._cancelEnd(j), exitCode: null }); changed = true; continue; }
        this._finish(j, { status: 'lost', exitCode: null, note: 'The process disappeared without an exit code (most likely killed by a hub restart or the OS).' });
        changed = true;
      }
    }
    if (changed) this._save();
  }

  async _tick() {
    if (this._polling || this._stopped) return; this._polling = true;
    try {
      // systemd's answers first, all at once and without blocking the hub (the next tick waits for this one: _polling);
      // the pass below then runs in one go, so nothing (a cancel, a finish) can land in the middle of a decision
      const asked = [...this.jobs.values()].filter(j => (j.status === 'running' || j.status === 'cancelling') && this._needsScope(j));
      const answers = new Map(await Promise.all(asked.map(async j => [j.id, await this._scope(j)])));
      // Memory (lib/mem-limit): a systemd job that may have been killed for memory gets its scope's Result read before the scope
      // goes away; without systemd the group's resident memory is summed once per job per tick (the watchdog).
      const results = new Map();
      const rss = new Map();
      const live = new Map();   // a stopping job: how many of its counted processes are still alive (null: unknown)
      let sigtermMarked = false;   // a stopping job's first SIGTERM went out this tick (j.sigtermAt set: to be saved)
      await Promise.all([...this.jobs.values()].map(async (j) => {
        if (j.box) return;
        try {
          if (j.status === 'stopping') {
            // The members verified when the stop began (kept on the record, so a hub restart still knows them). No record of them, or a
            // table that can't be read: the count is unknown (null), never zero.
            const seen = this._stoppingSeen(j);
            const pid = this._pid(j) || 0;
            let n = null, pids = null;
            if (seen && this.memberState) { const st = await this.memberState(pid, seen); if (st) { n = st.count; pids = st.pids; } }
            else if (seen) n = await this.liveMembers(pid, seen);
            live.set(j.id, Number.isInteger(n) ? n : null);
            // n null can mean ONE unreadable member (a transient read error): the readable members are still signalled; the unreadable
            // one is never signalled this tick and the job is not finished until a later poll can count it.
            if (seen && (n === null || n > 0)) {
              if (!this.memberState) pids = await this.memberPids(pid, seen);
              if (pids && pids.length) {
                // Signalled here, right after this job's own fresh read and before the other jobs' probes are awaited: a pid that
                // exits and is reused during that wait must never receive the signal. SIGTERM first; SIGKILL once 3 s have passed
                // since the SIGTERM was actually sent (j.sigtermAt, persisted), not since the stop began.
                const sentAt = Number(j.sigtermAt);
                const kill = sentAt > 0 && this.now() - sentAt >= STOP_KILL_MS;
                this._signalMembers(pids, kill ? 'SIGKILL' : 'SIGTERM');
                if (!(sentAt > 0)) { j.sigtermAt = this.now(); sigtermMarked = true; }
              }
            }
            return;
          }
          if (j.status !== 'running' || !j.memLimitBytes) return;
          if (j.mode === 'systemd') {
            if (this._mayBeMemoryKilled(j)) {
              const unit = scopeUnit(j.unit);
              const result = await this.scopeResult(unit);
              results.set(j.id, result);   // 'oom-kill' alone is not proof of THIS job's limit: only the wrapper's oom mark is
            }
          } else {
            const pid = this._pid(j);
            if (pid && pidAlive(pid)) { if (!this._memSeen.has(j.id)) this._memSeen.set(j.id, new Map()); rss.set(j.id, await this.rssBytes(pid, this._memSeen.get(j.id))); }
          }
        } catch {}
      }));
      let changed = sigtermMarked;
      for (const j of this.jobs.values()) {
        if (j.status === 'stopping') {
          // The watchdog stopped this job: it stays 'stopping' until its counted processes have exited, then it is finished; any that
          // survive 15 s are named in the note.
          const n = live.has(j.id) ? live.get(j.id) : null;   // null: unknown, which is never "none left"
          const waited = this.now() - (Number(j.stoppingAt) || 0);
          // (The verified survivors were already signalled one by one in the probe above, never the group or the pid file's pid.)
          if (n === 0 || waited > STOP_WAIT_MS) {
            const left = n === null ? ' It could not be checked whether any of its processes still run.'
              : n ? ` ${n} process${n === 1 ? '' : 'es'} of it ${n === 1 ? 'was' : 'were'} still running 15 s after the stop.` : '';
            this._finish(j, { status: 'failed', exitCode: 137, note: memoryNote(j.memLimitBytes, true) + left, memoryKilled: true });
            changed = true;
          }
          continue;
        }
        if (j.status !== 'running' && j.status !== 'cancelling') continue;
        if (this._finalizeIfExited(j, results.get(j.id))) { changed = true; continue; }
        if (j.status === 'running' && j.mode !== 'systemd' && !j.box && j.memLimitBytes && Number(rss.get(j.id)) > j.memLimitBytes) {
          // The verified members (pid + birth identity) go on the record BEFORE anything is signalled: a hub restart then still knows
          // exactly which processes to wait for and signal, and never adopts whatever now holds the root pid.
          const seen = this._memSeen.get(j.id);
          j.status = 'stopping'; j.stoppingAt = this.now();   // finished once its processes have exited (above), not at once
          j.stoppingMembers = seen ? [...seen].filter(([, id]) => typeof id === 'string' && id).map(([pid, id]) => ({ pid, id })) : [];
          if (seen) seen.rootAdded = true;
          // Nothing is signalled before the record is on disk: after a failed save the job goes back to running and the next poll retries.
          if (!this._save()) { j.status = 'running'; delete j.stoppingAt; delete j.stoppingMembers; delete j.sigtermAt; continue; }
          // No _kill here: it signals the pid file's pid and its group, which may be an unrelated process if the wrapper died and its pid
          // was reused. The next poll's 'stopping' branch signals the freshly verified members only (SIGTERM, then SIGKILL).
          changed = true;
          continue;
        }
        if (j.status === 'cancelling') this._kill(j);   // the pid file may not have existed when cancel() ran
        if (j.status === 'running' && this.now() - Date.parse(j.startedAt) > j.timeoutMinutes * 60000) {
          if (j.box && this._pid(j)) {   // the box's wrapper stops the command itself: wait for it (and for its word on the box)
            j.status = 'cancelling'; j.endReason = 'timeout';
            this._kill(j); this._save();
            changed = true;
            continue;
          }
          this._kill(j);
          this._finish(j, { status: 'timed_out', exitCode: null, note: `Killed by the hub after the ${j.timeoutMinutes}-minute limit.` });
          changed = true;
          continue;
        }
        // an answer counts only while it is still needed: a pid file that appeared meanwhile decides on its own
        const needs = this._needsScope(j);
        if (needs && !answers.has(j.id)) continue;   // started during the wait: asked on the next tick
        const scope = needs ? answers.get(j.id) : false;
        // the note says exactly what is true now: systemd's answer is needed and it couldn't give one
        if (needs && scope === null) j.statusNote = UNKNOWN_NOTE; else delete j.statusNote;
        const alive = this._judge(j, scope);
        if (alive !== false) { delete j._deadSince; continue; }   // alive, or not started yet (a cancel keeps stopping it above)
        // Give the wrapper one poll interval to write the exit file before calling it lost.
        // A scope the kernel killed for memory (Result oom-kill) was read this tick (and is cleared after the save): it can't be asked again
        // next tick, and no exit file will come (the wrapper died with the scope), so that answer ends the job at once.
        if (j.status === 'running' && results.get(j.id) === 'oom-kill') {
          this._finish(j, this._oomVerdict(j, null, false));
          changed = true;
          continue;
        }
        j._deadSince = j._deadSince || this.now();
        if (this.now() - j._deadSince > this.pollMs) {
          if (j.status === 'cancelling') this._finish(j, { ...this._cancelEnd(j), exitCode: null });
          else this._finish(j, { status: 'lost', exitCode: null, note: 'The process disappeared without an exit code.' });
          changed = true;
        }
      }
      // The scope records are cleared only once the final state is really on disk; after a failed save they wait for the next tick
      // (which saves again: a queued reset counts as a change).
      const saved = (changed || this._resetQueue.length) ? this._save() : true;
      if (saved) await this._flushResets();
      await this._deliver();
    } finally { this._polling = false; }
  }

  async _flushResets() {
    const q = this._resetQueue.splice(0);
    await Promise.all(q.map(async (u) => { try { await this.resetScope(u); } catch {} }));
  }

  /** What a job whose scope the kernel killed a process in is finished as. `oomMark`: the wrapper saw memory.events `oom` > 0 (the
   *  scope hit ITS limit; its TERM trap reads it too). Only that mark gives the limit notice: a Result 'oom-kill' alone proves nothing
   *  about this job's limit (the computer running short of memory kills too), so it gets the neutral wording. */
  _oomVerdict(j, code, oomMark) {
    if (oomMark) return { status: 'failed', exitCode: code, note: memoryNote(j.memLimitBytes), memoryKilled: true };
    return { status: 'failed', exitCode: code, note: `Note: ${OOM_KILL_NOTE}.` };
  }

  /** The stopping job's verified members as a seen-map (pid -> identity): the live one, or the one saved on the record (after a
   *  hub restart). The root pid is never added afresh: `rootAdded` is set, so a replacement process under that pid is not adopted. */
  _stoppingSeen(j) {
    let seen = this._memSeen.get(j.id);
    if (!seen && Array.isArray(j.stoppingMembers)) {
      seen = new Map();
      for (const m of j.stoppingMembers) if (m && Number.isInteger(m.pid) && typeof m.id === 'string' && m.id) seen.set(m.pid, m.id);
      this._memSeen.set(j.id, seen);
    }
    if (seen) seen.rootAdded = true;
    return seen || null;
  }

  _signalMembers(pids, sig) {
    for (const p of pids || []) { if (p === process.pid || !Number.isInteger(p) || p <= 1) continue; try { this._signal(p, sig); } catch {} }
  }

  _pid(j) { try { return parseInt(fs.readFileSync(path.join(this._jobDir(j.id), 'pid'), 'utf8'), 10) || null; } catch { return null; } }

  // Does deciding this job need systemd's answer about its scope? Only a systemd job with no pid file and no proof yet.
  _needsScope(j) {
    if (j.mode !== 'systemd' || !j.unit || j._spawnFailed || this._pid(j)) return false;
    return !(j._childExited && Number.isInteger(j._childCode) && j._childCode > 0);
  }

  // systemd's answer about the job's scope (true / false / null), asked without blocking the hub: systemctl runs as a child
  // process with a time limit, and a check that hangs or fails is null ("can't tell").
  async _scope(j) {
    try { const v = await this.unitActive(scopeUnit(j.unit)); return v === true || v === false ? v : null; } catch { return null; }
  }

  async _alive(j) { return this._judge(j, this._needsScope(j) ? await this._scope(j) : false); }

  // Is the job's process still there? true or false; null while it may not have started yet. run() returns before the
  // wrapper writes its pid, and on a busy computer that can take longer than a poll: until the start grace has passed, a
  // job without a pid file is neither alive nor dead (it used to be reported lost, or "cancelled" and never stopped).
  // `scope` is systemd's answer about the job's scope (true / false / null), false when it wasn't asked.
  _judge(j, scope) {
    const pid = this._pid(j);
    if (pid) return pidAlive(pid);
    if (j._spawnFailed) return false;
    // systemd-run (spawned detached, so setsid forks the wrapper off) exits 0 once the job is handed to its scope; an exit
    // code above 0 with no pid file means the launch itself failed (no user bus, a bad unit): proof, whatever systemctl can
    // answer. A signal is not: setsid may already have forked the wrapper, so that case goes through the scope check below.
    if (j.mode === 'systemd' && j._childExited && Number.isInteger(j._childCode) && j._childCode > 0) return false;
    if (scope === true) return true;
    if (scope === null) return null;   // systemd could not answer: no evidence either way, so never "gone" (a cancel keeps trying)
    if (j._childExited && scope === false) return false;   // the child is gone and systemd confirms no scope
    return this.now() - Date.parse(j.startedAt) < Math.max(START_GRACE_MS, 10 * this.pollMs) ? null : false;
  }

  _readExit(j) {
    try { const c = parseInt(fs.readFileSync(path.join(this._jobDir(j.id), 'exit'), 'utf8'), 10); return Number.isNaN(c) ? null : c; } catch { return null; }
  }

  // Could a systemd host job with a memory limit have been killed for memory? Its exit code is not 0 (137, or 143 when systemd stopped the scope), or it ended with no exit file.
  _mayBeMemoryKilled(j) {
    const code = this._readExit(j);
    if (code !== null) return code !== 0 && !fs.existsSync(path.join(this._jobDir(j.id), 'oom'));   // any failure: an OOM stop ends the wrapper with 143, not 137
    const pid = this._pid(j);
    return pid ? !pidAlive(pid) : j._childExited === true;
  }

  // `result` is the job's scope Result when it was read this tick (see _tick). The wrapper's own marks come from the scope's
  // memory.events: `oom` (the scope hit its limit) and `oom_kill` (the kernel killed a process in it, for any reason). They count
  // only when the job's exit code is not 0: a job that exits 0 is finished, whatever a child went through.
  _finalizeIfExited(j, result) {
    const code = this._readExit(j);
    if (code === null) return false;
    const host = j.mode === 'systemd' && !j.box;
    const mark = (n) => host && fs.existsSync(path.join(this._jobDir(j.id), n));
    if (j.status === 'cancelling') {
      this._finish(j, { ...this._cancelEnd(j), exitCode: code });
    } else if (code !== 0 && host && (mark('oom') || result === 'oom-kill')) {
      this._finish(j, this._oomVerdict(j, code, mark('oom')));
    } else if (code !== 0 && mark('oom_kill')) {
      this._finish(j, { status: 'failed', exitCode: code, note: `Note: ${OOM_KILL_NOTE}.` });
    } else if (code === 0 && mark('oom_kill')) {
      this._finish(j, { status: 'finished', exitCode: 0, note: `Note: ${OOM_KILL_NOTE} (the job itself finished with exit 0).` });
    } else this._finish(j, { status: code === 0 ? 'finished' : 'failed', exitCode: code });
    return true;
  }

  /** { status, note } for a job that was cancelling and has now ended (a cancel, or a timeout's stop). */
  _cancelEnd(j) {
    const noAnswer = !!j.box && fs.existsSync(path.join(this._jobDir(j.id), 'box-noanswer'));
    return cancelVerdict(j, noAnswer, j.boxCancelSeconds || this.boxCancelSeconds);
  }

  _finish(j, { status, exitCode, note, memoryKilled }) {
    j.status = status; j.exitCode = exitCode; j.endedAt = new Date(this.now()).toISOString();
    if (note) j.note = note;
    if (memoryKilled) j.memoryKilled = true;
    this._memSeen.delete(j.id);
    delete j.stoppingAt; delete j.stoppingMembers; delete j.sigtermAt;
    if (j.mode === 'systemd' && !j.box && j.unit) this._resetQueue.push(scopeUnit(j.unit));   // cleared after the save (_flushResets)
    delete j._deadSince; delete j.statusNote;
    this.log(`job ${j.id} "${j.name}" (${j.owner}) ${status}${exitCode !== null && exitCode !== undefined ? ` exit ${exitCode}` : ''}`);
    // The hub's own follow-up for a job that ends (a model download registers its model, lib/model-files jobFinished; an engine update, lib/engine-update): it answers a
    // sentence for the notice, or ''. It runs here, in the one place every job ends (also after a hub restart), and never throws.
    try { const extra = this.onFinish(j); if (extra) j.note = (j.note ? `${j.note} ` : '') + extra; } catch (e) { this.log(`job ${j.id} end hook failed: ${e.message}`); }
    this.pending.push({ kind: 'result', jobId: j.id, agent: j.owner, message: this.completionMessage(j), attempts: 0, notBefore: 0 });
  }

  /** The owner's wake-up turn ended: forward its reply to the master it was working for. */
  _onReply(j, reply) {
    if (!j.reportTo || j.replyAt) return;
    j.replyAt = new Date(this.now()).toISOString();
    this.pending.push({ kind: 'report', jobId: j.id, agent: j.reportTo, message: this.reportMessage(j, reply), attempts: 0, notBefore: 0, idSuffix: 'reply' });
    this._save();
  }

  reportMessage(j, reply) {
    const head = `[Job report] Agent "${j.owner}" ran job "${j.name}" (id ${j.id}) for you; it ${j.memoryKilled ? 'was STOPPED: it used too much memory' : j.status === 'finished' ? 'finished (exit 0)' : j.status.replace('_', ' ') + (j.exitCode !== null && j.exitCode !== undefined ? ` (exit ${j.exitCode})` : '')} at ${j.endedAt}.`;
    const body = reply && reply.trim()
      ? `Here is ${j.owner}'s report:

${u.wrap(reply.length > 12000 ? reply.slice(0, 12000) : reply, { tool: 'job_report' })}${reply.length > 12000 ? '\n…(truncated; the full reply is in ' + j.owner + "'s chat)" : ''}`
      : `${j.owner} was woken with the result but its report did not come back (the hub restarted or the turn failed). Consult ${j.owner} for its reading, or read the raw output yourself.`;
    return [head, '', body, '', `Raw output: ${path.join(this._jobDir(j.id), 'out.log')} (job_status with tail_lines shows it)`, '',
      'This is an automatic notice from the hub. Continue the task this job was started for and tell the user in this chat.', FOR_OWNER_REMINDER].join('\n');
  }

  completionMessage(j) {
    const tail = tailFile(path.join(this._jobDir(j.id), 'out.log'));
    const dur = fmtDuration(Date.parse(j.endedAt || new Date(this.now()).toISOString()) - Date.parse(j.startedAt));
    // 'STOPPED: it used too much memory' only when the job's own limit is proven (memoryKilled); a kill that may have come from the
    // computer running short of memory is just a failure, with the neutral note under the heading.
    const verb = j.memoryKilled ? 'was STOPPED: it used too much memory'
      : { finished: 'finished (exit 0)', failed: `FAILED (exit ${j.exitCode === null || j.exitCode === undefined ? 'unknown' : j.exitCode})`, cancelled: 'was cancelled', timed_out: 'TIMED OUT', lost: 'was LOST' }[j.status] || j.status;
    return [
      `[Job ${j.status === 'finished' ? 'finished' : 'ended'}] Job "${j.name}" (id ${j.id}), which you started at ${j.startedAt}, ${verb} after ${dur}.`,
      j.note ? j.note : null,
      `Command: ${j.command.length > 300 ? j.command.slice(0, 300) + '…' : j.command}`,
      `Working directory: ${j.cwd}`,
      `Full output: ${path.join(this._jobDir(j.id), 'out.log')} (use job_status with tail_lines for more)`,
      '',
      tail ? (u.enabled() ? `Output (last ${TAIL_LINES} lines):\n${u.wrap(tail, { tool: 'job_output' })}` : `Output (last ${TAIL_LINES} lines):\n\`\`\`\n${tail}\n\`\`\``) : 'Output: (empty)',
      '',
      j.reportTo
        ? `This is an automatic notice from the hub. You ran this job for agent "${j.reportTo}". Read the results, then write this reply AS YOUR REPORT TO ${j.reportTo}: when you finish, the hub forwards your whole reply to ${j.reportTo} automatically, so do not consult it yourself. State the verdict, the numbers that matter, and where the files are.`
        : 'This is an automatic notice from the hub. Read the results the job produced, say what they mean for the task it was started for, and report to the user in this chat.',
      FOR_OWNER_REMINDER,
    ].filter(l => l !== null).join('\n');
  }

  /** What a waiting notification is called among the items held for a voice call. */
  _holdItem(p) {
    const j = this.jobs.get(p.jobId);
    const report = p.kind === 'report';
    return { id: report ? `job:${p.jobId}:report` : `job:${p.jobId}`, kind: report ? 'job_report' : 'job_notice', label: j ? j.name : p.jobId, from: j ? j.owner : null };
  }

  async _deliver() {
    const now = this.now();
    if (this.haltRefusal()) return;   // notices and reports wait; they are delivered after the hub is resumed
    this.pacer.prune('job:', this.pendingIds());
    for (const p of [...this.pending]) {
      if (this._stopped) return;
      if (p.notBefore > now) continue;
      if (this.voiceCall && this.voiceCall.holds(p.agent, this._holdItem(p))) continue;   // the person's decision or the end of the call kicks _tick()
      if (this.isAgentActive(p.agent)) { p.notBefore = now + this.retryMs; continue; }
      if (p.kind === 'report') {
        // Owners and grants can change while a job runs: check again right before the report wakes anyone.
        const rj = this.jobs.get(p.jobId);
        let ok;
        try { ok = rj ? await this.mayReport(rj.owner, rj.reportTo, { consultedBy: rj.reportViaConsult ? rj.reportTo : null }) : { ok: false, reason: 'the job record is missing' }; }   // no record to check against: nothing is delivered
        catch (e) { ok = { ok: false, reason: `the permission check failed: ${e.message}` }; }
        if (!ok || !ok.ok) {
          const reason = (ok && ok.reason) || 'not allowed';
          const at = this.pending.indexOf(p); if (at >= 0) this.pending.splice(at, 1);
          if (rj) rj.note = (rj.note ? rj.note + ' ' : '') + `Report to ${rj.reportTo} not delivered: ${reason}`;
          this.log(`report for job ${p.jobId} to ${p.agent} dropped: ${reason}`);
          if (this.voiceCall) this.voiceCall.release(p.agent, this._holdItem(p).id);
          this._save();
          continue;
        }
      }
      const wasPaced = this.pacer.has(this._pacerId(p));
      { const wait = this.pacer.take(this._pacerId(p)); if (wait > 0) { p.notBefore = now + wait; continue; } }   // after Resume: one wake at a time, 30 s apart
      p.attempts++;
      try {
        const j = this.jobs.get(p.jobId);
        const onReply = (p.kind === 'result' && j && j.reportTo) ? (reply) => this._onReply(j, reply) : undefined;
        await this.notify(p.agent, p.message, onReply, {
          kind: p.kind === 'report' ? 'job_report' : 'job_notice',
          jobId: p.jobId, jobName: j ? j.name : null,
          ...(j && j.status ? { jobStatus: j.status } : {}),   // how it ended: the page words a stopped, failed, timed-out or lost job as such
          from: j ? (p.kind === 'report' ? j.owner : null) : null,
          ...(j && j.member === true ? { member: true } : {}),
          ...(j && j.handOff && p.kind !== 'report' ? { handOff: j.handOff } : {}),
          // the person asked for this job and wants to hear when it is done (lib/sdk-chat marks the turn it starts, behaviour change
          // lead-follow-through): the turn that carries the result to the person, i.e. the notice, or the report when there is one
          ...(j && j.reportToOwner === true && (j.reportTo ? p.kind === 'report' : p.kind === 'result') ? { reportToOwner: true, ownerPersonKey: j.ownerPersonKey || null } : {}),
        });
        this.pending.splice(this.pending.indexOf(p), 1);
        if (this.voiceCall) this.voiceCall.release(p.agent, this._holdItem(p).id);
        if (j) { if (p.kind === 'report') j.reportedAt = new Date(this.now()).toISOString(); else j.notifiedAt = new Date(this.now()).toISOString(); }
        this._save();
      } catch (e) {
        this.log(`could not wake ${p.agent} for job ${p.jobId} (attempt ${p.attempts}): ${e.message}`);
        if (wasPaced) this.pacer.add(this._pacerId(p));   // it did not go: it is still a released item
        if (p.attempts >= MAX_DELIVERY_ATTEMPTS) {
          this.pending.splice(this.pending.indexOf(p), 1);
          const j = this.jobs.get(p.jobId); if (j) j.note = (j.note ? j.note + ' ' : '') + `Could not wake ${p.agent} after ${p.attempts} attempts: ${e.message}`;
          this._save();
        } else p.notBefore = this.now() + this.retryMs;
      }
    }
  }

  // ── public API (tools + routes) ───────────────────────────────────────
  /** Start a job. Rejects with a plain Error whose message is meant for the agent. */
  async run({ owner, name, command, cwd, reportTo, timeoutMinutes, consultedBy = null, member = false, handOff = null, reportToOwner = false, ownerPersonKey = null, project = null, summary = null, noProject = false } = {}) {
    if (!owner) throw new Error('owner is required');
    { const halted = this.haltRefusal(); if (halted) throw new Error(halted); }
    if (this._refuseJobs) throw new Error(RESTARTING_REFUSAL);
    name = String(name || '').trim();
    if (!NAME_RE.test(name)) throw new Error('name: 1-80 characters, letters, digits, space, _ . : -');
    command = String(command || '');
    if (!command.trim()) throw new Error('command is empty');
    if (command.length > MAX_COMMAND) throw new Error(`command is longer than ${MAX_COMMAND} characters; put it in a script file and run that`);
    reportTo = String(reportTo || '').trim() || null;
    if (reportTo === owner) reportTo = null;
    if (reportTo && !(await this.agentExists(reportTo))) throw new Error(`report_to: no agent named "${reportTo}"`);
    let reportViaConsult = false;
    if (reportTo) {
      let ok = { ok: false, reason: 'the permission check failed' };
      try { ok = await this.mayReport(owner, reportTo, { consultedBy }); } catch (e) { ok = { ok: false, reason: `the permission check failed: ${e.message}` }; }
      if (!ok || !ok.ok) throw new Error(`report_to: ${(ok && ok.reason) || 'not allowed'}`);
      reportViaConsult = !!(consultedBy && reportTo === consultedBy);
    }
    cwd = path.resolve(String(cwd || await this.defaultCwd(owner)));
    let st; try { st = fs.statSync(cwd); } catch {}
    if (!st || !st.isDirectory()) throw new Error(`cwd does not exist: ${cwd}`);
    const tm = timeoutMinutes === undefined || timeoutMinutes === null || timeoutMinutes === '' ? DEFAULT_TIMEOUT_MIN : Number(timeoutMinutes);
    if (!Number.isFinite(tm) || tm < 1 || tm > MAX_TIMEOUT_MIN) throw new Error(`timeout_minutes must be 1-${MAX_TIMEOUT_MIN}`);
    const running = [...this.jobs.values()].filter(j => j.owner === owner && j.status === 'running');
    if (running.length >= MAX_RUNNING_PER_OWNER) throw new Error(`you already have ${running.length} running jobs (${running.map(j => j.id).join(', ')}); wait for one or cancel it`);

    // A sandboxed owner's job runs inside its container: the working directory must be one of the box's folders.
    const box = await this.boxFor(owner);
    if (box) {
      const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
      const rc = real(cwd);
      if (!(box.mounts || []).some(m => rc === real(m) || rc.startsWith(real(m) + path.sep))) throw new Error(`cwd is outside your folders (your sandbox sees: ${(box.mounts || []).join(', ')})`);
    }

    // The command lockbox (lib/lockbox), host jobs only: refuse writes nothing and spawns nothing; a profile boxes the job script.
    let boxed = null;
    if (!box && this.lockboxFor) {
      const d = await this.lockboxFor({ agentName: owner, tool: 'run_job', command, cwd, sandboxed: false });
      if (d && d.refuse) throw new Error(d.refuse);
      if (d && d.profile) boxed = d;
    }

    if (this._refuseJobs) throw new Error(RESTARTING_REFUSAL);   // a restart was accepted while the checks above ran
    { const halted = this.haltRefusal(); if (halted) throw new Error(halted); }   // Stop all agents arrived while the checks above ran: a job not marked keep cannot exist yet
    let id = newId(); while (this.jobs.has(id)) id = newId();
    const dir = this._jobDir(id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'job.sh'), command.endsWith('\n') ? command : command + '\n', { mode: 0o700 });
    const wrapper = path.join(dir, 'wrapper.sh');
    const mode = this.mode({ retry: true });
    // The memory limit is read now (a change in Settings applies to the next job, no restart). Host jobs only: a box limits its own.
    let memLimitBytes = null;
    if (!box) { try { memLimitBytes = this.memLimit() || null; } catch { memLimitBytes = null; } }
    const lines = box ? [
      '#!/bin/bash',
      `D=${sq(dir)}`,
      'echo $$ > "$D/pid"',
      // The script is fed to a shell inside the container over stdin (the job folder is not mounted there); the
      // inner shell records its pid in the container's /tmp so a cancel or timeout can stop it in there too.
      // Killing this wrapper (or the docker client) does not stop a process inside the container, and the inner shell may
      // start after a cancel has already looked for its pid. So a cancel first leaves a mark ($M), then looks for the
      // pid; the inner shell first writes its pid, then looks for the mark and leaves before running the script. Each
      // side writes before it reads, so at least one of them sees the other: the job is either stopped or never runs.
      `C=${sq(box.name)}; P=${sq(`/tmp/hub-job-${id}.pid`)}; M=${sq(`/tmp/hub-job-${id}.cancel`)}`,
      // The cancel is done only with proof: it left its mark, it stopped a pid it found, or Docker says the box isn't running
      // (nothing can start in it). Until then (a full /tmp, a slow or unanswering daemon) it keeps trying, 1 s apart growing
      // to 10 s, ignoring the TERMs meanwhile, and the job shows as cancelling. The inner shell runs nothing if it can't
      // record its pid.
      // The trying is bounded: term() has boxCancelSeconds (baked in below) in total. Before each docker call it checks the time
      // left; with none left it gives up: it leaves the mark file box-noanswer (the hub then says the command may still be
      // running in the box), kills its own docker client, and ends with exit 143 like a proven cancel.
      // Each docker call has a time limit, never more than the time left (a hung daemon is no proof either; SIGKILL backs it up,
      // since the call inherits the ignored TERM). "Isn't running" is only `false` from a successful inspect, or Docker's own
      // "no such container" for this box (in either call's output): a missing socket or any other error is not proof.
      // lim <seconds> <cmd...>: the call ends within the seconds plus 2 s of kill grace with `timeout`, plus 3 s with the Perl
      // supervisor lim.pl (LIM_PL; it owns the call and reaps it only after signalling it). With neither, the call is not made
      // (125, no proof), so the cancel can only give up when its time is over. A call is given min(its limit, time left - 3), so
      // either grace is inside the budget; with less than 1 s to give, term() gives up instead of calling (hence at least 4 s).
      'lim() {',
      '  local t=$1; shift',
      '  if command -v timeout >/dev/null 2>&1; then timeout -k 2 "$t" "$@"; return $?; fi',   // (not a bare return: in a trap handler that gives the status from before the trap)
      '  if command -v perl >/dev/null 2>&1 && [ -r "$D/lim.pl" ]; then perl "$D/lim.pl" "$t" "$@"; return $?; fi',
      '  return 125',
      '}',
      'term() {',
      `  trap '' TERM; d=1; gave=; t_end=$((SECONDS + ${this.boxCancelSeconds}))`,
      '  while :; do',
      '    rem=$((t_end - SECONDS)); l=20; [ $((rem - 3)) -lt $l ] && l=$((rem - 3)); [ $l -lt 1 ] && { gave=1; break; }',
      '    x=$(lim $l docker exec "$C" bash -c "ok=; touch $M && ok=1; p=\\$(cat $P 2>/dev/null); if [ -n \\"\\$p\\" ]; then kill -TERM -- -\\$p 2>/dev/null; kill -TERM \\$p 2>/dev/null; rm -f $M $P; ok=1; fi; [ -n \\"\\$ok\\" ]" 2>&1) && break',
      '    case "$x" in *"o such container: $C"*|*"o such object: $C"*) break;; esac',
      '    rem=$((t_end - SECONDS)); l=10; [ $((rem - 3)) -lt $l ] && l=$((rem - 3)); [ $l -lt 1 ] && { gave=1; break; }',
      '    s=$(lim $l docker inspect --type container -f "{{.State.Running}}" "$C" 2>&1); r=$?',
      '    if [ $r -eq 0 ]; then [ "$s" = false ] && break; else case "$s" in *"o such container: $C"*|*"o such object: $C"*) break;; esac; fi',
      '    rem=$((t_end - SECONDS))',
      '    if [ $rem -gt 0 ]; then sl=$d; [ $sl -gt $rem ] && sl=$rem; sleep $sl; fi',
      '    [ $d -lt 10 ] && d=$((d * 2 > 10 ? 10 : d * 2))',
      '  done',
      // Only our own docker client is killed: bash may have reaped it while term() ran and its pid been reused, so /proc must show
      // a process named docker whose parent is this wrapper (no /proc or no match: no kill).
      '  if [ -n "$gave" ]; then',
      '    : > "$D/box-noanswer"',
      '    if [ -n "$w" ] && [ -r "/proc/$w/stat" ]; then st=$(<"/proc/$w/stat"); cm=${st%)*}; cm=${cm#*(}; set -- ${st##*)}; [ "$cm" = docker ] && [ "$2" = "$$" ] && kill -KILL "$w" 2>/dev/null; fi',
      '  fi',
      '  echo 143 > "$D/exit.tmp" && mv "$D/exit.tmp" "$D/exit"; exit 143',
      '}',
      'w=',
      'trap term TERM',
      `docker exec -i -w ${sq(cwd)} "$C" bash -c "echo \\$\\$ > $P || { echo hub: the job could not record its process id in /tmp inside the box, so it was not started >&2; exit 143; }; if [ -e $M ]; then rm -f $M $P; exit 143; fi; exec bash -s" < "$D/job.sh" > "$D/out.log" 2>&1 &`,
      'w=$!; wait $w; rc=$?',
      'echo $rc > "$D/exit.tmp" && mv "$D/exit.tmp" "$D/exit"',
      'exit $rc',
    ] : [
      '#!/bin/bash',
      `D=${sq(dir)}`,
      'echo $$ > "$D/pid"',
      // A cancel or timeout SIGTERMs the whole process group; still record an exit code.
      // In its own scope, an OOM kill makes systemd stop the whole scope (OOMPolicy=stop): this TERM then is the kill. Read memory.events
      // first (no single quotes: it sits inside the trap's) and leave the marks before the exit file, as the normal end below does.
      'trap \'' + (mode === 'systemd' ? 'o=; k=; for f in memory.events memory.events.local; do e="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/$f"; if [ -r "$e" ]; then while read -r a b; do [ "$a" = oom ] && o=$b; [ "$a" = oom_kill ] && k=$b; done < "$e"; break; fi; done; [ "${o:-0}" -gt 0 ] 2>/dev/null && : > "$D/oom"; [ "${k:-0}" -gt 0 ] 2>/dev/null && : > "$D/oom_kill"; ' : '') + 'echo 143 > "$D/exit.tmp" && mv "$D/exit.tmp" "$D/exit"; exit 143\' TERM',
      `cd ${sq(cwd)} || { echo "cannot cd to ${cwd}" > "$D/out.log"; echo 127 > "$D/exit"; exit 127; }`,
      (boxed ? require('./lockbox').jobLine(boxed.profile) : 'bash "$D/job.sh"') + ' > "$D/out.log" 2>&1',
      'rc=$?',
      // In its own scope: did the kernel kill something here for memory? Leave a mark before the exit file (the poller reads it).
      ...(mode === 'systemd' ? ['for f in memory.events memory.events.local; do e="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/$f"; if [ -r "$e" ]; then o=$(sed -n \'s/^oom //p\' "$e"); k=$(sed -n \'s/^oom_kill //p\' "$e"); break; fi; done', '[ "${o:-0}" -gt 0 ] 2>/dev/null && : > "$D/oom"', '[ "${k:-0}" -gt 0 ] 2>/dev/null && : > "$D/oom_kill"'] : []),
      'echo $rc > "$D/exit.tmp" && mv "$D/exit.tmp" "$D/exit"',
      'exit $rc',
    ];
    if (box) fs.writeFileSync(path.join(dir, 'lim.pl'), LIM_PL, { mode: 0o600 });   // lim()'s supervisor where `timeout` is missing
    fs.writeFileSync(wrapper, lines.join('\n') + '\n', { mode: 0o700 });

    const job = {
      id, name, owner, reportTo, reportViaConsult, command, cwd, timeoutMinutes: tm,
      status: 'running', startedAt: new Date(this.now()).toISOString(), endedAt: null, exitCode: null,
      notifiedAt: null, replyAt: null, reportedAt: null,
      mode, unit: `hub-job-${id}`, box: box ? box.name : null,
      ...(box ? { boxCancelSeconds: this.boxCancelSeconds } : {}),
      ...(memLimitBytes ? { memLimitBytes } : {}),
      ...(boxed ? { lockbox: boxed.mode } : {}),
      // started in a member's turn (lib/sdk-chat isMemberTurn; never from tool arguments): its notice and report turns are a member's too
      ...(member === true ? { member: true } : {}),
      // started in a turn of a hand-off (lib/hand-offs; from the hub's context, never tool arguments): its notice stays part of it
      ...(typeof handOff === 'string' && /^ho-[0-9a-f]{8}$/.test(handOff) ? { handOff } : {}),
      // asked for by the person in a turn they typed (lib/sdk-chat decides; never tool arguments): its notice shows open for them
      ...(reportToOwner === true ? { reportToOwner: true, ownerPersonKey: ownerPersonKey ? String(ownerPersonKey).slice(0, 64) : null } : {}),
      // the project it serves (lib/projects; lib/sdk-chat projectForWork decides) and its one sentence for the person
      ...(typeof project === 'string' && /^pj-[0-9a-f]{8}$/.test(project) ? { project } : {}),
      ...(typeof summary === 'string' && summary.trim() ? { summary: summary.replace(/\s+/g, ' ').trim().slice(0, 200) } : {}),
      // the call said project "none": housekeeping, so the Tasks view never inherits a project for it
      ...(noProject === true ? { noProject: true } : {}),
    };
    const args = job.mode === 'systemd'
      // Host jobs run without --collect and with the memory properties: the kernel kills inside the scope only, and the scope's
      // Result (oom-kill) stays readable until the poller has asked and cleared it (reset-failed). A boxed job's scope holds
      // only the docker client, so it is unchanged.
      ? ['systemd-run', ['--user', '--scope', '--quiet', ...(box ? ['--collect'] : []), `--unit=${job.unit}`, '--description', `My Maestro AI job ${id} (${owner}: ${name})`, ...(box ? [] : require('./mem-limit').scopeProps(memLimitBytes)), 'setsid', 'bash', wrapper]]
      // detached:true already calls setsid(2); the setsid(1) binary is Linux-only (absent on macOS).
      : ['bash', [wrapper]];
    let jobEnv = this.envFor ? this.envFor(job.owner) : process.env;
    if (box && this.envFor) {
      // The boxed wrapper runs `docker exec` on the host: it needs the Docker endpoint. docker exec does not forward host
      // variables into the container, so this never reaches the agent's own command.
      jobEnv = { ...jobEnv };
      for (const k of DOCKER_KEEP) if (process.env[k] !== undefined) jobEnv[k] = process.env[k];
    }
    if (job.mode === 'systemd') jobEnv = probeEnv(jobEnv);   // systemd-run --user finds the user's manager through these (only added when missing)
    const child = this._spawn(args[0], args[1], { detached: true, stdio: 'ignore', env: jobEnv, cwd });
    child.on('error', (e) => { this.log(`spawn failed for job ${id}: ${e.message}`); job._spawnFailed = true; });   // never started: no start grace
    // The spawned child is the wrapper itself (setsid mode) or systemd-run, which exits only once the scope exists: after
    // it has gone, a job with no pid file and no active scope is gone too (stopped before it began, or died at once).
    job._childExited = false;
    child.on('exit', (code) => { job._childExited = true; job._childCode = code; });   // code null: ended by a signal
    child.unref();
    this.jobs.set(id, job);
    this._save();
    this.log(`job ${id} "${name}" started by ${owner} (${job.mode}${box ? `, inside ${box.name}` : ''}${reportTo ? `, report to ${reportTo}` : ''}, cwd ${cwd})`);
    return this.status(id, owner);
  }

  _visible(j, requester) { return !requester || j.owner === requester || j.reportTo === requester; }

  status(id, requester, { tailLines = 20 } = {}) {
    const j = this.jobs.get(String(id || '').trim());
    if (!j || !this._visible(j, requester)) throw new Error(`no job with id "${id}"` + (requester ? ' (you can only see jobs you started or are notified for)' : ''));
    const lines = Math.max(0, Math.min(400, Number(tailLines) || 0));
    const { _deadSince, _spawnFailed, _childExited, _childCode, _stopping, _signaled, reportToOwner, ownerPersonKey, ...rec } = j;
    return {
      ...rec,
      runningFor: j.status === 'running' ? fmtDuration(this.now() - Date.parse(j.startedAt)) : undefined,
      ...(j.status === 'running' && j.mode !== 'systemd' ? { restartWarning: RESTART_WARNING } : {}),
      log: path.join(this._jobDir(j.id), 'out.log'),
      outputTail: lines ? tailFile(path.join(this._jobDir(j.id), 'out.log'), lines, 60000) : undefined,
    };
  }

  /** The jobs of a hand-off that are still open: running, or with their notice not yet delivered (lib/hand-offs). */
  openFor(handOff) {
    if (!handOff) return [];
    return [...this.jobs.values()].filter(j => j.handOff === handOff && (j.status === 'running' || this.pending.some(p => p.jobId === j.id && p.kind !== 'report')));
  }

  list(requester) {
    return [...this.jobs.values()].filter(j => this._visible(j, requester))
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .map(j => ({ id: j.id, name: j.name, owner: j.owner, reportTo: j.reportTo, status: j.status === 'stopping' ? 'running' : j.status, ...(j.status === 'stopping' ? { stopping: true } : {}), exitCode: j.exitCode, startedAt: j.startedAt, endedAt: j.endedAt, notifiedAt: j.notifiedAt, reportedAt: j.reportedAt, keep: j.keep === true, command: j.command.length > 120 ? j.command.slice(0, 120) + '…' : j.command, runningFor: j.status === 'running' || j.status === 'stopping' ? fmtDuration(this.now() - Date.parse(j.startedAt)) : undefined, ...(j.statusNote ? { statusNote: j.statusNote } : {}), ...(j.status === 'running' && j.mode !== 'systemd' ? { restartWarning: RESTART_WARNING } : {}) }));
  }

  /** Every kept job as the Tasks view reads it (lib/tasks-view): id, name, owner, status, start and end, and the hand-off it belongs to. No command or output. */
  tasksRows() {
    return [...this.jobs.values()].map(j => ({ id: j.id, name: j.name, owner: j.owner, status: j.status, startedAt: j.startedAt, endedAt: j.endedAt, handOff: j.handOff || null, exitCode: j.exitCode === undefined ? null : j.exitCode, note: j.note || j.statusNote || null, memoryKilled: j.memoryKilled === true }));
  }

  /** The Tasks view's progress line of a job: { line, mtimeMs } from the last non-empty line of out.log (6000 bytes read), or null.
   *  The caller checks access first (admins, or a viewer who may access the job's owner agent). */
  lastLine(id) {
    const j = this.jobs.get(String(id || ''));
    if (!j) return null;
    const file = path.join(this._jobDir(j.id), 'out.log');
    let st;
    try { st = fs.lstatSync(file); } catch { return null; }
    if (!st.isFile()) return null;
    const lines = tailFile(file, TAIL_LINES, TAIL_BYTES).split('\n').map(l => l.replace(/\r$/, '').trim()).filter(Boolean);
    const last = lines.length ? lines[lines.length - 1] : null;
    return last ? { line: last.length > 200 ? last.slice(0, 199).trimEnd() + '…' : last, mtimeMs: st.mtimeMs } : null;
  }

  /** Admin only (the route checks): keep this job running when all agents are stopped. -> { id, keep } */
  setKeep(id, keep) {
    const j = this.jobs.get(String(id || '').trim());
    if (!j) throw new Error(`no job with id "${id}"`);
    if (keep === true) j.keep = true; else delete j.keep;
    this._save();
    return { id: j.id, keep: j.keep === true };
  }

  /** How many job notices and reports wait to be delivered (Resume counts them for the pacer). */
  pendingCount() { return this.pending.length; }
  /** The pacer ids of the notices and reports that wait (Resume registers them by id). */
  pendingIds() { return this.pending.map(p => this._pacerId(p)); }
  _pacerId(p) { return `job:${p.jobId}:${p.kind === 'report' ? 'report' : 'result'}${p.idSuffix ? ':' + p.idSuffix : ''}`; }

  /** Running jobs marked keep, and jobs still cancelling: for the stop status. */
  haltView() {
    const pick = (j) => ({ id: j.id, name: j.name, owner: j.owner });
    const all = [...this.jobs.values()];
    return { kept: all.filter((j) => j.keep === true && j.status === 'running').map(pick), cancelling: all.filter((j) => j.status === 'cancelling').map(pick) };
  }

  cancel(id, requester) {
    const j = this.jobs.get(String(id || '').trim());
    if (!j || !this._visible(j, requester)) throw new Error(`no job with id "${id}"`);
    if (TERMINAL.has(j.status)) return this.status(j.id, requester);
    if (j.status === 'stopping') return this.status(j.id, requester);   // the memory stop is already under way: it stays a memory stop (memoryKilled, its note)
    j.status = 'cancelling';
    this._kill(j);
    this._save();
    return this.status(j.id, requester);
  }

  /** Kill switch: cancel every running job regardless of owner. Returns the ids asked to stop. */
  cancelAll({ exceptKeep = false } = {}) {
    const ids = [];
    for (const j of [...this.jobs.values()]) {
      if (j.status !== 'running') continue;
      if (exceptKeep && j.keep === true) continue;   // an admin marked it "keep running when all agents are stopped"
      try { this.cancel(j.id); ids.push(j.id); } catch (e) { this.log(`cancelAll: ${j.id}: ${e.message}`); }
    }
    return ids;
  }

  _kill(j) {
    const pid = this._pid(j);
    // Stopping the scope never blocks the hub: systemctl runs as a child process (killed after 10 s), at most one per job
    // at a time, while the signals below go out at once. A boxed job whose wrapper is up is stopped by its own term() only:
    // systemd would SIGKILL the scope (term() included) after its stop timeout, while term() may still need to keep trying.
    if (j.mode === 'systemd' && j.unit && !j._stopping && !(j.box && pid)) {
      j._stopping = true;
      try { execFile('systemctl', ['--user', 'stop', scopeUnit(j.unit)], { timeout: 10000, killSignal: 'SIGKILL', env: probeEnv() }, () => { delete j._stopping; }); }
      catch { delete j._stopping; }
    }
    // A boxed job's wrapper gets SIGTERM once per pid (repeated on every poll only until the pid appears): signalling it again
    // would hit its own cancel at work (term() and its docker exec into the box). A host job's group is signalled on every
    // poll, as before (a signal that lands while the job starts can be missed).
    if (pid && (!j.box || j._signaled !== pid)) { j._signaled = pid; try { process.kill(-pid, 'SIGTERM'); } catch {} try { process.kill(pid, 'SIGTERM'); } catch {} }
  }

  /** Drop terminal jobs older than `days` (registry + directories). */
  prune(days = 14) {
    const cutoff = this.now() - days * 86400000;
    let n = 0;
    for (const j of [...this.jobs.values()]) {
      if (!TERMINAL.has(j.status) || Date.parse(j.endedAt || j.startedAt) > cutoff) continue;
      if (this.pending.some(p => p.jobId === j.id)) continue;
      this.jobs.delete(j.id); n++;
      try { fs.rmSync(this._jobDir(j.id), { recursive: true, force: true }); } catch {}
    }
    if (n) this._save();
    return n;
  }
}

/** System-prompt text for every agent (SDK and gateway paths, consulted agents included). */
function policyText() {
  return `

## BACKGROUND WORK (MANDATORY)
Your shell dies with your turn. The hub starts a fresh process for each reply and kills it, with every child, when the reply ends. A command started with \`&\`, \`nohup\`, \`setsid\`, or the Bash tool's run_in_background flag is killed the moment you stop talking, and nobody is told. Never report such a run as "in progress".
For anything that must outlive this reply (a backtest, a long fetch, a build, a scan), use the \`run_job\` tool: the hub runs the command detached, keeps its log, and when it exits the hub wakes the notified agent in a new turn with the exit code and the output tail. So: start the job, end your reply with the job id and the sentence "I will report when it completes", and stop. Do not poll or sleep waiting for it. Check with \`job_status\`, stop with \`job_cancel\`, see yours with \`list_jobs\`. If another agent consulted you, the hub records it as the job's \`report_to\`: you are woken with the result, and when that reply ends the hub forwards it to that agent as your report. Commands that finish within about a minute still belong in Bash.`;
}

// report_to_owner: lib/sdk-chat says whether the turn that is calling run_job was typed by a person (agent -> { ok, personKey } | { ok: false, why })
let ownerReportHook = null;
function setOwnerReport(fn) { ownerReportHook = typeof fn === 'function' ? fn : null; }
// the project of new work (lib/projects lineage): lib/sdk-chat projectForWork, (agent, args, fallbackTitle) -> { project, summary }
let projectHook = null;
function setProjectFor(fn) { projectHook = typeof fn === 'function' ? fn : null; }

const { PROJECT_PARAMS } = require('./hand-off-tools');   // project, title, summary (optional)

const TOOL_SPECS = [
  {
    name: 'run_job',
    description: 'Run a shell command DETACHED from your turn. Use it for anything that must outlive this reply (backtests, long fetches, builds). The hub keeps the log and wakes the notified agent in a new turn when the command exits, with the exit code and output tail. Returns the job id at once; end your reply after starting it, do not wait or poll.',
    params: {
      name: { type: 'string', description: 'Short label, e.g. "audit-07 full run"' },
      command: { type: 'string', description: 'Bash command(s). Runs via bash in cwd; stdout+stderr go to the job log.' },
      cwd: { type: 'string', description: 'Working directory (default: your workspace)', optional: true },
      report_to: { type: 'string', description: 'Master agent that gets your reply as a report after you are woken with the result. Default: the agent that consulted you, if any.', optional: true },
      timeout_minutes: { type: 'number', description: 'Kill the job after this many minutes (default 360, max 1440)', optional: true },
      report_to_owner: { type: 'string', description: '"true" when the person you work for asked for this job and wants to hear when it is done: the notice turn then shows open in their chat and their phone gets a notice (when their notification settings allow). Works only in a turn they typed.', optional: true, gate: 'lead-follow-through' },
      ...PROJECT_PARAMS,
    },
    run: async (runner, agent, a, ctx) => {
      // report_to_owner: honoured only when the hub says this turn was typed by a person (ctx.ownerReport, from lib/sdk-chat)
      const asked = String(a.report_to_owner || '').trim().toLowerCase() === 'true';
      let owner = null;
      if (asked) { try { owner = typeof ctx.ownerReport === 'function' ? await ctx.ownerReport() : (ownerReportHook ? await ownerReportHook(agent) : null); } catch { owner = null; } }
      const honour = !!(owner && owner.ok === true);
      // the project it serves: lib/sdk-chat (ctx.project, else setProjectFor's hook) decides from the call's project, the turn's, or a new one for a person's turn
      let pj = null;
      try { pj = typeof ctx.project === 'function' ? ctx.project(a, a.name) : (projectHook ? projectHook(agent, a, a.name) : null); } catch { pj = null; }
      const out = await runner.run({ owner: agent, name: a.name, command: a.command, cwd: a.cwd, reportTo: a.report_to || ctx.consultedBy || null, timeoutMinutes: a.timeout_minutes, consultedBy: ctx.consultedBy || null, member: ctx.member === true, handOff: ctx.handOff || null, ...(honour ? { reportToOwner: true, ownerPersonKey: owner.personKey || null } : {}),
        ...(pj ? { project: pj.project || null, summary: pj.summary || null } : {}),
        ...(pj && pj.noProject === true ? { noProject: true } : {}) });
      return asked ? { ...out, ownerNotice: honour ? 'The notice turn will show open in their chat, and their phone gets a notice when their settings allow it.' : `${(owner && owner.why) || 'Not a turn the person typed'}, so no owner notice will be sent.` } : out;
    },
  },
  {
    name: 'job_status',
    description: 'Status, exit code and output tail of a job you started or that reports to you.',
    params: { id: { type: 'string', description: 'Job id' }, tail_lines: { type: 'number', description: 'Lines of output to include (default 20, max 400)', optional: true } },
    run: (runner, agent, a) => runner.status(a.id, agent, { tailLines: a.tail_lines === undefined ? 20 : a.tail_lines }),
  },
  {
    name: 'job_cancel',
    description: 'Stop a running job you started or that reports to you.',
    params: { id: { type: 'string', description: 'Job id' } },
    run: (runner, agent, a) => runner.cancel(a.id, agent),
  },
  {
    name: 'list_jobs',
    description: 'List your jobs (running and recent) with their status.',
    params: {},
    run: (runner, agent) => runner.list(agent),
  },
];

// A parameter with `gate` is advertised only while that behaviour change is on (the handler's refusal stays for safety).
function paramShown(p) { if (!p || !p.gate) return true; try { return require('./behaviour-changes').isOn(p.gate) === true; } catch { return false; } }
/** OpenAI-style JSON schema for the gateway tool loop. */
function jsonSchema(spec) {
  const properties = {}, required = [];
  for (const [k, v] of Object.entries(spec.params)) { if (!paramShown(v)) continue; properties[k] = { type: v.type, description: v.description }; if (!v.optional) required.push(k); }
  return { type: 'object', properties, required };
}
/** zod shape for the SDK MCP server. */
function zodShape(spec, z) {
  const shape = {};
  for (const [k, v] of Object.entries(spec.params)) { if (!paramShown(v)) continue; let t = v.type === 'number' ? z.number() : z.string(); t = t.describe(v.description); shape[k] = v.optional ? t.optional() : t; }
  return shape;
}
async function runTool(runner, spec, agent, args, ctx = {}) {
  try { return JSON.stringify(await spec.run(runner, agent, args || {}, ctx), null, 1); }
  catch (e) { return `[${spec.name} error] ${e.message}`; }
}

let _runner = null;
/** The runner if one has been created (never creates an unwired one). */
function peekJobRunner() { return _runner; }
function getJobRunner(opts) {
  if (!_runner) _runner = new JobRunner({ lockboxFor: (a) => require('./lockbox/wire').lockboxFor(a), ...opts });
  return _runner;
}

module.exports = { setOwnerReport, setProjectFor, cancelVerdict, JobRunner, getJobRunner, peekJobRunner, policyText, TOOL_SPECS, jsonSchema, zodShape, runTool, tailFile, detectSpawnMode, detectSpawnModeAsync, probeEnv, lingerState, lingerStateAsync, restartGate, RESTART_WARNING, MAX_RUNNING_PER_OWNER, DEFAULT_TIMEOUT_MIN, MAX_TIMEOUT_MIN, cancelledNote, DEFAULT_BOX_CANCEL_SECONDS };

module.exports.TERMINAL = TERMINAL;   // read by lib/disk-space defaultDeps
