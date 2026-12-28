'use strict';
// The local picture program must not outlive a hub stop or restart: the registry + synchronous stop, the job record,
// the clean-up at start (a group is signalled only when proven ours), and the work parent private to one install.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
const ig = require('../lib/image-gen');
const { createImageGen, stopLocalJobs, cleanupLocalLeftovers, localQueueState } = ig;

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f6d0000000049454e44ae426082', 'hex');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2, s.lastIndexOf(')') + 3) !== 'Z'; } catch { return false; } };
const startOf = (pid) => { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 1).trim().split(/\s+/)[19]; };
const bootId = () => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
// How long one look at every process of the computer takes right now (the stop's poll reads /proc/<pid>/stat of all of them).
// On a busy computer that is seconds, and the stop's wait is made of such looks: its bounds are the grace plus a few looks.
function lookMs() {
  let worst = 0;
  for (let k = 0; k < 3; k++) {
    const t = performance.now();
    for (const nm of fs.readdirSync('/proc')) if (/^\d+$/.test(nm)) { try { fs.readFileSync(`/proc/${nm}/stat`, 'utf8'); } catch {} }
    worst = Math.max(worst, performance.now() - t);
  }
  return worst;
}
async function waitFor(fn, ms = 5000) { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await sleep(25); } }

// A fake picture program: the instruction picks the behaviour. It writes its own pid and its child's pid next to itself.
function rig(extra = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'imgorph-')));
  const prog = path.join(dir, 'imgedit'); const logp = path.join(dir, 'log');
  fs.writeFileSync(prog, `#!/bin/bash
echo ran >> "${logp}.ran"
in="$1"; mode="$2"; shift 2
out=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; *) shift;; esac; done
case "$mode" in
  term) echo $$ > "${logp}.pid"; sleep 30 & echo $! > "${logp}.child"; wait; exit 0;;
  stubborn) trap '' TERM; echo $$ > "${logp}.pid"; sleep 30 & echo $! > "${logp}.child"; wait; exit 0;;
esac
cp "$in" "$out"; echo "$out"
`, { mode: 0o755 });
  const root = path.join(dir, 'owner-files'); fs.mkdirSync(root);
  const ref = path.join(root, 'photo.png'); fs.writeFileSync(ref, PNG);
  const workParent = path.join(dir, 'work');
  const jobsDir = path.join(dir, 'jobs');   // never the real data folder
  const st = { imageLocalCommand: prog };
  const gen = createImageGen({ getSetting: (k) => st[k], spendRefusal: () => null, fetchImpl: async () => { throw new Error('no network'); }, workParent, jobsDir, ...extra });
  const call = (o = {}) => gen.generate({ agentName: 'agent-a', root, prompt: 'term', provider: 'local', reference: ref, ...o });
  const pidOf = (suffix) => Number(fs.readFileSync(logp + suffix, 'utf8').trim());
  const jobs = () => (fs.existsSync(workParent) ? fs.readdirSync(workParent).filter(n => n.startsWith('job-')) : []);
  const records = () => (fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).filter(n => /^job-.*\.json$/.test(n)) : []);
  const jobFile = () => { const j = records(); return j.length ? path.join(jobsDir, j[0]) : null; };
  return { dir, prog, logp, root, ref, workParent, jobsDir, st, gen, call, pidOf, jobs, records, jobFile };
}
// start a call and wait until the fake program is really running (its pid file exists)
async function running(r, prompt, opts = {}) {
  const p = r.call({ prompt, ...opts }); const settled = p.then(() => 'ok', (e) => e);
  await waitFor(() => fs.existsSync(r.logp + '.child') && r.jobFile() && fs.existsSync(r.jobFile()));
  return { p, settled };
}
const killQuiet = (pid) => { try { process.kill(-pid, 'SIGKILL'); } catch {} try { process.kill(pid, 'SIGKILL'); } catch {} };

test('job.json: the pgid of the running program, its start time and the boot id, while it runs', async () => {
  const r = rig();
  const { settled } = await running(r, 'term');
  const rec = JSON.parse(fs.readFileSync(r.jobFile(), 'utf8'));
  const pid = r.pidOf('.pid');
  assert.strictEqual(rec.pgid, pid);
  assert.strictEqual(rec.start, startOf(pid));
  assert.strictEqual(rec.boot, bootId());
  assert.strictEqual(rec.hubPid, process.pid);
  assert.strictEqual(rec.hubStart, startOf(process.pid));
  assert.strictEqual(path.dirname(r.jobFile()), r.jobsDir, 'the record is in the records folder');
  assert.strictEqual(fs.statSync(r.jobsDir).mode & 0o077, 0, 'the records folder is private');
  assert.ok(!fs.existsSync(path.join(r.workParent, r.jobs()[0], 'job.json')), 'not in the work folder, where the agent could write');
  assert.ok(!fs.existsSync(r.jobFile() + '.tmp'), 'the temporary file was renamed');
  assert.strictEqual(fs.statSync(r.workParent).mode & 0o077, 0, 'the parent is private');
  stopLocalJobs({ killAfterMs: 300, finalWaitMs: 500 });
  await settled;
});

test('stopLocalJobs: a program that exits on SIGTERM: group and its child are gone, the folder is removed, the pending call ends with an error', async () => {
  const r = rig();
  const { settled } = await running(r, 'term');
  const pid = r.pidOf('.pid'), child = r.pidOf('.child');
  const look = lookMs();
  const t0 = Date.now();
  const res = stopLocalJobs({ killAfterMs: 300, finalWaitMs: 500 });
  assert.deepStrictEqual(res, { stopped: 1, stillRunning: 0 });
  assert.ok(Date.now() - t0 < 1500 + 4 * look, `did not wait for the full grace (${Date.now() - t0} ms, one look at /proc ${Math.round(look)} ms)`);
  assert.strictEqual(alive(pid), false, 'the program is gone');
  assert.strictEqual(alive(child), false, 'the process the program started (same group) is gone too');
  assert.deepStrictEqual(r.jobs(), [], 'work folder removed');
  assert.deepStrictEqual(r.records(), [], 'record removed');
  const e = await Promise.race([settled, sleep(4000).then(() => 'hang')]);
  assert.ok(e instanceof Error, 'the call ended with an error, not a hang: ' + String(e));
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
  assert.deepStrictEqual(stopLocalJobs({ killAfterMs: 300 }), { stopped: 0, stillRunning: 0 }, 'nothing registered any more');
});

test('stopLocalJobs: a program that ignores SIGTERM is killed after killAfterMs; gone; folder removed; bounded time', async () => {
  const r = rig();
  const { settled } = await running(r, 'stubborn');
  const pid = r.pidOf('.pid'), child = r.pidOf('.child');
  const look = lookMs();
  const t0 = Date.now();
  const res = stopLocalJobs({ killAfterMs: 300, finalWaitMs: 2000 });
  const took = Date.now() - t0;
  assert.deepStrictEqual(res, { stopped: 1, stillRunning: 0 });
  assert.ok(took >= 250, 'waited for the grace first: ' + took);
  assert.ok(took < 300 + 2000 + 1000 + 4 * look, `bounded: ${took} (one look at /proc ${Math.round(look)} ms)`);
  assert.strictEqual(alive(pid), false); assert.strictEqual(alive(child), false, 'its child is gone too');
  assert.deepStrictEqual(r.jobs(), []);
  assert.ok((await Promise.race([settled, sleep(4000).then(() => 'hang')])) instanceof Error);
});

// ---- cleanupLocalLeftovers ----
// a leftover work folder plus (when rec or raw is given) its record, which lives in the records folder next to the work parent
const jobsOf = (parent) => path.join(path.dirname(parent), 'jobs');
function leftover(parent, name, rec, raw) {
  const d = path.join(parent, name); fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(d, 'input.png'), PNG);
  if (raw !== undefined || rec) {
    const j = jobsOf(parent); fs.mkdirSync(j, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(j, name + '.json'), raw !== undefined ? raw : JSON.stringify(rec));
  }
  return d;
}
const recOf = (parent, name) => path.join(jobsOf(parent), name + '.json');
function parentDir() { const p = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'imgclean-'))), 'work'); fs.mkdirSync(p, { mode: 0o700 }); return p; }
function live(detached) { const c = spawn('sleep', ['30'], { detached, stdio: 'ignore' }); if (detached) c.unref(); return c; }
const opts = (workParent, extra = {}) => ({ workParent, jobsDir: jobsOf(workParent), killAfterMs: 300, finalWaitMs: 500, ...extra });

test('cleanup (a): a leftover folder whose record proves a live group is ours: the group is stopped and the folder removed', async () => {
  const parent = parentDir(); const c = live(true);
  await waitFor(() => c.pid && fs.existsSync(`/proc/${c.pid}/stat`));
  const d = leftover(parent, 'job-a', { pgid: c.pid, start: startOf(c.pid), boot: bootId() });
  const logs = [];
  const s = await cleanupLocalLeftovers(opts(parent, { log: (l) => logs.push(l) }));
  assert.deepStrictEqual(s, { folders: 1, stopped: 1, notOurs: 0, skipped: 0 });
  assert.strictEqual(alive(c.pid), false);
  assert.ok(!fs.existsSync(d));
  assert.ok(!fs.existsSync(recOf(parent, 'job-a')), 'the record is removed too');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 }, 'the picture queue slot was given back');
});

test('cleanup (b): a start time wrong by 1 is not ours: nothing signalled, folder removed, notOurs 1', async () => {
  const parent = parentDir(); const c = live(true);
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`));
  const d = leftover(parent, 'job-b', { pgid: c.pid, start: String(Number(startOf(c.pid)) + 1), boot: bootId() });
  const logs = [];
  try {
    const s = await cleanupLocalLeftovers(opts(parent, { log: (l) => logs.push(l) }));
    assert.deepStrictEqual(s, { folders: 1, stopped: 0, notOurs: 1, skipped: 0 });
    await sleep(500);
    assert.strictEqual(alive(c.pid), true, 'still alive: never signalled');
    assert.ok(!fs.existsSync(d));
    assert.strictEqual(logs.length, 1);
  } finally { killQuiet(c.pid); }
});

test('cleanup (c): a different boot id is not ours: not signalled', async () => {
  const parent = parentDir(); const c = live(true);
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`));
  leftover(parent, 'job-c', { pgid: c.pid, start: startOf(c.pid), boot: 'some-other-boot' });
  try {
    const s = await cleanupLocalLeftovers(opts(parent));
    assert.deepStrictEqual(s, { folders: 1, stopped: 0, notOurs: 1, skipped: 0 });
    await sleep(500);
    assert.strictEqual(alive(c.pid), true);
  } finally { killQuiet(c.pid); }
});

test('cleanup (d): a pid that no longer leads its own group (a non-detached child) is not signalled', async () => {
  const parent = parentDir(); const c = live(false);
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`));
  leftover(parent, 'job-d', { pgid: c.pid, start: startOf(c.pid), boot: bootId() });
  try {
    const s = await cleanupLocalLeftovers(opts(parent));
    assert.deepStrictEqual(s, { folders: 1, stopped: 0, notOurs: 1, skipped: 0 });
    await sleep(500);
    assert.strictEqual(alive(c.pid), true, 'it is in the test\'s own group: never signalled');
  } finally { try { process.kill(c.pid, 'SIGKILL'); } catch {} }
});

test('cleanup (e): a missing or garbage record: the folder is removed, nothing is signalled', async () => {
  const parent = parentDir();
  const a = leftover(parent, 'job-none'); const b = leftover(parent, 'job-bad', null, '{not json');
  const big = leftover(parent, 'job-big', null, JSON.stringify({ pgid: 2, pad: 'x'.repeat(8000) }));
  const one = leftover(parent, 'job-one', { pgid: 1, start: '1', boot: bootId() });
  const s = await cleanupLocalLeftovers(opts(parent));
  assert.strictEqual(s.stopped, 0); assert.strictEqual(s.folders, 4);
  for (const d of [a, b, big, one]) assert.ok(!fs.existsSync(d), d);
});

test('cleanup (f): the parent missing: returns at once, nothing created', async () => {
  const gone = path.join(os.tmpdir(), 'imgclean-never-' + process.pid, 'work');
  const t0 = Date.now();
  assert.deepStrictEqual(await cleanupLocalLeftovers(opts(gone, { killAfterMs: 60000, finalWaitMs: 60000 })), { folders: 0, stopped: 0, notOurs: 0, skipped: 0 });
  assert.ok(Date.now() - t0 < 20000, 'none of its waits (a minute each) was taken');
  assert.ok(!fs.existsSync(path.dirname(gone)));
});

test('cleanup (g): a job-x that is a symlink to another folder is not followed; the target is untouched; non-job entries and a parent that is not private are left alone', async () => {
  const parent = parentDir(); const c = live(true);
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`));
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'imgtarget-'));
  fs.writeFileSync(path.join(target, 'job.json'), JSON.stringify({ pgid: c.pid, start: startOf(c.pid), boot: bootId() }));
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  fs.symlinkSync(target, path.join(parent, 'job-x'));
  fs.writeFileSync(path.join(parent, 'other.txt'), 'x');
  try {
    const s = await cleanupLocalLeftovers(opts(parent));
    assert.deepStrictEqual(s, { folders: 0, stopped: 0, notOurs: 0, skipped: 0 });
    assert.strictEqual(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep');
    assert.ok(fs.existsSync(path.join(target, 'job.json')));
    assert.ok(fs.existsSync(path.join(parent, 'other.txt')), 'a non job- entry is not touched');
    assert.strictEqual(alive(c.pid), true, 'the group the link pointed at was not signalled');
    // a parent that is group-readable is not trusted: nothing happens
    const d = leftover(parent, 'job-y', null, '{}');
    fs.chmodSync(parent, 0o755);
    const logs = [];
    assert.deepStrictEqual(await cleanupLocalLeftovers(opts(parent, { log: (l) => logs.push(l) })), { folders: 0, stopped: 0, notOurs: 0, skipped: 0 });
    assert.ok(fs.existsSync(d)); assert.strictEqual(logs.length, 1);
  } finally { killQuiet(c.pid); }
});

// ---- the work parent ----
test('the work parent is per install and user: the install folder is in the name', () => {
  const a = ig.defaultWorkParent('/srv/hub-one'), b = ig.defaultWorkParent('/srv/hub-two');
  assert.notStrictEqual(a, b);
  assert.strictEqual(a, ig.defaultWorkParent('/srv/hub-one'));
  assert.strictEqual(path.dirname(a), os.tmpdir());
  assert.match(path.basename(a), new RegExp(`^mm-localimg-${typeof process.getuid === 'function' ? process.getuid() : 'x'}-[0-9a-f]{12}$`));
  assert.strictEqual(ig.defaultWorkParent(), ig.defaultWorkParent(path.resolve(__dirname, '..')), 'the default is this install');
});

test('the work parent: created private; a parent that is a symlink or has mode 0755 refuses the picture and the program never starts', async () => {
  const r = rig();
  await r.call({ prompt: 'ok' });
  assert.strictEqual(fs.statSync(r.workParent).mode & 0o777, 0o700, 'created 0700');
  assert.deepStrictEqual(r.jobs(), [], 'the job folder is gone after the picture');
  fs.unlinkSync(r.logp + '.ran');
  const msg = "The picture model's work folder in the temporary folder is not private; the picture was not made.";
  // 0755
  fs.chmodSync(r.workParent, 0o755);
  await assert.rejects(r.call({ prompt: 'ok' }), (e) => e.status === 500 && e.message === msg);
  assert.ok(!fs.existsSync(r.logp + '.ran'), 'never started');
  // symlink
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'imgother-')); fs.chmodSync(other, 0o700);
  const r2 = rig(); fs.symlinkSync(other, r2.workParent);
  await assert.rejects(r2.call({ prompt: 'ok' }), (e) => e.status === 500 && e.message === msg);
  assert.ok(!fs.existsSync(r2.logp + '.ran'), 'never started');
  assert.deepStrictEqual(fs.readdirSync(other), [], 'nothing was made through the link');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('server.js: the shutdown TERMs local jobs first, waits for them just before the exit; the start cleans up leftovers after the transcript migration', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const i = src.indexOf('function gracefulShutdown');
  const body = src.slice(i, src.indexOf('\n}\n', i));
  const termOnly = "require('./lib/image-gen').stopLocalJobs({ termOnly: true, log: console.log })";
  // 3 s + 1 s: scripts/restart.sh force-stops the hub 5 s after its own stop signal
  const waiting = "require('./lib/image-gen').stopLocalJobs({ killAfterMs: 3000, finalWaitMs: 1000, log: console.log })";
  assert.strictEqual(body.split('stopLocalJobs').length - 1, 2, 'exactly two calls');
  assert.ok(body.includes(termOnly) && body.includes(waiting));
  assert.ok(body.indexOf(termOnly) < body.indexOf('flushActiveResponses();'), 'the TERM goes out before anything slower');
  assert.ok(body.indexOf(waiting) > body.indexOf("flushFollowUps();"), 'the waiting call is after the last flush step');
  assert.ok(body.indexOf(waiting) < body.indexOf('process.exit(code)'), 'and before the exit');
  const j = src.indexOf('server.listen(PORT, HOST, () => {');
  assert.ok(j > 0);
  const lis = src.slice(j, j + 2500);
  assert.match(lis, /require\('\.\/lib\/image-gen'\)\.cleanupLocalLeftovers\(\{ log: console\.log \}\)\.then\(/);
  const code = lis.split('\n').filter(l => !/^\s*\/\//.test(l));
  assert.match(code[1], /getTranscript\(\)\.migrate\(\)/, 'the transcript migration is the first statement of the callback');
  assert.match(code[2], /cleanupLocalLeftovers/, 'the clean-up follows it');
});

// ---- review r1 fixes ----
test('a record forged in the WORK folder (the old place) is ignored: nothing is signalled, the folder is removed', async () => {
  const parent = parentDir(); const c = live(true);
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`));
  const d = path.join(parent, 'job-forged'); fs.mkdirSync(d, { mode: 0o700 });
  fs.writeFileSync(path.join(d, 'job.json'), JSON.stringify({ pgid: c.pid, start: startOf(c.pid), boot: bootId() }));
  try {
    const s = await cleanupLocalLeftovers(opts(parent));
    assert.deepStrictEqual(s, { folders: 1, stopped: 0, notOurs: 0, skipped: 0 });
    await sleep(500);
    assert.strictEqual(alive(c.pid), true, 'never signalled');
    assert.ok(!fs.existsSync(d));
  } finally { killQuiet(c.pid); }
});

test('a record naming a live hub (its pid with its true start) is skipped: not signalled, not removed, counted; a dead hub\'s record is handled', async () => {
  const parent = parentDir(); const c = live(true), c2 = live(true);
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`) && fs.existsSync(`/proc/${c2.pid}/stat`));
  const d = leftover(parent, 'job-h', { pgid: c.pid, start: startOf(c.pid), boot: bootId(), hubPid: process.pid, hubStart: startOf(process.pid) });
  // same pid but another start time: that hub is gone (the pid was reused), so its record is handled as usual
  const d2 = leftover(parent, 'job-h2', { pgid: c2.pid, start: startOf(c2.pid), boot: bootId(), hubPid: process.pid, hubStart: String(Number(startOf(process.pid)) + 1) });
  try {
    const s = await cleanupLocalLeftovers(opts(parent));
    assert.deepStrictEqual(s, { folders: 1, stopped: 1, notOurs: 0, skipped: 1 });
    assert.strictEqual(alive(c.pid), true, 'the live hub\'s job is not touched');
    assert.ok(fs.existsSync(recOf(parent, 'job-h')) && fs.existsSync(d), 'record and folder stay');
    assert.strictEqual(alive(c2.pid), false);
    assert.ok(!fs.existsSync(recOf(parent, 'job-h2')) && !fs.existsSync(d2));
  } finally { killQuiet(c.pid); killQuiet(c2.pid); }
});

test('the job records folder: created private; one with mode 0755 refuses the picture and the program never starts', async () => {
  const r = rig();
  await r.call({ prompt: 'ok' });
  assert.strictEqual(fs.statSync(r.jobsDir).mode & 0o777, 0o700, 'created 0700');
  assert.deepStrictEqual(r.records(), [], 'the record is gone after the picture');
  fs.unlinkSync(r.logp + '.ran');
  fs.chmodSync(r.jobsDir, 0o755);
  await assert.rejects(r.call({ prompt: 'ok' }), (e) => e.status === 500 && e.message === "The picture model's job records folder is not private; the picture was not made.");
  assert.ok(!fs.existsSync(r.logp + '.ran'), 'never started');
  assert.deepStrictEqual(r.jobs(), [], 'no work folder was made');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

const RECORD_WORDS = 'The picture was not made: the hub could not write its job record (is the disk full?).';
const groupExists = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
test('a job record that cannot be written: the group is stopped at once and the picture fails with the sentence', async () => {
  let got = null;
  const r = rig({ failRecord: (pid) => { got = pid; return true; } });
  await assert.rejects(r.call({ prompt: 'term', localTimeoutMs: 3000, localKillAfterMs: 300, localGraceMs: 2000 }), (e) => e.status === 500 && e.message === RECORD_WORDS);
  assert.ok(Number.isInteger(got));
  await waitFor(() => !groupExists(got), 3000);
  assert.deepStrictEqual(r.records(), []); assert.deepStrictEqual(r.jobs(), []);
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('a job record that cannot be written: the queue stays held until the stopped group is really gone', async () => {
  let n = 0, gone = false, got = null;
  const r = rig({ failRecord: (pid) => { got = pid; return n++ === 0; } });
  await assert.rejects(r.call({ prompt: 'term', localTimeoutMs: 3000, localKillAfterMs: 100, localGraceMs: 200, groupGoneCheck: () => gone }), (e) => e.status === 500 && e.message === RECORD_WORDS);
  assert.deepStrictEqual(localQueueState(), { running: true, waiting: 0 }, 'held: the group is not known to be gone');
  const second = r.call({ prompt: 'ok' }); const settled = second.then(() => 'done', (e) => e);
  await sleep(1500);
  assert.deepStrictEqual(localQueueState(), { running: true, waiting: 1 }, 'a second picture waits');
  assert.ok(!fs.existsSync(r.logp + '.ran') || fs.readFileSync(r.logp + '.ran', 'utf8').split('\n').filter(Boolean).length <= 1, 'the second did not run');
  gone = true;
  const out = await Promise.race([settled, sleep(4000).then(() => 'hang')]);
  assert.strictEqual(out, 'done', 'the second picture was made once the group was gone');
  killQuiet(got);
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('groupGoneSync: gone only on ESRCH or zombies only; an empty scan needs a second kill that says ESRCH; EPERM is never gone', () => {
  const E = (code) => Object.assign(new Error(code), { code });
  const mk = (kills, scan) => { let i = 0; return ig._groupGoneSyncWith({ kill: () => { const k = kills[Math.min(i++, kills.length - 1)]; if (k) throw E(k); }, scan: () => scan }); };
  assert.strictEqual(mk(['ESRCH'], null)(5), true, 'ESRCH');
  assert.strictEqual(mk([null, 'ESRCH'], { live: 0, dead: 0, unreadable: 0 })(5), true, 'exists, empty scan, second kill ESRCH');
  assert.strictEqual(mk([null, null], { live: 0, dead: 0, unreadable: 0 })(5), false, 'exists, empty scan, second kill still succeeds');
  assert.strictEqual(mk([null, 'EPERM'], { live: 0, dead: 0, unreadable: 0 })(5), false, 'second kill EPERM');
  assert.strictEqual(mk(['EPERM'], { live: 0, dead: 1, unreadable: 0 })(5), false, 'EPERM first');
  assert.strictEqual(mk([null], { live: 0, dead: 2, unreadable: 0 })(5), true, 'zombies only');
  assert.strictEqual(mk([null], { live: 0, dead: 2, unreadable: 1 })(5), false, 'an unreadable member');
  assert.strictEqual(mk([null], { live: 1, dead: 0, unreadable: 0 })(5), false, 'a live member');
  assert.strictEqual(mk([null], null)(5), false, 'no scan at all');
});

test('stopLocalJobs termOnly: SIGTERM to every registered group and back at once; the job stays registered for the waiting call', async () => {
  const r = rig();
  const { settled } = await running(r, 'stubborn');   // ignores SIGTERM: only the waiting call can end it
  const pid = r.pidOf('.pid');
  const t0 = performance.now();
  const res = stopLocalJobs({ termOnly: true });
  assert.ok(performance.now() - t0 < 100, 'returned at once');
  assert.strictEqual(res.stopped, 0); assert.strictEqual(res.stillRunning, 0);
  await sleep(300);
  assert.strictEqual(alive(pid), true, 'TERM alone did not end it');
  assert.strictEqual(r.records().length, 1, 'nothing is removed by the TERM-only call');
  assert.deepStrictEqual(stopLocalJobs({ killAfterMs: 300, finalWaitMs: 1000 }), { stopped: 1, stillRunning: 0 }, 'the waiting call finds the job still registered and KILLs it');
  assert.strictEqual(alive(pid), false);
  assert.deepStrictEqual(r.records(), []);
  await settled;
});

test('cleanup: a group still running after SIGKILL keeps the queue closed and its record; both are given up when it is gone', async () => {
  const parent = parentDir(); const c = live(true);
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`));
  const d = leftover(parent, 'job-s', { pgid: c.pid, start: startOf(c.pid), boot: bootId() });
  let gone = false; const sent = []; const logs = [];
  try {
    const s = await cleanupLocalLeftovers(opts(parent, { killAfterMs: 100, finalWaitMs: 200, signal: (g, sg) => { sent.push(sg); }, isGone: () => gone, log: (l) => logs.push(l) }));
    assert.strictEqual(s.stopped, 0);
    assert.deepStrictEqual(sent, ['SIGTERM', 'SIGKILL']);
    assert.strictEqual(localQueueState().running, true, 'the queue stays held');
    assert.ok(fs.existsSync(recOf(parent, 'job-s')), 'the record stays');
    assert.ok(fs.existsSync(d));
    await sleep(1300);
    assert.strictEqual(localQueueState().running, true, 'still held while it is not gone');
    gone = true;
    await waitFor(() => !localQueueState().running, 3000);
    assert.ok(!fs.existsSync(recOf(parent, 'job-s')), 'the record is removed then');
    assert.ok(!fs.existsSync(d), 'and the folder');
    assert.ok(logs.length >= 2);
  } finally { killQuiet(c.pid); await waitFor(() => !localQueueState().running, 3000).catch(() => {}); }
});

test('cleanup: the leader is gone but the group still exists: nothing signalled, the record stays, counted once per start; once the group is gone the record and folder go', async () => {
  const parent = parentDir();
  const c = spawn('sh', ['-c', 'sleep 30 & sleep 0.4'], { detached: true, stdio: 'ignore' }); c.unref();
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`));
  const start = startOf(c.pid);
  const d = leftover(parent, 'job-l', { pgid: c.pid, start, boot: bootId() });
  try {
    await waitFor(() => !fs.existsSync(`/proc/${c.pid}/stat`), 5000);
    assert.strictEqual(groupExists(c.pid), true, 'the sleeper keeps the group alive');
    const logs = [];
    const s = await cleanupLocalLeftovers(opts(parent, { log: (l) => logs.push(l) }));
    assert.deepStrictEqual(s, { folders: 0, stopped: 0, notOurs: 1, skipped: 0 });
    assert.strictEqual(logs.length, 1);
    await sleep(500);
    assert.strictEqual(groupExists(c.pid), true, 'never signalled');
    assert.ok(fs.existsSync(recOf(parent, 'job-l')) && fs.existsSync(d), 'record and folder stay');
    // review r2: the group may still hold the GPU, so the picture queue stays closed while it exists (never signalled)
    assert.strictEqual(require('../lib/image-gen').localQueueState().running, true, 'the queue waits for the leaderless group');
    killQuiet(c.pid);
    await waitFor(() => !groupExists(c.pid), 3000);
    await waitFor(() => !require('../lib/image-gen').localQueueState().running, 4000);
    assert.ok(!fs.existsSync(recOf(parent, 'job-l')) && !fs.existsSync(d), 'record and folder go once the group is gone');
    const s2 = await cleanupLocalLeftovers(opts(parent));
    assert.deepStrictEqual(s2, { folders: 0, stopped: 0, notOurs: 0, skipped: 0 });
  } finally { killQuiet(c.pid); }
});

test('a timed-out job whose group is still running keeps its record until the hold poll sees the group gone', async () => {
  const r = rig();
  let gone = false;
  await assert.rejects(r.call({ prompt: 'term', localTimeoutMs: 300, localKillAfterMs: 100, localGraceMs: 200, groupGoneCheck: () => gone }), (e) => e.status === 504 && /may still be running/.test(e.message));
  assert.deepStrictEqual(r.jobs(), [], 'the work folder is removed by the call');
  assert.strictEqual(r.records().length, 1, 'the record stays');
  assert.strictEqual(localQueueState().running, true);
  gone = true;
  await waitFor(() => !localQueueState().running, 3000);
  assert.deepStrictEqual(r.records(), [], 'removed once the group is gone');
});

test('review r2: a job records folder that cannot be listed: nothing is touched, not even work folders without a record', async () => {
  const parent = parentDir();
  const d = leftover(parent, 'job-n', { pgid: 999999, start: '1', boot: 'x' });
  const j = jobsOf(parent);
  fs.chmodSync(j, 0o300);   // private (no group/other bits) but not listable
  try {
    const logs = [];
    const s = await cleanupLocalLeftovers(opts(parent, { log: (l) => logs.push(l) }));
    assert.deepStrictEqual(s, { folders: 0, stopped: 0, notOurs: 0, skipped: 0 });
    assert.ok(fs.existsSync(d), 'the work folder stays');
    assert.ok(logs.some(l => /could not be listed/.test(l)));
  } finally { fs.chmodSync(j, 0o700); }
});
