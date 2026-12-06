'use strict';
// The Claude sign-in's four HTTP routes as a pure handler (server.js calls it; tests call it directly).
//   GET  /api/claude-signin         any signed-in person: { canSignIn, signedIn, adminName?, words, attempt? }
//   POST /api/claude-signin/start   admin browser session only -> { ok, reason?, attempt }
//   POST /api/claude-signin/code    admin browser session only, body { code, id } -> { ok, reason?, attempt } (never echoes the code)
//   POST /api/claude-signin/cancel  admin browser session only, body { id } -> { ok, attempt }
//   POST /api/claude-signin/signout admin browser session only -> { ok, copied, tokenSetAside, error? } (lib/claude-signout)
//   POST /api/claude-signin/use-token admin browser session only -> { ok } (gives the settings-file sign-in back)
//   /code and /cancel need the id of the attempt the panel opened: a missing or malformed one is a 400 with no effect, a stale one a 409.
// Nothing here logs a body, a code, a link or the client's output.
function atMachine(req) {
  try { return require('./welcome').isAtMachine(req) === true; } catch { return false; }
}
const MAX_CODE_BODY = 8 * 1024;
/** True only when the start request's body is JSON { useCode: true }. Anything else (no body, bad JSON, too long, a read error) is false. */
async function wantsCode(req, readBody) {
  try {
    const text = String(await readBody(req) || '');
    if (!text || Buffer.byteLength(text, 'utf8') > MAX_CODE_BODY) return false;
    const b = JSON.parse(text);
    return !!b && b.useCode === true;
  } catch { return false; }
}
const NOT_ADMIN = 'Sign in with an admin account in your browser to do this.';
const SIGNED_IN_TTL_MS = 60 * 1000;
let signedInCache = null;   // { at, value }

/** hasSignIn()'s answer (true or null, never false), kept for 60 s, a negative answer too. */
function cachedSignedIn(hasSignIn, now = Date.now()) {
  if (signedInCache && now - signedInCache.at < SIGNED_IN_TTL_MS && now >= signedInCache.at) return signedInCache.value;
  let value = null;
  try { value = hasSignIn() ? true : null; } catch { value = null; }
  signedInCache = { at: now, value };
  return value;
}
function resetSignedInCache() { signedInCache = null; accountCache = null; }

// The account line's facts ({ email, plan, org } or null), kept with the signed-in answer for the same 60 s and cleared with it.
let accountCache = null;   // { at, value }
function cachedAccount(now = Date.now()) {
  if (accountCache && now - accountCache.at < SIGNED_IN_TTL_MS && now >= accountCache.at) return accountCache.value;
  let value = null;
  try { value = require('./claude-account-info').readClaudeAccount() || null; } catch { value = null; }
  accountCache = { at: now, value };
  return value;
}

/** The display name of the earliest active admin (never a login or an email), or null. */
function adminDisplayName(auth) {
  try {
    const list = (auth && typeof auth.admins === 'function' ? auth.admins() : []).slice()
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const a = list[0];
    return (a && typeof a.name === 'string' && a.name.trim()) ? a.name.trim() : null;
  } catch { return null; }
}

/**
 * handle({ method, pathname, req, isAdminSession, readBody, auth, signIn, words, hasSignIn, onDone })
 * -> { status, body } or null when the route is not ours.
 *   readBody(req) -> Promise<string> (only called after the admin check); signIn() -> the engine; onDone() is called once per
 *   attempt that reached 'done' (the caller refreshes the hub's own view).
 */
let accountBusy = false;   // a start, sign-out or use-token is running (see handle)
const refreshed = new WeakMap();   // engine -> startedAt already announced
/** A sign-in just worked: tell the health check so a stored "signed out" result from before it stops counting. Never throws. */
function noteSignedIn(fn, atMs) {
  try { (typeof fn === 'function' ? fn : (t) => require('./system-health').noteClaudeSignedIn(t))(atMs); } catch { /* the answer does not change */ }
}
async function handle({ method, pathname, req, res, isAdminSession, readBody, auth, signIn, words, hasSignIn, onDone, now, signOut, tokenInfo, noteSignedIn: noteSignedInFn }) {
  const p = String(pathname || '');
  if (p !== '/api/claude-signin' && !/^\/api\/claude-signin\/(start|code|cancel|signout|use-token)$/.test(p)) return null;
  const m = String(method || 'GET').toUpperCase();
  const post = p !== '/api/claude-signin';
  if (post !== (m === 'POST') || (!post && m !== 'GET')) return { status: 405, body: { ok: false, error: 'Not allowed.' } };
  const admin = !!isAdminSession(req);
  if (post && !admin) return { status: 403, body: { ok: false, error: NOT_ADMIN } };
  try {
    const eng = signIn();
    const view = () => {
      const a = eng.state();
      if (a && a.state === 'done' && typeof onDone === 'function' && refreshed.get(eng) !== a.startedAt) {
        refreshed.set(eng, a.startedAt);
        resetSignedInCache();   // a new sign-in just happened: the next read looks again
        noteSignedIn(noteSignedInFn, Number.isFinite(a.finishedAt) ? a.finishedAt : undefined);   // the engine's finish time; before onDone, whose health run then sees it
        try { onDone(); } catch { /* the hub's own view catches up at its next check */ }
      }
      return a;
    };
    if (!post) {
      // Only admins are told (a member's answer has signedIn null); and the answer, a negative one too, is kept for 60 s:
      // on a Mac a missing token makes hasSignIn read the Keychain with a blocking call.
      // view() first: a sign-in that just finished resets the caches before they are read.
      const attempt = admin ? view() : null;
      // whether the install's settings file holds a sign-in token, and whether a sign-out set it aside (never the token)
      let ti = null;
      if (admin) { try { ti = typeof tokenInfo === 'function' ? tokenInfo() : null; } catch { ti = null; } }
      // A held sign-in token that is not set aside is what the client signs in with: its identity is unknown, so no account is named.
      const tokenInUse = !!ti && !!ti.held && !ti.aside;
      const signedIn = admin ? (tokenInUse || cachedSignedIn(hasSignIn, typeof now === 'function' ? now() : Date.now())) : null;
      const body = { canSignIn: admin, signedIn, adminName: admin ? null : adminDisplayName(auth), words };
      if (admin) {
        body.account = signedIn === true && !tokenInUse ? cachedAccount(typeof now === 'function' ? now() : Date.now()) : null;
        body.attempt = attempt;
        if (ti) { body.settingsToken = !!ti.held; body.tokenAside = !!ti.aside; }
      }
      return { status: 200, body };
    }
    // start, sign-out and use-token change who is signed in: one at a time, each held until it has finished (the logout's
    // wait included); a second one meanwhile, from another tab say, gets 409 and changes nothing.
    const accountOp = p.endsWith('/signout') || p.endsWith('/use-token') || p.endsWith('/start');
    if (accountOp && accountBusy) return { status: 409, body: { ok: false, error: 'Another sign-in change is under way. Try again in a moment.' } };
    if (accountOp) accountBusy = true;
    try {
    if (p.endsWith('/signout') || p.endsWith('/use-token')) {
      const a = eng.state();
      if (a && ['starting', 'installing', 'link', 'checking'].includes(a.state)) return { status: 409, body: { ok: false, error: 'A sign-in is under way. Finish or cancel it first.' } };
      if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };   // looked at again right before the change
      if (p.endsWith('/use-token')) {
        let ok = false;
        try { ok = require('./claude-signout').useTokenAgain(); } catch { ok = false; }
        // no note here: giving the stored token back is not a verified sign-in
        resetSignedInCache();
        return { status: 200, body: { ok } };
      }
      if (typeof signOut !== 'function') return { status: 503, body: { ok: false, error: 'Signing out is not available here.' } };
      const r = await signOut();
      resetSignedInCache();
      return { status: r && r.ok ? 200 : 500, body: r || { ok: false } };
    }
    if (p.endsWith('/start')) {
      // A restart for an update is about to happen: no sign-in starts now.
      try { const restarting = require('./restart').restartGate.refusal(); if (restarting) return { status: 503, body: restarting }; } catch { /* no gate */ }
      const controller = new AbortController();
      const disconnected = () => controller.abort();
      // The request body can finish normally while the response is still waiting.
      res?.once('close', disconnected);
      try {
        if (res?.destroyed || req?.socket?.destroyed) disconnected();
        // At the machine itself the sign-in finishes by itself in a window on the same screen; elsewhere it is a pasted code.
        // Decided here, from the connection and its headers only. The body can only choose the safer path: { useCode: true }
        // forces 'remote' (a pasted code), never the other way round.
        const mode = atMachine(req) && !(await wantsCode(req, readBody)) ? 'local' : 'remote';
        if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };   // the session may have ended while the body was read
        // The body read can take a while: the gate is looked at again right before the start.
        try { const restarting = require('./restart').restartGate.refusal(); if (restarting) return { status: 503, body: restarting }; } catch { /* no gate */ }
        const r = await eng.start({ signal: controller.signal, mode, allowed: () => !!isAdminSession(req) });
        if (r && r.reason === 'not_admin') return { status: 403, body: { ok: false, error: NOT_ADMIN } };
        if (r && r.reason === 'restarting') {   // the engine waited for an earlier attempt and the update restart was decided meanwhile
          let body = { ok: false, restarting: true, error: 'Your Maestro is restarting for an update. Send again in a few seconds.' };
          try { body = require('./restart').restartGate.refusal() || body; } catch { /* the plain words above */ }
          return { status: 503, body };
        }
        return { status: 200, body: { ...r, attempt: view() } };
      } finally {
        res?.removeListener('close', disconnected);
      }
    }
    } finally { if (accountOp) accountBusy = false; }
    // /code and /cancel both carry the id of the attempt the panel opened; a malformed request has no side effect.
    let text;
    try {
      text = String(await readBody(req) || '');
    } catch {
      return { status: 413, body: { ok: false, reason: 'format' } };
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_CODE_BODY) {
      return { status: 413, body: { ok: false, reason: 'format' } };
    }

    let b;
    try { b = JSON.parse(text); } catch { b = null; }
    const cancel = p.endsWith('/cancel');
    if (!b || typeof b.id !== 'string' || !b.id ||
        (!cancel && typeof b.code !== 'string')) {
      return { status: 400, body: { ok: false, reason: 'format' } };
    }
    if (!isAdminSession(req)) return { status: 403, body: { ok: false, error: NOT_ADMIN } };   // the session may have ended while the body was read
    const result = cancel ? eng.cancel(b.id) : eng.submitCode(b.code, b.id);
    if (result.reason === 'stale') {
      return { status: 409, body: { ok: false, reason: 'stale' } };
    }
    return { status: 200, body: { ...result, attempt: view() } };
  } catch {
    return { status: 500, body: { ok: false, reason: 'error', error: 'The sign-in could not answer.' } };
  }
}

module.exports = { wantsCode, handle, adminDisplayName, resetSignedInCache, MAX_CODE_BODY, NOT_ADMIN };
