'use strict';
/**
 * ui-restart-wait.js — "Restarting… this takes a few seconds." instead of an endless "Loading…" (public: the welcome and
 * login pages load it before sign-in, like ui-twofactor.js; the desktop and phone pages load it too). One shared file so every
 * page uses the same words, the same back-off and the same rule for "My Maestro is away".
 *
 * My Maestro is away when a request fails at network level (the process is gone: connection refused, reset, offline), or
 * answers 503 with { restarting: true } (the restart gate is closed: lib/restart.js). Both mean "not received": the same request
 * is sent again once it answers, after 1 s, 2 s, 4 s ... never more than 10 s apart, with no limit while the page is open.
 *
 *   WORDS                      { restarting, claude, codex, retrying } (the first three are the update bar's words on every page)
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
 *       For a page that is already running: check() asks GET /api/health; away -> show(WORDS.restarting) and keep asking with
 *       the back-off until it answers, then hide() and onBack().
 */
(function (root) {
  const WORDS = {
    claude: "Updating your Maestro's Claude client…",
    codex: 'Updating the ChatGPT client…',
    restarting: 'Restarting… this takes a few seconds.',
    retrying: 'Restarting…, one moment',   // on a button pressed while My Maestro is away
  };
  const backoffMs = (n) => Math.min(10000, 1000 * 2 ** Math.max(0, Math.min(Number(n) || 0, 10)));
  const isRestartingAnswer = (status, body) => Number(status) === 503 && !!body && body.restarting === true;
  const wait = (ms, setTimer) => new Promise((r) => (setTimer || setTimeout)(r, ms));
  const aborted = (signal) => !!(signal && signal.aborted);

  async function waitForHub(fn, { onAway, onBack, isAway, setTimer, signal } = {}) {
    let n = 0, away = false;
    for (;;) {
      let res, failed = false;
      try { res = await fn(); } catch (e) { failed = true; if (aborted(signal) || (e && (e.name === 'AbortError' || e.hubFatal))) throw e; }
      let gone = failed;
      if (!gone && typeof isAway === 'function') { try { gone = !!(await isAway(res)); } catch { gone = false; } }
      if (!gone) {
        if (away) { away = false; try { onBack && onBack(); } catch { /* paint only */ } }
        return res;
      }
      if (!away) { away = true; try { onAway && onAway({ attempt: n }); } catch { /* paint only */ } }
      await wait(backoffMs(n++), setTimer);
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

  function awayWatcher({ fetch: f, setTimer, show, hide, onBack, url = '/api/health' } = {}) {   // url: a route the page may call (before sign-in: /api/auth/status); a 401 is an answer, not away
    const ask = f || root.fetch.bind(root);
    let running = false;
    async function check() {
      if (running) return false;
      running = true;
      let wasAway = false;
      try {
        await waitForHub(() => ask(url, { credentials: 'include', cache: 'no-store' }), {
          setTimer,
          isAway: async (r) => !r || [502, 503, 504].includes(Number(r.status)),
          onAway: () => { wasAway = true; try { show && show(WORDS.restarting); } catch { /* paint only */ } },
          onBack: () => { try { hide && hide(); } catch { /* paint only */ } },
        });
      } finally { running = false; }
      if (wasAway && onBack) { try { onBack(); } catch { /* the page carries on */ } }
      return wasAway;
    }
    return { check };
  }

  const api = { WORDS, backoffMs, isRestartingAnswer, waitForHub, retryFetch, makeBar, awayWatcher, SIGNIN_SENTENCE, isAlreadyDone, settleAfterResend };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.HubRestartWait = api;
})(typeof window !== 'undefined' ? window : globalThis);
