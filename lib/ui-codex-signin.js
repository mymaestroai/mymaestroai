/**
 * ui-codex-signin.js — the one-button ChatGPT sign-in panel and the "Sign in to ChatGPT" button (shared by index.html and
 * mobile.html, also fine in the Settings-only iframe). The twin of ui-claude-signin.js for ChatGPT (through Codex).
 *
 * Talks to the routes of lib/codex-signin-routes.js:
 *   GET  /api/codex-signin          { canSignIn, signedIn, attempt }   attempt: { id, state, message, link?, userCode?, finishesByItself? }
 *   POST /api/codex-signin/start    {} (the server picks: same computer -> browser sign-in that finishes by itself, else the device
 *                                   code) or { useCode: true } -> { ok, id, attempt } or { ok:false, reason:'busy' }; admins only (403)
 *   POST /api/codex-signin/cancel   { id }            admins only
 *
 *   openPanel(opts)       the modal "Sign in to ChatGPT" (one at a time). It opens a blank tab INSIDE the click (so a pop-up blocker
 *                         allows it), starts the sign-in at once, polls every 1.5 s and points the tab at the link when it arrives.
 *   healthButton(item)    a "Sign in to ChatGPT" button that opens the panel (null when there is no document)
 *
 * On the first 'done' of a panel the page gets the event 'mm:chatgpt-signed-in'.
 * Every string from the server goes in with textContent, never as markup; the link opens with rel="noopener".
 * Browser: window.CodexSignin. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.CodexSignin = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const ENDPOINT = '/api/codex-signin';
  const POLL_MS = 1500;
  const RUNNING = new Set(['starting', 'installing', 'link', 'checking']);
  const TEXT = {
    title: 'Sign in to ChatGPT',
    starting: 'Starting…',
    installing: "Getting ChatGPT's client ready on your computer...",
    openLink: 'Sign in with the ChatGPT account that has your plan and enter this code.',
    localOpened: 'Finish signing in in the tab that opened. This window updates by itself.',
    localBlocked: 'Open the sign-in page, then finish signing in there. This window updates by itself.',
    useCode: 'Use a code instead',
    busy: 'A ChatGPT sign-in is already running in another window. Finish it there, or close it and try again.',
    ended: 'Your sign-in to your Maestro has ended. Sign in again, then try once more.',
    checking: 'Checking that ChatGPT answers…',
    done: 'Signed in to ChatGPT.',
    unreachable: "Couldn't reach Maestro. Try again.",
    refused: 'Sign in with an admin account in your browser to do this.',
    switchFailed: 'Could not switch to a code; close this window and try again.',
    lost: 'This sign-in attempt ended or was replaced. Try again.',
    stopped: 'The sign-in was stopped.',
    noLink: "The sign-in page link didn't look right. Try again.",
  };
  const STYLE = [
    '.gs-overlay{position:fixed;left:0;top:0;right:0;bottom:0;z-index:10050;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box}',
    '.gs-overlay [hidden]{display:none!important}',
    '.gs-dialog{box-sizing:border-box;width:100%;max-width:460px;max-height:100%;overflow:auto;padding:18px;border:1px solid var(--border,#444);border-radius:12px;background:var(--bg-card,#1e1e1e);color:var(--text,#eee);font-size:15px;line-height:1.45}',
    '.gs-dialog h2{margin:0 0 10px;font-size:18px;color:var(--text,#eee)}',
    '.gs-dialog p{margin:8px 0;overflow-wrap:anywhere}',
    '.gs-actions{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 0}',
    '.gs-btn{box-sizing:border-box;font:inherit;font-size:14px;padding:8px 14px;min-height:36px;border-radius:8px;border:1px solid var(--border,#444);background:var(--bg-input,#2a2a2a);color:var(--text,#eee);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}',
    '.gs-btn:focus-visible{outline:2px solid var(--text,#eee);outline-offset:2px}',
    '.gs-btn-main{background:var(--accent,#6aa9ff);border-color:var(--accent,#6aa9ff);color:#000;font-weight:600}',
    '.gs-btn-small{padding:2px 10px;min-height:26px;font-size:13px}',
    '.gs-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:30px;font-weight:700;letter-spacing:.12em;text-align:center;margin:12px 0 4px;padding:10px;border-radius:8px;background:var(--bg-input,#2a2a2a);color:var(--text,#eee);overflow-wrap:anywhere;user-select:all}',
    '.gs-small{font-size:12px;color:var(--text-dim,#9aa);margin:6px 0 0;overflow-wrap:anywhere}',
    '.gs-btn-link{background:none;border:none;color:var(--text-dim,#9aa);padding:4px 0;min-height:0;text-decoration:underline;font-size:12px}',
    '.gs-small .gs-btn{display:inline;padding:0;min-height:0;border:none;background:none;color:var(--accent,#6aa9ff);text-decoration:underline;font-size:12px;font-weight:400}',
    '.gs-err{color:var(--text,#eee);border-left:3px solid #e5534b;padding-left:8px}',
    '@media (max-width:480px){.gs-btn{width:100%}.gs-btn-small{width:auto}.gs-btn-link{width:auto}.gs-actions{flex-direction:column}.gs-dialog{padding:14px}.gs-code{font-size:26px}}',
  ].join('\n');

  let current = null;   // the open panel's close function

  /** One page-wide event when a sign-in ends signed in. Never throws. */
  function announceSignedIn() {
    try {
      if (typeof window !== 'undefined' && window && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('mm:chatgpt-signed-in'));
    } catch { /* a page without events just keeps its own refresh */ }
  }
  function ensureStyle() {
    if (typeof document === 'undefined') return;
    if (document.getElementById && document.getElementById('gs-style')) return;
    const st = document.createElement('style');
    st.id = 'gs-style';
    st.textContent = STYLE;
    (document.head || document.body).appendChild(st);
  }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function button(label, cls, onClick) {
    const b = el('button', 'gs-btn' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.setAttribute('type', 'button');
    b.addEventListener('click', onClick);
    return b;
  }
  /** A new browser tab, opened inside the person's click (before any await) so a pop-up blocker allows it. Null when blocked. */
  function safeOpen() {
    try {
      if (typeof window === 'undefined' || typeof window.open !== 'function') return null;
      const w = window.open('', '_blank');
      if (w) { try { w.opener = null; } catch (_) { /* ignore */ } }
      return w || null;
    } catch { return null; }
  }
  // Only OpenAI's own sign-in pages may be opened (the same rule as isCodexSignInLink in lib/codex-signin.js; the page cannot require server code).
  const okLink = (value) => {
    try {
      const u = new URL(String(value));
      return u.protocol === 'https:' && u.hostname === 'auth.openai.com' && !u.username && !u.password && !u.port &&
        (u.pathname === '/codex/device' || u.pathname.startsWith('/oauth/authorize'));
    } catch { return false; }
  };
  const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };

  async function call(method, path, body) {
    try {
      const init = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
      if (method === 'POST') { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body || {}); }
      const r = await fetch(path, init);
      let j = null;
      try { j = await r.json(); } catch { j = null; }
      return { status: r.status, json: (j && typeof j === 'object') ? j : {} };
    } catch { return { status: 0, json: {} }; }
  }

  function openPanel(opts) {
    opts = opts || {};
    let tab = opts.tab !== undefined ? opts.tab : (typeof document === 'undefined' || current ? null : safeOpen());
    if (typeof document === 'undefined' || current) {
      if (tab && !tab.closed) { try { tab.close(); } catch (_) { /* ignore */ } }
      return;
    }
    const pollMs = opts.pollMs > 0 ? opts.pollMs : POLL_MS;
    ensureStyle();
    const opener = document.activeElement || null;
    const overlay = el('div', 'gs-overlay');
    const dlg = el('div', 'gs-dialog');
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    dlg.setAttribute('aria-labelledby', 'gs-title');
    dlg.tabIndex = -1;
    const h = el('h2', null, TEXT.title);
    h.id = 'gs-title';
    const body = el('div', 'gs-panel-body');
    dlg.appendChild(h);
    dlg.appendChild(body);
    overlay.appendChild(dlg);

    let attempt = null;
    let closed = false;
    let timer = null;
    let lastKey = null;
    let announced = false;   // the signed-in event goes out once per panel
    let refused = null;      // text of a 403
    let boundId = null;      // the attempt this panel opened; cancel carries it
    let pointed = false;     // the tab was sent to the sign-in address
    let switching = false;   // a switch to the code is waiting for its cancel
    let note = null;         // a short line under the attempt (a failed switch)
    let generation = 0;      // bumps when the attempt is replaced or lost: late responses are dropped

    const stateOf = () => (attempt && attempt.state) || 'idle';
    const running = () => RUNNING.has(stateOf());

    /** A tab that was never pointed at a link is closed when the attempt ends; one that was stays (it is the person's page). */
    function releaseTab() {
      if (tab && !pointed && !tab.closed) { try { tab.close(); } catch (_) { /* ignore */ } }
      tab = null;
    }
    function stopPolling() { if (timer) { clearTimeout(timer); timer = null; } }
    function schedule() {
      stopPolling();
      if (closed || !running()) return;
      timer = setTimeout(tick, pollMs);
    }
    function lostAttempt() {
      generation++;
      boundId = null;
      stopPolling();
      attempt = { state: 'failed', message: TEXT.lost };
      render();
    }
    function acceptView(a) {
      if (!a || !boundId || a.id !== boundId) { lostAttempt(); return false; }
      attempt = a;
      render();
      return true;
    }
    async function tick() {
      timer = null;
      if (closed || !boundId) return;
      const g = generation;
      const r = await call('GET', ENDPOINT);
      if (closed || g !== generation) return;
      if (r.status === 401 || r.status === 403) {   // the sign-in to Maestro itself ended: stop, show nothing of the attempt
        generation++; boundId = null; attempt = null; stopPolling(); refused = TEXT.ended; lastKey = null; render(); return;
      }
      if (r.status >= 200 && r.status < 300 && !acceptView(r.json.attempt)) return;
      schedule();
    }

    function close() {
      if (closed) return;
      closed = true;
      stopPolling();
      releaseTab();
      const wasRunning = running();
      document.removeEventListener('keydown', onKey, true);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      current = null;
      if (wasRunning && !refused && boundId) void call('POST', ENDPOINT + '/cancel', { id: boundId });
      if (opener && typeof opener.focus === 'function') { try { opener.focus(); } catch { /* gone */ } }
    }
    function onKey(e) {
      if (e.key === 'Escape') { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); close(); return; }
      if (e.key === 'Tab' && dlg.querySelectorAll) {
        const f = Array.prototype.filter.call(dlg.querySelectorAll('button, a[href]'), (n) => !n.disabled && !n.hidden);
        if (!f.length) return;
        const first = f[0], last = f[f.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || !dlg.contains(active))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (active === last || !dlg.contains(active))) { e.preventDefault(); first.focus(); }
      }
    }

    /** "Try again" / "Use a code instead": a click, so a fresh tab opens first (before anything is awaited). */
    function restartFromClick(useCode) {
      releaseTab();
      tab = safeOpen();
      pointed = false;
      start(useCode ? { useCode: true } : {});
    }
    /** "Use a code instead" while the panel's own attempt runs: the new tab opens first (inside the click), the running attempt is
     *  cancelled by its exact id, and only when that is done (or it was already over) the code attempt starts. A failed cancel
     *  leaves the original attempt bound (Close still cancels it). */
    async function switchToCode() {
      const oldId = boundId;
      if (!oldId) { restartFromClick(true); return; }
      if (switching) return;
      const newTab = safeOpen();
      switching = true;
      const g = ++generation;
      stopPolling();
      const r = await call('POST', ENDPOINT + '/cancel', { id: oldId });
      switching = false;
      const over = r.status === 409 && r.json && r.json.reason === 'stale';
      if (closed) { if (newTab && !newTab.closed) { try { newTab.close(); } catch (_) { /* ignore */ } } return; }
      if (g !== generation) { if (newTab && !newTab.closed) { try { newTab.close(); } catch (_) { /* ignore */ } } return; }
      if (r.status >= 200 && r.status < 300 && r.json && r.json.ok === true || over) {
        releaseTab();
        tab = newTab;
        pointed = false;
        note = null;
        start({ useCode: true });
        return;
      }
      if (newTab && !newTab.closed) { try { newTab.close(); } catch (_) { /* ignore */ } }
      note = TEXT.switchFailed;
      lastKey = null;
      render();
      schedule();
    }
    async function start(body) {
      note = null;
      stopPolling();
      const g = ++generation;
      boundId = null;
      attempt = { state: 'starting' };
      refused = null;
      lastKey = null;
      render();
      // No forced code: at this computer the server starts the browser sign-in that finishes by itself, elsewhere the device code.
      const r = await call('POST', ENDPOINT + '/start', body || {});
      const j = r.json || {};
      const id = j.ok === true && typeof j.id === 'string' && j.id;
      if (closed || g !== generation) {
        if (id) await call('POST', ENDPOINT + '/cancel', { id });
        return;
      }
      if (r.status === 401) { refused = TEXT.ended; render(); return; }
      if (r.status === 403) { refused = j.error || TEXT.refused; render(); return; }
      if (!id) {
        const failed = (message) => { attempt = { state: 'failed', message }; render(); };
        // Busy: another attempt is running somewhere else. It is NOT adopted (and never cancelled from here: boundId stays null).
        failed(j.reason === 'busy' ? TEXT.busy : (j.error || TEXT.unreachable));
        return;
      }
      boundId = id;
      if (acceptView(j.attempt || { id, state: 'starting' })) schedule();
    }

    function copyCode(btn, code) {
      const done = () => { btn.textContent = 'Copied'; setTimeout(() => { if (!closed) btn.textContent = 'Copy code'; }, 1500); };
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(code).then(done, () => {});
          return;
        }
      } catch { /* fall through */ }
      try {
        const ta = el('textarea');
        ta.value = code;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        done();
      } catch { /* the code is also shown in large type */ }
    }

    function render() {
      if (closed) return;
      const st = stateOf();
      if (st === 'link' && !pointed && tab && !tab.closed && attempt && okLink(attempt.link)) {
        try { tab.location.replace(attempt.link); pointed = true; } catch (_) { /* the fallback button shows */ }
      }
      const key = refused ? 'refused:' + refused : st + '|' + (attempt && attempt.link || '') + '|' + (attempt && attempt.userCode || '') + '|' + (attempt && attempt.message || '') + '|' + (attempt && attempt.mode || '') + (attempt && attempt.finishesByItself === true ? 'f' : '') + (pointed ? 'p' : '-') + '|' + (note || '');
      if (key === lastKey) return;
      lastKey = key;
      clear(body);
      const actions = el('div', 'gs-actions');
      const closeBtn = button('Close', '', () => close());
      if (st !== 'starting' && st !== 'installing' && st !== 'link' && st !== 'checking') releaseTab();
      if (refused) {
        releaseTab();
        body.appendChild(el('p', 'gs-err', refused));
      } else if (st === 'starting') {
        body.appendChild(el('p', null, TEXT.starting));
      } else if (st === 'installing') {
        body.appendChild(el('p', null, TEXT.installing));
      } else if (st === 'link') {
        const link = attempt && okLink(attempt.link) ? attempt.link : '';
        const code = attempt && typeof attempt.userCode === 'string' ? attempt.userCode : '';
        const local = !!attempt && attempt.mode === 'local' && attempt.finishesByItself === true;
        const linkAnchor = (label, href, cls) => {
          const a = el('a', cls || 'gs-btn gs-btn-main', label);
          a.setAttribute('href', href);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          return a;
        };
        const showAnchor = !pointed || !tab || tab.closed;
        const reopenLine = () => {
          const p = el('p', 'gs-small');
          p.appendChild(el('span', null, "Didn't open? "));
          p.appendChild(linkAnchor("Open the ChatGPT sign-in page", link, 'gs-btn'));
          return p;
        };
        if (!link) {
          body.appendChild(el('p', 'gs-err', TEXT.noLink));
        } else if (local) {
          body.appendChild(el('p', null, pointed ? TEXT.localOpened : TEXT.localBlocked));
          if (showAnchor) actions.appendChild(linkAnchor('Open the sign-in page', link));
          else body.appendChild(reopenLine());
          actions.appendChild(button(TEXT.useCode, 'gs-btn-link', () => { void switchToCode(); }));
          if (note) body.appendChild(el('p', 'gs-err', note));
        } else {
          if (showAnchor) actions.appendChild(linkAnchor('Open the sign-in page', link));
          if (code) {
            body.appendChild(el('div', 'gs-code', code));
            const cp = button('Copy code', '', () => copyCode(cp, code));
            actions.appendChild(cp);
          }
          body.appendChild(el('p', null, TEXT.openLink));
          if (!showAnchor) body.appendChild(reopenLine());
        }
      } else if (st === 'checking') {
        body.appendChild(el('p', null, TEXT.checking));
      } else if (st === 'done') {
        body.appendChild(el('p', null, TEXT.done));
        if (!announced) { announced = true; announceSignedIn(); }
      } else if (st === 'failed') {
        body.appendChild(el('p', 'gs-err', (attempt && attempt.message) || TEXT.unreachable));
        actions.appendChild(button('Try again', 'gs-btn-main', () => restartFromClick(false)));
      } else {   // cancelled, idle
        body.appendChild(el('p', null, TEXT.stopped));
        actions.appendChild(button('Try again', 'gs-btn-main', () => restartFromClick(false)));
      }
      actions.appendChild(closeBtn);
      body.appendChild(actions);
    }

    current = close;
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    if (typeof dlg.focus === 'function') { try { dlg.focus(); } catch { /* ignore */ } }
    start({});
  }

  function healthButton() {
    if (typeof document === 'undefined') return null;
    ensureStyle();
    return button('Sign in to ChatGPT', 'gs-btn-small gs-btn-main', () => openPanel({}));
  }

  function _reset() { if (current) current(); current = null; }

  return { openPanel, healthButton, _reset };
});
