'use strict';
// The ChatGPT sign-in engine: signs the Codex client in on the computer that runs the hub, with the client's own
// `login --device-auth`. The person opens a link on any device and types a one-time code there; the client finishes by itself
// when they approve, so nothing is pasted back. One attempt at a time. The client's output is kept in memory only (capped) and
// the link and the code are never logged. Every real program goes through lib/codex-signin-guard.
const crypto = require('node:crypto');
const { spawn: realSpawn } = require('node:child_process');
const guard = require('./codex-signin-guard');

const WORDS = {
  starting: 'Getting ChatGPT ready…',
  installing: 'Getting ChatGPT ready…',
  checking: 'Checking that ChatGPT is signed in…',
  done: 'Signed in with ChatGPT.',
  failed: {
    'code-disabled': 'Turn on device code sign-in in your ChatGPT settings under Security, then press Sign in with ChatGPT again.',
    network: "This computer couldn't reach ChatGPT. Check its internet connection, then try again.",
    timeout: 'The sign-in took too long and was stopped. Start again.',
    missing: "ChatGPT isn't on this computer yet and couldn't be installed. Check that this computer is connected to the internet, then start the sign-in again.",
    broken: "ChatGPT isn't working on this computer yet. Start the sign-in again to fix it.",   // a client was found but could not start (a new press installs it again)
    busy: 'A sign-in is already in progress.',
    error: "The sign-in didn't finish. Start the sign-in again.",
  },
};
const OUTPUT_CAP = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const KILL_GRACE_MS = 3000;
const CODE_RE = /\b[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+\b/;
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** True only for OpenAI's own sign-in pages: https://auth.openai.com with path exactly /codex/device (the device code) or starting
 *  with /oauth/authorize (the same-computer browser sign-in); no user info, no other port. */
function isCodexSignInLink(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' && u.hostname === 'auth.openai.com' && !u.username && !u.password && !u.port &&
      (u.pathname === '/codex/device' || u.pathname.startsWith('/oauth/authorize'));
  } catch { return false; }
}
/** The first OpenAI sign-in link (see isCodexSignInLink) that is followed by whitespace (a half-arrived URL is not a link yet), or null.
 *  Other addresses in the output (a help page, ...) are skipped. Trailing punctuation is trimmed. */
function extractLink(text) {
  const re = /https:\/\/\S+(?=\s)/g;
  const s = String(text || '');
  let m;
  while ((m = re.exec(s))) {
    const url = m[0].replace(/[.,;:!?)\]}'">]+$/, '');
    if (isCodexSignInLink(url)) return url;
  }
  return null;
}
/** The one-time code: the first token of the CODE_RE shape on a complete line that mentions "code" (fallback: any line). */
function extractCode(text) {
  const lines = String(text || '').split('\n').slice(0, -1);   // only complete lines
  for (const l of lines) { if (/code/i.test(l)) { const m = CODE_RE.exec(l); if (m) return m[0]; } }
  for (const l of lines) { const m = CODE_RE.exec(l); if (m) return m[0]; }
  return null;
}
function isCodeDisabled(text) {
  const t = String(text || '');
  return /not (enabled|allowed)|device code/i.test(t) && /enable|security/i.test(t);
}
function reasonFromOutput(text) {
  if (isCodeDisabled(text)) return 'code-disabled';
  return /network|connect|resolve|timed out/i.test(String(text || '')) ? 'network' : 'error';
}

function createSignIn(deps = {}) {
  const spawn = deps.spawn || realSpawn;
  const cli = () => require('./codex-cli');
  const getEnv = deps.env || (() => cli().withNode(process.env));
  const findCodex = deps.findCodex || ((env) => cli().resolveBinary(env));
  const loginStatus = deps.loginStatus || ((o) => { guard.guardProgram(o.bin, deps.spawn); return cli().loginStatus(o); });
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const timeoutMs = deps.timeoutMs || DEFAULT_TIMEOUT_MS;
  const killProc = deps.kill || ((pid, sig) => process.kill(pid, sig));
  const graceMs = deps.killGraceMs ?? KILL_GRACE_MS;
  const ACTIVE = ['starting', 'installing', 'link', 'checking'];

  let st = { state: 'idle', id: null, link: null, userCode: null, reason: null, message: null, startedAt: null };
  let run = null;
  const current = (r) => r === run;

  /** Start a program in its own process group (detached; stdin ignored). Returns { child, stop }. */
  function launch(bin, args, env) {
    guard.guardProgram(bin, deps.spawn);
    const child = spawn(bin, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stopped = false, timer = null;
    const signalGroup = (sig) => {
      try { if (child.pid) killProc(-child.pid, sig); } catch { /* already gone */ }
    };
    const job = {
      child,
      stop() {
        if (stopped) return;
        stopped = true;
        signalGroup('SIGTERM');
        timer = setTimer(() => signalGroup('SIGKILL'), graceMs);
        if (timer && timer.unref) timer.unref();
        child.once && child.once('exit', () => { if (timer) clearTimer(timer); });
      },
      killNow() { signalGroup('SIGKILL'); },
    };
    return job;
  }

  function endKids(r) { for (const j of r.jobs) j.stop(); }
  function cleanup(r) {
    if (!r) return;
    if (r.timer) { clearTimer(r.timer); r.timer = null; }
    if (r.capture) { r.capture.stop(); r.capture = null; }
    r.ended = true;
    endKids(r);
    if (r.exitHook) { process.removeListener('exit', r.exitHook); r.exitHook = null; }
    if (run === r) run = null;
  }
  function fail(r, reason) {
    if (!current(r)) return;
    cleanup(r);
    st = { state: 'failed', id: r.id, link: null, userCode: null, reason, message: WORDS.failed[reason] || WORDS.failed.error, startedAt: st.startedAt };
  }

  async function checking(r) {
    if (!current(r)) return;
    st = { ...st, state: 'checking', link: null, userCode: null };
    try {
      const s = await loginStatus({ bin: r.bin, env: r.env });
      if (!current(r)) return;
      if (!s || s.loggedIn !== true || s.mode !== 'chatgpt') { fail(r, 'error'); return; }
      cleanup(r);
      st = { state: 'done', id: r.id, link: null, userCode: null, reason: null, message: WORDS.done, startedAt: st.startedAt };
    } catch {
      if (current(r)) fail(r, 'error');
    }
  }

  function onData(r, d) {
    if (!current(r)) return;
    if (r.buf.length < OUTPUT_CAP) r.buf += String(d).replace(ANSI_RE, '').replace(/\r/g, '').slice(0, OUTPUT_CAP - r.buf.length);
    if (st.state !== 'starting') return;
    if (r.local) {
      // At the machine: the client listens on localhost and finishes by itself; the address it prints is the sign-in address.
      const printed = extractLink(r.buf);
      if (printed) useLocal(r, printed);
      return;
    }
    if (isCodeDisabled(r.buf)) { fail(r, 'code-disabled'); return; }
    const link = extractLink(r.buf), userCode = extractCode(r.buf);
    if (link && userCode) st = { ...st, state: 'link', link, userCode, mode: 'remote', finishesByItself: false };
  }
  /** Local mode: the first sign-in address (captured from the browser opener, or printed) is the link; nothing is typed back. */
  function useLocal(r, url) {
    if (!current(r) || st.state !== 'starting' || !isCodexSignInLink(url)) return;
    st = { ...st, state: 'link', link: url, userCode: null, mode: 'local', finishesByItself: true };
  }

  async function proceed(r) {
    let env;
    try { env = getEnv(); } catch { return fail(r, 'error'); }
    let bin = null;   // (env gets the capture's PATH and BROWSER below, in local mode)
    try {
      bin = await findCodex(env);
      if (!current(r)) return;
      if (!bin) {
        st = { ...st, state: 'installing' };
        const res = await install(r, env);
        if (!current(r)) return;
        bin = res && res.ok ? res.bin : null;
      }
    } catch { bin = null; }
    if (!current(r)) return;
    if (!bin) return fail(r, 'missing');
    if (st.state === 'installing') st = { ...st, state: 'starting' };
    if (r.mode === 'local') {
      // `codex login` listens on localhost and opens a browser: ours only writes the address down (lib/browser-capture).
      const cap = (deps.browserCapture || require('./browser-capture')).start({ platform: deps.platform || process.platform });
      if (cap) {
        r.capture = cap; r.local = true;
        env = cap.env(env);
        cap.poll((url) => useLocal(r, url));
      } else r.mode = 'remote';
    }
    r.bin = bin; r.env = env;
    startLogin(r, bin, env);
  }

  /** Start the client's sign-in. A client that was found but cannot start (the child's 'error') is 'broken', not 'missing': it IS on this computer. */
  function startLogin(r, bin, env) {
    let job;
    try { job = launch(bin, r.local ? ['login'] : ['login', '--device-auth'], env); }
    catch { return fail(r, 'error'); }
    r.jobs.push(job);
    const child = job.child;
    child.stdout && child.stdout.on('data', (d) => onData(r, d));
    child.stderr && child.stderr.on('data', (d) => onData(r, d));
    child.on('error', () => { if (current(r) && !job.dead) clientBroken(r, job, env); });
    child.once('close', (code) => {
      if (!current(r) || job.dead) return;
      if (code === 0) { checking(r); return; }
      fail(r, reasonFromOutput(r.buf));
    });
    if (r.ended) job.stop();
  }
  /** A client that was found could not start. The repair happens in the same press: the installer runs again (once per attempt),
   *  the client is found again, and the sign-in starts from the fresh copy. Still not starting: failed 'broken'
   *  (a new press repairs again; nothing is remembered between attempts). */
  async function clientBroken(r, job, env) {
    job.dead = true;   // what the dead one says from now on is ignored
    if (r.repaired) return fail(r, 'broken');
    r.repaired = true;
    try { job.stop(); } catch { /* already gone */ }
    r.jobs = r.jobs.filter((j) => j !== job);
    st = { ...st, state: 'installing', link: null, userCode: null };
    let bin = null;
    try {
      const res = await install(r, env);
      if (!current(r)) return;
      bin = res && res.ok ? res.bin : null;
    } catch { bin = null; }
    if (!current(r)) return;
    if (!bin) return fail(r, 'broken');
    st = { ...st, state: 'starting' };
    r.bin = bin;
    startLogin(r, bin, env);
  }

  /** Install Codex (a real effect: guarded). An injected installCodex replaces it in tests. */
  async function install(r, env) {
    if (deps.installCodex) return deps.installCodex({ env });
    guard.guardInstaller(deps.spawn);
    const setup = require('./codex-cli/setup');
    const job = launch(setup.npmFor(), setup.codexInstallArgs(env), env);
    r.jobs.push(job);
    const code = await new Promise((resolve) => {
      job.child.on('error', () => resolve(1));
      job.child.once('close', resolve);
    });
    r.jobs = r.jobs.filter((j) => j !== job);
    const bin = code === 0 ? findCodex(env) : null;
    return { ok: !!bin, bin };
  }

  function start({ mode } = {}) {
    if (ACTIVE.includes(st.state)) return { ok: false, reason: 'busy' };
    const id = crypto.randomBytes(12).toString('hex');
    const r = { id, jobs: [], buf: '', timer: null, ended: false, exitHook: null, bin: null, env: null,
      mode: mode === 'local' ? 'local' : 'remote', local: false, capture: null };
    st = { state: 'starting', id, link: null, userCode: null, reason: null, message: null, startedAt: Date.now() };
    run = r;
    r.timer = setTimer(() => { if (current(r)) fail(r, 'timeout'); }, timeoutMs);
    if (r.timer && r.timer.unref) r.timer.unref();
    // When the hub itself exits, no client is left behind (a process-group kill is synchronous).
    r.exitHook = () => { for (const j of r.jobs) j.killNow(); if (r.capture) r.capture.stop(); };
    process.once('exit', r.exitHook);
    proceed(r).catch(() => { if (current(r)) fail(r, 'error'); });
    return { ok: true, id };
  }

  function cancel(id) {
    if (id != null && id !== st.id) return { ok: false, reason: 'stale' };
    if (!ACTIVE.includes(st.state)) return { ok: true };
    cleanup(run);
    st = { state: 'cancelled', id: st.id, link: null, userCode: null, reason: null, message: null, startedAt: st.startedAt };
    return { ok: true };
  }

  function state() {
    const o = { state: st.state, id: st.id, reason: st.reason, message: st.message, startedAt: st.startedAt };
    if (st.state === 'link') {
      o.link = st.link; o.mode = st.mode || 'remote'; o.finishesByItself = st.finishesByItself === true;
      if (st.userCode) o.userCode = st.userCode;
    }
    return o;
  }

  return { start, cancel, state };
}

let _instance = null;
function getSignIn() { if (!_instance) _instance = createSignIn(); return _instance; }

module.exports = { WORDS, createSignIn, getSignIn, extractLink, isCodexSignInLink, extractCode, isCodeDisabled, reasonFromOutput };
