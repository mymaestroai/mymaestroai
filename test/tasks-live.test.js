'use strict';
// The Tasks view shows what is really running (lib/tasks-view: handOffLive, project liveness, standalone rows, the Scheduled list;
// lib/ui-tasks: the Scheduled group and the chip counts). lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('tasks-live-');
const L = (p) => require(path.join(ISO.lib, p));
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'agent-a', display: 'Agent A', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
  { name: 'agent-b', display: 'Agent B', category: 'worker', model: 'claude-sdk/claude-sonnet-5-5' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });

const tv = L('tasks-view');
const ui = L('ui-tasks');
after(() => { try { fs.rmSync(ISO.root, { recursive: true, force: true }); } catch { /* left for the OS */ } });

const NOW = Date.parse('2026-12-03T15:00:00Z');
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const PJ = 'pj-0000aaaa';
const PJ2 = 'pj-0000bbbb';

function deps(over = {}) {
  return {
    handOffs: () => [], jobs: () => [], workers: () => [], scheduled: () => [], research: () => [], turns: () => [],
    consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [],
    activity: () => new Map(), projects: () => [], turnProject: () => null,
    display: (n) => ({ 'agent-a': 'Agent A', 'agent-b': 'Agent B' }[n] || n), icon: () => null,
    canAccessAgent: () => true, isAdmin: true, now: () => NOW,
    readStatus: () => null, zoneFor: () => 'UTC', personName: (k) => ({ sam: 'Sam', owner: 'Owner' }[k] || null),
    ...over,
  };
}
const ADMIN = { key: 'owner', isAdmin: true };
const SAM = { key: 'sam', isAdmin: false };
const member = (over = {}) => deps({ isAdmin: false, ...over });
const ho = (id, o = {}) => ({ id, caller: 'agent-a', target: 'agent-b', topic: `topic ${id}`, folder: `/f/${id}`, state: 'running', createdAt: NOW - 2 * DAY, startedAt: NOW - 2 * DAY, endedAt: null, ...o });
const jb = (id, o = {}) => ({ id, name: `job ${id}`, owner: 'agent-b', status: 'running', startedAt: iso(NOW - 10 * MIN), endedAt: null, handOff: null, exitCode: null, note: null, ...o });
const proj = (id, o = {}) => ({ id, title: `Project ${id}`, summary: `What ${id} is.`, person: { key: 'sam', words: 'please', at: NOW - 3 * DAY, ref: null }, lead: 'agent-a', createdAt: NOW - 3 * DAY, updatedAt: NOW - 2 * DAY, state: null, decision: null, result: null, eta: null, ...o });
const build = (viewer, d) => tv.buildProjects({ viewer, deps: d });
const P = (r, id) => r.projects.find((p) => p.id === id);
const OP = { key: 'sam', name: 'Sam', text: 'do it', at: NOW - 3 * DAY };
const rowsIn = (html) => [...html.matchAll(/<li class="tv-row[^"]*" data-key="([^"]+)"/g)].map((m) => m[1]);
const sectionOf = (html, key) => { const i = html.indexOf('data-sec="' + key + '"'); if (i < 0) return ''; const j = html.indexOf('<section', i + 1); return html.slice(i, j < 0 ? undefined : j); };
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

// ---- handOffLive (decision A) ----------------------------------------------------------------------------------------------
test('handOffLive: a running turn of its own, a running job, a waiting one with something to come, fresh progress: live', () => {
  const r = { id: 'ho-1', state: 'running', startedAt: NOW - 2 * DAY };
  assert.equal(tv.handOffLive(r, { turnRunning: true, turnHandOff: 'ho-1' }, NOW).live, true, 'its turn is running');
  assert.equal(tv.handOffLive(r, { turnRunning: true }, NOW).live, true, 'a turn the agent has no way to name counts');
  assert.equal(tv.handOffLive(r, { jobRunning: true }, NOW).live, true, 'a job tied to it is running');
  assert.equal(tv.handOffLive({ ...r, state: 'waiting' }, { continuation: true }, NOW).live, true, 'waiting, with a task or job still to come');
  assert.equal(tv.handOffLive({ ...r, progressAt: NOW - 14 * MIN }, {}, NOW).live, true, 'progress 14 minutes ago');
  assert.equal(tv.handOffLive(r, { statusMtime: NOW - 5 * MIN }, NOW).live, true, 'STATUS.md written 5 minutes ago');
  assert.equal(tv.handOffLive(r, { lastTurnEndAt: NOW - MIN }, NOW).live, true, 'a turn ended a minute ago');
});

test('handOffLive: nothing running and no sign of life for 15 minutes: not live, with the last sign of life', () => {
  const r = { id: 'ho-1', state: 'running', startedAt: NOW - 2 * DAY, progressAt: NOW - 16 * MIN };
  assert.deepEqual(tv.handOffLive(r, {}, NOW), { live: false, lastSignAt: NOW - 16 * MIN });
  assert.equal(tv.handOffLive(r, { turnRunning: true, turnHandOff: 'ho-other' }, NOW).live, false, 'the agent is busy with another hand-off');
  assert.equal(tv.handOffLive(r, { turnRunning: true, turnHandOff: null }, NOW).live, false, 'the agent is in a turn that is not a hand-off\'s');
  assert.equal(tv.handOffLive({ ...r, state: 'waiting' }, { continuation: false }, NOW).live, false, 'waiting with nothing to come');
  assert.equal(tv.handOffLive(r, { jobRunning: false, statusMtime: NOW - 3 * HOUR }, NOW).lastSignAt, NOW - 16 * MIN, 'the newest sign wins');
  assert.equal(tv.handOffLive({ id: 'x', state: 'running', startedAt: NOW - 20 * MIN }, {}, NOW).live, false, 'started 20 minutes ago, nothing since');
  assert.equal(tv.STALE_MS, 15 * MIN);
});

test('handOffLive: a hand-off that is not running or waiting is not judged', () => {
  for (const state of ['queued', 'done', 'failed', 'cancelled', 'interrupted']) assert.equal(tv.handOffLive({ id: 'x', state, startedAt: NOW - 5 * DAY }, {}, NOW).live, true, state);
});

// ---- the view: hand-offs ----------------------------------------------------------------------------------------------------
test('a running hand-off with no sign of life shows as stopped (the record is not changed) and goes with the ended ones', () => {
  const rec = ho('ho-00000001', { project: PJ, progressAt: NOW - 2 * DAY + MIN });
  const before = JSON.stringify(rec);
  const r = build(ADMIN, deps({ projects: () => [proj(PJ, { state: 'working' })], handOffs: () => [rec] }));
  assert.equal(JSON.stringify(rec), before);
  const w = P(r, PJ).work.find((x) => x.id === 'ho-00000001');
  assert.equal(w.state, 'stopped');
  assert.equal(w.line, 'No longer running (no activity since Dec 1, 3:01 PM).');
  assert.equal(w.endedAt, NOW - 2 * DAY + MIN, 'ended at its last sign of life');
});

test('a hand-off whose last sign of life is older than 7 days is not listed at all', () => {
  const r = build(ADMIN, deps({ handOffs: () => [ho('ho-00000002', { startedAt: NOW - 9 * DAY, createdAt: NOW - 9 * DAY })] }));
  assert.deepEqual(r.projects, []);
  assert.deepEqual(r.housekeeping, []);
});

test('a hand-off with its agent\'s turn running (the activity map) or a job of its own running is live', () => {
  const a = build(ADMIN, deps({ handOffs: () => [ho('ho-00000003')], activity: () => new Map([['agent-b', { text: 'working', at: NOW - MIN }]]), handOffOfTurn: () => 'ho-00000003' }));
  assert.equal(P(a, 'solo-ho-00000003').state, 'working');
  const b = build(ADMIN, deps({ handOffs: () => [ho('ho-00000003')], activity: () => new Map([['agent-b', { text: 'typed turn', at: NOW - MIN }]]), handOffOfTurn: () => null }));
  assert.equal(P(b, 'solo-ho-00000003'), undefined, 'the agent is running a turn that is not this hand-off\'s');
  const c = build(ADMIN, deps({ handOffs: () => [ho('ho-00000003')], jobs: () => [jb('j-1', { handOff: 'ho-00000003' })] }));
  assert.equal(P(c, 'solo-ho-00000003').state, 'working');
  const d = build(ADMIN, deps({ handOffs: () => [ho('ho-00000003', { state: 'waiting' })], hasContinuation: () => true }));
  assert.equal(P(d, 'solo-ho-00000003').state, 'working');
  const e = build(ADMIN, deps({ handOffs: () => [ho('ho-00000003', { state: 'waiting' })], hasContinuation: () => { throw new Error('cannot tell'); } }));
  assert.equal(P(e, 'solo-ho-00000003').state, 'working', 'cannot tell: it keeps waiting');
});

test('a hand-off an earlier restart interrupted is stopped, with the words it has today', () => {
  const r = build(ADMIN, deps({ projects: () => [proj(PJ)], handOffs: () => [ho('ho-00000004', { project: PJ, state: 'interrupted', endedAt: NOW - HOUR })] }));
  const p = P(r, PJ);
  assert.equal(p.state, 'stopped');
  assert.equal(p.work[0].state, 'stopped');
  assert.equal(p.work[0].line, 'Interrupted by a restart.');
});

// ---- the view: projects (decision B) ------------------------------------------------------------------------------------------
test('a stored "working" project whose parts are all stale is not working: it shows what its parts say', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ, { state: 'working' }), proj(PJ2, { state: 'working' })],
    handOffs: () => [ho('ho-00000010', { project: PJ }), ho('ho-00000011', { project: PJ2, state: 'queued' })],
  }));
  const p = P(r, PJ);
  assert.equal(p.state, 'stopped');
  assert.deepEqual(p.line, { label: 'Stopped:', text: 'No longer running (no activity since Dec 1, 3:00 PM).' });
  assert.equal(p.endedAt, NOW - 2 * DAY);
  assert.equal(P(r, PJ2).state, 'queued', 'queued parts only: the project is queued, whatever the lead stored');
  const L3 = ui.counts(r, { now: NOW });
  assert.equal(L3.working, 0);
  const html = ui.render(r, { now: NOW });
  assert.ok(!/Started\. No progress reported yet\./.test(html), 'never for a project that is not live');
  assert.ok(!/no estimate yet/.test(html));
});

test('a stored "working" project keeps working while one of its parts is live', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ, { state: 'working' })],
    handOffs: () => [ho('ho-00000012', { project: PJ, progressAt: NOW - 2 * MIN })],
  }));
  assert.equal(P(r, PJ).state, 'working');
  const r2 = build(ADMIN, deps({ projects: () => [proj(PJ, { state: 'working' })], jobs: () => [jb('j-9', { project: PJ })] }));
  assert.equal(P(r2, PJ).state, 'working', 'a running job');
  const r3 = build(ADMIN, deps({ projects: () => [proj(PJ, { state: 'working' })], turnProject: (a) => (a === 'agent-a' ? PJ : null), activity: () => new Map([['agent-a', { text: 'thinking', at: NOW }]]) }));
  assert.equal(P(r3, PJ).state, 'working', 'the lead\'s turn is running for it');
});

test('a stored "working" project with no parts: working for 15 minutes after the lead\'s last update, then stopped ("No longer running.")', () => {
  const fresh = build(ADMIN, deps({ projects: () => [proj(PJ, { state: 'working', updatedAt: NOW - 5 * MIN })] }));
  assert.equal(P(fresh, PJ).state, 'working');
  const old = build(ADMIN, deps({ projects: () => [proj(PJ, { state: 'working', updatedAt: NOW - 2 * DAY })] }));
  const p = P(old, PJ);
  assert.equal(p.state, 'stopped');
  assert.deepEqual(p.line, { label: 'Stopped:', text: 'No longer running.' });
  assert.equal(p.endedAt, NOW - 2 * DAY, 'the store\'s last update');
  assert.equal(ui.counts(old, { now: NOW }).working, 0);
  const html = ui.render(old, { now: NOW, open: { 'sec:earlier': true } });
  assert.ok(!/Started\. No progress reported yet\./.test(html));
  assert.ok(/Stopped:<\/b> No longer running\./.test(html));
  const gone = build(ADMIN, deps({ projects: () => [proj(PJ, { state: 'working', updatedAt: NOW - 9 * DAY })] }));
  assert.equal(P(gone, PJ), undefined, 'the 7-day rule runs from that time');
});

// ---- standalone rows (decision C) -----------------------------------------------------------------------------------------------
test('work outside a project: a live hand-off from the lead to another agent is its own Working row for an admin, and counted', () => {
  const r = build(ADMIN, deps({
    handOffs: () => [ho('ho-00000020', { topic: 'Check the logs', summary: 'Looks at the logs.', progressAt: NOW - MIN })],
  }));
  const p = P(r, 'solo-ho-00000020');
  assert.ok(p);
  assert.equal(p.state, 'working');
  assert.equal(p.title, 'Check the logs');
  assert.equal(p.what, 'Looks at the logs.');
  assert.equal(p.lead.display, 'Agent B');
  assert.deepEqual(r.housekeeping, []);
  assert.equal(ui.counts(r, { now: NOW }).working, 1);
  assert.ok(rowsIn(sectionOf(ui.render(r, { now: NOW }), 'working')).includes('solo-ho-00000020'));
});

test('work outside a project: a running job, worker, research run and consultation each get a Working row; a queued consultation a Queued row', () => {
  const r = build(ADMIN, deps({
    jobs: () => [jb('j-100', { name: 'nightly build' })],
    workers: () => [{ id: 'w-100', parent: 'agent-b', label: 'reader', createdAt: iso(NOW - MIN) }],
    research: () => [{ id: 'dr-100', agent: 'agent-a', question: 'which board', state: 'running', startedAt: NOW - MIN }],
    consults: () => [{ agent: 'agent-b', turnId: 't-1', from: 'agent-a', text: 'check the plan', startedAt: NOW - MIN }],
    consultQueue: () => [{ id: 'q-1', from: 'agent-a', to: 'agent-b', prompt: 'later question', ts: NOW - MIN }],
  }));
  const states = Object.fromEntries(r.projects.map((p) => [p.id, p.state]));
  assert.deepEqual(states, { 'solo-j-100': 'working', 'solo-w-100': 'working', 'solo-dr-100': 'working', 'solo-consult-t-1': 'working', 'solo-consult-q-1': 'queued' });
  assert.equal(P(r, 'solo-j-100').title, 'nightly build');
  assert.deepEqual(P(r, 'solo-j-100').who, ['Agent B']);
  const c = ui.counts(r, { now: NOW });
  assert.equal(c.working, 4);
  assert.equal(c.queued, 1);
  assert.deepEqual(r.housekeeping, []);
});

test('work outside a project: ended items stay in housekeeping (not counted); a scheduled task due soon stays there too', () => {
  const r = build(ADMIN, deps({
    jobs: () => [jb('j-old', { status: 'finished', endedAt: iso(NOW - HOUR) })],
    handOffs: () => [ho('ho-00000021', { state: 'done', result: 'Done.', endedAt: NOW - HOUR })],
  }));
  assert.deepEqual(r.projects, []);
  assert.deepEqual(r.housekeeping.map((x) => x.id).sort(), ['ho-00000021', 'j-old']);
  assert.deepEqual(ui.counts(r, { now: NOW }), { waiting: 0, working: 0, queued: 0, today: 0 });
});

test('a stale hand-off with no project is housekeeping (stopped), not a Working row', () => {
  const r = build(ADMIN, deps({ handOffs: () => [ho('ho-00000022', { startedAt: NOW - 2 * DAY })] }));
  assert.deepEqual(r.projects, []);
  assert.deepEqual(r.housekeeping.map((x) => [x.id, x.state]), [['ho-00000022', 'stopped']]);
  assert.equal(r.housekeeping[0].line, 'No longer running (no activity since Dec 1, 3:00 PM).');
});

test('a member does not see standalone rows or other people\'s work; an admin does', () => {
  const d = (m) => (m ? member : deps)({
    projects: () => [proj(PJ, { state: 'working' })],
    handOffs: () => [ho('ho-00000030', { progressAt: NOW - MIN }), ho('ho-00000031', { project: PJ, originPerson: OP, progressAt: NOW - MIN })],
    jobs: () => [jb('j-200')],
  });
  const a = build(ADMIN, d(false));
  assert.deepEqual(a.projects.map((p) => p.id).sort(), [PJ, 'solo-ho-00000030', 'solo-j-200']);
  const m = build(SAM, d(true));
  assert.deepEqual(m.projects.map((p) => p.id), [PJ]);
  assert.deepEqual(m.housekeeping, []);
  const other = build({ key: 'pat', isAdmin: false }, d(true));
  assert.deepEqual(other.projects, []);
});

test('a standalone row can be stopped like a project (its one piece)', () => {
  const calls = [];
  const d = deps({ jobs: () => [jb('j-300')], stopJob: (id) => calls.push(id) });
  const out = tv.stopProject({ viewer: ADMIN, deps: d, id: 'solo-j-300' });
  assert.equal(out.status, 200);
  assert.deepEqual(calls, ['j-300']);
});

// ---- scheduled (decision D) ----------------------------------------------------------------------------------------------------
test('scheduled tasks waiting for a future time are never queued and never make a project queued: they go to the Scheduled list', () => {
  const wed9 = Date.parse('2026-12-09T09:00:00Z');
  const mon930 = Date.parse('2026-12-14T09:30:00Z');
  const sched = [
    { id: 'st-1', agent: 'agent-a', label: 'Weekly review', status: 'active', nextRunAt: iso(wed9), project: PJ, type: 'cron' },
    { id: 'st-2', agent: 'agent-b', label: 'Check mail', status: 'active', nextRunAt: iso(mon930), type: 'once' },
    { id: 'st-3', agent: 'agent-b', label: 'Gone', status: 'cancelled', nextRunAt: iso(mon930) },
  ];
  const r = build(ADMIN, deps({ projects: () => [proj(PJ)], scheduled: () => sched }));
  assert.deepEqual(r.projects, [], 'a project with only a later task is in no group');
  assert.deepEqual(r.housekeeping, []);
  assert.deepEqual(r.scheduled.map((x) => [x.id, x.title, x.project, x.agent.display, x.dueAt, x.repeats]), [
    ['st-1', 'Weekly review', `Project ${PJ}`, 'Agent A', wed9, true],
    ['st-2', 'Check mail', null, 'Agent B', mon930, false],
  ]);
  assert.deepEqual(ui.counts(r, { now: NOW }), { waiting: 0, working: 0, queued: 0, today: 0 });
  // the page: a group "Scheduled (2)" after Queued, folded by default, no chip for it
  const html = ui.render(r, { now: NOW });
  assert.ok(/<span class="tv-st">Scheduled<\/span> <span class="tv-n">\(2\)<\/span>/.test(html));
  assert.ok(/data-tv="sec:scheduled" aria-expanded="false"/.test(html));
  assert.ok(!/Next run/.test(html), 'folded');
  assert.ok(!/data-tv-jump="scheduled"/.test(html), 'no chip for it');
  const open = text(ui.render(r, { now: NOW, open: { 'sec:scheduled': true } }));
  assert.ok(/Weekly review/.test(open) && /Agent A/.test(open) && /in Project pj-0000aaaa/.test(open));
  assert.ok(/Next run Wed 9:00 AM/.test(open), open);
  assert.ok(/Next run Dec 14 9:30 AM/.test(open), open);
  assert.equal((open.match(/repeats/g) || []).length, 1, 'only the recurring one says repeats');
});

test('a later task does not change its project\'s state; one due now still counts there; the Stop of a project with work going cancels it too', () => {
  const later = { id: 'st-5', agent: 'agent-a', label: 'Look again', status: 'active', nextRunAt: iso(NOW + 2 * DAY), project: PJ };
  const r = build(ADMIN, deps({ projects: () => [proj(PJ)], handOffs: () => [ho('ho-00000040', { project: PJ, progressAt: NOW - MIN })], scheduled: () => [later] }));
  const p = P(r, PJ);
  assert.equal(p.state, 'working');
  assert.deepEqual(p.work.map((w) => w.id), ['ho-00000040'], 'the later task is not a part of the project');
  assert.equal(p.stop.n, 2);
  const done = build(ADMIN, deps({ projects: () => [proj(PJ)], handOffs: () => [ho('ho-00000041', { project: PJ, state: 'done', result: 'Done.', endedAt: NOW - HOUR })], scheduled: () => [later] }));
  assert.equal(P(done, PJ).state, 'done', 'never queued because of it');
  assert.equal(P(done, PJ).stop, undefined);
});

test('a member sees the Scheduled tasks of their own projects only, with a neutral name', () => {
  const sched = [
    { id: 'st-6', agent: 'agent-a', label: 'secret plan', status: 'active', nextRunAt: iso(NOW + DAY), project: PJ },
    { id: 'st-7', agent: 'agent-a', label: 'someone else', status: 'active', nextRunAt: iso(NOW + DAY), project: PJ2 },
    { id: 'st-8', agent: 'agent-a', label: 'no project', status: 'active', nextRunAt: iso(NOW + DAY) },
  ];
  const projects = () => [proj(PJ), proj(PJ2, { person: { key: 'pat', words: 'x', at: NOW - DAY, ref: null } })];
  const m = build(SAM, member({ projects, scheduled: () => sched }));
  assert.deepEqual(m.scheduled.map((x) => [x.id, x.title]), [['st-6', 'A scheduled task']]);
  assert.ok(!JSON.stringify(m).includes('secret'));
  const a = build(ADMIN, deps({ projects, scheduled: () => sched }));
  assert.deepEqual(a.scheduled.map((x) => x.id).sort(), ['st-6', 'st-7', 'st-8']);
});

// ---- counts (decision E) ---------------------------------------------------------------------------------------------------------
test('the chips are the number of rows in the group each opens, standalone rows included', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ, { state: 'working' }), proj(PJ2, { state: 'waiting_you', decision: { text: 'Which one?', at: NOW - MIN, ref: null } })],
    handOffs: () => [
      ho('ho-00000050', { project: PJ, progressAt: NOW - MIN }),
      ho('ho-00000051', { topic: 'Standalone', progressAt: NOW - MIN }),
      ho('ho-00000052', { target: 'agent-a', caller: 'agent-b', state: 'queued', topic: 'Queued one' }),
      ho('ho-00000053', { project: PJ2, state: 'done', result: 'Done.', endedAt: NOW - HOUR }),
    ],
    jobs: () => [jb('j-400'), jb('j-401', { status: 'finished', endedAt: iso(NOW - HOUR) })],
    scheduled: () => [{ id: 'st-9', agent: 'agent-a', label: 'later', status: 'active', nextRunAt: iso(NOW + DAY) }],
  }));
  const html = ui.render(r, { now: NOW });
  const c = ui.counts(r, { now: NOW });
  assert.equal(c.working, rowsIn(sectionOf(html, 'working')).length);
  assert.equal(c.queued, rowsIn(sectionOf(html, 'queued')).length);
  assert.equal(c.waiting, rowsIn(sectionOf(html, 'waiting')).length);
  assert.equal(c.today, rowsIn(sectionOf(html, 'today')).length);
  assert.deepEqual(c, { waiting: 1, working: 3, queued: 1, today: 0 }, 'PJ, the standalone hand-off and job; the standalone queued one; PJ2 waits for you (its ended part does not count)');
  for (const k of ['working', 'queued', 'waiting']) assert.ok(new RegExp(`data-sec="${k}"[\\s\\S]*?\\(${c[k]}\\)`).test(html), `${k} header`);
  const sum = text(html).match(/\d+ waiting for you|\d+ working|\d+ queued|\d+ finished today/g) || [];
  assert.deepEqual(sum, ['1 waiting for you', '3 working', '1 queued']);
  assert.equal(ui.linkWords(r, { now: NOW }), 'Tasks: 1 waiting for you · 3 working →');
});
