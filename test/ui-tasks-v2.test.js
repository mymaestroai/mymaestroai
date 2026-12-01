'use strict';
// The Tasks view (lib/ui-tasks.js): the parts kept from version 2 — the keyed in-place update, section memory per person, and the
// chip colours the pages set for Simple and Simple light. The v2 grouping, row anatomy and words are replaced by projects (v3):
// see test/ui-tasks-projects.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../lib/ui-tasks');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-tasks.js'), 'utf8');
const at = (h, m, day = 29) => new Date(2026, 10, day, h, m).getTime();
const NOW = at(15, 31);
const view = (projects) => ({ ok: true, v: 3, now: NOW, dayStart: at(0, 0), projects, housekeeping: [] });
const done = (id) => ({ id, title: 'Done thing', lead: { name: 'lead', display: 'Lead', icon: null }, state: 'done', line: { label: 'Result:', text: 'Done.' },
  endedAt: at(15, 0), startedAt: at(14, 0), work: [], who: ['Lead'], link: null });

function harness(answers) {
  const box = { isConnected: true, classList: { add() {} }, addEventListener() {}, removeEventListener() {}, contains: () => true, parentElement: null, innerHTML: '', firstChild: null, scrollTop: 0 };
  let i = 0;
  global.document = { hidden: false, getElementById: () => ({}), head: { appendChild() {} }, createElement: () => ({}), documentElement: {}, activeElement: null, addEventListener() {}, removeEventListener() {} };
  global.fetch = async () => ({ ok: true, json: async () => answers[Math.min(i++, answers.length - 1)] });
  const realSet = global.setInterval;
  global.setInterval = () => 1;
  const done_ = () => { T.close(); global.setInterval = realSet; delete global.document; delete global.fetch; };
  return { box, done: done_ };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('in-place update: rows keyed by id keep their nodes; only changed text is touched', () => {
  // a tiny DOM: enough for morphKids (elements with attributes and children, text nodes)
  class Node_ {
    constructor(type, name, value) { this.nodeType = type; this.nodeName = name; this.nodeValue = value; this.childNodes = []; this.attrs = new Map(); }
    get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    removeAttribute(k) { this.attrs.delete(k); }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    insertBefore(n, ref) { const i = this.childNodes.indexOf(n); if (i >= 0) this.childNodes.splice(i, 1); const j = ref ? this.childNodes.indexOf(ref) : -1; if (j < 0) this.childNodes.push(n); else this.childNodes.splice(j, 0, n); return n; }
    removeChild(n) { this.childNodes.splice(this.childNodes.indexOf(n), 1); return n; }
    cloneNode() { const c = new Node_(this.nodeType, this.nodeName, this.nodeValue); for (const [k, v] of this.attrs) c.attrs.set(k, v); c.childNodes = this.childNodes.map((x) => x.cloneNode(true)); return c; }
  }
  const el = (name, attrs, ...kids) => { const e = new Node_(1, name); for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v); e.childNodes = kids; return e; };
  const tx = (s) => new Node_(3, '#text', s);
  const li = (id, line) => el('LI', { 'data-key': id, class: 'tv-row' }, el('DIV', { class: 'tv-l3' }, tx(line)));
  const drawn = el('UL', {}, li('a', 'Step one'), li('b', 'Reading'));
  const nodeA = drawn.childNodes[0], nodeB = drawn.childNodes[1], textA = nodeA.childNodes[0].childNodes[0];
  T._morph(drawn, el('UL', {}, li('a', 'Step two'), li('b', 'Reading')));
  assert.equal(drawn.childNodes[0], nodeA, 'same row node');
  assert.equal(nodeA.childNodes[0].childNodes[0], textA, 'same text node');
  assert.equal(textA.nodeValue, 'Step two');
  T._morph(drawn, el('UL', {}, li('b', 'Reading'), li('c', 'New'), li('a', 'Step two')));
  assert.deepEqual(drawn.childNodes.map((x) => x.getAttribute('data-key')), ['b', 'c', 'a']);
  assert.equal(drawn.childNodes[0], nodeB, 'b moved, not rebuilt');
  assert.equal(drawn.childNodes[2], nodeA);
  T._morph(drawn, el('UL', {}, li('a', 'Step two')));
  assert.deepEqual(drawn.childNodes.map((x) => x.getAttribute('data-key')), ['a']);
});

test('section open state is remembered per person on this device', async () => {
  const store = {};
  global.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  const { box, done: end } = harness([view([done('z'), { ...done('old'), endedAt: at(10, 0, 27) }])]);
  try {
    store['tasks-view-sections:pat'] = JSON.stringify({ 'sec:earlier': true });
    T.open(box, { viewerKey: () => 'pat' });
    await tick();
    assert.match(box.innerHTML, /data-tv="sec:earlier" aria-expanded="true"/);
    T.open(box, { viewerKey: 'sam' });
    await tick();
    assert.match(box.innerHTML, /data-tv="sec:earlier" aria-expanded="false"/, 'another person: the default');
  } finally { end(); delete global.localStorage; }
  assert.match(SRC, /localStorage\.setItem\(memKey\(\)/);
});

test('the pages set the light and Simple chip colours from the note; the view reads them first', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const page of ['index.html', 'mobile.html']) {
    const h = read(page);
    // in Simple's own variable blocks (the looks-vars tests allow colour literals only there)
    const dark = /\n\s*html\.mm-simple \{([^}]*)\}/.exec(h);
    assert.ok(dark, page + ': the Simple block');
    assert.match(dark[1], /--tasks-wait-fg: #c3b3f0; --tasks-wait-bg: rgba\(139,111,214,\.18\);/, page + ': Simple dark waiting colour');
    const light = /\n\s*html\.mm-simple\.mm-light \{([^}]*)\}/.exec(h);
    assert.ok(light, page + ': the Simple light block');
    for (const v of ['--tasks-work-fg: #8a5a00', '--tasks-work-bg: rgba(245,166,35,.20)', '--tasks-wait-fg: #5b46a8', '--tasks-wait-bg: rgba(139,111,214,.16)', '--tasks-idle-fg: #55544c',
      '--tasks-idle-bg: rgba(85,84,76,.10)', '--tasks-done-fg: #0a7d5a', '--tasks-done-bg: rgba(0,211,149,.14)', '--tasks-fail-fg: #c62828', '--tasks-fail-bg: rgba(255,76,76,.12)']) {
      assert.ok(light[1].includes(v), page + ': ' + v);
    }
  }
  // dark: the theme variables the note names, then its literal values
  assert.match(T.CSS, /--tv-work-fg: var\(--tasks-work-fg, var\(--warning\)\); --tv-work-bg: var\(--tasks-work-bg, var\(--working-chip-bg/);
  assert.match(T.CSS, /--tv-wait-fg: var\(--tasks-wait-fg, #8fb4ff\); --tv-wait-bg: var\(--tasks-wait-bg, rgba\(61,123,255,\.18\)\)/);
  assert.match(T.CSS, /--tv-done-fg: var\(--tasks-done-fg, var\(--success\)\)/);
  assert.match(T.CSS, /--tv-idle-fg: var\(--tasks-idle-fg, var\(--text-dim\)\)/);
  assert.match(T.CSS, /--tv-fail-fg: var\(--tasks-fail-fg, #ff7b7b\); --tv-fail-bg: var\(--tasks-fail-bg, rgba\(255,76,76,\.16\)\)/);
  assert.match(T.CSS, /\.tv-chip \{[^}]*white-space: nowrap/, 'the chip is never cut');
  assert.match(T.CSS, /\.tv-agent \{[^}]*text-overflow: ellipsis/, 'the name is what gets cut');
});
