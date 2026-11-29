/**
 * ui-tasks.js — the Tasks view (shared by index.html and mobile.html), version 2: grouped by state.
 *
 * Draws GET /api/tasks (v2, see the Tasks view 2 contract):
 *   { ok, v: 2, now, dayStart, rows: [Row], comingUp: [Upcoming] }
 * Top: a summary line of pressable counts ("2 waiting for you", "9 working", "3 queued", "12 finished today"), each jumping
 * to its section, then "Updated 3:31 PM" and Refresh.
 * Sections, in order: Waiting for you (only with rows, open), Working now (always, open), Queued (with rows, open),
 * Coming up (folded, one-line rows), Finished today (folded; today's failed rows stay visible while it is folded),
 * Earlier (folded, 20 at a time). Headers and the summary count top-level rows only; work under a task is never counted.
 *
 * The row (rowHtml): line 1 icon + agent name (cut with "…") + "+N helping" + the state chip (never cut) + the expand mark;
 * line 2 the title (two lines); line 3 the real status (statusLine / question / reason / queuedBehind: line3);
 * line 4 warnings first, then where it came from, then time words, the row action at the right (line4, line4Html).
 * Opened (detailsHtml): who asked and their words, when it started and what kind of work it is, the work under it
 * (kidsHtml / kidHtml: set in behind a rule, one size smaller), "Open chat with <Agent>", and whether a STATUS or a report exists.
 *
 * Pure (tested in Node):
 *   render(data, opts)   the whole view as an HTML string (escaped). opts: { now, open: { <id>|'sec:<key>': bool },
 *                        shown: { earlier: n, 'kids:<id>': bool, 'words:<id>': bool }, hold: { <section>: [ids] } (keep that order),
 *                        orderOut: {} (filled with each section's row ids as drawn), error, heading: false, schedule: bool }
 *   layout(data, opts)   the sections as lists of rows, sorted (the same lists render() draws)
 *   line3(row, now), line4(row, now)   the words of lines 3 and 4 ({ text, cls } and { parts: [{ text, warn }], action })
 *   fmtTime(ms, now)     "1:25 PM", or "Nov 28, 3:41 PM" on another day (the chat's own clock form, in the page's locale)
 * Browser part (window.TasksView):
 *   open(container, opts)  draws into the container, fetches, listens for clicks, polls every 30 s while it is on the page.
 *                          opts: phone, heading, viewerKey (who is signed in: a value or a function; the folded/open sections
 *                          are remembered per person on this device), openChat(agentName, requestId), openSchedule()
 *   close()                stops every timer
 *   refresh()              fetch now      onChanged()  the `tasks_changed` event arrived: fetch again after about a second
 *   load()                 fetch /api/tasks (resolves to the answer, or null)
 * A refresh updates the drawn rows in place (keyed by id): open rows stay open, sections keep their state, the scroll stays,
 * and rows keep their order while the pointer is over the list or a row in that section is open.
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
  const MIN = 60000;
  const LATE_MS = 5 * MIN;       // late: now > eta.at + 5 min
  const STALE_MS = 30 * MIN;     // no update: working and now - statusAt > 30 min
  const PAGE = 20;               // Earlier: 20 at a time
  const KIDS_SHOWN = 5;          // work under a task: up to five pieces, then "Show N more"
  const ENDED = new Set(['done', 'failed', 'stopped']);
  const DEFAULT_ICON = '\u{1F916}';
  // The six chips: a sign and a word each, nothing else.
  const CHIP = {
    working: ['work', '⏳', 'Working'],
    waiting_you: ['wait', '❓', 'Waiting for you'],
    queued: ['idle', '◷', 'Queued'],
    done: ['done', '✓', 'Done'],
    failed: ['fail', '✕', 'Failed'],
    stopped: ['idle', '■', 'Stopped'],
  };
  const KIND_WORD = { hand_off: 'Handed-off task', job: 'Background job', turn: 'Chat reply', consult: 'Question from another agent',
    research: 'Research', worker: 'Helper', question: 'Question for you', approval: 'Approval for you' };
  const OPEN_BY_DEFAULT = { waiting: true, working: true, queued: true, coming: false, today: false, earlier: false };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }
  function clock(d) { return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/[  ]/g, ' '); }   // the chat's form (app.js, mobile.js)

  /** "1:25 PM" today; "Nov 28, 3:41 PM" on another day. */
  function fmtTime(ms, now) {
    if (num(ms) == null) return '';
    const d = new Date(ms);
    const n = new Date(num(now) != null ? now : Date.now());
    if (sameDay(d, n)) return clock(d);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' }).replace(/[  ]/g, ' ') + ', ' + clock(d);
  }

  /** "today 6:00 PM", "tomorrow 7:30 AM", or the date form further out. */
  function dueWords(ms, now) {
    if (num(ms) == null) return '';
    const d = new Date(ms);
    const n = new Date(num(now) != null ? now : Date.now());
    if (sameDay(d, n)) return 'today ' + clock(d);
    const t = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1);
    if (sameDay(d, t)) return 'tomorrow ' + clock(d);
    return fmtTime(ms, now);
  }

  /** "40 min", "1 h 10 min" */
  function dur(ms) {
    const m = Math.max(0, Math.floor(ms / MIN));
    if (m < 60) return m + ' min';
    const h = Math.floor(m / 60), r = m % 60;
    return h + ' h' + (r ? ' ' + r + ' min' : '');
  }

  const stateOf = (r) => {
    const s = r && r.state;
    if (s === 'waiting_you' || s === 'queued' || s === 'done' || s === 'failed' || s === 'stopped') return s;
    if (s === 'cancelled' || s === 'interrupted') return 'stopped';
    return 'working';
  };
  const agentName = (r) => str((r && r.agent && (r.agent.display || r.agent.name)) || 'Agent');
  const agentIcon = (r) => str((r && r.agent && r.agent.icon) || DEFAULT_ICON);
  const kidsOf = (r) => (r && Array.isArray(r.children) ? r.children.filter((c) => c && typeof c === 'object') : []);
  const isLate = (r, now) => stateOf(r) === 'working' && !!r.eta && num(r.eta.at) != null && now > r.eta.at + LATE_MS;
  const isStale = (r, now) => stateOf(r) === 'working' && num(r.statusAt) != null && now - r.statusAt > STALE_MS;
  const fromRank = (r) => (r.mine ? 0 : r.source === 'scheduled' ? 2 : 1);
  const askedKey = (r) => (num(r.askedAt) != null ? r.askedAt : num(r.startedAt) != null ? r.startedAt : 0);
  const endedKey = (r) => (num(r.endedAt) != null ? r.endedAt : 0);
  const updatedWords = (r, now) => { const m = Math.floor((now - r.statusAt) / MIN); return m < 1 ? 'updated just now' : 'updated ' + m + ' min ago'; };

  /** Line 3: the work's own latest line. { text, cls } or null (Done, Stopped). */
  function line3(r, now) {
    const s = stateOf(r);
    if (s === 'waiting_you') {
      const q = str(r.question).trim();
      return { text: q ? 'Asks: “' + q + '”' : 'Asks you something in the chat', cls: 'tv-full' };
    }
    if (s === 'queued') return { text: str(r.queuedBehind).trim() || 'Waiting to start', cls: 'tv-full' };
    if (s === 'failed') return { text: str(r.reason).trim() || 'It stopped with an error.', cls: 'tv-full' };
    if (s === 'done' || s === 'stopped') return null;
    const line = str(r.statusLine).trim();
    if (line) return { text: (r.statusFrom ? str(r.statusFrom) + ': ' : '') + line, cls: '' };
    if (r.kind === 'consult' && /^asked by /.test(str(r.source))) return { text: 'Answering ' + str(r.source).slice(9), cls: '' };
    return { text: 'Started. No progress reported yet.', cls: '' };
  }

  /** Line 4: { parts: [{ text, warn }], action: { label, chat, request } | null }. Warnings first, then where it came from, then time words. */
  function line4(r, now) {
    const s = stateOf(r);
    const t = (ms) => fmtTime(ms, now);
    const parts = [];
    const add = (text, warn) => { if (text) parts.push({ text, warn: !!warn }); };
    const src = str(r.source).trim();
    const from = src && src !== 'You asked' ? src : '';   // "You asked" is the usual case: only other sources are named on the row
    const begun = num(r.startedAt) != null ? r.startedAt : r.askedAt;
    let action = null;
    if (s === 'working') {
      const late = isLate(r, now), stale = isStale(r, now);
      if (late) add('⚠ Late: was expected ' + t(r.eta.at), true);
      if (stale) add('⚠ No update for ' + dur(now - r.statusAt), true);
      add(from);
      if (!stale && num(r.statusAt) != null) add(updatedWords(r, now));
      else if (num(begun) != null) add('started ' + t(begun));
      if (!late && r.eta && num(r.eta.at) != null) add('expected about ' + t(r.eta.at));
    } else if (s === 'waiting_you') {
      add(from);
      const since = num(r.statusAt) != null ? r.statusAt : num(r.askedAt) != null ? r.askedAt : r.startedAt;
      if (num(since) != null) {
        const m = Math.floor((now - since) / MIN);
        add(m >= 60 ? 'waiting since ' + t(since) : m < 1 ? 'waiting just now' : 'waiting ' + m + ' min');
      }
      const target = r.answerTarget && r.answerTarget.agent ? r.answerTarget : null;
      const chat = target ? target.agent : r.agent && r.agent.name;
      if (chat) action = { label: 'Answer →', chat: str(chat), request: target ? str(target.requestId || '') : '' };
    } else if (s === 'queued') {
      add(from);
      if (num(r.askedAt) != null) add('asked ' + t(r.askedAt));
    } else {
      add(from);
      const word = s === 'done' ? 'finished' : s === 'failed' ? 'failed' : 'stopped';
      if (num(r.endedAt) != null) add(word + ' ' + t(r.endedAt));
      if (s === 'done' && num(r.endedAt) != null && num(r.startedAt) != null && r.endedAt - r.startedAt >= MIN) add('took ' + dur(r.endedAt - r.startedAt));
      if (s === 'failed' && r.agent && r.agent.name) action = { label: 'Open chat →', chat: str(r.agent.name), request: '' };
    }
    return { parts, action };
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

  /** The sections as sorted lists of top-level rows. */
  function layout(data, opts) {
    opts = opts || {};
    const d = data && typeof data === 'object' ? data : {};
    const now = num(opts.now) != null ? opts.now : num(d.now) != null ? d.now : Date.now();
    let dayStart = num(d.dayStart);
    if (dayStart == null) { const n = new Date(now); dayStart = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime(); }
    const rows = (Array.isArray(d.rows) ? d.rows : []).filter((r) => r && typeof r === 'object');
    const by = { waiting: [], working: [], queued: [], today: [], earlier: [] };
    for (const r of rows) {
      const s = stateOf(r);
      if (s === 'waiting_you') by.waiting.push(r);
      else if (s === 'queued') by.queued.push(r);
      else if (ENDED.has(s)) (num(r.endedAt) == null || r.endedAt >= dayStart ? by.today : by.earlier).push(r);
      else by.working.push(r);
    }
    const asked = (a, b) => fromRank(a) - fromRank(b) || askedKey(b) - askedKey(a);
    const warnRank = (r) => (isStale(r, now) ? 0 : isLate(r, now) ? 1 : 2);
    by.waiting.sort(asked);
    by.queued.sort(asked);
    by.working.sort((a, b) => warnRank(a) - warnRank(b) || asked(a, b));
    by.today.sort((a, b) => endedKey(b) - endedKey(a));
    by.earlier.sort((a, b) => endedKey(b) - endedKey(a));
    const hold = opts.hold || {};
    for (const k of Object.keys(by)) by[k] = keep(by[k], hold[k]);
    const coming = (Array.isArray(d.comingUp) ? d.comingUp : []).filter((u) => u && typeof u === 'object')
      .sort((a, b) => (num(a.dueAt) || 0) - (num(b.dueAt) || 0));
    return { now, dayStart, ...by, coming, failedToday: by.today.filter((r) => stateOf(r) === 'failed') };
  }

  const isOpen = (open, key, dflt) => (open && Object.prototype.hasOwnProperty.call(open, key) ? !!open[key] : dflt);

  function chipHtml(r) {
    const c = CHIP[stateOf(r)];
    return '<span class="tv-chip tv-c-' + c[0] + '"><span aria-hidden="true">' + c[1] + '</span> ' + c[2] + '</span>';
  }

  function line4Html(r, now) {
    const l = line4(r, now);
    const parts = l.parts.map((p) => '<span class="tv-p' + (p.warn ? ' tv-warn' : '') + '">' + esc(p.text) + '</span>').join('<span class="tv-dot"> · </span>');
    const act = l.action ? '<button type="button" class="tv-btn tv-act" data-tv-chat="' + esc(l.action.chat) + '"' +
      (l.action.request ? ' data-tv-req="' + esc(l.action.request) + '"' : '') + '>' + esc(l.action.label) + '</button>' : '';
    return '<div class="tv-l4"><span class="tv-meta">' + parts + '</span>' + act + '</div>';
  }

  const KID_ORDER = { working: 0, waiting_you: 1, queued: 2, failed: 3, stopped: 4, done: 5 };
  const KID_WORD = [['working', 'working'], ['waiting_you', 'waiting for you'], ['queued', 'queued'], ['failed', 'failed'], ['stopped', 'stopped'], ['done', 'done']];
  const sortKids = (list) => list.map((c, i) => [c, i]).sort((a, b) => KID_ORDER[stateOf(a[0])] - KID_ORDER[stateOf(b[0])] || a[1] - b[1]).map((p) => p[0]);

  /** A piece of work under a task: one size smaller, set in behind a rule. Its own pieces sit under it the same way. */
  function kidHtml(c, now, depth) {
    const s = stateOf(c);
    const t = (ms) => fmtTime(ms, now);
    const bits = [];   // [words, a time part that is never split]
    if (c.title) bits.push([str(c.title), false]);
    if (s === 'working') {
      if (str(c.statusLine).trim()) bits.push([line3(c, now).text, false]);
      if (isStale(c, now)) bits.push(['⚠ No update for ' + dur(now - c.statusAt), true]);
      else if (num(c.statusAt) != null) bits.push([updatedWords(c, now), true]);
    } else if (s === 'queued' || s === 'waiting_you' || s === 'failed') {
      bits.push([line3(c, now).text, false]);
      if (s === 'failed' && num(c.endedAt) != null) bits.push(['failed ' + t(c.endedAt), true]);
    } else if (num(c.endedAt) != null) bits.push([(s === 'done' ? 'finished ' : 'stopped ') + t(c.endedAt), true]);
    const grand = depth < 4 ? kidsOf(c) : [];
    return '<li class="tv-kid" data-key="k:' + esc(c.id) + '"><div class="tv-l1"><span class="tv-ico" aria-hidden="true">' + esc(agentIcon(c)) + '</span>' +
      '<span class="tv-who"><span class="tv-agent">' + esc(agentName(c)) + '</span></span><span class="tv-right">' + chipHtml(c) + '</span></div>' +
      (bits.length ? '<div class="tv-kline">' + bits.map(([w, time]) => (time ? '<span class="tv-p">' + esc(w) + '</span>' : esc(w))).join(' · ') + '</div>' : '') +
      (grand.length ? '<ul class="tv-kids">' + sortKids(grand).map((g) => kidHtml(g, now, depth + 1)).join('') + '</ul>' : '') + '</li>';
  }

  function kidsHtml(r, now, shown) {
    const kids = kidsOf(r);
    if (!kids.length) return '';
    const id = str(r.id);
    const sorted = sortKids(kids);
    const counts = KID_WORD.map(([s, w]) => [sorted.filter((c) => stateOf(c) === s).length, w]).filter((p) => p[0]).map((p) => p[0] + ' ' + p[1]);
    const all = isOpen(shown, 'kids:' + id, false);
    const list = all ? sorted : sorted.slice(0, KIDS_SHOWN);
    const rest = sorted.slice(list.length);
    const more = rest.length ? '<button type="button" class="tv-btn tv-more tv-kidmore" data-tv-more="kids:' + esc(id) + '">Show ' + rest.length + ' more' +
      (rest.every((c) => stateOf(c) === 'done') ? ' (all done)' : '') + '</button>' : '';
    return '<div class="tv-d tv-worksum">Work under this task (' + kids.length + '): ' + esc(counts.join(' · ')) + '</div>' +
      '<ul class="tv-kids">' + list.map((c) => kidHtml(c, now, 1)).join('') + '</ul>' + more;
  }

  /** The opened row: who asked and their words, when it started and what it is, the work under it, its links. */
  function detailsHtml(r, now, shown) {
    const t = (ms) => fmtTime(ms, now);
    const id = str(r.id);
    const src = str(r.source).trim();
    const who = agentName(r);
    const at = num(r.askedAt) != null ? ' at ' + t(r.askedAt) : '';
    let asked = '';
    if (/ asked$/.test(src)) asked = src + ' ' + who + at;                       // "You asked Studio at 2:51 PM"
    else if (src === 'scheduled') asked = 'Scheduled' + (num(r.askedAt) != null ? ': due ' + t(r.askedAt) : '');
    else if (src) asked = src.charAt(0).toUpperCase() + src.slice(1) + at;      // "Started by Atlas at 2:51 PM"
    const words = str(r.words).trim();
    const wordsAll = isOpen(shown, 'words:' + id, false);
    const longWords = words.length > 240 || words.split('\n').length > 4;
    const started = [num(r.startedAt) != null ? 'Started ' + t(r.startedAt) : '', KIND_WORD[r.kind] || ''].filter(Boolean).join(' · ');
    const links = r.links && typeof r.links === 'object' ? r.links : {};
    const avail = [links.status ? 'STATUS available' : '', links.report ? 'report available' : ''].filter(Boolean).join(' · ');
    const chat = r.agent && r.agent.name ? '<button type="button" class="tv-btn tv-link" data-tv-chat="' + esc(r.agent.name) + '">Open chat with ' + esc(who) + '</button>' : '';
    return '<div class="tv-body" id="tv-b-' + esc(id) + '">' +
      (asked ? '<div class="tv-d">' + esc(asked) + '</div>' : '') +
      (words ? '<q class="tv-words' + (wordsAll ? ' tv-all' : '') + '">' + esc(words) + '</q>' +
        (longWords && !wordsAll ? '<button type="button" class="tv-btn tv-more" data-tv-more="words:' + esc(id) + '">more</button>' : '') : '') +
      (started ? '<div class="tv-d">' + esc(started) + '</div>' : '') +
      kidsHtml(r, now, shown) +
      ((chat || avail) ? '<div class="tv-links">' + chat + (avail ? '<span class="tv-avail">' + esc(avail) + '</span>' : '') + '</div>' : '') +
      '</div>';
  }

  /** One top-level row, keyed by its id. */
  function rowHtml(r, now, open, shown) {
    const id = str(r.id);
    const s = stateOf(r);
    const on = isOpen(open, id, false);
    const helping = num(r.helping) != null && r.helping > 0 ? '<span class="tv-plus">+' + r.helping + ' helping</span>' : '';
    const l3 = line3(r, now);
    const title = str(r.title).trim() || KIND_WORD[r.kind] || 'Task';
    return '<li class="tv-row tv-s-' + s + (on ? ' tv-open' : '') + '" data-key="' + esc(id) + '" data-tv-row="' + esc(id) + '">' +
      '<div class="tv-l1"><span class="tv-ico" aria-hidden="true">' + esc(agentIcon(r)) + '</span>' +
      '<span class="tv-who' + (helping ? ' tv-has-plus' : '') + '"><span class="tv-agent">' + esc(agentName(r)) + '</span>' + helping + '</span>' +
      '<span class="tv-right">' + chipHtml(r) +
      '<button type="button" class="tv-btn tv-exp" data-tv="' + esc(id) + '" aria-expanded="' + on + '" aria-label="Details: ' + esc(title) + '">' +
      '<span aria-hidden="true">' + (on ? '▾' : '▸') + '</span></button></span></div>' +
      '<div class="tv-title">' + esc(title) + '</div>' +
      (l3 ? '<div class="tv-l3' + (l3.cls ? ' ' + l3.cls : '') + '">' + esc(l3.text) + '</div>' : '') +
      line4Html(r, now) +
      (on ? detailsHtml(r, now, shown) : '') + '</li>';
  }

  function comingHtml(u, now) {
    return '<li class="tv-cu" data-key="cu:' + esc(u.id) + '"><span class="tv-ico" aria-hidden="true">' + esc(agentIcon(u)) + '</span>' +
      '<span class="tv-cu-n">' + esc(agentName(u)) + '</span><span class="tv-cu-t">' + esc(str(u.title)) + '</span>' +
      '<span class="tv-cu-d">' + esc(dueWords(u.dueAt, now)) + '</span></li>';
  }

  function sectionHtml(key, title, count, on, body, extra) {
    return '<section class="tv-sec" data-key="sec:' + key + '" data-sec="' + key + '" id="tv-sec-' + key + '">' +
      '<h3 class="tv-h"><button type="button" class="tv-btn tv-sechead" data-tv="sec:' + key + '" aria-expanded="' + on + '">' +
      '<span class="tv-tw" aria-hidden="true">' + (on ? '▾' : '▸') + '</span><span class="tv-st">' + esc(title) + '</span>' +
      ' <span class="tv-n">(' + count + ')</span>' + (extra || '') + '</button></h3>' +
      '<div class="tv-secbody">' + body + '</div></section>';
  }

  function render(data, opts) {
    opts = opts || {};
    const open = opts.open || {};
    const shown = opts.shown || {};
    const top = opts.heading === false ? '' : '<h2 class="tv-name">Tasks</h2>';
    // A press of Refresh always shows it did something: 'Refreshing…' while it fetches, then 'Updated just now' for a few seconds.
    const refreshBtn = '<button type="button" class="tv-btn tv-refresh" data-tv-refresh aria-label="Refresh"' + (opts.busy ? ' aria-busy="true" aria-disabled="true"' : '') + '><span aria-hidden="true">↻</span> ' + (opts.busy ? 'Refreshing…' : 'Refresh') + '</button>';
    if (!data || typeof data !== 'object') {
      return '<div class="tv-view">' + top + '<div class="tv-head"><span></span>' + refreshBtn + '</div>' +
        '<p class="tv-note" role="status">' + (opts.error ? 'Could not load the tasks. Try Refresh.' : 'Loading…') + '</p></div>';
    }
    const L = layout(data, opts);
    const now = L.now;
    if (opts.orderOut) for (const k of ['waiting', 'working', 'queued', 'today', 'earlier']) opts.orderOut[k] = L[k].map((r) => String(r.id));
    const rows = (list) => list.map((r) => rowHtml(r, now, open, shown)).join('');

    // the summary line: one press each, top-level rows only (the same numbers as the headers)
    const sum = [];
    if (L.waiting.length) sum.push('<button type="button" class="tv-btn tv-jump tv-jwait" data-tv-jump="waiting">' + L.waiting.length + ' waiting for you</button>');
    sum.push('<button type="button" class="tv-btn tv-jump" data-tv-jump="working">' + (L.working.length ? L.working.length + ' working' : 'nothing working') + '</button>');
    if (L.queued.length) sum.push('<button type="button" class="tv-btn tv-jump" data-tv-jump="queued">' + L.queued.length + ' queued</button>');
    if (L.today.length) sum.push('<button type="button" class="tv-btn tv-jump" data-tv-jump="today">' + L.today.length + ' finished today</button>');
    const updated = num(data.now) != null ? '<span class="tv-updated" role="status">' + (opts.busy ? 'Refreshing…' : opts.justNow ? 'Updated just now' : 'Updated ' + esc(fmtTime(data.now, now))) + '</span>' : '<span></span>';
    const head = top + '<nav class="tv-sum" aria-label="Summary">' + sum.join('') + '</nav><div class="tv-head">' + updated + refreshBtn + '</div>';

    const empty = !L.waiting.length && !L.working.length && !L.queued.length && !L.today.length && !L.earlier.length && !L.coming.length;
    let body = '';
    if (empty) {
      body = '<p class="tv-note tv-empty">Nothing is being worked on right now.</p><p class="tv-note tv-dim">Ask an agent for something and it shows up here.</p>';
    } else {
      const secOpen = (k) => isOpen(open, 'sec:' + k, OPEN_BY_DEFAULT[k]);
      const list = (inner) => '<ul class="tv-list">' + inner + '</ul>';
      if (L.waiting.length) body += sectionHtml('waiting', 'Waiting for you', L.waiting.length, secOpen('waiting'), secOpen('waiting') ? list(rows(L.waiting)) : '');
      body += sectionHtml('working', 'Working now', L.working.length, secOpen('working'),
        secOpen('working') ? (L.working.length ? list(rows(L.working)) : '<p class="tv-note tv-none">Nothing is being worked on right now.</p>') : '');
      if (L.queued.length) body += sectionHtml('queued', 'Queued', L.queued.length, secOpen('queued'), secOpen('queued') ? list(rows(L.queued)) : '');
      if (L.coming.length) {
        const all = opts.schedule ? '<button type="button" class="tv-btn tv-more" data-tv-sched>All scheduled tasks →</button>' : '';
        body += sectionHtml('coming', 'Coming up', L.coming.length, secOpen('coming'),
          secOpen('coming') ? '<ul class="tv-list tv-culist">' + L.coming.map((u) => comingHtml(u, now)).join('') + '</ul>' + all : '');
      }
      if (L.today.length) {
        const on = secOpen('today');
        const nf = L.failedToday.length;
        const extra = nf ? '<span class="tv-vh"> · </span><span class="tv-failn">' + nf + ' failed</span>' : '';
        let inner;
        if (on) inner = list(rows(L.today));
        else {
          // folded: today's failed rows stay in sight; the rest sit behind "Show N more"
          const rest = L.today.length - nf;
          inner = nf ? list(rows(L.failedToday)) + (rest ? '<button type="button" class="tv-btn tv-more" data-tv="sec:today">Show ' + rest + ' more</button>' : '') : '';
        }
        body += sectionHtml('today', 'Finished today', L.today.length, on, inner, extra);
      }
      if (L.earlier.length) {
        const on = secOpen('earlier');
        let inner = '';
        if (on) {
          const n = Math.max(PAGE, num(shown.earlier) || PAGE);
          const left = L.earlier.length - n;
          inner = list(rows(L.earlier.slice(0, n))) + (left > 0 ? '<button type="button" class="tv-btn tv-more" data-tv-more="earlier">Show ' + Math.min(PAGE, left) + ' more</button>' : '');
        }
        body += sectionHtml('earlier', 'Earlier', L.earlier.length, on, inner);
      }
    }
    if (opts.error) body = '<p class="tv-note tv-warnline" role="status">Could not refresh. Showing the last list.</p>' + body;
    return '<div class="tv-view">' + head + body + '</div>';
  }

  // Shared layout. Chip colours: the dark values of Easel's note here; index.html and mobile.html set --tasks-* for Simple and
  // Simple light in their own variable blocks (html.mm-simple, html.mm-simple.mm-light), which these read first.
  const CSS = `
.tv { --tv-work-fg: var(--tasks-work-fg, var(--warning)); --tv-work-bg: var(--tasks-work-bg, var(--working-chip-bg, rgba(245,166,35,.14)));
  --tv-wait-fg: var(--tasks-wait-fg, #8fb4ff); --tv-wait-bg: var(--tasks-wait-bg, rgba(61,123,255,.18));
  --tv-idle-fg: var(--tasks-idle-fg, var(--text-dim)); --tv-idle-bg: var(--tasks-idle-bg, rgba(156,163,175,.12));
  --tv-done-fg: var(--tasks-done-fg, var(--success)); --tv-done-bg: var(--tasks-done-bg, rgba(0,211,149,.12));
  --tv-fail-fg: var(--tasks-fail-fg, #ff7b7b); --tv-fail-bg: var(--tasks-fail-bg, rgba(255,76,76,.16));
  --tv-name: 13.5px; --tv-chip: 11.5px; --tv-title: 14.5px; --tv-line: 13px; --tv-meta: 12px; --tv-px: 12px; --tv-py: 10px;
  color: var(--text); font-size: 14px; line-height: 1.4; box-sizing: border-box; max-width: 100%; overflow-wrap: anywhere; }
.tv.tv-phone { --tv-name: 15px; --tv-chip: 12.5px; --tv-title: 16px; --tv-line: 14px; --tv-meta: 13px; --tv-px: 14px; --tv-py: 12px; font-size: 15px; }
.tv *, .tv *::before, .tv *::after { box-sizing: border-box; }
.tv-name { margin: 0 0 6px; font-size: 18px; }
.tv-btn { font: inherit; color: inherit; background: none; border: 1px solid transparent; border-radius: 8px; cursor: pointer; text-align: left; padding: 0; }
.tv-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.tv-sum { display: flex; flex-wrap: wrap; gap: 2px 16px; margin: 2px 0 4px; font-size: var(--tv-line); }
.tv-jump { min-height: 36px; font-weight: 600; color: var(--text); text-decoration: underline; text-decoration-color: var(--border-strong); text-underline-offset: 3px; white-space: nowrap; border-radius: 4px; }
.tv-jump.tv-jwait { color: var(--tv-wait-fg); }
.tv-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: nowrap; margin-bottom: 6px; }
.tv-updated { white-space: nowrap; font-size: var(--tv-meta); color: var(--text-dim); }
.tv-refresh { flex: none; white-space: nowrap; min-height: 36px; padding: 0 12px; border-color: var(--border-strong, var(--border)); background: var(--bg-card); text-align: center; }
.tv-sec { margin: 4px 0; }
.tv-h { margin: 0; font-size: 14px; }
.tv-sechead { width: 100%; min-height: 40px; padding: 0 6px; display: flex; align-items: center; gap: 8px; font-weight: 700; color: var(--text); }
.tv-tw { width: 12px; flex: none; color: var(--text-tertiary, var(--text-dim)); font-size: 11px; }
.tv-n { color: var(--text-dim); font-weight: 500; }
.tv-failn { margin-left: auto; font-size: var(--tv-meta); font-weight: 600; color: var(--tv-fail-fg); white-space: nowrap; }
.tv-vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.tv-list, .tv-kids { list-style: none; margin: 0; padding: 0; }
.tv-row { background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: var(--tv-py) var(--tv-px); margin: 0 0 6px; cursor: pointer; }
.tv-row.tv-s-waiting_you { border-color: var(--tv-wait-fg); }
.tv-l1 { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; min-width: 0; }
.tv-ico { flex: none; width: 20px; text-align: center; font-size: 15px; line-height: 1; }
.tv-who { display: flex; align-items: baseline; gap: 6px; flex: 1 1 0; min-width: 5.5em; }   /* about 8 letters of the name, else the chip drops to its own line */
.tv-who.tv-has-plus { min-width: 10em; }   /* the same 8 letters beside "+N helping", which is never cut */
.tv-agent { font-size: var(--tv-name); font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tv-plus { flex: none; font-size: var(--tv-meta); color: var(--text-dim); white-space: nowrap; }
.tv-right { display: flex; align-items: center; gap: 4px; flex: none; margin-left: auto; }
.tv-chip { flex: none; font-size: var(--tv-chip); font-weight: 600; line-height: 1; padding: 5px 8px; border-radius: 11px; white-space: nowrap; }
.tv-c-work { color: var(--tv-work-fg); background: var(--tv-work-bg); }
.tv-c-wait { color: var(--tv-wait-fg); background: var(--tv-wait-bg); }
.tv-c-idle { color: var(--tv-idle-fg); background: var(--tv-idle-bg); }
.tv-c-done { color: var(--tv-done-fg); background: var(--tv-done-bg); }
.tv-c-fail { color: var(--tv-fail-fg); background: var(--tv-fail-bg); }
.tv-exp { flex: none; width: 28px; min-height: 28px; text-align: center; color: var(--text-tertiary, var(--text-dim)); font-size: 11px; }
.tv-title { font-size: var(--tv-title); font-weight: 600; line-height: 1.3; margin: 5px 0 0 26px; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.tv-l3 { font-size: var(--tv-line); color: var(--text-dim); line-height: 1.35; margin: 3px 0 0 26px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tv-l3.tv-full { color: var(--text); }
.tv-open .tv-title { display: block; }
.tv-open .tv-l3 { white-space: normal; }
.tv-l4 { display: flex; gap: 8px; align-items: baseline; font-size: var(--tv-meta); color: var(--text-tertiary, var(--text-dim)); margin: 4px 0 0 26px; }
.tv-meta { min-width: 0; flex: 1 1 auto; line-height: 1.4; }
.tv-p { white-space: nowrap; }
.tv-warn { color: var(--text); font-weight: 600; }
.tv-act, .tv-link, .tv-more { flex: none; min-height: 36px; color: var(--accent); font-weight: 600; text-decoration: underline; text-underline-offset: 3px; white-space: nowrap; font-size: var(--tv-line); }
.tv-act { margin-left: auto; min-height: 28px; font-size: var(--tv-meta); }
.tv-more { display: flex; align-items: center; padding: 0 6px; margin: 0 0 6px; }
.tv-body { margin: 8px 0 0 26px; padding-top: 8px; border-top: 1px solid var(--border); font-size: var(--tv-line); color: var(--text-dim); cursor: auto; }
.tv-d { color: var(--text-tertiary, var(--text-dim)); font-size: var(--tv-meta); margin: 2px 0; }
.tv-worksum { margin-top: 8px; }
.tv-words { display: -webkit-box; -webkit-line-clamp: 4; line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; color: var(--text); font-style: italic; margin: 2px 0 6px; quotes: "\\201C" "\\201D"; white-space: pre-line; }
.tv-words.tv-all { display: block; }
.tv-body .tv-more { margin: 0; padding: 0; }
.tv-kids { margin: 6px 0 0 4px; padding-left: 10px; border-left: 2px solid var(--border-strong, var(--border)); }
.tv-kid { padding: 5px 0; }
.tv-kid .tv-agent { font-size: calc(var(--tv-name) - 1px); }
.tv-kid .tv-chip { font-size: calc(var(--tv-chip) - .5px); }
.tv-kline { margin: 2px 0 0 26px; font-size: calc(var(--tv-line) - .5px); color: var(--text-dim); }
.tv-kidmore { padding-left: 14px; }
.tv-links { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; margin-top: 6px; }
.tv-avail { font-size: var(--tv-meta); color: var(--text-dim); }
.tv-culist { background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; margin-bottom: 6px; }
.tv-cu { display: flex; gap: 8px; align-items: center; min-height: 40px; padding: 4px var(--tv-px); border-bottom: 1px solid var(--border); font-size: var(--tv-line); }
.tv-cu:last-child { border-bottom: 0; }
.tv-cu-n { font-weight: 600; flex: none; max-width: 38%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tv-cu-t { min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-dim); }
.tv-cu-d { margin-left: auto; flex: none; color: var(--text-dim); font-size: var(--tv-meta); white-space: nowrap; }
.tv-note { color: var(--text); margin: 12px 4px 4px; }
.tv-note.tv-dim, .tv-note.tv-none { color: var(--text-dim); }
.tv-warnline { color: var(--warning); }
.tv-phone .tv-jump, .tv-phone .tv-refresh, .tv-phone .tv-more, .tv-phone .tv-link, .tv-phone .tv-sechead { min-height: 44px; }
.tv-phone .tv-exp, .tv-phone .tv-act { min-height: 36px; }
`;

  const st = { box: null, open: {}, shown: {}, data: null, error: false, busy: false, justNow: false, justTimer: null, seq: 0, poll: null, soon: null, html: '', order: {}, pointer: false,
    onClick: null, onVisible: null, onEnter: null, onLeave: null, viewerKey: null, heading: true, openChat: null, openSchedule: null };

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
      for (const [k, v] of Object.entries(st.open)) if (/^sec:/.test(k)) out[k] = !!v;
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

  function paint() {
    if (!live()) return;
    // a section keeps its order while the pointer is over the list, or while one of its rows is open
    const hold = {};
    for (const [k, ids] of Object.entries(st.order)) if (st.pointer || ids.some((id) => st.open[id])) hold[k] = ids;
    const orderOut = {};
    const html = render(st.data, { open: st.open, shown: st.shown, error: st.error, busy: st.busy, justNow: st.justNow, heading: st.heading, schedule: !!st.openSchedule, hold, orderOut });
    if (st.data) st.order = orderOut;
    if (html === st.html) return;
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
    const t = e.target && e.target.closest ? e.target.closest('[data-tv], [data-tv-refresh], [data-tv-jump], [data-tv-chat], [data-tv-more], [data-tv-sched], [data-tv-row]') : null;
    if (!t || !st.box || !st.box.contains(t)) return;
    if (t.hasAttribute('data-tv-refresh')) { manualRefresh(); return; }
    if (t.hasAttribute('data-tv-chat')) { if (typeof st.openChat === 'function') st.openChat(t.getAttribute('data-tv-chat'), t.getAttribute('data-tv-req') || null); return; }
    if (t.hasAttribute('data-tv-sched')) { if (typeof st.openSchedule === 'function') st.openSchedule(); return; }
    if (t.hasAttribute('data-tv-jump')) {
      const k = t.getAttribute('data-tv-jump');
      if (!isOpen(st.open, 'sec:' + k, OPEN_BY_DEFAULT[k])) { st.open['sec:' + k] = true; saveSections(); paint(); }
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
    if (/^sec:/.test(key)) saveSections();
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
    st.data = null;   // a new person never sees the previous list
    st.open = {}; st.shown = {}; st.order = {}; st.pointer = false;
    loadSections();
    if (container.classList) { container.classList.add('tv'); if (opts && opts.phone) container.classList.add('tv-phone'); }
    st.onClick = onClick;
    st.onEnter = () => { st.pointer = true; };
    st.onLeave = () => { st.pointer = false; };
    container.addEventListener('click', st.onClick);
    container.addEventListener('pointerenter', st.onEnter);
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
    st.poll = null; st.soon = null; st.justTimer = null; st.busy = false; st.justNow = false;
    if (st.box && st.onClick) {
      st.box.removeEventListener('click', st.onClick);
      st.box.removeEventListener('pointerenter', st.onEnter);
      st.box.removeEventListener('pointerleave', st.onLeave);
    }
    if (st.onVisible && typeof document !== 'undefined') document.removeEventListener('visibilitychange', st.onVisible);
    st.box = null; st.onClick = null; st.onVisible = null; st.onEnter = null; st.onLeave = null; st.pointer = false; st.seq++;
  }

  /** Test hook: the view's own state (no DOM needed). */
  return { render, layout, line3, line4, fmtTime, dueWords, load, open, close, refresh, onChanged, POLL_MS, DEBOUNCE_MS, CSS, _state: st, _morph: morphKids };
});
