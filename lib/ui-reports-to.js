/**
 * ui-reports-to.js — change who an agent reports to, from the Teams view (desktop and phone) and the agent card.
 * One picker for both pages, so the words and the rules are the same everywhere.
 *
 * Words (the same on every page): "Change", "Reports to", "Nobody", "Add an agent to this team".
 *
 * Pure functions (no page, no network):
 *   possibleBosses(name, agents, adminIds)    [{ name, label, current }] agents `name` may report to now (no loops, not itself, same owner,
 *                                              team depth respected: every answer passes hubTeams.checkReportsTo). 'Nobody' is the picker's first option, not in this list.
 *   possibleMembers(boss, agents, adminIds)   [{ name, label, current }] agents that may start reporting to `boss`: not itself, not a main agent,
 *                                              not above it (loop), not already under it (directly or deeper), same owner.
 *   nobodyLabel(name, agents)                 'Nobody', or 'Default: <boss>' when clearing the line leaves an inferred boss (clearedBossOf).
 *   adminIdsFor(agents, me)                   owner ids of the admin side: agents flagged ownerAdmin by GET /api/agents, plus the signed-in admin.
 *   canLead(node)                             true for a Teams row whose agent could have agents under it (a main agent, or a team leader: depth 1).
 *   canBeChanged(agent)                       false for a main agent (main agents report to nobody) and for an agent another install shares.
 *   changeButtonHtml(agent) / addButtonHtml(agent)   the two buttons of a Teams row (real <button>s with an aria-label).
 *   pickerHtml({ mode, agent, options, message })    the picker's markup.
 * Page side (needs a document):
 *   open({ doc, win, mode, agent, agents, adminIds, anchor, sheet, fetch, onSaved })   shows the picker; Escape or a press outside closes it without saving;
 *                                              choosing saves with PATCH /api/agents/<name> { reportsTo } (the agent card's Reports to row saves the same way),
 *                                              then onSaved() (the page re-reads its agents and draws the tree again). A refusal shows the hub's own words in the picker.
 *   save(fetch, name, boss)                   the request alone: { ok } or { ok:false, error }.
 *   close()                                   closes an open picker.
 *
 * Browser: window.hubReportsTo. Node: module.exports.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.hubReportsTo = api;
})(typeof window !== 'undefined' ? window : null, function (rootWin) {
  'use strict';
  const nodeRequire = (typeof module === 'object' && module && typeof require === 'function') ? require : null;
  function teams() {
    if (rootWin && rootWin.hubTeams) return rootWin.hubTeams;
    try { if (nodeRequire) return nodeRequire('./ui-teams.js'); } catch { /* none */ }
    return null;
  }
  const TEXT = {
    change: 'Change', reportsTo: 'Reports to', nobody: 'Nobody', addToTeam: 'Add an agent to this team', add: 'Add to team',
    cancel: 'Cancel', none: 'No other agent can do this right now.', noMembers: 'No other agent can join this team right now.',
    now: 'now', saving: 'Saving…',
  };
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const shown = (a) => String((a && (a.display || a.name)) || '');
  const nameOf = (a) => (a && typeof a.name === 'string' ? a.name : '');

  const isLinked = (a) => !!a && a.virtual === 'linked';
  function canBeChanged(agent) {
    const T = teams();
    return !!agent && !isLinked(agent) && !(T ? T.isMain(agent) : (agent.category === 'primary' || agent.lead === true));
  }
  /** A Teams row (hubTeams.tree node) whose agent could have agents under it: a main agent, or a leader (depth 1). */
  function canLead(node) {
    const T = teams();
    if (!node || !node.agent || isLinked(node.agent)) return false;
    return (node.depth === 0 && !!T && T.isMain(node.agent)) || node.depth === 1;
  }

  function currentBossOf(name, agents) {
    const T = teams();
    const a = (agents || []).find((x) => nameOf(x) === name);
    return T && a ? T.bossOf(a, agents) : null;
  }
  /** true when `name` is somewhere under `boss` (its boss chain reaches `boss`). */
  function isUnder(name, boss, agents) {
    const T = teams();
    if (!T) return false;
    const by = new Map((agents || []).filter((x) => nameOf(x)).map((x) => [x.name, x]));
    let cur = by.get(name), steps = 0;
    while (cur && steps++ <= by.size) {
      const b = T.bossOf(cur, agents);
      if (!b) return false;
      if (b === boss) return true;
      cur = by.get(b);
    }
    return false;
  }
  /** The boss the tree would show for `name` once its reportsTo is cleared (a main agent's buildPartner is shown under it): a name, or null. */
  function clearedBossOf(name, agents) {
    const T = teams();
    const list = (agents || []).filter((a) => nameOf(a));
    if (!T || !list.some((a) => a.name === name)) return null;
    const copy = list.map((a) => (a.name === name ? Object.assign({}, a, { reportsTo: '' }) : a));
    return T.bossOf(copy.find((a) => a.name === name), copy);
  }
  /** What the empty choice is called: 'Nobody', or 'Default: <boss>' when clearing the line would still leave an inferred boss. */
  function nobodyLabel(name, agents) {
    const b = clearedBossOf(name, agents);
    if (!b) return TEXT.nobody;
    const x = (agents || []).find((a) => nameOf(a) === b);
    return 'Default: ' + (shown(x) || b);
  }
  /** The owner ids that count as the admin side: every owner the hub flagged `ownerAdmin` on an agent, plus the signed-in admin's own id. */
  function adminIdsFor(agents, me) {
    const set = new Set();
    for (const a of agents || []) if (a && a.ownerAdmin === true && a.owner != null && a.owner !== '') set.add(String(a.owner));
    if (me && me.isAdmin !== false && me.user && me.user.id != null) set.add(String(me.user.id));
    return [...set];
  }
  const byLabel = (x, y) => x.label.toLowerCase().localeCompare(y.label.toLowerCase());

  function possibleBosses(name, agents, adminIds) {
    const T = teams();
    const list = (agents || []).filter((a) => nameOf(a));
    const me = list.find((a) => a.name === name);
    if (!T || !me || !canBeChanged(me)) return [];
    const now = currentBossOf(name, list);
    const out = [];
    for (const b of list) {
      if (b.name === name || isLinked(b)) continue;
      if (T.ownerKey(b, adminIds) !== T.ownerKey(me, adminIds) && !(Array.isArray(b.sharedWith) && b.sharedWith.map(String).includes(T.ownerKey(me, adminIds)) && T.ownerKey(me, adminIds) !== '@admin')) continue;   // cheap: skip another owner's agents before the full rule
      if (T.checkReportsTo(name, b.name, list, adminIds) !== null) continue;
      out.push({ name: b.name, label: shown(b), current: b.name === now });
    }
    return out.sort(byLabel);
  }

  function possibleMembers(boss, agents, adminIds) {
    const T = teams();
    const list = (agents || []).filter((a) => nameOf(a));
    const head = list.find((a) => a.name === boss);
    if (!T || !head || isLinked(head)) return [];
    const out = [];
    for (const x of list) {
      if (x.name === boss || !canBeChanged(x)) continue;
      if (T.ownerKey(x, adminIds) !== T.ownerKey(head, adminIds) && !(Array.isArray(head.sharedWith) && head.sharedWith.map(String).includes(T.ownerKey(x, adminIds)) && T.ownerKey(x, adminIds) !== '@admin')) continue;
      if (isUnder(x.name, boss, list)) continue;   // already in this team (directly or deeper)
      if (T.checkReportsTo(x.name, boss, list, adminIds) !== null) continue;   // a loop, too many levels, someone else's agent
      out.push({ name: x.name, label: shown(x), current: false });
    }
    return out.sort(byLabel);
  }

  function changeButtonHtml(agent) {
    const n = nameOf(agent), label = `Change who ${shown(agent)} reports to`;
    return `<button type="button" class="rt-btn rt-change" data-rt-change="${esc(n)}" aria-label="${esc(label)}" title="${esc(label)}">${TEXT.change}</button>`;
  }
  function addButtonHtml(agent) {
    const n = nameOf(agent), label = `${TEXT.addToTeam}: ${shown(agent)}`;
    return `<button type="button" class="rt-btn rt-add" data-rt-add="${esc(n)}" aria-label="${esc(label)}" title="${esc(TEXT.addToTeam)}">${TEXT.add}</button>`;
  }
  /** The two buttons as one group at the end of a row (what the page puts after the row's text). */
  function actionsHtml(node, agents) {
    const a = node && node.agent;
    if (!a || isLinked(a)) return '';
    const h = (canBeChanged(a) ? changeButtonHtml(a) : '') + (canLead(node) ? addButtonHtml(a) : '');
    return h ? `<span class="rt-actions">${h}</span>` : '';
  }

  /** The picker's markup. mode 'boss': options = possibleBosses (Nobody first); mode 'member': options = possibleMembers. */
  function pickerHtml(o) {
    const mode = o && o.mode === 'member' ? 'member' : 'boss';
    const agent = (o && o.agent) || {};
    const who = shown(agent);
    const title = mode === 'boss' ? TEXT.reportsTo : TEXT.addToTeam;
    const sub = mode === 'boss' ? `Choose who ${who} reports to.` : `Choose an agent to put under ${who}.`;
    const opts = Array.isArray(o && o.options) ? o.options : [];
    let list = '';
    if (mode === 'boss') {
      const none = !opts.some((x) => x.current);
      list += `<button type="button" class="rt-opt" data-rt-value=""${none ? ' aria-current="true"' : ''}>${esc((o && o.emptyLabel) || TEXT.nobody)}${none ? ` <span class="rt-now">${TEXT.now}</span>` : ''}</button>`;
    }
    for (const x of opts) {
      list += `<button type="button" class="rt-opt" data-rt-value="${esc(x.name)}"${x.current ? ' aria-current="true"' : ''}>${esc(x.label)}${x.current ? ` <span class="rt-now">${TEXT.now}</span>` : ''}</button>`;
    }
    if (!opts.length) list += `<div class="rt-empty">${esc((o && o.message) || (mode === 'boss' ? TEXT.none : TEXT.noMembers))}</div>`;
    const label = mode === 'boss' ? `Change who ${who} reports to` : `${TEXT.addToTeam}: ${who}`;
    return `<div class="rt-head" id="rt-title">${esc(title)}</div><div class="rt-sub">${esc(sub)}</div>`
      + `<div class="rt-list" role="group" aria-label="${esc(label)}">${list}</div>`
      + `<div class="rt-err" role="alert" hidden></div>`
      + `<button type="button" class="rt-cancel" data-rt-cancel>${TEXT.cancel}</button>`;
  }

  /** PATCH /api/agents/<name> { reportsTo }: the request the agent card's Reports to row makes. boss '' = Nobody. */
  async function save(fetchFn, name, boss) {
    try {
      const r = await fetchFn('/api/agents/' + encodeURIComponent(name), { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reportsTo: boss || '' }) });
      if (r && r.ok) return { ok: true };
      let j = null;
      try { j = r ? await r.json() : null; } catch { j = null; }
      return { ok: false, status: r ? r.status : 0, error: (j && (j.error || j.detail || j.message)) || `Could not save (${r ? r.status : 'no answer'}).` };
    } catch (e) { return { ok: false, error: (e && e.message) || 'Could not save.' }; }
  }

  const CSS = `
.rt-actions { display: inline-flex; flex: none; align-items: center; gap: 4px; margin-left: auto; padding-left: 6px; }
.rt-btn { font: inherit; font-size: 11px; line-height: 1; min-height: 22px; padding: 0 8px; border: 1px solid var(--border-strong, #333846); border-radius: 11px; background: transparent; color: var(--text-dim, #9CA3AF); cursor: pointer; white-space: nowrap; flex: none; }   /* the button never wraps or shrinks: in a narrow row the NAME truncates (.teams-info / .sa-txt have min-width 0) */
.rt-btn:hover, .rt-btn:focus-visible { color: var(--text, #F3F4F6); border-color: var(--accent, #3D7BFF); }
.rt-picker { position: fixed; z-index: 100000; width: min(300px, calc(100vw - 16px)); max-height: min(420px, 70vh); display: flex; flex-direction: column; box-sizing: border-box; padding: 12px; border-radius: 12px; border: 1px solid var(--border-strong, #333846); background: var(--bg-card, #14171F); color: var(--text, #F3F4F6); box-shadow: 0 10px 30px rgba(0,0,0,.45); font-size: 14px; }
.rt-picker .rt-head { font-weight: 600; font-size: 15px; }
.rt-picker .rt-sub { margin: 2px 0 8px; font-size: 12.5px; color: var(--text-dim, #9CA3AF); }
.rt-picker .rt-list { display: flex; flex-direction: column; gap: 2px; overflow-y: auto; min-height: 0; }
.rt-picker .rt-opt { display: block; width: 100%; text-align: left; font: inherit; min-height: 40px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
.rt-picker .rt-opt:hover, .rt-picker .rt-opt:focus-visible { background: var(--accent-tint-14, rgba(61,123,255,.14)); outline: 1px solid var(--accent, #3D7BFF); }
.rt-picker .rt-opt[aria-current="true"] { font-weight: 600; }
.rt-picker .rt-now { font-weight: 400; font-size: 12px; color: var(--text-dim, #9CA3AF); }
.rt-picker .rt-empty { padding: 8px 10px; color: var(--text-dim, #9CA3AF); }
.rt-picker .rt-err { margin-top: 8px; color: var(--error, #FF4C4C); font-size: 13px; }
.rt-picker .rt-cancel { margin-top: 8px; align-self: flex-end; font: inherit; min-height: 36px; padding: 0 14px; border: 1px solid var(--border-strong, #333846); border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
.rt-picker.rt-sheet { left: 0 !important; right: 0; top: auto !important; bottom: 0; width: auto; max-height: 75vh; border-radius: 16px 16px 0 0; padding-bottom: calc(12px + env(safe-area-inset-bottom, 0px)); }
.rt-picker.rt-sheet .rt-opt { min-height: 48px; font-size: 16px; }
.rt-back { position: fixed; inset: 0; z-index: 99999; background: rgba(0,0,0,.35); }
`;
  function ensureStyle(doc) {
    if (!doc || !doc.head || doc.getElementById('rt-style')) return;
    const s = doc.createElement('style'); s.id = 'rt-style'; s.textContent = CSS; doc.head.appendChild(s);
  }

  /** The element that gets keyboard focus after a save: the Change button of the agent that moved (`who`), else (its row is hidden in a folded team)
   *  the new boss's Change button, fold pill or row. A visible one is preferred; null when nothing is found. Never throws. */
  function focusTarget(doc, who, boss) {
    try {
      const find = (sel, attr, val) => {
        const all = Array.from(doc.querySelectorAll(sel)).filter((x) => x && x.getAttribute && x.getAttribute(attr) === val);
        return all.find((x) => x.offsetParent !== null && x.offsetParent !== undefined) || all[0] || null;
      };
      return find('[data-row-menu]', 'data-row-menu', who) || find('[data-rt-change]', 'data-rt-change', who)   // the row's ⋮ button (the Change button is only on an older page)
        || (boss ? find('[data-fold]', 'data-fold', boss) || find('[data-fold]', 'data-fold', '@fold:' + boss) || find('[data-row-menu]', 'data-row-menu', boss) || find('[data-rt-change]', 'data-rt-change', boss) : null)
        || null;
    } catch { return null; }
  }

  let current = null;   // { el, back, anchor, off }
  function close(opts) {
    const c = current; current = null;
    if (!c) return false;
    try { c.off(); } catch { /* gone */ }
    try { if (c.el.parentNode) c.el.parentNode.removeChild(c.el); } catch { /* gone */ }
    try { if (c.back && c.back.parentNode) c.back.parentNode.removeChild(c.back); } catch { /* gone */ }
    if (!(opts && opts.keepFocus === false)) { try { if (c.anchor && c.anchor.isConnected !== false && c.anchor.focus) c.anchor.focus({ preventScroll: true }); } catch { /* gone */ } }
    return true;
  }

  function place(el, anchor, win, sheet) {
    if (sheet || !anchor || !anchor.getBoundingClientRect) return;
    const r = anchor.getBoundingClientRect(), vw = win.innerWidth || 1024, vh = win.innerHeight || 768;
    const w = Math.min(300, vw - 16), h = el.offsetHeight || 260;
    let left = Math.min(Math.max(8, r.left), Math.max(8, vw - w - 8));
    let top = r.bottom + 4;
    if (top + h > vh - 8) top = Math.max(8, r.top - h - 4);
    el.style.left = left + 'px'; el.style.top = top + 'px';
  }

  /** Show the picker. Returns the picker's element (or null when it was a second press on the same button, which closes it). */
  function open(o) {
    const doc = o && o.doc, win = (o && o.win) || rootWin;
    if (!doc || !doc.body || !o.agent) return null;
    const anchor = o.anchor || null;
    if (current && anchor && current.anchor === anchor) { close(); return null; }
    close({ keepFocus: false });
    ensureStyle(doc);
    const mode = o.mode === 'member' ? 'member' : 'boss';
    const agents = o.agents || [];
    const options = mode === 'boss' ? possibleBosses(o.agent.name, agents, o.adminIds) : possibleMembers(o.agent.name, agents, o.adminIds);
    const sheet = !!o.sheet;
    const back = sheet ? doc.createElement('div') : null;
    const host = o.host && o.host.appendChild ? o.host : doc.body;   // inside an open modal <dialog> the picker must be a child of it, or the dialog covers it
    if (back) { back.className = 'rt-back'; back.setAttribute('data-rt-back', ''); host.appendChild(back); }
    const el = doc.createElement('div');
    el.className = 'rt-picker' + (sheet ? ' rt-sheet' : '');
    el.setAttribute('role', 'dialog'); el.setAttribute('aria-labelledby', 'rt-title'); el.setAttribute('tabindex', '-1');
    el.setAttribute('data-rt-picker', ''); el.setAttribute('data-rt-mode', mode); el.setAttribute('data-rt-agent', o.agent.name);
    el.innerHTML = pickerHtml({ mode, agent: o.agent, options, emptyLabel: mode === 'boss' ? nobodyLabel(o.agent.name, agents) : '' });
    host.appendChild(el);
    place(el, anchor, win || {}, sheet);

    let busy = false;
    const errBox = el.querySelector('.rt-err');
    const showErr = (t) => { if (!errBox) return; errBox.textContent = t || ''; errBox.hidden = !t; };
    const choose = async (btn) => {
      if (busy) return;
      busy = true; showErr('');
      el.setAttribute('aria-busy', 'true');
      // boss mode: the chosen value is the new boss of o.agent; member mode: the chosen agent gets o.agent as its boss
      const who = mode === 'boss' ? o.agent.name : btn.getAttribute('data-rt-value');
      const boss = mode === 'boss' ? btn.getAttribute('data-rt-value') : o.agent.name;
      const r = await save(o.fetch || (win && win.fetch && win.fetch.bind(win)), who, boss);
      busy = false; el.removeAttribute('aria-busy');
      if (!r.ok) { showErr(r.error); return; }
      close({ keepFocus: false });
      let p = null;
      try { p = typeof o.onSaved === 'function' ? o.onSaved(r, { who, boss }) : null; } catch { p = null; }
      Promise.resolve(p).catch(() => {}).then(() => {
        // the tree was drawn again: keyboard focus goes to the moved agent's Change button, wherever its row sits now
        try { const again = focusTarget(doc, who, boss); if (again && again.focus) again.focus({ preventScroll: true }); } catch { /* cosmetic */ }
      });
    };
    const onClick = (e) => {
      const t = e.target && e.target.closest ? e.target : null;
      if (!t) return;
      if (t.closest('[data-rt-cancel]')) { e.preventDefault(); close(); return; }
      const b = t.closest('.rt-opt');
      if (b) { e.preventDefault(); choose(b); }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && el.contains(e.target)) {
        const opts = Array.from(el.querySelectorAll('.rt-opt'));
        const i = opts.indexOf(doc.activeElement);
        if (opts.length) { e.preventDefault(); opts[(i + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length].focus(); }
      }
    };
    const onOutside = (e) => {
      const t = e.target;
      if (el.contains(t) || (anchor && anchor.contains && anchor.contains(t))) return;   // the button's own press toggles through open()
      close({ keepFocus: false });
    };
    el.addEventListener('click', onClick);
    doc.addEventListener('keydown', onKey, true);
    doc.addEventListener('pointerdown', onOutside, true);
    doc.addEventListener('mousedown', onOutside, true);
    doc.addEventListener('touchstart', onOutside, true);
    current = { el, back, anchor, off: () => {
      el.removeEventListener('click', onClick);
      doc.removeEventListener('keydown', onKey, true);
      doc.removeEventListener('pointerdown', onOutside, true);
      doc.removeEventListener('mousedown', onOutside, true);
      doc.removeEventListener('touchstart', onOutside, true);
    } };
    const first = el.querySelector('.rt-opt[aria-current="true"]') || el.querySelector('.rt-opt') || el.querySelector('.rt-cancel');
    try { if (first && first.focus) first.focus({ preventScroll: true }); } catch { /* cosmetic */ }
    return el;
  }

  return { TEXT, possibleBosses, possibleMembers, canLead, canBeChanged, isUnder, currentBossOf, clearedBossOf, nobodyLabel, adminIdsFor, changeButtonHtml, addButtonHtml, actionsHtml, pickerHtml, save, open, close, ensureStyle, focusTarget };
});
