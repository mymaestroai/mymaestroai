'use strict';
// Tasks view follow-ups, the server part: a work item's own title, who asked (the owner account), Stop (the stop/stoppable fields and
// stopProject, the logic behind POST /api/tasks/stop), and the fallback title (briefSentence). lib/ comes from a throwaway install.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('tasks-followups-');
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
const PJ = 'pj-0000aaaa';
const PJ2 = 'pj-0000bbbb';

function deps(over = {}) {
  return {
    handOffs: () => [], jobs: () => [], workers: () => [], scheduled: () => [], research: () => [], turns: () => [],
    consults: () => [], consultQueue: () => [], questions: () => [], toolConfirms: () => [], approvals: () => [], ownerWaiters: () => [],
    activity: () => new Map(), projects: () => [], turnProject: () => null,
    display: (n) => ({ lead: 'Lead', helper: 'Helper' }[n] || n), icon: () => null,
    canAccessAgent: () => true, isAdmin: true, now: () => NOW,
    readStatus: () => null, zoneFor: () => 'UTC', personName: (k) => ({ sam: 'Sam', owner: 'Owner Person' }[k] || null),
    ...over,
  };
}
const OWNER_ACCOUNT = { key: 'acc-owner', isAdmin: true, isOwner: true };
const OTHER_ADMIN = { key: 'acc-other', isAdmin: true, isOwner: false };
const SAM = { key: 'sam', isAdmin: false };
const OTHER_MEMBER = { key: 'patient-a', isAdmin: false };
const member = (over = {}) => deps({ isAdmin: false, ...over });
const ho = (id, o = {}) => ({ id, caller: 'lead', target: 'helper', topic: `topic ${id}`, folder: `/f/${id}`, state: 'running', createdAt: NOW - HOUR, startedAt: NOW - HOUR, progressAt: NOW - MIN, endedAt: null, ...o });   // progressAt: a running hand-off with a sign of life in the last 15 minutes (tasks-view liveness)
const jb = (id, o = {}) => ({ id, name: `job ${id}`, owner: 'helper', status: 'running', startedAt: new Date(NOW - 10 * MIN).toISOString(), endedAt: null, handOff: null, exitCode: null, note: null, ...o });
const proj = (id, o = {}) => ({ id, title: `Project ${id}`, summary: `What ${id} is.`, person: { key: 'sam', words: 'please do it', at: NOW - 2 * HOUR, ref: null }, lead: 'lead', createdAt: NOW - 2 * HOUR, updatedAt: NOW - HOUR, state: null, decision: null, result: null, eta: null, ...o });
const build = (viewer, d) => tv.buildProjects({ viewer, deps: d });
const P = (r, id) => r.projects.find((p) => p.id === id);
const OP = (key, name) => ({ key, name, text: 'make it', at: NOW - 2 * HOUR });

// ---- work item title ---------------------------------------------------------------------------------------------------------
test('a work item keeps its own title: the project title in front of it is dropped', () => {
  const r = build(OWNER_ACCOUNT, deps({
    projects: () => [proj(PJ, { title: 'Tasks view' })],
    handOffs: () => [ho('ho-00000001', { project: PJ, topic: 'Tasks view: build the projects page', originPerson: OP('sam', 'Sam') })],
    jobs: () => [jb('j1', { project: PJ, name: 'Tasks view - run the checks' })],
  }));
  const p = P(r, PJ);
  assert.equal(p.title, 'Tasks view');
  assert.equal(p.work.find((w) => w.id === 'ho-00000001').title, 'Build the projects page');
  assert.equal(p.work.find((w) => w.id === 'j1').title, 'Run the checks');
});

test('a title that is only the project title, or does not start with it, stays as it is', () => {
  const r = build(OWNER_ACCOUNT, deps({
    projects: () => [proj(PJ, { title: 'Tasks view' })],
    handOffs: () => [ho('ho-00000001', { project: PJ, topic: 'Tasks view', originPerson: OP('sam', 'Sam') }), ho('ho-00000002', { project: PJ, topic: 'Check the sidebar', originPerson: OP('sam', 'Sam') })],
  }));
  const p = P(r, PJ);
  assert.equal(p.work.find((w) => w.id === 'ho-00000001').title, 'Tasks view');
  assert.equal(p.work.find((w) => w.id === 'ho-00000002').title, 'Check the sidebar');
});

// ---- who asked: the owner account --------------------------------------------------------------------------------------------
const ownerRecord = () => deps({
  projects: () => [proj(PJ, { person: { key: 'owner', words: 'do it', at: NOW - HOUR, ref: null } })],
  handOffs: () => [ho('ho-00000001', { project: PJ, originPerson: OP('owner', null) })],
});

test('a record made on an owner turn (key owner) is own for the owner account', () => {
  const p = P(build(OWNER_ACCOUNT, ownerRecord()), PJ);
  assert.equal(p.person.own, true);
});

test('another admin sees the owner-keyed record with the owner\'s name, not own', () => {
  const p = P(build(OTHER_ADMIN, ownerRecord()), PJ);
  assert.equal(p.person.own, false);
  assert.equal(p.person.name, 'Owner Person');
});

test('a viewer with no accounts (key owner) is still own', () => {
  const p = P(build({ key: 'owner', isAdmin: true }, ownerRecord()), PJ);
  assert.equal(p.person.own, true);
});

test('the owner account sees its own owner-keyed project as a member would (visibility key matches owner records)', () => {
  const d = deps({ isAdmin: false, projects: () => [proj(PJ, { person: { key: 'owner', words: 'x', at: NOW - HOUR, ref: null } })], handOffs: () => [ho('ho-00000001', { project: PJ, originPerson: OP('owner', null) })] });
  assert.ok(P(build({ key: 'acc-owner', isAdmin: false, isOwner: true }, d), PJ));
  assert.equal(P(build({ key: 'acc-other', isAdmin: false, isOwner: false }, d), PJ), undefined);
});

test('members: own project shown with own true, another person\'s project never shown', () => {
  const d = member({
    projects: () => [proj(PJ), proj(PJ2, { person: { key: 'patient-a', words: 'mine', at: NOW - HOUR, ref: null } })],
    handOffs: () => [ho('ho-00000001', { project: PJ, originPerson: OP('sam', 'Sam') }), ho('ho-00000002', { project: PJ2, originPerson: OP('patient-a', 'A') })],
  });
  const r = build(SAM, d);
  assert.equal(r.projects.length, 1);
  assert.equal(r.projects[0].id, PJ);
  assert.equal(r.projects[0].person.own, true);
});

// ---- stop --------------------------------------------------------------------------------------------------------------------
const openProject = (over = {}) => deps({
  projects: () => [proj(PJ)],
  handOffs: () => [ho('ho-00000001', { project: PJ, originPerson: OP('sam', 'Sam') })],
  jobs: () => [jb('j1', { project: PJ })],
  ...over,
});

test('stop: an admin may stop any project; the fields say what stops and how many pieces', () => {
  const r = build(OTHER_ADMIN, openProject());
  const p = P(r, PJ);
  assert.deepEqual(p.stop, { can: true, what: 'This stops 1 task and 1 background job that are still going.', n: 2 });
  assert.ok(p.work.every((w) => w.stoppable === true));
});

test('stop: a member may stop their own project', () => {
  const p = P(build(SAM, member({
    projects: () => [proj(PJ)],
    handOffs: () => [ho('ho-00000001', { project: PJ, originPerson: OP('sam', 'Sam') })],
  })), PJ);
  assert.equal(p.stop.can, true);
  assert.equal(p.stop.n, 1);
});

test('stop: nothing open means no stop field', () => {
  const p = P(build(OTHER_ADMIN, deps({
    projects: () => [proj(PJ)],
    handOffs: () => [ho('ho-00000001', { project: PJ, state: 'done', endedAt: NOW - MIN, result: 'Done it.', originPerson: OP('sam', 'Sam') })],
  })), PJ);
  assert.equal(p.stop, undefined);
  assert.equal(p.work[0].stoppable, undefined);
});

test('stop: a temporary helper open means can false with a plain why, and the helper is not stoppable', () => {
  const p = P(build(OTHER_ADMIN, openProject({ workers: () => [{ id: 'w-1', parent: 'lead', label: 'Helper call', createdAt: NOW - MIN, project: PJ }] })), PJ);
  assert.equal(p.stop.can, false);
  assert.match(p.stop.why, /helper/i);
  assert.equal(p.stop.what, undefined);
  assert.equal(p.work.find((w) => w.id === 'w-1').stoppable, false);
  assert.equal(p.work.find((w) => w.id === 'ho-00000001').stoppable, true);
});

test('stop: a consultation in progress means can false with a why', () => {
  const p = P(build(OTHER_ADMIN, openProject({ consults: () => [{ agent: 'helper', turnId: 't1', text: 'asks', startedAt: NOW - MIN, from: 'lead' }], turnProject: (a) => (a === 'helper' ? PJ : null) })), PJ);
  assert.equal(p.stop.can, false);
  assert.match(p.stop.why, /consultation/i);
});

test('stop: a research run still researching, and a scheduled run not yet fired, can be stopped; one being delivered cannot', () => {
  const research = (state) => () => [{ id: 'dr-00000001', agent: 'lead', question: 'what fits', state, startedAt: NOW - 20 * MIN, project: PJ }];
  const sched = () => [{ id: 's1', agent: 'lead', label: 'check', status: 'active', nextRunAt: NOW + HOUR, project: PJ }];
  const ok = P(build(OTHER_ADMIN, deps({ projects: () => [proj(PJ)], research: research('running'), scheduled: sched })), PJ);
  assert.equal(ok.stop.can, true);
  assert.equal(ok.stop.n, 2);
  const no = P(build(OTHER_ADMIN, deps({ projects: () => [proj(PJ)], research: research('delivering') })), PJ);
  assert.equal(no.stop.can, false);
});

function stubs() {
  const calls = [];
  return { calls, over: {
    stopHandOff: (a) => { calls.push(['hand_off', a]); },
    stopJob: (id) => { calls.push(['job', id]); },
    stopResearch: (id, o) => { calls.push(['research', id, o]); return { ok: true }; },
    stopScheduled: (id) => { calls.push(['scheduled', id]); },
  } };
}
const fullProject = (over = {}) => ({
  projects: () => [proj(PJ)],
  handOffs: () => [ho('ho-00000001', { project: PJ, originPerson: OP('sam', 'Sam') })],
  jobs: () => [jb('j1', { project: PJ })],
  research: () => [{ id: 'dr-00000001', agent: 'lead', question: 'what fits', state: 'running', startedAt: NOW - 20 * MIN, project: PJ }],
  scheduled: () => [{ id: 's1', agent: 'lead', label: 'check', status: 'active', nextRunAt: NOW + HOUR, project: PJ }],
  ...over,
});

test('stop route logic: every open piece stops through its own cancel path, then ok', () => {
  const s = stubs();
  const out = tv.stopProject({ viewer: OTHER_ADMIN, deps: deps({ ...fullProject(), ...s.over }), id: PJ });
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.deepEqual(out.body.failed, []);
  assert.deepEqual(out.body.stopped.map((x) => x.kind).sort(), ['hand_off', 'job', 'research', 'scheduled']);
  assert.deepEqual(s.calls.find((c) => c[0] === 'hand_off')[1], { caller: 'lead', id: 'ho-00000001' });
  assert.deepEqual(s.calls.find((c) => c[0] === 'research').slice(1), ['dr-00000001', { by: 'person' }]);
  assert.deepEqual(s.calls.find((c) => c[0] === 'job'), ['job', 'j1']);
  assert.deepEqual(s.calls.find((c) => c[0] === 'scheduled'), ['scheduled', 's1']);
});

test('stop route logic: a piece that fails is listed with its words, the others still stop', () => {
  const s = stubs();
  s.over.stopJob = () => { throw new Error('no job with id "j1"'); };
  const out = tv.stopProject({ viewer: OTHER_ADMIN, deps: deps({ ...fullProject(), ...s.over }), id: PJ });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.failed, [{ id: 'j1', kind: 'job', why: 'no job with id "j1"' }]);
  assert.equal(out.body.stopped.length, 3);
});

test('stop route logic: a member stops their own project but is refused (403) on another person\'s', () => {
  const s = stubs();
  const d = member({ ...fullProject(), ...s.over });
  const own = tv.stopProject({ viewer: SAM, deps: d, id: PJ });
  assert.equal(own.status, 200);
  const before = s.calls.length;
  const other = tv.stopProject({ viewer: OTHER_MEMBER, deps: d, id: PJ });
  assert.equal(other.status, 403);
  assert.ok(other.body.error);
  assert.equal(s.calls.length, before);   // nothing was stopped
});

test('stop route logic: 409 with the why when a helper is open (nothing stops); 409 when nothing is open; 404 for an admin and an unknown id', () => {
  const s = stubs();
  const withHelper = deps({ ...fullProject({ workers: () => [{ id: 'w-1', parent: 'lead', label: 'x', createdAt: NOW - MIN, project: PJ }] }), ...s.over });
  const a = tv.stopProject({ viewer: OTHER_ADMIN, deps: withHelper, id: PJ });
  assert.equal(a.status, 409);
  assert.match(a.body.error, /helper/i);
  assert.equal(s.calls.length, 0);
  const idle = deps({ projects: () => [proj(PJ)], handOffs: () => [ho('ho-00000001', { project: PJ, state: 'done', endedAt: NOW - MIN, result: 'Done.', originPerson: OP('sam', 'Sam') })], ...s.over });
  assert.equal(tv.stopProject({ viewer: OTHER_ADMIN, deps: idle, id: PJ }).status, 409);
  assert.equal(tv.stopProject({ viewer: OTHER_ADMIN, deps: idle, id: 'pj-ffffffff' }).status, 404);
});

// ---- who stopped it ------------------------------------------------------------------------------------------------------------
test('stop route logic: after cancelling, markStopped(projectId, viewer key) is called; a refused or 409 stop marks nothing; a throwing mark does not fail the stop', () => {
  const s = stubs();
  const marks = [];
  const d = deps({ ...fullProject(), ...s.over, markStopped: (id, key) => { marks.push([id, key]); } });
  assert.equal(tv.stopProject({ viewer: OTHER_ADMIN, deps: d, id: PJ }).status, 200);
  assert.deepEqual(marks, [[PJ, 'acc-other']]);
  assert.equal(tv.stopProject({ viewer: OTHER_MEMBER, deps: member({ ...fullProject(), ...s.over, markStopped: () => marks.push('bad') }), id: PJ }).status, 403);
  assert.equal(marks.length, 1, 'a refused stop marks nothing');
  const boom = deps({ ...fullProject(), ...s.over, markStopped: () => { throw new Error('no store'); } });
  assert.equal(tv.stopProject({ viewer: OTHER_ADMIN, deps: boom, id: PJ }).status, 200);
});

test('a stopped project\'s line says who stopped it: "by you." / "by Sam." / "by someone else." / "Stopped before it finished."; never "Stopped: Stopped."', () => {
  const stopped = (extra, viewer) => P(build(viewer, deps({ projects: () => [proj(PJ, { state: 'stopped', ...extra })] })), PJ);
  const line = (p) => p.line.label + ' ' + p.line.text;
  assert.equal(line(stopped({ stoppedBy: { key: 'acc-owner', at: NOW - MIN } }, OWNER_ACCOUNT)), 'Stopped: by you.');
  assert.equal(line(stopped({ stoppedBy: { key: 'sam', at: NOW - MIN } }, OTHER_ADMIN)), 'Stopped: by Sam.');
  assert.equal(line(stopped({ stoppedBy: { key: 'zed', at: NOW - MIN } }, OTHER_ADMIN)), 'Stopped: by someone else.');
  assert.equal(line(stopped({}, OTHER_ADMIN)), 'Stopped: Stopped before it finished.');
  assert.doesNotMatch(line(stopped({}, OTHER_ADMIN)), /Stopped: Stopped\.$/);
  // a result the lead gave still wins
  assert.equal(line(stopped({ stoppedBy: { key: 'sam', at: NOW }, result: { text: 'Paused at step 3.', ref: null } }, OTHER_ADMIN)), 'Stopped: Paused at step 3.');
});

test('a stopped hand-off with no status line has no fallback "Stopped." line; an interrupted one keeps its restart words', () => {
  const items = (state) => P(build(OTHER_ADMIN, deps({ projects: () => [proj(PJ)], handOffs: () => [ho('ho-00000001', { project: PJ, state, endedAt: NOW - MIN, originPerson: OP('sam', 'Sam') })] })), PJ).work;
  assert.notEqual(items('cancelled')[0] && items('cancelled')[0].line, 'Stopped.');
  assert.equal(items('interrupted')[0].line, 'Interrupted by a restart.');
});

test('projects.update takes a valid stoppedBy and refuses a bad one', () => {
  const { createProjects } = L('projects');
  const file = path.join(ISO.data, 'stoppedby-projects.json');
  const store = createProjects({ file, log: () => {} });
  const p = store.create({ title: 'Stoppable' });
  const ok = store.update(p.id, { stoppedBy: { key: 'sam', at: 1234 } });
  assert.deepEqual(ok.stoppedBy, { key: 'sam', at: 1234 });
  assert.equal(store.update(p.id, { stoppedBy: { key: 'x'.repeat(200), at: 5 } }).stoppedBy.key.length, 80);
  for (const bad of [{ key: '', at: 1 }, { key: 'sam', at: NaN }, { key: 7, at: 1 }, { key: 'sam' }, 'sam', 5]) {
    assert.equal(store.update(p.id, { stoppedBy: bad }), null, JSON.stringify(bad));
  }
  assert.equal(store.get(p.id).stoppedBy.key.length, 80, 'a refused change leaves the record as it was');
});

// ---- fallback title ----------------------------------------------------------------------------------------------------------
const brief = (text) => tv.briefSentence({ brief: text });

test('briefSentence: FOR THE OWNER (plain): gives the sentence after the label, in any case and with bold', () => {
  assert.equal(brief('From Maestro: setup\n\nFOR THE OWNER (plain): Build the sign-in page.\nMore detail.'), 'Build the sign-in page.');
  assert.equal(brief('Intro line.\n**For the owner (plain):** Fix the sidebar counts.'), 'Fix the sidebar counts.');
  assert.equal(brief('for the owner: Tidy the menu'), 'Tidy the menu.');
  assert.equal(brief('FOR THE OWNER (plain):\nWrite the summary.'), 'Write the summary.');
});

test('briefSentence: skips From Maestro / From agent / From <Name>, lines, paths, ids and hashes', () => {
  assert.equal(brief('From Maestro (the hub): you were asked.\nFrom agent lead: hi.\nFrom Sam, a note.\nCheck the colours.'), 'Check the colours.');
  assert.equal(brief('Work in /tmp/x/y first.\nCheck the colours.'), 'Check the colours.');
  assert.equal(brief('Continue ho-0a1b2c3d now.\nCheck the colours.'), 'Check the colours.');
  assert.equal(brief('Job 1a2b3c4d is slow.\nCheck the colours.'), 'Check the colours.');
  assert.equal(brief('Revert to 9fceb02d7a1 please.\nCheck the colours.'), 'Check the colours.');
  assert.equal(brief('From Maestro: only this.'), null);
});

// ---- review r1: a member's stop is decided from ALL of the project's open work ---------------------------------------------------
const noHelper = (n) => n !== 'helper' && n !== 'hiddenbot';

test('stop (member): a hand-off whose target the member lost access to is not stoppable, and stopProject cancels nothing (409)', () => {
  const s = stubs();
  const d = member({ canAccessAgent: noHelper, projects: () => [proj(PJ)], handOffs: () => [ho('ho-00000001', { project: PJ, originPerson: OP('sam', 'Sam') })], ...s.over });
  const p = P(build(SAM, d), PJ);
  assert.equal(p.stop.can, false);
  assert.equal(p.stop.why, 'Some of the work in it can’t be stopped from here.');
  assert.ok(p.work.every((w) => w.stoppable === false));
  const out = tv.stopProject({ viewer: SAM, deps: d, id: PJ });
  assert.equal(out.status, 409);
  assert.equal(s.calls.length, 0);
});

test('stop (member): a visible job plus hidden open work on an agent they cannot access: can false, 409, nothing stopped, no hidden name in the answer', () => {
  const s = stubs();
  const d = member({
    canAccessAgent: noHelper,
    projects: () => [proj(PJ)],
    jobs: () => [jb('j1', { project: PJ, owner: 'lead' })],
    workers: () => [{ id: 'w-hid', parent: 'hiddenbot', label: 'Secret hiddenbot call', createdAt: NOW - MIN, project: PJ }],
    ...s.over,
  });
  const ans = build(SAM, d);
  const p = P(ans, PJ);
  assert.equal(p.stop.can, false);
  assert.equal(p.stop.why, 'Some of the work in it can’t be stopped from here.');
  assert.doesNotMatch(JSON.stringify(ans), /hiddenbot|Secret|w-hid/);
  assert.ok(p.work.every((w) => w.stoppable !== true));
  const out = tv.stopProject({ viewer: SAM, deps: d, id: PJ });
  assert.equal(out.status, 409);
  assert.doesNotMatch(JSON.stringify(out), /hiddenbot|Secret/);
  assert.equal(s.calls.length, 0, 'stopJob is not called');
  // the same project for an admin: refused with the helper sentence
  const a = P(build(OTHER_ADMIN, deps({ projects: () => [proj(PJ)], jobs: () => [jb('j1', { project: PJ, owner: 'lead' })], workers: () => [{ id: 'w-hid', parent: 'hiddenbot', label: 'x', createdAt: NOW - MIN, project: PJ }] })), PJ);
  assert.equal(a.stop.can, false);
  assert.match(a.stop.why, /helper/i);
});

test('stop (member): own project with every piece accessible and stoppable: can true and every piece is cancelled', () => {
  const s = stubs();
  const d = member({ canAccessAgent: noHelper, projects: () => [proj(PJ)], ...s.over,
    handOffs: () => [ho('ho-00000001', { project: PJ, target: 'lead2', originPerson: OP('sam', 'Sam') })],
    jobs: () => [jb('j1', { project: PJ, owner: 'lead' })],
    research: () => [{ id: 'dr-00000001', agent: 'lead', question: 'what fits', state: 'running', startedAt: NOW - 20 * MIN, project: PJ }],
    scheduled: () => [{ id: 's1', agent: 'lead', label: 'check', status: 'active', nextRunAt: NOW + HOUR, project: PJ }] });
  const p = P(build(SAM, d), PJ);
  assert.equal(p.stop.can, true);
  assert.equal(p.stop.n, 4);
  assert.ok(p.work.every((w) => w.stoppable === true));
  const out = tv.stopProject({ viewer: SAM, deps: d, id: PJ });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.stopped.map((x) => x.kind).sort(), ['hand_off', 'job', 'research', 'scheduled']);
});

test('stop route source: the POST re-checks the session and the account after the body is read, before stopProject', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const i = src.indexOf("pathname === '/api/tasks/stop'");
  const seg = src.slice(i, src.indexOf('stopProject(', i) + 20);
  const rb = seg.indexOf('await readBody(req)');
  const sv = seg.indexOf('sessionStillValid(');
  const gu = seg.indexOf('getUser(');
  assert.ok(rb > 0 && sv > rb && gu > rb, 'after readBody');
  assert.ok(seg.indexOf('fresh.disabled') > rb);
  assert.match(seg, /isAdmin\(tvUser\)/);
  assert.doesNotMatch(seg.slice(rb), /isAdmin\(req\.hubUser\)|isOwner\(req\.hubUser\)/);
});

test('stop (member): when the complete plan cannot be built, the project is not stoppable and stopProject cancels nothing (review r2)', () => {
  const s = stubs();
  let n = 0;
  // the member's own build reads the jobs once; the complete (admin) build is the second read, and it fails
  const d = member({ canAccessAgent: noHelper, projects: () => [proj(PJ)], ...s.over,
    jobs: () => { n += 1; if (n % 2 === 0) throw new Error('store unreadable'); return [jb('j1', { project: PJ, owner: 'lead' })]; } });
  const p = P(build(SAM, d), PJ);
  assert.ok(p.stop, 'the open job still gives a stop field');
  assert.equal(p.stop.can, false);
  assert.ok(p.work.every((w) => w.stoppable !== true));
  n = 0;
  const out = tv.stopProject({ viewer: SAM, deps: d, id: PJ });
  assert.equal(out.status, 409);
  assert.equal(s.calls.length, 0, 'nothing is cancelled');
});

test('a stopped project with a recorded stopper says "by you." even when a stopped piece has its own last progress line', () => {
  const d = deps({ projects: () => [proj(PJ, { stoppedBy: { key: 'acc-owner', at: NOW - MIN } })],
    handOffs: () => [ho('ho-0000000a', { project: PJ, state: 'cancelled', endedAt: new Date(NOW - MIN).toISOString() })],
    readStatus: () => ({ text: '# Status\n\n- Now: Measuring the pipes\n', mtimeMs: NOW - 2 * MIN }) });
  const p = P(build(OWNER_ACCOUNT, d), PJ);
  assert.equal(p.state, 'stopped');
  assert.ok(p.work.some((w) => /Measuring the pipes/.test(w.line || "")), "the fixture gives the piece its own line: " + JSON.stringify(p.work));
  assert.equal(p.line.label + ' ' + p.line.text, 'Stopped: by you.');
});
