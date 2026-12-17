/**
 * ui-row-menu.js — the one ⋮ button at the end of an agent row, and the small menu it opens.
 * Replaces the Change / Add to team pills and the Build team link on the Teams rows (desktop, phone and Simple).
 * The fold pill ("9 agents ▾") stays on the row: it is how a team unfolds (navigation, not an action). The red "!" stays: it is status.
 *
 * Words and order are the same on every screen (fixed order):
 *   1. Change who it reports to      (admins; an agent that may have a boss: not a main agent, not a linked one)
 *   2. Add an agent to this team     (admins; main agents and agents that already have someone reporting to them)
 *   3. Build team                    (admins; a main agent with no team that is not set to work alone: ctx.canBuild)
 *
 * Pure:
 *   itemsFor(agent, agents, ctx)   [{ id, label, adminOnly, disabled? }]; ctx = { isAdmin, canBuild, building }. Admin-only items need ctx.isAdmin === true.
 *   hasReports(agent, agents)      true when at least one agent reports to it.
 *   buttonHtml(agent)              the ⋮ <button> (aria-label 'Options for <display name>', title 'Options').
 *   buttonFor(agent, agents, ctx)  buttonHtml, or '' when the menu would be empty.
 *   menuHtml(agent, items)         the menu's markup.
 * Page side:
 *   open({ doc, win, anchor, agent, agents, ctx, sheet, host, run })   run = { change(anchor), add(anchor), build(anchor) }: what each item does (the same
 *       functions the old buttons called). Popover under the button, or a bottom sheet (sheet: true); host = the open <dialog> when there is one.
 *       A second press on the ⋮, Escape or a press outside closes it without acting; focus goes back to the ⋮.
 *   close()
 * Browser: window.hubRowMenu. Node: module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubRowMenu = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const nodeRequire = (typeof module === 'object' && module && typeof require === 'function') ? require : null;
  function mod(winName, file) {
    if (rootWin && rootWin[winName]) return rootWin[winName];
    try { if (nodeRequire) return nodeRequire(file); } catch { /* none */ }
    return null;
  }
  const TEXT = { options: 'Options', change: 'Change who it reports to', add: 'Add an agent to this team', build: 'Build team', glyph: '\u22EE' };
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const nameOf = (a) => (a && typeof a.name === 'string' ? a.name : '');
  const shown = (a) => String((a && (a.display || a.name)) || '');

  function hasReports(agent, agents) {
    const n = nameOf(agent), T = mod('hubTeams', './ui-teams.js');
    if (!n) return false;
    return (agents || []).some((x) => x && x.name !== n && (T ? T.bossOf(x, agents) === n : x.reportsTo === n));
  }

  function itemsFor(agent, agents, ctx) {
    const out = [];
    if (!agent || !nameOf(agent)) return out;
    const admin = !!ctx && ctx.isAdmin === true;
    const R = mod('hubReportsTo', './ui-reports-to.js'), T = mod('hubTeams', './ui-teams.js');
    const linked = agent.virtual === 'linked';
    if (admin && R && R.canBeChanged(agent)) out.push({ id: 'change', label: TEXT.change, adminOnly: true });
    if (admin && !linked && ((T ? T.isMain(agent) : (agent.category === 'primary' || agent.lead === true)) || hasReports(agent, agents))) out.push({ id: 'add', label: TEXT.add, adminOnly: true });
    if (admin && ctx.canBuild === true) out.push({ id: 'build', label: TEXT.build, adminOnly: true, disabled: ctx.building === true });
    return out;
  }

  function buttonHtml(agent) {
    const n = nameOf(agent), label = `Options for ${shown(agent)}`;
    return `<button type="button" class="row-menu-btn" data-row-menu="${esc(n)}" aria-label="${esc(label)}" title="${TEXT.options}" aria-haspopup="menu" aria-expanded="false">${TEXT.glyph}</button>`;
  }
  function buttonFor(agent, agents, ctx) { return itemsFor(agent, agents, ctx).length ? buttonHtml(agent) : ''; }

  function menuHtml(agent, items) {
    return (items || []).map((it) => `<button type="button" role="menuitem" class="row-menu-item" data-row-menu-item="${esc(it.id)}"${it.disabled ? ' disabled aria-disabled="true"' : ''}>${esc(it.label)}</button>`).join('');
  }

  const CSS = `
.row-menu-btn { box-sizing: border-box; width: 32px; height: 32px; min-width: 32px; flex: none; margin-left: auto; padding: 0; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 8px; background: transparent; color: var(--text-dim, #9CA3AF); font: inherit; font-size: 18px; line-height: 1; cursor: pointer; opacity: .75; }
.row-menu-btn:hover, .row-menu-btn:focus-visible, .row-menu-btn[aria-expanded="true"] { opacity: 1; color: var(--text, #F3F4F6); background: var(--accent-tint-14, rgba(61,123,255,.14)); }
.row-menu-btn:focus-visible { outline: 1px solid var(--accent, #3D7BFF); }
.row-menu { position: fixed; z-index: 100000; min-width: 220px; max-width: calc(100vw - 16px); box-sizing: border-box; padding: 6px; display: flex; flex-direction: column; gap: 2px; border-radius: 12px; border: 1px solid var(--border-strong, #333846); background: var(--bg-card, #14171F); color: var(--text, #F3F4F6); box-shadow: 0 10px 30px rgba(0,0,0,.45); font-size: 14px; }
.row-menu .row-menu-item { display: block; width: 100%; text-align: left; font: inherit; min-height: 40px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
.row-menu .row-menu-item:hover, .row-menu .row-menu-item:focus-visible { background: var(--accent-tint-14, rgba(61,123,255,.14)); outline: 1px solid var(--accent, #3D7BFF); }
.row-menu .row-menu-item:disabled { opacity: .5; cursor: default; }
.row-menu.row-menu-sheet { left: 0 !important; right: 0; top: auto !important; bottom: 0; max-width: none; border-radius: 16px 16px 0 0; padding: 8px 8px calc(8px + env(safe-area-inset-bottom, 0px)); }
.row-menu.row-menu-sheet .row-menu-item { min-height: 48px; font-size: 16px; }
.row-menu-back { position: fixed; inset: 0; z-index: 99999; background: rgba(0,0,0,.35); }
`;
  function ensureStyle(doc) {
    if (!doc || !doc.head || doc.getElementById('row-menu-style')) return;
    const s = doc.createElement('style'); s.id = 'row-menu-style'; s.textContent = CSS; doc.head.appendChild(s);
  }

  let current = null;   // { el, back, anchor, off, doc, host, name }
  const cssEsc = (s) => (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_\u00A0-\uFFFF-]/g, (ch) => '\\' + ch);
  // The list was drawn again while the menu was open: the ⋮ that opened it is gone. Find the new ⋮ of the same agent (in the open dialog first, then the page).
  function replacementFor(c) {
    if (!c || !c.name) return null;
    const sel = '.row-menu-btn[data-row-menu="' + cssEsc(c.name) + '"]';
    for (const scope of [c.host, c.doc]) {
      try { const f = scope && scope.querySelector ? scope.querySelector(sel) : null; if (f) return f; } catch { /* bad scope */ }
    }
    return null;
  }
  function close(opts) {
    const c = current; current = null;
    if (!c) return false;
    try { c.off(); } catch { /* gone */ }
    try { if (c.el.parentNode) c.el.parentNode.removeChild(c.el); } catch { /* gone */ }
    try { if (c.back && c.back.parentNode) c.back.parentNode.removeChild(c.back); } catch { /* gone */ }
    try { if (c.anchor && c.anchor.setAttribute) c.anchor.setAttribute('aria-expanded', 'false'); } catch { /* gone */ }
    if (!(opts && opts.keepFocus === false)) {
      try {
        let t = c.anchor && c.anchor.isConnected !== false ? c.anchor : replacementFor(c);
        if (t && t.focus) t.focus({ preventScroll: true });
      } catch { /* gone */ }
    }
    return true;
  }

  function place(el, anchor, win) {
    if (!anchor || !anchor.getBoundingClientRect) return;
    const r = anchor.getBoundingClientRect(), vw = win.innerWidth || 1024, vh = win.innerHeight || 768;
    const w = el.offsetWidth || 220, h = el.offsetHeight || 140;
    const left = Math.min(Math.max(8, r.right - w), Math.max(8, vw - w - 8));   // right edge under the ⋮
    let top = r.bottom + 4;
    if (top + h > vh - 8) top = Math.max(8, r.top - h - 4);
    el.style.left = left + 'px'; el.style.top = top + 'px';
  }

  /** Show the menu. Returns its element, or null (nothing to offer, or a second press on the same ⋮ that closed it). */
  function open(o) {
    const doc = o && o.doc, win = (o && o.win) || rootWin || {};
    if (!doc || !doc.body || !o.agent) return null;
    const anchor = o.anchor || null;
    if (current && anchor && current.anchor === anchor) { close(); return null; }
    close({ keepFocus: false });
    const items = itemsFor(o.agent, o.agents || [], o.ctx || {});
    if (!items.length) return null;
    ensureStyle(doc);
    const sheet = !!o.sheet;
    const host = o.host && o.host.appendChild ? o.host : doc.body;   // inside an open modal <dialog> the menu must be a child of it, or the dialog covers it
    let back = null;
    if (sheet) { back = doc.createElement('div'); back.className = 'row-menu-back'; back.setAttribute('data-row-menu-back', ''); host.appendChild(back); }
    const el = doc.createElement('div');
    el.className = 'row-menu' + (sheet ? ' row-menu-sheet' : '');
    el.setAttribute('role', 'menu'); el.setAttribute('aria-label', `Options for ${shown(o.agent)}`);
    el.setAttribute('data-row-menu-for', o.agent.name);
    el.innerHTML = menuHtml(o.agent, items);
    host.appendChild(el);
    if (!sheet) place(el, anchor, win);
    if (anchor && anchor.setAttribute) anchor.setAttribute('aria-expanded', 'true');

    const itemEls = () => Array.from(el.querySelectorAll('.row-menu-item:not(:disabled)'));
    const onClick = (e) => {
      const t = e.target && e.target.closest ? e.target.closest('.row-menu-item') : null;
      if (!t || t.disabled) return;
      e.preventDefault(); e.stopPropagation();
      const id = t.getAttribute('data-row-menu-item');
      const run = o.run || {};
      if (id === 'change' || id === 'add') {
        close({ keepFocus: false });   // the picker takes focus and gives it back to the ⋮ when it closes
        if (typeof run[id] === 'function') run[id](anchor);
        return;
      }
      close();   // Build team: the menu closes, focus is back on the ⋮, then it starts
      if (typeof run[id] === 'function') run[id](anchor);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key === 'Tab' && (el.contains(e.target) || e.target === anchor)) { close(); return; }
      const inMenu = el.contains(e.target);
      if (!inMenu && !(anchor && e.target === anchor && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))) return;
      const all = itemEls();
      if (!all.length) return;
      const i = all.indexOf(doc.activeElement);
      let next = null;
      if (e.key === 'ArrowDown') next = all[(i + 1) % all.length];
      else if (e.key === 'ArrowUp') next = all[(i - 1 + all.length) % all.length];
      else if (e.key === 'Home') next = all[0];
      else if (e.key === 'End') next = all[all.length - 1];
      if (next) { e.preventDefault(); next.focus(); }
    };
    const onOutside = (e) => {
      const t = e.target;
      if (el.contains(t) || (anchor && anchor.contains && anchor.contains(t))) return;   // the ⋮'s own press toggles through open()
      close();
    };
    el.addEventListener('click', onClick);
    doc.addEventListener('keydown', onKey, true);
    doc.addEventListener('pointerdown', onOutside, true);
    doc.addEventListener('mousedown', onOutside, true);
    doc.addEventListener('touchstart', onOutside, true);
    current = { el, back, anchor, doc, host: o.host && o.host.querySelector ? o.host : null, name: o.agent.name, off: () => {
      el.removeEventListener('click', onClick);
      doc.removeEventListener('keydown', onKey, true);
      doc.removeEventListener('pointerdown', onOutside, true);
      doc.removeEventListener('mousedown', onOutside, true);
      doc.removeEventListener('touchstart', onOutside, true);
    } };
    const first = itemEls()[0];
    try { if (first && first.focus) first.focus({ preventScroll: true }); } catch { /* cosmetic */ }
    return el;
  }

  return { TEXT, itemsFor, hasReports, buttonHtml, buttonFor, menuHtml, ensureStyle, open, close };
});
