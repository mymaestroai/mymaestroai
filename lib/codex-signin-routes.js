'use strict';
// The ChatGPT sign-in's three HTTP routes as a pure handler (server.js calls it; tests call it directly).
//   GET  /api/codex-signin         admin browser session -> { canSignIn: true, signedIn, attempt }; anyone else -> { canSignIn: false }
//   POST /api/codex-signin/start   admin browser session only -> { ok, reason?, attempt }
//   POST /api/codex-signin/cancel  admin browser session only, body { id } -> { ok, attempt }
// A missing or malformed id is a 400 with no effect, a stale one a 409. Nothing here logs a body, a link, a code or the client's output.
function atMachine(req) {
  try { return require('./welcome').isAtMachine(req) === true; } catch { return false; }
}
const MAX_BODY = 8 * 1024;
/** True only when the start request's body is JSON { useCode: true }. Anything else (no body, bad JSON, too long, a read error) is false. */
async function wantsCode(req, readBody) {
  try {
    const text = String(await readBody(req) || '');
    if (!text || Buffer.byteLength(text, 'utf8') > MAX_BODY) return false;
    const b = JSON.parse(text);
    return !!b && b.useCode === true;
  } catch { return false; }
}
const NOT_ADMIN = 'Sign in with an admin account in your browser to do this. On the computer that runs your Maestro you can also type `mymaestro connect chatgpt` in a terminal.';
const refreshed = new WeakMap();   // engine -> startedAt already announced
const SIGNED_IN_TTL_MS = 30 * 1000;
let signedInCache = null;   // { at, value }
function resetSignedInCache() { signedInCache = null; }

/**
 * handle({ method, pathname, req, isAdminSession, readBody, signIn, signedIn, onDone }) -> { status, body } or null when the route is not ours.
 *   signedIn() -> bool (optional; is ChatGPT already signed in), onDone() is called once per attempt that reached 'done'.
 */
async function handle({ method, pathname, req, isAdminSession, readBody, signIn, signedIn, onDone }) {
  const p = String(pathname || '');
  if (p !== '/api/codex-signin' && !/^\/api\/codex-signin\/(start|cancel)$/.test(p)) return null;
  const m = String(method || 'GET').toUpperCase();
  const post = p !== '/api/codex-signin';
  if (post !== (m === 'POST') || (!post && m !== 'GET')) return { status: 405, body: { ok: false, error: 'Not allowed.' } };
  const admin = !!isAdminSession(req);
  if (!admin) {
    if (post) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
    return { status: 200, body: { canSignIn: false } };
  }
  try {
    const eng = signIn();
    const view = () => {
      const a = eng.state();
      if (a && a.state === 'done' && typeof onDone === 'function' && refreshed.get(eng) !== a.startedAt) {
        refreshed.set(eng, a.startedAt);
        resetSignedInCache();
        try { onDone(); } catch { /* the hub's own view catches up at its next check */ }
      }
      return a && a.state === 'idle' ? null : a;
    };
    if (!post) {
      const attempt = view();
      // The page polls this every 1.5 s while an attempt runs: do not run the client's status check then; otherwise keep the answer 30 s.
      const running = !!attempt && ['starting', 'installing', 'link', 'checking'].includes(attempt.state);
      let isIn = false;
      if (!running && typeof signedIn === 'function') {
        const t = Date.now();
        if (signedInCache && t - signedInCache.at < SIGNED_IN_TTL_MS && t >= signedInCache.at) isIn = signedInCache.value;
        else {
          try { isIn = !!(await signedIn()); } catch { isIn = false; }
          signedInCache = { at: t, value: isIn };
        }
      }
      return { status: 200, body: { canSignIn: true, signedIn: isIn, attempt } };
    }
    if (p.endsWith('/start')) {
      // At the machine itself the sign-in finishes by itself in a window on the same screen. Decided from the connection and
      // its headers only, never from the request body.
      // The body can only choose the safer path: { useCode: true } forces 'remote' (the device code), never the other way round.
      // A restart for an update about to happen: no sign-in starts now.
      try { const restarting = require('./restart').restartGate.refusal(); if (restarting) return { status: 503, body: restarting }; } catch { /* no gate */ }
      const mode = atMachine(req) && !(await wantsCode(req, readBody)) ? 'local' : 'remote';
      // The body read can take a while: the admin session and the gate are looked at again right before the start.
      if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
      try { const restarting = require('./restart').restartGate.refusal(); if (restarting) return { status: 503, body: restarting }; } catch { /* no gate */ }
      const r = eng.start({ mode });
      return { status: 200, body: { ...r, attempt: view() } };
    }
    let text;
    try { text = String(await readBody(req) || ''); } catch { return { status: 413, body: { ok: false, reason: 'format' } }; }
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY) return { status: 413, body: { ok: false, reason: 'format' } };
    let b;
    try { b = JSON.parse(text); } catch { b = null; }
    if (!b || typeof b.id !== 'string' || !b.id) return { status: 400, body: { ok: false, reason: 'format' } };
    if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };   // the session may have ended while the body was read
    const result = eng.cancel(b.id);
    if (result.reason === 'stale') return { status: 409, body: { ok: false, reason: 'stale' } };
    return { status: 200, body: { ...result, attempt: view() } };
  } catch {
    return { status: 500, body: { ok: false, reason: 'error', error: 'The sign-in could not answer.' } };
  }
}

module.exports = { wantsCode, handle, resetSignedInCache, MAX_BODY, NOT_ADMIN };
