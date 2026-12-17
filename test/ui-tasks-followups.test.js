'use strict';
// Tasks view follow-ups (page part): work items drawn as title / progress line / time words, "picked up again", housekeeping lines that only
// repeat the chip, Stop… with its confirm in place, the old-server answer, the counts for the sidebar link, the chat tab at 1280 px, and the
// phone's Simple pill on the Tasks screen. String-render tests, plus a fake box for the Stop press.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const SRC = read('lib/ui-tasks.js');
const at = (h, m, day = 29) => new Date(2026, 10, day, h, m).getTime();
const NOW = at(7, 0);
const DAY = at(0, 0);
const MIN = 60000;
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[\s ]+/g, ' ');

const LEAD = { name: 'lead', display: 'Lead', icon: '\u{1F3BC}' };
let n = 0;
const item = (o = {}) => ({ id: 'it' + (++n), kind: 'Task', agent: { name: 'helper', display: 'Helper', icon: null }, state: 'working', title: 'Build the projects page',
  line: 'Comparing driver versions', lineAt: NOW - MIN, endedAt: null, dueAt: null, resumed: 0, ...o });
const proj = (o = {}) => ({
  id: 'pj-' + (++n), title: 'Tasks view: build it', what: 'The Tasks view groups work by what you asked for.', lead: LEAD, helping: 0, state: 'working',
  line: { label: 'Now:', text: 'Helper is comparing driver versions.' }, lineAt: NOW - 2 * MIN, eta: null, waitingSince: null,
  startedAt: at(5, 0), endedAt: null, person: { name: 'Owner', words: 'Please build it', at: at(4, 58), own: true },
  who: ['Lead', 'Helper'], link: null, work: [], ...o,
});
const view = (projects, housekeeping = [], extra = {}) => ({ ok: true, v: 3, now: NOW, dayStart: DAY, projects, housekeeping, ...extra });
const opened = (p, extra = {}) => T.render(view([p]), { open: { [p.id]: true, ['work:' + p.id]: true }, ...extra });
const kid = (html) => { const i = html.indexOf('<li class="tv-kid"'); return html.slice(i, html.indexOf('</li>', i)); };

// ── work items ──
test('a work item draws its title and its progress line as separate elements; the title is clamped to two lines, the line to one', () => {
  const html = kid(opened(proj({ id: 'a', work: [item({ title: 'Build the projects page', line: 'Writing the stop button' })] })));
  assert.match(html, /<div class="tv-ktitle">Build the projects page<\/div>/);
  assert.match(html, /<div class="tv-kline"><span class="tv-lt">Writing the stop button<\/span>/);
  assert.doesNotMatch(text(html), /Build the projects page · Writing/, 'no longer one joined sentence');
  assert.match(T.CSS, /\.tv-ktitle \{[^}]*-webkit-line-clamp: 2;[^}]*line-clamp: 2/);
  assert.match(T.CSS, /\.tv-lt \{[^}]*max-width: 100%;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap/, 'one line, then "…"');
  assert.match(T.CSS, /\.tv-kline, \.tv-hln \{[^}]*flex-wrap: wrap/, 'the time words wrap under a long line instead of squeezing it to a stub');
});

test('a work item with no title: the progress line is line 2; no line and no times draws no empty line; a time part never starts with " · "', () => {
  const none = kid(opened(proj({ id: 'b', work: [item({ title: '', line: 'Only a line' })] })));
  assert.doesNotMatch(none, /tv-ktitle/);
  assert.match(none, /<span class="tv-lt">Only a line<\/span>/);
  const bare = kid(opened(proj({ id: 'c', work: [item({ title: '  ', line: null, lineAt: null })] })));
  assert.doesNotMatch(bare, /tv-kline|tv-lt|tv-ktitle/, 'nothing to say: no empty element');
  const times = kid(opened(proj({ id: 'd', work: [item({ title: 'T', line: '', resumed: 2, lineAt: NOW - 3 * MIN })] })));
  assert.match(times, /<div class="tv-kline"><span class="tv-kt"><span class="tv-p">picked up again 2 times<\/span><span class="tv-sep" aria-hidden="true"> · <\/span><span class="tv-p">updated 3 min ago<\/span><\/span><\/div>/);
  assert.doesNotMatch(times, /<span class="tv-p">[\s ]*·/, 'a time part itself never starts with the dot');
  assert.doesNotMatch(times, /<div class="tv-kline"><span class="tv-kt"><span class="tv-sep"/, 'the line never starts with the dot');
});

test('resumed words: once "picked up again after a break", n times "picked up again n times"', () => {
  assert.equal(T.WORDS.resumedOnce, 'picked up again after a break');
  assert.equal(T.WORDS.resumedTimes, 'picked up again {n} times');
  assert.match(text(kid(opened(proj({ id: 'e', work: [item({ resumed: 1 })] })))), /picked up again after a break/);
  assert.match(text(kid(opened(proj({ id: 'f', work: [item({ resumed: 2 })] })))), /picked up again 2 times/);
  assert.doesNotMatch(text(kid(opened(proj({ id: 'g', work: [item({ resumed: 0 })] })))), /picked up again/);
  assert.doesNotMatch(SRC.replace(/^[\s\S]*?const WORDS = \{/, ''), /resumed once|resumed \{n\}/);
});

// ── housekeeping ──
test('housekeeping drops a line that only repeats the chip state, and keeps a line that says something', () => {
  const hk = (line, state, extra = {}) => item({ id: 'h-' + (++n), state, line, kind: 'Background job', title: 'Full test run', endedAt: at(6, 24), ...extra });
  const html = T.render(view([], [hk('Done.', 'done'), hk('Finished.', 'done'), hk('Failed', 'failed'), hk('stopped.', 'stopped'), hk('3 of 40 files checked', 'working', { endedAt: null, lineAt: NOW - MIN })]),
    { open: { 'sec:housekeeping': true }, shown: { hk: true } });
  const t = text(html);
  assert.doesNotMatch(t, /· Done\.|· Finished\.|· Failed\b(?! )|· stopped\./i, 'the state words next to the chip are gone');
  assert.equal((t.match(/Background job/g) || []).length, 5);
  assert.match(t, /Helper · Background job · 3 of 40 files checked/, 'a real line stays');
  assert.match(text(T.render(view([], [hk('Done. All 4 reports saved.', 'done')]), { open: { 'sec:housekeeping': true } })), /Done\. All 4 reports saved\./, 'a longer sentence is not a repeat');
});

// ── Stop ──
const stopCan = { can: true, what: 'This stops 2 pieces of work: Helper\'s research and a hand-off.', n: 2 };
test('opened project: "Stop…" when stop.can; the why line and no button when not; nothing when stop is absent', () => {
  const can = opened(proj({ id: 's1', stop: stopCan }));
  assert.match(can, /<button type="button" class="tv-btn tv-stopbtn" data-tv-stop="s1">Stop…<\/button>/);
  assert.doesNotMatch(can, /tv-confirm/, 'the confirm only after the press');
  const why = opened(proj({ id: 's2', stop: { can: false, why: 'A temporary helper is still running; it cannot be stopped cleanly from here.' } }));
  assert.match(why, /<p class="tv-stopwhy">A temporary helper is still running; it cannot be stopped cleanly from here\.<\/p>/);
  assert.doesNotMatch(why, /data-tv-stop|Stop…/);
  const absent = opened(proj({ id: 's3' }));
  assert.doesNotMatch(absent, /tv-stop|Stop…/);
  assert.doesNotMatch(opened(proj({ id: 's4', stop: { can: false } })), /tv-stop/, 'no sentence: nothing');
  assert.doesNotMatch(T.render(view([proj({ id: 's5', stop: stopCan })])), /Stop…/, 'folded rows show no Stop');
});

test('while a Stop was requested under 90 s ago and the project still works: line 3 reads "Stopping: this takes up to half a minute." and no Stop… button or why line; normal once the answer says stopped or after 90 s', () => {
  const live = { s10: Date.now() };
  const working = proj({ id: 's10', stop: stopCan });
  const html = opened(working, { stopRequested: live });
  assert.match(text(html), /Stopping: this takes up to half a minute\./);
  assert.doesNotMatch(text(html), /Working:|Now:/);
  assert.doesNotMatch(html, /data-tv-stop|Stop…|tv-stopwhy|tv-confirm/);
  const folded = T.render(view([working]), { stopRequested: live });
  assert.match(text(folded), /Stopping: this takes up to half a minute\./);
  const cannot = opened(proj({ id: 's10', stop: { can: false, why: 'A temporary helper is still running.' } }), { stopRequested: live });
  assert.doesNotMatch(cannot, /tv-stopwhy/);
  const ended = opened(proj({ id: 's10', state: 'stopped', line: { label: 'Stopped:', text: 'by you.' }, endedAt: NOW - MIN }), { stopRequested: live });
  assert.match(text(ended), /Stopped: by you\./);
  assert.doesNotMatch(text(ended), /Stopping:/);
  const old = opened(working, { stopRequested: { s10: Date.now() - 91000 } });
  assert.doesNotMatch(text(old), /Stopping:/);
  assert.match(old, /data-tv-stop="s10"/, 'after 90 s the row draws normally again');
  assert.equal(T.WORDS.stop.stoppingLabel, 'Stopping:');
  assert.equal(T.WORDS.stop.stoppingText, 'this takes up to half a minute.');
});

test('a Stop that answers 200 marks the project; the page refreshes every 5 s while the mark is live and the mark goes once the answer shows it stopped', async () => {
  const p = proj({ id: 's11', title: 'Build it', stop: stopCan });
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(k, f) { this.handlers[k] = f; }, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0 };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null, addEventListener() {}, removeEventListener() {} };
  let answer = view([p]), loads = 0;
  global.fetch = async (url) => (url === '/api/tasks/stop' ? { ok: true, json: async () => ({ ok: true, stopped: [{ id: 'x', kind: 'job' }], failed: [{ id: 'y', kind: 'job', why: 'No job.' }] }) }
    : (loads++, { ok: true, json: async () => answer }));
  const realSet = global.setInterval, realClear = global.clearInterval;
  const timers = [];
  global.setInterval = (f, ms) => { timers.push([f, ms]); return timers.length; };
  global.clearInterval = () => {};
  const press = (attr, id) => box.handlers.click({ target: { closest: () => ({ hasAttribute: (k) => k === attr, getAttribute: (k) => (k === attr ? id : null) }) } });
  const tick = () => new Promise((r) => setTimeout(r, 5));
  try {
    T.open(box, {});
    await tick();
    T._state.open['s11'] = true; T._state.html = ''; T._state.box.innerHTML = '';
    press('data-tv-stop', 's11'); press('data-tv-stop-go', 's11');
    await tick(); await tick();
    assert.equal(typeof T._state.stopRequested.s11, 'number', 'marked after the 200 answer, even with a failed piece');
    assert.match(box.innerHTML, /Stopping:<\/b> this takes up to half a minute\./);
    assert.doesNotMatch(box.innerHTML, /Stop…/);
    const watch = timers.find((t) => t[1] === 5000);
    assert.ok(watch, 'a 5 s refresh was set');
    const before = loads;
    watch[0]; await watch[0](); await tick();
    assert.ok(loads > before, 'it looked again');
    assert.match(box.innerHTML, /Stopping:/, 'still working in the answer: still the Stopping line');
    answer = view([proj({ id: 's11', title: 'Build it', state: 'stopped', line: { label: 'Stopped:', text: 'by you.' }, endedAt: NOW })]);
    await watch[0](); await tick(); await watch[0](); await tick();
    assert.match(box.innerHTML, /Stopped:<\/b> by you\./);
    assert.doesNotMatch(box.innerHTML, /Stopping:/);
    assert.equal(T._state.stopRequested.s11, undefined, 'the mark is dropped');
    T.close();
    assert.deepEqual(T._state.stopRequested, {}, 'cleared on close');
  } finally { global.setInterval = realSet; global.clearInterval = realClear; T.close(); }
});

test('the confirm in place: "Stop “title”?", what stops, what is kept, "Keep running" first, then "Stop" (danger); busy "Stopping…"; a failure shows the words', () => {
  const p = proj({ id: 's6', title: 'Build the projects page', stop: stopCan });
  const c = opened(p, { confirm: { s6: true } });
  const t = text(c);
  assert.match(t, /Stop “Build the projects page”\? This stops 2 pieces of work: Helper's research and a hand-off\. Finished work, reports and files are kept\. Keep running Stop Open the chat/);
  assert.match(c, /<button type="button" class="tv-btn tv-danger" data-tv-stop-go="s6">Stop<\/button>/);
  assert.match(c, /<button type="button" class="tv-btn tv-keepgoing" data-tv-stop-no="s6">Keep running<\/button>/);
  assert.ok(c.indexOf('data-tv-stop-no') < c.indexOf('data-tv-stop-go'), 'the safe button comes first in the DOM');
  assert.doesNotMatch(c, /data-tv-stop="s6"/, 'the Stop… button gives way to the confirm');
  const busy = opened(p, { stopping: { s6: true } });
  assert.match(busy, /<button type="button" class="tv-btn tv-stopbtn" disabled aria-busy="true">Stopping…<\/button>/);
  const bad = opened(p, { stopError: { s6: 'This project is stopped already.' } });
  assert.match(bad, /<p class="tv-stoperr" role="alert">This project is stopped already\.<\/p>/);
  assert.match(bad, /data-tv-stop="s6"/, 'and it can be tried again');
  assert.equal(T.WORDS.stop.ask, 'Stop “{title}”?');
});

test('pressing Stop… opens the confirm, Keep running closes it, Stop posts { id } with the page\'s credentials, then refreshes; a refusal shows the server\'s words', async () => {
  const p = proj({ id: 's7', title: 'Build it', stop: stopCan });
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(k, f) { this.handlers[k] = f; }, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0 };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null, addEventListener() {}, removeEventListener() {} };
  const posts = [];
  let refuse = true;
  global.fetch = async (url, o) => {
    if (url === '/api/tasks/stop') {
      posts.push([url, o]);
      return refuse ? { ok: false, json: async () => ({ error: 'A piece cannot be stopped from here.' }) } : { ok: true, json: async () => ({ ok: true, stopped: [{ id: 'x', kind: 'job' }], failed: [] }) };
    }
    return { ok: true, json: async () => view([p]) };
  };
  const realSet = global.setInterval; global.setInterval = () => 1;
  const press = (attr, id) => box.handlers.click({ target: { closest: () => ({ hasAttribute: (k) => k === attr, getAttribute: (k) => (k === attr ? id : null) }) } });
  const tick = () => new Promise((r) => setTimeout(r, 5));
  try {
    T.open(box, {});
    await tick();
    T._state.open['s7'] = true; T._state.html = ''; T._state.box.innerHTML = '';
    press('data-tv-stop', 's7');
    assert.match(box.innerHTML, /Stop “Build it”\?/);
    press('data-tv-stop-no', 's7');
    assert.doesNotMatch(box.innerHTML, /Stop “Build it”\?/);
    assert.equal(posts.length, 0, 'Keep running posts nothing');
    press('data-tv-stop', 's7');
    press('data-tv-stop-go', 's7');
    assert.match(box.innerHTML, /Stopping…/, 'busy at once');
    await tick(); await tick();
    assert.equal(posts.length, 1);
    assert.equal(posts[0][1].method, 'POST');
    assert.equal(posts[0][1].credentials, 'include');
    assert.deepEqual(JSON.parse(posts[0][1].body), { id: 's7' });
    assert.match(box.innerHTML, /A piece cannot be stopped from here\./, 'the server\'s words');
    refuse = false;
    press('data-tv-stop', 's7'); press('data-tv-stop-go', 's7');
    await tick(); await tick();
    assert.equal(posts.length, 2);
    assert.doesNotMatch(box.innerHTML, /tv-stoperr/, 'a success leaves no error');
  } finally { T.close(); global.setInterval = realSet; delete global.document; delete global.fetch; }
});

// ── old server ──
test('an answer without v: 3 shows "Restart your Maestro to see the new Tasks view." and the v2 rows (title, agent, state); never an empty screen', () => {
  const v2 = { ok: true, v: 2, now: NOW, dayStart: DAY, rows: [{ id: 'r1', title: 'Fix the printer', agent: { name: 'lead', display: 'Lead' }, state: 'working', children: [] },
    { id: 'r2', title: 'Old report', agent: { name: 'helper', display: 'Helper' }, state: 'done', children: [] }],
    comingUp: [{ id: 'c1', agent: { name: 'lead', display: 'Lead' }, title: 'Nightly backup', dueAt: at(23, 0), source: 'scheduled' }] };
  const h = T.render(v2, { isAdmin: () => true });   // the line for an administrator (a member reads other words: ui-tasks-small-things)
  const t = text(h);
  assert.match(t, /Restart your Maestro to see the new Tasks view\./);
  assert.match(t, /Fix the printer ⏳ Working Lead/);
  assert.match(t, /Old report ✓ Done Helper/);
  assert.match(t, /Nightly backup ◷ Queued Lead · due 11:00 PM/);
  assert.doesNotMatch(h, /tv-sec|Working now/, 'no v3 sections');
  assert.match(text(T.render({ ok: true, now: NOW }, { isAdmin: () => true })), /Restart your Maestro to see the new Tasks view\./, 'no lists at all: still the line');
  assert.match(text(T.render({ ok: true, v: 3, now: NOW, projects: 'x' }, { isAdmin: () => true })), /Restart your Maestro/, 'projects not an array');
  assert.doesNotMatch(T.render(view([]), {}), /Restart your Maestro/, 'a v3 answer is never told to restart');
  assert.equal(T.WORDS.oldServer, 'Restart your Maestro to see the new Tasks view.');
});

test('load() hands an answer without v: 3 to render (a 200 is not "could not load"); a failed request is still null', async () => {
  global.fetch = async () => ({ ok: true, json: async () => ({ ok: true, v: 2, rows: [], comingUp: [] }) });
  try { assert.equal((await T.load()).v, 2); } finally { delete global.fetch; }
  global.fetch = async () => ({ ok: false });
  try { assert.equal(await T.load(), null); } finally { delete global.fetch; }
});

// ── counts ──
test('the counts helper gives the summary line\'s numbers; the sidebar link words are the summary\'s own', () => {
  const w = (id) => proj({ id, state: 'waiting_you', waitingSince: NOW - MIN });
  const d = view([w('w1'), w('w2'), proj({ id: 'k1' }), proj({ id: 'k2' }), proj({ id: 'k3' }), proj({ id: 'q1', state: 'queued' }),
    proj({ id: 'd1', state: 'done', endedAt: at(6, 0) })]);
  assert.deepEqual(T.counts(d), { waiting: 2, working: 3, queued: 1, today: 1 });
  assert.equal(T.linkWords(d), 'Tasks: 2 waiting for you · 3 working →');
  assert.equal(T.linkWords(view([proj({ id: 'k9' })])), 'Tasks: 1 working →');
  assert.equal(T.linkWords(view([])), 'Tasks →');
  assert.equal(T.counts({ ok: true, v: 2, rows: [] }), null, 'an old answer has no counts');
  assert.equal(T.linkWords(null), 'Tasks →');
  // the panel's summary line says the same words
  const t = text(T.render(d, {}));
  assert.match(t, /2 waiting for you/); assert.match(t, /3 working/);
  // listeners get each answer the panel fetches (the sidebar link repaints from them)
  const seen = []; const off = T.onData((j) => seen.push(j)); off();
  assert.equal(typeof off, 'function');
});

test('the pages: the sidebar link and the phone chip use linkWords from the same answer; the busy-agents chip says what it counts', () => {
  const app = read('app.js'), mjs = read('mobile.js'), index = read('index.html'), mobile = read('mobile.html');
  assert.match(app, /b\.textContent = TasksView\.linkWords\(data\)/);
  assert.match(app, /TasksView\.onData\(paintTasksLink\)/);
  assert.match(mjs, /b\.textContent = TasksView\.linkWords\(data\)/);
  assert.match(app, /TasksView\.onChanged\(\); tasksLinkSoon\(\)/);
  assert.match(index, /#agents-working \+ #agents-tasks\.counted \{ display: block;/, 'the link has its own line, not on the chip');
  assert.match(index, /id="agents-working"[^>]*title="Agents busy right now \(this counts agents, not the projects in Tasks\)/);
  assert.match(mobile, /#chip-tasks\.counted \{ display: block; \}/);
});

// ── the chat tab at 1280 px, the phone's Simple pill ──
test('desktop with the Tasks panel docked: a chat tab keeps its text name, cut with "…", never the icon alone', () => {
  const index = read('index.html');
  const m = /@media \(min-width: 900px\) \{\s*(html\.tasks-docked \.main-header-top \{[\s\S]*?)\n    \}/.exec(index);
  assert.ok(m, 'the docked header block exists');
  assert.match(m[1], /\.chat-tab \.name \{[^}]*text-overflow: ellipsis[^}]*\}/);
  assert.match(m[1], /\.chat-tab \.name \{ flex: 1 1 auto; min-width: 5ch; \}/, 'the name keeps room for a few characters, so it is never squeezed to nothing');
  assert.match(m[1], /\.active-chats \{ flex: 1 1 160px; \}/, 'the tab list keeps a basis, the controls wrap under it');
  // nothing hides the tab's name at any width
  assert.doesNotMatch(index, /\.chat-tab \.name\s*\{[^}]*display:\s*none/);
});

test('phone Simple: the "Talking to" pill is not drawn while the Tasks screen shows (the class on-tasks is set by show())', () => {
  const mobile = read('mobile.html'), mjs = read('mobile.js');
  assert.match(mobile, /html\.mm-simple\.on-tasks #simple-top \.st-pill \{ display: none; \}/);
  assert.match(mjs, /document\.documentElement\.classList\.toggle\('on-tasks', name === 'tasks'\)/);
  const css = mobile.indexOf('html.mm-simple.on-tasks #simple-top .st-pill');
  assert.ok(css > mobile.indexOf('html.mm-simple .st-pill {'), 'after the pill\'s own rule, so it wins');
});

test('every new word is in the WORDS table; no variation selector', () => {
  for (const k of ['button', 'ask', 'keeps', 'go', 'keep', 'busy', 'failed']) assert.equal(typeof T.WORDS.stop[k], 'string', k);
  assert.equal(T.WORDS.stop.button, 'Stop…');
  assert.equal(T.WORDS.stop.keeps, 'Finished work, reports and files are kept.');
  assert.equal(T.WORDS.stop.go, 'Stop');
  assert.equal(T.WORDS.stop.keep, 'Keep running');
  assert.equal(T.WORDS.stop.busy, 'Stopping…');
  const body = SRC.slice(SRC.indexOf('function fmtTime'));
  assert.doesNotMatch(body, /'Keep running'|'Stopping…'|'Stopping:'|half a minute|Finished work, reports/, 'the words are not repeated outside the table');
  assert.ok(!SRC.includes(String.fromCharCode(0xfe0f)));
});

test('Stop gives up after 30 s: a fetch that never answers ends the busy state and shows the failed words', async () => {
  assert.match(SRC, /AbortController/);
  const p = proj({ id: 's9', title: 'Build it', stop: stopCan });
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(k, f) { this.handlers[k] = f; }, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0 };
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null, addEventListener() {}, removeEventListener() {} };
  global.fetch = (url) => (url === '/api/tasks/stop' ? new Promise(() => {}) : Promise.resolve({ ok: true, json: async () => view([p]) }));
  const realSet = global.setInterval, realTimeout = global.setTimeout;
  global.setInterval = () => 1;
  let stopTimer = null;
  global.setTimeout = (f, ms, ...a) => { if (ms === 30000) { stopTimer = f; return 99; } return realTimeout(f, ms, ...a); };
  const press = (attr, id) => box.handlers.click({ target: { closest: () => ({ hasAttribute: (k) => k === attr, getAttribute: (k) => (k === attr ? id : null) }) } });
  const tick = () => new Promise((r) => realTimeout(r, 5));
  try {
    T.open(box, {});
    await tick();
    T._state.open['s9'] = true; T._state.html = ''; T._state.box.innerHTML = '';
    press('data-tv-stop', 's9'); press('data-tv-stop-go', 's9');
    assert.match(box.innerHTML, /Stopping…/);
    assert.equal(typeof stopTimer, 'function', 'a 30 s timer was set');
    stopTimer();
    await tick(); await tick();
    assert.doesNotMatch(box.innerHTML, /Stopping…/);
    assert.ok(box.innerHTML.includes(T.WORDS.stop.failed), 'the failed words show');
  } finally { T.close(); global.setInterval = realSet; global.setTimeout = realTimeout; delete global.document; delete global.fetch; }
});
