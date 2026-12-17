'use strict';
// The Google sign-in of an agent's mailbox (built from lib/skills/gmail-oauth.js, which stays as it is): PKCE S256, offline access,
// the one scope gmail.modify, the Desktop-app redirect http://localhost:19877/callback.
// Two ways to finish: a loopback listener on 127.0.0.1 only (started only while a sign-in is pending, only for a request made at
// this computer, closed when the sign-in finishes, expires or is replaced) or the pasted address of the page the browser ended on.
// A sign-in lives 10 minutes and is single use (marked used, on disk, before the code is exchanged). Nothing here logs a code,
// a token, a verifier, a secret or a pasted address.
const http = require('http');
const crypto = require('crypto');
const permission = require('./permission');

const CALLBACK_PORT = 19877;
const CALLBACK_PATH = '/callback';
const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const LIFETIME_MS = 10 * 60 * 1000;
const DEFAULT_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN = 'https://oauth2.googleapis.com/token';
const DEFAULT_GMAIL = 'https://gmail.googleapis.com/gmail/v1';

const WORDS = {
  noClient: 'Connect Google first (the client details are missing).',
  empty: 'Paste the address first.',
  format: "That doesn't look like an address. Copy the whole address from the address bar of your browser, starting with http://",
  wrongPage: 'That is not the address your Maestro is waiting for. Copy the address of the page that failed to load after you approved.',
  noCode: 'That address has no sign-in code in it. Copy the whole address, all the way to the end.',
  otherSignIn: 'That address does not belong to this sign-in. Start the sign-in again and use only the newest link.',
  refused: 'The sign-in was refused, so nothing was connected. Start the sign-in again to try again.',
  used: 'That sign-in was already used. Start the sign-in again to get a new link.',
  expired: 'That sign-in ran out of time (it lasts 10 minutes). Start the sign-in again to get a new link.',
  exchange: 'Google would not accept that sign-in. Start the sign-in again to get a new link.',
  noRefresh: 'Google did not give lasting access. Start the sign-in again and approve every box.',
  scope: permission.missingScopeText('none'),   // the sentence for a granted scope list without gmail.modify (finish gives it)
  profile: 'Google accepted the sign-in but would not say which mailbox it is. Start the sign-in again.',
  unknown: 'That sign-in is not known here. Start the sign-in again.',
  replaced: 'That sign-in was replaced by a newer one.',
  stale: 'This mailbox was changed (disconnected, replaced or its agent removed) while that sign-in was open, so nothing was connected. Start the sign-in again.',
  unavailable: 'This agent could not be looked up just now, so nothing was connected. Wait a moment and start the sign-in again.',
  cancelled: 'That sign-in was cancelled because the mailbox was disconnected or its agent was removed.',
  clientChanged: "That sign-in was cancelled because this mailbox's Google client was changed. Start the sign-in again.",
};

function sameText(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const fail = (reason, message) => ({ ok: false, reason, message });

/**
 * createOAuth({ store, authUrl, tokenUrl, gmailBase, callbackPort, lifetimeMs, atMachine, fetchImpl, now })
 *   atMachine(req) -> bool: is this request made at the computer that runs the hub (lib/welcome isAtMachine).
 *   authUrl / tokenUrl / gmailBase may be functions (read at each use, so a setting can change them) or strings.
 */
function createOAuth({
  store,
  authUrl = () => process.env.AGENT_MAIL_GOOGLE_AUTH || DEFAULT_AUTH,
  tokenUrl = () => process.env.AGENT_MAIL_GOOGLE_TOKEN || DEFAULT_TOKEN,
  gmailBase = () => process.env.AGENT_MAIL_GMAIL_BASE || DEFAULT_GMAIL,
  callbackPort = CALLBACK_PORT,
  lifetimeMs = LIFETIME_MS,
  atMachine = (req) => { try { return require('../welcome').isAtMachine(req) === true; } catch { return false; } },
  fetchImpl = (...a) => fetch(...a),
  now = Date.now,
} = {}) {
  const val = (v) => (typeof v === 'function' ? v() : v);
  const redirectUri = () => `http://localhost:${callbackPort}${CALLBACK_PATH}`;
  const live = new Map();    // id -> { timer, server }: the in-memory part of a pending sign-in
  const outcomes = new Map(); // id -> { agent, state: 'done'|'failed'|'expired', address?, error? }
  let listener = null;        // { server, id } : the one loopback listener

  function closeListener() {
    // Stop accepting at once; a request being answered right now (every answer says Connection: close) finishes first.
    if (listener) { try { listener.server.close(); } catch { /* already closed */ } try { listener.server.closeIdleConnections && listener.server.closeIdleConnections(); } catch { /* none */ } listener = null; }
  }
  function endLive(id) {
    const l = live.get(id);
    if (l && l.timer) clearTimeout(l.timer);
    live.delete(id);
    if (listener && listener.id === id) closeListener();
  }
  function setOutcome(id, agent, o) { outcomes.set(id, { agent, ...o }); if (outcomes.size > 50) outcomes.delete(outcomes.keys().next().value); }

  function expire(id) {
    const p = store.pendingFor(id);
    endLive(id);
    if (p && !p.used) { setOutcome(id, p.agent, { state: 'expired', error: WORDS.expired }); store.dropPending(id); }
  }

  /** Pure: the pasted address of pending p -> { ok, code } or { ok: false, reason, message }. */
  function parsePasted(text, p) {
    if (!p) return fail('unknown', WORDS.unknown);
    if (p.used) return fail('used', WORDS.used);
    if (!(now() < p.expiresAt)) return fail('expired', WORDS.expired);
    let raw = String(text === undefined || text === null ? '' : text).trim().replace(/^["'<]+|[>"']+$/g, '').trim();
    if (!raw) return fail('empty', WORDS.empty);
    if (raw.length > 4096 || /\s/.test(raw)) return fail('format', WORDS.format);
    if (/^(localhost|127\.0\.0\.1)(:|\/|\?|$)/i.test(raw)) raw = `http://${raw}`;
    let u;
    try { u = new URL(raw); } catch { return fail('format', WORDS.format); }
    if (u.protocol !== 'http:') return fail('scheme', WORDS.wrongPage);
    if (u.username || u.password) return fail('host', WORDS.wrongPage);
    if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return fail('host', WORDS.wrongPage);
    if (u.port !== String(callbackPort)) return fail('port', WORDS.wrongPage);
    if (u.pathname !== CALLBACK_PATH) return fail('path', WORDS.wrongPage);
    const states = u.searchParams.getAll('state');
    if (states.length !== 1 || !states[0] || !sameText(states[0], p.state)) return fail('state', WORDS.otherSignIn);
    if (u.searchParams.has('error')) return fail('refused', WORDS.refused);
    const codes = u.searchParams.getAll('code');
    if (codes.length !== 1 || !codes[0] || codes[0].length > 2048 || /[\u0000-\u001f\u007f]/.test(codes[0])) return fail('nocode', WORDS.noCode);
    return { ok: true, code: codes[0] };
  }

  async function postForm(url, form) {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form).toString() });
    let json = null;
    try { json = await r.json(); } catch { json = null; }
    return { status: r.status, json };
  }

  /** The one finish, for both ways: claim (used, on disk) first, exchange, read the address, save. Returns { ok, address } or a refusal. */
  async function finish(p, code) {
    if (!store.markPendingUsed(p.id)) return fail('used', WORDS.used);
    endLive(p.id);
    const client = store.clientFor(p.agent);   // the mailbox's own client, else the install client
    if (!client) { setOutcome(p.id, p.agent, { state: 'failed', error: WORDS.noClient }); return fail('noclient', WORDS.noClient); }
    const failed = (reason, message) => { setOutcome(p.id, p.agent, { state: 'failed', error: message }); return fail(reason, message); };
    // The sign-in began with one client; when the mailbox uses another now (its own was given or removed, or the install client was replaced) nothing is exchanged.
    if (!p.clientId || p.clientId !== client.clientId) { store.dropPending(p.id); return failed('stale', WORDS.stale); }
    try {
      const { status, json } = await postForm(val(tokenUrl), {
        client_id: client.clientId, client_secret: client.clientSecret, code, code_verifier: p.verifier, grant_type: 'authorization_code', redirect_uri: redirectUri(),
      });
      // Google refused the Gmail permission (a few named errors): said plainly, with the way out (never the code, token or secret)
      const refusedText = json && status !== 200 ? permission.tokenErrorText(json.error) : null;
      if (refusedText) return failed('permission', refusedText);
      if (status !== 200 || !json || !json.access_token) return failed('exchange', WORDS.exchange);
      if (!json.refresh_token) return failed('norefresh', WORDS.noRefresh);
      const noScope = permission.missingScopeText(json.scope);
      if (noScope) return failed('scope', noScope);
      const pr = await fetchImpl(`${val(gmailBase)}/users/me/profile`, { headers: { Authorization: `Bearer ${json.access_token}`, Accept: 'application/json' } });
      let profile = null;
      try { profile = await pr.json(); } catch { profile = null; }
      const address = pr.status === 200 && profile && typeof profile.emailAddress === 'string' ? profile.emailAddress : '';
      if (!address) return failed('profile', WORDS.profile);
      // Nothing awaits from here to the save. The mailbox may have been disconnected, signed in by another sign-in, lost its client or
      // its agent (deleted, or deleted and made again under the same name) while Google answered: then this sign-in commits nothing.
      // Strict: the sign-in must have seen who the agent was, and the agent must be exactly that one now. When either cannot be told
      // (the agent list is unreadable just now) nothing is connected, and the person is asked to start again.
      const idNow = store.identityNow(p.agent);
      if (!p.identity || !idNow) return failed('unavailable', WORDS.unavailable);
      const nowClient = store.clientFor(p.agent);
      if (!store.pendingFor(p.id) || store.genOf(p.agent) !== p.gen || p.identity !== idNow || !nowClient || nowClient.clientId !== client.clientId) return failed('stale', WORDS.stale);
      const saved = store.connect(p.agent, {
        clientId: client.clientId,
        address,
        scope: json.scope || SCOPE,
        token: { access_token: json.access_token, refresh_token: json.refresh_token, token_type: json.token_type || 'Bearer', scope: json.scope || SCOPE, expiry_date: now() + (Number(json.expires_in) || 3600) * 1000 },
        identity: p.identity,
        ifGen: p.gen,
      });
      if (!saved) return failed('stale', WORDS.stale);
      setOutcome(p.id, p.agent, { state: 'done', address });
      return { ok: true, address };
    } catch {
      return failed('exchange', WORDS.exchange);
    } finally {
      store.dropPending(p.id);
    }
  }

  function callbackHandler(id) {
    return async (req, res) => {
      const page = (ok, msg) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
        res.end(`<html><body style="font-family:system-ui;padding:40px"><h2>${ok ? 'Mailbox connected' : 'Mailbox not connected'}</h2><p>${ok ? 'You can close this tab and go back to your Maestro.' : msg}</p></body></html>`);
      };
      const bare = (code) => { res.writeHead(code, { Connection: 'close' }); res.end(); };
      // Only a request made at this computer (the socket is bound to 127.0.0.1 as well, so this is a second lock).
      if (!atMachine(req)) { bare(403); return; }
      let u;
      try { u = new URL(req.url, `http://127.0.0.1:${callbackPort}`); } catch { bare(400); return; }
      if (u.pathname !== CALLBACK_PATH) { bare(404); return; }
      const p = store.pendingFor(id);
      const r = parsePasted(`http://localhost:${callbackPort}${CALLBACK_PATH}${u.search}`, p);
      if (!r.ok) {
        if (r.reason === 'refused' || r.reason === 'expired') { setOutcome(id, p ? p.agent : '', { state: r.reason === 'expired' ? 'expired' : 'failed', error: r.message }); endLive(id); store.dropPending(id); }
        page(false, r.message);   // anything else (a stray request, another sign-in's state) leaves the sign-in waiting
        return;
      }
      const done = await finish(p, r.code);
      page(!!done.ok, done.message);
    };
  }

  /**
   * start({ agent, local }) -> { id, url, finishesByItself } or { error }.
   * local: the request came from this computer and the person did not ask for the code way: a listener is started (when the port is free).
   * Any waiting sign-in is replaced (one at a time).
   */
  async function start({ agent, local = false }) {
    const client = store.clientFor(agent);   // the mailbox's own client, else the install client
    if (!client) return { error: WORDS.noClient };
    for (const id of [...live.keys()]) { const o = store.pendingFor(id); if (o && !o.used) setOutcome(id, o.agent, { state: 'failed', error: WORDS.replaced }); endLive(id); }
    store.dropAllPending();
    closeListener();
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('hex');
    const id = crypto.randomBytes(8).toString('hex');
    const expiresAt = now() + lifetimeMs;
    store.sweepPending();
    store.putPending(id, { agent, state, verifier, expiresAt, clientId: client.clientId });
    const timer = setTimeout(() => expire(id), lifetimeMs);
    if (timer.unref) timer.unref();
    live.set(id, { timer });
    const params = new URLSearchParams({
      client_id: client.clientId, redirect_uri: redirectUri(), response_type: 'code', scope: SCOPE,
      access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
    });
    const url = `${val(authUrl)}?${params}`;
    let finishesByItself = false;
    if (local) {
      finishesByItself = await new Promise((resolve) => {
        const server = http.createServer(callbackHandler(id));
        server.once('error', () => { try { server.close(); } catch { /* not open */ } resolve(false); });   // port taken: the pasted address still works
        server.listen(callbackPort, '127.0.0.1', () => {
          if (!live.has(id)) { try { server.close(); } catch { /* done */ } resolve(false); return; }
          listener = { server, id };
          resolve(true);
        });
      });
    }
    return { id, url, finishesByItself };
  }

  /** What the page polls: { state: 'waiting'|'done'|'failed'|'expired', address?, error? } for this agent's sign-in id, or null when unknown. */
  function status(agent, id) {
    const o = outcomes.get(id);
    if (o) return o.agent === agent ? { state: o.state, ...(o.address ? { address: o.address } : {}), ...(o.error ? { error: o.error } : {}) } : null;
    const p = store.pendingFor(id);
    if (!p || p.agent !== agent) return null;
    if (p.used) return { state: 'waiting' };
    if (!(now() < p.expiresAt)) { expire(id); return { state: 'expired', error: WORDS.expired }; }
    return { state: 'waiting' };
  }

  /** The pasted address -> { ok: true, address } or { ok: false, reason, message } (a wrong paste leaves the sign-in waiting). */
  async function paste(agent, id, text) {
    const p = store.pendingFor(id);
    if (!p) { const o = outcomes.get(id); return o && o.agent === agent ? fail(o.state === 'expired' ? 'expired' : 'used', o.state === 'expired' ? WORDS.expired : WORDS.used) : fail('unknown', WORDS.unknown); }
    if (p.agent !== agent) return fail('unknown', WORDS.unknown);
    const r = parsePasted(text, p);
    if (!r.ok) {
      if (r.reason === 'expired' || r.reason === 'refused') { setOutcome(id, p.agent, { state: r.reason === 'expired' ? 'expired' : 'failed', error: r.message }); endLive(id); store.dropPending(id); }
      return r;
    }
    return finish(p, r.code);
  }

  function cancelAll() { for (const id of [...live.keys()]) endLive(id); closeListener(); }
  /** The mailbox of this agent was disconnected or its agent removed: its waiting sign-ins end as failed and their listener closes.
   *  A sign-in already exchanging with Google is left to finish; it commits nothing (the gen it saw is gone). Call BEFORE the store
   *  change. Returns true when a waiting sign-in was ended. */
  function cancelFor(agent, why) {
    let any = false;
    const message = why === 'clientChanged' ? WORDS.clientChanged : WORDS.cancelled;   // why: 'clientChanged' when the mailbox's own Google client was given or removed
    for (const id of [...live.keys()]) {
      const p = store.pendingFor(id);
      if (!p || p.agent !== agent || p.used) continue;
      setOutcome(id, p.agent, { state: 'failed', error: message });
      endLive(id);
      store.dropPending(id);
      any = true;
    }
    return any;
  }
  return { start, status, paste, parsePasted, cancelAll, cancelFor, redirectUri, authBase: () => val(authUrl), listening: () => !!listener, listenerAddress: () => (listener ? listener.server.address() : null), callbackPort, CALLBACK_PATH, SCOPE };
}

module.exports = { createOAuth, CALLBACK_PORT, CALLBACK_PATH, SCOPE, LIFETIME_MS, DEFAULT_AUTH, DEFAULT_TOKEN, DEFAULT_GMAIL, WORDS };
