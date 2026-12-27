'use strict';
// "Full control of their own agents": the schedules of a person's own agents (lib/own-agents-actions schedulesOf / scheduleOwn) on a
// throwaway install: the real lib/auth, own-agents and scheduled-tasks (its own folder, no timers started). Offline.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('own-agents-sched-');
const L = (m) => require(path.join(ISO.lib, m));
const PLAN = 'claude-sdk/claude-sonnet-5-5';
const PW = 'a long test password 4711';
const auth = L('auth').getAuth();
const mk = (login, role) => { const r = auth.createUser({ login, role, password: PW }); assert.ok(r.ok, JSON.stringify(r)); return r.user.id; };
const ADM = mk('owner@example.com', 'admin');
const SAM = mk('sam@example.com', 'member');
const ALEX = mk('alex@example.com', 'member');
const PLAIN = mk('plain@example.com', 'member');
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'hub_lead', display: 'Hub lead', model: PLAN, category: 'primary', lead: true },
  { name: 'adm_agent', display: 'Admin agent', model: PLAN, owner: ADM },
  { name: 'sam_assistant', display: 'Sam assistant', model: PLAN, category: 'primary', owner: SAM },
  { name: 'sam_extra', display: 'Sam extra', model: PLAN, owner: SAM },
  { name: 'alex_assistant', display: 'Alex assistant', model: PLAN, category: 'primary', owner: ALEX },
  { name: 'plain_assistant', display: 'Plain assistant', model: PLAN, owner: PLAIN },
], null, 2));

const own = L('own-agents');
const act = L('own-agents-actions');
const ST = L('scheduled-tasks');
const disk = () => JSON.parse(fs.readFileSync(path.join(ISO.data, 'agents.json'), 'utf8'));
own.setDeps({ getAgents: () => disk() });
const quiet = async (fn) => { const l = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = l; } };
const store = new ST.ScheduledTasks({ dataDir: path.join(ISO.root, 'sched'), tz: 'America/New_York', log: () => {}, notify: async () => {}, isPrivileged: (a) => a === 'hub_lead', leadNames: () => ['hub_lead'] });
act.setScheduleStore(() => store);
const on = (id) => assert.ok(auth.setControl(id, { models: null, paid: [], monthlyUsd: null }, { by: ADM }).ok);
on(SAM); on(ALEX);

const refused = (r, status) => { assert.equal(r.ok, false, JSON.stringify(r)); if (status) assert.equal(r.status, status, r.error); return r; };
const make = (agent, label = 'Morning note') => quiet(() => act.scheduleOwn(SAM, agent, { op: 'create', when: 'every day at 8:00 am', prompt: 'Say good morning', label }));

test('own agent: create, list, update, pause, resume, delete', async () => {
  const c = await make('sam_assistant');
  assert.ok(c.ok, JSON.stringify(c));
  assert.equal(c.task.label, 'Morning note');
  const l = act.schedulesOf(SAM, 'sam_assistant');
  assert.ok(l.ok); assert.equal(l.tasks.length, 1);
  const t = l.tasks[0];
  assert.deepEqual(Object.keys(t).sort(), ['id', 'label', 'lastRunAt', 'nextRunAt', 'nextRunLocal', 'prompt', 'status', 'when'].sort());
  assert.equal(t.status, 'active'); assert.ok(t.nextRunAt);
  const u = await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'update', id: t.id, when: 'every day at 9:00 am', prompt: 'New words', label: 'Renamed' }));
  assert.ok(u.ok, JSON.stringify(u));
  assert.equal(store.tasks.get(t.id).agent, 'sam_assistant', 'the agent never changes');
  assert.equal(store.tasks.get(t.id).prompt, 'New words');
  assert.equal((await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'pause', id: t.id }))).task.status, 'paused');
  assert.equal(act.schedulesOf(SAM, 'sam_assistant').tasks[0].status, 'paused', 'paused ones are listed');
  assert.equal((await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'resume', id: t.id }))).task.status, 'active');
  assert.ok((await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'delete', id: t.id }))).ok);
  assert.equal(act.schedulesOf(SAM, 'sam_assistant').tasks.length, 0);
});

test('the created task is a member\'s turn made by the agent itself, never by the owner', async () => {
  const c = await make('sam_extra', 'Own');
  const t = store.tasks.get(c.task.id);
  assert.equal(t.member, true);
  assert.equal(t.createdBy, 'sam_extra');
  assert.equal(t.agent, 'sam_extra');
  assert.notEqual(t.createdBy, ST.OWNER);
  await quiet(() => act.scheduleOwn(SAM, 'sam_extra', { op: 'delete', id: c.task.id }));
});

test('another member\'s agent, an admin\'s agent and a name that does not exist give one and the same answer', async () => {
  const calls = [['alex_assistant'], ['adm_agent'], ['hub_lead'], ['no_such_agent'], ['']];
  const outs = [];
  for (const [a] of calls) {
    outs.push(act.schedulesOf(SAM, a));
    outs.push(await quiet(() => act.scheduleOwn(SAM, a, { op: 'create', when: 'every day at 8:00 am', prompt: 'x' })));
    outs.push(await quiet(() => act.scheduleOwn(SAM, a, { op: 'delete', id: 'st-00000000' })));
  }
  for (const o of outs) { refused(o, 404); assert.deepEqual(o, outs[0]); }
  assert.equal([...store.tasks.values()].filter((t) => t.agent !== 'sam_assistant' && t.agent !== 'sam_extra').length, 0, 'nothing was made');
});

test('a task id of another agent (own or not) gives "There is no such schedule."', async () => {
  const theirs = await quiet(() => store.create({ requester: 'alex_assistant', agent: 'alex_assistant', when: 'every day at 8:00 am', prompt: 'x', member: true }));
  const mineElsewhere = await make('sam_extra', 'elsewhere');
  const nothing = await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'delete', id: 'st-deadbeef' }));
  const results = [];
  for (const id of [theirs.id, mineElsewhere.task.id, 'st-deadbeef', '']) {
    for (const op of ['update', 'pause', 'resume', 'delete']) results.push(await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op, id, when: 'every day at 7:00 am' })));
  }
  for (const r of results) { refused(r, 404); assert.equal(r.error, 'There is no such schedule.'); }
  assert.deepEqual(nothing, results[0]);
  assert.ok(store.tasks.has(theirs.id) && store.tasks.has(mineElsewhere.task.id), 'nothing was touched');
  assert.equal(store.tasks.get(theirs.id).status, 'active');
  store.action(theirs.id, ST.OWNER, 'delete'); store.action(mineElsewhere.task.id, ST.OWNER, 'delete');
});

test('without the switch everything is refused', async () => {
  for (const who of [PLAIN, ADM, 'nobody']) {
    refused(act.schedulesOf(who, 'plain_assistant'), 403);
    refused(await quiet(() => act.scheduleOwn(who, 'plain_assistant', { op: 'create', when: 'every day at 8:00 am', prompt: 'x' })), 403);
  }
  assert.equal([...store.tasks.values()].filter((t) => t.agent === 'plain_assistant').length, 0);
  // the switch goes off: refused from then on
  const c = await make('sam_assistant', 'before');
  assert.ok(auth.setControl(SAM, null, { by: ADM }).ok);
  refused(act.schedulesOf(SAM, 'sam_assistant'), 403);
  refused(await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'delete', id: c.task.id })), 403);
  assert.ok(store.tasks.has(c.task.id));
  on(SAM);
  await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'delete', id: c.task.id }));
});

test('a schedule an admin or your Maestro made is listed as fixed and refused for change and delete', async () => {
  const byOwner = await quiet(() => store.create({ requester: ST.OWNER, agent: 'sam_assistant', when: 'every day at 6:00 am', prompt: 'Owner wants this', label: 'By owner' }));
  const byHub = await quiet(() => store.create({ requester: ST.HUB, agent: 'sam_assistant', when: 'every day at 7:00 am', prompt: 'Hub wants this', label: 'By hub' }));
  const byLead = await quiet(() => store.create({ requester: 'hub_lead', agent: 'sam_assistant', when: 'every day at 5:00 am', prompt: 'Lead wants this', label: 'By lead' }));
  const ownOne = await make('sam_assistant', 'Mine');
  const list = act.schedulesOf(SAM, 'sam_assistant').tasks;
  const by = (id) => list.find((t) => t.id === id);
  for (const t of [byOwner, byHub, byLead]) assert.equal(by(t.id).fixed, true, t.label);
  assert.equal(by(ownOne.task.id).fixed, undefined);
  for (const t of [byOwner, byHub, byLead]) {
    for (const op of ['update', 'pause', 'resume', 'delete']) {
      const r = refused(await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op, id: t.id, prompt: 'mine now', when: 'every day at 1:00 am' })), 403);
      assert.equal(r.error, 'An admin made this schedule.');
    }
    const s = store.tasks.get(t.id);
    assert.equal(s.status, 'active'); assert.notEqual(s.prompt, 'mine now');
  }
  await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'delete', id: ownOne.task.id }));
  for (const t of [byOwner, byHub, byLead]) store.action(t.id, ST.OWNER, 'delete');
});

test('errors of the store come through without the name of an agent the person does not own', async () => {
  const bad = await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'create', when: 'whenever', prompt: 'x' }));
  refused(bad); assert.ok(bad.error && !/alex|plain_assistant/.test(bad.error));
  refused(await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'create', when: 'every day at 8:00 am', prompt: '   ' })));
  refused(await quiet(() => act.scheduleOwn(SAM, 'sam_assistant', { op: 'explode', id: 'x' })));
  assert.equal(act.schedulesOf(SAM, 'sam_assistant').tasks.length, 0);
});

test('at most 50 are listed, and only live ones of that agent', async () => {
  for (let i = 0; i < 3; i++) await make('sam_extra', 'n' + i);
  const l = act.schedulesOf(SAM, 'sam_extra').tasks;
  assert.equal(l.length, 3);
  assert.ok(l.length <= 50);
  const done = l[0]; store.action(done.id, ST.OWNER, 'cancel');
  assert.equal(act.schedulesOf(SAM, 'sam_extra').tasks.length, 2, 'a cancelled one is not live');
  assert.equal(act.schedulesOf(SAM, 'sam_assistant').tasks.length, 0, 'only tasks that wake that agent');
});

test('routes: the schedules path is in the same block and the same gates as /api/my-agents', () => {
  const root = path.join(__dirname, '..');
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const access = fs.readFileSync(path.join(root, 'lib', 'access.js'), 'utf8');
  assert.match(server, /\['\/api\/my-agents', '\/api\/my-agents\/lead', '\/api\/my-models'\]\.includes\(pathname\) \|\| pathname === '\/api\/my-agents\/schedules'\) \{/);
  assert.match(server, /livePersonSession\(req\)[\s\S]{0,400}oa\.hasControl\(who\.id\)[\s\S]{0,3000}schedulesOf\(who\.id/);
  assert.match(server, /scheduleOwn\(who\.id/);
  assert.match(access, /'\/api\/my-agents\/lead', '\/api\/my-agents\/schedules'/);
});
