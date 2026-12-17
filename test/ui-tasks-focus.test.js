'use strict';
// TasksView focus: open(box, { focus }) and TasksView.focus(id) open the project row (or the project holding a hand-off), its section
// if folded (not remembered), scroll it to the middle and outline it (tv-focus) for about 2 s. A fake box stands in for the DOM.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-tasks.js'), 'utf8');
const at = (h, m, day = 29) => new Date(2026, 10, day, h, m).getTime();
const NOW = at(7, 0);
const DAY = at(0, 0);
const LEAD = { name: 'lead', display: 'Lead', icon: null };
let n = 0;
const item = (o = {}) => ({ id: 'it' + (++n), kind: 'Task', agent: { name: 'helper', display: 'Helper', icon: null }, state: 'working', title: 'Piece', line: '', lineAt: NOW, endedAt: null, dueAt: null, resumed: 0, ...o });
const proj = (o = {}) => ({ id: 'pj-' + (++n), title: 'Plan', what: '', lead: LEAD, helping: 0, state: 'working', line: { label: 'Now:', text: 'x' }, lineAt: NOW, eta: null,
  waitingSince: null, startedAt: at(5, 0), endedAt: null, person: null, who: ['Lead'], link: null, work: [], ...o });
const done = (o = {}) => proj({ state: 'done', line: { label: 'Result:', text: 'ok' }, endedAt: at(6, 0), link: null, ...o });
const view = (projects) => ({ ok: true, v: 3, now: NOW, dayStart: DAY, projects, housekeeping: [] });

// a fake box: innerHTML is searched for the wanted row; querySelector hands back one recording element per selector
function harness(data, opts, stored) {
  const els = {};
  const timers = [];
  const el = (sel) => els[sel] || (els[sel] = { classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); } }, scrolled: [], scrollIntoView(o) { this.scrolled.push(o); } });
  const box = { isConnected: true, classList: { add() {} }, handlers: {}, addEventListener(k, f) { this.handlers[k] = f; }, removeEventListener() {}, contains: () => true,
    parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0,
    querySelector(sel) { const m = /^\[(data-[\w-]+="[^"]+")\]$/.exec(sel); return m && box.innerHTML.includes(m[1]) ? el(sel) : null; } };
  global.document = { hidden: false, getElementById: () => null, head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null, addEventListener() {}, removeEventListener() {} };
  const store = { ...(stored || {}) };
  global.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } };
  global.fetch = async () => ({ ok: true, json: async () => data });
  const real = { si: global.setInterval, st: global.setTimeout, ct: global.clearTimeout };
  global.setInterval = () => 1;
  global.setTimeout = (fn, ms) => { if (ms === 2000) { timers.push(fn); return 98; } return real.st(fn, ms); };
  global.clearTimeout = (h) => { if (h !== 98) real.ct(h); };
  T.open(box, opts || {});
  return { box, els, el, timers, store, end() { T.close(); global.setInterval = real.si; global.setTimeout = real.st; global.clearTimeout = real.ct; delete global.document; delete global.fetch; delete global.localStorage; } };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('focus on a project row: opened, scrolled to the middle, outlined for 2 s, then plain', async () => {
  const h = harness(view([proj({ id: 'a1' }), proj({ id: 'a2', what: 'Second one' })]), { focus: 'a2' });
  try {
    await tick();
    assert.match(h.box.innerHTML, /data-tv-row="a2"/);
    assert.match(h.box.innerHTML, /id="tv-b-a2"/, 'the row is open (its details are drawn)');
    assert.doesNotMatch(h.box.innerHTML, /id="tv-b-a1"/, 'the other row stays folded');
    const e = h.els['[data-tv-row="a2"]'];
    assert.ok(e, 'the row was looked up');
    assert.ok(e.classList.set.has('tv-focus'));
    assert.equal(e.scrolled.length, 1);
    assert.equal(e.scrolled[0].block, 'center');
    assert.equal(h.timers.length, 1, 'one 2 s timer');
    h.timers[0]();
    assert.ok(!e.classList.set.has('tv-focus'), 'the outline goes after about 2 s');
  } finally { h.end(); }
});

test('focus opens a folded section but does not save that to the remembered sections', async () => {
  const data = view([proj({ id: 'w1' }), done({ id: 'old1', endedAt: at(0, 0, 10) }), done({ id: 'old2', endedAt: at(0, 0, 9) })]);
  const h = harness(data, { focus: 'old2', viewerKey: 'sam' });
  try {
    await tick();
    assert.match(h.box.innerHTML, /data-tv-row="old2"/, 'the Earlier section is open and shows the row');
    assert.ok(h.els['[data-tv-row="old2"]'].classList.set.has('tv-focus'));
    assert.equal(h.store['tasks-view-sections:sam'], undefined, 'nothing remembered by the focus');
    // a press of the person's own on another section saves; the focus-opened one is still left out
    const btn = { hasAttribute: (k) => k === 'data-tv', getAttribute: (k) => (k === 'data-tv' ? 'sec:working' : null) };
    h.box.handlers.click({ target: { closest: () => btn } });
    const saved = JSON.parse(h.store['tasks-view-sections:sam']);
    assert.equal(saved['sec:working'], false);
    assert.ok(!('sec:earlier' in saved), 'the section opened by the focus is not remembered');
  } finally { h.end(); }
});

test('a hand-off inside another: the parent is opened and its work list shows it', async () => {
  const kid = item({ id: 'ho-7', title: 'Check quotes' });
  const h = harness(view([proj({ id: 'p9', work: [kid] })]), { focus: 'ho-7' });
  try {
    await tick();
    assert.match(h.box.innerHTML, /id="tv-b-p9"/, 'the parent is open');
    assert.match(h.box.innerHTML, /data-key="w:ho-7"/, 'its work list is open with the child');
    assert.ok(h.els['[data-key="w:ho-7"]'].classList.set.has('tv-focus'));
  } finally { h.end(); }
});

test('an id that is not in the list: nothing happens, and the focus is dropped after the first full draw', async () => {
  const h = harness(view([proj({ id: 'a1' })]), { focus: 'ghost' });
  try {
    await tick();
    assert.doesNotMatch(h.box.innerHTML, /id="tv-b-a1"/);
    assert.equal(Object.keys(h.els).length, 0, 'nothing looked up, scrolled or outlined');
    assert.equal(h.timers.length, 0);
    assert.equal(T._state.focus, null, 'dropped');
  } finally { h.end(); }
});

test('TasksView.focus(id) on a view that is already open', async () => {
  const h = harness(view([proj({ id: 'a1' }), proj({ id: 'a2' })]), {});
  try {
    await tick();
    assert.doesNotMatch(h.box.innerHTML, /id="tv-b-a2"/);
    T.focus('a2');
    assert.match(h.box.innerHTML, /id="tv-b-a2"/);
    assert.ok(h.els['[data-tv-row="a2"]'].classList.set.has('tv-focus'));
    T.focus('');   // no id: nothing
    T.close();
    T.focus('a1');   // closed: nothing, no throw
  } finally { h.end(); }
});

test('the source: tv-focus outline in the injected CSS, reduced motion calms the scroll, API exported', () => {
  assert.match(T.CSS, /\.tv-row\.tv-focus[^{]*\{[^}]*outline:/);
  assert.match(T.CSS, /prefers-reduced-motion: reduce\) \{ \.tv-row\.tv-focus/);
  assert.match(SRC, /prefers-reduced-motion: reduce\)'\)\.matches/);
  assert.match(SRC, /behavior: calm \? 'auto' : 'smooth'/);
  assert.match(SRC, /block: 'center'/);
  assert.equal(typeof T.focus, 'function');
});
