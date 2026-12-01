/**
 * ui-plan-fix.js — a card shown when the Claude plan is used up: sign in with a different account, use an API key
 * instead, or wait.
 *
 *   GET  /api/plan-usage                   { ok, weekly:[{key,label,family,utilization,resetsAt,rejected,extraUsage}], ... }
 *   GET  /api/claude-signin                { canSignIn, ... }   (admin or not)
 *   POST /api/claude-signin/signout        {}   (admins only)
 *
 *   mount(host, { doc, fetch, openSignIn, openKey, now, onClose }) -> { refresh(), ready }
 *
 * The confirm box opens in place, never as a popup. Every string goes in with textContent, never as markup.
 * Browser: window.PlanFix. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.PlanFix = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  const USAGE = '/api/plan-usage';
  const ACCOUNT = '/api/claude-signin';
  const WORDS = {
    title: 'Your Claude plan is used up',
    textHead: 'Claude agents on this plan cannot answer until it resets',
    textTail: '. You can sign in with a different Claude account, use an Anthropic API key instead (billed per use), or wait.',
    different: 'Sign in with a different Claude account',
    useKey: 'Use an API key instead',
    wait: 'Wait',
    waitUntil: 'Wait until ',
    confirm: 'This only helps if you have another Claude account with its own paid plan. Signing out stops every Claude agent on this computer until you sign in again. The current sign-in is kept as a copy on this computer.',
    keep: 'Keep this account',
    signOutAgain: 'Sign out and use another account',
    working: 'Signing out…',
    failed: 'Signing out did not work. Try again.',
    askAdmin: 'Ask the person who runs your Maestro to sign in with a different account or add an API key.',
  };
  const STYLE = [
    '.pf-card{box-sizing:border-box;border:1px solid #d12d2d;border-radius:10px;padding:12px 14px;margin:8px 0}',
    '.pf-title{margin:0 0 6px;font-size:15px}',
    '.pf-text{margin:0 0 4px}',
    '.pf-btn{font:inherit;font-size:13px;padding:6px 12px;margin:6px 8px 0 0;cursor:pointer}',
    '.pf-confirm{border-top:1px solid rgba(127,127,127,.3);margin-top:10px;padding-top:8px}',
    '.pf-confirm p{margin:0 0 6px}',
    '.pf-msg{margin:6px 0 0;font-size:13px}',
    '.pf-err{color:#d12d2d}',
  ].join('\n');

  function usedUp(snap) {
    const weekly = snap && Array.isArray(snap.weekly) ? snap.weekly : [];
    const hit = weekly.filter((w) => w && typeof w === 'object' && !w.extraUsage
      && (w.rejected === true || (typeof w.utilization === 'number' && w.utilization >= 100)));
    if (!hit.length) return null;
    return hit.find((w) => w.key === 'seven_day') || hit[0];
  }

  function whenWords(resetsAt, now) { // eslint-disable-line no-unused-vars
    if (resetsAt == null || resetsAt === '') return '';
    const d = new Date(resetsAt);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }).replace(',', '');
    } catch (_) { return ''; }
  }

  function cardWords(entry, now) {
    const e = entry || {};
    const when = whenWords(e.resetsAt, now);
    const title = e.label && e.key !== 'seven_day' ? WORDS.title + ' for ' + e.label : WORDS.title;
    return {
      title,
      text: WORDS.textHead + (when ? ', on ' + when : '') + WORDS.textTail,
      memberText: WORDS.textHead + (when ? ', on ' + when : '') + '.',   // a member can do neither fix: the ask line says who can
      waitLabel: when ? WORDS.waitUntil + when : WORDS.wait,
    };
  }

  function mount(host, env) {
    env = env || {};
    const doc = env.doc || (typeof document !== 'undefined' ? document : null);
    const doFetch = env.fetch || (typeof fetch === 'function' ? fetch.bind(root || undefined) : null);
    const nowFn = env.now || (() => Date.now());
    const openSignIn = env.openSignIn || function () {
      if (root && root.ClaudeSignin && typeof root.ClaudeSignin.openPanel === 'function') root.ClaudeSignin.openPanel({});
    };
    const openKey = env.openKey || function () {
      if (root && root.location) root.location.href = '/#settings-for=OPT-0340';
    };

    let entry = null;
    let admin = false;
    let confirming = false;
    let busy = false;
    let msg = null; // { text, err }
    let gen = 0;

    function ensureStyle() {
      if (!doc || (doc.querySelector && doc.querySelector('#pf-style'))) return;
      const st = doc.createElement('style');
      st.id = 'pf-style';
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
      const b = el('button', 'pf-btn', label);
      b.type = 'button';
      b.setAttribute('type', 'button');
      b.disabled = !!disabled;
      b.addEventListener('click', onClick);
      return b;
    }
    const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };

    function close() {
      entry = null; confirming = false; msg = null;
      clear(host);
      if (typeof env.onClose === 'function') env.onClose();
    }

    function draw() {
      clear(host);
      if (!entry) return;
      const w = cardWords(entry, nowFn());
      const card = el('div', 'pf-card');
      card.setAttribute('role', 'region');
      card.setAttribute('aria-label', w.title);
      card.appendChild(el('h3', 'pf-title', w.title));
      card.appendChild(el('p', 'pf-text', admin ? w.text : w.memberText));
      const row = el('div', 'pf-actions');
      if (admin) {
        row.appendChild(button(WORDS.different, () => { if (!busy) { confirming = true; msg = null; draw(); } }, busy));
        row.appendChild(button(WORDS.useKey, () => { openKey(); }, busy));
      }
      row.appendChild(button(w.waitLabel, close, false));
      card.appendChild(row);
      if (!admin) card.appendChild(el('p', 'pf-ask', WORDS.askAdmin));
      if (admin && confirming) {
        const box = el('div', 'pf-confirm');
        box.setAttribute('role', 'group');
        box.appendChild(el('p', null, WORDS.confirm));
        box.appendChild(button(WORDS.keep, () => { if (!busy) { confirming = false; msg = null; draw(); } }, busy));
        box.appendChild(button(WORDS.signOutAgain, signOut, busy));
        card.appendChild(box);
      }
      if (msg) {
        const m = el('p', 'pf-msg' + (msg.err ? ' pf-err' : ''), msg.text);
        m.setAttribute('role', 'status');
        card.appendChild(m);
      }
      host.appendChild(card);
    }

    async function signOut() {
      if (busy) return;
      busy = true; msg = { text: WORDS.working, err: false }; draw();
      let ok = false;
      let error = '';
      try {
        const r = await doFetch(ACCOUNT + '/signout', {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        let j = null;
        try { j = await r.json(); } catch (_) { j = null; }
        ok = !!r.ok;
        error = j && typeof j.error === 'string' ? j.error : '';
      } catch (_) { ok = false; }
      busy = false;
      if (!ok) { msg = { text: error || WORDS.failed, err: true }; draw(); return; }
      confirming = false; msg = null;
      draw();
      openSignIn();
    }

    async function getJson(url) {
      try {
        const r = await doFetch(url, { credentials: 'include' });
        if (r && r.ok) return await r.json();
      } catch (_) { /* nothing */ }
      return null;
    }

    async function refresh() {
      const mine = ++gen;
      const [snap, acct] = await Promise.all([getJson(USAGE), getJson(ACCOUNT)]);
      if (mine !== gen) return;
      const hit = snap && snap.ok ? usedUp(snap) : null;
      if (!hit) { entry = null; confirming = false; msg = null; draw(); return; }
      entry = hit;
      admin = !!(acct && acct.canSignIn === true);
      if (!admin) confirming = false;
      draw();
    }

    ensureStyle();
    const ready = refresh();
    return { refresh, ready };
  }

  return { usedUp, whenWords, cardWords, mount, WORDS };
});
