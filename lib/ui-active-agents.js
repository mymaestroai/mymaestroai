'use strict';
/**
 * ui-active-agents.js — the "Active" section at the top of the agent list, on the desktop page (app.js) and the phone
 * page (mobile.js). The pages carry byte-identical copies between the markers below; test/ui-active-agents.test.js
 * proves the copies match and tests the rules here.
 *
 *   activeBusyFrom(statusMap, localBusy, visibleNames) -> { <name>: sinceMs }
 *       Who is working right now, among the agents this person sees (visibleNames). statusMap is the hub's status feed
 *       { <name>: { busy, busySince, pendingQuestion, worker?, parent? } }; an entry counts when busy or pendingQuestion.
 *       A temporary worker (entry.worker === true, or no `worker` field and a name starting "tw-") is never its own row:
 *       its parent counts as working instead. localBusy maps names this page streams a reply for to the ISO time it
 *       started. sinceMs is the earliest known start (Date.now() when nothing says), used for the order.
 *   activeJobsFrom(jobs, visibleNames) -> { <owner>: { names: [job names, oldest first], since: earliest startedAt (ms), count } }
 *       The agents' detached background jobs (GET /api/jobs: [{ id, name, owner, status, startedAt, ... }]) that count
 *       (status 'running' or 'cancelling'), grouped by owner, for owners this person sees. Entries without an owner are
 *       skipped; a name is trimmed and a missing or empty one becomes 'job'.
 *   activeJobLead(info) -> 'Background job: ' + the oldest job's name ('' for no info). The name is not shortened (CSS truncates).
 *   activeJobLabel(info, now) -> one line: activeJobLead(info) + activeJobTail(info, now), e.g. 'Background job: sync + 1 more · 4 min'.
 *       The time since info.since reads '<1 min', '4 min', '1 h 5 min', '2 h'. '' for no info.
 *   activeJobTail(info, now) -> the part after the name, ' + N more · 4 min' (or ' · 4 min'): the pages draw it in its own
 *       span that never shrinks, so only the name is cut short when the line is too long. '' for no info.
 *   activeJobTitle(info)  -> the full job names joined with a newline (the tooltip).
 *   activeStep(state, input) -> next state      (pure; the caller keeps the returned state)
 *       state  { rows: [{ name, since, doneAt }] }  (start with activeInitial())
 *       input  { busy: <activeBusyFrom result>, now, held, enabled, lingerMs = 3000 }
 *       - An agent is working only when it is in busy. An agent that only runs a background job is not busy and has no row
 *         (the pages show its job line on its normal row instead); a row's since is the earliest start known.
 *       - enabled false: no rows.
 *       - A row whose agent is working again is not done (back-to-back turns keep one row).
 *       - A row whose agent stopped is marked done (doneAt = now) and stays for lingerMs, then leaves.
 *       - A newly working agent joins at the bottom; on the first fill (no rows yet) the rows are ordered by since.
 *       - held true (pointer over the list or a finger down on it): nothing joins or leaves, so the rows below do not
 *         move; the done marks still update. The caller sets held false when the pointer leaves or after 2 s without
 *         movement, and steps again.
 *   activeTurnStart(open, agent, turnId) / activeTurnEnd(open, agent, turnId) -> true while the agent still has a turn open
 *       open is the page's { <agent>: [turnIds] } (mutated in place). The hub can start an agent's next turn before the
 *       previous one has ended (a delivery or an interjection during a reply), so a turn_end must not mark the agent idle
 *       while another of its turns is open. A turn_end without a turnId, or for a turn this page never saw start, closes
 *       nothing else and reports what is left open.
 *   activeChanged(a, b)   true when two states would draw differently (names, order or done marks).
 *   activeMembersChanged(a, b)   true when the names or their order differ (rows join, leave or move); a done mark alone
 *       is not a membership change, so a page can update that row in place.
 *   activeTitle(state)    "Active 3" (the count of rows, done ones included).
 *   activeLine(busy, labelOf, max = 3) -> { count, shown: [{ name, label }], rest: [{ name, label }] }
 *       The Teams view's one compact line, "⚡ Working: Hazel, Birch +2". busy is an activeBusyFrom result; labelOf(name)
 *       gives the shown name (the name itself when it gives nothing). Ordered by shown name, so names do not reshuffle as
 *       agents start and stop; the first max are shown and the rest sit behind "+N" (rest.length is always N).
 */
// ── active agents helpers (begin) ──
function activeInitial() {
  return { rows: [] };
}
function activeIsWorker(name, entry) {
  return entry && typeof entry.worker === 'boolean' ? entry.worker : /^tw-/.test(name);
}
function activeBusyFrom(statusMap, localBusy, visibleNames) {
  const visible = new Set(visibleNames || []);
  const out = {};
  const mark = (name, iso) => {
    if (!visible.has(name)) return;
    const t = Date.parse(iso);
    const since = Number.isFinite(t) ? t : Date.now();
    out[name] = name in out ? Math.min(out[name], since) : since;
  };
  for (const [name, entry] of Object.entries(statusMap || {})) {
    if (!entry || !(entry.busy || entry.pendingQuestion)) continue;
    if (activeIsWorker(name, entry)) { if (entry.parent) mark(entry.parent, entry.busySince); }
    else mark(name, entry.busySince);
  }
  const local = localBusy instanceof Map ? [...localBusy.entries()] : Object.entries(localBusy || {});
  for (const [name, iso] of local) {
    const entry = (statusMap || {})[name];
    if (activeIsWorker(name, entry)) continue;
    mark(name, iso);
  }
  return out;
}
function activeJobsFrom(jobs, visibleNames) {
  const visible = new Set(visibleNames || []);
  const list = [];
  for (const j of Array.isArray(jobs) ? jobs : []) {
    if (!j || !j.owner || !visible.has(j.owner)) continue;
    if (j.status !== 'running' && j.status !== 'cancelling') continue;
    const t = typeof j.startedAt === 'number' ? j.startedAt : Date.parse(j.startedAt);
    list.push({ owner: j.owner, name: String(j.name == null ? '' : j.name).trim() || 'job', at: Number.isFinite(t) ? t : Date.now() });
  }
  list.sort((a, b) => a.at - b.at);                           // oldest first (the sort is stable)
  const out = {};
  for (const j of list) {
    const o = out[j.owner] || (out[j.owner] = { names: [], since: j.at, count: 0 });
    o.names.push(j.name); o.count++;
  }
  return out;
}
function activeJobTail(info, now) {
  if (!info || !info.count) return '';
  const m = Math.max(0, Math.floor(((now == null ? Date.now() : now) - info.since) / 60000));
  const t = m < 1 ? '<1 min' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${info.count > 1 ? ` + ${info.count - 1} more` : ''} \u00B7 ${t}`;
}
function activeJobLead(info) {
  if (!info || !info.count) return '';
  return 'Background job: ' + info.names[0];
}
function activeJobLabel(info, now) {
  return activeJobLead(info) + activeJobTail(info, now);
}
function activeJobTitle(info) {
  return info && info.names ? info.names.join('\n') : '';
}
function activeStep(state, input) {
  const { busy = {}, now = Date.now(), held = false, enabled = true, lingerMs = 3000 } = input || {};
  if (!enabled) return { rows: [] };
  const prev = (state && state.rows) || [];
  const rows = [];
  for (const r of prev) {
    if (r.name in busy) { rows.push({ name: r.name, since: Math.min(r.since, busy[r.name]), doneAt: null }); continue; }
    const doneAt = r.doneAt == null ? now : r.doneAt;
    if (!held && now - doneAt >= lingerMs) continue;          // leaves the section
    rows.push({ name: r.name, since: r.since, doneAt });
  }
  if (held) return { rows };                                  // nothing joins while the list is held
  const have = new Set(rows.map(r => r.name));
  const joining = Object.keys(busy).filter(n => !have.has(n)).map(n => ({ name: n, since: busy[n], doneAt: null }));
  joining.sort((a, b) => (a.since - b.since) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { rows: rows.concat(joining) };
}
function activeChanged(a, b) {
  const x = (a && a.rows) || [], y = (b && b.rows) || [];
  if (x.length !== y.length) return true;
  for (let i = 0; i < x.length; i++) if (x[i].name !== y[i].name || (x[i].doneAt == null) !== (y[i].doneAt == null)) return true;
  return false;
}
function activeMembersChanged(a, b) {
  const x = (a && a.rows) || [], y = (b && b.rows) || [];
  if (x.length !== y.length) return true;
  for (let i = 0; i < x.length; i++) if (x[i].name !== y[i].name) return true;
  return false;
}
function activeTitle(state) {
  return `Active ${((state && state.rows) || []).length}`;
}
function activeLine(busy, labelOf, max) {
  const n = Number.isFinite(max) && max > 0 ? Math.floor(max) : 3;
  const items = Object.keys(busy || {}).map((name) => {
    const l = typeof labelOf === 'function' ? labelOf(name) : '';
    return { name, label: String(l == null || l === '' ? name : l) };
  });
  items.sort((a, b) => a.label.localeCompare(b.label) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { count: items.length, shown: items.slice(0, n), rest: items.slice(n) };
}
function activeTurnStart(open, agent, turnId) {
  if (!open || !agent) return false;
  const ids = open[agent] || (open[agent] = []);
  if (turnId && ids.indexOf(turnId) < 0) ids.push(turnId);
  if (ids.length > 20) ids.splice(0, ids.length - 20);   // a lost turn_end must not pin the agent busy forever
  return ids.length > 0;
}
function activeTurnEnd(open, agent, turnId) {
  if (!open || !agent) return false;
  const ids = open[agent] || [];
  const i = turnId ? ids.indexOf(turnId) : -1;
  if (i >= 0) ids.splice(i, 1);
  if (!ids.length) delete open[agent];
  return ids.length > 0;
}
// ── active agents helpers (end) ──

module.exports = { activeLine, activeTurnStart, activeTurnEnd, activeInitial, activeBusyFrom, activeJobsFrom, activeJobLead, activeJobLabel, activeJobTail, activeJobTitle, activeStep, activeChanged, activeMembersChanged, activeTitle };
