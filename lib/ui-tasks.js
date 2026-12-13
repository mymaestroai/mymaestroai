/**
 * ui-tasks.js — the Tasks view (shared by index.html and mobile.html), version 3: projects.
 *
 * Draws GET /api/tasks (v3, see the Tasks view v3 contract):
 *   { ok, v: 3, now, dayStart, projects: [Project], housekeeping: [Item] }
 * A project is one thing the person asked for; the work behind it (hand-offs, jobs, research, helpers) is listed inside it
 * and never counted. Housekeeping is upkeep the agents run by themselves (admins only; folded; never counted).
 *
 * Top: the summary line (projects only: "2 waiting for you", "5 working", "2 queued", "5 finished today"), each part jumping to
 * its section, then "Updated 6:42 AM" and Refresh.
 * Sections, in order: Waiting for you (only with rows, open), Working now (always, open), Queued (with rows, open),
 * Finished today (with rows, open on its newest three, then "Show N more"; a failed project is never folded away),
 * Earlier (folded, 20 at a time; a failed project still shown), Housekeeping (only with items, folded).
 *
 * Every word on screen is in WORDS (below), so the wording can change in one place. Small pieces:
 *   projectRow(p, ctx)   the folded row: chip, lead, "+N helping", ▸ / title / a labelled line / time words and its one link
 *   details(p, ctx)      the opened part: What this is, who asked and their words, Who is on it, Started, Work behind this, links
 *   workList(p, ctx)     "Work behind this (N)" with its counts, folded; unfolded five items, then "Show N more"
 *   workItem(it, now)    one item: icon, agent, kind, chip / its line, "resumed once", how old it is
 *   housekeeping(list, ctx)  the Housekeeping section's inside
 *   section(key, title, count, on, body, extra)  a section with its 40 px header (the whole header is the press target)
 *
 * Pure (tested in Node):
 *   render(data, opts)   the whole view as an HTML string (escaped). opts: { now, open: { <id>|'sec:<key>'|'work:<id>': bool },
 *                        shown: { earlier: n, today: bool, hk: bool, 'work:<id>': bool, 'words:<id>': bool },
 *                        hold: { <section>: [ids] } (keep that order), place: { <id>: <section> } (keep that section),
 *                        orderOut: {} (filled with each section's project ids as drawn), error, busy, justNow, heading: false }
 *   layout(data, opts)   the sections as sorted lists of projects (the same lists render() draws)
 *   line3(p), line4(p, now)  the words of the row's lines 3 and 4
 *   fmtTime(ms, now)     "1:25 PM", or "Nov 28, 3:41 PM" on another day (the chat's own clock form, in the page's locale)
 * Browser part (window.TasksView):
 *   open(container, opts)  draws into the container, fetches, listens for clicks, polls every 30 s while it is on the page.
 *                          opts: phone, heading, viewerKey (who is signed in: a value or a function; the folded/open sections
 *                          are remembered per person on this device), openChat(agentName, requestId), openSchedule()
 *                          opts.focus: a project id (or a hand-off id inside one): at the first draw with the list that row is opened, its
 *                          section too if folded (not remembered), scrolled to the middle and outlined (tv-focus) for about 2 s
 *   focus(id)              the same, for a view that is already open. An id not in the list: nothing happens (the focus is dropped)
 *   close()                stops every timer
 *   refresh()              fetch now      onChanged()  the `tasks_changed` event arrived: fetch again after about a second
 *   load()                 fetch /api/tasks (resolves to the answer, or null)
 * A refresh updates the drawn rows in place (keyed by data-key): open rows stay open, sections keep their state, the scroll stays.
 * While the pointer is over the list, or while a row is open, that row keeps its place and its section: it moves only once both are gone.
 *
 * No DOM access at load. Browser: window.TasksView. Node (tests): module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.TasksView = api;
})(typeof window !== 'undefined' ? window : null, function () {
  // ── every word on screen ──
  const WORDS = {
    heading: 'Tasks',
    refresh: 'Refresh',
    refreshing: 'Refreshing…',
    updatedAt: 'Updated {t}',
    updatedJustNow: 'Updated just now',
    loading: 'Loading…',
    loadFailed: 'Could not load the tasks. Try Refresh.',
    refreshFailed: 'Could not refresh. Showing the last list.',
    empty: 'Nothing is being worked on right now.',
    emptyHint: 'Ask your lead agent for something and it shows up here.',
    noneWorking: 'Nothing is being worked on right now.',
    summary: { waiting: '{n} waiting for you', working: '{n} working', nothingWorking: 'nothing working', queued: '{n} queued', today: '{n} finished today' },
    sections: { waiting: 'Waiting for you', working: 'Working now', queued: 'Queued', scheduled: 'Scheduled', today: 'Finished today', earlier: 'Earlier', housekeeping: 'Housekeeping' },
    // the Scheduled group: tasks waiting for a later time (a calendar, never counted as work)
    nextRun: 'Next run {t}',
    repeats: 'repeats',
    inProject: 'in {title}',
    failedCount: '{n} failed',
    showMore: 'Show {n} more',
    allDone: ' (all done)',
    // the six chips: a sign and a word each
    chips: { working: ['⏳', 'Working'], waiting_you: ['❓', 'Waiting for you'], queued: ['◷', 'Queued'], done: ['✓', 'Done'], failed: ['✕', 'Failed'], stopped: ['■', 'Stopped'] },
    // line 3: the server sends its label; these stand in when it sends none
    labels: { waiting_you: 'Needs your answer:', working: 'Now:', queued: 'Not started:', done: 'Result:', failed: 'Failed:', stopped: 'Stopped:' },
    noLine: { waiting_you: 'Asks you something in the chat.', working: 'Started. No progress reported yet.', queued: 'Waiting to start.', done: 'Finished.', failed: 'It stopped with an error.', stopped: 'Stopped.' },
    helping: '+{n} helping',
    untitled: 'A request',
    anotherAgent: 'Another agent',
    // line 4: time words
    expected: 'expected about {t}',
    late: '⚠ Late: was expected {t}',
    noEstimate: 'no estimate yet',
    updatedAgo: 'updated {n} min ago',
    updatedNow: 'updated just now',
    stale: '⚠ No update for {d}',
    askedAgo: 'asked {n} min ago',
    askedNow: 'asked just now',
    askedAt: 'asked {t}',
    startedAt: 'started {t}',
    finishedAt: 'finished {t}',
    failedAt: 'failed {t}',
    stoppedAt: 'stopped {t}',
    dueAt: 'due {t}',
    minutes: '{m} min',
    hours: '{h} h',
    // the row's one link, by the link's kind
    links: { question: 'Go to the question →', report: 'Read the report →', chat: 'Open the chat →' },
    // the opened row
    whatThis: 'What this is',
    youAsked: 'You asked {lead} at {time}',
    youAskedOn: 'You asked {lead} on {date} at {time}',
    theyAsked: '{name} asked {lead} at {time}',
    theyAskedOn: '{name} asked {lead} on {date} at {time}',
    someone: 'Someone',
    moreWords: 'more',
    whoIsOn: 'Who is on it',
    leadMark: ' (lead)',
    started: 'Started',
    workBehind: 'Work behind this',
    workCounts: { working: '{n} working', waiting_you: '{n} waiting', queued: '{n} queued', done: '{n} done', failed: '{n} failed', stopped: '{n} stopped' },
    resumedOnce: 'picked up again after a break',
    resumedTimes: 'picked up again {n} times',
    openChatWith: 'Open the chat with {name}',
    // a waiting item: the question itself, who asked, an answer box, and the ways on
    waiting: { askedBy: 'Asked by {name}, {time}', answerLabel: 'Your answer', answerHint: 'Type your answer here', send: 'Send', notNeeded: 'Not needed', goTo: 'Go to the question',
      older: 'Older', clearFailed: 'Could not clear it. Try again.', furtherUp: 'The question is further up in this chat.' },
    detailsFor: 'Details: {title}',
    // stopping a project (the opened row): a button, then a confirm in place
    stop: { button: 'Stop…', ask: 'Stop “{title}”?', keeps: 'Finished work, reports and files are kept.', go: 'Stop', keep: 'Keep running', busy: 'Stopping…', stoppingLabel: 'Stopping:', stoppingText: 'this takes up to half a minute.',
      failed: 'Could not stop it. Try again.', someFailed: 'Some of it could not be stopped: {why}' },
    // the server answered, but not with the projects (an older Maestro is still running)
    oldServer: 'Restart your Maestro to see the new Tasks view.',
    oldServerMember: 'Your Maestro needs a restart to show the new Tasks view. Ask the person who runs it to restart it.',
    restart: 'Restart',
    oldDue: 'due {t}',
    // the sidebar's link to this view, with the numbers of the summary line
    link: { base: 'Tasks', sep: ': ', join: ' · ', arrow: ' →', aria: 'Open Tasks: what your agents are working on' },
    // housekeeping
    hkNote: 'Upkeep your agents run by themselves. Not part of anything you asked for.',
    kindFallback: 'Task',
  };

  const POLL_MS = 30000;
  const DEBOUNCE_MS = 1000;
  const MIN = 60000;
  const LATE_MS = 5 * MIN;       // late: now > eta.at + 5 min
  const STALE_MS = 30 * MIN;     // no update: working and now - lineAt > 30 min
  const PAGE = 20;               // Earlier: 20 at a time
  const TODAY_SHOWN = 3;         // Finished today: the newest three without a press
  const WORK_SHOWN = 5;          // Work behind this: five items, then "Show N more"
  const HK_SHOWN = 4;            // Housekeeping: four items, then "Show N more"
  const SECTIONS = ['waiting', 'working', 'queued', 'today', 'earlier'];
  const ENDED = new Set(['done', 'failed', 'stopped']);
  const CHIP_CLASS = { working: 'work', waiting_you: 'wait', queued: 'idle', done: 'done', failed: 'fail', stopped: 'idle' };
  const OPEN_BY_DEFAULT = { waiting: true, working: true, queued: true, scheduled: false, today: true, earlier: false, housekeeping: false };
  const ITEM_ORDER = { working: 0, waiting_you: 1, queued: 2, done: 3, failed: 3, stopped: 3 };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
  const fill = (s, o) => String(s).replace(/\{(\w+)\}/g, (_, k) => (o && o[k] != null ? String(o[k]) : ''));
  const obj = (v) => (v && typeof v === 'object' ? v : null);

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }
  function clock(d) { return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/[  ]/g, ' '); }   // the chat's form (app.js, mobile.js)
  function dateWords(d) { return d.toLocaleDateString([], { month: 'short', day: 'numeric' }).replace(/[  ]/g, ' '); }

  /** "1:25 PM" today; "Nov 28, 3:41 PM" on another day. */
  function fmtTime(ms, now) {
    if (num(ms) == null) return '';
    const d = new Date(ms);
    const n = new Date(num(now) != null ? now : Date.now());
    if (sameDay(d, n)) return clock(d);
    return dateWords(d) + ', ' + clock(d);
  }

  /** "40 min", "1 h 10 min" */
  function dur(ms) {
    const m = Math.max(0, Math.floor(ms / MIN));
    if (m < 60) return fill(WORDS.minutes, { m });
    const h = Math.floor(m / 60), r = m % 60;
    return fill(WORDS.hours, { h }) + (r ? ' ' + fill(WORDS.minutes, { m: r }) : '');
  }

  const stateOf = (r) => {
    const s = r && r.state;
    if (s === 'waiting_you' || s === 'queued' || s === 'done' || s === 'failed' || s === 'stopped') return s;
    if (s === 'cancelled' || s === 'interrupted') return 'stopped';
    return 'working';
  };
  const personOf = (p) => obj(p && p.person);
  const leadOf = (p) => obj(p && p.lead) || {};
  const leadName = (p) => str(leadOf(p).display || leadOf(p).name || WORDS.anotherAgent);
  const agentName = (it) => { const a = obj(it && it.agent) || {}; return str(a.display || a.name || WORDS.anotherAgent); };
  const iconOf = (a) => str((obj(a) || {}).icon || '');
  const askedKey = (p) => { const pr = personOf(p); return pr && num(pr.at) != null ? pr.at : num(p.startedAt) != null ? p.startedAt : 0; };
  const endedKey = (p) => (num(p.endedAt) != null ? p.endedAt : 0);
  const etaAt = (p) => (obj(p.eta) && num(p.eta.at) != null ? p.eta.at : null);
  const isLate = (p, now) => stateOf(p) === 'working' && etaAt(p) != null && now > etaAt(p) + LATE_MS;
  const isStale = (p, now) => stateOf(p) === 'working' && num(p.lineAt) != null && now - p.lineAt > STALE_MS;
  const updatedWords = (at, now) => { const m = Math.floor((now - at) / MIN); return m < 1 ? WORDS.updatedNow : fill(WORDS.updatedAgo, { n: m }); };
  const workOf = (p) => (p && Array.isArray(p.work) ? p.work.filter((it) => it && typeof it === 'object') : []);
  const isOpen = (open, key, dflt) => (open && Object.prototype.hasOwnProperty.call(open, key) ? !!open[key] : dflt);

  /** Line 3: { label, text, full } — the label in bold, then one sentence. "Needs your answer:" is never clamped. */
  const STOP_MARK_MS = 90000;
  /** A Stop was requested (answer 200) less than 90 s ago and the project has not ended in the latest answer. */
  function stopLive(p, ctx) {
    const mark = ctx && ctx.stopRequested ? ctx.stopRequested[str(p && p.id)] : null;
    if (typeof mark !== 'number' || !(Date.now() - mark < STOP_MARK_MS)) return false;
    const s = stateOf(p);
    return s !== 'stopped' && s !== 'done' && s !== 'failed';
  }

  function line3(p, ctx) {
    if (ctx && stopLive(p, ctx)) return { label: WORDS.stop.stoppingLabel, text: WORDS.stop.stoppingText, full: false };
    const s = stateOf(p);
    const l = obj(p && p.line) || {};
    const label = str(l.label).trim() || WORDS.labels[s];
    const text = str(l.text).trim() || WORDS.noLine[s];
    return { label, text, full: s === 'waiting_you' };
  }

  /** The row's one link: Go to the question / Read the report / Open the chat (waiting, done and failed rows only). */
  function rowLink(p) {
    const s = stateOf(p);
    const l = obj(p && p.link);
    if (!l || !l.agent || !WORDS.links[l.kind]) return null;
    if (s !== 'waiting_you' && s !== 'done' && s !== 'failed') return null;
    const req = l.kind === 'question' ? (l.requestId || null) : (l.turnId || null);
    return { label: WORDS.links[l.kind], agent: str(l.agent), req: req == null ? '' : str(req) };
  }

  /** Line 4: { parts: [{ text, warn }], link }. Working: the estimate (or late, or none) then updated (or no update). */
  function line4(p, now) {
    const s = stateOf(p);
    const t = (ms) => fmtTime(ms, now);
    const parts = [];
    const add = (text, warn) => { if (text) parts.push({ text, warn: !!warn }); };
    if (s === 'working') {
      if (isLate(p, now)) add(fill(WORDS.late, { t: t(etaAt(p)) }), true);
      else if (etaAt(p) != null) add(fill(WORDS.expected, { t: t(etaAt(p)) }));
      else add(WORDS.noEstimate);
      if (isStale(p, now)) add(fill(WORDS.stale, { d: dur(now - p.lineAt) }), true);
      else if (num(p.lineAt) != null) add(updatedWords(p.lineAt, now));
      else if (num(p.startedAt) != null) add(fill(WORDS.startedAt, { t: t(p.startedAt) }));
    } else if (s === 'waiting_you') {
      const since = num(p.waitingSince);
      if (since != null) {
        const m = Math.floor((now - since) / MIN);
        add(m >= 60 ? fill(WORDS.askedAt, { t: t(since) }) : m < 1 ? WORDS.askedNow : fill(WORDS.askedAgo, { n: m }));
      }
    } else if (s === 'queued') {
      const pr = personOf(p);
      const at = pr && num(pr.at) != null ? pr.at : num(p.startedAt);   // a queued project was asked for, not started
      if (at != null) add(fill(WORDS.askedAt, { t: t(at) }));
    } else if (num(p.endedAt) != null) {
      add(fill(s === 'done' ? WORDS.finishedAt : s === 'failed' ? WORDS.failedAt : WORDS.stoppedAt, { t: t(p.endedAt) }));
    }
    return { parts, link: rowLink(p) };
  }

  /** Stable order: rows drawn before keep their places (in `prev`), new rows follow in their sorted order. */
  function keep(list, prev) {
    if (!Array.isArray(prev) || !prev.length) return list;
    const at = new Map(prev.map((id, i) => [String(id), i]));
    return list.map((r, i) => [r, i]).sort((a, b) => {
      const x = at.has(String(a[0].id)) ? at.get(String(a[0].id)) : Infinity;
      const y = at.has(String(b[0].id)) ? at.get(String(b[0].id)) : Infinity;
      return x === y ? a[1] - b[1] : x - y;
    }).map((p) => p[0]);
  }

  /** The sections as sorted lists of projects, plus housekeeping. */
  function layout(data, opts) {
    opts = opts || {};
    const d = obj(data) || {};
    const now = num(opts.now) != null ? opts.now : num(d.now) != null ? d.now : Date.now();
    let dayStart = num(d.dayStart);
    if (dayStart == null) { const n = new Date(now); dayStart = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime(); }
    const projects = (Array.isArray(d.projects) ? d.projects : []).filter((p) => p && typeof p === 'object');
    const by = { waiting: [], working: [], queued: [], today: [], earlier: [] };
    const place = obj(opts.place) || {};
    for (const p of projects) {
      if (isOlder(p)) continue;   // the Older line (olderOf) holds these
      const s = stateOf(p);
      let k = s === 'waiting_you' ? 'waiting' : s === 'queued' ? 'queued' : s === 'working' ? 'working'
        : (num(p.endedAt) == null || p.endedAt >= dayStart ? 'today' : 'earlier');
      const held = place[String(p.id)];
      if (held && by[held]) k = held;   // open, or under the pointer: it stays in the section it was drawn in
      by[k].push(p);
    }
    const asked = (a, b) => askedKey(b) - askedKey(a);
    const warned = (p) => (isStale(p, now) || isLate(p, now) ? 0 : 1);
    by.waiting.sort(asked);
    by.queued.sort(asked);
    by.working.sort((a, b) => warned(a) - warned(b) || asked(a, b));
    by.today.sort((a, b) => endedKey(b) - endedKey(a));
    by.earlier.sort((a, b) => endedKey(b) - endedKey(a));
    const hold = obj(opts.hold) || {};
    for (const k of SECTIONS) by[k] = keep(by[k], hold[k]);
    const housekeeping = (Array.isArray(d.housekeeping) ? d.housekeeping : []).filter((it) => it && typeof it === 'object');
    const scheduled = (Array.isArray(d.scheduled) ? d.scheduled : []).filter((it) => it && typeof it === 'object');
    return { now, dayStart, ...by, scheduled, housekeeping, failedToday: by.today.filter((p) => stateOf(p) === 'failed') };
  }

  /** The summary line's parts: [{ k, words, cls }] — projects only. render() draws them; the sidebar's link uses the first two. */
  function summaryItems(L) {
    const sum = [];
    if (L.waiting.length) sum.push({ k: 'waiting', words: fill(WORDS.summary.waiting, { n: L.waiting.length }), cls: 'tv-jwait' });
    sum.push({ k: 'working', words: L.working.length ? fill(WORDS.summary.working, { n: L.working.length }) : WORDS.summary.nothingWorking, cls: '' });
    if (L.queued.length) sum.push({ k: 'queued', words: fill(WORDS.summary.queued, { n: L.queued.length }), cls: '' });
    if (L.today.length) sum.push({ k: 'today', words: fill(WORDS.summary.today, { n: L.today.length }), cls: '' });
    return sum;
  }
  const isV3 = (d) => !!d && typeof d === 'object' && d.v === 3 && Array.isArray(d.projects);

  /** The numbers of the summary line: { waiting, working, queued, today }, or null when the answer is not the projects answer. */
  function counts(data, opts) {
    if (!isV3(data)) return null;
    const L = layout(data, opts);
    return { waiting: L.waiting.length, working: L.working.length, queued: L.queued.length, today: L.today.length };
  }

  /** The sidebar link's words: "Tasks: 2 waiting for you · 5 working →" (the summary's own words), "Tasks →" with nothing to say or no answer. */
  function linkWords(data, opts) {
    const c = counts(data, opts);
    const W = WORDS.link;
    const parts = [];
    if (c && c.waiting) parts.push(fill(WORDS.summary.waiting, { n: c.waiting }));
    if (c && c.working) parts.push(fill(WORDS.summary.working, { n: c.working }));
    return W.base + (parts.length ? W.sep + parts.join(W.join) : '') + W.arrow;
  }

  function chipHtml(r) {
    const s = stateOf(r);
    const c = WORDS.chips[s];
    return '<span class="tv-chip tv-c-' + CHIP_CLASS[s] + '"><span aria-hidden="true">' + c[0] + '</span> ' + c[1] + '</span>';
  }

  // a housekeeping line that only says what the chip already says ("Done.", "Finished.", "Failed.", "Stopped.")
  const STATE_WORDS = { done: ['done', 'finished', 'completed', 'complete'], failed: ['failed', 'error'], stopped: ['stopped', 'cancelled', 'canceled'],
    working: ['working'], queued: ['queued'], waiting_you: ['waiting for you'] };
  function repeatsState(line, it) {
    const w = str(line).trim().toLowerCase().replace(/[\s.!:;,·-]+$/g, '').trim();
    return !!w && (STATE_WORDS[stateOf(it)] || []).includes(w);
  }

  const partsHtml = (parts) => parts.map((p) => '<span class="tv-p' + (p.warn ? ' tv-warn' : '') + '">' + esc(p.text) + '</span>').join('');
  const chatBtn = (cls, agent, req, label) => '<button type="button" class="tv-btn ' + cls + '" data-tv-chat="' + esc(agent) + '"' +
    (req ? ' data-tv-req="' + esc(req) + '"' : '') + '>' + esc(label) + '</button>';

  /** Time words of a piece of work (or a housekeeping item): [{ text, warn }]. */
  function itemTimes(it, now) {
    const s = stateOf(it);
    const t = (ms) => fmtTime(ms, now);
    const out = [];
    const n = num(it.resumed) || 0;
    if (n > 0) out.push({ text: n === 1 ? WORDS.resumedOnce : fill(WORDS.resumedTimes, { n }), warn: false });
    if (s === 'working') {
      if (isStale(it, now)) out.push({ text: fill(WORDS.stale, { d: dur(now - it.lineAt) }), warn: true });
      else if (num(it.lineAt) != null) out.push({ text: updatedWords(it.lineAt, now), warn: false });
    } else if (ENDED.has(s)) {
      if (num(it.endedAt) != null) out.push({ text: fill(s === 'done' ? WORDS.finishedAt : s === 'failed' ? WORDS.failedAt : WORDS.stoppedAt, { t: t(it.endedAt) }), warn: false });
    } else if (num(it.dueAt) != null) out.push({ text: fill(WORDS.dueAt, { t: t(it.dueAt) }), warn: false });
    return out;
  }

  /** A line that may be cut ("…") and its time parts, which never are. The parts are one box ("a · b"): when there is no room beside the
   *  words the whole box wraps under them, so no line ever starts with " · " and the words are never squeezed to a stub. */
  function cutLine(cls, words, times) {
    if (!words && !times.length) return '';
    return '<div class="' + cls + '">' + (words ? '<span class="tv-lt">' + esc(words) + '</span>' : '') +
      (times.length ? '<span class="tv-kt">' + times.map((p) => '<span class="tv-p' + (p.warn ? ' tv-warn' : '') + '">' + esc(p.text) + '</span>').join('<span class="tv-sep" aria-hidden="true"> · </span>') + '</span>' : '') + '</div>';
  }

  /** One piece of work under a project: icon, agent, kind, chip / its line, then how old it is. */
  function workItem(it, now) {
    // line 2: the work's own title (two lines at most); line 3: the latest progress line (one line) and the time words. No title: the progress line is line 2.
    const title = str(it.title).trim(), words = str(it.line).trim();
    return '<li class="tv-kid" data-key="w:' + esc(it.id) + '"><div class="tv-k1"><span class="tv-ico" aria-hidden="true">' + esc(iconOf(it.agent)) + '</span>' +
      '<span class="tv-nm">' + esc(agentName(it)) + '</span><span class="tv-kind">' + esc(str(it.kind) || WORDS.kindFallback) + '</span>' + chipHtml(it) + '</div>' +
      (title ? '<div class="tv-ktitle">' + esc(title) + '</div>' : '') + cutLine('tv-kline' + (stateOf(it) === 'queued' ? ' tv-kq' : ''), words, itemTimes(it, now)) + '</li>';
  }

  /** Working first, then waiting, queued, and the finished ones newest first. */
  function sortWork(list) {
    return list.map((it, i) => [it, i]).sort((a, b) => ITEM_ORDER[stateOf(a[0])] - ITEM_ORDER[stateOf(b[0])] ||
      (ITEM_ORDER[stateOf(a[0])] === 3 ? endedKey(b[0]) - endedKey(a[0]) : 0) || a[1] - b[1]).map((p) => p[0]);
  }

  /** "Work behind this (N)" with its counts, folded; unfolded: five items, then "Show N more". */
  function workList(p, ctx) {
    const work = sortWork(workOf(p));
    if (!work.length) return '';
    const id = str(p.id);
    const on = isOpen(ctx.open, 'work:' + id, false);
    const counts = Object.keys(WORDS.workCounts).map((s) => [s, work.filter((it) => stateOf(it) === s).length]).filter((c) => c[1])
      .map((c) => fill(WORDS.workCounts[c[0]], { n: c[1] })).join(' · ');
    let h = '<button type="button" class="tv-btn tv-wbh" data-tv="work:' + esc(id) + '" aria-expanded="' + on + '">' +
      '<span class="tv-tw" aria-hidden="true">' + (on ? '▾' : '▸') + '</span><span class="tv-wbt">' + esc(WORDS.workBehind) + ' <span class="tv-n">(' + work.length + ')</span></span>' +
      '<span class="tv-n tv-wbc">' + esc(counts) + '</span></button>';
    if (on) {
      const all = isOpen(ctx.shown, 'work:' + id, false);
      const list = all ? work : work.slice(0, WORK_SHOWN);
      const rest = work.slice(list.length);
      h += '<ul class="tv-kids">' + list.map((it) => workItem(it, ctx.now)).join('') + '</ul>';
      if (rest.length) h += '<button type="button" class="tv-btn tv-more tv-kidmore" data-tv-more="work:' + esc(id) + '">' +
        esc(fill(WORDS.showMore, { n: rest.length }) + (rest.every((it) => stateOf(it) === 'done') ? WORDS.allDone : '')) + '</button>';
    }
    return h;
  }

  /** "You asked Atlas on Nov 28 at 9:14 PM" (or "at 9:14 PM" today; "Sam asked …" for another person's project). */
  function askedLine(p, now) {
    const pr = personOf(p);
    if (!pr || num(pr.at) == null) return '';
    const d = new Date(pr.at);
    const today = sameDay(d, new Date(now));
    const o = { name: str(pr.name) || WORDS.someone, lead: leadName(p), date: dateWords(d), time: clock(d) };
    return fill(pr.own ? (today ? WORDS.youAsked : WORDS.youAskedOn) : (today ? WORDS.theyAsked : WORDS.theyAskedOn), o);
  }

  /** The opened project's Stop: a "Stop…" button (stop.can), a confirm in place after it, or one plain line saying why it cannot be stopped. */
  function stopBlock(p, ctx) {
    const sp = obj(p.stop);
    if (!sp) return '';
    if (stopLive(p, ctx)) return '';
    const id = str(p.id), W = WORDS.stop;
    if (!sp.can) return str(sp.why).trim() ? '<p class="tv-stopwhy">' + esc(str(sp.why).trim()) + '</p>' : '';
    const err = ctx.stopError && ctx.stopError[id] ? '<p class="tv-stoperr" role="alert">' + esc(ctx.stopError[id]) + '</p>' : '';
    if (ctx.stopping && ctx.stopping[id]) return '<div class="tv-stop" data-key="stop:' + esc(id) + '"><button type="button" class="tv-btn tv-stopbtn" disabled aria-busy="true">' + esc(W.busy) + '</button></div>';
    if (ctx.confirm && ctx.confirm[id]) {
      // the recommendation line and the mark on its button (words: hubRecommend.DEFAULTS.taskStop; nothing when hubRecommend is not loaded)
      let line = '', keepMark = '', goMark = '';
      try {
        const R = typeof hubRecommend !== 'undefined' ? hubRecommend : (typeof window !== 'undefined' ? window.hubRecommend : null);
        const w = R && R.DEFAULTS && R.DEFAULTS.taskStop;
        if (w && (w.choice === 'keep' || w.choice === 'go')) {
          const rec = { choice: w.choice, label: w.choice === 'keep' ? W.keep : W.go, why: w.why };
          line = '<div class="mm-rec" role="note"><strong>Recommended:</strong> ' + esc(R.text(rec).replace(/^Recommended: /, '')) + '</div>';
          const mk = ' mm-recommended" aria-description="Recommended';
          if (w.choice === 'keep') keepMark = mk; else goMark = mk;
          if (typeof document !== 'undefined' && R.el) R.el(rec, document);   // puts the line's style in the page once
        }
      } catch { line = ''; keepMark = ''; goMark = ''; }
      return '<div class="tv-stop tv-confirm" role="group" data-key="stop:' + esc(id) + '"><p class="tv-cq">' + esc(fill(W.ask, { title: str(p.title).trim() || WORDS.untitled })) + '</p>' +
        (str(sp.what).trim() ? '<p class="tv-cw">' + esc(str(sp.what).trim()) + '</p>' : '') + '<p class="tv-cw">' + esc(W.keeps) + '</p>' + line +
        '<div class="tv-cbtns"><button type="button" class="tv-btn tv-keepgoing' + keepMark + '" data-tv-stop-no="' + esc(id) + '">' + esc(W.keep) + '</button>' +
        '<button type="button" class="tv-btn tv-danger' + goMark + '" data-tv-stop-go="' + esc(id) + '">' + esc(W.go) + '</button></div></div>';
    }
    return '<div class="tv-stop" data-key="stop:' + esc(id) + '">' + err + '<button type="button" class="tv-btn tv-stopbtn" data-tv-stop="' + esc(id) + '">' + esc(W.button) + '</button></div>';
  }

  /** The opened row: What this is, who asked, Who is on it, Started, Work behind this, Open the chat with the lead. */
  function details(p, ctx) {
    const id = str(p.id);
    const now = ctx.now;
    const kv = (k, v) => '<div class="tv-k">' + esc(k) + '</div><div class="tv-v">' + esc(v) + '</div>';
    let h = '<div class="tv-body" id="tv-b-' + esc(id) + '">';
    if (str(p.what).trim()) h += kv(WORDS.whatThis, str(p.what).trim());
    const asked = askedLine(p, now);
    const pr = personOf(p);
    const words = pr ? str(pr.words).trim() : '';
    if (asked || words) {
      const all = isOpen(ctx.shown, 'words:' + id, false);
      const long = words.length > 240 || words.split('\n').length > 4;
      h += (asked ? '<div class="tv-k">' + esc(asked) + '</div>' : '') +
        (words ? '<q class="tv-words' + (all ? ' tv-all' : '') + '">' + esc(words) + '</q>' +
          (long && !all ? '<button type="button" class="tv-btn tv-more" data-tv-more="words:' + esc(id) + '">' + esc(WORDS.moreWords) + '</button>' : '') : '');
    }
    const who = (Array.isArray(p.who) ? p.who.map(str).filter(Boolean) : []);
    if (!who.length) who.push(leadName(p));
    h += kv(WORDS.whoIsOn, who.map((w, i) => (i === 0 ? w + WORDS.leadMark : w)).join(', '));
    if (num(p.startedAt) != null) h += kv(WORDS.started, fmtTime(p.startedAt, now));
    h += workList(p, ctx);
    h += stopBlock(p, ctx);
    const lead = leadOf(p);
    if (lead.name) h += '<div class="tv-links">' + chatBtn('tv-link', lead.name, '', fill(WORDS.openChatWith, { name: leadName(p) })) + '</div>';
    return h + '</div>';
  }

  // ── a waiting item with its question (the server's waiting fields: asker, askerName, question, askedAt, turnId, link, older) ──
  const isAsk = (p) => stateOf(p) === 'waiting_you' && !!str(p && p.question).trim();
  const isOlder = (p) => stateOf(p) === 'waiting_you' && !!p && p.older === true;
  const msOf = (v) => { if (num(v) != null) return v; const n = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(n) ? n : null; };
  const askerOf = (p) => str((obj(p.link) || {}).agent || p.asker || '').trim();
  const askerLabel = (p) => str(p.askerName).trim() || str(p.asker).trim() || leadName(p);
  /** The ones that waited more than a week with no activity (the server says so): they sit under a folded "Older" line. */
  function olderOf(data) {
    const d = obj(data) || {};
    return (Array.isArray(d.projects) ? d.projects : []).filter((p) => p && typeof p === 'object' && isOlder(p)).sort((a, b) => askedKey(b) - askedKey(a));
  }
  /** A chat button that carries where to look: data-tv-at (ms) and data-tv-turn; the click calls openChat(agent, { at, turnId }). */
  function askBtn(cls, agent, at, turn, label) {
    return '<button type="button" class="tv-btn ' + cls + '" data-tv-chat="' + esc(agent) + '"' + (at != null ? ' data-tv-at="' + esc(at) + '"' : '') +
      (turn ? ' data-tv-turn="' + esc(turn) + '"' : '') + (at == null && !turn ? '' : ' data-tv-ask="1"') + '>' + esc(label) + '</button>';
  }
  /** The waiting row: the question in full, "Asked by …", an answer box with Send, Not needed, Go to the question, Open the chat with …
   *  plain (the Older line): only Not needed and Go to the question. */
  function askRow(p, ctx, plain) {
    const id = str(p.id);
    const on = isOpen(ctx.open, id, false);
    const title = str(p.title).trim() || WORDS.untitled;
    const W = WORDS.waiting;
    const asker = askerOf(p);
    const l = obj(p.link) || {};
    const at = msOf(l.at != null ? l.at : p.askedAt);
    const turn = str(l.turnId != null ? l.turnId : p.turnId).trim();
    const name = askerLabel(p);
    const since = msOf(p.askedAt);
    const icon = iconOf(p.lead);
    const asked = fill(W.askedBy, { name, time: since != null ? fmtTime(since, ctx.now) : '' }).replace(/,\s*$/, '');
    const err = ctx.askError && ctx.askError[id] ? '<p class="tv-stoperr" role="alert">' + esc(ctx.askError[id]) + '</p>' : '';
    const draft = ctx.draft && ctx.draft[id] != null ? str(ctx.draft[id]) : '';
    const box = plain ? '' : '<div class="tv-askbox"><textarea class="tv-ans" rows="1" data-tv-ans="' + esc(id) + '" aria-label="' + esc(W.answerLabel) + '" placeholder="' + esc(W.answerHint) + '">' + esc(draft) + '</textarea>' +
      '<button type="button" class="tv-btn tv-send" data-tv-send="' + esc(id) + '"' + (asker ? ' data-tv-asker="' + esc(asker) + '"' : '') + '>' + esc(W.send) + '</button></div>';
    const lead = leadOf(p);
    const open = !plain && asker ? askBtn('tv-link', asker, null, '', fill(WORDS.openChatWith, { name })) : '';
    return '<li class="tv-row tv-s-waiting_you tv-ask' + (on ? ' tv-open' : '') + '" data-key="' + esc(id) + '" data-tv-row="' + esc(id) + '">' +
      '<div class="tv-l1">' + chipHtml(p) + '<span class="tv-who">' + (icon ? '<span class="tv-ico" aria-hidden="true">' + esc(icon) + '</span>' : '') +
      '<span class="tv-agent">' + esc(name) + '</span></span><span class="tv-sp"></span>' +
      '<button type="button" class="tv-btn tv-exp" data-tv="' + esc(id) + '" aria-expanded="' + on + '" aria-label="' + esc(fill(WORDS.detailsFor, { title })) + '">' +
      '<span aria-hidden="true">' + (on ? '▾' : '▸') + '</span></button></div>' +
      '<div class="tv-title">' + esc(title) + '</div>' +
      '<div class="tv-q">' + esc(str(p.question).trim()) + '</div>' +
      '<div class="tv-l4"><span class="tv-meta"><span class="tv-p">' + esc(asked) + '</span></span></div>' + box + err +
      '<div class="tv-askbtns"><button type="button" class="tv-btn tv-notneeded" data-tv-notneeded="' + esc(id) + '">' + esc(W.notNeeded) + '</button>' +
      (asker ? askBtn('tv-go tv-goask', asker, at, turn, W.goTo) : '') + open + '</div>' +
      (on && lead ? details(p, ctx) : '') + '</li>';
  }
  /** The folded "Older" line (waiting items with no activity for a week): its count, then the same items without the answer box. */
  function olderBlock(list, ctx) {
    if (!list.length) return '';
    const on = isOpen(ctx.open, 'sec:older', false);
    return section('older', WORDS.waiting.older, list.length, on, on ? '<ul class="tv-list">' + list.map((p) => askRow(p, ctx, true)).join('') + '</ul>' : '');
  }

  /** One project, folded (or opened in place), keyed by its id. */
  function projectRow(p, ctx) {
    if (isAsk(p) && !isOlder(p)) return askRow(p, ctx, false);
    const id = str(p.id);
    const s = stateOf(p);
    const on = isOpen(ctx.open, id, false);
    const title = str(p.title).trim() || WORDS.untitled;
    // "+N helping" is drawn twice: after the lead's name on line 1, and at the start of line 4; CSS shows one (line 4 when the panel is narrow)
    const helpWords = num(p.helping) != null && p.helping > 0 ? esc(fill(WORDS.helping, { n: p.helping })) : '';
    const helping = helpWords ? '<span class="tv-plus tv-plus1">' + helpWords + '</span>' : '';
    const helping4 = helpWords ? '<span class="tv-p tv-plus tv-plus4">' + helpWords + '</span>' : '';
    const icon = iconOf(p.lead);
    const l3 = line3(p, ctx);
    const l4 = line4(p, ctx.now);
    return '<li class="tv-row tv-s-' + s + (on ? ' tv-open' : '') + '" data-key="' + esc(id) + '" data-tv-row="' + esc(id) + '">' +
      '<div class="tv-l1">' + chipHtml(p) + '<span class="tv-who">' + (icon ? '<span class="tv-ico" aria-hidden="true">' + esc(icon) + '</span>' : '') +
      '<span class="tv-agent">' + esc(leadName(p)) + '</span></span>' + helping + '<span class="tv-sp"></span>' +
      '<button type="button" class="tv-btn tv-exp" data-tv="' + esc(id) + '" aria-expanded="' + on + '" aria-label="' + esc(fill(WORDS.detailsFor, { title })) + '">' +
      '<span aria-hidden="true">' + (on ? '▾' : '▸') + '</span></button></div>' +
      '<div class="tv-title">' + esc(title) + '</div>' +
      '<div class="tv-l3' + (l3.full ? ' tv-full' : '') + '"><b>' + esc(l3.label) + '</b> ' + esc(l3.text) + '</div>' +
      '<div class="tv-l4"><span class="tv-meta">' + helping4 + partsHtml(l4.parts) + '</span>' +
      (l4.link ? chatBtn('tv-go', l4.link.agent, l4.link.req, l4.link.label) : '') + '</div>' +
      (on ? details(p, ctx) : '') + '</li>';
  }

  /** Housekeeping, unfolded: one sentence, then one box of items (four, then "Show N more"). */
  function housekeeping(list, ctx) {
    const all = isOpen(ctx.shown, 'hk', false);
    const shown = all ? list : list.slice(0, HK_SHOWN);
    const rest = list.length - shown.length;
    const item = (it) => {
      const icon = iconOf(it.agent);
      const words = [(icon ? icon + ' ' : '') + agentName(it), str(it.kind) || WORDS.kindFallback, repeatsState(it.line, it) ? '' : str(it.line).trim()].filter(Boolean).join(' · ');
      return '<li class="tv-it" data-key="hk:' + esc(it.id) + '"><div class="tv-t1"><span class="tv-tt">' + esc(str(it.title).trim() || WORDS.untitled) + '</span>' + chipHtml(it) + '</div>' +
        cutLine('tv-hln', words, itemTimes(it, ctx.now)) + '</li>';
    };
    return '<p class="tv-secnote">' + esc(WORDS.hkNote) + '</p><ul class="tv-hk">' + shown.map(item).join('') + '</ul>' +
      (rest > 0 ? '<button type="button" class="tv-btn tv-more" data-tv-more="hk">' + esc(fill(WORDS.showMore, { n: rest })) + '</button>' : '');
  }

  /** The Scheduled group, unfolded: one row per task waiting for a later time (name, agent, when, "repeats"); never counted in the summary. */
  function scheduledList(list, ctx) {
    const all = isOpen(ctx.shown, 'sched', false);
    const shown = all ? list : list.slice(0, HK_SHOWN);
    const rest = list.length - shown.length;
    const item = (it) => {
      const icon = iconOf(it.agent);
      const at = num(it.dueAt);
      const when = str(it.when).trim() || (at != null ? fmtTime(at, ctx.now) : '');
      const words = [(icon ? icon + ' ' : '') + agentName(it), str(it.project).trim() ? fill(WORDS.inProject, { title: str(it.project).trim() }) : ''].filter(Boolean).join(' · ');
      const times = [];
      if (when) times.push({ text: fill(WORDS.nextRun, { t: when }), warn: false });
      if (it.repeats === true) times.push({ text: WORDS.repeats, warn: false });
      return '<li class="tv-it" data-key="sc:' + esc(it.id) + '"><div class="tv-t1"><span class="tv-tt">' + esc(str(it.title).trim() || WORDS.untitled) + '</span></div>' +
        cutLine('tv-hln', words, times) + '</li>';
    };
    return '<ul class="tv-hk">' + shown.map(item).join('') + '</ul>' +
      (rest > 0 ? '<button type="button" class="tv-btn tv-more" data-tv-more="sched">' + esc(fill(WORDS.showMore, { n: rest })) + '</button>' : '');
  }

  /** A section: its 40 px header (all of it the press target), then its body. */
  function section(key, title, count, on, body, extra) {
    return '<section class="tv-sec" data-key="sec:' + key + '" data-sec="' + key + '" id="tv-sec-' + key + '">' +
      '<h3 class="tv-h"><button type="button" class="tv-btn tv-sechead" data-tv="sec:' + key + '" aria-expanded="' + on + '">' +
      '<span class="tv-tw" aria-hidden="true">' + (on ? '▾' : '▸') + '</span><span class="tv-st">' + esc(title) + '</span>' +
      ' <span class="tv-n">(' + count + ')</span>' + (extra || '') + '</button></h3>' +
      '<div class="tv-secbody">' + body + '</div></section>';
  }

  /** Which ended projects show: open → the first `n`, plus every failed one after them; folded → the failed ones only. */
  function endedShown(list, on, n) {
    const failed = (p) => stateOf(p) === 'failed';
    if (!on) return list.filter(failed);
    return list.slice(0, n).concat(list.slice(n).filter(failed));
  }

  /** An older Maestro answered (200, but no version 3): one line asking for a restart, and its version 2 lists as plain rows (title, agent, state). */
  function oldServerView(data, opts, top, refreshBtn) {
    opts = opts || {};
    const d = obj(data) || {};
    const now = num(d.now) != null ? d.now : Date.now();
    const rows = [].concat(Array.isArray(d.rows) ? d.rows : [], Array.isArray(d.comingUp) ? d.comingUp : []).filter((r) => r && typeof r === 'object');
    const row = (r, i) => {
      const sched = r.dueAt != null && !r.state;   // the v2 "coming up" list: scheduled runs that are not started
      const as = sched ? { state: 'queued' } : r;
      const due = sched && num(r.dueAt) != null ? ' · ' + fill(WORDS.oldDue, { t: fmtTime(r.dueAt, now) }) : '';
      return '<li class="tv-it" data-key="old:' + esc(r.id != null ? r.id : i) + '"><div class="tv-t1"><span class="tv-tt">' + esc(str(r.title).trim() || WORDS.untitled) + '</span>' + chipHtml(as) + '</div>' +
        '<div class="tv-hln"><span class="tv-lt">' + esc(agentName(r) + due) + '</span></div></li>';
    };
    const updated = num(d.now) != null ? '<span class="tv-updated" role="status">' +
      esc(opts.busy ? WORDS.refreshing : opts.justNow ? WORDS.updatedJustNow : fill(WORDS.updatedAt, { t: fmtTime(d.now, now) })) + '</span>' : '<span></span>';
    let admin = false;
    try { admin = typeof opts.isAdmin === 'function' && !!opts.isAdmin(); } catch { admin = false; }   // not known: told to ask, never shown a button
    const canRestart = admin && typeof opts.restart === 'function';
    return '<div class="tv-view">' + top + '<div class="tv-head">' + updated + refreshBtn + '</div>' +
      (opts.error ? '<p class="tv-note tv-warnline" role="status">' + esc(WORDS.refreshFailed) + '</p>' : '') +
      (admin ? '<div class="tv-oldrow"><p class="tv-note tv-old" role="status">' + esc(WORDS.oldServer) + '</p>' +
        (canRestart ? '<button type="button" class="tv-btn tv-restart" data-tv-restart>' + esc(WORDS.restart) + '</button>' : '') + '</div>'
        : '<p class="tv-note tv-old" role="status">' + esc(WORDS.oldServerMember) + '</p>') +
      (rows.length ? '<ul class="tv-hk">' + rows.map(row).join('') + '</ul>' : '') + '</div>';
  }

  function render(data, opts) {
    opts = opts || {};
    const open = opts.open || {};
    const shown = opts.shown || {};
    const top = opts.heading === false ? '' : '<h2 class="tv-name">' + esc(WORDS.heading) + '</h2>';
    // a press of Refresh always shows it did something: 'Refreshing…' while it fetches, then 'Updated just now' for a few seconds
    const refreshBtn = '<button type="button" class="tv-btn tv-refresh" data-tv-refresh aria-label="' + esc(WORDS.refresh) + '"' + (opts.busy ? ' aria-busy="true" aria-disabled="true"' : '') +
      '><span aria-hidden="true">↻</span> ' + esc(opts.busy ? WORDS.refreshing : WORDS.refresh) + '</button>';
    if (!data || typeof data !== 'object') {
      return '<div class="tv-view">' + top + '<div class="tv-head"><span></span>' + refreshBtn + '</div>' +
        '<p class="tv-note" role="status">' + esc(opts.error ? WORDS.loadFailed : WORDS.loading) + '</p></div>';
    }
    if (!isV3(data)) return oldServerView(data, opts, top, refreshBtn);
    const L = layout(data, opts);
    const ctx = { now: L.now, open, shown, confirm: opts.confirm || {}, stopping: opts.stopping || {}, stopError: opts.stopError || {}, stopRequested: opts.stopRequested || {} };
    if (opts.orderOut) for (const k of SECTIONS) opts.orderOut[k] = L[k].map((p) => String(p.id));
    ctx.draft = opts.draft || {}; ctx.askError = opts.askError || {};
    const olderList = olderOf(data);
    const rows = (list) => '<ul class="tv-list">' + list.map((p) => projectRow(p, ctx)).join('') + '</ul>';
    const more = (n, attr) => '<button type="button" class="tv-btn tv-more" ' + attr + '>' + esc(fill(WORDS.showMore, { n })) + '</button>';

    // the summary line: projects only (the same numbers as the headers); work and housekeeping are never counted
    const sum = summaryItems(L).map((i) => '<button type="button" class="tv-btn tv-jump' + (i.cls ? ' ' + i.cls : '') + '" data-tv-jump="' + i.k + '">' + esc(i.words) + '</button>');
    const updated = num(data.now) != null ? '<span class="tv-updated" role="status">' +
      esc(opts.busy ? WORDS.refreshing : opts.justNow ? WORDS.updatedJustNow : fill(WORDS.updatedAt, { t: fmtTime(data.now, L.now) })) + '</span>' : '<span></span>';
    const head = top + '<nav class="tv-sum" aria-label="Summary">' + sum.join('') + '</nav><div class="tv-head">' + updated + refreshBtn + '</div>';

    const secOpen = (k) => isOpen(open, 'sec:' + k, OPEN_BY_DEFAULT[k]);
    const T = WORDS.sections;
    const none = SECTIONS.every((k) => !L[k].length);
    let body = '';
    const schedSection = () => (L.scheduled.length ? section('scheduled', T.scheduled, L.scheduled.length, secOpen('scheduled'), secOpen('scheduled') ? scheduledList(L.scheduled, ctx) : '') : '');
    if (none) {
      body = '<p class="tv-note tv-empty">' + esc(WORDS.empty) + '</p><p class="tv-note tv-dim">' + esc(WORDS.emptyHint) + '</p>' + schedSection();
    } else {
      if (L.waiting.length) body += section('waiting', T.waiting, L.waiting.length, secOpen('waiting'), secOpen('waiting') ? rows(L.waiting) : '');
      body += olderBlock(olderList, ctx);
      body += section('working', T.working, L.working.length, secOpen('working'),
        secOpen('working') ? (L.working.length ? rows(L.working) : '<p class="tv-note tv-none">' + esc(WORDS.noneWorking) + '</p>') : '');
      if (L.queued.length) body += section('queued', T.queued, L.queued.length, secOpen('queued'), secOpen('queued') ? rows(L.queued) : '');
      body += schedSection();
      if (L.today.length) {
        const on = secOpen('today');
        const nf = L.failedToday.length;
        const extra = nf ? '<span class="tv-vh"> · </span><span class="tv-failn">' + esc(fill(WORDS.failedCount, { n: nf })) + '</span>' : '';
        const list = endedShown(L.today, on, isOpen(shown, 'today', false) ? L.today.length : TODAY_SHOWN);
        const rest = L.today.length - list.length;
        const inner = (list.length ? rows(list) : '') + (rest > 0 ? more(rest, on ? 'data-tv-more="today"' : 'data-tv="sec:today"') : '');
        body += section('today', T.today, L.today.length, on, on || nf ? inner : '', extra);
      }
      if (L.earlier.length) {
        const on = secOpen('earlier');
        const n = Math.max(PAGE, num(shown.earlier) || PAGE);
        const list = endedShown(L.earlier, on, n);
        const rest = L.earlier.length - list.length;
        let inner = list.length ? rows(list) : '';
        if (on && rest > 0) inner += more(Math.min(PAGE, rest), 'data-tv-more="earlier"');
        else if (!on && list.length && rest > 0) inner += more(rest, 'data-tv="sec:earlier"');
        body += section('earlier', T.earlier, L.earlier.length, on, inner);
      }
    }
    if (none) body += olderBlock(olderList, ctx);
    if (L.housekeeping.length) {
      const on = secOpen('housekeeping');
      body += section('housekeeping', T.housekeeping, L.housekeeping.length, on, on ? housekeeping(L.housekeeping, ctx) : '');
    }
    if (opts.error) body = '<p class="tv-note tv-warnline" role="status">' + esc(WORDS.refreshFailed) + '</p>' + body;
    return '<div class="tv-view">' + head + body + '</div>';
  }

  // The mock's layout (share/maestro/tasks-projects-mock/mock.html). Chip colours: the dark values here; index.html and mobile.html
  // set --tasks-* for Simple and Simple light in their own variable blocks (html.mm-simple, html.mm-simple.mm-light), which these read first.
  const CSS = `
.tv { --tv-work-fg: var(--tasks-work-fg, var(--warning)); --tv-work-bg: var(--tasks-work-bg, var(--working-chip-bg, rgba(245,166,35,.14)));
  --tv-wait-fg: var(--tasks-wait-fg, #8fb4ff); --tv-wait-bg: var(--tasks-wait-bg, rgba(61,123,255,.18));
  --tv-idle-fg: var(--tasks-idle-fg, var(--text-dim)); --tv-idle-bg: var(--tasks-idle-bg, rgba(156,163,175,.12));
  --tv-done-fg: var(--tasks-done-fg, var(--success)); --tv-done-bg: var(--tasks-done-bg, rgba(0,211,149,.12));
  --tv-fail-fg: var(--tasks-fail-fg, #ff7b7b); --tv-fail-bg: var(--tasks-fail-bg, rgba(255,76,76,.16));
  --tv-title: 15px; --tv-chip: 11.5px; --tv-name: 13px; --tv-line: 13.5px; --tv-meta: 12px; --tv-px: 12px; --tv-py: 11px;
  color: var(--text); font-size: 14px; line-height: 1.4; box-sizing: border-box; max-width: 100%; overflow-wrap: anywhere; }
.tv.tv-phone { --tv-title: 17px; --tv-chip: 12.5px; --tv-name: 14px; --tv-line: 15px; --tv-meta: 13px; --tv-px: 14px; --tv-py: 13px; font-size: 15px; }
.tv *, .tv *::before, .tv *::after { box-sizing: border-box; }
.tv-name { margin: 0 0 6px; font-size: 18px; }
.tv-btn { font: inherit; color: inherit; background: none; border: 1px solid transparent; border-radius: 8px; cursor: pointer; text-align: left; padding: 0; }
.tv-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.tv-sum { display: flex; flex-wrap: wrap; gap: 2px 16px; margin: 2px 0 4px; font-size: var(--tv-line); line-height: 1.6; }
.tv-jump { min-height: 36px; font-weight: 600; color: var(--text); text-decoration: underline; text-decoration-color: var(--border-strong, var(--border)); text-underline-offset: 3px; white-space: nowrap; border-radius: 4px; }
.tv-jump.tv-jwait { color: var(--tv-wait-fg); }
.tv-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: nowrap; margin-bottom: 6px; }
.tv-updated { white-space: nowrap; font-size: var(--tv-meta); color: var(--text-tertiary, var(--text-dim)); }
.tv-refresh { flex: none; white-space: nowrap; min-height: 36px; padding: 0 12px; border-color: var(--border-strong, var(--border)); background: var(--bg-card); border-radius: 6px; font-size: 13px; text-align: center; }
.tv-sec { margin: 0; }
.tv-h { margin: 0; font-size: 14px; }
.tv-sechead { width: 100%; min-height: 40px; padding: 0 6px; display: flex; align-items: center; gap: 8px; font-weight: 700; color: var(--text); }
.tv-tw { width: 12px; flex: none; color: var(--text-tertiary, var(--text-dim)); font-size: 11px; }
.tv-n { color: var(--text-dim); font-weight: 500; }
.tv-failn { margin-left: auto; font-size: var(--tv-meta); font-weight: 600; color: var(--tv-fail-fg); white-space: nowrap; }
.tv-vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.tv-secnote { margin: 0; padding: 0 6px 8px 26px; font-size: var(--tv-meta); color: var(--text-tertiary, var(--text-dim)); line-height: 1.4; }
.tv-list, .tv-kids, .tv-hk { list-style: none; margin: 0; padding: 0; }
.tv-row { background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: var(--tv-py) var(--tv-px); margin: 0 0 8px; cursor: pointer; }
.tv-row.tv-s-waiting_you { border-color: var(--tv-wait-fg); }
.tv-l1 { display: flex; align-items: center; gap: 8px; min-width: 0; }
.tv-who { flex: 0 1 auto; min-width: 0; display: flex; align-items: center; gap: 4px; font-size: var(--tv-name); font-weight: 600; color: var(--text-dim); }
.tv-agent { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tv-plus { flex: none; font-size: var(--tv-meta); color: var(--text-dim); white-space: nowrap; margin-left: -2px; }
.tv-sp { flex: 1; }
.tv-ico { flex: none; width: 20px; text-align: center; font-size: 14px; line-height: 1; }
.tv-chip { flex: none; font-size: var(--tv-chip); font-weight: 600; line-height: 1; padding: 5px 8px; border-radius: 11px; white-space: nowrap; }
.tv-c-work { color: var(--tv-work-fg); background: var(--tv-work-bg); }
.tv-c-wait { color: var(--tv-wait-fg); background: var(--tv-wait-bg); }
.tv-c-idle { color: var(--tv-idle-fg); background: var(--tv-idle-bg); }
.tv-c-done { color: var(--tv-done-fg); background: var(--tv-done-bg); }
.tv-c-fail { color: var(--tv-fail-fg); background: var(--tv-fail-bg); }
.tv-exp { flex: none; width: 24px; min-height: 28px; text-align: right; color: var(--text-tertiary, var(--text-dim)); font-size: 11px; }
.tv-title { margin-top: 7px; font-size: var(--tv-title); font-weight: 700; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.tv-l3 { margin-top: 4px; font-size: var(--tv-line); color: var(--text); line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.tv-l3 b { font-weight: 600; color: var(--text-dim); }
.tv-s-waiting_you .tv-l3 b { color: var(--tv-wait-fg); }
.tv-l3.tv-full { display: block; overflow: visible; -webkit-line-clamp: unset; }
.tv-open .tv-title, .tv-open .tv-l3 { display: block; overflow: visible; -webkit-line-clamp: unset; }
.tv-view { container: tv / inline-size; }
.tv-plus4 { display: none; }
@container tv (max-width: 359.98px) { .tv-plus1 { display: none; } .tv-plus4 { display: inline; } }
.tv-l4 { display: flex; flex-wrap: wrap; align-items: center; gap: 0 10px; margin-top: 5px; min-height: 24px; font-size: var(--tv-meta); color: var(--text-dim); line-height: 1.5; }
.tv-meta { flex: 1 1 auto; min-width: 0; display: flex; flex-wrap: wrap; gap: 0 14px; }
.tv-p { white-space: nowrap; }
.tv-warn { color: var(--text); font-weight: 600; }
.tv-go { flex: none; min-height: 36px; margin: -6px 0 -6px auto; display: inline-flex; align-items: center; color: var(--accent); font-weight: 600; text-decoration: underline; text-underline-offset: 3px; font-size: var(--tv-name); white-space: nowrap; }
.tv-link, .tv-more { min-height: 36px; display: inline-flex; align-items: center; color: var(--accent); font-weight: 600; text-decoration: underline; text-underline-offset: 3px; font-size: var(--tv-line); white-space: nowrap; }
.tv-more { padding: 0 6px 4px; margin: 0 0 6px; }
.tv-link { white-space: normal; text-align: left; }   /* a long lead name wraps instead of pushing the view sideways */
.tv-body { margin-top: 8px; padding-top: 10px; border-top: 1px solid var(--border); font-size: var(--tv-name); color: var(--text-dim); line-height: 1.45; cursor: auto; }
.tv-k { color: var(--text-tertiary, var(--text-dim)); font-size: var(--tv-meta); margin-top: 9px; }
.tv-k:first-child { margin-top: 0; }
.tv-v { color: var(--text); }
.tv-words { display: -webkit-box; -webkit-line-clamp: 4; line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; color: var(--text); font-style: italic; quotes: "\\201C" "\\201D"; white-space: pre-line; }
.tv-words.tv-all { display: block; }
.tv-body .tv-more { margin: 0; padding: 0; }
.tv-wbh { display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; min-height: 36px; margin-top: 8px; font-weight: 600; color: var(--text); font-size: var(--tv-name); }
.tv-wbt { white-space: nowrap; }
.tv-wbc { font-size: var(--tv-meta); white-space: nowrap; }
.tv-kids { margin: 2px 0 0 4px; padding-left: 10px; border-left: 2px solid var(--border-strong, var(--border)); }
.tv-kid { padding: 6px 0; }
.tv-k1 { display: flex; align-items: center; gap: 6px; min-width: 0; }
.tv-nm { font-size: calc(var(--tv-name) - .5px); font-weight: 600; color: var(--text); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tv-kind { flex: none; font-size: var(--tv-meta); color: var(--text-tertiary, var(--text-dim)); white-space: nowrap; }
.tv-kid .tv-chip { margin-left: auto; font-size: calc(var(--tv-chip) - .5px); padding: 4px 7px; }
.tv-kline, .tv-hln { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; min-width: 0; color: var(--text-dim); }
.tv-kline { font-size: calc(var(--tv-name) - .5px); margin: 2px 0 0 26px; }
.tv-hln { font-size: var(--tv-meta); color: var(--text-tertiary, var(--text-dim)); margin-top: 2px; }
.tv-ktitle { margin: 3px 0 0 26px; font-size: calc(var(--tv-name) + .5px); font-weight: 600; color: var(--text); line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
/* the progress line: one line cut with "…"; it keeps its own row when the time words do not fit beside it (never squeezed to a stub) */
.tv-lt { flex: 0 1 auto; max-width: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tv-oldrow { display: flex; flex-wrap: wrap; align-items: center; gap: 0 12px; }
.tv-oldrow .tv-note { flex: 1 1 auto; min-width: 0; }
.tv-restart { flex: none; min-height: 36px; padding: 0 14px; margin: 8px 4px 0; border-color: var(--border-strong, var(--border)); border-radius: 6px; font-weight: 600; text-align: center; }
.tv-phone .tv-restart { min-height: 44px; }
.tv-phone .tv-kq .tv-lt { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; white-space: normal; }
.tv-kt { flex: none; max-width: 100%; }   /* inline text: a wrap breaks after a dot, never before it */
.tv-kline .tv-p, .tv-hln .tv-p { flex: none; }
.tv-stop { margin-top: 10px; }
.tv-stopbtn { min-height: 36px; padding: 0 14px; border-color: var(--border-strong, var(--border)); background: var(--bg-card); border-radius: 6px; font-weight: 600; color: var(--text); text-align: center; }
.tv-stopbtn:disabled { opacity: .6; cursor: default; }
.tv-stopwhy, .tv-stoperr { margin: 10px 0 0; color: var(--text-dim); font-size: var(--tv-name); }
.tv-stoperr { color: var(--tv-fail-fg); margin: 0 0 6px; }
.tv-confirm { padding: 10px 12px; border: 1px solid var(--border-strong, var(--border)); border-radius: 8px; background: var(--bg-input, transparent); }
.tv-cq { margin: 0 0 4px; font-weight: 700; color: var(--text); font-size: var(--tv-line); }
.tv-cw { margin: 0 0 4px; color: var(--text-dim); }
.tv-cbtns { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.tv-danger, .tv-keepgoing { min-height: 36px; padding: 0 14px; border-radius: 6px; font-weight: 600; text-align: center; }
.tv-danger { background: var(--error-fill, #C62828); color: var(--on-error, #fff); border-color: var(--error-fill, #C62828); }
.tv-danger:hover:not(:disabled) { background: var(--error-fill-hover, #B3261E); border-color: var(--error-fill-hover, #B3261E); }
.tv-keepgoing { border-color: var(--border-strong, var(--border)); color: var(--text); background: var(--bg-card); }
.tv-phone .tv-stopbtn, .tv-phone .tv-danger, .tv-phone .tv-keepgoing { min-height: 44px; }
.tv-kidmore { padding-left: 14px; }
.tv-links { display: flex; flex-wrap: wrap; gap: 0 18px; margin-top: 6px; }
.tv-hk { background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; margin-bottom: 8px; }
.tv-it { padding: 8px var(--tv-px); border-bottom: 1px solid var(--border); }
.tv-it:last-child { border-bottom: 0; }
.tv-t1 { display: flex; gap: 8px; align-items: center; }
.tv-tt { flex: 1; min-width: 0; font-size: var(--tv-name); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tv-note { color: var(--text); margin: 12px 4px 4px; }
.tv-note.tv-dim, .tv-note.tv-none { color: var(--text-dim); }
.tv-none { margin: 0 6px 8px 26px; }
.tv-warnline { color: var(--warning); }
.tv-phone .tv-jump, .tv-phone .tv-refresh, .tv-phone .tv-more, .tv-phone .tv-link, .tv-phone .tv-sechead { min-height: 44px; }
.tv-phone .tv-exp { min-height: 36px; }
.tv-q { margin-top: 6px; font-size: var(--tv-line); color: var(--text); line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; }
.tv-askbox { display: flex; align-items: flex-end; gap: 8px; margin-top: 8px; }
.tv-ans { flex: 1 1 auto; min-width: 0; font: inherit; font-size: var(--tv-line); color: var(--text); background: var(--bg-input, var(--bg-card)); border: 1px solid var(--border-strong, var(--border)); border-radius: 6px; padding: 7px 9px; resize: none; field-sizing: content; min-height: 36px; max-height: 160px; line-height: 1.35; cursor: text; }
.tv-ans:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.tv-send { flex: none; min-height: 36px; padding: 0 16px; border-radius: 6px; font-weight: 600; text-align: center; background: var(--accent); color: var(--on-accent, #fff); border-color: var(--accent); }
.tv-askbtns { display: flex; flex-wrap: wrap; align-items: center; gap: 0 18px; margin-top: 6px; }
.tv-notneeded { min-height: 36px; padding: 0 12px; border-color: var(--border-strong, var(--border)); border-radius: 6px; font-weight: 600; color: var(--text); background: var(--bg-card); text-align: center; }
.tv-askbtns .tv-go { margin: 0; }
.tv-phone .tv-send, .tv-phone .tv-notneeded, .tv-phone .tv-askbtns .tv-go { min-height: 44px; }
.tv-phone .tv-ans { min-height: 44px; }
.tv-asked { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 8px; transition: outline-color .3s; }
.tv-asked-note { margin: 8px 12px; font-size: 13px; color: var(--text-dim); text-align: center; }
@media (prefers-reduced-motion: reduce) { .tv-asked { transition: none; } }
.tv-row.tv-focus, .tv-kid.tv-focus { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 8px; transition: outline-color .3s; }
@media (prefers-reduced-motion: reduce) { .tv-row.tv-focus, .tv-kid.tv-focus { transition: none; } }
`;

  const st = { box: null, open: {}, shown: {}, confirm: {}, stopping: {}, stopError: {}, stopRequested: {}, stopTimer: null, listeners: [], data: null, error: false, busy: false, justNow: false, justTimer: null, seq: 0, poll: null, soon: null, html: '', order: {}, pointer: false,
    onClick: null, onVisible: null, onEnter: null, onLeave: null, viewerKey: null, heading: true, openChat: null, openSchedule: null, restart: null, isAdmin: null,
    focus: null, temp: {}, focusTimer: null, focusEl: null };
  const FOCUS_MS = 2000;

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
      return j && typeof j === 'object' && j.ok !== false ? j : null;   // an answer without v: 3 is returned too: render() shows the restart line
    } catch { return null; }
  }

  /** Who wants every answer this view gets (the sidebar's link): fn(answer). Returns a function that stops listening. */
  function onData(fn) {
    if (typeof fn !== 'function') return () => {};
    st.listeners.push(fn);
    return () => { st.listeners = st.listeners.filter((f) => f !== fn); };
  }
  const tell = (j) => { for (const f of st.listeners.slice()) { try { f(j); } catch { /* a listener never breaks the view */ } } };

  function live() {
    if (st.box && st.box.isConnected) return true;
    if (st.box) close();   // the panel was taken off the page (Esc, the Close button): stop every timer
    return false;
  }

  // ── the folded/open sections, remembered per person on this device ──
  const viewer = () => { try { const v = typeof st.viewerKey === 'function' ? st.viewerKey() : st.viewerKey; return v == null ? '' : String(v); } catch { return ''; } };
  const memKey = () => 'tasks-view-sections:' + viewer();
  function loadSections() {
    try {
      const j = JSON.parse((typeof localStorage !== 'undefined' && localStorage.getItem(memKey())) || '{}');
      for (const [k, v] of Object.entries(j || {})) if (/^sec:/.test(k)) st.open[k] = !!v;
    } catch { /* nothing remembered */ }
  }
  function saveSections() {
    try {
      const out = {};
      for (const [k, v] of Object.entries(st.open)) if (/^sec:/.test(k) && !st.temp[k]) out[k] = !!v;   // a section opened only to show a focused row is not remembered
      if (typeof localStorage !== 'undefined') localStorage.setItem(memKey(), JSON.stringify(out));
    } catch { /* private mode: not remembered */ }
  }

  // ── in-place update: the new HTML is laid over the drawn one, keyed by data-key; only what changed is touched ──
  function sameNode(a, b) {
    if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false;
    if (a.nodeType !== 1) return true;
    return (a.getAttribute('data-key') || '') === (b.getAttribute('data-key') || '');
  }
  function morph(from, to) {
    if (from.nodeType !== 1) { if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue; return; }
    for (const a of [...from.attributes]) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
    for (const a of [...to.attributes]) if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
    morphKids(from, to);
  }
  function morphKids(from, to) {
    const keyed = new Map();
    for (const c of [...from.childNodes]) if (c.nodeType === 1 && c.getAttribute('data-key')) keyed.set(c.getAttribute('data-key'), c);
    const want = [...to.childNodes];
    for (let i = 0; i < want.length; i++) {
      const w = want[i];
      const cur = from.childNodes[i] || null;
      const k = w.nodeType === 1 ? w.getAttribute('data-key') : null;
      let match = k ? keyed.get(k) : (cur && sameNode(cur, w) ? cur : null);
      if (match && k) keyed.delete(k);
      if (match && !sameNode(match, w)) match = null;
      if (match) { if (match !== cur) from.insertBefore(match, cur); morph(match, w); }
      else from.insertBefore(w.cloneNode(true), cur);
    }
    while (from.childNodes.length > want.length) from.removeChild(from.lastChild);
  }

  /** What holds still: a section keeps its order while the pointer is over the list or one of its rows is open; a row keeps its
   *  section while it is open or the pointer is over the list (it moves only once both are gone). */
  function holds() {
    const hold = {}, place = {};
    for (const [k, ids] of Object.entries(st.order)) {
      if (st.pointer || ids.some((id) => st.open[id])) hold[k] = ids;
      for (const id of ids) if (st.pointer || st.open[id]) place[id] = k;
    }
    return { hold, place };
  }

  /** Focus: open the project row `id` (or the project holding a hand-off `id`), its section if folded (not remembered) and any
   *  paging that hides it. Returns what to scroll to once drawn: { sel } or null when the id is not in the list. */
  function planFocus(id) {
    const data = obj(st.data) || {};
    const projects = (Array.isArray(data.projects) ? data.projects : []).filter((p) => p && typeof p === 'object');
    let p = projects.find((x) => str(x.id) === id);
    let kid = null;
    if (!p) {
      for (const x of projects) { const w = sortWork(workOf(x)); const i = w.findIndex((it) => it && str(it.id) === id); if (i >= 0) { p = x; kid = i; break; } }
    }
    if (!p) return null;
    const pid = str(p.id);
    st.open[pid] = true;
    if (kid != null) {
      st.open['work:' + pid] = true;
      if (kid >= WORK_SHOWN) st.shown['work:' + pid] = true;
    }
    const { hold, place } = holds();
    const L = layout(data, { hold, place });
    for (const k of SECTIONS) {
      const idx = L[k].findIndex((x) => str(x.id) === pid);
      if (idx < 0) continue;
      const key = 'sec:' + k;
      if (!isOpen(st.open, key, OPEN_BY_DEFAULT[k])) { st.open[key] = true; st.temp[key] = true; }
      if (k === 'today' && idx >= TODAY_SHOWN) st.shown.today = true;
      if (k === 'earlier' && idx + 1 > Math.max(PAGE, num(st.shown.earlier) || PAGE)) st.shown.earlier = Math.ceil((idx + 1) / PAGE) * PAGE;
      break;
    }
    const q = (s) => String(s).replace(/["\\]/g, '\\$&');
    return { sel: kid != null ? '[data-key="w:' + q(id) + '"]' : '[data-tv-row="' + q(pid) + '"]' };
  }

  /** Scroll the drawn row to the middle and outline it for about two seconds (no smooth scroll when the person asked for less motion). */
  function markFocus(go) {
    let el = null;
    try { el = st.box && st.box.querySelector ? st.box.querySelector(go.sel) : null; } catch { el = null; }
    if (!el) return;
    if (st.focusTimer) clearTimeout(st.focusTimer);
    if (st.focusEl && st.focusEl !== el && st.focusEl.classList) st.focusEl.classList.remove('tv-focus');
    if (el.classList) el.classList.add('tv-focus');
    st.focusEl = el;
    let calm = false;
    try { calm = typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { calm = false; }
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    st.focusTimer = setTimeout(() => { st.focusTimer = null; if (el.classList) el.classList.remove('tv-focus'); if (st.focusEl === el) st.focusEl = null; }, FOCUS_MS);
  }

  function paint() {
    if (!live()) return;
    let go = null;
    if (st.focus != null && st.data) { go = planFocus(st.focus); st.focus = null; }   // dropped after the first full draw, found or not
    const { hold, place } = holds();
    const orderOut = {};
    const html = render(st.data, { open: st.open, shown: st.shown, error: st.error, busy: st.busy, justNow: st.justNow, heading: st.heading, hold, place, orderOut,
      confirm: st.confirm, stopping: st.stopping, stopError: st.stopError, stopRequested: st.stopRequested, restart: st.restart, isAdmin: st.isAdmin, draft: st.draft, askError: st.askError });
    if (st.data) st.order = orderOut;
    if (html === st.html) { if (go) markFocus(go); return; }
    st.html = html;
    const keepScroll = [];
    for (let n = st.box; n; n = n.parentElement) if (n.scrollTop) keepScroll.push([n, n.scrollTop]);
    let tpl = null;
    try { tpl = typeof document !== 'undefined' && document.createElement ? document.createElement('template') : null; } catch { tpl = null; }
    if (tpl && tpl.content && st.box.firstChild) {
      tpl.innerHTML = html;
      morphKids(st.box, tpl.content);
    } else st.box.innerHTML = html;
    for (const [n, top] of keepScroll) if (n.scrollTop !== top) n.scrollTop = top;
    if (go) markFocus(go);
  }

  /** Open the row for project (or hand-off) `id` in the Tasks view that is already open. */
  function focus(id) {
    if (!st.box || id == null || id === '') return;
    st.focus = String(id);
    if (st.data) paint();   // else the first draw with data does it
  }

  async function refresh() {
    if (!live()) return null;
    const seq = ++st.seq;
    const j = await load();
    if (seq !== st.seq || !live()) return j;   // a newer fetch is on its way, or the view closed
    if (j) { st.data = j; st.error = false; } else st.error = true;
    paint();
    if (j) tell(j);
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

  /** "Stop it": POST /api/tasks/stop { id }; "Stopping…" meanwhile, then a refresh. A failure shows the server's words. */
  async function doStop(id) {
    if (!live() || st.stopping[id]) return;
    const box = st.box, W = WORDS.stop;
    delete st.confirm[id]; delete st.stopError[id]; st.stopping[id] = true; paint();
    let msg = '', answered = false;
    // gives up after 30 s, so the button never stays on "Stopping…"
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer = null;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => { try { if (ac) ac.abort(); } catch {} rej(new Error('timeout')); }, 30000); });
    try {
      const work = (async () => {
        const r = await fetch('/api/tasks/stop', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }), signal: ac ? ac.signal : undefined });
        let j = null;
        try { j = await r.json(); } catch { j = null; }
        return { r, j };
      })();
      work.catch(() => {});
      const { r, j } = await Promise.race([work, timeout]);
      if (!r.ok) msg = str(j && j.error).trim() || W.failed;
      else answered = true;
      if (!r.ok) { /* refused */ }
      else if (j && Array.isArray(j.failed) && j.failed.length) msg = fill(W.someFailed, { why: j.failed.map((f) => str(f && f.why).trim()).filter(Boolean).join(' ') || W.failed });
    } catch { msg = W.failed; }
    finally { clearTimeout(timer); }
    if (st.box !== box) return;   // closed (or opened again) meanwhile
    delete st.stopping[id];
    if (msg) st.stopError[id] = msg;
    if (answered) { st.stopRequested[id] = Date.now(); st.html = ''; startStopWatch(); }
    await refresh();
    if (live()) paint();
  }

  /** While a stop mark is live, look again every 5 s (up to 90 s) so the row settles without Refresh. */
  function startStopWatch() {
    if (st.stopTimer || typeof setInterval !== 'function') return;
    st.stopTimer = setInterval(() => {
      if (!live()) { clearInterval(st.stopTimer); st.stopTimer = null; return; }
      const now = Date.now();
      let any = false;
      for (const id of Object.keys(st.stopRequested)) {
        const p = st.data && Array.isArray(st.data.projects) ? st.data.projects.find((x) => x && String(x.id) === id) : null;
        const s = p ? stateOf(p) : null;
        if (now - st.stopRequested[id] >= STOP_MARK_MS || s === 'stopped' || s === 'done' || s === 'failed') delete st.stopRequested[id];
        else any = true;
      }
      if (!any) { clearInterval(st.stopTimer); st.stopTimer = null; st.html = ''; paint(); return; }
      if (!hidden()) refresh();
    }, 5000);
  }

  // ── a waiting item: type an answer, Send, Not needed, Go to the question ──
  const readBox = (id) => {
    try { const q = String(id).replace(/["\\]/g, '\\$&'); const el = st.box && st.box.querySelector ? st.box.querySelector('[data-tv-ans="' + q + '"]') : null; return el ? str(el.value) : ''; } catch { return ''; }
  };
  function onInput(e) {
    const t = e && e.target;
    const id = t && t.getAttribute ? t.getAttribute('data-tv-ans') : null;
    if (id == null) return;
    (st.draft || (st.draft = {}))[id] = str(t.value);
    if (t.style) { t.style.height = 'auto'; if (t.scrollHeight) t.style.height = Math.min(t.scrollHeight + 2, 160) + 'px'; }   // one line that grows
  }
  /** Send: the page opens the asker's chat and sends the words through its own send, as the person; the item goes once the server clears it. */
  function doSend(id, agent) {
    if (!live() || !agent) return;
    const draft = st.draft && st.draft[id] != null ? st.draft[id] : readBox(id);
    const text = str(draft).trim();
    if (!text) return;
    if (typeof st.answer === 'function') st.answer(agent, text);
    else if (typeof st.openChat === 'function') st.openChat(agent, null);
    if (st.draft) delete st.draft[id];
    st.html = ''; paint();
    const again = () => { if (live()) refresh(); };
    setTimeout(again, 2000); setTimeout(again, 8000);
  }
  /** Not needed: POST /api/projects/:id/not-needed, then the list again. */
  async function doNotNeeded(id) {
    if (!live()) return;
    const box = st.box;
    if (st.askError) delete st.askError[id];
    let ok = false;
    try {
      const r = await fetch('/api/projects/' + encodeURIComponent(id) + '/not-needed', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      ok = !!(r && r.ok);
    } catch { ok = false; }
    if (st.box !== box) return;
    if (!ok) (st.askError || (st.askError = {}))[id] = WORDS.waiting.clearFailed;
    st.html = '';
    await refresh();
    if (live()) paint();
  }
  /** true when the press was one of the waiting item's own (the answer box, Send, Not needed). */
  function askClick(e) {
    const c = e.target && e.target.closest ? e.target.closest('[data-tv-send], [data-tv-notneeded], [data-tv-ans]') : null;
    if (!c || !c.hasAttribute || !st.box || !st.box.contains(c)) return false;
    if (c.hasAttribute('data-tv-ans')) return true;
    if (c.hasAttribute('data-tv-send')) { doSend(c.getAttribute('data-tv-send'), c.getAttribute('data-tv-asker')); return true; }
    if (c.hasAttribute('data-tv-notneeded')) { doNotNeeded(c.getAttribute('data-tv-notneeded')); return true; }
    return false;
  }

  function onClick(e) {
    if (askClick(e)) return;
    const t = e.target && e.target.closest ? e.target.closest('[data-tv-stop], [data-tv-stop-go], [data-tv-stop-no], [data-tv], [data-tv-refresh], [data-tv-restart], [data-tv-jump], [data-tv-chat], [data-tv-more], [data-tv-sched], [data-tv-row]') : null;
    if (!t || !st.box || !st.box.contains(t)) return;
    if (t.hasAttribute('data-tv-refresh')) { manualRefresh(); return; }
    if (t.hasAttribute('data-tv-restart')) { if (typeof st.restart === 'function') st.restart(); return; }
    if (t.hasAttribute('data-tv-stop')) { const id = t.getAttribute('data-tv-stop'); st.confirm[id] = true; delete st.stopError[id]; paint(); return; }
    if (t.hasAttribute('data-tv-stop-no')) { delete st.confirm[t.getAttribute('data-tv-stop-no')]; paint(); return; }
    if (t.hasAttribute('data-tv-stop-go')) { doStop(t.getAttribute('data-tv-stop-go')); return; }
    if (t.hasAttribute('data-tv-chat') && t.hasAttribute('data-tv-ask')) {   // Go to the question: where to look goes with the agent
      const at = Number(t.getAttribute('data-tv-at'));
      if (typeof st.openChat === 'function') st.openChat(t.getAttribute('data-tv-chat'), { at: t.getAttribute('data-tv-at') != null && Number.isFinite(at) ? at : null, turnId: t.getAttribute('data-tv-turn') || null });
      return;
    }
    if (t.hasAttribute('data-tv-chat')) { if (typeof st.openChat === 'function') st.openChat(t.getAttribute('data-tv-chat'), t.getAttribute('data-tv-req') || null); return; }
    if (t.hasAttribute('data-tv-sched')) { if (typeof st.openSchedule === 'function') st.openSchedule(); return; }
    if (t.hasAttribute('data-tv-jump')) {
      const k = t.getAttribute('data-tv-jump');
      if (!isOpen(st.open, 'sec:' + k, OPEN_BY_DEFAULT[k])) { st.open['sec:' + k] = true; delete st.temp['sec:' + k]; saveSections(); paint(); }
      const sec = typeof document !== 'undefined' && document.getElementById ? document.getElementById('tv-sec-' + k) : null;
      if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
    if (t.hasAttribute('data-tv-more')) {
      const k = t.getAttribute('data-tv-more');
      if (k === 'earlier') st.shown.earlier = (st.shown.earlier || PAGE) + PAGE;
      else st.shown[k] = true;
      paint();
      return;
    }
    let key = t.getAttribute('data-tv');
    if (key == null) {   // a press anywhere on a row opens or closes it (not while text is being selected, not inside the opened part)
      const sel = typeof window !== 'undefined' && window.getSelection ? String(window.getSelection() || '') : '';
      if (sel) return;
      if (e.target.closest && e.target.closest('.tv-body')) return;
      key = t.getAttribute('data-tv-row');
    }
    const dflt = /^sec:/.test(key) ? OPEN_BY_DEFAULT[key.slice(4)] : false;
    st.open[key] = !isOpen(st.open, key, dflt);
    if (/^sec:/.test(key)) { delete st.temp[key]; saveSections(); }   // the person's own press is remembered
    paint();
  }

  /** Draw the view into `container` and keep it current. */
  function open(container, opts) {
    if (!container) return;
    close();
    ensureStyle();
    st.box = container;
    st.error = false;
    st.html = '';
    st.viewerKey = opts && opts.viewerKey != null ? opts.viewerKey : null;   // a value, or a function read at each draw (who is signed in)
    st.heading = !(opts && opts.heading === false);
    st.openChat = opts && typeof opts.openChat === 'function' ? opts.openChat : null;
    st.openSchedule = opts && typeof opts.openSchedule === 'function' ? opts.openSchedule : null;
    st.restart = opts && typeof opts.restart === 'function' ? opts.restart : null;   // the page's own restart action (it confirms, then waits for the hub)
    st.isAdmin = opts && typeof opts.isAdmin === 'function' ? opts.isAdmin : null;
    st.data = null;   // a new person never sees the previous list
    st.open = {}; st.shown = {}; st.order = {}; st.pointer = false; st.confirm = {}; st.stopping = {}; st.stopError = {}; st.stopRequested = {};
    st.temp = {};
    st.draft = {}; st.askError = {}; st.answer = opts && typeof opts.answer === 'function' ? opts.answer : null;   // typed answers, a failed Not needed, the page's send
    st.focus = opts && opts.focus != null && opts.focus !== '' ? String(opts.focus) : null;   // opened at the first draw that has the list
    loadSections();
    if (container.classList) { container.classList.add('tv'); if (opts && opts.phone) container.classList.add('tv-phone'); }
    st.onClick = onClick;
    st.onEnter = () => { st.pointer = true; };
    st.onLeave = () => { st.pointer = false; };
    container.addEventListener('click', st.onClick);
    container.addEventListener('pointerenter', st.onEnter);
    st.onInput = onInput; container.addEventListener('input', st.onInput);
    container.addEventListener('pointerleave', st.onLeave);
    if (typeof document !== 'undefined' && document.addEventListener) { st.onVisible = onVisible; document.addEventListener('visibilitychange', st.onVisible); }
    paint();
    refresh();
    st.poll = setInterval(() => { if (live() && !hidden()) refresh(); }, POLL_MS);
  }

  function close() {
    if (st.poll) clearInterval(st.poll);
    if (st.soon) clearTimeout(st.soon);
    if (st.justTimer) clearTimeout(st.justTimer);
    if (st.stopTimer) clearInterval(st.stopTimer);
    st.stopTimer = null; st.stopRequested = {};
    if (st.focusTimer) clearTimeout(st.focusTimer);
    if (st.focusEl && st.focusEl.classList) st.focusEl.classList.remove('tv-focus');
    st.focusTimer = null; st.focusEl = null; st.focus = null;
    st.poll = null; st.soon = null; st.justTimer = null; st.busy = false; st.justNow = false;
    if (st.box && st.onClick) {
      st.box.removeEventListener('click', st.onClick);
      st.box.removeEventListener('pointerenter', st.onEnter);
      if (st.onInput) st.box.removeEventListener('input', st.onInput);
      st.onInput = null;
      st.box.removeEventListener('pointerleave', st.onLeave);
    }
    if (st.onVisible && typeof document !== 'undefined') document.removeEventListener('visibilitychange', st.onVisible);
    st.box = null; st.onClick = null; st.onVisible = null; st.onEnter = null; st.onLeave = null; st.pointer = false; st.seq++;
  }

  // ── Go to the question: shared by both pages, so the chat shows it the same way ──
  const ASKED_MS = 2500;
  const attrq = (v) => String(v).replace(/["\\]/g, '\\$&');
  /** The element of the question in a drawn chat: the turn's own (data-turn-id), else the first assistant message at or after `at` (data-ts, data-role). */
  function findAsked(root, r) {
    if (!root || !root.querySelector) return null;
    if (r.turnId) { const el = root.querySelector('[data-turn-id="' + attrq(r.turnId) + '"]'); if (el) return el; }
    if (r.at != null && root.querySelectorAll) {
      for (const el of Array.from(root.querySelectorAll('[data-ts]'))) {
        if (el.getAttribute('data-role') !== 'assistant') continue;
        const t = Number(el.getAttribute('data-ts'));
        if (Number.isFinite(t) && t >= r.at) return el;
      }
    }
    return null;
  }
  /** Unfold every folded card or stack around `el` (outermost first), and `el` itself when it is a closed card. */
  function unfoldAround(root, el, unfold) {
    const open = (head, body) => {
      if (typeof unfold === 'function') unfold(head, body);
      else { head.setAttribute('aria-expanded', 'true'); body.hidden = false; const ch = head.querySelector && (head.querySelector('.auto-card-chev') || head.querySelector('.auto-chev')); if (ch) ch.textContent = '▾'; }
    };
    const chain = [];
    for (let n = el; n && n !== root; n = n.parentElement) chain.push(n);
    for (const n of chain.reverse()) {
      if (n.hidden === true && n.previousElementSibling) { open(n.previousElementSibling, n); continue; }
      const h = n.firstElementChild, b = h && h.nextElementSibling;
      if (h && b && b.hidden === true && h.getAttribute && h.getAttribute('aria-expanded') === 'false') open(h, b);
    }
  }
  /** Find the question in the chat drawn into `root`, unfold its card, scroll it to the middle and outline it for 2.5 s. Not found: one line saying so.
   *  req: { at (ms or ISO), turnId }; hooks: { unfold(head, body), note(text) }. Returns the element, or null. */
  function showQuestion(root, req, hooks) {
    hooks = hooks || {};
    const r = obj(req);
    if (!root || !r) return null;
    const want = { at: msOf(r.at), turnId: str(r.turnId).trim() };
    if (want.at == null && !want.turnId) return null;
    const el = findAsked(root, want);
    if (!el) {
      if (typeof hooks.note === 'function') hooks.note(WORDS.waiting.furtherUp);
      else if (typeof document !== 'undefined' && document.createElement && root.appendChild) {
        const d = document.createElement('div'); d.className = 'tv-asked-note'; d.textContent = WORDS.waiting.furtherUp; root.appendChild(d);
        setTimeout(() => { if (d.remove) d.remove(); }, 8000);
      }
      return null;
    }
    unfoldAround(root, el, hooks.unfold);
    let calm = false;
    try { calm = typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { calm = false; }
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    if (el.classList) { el.classList.add('tv-asked'); setTimeout(() => { if (el.classList) el.classList.remove('tv-asked'); }, ASKED_MS); }
    return el;
  }
  /** The page's own chat actions, set after open(): openChat(agent, req) and answer(agent, text) (its normal send). */
  function host(h) {
    if (!h) return;
    if (typeof h.openChat === 'function') st.openChat = h.openChat;
    if (typeof h.answer === 'function') st.answer = h.answer;
  }

  /** Test hook: the view's own state (no DOM needed). */
  return { WORDS, render, layout, counts, linkWords, onData, stopBlock, projectRow, details, workList, workItem, housekeeping, scheduledList, section, line3, line4, fmtTime, load, open, host, showQuestion, askRow, olderBlock, olderOf, close, focus, refresh, onChanged,
    POLL_MS, DEBOUNCE_MS, CSS, _state: st, _morph: morphKids };
});
