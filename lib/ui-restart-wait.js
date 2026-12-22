'use strict';
/**
 * ui-restart-wait.js — "Restarting… this takes a few seconds." instead of an endless "Loading…" (public: the welcome and
 * login pages load it before sign-in, like ui-twofactor.js; the desktop and phone pages load it too). One shared file so every
 * page uses the same words, the same back-off and the same rule for "My Maestro is away".
 *
 * My Maestro is away when a request fails at network level (the process is gone: connection refused, reset, offline), or
 * answers 503 with { restarting: true } (the restart gate is closed: lib/restart.js). Both mean "not received": the same request
 * is sent again once it answers, after 1 s, 2 s, 4 s ... never more than 10 s apart, with no limit while the page is open.
 * Exception: a 503 whose JSON body says status 'starting' (the server's first 10 s after any start, GET /api/health) is asked again
 * every 1 s (info.starting === true), and the words are WORDS.starting ("Starting… this takes a few seconds.") unless a restart
 * signal (pageStarted / announcedAt) says a restart is going on: then they stay WORDS.restarting. The body is read from a clone;
 * a body that cannot be read counts as not 'starting'. After a 502 or a network error the back-off begins again at 1 s.
 *
 *   WORDS                      { restarting, starting, claude, codex, retrying, startingButton, ... } (restarting, claude, codex are the update bar's words on every page)
 *   backoffMs(n)               wait before retry n (0 based): 1000, 2000, 4000, 8000, then 10000
 *   isRestartingAnswer(status, body) -> boolean   (503 with body.restarting === true)
 *   waitForHub(fn, { onAway, onBack, isAway, setTimer, signal }) -> Promise
 *       Runs fn(). A rejection (network error) or a result isAway(result) calls true ("away") is not an answer: onAway(info) once
 *       per away spell, wait, run fn() again. The first answer after an away spell calls onBack(), then resolves with it.
 *   retryFetch(url, opts, { onAway, onBack, fetch, setTimer, signal, noResend }) -> Promise<Response>
 *       fetch with the rule above. A 503 { restarting } answer is read from a clone (the caller's response stays readable).
 *       noResend: a request that may already have been received (a chat message) is not sent again after a network error;
 *       it still waits out a 503 restarting answer (the server never took it).
 *   makeBar(doc) -> { show(text), hide() }    the small status line (role=status) for pages that have none (the sign-in page)
 *   awayWatcher({ fetch, setTimer, show, hide, onBack }) -> { check() }
 *       For a page that is already running: check() asks GET /api/health; away -> show(words) and keep asking with the back-off
 *       until it answers, then hide() and onBack(). The words are WORDS.restarting only when hubAwayKind says so (a reliable signal),
 *       else WORDS.unreachable ("Can't reach your Maestro…").
 *   hubAwayKind({ pageStarted, announcedAt, now, lastProbe, online, errorSince }) -> 'restarting' | 'starting' | 'unreachable'   (pure)
 *   awayWords(info, { kindOf, state }), noteRestartAnnounced(), notePageRestart(): the words for an away spell and the page's own signals
 */
(function (root) {
  const WORDS = {
    claude: "Updating your Maestro's Claude client…",
    codex: 'Updating the ChatGPT client…',
    restarting: 'Restarting… this takes a few seconds.',
    starting: 'Starting… this takes a few seconds.',   // the server answers 503 { status: 'starting' } for its first 10 s and nothing says a restart is going on
    retrying: 'Restarting…, one moment',   // on a button pressed while My Maestro is away (and really restarting)
    startingButton: 'Starting…, one moment',   // the same on a pressed button while it is starting
    unreachable: "Can't reach your Maestro. Check this device's connection (Wi-Fi, mobile data or Tailscale). Trying again…",   // away, but nothing says it is restarting
    trying: 'Trying again…',   // the same on a pressed button
  };
  // Is My Maestro restarting, or is it just out of reach (a phone whose VPN is off)? 'restarting' only from a reliable signal:
  // the page started a restart/update itself (pageStarted), the hub announced one on the event stream (announcedAt, ms, for 2 minutes),
  // or the health probe was answered 502/503/504 (a proxy or the restart gate answered, the process is down). A network error, a
  // timeout, navigator.onLine === false or no signal at all is 'unreachable'; so is a network error that has gone on for over a minute.
  // A 503 whose body says status 'starting' (the server's first 10 s after any start, lastProbe.starting === true) is 'starting' ("Starting…"),
  // unless a restart signal (pageStarted, announcedAt) says a restart is going on: then it stays 'restarting'.
  // lastProbe: { status, starting? } | { error }; errorSince: when the unbroken run of network errors began (ms). Identical copy in app.js and mobile.js.
  function hubAwayKind(s) {
    s = s || {};
    const now = Number.isFinite(s.now) ? s.now : Date.now();
    const p = s.lastProbe || {};
    if (s.online === false) return 'unreachable';
    const st = Number(p.status);
    const signal = s.pageStarted === true || (Number.isFinite(s.announcedAt) && s.announcedAt > 0 && now - s.announcedAt >= 0 && now - s.announcedAt <= 120000);
    if (st === 503 && p.starting === true) return signal ? 'restarting' : 'starting';
    if (st === 502 || st === 503 || st === 504) return 'restarting';
    if (p.error && Number.isFinite(s.errorSince) && now - s.errorSince > 60000) return 'unreachable';
    if (signal) return 'restarting';
    return 'unreachable';
  }
  // What this page knows by itself (the pages with their own bar keep their own and pass it as `state`).
  let announcedAt = 0, pageStartedAt = 0;
  const noteRestartAnnounced = (t) => { announcedAt = Number.isFinite(t) ? t : Date.now(); };   // the hub's hub_update "restarting" event arrived
  const notePageRestart = (t) => { pageStartedAt = Number.isFinite(t) ? t : Date.now(); };      // this page asked for a restart or update
  const ownState = () => ({ pageStarted: pageStartedAt > 0 && Date.now() - pageStartedAt < 180000, announcedAt });
  const onlineNow = () => (typeof navigator !== 'undefined' && navigator && typeof navigator.onLine === 'boolean' ? navigator.onLine : undefined);
  // The words for an away spell, from the info waitForHub gives onAway / onProbe ({ status | error, errorSince, now }).
  function awayWords(info, { kindOf, state } = {}) {
    const i = info || {};
    const kind = (kindOf || hubAwayKind)({ ...(state || ownState)(), now: Number.isFinite(i.now) ? i.now : Date.now(), lastProbe: i.error ? { error: true } : (i.starting === true ? { status: i.status, starting: true } : { status: i.status }), online: onlineNow(), errorSince: i.errorSince });
    return kind === 'restarting' ? WORDS.restarting : kind === 'starting' ? WORDS.starting : WORDS.unreachable;
  }
  const awayButtonWords = (words) => (words === WORDS.restarting ? WORDS.retrying : words === WORDS.starting ? WORDS.startingButton : WORDS.trying);
  const isAwayButtonWords = (t) => t === WORDS.retrying || t === WORDS.trying || t === WORDS.startingButton;
  const backoffMs = (n) => Math.min(10000, 1000 * 2 ** Math.max(0, Math.min(Number(n) || 0, 10)));
  const isRestartingAnswer = (status, body) => Number(status) === 503 && !!body && body.restarting === true;
  const wait = (ms, setTimer) => new Promise((r) => (setTimer || setTimeout)(r, ms));
  const aborted = (signal) => !!(signal && signal.aborted);
  // A 503 answer whose JSON body has status 'starting' (server.js serverReady). Read from a clone; unreadable = false. Never throws.
  async function isStartingAnswer(res) {
    try {
      if (!res || Number(res.status) !== 503 || typeof res.clone !== 'function') return false;
      const j = await res.clone().json();
      return !!j && typeof j === 'object' && j.status === 'starting';
    } catch { return false; }
  }

  // onAway(info) once per away spell, onProbe(info) after every failed try (the words may change): info = { attempt, status | error, errorSince, now }
  async function waitForHub(fn, { onAway, onBack, onProbe, isAway, setTimer, signal, now } = {}) {
    const clock = now || Date.now;
    let n = 0, away = false, errorSince = null;
    for (;;) {
      let res, failed = false, err = null;
      try { res = await fn(); } catch (e) { failed = true; err = e || new Error('request failed'); if (aborted(signal) || (e && (e.name === 'AbortError' || e.hubFatal))) throw e; }
      let gone = failed;
      if (!gone && typeof isAway === 'function') { try { gone = !!(await isAway(res)); } catch { gone = false; } }
      if (!gone) {
        if (away) { away = false; try { onBack && onBack(); } catch { /* paint only */ } }
        return res;
      }
      const t = clock();
      if (failed) { if (errorSince === null) errorSince = t; } else errorSince = null;   // an answer (502/503/504) ends the run of network errors
      const info = { attempt: n, error: failed ? err : null, status: failed ? null : (res ? Number(res.status) || 0 : 0), errorSince, now: t };
      // 503 { status: 'starting' }: the server's first seconds after a start. Read from a clone (the caller's response stays readable);
      // a body that cannot be read counts as not starting. Only then: asked again every 1 s (no growing gaps), and the words may say "Starting…".
      if (!failed && info.status === 503) info.starting = await isStartingAnswer(res);
      if (!away) { away = true; try { onAway && onAway(info); } catch { /* paint only */ } }
      try { onProbe && onProbe(info); } catch { /* paint only */ }
      if (info.starting === true) { n = 0; await wait(1000, setTimer); } else await wait(backoffMs(n++), setTimer);
      if (aborted(signal)) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }
  }

  function retryFetch(url, opts, hooks = {}) {
    const f = hooks.fetch || root.fetch.bind(root);
    const o = opts || {};
    const isGet = String(o.method || 'GET').toUpperCase() === 'GET';
    let resent = false;   // an away spell happened: the answer is to a request that was sent more than once
    const fatal = (e) => { if (e && typeof e === 'object') e.hubFatal = true; return e; };
    return waitForHub(async () => {
      let r;
      try { r = await f(url, o); } catch (e) {
        // noResend: a network error may mean the server already took it (a chat message): it is not sent again, the caller shows the failure
        throw hooks.noResend ? fatal(e) : e;
      }
      const st = r ? Number(r.status) : 0;
      // a reverse proxy answers 502 / 504 (HTML) while the hub restarts. For a write that is ambiguous (the hub may have taken it):
      // a noResend caller gets it as a network error (never sent again); other callers keep today's rule (only 503 { restarting } is re-sent)
      if (!isGet && hooks.noResend && (st === 502 || st === 504)) throw fatal(Object.assign(new TypeError('bad gateway answer to a write'), { status: st, ambiguous: true }));
      // parseJson (reads): the body is read here, inside the retried function; a body cut after the headers is "away", read again
      if (hooks.parseJson && isGet && r && r.ok && typeof r.clone === 'function') {
        try { r.hubJson = await r.clone().json(); } catch { throw new TypeError('answer cut before its body arrived'); }
      }
      return r;
    }, {
      onAway: (info) => { resent = true; if (hooks.onAway) hooks.onAway(info); },
      onProbe: hooks.onProbe, now: hooks.now,
      onBack: hooks.onBack, setTimer: hooks.setTimer, signal: hooks.signal || o.signal,
      isAway: async (r) => {
        if (!r) return false;
        const st = Number(r.status);
        if (isGet && (st === 502 || st === 503 || st === 504)) return true;   // safe reads: the proxy's 502/504 and the gate's 503 all mean "not now"
        if (st !== 503) return false;
        let j = null; try { j = await r.clone().json(); } catch { /* not JSON */ }
        return isRestartingAnswer(r.status, j);
      },
    }).then((r) => { if (resent && r && typeof r === 'object') { try { r.hubResent = true; } catch { /* frozen: the flag is only a hint */ } } return r; });
  }

  // A call that must not run twice (first account, finish setup) was re-sent after an away spell and the server answered with
  // its "already done" refusal: the first request probably got through. Not an error: ask where setup stands.
  const SIGNIN_SENTENCE = 'Your account was created just before your Maestro restarted. Sign in to carry on.';
  function isAlreadyDone(method, url, status, body) {
    if (String(method || 'GET').toUpperCase() !== 'POST') return false;
    const path = String(url || '').split('?')[0];
    const err = body && typeof body === 'object' ? body.error : '';
    if (path === '/api/auth/setup') return Number(status) === 403 && err === 'setup already done';   // server.js: hubAuth.hasUsers()
    if (path === '/api/welcome/finish') return Number(status) === 401 || Number(status) === 403;       // signed out after the first send went through
    return false;
  }
  // -> { kind: 'route', state } (account exists, this browser is signed in) | { kind: 'signin' } (account exists, not signed in)
  //    | { kind: 'none' } (no account: the refusal was something else, show it) | { kind: 'unknown' } (could not ask)
  async function settleAfterResend(ask) {
    let r; try { r = await ask('/api/welcome/state'); } catch { return { kind: 'unknown' }; }
    if (!r || r.status !== 200 || !r.body || typeof r.body !== 'object') return { kind: 'unknown' };
    const s = r.body;
    if (!s.accounts) return { kind: 'none' };
    return s.signedIn ? { kind: 'route', state: s } : { kind: 'signin' };   // the state answer already carries signedIn: /api/auth/status adds nothing
  }

  function makeBar(doc) {
    let el = null;
    return {
      show(text) {
        if (!el) {
          el = doc.createElement('div');
          el.id = 'hub-update-bar';
          el.setAttribute('role', 'status');
          el.setAttribute('aria-live', 'polite');
          el.style.cssText = 'position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:100000;max-width:calc(100% - 16px);padding:5px 16px;border:1px solid var(--border-strong,#888);border-top:0;border-radius:0 0 10px 10px;background:var(--bg-card,#fff);color:var(--text,#222);font-size:13px;line-height:1.3;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:none';
          doc.body.prepend(el);
        }
        el.textContent = text;
      },
      hide() { if (el) { el.remove(); el = null; } },
    };
  }

  // kindOf / state: a page's own hubAwayKind copy and its own record of what it started or was told (default: this file's)
  function awayWatcher({ fetch: f, setTimer, show, hide, onBack, url = '/api/health', kindOf, state, now } = {}) {   // url: a route the page may call (before sign-in: /api/auth/status); a 401 is an answer, not away
    const ask = f || root.fetch.bind(root);
    let running = false;
    async function check() {
      if (running) return false;
      running = true;
      let wasAway = false, shown = null;
      try {
        await waitForHub(() => ask(url, { credentials: 'include', cache: 'no-store' }), {
          setTimer, now,
          isAway: async (r) => !r || [502, 503, 504].includes(Number(r.status)),
          onAway: () => { wasAway = true; },
          onProbe: (info) => { const words = awayWords(info, { kindOf, state }); if (words !== shown) { shown = words; try { show && show(words); } catch { /* paint only */ } } },
          onBack: () => { try { hide && hide(); } catch { /* paint only */ } },
        });
      } finally { running = false; }
      if (wasAway && onBack) { try { onBack(); } catch { /* the page carries on */ } }
      return wasAway;
    }
    return { check };
  }

  const api = { WORDS, hubAwayKind, awayWords, awayButtonWords, isAwayButtonWords, noteRestartAnnounced, notePageRestart, backoffMs, isRestartingAnswer, waitForHub, retryFetch, makeBar, awayWatcher, SIGNIN_SENTENCE, isAlreadyDone, settleAfterResend };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.HubRestartWait = api;
})(typeof window !== 'undefined' ? window : globalThis);
