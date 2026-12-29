/**
 * ui-team-card.js — the one-time "Set up your team" card (shared by index.html and mobile.html).
 *
 * An install that existed before the starter team is offered it here, never added without a tap. On load the page asks
 * GET /api/team/card (admin only: a member's 403, a signed-out 401 or "show: false" shows nothing at all). The card is
 * fixed at the bottom right on wide screens and a bottom sheet on narrow ones. "Create these agents" sends
 * POST /api/welcome/team with the roles and models shown (`expect`); "Not now" records the answer; the x only closes it for
 * this page load. Everything that comes from the server goes in as text nodes, never as markup.
 *
 * Browser: window.TeamCard (starts itself). Node (tests): module.exports (does not start itself; call start()).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else if (typeof document !== 'undefined' && typeof fetch === 'function') api.autostart();
  if (root) root.TeamCard = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const JOBS = { challenger: 'Checks important work and finds what is wrong', scout: 'Lookups, searches and summaries', builder: 'Coding and multi-step work', researcher: 'Research and writing' };
  const INTRO = 'Your lead agent can work with a small team: a Challenger that checks important work, and helpers on cheaper models for the volume. Nothing is added unless you choose it.';
  const CHANGED = 'The team changed since it was shown. Check it, then press Create these agents.';
  const CSS = [
    '#team-card { position: fixed; right: 16px; bottom: 16px; width: 380px; max-height: 80vh; overflow-y: auto; z-index: 900; box-sizing: border-box; padding: 14px 16px; border-radius: 12px; border: 1px solid var(--border); background: var(--bg-card, #1a1a19); color: var(--text); box-shadow: 0 6px 24px rgba(0,0,0,.35); font-size: 14px; }',
    '@media (max-width: 520px) { #team-card { left: 0; right: 0; bottom: 0; width: auto; max-height: 70vh; border-radius: 14px 14px 0 0; z-index: 18; } }',
    // the phone page (mobile.html) only: the folded bar and the open card stay below every sheet and full-screen page
    // there (.rsn-sheet/.tsn-sheet/#voice-sheet 25, #approval-sheet 28, #toast 30, #plus-sheet 31, .voice-hint 32,
    // #voice-panel 30, #settings-sheet 40, .ac-panel 60, .st-help-panel 100, the <dialog>s top layer) and above nothing
    // else on that page (#menu 20, #for-you.fy-over 15 stay above it). The desktop index.html keeps the 900 above.
    '#team-card .tc-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
    '#team-card .tc-title { font-weight: 600; font-size: 15px; }',
    '#team-card .tc-x { background: none; border: none; color: var(--text-dim); font-size: 18px; cursor: pointer; padding: 2px 6px; }',
    '#team-card .tc-intro { margin-top: 6px; color: var(--text-dim); font-size: 13px; }',
    '#team-card .tc-row { display: flex; gap: 10px; align-items: flex-start; margin-top: 10px; }',
    '#team-card .tc-ico { flex: none; width: 22px; text-align: center; }',
    '#team-card .tc-nm { font-weight: 600; } #team-card .tc-job { color: var(--text-dim); font-size: 13px; }',
    '#team-card .tc-mdl { font-size: 12px; color: var(--text-dim); margin-top: 2px; word-break: break-all; }',
    '#team-card .tc-pay.tc-per-use { color: var(--warning); font-weight: 600; }',
    '#team-card .tc-note, #team-card .tc-why { font-size: 12px; color: var(--text-dim); margin-top: 2px; }',
    '#team-card .tc-msg { margin-top: 10px; font-size: 13px; color: var(--text-dim); }',
    '#team-card .tc-btns { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }',
    '#team-card button.tc-go { background: var(--accent-fill); color: var(--on-accent, #fff); border: none; border-radius: 8px; padding: 8px 14px; cursor: pointer; }',
    '#team-card button.tc-go:hover { background: var(--accent-fill-hover); }',
    '#team-card button.tc-later { background: none; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 14px; cursor: pointer; }',
    '#team-card button:disabled { opacity: .6; cursor: default; }',
    '#team-card a { color: var(--accent); }',
    '#team-card .tc-foldrow { display: none; align-items: center; }',
    '#team-card .tc-fold { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; width: 100%; min-height: 44px; padding: 0 10px; background: none; border: none; color: var(--text); font-size: 13px; line-height: 1.4; text-align: left; white-space: nowrap; overflow: hidden; cursor: pointer; }',
    '#team-card .tc-fold-more { flex: none; color: var(--accent-hover, var(--accent)); text-decoration: underline; }',
    // the folded line's x: a 36 x 36 tap area (44 x 44 on the phone), a gap from "Tap to open"
    '#team-card .tc-foldrow .tc-x { flex: none; min-width: 36px; min-height: 36px; margin-left: 8px; display: inline-flex; align-items: center; justify-content: center; }',
    '@media (max-width: 520px) { #team-card .tc-foldrow .tc-x { min-width: 44px; min-height: 44px; } }',
    '#team-card.tc-folded { padding: 0; overflow: hidden !important; }',
    '#team-card.tc-folded > :not(.tc-foldrow) { display: none; }',
    '#team-card.tc-folded > .tc-foldrow { display: flex; }',
    // while the OPEN card is up, the message list ends with a spacer as high as the card (var --tc-pad, set by padMessages): no message text sits under it
    'html.tc-open .messages::after, html.tc-open #messages::after { content: ""; display: block; flex: none; height: var(--tc-pad, 0px); }',
  ].join('\n');

  const st = { plan: null, card: null, rows: null, msg: null, go: null, later: null, busy: false, done: false, closed: false, unfolded: false };

  function tEl(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function modelPart(id) { const s = String(id || ''); const i = s.indexOf('/'); return i >= 0 ? s.slice(i + 1) : s; }
  function payText(e) { return e.perUse ? 'billed per use' : (e.tier === 'local' || String(e.route || '').toLowerCase() === 'local') ? 'local' : 'subscription'; }
  function modelLine(e) { const m = tEl('div', 'tc-mdl', modelPart(e.model) + ' · '); m.appendChild(tEl('span', e.perUse ? 'tc-pay tc-per-use' : 'tc-pay', payText(e))); return m; }
  function skipReason(e) {
    if (e.reason === 'name taken') return `You already have an agent called ${e.display}: it is kept as it is`;
    if (e.reason === 'created before') return 'Already set up';
    if (e.reason === 'interrupted') return 'An earlier setup of this agent stopped halfway: add it yourself if you want it';
    if (e.reason === 'no model') return e.note || 'No suitable model is connected for this one yet';
    return e.error || e.reason || 'Not created';
  }
  function row(e, extra) {
    const r = tEl('div', 'tc-row'); r.appendChild(tEl('span', 'tc-ico', e.icon || ''));
    const body = tEl('div'); const head = tEl('div');
    head.appendChild(tEl('span', 'tc-nm', e.display || e.name));
    head.appendChild(document.createTextNode(' '));
    head.appendChild(tEl('span', 'tc-job', JOBS[e.role] || ''));
    body.appendChild(head);
    if (extra) body.appendChild(extra);
    else if (e.action === 'create') {
      body.appendChild(modelLine(e));
      if (e.note) body.appendChild(tEl('div', 'tc-note', e.note));
    } else body.appendChild(tEl('div', 'tc-why', skipReason(e)));
    r.appendChild(body); return r;
  }
  const toCreate = () => (st.plan || []).filter((e) => e.action === 'create');

  async function call(method, url, body) {
    try {
      const init = { method, headers: { 'Content-Type': 'application/json' } };
      if (body !== undefined) init.body = JSON.stringify(body);
      const res = await fetch(url, init);
      let data = null; try { data = await res.json(); } catch { data = null; }
      return { status: res.status, body: data };
    } catch { return { status: 0, body: null }; }
  }

  function setBusy(b) { st.busy = b; if (st.go) st.go.disabled = b; if (st.later) st.later.disabled = b; }
  /**
   * Where the card goes so it never covers the message box: its bottom edge 12px above the composer's top, its height capped to
   * the room between the top limit and that edge. Pure. No composer (null, NaN) gives null: the card keeps its CSS place.
   */
  const NOTICE_IDS = ['hub-phone-layout-notice', 'hub-theme-notice', 'hub-review-banner', 'mm-2fa-reminder'];   // the stack app.js layoutBanners lays out
  const MIN_ROOM = 120;   // below this the card is not usable (no room for its title, a row and its buttons)
  function cardPlacement(o) {
    const top = o && o.composerTop, vh = Number(o && o.viewportHeight), lim = Math.max(0, Number(o && o.topLimit) || 0);
    if (top === null || top === undefined || !Number.isFinite(Number(top)) || !Number.isFinite(vh)) return null;
    const gap = o && Number.isFinite(Number(o.gap)) && Number(o.gap) >= 0 ? Number(o.gap) : 12;   // the space between the card and the composer: 12, or 0 for the folded line on the phone
    const bottom = Math.max(gap, Math.round(vh - Number(top) + gap));
    return { bottom, maxHeight: Math.max(0, Math.floor(vh - bottom - lim)) };
  }
  /** The composer of this page: #composer on the phone page, .input-area on the desktop page (the highest drawn one; null when none is drawn). */
  function findComposer() {
    try {
      // the desktop page has one .input-area per chat panel (the hidden panels have no height): take a drawn one, the highest if several
      const list = [];
      const phone = document.getElementById && document.getElementById('composer');
      if (phone) list.push(phone);
      if (document.querySelectorAll) list.push(...Array.from(document.querySelectorAll('.input-area')));
      let best = null, bestTop = Infinity;
      for (const c of list) {
        if (!c || !c.getBoundingClientRect) continue;
        const r = c.getBoundingClientRect();
        if (r && r.height > 0 && (best === null || r.top < bestTop)) { best = c; bestTop = r.top; }   // the highest drawn composer: above it, none is covered
      }
      return best;
    } catch { return null; }
  }
  const FIT_MIN = 300;   // the narrowest the open card gets to sit beside the chat
  function placeTeamCard() {
    const card = st.card; if (!card || !card.style) return;
    const c = findComposer();
    let p = null, flush = null, phoneComposer = false;
    if (c) {
      // position: fixed measures bottom from the layout viewport (innerHeight), and getBoundingClientRect uses the same frame;
      // the visual viewport (the phone keyboard, a pinch zoom) only moves the top limit: the card never starts above what is visible
      const vv = typeof window !== 'undefined' ? window.visualViewport : null;
      let banner = 0;
      try { banner = parseFloat(document.documentElement.style.getPropertyValue('--banner-h')) || 0; } catch { banner = 0; }
      // the notices fixed at the top (z-index far above the card) are measured as drawn: --banner-h is only the last layout's sum
      // and can lag a bar that grew (a wrapped line, a button added); the card's top limit is never above their bottom edge
      for (const id of NOTICE_IDS) {
        try { const n = document.getElementById(id), r = n && n.getBoundingClientRect && n.getBoundingClientRect(); if (r && r.height > 0 && Number.isFinite(r.bottom)) banner = Math.max(banner, r.bottom); } catch { /* not drawn */ }
      }
      const visTop = vv ? Math.max(0, vv.offsetTop || 0) : 0;
      // the phone chat's header (back, the agent's name) stays visible above the card
      let head = 0;
      try { const h = document.getElementById('chat-head'), r = h && h.getBoundingClientRect(); if (r && r.height > 0) head = Math.max(0, r.bottom - 8); } catch { head = 0; }
      const placeArgs = { composerTop: c.getBoundingClientRect().top, viewportHeight: window.innerHeight, topLimit: Math.max(banner, visTop, head) + 8 };
      p = cardPlacement(placeArgs);
      phoneComposer = c.id === 'composer';
      // the folded line on the phone sits flush on the message box (no 12px gap, keyboard up or down): decided below once the fold is known
      placeArgs.gap = 0; flush = cardPlacement(placeArgs);
    }
    // one at a time: while another question is on screen the card waits (the next tick shows it again)
    const hide = (p && p.maxHeight < MIN_ROOM) || questionShowing(card);
    // a narrow window (under NARROW px) or little room: one line (Set up your team  Tap to open) until the person unfolds it
    const narrow = typeof window !== 'undefined' && Number.isFinite(Number(window.innerWidth)) && Number(window.innerWidth) < NARROW;
    const folded = !st.unfolded && (narrow || (!!p && p.maxHeight < FULL_ROOM));
    setFolded(card, folded);
    if (p && folded && phoneComposer && flush) p = flush;
    if (!p) { card.style.bottom = ''; card.style.maxHeight = ''; }
    else { card.style.bottom = p.bottom + 'px'; card.style.maxHeight = p.maxHeight + 'px'; card.style.overflowY = 'auto'; }
    // too little room above the message box (the phone keyboard up in landscape): the card steps aside until there is room again
    card.style.visibility = hide ? 'hidden' : '';
    if (hide) card.setAttribute && card.setAttribute('aria-hidden', 'true'); else card.removeAttribute && card.removeAttribute('aria-hidden');
    fitBesideChat(card, !!p && !folded && !hide);
    // the open card: its height plus the gap; the folded line on the phone (flush on the message box): its own height, so the
    // last lines of the chat scroll clear of it, keyboard up or down; the folded desktop line keeps no spacer
    padMessages(!p || hide ? 0 : !folded ? cardHeight(card) + 12 : phoneComposer ? cardHeight(card) : 0);
  }
  /**
   * The open card beside the chat, not over it: when the room right of the chat column (its widest item) is at least FIT_MIN px,
   * the card narrows to that room (never wider than its usual 380); with less room it keeps its width and the end spacer applies.
   */
  function fitBesideChat(card, open) {
    try {
      const vw = Number(window.innerWidth);
      if (!open || !(vw > 520)) { if (card.style.width) card.style.width = ''; return; }
      const lists = Array.from(document.querySelectorAll('.messages, #messages')).filter((m) => { const r = m.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      let right = 0;
      for (const m of lists) { const kids = Array.from(m.children).slice(-200); for (const k of kids) { const r = k.getBoundingClientRect(); if (r.width > 0 && r.height > 0) right = Math.max(right, r.right); } }
      const room = Math.floor(vw - 16 - right - 12);
      const w = right > 0 && room >= FIT_MIN ? Math.min(380, room) + 'px' : '';
      if (card.style.width !== w) card.style.width = w;
    } catch { /* no layout: the usual width */ }
  }
  function cardHeight(card) {
    try { const r = card.getBoundingClientRect(); return r && Number.isFinite(r.height) ? Math.ceil(r.height) : 0; } catch { return 0; }
  }
  /**
   * The open card floats over the chat: the message list gets a spacer at its end as high as the card plus its gap to the message box
   * (html.tc-open, --tc-pad), so the last lines scroll clear of it. 0 (the card closed, folded or hidden) takes the spacer away.
   * A list that was scrolled to its end stays at its end.
   */
  function padMessages(px) {
    try {
      const de = document.documentElement; if (!de || !de.style) return;
      const lists = document.querySelectorAll ? Array.from(document.querySelectorAll('.messages, #messages')) : [];
      // the spacer is a flex item: the list's own gap (8 px on the phone, 28 in Simple) already stands above it, so it is taken off
      let gap = 0;
      try { const vis = lists.find((m) => { const r = m.getBoundingClientRect && m.getBoundingClientRect(); return r && r.height > 0; }); if (vis) gap = parseFloat(getComputedStyle(vis).rowGap) || 0; } catch { gap = 0; }
      if (px > 0) px = Math.max(1, Math.round(px - gap));
      const now = parseFloat(de.style.getPropertyValue('--tc-pad')) || 0;
      if (px === now && (px > 0) === (de.classList && de.classList.contains && de.classList.contains('tc-open'))) return;
      const sc = lists.map((m) => scroller(m));
      const atEnd = sc.map((e) => !!e && e.scrollHeight - e.scrollTop - e.clientHeight <= 24);
      if (px > 0) { de.style.setProperty('--tc-pad', px + 'px'); de.classList.add('tc-open'); }
      else { de.style.removeProperty('--tc-pad'); de.classList.remove('tc-open'); }
      sc.forEach((e, i) => { if (e && atEnd[i]) e.scrollTop = e.scrollHeight; });
    } catch { /* no layout: nothing to pad */ }
  }
  function scroller(el) {
    for (let e = el; e && e.nodeType === 1; e = e.parentNode) {
      try { const o = getComputedStyle(e).overflowY; if (o === 'auto' || o === 'scroll') return e; } catch { return null; }
    }
    return null;
  }
  const FULL_ROOM = 360;  // below this (and from MIN_ROOM up) the card folds to one line
  const NARROW = 1000;    // a window narrower than this (px) starts the card folded, whatever the room
  /** True when another question (the lead's team suggestion, a question dialog) is drawn on this page, outside the team card. */
  function questionShowing(card) {
    try {
      if (typeof document === 'undefined' || !document.querySelectorAll) return false;
      for (const q of Array.from(document.querySelectorAll('.team-offer-card, .question-modal, .question'))) {
        if (!q || !q.getBoundingClientRect || (card && card.contains && card.contains(q))) continue;
        const r = q.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) return true;
      }
    } catch { return false; }
    return false;
  }
  function setFolded(card, on) {
    if (card.classList && card.classList.toggle) card.classList.toggle('tc-folded', !!on);
  }
  function watchPlace() {
    if (st.unwatch || typeof window === 'undefined' || !window.addEventListener) return;
    const on = () => placeTeamCard();
    const vv = window.visualViewport;
    window.addEventListener('resize', on);
    if (vv && vv.addEventListener) { vv.addEventListener('resize', on); vv.addEventListener('scroll', on); }
    let ro = null;
    const c = findComposer();
    if (c && typeof ResizeObserver === 'function') { try { ro = new ResizeObserver(on); ro.observe(c); } catch { ro = null; } }
    // a screen change (the phone opens a chat), another chat panel or a message box that grows while typing resizes no window:
    // while the card is open (a one-time card) it is placed again a few times a second, a few rectangle reads each time
    const tick = setInterval(on, 400);
    st.unwatch = () => {
      window.removeEventListener('resize', on);
      if (vv && vv.removeEventListener) { vv.removeEventListener('resize', on); vv.removeEventListener('scroll', on); }
      if (ro) ro.disconnect();
      clearInterval(tick);
      st.unwatch = null;
    };
  }
  function close() { padMessages(0); st.closed = true; st.unfolded = false; if (st.unwatch) st.unwatch(); if (st.card && st.card.parentNode) st.card.parentNode.removeChild(st.card); st.card = null; }

  function render() {
    if (!st.card) return;
    st.rows.replaceChildren();
    for (const e of st.plan || []) st.rows.appendChild(row(e));
    const any = !st.done && toCreate().length > 0;
    st.go.hidden = !any; st.later.hidden = st.done;
    if (st.rec) st.rec.hidden = !any;   // the suggestion goes with the button it points at
  }

  function build() {
    const style = tEl('style', '', CSS);
    const card = tEl('div'); card.id = 'team-card'; card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', 'Set up your team');
    card.appendChild(style);
    const mkX = () => { const b = tEl('button', 'tc-x', '×'); b.type = 'button'; b.setAttribute('aria-label', 'Close'); b.addEventListener('click', close); return b; };
    // the folded card: one line that opens the full card, with the close x at the right (hidden while the card is open)
    const foldRow = tEl('div', 'tc-foldrow');
    const fold = tEl('button', 'tc-fold'); fold.type = 'button';
    fold.appendChild(document.createTextNode('Set up your team ')); fold.appendChild(tEl('span', 'tc-fold-more', 'Tap to open'));
    fold.addEventListener('click', () => { st.unfolded = true; placeTeamCard(); });
    foldRow.appendChild(fold); foldRow.appendChild(mkX()); card.appendChild(foldRow);
    const head = tEl('div', 'tc-head'); head.appendChild(tEl('span', 'tc-title', 'Set up your team'));
    head.appendChild(mkX()); card.appendChild(head);
    card.appendChild(tEl('div', 'tc-intro', INTRO));
    st.rows = tEl('div'); card.appendChild(st.rows);
    st.msg = tEl('div', 'tc-msg'); card.appendChild(st.msg);
    const btns = tEl('div', 'tc-btns');
    st.go = tEl('button', 'tc-go', 'Create these agents'); st.go.type = 'button'; st.go.addEventListener('click', () => { create(); });
    st.later = tEl('button', 'tc-later', 'Not now'); st.later.type = 'button'; st.later.addEventListener('click', () => { notNow(); });
    btns.appendChild(st.go); btns.appendChild(st.later); card.appendChild(btns);
    // the hub's suggestion: create the team (one plain line under the card's text, the button marked); not drawn where the page does not load it
    if (typeof hubRecommend !== 'undefined') {
      const rec = { choice: 'Create these agents', label: 'Create these agents', why: hubRecommend.DEFAULTS.teamCard.why };
      const line = hubRecommend.el(rec, document);
      if (line) { card.insertBefore(line, st.rows); st.rec = line; }
      hubRecommend.mark([st.go, st.later], rec);
    }
    st.card = card;
    (document.body || document.documentElement).appendChild(card);
    placeTeamCard(); watchPlace();
  }

  /** Ask the hub; show the card only when it says so. Never throws; a non-200 answer (a member's 403) shows nothing. */
  async function start() {
    let again = false;
    try { again = /(^|[?&])team=setup(&|$)/.test(String(location.search || '')); } catch { again = false; }
    const r = await call('GET', '/api/team/card' + (again ? '?again=1' : ''));
    if (r.status !== 200 || !r.body || r.body.show !== true || !Array.isArray(r.body.plan)) return false;
    st.plan = r.body.plan; st.done = false; st.closed = false;
    if (!st.card) build();
    st.msg.textContent = '';
    render();
    return true;
  }

  async function create() {
    if (st.busy || st.done || !st.card) return;
    const shown = toCreate();
    if (!shown.length) return;
    setBusy(true);
    try {
      const r = await call('POST', '/api/welcome/team', { expect: shown.map((e) => ({ role: e.role, model: e.model })) });
      if (!st.card) return;
      if (r.status === 409 && r.body && r.body.changed && Array.isArray(r.body.plan)) {
        st.plan = r.body.plan; render(); st.msg.textContent = CHANGED; return;
      }
      if (r.status !== 200 || !r.body || !Array.isArray(r.body.created)) { st.msg.textContent = 'The team could not be created just now. Press Create these agents to try again.'; return; }
      const failed = (r.body.skipped || []).filter((e) => e.reason === 'failed');
      if (!r.body.created.length && failed.length) { st.msg.textContent = `The team could not be created: ${failed[0].error || 'an error'}. Press Create these agents to try again.`; return; }
      st.done = true; st.msg.textContent = '';
      st.rows.replaceChildren();
      // In the plan's order (the role order), created and skipped alike.
      const order = (e) => { const i = (st.plan || []).findIndex((p) => p.role === e.role); return i < 0 ? 99 : i; };
      r.body.created.sort((a, b) => order(a) - order(b));
      if (Array.isArray(r.body.skipped)) r.body.skipped.sort((a, b) => order(a) - order(b));
      const made = new Map();
      for (const e of r.body.created) {
        const extra = tEl('div'); extra.appendChild(modelLine(e));
        const done = tEl('div', 'tc-why', 'Created. '); extra.appendChild(done);
        const a = tEl('a', '', 'Change'); a.href = '/#agent-card=' + encodeURIComponent(e.name); done.appendChild(a);
        if (e.warning) done.appendChild(document.createTextNode(' ' + e.warning));
        made.set(e.role, row(e, extra));
      }
      for (const e of (r.body.skipped || [])) made.set(e.role, row(e, e.reason === 'failed' ? tEl('div', 'tc-why', skipReason(e)) : null));
      for (const [, el] of [...made.entries()].sort((x, y) => order({ role: x[0] }) - order({ role: y[0] }))) st.rows.appendChild(el);
      st.go.hidden = true; st.later.hidden = true;
    } finally { setBusy(false); }
  }

  /** "Not now": record the answer, then close (closed even when the answer could not be recorded: it comes back next load). */
  async function notNow() {
    if (st.busy || !st.card) return;
    setBusy(true);
    try { await call('POST', '/api/team/card/answer', { answer: 'later' }); }
    finally { setBusy(false); close(); }
  }

  function autostart() {
    const go = () => { start().catch(() => {}); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
  }

  return { start, create, notNow, close, render, autostart, placeTeamCard, questionShowing, cardPlacement, state: st, skipReason, payText, modelPart };
});
