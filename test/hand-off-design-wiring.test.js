'use strict';
// Part 4 wiring of the design records and done means (behaviour changes design-records and hand-off-done-means):
// the runner's messages (lib/hand-offs), the hand_off and hand_off_list results (lib/hand-off-tools) and the sdk-chat wiring.
// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('ho-design-wiring-');
const L = (p) => require(path.join(ISO.lib, p));
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: 'agent-a', display: 'Agent A', category: 'primary', lead: true, model: 'claude-sdk/claude-opus-5-5' },
  { name: 'agent-b', display: 'Agent B', category: 'worker', model: 'claude-sdk/claude-sonnet-5-5' },
]));
fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });

const untrustedLib = L('untrusted'); untrustedLib.setEnabledForTest(true);
const { HandOffs, framingMessage, resumeMessage, reportMessage: reportRaw } = L('hand-offs');
const handOffTools = L('hand-off-tools');
const projectToolLib = L('project-tool');
const projectsLib = L('projects');
const bc = L('behaviour-changes');
const sdk = L('sdk-chat');
L('agents').getAgentsSync(true);
const X = sdk.__followUps;
const { strip } = require('./helpers/untrusted-strip');
const reportMessage = (r) => strip(reportRaw(r));

// The switches, set by the test (sdk-chat asks bc.isOn at each call).
const flags = { 'design-records': false, 'hand-off-done-means': false, 'project-titles': false };
const realIsOn = bc.isOn;
bc.isOn = (id, o) => (id in flags ? flags[id] : realIsOn(id, o));

const temps = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ho-dw-')); temps.push(d); return d; };
after(() => { bc.isOn = realIsOn; untrustedLib.setEnabledForTest(null); for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } } });
const flush = () => new Promise((r) => setImmediate(r));
const T0 = Date.parse('2026-11-19T12:00:00Z');

// ── the runner ───────────────────────────────────────────────────────────────────────────────────────

function setup(over = {}) {
  const dataDir = tmp(), files = tmp();
  const env = { dataDir, files, turns: [], delivered: [], continuations: new Set(), t: T0 };
  env.h = new HandOffs({
    hasContinuation: (id) => env.continuations.has(id),
    dataDir, log: () => {}, pollMs: 1000000, now: () => env.t,
    startTurn: async (agent, message, extra) => {
      const turn = { agent, message, origin: extra.origin };
      turn.done = new Promise((res) => { turn.finish = res; });
      env.turns.push(turn);
      return { done: turn.done };
    },
    deliver: async (agent, message, meta) => { env.delivered.push({ agent, message, meta }); },
    filesFolderFor: (a) => path.join(files, a),
    ...over,
  });
  return env;
}
const mk = (env, extra = {}) => env.h.create({ caller: 'agent-a', target: 'agent-b', topic: 'Big Job', brief: 'Do the thing', ...extra });
const DM = ['The tests pass', 'The docs are updated.', 'Nothing else changed'];
const DESIGN = { folder: '/files/projects/x/design', before: { 'overview.md': 'aa', 'current.md': null } };

test('without doneMeans or design the messages and the record are as before', async () => {
  const env = setup();
  const v = await mk(env);
  const r = env.h.get(v.id);
  assert.ok(!('doneMeans' in r) && !('design' in r));
  assert.ok(!('doneMeans' in v));
  assert.ok(!/Done means|design record/i.test(framingMessage(r)));
  assert.ok(!/Done means|design record/i.test(resumeMessage({ ...r, resumeWhy: 'restart', resumes: 1 })));
  assert.ok(!fs.readFileSync(path.join(r.folder, 'brief.md'), 'utf8').includes('## Done means'));
});

test('framing: done means and the design record, after the brief and notes, before "Treat the brief"', async () => {
  const env = setup();
  const v = await mk(env, { doneMeans: DM, design: DESIGN });
  const r = env.h.get(v.id);
  assert.deepEqual(r.doneMeans, DM);
  assert.equal(r.design.folder, DESIGN.folder);
  assert.deepEqual(r.design.before, DESIGN.before);
  const lines = framingMessage(r).split('\n');
  const at = (s) => lines.findIndex((l) => l.startsWith(s));
  assert.ok(at('Brief:') < at('Done means:') && at('Done means:') < at("This project's design record is in") && at("This project's design record is in") < at('Treat the brief'));
  assert.ok(lines.includes('1. The tests pass') && lines.includes('3. Nothing else changed'));
  assert.ok(lines.includes('Check your work against each one before you end. End your final report with one line per condition: "1. met: how you checked it" or "1. not met: what is missing". If you did not check one, it is not met.'));
  assert.ok(lines.includes(`This project's design record is in ${DESIGN.folder} (overview.md, current.md, decisions.md, changes.md). Read overview.md and decisions.md before you start, and current.md when you change how something works.`));
  assert.ok(lines.includes(`Before you end, update the files your work changed: each decision with its reason, how things work now, and one line in changes.md. Name the files you updated in your final report. If you can't open that folder, say so and list what should be recorded; "agent-a" writes it in.`));
  const brief = fs.readFileSync(path.join(r.folder, 'brief.md'), 'utf8');
  assert.ok(brief.endsWith('\n## Done means\n\n1. The tests pass\n2. The docs are updated.\n3. Nothing else changed\n'));
});

test('empty doneMeans and a design without a folder are not stored', async () => {
  const env = setup();
  const v = await mk(env, { doneMeans: [], design: {} });
  const r = env.h.get(v.id);
  assert.ok(!('doneMeans' in r) && !('design' in r));
});

test('linked framing: the done means lines and the design line without the folder', async () => {
  const env = setup();
  const v = await mk(env, { doneMeans: DM, design: DESIGN, linked: { linkId: 'l1', slug: 'x', peer: 'peer' }, linkedPerson: { broken: true } });
  const msg = framingMessage(env.h.get(v.id));
  assert.match(msg, /Done means:\n1\. The tests pass/);
  assert.ok(msg.includes("This work belongs to a project with a design record you can't open from there. In your report, list each decision that should be recorded, with its reason."));
  assert.ok(!msg.includes(DESIGN.folder));
  assert.ok(msg.indexOf('Done means:') < msg.indexOf('Treat the brief'));
});

test('resume: the same lines, before "Continue from STATUS.md"', async () => {
  const env = setup();
  const v = await mk(env, { doneMeans: DM, design: DESIGN });
  const msg = resumeMessage({ ...env.h.get(v.id), resumeWhy: 'restart', resumes: 1 });
  const i = msg.indexOf('Done means:'), j = msg.indexOf("This project's design record is in"), k = msg.indexOf('Continue from STATUS.md');
  assert.ok(i > 0 && j > i && k > j);
});

async function finish(env, v, texts) {
  await env.h.tick();
  env.turns[0].finish(texts[0]);
  await flush(); await flush();
  await env.h.tick();
  return env.h.get(v.id);
}

test('report: the done means line (later replies answer too) and the design line sit between the report line and the status', async () => {
  let asked = 0;
  const env = setup({ designAfter: () => { asked++; return { changed: ['decisions.md', 'changes.md'] }; } });
  const v = await mk(env, { doneMeans: DM, design: DESIGN });
  const r = await finish(env, v, ['1. met: ran them\n2. not met: docs missing']);
  assert.equal(r.report.state, 'delivered');
  assert.equal(asked, 1);
  assert.deepEqual(r.design.changed, ['decisions.md', 'changes.md']);
  const lines = reportMessage(r).split('\n');
  const first = lines.findIndex((l) => l.startsWith('[Hand-off finished]'));
  assert.ok(lines[first + 1].startsWith('Done means, by agent "agent-b"\'s own account: 1 of 3 met.'), lines[first + 1]);
  assert.ok(lines[first + 1].includes(' Not met: 2. The docs are updated. Not answered'));
  assert.ok(lines[first + 1].includes(' Not answered: 3. Nothing else changed.'));
  assert.equal(lines[first + 2], `Design record: decisions.md, changes.md changed during this hand-off (${DESIGN.folder}).`);
  assert.ok(lines[first + 3].startsWith('Status: '));
});

// The answers are read from the whole reply at each turn's end, not from the cut report: r.doneAnswers holds them.
test('answers are read from the whole reply: a long report past the cut still counts 1 of 2 met', async () => {
  const env = setup();
  const v = await mk(env, { doneMeans: DM });
  const long = 'Body of the report. '.repeat(900);   // longer than the cut (RESULT_CHARS)
  assert.ok(long.length > 12000);
  const reply = `${long}\n1. met: x\n2. not met: y`;
  assert.ok(reply.length > 12000);
  const r = await finish(env, v, [reply]);
  assert.equal(r.state, 'done');
  assert.ok(!r.result.endsWith('2. not met: y'), 'the stored report is cut before the answers');
  assert.deepEqual(r.doneAnswers, { 1: true, 2: false });
  assert.match(reportMessage(r), /Done means, by agent "agent-b"'s own account: 1 of 3 met\./);
});

test('answers from an earlier turn survive a later short reply without answers', async () => {
  const env = setup();
  const v = await mk(env, { doneMeans: DM });
  await env.h.tick();
  env.continuations.add(v.id);
  env.turns[0].finish('1. met: ran them\n2. not met: docs missing');
  await flush(); await flush();
  let r = env.h.get(v.id);
  assert.equal(r.state, 'waiting');
  assert.deepEqual(r.doneAnswers, { 1: true, 2: false });
  env.h.turnStarted(v.id);
  env.continuations.delete(v.id);
  env.h.turnEnded(v.id, 'The throwaway test server shut itself off.');   // no answers in this reply
  r = env.h.get(v.id);
  assert.equal(r.state, 'done');
  assert.deepEqual(r.doneAnswers, { 1: true, 2: false });
  await env.h.tick();
  assert.equal(env.delivered.length, 1);
  assert.match(reportMessage(r), /Done means, by agent "agent-b"'s own account: 1 of 3 met\./);
  assert.match(reportMessage(r), / Not met: 2\. The docs are updated\./);
});

test('a later answer replaces the earlier one for the same number', async () => {
  const env = setup();
  const v = await mk(env, { doneMeans: DM });
  await env.h.tick();
  env.continuations.add(v.id);
  env.turns[0].finish('1. not met: docs missing');
  await flush(); await flush();
  let r = env.h.get(v.id);
  assert.equal(r.state, 'waiting');
  assert.deepEqual(r.doneAnswers, { 1: false });
  env.h.turnStarted(v.id);
  env.continuations.delete(v.id);
  env.h.turnEnded(v.id, 'The docs are updated now.\n1. met: rewrote them');
  r = env.h.get(v.id);
  assert.equal(r.state, 'done');
  assert.deepEqual(r.doneAnswers, { 1: true });
  await env.h.tick();
  assert.equal(env.delivered.length, 1);
  assert.match(reportMessage(r), /Done means, by agent "agent-b"'s own account: 1 of 3 met\./);
  assert.ok(!/ Not met: /.test(reportMessage(r)));
});

test('report: replies after the report can answer a condition; unchanged design says so', () => {
  const r = {
    id: 'ho-00000001', caller: 'agent-a', target: 'agent-b', topic: 'T', turns: 2, folder: '/f', state: 'done',
    doneMeans: ['One', 'Two'], design: { folder: '/d', before: null, changed: [] },
    result: '1. met: ok', resultTurn: 1, resultLater: [{ turn: 2, text: '2. met: also ok' }], report: { kind: 'finished' },
  };
  const lines = reportMessage(r).split('\n');
  assert.equal(lines[1], 'Done means, by agent "agent-b"\'s own account: 2 of 2 met.');
  assert.equal(lines[2], 'Design record: not changed during this hand-off (/d).');
  // no design.changed: no design line; other kinds: neither line
  const noLine = reportMessage({ ...r, design: { folder: '/d', before: null } }).split('\n');
  assert.ok(!noLine.some((l) => l.startsWith('Design record')));
  const failed = reportMessage({ ...r, report: { kind: 'failed' }, error: 'boom' });
  assert.ok(!/Done means|Design record/.test(failed));
});

test('designAfter throwing, returning null or a promise never stops or delays the report', async () => {
  for (const after of [() => { throw new Error('x'); }, () => null, () => Promise.reject(new Error('later')), () => ({ changed: 'no' })]) {
    const env = setup({ designAfter: after });
    const v = await mk(env, { doneMeans: ['One'], design: DESIGN });
    const r = await finish(env, v, ['1. met']);
    assert.equal(r.report.state, 'delivered');
    assert.equal(env.delivered.length, 1);
    assert.ok(!('changed' in r.design));
    assert.ok(!/Design record:/.test(env.delivered[0].message));
    assert.match(env.delivered[0].message, /Done means, by agent "agent-b"'s own account: 1 of 1 met\./);
  }
});

test('designAfter is asked only for a finished hand-off of a record with a design', async () => {
  let asked = 0;
  const env = setup({ designAfter: () => { asked++; return { changed: [] }; } });
  const v = await mk(env);   // no design
  await finish(env, v, ['done']);
  assert.equal(asked, 0);
  const env2 = setup({ designAfter: () => { asked++; return { changed: [] }; } });
  const v2 = await mk(env2, { design: DESIGN });
  await env2.h.tick();
  env2.h.cancel({ caller: 'agent-a', id: v2.id });
  await env2.h.tick();
  assert.equal(asked, 0);
});

test('view: doneMeans { total, met } with met null until done; records without it are unchanged; openFor', async () => {
  const env = setup();
  const plain = await mk(env, { topic: 'Plain job' });
  assert.ok(!('doneMeans' in plain));
  const v = await mk(env, { topic: 'Counted job', doneMeans: ['One', 'Two'], project: 'pj-0123abcd' });
  assert.deepEqual(v.doneMeans, { total: 2, met: null });
  assert.deepEqual(env.h.openFor('agent-a').map((o) => [o.target, o.topic, o.project]).sort(), [['agent-b', 'Counted job', 'pj-0123abcd'], ['agent-b', 'Plain job', null]]);
  assert.deepEqual(env.h.openFor('agent-b'), []);
  env.h.get(v.id).state = 'done';
  env.h.get(v.id).result = '1. met: x\n2. not met: y';
  assert.deepEqual(env.h.view(env.h.get(v.id)).doneMeans, { total: 2, met: 1 });
});

// ── hand_off and hand_off_list ───────────────────────────────────────────────────────────────────────

function toolEnv(over = {}) {
  const created = [];
  const open = over.open || [];
  const runner = {
    create: async (o) => { created.push(o); return { id: 'ho-00000001', target: o.target, topic: o.topic, folder: '/f/job', state: 'queued' }; },
    openFor: () => open,
    ...(over.runner || {}),
  };
  const deps = {
    runner, mayTarget: async () => true, member: false,
    project: () => ({ project: 'pj-0123abcd' }),
    ...(over.deps || {}),
  };
  return { created, runner, deps };
}
const call = (e, args) => handOffTools.runTool('hand_off', { agent: 'agent-b', topic: 'Fix the login page', brief: 'Fix it.', ...args }, 'agent-a', e.deps);
const ON = () => ({ doneMeans: true, design: true });

test('tool params: done_means and design are advertised only while their change is on', () => {
  const spec = handOffTools.TOOL_SPECS.find((s) => s.name === 'hand_off');
  const keys = Object.keys(spec.params);
  assert.deepEqual(keys.slice(keys.indexOf('brief'), keys.indexOf('brief') + 3), ['brief', 'done_means', 'design']);
  for (const k of ['done_means', 'design']) assert.ok(spec.params[k].optional === true);
  const names = () => Object.keys(handOffTools.jsonSchema(spec).properties);
  assert.ok(!names().includes('done_means') && !names().includes('design'));
  flags['hand-off-done-means'] = true;
  assert.ok(names().includes('done_means') && !names().includes('design'));
  flags['design-records'] = true;
  assert.ok(names().includes('design'));
  const z = require('zod').z || require('zod');
  assert.ok('done_means' in handOffTools.zodShape(spec, z) && 'design' in handOffTools.zodShape(spec, z));
  assert.ok('design' in handOffTools.jsonSchema(projectToolLib.SPEC).properties);
  flags['design-records'] = false; flags['hand-off-done-means'] = false;
  assert.ok(!('design' in handOffTools.jsonSchema(projectToolLib.SPEC).properties));
});

test('hand_off with a switch off: the arguments are ignored and the text is byte for byte the same', async () => {
  const plain = toolEnv();
  const base = await call(plain, {});
  const args = { done_means: '1. one\n2. two', design: '/some/folder' };
  for (const features of [undefined, () => ({}), () => ({ doneMeans: false, design: false }), () => { throw new Error('x'); }]) {
    const e = toolEnv({ deps: { design: { ensure: async () => { throw new Error('never'); }, before: () => { throw new Error('never'); } }, ...(features ? { features } : {}) } });
    assert.equal(await call(e, args), base);
    assert.ok(!('doneMeans' in e.created[0]) && !('design' in e.created[0]));
    assert.deepEqual(e.created[0], plain.created[0]);
  }
  assert.ok(!/done_means|Already open|design/i.test(base));
});

test('hand_off with done means on: conditions passed on, a missing list gets the hint, a limit error is the answer and nothing is created', async () => {
  const e = toolEnv({ deps: { features: () => ({ doneMeans: true, design: false }) } });
  const out = await call(e, { done_means: '- Tests pass\n2) Docs updated' });
  assert.deepEqual(e.created[0].doneMeans, ['Tests pass', 'Docs updated']);
  assert.ok(!out.includes('No done_means given'));
  const none = await call(e, {});
  assert.ok(!('doneMeans' in e.created[1]));
  assert.ok(none.endsWith('No done_means given: next time list what finished looks like, one condition per line, so the report can be checked against it.'));
  const n = e.created.length;
  assert.equal(await call(e, { done_means: Array.from({ length: 11 }, (_, i) => `c${i}`).join('\n') }), 'Give at most 10 done_means conditions, one per line.');
  assert.equal(await call(e, { done_means: 'x'.repeat(301) }), 'Keep each done_means condition to at most 300 characters.');
  assert.equal(e.created.length, n);
});

test('hand_off with done means on: a similar open hand-off is named, looked up before the new one exists', async () => {
  let asked = null;
  const e = toolEnv({ open: [{ id: 'ho-0000abcd', target: 'agent-b', topic: 'Fix the login page now', project: 'pj-0123abcd' }], runner: {} });
  e.runner.openFor = (c) => { asked = c; return [{ id: 'ho-0000abcd', target: 'agent-b', topic: 'Fix the login page now', project: 'pj-0123abcd' }]; };
  e.deps.features = () => ({ doneMeans: true, design: false });
  const out = await call(e, { done_means: 'It works' });
  assert.equal(asked, 'agent-a');
  assert.ok(out.endsWith('Already open: ho-0000abcd to agent-b, "Fix the login page now", looks like the same work. If it is, cancel one with hand_off_cancel, or send what is new with hand_off_note.'));
  // the one it continues is skipped
  const out2 = await call(e, { done_means: 'It works', continues: 'ho-0000abcd' });
  assert.ok(!out2.includes('Already open'));
  // a runner without openFor never stops the hand-off
  delete e.runner.openFor;
  assert.match(await call(e, { done_means: 'It works' }), /^Handed off to agent-b/);
});

test('hand_off with design on: ensure before create, the result lines, and failures never stop it', async () => {
  const seen = [];
  const answers = [];
  const e = toolEnv({ deps: {
    features: ON,
    design: {
      ensure: async (id, o) => { seen.push([id, o]); const a = answers.shift(); if (a instanceof Error) throw a; return a; },
      before: () => ({ 'overview.md': 'h' }),
    },
  } });
  const F = '/files/projects/x/design';
  answers.push({ folder: F, isNew: true, blank: true, custom: false, missing: [] });
  let out = await call(e, { design: '  ', done_means: 'One' });
  assert.deepEqual(seen[0], ['pj-0123abcd', { agent: 'agent-a', design: '  ' }]);
  assert.deepEqual(e.created[0].design, { folder: F, before: { 'overview.md': 'h' } });
  assert.ok(out.includes(`This project's design record is ${F}. It is new: fill in overview.md, and add decisions as they are made.`));
  answers.push({ folder: F, isNew: false, blank: true, custom: false, missing: [] });
  assert.ok((await call(e, { done_means: 'One' })).includes(`The project's design record in ${F} is still empty: fill in overview.md.`));
  answers.push({ folder: '/repo/design', isNew: true, blank: false, custom: true, missing: ['decisions.md'] });
  assert.ok((await call(e, { done_means: 'One' })).includes('Design record: /repo/design. It has no decisions.md yet; add it.'));
  answers.push({ folder: '/repo/design', isNew: false, blank: false, custom: true, missing: ['current.md', 'changes.md'] });
  assert.ok((await call(e, { done_means: 'One' })).includes('It has no current.md, changes.md yet; add them.'));
  answers.push({ folder: F, isNew: false, blank: false, custom: false, missing: [] });
  const quiet = await call(e, { done_means: 'One' });
  assert.ok(!/design record/i.test(quiet));
  answers.push({ none: true });
  const n = e.created.length;
  assert.ok(!('design' in e.created[n - 1]) || true);
  await call(e, { design: 'none', done_means: 'One' });
  assert.ok(!('design' in e.created[e.created.length - 1]));
  answers.push({ error: 'The design folder /x does not exist.' });
  out = await call(e, { design: '/x', done_means: 'One' });
  assert.ok(!('design' in e.created[e.created.length - 1]));
  assert.ok(out.includes('Design record: The design folder /x does not exist.'));
  answers.push(new Error('boom'));
  out = await call(e, { done_means: 'One' });
  assert.match(out, /^Handed off to agent-b/);
  assert.ok(!('design' in e.created[e.created.length - 1]) && !out.includes('boom'));
  // before throwing: the hand-off starts, with no baseline
  e.deps.design.before = () => { throw new Error('x'); };
  answers.push({ folder: F, isNew: false, blank: false, custom: false, missing: [] });
  assert.match(await call(e, { done_means: 'One' }), /^Handed off/);
  assert.deepEqual(e.created[e.created.length - 1].design, { folder: F, before: null });
});

test('hand_off with design on: a template that could not be written is named, the hand-off starts, the next one uses the same folder', async () => {
  const { execFile } = require('node:child_process');
  const dir = tmp(), filesDir = tmp();
  const pre = path.join(dir, 'preload.js');
  fs.writeFileSync(pre, `const fs = require('fs'); const open = fs.openSync;
    fs.openSync = function (p, ...r) { if (p === 'decisions.md') fs.writeFileSync('decisions.md', 'MINE'); return open.call(this, p, ...r); };`);
  const runFolder = (req) => new Promise((resolve) => {
    const c = execFile(process.execPath, ['-r', pre, path.join(ISO.lib, 'hand-off-folder.js')], { env: {} }, (err, out) => resolve(JSON.parse(String(out))));
    c.stdin.end(JSON.stringify(req));
  });
  const store = projectsLib.createProjects({ file: path.join(dir, 'projects.json'), log: () => {} });
  const pj = store.create({ title: 'Big Job', lead: 'agent-a' });
  const recs = L('design-record').createDesignRecords({ store, filesFolderFor: () => filesDir, mayUsePath: () => true, runFolder, log: () => {} });
  const e = toolEnv({ deps: { features: ON, design: recs, project: () => ({ project: pj.id }) } });
  const F = path.join(filesDir, 'projects', 'big-job', 'design');
  const out = await call(e, {});
  assert.match(out, /^Handed off to agent-b/);
  assert.equal(e.created.length, 1);
  assert.ok(out.includes(`Design record: ${F}. Your Maestro could not write decisions.md there; add it.`));
  assert.ok(!out.includes('It is new'));
  assert.equal(fs.readFileSync(path.join(F, 'decisions.md'), 'utf8'), 'MINE');
  assert.equal(e.created[0].design.folder, F);
  await call(e, {});
  assert.equal(e.created[1].design.folder, F);
  assert.deepEqual(fs.readdirSync(path.join(filesDir, 'projects')), ['big-job']);
});

test('hand_off with design on: no project, project none, or a switch off never asks for a record', async () => {
  let asked = 0;
  const design = { ensure: async () => { asked++; return null; }, before: () => null };
  for (const project of [() => null, () => ({ project: null }), () => ({ project: 'pj-0123abcd', noProject: true })]) {
    const e = toolEnv({ deps: { features: ON, design, project } });
    assert.match(await call(e, { done_means: 'One' }), /^Handed off/);
  }
  const off = toolEnv({ deps: { features: () => ({ doneMeans: true, design: false }), design } });
  await call(off, { done_means: 'One' });
  assert.equal(asked, 0);
});

test('hand_off to a linked agent also gets the extra lines', async () => {
  const e = toolEnv({ deps: { features: ON, linked: async () => ({ linkId: 'l1', slug: 's', peer: 'peer', person: {}, display: 'Agent B' }), design: { ensure: async () => ({ folder: '/d', isNew: true, blank: true, custom: false, missing: [] }), before: () => null } } });
  const out = await call(e, {});
  assert.match(out, /^Handed off to Agent B on peer/);
  assert.ok(out.includes("This project's design record is /d."));
  assert.ok(out.endsWith('so the report can be checked against it.'));
});

test('hand_off_list: a done hand-off with conditions shows how many are met by its own account', async () => {
  const rows = [
    { id: 'ho-00000001', target: 'agent-b', topic: 'T', state: 'done', turns: 2, doneMeans: { total: 4, met: 3 }, queuedNotes: 1 },
    { id: 'ho-00000002', target: 'agent-b', topic: 'U', state: 'running', turns: 1, doneMeans: { total: 4, met: null } },
    { id: 'ho-00000003', target: 'agent-b', topic: 'V', state: 'done', turns: 1 },
  ];
  const out = await handOffTools.runTool('hand_off_list', {}, 'agent-a', { runner: { listShown: async () => rows } });
  const lines = out.split('\n').filter((l) => l.startsWith('ho-'));
  assert.equal(lines[0], 'ho-00000001 to agent-b: "T", done, 2 steps so far, 3 of 4 conditions met by its own account, 1 note waiting.');
  assert.equal(lines[1], 'ho-00000002 to agent-b: "U", running, 1 step so far.');
  assert.equal(lines[2], 'ho-00000003 to agent-b: "V", done, 1 step so far.');
});

// ── sdk-chat ─────────────────────────────────────────────────────────────────────────────────────────

test('sdk-chat: projectGuidanceFor adds the design section on its own switch, independent of project-titles', () => {
  const g = (t, d) => { flags['project-titles'] = t; flags['design-records'] = d; return sdk.projectGuidanceFor('agent-a', 0); };
  assert.equal(g(false, false), '');
  assert.equal(g(true, false), projectToolLib.GUIDANCE);
  assert.equal(g(false, true), projectToolLib.GUIDANCE_DESIGN);
  assert.equal(g(true, true), projectToolLib.GUIDANCE + projectToolLib.GUIDANCE_DESIGN);
  assert.equal(sdk.projectGuidanceFor('agent-a', 1), '', 'not offered where hand_off is not');
  assert.equal(sdk.projectGuidanceFor('agent-b', 0), '', 'nor to a worker');
  flags['project-titles'] = false; flags['design-records'] = false;
});

test('sdk-chat: no other place lists the project section headings', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(!src.includes('## PROJECTS') && !src.includes('## DESIGN RECORDS'));
  assert.equal((src.match(/projectToolLib\.GUIDANCE_DESIGN/g) || []).length, 1);
});

test('sdk-chat: the runner is given designAfter and the same Files folder function as the design records', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /filesFolderFor: handOffFilesFolderFor,/);
  assert.match(src, /designAfter: \(r\) => \(r && r\.project && r\.design \? getDesignRecords\(\)\.after\(r\.project, r\.design\.before\) : null\),/);
  assert.match(src, /filesFolderFor: handOffFilesFolderFor,\n\s+mayUsePath: designMayUsePath,/);
  assert.match(src, /features: \(\) => \(\{ doneMeans: behaviourOn\('hand-off-done-means'\), design: behaviourOn\('design-records'\) \}\),/);
});

const store = projectsLib.getProjects();
const runProject = (args) => sdk.runProjectTool(args, 'agent-a', 0);

test('sdk-chat: the project tool names the design record only with design-records on', async () => {
  const folder = fs.realpathSync(tmp());
  const p = store.create({ title: 'Wiring project', lead: 'agent-a' });
  flags['design-records'] = false;
  const off = await runProject({ project: p.id, summary: 'One line.', design: folder });
  assert.equal(off, `Project ${p.id} ("Wiring project"): set summary.`);
  assert.equal(store.get(p.id).design, null);
  flags['design-records'] = true;
  const on = await runProject({ project: p.id, summary: 'Another line.', design: folder });
  assert.equal(on, `Project ${p.id} ("Wiring project"): set summary. Design record: ${folder}.`);
  assert.equal(store.get(p.id).design.folder, folder);
  // a call with only design works; a path that is not there is a plain sentence
  assert.equal(await runProject({ project: p.id, design: folder }), `Project ${p.id} ("Wiring project"): nothing else to set. Design record: ${folder}.`);
  assert.match(await runProject({ project: p.id, design: path.join(folder, 'missing') }), /Design record: The design folder .* does not exist\.$/);
  // none after a record that has not changed
  const q = store.create({ title: 'One-off', lead: 'agent-a' });
  assert.equal(await runProject({ project: q.id, summary: 'Quick.', design: 'none' }), `Project ${q.id} ("One-off"): set summary. No design record is kept for this project.`);
  assert.deepEqual(store.get(q.id).design, { none: true });
  // an unknown project: the plain answer
  assert.equal(await runProject({ project: 'pj-ffffffff', design: folder }), 'No project pj-ffffffff.');
  flags['design-records'] = false;
});

test('sdk-chat: a done project gets the one reminder when its design record has not changed', async () => {
  const folder = fs.realpathSync(tmp());
  for (const f of ['overview.md', 'current.md', 'decisions.md', 'changes.md']) fs.writeFileSync(path.join(folder, f), `# ${f}\n`);
  const p = store.create({ title: 'Reminder project', lead: 'agent-a' });
  flags['design-records'] = true;
  await runProject({ project: p.id, summary: 'Start.', design: folder });
  const first = await runProject({ project: p.id, result: 'It is finished.' });
  assert.ok(first.startsWith(`Project ${p.id} ("Reminder project"): set result, state done.`));
  assert.ok(first.endsWith(` Its design record in ${folder} has not changed. If this work settled a decision or changed how something works, record it there now (decisions.md, current.md) and add a line to changes.md. This is the only reminder.`));
  const second = await runProject({ project: p.id, result: 'Still finished.' });
  assert.equal(second, `Project ${p.id} ("Reminder project"): set result, state done.`);
  flags['design-records'] = false;
  const off = store.create({ title: 'Reminder off', lead: 'agent-a' });
  assert.equal(await runProject({ project: off.id, result: 'Done.' }), `Project ${off.id} ("Reminder off"): set result, state done.`);
});

test('sdk-chat: hand_off through the real wiring passes the design and done means on, nothing off', async () => {
  const folder = fs.realpathSync(tmp());
  const p = store.create({ title: 'Hand-off wiring', lead: 'agent-a' });
  const runner = X.getHandOffRunner();
  const created = [];
  runner.create = async (o) => { created.push(o); return { id: 'ho-00000009', target: o.target, topic: o.topic, folder: '/f', state: 'queued' }; };
  const args = { agent: 'agent-b', topic: 'Wire the thing up', brief: 'Do it.', project: p.id, summary: 'Wire it.' };
  flags['design-records'] = false; flags['hand-off-done-means'] = false;
  const offText = await X.runHandOffTool('hand_off', { ...args, done_means: 'One', design: folder }, 'agent-a', 0);
  assert.ok(!('doneMeans' in created[0]) && !('design' in created[0]));
  assert.equal(store.get(p.id).design, null);
  assert.equal(offText, await X.runHandOffTool('hand_off', args, 'agent-a', 0));
  flags['design-records'] = true; flags['hand-off-done-means'] = true;
  const onText = await X.runHandOffTool('hand_off', { ...args, done_means: 'One\nTwo', design: folder }, 'agent-a', 0);
  const last = created[created.length - 1];
  assert.deepEqual(last.doneMeans, ['One', 'Two']);
  assert.equal(last.design.folder, folder);
  assert.equal(store.get(p.id).design.folder, folder);
  assert.ok(onText.includes(`Design record: ${folder}.`) || onText.includes(folder), onText);
  flags['design-records'] = false; flags['hand-off-done-means'] = false;
});
