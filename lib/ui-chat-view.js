'use strict';
/**
 * ui-chat-view.js — which part of a chat the person sees. The MAIN view is their own conversation (their messages,
 * interjections and the agent's replies, plus a hub-started reply the agent marked for the owner); the AGENT WORK view
 * is everything (consultations, scheduled tasks, job notices: the hub-started turns), as before. The choice is per
 * device. While the open chat's agent works on a hub-started turn, the main view shows ONE busy card at the bottom.
 * The pages (app.js, mobile.js) carry byte-identical copies between the markers below; every top-level name starts
 * with `chatView` or `CHAT_VIEW_`.
 *
 *   chatViewGet(storage)            'main' | 'all'  (localStorage 'hub-chat-view'; anything else, or no storage: 'main')
 *   chatViewSet(storage, view)      stores 'main' or 'all'; returns the stored value
 *   chatViewHistoryUrl(agent, { view, before, limit })   '/api/history/<agent>?view=main&limit=40[&before=<cursor>]'
 *   chatViewIsHubOrigin(origin)     true for a turn the hub started (anything but the person: kind 'user' or 'comms')
 *   chatViewAnswersPerson(origin)   true for a hub turn that answers the person (origin.answersPerson, the hub's mark on the
 *                                   delivery of their messages held during a restart): its reply shows in the main view
 *   chatViewBusyText(origin, activity, nameOf)   what the agent is doing, e.g. "Answering a consultation from Forge",
 *                                   "Working on a task from CNC"; origin {kind, from, label, jobName} from turn_start
 *                                   or GET /api/agents/<name>/turn, else the status feed's activity text ("consulted by
 *                                   forge", "hand-off", "job finished"...); nameOf(name) -> display name (optional)
 *   chatViewActivityWord(activity)  the status feed's word as shown: 'hand-off' -> 'task', 'hand-off finished' -> 'task finished'
 *   chatViewWaiting(agent, statuses, nowMs, nameOf)   'waiting on 1 helper (RULES coder, 9 min)', 'waiting on Forge
 *                                   (3 min)', '': its helpers (workers whose parent is the agent) and agents it consulted
 *   chatViewStep(item)              a running tool step in words: 'running a command: npm test', 'starting helpers'
 *   chatViewStepsNew / chatViewStepsOn(st, turnId, item) / chatViewStepsEndTurn(st, turnId) / chatViewStepsSnapshot(st,
 *                                   turnId, activity) / chatViewStepsNewest(st): an agent's running tool calls by turn and
 *                                   call id (parallel calls, overlapping turns, a late snapshot); the newest is the step
 *   chatViewNow(words, waiting, step)   'Working on a task from CNC · waiting on 1 helper (RULES coder, 9 min)'
 *   chatViewElapsed(sinceMs, nowMs) '12 s' | '4 min' | '1 h 5 min'
 *   chatViewMergeOlder(older, current)   older page + current list, without an entry already in current (same ts,
 *                                   role and content; a hidden_run by its chatViewRunKey: its turn id, else ts|rank) at the seam
 *   chatViewRunText(run, timeFmt)   a hidden_run entry in the cards' words: "4 consultations from Beacon · 8:09–8:17 AM";
 *                                   chatViewRunParts(run, timeFmt) its two parts { kinds, when } (the line draws them apart)
 *   chatViewMergeRuns(history)      adjacent hidden_run entries as one; chatViewRunKindOf(origin) / chatViewRunAdd(run,
 *                                   kind, from, ts) count a live turn into a run; chatViewRunUrl(agent, run) fetches its turns;
 *                                   chatViewRunKey(run) / chatViewRunOpenKey(states, run): the open state's key (ts|rank)
 */
// ── chat view helpers (begin) ──
const CHAT_VIEW_KEY = 'hub-chat-view';
const CHAT_VIEW_PAGE = 40;
function chatViewGet(storage) {
  try { return storage && storage.getItem(CHAT_VIEW_KEY) === 'all' ? 'all' : 'main'; } catch (e) { return 'main'; }
}
function chatViewSet(storage, view) {
  const v = view === 'all' ? 'all' : 'main';
  try { if (storage) storage.setItem(CHAT_VIEW_KEY, v); } catch (e) { /* storage refused: the choice lasts this page */ }
  return v;
}
function chatViewHistoryUrl(agent, opts) {
  const o = opts || {};
  const q = [`view=${o.view === 'all' ? 'all' : 'main'}`, `limit=${Math.max(1, Math.min(200, Number(o.limit) || CHAT_VIEW_PAGE))}`];
  if (o.before != null && o.before !== '') q.push(`before=${encodeURIComponent(String(o.before))}`);
  if (o.simple === true) q.push('simple=1');   // Simple mode: a line with no origin.kind and no `by` is never a hub turn (the server's filter)
  return `/api/history/${encodeURIComponent(agent)}?${q.join('&')}`;
}
function chatViewIsHubOrigin(origin) {
  const k = origin && typeof origin === 'object' ? origin.kind : '';
  return !!k && typeof k === 'string' && k !== 'user' && k !== 'comms';
}
// A hub turn that answers the person (the hub's mark on the delivery of their messages held during a restart): the main view
// shows its reply and their interjections, not its prompt.
function chatViewAnswersPerson(origin) {
  return !!(origin && typeof origin === 'object' && origin.answersPerson === true);
}
function chatViewBusyText(origin, activity, nameOf) {
  const o = origin && typeof origin === 'object' ? origin : null;
  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
  const who = (n) => {   // the agent's display name when the page knows it, else the name with a capital
    if (!n) return n;
    try { const d = typeof nameOf === 'function' ? nameOf(String(n)) : ''; if (d && typeof d === 'string') return d; } catch (e) { /* the plain name */ }
    return cap(String(n));
  };
  if (o && o.kind) {
    switch (o.kind) {
      case 'user': case 'comms': return 'Replying to your message';
      case 'consultation': return `Answering a consultation from ${who(o.from) || 'another agent'}`;
      case 'schedule': { const l = o.label || o.from; return l ? `Working on a scheduled task: ${l}` : 'Working on a scheduled task'; }
      case 'job_notice': return o.jobName ? `Reading a job result: ${o.jobName}` : 'Reading a job result';
      case 'hand_off': {
        // The target's turn is labelled "Hand-off from <caller>: <topic>"; the caller's report turn "Hand-off <state>: <topic>".
        const l = typeof o.label === 'string' ? o.label : '';
        if (/^Hand-off from /.test(l) || (!l && o.from)) return o.from ? `Working on a task from ${who(o.from)}` : 'Working on a task';
        if (/^Hand-off \S+:/.test(l)) return o.from ? `Reading a task report from ${who(o.from)}` : 'Reading a task report';
        return 'Working on a task';
      }
      case 'hand_off_report': return o.from ? `Reading a task report from ${who(o.from)}` : 'Reading a task report';
      case 'job_report': return o.jobName ? `Reading a job report: ${o.jobName}` : 'Reading a job report';
      case 'consult_reply': return 'Reading consultation replies';
      case 'alert': return 'Handling a monitor alert';
      case 'task': return o.label === 'context compression' ? 'Tidying its memory' : `Working on a Maestro task${o.label ? ': ' + o.label : ''}`;
      default: return 'Working on a Maestro task';
    }
  }
  const a = typeof activity === 'string' ? activity.trim() : '';
  let m = /^consulted by (.+)$/i.exec(a);
  if (m) return `Answering a consultation from ${who(m[1])}`;
  m = /^scheduled task(?::\s*(.+))?$/i.exec(a);
  if (m) return m[1] ? `Working on a scheduled task: ${m[1]}` : 'Working on a scheduled task';
  if (/^job finished/i.test(a)) return 'Reading a job result';
  if (/^job report/i.test(a)) return 'Reading a job report';
  // the hub's status words for a hand-off turn ("hand-off", "hand-off finished") and the pages' own ("task from X", "task finished: X")
  m = /^(?:hand-off|task) finished(?::\s*(.+))?$/i.exec(a);
  if (m) return m[1] ? `Reading a task report from ${who(m[1])}` : 'Reading a task report';
  m = /^(?:hand-off|task)(?: from (.+))?$/i.exec(a);
  if (m) return m[1] ? `Working on a task from ${who(m[1])}` : 'Working on a task';
  if (/^replying to you$/i.test(a)) return 'Replying to your message';
  if (/^alert$/i.test(a)) return 'Handling a monitor alert';
  m = /^busy on (.+)$/i.exec(a);   // a linked agent busy on the OTHER install: not a task of ours (and its line carries no timer)
  if (m) return `Busy on ${m[1]}`;
  m = /^waiting for (.+)$/i.exec(a);   // a linked turn started here that the other install is answering
  if (m) return `Waiting for ${m[1]}`;
  return 'Working on a Maestro task';
}
// The status feed's short word for what an agent does, as the pages show it: the hub's hand-off words read "task".
function chatViewActivityWord(activity) {
  const a = typeof activity === 'string' ? activity : '';
  return a.replace(/^hand-off finished\b/i, 'task finished').replace(/^hand-off\b/i, 'task');
}
// What a working agent waits on: its own helpers (temporary workers whose parent is it) and agents it consulted, from the
// status feed { <name>: { busy, busySince, worker, parent, label, consultedBy } }. '' when it waits on nobody.
function chatViewWaiting(agent, statuses, nowMs, nameOf) {
  const all = statuses && typeof statuses === 'object' ? statuses : {};
  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
  const who = (n) => { try { const d = typeof nameOf === 'function' ? nameOf(String(n)) : ''; if (d && typeof d === 'string') return d; } catch (e) { /* plain */ } return cap(String(n)); };
  const since = (s) => Date.parse(s && s.busySince) || 0;
  const age = (s) => (since(s) ? chatViewElapsed(since(s), nowMs) : '');
  const helpers = [], asked = [];
  for (const [name, s] of Object.entries(all)) {
    if (!s || !s.busy || name === agent) continue;
    if (s.worker && s.parent === agent) helpers.push(s);
    else if (!s.worker && s.consultedBy === agent) asked.push(Object.assign({ name }, s));
  }
  helpers.sort((a, b) => since(a) - since(b)); asked.sort((a, b) => since(a) - since(b));
  const parts = [];
  if (helpers.length === 1) { const h = helpers[0], t = age(h); parts.push(`waiting on 1 helper (${h.label || 'unnamed'}${t ? ', ' + t : ''})`); }
  else if (helpers.length > 1) {
    const names = helpers.slice(0, 2).map(h => h.label || 'unnamed').join(', ') + (helpers.length > 2 ? ', ...' : '');
    const t = age(helpers[0]);
    parts.push(`waiting on ${helpers.length} helpers (${names}${t ? '; the first for ' + t : ''})`);
  }
  if (asked.length === 1) { const t = age(asked[0]); parts.push(`waiting on ${who(asked[0].name)}${t ? ' (' + t + ')' : ''}`); }
  else if (asked.length > 1) parts.push(`waiting on ${asked.length} agents (${asked.slice(0, 2).map(a => who(a.name)).join(', ')}${asked.length > 2 ? ', ...' : ''})`);
  return parts.join(', ');
}
// A running tool step in plain words, from a turn_activity item { kind: 'tool', tool, summary, status }. '' for anything else.
function chatViewStep(item) {
  if (!item || item.kind !== 'tool' || item.status !== 'running') return '';
  const raw = String(item.tool || '');
  const name = raw.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  const words = {
    spawn_workers: 'starting helpers', consult_agent: 'asking another agent', run_job: 'starting a background job',
    hand_off: 'handing over a task', ask_user: 'waiting for your answer', Bash: 'running a command', Read: 'reading a file',
    Write: 'writing a file', Edit: 'editing a file', Grep: 'searching files', Glob: 'searching files',
    WebSearch: 'searching the web', WebFetch: 'reading a web page', schedule_task: 'scheduling a task',
  }[name] || `using ${name || 'a tool'}`;
  const sum = typeof item.summary === 'string' ? item.summary.replace(/\s+/g, ' ').trim() : '';
  return sum && !/^(spawn_workers|ask_user)$/.test(name) ? `${words}: ${sum.length > 60 ? sum.slice(0, 59) + '...' : sum}` : words;
}
// The running tool calls of one agent, so parallel calls and overlapping turns keep the right step:
// { calls: [{ key, turnId, item }] (oldest first), done: [keys] (recently finished; a late snapshot never brings one back) }.
function chatViewStepsNew() { return { calls: [], done: [] }; }
function chatViewStepKey(turnId, item) { return `${turnId || ''}|${item && item.callId != null ? item.callId : ''}`; }
function chatViewStepsOn(st, turnId, item) {
  if (!st || !item || item.kind !== 'tool') return false;
  const key = chatViewStepKey(turnId, item);
  if (item.status === 'running') {
    if (item.callId != null && st.done.includes(key)) return false;
    st.calls = st.calls.filter(c => c.key !== key);   // the same call again (a call without an id: the turn's id-less call is replaced)
    st.calls.push({ key, turnId: turnId || '', item });
    return true;
  }
  if (item.status !== 'done') return false;
  if (item.callId != null) { st.done.push(key); if (st.done.length > 50) st.done.splice(0, st.done.length - 50); }
  let i = -1;
  for (let k = st.calls.length - 1; k >= 0 && i < 0; k--) if (st.calls[k].key === key) i = k;
  if (i < 0 && item.callId == null) for (let k = st.calls.length - 1; k >= 0 && i < 0; k--) if (st.calls[k].turnId === (turnId || '')) i = k;
  if (i < 0) return false;
  st.calls.splice(i, 1);
  return true;
}
function chatViewStepsEndTurn(st, turnId) {
  if (!st) return false;
  const before = st.calls.length;
  st.calls = turnId ? st.calls.filter(c => c.turnId !== turnId) : [];
  return st.calls.length !== before;
}
// A fetched turn (GET /api/agents/<name>/turn: { turnId, activity }): its still-running calls join the list unless already
// known or seen finishing; its finished calls count as done.
function chatViewStepsSnapshot(st, turnId, activity) {
  if (!st || !Array.isArray(activity)) return false;
  let changed = false;
  for (const it of activity) {
    if (it && it.kind === 'tool' && it.status === 'done' && it.callId != null) {
      const key = chatViewStepKey(turnId, it);
      if (!st.done.includes(key)) st.done.push(key);
      const n = st.calls.length; st.calls = st.calls.filter(c => c.key !== key); if (st.calls.length !== n) changed = true;
    }
  }
  if (st.done.length > 50) st.done.splice(0, st.done.length - 50);
  // Calls only the snapshot knows started before anything this page saw live since it asked: they go first, in their order.
  const add = [];
  activity.forEach((it, i) => {
    if (!it || it.kind !== 'tool' || it.status !== 'running') return;
    const closed = activity.slice(i + 1).some(d => d && d.kind === 'tool' && d.status === 'done' && (it.callId == null ? d.callId == null : d.callId === it.callId));
    const key = chatViewStepKey(turnId, it);
    if (closed || (it.callId != null && st.done.includes(key)) || st.calls.some(c => c.key === key) || add.some(c => c.key === key)) return;
    add.push({ key, turnId: turnId || '', item: it });
  });
  if (add.length) { st.calls = add.concat(st.calls); changed = true; }
  return changed;
}
function chatViewStepsNewest(st) { return st && st.calls.length ? st.calls[st.calls.length - 1].item : null; }
// The full line: what the turn is, then what it waits on or (when it waits on nobody) its current step.
function chatViewNow(words, waiting, step) {
  return [words, waiting || step].filter(Boolean).join(' \u00b7 ');
}
function chatViewElapsed(sinceMs, nowMs) {
  const s = Math.max(0, Math.floor(((Number(nowMs) || 0) - (Number(sinceMs) || 0)) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}
function chatViewMergeOlder(older, current) {
  const cur = Array.isArray(current) ? current : [];
  const key = (e) => (e && e.role === 'hidden_run' ? `run|${chatViewRunKey(e)}` : `${e && e.ts}|${e && e.role}|${e && typeof e.content === 'string' ? e.content : ''}`);
  const have = new Set(cur.slice(0, 50).map(key));
  return (Array.isArray(older) ? older : []).filter((e) => e && !have.has(key(e))).concat(cur);
}
// A run of hub-started turns the main view leaves out is ONE entry { role: 'hidden_run', ts, last_ts, turns, kinds: [{ kind, from, n }] }.
const CHAT_VIEW_RUN_WORDS = {
  consultation: ['consultation', 'consultations', true],
  hand_off: ['task', 'tasks', true],   // the words of the cards: "Consultation from X", "Task from X", "Scheduled task", "Job finished", update
  schedule: ['scheduled task', 'scheduled tasks', false],
  job_notice: ['job result', 'job results', false],   // true for a job that finished, stopped or failed (the card inside says which)
  other: ['update', 'updates', false],
};
// The kind and sender of a turn the hub started, as a run counts it (origin from turn_start or a saved entry).
function chatViewRunKindOf(origin) {
  const raw = origin && typeof origin === 'object' ? origin.kind : '';
  const k = raw === 'hand_off_report' ? 'hand_off' : raw === 'job_report' ? 'job_notice' : raw;   // counted as the server counts them
  const kind = CHAT_VIEW_RUN_WORDS[k] && k !== 'other' ? k : 'other';
  const from = kind === 'consultation' || kind === 'hand_off' ? (origin.from && typeof origin.from === 'string' ? origin.from : null) : null;
  const out = { kind, from };
  // the task's title and hand-off id, by the server's own rules (lib/chat-history.js runKindOf), so a live run reads as a reloaded one
  let title = '';
  if (raw === 'hand_off' && typeof origin.label === 'string' && /^Hand-off from [^:\n]*:/.test(origin.label)) title = origin.label.replace(/^Hand-off from [^:\n]*:\s*/, '');
  else if (kind === 'schedule' && typeof origin.from === 'string' && origin.by !== 'TASKS.md') title = origin.from;
  title = title.replace(/\s+/g, ' ').trim();
  if (title.length > 80) title = title.slice(0, 79).trimEnd() + '…';
  if (title) out.title = title;
  const ho = kind !== 'other' && origin && typeof origin === 'object' ? origin.handOff || origin.handOffId || origin.handOffReport : null;
  if (typeof ho === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(ho)) out.handOff = ho;
  if (kind === 'schedule' && origin && typeof origin.taskId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(origin.taskId)) out.taskId = origin.taskId;   // a scheduled task's own id
  return out;
}
// Count one more turn (kind, from) into a run, widening its time range; returns the run. more: { title, handOff, taskId } from chatViewRunKindOf.
function chatViewRunAdd(run, kind, from, ts, turn, more) {
  const k = CHAT_VIEW_RUN_WORDS[kind] ? kind : 'other';
  const f = from || null;
  if (!Array.isArray(run.kinds)) run.kinds = [];
  if (turn && !(Number(run.turns) > 0) && !run.turn) run.turn = String(turn);   // the run is named by its FIRST turn
  const hit = run.kinds.find((x) => x.kind === k && (x.from || null) === f);
  const grp = hit || { kind: k, from: f, n: 0 };
  if (!hit) run.kinds.push(grp);
  grp.n += 1;
  const m = more && typeof more === 'object' ? more : {};
  if (typeof m.title === 'string' && m.title) { if (!grp.titles) grp.titles = []; if (grp.titles.length < 3 && !grp.titles.includes(m.title)) grp.titles.push(m.title); }
  if (typeof m.handOff === 'string' && m.handOff) { if (!grp.handOffs) grp.handOffs = []; if (grp.handOffs.length < 3 && !grp.handOffs.includes(m.handOff)) grp.handOffs.push(m.handOff); }
  if (typeof m.taskId === 'string' && m.taskId) { if (!grp.taskIds) grp.taskIds = []; if (grp.taskIds.length < 3 && !grp.taskIds.includes(m.taskId)) grp.taskIds.push(m.taskId); }
  const tk = typeof m.handOff === 'string' && m.handOff ? m.handOff : typeof m.taskId === 'string' && m.taskId ? `s:${m.taskId}` : typeof m.title === 'string' && m.title ? `t:${m.title}` : '';   // the task's key: its hand-off id, else its scheduled task's id, else its title
  if (tk) { if (!grp.keys) grp.keys = []; if (grp.keys.length < 100 && !grp.keys.includes(tk)) grp.keys.push(tk); }
  run.turns = (Number(run.turns) || 0) + 1;
  if (ts && (!run.ts || Date.parse(ts) < Date.parse(run.ts))) run.ts = ts;
  if (ts && (!run.last_ts || Date.parse(ts) > Date.parse(run.last_ts))) run.last_ts = ts;
  return run;
}
// The line's two parts: { kinds: "4 consultations from Beacon", when: "8:09–8:17 AM" } (when is '' for a run with no time).
// timeFmt(ts) is the page's own local time formatter ("8:09 AM"; asked with a second argument true it gives the date too).
function chatViewRunParts(run, timeFmt) {
  const r = run || {};
  const parts = (Array.isArray(r.kinds) ? r.kinds : []).filter((x) => x && x.n > 0).map((x) => {
    const w = CHAT_VIEW_RUN_WORDS[x.kind] || CHAT_VIEW_RUN_WORDS.other;
    const who = w[2] && x.from ? ` from ${typeof agentDisplayName === 'function' ? agentDisplayName(x.from) : typeof displayName === 'function' ? (displayName(x.from) || x.from) : x.from}` : '';   // the agent's name, never its id
    return `${x.n} ${x.n === 1 ? w[0] : w[1]}${who}`;
  });
  const total = Number(r.turns) || 0;
  const what = parts.length ? parts.join(', ') : `${total} ${total === 1 ? 'update' : 'updates'}`;
  const fmt = typeof timeFmt === 'function' ? timeFmt : (t) => String(t);
  const a = r.ts, b = r.last_ts || r.ts;
  if (!a) return { kinds: what, when: '' };
  const da = new Date(a), db = new Date(b);
  const sameDay = da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
  let when;
  if (sameDay) {
    const x = String(fmt(a)), y = String(fmt(b));
    if (x === y) when = x;
    else {
      const ux = /^(.*\S)\s+([A-Za-z.]+)$/.exec(x), uy = /^(.*\S)\s+([A-Za-z.]+)$/.exec(y);
      when = ux && uy && ux[2] === uy[2] ? `${ux[1]}\u2013${y}` : `${x}\u2013${y}`;
    }
  } else when = `${fmt(a, true)} \u2013 ${fmt(b, true)}`;
  return { kinds: what, when };
}
// "4 consultations from Beacon · 8:09–8:17 AM" (the title and the tests; the line draws the two parts apart)
function chatViewRunText(run, timeFmt) {
  const p = chatViewRunParts(run, timeFmt);
  return p.when ? `${p.kinds} \u00b7 ${p.when}` : p.kinds;
}
// Simple mode's words that NAME the task. The busy line: 'Working on “Weekly household plan” for Beacon' (from known), 'Working on
// “Weekly household plan”' (no sender); null when the origin carries no title (the caller then uses chatViewBusyText). A hand-off's
// label is "Hand-off from <caller>: <topic>" (the topic is the title); a hub-internal turn (kind 'task') and a hand-off report name no task here.
function chatViewTaskTitle(origin) {
  const o = origin && typeof origin === 'object' ? origin : null;
  if (!o) return '';
  const k = typeof o.kind === 'string' ? o.kind : '';
  if (k === 'task' || k === 'hand_off_report') return '';
  let label = typeof o.label === 'string' ? o.label : '';
  if (k === 'hand_off') {
    if (/^Hand-off \S+:/.test(label) && !/^Hand-off from /.test(label)) return '';   // "Hand-off done: <topic>": a report, not the work
    label = label.replace(/^Hand-off from [^:\n]*:\s*/, '');
  }
  if (!label && k === 'schedule' && typeof o.from === 'string' && o.by !== 'TASKS.md') label = o.from;   // a scheduled task's label is its `from` (a TASKS.md run's `from` is only an id)
  label = label.replace(/\s+/g, ' ').trim();
  if (label.length > 80) label = label.slice(0, 79).trimEnd() + '…';
  return label;
}
function chatViewTaskBusyText(origin, nameOf) {
  const o = origin && typeof origin === 'object' ? origin : null;
  if (!o) return null;
  const k = typeof o.kind === 'string' ? o.kind : '';
  const label = chatViewTaskTitle(o);
  if (!label) return null;
  const from = k !== 'schedule' && typeof o.from === 'string' && o.from ? o.from : '';
  let name = from;
  if (from) { try { const d = typeof nameOf === 'function' ? nameOf(from) : ''; if (d && typeof d === 'string') name = d; } catch (e) { /* the plain name */ } }
  return `Working on “${label}”${name ? ` for ${name}` : ''}`;
}
// A hidden_run's Simple line: '“Weekly household plan” for Beacon · 11:58–11:59 AM'; two tasks '“A” and “B”'; more '“A”, “B” and 2 more';
// a run of only background updates 'Background work'; null when the run has nothing. The kind 'other' (updates) is never named.
function chatViewTaskRunText(run, nameOf, timeText) {
  const kinds = (run && Array.isArray(run.kinds) ? run.kinds : []).filter((x) => x && x.n > 0);
  if (!kinds.length) return null;
  const who = (n) => {
    if (!n) return '';
    try { const d = typeof nameOf === 'function' ? nameOf(String(n)) : ''; if (d && typeof d === 'string') return d; } catch (e) { /* the plain name */ }
    return String(n);
  };
  const titled = [], counts = [];
  let other = false;
  for (const x of kinds) {
    if (x.kind === 'other' || !CHAT_VIEW_RUN_WORDS[x.kind]) { other = true; continue; }
    const ts = (Array.isArray(x.titles) ? x.titles : []).filter((t) => typeof t === 'string' && t);
    if (ts.length) { for (const t of ts) if (!titled.some((y) => y.t === t)) titled.push({ t, from: x.from || null, g: x }); continue; }
    const w = CHAT_VIEW_RUN_WORDS[x.kind];
    const nm = w[2] && x.from ? ` from ${who(x.from)}` : '';
    counts.push(`${x.n} ${x.n === 1 ? w[0] : w[1]}${nm}`);
  }
  const q = (t) => `“${t}”`;
  const parts = [];
  // named tasks: each titled group counts its distinct task keys (the older entry with no keys: its titles), so 4 hand-offs
  // with 3 kept titles read '“A”, “B” and 2 more' and a title repeated by two hand-offs is still two tasks
  const named = Math.max(titled.length, kinds.reduce((s, x) => s + (x.kind !== 'other' && CHAT_VIEW_RUN_WORDS[x.kind] && Array.isArray(x.titles) && x.titles.some((t) => typeof t === 'string' && t) ? ((Array.isArray(x.keys) && x.keys.length) || x.titles.length) : 0), 0));
  const groups = new Set(titled.map((y) => y.g)).size;
  if (named === 1) parts.push(`${q(titled[0].t)}${groups === 1 && titled[0].from ? ` for ${who(titled[0].from)}` : ''}`);
  else if (named === 2 && titled.length === 2) parts.push(`${q(titled[0].t)} and ${q(titled[1].t)}`);
  else if (titled.length >= 2) parts.push(`${q(titled[0].t)}, ${q(titled[1].t)} and ${named - 2} more`);
  else if (titled.length === 1) parts.push(`${q(titled[0].t)} and ${named - 1} more`);
  parts.push(...counts);
  const what = parts.length ? parts.join(', ') : other ? 'Background work' : '';
  if (!what) return null;
  const when = typeof timeText === 'string' ? timeText : '';
  return when ? `${what} · ${when}` : what;
}
// The first hand-off id a run carries, else the first scheduled task's id (to open Tasks at that task), or null.
function chatViewRunTarget(run) {
  const kinds = run && Array.isArray(run.kinds) ? run.kinds : [];
  for (const x of kinds) {
    const h = x && Array.isArray(x.handOffs) ? x.handOffs.find((v) => typeof v === 'string' && v) : null;
    if (h) return h;
  }
  for (const x of kinds) {
    const s = x && Array.isArray(x.taskIds) ? x.taskIds.find((v) => typeof v === 'string' && v) : null;
    if (s) return s;
  }
  return null;
}
// The list with adjacent hidden_run entries merged into one (turns and kinds added, widest time range).
function chatViewMergeRuns(history) {
  const out = [];
  for (const e of Array.isArray(history) ? history : []) {
    const last = out[out.length - 1];
    if (e && e.role === 'hidden_run' && last && last.role === 'hidden_run') {
      const m = { ...last, kinds: last.kinds.map((x) => ({ ...x })), turns: (Number(last.turns) || 0) + (Number(e.turns) || 0) };
      for (const x of e.kinds || []) {
        let hit = m.kinds.find((y) => y.kind === x.kind && (y.from || null) === (x.from || null));
        if (hit) hit.n += x.n; else { hit = { kind: x.kind, from: x.from || null, n: x.n }; m.kinds.push(hit); }
        for (const f of ['titles', 'handOffs', 'taskIds', 'keys']) {   // the task names, hand-off ids and scheduled task ids ride along (at most 3 each), the distinct task keys (at most 100)
          if (!Array.isArray(x[f]) || !x[f].length) continue;
          hit[f] = [...new Set([...(hit[f] || []), ...x[f]])].slice(0, f === 'keys' ? 100 : 3);
        }
      }
      if (Date.parse(e.ts) < Date.parse(m.ts)) { m.ts = e.ts; m.rank = e.rank || 0; if (e.turn) m.turn = e.turn; else delete m.turn; }
      if (Date.parse(e.last_ts) > Date.parse(m.last_ts)) m.last_ts = e.last_ts;
      m.mergedRunKeys = [...new Set([
        chatViewRunKey(last),
        ...(last.mergedRunKeys || []),
        chatViewRunKey(e),
        ...(e.mergedRunKeys || []),
      ])];
      out[out.length - 1] = m;
    } else out.push(e);
  }
  return out;
}
// Fetch one run's turns: GET /api/history/<agent>?view=run&from=<ts>&to=<last_ts>&turn=<id> (the run is named by the turn id of
// its first prompt); a run without one (an old entry) sends rank: how many hub-started prompts saved at exactly ts come before it.
const CHAT_VIEW_TURN_RE = /^[A-Za-z0-9_-]{1,100}$/;
function chatViewRunUrl(agent, run, opts) {
  const turn = run && typeof run.turn === 'string' && CHAT_VIEW_TURN_RE.test(run.turn) ? run.turn : '';
  const rank = !turn && run ? Math.floor(Number(run.rank)) || 0 : 0;
  const simple = opts && opts.simple === true ? '&simple=1' : '';   // Simple mode (like chatViewHistoryUrl): a line with no origin.kind and no `by` is never a hub turn
  return `/api/history/${encodeURIComponent(agent)}?view=run&from=${encodeURIComponent(String(run && run.ts))}&to=${encodeURIComponent(String((run && run.last_ts) || (run && run.ts)))}${turn ? `&turn=${turn}` : rank > 0 ? `&rank=${rank}` : ''}${simple}`;
}
// A run's key for the page's open state and fetched turns: its turn id, else its first time and rank (two runs can start in the same ms).
function chatViewRunKey(run) {
  if (run && typeof run.turn === 'string' && CHAT_VIEW_TURN_RE.test(run.turn)) return `turn|${run.turn}`;
  return `${run && run.ts}|${Math.floor(Number(run && run.rank)) || 0}`;
}
// After Load earlier merged runs into one (the merged run starts earlier, so its key is new): the key of an open line
// of the page's states (key -> { open }) that is one of the pieces merged into this run (mergedRunKeys), or null.
function chatViewRunOpenKey(states, run) {
  const own = chatViewRunKey(run);
  return (run.mergedRunKeys || []).find(
    key => key !== own && states?.[key]?.open
  ) || null;
}
// ── chat view helpers (end) ──
if (typeof module !== 'undefined' && module.exports) module.exports = { chatViewTaskTitle, chatViewTaskBusyText, chatViewTaskRunText, chatViewRunTarget, chatViewActivityWord, chatViewStepsNew, chatViewStepKey, chatViewStepsOn, chatViewStepsEndTurn, chatViewStepsSnapshot, chatViewStepsNewest, chatViewWaiting, chatViewStep, chatViewNow, CHAT_VIEW_KEY, CHAT_VIEW_PAGE, chatViewGet, chatViewSet, chatViewHistoryUrl, chatViewIsHubOrigin, chatViewAnswersPerson, chatViewBusyText, chatViewElapsed, chatViewMergeOlder, chatViewRunKindOf, chatViewRunAdd, chatViewRunText, chatViewRunParts, chatViewMergeRuns, chatViewRunUrl, chatViewRunKey, chatViewRunOpenKey };
