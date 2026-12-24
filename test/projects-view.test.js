'use strict';
// Tasks view v3, the server (lib/tasks-view buildProjects; contract share/common/leads/beacon/tasks-view-2/contract-v3.md): the work
// grouped into projects (recorded or derived), one item per resumed hand-off, the roll-up, the lead's own word (the `project` tool,
// lib/project-tool), ETA, housekeeping for admins only, what members see, and the lead guidance behind the behaviour change
// 'project-titles'. lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('projects-view-');
const L = (p) => require(path.join(ISO.lib, p));
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'lead', display: 'Lead', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
  { name: 'helper', display: 'Helper', category: 'worker', model: 'claude-sdk/claude-sonnet-5-5' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });

const tv = L('tasks-view');
after(() => { try { fs.rmSync(ISO.root, { recursive: true, force: true }); } catch { /* left for the OS */ } });

const NOW = Date.parse('2026-11-29T15:00:00Z');
const MIN = 60000;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const DISPLAY = { lead: 'Lead', helper: 'Helper', vault: 'Vault', studio: 'Studio' };
const PJ = 'pj-0000aaaa';
const PJ2 = 'pj-0000bbbb';

function deps(over = {}) {
  return {
    handOffs: () => [], jobs: () => [], workers: () => [], scheduled: () => [], research: () => [], turns: () => [],
    consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [],
    activity: () => new Map(), projects: () => [], turnProject: () => null,
    display: (n) => DISPLAY[n] || n, icon: (n) => (n === 'lead' ? 'L' : null),
    canAccessAgent: () => true, isAdmin: true, now: () => NOW,
    readStatus: () => null, zoneFor: () => 'UTC', personName: (k) => ({ sam: 'Sam', owner: 'Owner Person' }[k] || null),
    ...over,
  };
}
const ADMIN = { key: 'owner', isAdmin: true };
const SAM = { key: 'sam', isAdmin: false };
const member = (over = {}) => deps({ isAdmin: false, canAccessAgent: (n) => n !== 'vault', ...over });
const ho = (id, o = {}) => ({ id, caller: 'lead', target: 'helper', topic: `topic ${id}`, folder: `/f/${id}`, state: 'running', createdAt: NOW - HOUR, startedAt: NOW - HOUR, progressAt: NOW - MIN, endedAt: null, ...o });   // progressAt: a running hand-off with a sign of life in the last 15 minutes (tasks-view liveness)
const jb = (id, o = {}) => ({ id, name: `job ${id}`, owner: 'helper', status: 'running', startedAt: iso(NOW - 10 * MIN), endedAt: null, handOff: null, exitCode: null, note: null, ...o });
const proj = (id, o = {}) => ({ id, title: `Project ${id}`, summary: `What ${id} is.`, person: { key: 'sam', words: 'please do it', at: NOW - 2 * HOUR, ref: null }, lead: 'lead', createdAt: NOW - 2 * HOUR, updatedAt: NOW - HOUR, state: null, decision: null, result: null, eta: null, ...o });
const build = (viewer, d) => tv.buildProjects({ viewer, deps: d });
const P = (r, id) => r.projects.find((p) => p.id === id);
const W = (p, id) => p.work.find((w) => w.id === id);
const OP = { key: 'sam', name: 'Sam', text: 'make the stick', at: NOW - 2 * HOUR };

// ---- the response and grouping (rule 1) -----------------------------------------------------------------------------------
test('v3 shape: projects and housekeeping; work with a project goes to it, the rest is housekeeping', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ)],
    handOffs: () => [ho('ho-00000001', { project: PJ, originPerson: OP })],
    jobs: () => [jb('j-in', { project: PJ }), jb('j-hk', { owner: 'lead' })],
    research: () => [{ id: 'dr-1', agent: 'lead', question: 'what fits', state: 'running', startedAt: NOW - 20 * MIN, stageLabel: 'Reading sources', stageAt: NOW - MIN, project: PJ }],
    consults: () => [{ agent: 'studio', turnId: 't-c', from: 'lead', text: 'check the plan', startedAt: NOW - 3 * MIN }],
    turnProject: (a) => (a === 'studio' ? PJ : null),
    activity: () => new Map([['studio', { text: 'consulted by lead', at: NOW - 3 * MIN }]]),
  }));
  assert.deepEqual(Object.keys(r), ['ok', 'v', 'now', 'dayStart', 'projects', 'scheduled', 'housekeeping']);   // 'scheduled': the Scheduled group (tasks-live change)
  assert.equal(r.v, 3);
  const p = P(r, PJ);
  assert.deepEqual(Object.keys(p), ['id', 'title', 'what', 'lead', 'helping', 'state', 'line', 'lineAt', 'eta', 'waitingSince', 'startedAt', 'endedAt', 'person', 'who', 'link', 'work', 'stop']);   // 'stop': added by the Tasks follow-ups (a project with open work)
  assert.equal(p.title, `Project ${PJ}`);
  assert.equal(p.what, `What ${PJ} is.`);
  assert.deepEqual(p.lead, { name: 'lead', display: 'Lead', icon: 'L' });
  assert.deepEqual(p.work.map((w) => w.kind).sort(), ['Background job', 'Research', 'Review', 'Task']);
  for (const w of p.work) assert.deepEqual(Object.keys(w).filter((k) => k !== 'stoppable'), ['id', 'kind', 'agent', 'state', 'title', 'line', 'lineAt', 'endedAt', 'dueAt', 'resumed']);
  // tasks-live change: a running job with no project is a row of its own for an admin (a one-item "solo-" project), not housekeeping
  assert.deepEqual(r.housekeeping.map((w) => w.id), []);
  assert.deepEqual(r.projects.filter((x) => x.id.startsWith('solo-')).map((x) => x.id), ['solo-j-hk']);
  assert.equal(p.helping, 2, 'helper and studio, not the lead');
  assert.deepEqual(p.who, ['Lead', 'Helper', 'Studio']);
  assert.deepEqual(p.person, { name: 'Sam', words: 'please do it', at: NOW - 2 * HOUR, own: false });
});

test('derived projects: a hand-off with originPerson starts one; its children, jobs and workers join; one without a person is housekeeping', () => {
  const r = build(ADMIN, deps({
    handOffs: () => [
      ho('ho-00000010', { originPerson: OP, topic: 'Next USB stick image', summary: 'The next stick, rebuilt.', createdAt: NOW - 2 * HOUR }),
      ho('ho-00000011', { originPerson: OP, topic: 'Stick checks', createdAt: NOW - HOUR }),   // same person, time and caller: same project
      ho('ho-00000012', { parentHandOff: 'ho-00000010', caller: 'helper', target: 'studio', topic: 'Sub-step' }),
      ho('ho-00000013', { topic: 'Nightly tidy' }),
    ],
    jobs: () => [jb('j-1', { handOff: 'ho-00000012' })],
    workers: () => [{ id: 'w-1', parent: 'helper', label: 'reader', createdAt: iso(NOW - MIN), handOff: 'ho-00000010' }],
  }));
  // tasks-live change: the running hand-off with no person and no project is a standalone row, not housekeeping
  assert.deepEqual(r.projects.map((p) => p.id).sort(), ['dp-ho-00000010', 'solo-ho-00000013']);
  const p = P(r, 'dp-ho-00000010');
  assert.equal(p.title, 'Next USB stick image');
  assert.equal(p.what, 'The next stick, rebuilt.');
  assert.deepEqual(p.work.map((w) => w.id).sort(), ['ho-00000010', 'ho-00000011', 'ho-00000012', 'j-1', 'w-1']);
  assert.deepEqual(r.housekeeping.map((w) => w.id), []);
  assert.equal(P(r, 'solo-ho-00000013').title, 'Nightly tidy');
});

// ---- one item per resumed hand-off (rule 2) ----------------------------------------------------------------------------
test('a hand-off and the ones that continue it are one item: continues, or a "Resume" topic of the same target and caller', () => {
  const r = build(ADMIN, deps({
    handOffs: () => [
      ho('ho-00000020', { project: PJ, topic: 'Fix unreadable answers', state: 'interrupted', createdAt: NOW - 5 * HOUR, endedAt: NOW - 4 * HOUR }),
      ho('ho-00000021', { project: PJ, topic: 'Resume: Fix unreadable answers (ho-00000020)', state: 'interrupted', createdAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR }),
      ho('ho-00000022', { project: PJ, topic: 'Carry on', continues: 'ho-00000021', state: 'running', createdAt: NOW - HOUR }),
    ],
    projects: () => [proj(PJ)],
  }));
  const p = P(r, PJ);
  assert.equal(p.work.length, 1);
  const w = p.work[0];
  assert.equal(w.id, 'ho-00000020');
  assert.equal(w.title, 'Fix unreadable answers');
  assert.equal(w.state, 'working', 'the newest record gives the state');
  assert.equal(w.resumed, 2);
  assert.equal(w.endedAt, null);
});

// ---- the roll-up (rule 3) --------------------------------------------------------------------------------------------
test('waiting_you: a question of an item\'s agent; the line is the question in full, the link the question, waitingSince the question time', () => {
  const long = 'Approve step 0 of the plan? '.repeat(12).trim();
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ)],
    handOffs: () => [ho('ho-00000030', { project: PJ })],
    activity: () => new Map([['helper', { text: 'reading files', at: NOW - 90 * MIN }]]),
    turnProject: (a) => (a === 'helper' ? PJ : null),   // the helper's running hand-off turn carries the hand-off's project
    questions: () => [{ requestId: 'rq-1', agent: 'helper', question: long, adminOnly: false, forUser: null, at: NOW - 3 * MIN }],
  }));
  const p = P(r, PJ);
  assert.equal(p.state, 'waiting_you');
  assert.deepEqual(p.line, { label: 'Needs your answer:', text: long });
  assert.ok(long.length > 200);
  assert.deepEqual(p.link, { kind: 'question', agent: 'helper', at: iso(NOW - 3 * MIN), turnId: null, requestId: 'rq-1' });   // at: when it was asked (the waiting-for-you contract)
  assert.equal(p.waitingSince, NOW - 3 * MIN);
  assert.equal(p.eta, null);
  assert.equal(p.work[0].state, 'waiting_you');
});

test('working: an item working, or only the lead\'s own turn on it (Now: its activity line)', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ), proj(PJ2)],
    handOffs: () => [ho('ho-00000040', { project: PJ })],
    readStatus: (f) => (f === '/f/ho-00000040' ? { text: '## Now\n- Measuring memory', mtimeMs: NOW - 7 * MIN } : null),
    activity: () => new Map([['lead', { text: 'replying to you', at: NOW - MIN }]]),
    turnProject: (a) => (a === 'lead' ? PJ2 : null),
    turns: () => [{ agent: 'lead', turnId: 't-9', personKey: 'owner', text: 'go', startedAt: NOW - MIN, step: null }],
  }));
  const a = P(r, PJ);
  assert.equal(a.state, 'working');
  assert.deepEqual(a.line, { label: 'Now:', text: 'Measuring memory' });
  assert.equal(a.lineAt, NOW - 7 * MIN);
  const b = P(r, PJ2);
  assert.equal(b.state, 'working');
  assert.deepEqual(b.line, { label: 'Now:', text: 'Replying to you' });
  assert.deepEqual(b.work, []);
});

test('queued: always "Not started:", with what it waits for in lowercase words', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ), proj(PJ2)],
    handOffs: () => [
      ho('ho-00000050', { project: PJ, state: 'queued', startedAt: null, target: 'studio' }),
      ho('ho-00000051', { project: PJ2, state: 'interrupted', target: 'vault', createdAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR }),
      ho('ho-00000052', { project: PJ2, state: 'queued', startedAt: null, target: 'vault', continues: 'ho-00000051' }),
      ho('ho-00000053', { state: 'running', target: 'vault', topic: 'Simple mode fix' }),
    ],
  }));
  const a = P(r, PJ);
  assert.equal(a.state, 'queued');
  assert.deepEqual(a.line, { label: 'Not started:', text: 'waits for Studio to be free.' });
  const b = P(r, PJ2);
  assert.equal(b.state, 'queued');
  assert.deepEqual(b.line, { label: 'Not started:', text: 'waits for \u201CSimple mode fix\u201D to finish.' });
});

test('done: the result is the first sentence of the newest report from the record, linking to its report turn; else the lead\'s chat as the report', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ), proj(PJ2)],
    handOffs: () => [
      ho('ho-00000060', { project: PJ, state: 'done', endedAt: NOW - 3 * HOUR, result: 'Older report. More.' }),
      ho('ho-00000061', { project: PJ, state: 'done', endedAt: NOW - HOUR, result: '## Report\n\n**Refresh now shows "Updated just now"** and the rest works. Details follow.' }),
      ho('ho-00000062', { project: PJ2, state: 'done', endedAt: NOW - HOUR, result: '' }),
    ],
    reportTurnOf: (rec) => (rec.id === 'ho-00000061' ? 'turn-r1' : null),
  }));
  const a = P(r, PJ);
  assert.equal(a.state, 'done');
  assert.deepEqual(a.line, { label: 'Result:', text: 'Refresh now shows "Updated just now" and the rest works.' });
  assert.deepEqual(a.link, { kind: 'report', agent: 'lead', turnId: 'turn-r1', requestId: null });
  assert.equal(a.endedAt, NOW - HOUR);
  assert.equal(a.eta, null);
  const b = P(r, PJ2);
  assert.deepEqual(b.line, { label: 'Result:', text: 'The answer is in the chat with Lead.' });
  assert.deepEqual(b.link, { kind: 'report', agent: 'lead', turnId: null, requestId: null });
});

test('failed and stopped come from the newest ended item; failed links the lead\'s chat', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ), proj(PJ2)],
    handOffs: () => [
      ho('ho-00000070', { project: PJ, state: 'done', endedAt: NOW - 3 * HOUR, result: 'Fine.' }),
      ho('ho-00000071', { project: PJ, state: 'failed', endedAt: NOW - HOUR, error: 'the build broke at step 4. more text' }),
      ho('ho-00000072', { project: PJ2, state: 'cancelled', endedAt: NOW - HOUR }),
    ],
  }));
  const a = P(r, PJ);
  assert.equal(a.state, 'failed');
  assert.deepEqual(a.line, { label: 'Failed:', text: 'The build broke at step 4.' });
  assert.deepEqual(a.link, { kind: 'chat', agent: 'lead', turnId: null, requestId: null });
  const b = P(r, PJ2);
  assert.equal(b.state, 'stopped');
  assert.deepEqual(b.line, { label: 'Stopped:', text: 'Stopped before it finished.' });
});

test('the lead\'s state wins: waiting_you with its decision over working parts; done with its own result', () => {
  const r = build(ADMIN, deps({
    projects: () => [
      proj(PJ, { state: 'waiting_you', decision: { text: 'Approve step 0?', ref: { agent: 'lead', turnId: 't-7' }, at: NOW - 4 * MIN }, updatedAt: NOW - MIN }),
      proj(PJ2, { state: 'done', result: { text: 'Plan delivered: 4 steps.', ref: { agent: 'lead', turnId: 't-8' }, at: NOW - 2 * MIN }, updatedAt: NOW - 2 * MIN }),
    ],
    handOffs: () => [ho('ho-00000080', { project: PJ }), ho('ho-00000081', { project: PJ2 })],
  }));
  const a = P(r, PJ);
  assert.equal(a.state, 'waiting_you');
  assert.deepEqual(a.line, { label: 'Needs your answer:', text: 'Approve step 0?' });
  assert.equal(a.waitingSince, NOW - 4 * MIN);
  assert.deepEqual(a.link, { kind: 'question', agent: 'lead', at: iso(NOW - 4 * MIN), turnId: 't-7', requestId: null });
  const b = P(r, PJ2);
  assert.equal(b.state, 'done');
  assert.deepEqual(b.line, { label: 'Result:', text: 'Plan delivered: 4 steps.' });
  assert.deepEqual(b.link, { kind: 'report', agent: 'lead', turnId: 't-8', requestId: null });
  assert.equal(b.endedAt, NOW - 2 * MIN);
});

// ---- ETA (rule 5) ----------------------------------------------------------------------------------------------------
test('ETA: the latest of the open parts\' ETAs or the lead\'s own; late only 5 minutes after it', () => {
  const status = { '/f/ho-00000090': 'ETA: 15:30\n- doing a', '/f/ho-00000091': 'ETA: 16:10\n- doing b' };
  const d = (over) => deps({ handOffs: () => [ho('ho-00000090', { project: PJ }), ho('ho-00000091', { project: PJ })], readStatus: (f) => (status[f] ? { text: status[f], mtimeMs: NOW - 10 * MIN } : null), activity: () => new Map([['helper', { text: 'working', at: NOW }]]), ...over });   // the helper's turn is running, so both hand-offs are live at any time
  let p = P(build(ADMIN, d({ projects: () => [proj(PJ)] })), PJ);
  assert.deepEqual(p.eta, { at: Date.parse('2026-11-29T16:10:00Z'), late: false });
  p = P(build(ADMIN, d({ projects: () => [proj(PJ, { eta: Date.parse('2026-11-29T17:00:00Z') })] })), PJ);
  assert.deepEqual(p.eta, { at: Date.parse('2026-11-29T17:00:00Z'), late: false });
  p = P(build(ADMIN, d({ projects: () => [proj(PJ)], now: () => Date.parse('2026-11-29T16:14:00Z') })), PJ);
  assert.equal(p.eta.late, false, '4 minutes after: not late yet');
  p = P(build(ADMIN, d({ projects: () => [proj(PJ)], now: () => Date.parse('2026-11-29T16:16:00Z') })), PJ);
  assert.equal(p.eta.late, true);
});

// ---- housekeeping and members (rules 6, 7) ------------------------------------------------------------------------------
test('housekeeping is for admins only; a member gets []', () => {
  // an ended job with no project is housekeeping; a running one is a row of its own (admins only: tasks-live change)
  const d = (o) => ({ jobs: () => [jb('j-hk', { owner: 'helper', status: 'finished', endedAt: iso(NOW - HOUR) }), jb('j-run', { owner: 'helper' })], ...o });
  const a = build(ADMIN, deps(d()));
  assert.deepEqual(a.housekeeping.map((w) => w.id), ['j-hk']);
  assert.deepEqual(a.projects.map((p) => p.id), ['solo-j-run']);
  const m = build(SAM, member(d()));
  assert.deepEqual(m.housekeeping, []);
  assert.deepEqual(m.projects, []);
});

test('members: only their own projects; agents they may not access are "Another agent"; neutral titles, no job lines, "Researching"', () => {
  let jobLines = 0;
  const r = build(SAM, member({
    projects: () => [proj(PJ), proj(PJ2, { person: { key: 'someone-else', words: 'theirs', at: NOW - HOUR, ref: null } }), proj('pj-0000cccc', { lead: 'vault' })],
    handOffs: () => [ho('ho-000000a0', { project: PJ, target: 'vault', originPerson: OP }), ho('ho-000000a1', { project: PJ2 }), ho('ho-000000a2', { project: 'pj-0000cccc', caller: 'vault' })],
    jobs: () => [jb('j-a', { project: PJ, name: 'secret build' })],
    jobLine: () => { jobLines++; return { line: '/home/x/secret', mtimeMs: NOW }; },
    research: () => [{ id: 'dr-a', agent: 'helper', question: 'private question', state: 'running', startedAt: NOW - HOUR, stageLabel: 'Reading private question sources', stageAt: NOW - MIN, project: PJ }],
    workers: () => [{ id: 'w-a', parent: 'helper', label: 'secret label', createdAt: iso(NOW - MIN), project: PJ }],
    scheduled: () => [{ id: 's-a', agent: 'helper', label: 'secret schedule', status: 'active', nextRunAt: iso(NOW + HOUR), project: PJ }],
  }));
  assert.deepEqual(r.projects.map((p) => p.id).sort(), [PJ, 'pj-0000cccc']);
  const p = P(r, PJ);
  assert.equal(p.person.own, true);
  const h = W(p, 'ho-000000a0');
  assert.deepEqual(h.agent, { name: null, display: 'Another agent', icon: null });
  assert.equal(h.line, null);
  assert.equal(W(p, 'j-a').title, 'A background job');
  assert.equal(W(p, 'j-a').line, null);
  assert.equal(jobLines, 0, 'a member never gets a job\'s output line');
  assert.equal(W(p, 'dr-a').title, 'A research run');
  assert.equal(W(p, 'dr-a').line, 'Researching.');
  assert.equal(W(p, 'w-a').title, 'A temporary worker');
  // tasks-live change: a task waiting for a later time is in the Scheduled list (not a part of the project), with a neutral name for a member
  assert.equal(W(p, 's-a'), undefined);
  assert.deepEqual(r.scheduled.map((x) => [x.id, x.title, x.dueAt, x.project]), [['s-a', 'A scheduled task', NOW + HOUR, `Project ${PJ}`]]);
  assert.deepEqual(P(r, 'pj-0000cccc').lead, { name: null, display: 'Another agent', icon: null });
  assert.ok(!JSON.stringify(r).includes('Vault') && !JSON.stringify(r).includes('secret') && !JSON.stringify(r).includes('private'));
});

test('retention: an ended project shows for 7 days', () => {
  const d = (ended) => deps({ projects: () => [proj(PJ, { updatedAt: ended })], handOffs: () => [ho('ho-000000b0', { project: PJ, state: 'done', endedAt: ended, result: 'Done.' })] });
  assert.equal(build(ADMIN, d(NOW - 6 * DAY)).projects.length, 1);
  assert.equal(build(ADMIN, d(NOW - 8 * DAY)).projects.length, 0);
});

test('GET /api/tasks answers with buildProjects; realDeps has projects() and turnProject; buildTasks (v2) stays exported', () => {
  const v2 = tv.buildTasks({ viewer: ADMIN, deps: deps() });
  assert.deepEqual(Object.keys(v2), ['ok', 'v', 'now', 'dayStart', 'rows', 'comingUp']);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /if \(pathname === '\/api\/tasks' && req\.method === 'GET'\) \{[\s\S]{0,1200}?tasksLib\.buildProjects\(\{ viewer: \{ key: tvKey, isAdmin: tvAdmin, isOwner: tvOwner \}, deps \}\)/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'tasks-view.js'), 'utf8');
  assert.match(src, /projects: \(\) => require\('\.\/projects'\)\.getProjects\(\)\.list\(\),/);
  assert.match(src, /turnProject: \(agent\) => sdk\.turnProjectOf\(agent\),/);
});

// ---- the project tool -----------------------------------------------------------------------------------------------
const pt = L('project-tool');
function fakeStore(list) {
  const items = new Map(list.map((p) => [p.id, { ...p }]));
  const calls = [];
  return { calls, has: (id) => items.has(id), get: (id) => (items.has(id) ? { ...items.get(id) } : null), update: (id, f) => { calls.push([id, f]); const n = { ...items.get(id), ...f }; items.set(id, n); return n; } };
}

test('project tool: the spec (name project, every argument optional) and what it sets', () => {
  assert.equal(pt.SPEC.name, 'project');
  assert.deepEqual(Object.keys(pt.SPEC.params), ['project', 'title', 'summary', 'state', 'decision', 'result', 'eta', 'design']);   // design: gated by design-records
  for (const p of Object.values(pt.SPEC.params)) assert.equal(p.optional, true);
  const store = fakeStore([proj(PJ), proj(PJ2, { lead: 'other' })]);
  const d = { store, resolve: () => ({ project: PJ }), turnProject: () => PJ, turnId: 'turn-5', etaAt: (h, m) => Date.UTC(2026, 10, 29, h, m), now: () => NOW };
  const out = pt.runTool({ state: 'waiting_you', decision: 'Approve step 0?', eta: '16:30' }, 'lead', d);
  assert.equal(out, `Project ${PJ} ("Project ${PJ}"): set state waiting_you, decision, eta 16:30.`);
  assert.deepEqual(store.calls[0], [PJ, { state: 'waiting_you', decision: { text: 'Approve step 0?', ref: { agent: 'lead', turnId: 'turn-5' }, at: NOW }, eta: Date.UTC(2026, 10, 29, 16, 30) }]);
  assert.match(pt.runTool({ state: 'clear', result: 'Delivered.' }, 'lead', d), /set state cleared, result\./);
  assert.deepEqual(store.calls[1][1], { state: null, result: { text: 'Delivered.', ref: { agent: 'lead', turnId: 'turn-5' }, at: NOW } });
  assert.match(pt.runTool({ state: 'running' }, 'lead', d), /^Unknown state "running"/);
  assert.match(pt.runTool({ eta: 'soon' }, 'lead', d), /HH:MM/);
  assert.match(pt.runTool({ project: PJ2, state: 'done' }, 'lead', d), /is not yours/);
  assert.match(pt.runTool({ project: 'pj-0000ffff' }, 'lead', d), /^No project pj-0000ffff\./);
  assert.match(pt.runTool({ state: 'done' }, 'lead', { ...d, resolve: () => ({ project: null }) }), /no project, so nothing was set/);
  assert.equal(store.calls.length, 2, 'a refusal changes nothing');
});

const sdk = L('sdk-chat');
L('agents').getAgentsSync(true);
const { turnRegistry } = sdk.__turn;
const { ownerTurnAgents } = sdk.__teamPlan;
const store = L('projects').getProjects();
function typedTurn(agent, turnId) {
  turnRegistry.set(agent, { turnId, origin: { kind: 'user' }, startedAt: new Date(NOW).toISOString(), personKey: 'owner', typed: 'make the next stick', abortController: new AbortController(), tigerTeam: false });
  ownerTurnAgents.add(agent);
  return () => { turnRegistry.delete(agent); ownerTurnAgents.delete(agent); };
}

test('project tool in the hub: registered beside hand_off on both tool paths; a typed turn with none starts a project, the ref is the turn', async () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.equal((src.match(/(?:=> |await )runProjectTool\(args, agentName, consultationDepth\)/g) || []).length, 2, 'the gateway list and the SDK server');
  assert.match(src, /hub: \/\^\(RestartHub\|for_owner\|hand_off\|hand_off_list\|hand_off_note\|hand_off_cancel\|project\)\$\//);
  const done = typedTurn('lead', 'turn-typed-1');
  try {
    const out = await sdk.runProjectTool({ title: 'Next USB stick image', state: 'waiting_you', decision: 'Build it now?' }, 'lead', 0);
    const id = /Project (pj-[0-9a-f]{8})/.exec(out)[1];
    const p = store.get(id);
    assert.equal(p.title, 'Next USB stick image');
    assert.equal(p.state, 'waiting_you');
    assert.deepEqual(p.decision.ref, { agent: 'lead', turnId: 'turn-typed-1' });
    assert.ok(Number.isFinite(p.decision.at), 'the time it was asked is kept (waitingSince)');
    assert.equal(sdk.turnProjectOf('lead'), id, 'the turn now has the project, so later work joins it');
    const again = await sdk.runProjectTool({ result: 'Built.' }, 'lead', 0);
    assert.match(again, new RegExp(`^Project ${id} .*set result, state done\\.$`));
    assert.equal(store.get(id).result.text, 'Built.');
    assert.equal(store.get(id).state, 'done', 'a result without a state ends the project');
  } finally { done(); }
  assert.match(await sdk.runProjectTool({}, 'lead', 1), /only in your own turns/, 'a consultation or hand-off turn: refused');
  assert.match(await sdk.runProjectTool({}, 'helper', 0), /only in your own turns/, 'an agent with no hand_off');
});

// ---- the guidance behind the behaviour change 'project-titles' ---------------------------------------------------------
test('behaviour change project-titles: a manifest entry; the lead guidance only while it is on; tool and view work with it off', async () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'behaviour-changes.json'), 'utf8'));
  const e = m.changes.find((c) => c.id === 'project-titles');
  assert.ok(e && e.leadMay === true && !e.quiet);
  for (const k of ['title', 'changes', 'benefits', 'costs', 'check', 'on', 'off']) assert.ok(typeof e[k] === 'string' && e[k].length > 10, k);
  const bc = L('behaviour-changes');
  const real = bc.isOn;
  try {
    bc.isOn = (id, o) => (id === 'project-titles' ? false : real(id, o));
    assert.equal(sdk.projectGuidanceFor('lead', 0), '');
    const done = typedTurn('lead', 'turn-off-1');
    try { assert.match(await sdk.runProjectTool({ title: 'Works while off', state: 'working' }, 'lead', 0), /set (title, )?state working/); } finally { done(); }
    bc.isOn = (id, o) => (id === 'project-titles' ? true : real(id, o));
    const text = sdk.projectGuidanceFor('lead', 0);
    assert.equal(text, pt.GUIDANCE);
    assert.match(text, /hand_off, run_job, schedule_task and deep_research a plain `summary`/);
    assert.match(text, /plain `title`/);
    assert.match(text, /call `project` with `state: 'waiting_you'` and the `decision`/);
    assert.match(text, /call `project` with the `result`/);
    assert.equal(sdk.projectGuidanceFor('lead', 1), '', 'not in a consultation or hand-off turn');
    assert.equal(sdk.projectGuidanceFor('helper', 0), '', 'not for an agent without hand_off');
  } finally { bc.isOn = real; }
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  // the gateway appends it on its own line; the SDK and Codex add it at the end of their visuals text (the team-guidance lines stay as pinned)
  assert.equal((src.match(/systemPrompt \+= projectGuidanceFor\(agentName, consultationDepth\);/g) || []).length, 1, 'gateway');
  assert.equal((src.match(/\(await hubBriefTextFor\(agentName\)\) \+ projectGuidanceFor\(agentName, options\.consultationDepth \|\| 0\);/g) || []).length, 2, 'SDK and Codex instructions');
  // the view never asks for the change: projects show with it off
  assert.equal(build(ADMIN, deps({ projects: () => [proj(PJ)], handOffs: () => [ho('ho-000000c0', { project: PJ })] })).projects.length, 1);
});

// ---- Beacon's review of part 2 ----
test('a question that belongs to no project is never left out: it is its own Waiting for you row', () => {
  const q = { requestId: 'rq-9', agent: 'studio', question: 'Which photo should go first?', adminOnly: false, forUser: null, at: NOW - 3 * MIN };
  const r = build(ADMIN, deps({ questions: () => [q] }));
  const p = r.projects.find((x) => x.id === 'question-rq-9');
  assert.ok(p, 'listed');
  assert.equal(p.state, 'waiting_you');
  assert.equal(p.line.text, 'Which photo should go first?');
  assert.equal(p.waitingSince, NOW - 3 * MIN);
  assert.deepEqual(p.link, { kind: 'question', agent: 'studio', turnId: null, requestId: 'rq-9' });
});

test('the person typing to the lead clears the lead\'s own "waiting_you" for that person (and only theirs)', () => {
  const a = store.create({ title: 'Approve the plan', lead: 'helper', person: { key: 'sam', words: 'x', at: NOW, ref: null } });
  const b = store.create({ title: 'Other person', lead: 'helper', person: { key: 'kim', words: 'y', at: NOW, ref: null } });
  store.update(a.id, { state: 'waiting_you', decision: 'Go ahead?' });
  store.update(b.id, { state: 'waiting_you', decision: 'Go ahead?' });
  sdk.__projects.clearWaitingFor('helper', 'sam');
  assert.equal(store.get(a.id).state, null);
  assert.equal(store.get(b.id).state, 'waiting_you');
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.match(src, /if \(turnTrack\.personKey && \(!turnOrigin \|\| !turnOrigin\.kind \|\| turnOrigin\.kind === 'user'\)\) clearWaitingFor\(agent, turnTrack\.personKey\);/);
});

// ---- round 1 fixes (share/common/leads/beacon/tasks-view-2/r1-fixes.md) ----------------------------------------------------
const P1 = { key: 'person-one', name: 'Person One', text: 'first ask', at: NOW - 6 * HOUR };
const P2 = { key: 'person-two', name: 'Person Two', text: 'second ask', at: NOW - 6 * HOUR };
const allItems = (r) => [...r.projects.flatMap((p) => (p.id.startsWith('solo-') ? [{ id: p.id.slice(5), state: p.state, resumed: 0 }] : p.work)), ...r.housekeeping];   // a standalone row (solo-) stands for its one item

test('r1 fix 1: a "Resume" topic or continues joins only the same person and project; continues joins the head of its chain', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ), proj(PJ2)],
    handOffs: () => [
      ho('ho-000001a0', { originPerson: P1, topic: 'Build the image', state: 'interrupted', createdAt: NOW - 5 * HOUR, endedAt: NOW - 4 * HOUR }),
      ho('ho-000001a1', { originPerson: P2, topic: 'Resume: Build the image', createdAt: NOW - HOUR }),                    // another person: its own item
      ho('ho-000001a2', { originPerson: P2, topic: 'Carry on', continues: 'ho-000001a0', createdAt: NOW - 50 * MIN }),   // another person: its own item
      ho('ho-000001b0', { project: PJ, target: 'studio', topic: 'Tidy', state: 'done', result: 'Tidied.', createdAt: NOW - 4 * HOUR, endedAt: NOW - 3 * HOUR }),
      ho('ho-000001b1', { target: 'studio', topic: 'Resume: Tidy', createdAt: NOW - HOUR }),                            // no project vs PJ: its own item
      ho('ho-000001c0', { project: PJ2, target: 'vault', state: 'interrupted', createdAt: NOW - 5 * HOUR, endedAt: NOW - 4 * HOUR }),
      ho('ho-000001c1', { project: PJ2, target: 'vault', continues: 'ho-000001c0', state: 'interrupted', createdAt: NOW - 3 * HOUR, endedAt: NOW - 2 * HOUR }),
      ho('ho-000001c2', { project: PJ2, target: 'vault', continues: 'ho-000001c0', createdAt: NOW - HOUR }),             // c0 is taken: joins its head c1
    ],
  }));
  const ids = allItems(r).map((w) => w.id).sort();
  assert.deepEqual(ids, ['ho-000001a0', 'ho-000001a1', 'ho-000001a2', 'ho-000001b0', 'ho-000001b1', 'ho-000001c0']);
  for (const id of ['ho-000001a0', 'ho-000001a1', 'ho-000001a2', 'ho-000001b0', 'ho-000001b1']) assert.equal(allItems(r).find((w) => w.id === id).resumed, 0, id);
  const c = W(P(r, PJ2), 'ho-000001c0');
  assert.equal(c.resumed, 2, 'A <- R1 <- R2 is one item');
  assert.equal(c.state, 'working', 'the newest record (R2) gives the state');
});

test('r1 fix 3: a question goes to the asking agent\'s running-turn project, or none; with no running turn, a project of the same person', () => {
  const q = (id, agent, o = {}) => ({ requestId: id, agent, question: `Question ${id}?`, adminOnly: false, forUser: null, at: NOW - 2 * MIN, ...o });
  // a running turn with no project (a typed turn): the question is its own row, even though the agent leads a project with open work
  let r = build(ADMIN, deps({
    projects: () => [proj(PJ)],
    handOffs: () => [ho('ho-000002a0', { project: PJ })],
    activity: () => new Map([['lead', { text: 'replying to you', at: NOW - MIN }]]),
    turns: () => [{ agent: 'lead', turnId: 't-1', personKey: 'sam', text: 'hi', startedAt: NOW - MIN, step: null }],
    questions: () => [q('rq-a', 'lead')],
  }));
  assert.equal(P(r, PJ).state, 'working', 'no guessed project');
  assert.equal(P(r, 'question-rq-a').state, 'waiting_you');
  // no running turn: the project of that agent whose person is the question's person
  const two = (o) => deps({
    projects: () => [proj(PJ, { person: { key: 'person-one', words: 'a', at: NOW - HOUR, ref: null } }), proj(PJ2, { person: { key: 'person-two', words: 'b', at: NOW - HOUR, ref: null } })],
    handOffs: () => [ho('ho-000002b0', { project: PJ }), ho('ho-000002b1', { project: PJ2 })],
    ...o,
  });
  r = build({ key: 'person-two', isAdmin: true }, two({ questions: () => [q('rq-b', 'helper', { forUser: 'person-two' })] }));   // a forUser question shows to that person only
  assert.equal(P(r, PJ).state, 'working');
  assert.equal(P(r, PJ2).state, 'waiting_you');
  assert.equal(P(r, PJ2).link.requestId, 'rq-b');
  assert.equal(P(r, 'question-rq-b'), undefined);
  // no running turn and no project of that person: its own row
  r = build({ key: 'person-three', isAdmin: true }, two({ questions: () => [q('rq-c', 'helper', { forUser: 'person-three' })] }));
  assert.equal(P(r, PJ).state, 'working');
  assert.equal(P(r, PJ2).state, 'working');
  assert.equal(P(r, 'question-rq-c').state, 'waiting_you');
});

test('r1 fix 4: a stored project with a result and no state, nothing open and no lead turn, is done with that result', () => {
  const res = { text: 'Delivered the plan.', ref: { agent: 'lead', turnId: 't-res' }, at: NOW - 10 * MIN };
  let r = build(ADMIN, deps({
    projects: () => [proj(PJ, { result: res, updatedAt: NOW - 10 * MIN }), proj(PJ2, { result: res })],
    handOffs: () => [ho('ho-000003a0', { project: PJ, state: 'failed', error: 'broke', endedAt: NOW - HOUR })],
  }));
  assert.equal(P(r, PJ).state, 'done');
  assert.deepEqual(P(r, PJ).line, { label: 'Result:', text: 'Delivered the plan.' });
  assert.deepEqual(P(r, PJ).link, { kind: 'report', agent: 'lead', turnId: 't-res', requestId: null });
  assert.equal(P(r, PJ).endedAt, NOW - 10 * MIN);
  assert.equal(P(r, PJ2).state, 'done', 'a result alone (no work listed) is a done project');
  // the lead's turn on it still running: working
  r = build(ADMIN, deps({
    projects: () => [proj(PJ, { result: res })],
    activity: () => new Map([['lead', { text: 'replying to you', at: NOW - MIN }]]),
    turnProject: (a) => (a === 'lead' ? PJ : null),
  }));
  assert.equal(P(r, PJ).state, 'working');
});

test('r1 fix 4: the project tool sets done with a result given without a state (not when the call asks for waiting_you)', () => {
  const st = fakeStore([proj(PJ)]);
  const d = { store: st, resolve: () => ({ project: PJ }), turnProject: () => PJ, turnId: 'turn-9', etaAt: () => NOW, now: () => NOW };
  assert.equal(pt.runTool({ result: 'Delivered.' }, 'lead', d), `Project ${PJ} ("Project ${PJ}"): set result, state done.`);
  assert.equal(st.calls[0][1].state, 'done');
  pt.runTool({ result: 'Half of it.', state: 'waiting_you', decision: 'Go on?' }, 'lead', d);
  assert.equal(st.calls[1][1].state, 'waiting_you');
  pt.runTool({ result: 'It broke.', state: 'failed' }, 'lead', d);
  assert.equal(st.calls[2][1].state, 'failed');
});

test('r1 fix 5 (tasks-live): a task waiting for a later time never makes a project queued or working; it is in the Scheduled list; one due now still counts in its project', () => {
  const tomorrow9 = Date.parse('2026-11-30T09:00:00Z');
  const tuesday9 = Date.parse('2026-12-01T09:00:00Z');
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ), proj(PJ2)],
    handOffs: () => [ho('ho-000004a0', { project: PJ, state: 'done', result: 'First pass done.', endedAt: NOW - HOUR })],
    scheduled: () => [
      { id: 'st-0000a001', agent: 'lead', label: 'Check again', status: 'active', nextRunAt: iso(tomorrow9), project: PJ, type: 'once' },
      { id: 'st-0000a002', agent: 'lead', label: 'Weekly look', status: 'active', nextRunAt: iso(tuesday9), project: PJ2, type: 'cron' },
      { id: 'st-0000a003', agent: 'lead', label: 'Far housekeeping', status: 'active', nextRunAt: iso(tuesday9), type: 'cron' },
    ],
  }));
  const a = P(r, PJ);
  assert.equal(a.state, 'done', 'its parts decide: the later task does not make it queued');
  assert.equal(a.work.length, 1);
  assert.equal(P(r, PJ2), undefined, 'a project whose only open item waits for a later time is in no working or queued group');
  assert.deepEqual(r.scheduled.map((x) => [x.id, x.title, x.project, x.agent.name, x.dueAt, x.when, x.repeats]), [
    ['st-0000a001', 'Check again', `Project ${PJ}`, 'lead', tomorrow9, 'tomorrow 9:00 AM', false],
    ['st-0000a002', 'Weekly look', `Project ${PJ2}`, 'lead', tuesday9, 'Tue 9:00 AM', true],
    ['st-0000a003', 'Far housekeeping', null, 'lead', tuesday9, 'Tue 9:00 AM', true],
  ]);
  assert.deepEqual(r.housekeeping.map((w) => w.id), []);
  // one due now (or overdue) is not "later": it still waits in its project as before
  const o = build(ADMIN, deps({
    projects: () => [proj(PJ2)],
    scheduled: () => [{ id: 'st-0000a004', agent: 'lead', label: 'Overdue', status: 'active', nextRunAt: iso(NOW - MIN), project: PJ2 }],
  }));
  assert.equal(P(o, PJ2).state, 'queued');
  assert.equal(o.scheduled.length, 0);
  assert.equal(tv.dueWords(Date.parse('2026-11-29T18:30:00Z'), 'UTC', NOW), 'today 6:30 PM');
});

test('r1 fix 7: work whose call said project "none" is housekeeping; it never derives a project or inherits its parent\'s', () => {
  const r = build(ADMIN, deps({
    projects: () => [proj(PJ)],
    handOffs: () => [
      ho('ho-000005a0', { project: PJ }),
      ho('ho-000005a1', { parentHandOff: 'ho-000005a0', caller: 'helper', target: 'studio', noProject: true }),
      ho('ho-000005a2', { originPerson: OP, noProject: true, topic: 'Tidy logs' }),
    ],
    jobs: () => [jb('j-none', { handOff: 'ho-000005a0', noProject: true }), jb('j-in', { handOff: 'ho-000005a0' })],
    workers: () => [{ id: 'w-none', parent: 'helper', label: 'reader', createdAt: iso(NOW - MIN), handOff: 'ho-000005a0', noProject: true }],
    scheduled: () => [{ id: 'st-0000b001', agent: 'helper', label: 'later', status: 'active', nextRunAt: iso(NOW + HOUR), handOff: 'ho-000005a0', noProject: true }],
    research: () => [{ id: 'dr-none', agent: 'lead', question: 'q', state: 'running', startedAt: NOW - MIN, noProject: true }],
  }));
  // tasks-live change: running work outside any project is a standalone row of its own (solo-<id>), a later scheduled task is in the Scheduled list
  assert.deepEqual(r.projects.map((p) => p.id).filter((id) => !id.startsWith('solo-')), [PJ], 'no derived project for ho-000005a2');
  assert.deepEqual(r.projects.map((p) => p.id).filter((id) => id.startsWith('solo-')).sort(), ['solo-dr-none', 'solo-ho-000005a1', 'solo-ho-000005a2', 'solo-j-none', 'solo-w-none']);
  assert.deepEqual(P(r, PJ).work.map((w) => w.id).sort(), ['ho-000005a0', 'j-in']);
  assert.deepEqual(r.scheduled.map((w) => w.id), ['st-0000b001']);
  assert.deepEqual(r.housekeeping.map((w) => w.id), []);
  // the real sources carry the mark from the records (withProject)
  assert.deepEqual(tv.withProject({ id: 'j' }, { noProject: true }), { id: 'j', noProject: true });
});

test('r1 fix 9: a done project always has a result: a research run\'s report, else "The answer is in the chat with {Lead}."; members get the lead\'s chat', () => {
  let r = build(ADMIN, deps({
    projects: () => [proj(PJ), proj(PJ2)],
    research: () => [{ id: 'dr-done', agent: 'lead', question: 'Which board?', state: 'delivered', startedAt: NOW - 2 * HOUR, endedAt: NOW - HOUR, project: PJ,
      reportHead: '## Verdict\n\n**Board B fits best** for the price. Details follow.' }],
    handOffs: () => [ho('ho-000006a0', { project: PJ2, state: 'done', result: '', endedAt: NOW - HOUR })],
  }));
  assert.deepEqual(P(r, PJ).line, { label: 'Result:', text: 'Board B fits best for the price.' });
  assert.deepEqual(P(r, PJ).link, { kind: 'report', agent: 'lead', turnId: null, requestId: null });
  assert.deepEqual(P(r, PJ2).line, { label: 'Result:', text: 'The answer is in the chat with Lead.' });
  assert.deepEqual(P(r, PJ2).link, { kind: 'report', agent: 'lead', turnId: null, requestId: null });
  // the research runs' real source carries the report start
  assert.equal(tv.withProject({ id: 'dr-x' }, { reportHead: 'The answer.' }).reportHead, 'The answer.');
  // a member who may not see the caller of the report: the lead's chat
  r = build(SAM, member({
    projects: () => [proj(PJ)],
    handOffs: () => [ho('ho-000006b0', { project: PJ, caller: 'vault', target: 'helper', state: 'done', result: 'All set. More.', endedAt: NOW - HOUR })],
  }));
  assert.deepEqual(P(r, PJ).line, { label: 'Result:', text: 'All set.' });
  assert.deepEqual(P(r, PJ).link, { kind: 'report', agent: 'lead', turnId: null, requestId: null });
});

test('r1 fix 6: one reply clears one decision: only the most recently set one of that lead and person', () => {
  const who = { key: 'person-six', words: 'x', at: NOW, ref: null };
  const older = store.create({ title: 'Older decision', lead: 'helper', person: who });
  const newer = store.create({ title: 'Newer decision', lead: 'helper', person: who });
  const middle = store.create({ title: 'Middle decision', lead: 'helper', person: who });
  store.update(older.id, { state: 'waiting_you', decision: { text: 'A?', at: NOW - 30 * MIN } });
  store.update(newer.id, { state: 'waiting_you', decision: { text: 'B?', at: NOW - 5 * MIN } });
  store.update(middle.id, { state: 'waiting_you', decision: { text: 'C?', at: NOW - 15 * MIN } });
  sdk.__projects.clearWaitingFor('helper', 'person-six');
  assert.equal(store.get(newer.id).state, null);
  assert.equal(store.get(older.id).state, 'waiting_you');
  assert.equal(store.get(middle.id).state, 'waiting_you');
  sdk.__projects.clearWaitingFor('helper', 'person-six');
  assert.equal(store.get(middle.id).state, null, 'the next reply clears the next one');
  assert.equal(store.get(older.id).state, 'waiting_you');
});

test('r1 fix 10: a decision is kept whole up to 2000 characters; a result stays at 200', () => {
  const p = store.create({ title: 'Long question', lead: 'helper' });
  const long = 'Should the build keep the old layout or move to the new one? '.repeat(25).trim();
  assert.ok(long.length > 1400 && long.length < 2000);
  const u = store.update(p.id, { decision: long, result: 'r '.repeat(300) });
  assert.equal(u.decision.text, long);
  assert.equal(u.result.text.length, 200);
  assert.equal(store.update(p.id, { decision: 'x'.repeat(2500) }).decision.text.length, 2000);
  // and the view shows it in full
  const r = build(ADMIN, deps({ projects: () => [proj(PJ, { state: 'waiting_you', decision: { text: long, ref: null, at: NOW - MIN } })] }));
  assert.equal(P(r, PJ).line.text, long);
});

test('r1 fix 2: the project tool changes a project by id only when it is the turn\'s, or the caller leads it for the turn\'s person (or nobody)', () => {
  const st = fakeStore([proj(PJ), proj(PJ2, { person: null })]);
  const d = (person, turnPj = null) => ({ store: st, resolve: () => ({ project: null }), turnProject: () => turnPj, turnPerson: () => person, turnId: 'turn-1', etaAt: () => NOW, now: () => NOW });
  assert.match(pt.runTool({ project: PJ, state: 'done' }, 'lead', d('person-two')), /is another person's/);
  // a turn with no person (a report or job notice turn): the project's own lead may change it (review r2)
  assert.doesNotMatch(pt.runTool({ project: PJ, state: 'done' }, 'lead', d(null)), /is another person's|is not yours/);
  assert.equal(st.calls.length, 1, 'the refusal changed nothing; the no-person turn of its lead did');
  assert.match(pt.runTool({ project: PJ, state: 'done' }, 'lead', d('sam')), /set state done/);
  assert.match(pt.runTool({ project: PJ2, state: 'done' }, 'lead', d('person-two')), /set state done/, 'a project with no person');
  assert.match(pt.runTool({ project: PJ, state: 'working' }, 'helper', d('person-two', PJ)), /set state working/, 'the turn\'s own project');
  assert.match(pt.runTool({ project: PJ, state: 'done' }, 'helper', d(null)), /is not yours/, 'a no-person turn of another agent is still refused');
  assert.equal(st.calls.length, 4);
});

// ---- review r2 ----
test('r2: a question asked in a project the lead marked working (or done) still makes it Waiting for you, with the question\'s request id', () => {
  for (const state of ['working', 'done']) {
    const q = { requestId: 'rq-r2-' + state, agent: 'helper', question: 'Keep the old photos?', adminOnly: false, forUser: null, at: NOW - 2 * MIN };
    const r = build(ADMIN, deps({
      projects: () => [proj(PJ, { state, person: { key: 'owner', words: 'x', at: NOW - HOUR, ref: null } })],
      handOffs: () => [ho('ho-0000r201', { project: PJ, target: 'helper' })],
      questions: () => [q], turnProject: (a) => (a === 'helper' ? PJ : null),
      activity: () => new Map([['helper', { text: 'asking you something', at: NOW - 2 * MIN }]]),   // the helper's hand-off turn is running
    }));
    const p = P(r, PJ);
    assert.equal(p.state, 'waiting_you', state);
    assert.equal(p.line.text, 'Keep the old photos?');
    assert.equal(p.link.requestId, 'rq-r2-' + state);
    assert.ok(!r.projects.some((x) => x.id === 'question-rq-r2-' + state), 'not also a stand-alone row');
  }
});

test('r2b: a live question wins over an old stored decision (its words and its request id), whatever state the lead stored', () => {
  for (const state of ['done', 'working', 'waiting_you']) {
    const q = { requestId: 'rq-live-' + state, agent: 'helper', question: 'Ship today?', adminOnly: false, forUser: null, at: NOW - MIN };
    const r = build(ADMIN, deps({
      projects: () => [proj(PJ, { state, decision: { text: 'Which board?', ref: { agent: 'lead', turnId: 't-old' }, at: NOW - DAY }, person: { key: 'owner', words: 'x', at: NOW - DAY, ref: null } })],
      handOffs: () => [ho('ho-0000b0a1', { project: PJ })],
      questions: () => [q], turnProject: (a) => (a === 'helper' ? PJ : null),
      activity: () => new Map([['helper', { text: 'asking', at: NOW - MIN }]]),
    }));
    const p = P(r, PJ);
    assert.equal(p.state, 'waiting_you', state);
    assert.equal(p.line.text, 'Ship today?', state);
    assert.equal(p.link.requestId, 'rq-live-' + state, state);
  }
});

test('proof: a resume made in a report turn (no person of its own) and the original with its person, both in one project, are one item', () => {
  const old = ho('ho-0000e001', { project: PJ, state: 'interrupted', endedAt: NOW - 50 * MIN, originPerson: { key: 'owner', text: 'x', at: NOW - 3 * HOUR } });
  const neu = ho('ho-0000e002', { project: PJ, topic: 'Resume: topic ho-0000e001', continues: 'ho-0000e001', createdAt: NOW - 45 * MIN });
  const r = build(ADMIN, deps({ projects: () => [proj(PJ, { person: { key: 'owner', words: 'x', at: NOW - 3 * HOUR, ref: null } })], handOffs: () => [old, neu] }));
  const items = P(r, PJ).work.filter((w) => w.kind === 'Task');
  assert.equal(items.length, 1);
  assert.equal(items[0].resumed, 1);
  assert.equal(items[0].id, 'ho-0000e001');
});

test('proof: a stored decision that names no message still links "Go to the question" (to the lead\'s chat), never "Open the chat"', () => {
  const r = build(ADMIN, deps({ projects: () => [proj(PJ, { state: 'waiting_you', decision: { text: 'Restart to load it?', ref: null, at: NOW - MIN }, person: { key: 'owner', words: 'x', at: NOW - HOUR, ref: null } })] }));
  const p = P(r, PJ);
  assert.equal(p.state, 'waiting_you');
  assert.equal(p.link.kind, 'question');
  assert.equal(p.link.agent, 'lead');
});

test('queued words: the busy hand-off\'s title, the agent\'s turn, or the agent being free (buildTasks keeps its own words)', () => {
  const q = (extra, over) => build(ADMIN, deps({
    projects: () => [proj(PJ)],
    handOffs: () => [ho('ho-00000150', { project: PJ, state: 'queued', startedAt: null, target: 'studio' }), ...extra],
    ...over,
  }));
  assert.equal(P(q([ho('ho-00000151', { state: 'running', target: 'studio', topic: 'Resume: Fix ho-12345678 the printer' })]), PJ).line.text, 'waits for “Fix the printer” to finish.');
  assert.equal(P(q([], { activity: () => new Map([['studio', { text: 'replying', at: NOW }]]) }), PJ).line.text, 'waits for Studio to finish its turn.');
  assert.equal(P(q([]), PJ).line.text, 'waits for Studio to be free.');
  assert.equal(P(q([]), PJ).line.label, 'Not started:');
});

test('what: with no summary anywhere it comes from the oldest hand-off\'s brief (first plain sentence, ids and Resume: stripped, 200 characters)', () => {
  const noSummary = (o = {}) => proj(PJ, { summary: null, ...o });
  const r = build(ADMIN, deps({
    projects: () => [noSummary()],
    handOffs: () => [
      ho('ho-00000160', { project: PJ, state: 'done', endedAt: NOW - HOUR, createdAt: NOW - 3 * HOUR, brief: '# Brief\n\nFrom agent Lead to Helper\n\nResume: ho-0abc1234 Make the garden plan for spring. Then more words.\n' }),
      ho('ho-00000161', { project: PJ, state: 'running', createdAt: NOW - HOUR, brief: 'A newer brief that must not win.' }),
    ],
  }));
  assert.equal(P(r, PJ).what, 'Make the garden plan for spring.');
  const long = build(ADMIN, deps({ projects: () => [noSummary()], handOffs: () => [ho('ho-00000162', { project: PJ, brief: 'word '.repeat(80) })] }));
  assert.ok(P(long, PJ).what.length <= 200);
  assert.match(P(long, PJ).what, /…$/);
  // a stored summary still wins
  const kept = build(ADMIN, deps({ projects: () => [proj(PJ)], handOffs: () => [ho('ho-00000163', { project: PJ, brief: 'Other words.' })] }));
  assert.equal(P(kept, PJ).what, `What ${PJ} is.`);
});

test('what: the brief is read from brief.md in the record\'s folder (a regular file, at most 4 KB); a link or a big file gives null', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pv-brief-'));
  const mk = (name, body) => { const d = path.join(dir, name); fs.mkdirSync(d); if (body != null) fs.writeFileSync(path.join(d, 'brief.md'), body); return d; };
  const fine = mk('fine', '## Heading\nFrom agent Lead\nPlan the move to the new office.\nMore.');
  const big = mk('big', 'x'.repeat(5000));
  const linked = mk('linked', null);
  fs.writeFileSync(path.join(dir, 'real.md'), 'Linked words.');
  fs.symlinkSync(path.join(dir, 'real.md'), path.join(linked, 'brief.md'));
  const run = (folder) => P(build(ADMIN, deps({ projects: () => [proj(PJ, { summary: null })], handOffs: () => [ho('ho-00000170', { project: PJ, folder })] })), PJ).what;
  assert.equal(run(fine), 'Plan the move to the new office.');
  assert.equal(run(big), null);
  assert.equal(run(linked), null);
});

test('what: a member gets the brief sentence only for their own project', () => {
  const mine = proj(PJ, { summary: null });
  const r = build(SAM, member({ projects: () => [mine], handOffs: () => [ho('ho-00000180', { project: PJ, brief: 'Do the thing for Sam.', originPerson: OP })] }));
  assert.equal(P(r, PJ).what, 'Do the thing for Sam.');
});
