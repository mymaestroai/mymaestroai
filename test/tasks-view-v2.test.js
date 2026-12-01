'use strict';
// Tasks view 2 (lib/tasks-view buildTasks, version 2): the server decides every row's state; questions, approvals, consultations and
// people's waiting messages are rows; progress lines; dayStart in the viewer's zone; 7-day retention; helpers; coming up.
// Contract: share/common/leads/beacon/tasks-view-2/contract.md.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tv = require('../lib/tasks-view');

const NOW = Date.parse('2026-11-28T15:00:00Z');
const MIN = 60000;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const DISPLAY = { atlas: 'Atlas', helper: 'Helper', studio: 'Studio', vault: 'Vault' };

/** A small world: nothing in it unless a test adds it. */
function deps(over = {}) {
  return {
    handOffs: () => [], jobs: () => [], workers: () => [], scheduled: () => [], research: () => [], turns: () => [],
    consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [],
    activity: () => new Map(),
    display: (n) => DISPLAY[n] || n, icon: (n) => (n === 'atlas' ? 'A' : null),
    canAccessAgent: () => true, isAdmin: true, now: () => NOW,
    readStatus: () => null, zoneFor: () => 'UTC', personName: (k) => ({ sam: 'Sam', owner: 'Owner Person' }[k] || null),
    ...over,
  };
}
const ADMIN = { key: 'owner', isAdmin: true };
const SAM = { key: 'sam', isAdmin: false };
const member = (over = {}) => deps({ isAdmin: false, canAccessAgent: (n) => n !== 'vault', ...over });
const ho = (id, o = {}) => ({ id, caller: 'atlas', target: 'helper', topic: `topic ${id}`, folder: `/f/${id}`, state: 'running', createdAt: NOW - HOUR, startedAt: NOW - HOUR, endedAt: null, originPerson: { key: 'sam', name: 'Sam', text: 'words of sam', at: NOW - HOUR }, ...o });
const jb = (id, o = {}) => ({ id, name: `job ${id}`, owner: 'helper', status: 'running', startedAt: iso(NOW - 10 * MIN), endedAt: null, handOff: null, exitCode: null, note: null, ...o });
const turn = (o = {}) => ({ agent: 'atlas', turnId: 't-1', personKey: 'sam', text: 'plan my week', startedAt: NOW - 5 * MIN, step: null, ...o });
const find = (rows, id) => { for (const r of rows) { if (r.id === id) return r; const c = find(r.children, id); if (c) return c; } return null; };
const build = (viewer, d) => tv.buildTasks({ viewer, deps: d });

// ---- states per kind --------------------------------------------------------------------------------------------
test('state: hand-off queued/running/waiting/done/failed/cancelled/interrupted', () => {
  const map = { queued: 'queued', running: 'working', waiting: 'working', done: 'done', failed: 'failed', cancelled: 'stopped', interrupted: 'stopped' };
  const hos = Object.keys(map).map((s, i) => ho(`ho-0000010${i}`, { state: s, endedAt: ['done', 'failed', 'cancelled', 'interrupted'].includes(s) ? NOW - MIN : null }));
  const r = build(ADMIN, deps({ handOffs: () => hos }));
  hos.forEach((h) => assert.strictEqual(find(r.rows, h.id).state, map[h.state], h.state));
  assert.strictEqual(find(r.rows, 'ho-00000100').endedAt, null, 'an open row has no end');
  assert.strictEqual(find(r.rows, 'ho-00000103').endedAt, NOW - MIN);
});

test('state: job running/stopping/cancelling/finished/failed/timed_out/lost/cancelled', () => {
  const map = { running: 'working', stopping: 'working', cancelling: 'working', finished: 'done', failed: 'failed', timed_out: 'failed', lost: 'failed', cancelled: 'stopped' };
  const jobs = Object.keys(map).map((s) => jb(`j-${s}`, { status: s, endedAt: map[s] === 'working' ? null : iso(NOW - MIN) }));
  const r = build(ADMIN, deps({ jobs: () => jobs }));
  for (const j of jobs) assert.strictEqual(find(r.rows, j.id).state, map[j.status], j.status);
});

test('state: research running/delivering/delivered/failed/stopped; worker, consult and turn are working', () => {
  const map = { running: 'working', delivering: 'working', delivered: 'done', failed: 'failed', stopped: 'stopped' };
  const research = Object.keys(map).map((s) => ({ id: `dr-${s}`, agent: 'atlas', question: 'q', state: s, startedAt: NOW - HOUR, endedAt: map[s] === 'working' ? null : NOW - MIN }));
  const r = build(ADMIN, deps({
    research: () => research, workers: () => [{ id: 'w1', label: 'l', parent: 'atlas', createdAt: NOW }], turns: () => [turn()],
    consults: () => [{ agent: 'studio', turnId: 'c-1', from: 'helper', text: 'what colour', startedAt: NOW - MIN }],
  }));
  for (const x of research) assert.strictEqual(find(r.rows, x.id).state, map[x.state], x.state);
  assert.strictEqual(find(r.rows, 'w1').state, 'working');
  assert.strictEqual(find(r.rows, 'w1').source, 'started by Atlas');
  assert.strictEqual(find(r.rows, 'turn-t-1').state, 'working');
  const c = find(r.rows, 'consult-c-1');
  assert.strictEqual(c.kind, 'consult');
  assert.strictEqual(c.state, 'working');
  assert.strictEqual(c.source, 'asked by Helper');
  assert.strictEqual(c.title, 'what colour');
  assert.deepStrictEqual(c.agent, { name: 'studio', display: 'Studio', icon: null });
});

// ---- waiting for you --------------------------------------------------------------------------------------------
test('waiting_you: a question of the agent of a running turn makes that turn row wait, with the question and where to answer', () => {
  const r = build(SAM, member({ turns: () => [turn()], questions: () => [{ requestId: 'rq-1', agent: 'atlas', question: 'Monday at 9 or 10?', adminOnly: false, forUser: null, at: NOW - MIN }] }));
  const t = find(r.rows, 'turn-t-1');
  assert.strictEqual(t.state, 'waiting_you');
  assert.strictEqual(t.question, 'Monday at 9 or 10?');
  assert.deepStrictEqual(t.answerTarget, { agent: 'atlas', requestId: 'rq-1' });
  assert.strictEqual(r.rows.length, 1, 'no second row for the question');
});

test('waiting_you: a question of a nested hand-off\'s agent makes that row and its parent wait', () => {
  const hos = [ho('ho-00000201', { target: 'atlas' }), ho('ho-00000202', { caller: 'atlas', target: 'studio', parentHandOff: 'ho-00000201' })];
  const r = build(ADMIN, deps({ handOffs: () => hos, questions: () => [{ requestId: 'rq-2', agent: 'studio', question: 'Blue or green?', adminOnly: false, forUser: null, at: NOW }] }));
  const top = find(r.rows, 'ho-00000201');
  assert.strictEqual(top.state, 'waiting_you');
  assert.strictEqual(top.question, 'Blue or green?');
  assert.strictEqual(find(top.children, 'ho-00000202').state, 'waiting_you');
  assert.deepStrictEqual(top.answerTarget, { agent: 'studio', requestId: 'rq-2' });
});

test('waiting_you: a question whose agent has no row is its own row; an approval (admins only) too', () => {
  const q = { requestId: 'rq-3', agent: 'studio', question: 'x'.repeat(300), adminOnly: false, forUser: null, at: NOW - 2 * MIN };
  const ap = { id: 'ap_1', agent: 'helper', summary: 'Send an email to the list', createdAt: NOW - MIN };
  const r = build(ADMIN, deps({ questions: () => [q], approvals: () => [ap] }));
  const qr = find(r.rows, 'question-rq-3');
  assert.strictEqual(qr.kind, 'question');
  assert.strictEqual(qr.state, 'waiting_you');
  assert.strictEqual(qr.question.length, 200);
  assert.strictEqual(qr.title, qr.question);
  assert.strictEqual(qr.source, 'asked by Studio');
  assert.strictEqual(qr.askedAt, NOW - 2 * MIN);
  const ar = find(r.rows, 'approval-ap_1');
  assert.strictEqual(ar.kind, 'approval');
  assert.strictEqual(ar.state, 'waiting_you');
  assert.strictEqual(ar.title, 'Send an email to the list');
  assert.deepStrictEqual(ar.answerTarget, { agent: 'helper', requestId: 'ap_1' });
  const m = build(SAM, member({ questions: () => [q], approvals: () => [ap] }));
  assert.strictEqual(find(m.rows, 'approval-ap_1'), null, 'a member never sees a permission approval');
  assert.ok(!JSON.stringify(m).includes('Send an email'));
});

test('waiting_you: a tool confirmation makes the agent\'s row wait', () => {
  const r = build(ADMIN, deps({ turns: () => [turn()], toolConfirms: () => [{ requestId: 'tc-1', agent: 'atlas', at: NOW }] }));
  assert.strictEqual(find(r.rows, 'turn-t-1').state, 'waiting_you');
  assert.deepStrictEqual(find(r.rows, 'turn-t-1').answerTarget, { agent: 'atlas', requestId: 'tc-1' });
});

test('member: never an admin-only question, never another person\'s question, never one for another person; admins see theirs only when forUser', () => {
  const qs = [
    { requestId: 'rq-admin', agent: 'atlas', question: 'admin only words', adminOnly: true, forUser: null, at: NOW },
    { requestId: 'rq-other', agent: 'studio', question: 'question of the other person', adminOnly: false, forUser: null, at: NOW },
    { requestId: 'rq-for', agent: 'helper', question: 'card for someone', adminOnly: false, forUser: 'someone', at: NOW },
    { requestId: 'rq-vault', agent: 'vault', question: 'vault asks', adminOnly: false, forUser: null, at: NOW },
    { requestId: 'rq-mine', agent: 'helper', question: 'my own card', adminOnly: false, forUser: 'sam', at: NOW },
  ];
  const turns = [turn({ agent: 'studio', turnId: 't-9', personKey: 'someone', text: 'someone typed this' })];
  const r = build(SAM, member({ questions: () => qs, turns: () => turns }));
  const dump = JSON.stringify(r);
  for (const bad of ['admin only words', 'question of the other person', 'card for someone', 'vault asks', 'someone typed this', 'Vault', 'vault']) assert.ok(!dump.includes(bad), `leaked: ${bad}`);
  assert.deepStrictEqual(r.rows.map((x) => x.id), ['question-rq-mine']);
  assert.strictEqual(r.rows[0].mine, true);
  // a running hand-off of another person: its agent's question is that person's
  const other = build(SAM, member({ handOffs: () => [ho('ho-00000301', { target: 'studio', originPerson: { key: 'someone', name: 'S', text: 't', at: NOW } })], questions: () => [qs[1]] }));
  assert.deepStrictEqual(other.rows, []);
  // an admin: every question but a card made for another person
  const a = build(ADMIN, deps({ questions: () => qs, turns: () => turns }));
  assert.ok(find(a.rows, 'turn-t-9').question === 'question of the other person');
  assert.ok(find(a.rows, 'question-rq-admin'));
  assert.strictEqual(find(a.rows, 'question-rq-for'), null);
  assert.strictEqual(find(a.rows, 'question-rq-mine'), null);
});

// ---- consultations and waiting messages ----------------------------------------------------------------------------
test('consult: a queued consultation is a queued row (asked by, waits for); under the turn that queued it when that turn shows', () => {
  const q = { id: 'cq-1', from: 'atlas', to: 'studio', prompt: 'ideas for the logo', ts: NOW - 4 * MIN, turnId: null };
  const r = build(ADMIN, deps({ consultQueue: () => [q] }));
  const c = find(r.rows, 'consult-cq-1');
  assert.strictEqual(c.state, 'queued');
  assert.strictEqual(c.source, 'asked by Atlas');
  assert.strictEqual(c.queuedBehind, 'Waits for Studio to finish its turn');
  assert.strictEqual(c.title, 'ideas for the logo');
  assert.strictEqual(c.askedAt, NOW - 4 * MIN);
  const m = build(SAM, member({ consultQueue: () => [q] }));
  assert.strictEqual(find(m.rows, 'consult-cq-1').title, 'A consultation');
  assert.ok(!JSON.stringify(m).includes('ideas for the logo'));
  assert.deepStrictEqual(build(SAM, member({ consultQueue: () => [{ ...q, from: 'vault' }] })).rows, [], 'a caller they may not see: not listed');
  const n = build(SAM, member({ consultQueue: () => [{ ...q, turnId: 't-1' }], turns: () => [turn()] }));
  assert.deepStrictEqual(n.rows.map((x) => x.id), ['turn-t-1']);
  assert.strictEqual(n.rows[0].children[0].id, 'consult-cq-1');
  assert.strictEqual(n.rows[0].helping, 0, 'a queued helper is not working');
});

test('consult: a running consultation shows the agent\'s activity as its line', () => {
  const r = build(ADMIN, deps({ consults: () => [{ agent: 'studio', turnId: 'c-1', from: 'atlas', text: 'q', startedAt: NOW - 3 * MIN }], activity: () => new Map([['studio', { text: 'consulted by atlas', at: NOW - 3 * MIN }]]) }));
  const c = find(r.rows, 'consult-c-1');
  assert.strictEqual(c.statusLine, 'Consulted by atlas');
  assert.strictEqual(c.statusAt, NOW - 3 * MIN);
});

test('message: a person\'s message waiting for a busy agent is a queued row for that person only', () => {
  const w = { agent: 'studio', user: 'sam', clientId: 'c1', text: 'is the cover ready', queuedAt: NOW - 2 * MIN, behind: { kind: 'consultation', from: 'helper', label: null }, position: 1 };
  const w2 = { agent: 'studio', user: 'someone', clientId: 'c2', text: 'someone else asks', queuedAt: NOW - MIN, behind: { kind: 'schedule', from: null, label: 'nightly digest' }, position: 2 };
  const r = build(SAM, member({ ownerWaiters: () => [w, w2] }));
  assert.deepStrictEqual(r.rows.map((x) => x.id), ['message-studio-c1']);
  const m = r.rows[0];
  assert.strictEqual(m.state, 'queued');
  assert.strictEqual(m.title, 'Your message to Studio');
  assert.strictEqual(m.queuedBehind, 'Waits for Studio to finish answering Helper');
  assert.strictEqual(m.words, 'is the cover ready');
  assert.strictEqual(m.mine, true);
  assert.strictEqual(m.source, 'You asked');
  assert.ok(!JSON.stringify(r).includes('someone else asks'));
  const a = build(ADMIN, deps({ ownerWaiters: () => [w, w2, { ...w, user: '', clientId: 'c3', behind: { kind: 'compaction' } }] }));
  assert.strictEqual(find(a.rows, 'message-studio-c1').title, "Sam's message to Studio");
  assert.strictEqual(find(a.rows, 'message-studio-c1').source, 'Sam asked');
  assert.strictEqual(find(a.rows, 'message-studio-c2').queuedBehind, 'Starts when Studio finishes "nightly digest"');
  assert.strictEqual(find(a.rows, 'message-studio-c3').title, 'Your message to Studio', 'no accounts: the owner\'s own');
  assert.strictEqual(find(a.rows, 'message-studio-c3').queuedBehind, 'Waits for Studio to finish tidying its memory');
});

test('queuedBehind: a queued hand-off waits for the running one of the same agent (topic only when the viewer may see it)', () => {
  const hos = [ho('ho-00000401', { topic: 'Draft the summary' }), ho('ho-00000402', { state: 'queued', startedAt: null }), ho('ho-00000403', { target: 'studio', state: 'queued', startedAt: null })];
  const r = build(SAM, member({ handOffs: () => hos }));
  assert.strictEqual(find(r.rows, 'ho-00000402').queuedBehind, 'Starts when Helper finishes "Draft the summary"');
  assert.strictEqual(find(r.rows, 'ho-00000403').queuedBehind, 'Starts when Studio is free');
  const other = [ho('ho-00000401', { topic: 'Secret topic', originPerson: { key: 'someone', name: 'X', text: 'x', at: NOW } }), ho('ho-00000402', { state: 'queued' })];
  const m = build(SAM, member({ handOffs: () => other }));
  assert.strictEqual(find(m.rows, 'ho-00000402').queuedBehind, 'Starts when Helper finishes another task');
  assert.ok(!JSON.stringify(m).includes('Secret topic'));
});

// ---- progress ---------------------------------------------------------------------------------------------------
test('pickStatusLine: the last line under Now; ETA lines skipped; marks stripped; fallback to the last line; 200 chars', () => {
  const text = '# Status\n## Done\n- outline\n## Now\n- [x] **Read** the brief\n- [ ] Writing `section 2` of 4\n- ETA: 15:40\n## Next\n- review\n';
  assert.strictEqual(tv.pickStatusLine(text), 'Writing section 2 of 4');
  assert.strictEqual(tv.pickStatusLine('# S\n## Doing\n1. step one\n2. step two\n\nETA: 10:00\n'), 'step two');
  assert.strictEqual(tv.pickStatusLine('# S\n## next\n* __check__ figures\n'), 'check figures');
  assert.strictEqual(tv.pickStatusLine('# S\nfirst line\nsecond line\n- ETA: 12:00\n## Notes\n'), 'second line');
  assert.strictEqual(tv.pickStatusLine('# Only a heading\n---\n'), null);
  assert.strictEqual(tv.pickStatusLine(''), null);
  assert.strictEqual(tv.pickStatusLine('## Running\n' + 'y'.repeat(400)).length, 200);
});

test('hand-off line: from STATUS.md with its file time; without one a waiting hand-off says what it waits for', () => {
  const hos = [ho('ho-00000501'), ho('ho-00000502', { state: 'waiting' })];
  const r = build(SAM, member({ handOffs: () => hos, readStatus: (f) => (f === '/f/ho-00000501' ? { text: '## Now\n- fixing the chart\n', mtimeMs: NOW - 7 * MIN } : null), handOffNext: (rec) => (rec.id === 'ho-00000502' ? { kind: 'job' } : null) }));
  const a = find(r.rows, 'ho-00000501');
  assert.strictEqual(a.statusLine, 'fixing the chart');
  assert.strictEqual(a.statusAt, NOW - 7 * MIN);
  assert.strictEqual(a.links.status, true);
  const b = find(r.rows, 'ho-00000502');
  assert.strictEqual(b.statusLine, 'Waiting for a background job to finish');
  assert.strictEqual(b.statusAt, NOW - HOUR);
  assert.strictEqual(b.links.status, false);
});

test('job line: the last output line for admins only (a member sees "A background job" and no raw output); never read for a member', () => {
  const asked = [];
  const jobLine = (j) => { asked.push(j.id); return { line: `last line of ${j.id}`, mtimeMs: NOW - MIN }; };
  const jobs = [jb('j-help'), jb('j-vault', { owner: 'vault' })];
  const m = build(SAM, member({ jobs: () => jobs, jobLine }));
  assert.strictEqual(find(m.rows, 'j-help').title, 'A background job');
  assert.strictEqual(find(m.rows, 'j-help').statusLine, null);
  assert.deepStrictEqual(asked, []);
  assert.ok(!JSON.stringify(m).includes('j-vault'));
  asked.length = 0;
  const a = build(ADMIN, deps({ jobs: () => jobs, jobLine }));
  assert.strictEqual(find(a.rows, 'j-vault').statusLine, 'last line of j-vault');
  assert.deepStrictEqual(asked.sort(), ['j-help', 'j-vault']);
});

test('research line: the stage label and when the stage changed', () => {
  const r = build(ADMIN, deps({ research: () => [{ id: 'dr-1', agent: 'atlas', question: 'q', state: 'running', startedAt: NOW - HOUR, stage: 'read', stageDone: 3, stageTotal: 8, stageLabel: 'reading sources in full (3 of 8)', stageAt: NOW - 4 * MIN }] }));
  assert.strictEqual(find(r.rows, 'dr-1').statusLine, 'Reading sources: 3 of 8.');
  assert.strictEqual(find(r.rows, 'dr-1').statusAt, NOW - 4 * MIN);
});

test('failed reason: one sentence from the error, the exit code, a time-out or a lost process', () => {
  const r = build(ADMIN, deps({
    handOffs: () => [ho('ho-00000601', { state: 'failed', endedAt: NOW - MIN, error: 'could not start agent "helper": it is gone. More words here' })],
    jobs: () => [jb('j-exit', { status: 'failed', exitCode: 2, endedAt: iso(NOW - MIN) }), jb('j-to', { status: 'timed_out', note: 'Killed by the hub after the 30-minute limit.', endedAt: iso(NOW - MIN) }), jb('j-lost', { status: 'lost', endedAt: iso(NOW - MIN) })],
    research: () => [{ id: 'dr-f', agent: 'atlas', question: 'q', state: 'failed', startedAt: NOW - HOUR, endedAt: NOW - MIN, error: 'the report could not be delivered: timeout' }],
  }));
  assert.strictEqual(find(r.rows, 'ho-00000601').reason, 'Could not start agent "helper": it is gone.');
  assert.strictEqual(find(r.rows, 'j-exit').reason, 'Exited with code 2.');
  assert.strictEqual(find(r.rows, 'j-to').reason, 'Timed out: killed by the hub after the 30-minute limit.');
  assert.strictEqual(find(r.rows, 'j-lost').reason, 'Lost: the process disappeared without an exit code.');
  assert.strictEqual(find(r.rows, 'dr-f').reason, 'The report could not be delivered: timeout.');
  for (const x of r.rows) assert.ok(x.reason.length <= 200);
});

// ---- the day, retention, helpers, coming up --------------------------------------------------------------------------
test('dayStart: the start of the viewer\'s own local today', () => {
  const at = Date.parse('2026-11-28T03:00:00Z');   // 22:00 on the 27th in New York, 08:30 on the 28th in Kolkata
  const zones = { sam: 'America/New_York', owner: 'Asia/Kolkata' };
  const d = (viewer) => build(viewer, deps({ now: () => at, zoneFor: (k) => zones[k] })).dayStart;
  assert.strictEqual(d(SAM), Date.parse('2026-11-27T05:00:00Z'));
  assert.strictEqual(d(ADMIN), Date.parse('2026-11-27T18:30:00Z'));
  assert.strictEqual(build(ADMIN, deps()).dayStart, Date.parse('2026-11-28T00:00:00Z'));
});

test('retention: ended hand-offs, jobs and research runs stay 7 days, newest first', () => {
  const end = (d) => NOW - d;
  const r = build(ADMIN, deps({
    handOffs: () => [ho('ho-00000701', { state: 'done', endedAt: end(7 * DAY - MIN) }), ho('ho-00000702', { state: 'failed', endedAt: end(7 * DAY + MIN) }), ho('ho-00000703', { state: 'done', endedAt: end(HOUR) })],
    jobs: () => [jb('j-in', { status: 'finished', endedAt: iso(end(6 * DAY)) }), jb('j-out', { status: 'finished', endedAt: iso(end(8 * DAY)) })],
    research: () => [{ id: 'dr-in', agent: 'atlas', question: 'q', state: 'delivered', startedAt: end(DAY), endedAt: end(20 * HOUR) }, { id: 'dr-out', agent: 'atlas', question: 'q', state: 'delivered', startedAt: end(9 * DAY), endedAt: end(8 * DAY) }],
  }));
  const ids = r.rows.map((x) => x.id);
  assert.ok(ids.includes('ho-00000701') && ids.includes('j-in') && ids.includes('dr-in'));
  assert.ok(!ids.includes('ho-00000702') && !ids.includes('j-out') && !ids.includes('dr-out'));
  assert.ok(ids.indexOf('ho-00000703') < ids.indexOf('ho-00000701'), 'newest first');
  assert.strictEqual(tv.RETAIN_MS, 7 * DAY);
});

test('helping: counts the working children only; children are never top-level rows; a parent without a line shows its newest helper\'s', () => {
  const hos = [ho('ho-00000801', { folder: null }), ho('ho-00000802', { caller: 'helper', target: 'studio', parentHandOff: 'ho-00000801' }), ho('ho-00000803', { caller: 'helper', target: 'atlas', parentHandOff: 'ho-00000801', state: 'done', endedAt: NOW - MIN }), ho('ho-00000804', { caller: 'studio', target: 'atlas', parentHandOff: 'ho-00000802' })];
  const workers = [{ id: 'w-1', label: 'x', parent: 'helper', createdAt: NOW, handOff: 'ho-00000801' }];
  const r = build(ADMIN, deps({ handOffs: () => hos, workers: () => workers, readStatus: (f) => (f === '/f/ho-00000802' ? { text: '## Now\n- drawing\n', mtimeMs: NOW - MIN } : null) }));
  assert.deepStrictEqual(r.rows.map((x) => x.id), ['ho-00000801']);
  const top = r.rows[0];
  assert.strictEqual(top.children.length, 3);
  assert.strictEqual(top.helping, 2, 'the working sub-hand-off and the worker; not the done one; not the child of a child');
  assert.strictEqual(find(top.children, 'ho-00000802').helping, 1);
  assert.strictEqual(top.statusLine, 'drawing');
  assert.strictEqual(top.statusFrom, 'Studio');
  assert.strictEqual(top.statusAt, NOW - MIN);
});

test('comingUp: active scheduled runs due within 24 h that have not fired, soonest first; none on a hidden agent; neutral for members', () => {
  const sched = [
    { id: 's-late', agent: 'atlas', label: 'evening', status: 'active', nextRunAt: iso(NOW + 20 * HOUR) },
    { id: 's-soon', agent: 'helper', label: 'soon', status: 'active', nextRunAt: iso(NOW + HOUR) },
    { id: 's-far', agent: 'atlas', label: 'far', status: 'active', nextRunAt: iso(NOW + 25 * HOUR) },
    { id: 's-held', agent: 'atlas', label: 'held', status: 'held', nextRunAt: iso(NOW + HOUR) },
    { id: 's-past', agent: 'atlas', label: 'past', status: 'active', nextRunAt: iso(NOW - MIN) },
    { id: 's-vault', agent: 'vault', label: 'vault run', status: 'active', nextRunAt: iso(NOW + HOUR) },
  ];
  const a = build(ADMIN, deps({ scheduled: () => sched }));
  assert.deepStrictEqual(a.comingUp.map((u) => u.id), ['s-soon', 's-vault', 's-late']);
  assert.deepStrictEqual(a.comingUp[2], { id: 's-late', agent: { name: 'atlas', display: 'Atlas', icon: 'A' }, title: 'evening', dueAt: NOW + 20 * HOUR, source: 'scheduled' });
  assert.deepStrictEqual(a.rows, [], 'a scheduled run is never a row');
  const m = build(SAM, member({ scheduled: () => sched }));
  assert.deepStrictEqual(m.comingUp.map((u) => [u.id, u.title]), [['s-soon', 'A scheduled task'], ['s-late', 'A scheduled task']]);
});

// ---- the real readers --------------------------------------------------------------------------------------------
test('jobs lastLine: the last non-empty line of out.log and its file time', () => {
  const { JobRunner } = require('../lib/jobs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv2-jobs-'));
  try {
    const runner = new JobRunner({ dataDir, spawnMode: 'setsid', pollMs: 60000, log: () => {}, defaultCwd: async () => dataDir, notify: async () => {}, agentExists: async () => true });
    runner.jobs.set('job-a', { id: 'job-a', name: 'n', owner: 'helper', status: 'finished', startedAt: iso(NOW), endedAt: iso(NOW), exitCode: 0, command: 'true' });
    assert.strictEqual(runner.lastLine('job-a'), null, 'no output yet');
    fs.mkdirSync(path.join(dataDir, 'jobs', 'job-a'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'jobs', 'job-a', 'out.log'), 'one\ntwo\n  step 3 of 9  \n\n\n');
    const l = runner.lastLine('job-a');
    assert.strictEqual(l.line, 'step 3 of 9');
    assert.ok(Number.isFinite(l.mtimeMs));
    assert.strictEqual(runner.lastLine('nope'), null);
    const row = runner.tasksRows().find((j) => j.id === 'job-a');
    assert.strictEqual(row.exitCode, 0);
    assert.ok(!('command' in row));
    if (runner.stop) runner.stop();
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('hand-offs statusWithTime: the whole STATUS.md and its file time, through the safe reader', async () => {
  const { HandOffs } = require('../lib/hand-offs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv2-ho-'));
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'tv2-files-'));
  try {
    const h = new HandOffs({ dataDir, log: () => {}, now: () => NOW, pollMs: 1e9, filesFolderFor: (a) => path.join(files, a), startTurn: async () => ({ done: new Promise(() => {}) }), deliver: async () => {} });
    const v = await h.create({ caller: 'atlas', target: 'helper', topic: 'Status read', brief: 'b' });
    assert.strictEqual(h.statusWithTime(v.id), null, 'no file yet');
    const long = '# S\n' + 'filler line\n'.repeat(400) + '## Now\n- the newest line\n';
    fs.writeFileSync(path.join(v.folder, 'STATUS.md'), long);
    const s = h.statusWithTime(v.id);
    if (h.procFd) {
      assert.strictEqual(s.text, long, 'not cut: the last lines are the newest');
      assert.ok(Number.isFinite(s.mtimeMs));
      assert.strictEqual(tv.pickStatusLine(s.text), 'the newest line');
      fs.unlinkSync(path.join(v.folder, 'STATUS.md'));
      fs.symlinkSync('/etc/hostname', path.join(v.folder, 'STATUS.md'));
      assert.strictEqual(h.statusWithTime(v.id), null, 'a link is never followed');
    }
    if (h.stop) h.stop();
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(files, { recursive: true, force: true }); }
});

test('consult-queue: every change calls the hook (queued, started, finished)', async () => {
  const cq = require('../lib/consult-queue');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv2-cq-'));
  const seen = [];
  cq.setOnChange((why) => seen.push(why));
  try {
    const q = new cq.ConsultQueue({ file: path.join(dir, 'q.json') });
    q.enqueue({ from: 'atlas', to: 'studio', prompt: 'p' });
    assert.strictEqual(seen.length, 1);
    await q.drain({ isActive: () => false, run: async () => 'answer' });
    assert.ok(seen.length >= 3, 'started and finished too');
    assert.ok(seen.every((w) => w === 'consult'));
  } finally { cq.setOnChange(null); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('research: the stage time is set when the stage label changes', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'research.js'), 'utf8');
  assert.match(src, /if \(nextLabel !== run\.stageLabel \|\| !run\.stageAt\) run\.stageAt = now\(\);/);
});

// ---- review r1 (blockers) ----
test('r1: a member never gets a research run\'s own stage words (they can carry the question): a fixed "Researching" instead', () => {
  const run = { id: 'dr-9', agent: 'helper', question: 'private question', state: 'running', startedAt: NOW - HOUR, stage: 'select', stageLabel: 'Checking the price for the private thing', stageAt: NOW - 2 * MIN };
  const m = build(SAM, member({ research: () => [run] }));
  assert.strictEqual(find(m.rows, 'dr-9').statusLine, 'Researching.');
  assert.ok(!JSON.stringify(m).includes('private thing'));
  const a = build(ADMIN, deps({ research: () => [run] }));
  assert.strictEqual(find(a.rows, 'dr-9').statusLine, 'Choosing the sources to read.');
});

test('r1: a question meant for a member is gone once they lose access to the asking agent', () => {
  const q = { requestId: 'rq-1', agent: 'vault', question: 'Shall I go on?', adminOnly: false, forUser: 'sam', at: NOW - MIN };
  const m = build(SAM, member({ questions: () => [q] }));
  assert.ok(!JSON.stringify(m).includes('rq-1'));
  assert.ok(!JSON.stringify(m).includes('vault'));
  const ok = build(SAM, member({ questions: () => [{ ...q, agent: 'helper' }] }));
  assert.ok(JSON.stringify(ok).includes('rq-1'), 'with access, their own question shows');
});

test('r1: a tool confirmation is Waiting for you only for an admin (only an admin can answer it)', () => {
  const c = { requestId: 'tc-1', agent: 'helper', at: NOW - MIN };
  const m = build(SAM, member({ toolConfirms: () => [c] }));
  assert.ok(!JSON.stringify(m).includes('tc-1'));
  assert.ok(!m.rows.some((r) => r.state === 'waiting_you'));
  const a = build(ADMIN, deps({ toolConfirms: () => [c] }));
  assert.ok(JSON.stringify(a).includes('tc-1'));
});
