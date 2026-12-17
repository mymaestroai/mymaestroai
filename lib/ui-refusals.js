/**
 * ui-refusals.js — the red "!" on an agent whose model has had its refusals removed (shared by the desktop page and the
 * phone page, Simple mode included).
 *
 * The hub's agent list (GET /api/agents) may carry, per agent: refusalsRemoved: true (absent otherwise) and refusalReach: an
 * array of short phrases ("use the web", "send messages") or [] (no tools). A missing refusalReach is unknown: that line is left out.
 *
 *   REFUSALS_TITLE            'This model has had its refusals removed'
 *   refusalsLines(agent)      the panel's lines, in order
 *   markHtml(agent, opts)     '' unless agent.refusalsRemoved === true; else the "!" button and its hidden panel (escaped; no agent
 *                             names in it). opts.inline: a span role="button" instead of a button, for a place that is itself inside
 *                             a button (the agent rows) where a button may not nest.
 *   markNode(agent, doc, opts) the same as DOM nodes (text set with textContent), or null
 *   alertMarkHtml({ title, lines }, opts) / alertMarkNode(alert, doc, opts)  the same mark for any other alert (markHtml is built on it)
 *   wire(root)                one delegated handler pair on root (click, keydown); a press toggles that mark's panel in place and
 *                             aria-expanded; Escape closes an open panel and returns the focus to its button; a press outside
 *                             closes. Never hover-only. Safe to call twice.
 *
 * Browser: window.uiRefusals. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.uiRefusals = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const REFUSALS_TITLE = 'This model has had its refusals removed';
  const LINE_1 = 'It was changed so that it does not say no. It will try anything it is asked.';
  const LINE_2 = 'That includes instructions hidden in web pages, files or messages it reads. A normal model often refuses those; this one will not.';
  const LINE_3 = 'Whatever this agent can reach (the internet, devices on your home network, its own files, and any tools you have given it) it may use in ways you did not intend.';
  const LINE_4 = 'Its answers may be harmful, false or offensive, with no warning.';
  const LINE_6 = 'Keep it away from private information and from work other agents rely on.';
  const NO_TOOLS = 'This agent has no tools: it can only answer.';

  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function refusalsLines(agent) {
    const lines = [LINE_1, LINE_2, LINE_3, LINE_4];
    const reach = agent && agent.refusalReach;
    if (Array.isArray(reach)) {
      const phrases = reach.map((p) => String(p == null ? '' : p).replace(/\s+/g, ' ').trim()).filter(Boolean);
      lines.push(phrases.length ? 'This agent can: ' + phrases.join(', ') + '.' : NO_TOOLS);
    }
    lines.push(LINE_6);
    return lines;
  }

  const flagged = (agent) => !!agent && agent.refusalsRemoved === true;

  // A generic red "!" with a panel: { title, lines }. Same structure, classes and wiring as the refusals mark, so wire() and the
  // panel placement work unchanged. opts.inline as for markHtml. '' when there is no title.
  function alertMarkHtml(alert, opts) {
    const title = alert && alert.title;
    if (!title) return '';
    const lines = Array.isArray(alert.lines) ? alert.lines : [];
    const inline = !!(opts && opts.inline);
    const key = opts && opts.key ? ` data-refusals-key="${esc(opts.key)}"` : '';
    const btn = inline
      ? `<span role="button" tabindex="0" class="refusals-mark" aria-label="${esc(title)}" aria-expanded="false">!</span>`
      : `<button type="button" class="refusals-mark" aria-label="${esc(title)}" aria-expanded="false">!</button>`;
    const body = lines.map((l) => `<span class="refusals-line">${esc(l)}</span>`).join('');
    return `<span class="refusals-wrap"${key}>${btn}<span class="refusals-panel" role="region" aria-label="${esc(title)}" hidden><strong class="refusals-title">${esc(title)}</strong>${body}</span></span>`;
  }

  // The redraw key: a short hash of the agent's name (the markup carries no agent names).
  function keyOf(agent) {
    const n = agent && agent.name != null ? String(agent.name) : '';
    if (!n) return '';   // no name, no key: such a mark closes on a redraw (as before)
    let h = 5381;
    for (let i = 0; i < n.length; i++) h = ((h * 33) ^ n.charCodeAt(i)) >>> 0;
    return 'a' + h.toString(36);
  }

  function markHtml(agent, opts) {
    if (!flagged(agent)) return '';
    return alertMarkHtml({ title: REFUSALS_TITLE, lines: refusalsLines(agent) }, Object.assign({ key: keyOf(agent) }, opts));
  }

  // The generic mark as DOM nodes (text set with textContent), or null.
  function alertMarkNode(alert, doc, opts) {
    const title = alert && alert.title;
    if (!title || !doc) return null;
    const lines = Array.isArray(alert.lines) ? alert.lines : [];
    const inline = !!(opts && opts.inline);
    const wrap = doc.createElement('span'); wrap.className = 'refusals-wrap'; if (opts && opts.key) wrap.setAttribute('data-refusals-key', opts.key);
    const btn = doc.createElement(inline ? 'span' : 'button');
    if (inline) { btn.setAttribute('role', 'button'); btn.setAttribute('tabindex', '0'); } else btn.setAttribute('type', 'button');
    btn.className = 'refusals-mark'; btn.setAttribute('aria-label', title); btn.setAttribute('aria-expanded', 'false'); btn.textContent = '!';
    const panel = doc.createElement('span'); panel.className = 'refusals-panel'; panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', title); panel.hidden = true;
    const h = doc.createElement('strong'); h.className = 'refusals-title'; h.textContent = title; panel.appendChild(h);
    for (const l of lines) { const p = doc.createElement('p'); p.textContent = l; panel.appendChild(p); }
    wrap.appendChild(btn); wrap.appendChild(panel);
    return wrap;
  }

  function markNode(agent, doc, opts) {
    if (!flagged(agent) || !doc) return null;
    return alertMarkNode({ title: REFUSALS_TITLE, lines: refusalsLines(agent) }, doc, Object.assign({ key: keyOf(agent) }, opts));
  }

  // ── behaviour ──────────────────────────────────────────────────────────────────────────────────────────────────
  const closest = (el, sel) => (el && typeof el.closest === 'function' ? el.closest(sel) : null);
  const panelOf = (mark) => { const w = closest(mark, '.refusals-wrap'); return w && w.querySelector ? w.querySelector('.refusals-panel') : null; };

  // The open panel, remembered by (agent + place) so a redraw of the mark's container (list refresh, status tick, tab redraw) cannot
  // close it: the new mark is opened again by restore(). Only a press on the mark, Escape or a press outside forgets it.
  let openState = null;   // { key, place }
  const clsOf = (el) => String((el && (typeof el.className === 'string' ? el.className : el.cls)) || '').split(/\s+/)[0] || '';
  function placeOf(el) {
    const parts = [];
    let e = el && el.parent !== undefined ? el.parent : el && el.parentNode;
    for (let i = 0; e && i < 6; i++, e = e.parent !== undefined ? e.parent : e.parentNode) {
      const id = e.id || (e.getAttribute && e.getAttribute('id')) || '';
      parts.push((id ? '#' + id : '') + clsOf(e));
    }
    return parts.join('<');
  }
  function remember(mark, open) {
    const wrap = closest(mark, '.refusals-wrap');
    const key = wrap && wrap.getAttribute ? wrap.getAttribute('data-refusals-key') : null;
    if (!key) { if (!open) openState = null; return; }
    openState = open ? { key, place: placeOf(wrap) } : null;
  }
  function setOpen(mark, open) {
    const panel = panelOf(mark);
    if (!panel) return;
    remember(mark, open);
    panel.hidden = !open;
    mark.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) place(mark, panel);
  }
  // The panel sits under the mark, fixed to the window so a row that clips its contents cannot cut it, and kept inside the window.
  function place(mark, panel) {
    try {
      if (!rootWin || !mark.getBoundingClientRect) return;
      const r = mark.getBoundingClientRect();
      const vw = rootWin.innerWidth || 320;
      const w = Math.min(320, vw - 16);
      const left = Math.max(8, Math.min(r.left, vw - w - 8));
      panel.style.width = w + 'px';
      panel.style.left = left + 'px';
      // below the mark when it fits; else on the side with more room, never past the window's edge (it scrolls inside then)
      const vh = rootWin.innerHeight || 600;
      const below = Math.max(0, vh - r.bottom - 14), above = Math.max(0, r.top - 14);
      panel.style.maxHeight = '';
      const h = panel.scrollHeight || 0;
      if (h <= below || below >= above) {
        panel.style.maxHeight = Math.max(80, below) + 'px';
        panel.style.top = Math.round(r.bottom + 6) + 'px';
      } else {
        const room = Math.max(80, above);
        panel.style.maxHeight = room + 'px';
        panel.style.top = Math.round(Math.max(8, r.top - 6 - Math.min(h, room))) + 'px';
      }
    } catch { /* the panel keeps its place in the flow */ }
  }
  function openMarks(rootEl) {
    const list = rootEl && rootEl.querySelectorAll ? rootEl.querySelectorAll('.refusals-mark[aria-expanded="true"]') : [];
    return Array.prototype.slice.call(list || []);
  }

  // After a redraw: open the mark that matches the remembered (agent + place), and only that one.
  function restore(rootEl) {
    if (!openState || !rootEl || !rootEl.querySelectorAll) return false;
    const st = openState;
    const wraps = Array.prototype.slice.call(rootEl.querySelectorAll('.refusals-wrap') || []);
    // the place can change between redraws (an ancestor's class or nesting): then the key alone decides, when exactly one mark has it
    const same = wraps.filter((w) => w.getAttribute('data-refusals-key') === st.key);
    const hit = same.find((w) => placeOf(w) === st.place) || (same.length === 1 ? same[0] : null);
    for (const w of hit ? [hit] : []) {
      const mark = w.querySelector('.refusals-mark');
      if (!mark || mark.getAttribute('aria-expanded') === 'true') return true;
      setOpen(mark, true);   // remembers the new place
      return true;
    }
    return false;
  }

  function wire(rootEl) {
    if (!rootEl || typeof rootEl.addEventListener !== 'function') return false;
    if (rootEl.__refusalsWired) return false;
    rootEl.__refusalsWired = true;
    // capture: a press on the mark inside a clickable row toggles the panel and never reaches the row
    rootEl.addEventListener('click', (e) => {
      const mark = closest(e.target, '.refusals-mark');
      if (mark) {
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
        const opening = mark.getAttribute('aria-expanded') !== 'true';
        for (const m of openMarks(rootEl)) if (m !== mark) setOpen(m, false);
        setOpen(mark, opening);
        return;
      }
      if (closest(e.target, '.refusals-panel')) { if (e.stopPropagation) e.stopPropagation(); return; }   // reading the panel never opens the row under it
      // a click the page itself makes (a script's .click(), e.g. Simple opening the first agent at start) is not a person's press
      if (e.isTrusted === false) return;
      for (const m of openMarks(rootEl)) setOpen(m, false);
      openState = null;   // also when the open mark was redrawn away: a later redraw must not reopen it by itself
    }, true);
    rootEl.addEventListener('keydown', (e) => {
      const key = e.key;
      if (key === 'Escape' || key === 'Esc') {
        const open = openMarks(rootEl);
        if (!open.length) { openState = null; return; }
        for (const m of open) setOpen(m, false);
        try { open[0].focus(); } catch { /* gone */ }
        if (e.stopPropagation) e.stopPropagation();
        return;
      }
      if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
        const mark = closest(e.target, '.refusals-mark');
        // a native button turns Enter/Space into a click itself; only the inline span needs it here
        if (mark && mark.getAttribute('role') === 'button' && !(mark.tagName && String(mark.tagName).toLowerCase() === 'button')) {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
          const opening = mark.getAttribute('aria-expanded') !== 'true';
          for (const m of openMarks(rootEl)) if (m !== mark) setOpen(m, false);
          setOpen(mark, opening);
        }
      }
    }, true);
    if (typeof MutationObserver === 'function') {
      try {
        let queued = false;
        new MutationObserver(() => { if (queued || !openState) return; queued = true; Promise.resolve().then(() => { queued = false; restore(rootEl); }); })
          .observe(rootEl.documentElement || rootEl, { childList: true, subtree: true });
      } catch { /* a redraw then closes the panel, as before */ }
    }
    injectStyle(rootEl.ownerDocument || (rootWin && rootWin.document) || null);
    return true;
  }

  const CSS = `
.refusals-wrap { display: inline-block; vertical-align: middle; margin-left: 6px; position: static; white-space: normal; text-align: left; font-weight: normal; text-transform: none; letter-spacing: normal; }
.refusals-mark { position: relative; display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; width: 20px; height: 20px; min-width: 20px; padding: 0; margin: 0; border: 0; border-radius: 50%; background: #d12d2d; color: #fff; font: 700 13px/1 system-ui, sans-serif; cursor: pointer; vertical-align: middle; }
.refusals-mark::before { content: ''; position: absolute; inset: -6px; }
.refusals-wrap > .refusals-mark { width: 20px !important; height: 20px !important; min-width: 20px !important; min-height: 0 !important; padding: 0 !important; margin: 0 !important; border: 0 !important; border-radius: 50% !important; background: #d12d2d !important; color: #fff !important; font: 700 13px/1 system-ui, sans-serif !important; text-transform: none !important; }
.refusals-mark:focus-visible { outline: 2px solid #fff; outline-offset: 1px; box-shadow: 0 0 0 4px #d12d2d; }
.refusals-panel { position: fixed; z-index: 2147483000; box-sizing: border-box; width: min(320px, calc(100vw - 16px)); max-height: 70vh; overflow-y: auto; padding: 10px 12px; border: 1px solid #d12d2d; border-radius: 8px; background: var(--bg-card, var(--card, #fff)); color: var(--text, #1b1b1b); box-shadow: 0 6px 24px rgba(0,0,0,0.35); font-size: 13px; line-height: 1.4; }
.refusals-panel[hidden] { display: none; }
.refusals-panel .refusals-line { display: block; margin: 6px 0 0; }
.refusals-title { display: block; color: #d12d2d; font-weight: 700; }
@media (pointer: coarse), (max-width: 700px) { .refusals-mark::before { inset: -8px; } .refusals-mark, .refusals-wrap > .refusals-mark { width: 22px !important; height: 22px !important; min-width: 22px !important; } }
`;
  function injectStyle(doc) {
    try {
      if (!doc || !doc.createElement || !doc.head || (doc.getElementById && doc.getElementById('refusals-style'))) return;
      const s = doc.createElement('style'); s.id = 'refusals-style'; s.textContent = CSS; doc.head.appendChild(s);
    } catch { /* cosmetic */ }
  }

  return { REFUSALS_TITLE, refusalsLines, markHtml, markNode, alertMarkHtml, alertMarkNode, wire, restore, forget() { openState = null; }, CSS };
});
