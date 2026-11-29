/**
 * ui-tasks.js — the Tasks view (shared by index.html and mobile.html).
 *
 * One list of what your Maestro is working on, from GET /api/tasks:
 *   { ok, now, yours: [Task], other: [Item] }   (Task = Item plus words, asker, step, askedAt; see the Tasks plan)
 * "Your tasks" (open by default): one row per hand-off a person started, newest first. A row opens to show the asker's own
 * words and, behind one more line ("Work behind it: 2 jobs, 1 helper"), the work nested under it (children of children too).
 * "Other work" (collapsed, with a count): everything else running that the viewer may see.
 *
 * Pure (tested in Node):
 *   render(data, opts)   the whole view as an HTML string (escaped). opts: { now, open: { <id>: bool }, error, loading,
 *                        viewerKey (the signed-in person's key: their own rows say "You asked"), heading: false (the panel or screen
 *                        already has a title bar: no second "Tasks") }
 *   fmtTime(ms, now)     "1:25 PM", or "Fri 6:05 PM" on another day (the chat's own form, in the page's locale and clock)
 *   etaWords(item, now)  { start, end, late } the words on the right of a row
 *   workSummary(list)    "2 jobs, 1 helper"
 * Browser part (window.TasksView):
 *   open(container, opts)  draws into the container, fetches, listens for clicks, polls every 30 s while it is on the page
 *   close()                stops every timer
 *   refresh()              fetch now      onChanged()  the `tasks_changed` event arrived: fetch again after about a second
 *   load()                 fetch /api/tasks (resolves to the answer, or null)
 *
 * No DOM access at load. Browser: window.TasksView. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.TasksView = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const POLL_MS = 30000;
  const DEBOUNCE_MS = 1000;
  const ENDED = new Set(['done', 'failed', 'cancelled', 'interrupted']);
  const KIND_WORD = { turn: 'Chat', hand_off: 'Task', job: 'Job', worker: 'Helper', scheduled: 'Scheduled', research: 'Research' };
  const KIND_COUNT = [
    ['hand_off', 'task', 'tasks'], ['job', 'job', 'jobs'], ['worker', 'helper', 'helpers'],
    ['scheduled', 'scheduled task', 'scheduled tasks'], ['research', 'research run', 'research runs'],
  ];

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function fmtTime(ms, now) {
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const hm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/[\u202f\u00a0]/g, ' ');   // the chat's form (app.js, mobile.js)
    const n = new Date(Number.isFinite(now) ? now : Date.now());
    const same = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    return same ? hm : d.toLocaleDateString([], { weekday: 'short' }) + ' ' + hm;
  }

  const isEnded = (it) => ENDED.has(it && it.state);
  const kindWord = (it) => KIND_WORD[it && it.kind] || 'Task';

  /** The words on the right of a row: when it started, and how it ends (an estimate, or what happened). */
  function etaWords(it, now) {
    const t = (ms) => fmtTime(ms, now);
    const begun = it.askedAt != null ? it.askedAt : it.startedAt;
    const label = it.askedAt != null ? 'asked' : 'started';
    const start = Number.isFinite(begun) ? label + ' ' + t(begun) : '';
    if (it.kind === 'turn' && !isEnded(it)) return { start, end: '', late: false, ended: false };   // an answer in progress: only when it began
    if (isEnded(it)) {
      const word = it.state === 'failed' ? 'Failed' : it.state === 'done' ? 'Done' : 'Stopped';
      return { start, end: word + (Number.isFinite(it.endedAt) ? ' ' + t(it.endedAt) : ''), late: false, ended: true };
    }
    const eta = it.eta || {};
    if (eta.late) return { start, end: 'running late', late: true, ended: false };
    if (Number.isFinite(eta.at)) return { start, end: 'done by about ' + t(eta.at), late: false, ended: false };
    return { start, end: 'no estimate yet', late: false, ended: false };
  }

  function descendants(list, out) {
    out = out || [];
    for (const c of list || []) { out.push(c); descendants(c.children, out); }
    return out;
  }

  /** "2 jobs, 1 helper" for everything nested under a row (children of children too). */
  function workSummary(list) {
    const all = descendants(list);
    const parts = [];
    for (const [kind, one, many] of KIND_COUNT) {
      const n = all.filter((c) => c.kind === kind).length;
      if (n) parts.push(n + ' ' + (n === 1 ? one : many));
    }
    const other = all.length - parts.reduce((s, p) => s + parseInt(p, 10), 0);
    if (other > 0) parts.push(other + (other === 1 ? ' other' : ' others'));
    return parts.join(', ');
  }

  const agentName = (it) => (it.agent && (it.agent.display || it.agent.name)) || '';

  function timeBlock(it, now) {
    const w = etaWords(it, now);
    return '<div class="tv-times">' +
      (w.start ? '<div class="tv-t">' + esc(w.start) + '</div>' : '') +
      (w.end ? '<div class="tv-t tv-end' + (w.late ? ' tv-late' : '') + (w.ended ? ' tv-ended' : '') + '">' + esc(w.end) + '</div>' : '') + '</div>';
  }

  function isOpen(open, id, dflt) { return open && id in open ? !!open[id] : dflt; }

  /** A nested row. One with work of its own under it is a button over its whole header, like a top row. */
  function childRow(c, now, open) {
    const title = !c.withheld && c.title ? c.title : '';
    const who = agentName(c);
    const kids = c.children || [];
    const line = '<span class="tv-line"><span class="tv-main"><span class="tv-title"><span class="tv-kind">' + esc(kindWord(c)) + '</span>' + (title ? ' ' + esc(title) : '') + '</span>' +
      (who ? '<span class="tv-sub">' + esc(who) + '</span>' : '') + '</span>' + timeBlock(c, now) + '</span>';
    if (!kids.length) return '<li class="tv-child">' + line + '</li>';
    const id = String(c.id || '');
    const kk = 'kid:' + id;
    const on = isOpen(open, kk, false);
    return '<li class="tv-child"><button type="button" class="tv-btn tv-rowbtn tv-childbtn" data-tv="' + esc(kk) + '" aria-expanded="' + on + '" aria-controls="tv-k-' + esc(id) + '">' +
      '<span class="tv-chev" aria-hidden="true">▸</span>' + line + '</button>' +
      '<ul class="tv-kids" id="tv-k-' + esc(id) + '"' + (on ? '' : ' hidden') + '>' + kids.map((k) => childRow(k, now, open)).join('') + '</ul></li>';
  }

  function row(it, now, open, viewerKey) {
    const id = String(it.id || '');
    const kids = it.children || [];
    const expandable = !!(it.words || kids.length);
    const step = it.step || (isEnded(it) ? '' : it.kind === 'turn' ? 'Answering you' : 'Working');
    const who = agentName(it);
    const sub = [who, step].filter(Boolean).join(' · ');
    const title = !it.withheld && it.title ? it.title : kindWord(it);
    const mine = !!(viewerKey && it.asker && it.asker.key != null && String(it.asker.key) === String(viewerKey));
    const asker = it.asker && it.asker.name ? '<div class="tv-asker">' + (mine ? 'You' : esc(it.asker.name)) + ' asked</div>'
      : it.startedBy ? '<div class="tv-asker">Started by ' + esc(it.startedBy) + '</div>' : '';
    const on = isOpen(open, id, false);
    const head = '<div class="tv-main">' + asker + '<div class="tv-title">' + esc(title) + '</div>' +
      (sub ? '<div class="tv-sub">' + esc(sub) + '</div>' : '') + '</div>' + timeBlock(it, now);
    let body = '';
    if (expandable) {
      const wk = 'work:' + id;
      const wOn = isOpen(open, wk, false);
      body = '<div class="tv-body" id="tv-b-' + esc(id) + '"' + (on ? '' : ' hidden') + '>' +
        (it.words ? '<blockquote class="tv-words">“' + esc(it.words) + '”</blockquote>' : '') +
        (kids.length ? '<button type="button" class="tv-btn tv-work" data-tv="' + esc(wk) + '" aria-expanded="' + wOn + '" aria-controls="tv-w-' + esc(id) + '">' +
          '<span class="tv-chev" aria-hidden="true">▸</span> Work behind it: ' + esc(workSummary(kids)) + '</button>' +
          '<ul class="tv-kids" id="tv-w-' + esc(id) + '"' + (wOn ? '' : ' hidden') + '>' + kids.map((k) => childRow(k, now, open)).join('') + '</ul>' : '') +
        '</div>';
    }
    return '<li class="tv-row' + (it.withheld ? ' tv-withheld' : '') + '" data-state="' + esc(it.state || '') + '">' +
      (expandable
        ? '<button type="button" class="tv-btn tv-rowbtn" data-tv="' + esc(id) + '" aria-expanded="' + on + '" aria-controls="tv-b-' + esc(id) + '"><span class="tv-chev" aria-hidden="true">▸</span><span class="tv-line">' + head + '</span></button>'
        : '<div class="tv-rowbtn tv-flat"><span class="tv-chev tv-nochev" aria-hidden="true"></span><span class="tv-line">' + head + '</span></div>') +
      body + '</li>';
  }

  function section(key, title, list, now, open, dflt, emptyWords, viewerKey) {
    const on = isOpen(open, 'sec:' + key, dflt);
    return '<section class="tv-sec" data-sec="' + key + '"><h3 class="tv-h"><button type="button" class="tv-btn tv-sechead" data-tv="sec:' + key + '" aria-expanded="' + on + '" aria-controls="tv-s-' + key + '">' +
      '<span class="tv-chev" aria-hidden="true">▸</span> ' + esc(title) + '</button></h3>' +
      '<ul class="tv-list" id="tv-s-' + key + '"' + (on ? '' : ' hidden') + '>' +
      (list.length ? list.map((it) => row(it, now, open, viewerKey)).join('') : '<li class="tv-none">' + esc(emptyWords) + '</li>') + '</ul></section>';
  }

  /** Rows running late first; the rest keep the order they came in. Returns a new list. */
  const lateFirst = (list) => list.filter((t) => t && t.eta && t.eta.late && !isEnded(t)).concat(list.filter((t) => !(t && t.eta && t.eta.late && !isEnded(t))));

  function render(data, opts) {
    opts = opts || {};
    const now = Number.isFinite(opts.now) ? opts.now : data && Number.isFinite(data.now) ? data.now : Date.now();
    const open = opts.open || {};
    // A press of Refresh always shows it did something: 'Refreshing…' while it fetches, then 'Updated just now' for a few seconds.
    const updated = data && Number.isFinite(data.now) ? '<div class="tv-updated" role="status">' + (opts.busy ? 'Refreshing…' : opts.justNow ? 'Updated just now' : 'Updated ' + esc(fmtTime(data.now, now))) + '</div>' : '';
    const head = '<div class="tv-head"><div class="tv-headtext">' + (opts.heading === false ? '' : '<h2 class="tv-name">Tasks</h2>') + updated + '</div>' +
      '<button type="button" class="tv-btn tv-refresh" data-tv-refresh aria-label="Refresh"' + (opts.busy ? ' aria-busy="true" aria-disabled="true"' : '') + '><span aria-hidden="true">↻</span> ' + (opts.busy ? 'Refreshing…' : 'Refresh') + '</button></div>';
    let body;
    if (!data) {
      body = '<p class="tv-note" role="status">' + (opts.error ? 'Could not load the tasks. Try Refresh.' : 'Loading…') + '</p>';
    } else {
      const yours = Array.isArray(data.yours) ? data.yours : [];
      const other = Array.isArray(data.other) ? data.other : [];
      if (!yours.length && !other.length) body = '<p class="tv-note">Nothing is being worked on right now.</p>';
      else body = section('yours', 'Your tasks', lateFirst(yours), now, open, true, 'None of your tasks are running right now.', opts.viewerKey) +
        section('other', 'Other work (' + other.length + ')', other, now, open, true, 'Nothing else is running.', opts.viewerKey);
      if (opts.error) body = '<p class="tv-note tv-late" role="status">Could not refresh. Showing the last list.</p>' + body;
    }
    return '<div class="tv-view">' + head + body + '</div>';
  }

  const CSS = `
.tv { color: var(--text); font-size: 14px; line-height: 1.4; box-sizing: border-box; max-width: 100%; overflow-wrap: anywhere; }
.tv *, .tv *::before, .tv *::after { box-sizing: border-box; }
.tv-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: nowrap; margin-bottom: 8px; }
.tv-headtext { min-width: 0; }
.tv-refresh { flex: none; white-space: nowrap; }
.tv-updated { white-space: nowrap; }
.tv-name { margin: 0; font-size: 18px; }
.tv-updated { font-size: 12px; color: var(--text-dim); }
.tv-btn { font: inherit; color: inherit; background: none; border: 1px solid transparent; border-radius: 8px; cursor: pointer; min-height: 36px; text-align: left; }
.tv-refresh { border-color: var(--border); background: var(--bg-card); padding: 0 12px; text-align: center; }
.tv-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.tv-sec { margin: 8px 0; }
.tv-h { margin: 0; font-size: 15px; }
.tv-sechead { width: 100%; padding: 6px 8px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
.tv-list, .tv-kids { list-style: none; margin: 0; padding: 0; }
.tv-list[hidden], .tv-kids[hidden], .tv-body[hidden] { display: none; }
.tv-row { border: 1px solid var(--border); background: var(--bg-card); border-radius: 10px; margin: 6px 0; overflow: hidden; }
.tv-rowbtn { width: 100%; display: flex; align-items: flex-start; gap: 6px; padding: 8px 10px; border: 0; border-radius: 0; min-height: 36px; }
.tv-flat { cursor: default; }
.tv-chev { display: inline-block; flex: none; width: 1em; color: var(--text-dim); transition: transform .12s; }
.tv-nochev { visibility: hidden; }
[aria-expanded="true"] > .tv-chev, [aria-expanded="true"] > .tv-line .tv-chev { transform: rotate(90deg); }
.tv-line { display: flex; flex: 1 1 auto; min-width: 0; flex-wrap: wrap; gap: 4px 12px; justify-content: space-between; }
.tv-main { flex: 1 1 12em; min-width: 0; }
.tv-title { font-weight: 600; overflow-wrap: anywhere; }
.tv-asker { font-size: 12px; color: var(--text-dim); }
.tv-sub { font-size: 13px; color: var(--text-dim); overflow-wrap: anywhere; }
.tv-times { flex: 0 1 auto; text-align: right; font-size: 12px; color: var(--text-dim); min-width: 0; margin-left: auto; }
.tv-end { color: var(--text); }
.tv-late { color: var(--warning); }
.tv-ended { color: var(--text-dim); }
.tv-body { padding: 0 10px 8px 26px; }
.tv-words { margin: 2px 0 8px; padding: 4px 10px; border-left: 3px solid var(--border); color: var(--text); font-style: italic; overflow-wrap: anywhere; }
.tv-work { width: 100%; padding: 4px 6px; display: flex; gap: 6px; color: var(--text-dim); }
.tv-kids { margin-top: 4px; }
.tv-kids .tv-kids { margin-left: 14px; padding-left: 8px; border-left: 2px solid var(--border); }
.tv-child { margin: 6px 0; padding: 6px 8px; border: 1px solid var(--border); border-radius: 8px; }
.tv-child > .tv-line { display: flex; }
.tv-main, .tv-title, .tv-sub { display: block; }
.tv-childbtn { padding: 0; min-height: 32px; }
.tv-kind { display: inline-block; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .03em; color: var(--accent); margin-right: 4px; }
.tv-note, .tv-none { color: var(--text-dim); margin: 12px 4px; }
.tv-phone .tv-btn, .tv-phone .tv-rowbtn { min-height: 44px; }
.tv-phone { font-size: 15px; }
@media (max-width: 700px) { .tv .tv-btn, .tv .tv-rowbtn { min-height: 44px; } }
`;

  const st = { box: null, open: {}, data: null, error: false, seq: 0, poll: null, soon: null, html: '', onClick: null, onVisible: null, viewerKey: null, heading: true };

  function ensureStyle() {
    if (typeof document === 'undefined' || document.getElementById('tasks-view-style')) return;
    const s = document.createElement('style');
    s.id = 'tasks-view-style';
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  async function load() {
    try {
      const r = await fetch('/api/tasks', { credentials: 'include', cache: 'no-store' });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.ok !== false ? j : null;
    } catch { return null; }
  }

  function live() {
    if (st.box && st.box.isConnected) return true;
    if (st.box) close();   // the panel was taken off the page (Esc, the Close button): stop every timer
    return false;
  }

  function paint() {
    if (!live()) return;
    const vk = typeof st.viewerKey === 'function' ? st.viewerKey() : st.viewerKey;
    const html = render(st.data, { open: st.open, error: st.error, viewerKey: vk, heading: st.heading, busy: !!st.busy, justNow: !!st.justNow });
    if (html === st.html) return;
    st.html = html;
    const keep = [];
    for (let n = st.box; n; n = n.parentElement) if (n.scrollTop) keep.push([n, n.scrollTop]);
    const a = document.activeElement;
    const focusKey = a && st.box.contains(a) ? (a.getAttribute('data-tv') || (a.hasAttribute('data-tv-refresh') ? '\u0000refresh' : null)) : null;
    st.box.innerHTML = html;
    for (const [n, top] of keep) n.scrollTop = top;
    if (focusKey) {
      const el = focusKey === '\u0000refresh' ? st.box.querySelector('[data-tv-refresh]') : [...st.box.querySelectorAll('[data-tv]')].find((e) => e.getAttribute('data-tv') === focusKey);
      if (el && el.focus) el.focus({ preventScroll: true });
    }
  }

  async function refresh() {
    if (!live()) return null;
    const seq = ++st.seq;
    const j = await load();
    if (seq !== st.seq || !live()) return j;   // a newer fetch is on its way, or the view closed
    if (j) { st.data = j; st.error = false; } else st.error = true;
    paint();
    return j;
  }

  /** The Refresh button: 'Refreshing…' at once, then the list redrawn with 'Updated just now' (5 s), or 'Could not refresh' on a failure. */
  async function manualRefresh() {
    if (!live() || st.busy) return;
    const box = st.box;   // a panel closed and opened again meanwhile is not this press's
    st.busy = true; st.justNow = false; st.html = ''; paint();
    let j = null;
    try { j = await refresh(); } finally { if (st.box === box) st.busy = false; }
    if (!live() || st.box !== box) return;
    st.justNow = !!j; st.html = ''; paint();
    if (st.justTimer) clearTimeout(st.justTimer);
    st.justTimer = j ? setTimeout(() => { st.justTimer = null; st.justNow = false; st.html = ''; if (live()) paint(); }, 5000) : null;
  }

  /** The `tasks_changed` event arrived: look again after about a second (calls close together become one). */
  function onChanged() {
    if (!st.box || st.soon) return;
    st.soon = setTimeout(() => { st.soon = null; if (live() && !hidden()) refresh(); }, DEBOUNCE_MS);   // hidden: the visibility event refreshes once it shows again
  }

  const hidden = () => typeof document !== 'undefined' && document.hidden === true;
  function onVisible() { if (!hidden() && live()) refresh(); }

  function onClick(e) {
    const t = e.target && e.target.closest ? e.target.closest('[data-tv], [data-tv-refresh]') : null;
    if (!t || !st.box || !st.box.contains(t)) return;
    if (t.hasAttribute('data-tv-refresh')) { manualRefresh(); return; }
    const key = t.getAttribute('data-tv');
    const now = t.getAttribute('aria-expanded') !== 'true';
    st.open[key] = now;
    t.setAttribute('aria-expanded', String(now));
    const target = document.getElementById(t.getAttribute('aria-controls'));
    if (target) target.hidden = !now;
    st.html = '';   // the next repaint is built from st.open
  }

  /** Draw the view into `container` and keep it current. opts: phone (bigger tap targets), viewerKey, heading (false: the host has a title bar). */
  function open(container, opts) {
    if (!container) return;
    close();
    ensureStyle();
    st.box = container;
    st.error = false;
    st.html = '';
    st.viewerKey = opts && opts.viewerKey != null ? opts.viewerKey : null;   // a value, or a function read at each draw (who is signed in)
    st.heading = !(opts && opts.heading === false);
    st.data = null;   // a new person never sees the previous list
    container.classList.add('tv');
    if (opts && opts.phone) container.classList.add('tv-phone');
    st.onClick = onClick;
    container.addEventListener('click', st.onClick);
    if (typeof document !== 'undefined' && document.addEventListener) { st.onVisible = onVisible; document.addEventListener('visibilitychange', st.onVisible); }
    paint();
    refresh();
    st.poll = setInterval(() => { if (live() && !hidden()) refresh(); }, POLL_MS);
  }

  function close() {
    if (st.poll) clearInterval(st.poll);
    if (st.soon) clearTimeout(st.soon);
    if (st.justTimer) clearTimeout(st.justTimer);
    st.poll = null; st.soon = null; st.justTimer = null; st.busy = false; st.justNow = false;
    if (st.box && st.onClick) st.box.removeEventListener('click', st.onClick);
    if (st.onVisible && typeof document !== 'undefined') document.removeEventListener('visibilitychange', st.onVisible);
    st.box = null; st.onClick = null; st.onVisible = null; st.seq++;
  }

  /** Test hook: the view's own state (no DOM needed). */
  return { render, fmtTime, etaWords, workSummary, load, open, close, refresh, onChanged, POLL_MS, DEBOUNCE_MS, _state: st };
});
