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
  const st = { imageLocalCommand: prog };
  const gen = createImageGen({ getSetting: (k) => st[k], spendRefusal: () => null, fetchImpl: async () => { throw new Error('no network'); }, workParent, ...extra });
  const call = (o = {}) => gen.generate({ agentName: 'agent-a', root, prompt: 'term', provider: 'local', reference: ref, ...o });
  const pidOf = (suffix) => Number(fs.readFileSync(logp + suffix, 'utf8').trim());
  const jobs = () => (fs.existsSync(workParent) ? fs.readdirSync(workParent).filter(n => n.startsWith('job-')) : []);
  const jobFile = () => { const j = jobs(); return j.length ? path.join(workParent, j[0], 'job.json') : null; };
  return { dir, prog, logp, root, ref, workParent, st, gen, call, pidOf, jobs, jobFile };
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
  assert.ok(!fs.existsSync(r.jobFile() + '.tmp'), 'the temporary file was renamed');
  assert.strictEqual(fs.statSync(r.workParent).mode & 0o077, 0, 'the parent is private');
  stopLocalJobs({ killAfterMs: 300, finalWaitMs: 500 });
  await settled;
});

test('stopLocalJobs: a program that exits on SIGTERM: group and its child are gone, the folder is removed, the pending call ends with an error', async () => {
  const r = rig();
  const { settled } = await running(r, 'term');
  const pid = r.pidOf('.pid'), child = r.pidOf('.child');
  const t0 = Date.now();
  const res = stopLocalJobs({ killAfterMs: 300, finalWaitMs: 500 });
  assert.deepStrictEqual(res, { stopped: 1, stillRunning: 0 });
  assert.ok(Date.now() - t0 < 1500, 'did not wait for the full grace');
  assert.strictEqual(alive(pid), false, 'the program is gone');
  assert.strictEqual(alive(child), false, 'the process the program started (same group) is gone too');
  assert.deepStrictEqual(r.jobs(), [], 'work folder removed');
  const e = await Promise.race([settled, sleep(4000).then(() => 'hang')]);
  assert.ok(e instanceof Error, 'the call ended with an error, not a hang: ' + String(e));
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
  assert.deepStrictEqual(stopLocalJobs({ killAfterMs: 300 }), { stopped: 0, stillRunning: 0 }, 'nothing registered any more');
});

test('stopLocalJobs: a program that ignores SIGTERM is killed after killAfterMs; gone; folder removed; bounded time', async () => {
  const r = rig();
  const { settled } = await running(r, 'stubborn');
  const pid = r.pidOf('.pid'), child = r.pidOf('.child');
  const t0 = Date.now();
  const res = stopLocalJobs({ killAfterMs: 300, finalWaitMs: 2000 });
  const took = Date.now() - t0;
  assert.deepStrictEqual(res, { stopped: 1, stillRunning: 0 });
  assert.ok(took >= 250, 'waited for the grace first: ' + took);
  assert.ok(took < 300 + 2000 + 1000, 'bounded: ' + took);
  assert.strictEqual(alive(pid), false); assert.strictEqual(alive(child), false, 'its child is gone too');
  assert.deepStrictEqual(r.jobs(), []);
  assert.ok((await Promise.race([settled, sleep(4000).then(() => 'hang')])) instanceof Error);
});

// ---- cleanupLocalLeftovers ----
function leftover(parent, name, rec, raw) {
  const d = path.join(parent, name); fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  if (raw !== undefined) fs.writeFileSync(path.join(d, 'job.json'), raw);
  else if (rec) fs.writeFileSync(path.join(d, 'job.json'), JSON.stringify(rec));
  fs.writeFileSync(path.join(d, 'input.png'), PNG);
  return d;
}
function parentDir() { const p = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'imgclean-'))), 'work'); fs.mkdirSync(p, { mode: 0o700 }); return p; }
function live(detached) { const c = spawn('sleep', ['30'], { detached, stdio: 'ignore' }); if (detached) c.unref(); return c; }
const opts = (workParent, extra = {}) => ({ workParent, killAfterMs: 300, finalWaitMs: 500, ...extra });

test('cleanup (a): a leftover folder whose record proves a live group is ours: the group is stopped and the folder removed', async () => {
  const parent = parentDir(); const c = live(true);
  await waitFor(() => c.pid && fs.existsSync(`/proc/${c.pid}/stat`));
  const d = leftover(parent, 'job-a', { pgid: c.pid, start: startOf(c.pid), boot: bootId() });
  const logs = [];
  const s = await cleanupLocalLeftovers(opts(parent, { log: (l) => logs.push(l) }));
  assert.deepStrictEqual(s, { folders: 1, stopped: 1, notOurs: 0 });
  assert.strictEqual(alive(c.pid), false);
  assert.ok(!fs.existsSync(d));
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 }, 'the picture queue slot was given back');
});

test('cleanup (b): a start time wrong by 1 is not ours: nothing signalled, folder removed, notOurs 1', async () => {
  const parent = parentDir(); const c = live(true);
  await waitFor(() => fs.existsSync(`/proc/${c.pid}/stat`));
  const d = leftover(parent, 'job-b', { pgid: c.pid, start: String(Number(startOf(c.pid)) + 1), boot: bootId() });
  const logs = [];
  try {
    const s = await cleanupLocalLeftovers(opts(parent, { log: (l) => logs.push(l) }));
    assert.deepStrictEqual(s, { folders: 1, stopped: 0, notOurs: 1 });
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
    assert.deepStrictEqual(s, { folders: 1, stopped: 0, notOurs: 1 });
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
    assert.deepStrictEqual(s, { folders: 1, stopped: 0, notOurs: 1 });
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
  assert.deepStrictEqual(await cleanupLocalLeftovers(opts(gone)), { folders: 0, stopped: 0, notOurs: 0 });
  assert.ok(Date.now() - t0 < 200);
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
    assert.deepStrictEqual(s, { folders: 0, stopped: 0, notOurs: 0 });
    assert.strictEqual(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep');
    assert.ok(fs.existsSync(path.join(target, 'job.json')));
    assert.ok(fs.existsSync(path.join(parent, 'other.txt')), 'a non job- entry is not touched');
    assert.strictEqual(alive(c.pid), true, 'the group the link pointed at was not signalled');
    // a parent that is group-readable is not trusted: nothing happens
    const d = leftover(parent, 'job-y', null, '{}');
    fs.chmodSync(parent, 0o755);
    const logs = [];
    assert.deepStrictEqual(await cleanupLocalLeftovers(opts(parent, { log: (l) => logs.push(l) })), { folders: 0, stopped: 0, notOurs: 0 });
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

test('server.js: the shutdown stops local jobs first; the start cleans up leftovers', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const i = src.indexOf('function gracefulShutdown');
  const body = src.slice(i, src.indexOf('\n}\n', i));
  // 3 s + 1 s: scripts/restart.sh force-stops the hub 5 s after its own stop signal
  assert.match(body, /require\('\.\/lib\/image-gen'\)\.stopLocalJobs\(\{ killAfterMs: 3000, finalWaitMs: 1000, log: console\.log \}\)/);
  assert.ok(body.indexOf('stopLocalJobs') < body.indexOf('flushActiveResponses();'), 'stopped before anything slower');
  const j = src.indexOf('server.listen(PORT, HOST, () => {');
  assert.ok(j > 0);
  assert.match(src.slice(j, j + 1500), /require\('\.\/lib\/image-gen'\)\.cleanupLocalLeftovers\(\{ log: console\.log \}\)\.then\(/);
});
