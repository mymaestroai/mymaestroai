'use strict';
// "The refresh button on the task tab doesn't do anything and new tasks don't show up": hand-offs started in a hub-started turn (a report or
// job notice turn, a scheduled run) record no person; they used to fall into the folded "Other work" while open and vanish once finished.
// An admin now sees every hand-off as a task ("Started by <agent>"); Other work is open by default; Refresh always shows it did something.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tv = require('../lib/tasks-view');
const T = require('../lib/ui-tasks');

const NOW = Date.parse('2026-11-29T10:00:00Z');
const MIN = 60000;
const ho = (id, o) => ({ id, caller: 'maestro', target: 'forge', topic: 'topic ' + id, folder: null, state: 'running', createdAt: NOW - 30 * MIN, startedAt: NOW - 30 * MIN, endedAt: null, ...o });
const deps = (handOffs, over = {}) => ({
  now: () => NOW, handOffs: () => handOffs, jobs: () => [], workers: () => [], scheduled: () => [], research: () => [], turns: () => [],
  canAccessAgent: () => true, display: (n) => (n === 'maestro' ? 'Maestro' : n === 'forge' ? 'Forge' : n),   // the real dep returns the display name readStatus: () => null,
  zoneFor: () => 'UTC', isAdmin: true, ...over,
});
const find = (list, id) => list.find((t) => t.id === id);

test('admin: a hand-off started in a hub-started turn (no person, report_to_owner false) is a task, with who started it', () => {
  const hos = [ho('ho-a', { topic: 'Follow-up from a report turn', reportToOwner: false })];
  const r = tv.buildTasks({ viewer: { key: 'owner', isAdmin: true }, deps: deps(hos) });
  const t = find(r.rows, 'ho-a');
  assert.ok(t, 'listed as a task');
  assert.strictEqual(t.state, 'working');
  assert.strictEqual(t.source, 'started by Maestro');
  assert.strictEqual(t.asker, null);
  assert.strictEqual(t.title, 'Follow-up from a report turn');
});

test('admin: such a hand-off still shows after it ends; one asked by a person keeps its asker', () => {
  const hos = [
    ho('ho-done', { state: 'done', endedAt: NOW - 3 * 60 * MIN }),
    ho('ho-asked', { originPerson: { key: 'owner', name: 'Owner', text: 'do it', at: NOW - 40 * MIN } }),
  ];
  const r = tv.buildTasks({ viewer: { key: 'owner', isAdmin: true }, deps: deps(hos) });
  assert.strictEqual(find(r.rows, 'ho-done').state, 'done');
  assert.strictEqual(find(r.rows, 'ho-done').source, 'started by Maestro');
  assert.deepStrictEqual(find(r.rows, 'ho-asked').asker, { key: 'owner', name: 'Owner' });
  assert.strictEqual(find(r.rows, 'ho-asked').source, 'You asked');
});

test('member: a hand-off with no person never shows its topic', () => {
  const hos = [ho('ho-a', { topic: 'Secret follow-up' })];
  const r = tv.buildTasks({ viewer: { key: 'sam', isAdmin: false }, deps: deps(hos, { isAdmin: false }) });
  assert.ok(!JSON.stringify(r).includes('Secret follow-up'));
  const t = find(r.rows, 'ho-a');
  assert.ok(!t || t.mine === false, 'never their task');
});

test('page: a working project is drawn under Working now, and its details say who is on it', () => {
  // v3 (projects): the page draws { projects } (lib/tasks-view.js buildProjects); a v2 buildTasks answer has no projects to draw
  const p = { id: 'pj-a', title: 'Follow-up', lead: { name: 'lead', display: 'Lead', icon: null }, state: 'working', line: { label: 'Now:', text: 'Working on it' },
    lineAt: NOW - MIN, startedAt: NOW - 30 * MIN, who: ['Lead', 'Helper'], work: [] };
  const h = T.render({ ok: true, v: 3, now: NOW, projects: [p], housekeeping: [] }, { open: { 'pj-a': true } });
  assert.match(h, /Working now/);
  assert.match(h, /Follow-up/);
  assert.match(h, /Lead \(lead\), Helper/);
});

test('page: Refresh shows "Refreshing…" while it fetches and "Updated just now" after; a failure says so', () => {
  const data = { ok: true, now: NOW, yours: [], other: [] };
  const busy = T.render(data, { busy: true });
  assert.match(busy, /Refreshing…/);
  assert.match(busy, /aria-busy="true" aria-disabled="true"/);
  assert.doesNotMatch(busy, / disabled[ >]/, 'not disabled: the keyboard focus stays on the button');
  assert.match(T.render(data, { justNow: true }), /Updated just now/);
  assert.match(T.render({ ...data, yours: [{ id: 'x', kind: 'hand_off', title: 't', agent: { name: 'a', display: 'A' }, state: 'running', eta: { at: null, late: false }, children: [] }] }, { error: true }), /Could not refresh/);
});

test('page: the list is fetched without a cache, and the button runs the visible refresh', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-tasks.js'), 'utf8');
  assert.match(src, /fetch\('\/api\/tasks', \{ credentials: 'include', cache: 'no-store' \}\)/);
  assert.match(src, /hasAttribute\('data-tv-refresh'\)\) \{ manualRefresh\(\); return; \}/);
});
