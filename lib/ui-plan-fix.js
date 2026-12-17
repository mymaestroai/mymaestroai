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
    keyHead: 'Keep Claude agents working on your API key until ',
    keyTail: '? Each reply is billed to the key at Anthropic\'s prices.',
    noLimit: 'You have no monthly spending limit, so nothing stops the spending but the reset.',
    setLimit: 'Set a limit',
    onTitle: 'Claude agents are working on your API key',
    closeCard: 'Close',
    keyReset: 'the plan resets',
    keyCancel: 'Cancel',
    keyGo: 'Keep them working on the key',
    keyOnHead: 'Claude agents are working on your Anthropic API key until the plan resets',
    keyOnTail: '. Each reply is billed to the key.',
    stopKey: 'Stop using the API key',
    stopText: 'Stop using the API key? Claude agents stop answering until the plan resets or you sign in with a different Claude account.',
    stopKeep: 'Keep using the key',
    stopGo: 'Stop using the key',
    keyLine: 'While the Claude plan is used up, Claude agents keep working on your Anthropic API key.',
    tryAgain: 'That did not work. Try again.',
  };
  const VIA_KEY = '/api/plan-usage/via-key';
  const STYLE = [
    '.pf-card{box-sizing:border-box;border:1px solid #d12d2d;border-radius:10px;padding:12px 14px;margin:8px 0}',
    '.pf-card.pf-card-on{border-color:rgba(127,127,127,.45)}',
    '.pf-limit{margin:0 0 6px}',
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

  // The Claude family of a claude-sdk/ model id (the same rule as lib/plan-usage familyOf), or null.
  function familyOfModel(model) {
    const id = String(model || '').replace(/^claude-sdk\//, '').replace(/\[1m\]$/i, '').replace(/^claude-/, '').toLowerCase();
    if (id === 'default') return 'opus';
    const f = /^(fable|mythos|opus|sonnet|haiku)/.exec(id);
    return f ? (f[1] === 'mythos' ? 'fable' : f[1]) : null;
  }
  /** The model picker's current-model label while Claude agents run on the API key: '<model> · API key until <when>' for a
   *  claude-sdk/ model whose plan window is used up (its family's, or the all-models one) and the key fallback is on
   *  (GET /api/plan-usage: viaKey true). '' when the usual label stays ('<model> · Subscription'). Display only. */
  function keyLabel(model, snap, now) {
    const m = String(model || '');
    if (!/^claude-sdk\//.test(m) || !snap || snap.ok !== true || snap.viaKey !== true) return '';
    const fam = familyOfModel(m);
    if (!fam) return '';
    const weekly = Array.isArray(snap.weekly) ? snap.weekly : [];
    const hit = usedUp({ weekly: weekly.filter((w) => w && typeof w === 'object' && (!w.family || w.family === fam)) });
    if (!hit) return '';
    const when = whenWords(hit.resetsAt, now);
    return m.slice('claude-sdk/'.length) + ' · API key' + (when ? ' until ' + when : '');
  }

  /** The chat header chip's words while Claude agents run on the API key: 'On your API key until <when>' for a claude-sdk/
   *  model whose plan window is used up and the key fallback is on; null otherwise (the usual chip stays). Display only. */
  function keyChipWords(model, snap, now) {
    if (!keyLabel(model, snap, now)) return null;
    const fam = familyOfModel(model);
    const weekly = Array.isArray(snap.weekly) ? snap.weekly : [];
    const hit = usedUp({ weekly: weekly.filter((w) => w && typeof w === 'object' && (!w.family || w.family === fam)) });
    const when = hit ? whenWords(hit.resetsAt, now) : '';
    return 'On your API key until ' + (when || WORDS.keyReset);
  }

  function cardWords(entry, now, viaKey) {
    const e = entry || {};
    const when = whenWords(e.resetsAt, now);
    const title = viaKey ? WORDS.onTitle : e.label && e.key !== 'seven_day' ? WORDS.title + ' for ' + e.label : WORDS.title;
    return {
      title,
      text: viaKey ? WORDS.keyOnHead + (when ? ', on ' + when : '') + WORDS.keyOnTail
        : WORDS.textHead + (when ? ', on ' + when : '') + WORDS.textTail,
      keyConfirm: WORDS.keyHead + (when || WORDS.keyReset) + WORDS.keyTail,
      memberText: WORDS.textHead + (when ? ', on ' + when : '') + '.',   // a member can do neither fix: the ask line says who can
      waitLabel: viaKey ? WORDS.closeCard : when ? WORDS.waitUntil + when : WORDS.wait,   // agents are working: nothing to wait for
    };
  }
  /** The spending-limit sentence under the key question: the true state, never a reassurance that is not there. */
  function limitWords(monthly) {
    const m = monthly || null;
    const usd = (n) => '$' + (Math.round(Number(n) * 100) / 100).toFixed(Number(n) % 1 ? 2 : 0);
    if (m && Number(m.cap) > 0) return 'Your monthly limit of ' + usd(m.cap) + ' still applies (' + usd(m.spent || 0) + ' spent so far).';
    return WORDS.noLimit;
  }

  function mount(host, env) {
    env = env || {};
    const doc = env.doc || (typeof document !== 'undefined' ? document : null);
    const doFetch = env.fetch || (typeof fetch === 'function' ? fetch.bind(root || undefined) : null);
    const nowFn = env.now || (() => Date.now());
    const openSignIn = env.openSignIn || function (opts) {
      if (root && root.ClaudeSignin && typeof root.ClaudeSignin.openPanel === 'function') root.ClaudeSignin.openPanel(opts || {});
    };
    // The sign-in tab opens inside the click, before the sign-out request is awaited.
    const openTab = env.openTab || function () {
      return root && root.ClaudeSignin && typeof root.ClaudeSignin.openTab === 'function' ? root.ClaudeSignin.openTab() : null;
    };
    const closeTab = (t) => { if (t && !t.closed && typeof t.close === 'function') { try { t.close(); } catch (_) { /* gone */ } } };
    const openKey = env.openKey || function () {
      if (root && root.location) root.location.href = '/#settings-for=OPT-0340';
    };

    let entry = null;
    let admin = false;
    let confirming = false;
    let busy = false;
    let msg = null; // { text, err }
    let gen = 0;
    let viaKey = false;
    let keySaved = false;
    let monthly = null;   // { cap, spent } from GET /api/plan-usage
    const openLimit = typeof env.openLimit === 'function' ? env.openLimit : () => { try { root.location.hash = '#settings-for=OPT-1085'; } catch (_) { /* no page */ } };
    let mode = '';   // the in-place key confirm: 'key' (start using the key) or 'stop' (stop using it)
    const SU = (root && root.hubStepUpCard) || (function () {
      try { return typeof require === 'function' ? require('./ui-step-up-card.js') : null; } catch (_) { return null; }
    })();
    const totpNow = () => {
      if (typeof env.totp === 'function') return !!env.totp();
      if (env.totp != null) return !!env.totp;
      return !!(SU && SU.totpOn && SU.totpOn(root && root.hubMe));
    };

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
    // The recommendation line of an in-place confirm: words from hubRecommend.DEFAULTS[key] ({ choice, why }); buttons = { value: button }.
    // The line goes in before `before`; the button whose value is the choice is marked. Without hubRecommend nothing is added.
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

    function close() {
      entry = null; confirming = false; msg = null; mode = '';
      clear(host);
      shown();
      if (typeof env.onClose === 'function') env.onClose();
    }

    function shown() { if (typeof env.onShown === 'function') env.onShown(!!entry); }

    function draw() { paint(); shown(); }

    // the small line on a Subscriptions host when the plan is not used up but Claude agents are set to use the key
    function paintKeyLine() {
      const box = el('div', 'pf-keyline');
      box.appendChild(el('p', 'pf-text', WORDS.keyLine));
      const row = el('div', 'pf-actions');
      row.appendChild(button(WORDS.stopKey, () => { if (!busy) { mode = mode === 'stop' ? '' : 'stop'; msg = null; draw(); } }, busy));
      box.appendChild(row);
      if (mode === 'stop') box.appendChild(modeBox());
      host.appendChild(box);
    }

    // the in-place confirm for the key: 'key' asks for the account check first, 'stop' asks nothing
    function modeBox() {
      const w = cardWords(entry, nowFn(), viaKey);
      const box = el('div', 'pf-confirm');
      box.setAttribute('role', 'group');
      const stop = mode === 'stop';
      box.appendChild(el('p', null, stop ? WORDS.stopText : w.keyConfirm));
      if (!stop) {
        const lim = el('p', 'pf-limit', limitWords(monthly));
        if (!(monthly && Number(monthly.cap) > 0)) { lim.appendChild(el('span', null, ' ')); lim.appendChild(button(WORDS.setLimit, () => { if (!busy) openLimit(); }, false)); }
        box.appendChild(lim);
      }
      let check = null;
      if (!stop && SU && typeof SU.mount === 'function') {
        const holder = el('div', 'pf-check');
        box.appendChild(holder);
        if (typeof SU.ensureStyle === 'function') SU.ensureStyle(doc);   // the shared check's own look (label above, full-width box)
        check = SU.mount(doc, holder, { totp: totpNow(), onSubmit: () => { if (!goBtn.disabled) go(); } });
      }
      const cancelBtn = button(stop ? WORDS.stopKeep : WORDS.keyCancel, () => { if (!busy) { mode = ''; msg = null; draw(); } }, false);
      const goBtn = button(stop ? WORDS.stopGo : WORDS.keyGo, () => go(), false);
      box.appendChild(cancelBtn);
      box.appendChild(goBtn);
      recBox(box, cancelBtn, stop ? 'planKeyStop' : 'planKeyStart', { keep: cancelBtn, go: goBtn });
      let line = null;
      const say = (text) => {
        if (!line) { line = el('p', 'pf-msg pf-err'); line.setAttribute('role', 'status'); box.appendChild(line); }
        line.textContent = text;
      };
      async function go() {
        if (busy) return;
        busy = true; cancelBtn.disabled = true; goBtn.disabled = true;
        let r = null;
        let j = null;
        const body = stop ? { on: false } : { on: true, ...(check ? check.read() : { password: '', code: '' }) };
        if (check) check.clear();
        try {
          r = await doFetch(VIA_KEY, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          try { j = await r.json(); } catch (_) { j = null; }
        } catch (_) { r = null; }
        busy = false; cancelBtn.disabled = false; goBtn.disabled = false;
        if (r && r.ok && j && j.ok === true) { await refresh(); return; }
        if (r && r.status === 409 && j && j.noKey) { keySaved = false; mode = ''; draw(); openKey(); return; }
        if (r && r.status === 403 && j && j.stepUp && check) {
          check.failed({ ok: false, status: 403, error: typeof j.error === 'string' && j.error ? j.error : WORDS.tryAgain, stepUp: true });
          return;
        }
        say(WORDS.tryAgain);
      }
      return box;
    }

    function paint() {
      clear(host);
      if (!entry) { if (admin && viaKey && env.subscriptions === true) paintKeyLine(); return; }
      const w = cardWords(entry, nowFn(), admin && viaKey);
      const card = el('div', admin && viaKey ? 'pf-card pf-card-on' : 'pf-card');   // agents working on the key: a plain outline, not the red one
      card.setAttribute('role', 'region');
      card.setAttribute('aria-label', w.title);
      card.appendChild(el('h3', 'pf-title', w.title));
      card.appendChild(el('p', 'pf-text', admin ? w.text : w.memberText));
      const row = el('div', 'pf-actions');
      if (admin) {
        row.appendChild(button(WORDS.different, () => { if (!busy) { confirming = true; mode = ''; msg = null; draw(); } }, busy));
        if (viaKey) row.appendChild(button(WORDS.stopKey, () => { if (!busy) { confirming = false; mode = 'stop'; msg = null; draw(); } }, busy));
        else row.appendChild(button(WORDS.useKey, () => { if (!keySaved) { openKey(); } else if (!busy) { confirming = false; mode = 'key'; msg = null; draw(); } }, busy));
      }
      row.appendChild(button(w.waitLabel, close, false));
      card.appendChild(row);
      if (!admin) card.appendChild(el('p', 'pf-ask', WORDS.askAdmin));
      if (admin && confirming) {
        const box = el('div', 'pf-confirm');
        box.setAttribute('role', 'group');
        box.appendChild(el('p', null, WORDS.confirm));
        const keepB = button(WORDS.keep, () => { if (!busy) { confirming = false; msg = null; draw(); } }, busy);
        const outB = button(WORDS.signOutAgain, signOut, busy);
        box.appendChild(keepB);
        box.appendChild(outB);
        recBox(box, keepB, 'planSignOut', { keep: keepB, go: outB });
        card.appendChild(box);
      }
      if (admin && mode) card.appendChild(modeBox());
      if (msg) {
        const m = el('p', 'pf-msg' + (msg.err ? ' pf-err' : ''), msg.text);
        m.setAttribute('role', 'status');
        card.appendChild(m);
      }
      host.appendChild(card);
    }

    async function signOut() {
      if (busy) return;
      const tab = openTab();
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
      if (!ok) { closeTab(tab); msg = { text: error || WORDS.failed, err: true }; draw(); return; }
      confirming = false; msg = null;
      draw();
      openSignIn({ tab });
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
      admin = !!(acct && acct.canSignIn === true);
      viaKey = !!(snap && snap.ok && snap.viaKey === true);
      keySaved = !!(snap && snap.ok && snap.keySaved === true);
      monthly = snap && snap.ok && snap.monthly && typeof snap.monthly === 'object' ? snap.monthly : null;
      if (!hit) { entry = null; confirming = false; msg = null; if (!viaKey || mode === 'key') mode = ''; draw(); return; }
      entry = hit;
      if (!admin) { confirming = false; mode = ''; }
      if (viaKey && mode === 'key') mode = '';
      if (!viaKey && mode === 'stop') mode = '';
      draw();
    }

    ensureStyle();
    const ready = refresh();
    return { refresh, ready };
  }

  return { usedUp, whenWords, keyLabel, keyChipWords, familyOfModel, cardWords, limitWords, mount, WORDS };
});
