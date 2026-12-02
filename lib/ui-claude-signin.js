/**
 * ui-claude-signin.js — "Claude is signed out": the notice under a chat reply, the guided sign-in panel and the
 * "Sign in again" button of the health lists (shared by index.html and mobile.html).
 *
 * Talks to the routes in the part 2 contract:
 *   GET  /api/claude-signin          { canSignIn, adminName, words, attempt? }   (any signed-in person)
 *   POST /api/claude-signin/start    admins only
 *   POST /api/claude-signin/code     { code }, admins only; the code is never kept in the page after it is sent
 *   POST /api/claude-signin/cancel   admins only
 *
 *   notice(el, { detail, onResend })   appends the card (class cs-notice) to el; once per el. Returns the card.
 *   openTab()                          a new browser tab, opened inside a click (before any await); null when blocked
 *   openPanel({ onResend, pollMs, tab, again }) the modal "Sign in to Claude" ("…again" when again is true; one at a time)
 *   healthButton(item)                 a "Sign in again" button for a health item with action 'claude-signin', else null
 *   terminalButton(cls)                "Open a terminal" and its line, shown only when MaestroOS set data-maestroos-terminal="1"
 *                                      on <html>; it dispatches 'maestroos-open-terminal' (no request). Also the Settings ChatGPT row.
 *
 * Every string from the server goes in with textContent, never as markup.
 * Browser: window.ClaudeSignin. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.ClaudeSignin = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const ENDPOINT = '/api/claude-signin';
  const CACHE_MS = 30 * 1000;
  const POLL_MS = 1500;
  const RUNNING = new Set(['starting', 'installing', 'link', 'checking']);
  const TEXT = {
    signedOut: 'Claude is signed out on the computer that runs your Maestro.',
    localOpened: 'Sign in on the Claude page that just opened. It finishes here by itself.',
    localBlocked: 'Open the sign-in page, then sign in. It finishes here by itself.',
    remoteOpened: 'Sign in on the page that opened, then paste the code it shows here.',
    remoteBlocked: 'Open the sign-in page, sign in, then paste the code it shows here.',
    codeBlocked: 'Open the code page, sign in, then paste the code it shows here.',
    useCode: 'Use a code instead',
    openCodePage: 'Open the code page',
    waiting: 'Waiting for you to finish signing in\u2026',
    codeLabel: "Code from Claude's page",
    checking: 'Checking that Claude answers…',
    done: 'Signed in. Claude answers again. Send your message again.',
    format: "That doesn't look like the whole code. Copy all of it and paste it again.",
    noLink: "The sign-in page link didn't look right. Start again.",
    unreachable: "Couldn't reach Maestro. Try again.",
    refused: 'Sign in with an admin account in your browser to do this.',
    installing: 'Installing Claude Code on that computer…',
    openTerminal: 'Open a terminal',
    terminalOpened: 'A terminal opened over this screen. Type exit or press Alt+Home to come back.',
  };
  // MaestroOS: its browser sets this on <html> (maybe after this script ran) when a terminal may open over the screen, and
  // opens one when the page dispatches the event. Nothing is asked of your Maestro: no route, no request.
  const TERMINAL_ATTR = 'data-maestroos-terminal';
  const TERMINAL_EVENT = 'maestroos-open-terminal';
  const STYLE = [
    '.cs-notice{box-sizing:border-box;max-width:100%;margin:8px 0;padding:10px 12px;border:1px solid var(--border,#444);border-left:3px solid var(--accent,#6aa9ff);border-radius:8px;background:var(--bg-card,#1e1e1e);color:var(--text,#eee);font-size:14px;line-height:1.4;overflow-wrap:anywhere}',
    '.cs-notice [hidden],.cs-overlay [hidden]{display:none!important}',
    '.cs-title{font-weight:600;margin:0 0 6px}',
    '.cs-small{font-size:12px;color:var(--text-dim,#9aa);margin:6px 0 0;overflow-wrap:anywhere}',
    '.cs-actions{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 0}',
    '.cs-btn{box-sizing:border-box;font:inherit;font-size:14px;padding:8px 14px;min-height:36px;border-radius:8px;border:1px solid var(--border,#444);background:var(--bg-input,#2a2a2a);color:var(--text,#eee);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}',
    '.cs-btn:focus-visible{outline:2px solid var(--text,#eee);outline-offset:2px}',
    '.cs-btn-main{background:var(--accent,#6aa9ff);border-color:var(--accent,#6aa9ff);color:#000;font-weight:600}',
    '.cs-btn-link{background:none;border:none;color:var(--text-dim,#9aa);padding:0 6px;min-height:36px;display:inline-flex;align-items:center;text-decoration:underline;font-size:12px}',
    '.cs-btn-small{padding:2px 10px;min-height:26px;font-size:13px;margin-left:10px}',
    '.cs-btn-secondary{background:var(--bg-card,#1e1e1e);border:1px solid var(--border,#444);color:var(--text,#eee)}',
    '.cs-link{color:inherit;text-decoration:underline;background:none;border:0;padding:0;font:inherit;min-height:auto}',
    '.cs-code-label{display:block;margin-top:12px}',
    '.cs-detail{margin:6px 0 0;padding:8px;border-radius:6px;background:var(--bg-input,#2a2a2a);color:var(--text,#eee);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto}',
    '.cs-overlay{position:fixed;left:0;top:0;right:0;bottom:0;z-index:10050;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box}',
    '.cs-dialog{box-sizing:border-box;width:100%;max-width:460px;max-height:100%;overflow:auto;padding:18px;border:1px solid var(--border,#444);border-radius:12px;background:var(--bg-card,#1e1e1e);color:var(--text,#eee);font-size:15px;line-height:1.45}',
    '.cs-dialog h2{margin:0 0 10px;font-size:18px;color:var(--text,#eee)}',
    '.cs-dialog p{margin:8px 0;overflow-wrap:anywhere}',
    '.cs-input{box-sizing:border-box;width:100%;max-width:100%;font:inherit;padding:9px 10px;border-radius:8px;border:1px solid var(--border,#444);background:var(--bg-input,#2a2a2a);color:var(--text,#eee);margin:6px 0}',
    '.cs-err{color:var(--text,#eee);border-left:3px solid #e5534b;padding-left:8px}',
    '.mos-term{margin:8px 0 0}.mos-term[hidden],.mos-term [hidden]{display:none!important}',
    '@media (max-width:480px){.cs-btn{width:100%}.cs-btn-link{width:auto}.cs-btn-small{width:auto}.cs-actions{flex-direction:column}.cs-dialog{padding:14px}}',
  ].join('\n');

  let infoCache = null;     // { at, value } for GET /api/claude-signin
  let infoPending = null;
  let current = null;       // the open panel's close function

  /** One page-wide event when a sign-in ends signed in: the pages refresh their "For your review" list and banner. Never throws. */
  function announceSignedIn() {
    try {
      if (typeof window !== 'undefined' && window && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('mm:claude-signed-in'));
    } catch { /* a page without events just keeps its 5-minute refresh */ }
  }
  function ensureStyle() {
    if (typeof document === 'undefined') return;
    if (document.getElementById && document.getElementById('cs-style')) return;
    const st = document.createElement('style');
    st.id = 'cs-style';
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
    const b = el('button', 'cs-btn' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.setAttribute('type', 'button');
    b.addEventListener('click', onClick);
    return b;
  }
  /** A new browser tab, opened inside the person's click (before any await) so a pop-up blocker allows it. Null when blocked. */
  function safeOpen() {
    try {
      if (typeof window === 'undefined' || typeof window.open !== 'function') return null;
      const w = window.open('about:blank', '_blank');
      if (w) { try { w.opener = null; } catch (_) { /* ignore */ } }
      return w || null;
    } catch { return null; }
  }
  // Only Claude's own sign-in page may be opened (the same check as lib/claude-signin.js isClaudeSignInLink; the page cannot require server code).
  const okLink = (value) => {
    try {
      const u = new URL(value);
      return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
        ((u.hostname === 'claude.com' && u.pathname === '/cai/oauth/authorize') || (u.hostname === 'platform.claude.com' && u.pathname === '/oauth/authorize') || (u.hostname === 'claude.ai' && u.pathname === '/oauth/authorize'));
    } catch { return false; }
  };
  const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };

  // ---- "Open a terminal" (MaestroOS only) ----
  let terminalWatched = false;
  function terminalAllowed() {
    const root = typeof document !== 'undefined' && document.documentElement;
    return !!(root && typeof root.getAttribute === 'function' && root.getAttribute(TERMINAL_ATTR) === '1');
  }
  function paintTerminals() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const on = terminalAllowed();
    Array.prototype.forEach.call(document.querySelectorAll('.mos-term'), (box) => { box.hidden = !on; });
  }
  function watchTerminal() {
    if (terminalWatched || typeof MutationObserver !== 'function' || !document.documentElement) return;
    terminalWatched = true;
    new MutationObserver(paintTerminals).observe(document.documentElement, { attributes: true, attributeFilter: [TERMINAL_ATTR] });
  }
  /** The button and its line, hidden unless MaestroOS allows a terminal here; one watcher for every box on the page. */
  function terminalButton(cls) {
    if (typeof document === 'undefined') return null;
    ensureStyle();
    const box = el('div', 'mos-term');
    const line = el('p', 'cs-small mos-term-line', TEXT.terminalOpened);
    line.hidden = true;
    box.appendChild(button(TEXT.openTerminal, cls || '', () => {
      if (!terminalAllowed()) return;
      document.dispatchEvent(new CustomEvent(TERMINAL_EVENT));
      line.hidden = false;
    }));
    box.appendChild(line);
    box.hidden = !terminalAllowed();
    watchTerminal();
    return box;
  }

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

  /** GET /api/claude-signin, cached ~30 s (fresh: true skips the cache). Resolves to the answer or null. */
  function loadInfo(fresh) {
    if (!fresh && infoCache && Date.now() - infoCache.at < CACHE_MS) return Promise.resolve(infoCache.value);
    if (!fresh && infoPending) return infoPending;
    const p = call('GET', ENDPOINT).then((r) => {
      infoPending = null;
      const v = (r.status >= 200 && r.status < 300) ? r.json : null;
      if (v) infoCache = { at: Date.now(), value: v };
      return v;
    });
    if (!fresh) infoPending = p;
    return p;
  }

  const wordsOf = (info) => Object.assign({}, TEXT, (info && info.words && typeof info.words === 'object') ? info.words : {});
  const askAdmin = (info) => (info && info.adminName)
    ? 'Ask ' + info.adminName + ' to sign in again.'
    : 'Ask an admin of your Maestro to sign in again.';

  // ---- the notice ----
  function notice(parent, opts) {
    if (!parent || typeof document === 'undefined') return null;
    if (parent.__csNotice) return parent.__csNotice;
    opts = opts || {};
    ensureStyle();
    const card = el('div', 'cs-notice');
    card.setAttribute('role', 'status');
    parent.__csNotice = card;
    const title = el('div', 'cs-title', TEXT.signedOut);
    const body = el('div', 'cs-body');
    card.appendChild(title);
    card.appendChild(body);
    const detail = typeof opts.detail === 'string' ? opts.detail.trim() : '';
    if (detail) {
      const area = el('div', 'cs-detail', detail);
      area.hidden = true;
      const tog = button('What Claude said', 'cs-btn-link', () => {
        area.hidden = !area.hidden;
        tog.setAttribute('aria-expanded', area.hidden ? 'false' : 'true');
      });
      tog.setAttribute('aria-expanded', 'false');
      card.appendChild(tog);
      card.appendChild(area);
    }
    parent.appendChild(card);
    loadInfo().then((info) => {
      const w = wordsOf(info);
      title.textContent = w.signedOut;
      clear(body);
      if (info && info.canSignIn === true) {
        const row = el('div', 'cs-actions');
        row.appendChild(button('Sign in again', 'cs-btn-main', () => openPanel({ onResend: opts.onResend, again: true })));
        body.appendChild(row);   // the page signs in: no terminal is ever asked for (owner, 11-28 and 12-01)
      } else if (info) {
        body.appendChild(el('div', null, askAdmin(info)));
      }
    });
    return card;
  }

  // ---- the panel ----
  function openPanel(opts) {
    opts = opts || {};
    let tab = opts.tab !== undefined ? opts.tab : (typeof document === 'undefined' || current ? null : safeOpen());
    if (typeof document === 'undefined' || current) {
      if (tab && !tab.closed) { try { tab.close(); } catch (_) { /* ignore */ } }
      return;
    }
    let pointed = false;     // the tab was sent to the sign-in address
    let showCode = false;    // local mode: the person chose the code way
    const releaseTab = () => {
      if (tab && !pointed && !tab.closed) { try { tab.close(); } catch (_) { /* ignore */ } }
    };
    const pollMs = opts.pollMs > 0 ? opts.pollMs : POLL_MS;
    ensureStyle();
    const opener = document.activeElement || null;
    const overlay = el('div', 'cs-overlay');
    const dlg = el('div', 'cs-dialog');
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    dlg.setAttribute('aria-labelledby', 'cs-title');
    dlg.tabIndex = -1;
    const h = el('h2', null, opts.again === true ? 'Sign in to Claude again' : 'Sign in to Claude');
    h.id = 'cs-title';
    const body = el('div', 'cs-panel-body');
    dlg.appendChild(h);
    dlg.appendChild(body);
    overlay.appendChild(dlg);

    let words = Object.assign({}, TEXT);
    let attempt = null;
    let closed = false;
    let timer = null;
    let lastKey = null;
    let announced = false;   // the signed-in event goes out once per panel
    let inline = null;       // a line shown under the input (format error and the like)
    let refused = null;      // text of a 403
    let inputEl = null;
    let sending = false;

    const stateOf = () => (attempt && attempt.state) || 'idle';
    const running = () => RUNNING.has(stateOf());
    let boundId = null;      // the attempt this panel opened; /code and /cancel carry it
    let generation = 0;      // bumps when the attempt is replaced or lost: late responses are dropped

    function lostAttempt() {
      generation++;
      boundId = null;
      inline = null;
      sending = false;
      stopPolling();
      attempt = {
        state: 'failed',
        message: 'This sign-in attempt ended or was replaced. Start again.'
      };
      render();
    }

    function acceptView(a) {
      if (!a || !boundId || a.id !== boundId) {
        lostAttempt();
        return false;
      }
      apply(a);
      return true;
    }

    function stopPolling() { if (timer) { clearTimeout(timer); timer = null; } }
    function schedule() {
      stopPolling();
      if (closed || !running()) return;
      timer = setTimeout(tick, pollMs);
    }
    async function tick() {
      timer = null;
      if (closed || !boundId) return;
      const g = generation;
      const r = await call('GET', ENDPOINT);
      if (closed || g !== generation) return;
      if (r.status >= 200 && r.status < 300 && !acceptView(r.json.attempt)) return;
      schedule();
    }

    function close(opt) {
      if (closed) return;
      closed = true;
      stopPolling();
      releaseTab();
      const wasWaiting = stateOf() === 'starting' || stateOf() === 'installing' || stateOf() === 'link';
      document.removeEventListener('keydown', onKey, true);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      current = null;
      if (wasWaiting && !refused && boundId) {
        void call('POST', ENDPOINT + '/cancel', { id: boundId });
      }
      if (opener && typeof opener.focus === 'function') { try { opener.focus(); } catch { /* gone */ } }
    }
    function onKey(e) {
      if (e.key === 'Escape') { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); close(); return; }
      if (e.key === 'Tab' && dlg.querySelectorAll) {
        const f = Array.prototype.filter.call(dlg.querySelectorAll('button, a[href], input'), (n) => !n.disabled && !n.hidden);
        if (!f.length) return;
        const first = f[0], last = f[f.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || !dlg.contains(active))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (active === last || !dlg.contains(active))) { e.preventDefault(); first.focus(); }
      }
    }

    function apply(a) {
      if (a && typeof a === 'object') {
        const was = stateOf();
        attempt = a;
        if (stateOf() !== was && stateOf() !== 'link') inline = null;
      }
      render();
    }

    /** "Start again": a fresh one-click start. The old tab (never pointed) is closed, a NEW one opens inside this click. */
    function restartFromClick() {
      releaseTab();
      tab = safeOpen();
      pointed = false;
      showCode = false;
      lastKey = null;
      start();
    }
    /** "Use a code instead" with no code page yet: end this attempt, wait for the 200, then start one that uses a code.
     *  A click: the new tab opens first, before anything is awaited. */
    function useCodeFromClick() {
      const oldId = boundId;
      releaseTab();
      tab = safeOpen();
      pointed = false;
      showCode = false;
      lastKey = null;
      switchToCode(oldId);
    }
    async function switchToCode(oldId) {
      stopPolling();
      const g = ++generation;
      boundId = null;
      inline = null;
      attempt = { state: 'starting' };
      render();
      if (oldId) {
        const c = await call('POST', ENDPOINT + '/cancel', { id: oldId });
        if (closed || g !== generation) return;
        if (c.status === 403) { refused = (c.json && c.json.error) || TEXT.refused; render(); return; }
        if (c.status !== 200 && c.status !== 409) {   // (409: that attempt is already gone)
          attempt = { state: 'failed', message: TEXT.unreachable };
          render();
          return;
        }
      }
      await start({ useCode: true });
    }

    async function start(body = {}) {
      stopPolling();
      const g = ++generation;
      boundId = null;
      inline = null;
      attempt = { state: 'starting' };
      render();

      const r = await call('POST', ENDPOINT + '/start', body);
      const j = r.json || {};
      const id = j.ok === true && typeof j.id === 'string' && j.id;
      if (closed || g !== generation) {
        if (id) await call('POST', ENDPOINT + '/cancel', { id });
        return;
      }
      if (r.status === 403) {
        refused = j.error || TEXT.refused;
        render();
        return;
      }
      if (!id) {
        attempt = {
          state: 'failed',
          message: j.reason === 'busy'
            ? 'Another sign-in is in progress. Wait for it to finish.'
            : j.error || TEXT.unreachable
        };
        render();
        return;
      }
      boundId = id;
      if (acceptView(j.attempt || { id, state: 'starting' })) schedule();
    }

    async function submit() {
      if (!inputEl || sending || !boundId) return;
      const code = String(inputEl.value || '').trim();
      if (!code) return;
      const g = generation;
      const id = boundId;
      inputEl.value = '';
      sending = true;
      inline = null;
      const r = await call('POST', ENDPOINT + '/code', { code, id });
      if (closed || g !== generation) return;
      sending = false;
      if (r.status === 403) {
        refused = r.json.error || TEXT.refused;
        render();
        return;
      }
      if (r.status === 409) { lostAttempt(); return; }
      if (r.json.reason === 'format') inline = TEXT.format;
      else if (r.status < 200 || r.status >= 300) inline = TEXT.unreachable;
      lastKey = null;   // repaint even when the state is unchanged, to show the line
      if (r.json.attempt && !acceptView(r.json.attempt)) return;
      render();
      schedule();
    }

    function render() {
      if (closed) return;
      const st = stateOf();
      if (st === 'link' && !pointed && tab && !tab.closed && attempt && okLink(attempt.link)) {
        try { tab.location.href = attempt.link; pointed = true; } catch (_) { /* the fallback anchor shows */ }
      }
      const key = refused ? 'refused:' + refused : st + '|' + (attempt && attempt.link || '') + '|' + (attempt && attempt.message || '') + '|' + (inline || '') + '|' + (attempt && attempt.mode || '') + (attempt && attempt.finishesByItself === true ? 'f' : '') + (attempt && attempt.manualLink || '') + (showCode ? 'c' : '') + (tab && !tab.closed ? 't' : '-') + '|' + (opts.onResend ? 'r' : '');
      if (key === lastKey) return;
      lastKey = key;
      clear(body);
      inputEl = null;
      const actions = el('div', 'cs-actions');
      const closeBtn = button('Close', '', () => close());
      if (st !== 'starting' && st !== 'installing' && st !== 'link' && st !== 'checking') releaseTab();
      if (refused) {
        releaseTab();
        body.appendChild(el('p', 'cs-err', refused));
        if (/\bterminal\b/i.test(refused)) body.appendChild(terminalButton());   // the words name the terminal way
        actions.appendChild(closeBtn);
        body.appendChild(actions);
        return;
      }
      if (st === 'starting') {
        body.appendChild(el('p', null, 'Starting…'));
        actions.appendChild(closeBtn);
      } else if (st === 'installing') {
        body.appendChild(el('p', null, TEXT.installing));
        actions.appendChild(closeBtn);
      } else if (st === 'link') {
        const link = attempt && okLink(attempt.link) ? attempt.link : '';
        const local = !!attempt && attempt.mode === 'local' && attempt.finishesByItself === true;
        const manual = local && okLink(attempt.manualLink) ? attempt.manualLink : '';
        const linkAnchor = (label, href, cls) => {
          const a = el('a', cls || 'cs-btn cs-btn-main', label);
          a.setAttribute('href', href);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          return a;
        };
        const showAnchor = !pointed || !tab || tab.closed;
        const reopenLine = () => {
          const p = el('p', 'cs-small');
          p.appendChild(el('span', null, "Didn't open? "));
          if (link) p.appendChild(linkAnchor("Open Claude's sign-in page", link, 'cs-link'));
          return p;
        };
        if (!link) {
          body.appendChild(el('p', 'cs-err', TEXT.noLink));
        } else if (local && !showCode) {
          body.appendChild(el('p', null, pointed ? TEXT.localOpened : TEXT.localBlocked));
          body.appendChild(el('p', 'cs-small', TEXT.waiting));
          if (showAnchor) actions.appendChild(linkAnchor('Open the sign-in page', link));
          else body.appendChild(reopenLine());
          actions.appendChild(button(TEXT.useCode, 'cs-btn-link', manual ? () => { showCode = true; lastKey = null; render(); } : useCodeFromClick));
          actions.appendChild(closeBtn);
          body.appendChild(actions);
          return;
        } else if (local) {
          body.appendChild(el('p', null, TEXT.codeBlocked));
          actions.appendChild(linkAnchor(TEXT.openCodePage, manual || link, 'cs-btn cs-btn-secondary'));
          body.appendChild(actions);
        } else {
          body.appendChild(el('p', null, pointed ? TEXT.remoteOpened : TEXT.remoteBlocked));
          if (!showAnchor) body.appendChild(reopenLine());
          if (showAnchor) { actions.appendChild(linkAnchor('Open the sign-in page', link)); body.appendChild(actions); }
        }
        const codeLabel = el('label', 'cs-code-label', TEXT.codeLabel);
        codeLabel.setAttribute('for', 'cs-code');
        body.appendChild(codeLabel);
        const inp = el('input', 'cs-input');
        inp.type = 'text';
        inp.setAttribute('type', 'text');
        inp.id = 'cs-code';
        inp.setAttribute('name', 'claude-code');
        inp.setAttribute('autocomplete', 'off');
        inp.setAttribute('autocapitalize', 'off');
        inp.setAttribute('autocorrect', 'off');
        inp.setAttribute('spellcheck', 'false');
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); submit(); } });
        inputEl = inp;
        body.appendChild(inp);
        if (inline) body.appendChild(el('p', 'cs-err', inline));
        const row2 = el('div', 'cs-actions');
        const cont = button('Continue', '', submit);   // primary only while the box has text; secondary and disabled while it is empty
        const paintContinue = () => {
          const has = String(inp.value || '').trim().length > 0;
          cont.className = 'cs-btn ' + (has ? 'cs-btn-main' : 'cs-btn-secondary');
          cont.disabled = !has;
        };
        paintContinue();
        inp.addEventListener('input', paintContinue);
        row2.appendChild(cont);
        row2.appendChild(closeBtn);
        body.appendChild(row2);
        if (typeof inp.focus === 'function') { try { inp.focus(); } catch { /* not shown */ } }
        return;
      } else if (st === 'checking') {
        body.appendChild(el('p', null, words.checking));
        actions.appendChild(closeBtn);
      } else if (st === 'done') {
        body.appendChild(el('p', null, words.done));
        if (!announced) { announced = true; announceSignedIn(); }
        if (typeof opts.onResend === 'function') {
          actions.appendChild(button('Send my message again', 'cs-btn-main', () => { const f = opts.onResend; close(); try { f(); } catch { /* the page reports its own errors */ } }));
        }
        actions.appendChild(closeBtn);
      } else if (st === 'failed') {
        body.appendChild(el('p', 'cs-err', (attempt && attempt.message) || TEXT.unreachable));
        actions.appendChild(button('Start again', 'cs-btn-main', restartFromClick));
        actions.appendChild(closeBtn);
      } else {   // cancelled, idle
        body.appendChild(el('p', null, 'The sign-in was stopped.'));
        actions.appendChild(button('Start again', 'cs-btn-main', restartFromClick));
        actions.appendChild(closeBtn);
      }
      body.appendChild(actions);
    }

    current = close;
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    body.appendChild(el('p', null, 'Starting…'));
    if (typeof dlg.focus === 'function') { try { dlg.focus(); } catch { /* ignore */ } }

    (async () => {
      const info = await loadInfo(true);
      if (closed) return;
      words = wordsOf(info);
      if (!info) { attempt = { state: 'failed', message: TEXT.unreachable }; render(); return; }
      if (info.canSignIn !== true) { refused = askAdmin(info); render(); return; }
      if (info.attempt && RUNNING.has(info.attempt.state)) {
        if (typeof info.attempt.id !== 'string' || !info.attempt.id) {
          lostAttempt();
          return;
        }
        boundId = info.attempt.id;
        acceptView(info.attempt);
        schedule();
        return;
      }
      await start();
    })();
  }

  function healthButton(item) {
    if (!item || item.action !== 'claude-signin' || typeof document === 'undefined') return null;
    ensureStyle();
    return button('Sign in again', 'cs-btn-small cs-btn-main', () => openPanel({ again: true }));
  }

  /** One main-style button (same look as the notice's) appended to parent; a click runs onClick. For the "Continue" button
   *  under a reply that stopped after too many automatic continuations. Returns the button. */
  function actionButton(parent, label, onClick) {
    if (!parent || typeof document === 'undefined') return null;
    ensureStyle();
    const b = button(label, 'cs-btn-main', onClick);
    parent.appendChild(b);
    return b;
  }

  function _reset() { infoCache = null; infoPending = null; if (current) current(); current = null; }

  return { notice, openPanel, openTab: safeOpen, healthButton, terminalButton, actionButton, _reset };
});
