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
const ho = (id, o = {}) => ({ id, caller: 'lead', target: 'helper', topic: `topic ${id}`, folder: `/f/${id}`, state: 'running', createdAt: NOW - HOUR, startedAt: NOW - HOUR, endedAt: null, ...o });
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
  assert.deepEqual(Object.keys(r), ['ok', 'v', 'now', 'dayStart', 'projects', 'housekeeping']);
  assert.equal(r.v, 3);
  const p = P(r, PJ);
  assert.deepEqual(Object.keys(p), ['id', 'title', 'what', 'lead', 'helping', 'state', 'line', 'lineAt', 'eta', 'waitingSince', 'startedAt', 'endedAt', 'person', 'who', 'link', 'work']);
  assert.equal(p.title, `Project ${PJ}`);
  assert.equal(p.what, `What ${PJ} is.`);
  assert.deepEqual(p.lead, { name: 'lead', display: 'Lead', icon: 'L' });
  assert.deepEqual(p.work.map((w) => w.kind).sort(), ['Background job', 'Research', 'Review', 'Task']);
  for (const w of p.work) assert.deepEqual(Object.keys(w), ['id', 'kind', 'agent', 'state', 'title', 'line', 'lineAt', 'endedAt', 'dueAt', 'resumed']);
  assert.deepEqual(r.housekeeping.map((w) => w.id), ['j-hk']);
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
  assert.deepEqual(r.projects.map((p) => p.id), ['dp-ho-00000010']);
  const p = r.projects[0];
  assert.equal(p.title, 'Next USB stick image');
  assert.equal(p.what, 'The next stick, rebuilt.');
  assert.deepEqual(p.work.map((w) => w.id).sort(), ['ho-00000010', 'ho-00000011', 'ho-00000012', 'j-1', 'w-1']);
  assert.deepEqual(r.housekeeping.map((w) => w.id), ['ho-00000013']);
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
    questions: () => [{ requestId: 'rq-1', agent: 'helper', question: long, adminOnly: false, forUser: null, at: NOW - 3 * MIN }],
  }));
  const p = P(r, PJ);
  assert.equal(p.state, 'waiting_you');
  assert.deepEqual(p.line, { label: 'Needs your answer:', text: long });
  assert.ok(long.length > 200);
  assert.deepEqual(p.link, { kind: 'question', agent: 'helper', turnId: null, requestId: 'rq-1' });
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

test('queued: "Not started:" with what it waits for; "Paused:" when it started before', () => {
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
  assert.deepEqual(a.line, { label: 'Not started:', text: 'Starts when Studio is free' });
  const b = P(r, PJ2);
  assert.equal(b.state, 'queued');
  assert.deepEqual(b.line, { label: 'Paused:', text: 'Starts when Vault finishes "Simple mode fix"' });
});

test('done: the result is the first sentence of the newest report from the record, linking to its report turn; else "Finished." and the chat', () => {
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
  assert.deepEqual(b.line, { label: 'Result:', text: 'Finished.' });
  assert.deepEqual(b.link, { kind: 'chat', agent: 'lead', turnId: null, requestId: null });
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
  assert.deepEqual(b.line, { label: 'Stopped:', text: 'Stopped.' });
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
  assert.deepEqual(a.link, { kind: 'question', agent: 'lead', turnId: 't-7', requestId: null });
  const b = P(r, PJ2);
  assert.equal(b.state, 'done');
  assert.deepEqual(b.line, { label: 'Result:', text: 'Plan delivered: 4 steps.' });
  assert.deepEqual(b.link, { kind: 'report', agent: 'lead', turnId: 't-8', requestId: null });
  assert.equal(b.endedAt, NOW - 2 * MIN);
});

// ---- ETA (rule 5) ----------------------------------------------------------------------------------------------------
test('ETA: the latest of the open parts\' ETAs or the lead\'s own; late only 5 minutes after it', () => {
  const status = { '/f/ho-00000090': 'ETA: 15:30\n- doing a', '/f/ho-00000091': 'ETA: 16:10\n- doing b' };
  const d = (over) => deps({ handOffs: () => [ho('ho-00000090', { project: PJ }), ho('ho-00000091', { project: PJ })], readStatus: (f) => (status[f] ? { text: status[f], mtimeMs: NOW - 10 * MIN } : null), ...over });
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
  const d = (o) => ({ jobs: () => [jb('j-hk', { owner: 'helper' })], ...o });
  assert.deepEqual(build(ADMIN, deps(d())).housekeeping.map((w) => w.id), ['j-hk']);
  assert.deepEqual(build(SAM, member(d())).housekeeping, []);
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
  assert.equal(W(p, 'dr-a').line, 'Researching');
  assert.equal(W(p, 'w-a').title, 'A temporary worker');
  assert.equal(W(p, 's-a').title, 'A scheduled task');
  assert.equal(W(p, 's-a').dueAt, NOW + HOUR);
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
  assert.match(server, /if \(pathname === '\/api\/tasks' && req\.method === 'GET'\) \{[\s\S]{0,1200}?tasksLib\.buildProjects\(\{ viewer: \{ key: tvKey, isAdmin: tvAdmin \}, deps \}\)/);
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
  assert.deepEqual(Object.keys(pt.SPEC.params), ['project', 'title', 'summary', 'state', 'decision', 'result', 'eta']);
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
    assert.match(again, new RegExp(`^Project ${id} .*set result\\.$`));
    assert.equal(store.get(id).result.text, 'Built.');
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
  assert.equal((src.match(/\(await workPracticesTextFor\(agentName\)\) \+ projectGuidanceFor\(agentName, /g) || []).length, 3, 'gateway, SDK and Codex instructions');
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
