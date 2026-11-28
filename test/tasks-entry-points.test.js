'use strict';
// Where the Tasks view opens from, besides the Tasks button: a button next to the sidebar's "working" chip, "See all tasks" in the
// "Working on" panel, and a Tasks button in Simple's top bar (desktop and phone). Source checks, like test/ui-tasks.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('../lib/ui-hand-off-card');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const index = read('index.html'), mobile = read('mobile.html'), app = read('app.js'), mjs = read('mobile.js');
const LABEL = 'Open Tasks: what your agents are working on';

test('desktop: a button beside the "agents working" chip opens the Tasks panel; the chip keeps its filter', () => {
  assert.match(index, /<button[^>]*id="agents-tasks"[^>]*aria-label="Open Tasks: what your agents are working on"[^>]*onclick="openTasksPanel\(\)"/);
  assert.match(index, /id="agents-working"[^>]*onclick="toggleBusyFilter\(\)"/);
  assert.match(index, /#agents-tasks\s*\{[^}]*min-height:\s*36px/);
  assert.match(index, /html\.mm-simple #agents-tasks/, 'hidden in Simple with the chip it sits beside');
});

test('phone: a button beside the working chips opens the Tasks screen; both chips keep their own taps', () => {
  assert.match(mobile, /<button[^>]*id="chip-tasks"[^>]*aria-label="Open Tasks: what your agents are working on"/);
  assert.match(mobile, /#chip-tasks\s*\{[^}]*min-height:\s*44px/);
  assert.match(mobile, /html\.mm-simple[^{]*#chip-tasks/, 'hidden in Simple with the chips');
  assert.match(mjs, /\$\('chip-tasks'\)\?\.addEventListener\('click', \(\) => navigate\('tasks'\)\)/);
  assert.match(mjs, /\$\('working-chip'\)\.addEventListener\('click', \(\) => \{ workingFilter/);
  assert.match(mjs, /\$\('bg-chip'\)\?\.addEventListener\('click'/);
});

test('the chip button shows only while a chip does (CSS siblings, desktop and phone)', () => {
  assert.match(index, /#agents-working\.on \+ #agents-tasks, #agents-working\.bg-on \+ #agents-tasks \{ display: inline-block; \}/);
  assert.match(mobile, /#working-chip\.on ~ #chip-tasks, #bg-chip\.on ~ #chip-tasks \{ display: block; \}/);
});

test('Simple desktop: the top-right bar has a Tasks button (label Tasks, aria-label, 36 px) that opens the Tasks panel', () => {
  assert.match(app, /className = 'simple-tasks-btn'/);
  assert.match(app, /simple-tasks-btn[\s\S]{0,400}openTasksPanel\(\)/);
  assert.match(app, /setAttribute\('aria-label', '[^']*Tasks[^']*'\)/);
  assert.match(index, /html\.mm-simple \.simple-tasks-btn\s*\{[^}]*min-height:\s*36px/);
});

test('Simple phone: the top bar has a Tasks button (44 px) that opens the Tasks screen, ahead of the avatar', () => {
  const m = /<button[^>]*class="simple-tasks-btn"[^>]*>/.exec(mjs);
  assert.ok(m, 'the button is in simpleTopEnsure');
  assert.match(m[0], /aria-label="Tasks"/);
  assert.match(mjs, /simple-tasks-btn'\)\.addEventListener\('click', \(\) => navigate\('tasks'\)\)/);
  assert.ok(mjs.indexOf('class="simple-tasks-btn"') < mjs.indexOf('id="simple-avatar"'));
  assert.match(mobile, /html\.mm-simple \.simple-tasks-btn\s*\{[^}]*min-height:\s*44px/);
  assert.match(mobile, /html\.mm-simple #simple-top \.simple-tasks-btn \{ order: \d+; \}/);
});

test('Simple phone: the bar is one row at 320 px (the word stays; the theme button moves into Settings below 390 px)', () => {
  assert.match(mobile, /@media \(max-width: 389px\) \{ html\.mm-simple #simple-top \.simple-theme-btn \{ display: none; \} \}/);
  assert.match(mobile, /@media \(min-width: 390px\) and \(max-width: 439px\)[^{]*\{[^}]*\.simple-tasks-btn \.stk-lab \{ display: none; \}/);
});

test('the Settings rows stay', () => {
  assert.match(app, /data-act="tasks"/);
  assert.match(mjs, /\$\('menu-tasks'\)\?\.addEventListener/);
  assert.match(mjs, /\$\('ss-tasks'\)\?\.addEventListener/);
});

// ── "Working on" panel: See all tasks ──
function fakeDoc() {
  const doc = {
    createElement(tag) {
      const e = { tag, className: '', children: [], hidden: false, attrs: {}, handlers: {}, ownerDocument: doc, get firstChild() { return this.children[0] || null; },
        appendChild(c) { this.children.push(c); return c; }, removeChild(c) { this.children.splice(this.children.indexOf(c), 1); return c; },
        setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
        addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); },
        click() { for (const fn of this.handlers.click || []) fn({ target: this }); },
        classList: { add() {}, remove() {}, contains: () => false } };
      return e;
    },
    createTextNode(text) { return { text: String(text) }; },
  };
  return doc;
}
const textOf = (n) => (n.text !== undefined ? n.text : n.children.map(textOf).join(''));
const find = (n, cls) => (n.className && n.className.split(' ').includes(cls) ? [n] : []).concat(...(n.children || []).map((c) => find(c, cls)));
const ANSWER = () => ({ handOffs: [], jobs: [{ id: 'j1', name: 'Nightly sync', startedAt: new Date().toISOString(), status: 'running' }], jobCount: 1, workers: [] });

test('panel: "See all tasks →" ends the expanded list when an opener exists, and calls it', () => {
  const box = fakeDoc().createElement('div');
  let opened = 0;
  H.renderPanel(box, ANSWER(), { expanded: true, openTasks: () => { opened++; } });
  const b = find(box, 'wo-all');
  assert.equal(b.length, 1);
  assert.equal(b[0].tag, 'button');
  assert.equal(textOf(b[0]), 'See all tasks →');
  assert.equal(b[0].getAttribute('type'), 'button');
  const list = find(box, 'ho-list')[0];
  assert.equal(list.children[list.children.length - 1], b[0], 'last in the list');
  b[0].click();
  assert.equal(opened, 1);
});

test('panel: the page-wide openers are used (desktop openTasksPanel first, else the phone navigate)', () => {
  const g = globalThis; const keep = { o: g.openTasksPanel, n: g.navigate };
  try {
    const calls = [];
    g.navigate = (n) => calls.push('nav:' + n);
    let box = fakeDoc().createElement('div');
    H.renderPanel(box, ANSWER(), { expanded: true });
    find(box, 'wo-all')[0].click();
    assert.deepEqual(calls, ['nav:tasks']);
    g.openTasksPanel = () => calls.push('panel');
    box = fakeDoc().createElement('div');
    H.renderPanel(box, ANSWER(), { expanded: true });
    find(box, 'wo-all')[0].click();
    assert.deepEqual(calls, ['nav:tasks', 'panel']);
  } finally { g.openTasksPanel = keep.o; g.navigate = keep.n; if (keep.o === undefined) delete g.openTasksPanel; if (keep.n === undefined) delete g.navigate; }
});

test('panel: no opener, no line', () => {
  const box = fakeDoc().createElement('div');
  H.renderPanel(box, ANSWER(), { expanded: true });
  assert.equal(find(box, 'wo-all').length, 0);
});

test('panel CSS: the line is 36 px on the desktop page and 44 px on the phone page', () => {
  assert.match(index, /\.handoff-cards \.wo-all\s*\{[^}]*min-height:\s*36px/);
  assert.match(mobile, /\.handoff-cards \.wo-all\s*\{[^}]*min-height:\s*44px/);
});

test('words: no hub on screen, no U+FE0F in what this adds', () => {
  for (const s of [LABEL, 'See all tasks →']) assert.ok(!/hub/i.test(s));
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-hand-off-card.js'), 'utf8');
  assert.ok(!src.includes('\uFE0F'));
});
