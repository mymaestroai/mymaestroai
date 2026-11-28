'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tv = require('../lib/tasks-view');
const access = require('../lib/access');
const { HandOffs, framingMessage } = require('../lib/hand-offs');
const handOffTools = require('../lib/hand-off-tools');

const NOW = Date.parse('2026-11-28T15:00:00Z');
const MIN = 60000;
const HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();

// ---- ETA from STATUS.md ------------------------------------------------------------------------------------------
test('parseEtaLine: the last matching line wins; bullets and case are fine', () => {
  const text = '# Status\n- ETA: 09:15\nsome words\n  * eta:  14:30 roughly\nETA tomorrow\n';
  assert.deepStrictEqual(tv.parseEtaLine(text), { h: 14, m: 30 });
  assert.strictEqual(tv.parseEtaLine('no estimate here\nETA: soon'), null);
  assert.deepStrictEqual(tv.parseEtaLine('ETA: 7:05'), { h: 7, m: 5 });
  assert.strictEqual(tv.parseEtaLine('ETA: 25:00'), null);
});

test('etaFromStatus: a time later the same day', () => {
  const mtimeMs = Date.parse('2026-11-28T14:00:00Z');
  const e = tv.etaFromStatus({ text: 'ETA: 16:30', mtimeMs, tz: 'UTC', now: NOW, done: false });
  assert.deepStrictEqual(e, { at: Date.parse('2026-11-28T16:30:00Z'), late: false, source: 'status' });
});

test('etaFromStatus: 23:30 written at 23:00 means today; 00:30 written at 23:50 means tomorrow; 22:00 written at 23:00 is today (past)', () => {
  const at = (text, mtime) => tv.etaFromStatus({ text, mtimeMs: Date.parse(mtime), tz: 'UTC', now: Date.parse(mtime), done: false }).at;
  assert.strictEqual(at('ETA: 23:30', '2026-11-28T23:00:00Z'), Date.parse('2026-11-28T23:30:00Z'));
  assert.strictEqual(at('ETA: 00:30', '2026-11-28T23:50:00Z'), Date.parse('2026-11-29T00:30:00Z'));
  assert.strictEqual(at('ETA: 22:00', '2026-11-28T23:00:00Z'), Date.parse('2026-11-28T22:00:00Z'));
});

test('etaFromStatus: read in the person\'s own zone', () => {
  const mtimeMs = Date.parse('2026-11-28T15:00:00Z');   // 10:00 in New York (EST, UTC-5)
  const e = tv.etaFromStatus({ text: 'ETA: 14:30', mtimeMs, tz: 'America/New_York', now: NOW, done: false });
  assert.strictEqual(e.at, Date.parse('2026-11-28T19:30:00Z'));
});

test('etaFromStatus: late when passed and not done; never late when done; none without a line', () => {
  const mtimeMs = Date.parse('2026-11-28T13:00:00Z');
  assert.strictEqual(tv.etaFromStatus({ text: 'ETA: 14:30', mtimeMs, tz: 'UTC', now: NOW, done: false }).late, true);
  assert.strictEqual(tv.etaFromStatus({ text: 'ETA: 14:30', mtimeMs, tz: 'UTC', now: NOW, done: true }).late, false);
  assert.strictEqual(tv.etaFromStatus({ text: 'nothing', mtimeMs, tz: 'UTC', now: NOW, done: false }), null);
  assert.strictEqual(tv.etaFromStatus({ text: null, mtimeMs, tz: 'UTC', now: NOW, done: false }), null);
});

test('readStatusFile: no file, a link, or a file over 64 KB gives nothing', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-test-'));
  try {
    assert.strictEqual(tv.readStatusFile(path.join(d, 'missing')), null);
    fs.writeFileSync(path.join(d, 'STATUS.md'), 'ETA: 10:00\n');
    const r = tv.readStatusFile(d);
    assert.strictEqual(r.text, 'ETA: 10:00\n');
    assert.ok(Number.isFinite(r.mtimeMs));
    fs.writeFileSync(path.join(d, 'STATUS.md'), 'x'.repeat(70 * 1024));
    assert.strictEqual(tv.readStatusFile(d), null);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

// ---- job median -------------------------------------------------------------------------------------------------
const job = (id, name, owner, status, startMin, durMin, extra = {}) => ({
  id, name, owner, status, startedAt: iso(NOW + startMin * MIN), endedAt: durMin == null ? null : iso(NOW + (startMin + durMin) * MIN), ...extra,
});

test('stripRunNumber: a trailing number and spaces go', () => {
  assert.strictEqual(tv.stripRunNumber('cn suite 4'), 'cn suite');
  assert.strictEqual(tv.stripRunNumber('cn suite 10'), 'cn suite');
  assert.strictEqual(tv.stripRunNumber('cn suite'), 'cn suite');
  assert.strictEqual(tv.stripRunNumber('build 2 later'), 'build 2 later');
});

test('jobEta: median of three earlier finished runs of the same owner and name', () => {
  const cur = job('j9', 'cn suite 4', 'helper', 'running', -2, null);
  const jobs = [
    cur,
    job('j1', 'cn suite 1', 'helper', 'finished', -300, 8),
    job('j2', 'cn suite 2', 'helper', 'finished', -200, 12),
    job('j3', 'cn suite 10', 'helper', 'finished', -100, 10),
    job('j4', 'cn suite 5', 'helper', 'failed', -90, 100),      // not finished
    job('j5', 'cn suite 6', 'lead', 'finished', -80, 100),      // another owner
    job('j6', 'other thing', 'helper', 'finished', -70, 100),   // another name
  ];
  const e = tv.jobEta({ job: cur, jobs, now: NOW });
  assert.deepStrictEqual(e, { at: Date.parse(cur.startedAt) + 10 * MIN, late: false, source: 'jobs' });
});

test('jobEta: two runs are not enough; late when the median has passed', () => {
  const cur = job('j9', 'cn suite 4', 'helper', 'running', -2, null);
  const two = [cur, job('j1', 'cn suite 1', 'helper', 'finished', -300, 8), job('j2', 'cn suite 2', 'helper', 'finished', -200, 12)];
  assert.deepStrictEqual(tv.jobEta({ job: cur, jobs: two, now: NOW }), { at: null, late: false, source: null });
  const old = job('j8', 'cn suite 8', 'helper', 'running', -30, null);
  const three = [old, job('j1', 'cn suite 1', 'helper', 'finished', -300, 8), job('j2', 'cn suite 2', 'helper', 'finished', -200, 12), job('j3', 'cn suite 3', 'helper', 'finished', -100, 10)];
  assert.strictEqual(tv.jobEta({ job: old, jobs: three, now: NOW }).late, true);
});

// ---- buildTasks -------------------------------------------------------------------------------------------------
const NAMES = { sam: 'Sam', owner: 'Owner Person' };
function world(over = {}) {
  const ho = (id, o) => ({ id, caller: 'lead', target: 'helper', topic: `topic ${id}`, folder: `/f/${id}`, state: 'running', createdAt: NOW - HOUR, startedAt: NOW - HOUR, endedAt: null, ...o });
  const hos = [
    ho('ho-00000001', { topic: 'Weekly report', originPerson: { key: 'sam', name: 'Sam', text: 'please do the weekly report', at: NOW - HOUR - MIN } }),
    ho('ho-00000002', { caller: 'helper', target: 'scout', topic: 'Gather figures', parentHandOff: 'ho-00000001', originPerson: { key: 'sam', name: 'Sam', text: 'please do the weekly report', at: NOW - HOUR } }),
    ho('ho-00000003', { topic: 'Owner errand', createdAt: NOW - 2 * HOUR, originPerson: { key: 'owner', name: null, text: 'owner secret words', at: NOW - 2 * HOUR } }),
    ho('ho-00000004', { topic: 'Old unlinked', target: 'scout' }),
    ho('ho-00000005', { topic: 'Just done', state: 'done', endedAt: NOW - 30 * MIN, originPerson: { key: 'sam', name: 'Sam', text: 'wrap up the notes', at: NOW - 3 * HOUR } }),
    ho('ho-00000006', { topic: 'Long gone', state: 'done', endedAt: NOW - 3 * HOUR, originPerson: { key: 'sam', name: 'Sam', text: 'ancient', at: NOW - 5 * HOUR } }),
    ho('ho-00000007', { topic: 'Private target', target: 'vault', reportToOwner: true, ownerPersonKey: 'sam' }),
    ho('ho-00000008', { topic: 'Reported to owner', reportToOwner: true, ownerPersonKey: 'owner' }),
  ];
  const jobs = [
    job('j1', 'cn suite 4', 'helper', 'running', -5, null, { handOff: 'ho-00000001' }),
    job('j2', 'nightly sync', 'lead', 'running', -9, null),
    job('j3', 'secret vault job', 'vault', 'running', -9, null),
    job('j4', 'cn suite 1', 'helper', 'finished', -300, 10),
    job('j5', 'cn suite 2', 'helper', 'finished', -200, 10),
    job('j6', 'cn suite 3', 'helper', 'finished', -100, 10),
  ];
  const sched = [
    { id: 's1', agent: 'helper', label: 'check the figures', status: 'active', nextRunAt: iso(NOW + HOUR), handOff: 'ho-00000001' },
    { id: 's2', agent: 'lead', label: 'far away', status: 'active', nextRunAt: iso(NOW + 48 * HOUR) },
    { id: 's3', agent: 'lead', label: 'soon check', status: 'active', nextRunAt: iso(NOW + 2 * HOUR) },
  ];
  const workers = [
    { id: 'w1', label: 'fetch pages', model: 'm', parent: 'helper', createdAt: NOW - 3 * MIN },
    { id: 'w2', label: 'idle thing', model: 'm', parent: 'lead', createdAt: NOW - 3 * MIN },
  ];
  const research = [{ id: 'dr-1', agent: 'lead', question: 'what is the market', state: 'running', startedAt: NOW - MIN }];
  const statuses = { '/f/ho-00000001': { text: '# S\n## Next\n- collect the numbers\nETA: 16:00\n', mtimeMs: NOW - 10 * MIN } };
  const deps = {
    handOffs: () => hos, jobs: () => jobs, workers: () => workers, scheduled: () => sched, research: () => research,
    display: (n) => ({ lead: 'Lead', helper: 'Helper', scout: 'Scout', vault: 'Vault' }[n] || n),
    canAccessAgent: () => true, isAdmin: true, now: () => NOW,
    readStatus: (f) => statuses[f] || null,
    zoneFor: () => 'UTC', personName: (k) => NAMES[k] || null,
    ...over,
  };
  return deps;
}
const find = (list, id) => list.find((t) => t.id === id);

test('buildTasks (admin): every linked hand-off with the asker and words, nesting, other work', () => {
  const r = tv.buildTasks({ viewer: { key: 'owner', isAdmin: true }, deps: world() });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.now, NOW);
  const yours = r.yours.map((t) => t.id);
  assert.deepStrictEqual(yours.sort(), ['ho-00000001', 'ho-00000003', 'ho-00000005', 'ho-00000007', 'ho-00000008'].sort());
  assert.ok(!yours.includes('ho-00000002'), 'a sub-hand-off sits under its parent');
  assert.ok(!yours.includes('ho-00000006'), 'ended over 2 hours ago');
  const t1 = find(r.yours, 'ho-00000001');
  assert.strictEqual(t1.kind, 'hand_off');
  assert.strictEqual(t1.title, 'Weekly report');
  assert.strictEqual(t1.words, 'please do the weekly report');
  assert.deepStrictEqual(t1.asker, { key: 'sam', name: 'Sam' });
  assert.deepStrictEqual(t1.agent, { name: 'helper', display: 'Helper' });
  assert.strictEqual(t1.state, 'running');
  assert.strictEqual(t1.step, 'collect the numbers');
  assert.strictEqual(t1.askedAt, NOW - HOUR - MIN);
  assert.strictEqual(t1.endedAt, null);
  assert.deepStrictEqual(t1.eta, { at: Date.parse('2026-11-28T16:00:00Z'), late: false, source: 'status' });
  const kinds = t1.children.map((c) => `${c.kind}:${c.id}`).sort();
  assert.deepStrictEqual(kinds, ['hand_off:ho-00000002', 'job:j1', 'scheduled:s1', 'worker:w1']);
  const jc = find(t1.children, 'j1');
  assert.strictEqual(jc.title, 'cn suite 4');
  assert.strictEqual(jc.withheld, false);
  assert.strictEqual(jc.eta.source, 'jobs');
  assert.deepStrictEqual(jc.children, []);
  assert.strictEqual(find(t1.children, 'ho-00000002').agent.name, 'scout');
  // the owner's hand-off: key owner, no name from the record, the accounts module gives it
  assert.deepStrictEqual(find(r.yours, 'ho-00000003').asker, { key: 'owner', name: 'Owner Person' });
  // reportToOwner + ownerPersonKey without originPerson is linked, with no words
  const t8 = find(r.yours, 'ho-00000008');
  assert.strictEqual(t8.words, null);
  assert.strictEqual(t8.asker.key, 'owner');
  // newest asked first
  const asked = r.yours.map((t) => t.askedAt);
  assert.deepStrictEqual(asked, asked.slice().sort((a, b) => b - a));
  // done within the window
  const t5 = find(r.yours, 'ho-00000005');
  assert.strictEqual(t5.state, 'done');
  assert.strictEqual(t5.endedAt, NOW - 30 * MIN);
  assert.strictEqual(t5.eta.late, false);
  // other work
  const other = r.other.map((i) => `${i.kind}:${i.id}`).sort();
  assert.deepStrictEqual(other, ['hand_off:ho-00000004', 'job:j2', 'job:j3', 'research:dr-1', 'scheduled:s3', 'worker:w2'].sort());
  assert.ok(!other.includes('scheduled:s2'), 'due in 48 hours is not shown');
  for (const i of r.other) { assert.ok('withheld' in i && Array.isArray(i.children) && i.eta); }
});

test('buildTasks (member sam): only own tasks, other agents absent, names withheld, no asker, no one else\'s words', () => {
  const deps = world({ isAdmin: false, canAccessAgent: (n) => n !== 'vault' });
  const r = tv.buildTasks({ viewer: { key: 'sam', isAdmin: false }, deps });
  assert.deepStrictEqual(r.yours.map((t) => t.id).sort(), ['ho-00000001', 'ho-00000005', 'ho-00000007']);
  const t1 = find(r.yours, 'ho-00000001');
  assert.strictEqual(t1.asker, null);
  assert.strictEqual(t1.words, 'please do the weekly report');
  const job1 = find(t1.children, 'j1');
  assert.strictEqual(job1.withheld, true);
  assert.notStrictEqual(job1.title, 'cn suite 4');
  const s1 = find(t1.children, 's1');
  assert.strictEqual(s1.withheld, true);
  assert.ok(!/check the figures/.test(s1.title));
  const w1 = find(t1.children, 'w1');
  assert.strictEqual(w1.withheld, true);
  assert.ok(!/fetch pages/.test(w1.title));
  // a task of their own aimed at an agent they may not see: listed, no step, no children
  const t7 = find(r.yours, 'ho-00000007');
  assert.strictEqual(t7.step, null);
  assert.deepStrictEqual(t7.children, []);
  // other: only agents they may see; none of another person's hand-offs
  const otherIds = r.other.map((i) => i.id).sort();
  assert.deepStrictEqual(otherIds, ['dr-1', 'ho-00000004', 'j2', 's3', 'w2'].sort());
  assert.strictEqual(find(r.other, 'ho-00000004').withheld, false);
  const j2 = find(r.other, 'j2');
  assert.strictEqual(j2.withheld, true);
  assert.notStrictEqual(j2.title, 'nightly sync');
  const dump = JSON.stringify(r);
  for (const bad of ['owner secret words', 'secret vault job', 'nightly sync', 'what is the market', 'fetch pages', 'check the figures', 'soon check', 'Owner errand', 'Owner Person']) {
    assert.ok(!dump.includes(bad), `leaked: ${bad}`);
  }
});

test('buildTasks (member): a hand-off whose person is not them is not theirs, and never in other', () => {
  const deps = world({ isAdmin: false });
  const r = tv.buildTasks({ viewer: { key: 'someone-else', isAdmin: false }, deps });
  assert.deepStrictEqual(r.yours, []);
  assert.deepStrictEqual(r.other.map((i) => i.id).filter((id) => id.startsWith('ho-')), ['ho-00000004']);
  assert.ok(!JSON.stringify(r).includes('please do the weekly report'));
});

test('buildTasks: the 2-hour done window (a task ended 119 minutes ago stays, 121 goes)', () => {
  const mk = (min) => world({ handOffs: () => [{ id: 'ho-0000000a', caller: 'lead', target: 'helper', topic: 'T', folder: '/f/x', state: 'done', createdAt: NOW - 5 * HOUR, endedAt: NOW - min * MIN, originPerson: { key: 'sam', name: 'Sam', text: 'w', at: NOW - 5 * HOUR } }], jobs: () => [], scheduled: () => [], workers: () => [], research: () => [] });
  assert.strictEqual(tv.buildTasks({ viewer: { key: 'owner', isAdmin: true }, deps: mk(119) }).yours.length, 1);
  assert.strictEqual(tv.buildTasks({ viewer: { key: 'owner', isAdmin: true }, deps: mk(121) }).yours.length, 0);
});

test('buildTasks: a source that throws gives nothing for that kind, never an error', () => {
  const r = tv.buildTasks({ viewer: { key: 'owner', isAdmin: true }, deps: world({ jobs: () => { throw new Error('x'); }, research: () => { throw new Error('y'); } }) });
  assert.strictEqual(r.ok, true);
  assert.ok(r.yours.length > 0);
});

// ---- who asked: recorded at creation ----------------------------------------------------------------------------
test('resolveOrigin: a person-typed turn records key, name, first 200 chars of text, and when it started', () => {
  const long = '  ' + 'a'.repeat(300) + '  ';
  const o = tv.resolveOrigin({ typed: { personKey: 'sam', text: long, at: NOW }, personName: () => 'Sam' });
  assert.deepStrictEqual(o.originPerson, { key: 'sam', name: 'Sam', text: 'a'.repeat(200), at: NOW });
  assert.strictEqual(o.parentHandOff, undefined);
  const n = tv.resolveOrigin({ typed: { personKey: 'owner', text: 'hi', at: NOW }, personName: () => null });
  assert.strictEqual(n.originPerson.name, null);
});

test('resolveOrigin: a hub-started turn records no person; a hand-off turn inherits from its parent', () => {
  assert.deepStrictEqual(tv.resolveOrigin({ typed: null, personName: () => 'x' }), {});
  const parent = { id: 'ho-00000001', originPerson: { key: 'sam', name: 'Sam', text: 'words', at: 5 } };
  const o = tv.resolveOrigin({ typed: null, parentId: 'ho-00000001', parentRecord: parent, personName: () => 'x' });
  assert.deepStrictEqual(o, { parentHandOff: 'ho-00000001', originPerson: parent.originPerson });
  const bare = tv.resolveOrigin({ typed: null, parentId: 'ho-00000002', parentRecord: { id: 'ho-00000002' }, personName: () => 'x' });
  assert.deepStrictEqual(bare, { parentHandOff: 'ho-00000002' });
});

test('hand_off tool passes the origin to the runner; no origin dependency means none', async () => {
  const seen = [];
  const runner = { create: async (o) => { seen.push(o); return { id: 'ho-1', folder: '/f', state: 'queued' }; } };
  const base = { runner, mayTarget: async () => true, isVirtual: () => false };
  const origin = { originPerson: { key: 'sam', name: 'Sam', text: 't', at: 1 } };
  await handOffTools.runTool('hand_off', { agent: 'helper', topic: 'T', brief: 'B' }, 'lead', { ...base, origin: () => origin });
  assert.deepStrictEqual(seen[0].originPerson, origin.originPerson);
  await handOffTools.runTool('hand_off', { agent: 'helper', topic: 'T', brief: 'B' }, 'lead', { ...base, origin: () => ({}) });
  assert.strictEqual(seen[1].originPerson, undefined);
  await handOffTools.runTool('hand_off', { agent: 'helper', topic: 'T', brief: 'B' }, 'lead', base);
  assert.strictEqual(seen[2].originPerson, undefined);
  assert.strictEqual(seen[2].parentHandOff, undefined);
});

test('HandOffs.create records originPerson and parentHandOff on the record, not in view()', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-ho-'));
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-files-'));
  try {
    const ho = new HandOffs({ dataDir, log: () => {}, now: () => NOW, pollMs: 1e9, filesFolderFor: (a) => path.join(files, a), startTurn: async () => ({ done: new Promise(() => {}) }), deliver: async () => {} });
    const op = { key: 'sam', name: 'Sam', text: 'hello', at: NOW - 5 };
    const v = await ho.create({ caller: 'lead', target: 'helper', topic: 'First job', brief: 'do it', originPerson: op });
    assert.deepStrictEqual(ho.get(v.id).originPerson, op);
    assert.strictEqual(v.originPerson, undefined);
    assert.strictEqual(JSON.stringify(v).includes('hello'), false);
    const w = await ho.create({ caller: 'helper', target: 'scout', topic: 'Sub job', brief: 'do it', originPerson: op, parentHandOff: v.id });
    assert.strictEqual(ho.get(w.id).parentHandOff, v.id);
    assert.deepStrictEqual(ho.get(w.id).originPerson, op);
    const x = await ho.create({ caller: 'lead', target: 'scout', topic: 'No person', brief: 'do it' });
    assert.strictEqual('originPerson' in ho.get(x.id), false);
    assert.strictEqual('parentHandOff' in ho.get(x.id), false);
    ho.stop && ho.stop();
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(files, { recursive: true, force: true }); }
});

// ---- framing ---------------------------------------------------------------------------------------------------
test('the hand-off framing asks for an ETA line', () => {
  const m = framingMessage({ id: 'ho-1', caller: 'lead', topic: 'T', brief: 'B', folder: '/f/x', notes: [] });
  assert.match(m, /ETA: HH:MM/);
  assert.match(m, /STATUS\.md current \(done, next, blockers/);
});

// ---- access ----------------------------------------------------------------------------------------------------
test('/api/tasks is open to any signed-in person', () => {
  assert.ok(access.SESSION_EXACT.has('/api/tasks'));
  assert.strictEqual(access.classifyRoute('GET', '/api/tasks').kind, 'session');
});

// ---- the change event ------------------------------------------------------------------------------------------
test('notifier: publishes only when the picture changed, at most once a second, with just a reason', () => {
  let t = 1000;
  const timers = [];
  const out = [];
  let sig = 'a';
  const n = tv.createNotifier({
    publish: (type, data, opts) => out.push({ type, data, opts }),
    signature: () => sig, now: () => t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {},
  });
  n.poke('first');
  while (timers.length) timers.shift().fn();
  assert.strictEqual(out.length, 1);       // first look: nothing to compare against counts as a change
  assert.deepStrictEqual(out[0].data, { reason: 'first' });
  assert.strictEqual(out[0].type, 'tasks_changed');
  assert.strictEqual(out[0].opts.keep, false);
  n.poke('same'); while (timers.length) timers.shift().fn();
  assert.strictEqual(out.length, 1);
  sig = 'b'; t += 200; n.poke('state');
  assert.ok(timers.length === 1 && timers[0].ms >= 800 && timers[0].ms <= 1000, 'held back to one a second');
  n.poke('again'); assert.strictEqual(timers.length, 1);
  t += 1000; timers.shift().fn();
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual(Object.keys(out[1].data), ['reason']);
});
