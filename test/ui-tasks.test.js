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
  assert.match(text(h), /Updated 12:41/);
});

test('a task row: title, "Lead · step", asked time and the estimate', () => {
  const h = T.render(view([task({ step: 'Reading the price lists', eta: { at: at(14, 30), late: false, source: 'status' } })]));
  const t = text(h);
  assert.match(t, /Price check/);
  assert.match(t, /Helper · Reading the price lists/);
  assert.match(t, /asked 11:05/);
  assert.match(t, /done by about 14:30/);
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
  assert.match(done, /Done 12:10/);
  assert.doesNotMatch(done, /no estimate yet|done by about/);
  assert.match(text(T.render(view([task({ state: 'failed', endedAt: at(12, 10) })]))), /Failed 12:10/);
  assert.match(text(T.render(view([task({ state: 'cancelled', endedAt: at(12, 10) })]))), /Stopped 12:10/);
  assert.match(text(T.render(view([task({ state: 'interrupted', endedAt: at(12, 10) })]))), /Stopped 12:10/);
});

test('times on another day carry the day', () => {
  const day = new Date(at(18, 5, 27)).getDay();
  const name = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day];
  assert.equal(T.fmtTime(at(18, 5, 27), NOW), name + ' 18:05');
  assert.equal(T.fmtTime(at(9, 3), NOW), '09:03');
  assert.match(text(T.render(view([task({ askedAt: at(18, 5, 27) })]))), new RegExp('asked ' + name + ' 18:05'));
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
  assert.match(t, /done by about 14:00/);
  assert.match(t, /started 11:20/);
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

test('Other work (n) is collapsed by default and lists its items; Your tasks is open', () => {
  const h = T.render(view([task()], [item(), item({ id: 'j2' }), item({ id: 'j3' }), item({ id: 'j4' })]));
  assert.match(text(h), /Other work \(4\)/);
  assert.match(h, /data-tv="sec:other" aria-expanded="false"/);
  assert.match(h, /id="tv-s-other" hidden/);
  assert.match(h, /data-tv="sec:yours" aria-expanded="true"/);
  assert.doesNotMatch(h, /id="tv-s-yours" hidden/);
  assert.match(T.render(view([task()], [item()]), { open: { 'sec:other': true } }), /id="tv-s-other"(?! hidden)/);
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
  assert.match(s, /asked 12:30/);
  assert.doesNotMatch(s, /no estimate yet|done by about|running late/);
  assert.doesNotMatch(h, /tv-end/);
  assert.match(text(T.render(view([task({ id: 'turn-t2', kind: 'turn', title: '', step: 'Reading the news' })]))), /Helper · Reading the news/);
  assert.match(text(T.render(view([task({ id: 'turn-t3', kind: 'turn', title: '', withheld: true })]))), /Chat/);
  assert.deepEqual(T.etaWords(t, NOW), { start: 'asked 12:30', end: '', late: false, ended: false });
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
