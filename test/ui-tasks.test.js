'use strict';
// The Tasks view (lib/ui-tasks.js): the words on every screen, and where each page offers it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const at = (h, m, day = 28) => new Date(2026, 10, day, h, m).getTime();   // local time, so the test holds in any zone
const NOW = at(12, 41);

const task = (o = {}) => ({
  id: 'ho-1', kind: 'hand_off', title: 'Price check', words: null, asker: null, agent: { name: 'helper', display: 'Helper' },
  state: 'running', step: null, askedAt: at(11, 5), endedAt: null, eta: { at: null, late: false, source: null }, children: [], ...o,
});
const item = (o = {}) => ({
  id: 'j1', kind: 'job', title: 'cn suite 4', agent: { name: 'helper', display: 'Helper' }, state: 'running',
  startedAt: at(11, 20), endedAt: null, eta: { at: null, late: false, source: null }, withheld: false, children: [], ...o,
});
const view = (yours, other = []) => ({ ok: true, now: NOW, yours, other });
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;|&#39;/g, "'").replace(/\s+/g, ' ');

test('header: Tasks, a Refresh button with its own name, and the Updated time', () => {
  const h = T.render(view([task()]));
  assert.match(h, /<h2 class="tv-name">Tasks<\/h2>/);
  assert.match(h, /aria-label="Refresh"/);
  assert.match(text(h), /Updated 12:41 PM/);
});

test('a task row: title, "Lead · step", asked time and the estimate', () => {
  const h = T.render(view([task({ step: 'Reading the price lists', eta: { at: at(14, 30), late: false, source: 'status' } })]));
  const t = text(h);
  assert.match(t, /Price check/);
  assert.match(t, /Helper · Reading the price lists/);
  assert.match(t, /asked 11:05 AM/);
  assert.match(t, /done by about 2:30 PM/);
});

test('no step says Working; late says running late in the warning colour class; no estimate says so', () => {
  assert.match(text(T.render(view([task()]))), /Helper · Working/);
  assert.match(text(T.render(view([task()]))), /no estimate yet/);
  const late = T.render(view([task({ eta: { at: at(12, 0), late: true, source: 'status' } })]));
  assert.match(text(late), /running late/);
  assert.match(late, /class="tv-t tv-end tv-late"/);
  assert.doesNotMatch(late, /red|danger/);
});

test('ended tasks: Done, Failed, Stopped with their time; no estimate line', () => {
  const done = text(T.render(view([task({ state: 'done', endedAt: at(12, 10), step: 'All done' })])));
  assert.match(done, /Done 12:10 PM/);
  assert.doesNotMatch(done, /no estimate yet|done by about/);
  assert.match(text(T.render(view([task({ state: 'failed', endedAt: at(12, 10) })]))), /Failed 12:10 PM/);
  assert.match(text(T.render(view([task({ state: 'cancelled', endedAt: at(12, 10) })]))), /Stopped 12:10 PM/);
  assert.match(text(T.render(view([task({ state: 'interrupted', endedAt: at(12, 10) })]))), /Stopped 12:10 PM/);
});

test('times on another day carry the day', () => {
  const day = new Date(at(18, 5, 27)).getDay();
  const name = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day];
  assert.equal(T.fmtTime(at(18, 5, 27), NOW), name + ' 6:05 PM');
  assert.equal(T.fmtTime(at(9, 3), NOW), '9:03 AM');
  assert.match(text(T.render(view([task({ askedAt: at(18, 5, 27) })]))), new RegExp('asked ' + name + ' 6:05 PM'));
});

test('an admin sees who asked; a member sees no asker line', () => {
  const admin = text(T.render(view([task({ asker: { key: 'sam', name: 'Sam' } })])));
  assert.match(admin, /Sam asked/);
  assert.doesNotMatch(text(T.render(view([task()]))), / asked(?! \d)/);
});

test('a row opens (aria-expanded, closed by default) to the asker\'s own words in quotation marks', () => {
  const h = T.render(view([task({ words: 'Please compare the prices' })]));
  assert.match(h, /<button[^>]*class="tv-btn tv-rowbtn"[^>]*aria-expanded="false"/);
  assert.match(h, /class="tv-body"[^>]*hidden/);
  assert.match(h, /“Please compare the prices”/);
  const opened = T.render(view([task({ words: 'Hi' })]), { open: { 'ho-1': true } });
  assert.match(opened, /aria-expanded="true"/);
  assert.doesNotMatch(opened, /class="tv-body"[^>]*hidden/);
  assert.doesNotMatch(T.render(view([task()])), /tv-words/);
});

test('work behind it: one collapsed line with counts, then the children (children of children too)', () => {
  const kids = [
    item({ id: 'j1', children: [item({ id: 'w9', kind: 'worker', title: 'Draft', agent: { name: 'lead', display: 'Lead' } })] }),
    item({ id: 'j2', title: 'Nightly sync', eta: { at: at(14, 0), late: false, source: 'jobs' } }),
  ];
  const h = T.render(view([task({ children: kids })]));
  assert.match(text(h), /Work behind it: 2 jobs, 1 helper/);
  assert.match(h, /class="tv-btn tv-work"[^>]*aria-expanded="false"/);
  assert.match(h, /id="tv-w-ho-1" hidden/);
  const t = text(h);
  assert.match(t, /Job cn suite 4/);
  assert.match(t, /Helper Draft/);
  assert.match(t, /Lead/);
  assert.match(t, /done by about 2:00 PM/);
  assert.match(t, /started 11:20 AM/);
  const o = T.render(view([task({ children: kids })]), { open: { 'ho-1': true, 'work:ho-1': true } });
  assert.doesNotMatch(o, /id="tv-w-ho-1" hidden/);
  assert.equal(T.workSummary([item(), item({ kind: 'hand_off' }), item({ kind: 'scheduled' }), item({ kind: 'research' })]), '1 task, 1 job, 1 scheduled task, 1 research run');
});

test('a withheld child shows only its kind word, never a title', () => {
  const h = T.render(view([task({ children: [item({ withheld: true, title: 'Secret plan' })] })]));
  assert.doesNotMatch(h, /Secret plan/);
  assert.match(text(h), /Job/);
  const w = T.render(view([], [item({ withheld: true, title: 'Secret plan', kind: 'scheduled' })]));
  assert.doesNotMatch(w, /Secret plan/);
  assert.match(text(w), /Scheduled/);
});

// (changed with the refresh fix: Other work is open by default; what agents are working on must be in view without a tap)
test('Other work (n) is open by default and lists its items; Your tasks is open', () => {
  const h = T.render(view([task()], [item(), item({ id: 'j2' }), item({ id: 'j3' }), item({ id: 'j4' })]));
  assert.match(text(h), /Other work \(4\)/);
  assert.match(h, /data-tv="sec:other" aria-expanded="true"/);
  assert.doesNotMatch(h, /id="tv-s-other" hidden/);
  assert.match(h, /data-tv="sec:yours" aria-expanded="true"/);
  assert.doesNotMatch(h, /id="tv-s-yours" hidden/);
  assert.match(T.render(view([task()], [item()]), { open: { 'sec:other': false } }), /id="tv-s-other" hidden/);
});

test('empty: one plain sentence; loading and error have their own words', () => {
  assert.match(text(T.render(view([], []))), /Nothing is being worked on right now\./);
  assert.match(text(T.render(null)), /Loading/);
  assert.match(text(T.render(null, { error: true })), /Could not load the tasks/);
});

test('titles, words and names are escaped', () => {
  const h = T.render(view([task({ title: '<script>alert(1)</script>', words: '<img src=x onerror=1>', asker: { key: 's', name: '<b>Sam</b>' }, agent: { name: 'x', display: '<i>x</i>' } })]));
  assert.doesNotMatch(h, /<script>|<img|<b>Sam|<i>x/);
  assert.match(h, /&lt;script&gt;/);
});

test('on-screen words never say hub', () => {
  const h = T.render(view([task({ words: 'a', children: [item()] })], [item()]));
  assert.doesNotMatch(text(h), /\bhub\b/i);
  assert.doesNotMatch(T.render(null, { error: true }), /\bhub\b/i);
});

test('a chat (kind turn) row reads like a task: title, "Lead · Answering you", only the asked time on the right', () => {
  const t = task({ id: 'turn-t1', kind: 'turn', title: 'Plan my trip', words: 'Plan my trip to Rome', askedAt: at(12, 30) });
  const h = T.render(view([t]));
  const s = text(h);
  assert.match(s, /Plan my trip/);
  assert.match(s, /Helper · Answering you/);
  assert.match(s, /asked 12:30 PM/);
  assert.doesNotMatch(s, /no estimate yet|done by about|running late/);
  assert.doesNotMatch(h, /tv-end/);
  assert.match(text(T.render(view([task({ id: 'turn-t2', kind: 'turn', title: '', step: 'Reading the news' })]))), /Helper · Reading the news/);
  assert.match(text(T.render(view([task({ id: 'turn-t3', kind: 'turn', title: '', withheld: true })]))), /Chat/);
  assert.deepEqual(T.etaWords(t, NOW), { start: 'asked 12:30 PM', end: '', late: false, ended: false });
});

test('an unnamed agent (name null) draws as its display words', () => {
  const h = T.render(view([task({ agent: { name: null, display: 'Another agent' } })]));
  assert.match(text(h), /Another agent · Working/);
});

test('open() starts from an empty list, the panel\'s close path closes the view, and polling waits while the page is hidden', () => {
  const calls = [];
  const listeners = {};
  const box = { isConnected: true, classList: { add() {} }, addEventListener() {}, removeEventListener() {}, contains: () => false, parentElement: null, innerHTML: '' };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null,
    addEventListener: (n, f) => { listeners[n] = f; }, removeEventListener: (n, f) => { if (listeners[n] === f) delete listeners[n]; } };
  global.fetch = async () => { calls.push('fetch'); return { ok: true, json: async () => ({ ok: true, now: NOW, yours: [task({ title: 'Previous person list' })], other: [] }) }; };
  const timers = [];
  const realSet = global.setInterval, realClear = global.clearInterval, realTo = global.setTimeout;
  global.setInterval = (fn) => { timers.push(fn); return timers.length; }; global.clearInterval = () => {};
  global.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  return (async () => {
    try {
      T.open(box);
      await new Promise((r) => realTo(r, 5));
      assert.equal(calls.length, 1);
      assert.match(box.innerHTML, /Previous person list/);
      T.close();
      assert.equal(listeners.visibilitychange, undefined, 'close removes the visibility listener');
      T.open(box);   // a new person: nothing from before while it loads
      assert.equal(T._state.data, null);
      assert.doesNotMatch(box.innerHTML, /Previous person list/);
      await new Promise((r) => realTo(r, 5));
      const before = calls.length;
      global.document.hidden = true;
      const poll = timers.find((f) => typeof f === 'function' && String(f).includes('hidden()'));
      poll();
      T.onChanged(); timers[timers.length - 1]();
      assert.equal(calls.length, before, 'no fetch while hidden');
      global.document.hidden = false;
      listeners.visibilitychange();
      await new Promise((r) => realTo(r, 5));
      assert.equal(calls.length, before + 1, 'one refresh when it shows again');
      T.close();
      assert.equal(T._state.box, null);
    } finally { global.setInterval = realSet; global.clearInterval = realClear; global.setTimeout = realTo; delete global.document; delete global.fetch; T.close(); }
  })();
});

test('desktop: the Tasks panel closes the view through dialogGuard\'s hook', () => {
  assert.match(read('app.js'), /overlay\.__dialogClose = \(\) => \{ try \{ TasksView\.close\(\);/);
});

test('the module has no DOM access at load and exposes open/close/refresh/load', () => {
  for (const k of ['render', 'load', 'open', 'close', 'refresh', 'onChanged']) assert.equal(typeof T[k], 'function');
  assert.match(read('lib/ui-tasks.js'), /30000/);
  assert.match(read('lib/ui-tasks.js'), /DEBOUNCE_MS = 1000/);
});

test('static-files maps ui-tasks.js', () => {
  assert.match(read('lib/static-files.js'), /\['ui-tasks\.js', 'lib\/ui-tasks\.js'\]/);
});

test('both pages load the script', () => {
  assert.match(read('index.html'), /<script src="\/ui-tasks\.js"><\/script>/);
  assert.match(read('mobile.html'), /<script src="\/ui-tasks\.js"><\/script>/);
});

test('desktop: a Tasks button right after the Workers menu, a Simple entry, and the live event', () => {
  const html = read('index.html');
  const w = html.indexOf('id="workers-menu"');
  const b = html.indexOf('id="tasks-btn"');
  assert.ok(w > 0 && b > w && b - w < 600, 'the Tasks button follows the workers wrap');
  assert.match(html, /id="tasks-btn"[^>]*onclick="openTasksPanel\(\)"[^>]*>[^<]*Tasks/);
  const app = read('app.js');
  assert.match(app, /function openTasksPanel\(/);
  assert.match(app, /gsModal\([^)]*\{ dock: true, title: 'Tasks' \}/);
  assert.match(app, /TasksView\.open\(/);
  assert.match(app, /addEventListener\('tasks_changed'/);
  assert.match(app, /data-act="tasks"/);
  assert.match(app, /act === 'tasks'/);
});

test('phone: a Tasks item in the menu Tools group, a screen with a back arrow, a Simple entry, and the live event', () => {
  const html = read('mobile.html');
  const tools = html.indexOf('data-group="tools"');
  const item = html.indexOf('id="menu-tasks"');
  const next = html.indexOf('data-group="notify"');
  assert.ok(tools > 0 && item > tools && item < next, 'menu-tasks sits in the Tools group');
  assert.match(html, /id="screen-tasks"/);
  assert.match(html, /id="tasks-back"[^>]*aria-label="Back"/);
  const js = read('mobile.js');
  assert.match(js, /menu-tasks/);
  assert.match(js, /navigate\('tasks'\)/);
  assert.match(js, /on\('tasks_changed'/);
  assert.match(js, /TasksView\.open\(/);
  assert.match(js, /id="ss-tasks"/);
  assert.match(js, /TasksView\.close\(\)/);
});

// ── design fixes: one heading, the chat's own time form, "You asked", late first, whole-row tap targets, a panel beside the chat ──
test('times use the chat\'s form: toLocaleTimeString with hour numeric and 2-digit minutes, in the page\'s locale', () => {
  assert.match(read('lib/ui-tasks.js'), /toLocale(Time)?String\(\[\], \{[^}]*hour: 'numeric', minute: '2-digit'/);
  assert.match(read('app.js'), /toLocaleTimeString\(\[\], \{ hour: 'numeric', minute: '2-digit' \}\)/, 'the chat uses this form');
  assert.equal(T.fmtTime(at(13, 25), at(13, 30)), '1:25 PM');
  assert.equal(T.fmtTime(at(0, 5), at(13, 30)), '12:05 AM');
  assert.doesNotMatch(T.fmtTime(at(13, 25), at(13, 30)), /\u202f|\u00a0|:\d\d:\d\d/);
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(at(18, 5, 27)).getDay()];
  assert.equal(T.fmtTime(at(18, 5, 27), at(13, 30)), day + ' 6:05 PM');
  assert.equal(T.fmtTime(NaN, NOW), '');
});

test('"Updated", "asked", "done by about" and "Done" all read 12-hour', () => {
  const v = { ok: true, now: at(13, 25), yours: [task({ askedAt: at(13, 15), eta: { at: at(16, 35), late: false } }), task({ id: 'ho-2', state: 'done', endedAt: at(13, 5) })], other: [] };
  const t = text(T.render(v));
  assert.match(t, /Updated 1:25 PM/);
  assert.match(t, /asked 1:15 PM/);
  assert.match(t, /done by about 4:35 PM/);
  assert.match(t, /Done 1:05 PM/);
});

test('"You asked" when the asker is the viewer; the name otherwise', () => {
  const t = task({ asker: { key: 'sam', name: 'Sam' } });
  assert.match(text(T.render(view([t]), { viewerKey: 'sam' })), /You asked/);
  assert.doesNotMatch(text(T.render(view([t]), { viewerKey: 'sam' })), /Sam asked/);
  assert.match(text(T.render(view([t]), { viewerKey: 'pat' })), /Sam asked/);
  assert.match(text(T.render(view([t]))), /Sam asked/);
  const o = task({ asker: { key: 'owner', name: 'Owner' } });
  assert.match(text(T.render(view([o]), { viewerKey: 'owner' })), /You asked/);
  assert.doesNotMatch(text(T.render(view([task({ asker: { key: '', name: 'X' } })]), { viewerKey: '' })), /You asked/, 'no key never matches');
});

test('both pages tell the view who is signed in (desktop hubMe.user.id, phone hubMe, "owner" with no accounts)', () => {
  assert.match(read('app.js'), /viewerKey/);
  assert.match(read('app.js'), /hubMe\.user\.id/);
  assert.match(read('mobile.js'), /viewerKey/);
  assert.match(read('mobile.js'), /hubMe\.user/);
  assert.match(read('mobile.js') + read('app.js'), /'owner'/);
  const js = read('lib/ui-tasks.js');
  assert.match(js, /viewerKey/);
});

test('rows running late come first in Your tasks, the rest keep the server order', () => {
  const late = { at: at(12, 0), late: true };
  const html = T.render(view([task({ id: 'a', title: 'Alpha' }), task({ id: 'b', title: 'Bravo', eta: late }), task({ id: 'c', title: 'Charlie' }), task({ id: 'd', title: 'Delta', eta: late })]));
  const order = ['Bravo', 'Delta', 'Alpha', 'Charlie'].map((n) => html.indexOf('>' + n + '<'));
  assert.ok(order.every((n) => n > 0), 'all rows drawn');
  assert.deepEqual([...order].sort((x, y) => x - y), order, 'Bravo, Delta (late), then Alpha, Charlie');
  const data = view([task({ id: 'a' }), task({ id: 'b', eta: late })]);
  T.render(data);
  assert.equal(data.yours[0].id, 'a', 'the data it was given is not reordered');
});

test('no second "Tasks" heading when the panel or screen already has a title bar', () => {
  assert.doesNotMatch(T.render(view([task()]), { heading: false }), /tv-name/);
  assert.match(T.render(view([task()]), { heading: false }), /Updated 12:41 PM/);
  assert.match(T.render(view([task()]), { heading: false }), /data-tv-refresh/);
  assert.match(T.render(null, { heading: false }), /Loading/);
  assert.match(T.render(view([task()])), /tv-name/, 'a bare view still has its own heading');
  assert.match(read('app.js'), /TasksView\.open\(box, \{[^}]*heading: false/);
  assert.match(read('mobile.js'), /TasksView\.open\(\$\('tasks-body'\), \{[^}]*heading: false/);
  assert.match(read('lib/ui-tasks.js'), /\.tv-head \{[^}]*flex-wrap: nowrap|\.tv-head \{[^}]*white-space: nowrap/, 'Updated and Refresh stay on one line');
});

test('the whole row header is one button (aria-expanded), and so is a nested child that has its own children', () => {
  const kid = item({ id: 'j1', title: 'Outer job', children: [item({ id: 'w1', kind: 'worker', title: 'Inner helper' })] });
  const h = T.render(view([task({ words: 'Hi', children: [kid] })]), { open: { 'ho-1': true, 'work:ho-1': true } });
  const rowBtn = h.match(/<button[^>]*class="tv-btn tv-rowbtn"[^>]*>(.*?)<\/button>/s);
  assert.ok(rowBtn, 'a row button');
  assert.match(rowBtn[1], /Price check/, 'the title is inside the button');
  assert.match(rowBtn[1], /asked 11:05 AM|Helper/, 'the times and lead are inside it too');
  const childBtn = h.match(/<button[^>]*class="tv-btn tv-rowbtn tv-childbtn"[^>]*aria-expanded="(true|false)"[^>]*>(.*?)<\/button>/s);
  assert.ok(childBtn, 'the nested child with children is a button');
  assert.match(childBtn[2], /Outer job/);
  assert.match(h, /Inner helper/);
  const flat = T.render(view([task({ children: [item({ title: 'Leaf job' })], words: 'x' })]), { open: { 'ho-1': true, 'work:ho-1': true } });
  assert.doesNotMatch(flat.match(/<li class="tv-child".*?<\/li>/s)[0], /<button/, 'a child with no children is not a button');
});

test('desktop: the Tasks panel sits beside the chat (class + width set on open, cleared on every close path)', () => {
  const app = read('app.js');
  const html = read('index.html');
  const fn = app.slice(app.indexOf('let tasksDockWatch'), app.indexOf('async function openSchedulePanel'));
  assert.match(fn, /classList\.toggle\('tasks-docked', window\.innerWidth - left - w >= TASKS_MIN_CHAT\)/, 'the chat narrows when the panel opens, only while it keeps 480 px');
  assert.match(fn, /window\.addEventListener\('resize', size\)/, 'a resize docks or overlays again');
  assert.match(fn, /window\.removeEventListener\('resize', tasksDockWatch\.size\)/, 'and the listener goes on close');
  assert.match(fn, /--tasks-w/, 'the width variable follows the panel');
  assert.match(fn, /__dialogClose = .*tasksUndock\(\)/, 'Close, Escape and the backdrop (dialogGuard) clear it');
  assert.match(fn, /MutationObserver/, 'another docked panel replacing this one (gsModal removes it) clears it too');
  assert.match(fn, /isConnected/);
  assert.match(fn, /classList\.remove\('tasks-docked'\)/);
  assert.match(html, /@media \(min-width: 900px\)[^{]*\{[^}]*html\.tasks-docked \.main \{[^}]*margin-right: var\(--tasks-w/s, 'only at 900 px and wider; below that it overlays');
  assert.match(html, /tasks-dock \.gs-modal \{[^}]*width: min\(420px, 45vw\)/s);
});

test('docked Tasks panel: the header controls wrap and the chat tabs shrink, only under html.tasks-docked', () => {
  const html = read('index.html');
  const m = /@media \(min-width: 900px\) \{\s*(html\.tasks-docked \.main-header-top \{[\s\S]*?)\n    \}/.exec(html);
  assert.ok(m, 'the docked header block exists');
  const lines = m[1].split('\n').map((l) => l.trim()).filter(Boolean);
  for (const l of lines) assert.match(l, /^html\.tasks-docked /, 'every rule is scoped to the docked panel: ' + l);
  assert.match(m[1], /html\.tasks-docked \.main-header-top \{[^}]*flex-wrap: wrap;[^}]*row-gap: 6px/);
  assert.match(m[1], /\.header-controls \{[^}]*flex-wrap: wrap;[^}]*max-width: 100%/);
  assert.match(m[1], /\.chat-tab \.name \{[^}]*min-width: 0;[^}]*text-overflow: ellipsis/);
  assert.match(m[1], /\.active-chats \{ min-width: 0; \}/);
});
