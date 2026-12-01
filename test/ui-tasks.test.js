'use strict';
// The Tasks view (lib/ui-tasks.js): the header, times, the browser part, and where each page offers it.
// The rows, sections and words of the v3 view (projects) are tested in test/ui-tasks-projects.test.js. The v2 row tests that were here
// (a working row's line, ended rows, who asked on line 4, the opened row, the empty sentences, escaping, the phone sizes) are replaced
// there: v3 draws projects, not single pieces of work.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const at = (h, m, day = 28) => new Date(2026, 10, day, h, m).getTime();   // local time, so the test holds in any zone
const NOW = at(12, 41);

const project = (o = {}) => ({ id: 'pj-1', title: 'Price check', what: null, lead: { name: 'helper', display: 'Helper', icon: null }, helping: 0, state: 'working',
  line: { label: 'Now:', text: 'Reading the price lists' }, lineAt: NOW - 60000, eta: null, waitingSince: null, startedAt: at(11, 6), endedAt: null,
  person: null, who: ['Helper'], link: null, work: [], ...o });
const view = (projects) => ({ ok: true, v: 3, now: NOW, dayStart: at(0, 0), projects, housekeeping: [] });
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;|&#39;/g, "'").replace(/\s+/g, ' ');

test('header: Tasks, the summary line, then the Updated time and a Refresh button with its own name', () => {
  const h = T.render(view([project()]));
  assert.match(h, /<h2 class="tv-name">Tasks<\/h2>/);
  assert.match(h, /aria-label="Refresh"/);
  assert.match(text(h), /Updated 12:41 PM/);
  assert.ok(h.indexOf('tv-sum') < h.indexOf('tv-updated') && h.indexOf('tv-updated') < h.indexOf('data-tv-refresh'), 'summary, Updated, Refresh');
});

test('times on another day carry the date ("Nov 27, 6:05 PM")', () => {
  assert.equal(T.fmtTime(at(18, 5, 27), NOW), 'Nov 27, 6:05 PM');
  assert.equal(T.fmtTime(at(9, 3), NOW), '9:03 AM');
});

test('loading and error have their own words', () => {
  assert.match(text(T.render(null)), /Loading/);
  assert.match(text(T.render(null, { error: true })), /Could not load the tasks/);
  assert.match(text(T.render(view([project()]), { error: true })), /Could not refresh\. Showing the last list\./);
  assert.doesNotMatch(T.render(null, { error: true }), /\bhub\b/i);
});

test('open() starts from an empty list, the panel\'s close path closes the view, and polling waits while the page is hidden', () => {
  const calls = [];
  const listeners = {};
  const box = { isConnected: true, classList: { add() {} }, addEventListener() {}, removeEventListener() {}, contains: () => false, parentElement: null, innerHTML: '' };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null,
    addEventListener: (n, f) => { listeners[n] = f; }, removeEventListener: (n, f) => { if (listeners[n] === f) delete listeners[n]; } };
  global.fetch = async () => { calls.push('fetch'); return { ok: true, json: async () => view([project({ title: 'Previous person list' })]) }; };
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

test('a chat link calls the page\'s openChat with the agent and the request; both pages pass openChat', () => {
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(n, f) { this.handlers[n] = f; }, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '' };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, addEventListener() {}, removeEventListener() {} };
  global.fetch = async () => ({ ok: false });
  const realSet = global.setInterval; global.setInterval = () => 1;
  const opened = [];
  try {
    T.open(box, { openChat: (a, r) => opened.push([a, r]) });
    const btn = { attrs: { 'data-tv-chat': 'lead', 'data-tv-req': 'q-7' }, hasAttribute(k) { return k in this.attrs; }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; } };
    box.handlers.click({ target: { closest: () => btn } });
    assert.deepEqual(opened, [['lead', 'q-7']]);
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
  assert.doesNotMatch(T.render(view([project()]), { heading: false }), /tv-name/);
  assert.match(T.render(view([project()]), { heading: false }), /Updated 12:41 PM/);
  assert.match(T.render(view([project()]), { heading: false }), /data-tv-refresh/);
  assert.match(T.render(null, { heading: false }), /Loading/);
  assert.match(T.render(view([project()])), /tv-name/, 'a bare view still has its own heading');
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

test('phone targets: 44 px under .tv-phone, a 40 px section header', () => {
  assert.match(T.CSS, /\.tv-phone \.tv-jump, \.tv-phone \.tv-refresh, \.tv-phone \.tv-more, \.tv-phone \.tv-link, \.tv-phone \.tv-sechead \{ min-height: 44px; \}/);
  assert.match(T.CSS, /\.tv-sechead \{[^}]*min-height: 40px/, 'a 40 px header, the whole header the press target');
});
