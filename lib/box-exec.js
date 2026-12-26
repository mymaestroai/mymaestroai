'use strict';
// One command in a container through `docker exec`, ended for real when it runs out of time, prints too much or is stopped.
// Ending the local docker client leaves the command running in the box, and the client then exits cleanly (no error, code 0),
// so the command leads its own process group in there and is killed by that group. Used by lib/sandbox.js and lib/net/link-box.js.

const crypto = require('crypto');

const TIMEOUT_GRACE_MS = 8000;   // how long the local docker client outlives the command's own time limit (backstop)
const KILL_DONE = 'hub-kill-done';

/** The two files of one command in the box: its pid (the group leader's) and the marker that keeps a late one from starting. */
function execFiles() {
  const id = crypto.randomBytes(6).toString('hex');
  return { pidFile: `/tmp/.hub-exec-${id}.pid`, cancelFile: `/tmp/.hub-exec-${id}.cancel` };
}

/**
 * wrapScript(files, body, before) -> the script for `setsid -w bash -c <script> ...`: records its pid, runs body, passes its exit
 * code on. A kill that comes before the pid was written leaves the cancel marker: looked for right after writing the pid.
 * setsid -w: when the exec'd process already leads a group, setsid forks; -w makes it wait and pass the exit code on.
 * A pid that could not be written (the box's /tmp is full) does not keep the command from running, or nobody could free the space.
 */
const wrapScript = ({ pidFile, cancelFile }, body, before = '') =>
  `${before}echo $$ > ${pidFile}; if [ -e ${cancelFile} ]; then rm -f ${pidFile} ${cancelFile}; exit 130; fi; ${body}; rc=$?; rm -f ${pidFile} ${cancelFile}; exit $rc`;

/**
 * killScript(files) -> run with bash (dash's kill does not take "--" before a negative group id; a real Docker run showed it).
 * First the cancel marker, then up to 2 s for a wrapper that has not written its pid yet, then TERM, 2 s, KILL to that group only.
 * It prints hub-kill-done only when it had a usable pid: 0 and 1 are never a command's group, and read fails without the
 * closing newline, so a pid that was only partly written is never used. The marker stays when there was no pid.
 */
const killScript = ({ pidFile, cancelFile }) =>
  `ok=; touch ${cancelFile}; i=0; while [ ! -s ${pidFile} ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; p=; { read -r p < ${pidFile} || p=; } 2>/dev/null; case "$p" in ''|*[!0-9]*|0|1) ;; *) kill -TERM -- -$p 2>/dev/null; sleep 2; kill -KILL -- -$p 2>/dev/null; rm -f ${cancelFile}; ok=1 ;; esac; rm -f ${pidFile}; [ -z "$ok" ] || echo ${KILL_DONE}`;

/**
 * fromExecFile(err, stdout, stderr) -> { stdout, stderr, code, error, overflow }: what execFile's callback says about a docker client.
 * error is a message only when there is no exit code (docker missing, ended by a signal); execFile's own "Command failed: docker
 * exec ..." line is never passed on. overflow: the output went over maxBuffer (execFile ended the client, not the command).
 */
function fromExecFile(err, stdout, stderr) {
  const out = { stdout: String(stdout || ''), stderr: String(stderr || ''), code: 0, error: '', overflow: false };
  if (!err) return out;
  if (typeof err.code === 'number') return { ...out, code: err.code };
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { ...out, code: null, overflow: true };
  const msg = String(err.message || '');
  return { ...out, code: null, error: /^Command failed/.test(msg) ? `docker ended without an exit code${err.signal ? ` (${err.signal})` : ''}` : (msg || 'docker failed') };
}

// setsid's own last line about the child that was killed is not the command's output
const withoutSetsidLine = (s) => String(s || '').replace(/(^|\n)setsid: child \d+ did not exit normally[^\n]*\n?$/, '$1');

/**
 * runBoxed({ start, kill, timeoutMs, graceMs, signal }) -> { stdout, stderr, code, error } | { ..., timedOut: true, killed }
 *   | { ..., overflow: true, killed } | { ..., aborted: true }
 *   start(clientTimeoutMs)  runs the command's docker client; resolves the fromExecFile shape, never rejects
 *   kill()                  runs killScript in the box; resolves its stdout (a rejection or a throw = not confirmed)
 * killed is true only when the box confirmed it (a docker client that is cut off also ends without an error).
 * After the time limit it waits for the output so far and for the kill, at most graceMs + 2 s. Stop (signal) answers at once.
 */
async function runBoxed({ start, kill, timeoutMs, graceMs = TIMEOUT_GRACE_MS, signal = null }) {
  let killing = null, timer = null, graceTimer = null, onAbort = null, settled = null;
  const killInBox = () => {
    if (!killing) killing = (async () => String(await kill() || '').includes(KILL_DONE))().catch(() => false);
    return killing;
  };
  const stopped = { stdout: '', stderr: '', code: null, aborted: true };
  if (signal && signal.aborted) return stopped;
  const aborting = new Promise((resolve) => {
    if (!signal) return;
    onAbort = () => { killInBox(); resolve('aborted'); };   // not awaited: Stop does not wait for the two-second grace
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const timesUp = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
    const done = start(timeoutMs + graceMs).then((x) => { settled = x; clearTimeout(timer); return x; });
    const first = await Promise.race([done, aborting, timesUp]);
    if (first === 'aborted') return stopped;
    const timedOut = first === 'timeout';
    if (!timedOut && !first.overflow) {
      if (first.code !== 0 && signal && signal.aborted) return { stdout: first.stdout, stderr: first.stderr, code: null, aborted: true };
      return { stdout: first.stdout, stderr: first.stderr, code: first.code, error: first.error || '' };
    }
    // The command still runs in the box: end it there, and wait for its last output.
    let killed = false;
    const killDone = killInBox().then((ok) => { killed = ok; });
    const capped = new Promise((resolve) => { graceTimer = setTimeout(() => resolve('capped'), graceMs + 2000); });
    if (await Promise.race([Promise.all([done, killDone]), aborting, capped]) === 'aborted') return stopped;
    const o = settled || {};
    return { stdout: String(o.stdout || ''), stderr: withoutSetsidLine(o.stderr), code: null, ...(timedOut ? { timedOut: true } : { overflow: true }), killed };
  } finally {
    clearTimeout(timer); clearTimeout(graceTimer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** The line an agent reads after the output so far, or ''. what: { timeoutMs, limit: '1 MB' }. */
function endedNote(r, { timeoutMs, limit }) {
  if (!r || !(r.timedOut || r.overflow)) return '';
  const why = r.timedOut ? `timed out after ${timeoutMs} ms` : `stopped: more than ${limit} of output`;
  const end = r.killed ? 'the command and its children were killed' : 'the box did not confirm that the command was stopped, so it may still be running';
  return `[${why}; ${end}${r.overflow ? '. Send long output to a file and read the part you need' : ''}]`;
}

module.exports = { TIMEOUT_GRACE_MS, KILL_DONE, execFiles, wrapScript, killScript, fromExecFile, runBoxed, endedNote };
