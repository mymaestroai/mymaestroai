'use strict';
// generate_image provider "local": a picture-editing program on this computer, run by the hub itself.
// The fake editor is a small bash script written by the test; its behaviour is chosen by the instruction text
// (the hub gives the program a minimal environment, so no variables can steer it).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createImageGen, describe, localQueueState } = require('../lib/image-gen');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f6d0000000049454e44ae426082', 'hex');

function fakeScript(dir) {
  const log = path.join(dir, 'log');
  const file = path.join(dir, 'imgedit');
  fs.writeFileSync(file, `#!/bin/bash
LOG="${log}"
printf '%s\\n' "$@" > "$LOG.lastargs"
printf '%s\\n' "$@" >> "$LOG.args"
in="$1"; mode="$2"; shift 2
out=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; *) shift;; esac; done
env > "$LOG.env"
echo "start $(date +%s%N)" >> "$LOG.times"
if [ -f "$LOG.pid" ]; then p=$(cat "$LOG.pid"); s=$(cut -d' ' -f3 /proc/$p/stat 2>/dev/null); if [ -n "$s" ] && [ "$s" != Z ]; then echo alive >> "$LOG.prevalive"; fi; fi
case "$mode" in
  stubborn) trap '' TERM; echo partial > "$out"; sleep 60 & echo $! > "$LOG.pid"; wait; exit 0;;
  fail) echo "boom: model exploded" >&2; exit 3;;
  nowrite) echo "$out"; exit 0;;
  other) cp "$in" "$out"; echo /somewhere/else.png; exit 0;;
  text) echo "not an image at all" > "$out"; echo "$out"; exit 0;;
  sleep) echo partial > "$out"; sleep 30 & echo $! > "$LOG.pid"; wait; exit 0;;
  slow) sleep 0.4;;
  seedrep) echo "loading" >&2; echo "editing (8 steps, seed 4242, 512x512)" >&2;;
esac
cp "$in" "$out"
echo "end $(date +%s%N)" >> "$LOG.times"
echo "$out"
`, { mode: 0o755 });
  return { file, log };
}

function rig({ settings = {}, spend = null } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'imgloc-')));
  const fake = fakeScript(dir);
  const root = path.join(dir, 'owner-files'); const ws = path.join(dir, 'agent-a-ws');
  fs.mkdirSync(root); fs.mkdirSync(ws);
  const ref = path.join(root, 'photo.png'); fs.writeFileSync(ref, PNG);
  const st = { imageLocalCommand: fake.file, ...settings };
  const spendCalls = []; const keyCalls = [];
  const gen = createImageGen({
    getProviderKey: (p) => { keyCalls.push(p); return null; },
    getSetting: (k) => st[k],
    spendRefusal: (a) => { spendCalls.push(a); return spend; },
    fetchImpl: async () => { throw new Error('no network for local'); },
    jobsDir: path.join(dir, 'jobs'),   // never the real data folder
  });
  const call = (o = {}) => gen.generate({ agentName: 'agent-a', root, extraRoots: [ws], prompt: 'ok', provider: 'local', reference: ref, ...o });
  return { dir, fake, root, ws, ref, st, gen, call, spendCalls, keyCalls };
}
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
const alive = (pid) => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2, s.lastIndexOf(')') + 3) !== 'Z'; } catch { return false; } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// the path the agent gets must lead to the bytes the fake editor wrote (it copies the reference, which is PNG)
const assertWritten = (out, expected = PNG) => assert.ok(fs.readFileSync(out.path).equals(expected), 'out.path leads to the written bytes');

test('local success: png under <root>/images, markdown, provider local, the exact arguments, no key and no spend gate', async () => {
  const r = rig();
  const out = await r.call({ prompt: 'ok' });
  assert.deepStrictEqual([out.provider, out.model, out.edited], ['local', 'local', true]);
  assert.ok(out.path.startsWith(path.join(r.root, 'images') + path.sep) && out.path.endsWith('.png'));
  assertWritten(out);
  assert.match(out.markdown, /^!\[ok\]\(.*\.png\)$/);
  const a = lines(r.fake.log + '.lastargs');
  assert.strictEqual(a.length, 4, 'no --mask / --seed when not given');
  assert.deepStrictEqual([a[1], a[2]], ['ok', '-o']);
  assert.strictEqual(path.dirname(a[0]), path.dirname(a[3]));
  assert.strictEqual(path.basename(a[0]), 'input.png'); assert.strictEqual(path.basename(a[3]), 'output.png');
  assert.deepStrictEqual(r.spendCalls, [], 'spend gate not called for local');
  assert.deepStrictEqual(r.keyCalls, [], 'no API key asked for');
  assert.match(describe(out), /^Picture edited with the picture model on this computer in [\d.]+ s/);
  const again = await r.call({ prompt: 'ok' });
  assertWritten(again);
  assert.notStrictEqual(again.path, out.path);
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local: mask and seed are passed only when given; size other than the default is said to be ignored', async () => {
  const r = rig();
  const mask = path.join(r.ws, 'mask.png'); fs.writeFileSync(mask, PNG);
  const out = await r.call({ mask, seed: 7, size: 'landscape' });
  const a = lines(r.fake.log + '.lastargs');
  assert.deepStrictEqual([a[1], a[2], a[4], a[6], a[7]], ['ok', '-o', '--mask', '--seed', '7']);
  assert.strictEqual(path.basename(a[5]), 'mask.png'); assert.strictEqual(path.dirname(a[5]), path.dirname(a[3]));
  assert.ok(out.path.startsWith(path.join(r.root, 'images')));
  assertWritten(out);
  assert.match(out.note, /size was ignored/);
  assert.doesNotMatch((await r.call()).note || '', /size was ignored/);
});

test('local refusals: not set up, command not absolute / missing / not executable, no reference', async () => {
  const r = rig({ settings: { imageLocalCommand: '' } });
  await assert.rejects(r.call(), (e) => e.status === 503 && /No picture model is set up on this computer/.test(e.message));
  r.st.imageLocalCommand = 'imgedit';
  await assert.rejects(r.call(), (e) => e.status === 503 && /command is not usable: it is not an absolute path/.test(e.message));
  r.st.imageLocalCommand = path.join(r.dir, 'nope');
  await assert.rejects(r.call(), (e) => e.status === 503 && /not usable: the file does not exist\. The owner can fix it in Settings \(Local picture model\)/.test(e.message));
  const plain = path.join(r.dir, 'plain'); fs.writeFileSync(plain, 'x', { mode: 0o644 }); r.st.imageLocalCommand = plain;
  await assert.rejects(r.call(), (e) => e.status === 503 && /not executable/.test(e.message));
  r.st.imageLocalCommand = r.fake.file;
  await assert.rejects(r.call({ reference: null }), (e) => e.status === 400 && /edits a picture you give it: pass reference/.test(e.message));
  assert.ok(!fs.existsSync(path.join(r.root, 'images')), 'nothing ran, nothing made');
});

test('local paths: reference outside the folders, via a symlink, mask outside, wrong types', async () => {
  const r = rig();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'imgother-')); const outside = path.join(other, 'x.png'); fs.writeFileSync(outside, PNG);
  await assert.rejects(r.call({ reference: outside }), /must be in your own Files folder or workspace/);
  const link = path.join(r.root, 'link.png'); fs.symlinkSync(outside, link);
  await assert.rejects(r.call({ reference: link }), /not a symbolic link/);
  const inLink = path.join(r.root, 'inlink.png'); fs.symlinkSync(r.ref, inLink);
  await assert.rejects(r.call({ reference: inLink }), /not a symbolic link/, 'even a link that points inside is refused');
  const dirLink = path.join(r.root, 'dirlink'); fs.symlinkSync(other, dirLink);
  await assert.rejects(r.call({ reference: path.join(dirLink, 'x.png') }), /must be in your own Files folder or workspace/, 'a folder link leading out is caught by the real path');
  await assert.rejects(r.call({ mask: outside }), /mask image must be in your own Files folder or workspace/);
  const jm = path.join(r.root, 'm.jpg'); fs.writeFileSync(jm, PNG);
  await assert.rejects(r.call({ mask: jm }), /mask image must be png/);
  fs.writeFileSync(path.join(r.root, 'n.txt'), 'x');
  await assert.rejects(r.call({ reference: path.join(r.root, 'n.txt') }), /must be png, jpg, jpeg, webp/);
  await assert.rejects(r.call({ reference: 'photo.png' }), /absolute path/);
  assert.ok(!fs.existsSync(r.fake.log + '.args'), 'the program never ran');
});

test('local: images folder that is a symlink is refused', async () => {
  const r = rig(); const other = fs.mkdtempSync(path.join(os.tmpdir(), 'imgother-'));
  fs.symlinkSync(other, path.join(r.root, 'images'));
  await assert.rejects(r.call(), /symbolic link/);
  assert.deepStrictEqual(fs.readdirSync(other), []);
});

test('local failures: exit code reason, no output, wrong last line, not a picture; partial files removed', async () => {
  const r = rig();
  await assert.rejects(r.call({ prompt: 'fail' }), (e) => e.status === 502 && /failed: boom: model exploded$/.test(e.message));
  await assert.rejects(r.call({ prompt: 'nowrite' }), (e) => e.status === 502 && /left no usable picture/.test(e.message));
  await assert.rejects(r.call({ prompt: 'other' }), (e) => e.status === 502 && /different output path/.test(e.message));
  await assert.rejects(r.call({ prompt: 'text' }), (e) => e.status === 502 && /left no usable picture/.test(e.message));
  assert.ok(!fs.existsSync(path.join(r.root, 'images')) || fs.readdirSync(path.join(r.root, 'images')).length === 0, 'no leftovers');
  assert.ok(!fs.existsSync(workOf(r)), 'work folder removed');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local timeout: 504, the whole process group is gone, partial file removed, environment has no hub secrets', async () => {
  const r = rig();
  const t0 = Date.now();
  await assert.rejects(r.call({ prompt: 'sleep', localTimeoutMs: 1000 }), (e) => e.status === 504 && /did not finish within 1 minute; it was stopped/.test(e.message));
  assert.ok(Date.now() - t0 < 8000);
  const pid = Number(fs.readFileSync(r.fake.log + '.pid', 'utf8').trim());
  await sleep(200);
  assert.strictEqual(alive(pid), false, 'the editor\'s child process is gone');
  assert.ok(!fs.existsSync(path.join(r.root, 'images')) || fs.readdirSync(path.join(r.root, 'images')).length === 0);
  assert.ok(!fs.existsSync(workOf(r)), 'partial file and work folder removed');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local environment: no variable ending in _KEY or _TOKEN reaches the program', async () => {
  const r = rig();
  process.env.HUBTEST_API_KEY = 'secret-a'; process.env.HUBTEST_ACCESS_TOKEN = 'secret-b';
  try { await r.call(); } finally { delete process.env.HUBTEST_API_KEY; delete process.env.HUBTEST_ACCESS_TOKEN; }
  const names = lines(r.fake.log + '.env').map(l => l.split('=')[0]);
  assert.ok(!names.some(n => /(_KEY|_TOKEN)$/.test(n)), names.join(','));
  assert.ok(names.includes('PATH'));
  assert.doesNotMatch(fs.readFileSync(r.fake.log + '.env', 'utf8'), /secret-[ab]/);
});

test('local queue: two calls run one after the other; the 5th concurrent call is busy; the queue frees after an error', async () => {
  const r = rig();
  const two = await Promise.all([r.call({ prompt: 'slow' }), r.call({ prompt: 'slow' })]);
  const ts = lines(r.fake.log + '.times').map(l => l.split(' ')).map(([k, v]) => [k, BigInt(v)]);
  assert.deepStrictEqual(ts.map(t => t[0]), ['start', 'end', 'start', 'end'], 'no overlap');
  assert.ok(ts[2][1] >= ts[1][1]);
  assert.ok(two.some(o => /waited \d+ s for the picture model/.test(o.note || '') || o.ms >= 0));
  // five at once: 1 running + 3 waiting, the 5th refused at once
  const all = await Promise.allSettled([1, 2, 3, 4, 5].map(() => r.call({ prompt: 'slow' })));
  const rej = all.filter(x => x.status === 'rejected');
  assert.strictEqual(rej.length, 1);
  assert.strictEqual(rej[0].reason.status, 429);
  assert.match(rej[0].reason.message, /busy with other pictures; try again in a few minutes/);
  assert.strictEqual(all.filter(x => x.status === 'fulfilled').length, 4);
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
  await assert.rejects(r.call({ prompt: 'fail' }));
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
  await r.call({ prompt: 'ok' });
});

test('local queue: a waiting call says how long it waited', async () => {
  const r = rig();
  let t = 1_760_000_000_000;
  const gen = createImageGen({ getSetting: (k) => r.st[k], spendRefusal: () => null, now: () => t, jobsDir: path.join(r.dir, 'jobs') });
  const mk = () => gen.generate({ agentName: 'agent-a', root: r.root, prompt: 'slow', provider: 'local', reference: r.ref });
  const a = mk(); const b = mk(); t += 5000;
  const [, second] = await Promise.all([a, b]);
  assert.match(second.note || '', /waited \d+ s for the picture model/);
});

test('local members: refused unless imageLocalMembers is true; cloud providers unaffected', async () => {
  const r = rig();
  await assert.rejects(r.call({ memberOwned: true }), (e) => e.status === 403 && /not open to members' agents.*Local picture model for members/.test(e.message));
  r.st.imageLocalMembers = false;
  await assert.rejects(r.call({ memberOwned: true }), /not open to members/);
  r.st.imageLocalMembers = true;
  assert.strictEqual((await r.call({ memberOwned: true })).provider, 'local');
  assert.strictEqual((await r.call({ memberOwned: false })).provider, 'local');
});

test('imageEditProvider local is used for an edit without a provider, not for a new picture', async () => {
  const r = rig({ settings: { imageEditProvider: 'local' } });
  const out = await r.call({ provider: undefined });
  assert.strictEqual(out.provider, 'local');
  // no reference: today's rule (google by default, which has no key here)
  await assert.rejects(r.call({ provider: undefined, reference: null }), /No Google \(Gemini\) API key/);
  // imageProvider is the fallback for edits when imageEditProvider is unset
  delete r.st.imageEditProvider; r.st.imageProvider = 'local';
  assert.strictEqual((await r.call({ provider: undefined })).provider, 'local');
  // an explicit provider wins over the settings
  r.st.imageEditProvider = 'local';
  await assert.rejects(r.call({ provider: 'openai' }), /No OpenAI API key/);
});

// ---- A2: the program never touches the agent's folder ----
const workOf = (r) => path.dirname(lines(r.fake.log + '.lastargs')[3]);

test('local A2: the program gets private paths in os.tmpdir(), never in the agent\'s folder; the work folder is gone after success, failure, timeout', async () => {
  const r = rig();
  await r.call();
  let a = lines(r.fake.log + '.lastargs'); let w = workOf(r);
  assert.ok(isInside(a[0], os.tmpdir()) && isInside(a[3], os.tmpdir()), 'input and -o are in the temp folder');
  assert.ok(!isInside(a[0], r.root) && !isInside(a[3], r.root) && !isInside(a[0], r.ws));
  assert.ok(!fs.existsSync(w), 'gone after success');
  await assert.rejects(r.call({ prompt: 'fail' }));
  assert.ok(!fs.existsSync(workOf(r)), 'gone after failure');
  await assert.rejects(r.call({ prompt: 'sleep', localTimeoutMs: 1000 }));
  assert.ok(!fs.existsSync(workOf(r)), 'gone after timeout');
  const mask = path.join(r.ws, 'mask.png'); fs.writeFileSync(mask, PNG);
  await r.call({ mask }); a = lines(r.fake.log + '.lastargs');
  assert.ok(isInside(a[5], os.tmpdir()) && !fs.existsSync(path.dirname(a[5])), 'mask copied into the work folder too');
});
function isInside(p, dir) { const rel = path.relative(dir, p); return !rel.startsWith('..') && !path.isAbsolute(rel); }

test('local A2: links pre-made at the names in images/ are never written through; the picture lands on a free name', async () => {
  const r = rig(); const victim = path.join(r.dir, 'victim.txt');
  fs.mkdirSync(path.join(r.root, 'images'));
  fs.symlinkSync(victim, path.join(r.root, 'images', 'pic.png'));
  fs.symlinkSync(victim, path.join(r.root, 'images', 'pic-2.png'));
  const out = await r.call({ filename: 'pic' });
  assert.ok(!fs.existsSync(victim), 'nothing was created through the links');
  assert.strictEqual(path.basename(out.path), 'pic-3.png');
  assertWritten(out);
});

test('local A2: a regular reference in the folder is accepted; a swapped-in link is refused', async () => {
  const r = rig();
  const okOut = await r.call();
  assert.strictEqual(okOut.provider, 'local'); assertWritten(okOut);
  const outside = path.join(r.dir, 'outside.png'); fs.writeFileSync(outside, PNG);
  const l = path.join(r.ws, 'l.png'); fs.symlinkSync(outside, l);
  await assert.rejects(r.call({ reference: l }), /not a symbolic link/);
});

test('local A2: a member whose owner lookup throws counts as a member (generate path and source)', async () => {
  const r = rig();
  await assert.rejects(r.call({ memberOwned: true }), /not open to members/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const body = src.slice(src.indexOf('async function isMemberOwnedAgent'), src.indexOf('async function handleGenerateImage'));
  assert.match(body, /catch \{ return true; \}/);
  assert.doesNotMatch(body, /catch\(\(\) => null\)|\.catch\(/);
});

// ---- A3: review fixes ----
test('local A3: an instruction starting with a dash is refused before anything runs', async () => {
  const r = rig();
  for (const bad of ['--mask=/etc/passwd', '-h', '  --seed 3']) {
    await assert.rejects(r.call({ prompt: bad }), (e) => e.status === 400 && /The instruction must not start with a dash\./.test(e.message));
  }
  assert.ok(!fs.existsSync(r.fake.log + '.args'), 'the program never ran');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
  assert.strictEqual((await r.call({ prompt: 'a - b' })).provider, 'local');
});

test('local A3/A4: the images folder swapped for a link at the last moment: no picture bytes stay outside, nothing outside is deleted, 409 is said', async () => {
  const r = rig(); const other = fs.mkdtempSync(path.join(os.tmpdir(), 'imgother-'));
  // an unrelated file already lives where the link points to, under the name the picture would first try
  fs.writeFileSync(path.join(other, 'pic.png'), 'UNRELATED');
  const swap = (dir) => { fs.rmSync(dir, { recursive: true, force: true }); fs.symlinkSync(other, dir); };
  const before = fs.readdirSync(other).sort();
  await assert.rejects(r.call({ filename: 'pic', beforeSave: swap }), (e) => e.status === 409 && /images folder is a symbolic link; the picture was not made\./.test(e.message));
  assert.deepStrictEqual(fs.readdirSync(other).sort(), before, 'the outside folder listing is exactly unchanged');
  assert.strictEqual(fs.readFileSync(path.join(other, 'pic.png'), 'utf8'), 'UNRELATED', 'the unrelated file is untouched');
  // and normally the picture is written through the checked file
  const r2 = rig(); const out = await r2.call();
  assertWritten(out);
  assert.strictEqual(fs.statSync(out.path).mode & 0o777, 0o644);
});

test('local A6: the images folder swapped for a link AFTER it was opened: 409 (the returned path would not lead to the file), nothing outside', async () => {
  const r = rig(); const other = fs.mkdtempSync(path.join(os.tmpdir(), 'imgother-'));
  const moved = path.join(r.root, 'images-moved');
  const swap = (dir) => { fs.renameSync(dir, moved); fs.symlinkSync(other, dir); };
  await assert.rejects(r.call({ filename: 'held', afterPin: swap }), (e) => e.status === 409 && /Your images folder changed while the picture was being saved; the picture was not saved where you can find it\./.test(e.message));
  assert.deepStrictEqual(fs.readdirSync(other), [], 'nothing appears in the outside folder');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local A6: the images folder replaced by a different real folder after it was opened: 409 (the path leads to another file)', async () => {
  const r = rig();
  const moved = path.join(r.root, 'images-moved');
  const swap = (dir) => { fs.renameSync(dir, moved); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'held.png'), 'OTHER'); };
  await assert.rejects(r.call({ filename: 'held', afterPin: swap }), (e) => e.status === 409 && /not saved where you can find it/.test(e.message));
  assert.strictEqual(fs.readFileSync(path.join(r.root, 'images', 'held.png'), 'utf8'), 'OTHER', 'the other file is untouched');
});

test('local r5: an unreadable /proc entry counts only when it is the hub user\'s own (another user\'s process cannot be in the group)', { skip: typeof process.getuid !== 'function' || !fs.existsSync('/proc/self') }, () => {
  const { _ownEntry } = require('../lib/image-gen');
  const uid = process.getuid();
  assert.strictEqual(_ownEntry(String(process.pid), uid), true, 'our own process is ours');
  assert.strictEqual(_ownEntry(String(process.pid), uid + 1), false, 'a process of another user is not');
  assert.strictEqual(_ownEntry('999999999', uid), false, 'a vanished entry is skipped');
  assert.strictEqual(_ownEntry(String(process.pid), null), true, 'without getuid every entry counts, as before');
});

test('local A6: _groupGoneDecision: ESRCH is gone; zombies need two scans 200 ms apart; unreadable, no member seen, or any live member is not gone', () => {
  const { _groupGoneDecision } = require('../lib/image-gen');
  const esrch = () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e; };
  const alivePg = () => {};   // kill(-pgid, 0) succeeds
  // call k sees scans[k] and the clock times[k]
  const mk = (scans, kill, times) => { let k = -1; const state = {}; return () => { k++; return _groupGoneDecision(5, { scan: () => scans[Math.min(k, scans.length - 1)], kill, now: () => times[Math.min(k, times.length - 1)] }, state); }; };
  assert.strictEqual(mk([{ live: 3, dead: 0, unreadable: 0 }], esrch, [0])(), true, 'ESRCH: gone');
  const z = { live: 0, dead: 2, unreadable: 0 };
  const two = mk([z, z], alivePg, [1000, 1200]);
  assert.strictEqual(two(), false, 'one zombie-only scan: not yet');
  assert.strictEqual(two(), true, 'two zombie-only scans 200 ms apart: gone');
  const tooSoon = mk([z, z], alivePg, [1000, 1050]);
  tooSoon(); assert.strictEqual(tooSoon(), false, 'second scan too soon');
  const withUnreadable = mk([z, { live: 0, dead: 2, unreadable: 1 }], alivePg, [1000, 1200]);
  withUnreadable(); assert.strictEqual(withUnreadable(), false, 'zombie-only + unreadable: not gone');
  const resets = mk([z, { live: 1, dead: 1, unreadable: 0 }, z], alivePg, [1000, 1200, 1400]);
  resets(); resets(); assert.strictEqual(resets(), false, 'a live member in between starts the count again');
  assert.strictEqual(mk([{ live: 0, dead: 0, unreadable: 0 }], alivePg, [0])(), false, 'no member seen while kill succeeds: not gone');
  assert.strictEqual(mk([{ live: 1, dead: 0, unreadable: 0 }], alivePg, [0])(), false, 'a live member: not gone');
  assert.strictEqual(mk([null], alivePg, [0])(), false, 'no /proc: not gone');
});

test('local A5: _statGroupState reads /proc stat lines (comm may hold spaces and parentheses)', () => {
  const { _statGroupState } = require('../lib/image-gen');
  assert.deepStrictEqual(_statGroupState('1234 (node) S 1 4321 4321 0 -1 4194560 100'), { state: 'S', pgrp: 4321 });
  assert.deepStrictEqual(_statGroupState('1235 (sh) Z 1234 4321 4321 0 -1 4194560 0'), { state: 'Z', pgrp: 4321 });
  assert.deepStrictEqual(_statGroupState('1236 (other) R 1 999 999 0 -1 0 0'), { state: 'R', pgrp: 999 });
  assert.deepStrictEqual(_statGroupState('1237 (a) (b) S 1 4321 4321 0 -1 0 0'), { state: 'S', pgrp: 4321 });
  assert.deepStrictEqual(_statGroupState('1237 (we ) ( ird) S 1 77 77 0'), { state: 'S', pgrp: 77 });
  assert.strictEqual(_statGroupState('garbage'), null);
});

test('local A3: a reference over 20 MB is refused', async () => {
  const r = rig();
  const big = path.join(r.root, 'big.png'); fs.writeFileSync(big, PNG); fs.truncateSync(big, 21 * 1024 * 1024);
  await assert.rejects(r.call({ reference: big }), /must be a file under 20 MB/);
  assert.ok(!fs.existsSync(r.fake.log + '.args'));
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local A3: a program that ignores the stop signal is killed, and the next queued call starts only after it is gone', async () => {
  const r = rig();
  const a = r.call({ prompt: 'stubborn', localTimeoutMs: 500, localKillAfterMs: 1200 });
  const b = r.call({ prompt: 'ok' });
  const [ra, rb] = await Promise.allSettled([a, b]);
  assert.strictEqual(ra.status, 'rejected');
  assert.ok(ra.reason.status === 504 && /did not finish within 1 minute; it was stopped\./.test(ra.reason.message));
  assert.doesNotMatch(ra.reason.message, /may still be running/);
  assert.strictEqual(rb.status, 'fulfilled', rb.reason && rb.reason.message);
  const pid = Number(fs.readFileSync(r.fake.log + '.pid', 'utf8').trim());
  assert.strictEqual(alive(pid), false, 'the stubborn child is gone');
  assert.ok(!fs.existsSync(r.fake.log + '.prevalive'), 'it was already gone when the second call started');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local A3: the setting cleared while a call waits applies to that call', async () => {
  const r = rig();
  const a = r.call({ prompt: 'slow' }); const b = r.call();
  await sleep(150);   // a is running now
  r.st.imageLocalCommand = '';
  assert.strictEqual((await a).provider, 'local', 'the running call is not affected');
  await assert.rejects(b, (e) => e.status === 503 && /No picture model is set up/.test(e.message));
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local A3: imageLocalMembers turned off while a member call waits gives 403', async () => {
  const r = rig({ settings: { imageLocalMembers: true } });
  const a = r.call({ prompt: 'slow', memberOwned: true }); const b = r.call({ memberOwned: true });
  await sleep(150);
  r.st.imageLocalMembers = false;
  await a;
  await assert.rejects(b, (e) => e.status === 403 && /not open to members/.test(e.message));
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local A4: imageEditProvider local never falls back to a cloud service: plain local errors plus a hint, no fetch, no key lookup', async () => {
  const r = rig({ settings: { imageEditProvider: 'local', imageProvider: 'openai' } });
  const hint = / To use a cloud service for this picture instead, pass provider google or openai\.$/;
  r.st.imageLocalCommand = '';
  await assert.rejects(r.call({ provider: undefined }), (e) => e.status === 503 && /No picture model is set up/.test(e.message) && hint.test(e.message));
  // an explicit local gets the plain error without the hint
  await assert.rejects(r.call({ provider: 'local' }), (e) => e.status === 503 && /No picture model is set up/.test(e.message) && !/cloud service/.test(e.message));
  // member without access
  r.st.imageLocalCommand = r.fake.file;
  await assert.rejects(r.call({ provider: undefined, memberOwned: true }), (e) => e.status === 403 && /not open to members/.test(e.message) && hint.test(e.message));
  await assert.rejects(r.call({ provider: 'local', memberOwned: true }), (e) => e.status === 403 && !/cloud service/.test(e.message));
  assert.deepStrictEqual(r.keyCalls, [], 'no cloud key was even looked up (so no fetch could be made)');
  // usable again -> local
  assert.strictEqual((await r.call({ provider: undefined })).provider, 'local');
  // no imageProvider at all: still local, not google
  delete r.st.imageProvider; r.st.imageLocalCommand = '';
  await assert.rejects(r.call({ provider: undefined }), (e) => /No picture model is set up/.test(e.message) && hint.test(e.message));
  assert.deepStrictEqual(r.keyCalls, []);
});

test('local A4: a stopped program that is still alive keeps the queue closed until its group is gone; the slot is released once', async () => {
  const r = rig(); const logs = [];
  let gone = false;
  const groupGoneCheck = () => gone;   // simulates "still alive" (a real child ignoring TERM and KILL cannot be made)
  const a = r.call({ prompt: 'sleep', localTimeoutMs: 300, localKillAfterMs: 100, localGraceMs: 300, groupGoneCheck, log: (l) => logs.push(l) });
  await assert.rejects(a, (e) => e.status === 504 && /may still be running; the next picture waits/.test(e.message));   // the caller is answered at once
  assert.deepStrictEqual(localQueueState(), { running: true, waiting: 0 });
  const b = r.call({ prompt: 'ok', groupGoneCheck, log: (l) => logs.push(l) });
  let bDone = false; b.then(() => { bDone = true; }, () => { bDone = true; });
  await sleep(1600);   // more than one 1 s poll
  assert.strictEqual(bDone, false, 'the queued call has not started');
  assert.deepStrictEqual(localQueueState(), { running: true, waiting: 1 });
  assert.strictEqual(lines(r.fake.log + '.times').filter(l => l.startsWith('start')).length, 1, 'the program ran only once so far');
  gone = true;
  const keepAlive = setInterval(() => {}, 100);   // the hub's release poll is unref'd; a test has nothing else keeping node running
  const rb = await b; clearInterval(keepAlive);
  assert.strictEqual(rb.provider, 'local');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
  assert.strictEqual(logs.filter(l => /is gone; the picture queue is open again/.test(l)).length, 1, 'one line when released');
  await sleep(1200);
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 }, 'released once, not again');
});

// ---- seed ----
test('local seed: --seed N is passed only when a seed is given; a digit string is accepted as a number', async () => {
  const r = rig();
  await r.call({ seed: 7 });
  let a = lines(r.fake.log + '.lastargs');
  assert.deepStrictEqual(a.slice(4), ['--seed', '7']);
  await r.call();
  a = lines(r.fake.log + '.lastargs');
  assert.strictEqual(a.length, 4); assert.ok(!a.includes('--seed'));
  await r.call({ seed: '12' });
  a = lines(r.fake.log + '.lastargs');
  assert.deepStrictEqual(a.slice(4), ['--seed', '12']);
  await r.call({ seed: 0 });
  assert.deepStrictEqual(lines(r.fake.log + '.lastargs').slice(4), ['--seed', '0'], 'zero is a seed');
  await r.call({ seed: 4294967295 });
  assert.deepStrictEqual(lines(r.fake.log + '.lastargs').slice(4), ['--seed', '4294967295']);
});

test('local seed: -1, 1.5, 4294967296, "abc" are refused with the sentence and the program never runs (every provider)', async () => {
  const r = rig();
  for (const bad of [-1, 1.5, 4294967296, 'abc', '-3', '1.5', 'NaN', NaN, true]) {
    for (const provider of ['local', 'google', 'openai']) {
      await assert.rejects(r.call({ seed: bad, provider }), (e) => e.status === 400 && e.message === 'seed must be a whole number from 0 to 4294967295.', `${String(bad)} / ${provider}`);
    }
  }
  assert.ok(!fs.existsSync(r.fake.log + '.args'), 'the program never ran');
  assert.deepStrictEqual(r.keyCalls, [], 'refused before any provider work');
  assert.deepStrictEqual(localQueueState(), { running: false, waiting: 0 });
});

test('local seed: a seed the program reports on stderr is told to the agent; the last report wins; none reported but given: "Seed given: N (the picture model did not confirm it)."; neither: no line', async () => {
  const r = rig();
  const rep = await r.call({ prompt: 'seedrep' });
  assert.strictEqual(rep.seed, 4242);
  assert.match(describe(rep), /\nSeed used: 4242 \(pass seed 4242 to get the same result again\)\./);
  const repGiven = await r.call({ prompt: 'seedrep', seed: 5 });
  assert.strictEqual(repGiven.seed, 4242, 'what the program reports is what was used');
  assert.match(describe(repGiven), /Seed used: 4242 \(pass seed 4242/);
  const given = await r.call({ seed: 9 });
  assert.match(describe(given), /\nSeed given: 9 \(the picture model did not confirm it\)\.(\n|$)/);
  assert.doesNotMatch(describe(given), /pass seed|Seed used/);
  const none = await r.call();
  assert.doesNotMatch(describe(none), /Seed used/);
  assert.strictEqual(none.seed, undefined);
});

test('seed with a cloud provider: a valid seed is ignored and the note says so, with an existing note kept', async () => {
  const calls = [];
  const gen = createImageGen({
    getProviderKey: () => 'k', getSetting: () => undefined, spendRefusal: () => null,
    fetchImpl: async (url, opts) => { calls.push(opts.body); return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }, { text: 'a nice one' }] } }] }) }; },
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'imgseed-'));
  const sentence = 'seed applies to the picture model on this computer only, so it was ignored.';
  const out = await gen.generate({ agentName: 'agent-a', root, prompt: 'a cat', provider: 'google', seed: 5 });
  assert.strictEqual(out.note, 'a nice one ' + sentence);
  assert.doesNotMatch(calls[0], /seed/, 'the seed is not sent to the cloud');
  const out2 = await gen.generate({ agentName: 'agent-a', root, prompt: 'a cat', provider: 'google' });
  assert.doesNotMatch(out2.note || '', /seed/);
});

test('seed is in the generate_image tool: props, zod schema and handler', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /seed: \{ type: 'integer', description: 'local only: a whole number \(0 to 4294967295\)/);
  assert.match(src, /seed: z\.number\(\)\.int\(\)\.min\(0\)\.max\(4294967295\)\.optional\(\)/);
  assert.match(src, /mask: args\.mask \|\| null, seed: args\.seed,/);
});
