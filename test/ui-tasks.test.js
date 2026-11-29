'use strict';
// The Tasks view (lib/ui-tasks.js): the header, times, escaping, the browser part, and where each page offers it.
// Rewritten for the v2 response ({ v: 2, now, dayStart, rows, comingUp }, Tasks view 2). The v1 tests that pinned "Your tasks" /
// "Other work (n)", "Lead · step", "done by about", "running late", "no estimate yet", "Work behind it: 2 jobs, 1 helper" and
// late-first in Your tasks are gone: Easel's note retires those words and that grouping. The grouping, the row and its words are
// tested in test/ui-tasks-v2.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const at = (h, m, day = 28) => new Date(2026, 10, day, h, m).getTime();   // local time, so the test holds in any zone
const NOW = at(12, 41);

const task = (o = {}) => ({
  id: 'ho-1', kind: 'hand_off', title: 'Price check', words: null, asker: null, agent: { name: 'helper', display: 'Helper', icon: null },
  state: 'working', mine: true, source: 'You asked', askedAt: at(11, 5), startedAt: at(11, 6), endedAt: null, eta: null,
  statusLine: null, statusFrom: null, statusAt: null, links: { status: false, report: false }, helping: 0, children: [], ...o,
});
const view = (rows, comingUp = []) => ({ ok: true, v: 2, now: NOW, dayStart: at(0, 0), rows, comingUp });
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;|&#39;/g, "'").replace(/\s+/g, ' ');

test('header: Tasks, the summary line, then the Updated time and a Refresh button with its own name', () => {
  const h = T.render(view([task()]));
  assert.match(h, /<h2 class="tv-name">Tasks<\/h2>/);
  assert.match(h, /aria-label="Refresh"/);
  assert.match(text(h), /Updated 12:41 PM/);
  assert.ok(h.indexOf('tv-sum') < h.indexOf('tv-updated') && h.indexOf('tv-updated') < h.indexOf('data-tv-refresh'), 'summary, Updated, Refresh');
});

test('a working row: agent, chip, title, its own latest line, and "updated … · expected about …"', () => {
  // was: "Helper · Reading the price lists" and "done by about 2:30 PM" (v1)
  const h = T.render(view([task({ statusLine: 'Reading the price lists', statusAt: NOW - 3 * 60000, eta: { at: at(14, 30), late: false } })]));
  const t = text(h);
  assert.match(t, /Helper ⏳ Working/);
  assert.match(t, /Price check Reading the price lists updated 3 min ago · expected about 2:30 PM/);
});

test('ended rows: finished, failed, stopped with their time (was "Done 12:10 PM" and friends in v1)', () => {
  const open = { open: { 'sec:today': true } };
  assert.match(text(T.render(view([task({ state: 'done', endedAt: at(12, 10) })]), open)), /finished 12:10 PM/);
  assert.match(text(T.render(view([task({ state: 'failed', endedAt: at(12, 10) })]), open)), /failed 12:10 PM/);
  assert.match(text(T.render(view([task({ state: 'stopped', endedAt: at(12, 10) })]), open)), /stopped 12:10 PM/);
});

test('times on another day carry the date ("Nov 27, 6:05 PM"; v1 said "Fri 6:05 PM")', () => {
  assert.equal(T.fmtTime(at(18, 5, 27), NOW), 'Nov 27, 6:05 PM');
  assert.equal(T.fmtTime(at(9, 3), NOW), '9:03 AM');
  assert.match(text(T.render(view([task({ state: 'queued', askedAt: at(18, 5, 27) })]))), /asked Nov 27, 6:05 PM/);
});

test('an admin\'s row says who asked on line 4 ("Sam asked"); the viewer\'s own says nothing there', () => {
  assert.match(text(T.render(view([task({ source: 'Sam asked', mine: true })]))), /Sam asked/);
  assert.doesNotMatch(text(T.render(view([task()]))), /You asked/, '"You asked" only shows in the opened row');
  assert.match(text(T.render(view([task({ words: 'Please compare the prices' })]), { open: { 'ho-1': true } })), /You asked Helper at 11:05 AM/);
});

test('a row opens (aria-expanded, closed by default) to the asker\'s own words in quotation marks', () => {
  const h = T.render(view([task({ words: 'Please compare the prices' })]));
  assert.match(h, /<button type="button" class="tv-btn tv-exp" data-tv="ho-1" aria-expanded="false"/);
  assert.doesNotMatch(h, /tv-body|Please compare the prices/);
  const opened = T.render(view([task({ words: 'Please compare the prices' })]), { open: { 'ho-1': true } });
  assert.match(opened, /data-tv="ho-1" aria-expanded="true"/);
  assert.match(opened, /<q class="tv-words">Please compare the prices<\/q>/);
  assert.match(T.CSS, /quotes: "\\201C" "\\201D"/, 'the q draws curly quotation marks');
});

test('empty: two plain sentences; loading and error have their own words', () => {
  assert.match(text(T.render(view([]))), /Nothing is being worked on right now\. Ask an agent for something and it shows up here\./);
  assert.match(text(T.render(null)), /Loading/);
  assert.match(text(T.render(null, { error: true })), /Could not load the tasks/);
  assert.match(text(T.render(view([task()]), { error: true })), /Could not refresh\. Showing the last list\./);
});

test('titles, words, questions and names are escaped', () => {
  const h = T.render(view([task({ title: '<script>alert(1)</script>', words: '<img src=x onerror=1>', agent: { name: 'x"y', display: '<i>x</i>', icon: '<b>' } }),
    task({ id: '<id>', state: 'waiting_you', question: '<u>q</u>', answerTarget: { agent: '"><x', requestId: '<r>' } })]), { open: { 'ho-1': true } });
  assert.doesNotMatch(h, /<script>|<img|<i>x|<u>q|"><x|<b>|<id>|<r>/);
  assert.match(h, /&lt;script&gt;/);
});

test('on-screen words never say hub', () => {
  const h = T.render(view([task({ words: 'a', children: [task({ id: 'c1', kind: 'job' })] })]), { open: { 'ho-1': true } });
  assert.doesNotMatch(text(h), /\bhub\b/i);
  assert.doesNotMatch(T.render(null, { error: true }), /\bhub\b/i);
});

test('an unnamed agent (name null) draws as its display words, with no chat action', () => {
  const h = T.render(view([task({ state: 'failed', endedAt: at(12, 0), agent: { name: null, display: 'Another agent' } })]));
  assert.match(text(h), /Another agent/);
  assert.doesNotMatch(h, /data-tv-chat/);
});

test('open() starts from an empty list, the panel\'s close path closes the view, and polling waits while the page is hidden', () => {
  const calls = [];
  const listeners = {};
  const box = { isConnected: true, classList: { add() {} }, addEventListener() {}, removeEventListener() {}, contains: () => false, parentElement: null, innerHTML: '' };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null,
    addEventListener: (n, f) => { listeners[n] = f; }, removeEventListener: (n, f) => { if (listeners[n] === f) delete listeners[n]; } };
  global.fetch = async () => { calls.push('fetch'); return { ok: true, json: async () => view([task({ title: 'Previous person list' })]) }; };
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

test('"Answer →" and "Open chat" call the page\'s openChat with the agent and the request', () => {
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(n, f) { this.handlers[n] = f; }, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '' };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, addEventListener() {}, removeEventListener() {} };
  global.fetch = async () => ({ ok: false });
  const realSet = global.setInterval; global.setInterval = () => 1;
  const opened = [];
  try {
    T.open(box, { openChat: (a, r) => opened.push([a, r]) });
    const btn = { attrs: { 'data-tv-chat': 'ledger', 'data-tv-req': 'q-7' }, hasAttribute(k) { return k in this.attrs; }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; } };
    box.handlers.click({ target: { closest: () => btn } });
    assert.deepEqual(opened, [['ledger', 'q-7']]);
  } finally { T.close(); global.setInterval = realSet; delete global.document; delete global.fetch; }
  assert.match(read('app.js'), /TasksView\.open\(box, \{[^}]*openChat[^}]*openSchedule: \(\) => openSchedulePanel\(\)/);
  assert.match(read('app.js'), /const openChat = \(name\) => \{ const a = AGENTS\.find\(\(x\) => x\.name === name\); if \(a\) startSoloChat\(name/);
  assert.match(read('mobile.js'), /TasksView\.open\(\$\('tasks-body'\), \{[^\n]*openChat: \(agent\) => \{ if \(agent && agentByName\(agent\)\) navigate\('chat', agent\); \}/);
});

test('desktop: the Tasks panel closes the view through dialogGuard\'s hook', () => {
  assert.match(read('app.js'), /overlay\.__dialogClose = \(\) => \{ try \{ TasksView\.close\(\);/);
});

test('the module has no DOM access at load and exposes open/close/refresh/load', () => {
  for (const k of ['render', 'layout', 'line3', 'line4', 'load', 'open', 'close', 'refresh', 'onChanged']) assert.equal(typeof T[k], 'function');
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

test('times use the chat\'s form: toLocaleTimeString with hour numeric and 2-digit minutes, in the page\'s locale', () => {
  assert.match(read('lib/ui-tasks.js'), /toLocale(Time)?String\(\[\], \{[^}]*hour: 'numeric', minute: '2-digit'/);
  assert.match(read('app.js'), /toLocaleTimeString\(\[\], \{ hour: 'numeric', minute: '2-digit' \}\)/, 'the chat uses this form');
  assert.equal(T.fmtTime(at(13, 25), at(13, 30)), '1:25 PM');
  assert.equal(T.fmtTime(at(0, 5), at(13, 30)), '12:05 AM');
  assert.doesNotMatch(T.fmtTime(at(13, 25), at(13, 30)), /\u202f|\u00a0|:\d\d:\d\d/);
  assert.equal(T.fmtTime(NaN, NOW), '');
});

test('both pages tell the view who is signed in (desktop hubMe.user.id, phone hubMe, "owner" with no accounts)', () => {
  assert.match(read('app.js'), /viewerKey/);
  assert.match(read('app.js'), /hubMe\.user\.id/);
  assert.match(read('mobile.js'), /viewerKey/);
  assert.match(read('mobile.js'), /hubMe\.user/);
  assert.match(read('mobile.js') + read('app.js'), /'owner'/);
  assert.match(read('lib/ui-tasks.js'), /viewerKey/);
});

test('no second "Tasks" heading when the panel or screen already has a title bar', () => {
  assert.doesNotMatch(T.render(view([task()]), { heading: false }), /tv-name/);
  assert.match(T.render(view([task()]), { heading: false }), /Updated 12:41 PM/);
  assert.match(T.render(view([task()]), { heading: false }), /data-tv-refresh/);
  assert.match(T.render(null, { heading: false }), /Loading/);
  assert.match(T.render(view([task()])), /tv-name/, 'a bare view still has its own heading');
  assert.match(read('app.js'), /TasksView\.open\(box, \{[^}]*heading: false/);
  assert.match(read('mobile.js'), /TasksView\.open\(\$\('tasks-body'\), \{[^}]*heading: false/);
  assert.match(read('lib/ui-tasks.js'), /\.tv-head \{[^}]*flex-wrap: nowrap/, 'Updated and Refresh stay on one line');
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

test('phone sizes: bigger type and 44 px targets under .tv-phone (the note\'s 15 / 12.5 / 16 / 14 / 13 px)', () => {
  assert.match(T.CSS, /\.tv\.tv-phone \{ --tv-name: 15px; --tv-chip: 12.5px; --tv-title: 16px; --tv-line: 14px; --tv-meta: 13px; --tv-px: 14px; --tv-py: 12px;/);
  assert.match(T.CSS, /--tv-name: 13\.5px; --tv-chip: 11\.5px; --tv-title: 14\.5px; --tv-line: 13px; --tv-meta: 12px; --tv-px: 12px; --tv-py: 10px;/, 'desktop sizes');
  assert.match(T.CSS, /\.tv-phone \.tv-jump, \.tv-phone \.tv-refresh, \.tv-phone \.tv-more, \.tv-phone \.tv-link, \.tv-phone \.tv-sechead \{ min-height: 44px; \}/);
  assert.match(T.CSS, /\.tv-sechead \{[^}]*min-height: 40px/, 'a 40 px header, the whole header the press target');
});
