/**
 * ui-claude-account.js — the "Claude account" line of Settings for an admin: signed in or out on this computer, with
 * Sign out, Sign in with a different account, Sign in, and Use the sign-in from the settings file again.
 *
 *   GET  /api/claude-signin                  { canSignIn, signedIn (true or null), tokenAside, settingsToken }
 *   POST /api/claude-signin/signout          {}   (admins only)
 *   POST /api/claude-signin/use-token        {}   (admins only)
 *
 *   mount(host, { doc, fetch, openSignIn }) -> { refresh() }
 *
 * Members (canSignIn !== true) see nothing. The confirm box opens in place, never as a popup. Every string goes in with
 * textContent, never as markup.
 * Browser: window.ClaudeAccount. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.ClaudeAccount = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  const ENDPOINT = '/api/claude-signin';
  const WORDS = {
    signedIn: 'Claude: signed in on this computer.',
    signedOut: 'Claude: signed out on this computer. Claude agents do not answer until someone signs in.',
    signOut: 'Sign out',
    different: 'Sign in with a different account',
    signIn: 'Sign in',
    useToken: 'Use the sign-in from the settings file again',
    confirm: 'Signing out stops every Claude agent on this computer until someone signs in again. The current sign-in is kept as a copy on this computer.',
    keep: 'Keep signed in',
    signOutAgain: 'Sign out and sign in again',
    working: 'Signing out…',
    workingToken: 'Switching…',
    failed: 'Signing out did not work. Try again.',
    tokenFailed: 'Using the sign-in from the settings file did not work. Try again.',
  };
  function signedInLine(a) {
    if (!a || typeof a.email !== 'string' || !a.email) return 'Claude: signed in on this computer (account name not available).';
    const extra = [a.plan, a.org].filter((x) => typeof x === 'string' && x);
    return 'Claude: signed in on this computer as ' + a.email + (extra.length ? ' (' + extra.join(', ') + ')' : '') + '.';
  }
  const STYLE = [
    '.ca-state{margin:0 0 4px}',
    '.ca-btn{font:inherit;font-size:13px;padding:6px 12px;margin:4px 8px 0 0;cursor:pointer}',
    '.ca-confirm{box-sizing:border-box;border:1px solid #d12d2d;border-radius:8px;padding:10px;margin-top:8px}',
    '.ca-confirm p{margin:0 0 6px}',
    '.ca-msg{margin:6px 0 0;font-size:13px}',
    '.ca-err{color:#d12d2d}',
  ].join('\n');

  const WATCH_MS = 4000;
  const WATCH_FOR_MS = 15 * 60 * 1000;
  /** One page-wide event when a sign-in ends signed in: the pages refresh their "For your review" list and banner. Never throws. */
  function announceSignedIn() {
    try {
      if (typeof window !== 'undefined' && window && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('mm:claude-signed-in'));
    } catch { /* a page without events just keeps its 5-minute refresh */ }
  }
  function mount(host, env) {
    env = env || {};
    const doc = env.doc || (typeof document !== 'undefined' ? document : null);
    const doFetch = env.fetch || (typeof fetch === 'function' ? fetch.bind(root || undefined) : null);
    const openPanel = env.openSignIn || function (opts) {
      if (root && root.ClaudeSignin && typeof root.ClaudeSignin.openPanel === 'function') root.ClaudeSignin.openPanel(opts || {});
    };
    // The browser tab for the sign-in page must open inside the click, before any await (a pop-up blocker allows only that).
    const openTab = env.openTab || function () {
      return root && root.ClaudeSignin && typeof root.ClaudeSignin.openTab === 'function' ? root.ClaudeSignin.openTab() : null;
    };
    const closeTab = (t) => { if (t && !t.closed && typeof t.close === 'function') { try { t.close(); } catch (_) { /* gone */ } } };
    // The sign-in panel says nothing when it is done: while it may be open, the line is read again every WATCH_MS until it
    // says signed in, the screen is gone (Settings closed) or WATCH_FOR_MS has passed.
    const setT = env.setTimeout || ((fn, ms) => { const t = setTimeout(fn, ms); if (t && typeof t.unref === 'function') t.unref(); return t; });
    let watchUntil = 0;
    const nowMs = env.now || (() => Date.now());
    function watch() {
      setT(async () => {
        if (host.isConnected === false || nowMs() > watchUntil) return;
        await refresh();
        if (body && body.signedIn === true) { announceSignedIn(); return; }   // first seen signed in: the loop ends, so once
        watch();
      }, WATCH_MS);
    }
    function openSignIn(tab) { if (tab !== undefined) openPanel({ tab }); else openPanel(); watchUntil = nowMs() + WATCH_FOR_MS; watch(); }
    let body = null;        // the last GET answer
    let confirming = null;  // null | 'out' | 'again'
    let busy = false;
    let msg = null;         // { text, err }
    let gen = 0;

    function ensureStyle() {
      if (!doc || (doc.querySelector && doc.querySelector('#ca-style'))) return;
      const st = doc.createElement('style');
      st.id = 'ca-style';
      st.textContent = STYLE;
      (doc.head || doc.body).appendChild(st);
    }
    function el(tag, cls, text) {
      const e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = String(text);
      return e;
    }
    function button(label, onClick, disabled) {
      const b = el('button', 'ca-btn', label);
      b.type = 'button';
      b.setAttribute('type', 'button');
      b.disabled = !!disabled;
      b.addEventListener('click', onClick);
      return b;
    }
    const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };
    // The recommendation line of the confirm: words from hubRecommend.DEFAULTS[key] ({ choice, why }); buttons = { value: button }.
    function recBox(box, before, key, buttons) {
      try {
        const R = (root && root.hubRecommend) || (typeof hubRecommend !== 'undefined' ? hubRecommend : null);
        const w = R && R.DEFAULTS && R.DEFAULTS[key];
        if (!w || !buttons[w.choice]) return;
        const list = [];
        for (const k of Object.keys(buttons)) { buttons[k].setAttribute('data-label', k); list.push(buttons[k]); }
        const rec = { choice: w.choice, label: buttons[w.choice].textContent, why: w.why };
        box.insertBefore(R.el(rec, doc), before || null);
        R.mark(list, rec);
      } catch (_) { /* the box works without the line */ }
    }

    function draw() {
      clear(host);
      if (!body || body.canSignIn !== true) return;
      const signedIn = body.signedIn === true;
      host.appendChild(el('p', 'ca-state', signedIn ? signedInLine(body.account) : WORDS.signedOut));
      const row = el('div', 'ca-actions');
      if (signedIn) {
        row.appendChild(button(WORDS.signOut, () => { if (!busy) { confirming = 'out'; msg = null; draw(); } }, busy));
        { const dBtn = button(WORDS.different, () => { if (!busy) { confirming = 'again'; msg = null; draw(); } }, busy); dBtn.className = 'ca-btn ca-different'; row.appendChild(dBtn); }   // ca-different: the page hides it while the plan card shows the same choice
      } else {
        row.appendChild(button(WORDS.signIn, () => { openSignIn(); }, busy));
      }
      if (body.settingsToken && body.tokenAside) row.appendChild(button(WORDS.useToken, useToken, busy));
      host.appendChild(row);
      if (confirming && signedIn) {
        const box = el('div', 'ca-confirm');
        box.setAttribute('role', 'group');
        box.appendChild(el('p', null, WORDS.confirm));
        const keepB = button(WORDS.keep, () => { if (!busy) { confirming = null; msg = null; draw(); } }, busy);
        const outB = button(confirming === 'again' ? WORDS.signOutAgain : WORDS.signOut, signOut, busy);
        box.appendChild(keepB);
        box.appendChild(outB);
        recBox(box, keepB, 'claudeSignOut', { keep: keepB, go: outB });
        host.appendChild(box);
      }
      if (msg) {
        const m = el('p', 'ca-msg' + (msg.err ? ' ca-err' : ''), msg.text);
        m.setAttribute('role', 'status');
        host.appendChild(m);
      }
    }

    async function post(path) {
      const r = await doFetch(ENDPOINT + path, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      let j = null;
      try { j = await r.json(); } catch (_) { j = null; }
      return { ok: !!r.ok, error: j && typeof j.error === 'string' && j.error ? j.error : '' };
    }

    async function signOut() {
      if (busy) return;
      const again = confirming === 'again';
      const tab = again ? openTab() : undefined;
      busy = true; msg = { text: WORDS.working, err: false }; draw();
      let res;
      try { res = await post('/signout'); } catch (_) { res = { ok: false, error: '' }; }
      busy = false;
      if (!res.ok) { closeTab(tab); msg = { text: res.error || WORDS.failed, err: true }; draw(); return; }
      confirming = null; msg = null;
      await refresh();
      if (again) openSignIn(tab); else closeTab(tab);
    }

    async function useToken() {
      if (busy) return;
      busy = true; msg = { text: WORDS.workingToken, err: false }; draw();
      let res;
      try { res = await post('/use-token'); } catch (_) { res = { ok: false, error: '' }; }
      busy = false;
      if (!res.ok) { msg = { text: res.error || WORDS.tokenFailed, err: true }; draw(); return; }
      msg = null;
      await refresh();
    }

    async function refresh() {
      const mine = ++gen;
      let j = null;
      try {
        const r = await doFetch(ENDPOINT, { credentials: 'include' });
        if (r && r.ok) j = await r.json();
      } catch (_) { j = null; }
      if (mine !== gen) return;
      body = j && typeof j === 'object' ? j : null;
      if (!body || body.canSignIn !== true) confirming = null;
      draw();
    }

    ensureStyle();
    const first = refresh();
    return { refresh, ready: first };
  }

  return { mount, WORDS };
});
