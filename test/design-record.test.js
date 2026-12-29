'use strict';
// lib/design-record.js, the 'design' op of lib/hand-off-folder.js, the design field of lib/projects.js and lib/project-tool.js.
// Temp folders and injected deps only (the install's data/ folder is never read).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { run } = require('../lib/hand-off-folder');
const dr = require('../lib/design-record');
const projectsLib = require('../lib/projects');
const projectTool = require('../lib/project-tool');
const handOffTools = require('../lib/hand-off-tools');
const bc = require('../lib/behaviour-changes');

const temps = [];
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'design-rec-')));
  temps.push(d);
  return d;
}
test.after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

const DAY = 24 * 60 * 60 * 1000;
function setup({ files = true, may = () => true } = {}) {
  const root = tmp();
  const filesDir = path.join(root, 'files-a');
  fs.mkdirSync(filesDir);
  let t = 1000000000000;
  const clock = () => t;
  const store = projectsLib.createProjects({ file: path.join(root, 'projects.json'), now: clock, log: () => {} });
  const recs = dr.createDesignRecords({
    store, filesFolderFor: (a) => (files && a === 'agent-a' ? filesDir : null), mayUsePath: (a, p) => may(a, p), now: clock, log: () => {},
  });
  return { root, filesDir, store, recs, clock, advance: (ms) => { t += ms; }, file: path.join(root, 'projects.json') };
}
const newProject = (s, extra = {}) => s.store.create({ title: 'Big Job', lead: 'agent-a', ...extra });

test('templates: four files with the title cleaned', () => {
  const t = dr.templates('A | `B`\n<c>\u0001 d');
  assert.deepEqual(Object.keys(t), dr.FILES);
  assert.ok(t['overview.md'].startsWith('# Overview: A B c d\n'));
  for (const h of ['## Purpose', '## Parts', '## Where things are', '## How to build and test it']) assert.ok(t['overview.md'].includes(h));
  assert.ok(t['current.md'].startsWith('# How it works now: A B c d\n'));
  assert.ok(/observed/.test(t['current.md']) && /intended/.test(t['current.md']));
  assert.ok(t['decisions.md'].includes('| No. | Date | Decided by | Decision | Reason | Options turned down | Status | Replaced by |'));
  assert.ok(t['decisions.md'].startsWith('# Decisions: A B c d\n'));
  assert.ok(t['changes.md'].includes('| Date | Change | Result | Hand-off |'));
  assert.ok(t['changes.md'].startsWith('# Changes: A B c d\n'));
  assert.ok(dr.templates('')['overview.md'].startsWith('# Overview: Untitled'));
});

test('folder op design: makes the four files, picks slug-2 when taken', async () => {
  const base = tmp();
  const files = dr.templates('X');
  const a = await run({ op: 'design', base, slug: 'big-job', files });
  assert.deepEqual(a, { ok: true, name: 'big-job' });
  for (const f of dr.FILES) assert.equal(fs.readFileSync(path.join(base, 'projects', 'big-job', 'design', f), 'utf8'), files[f]);
  const b = await run({ op: 'design', base, slug: 'big-job', files });
  assert.deepEqual(b, { ok: true, name: 'big-job-2' });
  assert.deepEqual(fs.readdirSync(path.join(base, 'projects')).sort(), ['big-job', 'big-job-2']);
  assert.equal(fs.statSync(path.join(base, 'projects', 'big-job', 'design', 'overview.md')).mode & 0o777, 0o644);
});

test('folder op design: refuses a linked projects folder and a file name outside the four', async () => {
  const base = tmp();
  const outside = tmp();
  fs.symlinkSync(outside, path.join(base, 'projects'));
  const a = await run({ op: 'design', base, slug: 'x', files: dr.templates('X') });
  assert.equal(a.ok, false);
  assert.equal(a.code, 'not_plain');
  assert.deepEqual(fs.readdirSync(outside), []);
  const base2 = tmp();
  const b = await run({ op: 'design', base: base2, slug: 'x', files: { 'overview.md': 'a', 'notes.md': 'b' } });
  assert.equal(b.ok, false);
  assert.equal(b.code, 'not_plain');
  assert.equal(fs.existsSync(path.join(base2, 'projects')), false);
  const c = await run({ op: 'design', base: base2, slug: '../x', files: dr.templates('X') });
  assert.equal(c.ok, false);
  assert.deepEqual(fs.readdirSync(path.join(base2, 'projects')), []);   // nothing left behind by the refused slug
});

test('digests: a file gives a hash; a link, a hard link, a pipe and an oversized file give null; changedFiles', () => {
  const dir = tmp();
  const other = tmp();
  fs.writeFileSync(path.join(dir, 'overview.md'), 'one');
  fs.writeFileSync(path.join(other, 'secret.md'), 'secret');
  fs.symlinkSync(path.join(other, 'secret.md'), path.join(dir, 'current.md'));
  fs.writeFileSync(path.join(other, 'h.md'), 'hard');
  fs.linkSync(path.join(other, 'h.md'), path.join(dir, 'decisions.md'));
  execFileSync('mkfifo', [path.join(dir, 'changes.md')]);
  const d = dr.digests(dir);
  assert.match(d['overview.md'], /^[0-9a-f]{64}$/);
  assert.equal(d['current.md'], null);
  assert.equal(d['decisions.md'], null);
  assert.equal(d['changes.md'], null);
  const big = tmp();
  fs.writeFileSync(path.join(big, 'overview.md'), Buffer.alloc(dr.MAX_FILE + 1, 97));
  fs.writeFileSync(path.join(big, 'current.md'), Buffer.alloc(dr.MAX_FILE, 97));
  const db = dr.digests(big);
  assert.equal(db['overview.md'], null);
  assert.match(db['current.md'], /^[0-9a-f]{64}$/);
  assert.deepEqual(dr.digests(path.join(dir, 'nope')), { 'overview.md': null, 'current.md': null, 'decisions.md': null, 'changes.md': null });
  fs.writeFileSync(path.join(dir, 'overview.md'), 'two');
  const d2 = dr.digests(dir);
  assert.deepEqual(dr.changedFiles(d, d2), ['overview.md']);
  assert.deepEqual(dr.changedFiles(d2, { ...d2, 'overview.md': null }), []);   // disappeared: not changed
  assert.deepEqual(dr.changedFiles({ ...d, 'current.md': null }, { ...d, 'current.md': 'a'.repeat(64) }), ['current.md']);
});

test('ensure: a new project gets its folder in the Files folder; a second call returns the same folder', async () => {
  const s = setup();
  const p = newProject(s);
  const a = await s.recs.ensure(p.id, { agent: 'agent-a' });
  assert.equal(a.isNew, true);
  assert.equal(a.blank, true);
  assert.equal(a.custom, false);
  assert.deepEqual(a.missing, []);
  assert.equal(a.folder, path.join(s.filesDir, 'projects', 'big-job', 'design'));
  assert.ok(fs.existsSync(path.join(a.folder, 'decisions.md')));
  const stored = s.store.get(p.id).design;
  assert.equal(stored.folder, a.folder);
  assert.equal(stored.custom, false);
  assert.equal(stored.changedAt, null);
  assert.equal(stored.remindedAt, null);
  assert.deepEqual(stored.seed, stored.mark);
  const b = await s.recs.ensure(p.id, { agent: 'agent-a' });
  assert.equal(b.folder, a.folder);
  assert.equal(b.isNew, false);
  assert.equal(b.blank, true);
  assert.deepEqual(fs.readdirSync(path.join(s.filesDir, 'projects')), ['big-job']);
  assert.equal(await s.recs.ensure('pj-00000000', { agent: 'agent-a' }), null);
});

test('ensure: the lead\'s Files folder is used, not the caller\'s', async () => {
  const s = setup();
  const p = newProject(s);
  const a = await s.recs.ensure(p.id, { agent: 'agent-b' });
  assert.equal(a.folder, path.join(s.filesDir, 'projects', 'big-job', 'design'));
});

test('ensure: two calls at once make one folder', async () => {
  const s = setup();
  const p = newProject(s);
  const [a, b] = await Promise.all([s.recs.ensure(p.id, { agent: 'agent-a' }), s.recs.ensure(p.id, { agent: 'agent-a' })]);
  assert.equal(a.folder, b.folder);
  assert.deepEqual(fs.readdirSync(path.join(s.filesDir, 'projects')), ['big-job']);
});

test('ensure: "none" is stored; a changed record stays and says so', async () => {
  const s = setup();
  const p = newProject(s);
  assert.deepEqual(await s.recs.ensure(p.id, { agent: 'agent-a', design: 'none' }), { none: true });
  assert.deepEqual(s.store.get(p.id).design, { none: true });
  assert.deepEqual(await s.recs.ensure(p.id, { agent: 'agent-a' }), { none: true });   // used when design is empty
  const q = newProject(s, { title: 'Other' });
  const a = await s.recs.ensure(q.id, { agent: 'agent-a' });
  fs.appendFileSync(path.join(a.folder, 'decisions.md'), '| 1 | today | owner | go | reason | - | open | |\n');
  const r = await s.recs.ensure(q.id, { agent: 'agent-a', design: 'none' });
  assert.ok(r.error && /changed/.test(r.error));
  assert.equal(s.store.get(q.id).design.folder, a.folder);
  const blankP = newProject(s, { title: 'Third' });
  await s.recs.ensure(blankP.id, { agent: 'agent-a' });
  assert.deepEqual(await s.recs.ensure(blankP.id, { agent: 'agent-a', design: 'none' }), { none: true });   // an unchanged record may go
});

test('ensure: a custom path is taken as it is: allowed, refused, missing, relative', async () => {
  const seen = [];
  const s = setup({ may: (a, p) => { seen.push([a, p]); return !p.includes('private'); } });
  const repo = tmp();
  fs.mkdirSync(path.join(repo, 'design'));
  fs.writeFileSync(path.join(repo, 'design', 'overview.md'), 'mine');
  const link = path.join(tmp(), 'link');
  fs.symlinkSync(path.join(repo, 'design'), link);
  const p = newProject(s);
  const a = await s.recs.ensure(p.id, { agent: 'agent-a', design: link });
  assert.equal(a.folder, path.join(repo, 'design'));   // the real path
  assert.equal(a.custom, true);
  assert.equal(a.isNew, true);
  assert.equal(a.blank, false);   // a file was already there
  assert.deepEqual(a.missing, ['current.md', 'decisions.md', 'changes.md']);
  assert.deepEqual(fs.readdirSync(path.join(repo, 'design')), ['overview.md']);   // nothing written
  assert.deepEqual(seen, [['agent-a', path.join(repo, 'design')]]);
  const st = s.store.get(p.id).design;
  assert.equal(st.custom, true);
  assert.equal(st.changedAt, s.clock());
  // the same project again, no path: the stored one
  assert.equal((await s.recs.ensure(p.id, { agent: 'agent-a' })).folder, path.join(repo, 'design'));
  // refused
  const priv = path.join(tmp(), 'private');
  fs.mkdirSync(priv);
  const q = newProject(s, { title: 'Two' });
  const r1 = await s.recs.ensure(q.id, { agent: 'agent-a', design: priv });
  assert.ok(r1.error);
  assert.equal(s.store.get(q.id).design, null);
  // missing, relative, a file
  assert.ok((await s.recs.ensure(q.id, { agent: 'agent-a', design: path.join(repo, 'nope') })).error);
  assert.ok((await s.recs.ensure(q.id, { agent: 'agent-a', design: 'design/here' })).error);
  assert.ok((await s.recs.ensure(q.id, { agent: 'agent-a', design: path.join(repo, 'design', 'overview.md') })).error);
  assert.equal(s.store.get(q.id).design, null);
  // an empty folder is blank
  const empty = tmp();
  const e = await s.recs.ensure(q.id, { agent: 'agent-a', design: empty });
  assert.equal(e.blank, true);
  assert.equal(s.store.get(q.id).design.changedAt, null);
  assert.deepEqual(e.missing, dr.FILES);
});

test('ensure: no Files folder gives an error and nothing is stored', async () => {
  const s = setup({ files: false });
  const p = newProject(s);
  const r = await s.recs.ensure(p.id, { agent: 'agent-a' });
  assert.ok(r.error);
  assert.equal(s.store.get(p.id).design, null);
  const t = setup();
  const q = newProject(t);
  t.recs = dr.createDesignRecords({ store: t.store, filesFolderFor: () => path.join(t.root, 'does-not-exist'), mayUsePath: () => true, now: t.clock, log: () => {} });
  assert.ok((await t.recs.ensure(q.id, { agent: 'agent-a' })).error);
  assert.equal(t.store.get(q.id).design, null);
});

test('blank vs changed; before, after and changedAt', async () => {
  const s = setup();
  const p = newProject(s);
  const a = await s.recs.ensure(p.id, { agent: 'agent-a' });
  const before = s.recs.before(p.id);
  assert.equal(s.recs.before('pj-00000000'), null);
  assert.deepEqual(s.recs.after(p.id, before), { folder: a.folder, changed: [] });
  assert.equal(s.store.get(p.id).design.changedAt, null);
  s.advance(5000);
  fs.appendFileSync(path.join(a.folder, 'current.md'), 'observed: it works\n');
  const r = s.recs.after(p.id, before);
  assert.deepEqual(r, { folder: a.folder, changed: ['current.md'] });
  assert.equal(s.store.get(p.id).design.changedAt, s.clock());
  const again = await s.recs.ensure(p.id, { agent: 'agent-a' });
  assert.equal(again.blank, false);
  // seen by ensure alone: a change made between turns sets changedAt too
  const q = newProject(s, { title: 'Other' });
  const b = await s.recs.ensure(q.id, { agent: 'agent-a' });
  fs.appendFileSync(path.join(b.folder, 'changes.md'), '| today | x | ok | ho-1 |\n');
  assert.equal((await s.recs.ensure(q.id, { agent: 'agent-a' })).blank, false);
  assert.ok(s.store.get(q.id).design.changedAt);
});

test('reminder: once only, and not after a change', async () => {
  const s = setup();
  const p = newProject(s);
  const a = await s.recs.ensure(p.id, { agent: 'agent-a' });
  const text = s.recs.reminder(p.id);
  assert.equal(text, ` Its design record in ${a.folder} has not changed. If this work settled a decision or changed how something works, record it there now (decisions.md, current.md) and add a line to changes.md. This is the only reminder.`);
  assert.ok(s.store.get(p.id).design.remindedAt);
  assert.equal(s.recs.reminder(p.id), '');
  const q = newProject(s, { title: 'Other' });
  const b = await s.recs.ensure(q.id, { agent: 'agent-a' });
  fs.appendFileSync(path.join(b.folder, 'overview.md'), 'Purpose: x\n');
  assert.equal(s.recs.reminder(q.id), '');
  const d = s.store.get(q.id).design;
  assert.ok(d.changedAt);
  assert.notDeepEqual(d.mark, d.seed);
  assert.equal(s.recs.reminder(q.id), '');   // still none: the record changed
  assert.equal(s.recs.reminder('pj-00000000'), '');
  const n = newProject(s, { title: 'None' });
  await s.recs.ensure(n.id, { agent: 'agent-a', design: 'none' });
  assert.equal(s.recs.reminder(n.id), '');
});

test('projects: a design-only update keeps updatedAt; an invalid design refuses the whole update', async () => {
  const s = setup();
  const p = newProject(s);
  s.advance(10 * 1000);
  const a = await s.recs.ensure(p.id, { agent: 'agent-a' });
  assert.ok(a.folder);
  assert.equal(s.store.get(p.id).updatedAt, p.updatedAt);
  const u = s.store.update(p.id, { summary: 'x' });
  assert.equal(u.updatedAt, s.clock());
  s.advance(1000);
  assert.equal(s.store.update(p.id, { design: { none: true } }).updatedAt, u.updatedAt);
  s.advance(1000);
  assert.equal(s.store.update(p.id, {}).updatedAt, s.clock());   // as before
  const before = s.store.get(p.id);
  for (const bad of [{ none: false }, { folder: 'relative', at: 1, custom: false, seed: {}, mark: {}, changedAt: null, remindedAt: null }, 'x', 5, [], undefined,
    { folder: '/a', at: 1, custom: 'no', seed: {}, mark: {}, changedAt: null, remindedAt: null },
    { folder: '/a'.repeat(600), at: 1, custom: false, seed: {}, mark: {}, changedAt: null, remindedAt: null },
    { folder: '/a', at: 1, custom: false, seed: { 'overview.md': 'zz' }, mark: {}, changedAt: null, remindedAt: null }]) {
    assert.equal(s.store.update(p.id, { design: bad, summary: 'changed' }), null);
  }
  assert.deepEqual(s.store.get(p.id), before);
  assert.equal(s.store.create({ title: 'N' }).design, null);
  // an old record without the field reads as null
  const raw = JSON.parse(fs.readFileSync(s.file, 'utf8'));
  delete raw.projects[0].design;
  fs.writeFileSync(s.file, JSON.stringify(raw));
  const again = projectsLib.createProjects({ file: s.file, now: s.clock, log: () => {} });
  assert.equal(again.get(p.id).design, null);
});

test('load: a 31-day-old project is kept with a changed record, dropped with a blank record or none', async () => {
  const s = setup();
  const changed = newProject(s, { title: 'Changed' });
  const changedLater = newProject(s, { title: 'Changed later' });
  const blank = newProject(s, { title: 'Blank' });
  const none = newProject(s, { title: 'None' });
  const bare = newProject(s, { title: 'Bare' });
  const recs = {};
  for (const x of [changed, changedLater, blank]) recs[x.id] = await s.recs.ensure(x.id, { agent: 'agent-a' });
  await s.recs.ensure(none.id, { agent: 'agent-a', design: 'none' });
  fs.appendFileSync(path.join(recs[changed.id].folder, 'decisions.md'), 'row\n');
  s.recs.after(changed.id, s.recs.before(changed.id));   // sets changedAt
  assert.ok(s.store.get(changed.id).design.changedAt);
  fs.appendFileSync(path.join(recs[changedLater.id].folder, 'decisions.md'), 'row\n');   // changed on disk, not yet seen
  assert.equal(s.store.get(changedLater.id).design.changedAt, null);
  s.advance(31 * DAY);
  const again = projectsLib.createProjects({ file: s.file, now: s.clock, log: () => {} });
  assert.ok(again.has(changed.id));
  assert.ok(again.has(changedLater.id));
  assert.ok(again.get(changedLater.id).design.changedAt);   // set at load
  assert.equal(again.has(blank.id), false);
  assert.equal(again.has(none.id), false);
  assert.equal(again.has(bare.id), false);
  const saved = JSON.parse(fs.readFileSync(s.file, 'utf8')).projects.map((x) => x.id).sort();
  assert.deepEqual(saved, [changed.id, changedLater.id].sort());
  // and a young project is always kept
  const young = projectsLib.createProjects({ file: path.join(s.root, 'y.json'), now: s.clock, log: () => {} });
  const y = young.create({ title: 'Young' });
  assert.ok(projectsLib.createProjects({ file: path.join(s.root, 'y.json'), now: () => s.clock() + 29 * DAY, log: () => {} }).has(y.id));
});

// project tool
function toolDeps(s, id, extra = {}) {
  return { store: s.store, resolve: () => ({ project: id }), turnProject: () => id, turnPerson: () => null, turnId: 't1', etaAt: () => 1, now: s.clock, ...extra };
}
test('project tool: onProject and onDone; a call holding only design is not "nothing to set"', () => {
  const s = setup();
  const p = newProject(s);
  const calls = [];
  const deps = toolDeps(s, p.id, { onProject: (id) => calls.push(['project', id]), onDone: (id) => calls.push(['done', id]) });
  const r0 = projectTool.runTool({}, 'agent-a', deps);
  assert.match(r0, /nothing to set/);
  assert.deepEqual(calls, [['project', p.id]]);
  calls.length = 0;
  const r1 = projectTool.runTool({ design: 'none' }, 'agent-a', deps);
  assert.doesNotMatch(r1, /nothing to set/);
  assert.deepEqual(calls, [['project', p.id]]);
  assert.equal(s.store.get(p.id).design, null);   // not handled here
  calls.length = 0;
  projectTool.runTool({ state: 'working' }, 'agent-a', deps);
  assert.deepEqual(calls, [['project', p.id]]);
  calls.length = 0;
  projectTool.runTool({ result: 'finished' }, 'agent-a', deps);
  assert.deepEqual(calls, [['project', p.id], ['done', p.id]]);
  assert.equal(s.store.get(p.id).state, 'done');
  // refused: not allowed, so neither hook runs
  calls.length = 0;
  const other = newProject(s, { title: 'Other', lead: 'agent-b' });
  const r2 = projectTool.runTool({ project: other.id, state: 'done' }, 'agent-a', toolDeps(s, p.id, { onProject: (id) => calls.push(id), onDone: (id) => calls.push(id) }));
  assert.match(r2, /not yours/);
  assert.deepEqual(calls, []);
  // a hook that throws changes nothing; works without hooks
  assert.match(projectTool.runTool({ state: 'working' }, 'agent-a', toolDeps(s, p.id, { onProject: () => { throw new Error('x'); } })), /set state working/);
  assert.match(projectTool.runTool({ state: 'done' }, 'agent-a', toolDeps(s, p.id)), /set state done/);
});

test('project tool: design is hidden while its gate is off, shown while on; GUIDANCE_DESIGN', () => {
  const real = bc.isOn;
  let on = false;
  bc.isOn = (id, o) => (id === 'design-records' ? on : real(id, o));
  try {
    assert.equal(projectTool.SPEC.params.design.gate, 'design-records');
    assert.equal(projectTool.SPEC.params.design.optional, true);
    assert.equal('design' in handOffTools.jsonSchema(projectTool.SPEC).properties, false);
    const zod = require('zod');
    assert.equal('design' in handOffTools.zodShape(projectTool.SPEC, zod.z || zod), false);
    on = true;
    assert.equal('design' in handOffTools.jsonSchema(projectTool.SPEC).properties, true);
    assert.deepEqual(handOffTools.jsonSchema(projectTool.SPEC).required, []);
    assert.equal('design' in handOffTools.zodShape(projectTool.SPEC, zod.z || zod), true);
  } finally { bc.isOn = real; }
  assert.ok(projectTool.GUIDANCE_DESIGN.startsWith('\n\n## DESIGN RECORDS\n- A project\'s hand-offs share a design record'));
  assert.ok(projectTool.GUIDANCE_DESIGN.includes('give hand_off `design: "none"`'));
  assert.ok(!/hub/i.test(projectTool.GUIDANCE_DESIGN));
});

// ── a template write that fails (the real helper, run with a patched fs so one write fails for real) ──────────────
const { execFile } = require('child_process');
function failingRunner(dir) {
  const pre = path.join(dir, 'preload.js');
  fs.writeFileSync(pre, `
    const fs = require('fs');
    const open = fs.openSync, write = fs.writeSync;
    const bad = new Set();
    fs.openSync = function (p, fl, ...r) {
      if (p === 'decisions.md') { fs.writeFileSync('decisions.md', 'MINE'); }   // someone puts the file there meanwhile
      const fd = open.call(this, p, fl, ...r);
      if (p === 'changes.md') bad.add(fd);
      return fd;
    };
    fs.writeSync = function (fd, ...r) { if (bad.has(fd)) { const e = new Error('disk trouble'); e.code = 'EIO'; throw e; } return write.call(this, fd, ...r); };
  `);
  return (req) => new Promise((resolve) => {
    const c = execFile(process.execPath, ['-r', pre, require.resolve('../lib/hand-off-folder')], { env: {} }, (err, out) => resolve(JSON.parse(String(out))));
    c.stdin.end(JSON.stringify(req));
  });
}

test('folder op design: a file that can not be written is named, nothing is deleted, the other files stay', async () => {
  const dir = tmp();
  const base = tmp();
  const files = dr.templates('X');
  const a = await failingRunner(dir)({ op: 'design', base, slug: 'big-job', files });
  assert.deepEqual(a, { ok: true, name: 'big-job', failed: ['decisions.md', 'changes.md'] });
  const d = path.join(base, 'projects', 'big-job', 'design');
  assert.equal(fs.readFileSync(path.join(d, 'overview.md'), 'utf8'), files['overview.md']);
  assert.equal(fs.readFileSync(path.join(d, 'current.md'), 'utf8'), files['current.md']);
  assert.equal(fs.readFileSync(path.join(d, 'decisions.md'), 'utf8'), 'MINE', 'the file that was already there is untouched');
  assert.ok(fs.existsSync(path.join(d, 'changes.md')), 'the file that was begun is not removed');
});

test('ensure: a failed template write keeps the folder as the record, names the files, and the next call reuses it', async () => {
  const dir = tmp();
  const root = tmp();
  const filesDir = path.join(root, 'files-a');
  fs.mkdirSync(filesDir);
  const logs = [];
  const store = projectsLib.createProjects({ file: path.join(root, 'projects.json'), now: () => 1000000000000, log: () => {} });
  const recs = dr.createDesignRecords({ store, filesFolderFor: () => filesDir, mayUsePath: () => true, runFolder: failingRunner(dir), log: (...a) => logs.push(a.join(' ')) });
  const p = store.create({ title: 'Big Job', lead: 'agent-a' });
  const a = await recs.ensure(p.id, { agent: 'agent-a' });
  const folder = path.join(filesDir, 'projects', 'big-job', 'design');
  assert.deepEqual(a, { folder, isNew: true, blank: true, custom: false, missing: ['decisions.md', 'changes.md'], failed: ['decisions.md', 'changes.md'] });
  assert.equal(logs.length, 1);
  const d = store.get(p.id).design;
  assert.equal(d.folder, folder);
  assert.deepEqual(d.seed, dr.digests(folder));
  const b = await recs.ensure(p.id, { agent: 'agent-a' });
  assert.equal(b.folder, folder);
  assert.equal(b.isNew, false);
  assert.deepEqual(fs.readdirSync(path.join(filesDir, 'projects')), ['big-job']);
});

// ── ensure: calls for one project run one after the other, each with its own options ──────────────────────────────
test('ensure: plain then none at once on a blank record ends as none, and the second caller gets none', async () => {
  const s = setup();
  const p = newProject(s);
  const [a, b] = await Promise.all([s.recs.ensure(p.id, { agent: 'agent-a' }), s.recs.ensure(p.id, { agent: 'agent-a', design: 'none' })]);
  assert.equal(a.isNew, true);
  assert.deepEqual(b, { none: true });
  assert.deepEqual(s.store.get(p.id).design, { none: true });
});

test('ensure: none then plain at once: both get none and no folder is made', async () => {
  const s = setup();
  const p = newProject(s);
  const [a, b] = await Promise.all([s.recs.ensure(p.id, { agent: 'agent-a', design: 'none' }), s.recs.ensure(p.id, { agent: 'agent-a' })]);
  assert.deepEqual(a, { none: true });
  assert.deepEqual(b, { none: true });
  assert.ok(!fs.existsSync(path.join(s.filesDir, 'projects')));
});

test('ensure: a first call that fails does not break the second; projects do not wait for each other', async () => {
  const root = tmp();
  const filesDir = path.join(root, 'files-a');
  fs.mkdirSync(filesDir);
  const store = projectsLib.createProjects({ file: path.join(root, 'projects.json'), now: () => 1000000000000, log: () => {} });
  let calls = 0;
  const gates = {};
  const recs = dr.createDesignRecords({ store, filesFolderFor: () => filesDir, mayUsePath: () => true, log: () => {},
    runFolder: async (req) => {
      calls++;
      if (calls === 1) throw new Error('helper died');
      if (req.slug === 'slow') await new Promise((r) => { gates.slow = r; });
      return require('../lib/hand-off-folder').run(req);
    } });
  const p = store.create({ title: 'Big Job', lead: 'agent-a' });
  const [a, b] = await Promise.all([recs.ensure(p.id, { agent: 'agent-a' }), recs.ensure(p.id, { agent: 'agent-a' })]);
  assert.deepEqual(a, { error: 'The design record could not be made.' });
  assert.equal(b.isNew, true);
  assert.ok(b.folder);
  // two projects: the slow one does not hold the other back
  const slow = store.create({ title: 'Slow', lead: 'agent-a' });
  const fast = store.create({ title: 'Fast', lead: 'agent-a' });
  const ps = recs.ensure(slow.id, { agent: 'agent-a' });
  const pf = await recs.ensure(fast.id, { agent: 'agent-a' });
  assert.equal(pf.isNew, true);
  await new Promise((r) => setImmediate(r));
  gates.slow();
  assert.equal((await ps).isNew, true);
});

test('ensure: two plain calls at once still make one folder; later calls leave nothing queued', async () => {
  const s = setup();
  const p = newProject(s);
  const rs = await Promise.all([1, 2, 3].map(() => s.recs.ensure(p.id, { agent: 'agent-a' })));
  assert.equal(rs.filter((r) => r.isNew).length, 1);
  assert.equal(new Set(rs.map((r) => r.folder)).size, 1);
  assert.deepEqual(fs.readdirSync(path.join(s.filesDir, 'projects')), ['big-job']);
});
