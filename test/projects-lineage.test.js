'use strict';
// Projects and lineage (lib/projects, lib/sdk-chat projectForWork / projectAtTurnStart): every new piece of work records the project
// it serves. A person's typed turn starts a project with its first piece of work and later work joins it; a hub-started turn takes
// its trigger's project (hand-off, report, job notice, scheduled task, research report); "none" is housekeeping. lib/ comes from a
// throwaway install, so nothing under the real data/ is touched.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('projects-lineage-');
const L = (p) => require(path.join(ISO.lib, p));
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'lead', display: 'Lead', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
  { name: 'helper', display: 'Helper', category: 'worker', model: 'claude-sdk/claude-sonnet-5-5' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });

const projectsLib = L('projects');
const handOffTools = L('hand-off-tools');
const jobsLib = L('jobs');
const scheduledLib = L('scheduled-tasks');
const sdk = L('sdk-chat');
L('agents').getAgentsSync(true);
const { turnRegistry, setTestStreamer } = sdk.__turn;
const { ownerTurnAgents } = sdk.__teamPlan;
const X = sdk.__followUps;
const store = projectsLib.getProjects();

const temps = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-test-')); temps.push(d); return d; };
after(() => { setTestStreamer(null); for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });
const flush = () => new Promise((r) => setImmediate(r));
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);

// The hand-off runner's create is replaced: the test sees what each hand_off would record (the real store has its own tests).
const runner = X.getHandOffRunner();
const created = [];
runner.create = async (o) => { created.push(o); return { id: `ho-0000${String(created.length).padStart(4, '0')}`, target: o.target, topic: o.topic, folder: '/f', state: 'queued' }; };
const handOff = (agent, depth, extra = {}) => X.runHandOffTool('hand_off', { agent: 'helper', topic: 'Next USB stick image', brief: 'Build it.', ...extra }, agent, depth);

// A run_job call with the hub's wiring (sdk-chat sets jobs.setProjectFor when it loads), on a runner that only records the call.
async function runJob(agent, args = {}) {
  const seen = [];
  const fake = { run: async (o) => { seen.push(o); return { id: 'job1' }; } };
  await jobsLib.runTool(fake, jobsLib.TOOL_SPECS[0], agent, { name: 'nightly build', command: 'true', ...args }, { handOff: null });
  return seen[0];
}

// A typed turn of the owner (the trusted mark ownerTurnAgents), as tasks-view-sdk.test.js sets one up.
function typedTurn(agent, turnId, typed = 'please make the next stick') {
  turnRegistry.set(agent, { turnId, origin: { kind: 'user' }, startedAt: new Date(T0).toISOString(), personKey: 'owner', typed, abortController: new AbortController(), tigerTeam: false });
  ownerTurnAgents.add(agent);
  return () => { turnRegistry.delete(agent); ownerTurnAgents.delete(agent); };
}

// A hub-started turn through the real admission path (wakeAgent / startHubTurn); `inside` runs while the turn is registered.
async function hubTurn(how, agent, meta, inside) {
  let out;
  setTestStreamer(async ({ agent: a, res }) => {
    res.writeHead(200, {});
    try { out = await inside(turnRegistry.get(a)); } catch (e) { out = e; }
    res.write('data: [DONE]\n\n'); res.end();
  });
  try {
    if (how === 'wake') await X.wakeAgent(agent, 'hub message', null, meta);
    else { const r = await X.startHubTurn(agent, 'hub message', meta); await r.done; }
    await flush(); await flush();
  } finally { setTestStreamer(null); }
  if (out instanceof Error) throw out;
  return out;
}

// ── the store ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('projects store: create, get, list, update (only its fields), touch; refused states; persisted with mode 0600', () => {
  const dir = tmp();
  const file = path.join(dir, 'data', 'projects.json');
  let t = T0;
  const s = projectsLib.createProjects({ file, now: () => t, log: () => {} });
  const p = s.create({ title: 'Resume:  Next   USB stick image (ho-1234abcd) and a much longer tail that goes on and on', summary: ' Build the next   image. ', person: { key: 'owner', words: 'w '.repeat(300), at: T0 - 1000, ref: { agent: 'lead', turnId: 't-1' } }, lead: 'lead' });
  assert.match(p.id, /^pj-[0-9a-f]{8}$/);
  assert.ok(p.title.length <= 60);
  assert.ok(p.title.startsWith('Next USB stick image and'), p.title);
  assert.equal(p.summary, 'Build the next image.');
  assert.equal(p.person.key, 'owner');
  assert.equal(p.person.words.length, 200);
  assert.deepEqual(p.person.ref, { agent: 'lead', turnId: 't-1' });
  assert.equal(p.lead, 'lead');
  assert.equal(p.createdAt, T0); assert.equal(p.updatedAt, T0);
  for (const k of ['state', 'decision', 'result', 'eta']) assert.equal(p[k], null);
  assert.deepEqual(s.get(p.id), p);
  assert.equal(s.get('pj-00000000'), null);
  assert.deepEqual(s.list().map((x) => x.id), [p.id]);
  t += 5000;
  const u = s.update(p.id, { state: 'waiting_you', decision: 'Approve step 0?', eta: T0 + DAY, lead: 'other', createdAt: 1, id: 'pj-ffffffff' });
  assert.equal(u.state, 'waiting_you');
  assert.deepEqual(u.decision, { text: 'Approve step 0?', ref: null });
  assert.equal(u.eta, T0 + DAY);
  assert.equal(u.lead, 'lead', 'only state, decision, result, eta, title and summary change');
  assert.equal(u.createdAt, T0); assert.equal(u.id, p.id);
  assert.equal(u.updatedAt, T0 + 5000);
  for (const bad of ['queued', 'running', 'WAITING_YOU', '', 3, undefined]) assert.equal(s.update(p.id, { state: bad }), null, `state ${String(bad)} is refused`);
  assert.equal(s.get(p.id).state, 'waiting_you', 'a refused change leaves the project as it was');
  for (const ok of projectsLib.STATES) assert.equal(s.update(p.id, { state: ok }).state, ok);
  assert.equal(s.update('pj-00000000', { state: 'done' }), null);
  t += 1000;
  assert.equal(s.touch(p.id).updatedAt, T0 + 6000);
  assert.equal((fs.statSync(file).mode & 0o777), 0o600);
  // persistence round trip: a new store reads the same projects back
  const again = projectsLib.createProjects({ file, now: () => t, log: () => {} });
  assert.deepEqual(again.get(p.id), s.get(p.id));
});

test('projects store: a project not updated for 30 days is dropped on load', () => {
  const file = path.join(tmp(), 'projects.json');
  let t = T0;
  const s = projectsLib.createProjects({ file, now: () => t, log: () => {} });
  const old = s.create({ title: 'Old one', lead: 'lead' });
  t = T0 + 20 * DAY;
  const fresh = s.create({ title: 'Fresh one', lead: 'lead' });
  t = T0 + 31 * DAY;
  const later = projectsLib.createProjects({ file, now: () => t, log: () => {} });
  assert.equal(later.get(old.id), null, 'updated 31 days ago: dropped');
  assert.equal(later.get(fresh.id).title, 'Fresh one', 'updated 11 days ago: kept');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).projects.map((x) => x.id), [fresh.id], 'and the file is written without it');
});

// ── rule 3: a person's typed turn ───────────────────────────────────────────────────────────────────────────────────────────

test('rule 3: the first hand_off of a typed turn starts a project (cleaned title, the person); a second hand_off joins it', async () => {
  const done = typedTurn('lead', 't-typed-1');
  const before = store.list().length;
  created.length = 0;
  try {
    const r1 = await handOff('lead', 0, { topic: 'Resume: Next USB stick image (ho-1a2b3c4d)', summary: 'Build the next stick image so it can ship.' });
    assert.match(r1, /^Handed off to helper/);
    const id = created[0].project;
    assert.match(id, /^pj-[0-9a-f]{8}$/);
    assert.equal(created[0].summary, 'Build the next stick image so it can ship.');
    const p = store.get(id);
    assert.equal(p.title, 'Next USB stick image');
    assert.equal(p.summary, 'Build the next stick image so it can ship.');
    assert.equal(p.lead, 'lead');
    assert.deepEqual(p.person, { key: 'owner', words: 'please make the next stick', at: T0, ref: { agent: 'lead', turnId: 't-typed-1' } });
    assert.equal(sdk.turnProjectOf('lead'), id, 'it is now the turn\'s project');
    await handOff('lead', 0, { topic: 'Second part' });
    assert.equal(created[1].project, id, 'later work in the same turn joins it');
    assert.equal(created[1].summary, undefined);
    const job = await runJob('lead');
    assert.equal(job.project, id, 'a job in the same turn joins it too');
    assert.equal(store.list().length, before + 1, 'one project for the turn');
    // the call's own title wins when it starts a project
    done();
    typedTurn('lead', 't-typed-2');
    await handOff('lead', 0, { topic: 'agent-facing words', title: 'Holiday plan' });
    assert.equal(store.get(created[2].project).title, 'Holiday plan');
    assert.notEqual(created[2].project, id, 'another typed turn, another project');
  } finally { done(); turnRegistry.delete('lead'); ownerTurnAgents.delete('lead'); }
});

test('"none" gives no project and starts none; an unknown id falls through to the turn\'s project; "new" and a known id are kept', async () => {
  const done = typedTurn('lead', 't-typed-3');
  created.length = 0;
  try {
    const before = store.list().length;
    await handOff('lead', 0, { project: 'none' });
    assert.equal(created[0].project, null);
    assert.equal(store.list().length, before, 'housekeeping starts no project');
    assert.equal(sdk.turnProjectOf('lead'), null);
    await handOff('lead', 0, { project: 'pj-0badc0de' });   // unknown: ignored; the typed turn then starts one (rule 3)
    const own = created[1].project;
    assert.match(own, /^pj-[0-9a-f]{8}$/);
    assert.notEqual(own, 'pj-0badc0de');
    await handOff('lead', 0, { project: 'pj-0badc0de' });   // unknown again: the turn's project (rule 2)
    assert.equal(created[2].project, own);
    const other = store.create({ title: 'Other work', lead: 'lead' });
    await handOff('lead', 0, { project: other.id });
    assert.equal(created[3].project, other.id, 'a known id is used as given');
    await handOff('lead', 0, { project: 'new', title: 'Fresh start' });
    assert.notEqual(created[4].project, own);
    assert.equal(store.get(created[4].project).title, 'Fresh start');
    assert.equal(sdk.turnProjectOf('lead'), own, 'the turn keeps its first project');
  } finally { done(); }
});

test('continues is recorded: hand_off passes it on and the hand-off record keeps it, with project and summary', async () => {
  const done = typedTurn('lead', 't-typed-4');
  created.length = 0;
  try {
    await handOff('lead', 0, { topic: 'Resume: stick image', continues: 'ho-00c0ffee' });
    assert.equal(created[0].continues, 'ho-00c0ffee');
    await handOff('lead', 0, { continues: 'not-an-id' });
    assert.equal(created[1].continues, undefined, 'only a hand-off id');
  } finally { done(); }
  // the store itself (lib/hand-offs)
  const { HandOffs } = L('hand-offs');
  const dataDir = tmp(); const files = tmp();
  const h = new HandOffs({ dataDir, log: () => {}, pollMs: 1e9, now: () => T0, startTurn: async () => ({ done: new Promise(() => {}) }), deliver: async () => {}, isAgentActive: () => true, agentExists: async () => true, hasContinuation: () => false, interject: () => true, stopTurn: () => {}, cancelContinuations: () => {}, filesFolderFor: (a) => path.join(files, a), holds: () => false });
  const v = await h.create({ caller: 'sam', target: 'lead', topic: 'Resume: big job', brief: 'Go on.', project: 'pj-12345678', summary: '  One   sentence. ', continues: 'ho-00c0ffee' });
  const rec = h.items.get(v.id);
  assert.equal(rec.project, 'pj-12345678');
  assert.equal(rec.summary, 'One sentence.');
  assert.equal(rec.continues, 'ho-00c0ffee');
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'hand-offs.json'), 'utf8')).items.find((r) => r.id === v.id);
  assert.equal(saved.continues, 'ho-00c0ffee');
});

// ── rule 2: hub-started turns take their trigger's project ──────────────────────────────────────────────────────────────────

test('rule 2: a hand-off turn\'s new job and new hand-off take the hand-off\'s project; its report turn\'s follow-up hand-off too', async () => {
  const p = store.create({ title: 'Stick image', lead: 'lead' });
  runner.items.set('ho-000000a1', { id: 'ho-000000a1', caller: 'lead', target: 'helper', topic: 'Stick image', state: 'running', turns: 1, notes: [], project: p.id });
  const inTurn = await hubTurn('start', 'helper', { origin: { kind: 'hand_off', from: 'lead', handOff: 'ho-000000a1', label: 'Stick image' }, body: { consultation_depth: 1 } }, async (t) => {
    const job = await runJob('helper');
    // what hand_off records in this turn (hand-off-tools with sdk-chat's project dep, as runHandOffTool wires it)
    const seen = [];
    await handOffTools.runTool('hand_off', { agent: 'lead', topic: 'Sub job', brief: 'b' }, 'helper', {
      runner: { create: async (o) => { seen.push(o); return { id: 'ho-000000b1', folder: '/f', state: 'queued' }; } },
      mayTarget: async () => true, project: (a) => sdk.projectForWork('helper', 1, a, a.topic),
    });
    const unknown = sdk.projectForWork('helper', 1, { project: 'pj-0badc0de' }, 'x').project;
    return { turnProject: t.project, job: job.project, hand: seen[0].project, unknown, worker: sdk.workerAttributionFor('helper') };
  });
  assert.equal(inTurn.turnProject, p.id, 'the hand-off turn starts with the hand-off\'s project');
  assert.equal(inTurn.job, p.id);
  assert.equal(inTurn.hand, p.id);
  assert.equal(inTurn.unknown, p.id, 'an unknown id falls through to the turn\'s project');
  assert.equal(inTurn.worker.project, p.id, 'a worker started here carries it next to handOff and turnId');
  // the report turn of that hand-off (origin.handOffReport): a follow-up hand_off joins the project
  created.length = 0;
  const rep = await hubTurn('wake', 'lead', { kind: 'hand_off_report', from: 'helper', handOffReport: 'ho-000000a1', label: 'Hand-off finished: Stick image' }, async (t) => {
    await handOff('lead', 0, { topic: 'Follow-up' });
    return t.project;
  });
  assert.equal(rep, p.id);
  assert.equal(created[0].project, p.id);
});

test('a job notice turn (origin.jobId) takes the job\'s project, and its new hand-off too; a scheduled-task turn takes the task\'s', async () => {
  const p = store.create({ title: 'Nightly build', lead: 'lead' });
  const jr = X.getJobRunner();
  jr.jobs.set('0a0b0c0d', { id: '0a0b0c0d', name: 'nightly build', owner: 'lead', status: 'done', startedAt: new Date(T0).toISOString(), endedAt: new Date(T0).toISOString(), command: 'true', project: p.id });
  created.length = 0;
  const notice = await hubTurn('wake', 'lead', { kind: 'job_notice', jobId: '0a0b0c0d', jobName: 'nightly build' }, async (t) => {
    await handOff('lead', 0, { topic: 'Fix the build' });
    const v = JSON.parse(await scheduledLib.runTool(scheduledLib.getScheduledTasks(), scheduledLib.TOOL_SPECS[0], 'lead', { when: 'in 3 hours', prompt: 'look again', label: 'Recheck the build' }, {}));
    return { origin: { ...t.origin }, project: t.project, task: v.id };
  });
  assert.equal(notice.origin.jobId, '0a0b0c0d', 'the origin carries the job id');
  assert.equal(notice.project, p.id);
  assert.equal(created[0].project, p.id);
  assert.equal(scheduledLib.getScheduledTasks().tasks.get(notice.task).project, p.id, 'a scheduled task made in that turn takes it too');
  // a scheduled task made in a turn with a project records it; its run's turn starts with it
  const q = store.create({ title: 'Weekly check', lead: 'lead' });
  const st = scheduledLib.getScheduledTasks();
  const view = JSON.parse(await scheduledLib.runTool(st, scheduledLib.TOOL_SPECS[0], 'lead', { when: 'in 2 hours', prompt: 'check it', label: 'Weekly check', project: q.id, summary: 'Check the build weekly.' }, {}));
  const task = st.tasks.get(view.id);
  assert.equal(task.project, q.id);
  assert.equal(task.summary, 'Check the build weekly.');
});

test('a scheduled-task turn (origin.taskId) and a research report turn (origin.research) carry their trigger\'s id', async () => {
  const st = scheduledLib.getScheduledTasks();
  const q = store.create({ title: 'Weekly review', lead: 'lead' });
  st.tasks.set('st-0000abcd', { id: 'st-0000abcd', agent: 'lead', createdBy: 'lead', label: 'Weekly review', prompt: 'review', schedule: { type: 'once', at: new Date(T0).toISOString() }, status: 'done', runs: [], project: q.id });
  const s = await hubTurn('wake', 'lead', { kind: 'schedule', from: 'Weekly review', taskId: 'st-0000abcd', by: 'lead' }, async (t) => ({ origin: { ...t.origin }, project: t.project }));
  assert.equal(s.origin.taskId, 'st-0000abcd');
  assert.equal(s.project, q.id);
  // research: the runner's noteWake hands the run id to wakeAgent, which puts it in the origin
  sdk.__projects.researchReportRuns.set('lead', 'dr-0a1b2c3d');
  const r = await hubTurn('wake', 'lead', { kind: 'research_report', from: 'hub' }, async (t) => ({ ...t.origin }));
  assert.equal(r.research, 'dr-0a1b2c3d');
  assert.equal(sdk.__projects.researchReportRuns.has('lead'), false, 'read once');
  // the research runner records project and summary on the run, and names the run (noteWake) right before its wake
  const research = L('research');
  const woke = [];
  const rr = research.createResearchRunner({ store: null, log: () => {}, noteWake: (agent, id) => { woke.push(id); }, wake: async () => {} });
  const started = rr.start({ agent: 'lead', question: 'Which board?', subQuestions: ['a?', 'b?'], project: q.id, summary: 'Pick the board.' });
  assert.equal(started.ok, true);
  const run = rr.get(started.id);
  assert.equal(run.project, q.id);
  assert.equal(run.summary, 'Pick the board.');
  rr.stop(started.id);
  for (let i = 0; i < 20 && !woke.length; i++) await flush();
  assert.deepEqual(woke, [started.id], 'the run is named right before its wake');
});

test('a hub-started turn with nothing upstream has no project, and its work records none (housekeeping)', async () => {
  const before = store.list().length;
  created.length = 0;
  const r = await hubTurn('start', 'lead', { origin: { kind: 'task', from: 'hub' } }, async (t) => {
    await handOff('lead', 0, { topic: 'Re-run the demo server' });
    const job = await runJob('lead');
    return { project: t.project, job: job.project };
  });
  assert.equal(r.project, null);
  assert.equal(created[0].project, null);
  assert.equal(r.job, null);
  assert.equal(store.list().length, before, 'no project was started');
});

test('the tool schemas offer project, title and summary (and continues on hand_off), all optional', () => {
  const ho = handOffTools.jsonSchema(handOffTools.TOOL_SPECS[0]);
  for (const k of ['project', 'title', 'summary', 'continues']) assert.equal(ho.properties[k].type, 'string', k);
  assert.deepEqual(ho.required, ['agent', 'topic', 'brief']);
  const rj = jobsLib.jsonSchema(jobsLib.TOOL_SPECS[0]);
  for (const k of ['project', 'title', 'summary']) assert.ok(rj.properties[k], k);
  assert.equal(rj.properties.continues, undefined);
  const sc = jobsLib.jsonSchema(scheduledLib.TOOL_SPECS[0]);
  for (const k of ['project', 'title', 'summary']) assert.ok(sc.properties[k], k);
  const dr = L('research').TOOL.parameters.properties;
  for (const k of ['project', 'title', 'summary']) assert.equal(dr[k].type, 'string', k);
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.match(src, /handler: async \(\{ workers, project, title, summary \}\) =>/, 'spawn_workers (gateway) takes them');
  assert.match(src, /async \(\{ workers, project, title, summary \}\) => \{ const spawnRefusal = spawnDepthRefusal\(.*?\); if \(spawnRefusal\) return text\(spawnRefusal\); const waitStart/, 'spawn_workers (SDK) takes them, after the consult-depth check');
  // a temporary worker keeps its project
  const tw = L('temporal-workers');
  const v = tw.createVirtual({ parent: 'lead', model: 'm', handOff: 'ho-000000a1', turnId: 't-1', project: 'pj-12345678' });
  try { assert.equal(v.project, 'pj-12345678'); assert.equal(sdk.turnProjectOf(v.id), 'pj-12345678'); } finally { tw.releaseVirtual(v.id); }
});

// ── round 1 fixes (share/common/leads/beacon/tasks-view-2/r1-fixes.md) ─────────────────────────────────────────────────────────

test('r1 fix 2: an explicit project id of another person is ignored (as an unknown id is); its own person, no person, or the turn\'s own is used', async () => {
  const done = typedTurn('lead', 't-typed-r1');   // the owner's typed turn
  created.length = 0;
  try {
    const theirs = store.create({ title: 'Their work', lead: 'lead', person: { key: 'person-two', words: 'w', at: T0, ref: null } });
    const mine = store.create({ title: 'My work', lead: 'lead', person: { key: 'owner', words: 'w', at: T0, ref: null } });
    const nobody = store.create({ title: 'Nobody in particular', lead: 'lead' });
    await handOff('lead', 0, { project: theirs.id });
    const own = created[0].project;
    assert.notEqual(own, theirs.id, 'another person\'s project: ignored');
    assert.match(own, /^pj-[0-9a-f]{8}$/, 'the typed turn then starts its own, as for an unknown id');
    await handOff('lead', 0, { project: mine.id });
    assert.equal(created[1].project, mine.id);
    await handOff('lead', 0, { project: nobody.id });
    assert.equal(created[2].project, nobody.id);
    await handOff('lead', 0, { project: own });
    assert.equal(created[3].project, own, 'the turn\'s own project');
    const job = await runJob('lead', { project: theirs.id });
    assert.equal(job.project, own, 'run_job too: the turn\'s project, never theirs');
  } finally { done(); }
  // a hub-started turn whose own project is a person's: that person counts as the turn's person
  const p = store.create({ title: 'For person two', lead: 'lead', person: { key: 'person-two', words: 'w', at: T0, ref: null } });
  const other = store.create({ title: 'For person one', lead: 'lead', person: { key: 'person-one', words: 'w', at: T0, ref: null } });
  const same = store.create({ title: 'Also for person two', lead: 'lead', person: { key: 'person-two', words: 'w', at: T0, ref: null } });
  runner.items.set('ho-0000e0e1', { id: 'ho-0000e0e1', caller: 'lead', target: 'helper', topic: 'For two', state: 'running', turns: 1, notes: [], project: p.id });
  const got = await hubTurn('start', 'helper', { origin: { kind: 'hand_off', from: 'lead', handOff: 'ho-0000e0e1', label: 'For two' }, body: { consultation_depth: 1 } }, async () => ({
    other: sdk.projectForWork('helper', 1, { project: other.id }, 'x').project,
    same: sdk.projectForWork('helper', 1, { project: same.id }, 'x').project,
    person: sdk.__projects.turnPersonKeyOf('helper', 1),
  }));
  assert.equal(got.person, 'person-two');
  assert.equal(got.other, p.id, 'another person\'s id: the turn\'s project instead');
  assert.equal(got.same, same.id);
});

test('r1 fix 2: hand_off drops `continues` when the earlier hand-off was for another person', async () => {
  runner.items.set('ho-0000c0d1', { id: 'ho-0000c0d1', caller: 'lead', target: 'helper', topic: 'Theirs', state: 'done', originPerson: { key: 'person-two', text: 'x', at: T0 } });
  runner.items.set('ho-0000c0d2', { id: 'ho-0000c0d2', caller: 'lead', target: 'helper', topic: 'Mine', state: 'done', originPerson: { key: 'owner', text: 'x', at: T0 } });
  const done = typedTurn('lead', 't-typed-r2');
  created.length = 0;
  try {
    await handOff('lead', 0, { topic: 'Resume: theirs', continues: 'ho-0000c0d1' });
    assert.equal(created[0].continues, undefined, 'another person\'s hand-off: dropped');
    await handOff('lead', 0, { topic: 'Resume: mine', continues: 'ho-0000c0d2' });
    assert.equal(created[1].continues, 'ho-0000c0d2');
  } finally { done(); runner.items.delete('ho-0000c0d1'); runner.items.delete('ho-0000c0d2'); }
});

test('r1 fix 7: project "none" is kept on the record: hand-off, job, scheduled task, research run and worker', async () => {
  const done = typedTurn('lead', 't-typed-r3');
  created.length = 0;
  let job;
  try {
    await handOff('lead', 0, { project: 'none' });
    assert.equal(created[0].noProject, true);
    await handOff('lead', 0, { topic: 'Part of a project' });
    assert.equal(created[1].noProject, undefined, 'only when the call said "none"');
    job = await runJob('lead', { project: 'none' });
    assert.equal(job.noProject, true);
    const st = scheduledLib.getScheduledTasks();
    const view = JSON.parse(await scheduledLib.runTool(st, scheduledLib.TOOL_SPECS[0], 'lead', { when: 'in 2 hours', prompt: 'tidy', label: 'Tidy', project: 'none' }, {}));
    assert.equal(st.tasks.get(view.id).noProject, true);
    assert.equal(st.tasks.get(view.id).project, undefined);
  } finally { done(); }
  // the stores keep it: hand-offs (lib/hand-offs) and jobs (lib/jobs)
  const { HandOffs } = L('hand-offs');
  const dataDir = tmp(); const files = tmp();
  const h = new HandOffs({ dataDir, log: () => {}, pollMs: 1e9, now: () => T0, startTurn: async () => ({ done: new Promise(() => {}) }), deliver: async () => {}, isAgentActive: () => true, agentExists: async () => true, hasContinuation: () => false, interject: () => true, stopTurn: () => {}, cancelContinuations: () => {}, filesFolderFor: (a) => path.join(files, a), holds: () => false });
  const v = await h.create({ caller: 'helper', target: 'lead', topic: 'Tidy', brief: 'Go.', noProject: true });
  assert.equal(h.items.get(v.id).noProject, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'hand-offs.json'), 'utf8')).items.find((r) => r.id === v.id).noProject, true);
  const jobsDir = tmp();
  const jr = new jobsLib.JobRunner({ dataDir: jobsDir, spawnMode: 'setsid', pollMs: 1e9, log: () => {}, notify: async () => {}, isAgentActive: () => false, agentExists: async () => true, defaultCwd: async () => jobsDir });
  const j = await jr.run({ owner: 'lead', name: 'tidy', command: 'true', noProject: true });
  assert.equal(jr.jobs.get(j.id).noProject, true);
  for (let i = 0; i < 100 && !fs.existsSync(path.join(jobsDir, 'jobs', j.id, 'exit')); i++) await new Promise((r) => setTimeout(r, 50));
  // research: the runner keeps it from its projectFor dep (lib/sdk-chat projectForWork), and an upgrade keeps it
  const research = L('research');
  const rr = research.createResearchRunner({ store: null, log: () => {}, wake: async () => {}, projectFor: (agent, pick, q) => sdk.projectForWork(agent, 0, pick, q) });
  const started = rr.start({ agent: 'lead', question: 'Which board?', subQuestions: ['a?', 'b?'] }, { project: 'none' });
  assert.equal(started.ok, true);
  assert.equal(rr.get(started.id).noProject, true);
  rr.stop(started.id);
  // a worker
  const tw = L('temporal-workers');
  const w = tw.createVirtual({ parent: 'lead', model: 'm', handOff: 'ho-000000a1', noProject: true });
  try { assert.equal(w.noProject, true); } finally { tw.releaseVirtual(w.id); }
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  assert.match(src, /if \(pj && pj\.noProject === true\) attribution\.noProject = true;/, 'spawn_workers passes "none" to its workers');
  assert.match(fs.readFileSync(path.join(ISO.lib, 'temporal-workers.js'), 'utf8'), /noProject: !!\(attribution && attribution\.noProject === true\) \}\);/);
});

test('r1 fix 8: a batch of consultation replies gives the delivery turn a project only when every reply that names one names the same', async () => {
  const a = store.create({ title: 'Batch A', lead: 'lead' });
  const b = store.create({ title: 'Batch B', lead: 'lead' });
  const q = L('consult-queue').getConsultQueue();
  const real = q.takeMailbox;
  const deliveryTurn = async (replies) => {
    q.takeMailbox = () => replies;
    try { return await hubTurn('start', 'lead', { origin: { kind: 'consult_reply', from: 'helper' } }, async (t) => t.project); } finally { q.takeMailbox = real; }
  };
  const reply = (project) => ({ from: 'helper', reply: 'ok', prompt: 'check', ...(project ? { project } : {}) });
  assert.equal(await deliveryTurn([reply(a.id), reply(null), reply(a.id)]), a.id);
  assert.equal(await deliveryTurn([reply(a.id), reply(b.id)]), null, 'two projects: none');
  assert.equal(sdk.__projects.mailboxProjectOf([reply(b.id), reply(a.id)]), null);
  assert.equal(sdk.__projects.mailboxProjectOf([reply(null)]), null);
});

test('a lead in a turn with no person (a report turn) may add work to a project it leads, not to another lead\'s', () => {
  const S = L('projects').getProjects();
  const mine = S.create({ title: 'Mine', lead: 'lead', person: { key: 'owner', words: 'x', at: 1, ref: null } });
  const theirs = S.create({ title: 'Theirs', lead: 'helper', person: { key: 'owner', words: 'y', at: 1, ref: null } });
  const tr = sdk.__turn.turnRegistry;
  const before = tr.get('lead');
  tr.set('lead', { turnId: 't-rep', origin: { kind: 'hand_off_report', from: 'hub' }, startedAt: new Date().toISOString(), abortController: new AbortController() });
  try {
    // a fresh report turn (no person, no project): another lead's project is refused, its own is taken
    assert.equal(sdk.projectForWork('lead', 0, { project: theirs.id }, 'x').project, null);
    assert.equal(sdk.projectForWork('lead', 0, { project: mine.id }, 'x').project, mine.id);
  } finally { if (before) tr.set('lead', before); else tr.delete('lead'); }
});

test('r2: a resume asked for in a new chat message joins the continued hand-off\'s project; the lead may resume its own no-person hand-off', () => {
  const S = L('projects').getProjects();
  const old = S.create({ title: 'Photo library', lead: 'lead', person: { key: 'owner', words: 'x', at: 1, ref: null } });
  const runner = sdk.getHandOffRunner();
  runner.items.set('ho-0000c0a1', { id: 'ho-0000c0a1', caller: 'lead', target: 'helper', topic: 'Move the photos', state: 'interrupted', project: old.id, originPerson: { key: 'owner', text: 'x', at: 1 }, createdAt: new Date().toISOString() });
  runner.items.set('ho-0000c0a2', { id: 'ho-0000c0a2', caller: 'lead', target: 'helper', topic: 'Tidy the drive', state: 'done', createdAt: new Date().toISOString() });
  const done = typedTurn('lead', 't-typed-r2', 'pick that back up');
  try {
    const X = sdk.__projects;
    assert.equal(X.resumeProjectArgs('lead', 0, { topic: 'Resume the photos', continues: 'ho-0000c0a1' }).project, old.id);
    assert.equal(X.mayContinueHandOff('lead', 0, 'ho-0000c0a2'), true, 'its own hand-off for nobody in particular');
    assert.equal(X.mayContinueHandOff('helper', 0, 'ho-0000c0a2'), false, 'not another agent\'s');
  } finally { done(); runner.items.delete('ho-0000c0a1'); runner.items.delete('ho-0000c0a2'); }
});

test('r2b: a hand-off turn works for its hand-off\'s person: it cannot touch another person\'s project its agent leads, and an unreadable record refuses', () => {
  const S = L('projects').getProjects();
  const bobs = S.create({ title: 'Bob\'s project', lead: 'helper', person: { key: 'bob', words: 'x', at: 1, ref: null } });
  const runner = sdk.getHandOffRunner();
  runner.items.set('ho-0000a11c', { id: 'ho-0000a11c', caller: 'lead', target: 'helper', topic: 'For Alice', state: 'running', originPerson: { key: 'alice', text: 'x', at: 1 }, createdAt: new Date().toISOString() });
  const hto = sdk.__followUps.handOffTurnAgents;
  const tr = sdk.__turn.turnRegistry;
  hto.set('helper', 'ho-0000a11c');
  tr.set('helper', { turnId: 't-ho', origin: { kind: 'hand_off', handOff: 'ho-0000a11c' }, startedAt: new Date().toISOString(), abortController: new AbortController() });
  try {
    assert.equal(sdk.__projects.turnPersonKeyOf('helper', 1), 'alice');
    assert.equal(sdk.projectForWork('helper', 1, { project: bobs.id }, 'x').project, null, 'Alice\'s hand-off turn cannot use Bob\'s project');
    hto.set('helper', 'ho-0000dead');   // a record that can't be read
    assert.equal(sdk.projectForWork('helper', 1, { project: bobs.id }, 'x').project, null, 'unreadable: refused');
  } finally { hto.delete('helper'); tr.delete('helper'); runner.items.delete('ho-0000a11c'); }
});
