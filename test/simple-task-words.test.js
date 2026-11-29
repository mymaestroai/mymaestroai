'use strict';
// Simple mode names the task: the busy line (chatViewTaskBusyText), the run line (chatViewTaskRunText), the hand-off target
// (chatViewRunTarget) and the server's titles / hand-off ids on a hidden_run's kinds (lib/chat-history.js withRuns).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const V = require('../lib/ui-chat-view');
const { historyPage } = require('../lib/chat-history');

const nameOf = (n) => ({ beacon: 'Beacon', forge: 'Forge' }[n] || '');
const none = { rowsBefore: () => [], forOwnerTurns: () => new Set(), lastMarkTs: () => null };

test('busy line: a title with a sender, without one, and nothing to name', () => {
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'hand_off', from: 'beacon', label: 'Weekly household plan' }, nameOf), 'Working on “Weekly household plan” for Beacon');
  assert.strictEqual(V.chatViewTaskBusyText({ label: 'Weekly household plan' }, nameOf), 'Working on “Weekly household plan”');
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'hand_off', from: 'zed', label: 'Plan' }, nameOf), 'Working on “Plan” for zed', 'an unknown name is shown as given');
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'hand_off', from: 'forge', label: 'Hand-off from forge: Weekly household plan' }, nameOf), 'Working on “Weekly household plan” for Forge', "the hub's hand-off label gives its topic");
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'schedule', from: 'Morning brief' }, nameOf), 'Working on “Morning brief”', 'a scheduled task carries its label as from');
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'hand_off', from: 'beacon' }, nameOf), null);
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'hand_off', from: 'beacon', label: 'Hand-off done: Plan' }, nameOf), null, 'a report is not the work');
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'hand_off_report', from: 'beacon', label: 'x' }, nameOf), null);
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'task', from: 'hub', label: 'context compression' }, nameOf), null, 'a hub-internal turn names no task');
  assert.strictEqual(V.chatViewTaskBusyText(null, nameOf), null);
  assert.strictEqual(V.chatViewTaskBusyText({ label: '   ' }, nameOf), null);
  assert.ok(V.chatViewTaskBusyText({ label: 'x'.repeat(200) }, nameOf).length < 100, 'a long title is cut');
});

test('run line: one, two, many titles; counts; background work; null', () => {
  const T = '11:58–11:59 AM';
  const K = (kinds) => ({ role: 'hidden_run', turns: kinds.reduce((s, k) => s + k.n, 0), kinds });
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'hand_off', from: 'beacon', n: 1, titles: ['Weekly household plan'] }]), nameOf, T), '“Weekly household plan” for Beacon · 11:58–11:59 AM');
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'schedule', from: null, n: 2, titles: ['A'] }]), nameOf, T), '“A” · ' + T, 'no sender: no for');
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'hand_off', from: 'beacon', n: 1, titles: ['A'] }, { kind: 'schedule', from: null, n: 1, titles: ['B'] }]), nameOf, T), '“A” and “B” · ' + T);
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'hand_off', from: 'beacon', n: 3, titles: ['A', 'B', 'C'] }, { kind: 'schedule', from: null, n: 1, titles: ['D'] }]), nameOf, T), '“A”, “B” and 2 more · ' + T);
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'hand_off', from: 'beacon', n: 3, titles: ['A', 'B', 'C'] }]), nameOf, T), '“A”, “B” and 1 more · ' + T);
  // untitled kinds keep the count words; 'other' is never named
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'hand_off', from: 'beacon', n: 1 }]), nameOf, T), '1 task from Beacon · ' + T);
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'consultation', from: 'forge', n: 2 }, { kind: 'other', from: null, n: 3 }]), nameOf, T), '2 consultations from Forge · ' + T);
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'hand_off', from: 'beacon', n: 1, titles: ['A'] }, { kind: 'job_notice', from: null, n: 2 }, { kind: 'other', from: null, n: 1 }]), nameOf, T), '“A” for Beacon, 2 job results · ' + T);
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'other', from: null, n: 4 }]), nameOf, T), 'Background work · ' + T);
  assert.ok(!/update/i.test(V.chatViewTaskRunText(K([{ kind: 'other', from: null, n: 1 }]), nameOf, T)));
  assert.strictEqual(V.chatViewTaskRunText(K([{ kind: 'other', from: null, n: 1 }]), nameOf, ''), 'Background work', 'no time: no dot');
  assert.strictEqual(V.chatViewTaskRunText(K([]), nameOf, T), null);
  assert.strictEqual(V.chatViewTaskRunText(null, nameOf, T), null);
  assert.strictEqual(V.chatViewTaskRunText({ kinds: [{ kind: 'hand_off', n: 0, titles: ['A'] }] }, nameOf, T), null);
});

test('run target: the first hand-off id', () => {
  assert.strictEqual(V.chatViewRunTarget({ kinds: [{ kind: 'schedule', n: 1 }, { kind: 'hand_off', n: 1, handOffs: ['ho-1', 'ho-2'] }] }), 'ho-1');
  assert.strictEqual(V.chatViewRunTarget({ kinds: [{ kind: 'hand_off', n: 1 }] }), null);
  assert.strictEqual(V.chatViewRunTarget(null), null);
});

test('merge keeps the titles and hand-off ids (at most 3, no repeats)', () => {
  const a = { role: 'hidden_run', ts: '2026-07-01T00:00:01Z', last_ts: '2026-07-01T00:00:02Z', turns: 1, kinds: [{ kind: 'hand_off', from: 'beacon', n: 1, titles: ['A'], handOffs: ['ho-1'] }] };
  const b = { role: 'hidden_run', ts: '2026-07-01T00:00:03Z', last_ts: '2026-07-01T00:00:04Z', turns: 3, kinds: [{ kind: 'hand_off', from: 'beacon', n: 3, titles: ['A', 'B', 'C', 'D'], handOffs: ['ho-2'] }, { kind: 'schedule', from: null, n: 1, titles: ['S'] }] };
  const m = V.chatViewMergeRuns([a, b])[0];
  assert.deepStrictEqual(m.kinds[0], { kind: 'hand_off', from: 'beacon', n: 4, titles: ['A', 'B', 'C'], handOffs: ['ho-1', 'ho-2'] });
  assert.deepStrictEqual(m.kinds[1], { kind: 'schedule', from: null, n: 1, titles: ['S'] });
});

test('server: a hand-off turn keeps its topic and id; a schedule its label; at most 3 titles; trimmed to 80', () => {
  let i = 0;
  const ts = () => new Date(Date.parse('2026-07-01T00:00:00Z') + (++i) * 1000).toISOString();
  const handOff = (topic, id, from = 'beacon') => [
    { ts: ts(), role: 'user', content: 'x', origin: { kind: 'hand_off', from, handOff: id, label: `Hand-off from ${from}: ${topic}` } },
    { ts: ts(), role: 'assistant', content: 'ok' }];
  const long = 'L'.repeat(120);
  const log = [...handOff('Weekly household plan', 'ho-aaa'), ...handOff('Weekly household plan', 'ho-aaa'), ...handOff('Two', 'ho-bbb'), ...handOff('Three', 'ho-ccc'), ...handOff('Four', 'ho-ddd'), ...handOff(long, 'ho-eee'),
    { ts: ts(), role: 'user', content: 'y', origin: { kind: 'schedule', from: 'Morning brief', handOff: 'ho-sss' } }, { ts: ts(), role: 'assistant', content: 'ok' },
    { ts: ts(), role: 'user', content: 'z', origin: { kind: 'alert', from: 'monitor', label: 'Disk full' } }, { ts: ts(), role: 'assistant', content: 'ok' },
    { ts: ts(), role: 'user', content: 'w', origin: { kind: 'consultation', from: 'forge', label: 'Not a title' } }, { ts: ts(), role: 'assistant', content: 'ok' }];
  const h = historyPage({ logEntries: log, archive: none, view: 'main', limit: 50 }).history;
  assert.strictEqual(h.length, 1);
  const k = h[0].kinds;
  const ho = k.find(x => x.kind === 'hand_off');
  assert.strictEqual(ho.n, 6);
  assert.deepStrictEqual(ho.titles, ['Weekly household plan', 'Two', 'Three']);
  assert.deepStrictEqual(ho.handOffs, ['ho-aaa', 'ho-bbb', 'ho-ccc']);
  assert.deepStrictEqual(k.find(x => x.kind === 'schedule'), { kind: 'schedule', from: null, n: 1, titles: ['Morning brief'], handOffs: ['ho-sss'], keys: ['ho-sss'] });   // keys is new: the hand-off id
  assert.deepStrictEqual(ho.keys, ['ho-aaa', 'ho-bbb', 'ho-ccc', 'ho-ddd', 'ho-eee'], 'every distinct hand-off is kept (3 titles only), a repeat once');
  assert.deepStrictEqual(k.find(x => x.kind === 'other'), { kind: 'other', from: null, n: 1 }, 'an alert label is not a task title');
  assert.deepStrictEqual(k.find(x => x.kind === 'consultation'), { kind: 'consultation', from: 'forge', n: 1 });
  // the 80-character cut
  const only = historyPage({ logEntries: handOff(long, 'ho-eee'), archive: none, view: 'main', limit: 5 }).history[0].kinds[0];
  assert.strictEqual(only.titles[0].length, 80);
  // existing fields untouched
  assert.deepStrictEqual(Object.keys(k.find(x => x.kind === 'consultation')).sort(), ['from', 'kind', 'n']);
});

test('counting: every distinct task is counted, not only the 3 titles kept; a repeated title is its own task when it has its own id', () => {
  const T = '9:00 AM';
  const K = (...kinds) => ({ role: 'hidden_run', turns: kinds.reduce((s, k) => s + k.n, 0), kinds });
  const W = (run) => V.chatViewTaskRunText(run, nameOf, T);
  // four distinct hand-offs: three titles are kept, the line counts four
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 4, titles: ['A', 'B', 'C'], keys: ['h1', 'h2', 'h3', 'h4'] })), '“A”, “B” and 2 more · ' + T);
  // the same title twice, two different hand-offs: two tasks
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 2, titles: ['A'], keys: ['h1', 'h2'] })), '“A” and 1 more · ' + T);
  // the same hand-off again (one key): one task, named with its sender
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 2, titles: ['A'], keys: ['h1'] })), '“A” for Beacon · ' + T);
  assert.strictEqual(W(K({ kind: 'schedule', from: null, n: 3, titles: ['A'], keys: ['t:A'] })), '“A” · ' + T, 'no sender: no for');
  // two named tasks with two titles
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 2, titles: ['A', 'B'], keys: ['h1', 'h2'] })), '“A” and “B” · ' + T);
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 1, titles: ['A'], keys: ['h1'] }, { kind: 'schedule', from: null, n: 1, titles: ['B'], keys: ['t:B'] })), '“A” and “B” · ' + T);
  // one title, many tasks
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 3, titles: ['A'], keys: ['h1', 'h2', 'h3'] })), '“A” and 2 more · ' + T);
  // two groups: the sum of both groups (3 + 2 = 5 tasks, 2 titles named)
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 3, titles: ['A', 'B', 'C'], keys: ['h1', 'h2', 'h3'] }, { kind: 'hand_off', from: 'forge', n: 2, titles: ['D'], keys: ['h4', 'h5'] })), '“A”, “B” and 3 more · ' + T);
  // one title in two groups (two senders): 2 tasks, so not "for <one sender>"
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 1, titles: ['A'], keys: ['h1'] }, { kind: 'hand_off', from: 'forge', n: 1, titles: ['A'], keys: ['h2'] })), '“A” and 1 more · ' + T);
  // one titled group with a sender next to untitled kinds: the sender stays on the title, the counts follow
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 1, titles: ['A'], keys: ['h1'] }, { kind: 'hand_off', from: 'forge', n: 2 }, { kind: 'job_notice', from: null, n: 2 }, { kind: 'other', from: null, n: 5 })), '“A” for Beacon, 2 tasks from Forge, 2 job results · ' + T);
  // an entry from an older hub (no keys): its titles count, as before
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 3, titles: ['A', 'B', 'C'] })), '“A”, “B” and 1 more · ' + T);
  assert.strictEqual(W(K({ kind: 'hand_off', from: 'beacon', n: 1, titles: ['A'] })), '“A” for Beacon · ' + T);
  // updates are never named; only updates: Background work
  assert.strictEqual(W(K({ kind: 'other', from: null, n: 2, titles: ['X'], keys: ['t:X'] }, { kind: 'schedule', from: null, n: 1, titles: ['S'], keys: ['t:S'] })), '“S” · ' + T);
  assert.strictEqual(W(K({ kind: 'other', from: null, n: 2 })), 'Background work · ' + T);
});

test('counting, live: chatViewRunAdd keeps the distinct task keys, the same words as the server run (4 hand-offs, a repeat, the 100 cap, merge)', () => {
  const T = '9:00 AM';
  const live = { turns: 0, kinds: [] };
  const origin = (title, id) => ({ kind: 'hand_off', from: 'beacon', label: `Hand-off from beacon: ${title}`, handOff: id });
  for (const [t, id] of [['A', 'h1'], ['B', 'h2'], ['C', 'h3'], ['D', 'h4'], ['A', 'h1']]) {
    const o = origin(t, id); const k = V.chatViewRunKindOf(o);
    V.chatViewRunAdd(live, k.kind, k.from, '2026-07-01T00:00:00Z', 't' + id, k);
  }
  const g = live.kinds[0];
  assert.strictEqual(g.n, 5);
  assert.deepStrictEqual(g.titles, ['A', 'B', 'C']);
  assert.deepStrictEqual(g.keys, ['h1', 'h2', 'h3', 'h4'], 'four distinct hand-offs, the repeat once');
  assert.strictEqual(V.chatViewTaskRunText(live, nameOf, T), '“A”, “B” and 2 more · ' + T);
  // the same title with no hand-off id: keyed by the title
  const bare = { turns: 0, kinds: [] };
  for (const t of ['A', 'A', 'B']) { const k = V.chatViewRunKindOf({ kind: 'schedule', from: t }); V.chatViewRunAdd(bare, k.kind, k.from, null, null, k); }
  assert.deepStrictEqual(bare.kinds[0].keys, ['t:A', 't:B']);
  assert.strictEqual(V.chatViewTaskRunText(bare, nameOf, ''), '“A” and “B”');
  // an untitled turn adds no key
  const none2 = V.chatViewRunAdd({ turns: 0, kinds: [] }, 'consultation', 'forge', null, null, V.chatViewRunKindOf({ kind: 'consultation', from: 'forge' }));
  assert.strictEqual(none2.kinds[0].keys, undefined);
  // at most 100 keys
  const many = { turns: 0, kinds: [] };
  for (let i = 0; i < 130; i++) V.chatViewRunAdd(many, 'hand_off', 'beacon', null, null, { title: 'T' + i, handOff: 'h' + i });
  assert.strictEqual(many.kinds[0].keys.length, 100);
  assert.strictEqual(many.kinds[0].n, 130);
  assert.strictEqual(many.kinds[0].titles.length, 3);
  // merge: keys of both pieces, no repeats, capped
  const mk = (keys, n) => ({ role: 'hidden_run', ts: '2026-07-01T00:00:0' + n + 'Z', last_ts: '2026-07-01T00:00:0' + n + 'Z', turns: keys.length, kinds: [{ kind: 'hand_off', from: 'beacon', n: keys.length, titles: ['A'], keys }] });
  const m = V.chatViewMergeRuns([mk(['h1', 'h2'], 1), mk(['h2', 'h3'], 2)])[0];
  assert.deepStrictEqual(m.kinds[0].keys, ['h1', 'h2', 'h3']);
  assert.strictEqual(V.chatViewTaskRunText(m, nameOf, ''), '“A” and 2 more');
  const big = V.chatViewMergeRuns([mk(Array.from({ length: 80 }, (_, i) => 'a' + i), 1), mk(Array.from({ length: 80 }, (_, i) => 'b' + i), 2)])[0];
  assert.strictEqual(big.kinds[0].keys.length, 100);
});

test('counting, server: the reloaded run carries the same keys, and the line reads the same as the live one', () => {
  let i = 0;
  const ts = () => new Date(Date.parse('2026-07-01T00:00:00Z') + (++i) * 1000).toISOString();
  const ho = (topic, id) => [
    { ts: ts(), role: 'user', content: 'x', origin: { kind: 'hand_off', from: 'beacon', handOff: id, label: `Hand-off from beacon: ${topic}` } },
    { ts: ts(), role: 'assistant', content: 'ok' }];
  const log = [...ho('A', 'h1'), ...ho('B', 'h2'), ...ho('C', 'h3'), ...ho('D', 'h4'), ...ho('A', 'h1')];
  const run = historyPage({ logEntries: log, archive: none, view: 'main', limit: 50 }).history[0];
  assert.deepStrictEqual(run.kinds[0].keys, ['h1', 'h2', 'h3', 'h4']);
  assert.strictEqual(V.chatViewTaskRunText(run, nameOf, ''), '“A”, “B” and 2 more');
  // a title with no hand-off id: 't:' + title
  const bare = historyPage({ logEntries: [{ ts: ts(), role: 'user', content: 'x', origin: { kind: 'schedule', from: 'Nightly' } }, { ts: ts(), role: 'assistant', content: 'ok' }], archive: none, view: 'main', limit: 5 }).history[0];
  assert.deepStrictEqual(bare.kinds[0].keys, ['t:Nightly']);
  // 120 distinct hand-offs: the list stops at 100, the count words still read
  let log2 = [];
  for (let n = 0; n < 120; n++) log2 = log2.concat(ho('T' + n, 'z' + n));
  const big = historyPage({ logEntries: log2, archive: none, view: 'main', limit: 400 }).history[0];
  assert.strictEqual(big.kinds[0].keys.length, 100);
  assert.strictEqual(big.kinds[0].n, 120);
});

test('one title rule: chatViewTaskTitle is the title the busy line shows, for every origin', () => {
  const cases = [
    [{ kind: 'hand_off', from: 'beacon', label: 'Hand-off from beacon: Weekly household plan' }, 'Weekly household plan'],
    [{ kind: 'hand_off', from: 'beacon', label: 'Hand-off done: Plan' }, ''],
    [{ kind: 'hand_off_report', from: 'beacon', label: 'x' }, ''],
    [{ kind: 'task', from: 'hub', label: 'context compression' }, ''],
    [{ kind: 'schedule', from: 'Morning brief' }, 'Morning brief'],
    [{ kind: 'schedule', from: 'abc123', by: 'TASKS.md' }, ''],
    [{ kind: 'build_team', from: 'beacon', label: 'Garden shed plan' }, 'Garden shed plan'],
    [{ kind: 'consultation', from: 'forge', label: '  Two\n words  ' }, 'Two words'],
    [{ kind: 'consultation', from: 'forge' }, ''],
    [{ label: 'x'.repeat(200) }, 'x'.repeat(79) + '…'],
    [{ label: '   ' }, ''],
    [null, ''], [undefined, ''], ['text', ''],
  ];
  for (const [o, want] of cases) {
    assert.strictEqual(V.chatViewTaskTitle(o), want, JSON.stringify(o));
    const busy = V.chatViewTaskBusyText(o, nameOf);
    if (want) assert.ok(busy.startsWith(`Working on “${want}”`), JSON.stringify(o));
    else assert.strictEqual(busy, null, JSON.stringify(o));
  }
  // the busy line's own words are unchanged
  assert.strictEqual(V.chatViewTaskBusyText({ kind: 'build_team', from: 'beacon', label: 'Garden shed plan' }, nameOf), 'Working on “Garden shed plan” for Beacon');
});

test('a scheduled task\'s own id (origin.taskId of a schedule origin): kept by the server run and the live run, counted, merged and used as the target', () => {
  const sched = (label, taskId, extra = {}) => ({ kind: 'schedule', from: label, taskId, by: 'owner', ...extra });
  // the shared reader: only a schedule origin, only the id's own characters
  assert.strictEqual(V.chatViewRunKindOf(sched('Morning brief', 'sch-1')).taskId, 'sch-1');
  assert.strictEqual(V.chatViewRunKindOf({ kind: 'job_notice', taskId: 'sch-1' }).taskId, undefined, 'not a schedule: no task id');
  assert.strictEqual(V.chatViewRunKindOf({ kind: 'hand_off', from: 'beacon', label: 'Hand-off from beacon: A', handOff: 'ho-1', taskId: 'sch-1' }).taskId, undefined);
  for (const bad of ['', 'a b', 'a/b', 'x'.repeat(101), 5, null, {}]) assert.strictEqual(V.chatViewRunKindOf(sched('Brief', bad)).taskId, undefined, JSON.stringify(bad));
  assert.strictEqual(V.chatViewRunKindOf(sched('Brief', 'x'.repeat(100))).taskId, 'x'.repeat(100));
  // live: groups keep up to 3 distinct task ids, the counting key is 's:' + id (a hand-off id still comes first, then 't:' + title)
  const live = { turns: 0, kinds: [] };
  for (const id of ['s1', 's2', 's1', 's3', 's4']) { const k = V.chatViewRunKindOf(sched('Morning brief', id)); V.chatViewRunAdd(live, k.kind, k.from, '2026-07-01T00:00:00Z', 't' + id, k); }
  const g = live.kinds[0];
  assert.strictEqual(g.n, 5);
  assert.deepStrictEqual(g.taskIds, ['s1', 's2', 's3'], 'at most 3, no repeats');
  assert.deepStrictEqual(g.keys, ['s:s1', 's:s2', 's:s3', 's:s4'], 'every distinct task is counted');
  assert.strictEqual(V.chatViewTaskRunText(live, nameOf, ''), '“Morning brief” and 3 more', 'one title, four tasks');
  const both = { turns: 0, kinds: [] };
  V.chatViewRunAdd(both, 'schedule', null, null, null, V.chatViewRunKindOf(sched('Brief', 's9', { handOff: 'ho-9' })));
  V.chatViewRunAdd(both, 'schedule', null, null, null, { title: 'Plain' });
  assert.deepStrictEqual(both.kinds[0].keys, ['ho-9', 't:Plain'], 'a hand-off id first, a title key last');
  assert.deepStrictEqual(both.kinds[0].taskIds, ['s9']);
  // the target: the first hand-off id of the run, else the first scheduled task's id, else null
  assert.strictEqual(V.chatViewRunTarget({ kinds: [{ kind: 'schedule', n: 1, taskIds: ['s1', 's2'] }] }), 's1');
  assert.strictEqual(V.chatViewRunTarget({ kinds: [{ kind: 'schedule', n: 1, taskIds: ['s1'] }, { kind: 'hand_off', n: 1, handOffs: ['ho-1'] }] }), 'ho-1', 'a hand-off id wins');
  assert.strictEqual(V.chatViewRunTarget({ kinds: [{ kind: 'schedule', n: 1 }, { kind: 'schedule', n: 1, taskIds: [7, 's2'] }] }), 's2');
  assert.strictEqual(V.chatViewRunTarget({ kinds: [{ kind: 'schedule', n: 1, taskIds: [] }] }), null);
  // merge: task ids ride along (at most 3, no repeats), as the titles do
  const mk = (ids, n) => ({ role: 'hidden_run', ts: '2026-07-01T00:00:0' + n + 'Z', last_ts: '2026-07-01T00:00:0' + n + 'Z', turns: ids.length, kinds: [{ kind: 'schedule', from: null, n: ids.length, titles: ['B'], taskIds: ids, keys: ids.map((i) => 's:' + i) }] });
  const m = V.chatViewMergeRuns([mk(['s1', 's2'], 1), mk(['s2', 's3', 's4'], 2)])[0];
  assert.deepStrictEqual(m.kinds[0].taskIds, ['s1', 's2', 's3']);
  assert.deepStrictEqual(m.kinds[0].keys, ['s:s1', 's:s2', 's:s3', 's:s4']);
  assert.strictEqual(V.chatViewRunTarget(m), 's1');
  // the server: the reloaded run carries the same ids, keys and words as the live one
  let i = 0;
  const ts = () => new Date(Date.parse('2026-07-01T00:00:00Z') + (++i) * 1000).toISOString();
  const entry = (origin) => [{ ts: ts(), role: 'user', content: 'x', origin }, { ts: ts(), role: 'assistant', content: 'ok' }];
  const log = [...['s1', 's2', 's1', 's3', 's4'].flatMap((id) => entry(sched('Morning brief', id))),
    ...entry({ kind: 'job_notice', taskId: 'not-a-schedule', from: 'x' }), ...entry(sched('Brief', 'bad id')), ...entry(sched('Hand-off schedule', 's5', { handOff: 'ho-5' }))];
  const run = historyPage({ logEntries: log, archive: none, view: 'main', limit: 50 }).history[0];
  const sg = run.kinds.find((x) => x.kind === 'schedule');
  assert.deepStrictEqual(sg.taskIds, ['s1', 's2', 's3'], 'at most 3 distinct');
  assert.deepStrictEqual(sg.keys, ['s:s1', 's:s2', 's:s3', 's:s4', 't:Brief', 'ho-5']);
  assert.deepStrictEqual(sg.handOffs, ['ho-5']);
  assert.deepStrictEqual(run.kinds.find((x) => x.kind !== 'schedule'), { kind: 'job_notice', from: null, n: 1 }, 'a taskId outside a schedule origin is ignored');
  assert.strictEqual(V.chatViewRunTarget(run), 'ho-5', 'the hand-off id first');
  const only = historyPage({ logEntries: ['s1', 's2', 's1', 's3', 's4'].flatMap((id) => entry(sched('Morning brief', id))), archive: none, view: 'main', limit: 50 }).history[0];
  assert.strictEqual(only.kinds[0].n, 5);
  assert.deepStrictEqual(only.kinds[0].taskIds, live.kinds[0].taskIds);
  assert.deepStrictEqual(only.kinds[0].keys, live.kinds[0].keys, 'the same counting keys live and reloaded');
  assert.strictEqual(V.chatViewTaskRunText(only, nameOf, ''), V.chatViewTaskRunText(live, nameOf, ''));
  assert.strictEqual(V.chatViewRunTarget(only), 's1');
  // a run with no task id keeps its old shape (no taskIds field)
  const plain = historyPage({ logEntries: entry({ kind: 'schedule', from: 'Nightly' }), archive: none, view: 'main', limit: 5 }).history[0];
  assert.deepStrictEqual(plain.kinds[0], { kind: 'schedule', from: null, n: 1, titles: ['Nightly'], keys: ['t:Nightly'] });
});

test('no helper block carries a Simple-mode page name', () => {
  const re = /simple(On|Boot|Think|Scan|Consult)/;
  const root = path.join(__dirname, '..');
  for (const f of ['lib/ui-chat-view.js', 'app.js', 'mobile.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    const a = src.indexOf('// ── chat view helpers (begin) ──'), b = src.indexOf('// ── chat view helpers (end) ──');
    assert.ok(a >= 0 && b > a, f);
    assert.ok(!re.test(src.slice(a, b)), f);
    for (const fn of ['chatViewTaskTitle', 'chatViewTaskBusyText', 'chatViewTaskRunText', 'chatViewRunTarget']) assert.ok(src.slice(a, b).includes(`function ${fn}(`), `${f} ${fn}`);
  }
});
