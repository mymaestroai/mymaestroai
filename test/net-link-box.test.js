'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLinkBox } = require('../lib/net/link-box');

const ID = 'peer-a-link1';
const TAG = 'abcd1234ef56';
const INST = 'abcd0123';
const NAME = `mm-link-${INST}-${ID}-${TAG}`;

// a fake docker: `names` is the set of containers that exist; rm -f removes (unless rmFails)
function setup({ getLimits, existing = [], dockerMissing = false, rmFails = false, stillThere = false } = {}) {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
  const calls = [];
  const names = new Set(existing);
  const timers = [];
  const run = async (args, opts) => {
    calls.push({ args, opts });
    if (dockerMissing) return { stdout: '', stderr: 'docker: not found', code: 127 };
    if (args[0] === 'inspect') return names.has(args[args.length - 1]) ? { stdout: 'deadbeef01', stderr: '', code: 0 } : { stdout: '', stderr: 'No such object', code: 1 };
    if (args[0] === 'rm') { if (rmFails) return { stdout: '', stderr: 'permission denied', code: 1 }; if (!stillThere) names.delete(args[2]); return { stdout: '', stderr: '', code: 0 }; }
    if (args[0] === 'ps') return { stdout: 'aaaa1111\nbbbb2222\n', stderr: '', code: 0 };
    if (args[0] === 'run') { names.add(args[2]); return { stdout: 'cid', stderr: '', code: 0 }; }
    return { stdout: 'ok', stderr: '', code: 0 };
  };
  const box = createLinkBox({ run, image: 'img:test', hubHome, getLimits, installTag: INST, setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } });
  return { box, calls, hubHome, names, timers, run };
}

test('docker run flags are exact: tmpfs /work, memory-swap, labels, only the knowledge mount', async () => {
  const { box, calls, hubHome } = setup({ getLimits: () => ({ cpus: 1, memMb: 2048, pids: 64, workMb: 512 }) });
  const kd = path.join(hubHome, 'data/net/links', ID, 'knowledge-t1');
  const r = await box.startTask(ID, TAG, { knowledgeDir: kd });
  assert.deepStrictEqual(r, { name: NAME });
  assert.strictEqual(fs.statSync(path.join(hubHome, 'data/net/links', ID)).mode & 0o777, 0o700, 'the link folder stays private');
  assert.ok(!fs.existsSync(path.join(hubHome, 'data/net/links', ID, 'files')), 'no files folder any more');
  const run = calls.find(c => c.args[0] === 'run').args;
  const cpus = Math.min(1, os.cpus().length);
  assert.deepStrictEqual(run, [
    'run', '--name', NAME, '-d', '--init', '--network', 'none',
    '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--read-only', '--tmpfs', '/tmp:rw,size=256m,mode=1777', '--tmpfs', '/work:rw,size=512m,mode=1777',
    '--cpus', String(cpus), '--memory', '2048m', '--memory-swap', '2048m', '--pids-limit', '64',
    '--label', 'mm.link=' + ID, '--label', 'mm.install=' + INST, '--label', 'mm.task=' + TAG,
    '-v', kd + ':/knowledge:ro', 'img:test', 'sleep', 'infinity',
  ]);
});

test('no rw host mount, ever; no knowledgeDir means no mount at all', async () => {
  const { box, calls } = setup();
  await box.startTask(ID, TAG);
  const run = calls.find(c => c.args[0] === 'run').args;
  assert.ok(!run.includes('-v'));
  assert.ok(!run.some(a => /:rw$/.test(a) && !a.startsWith('/')), 'only tmpfs specs are rw');
});

test('a knowledge folder outside the link folder is refused', async () => {
  const { box, calls, hubHome } = setup();
  await assert.rejects(box.startTask(ID, TAG, { knowledgeDir: '/etc' }), /knowledge/);
  await assert.rejects(box.startTask(ID, TAG, { knowledgeDir: path.join(hubHome, 'data/net/links', 'other-link-9', 'knowledge-x') }), /knowledge/);
  await assert.rejects(box.startTask(ID, TAG, { knowledgeDir: path.join(hubHome, 'data/net/links', ID, 'files') }), /knowledge/);
  await assert.rejects(box.startTask(ID, TAG, { knowledgeDir: path.join(hubHome, 'data/net/links', ID, 'knowledge-x', '..', '..') }), /knowledge/);
  assert.ok(!calls.some(c => c.args[0] === 'run'));
});

test('a symlinked link folder is refused', async () => {
  const b = setup(); const out = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-out-'));
  fs.mkdirSync(path.join(b.hubHome, 'data/net/links'), { recursive: true });
  fs.symlinkSync(out, path.join(b.hubHome, 'data/net/links', ID));
  await assert.rejects(b.box.startTask(ID, TAG), /refusing/);
  assert.ok(!b.calls.some(x => x.args[0] === 'run'));
});

test('bad link ids, task tags and box names are refused', async () => {
  const { box } = setup();
  for (const bad of ['', 'ab', 'Has-Caps-1', '../../etc/passwd', 'a b c d e f', 'x'.repeat(65), null, 5]) {
    await assert.rejects(box.startTask(bad, TAG), /bad link id/);
    await assert.rejects(box.removeLink(bad), /bad link id/);
  }
  for (const bad of ['', 'short', 'UPPER1234', 'a-b-c-d-e-f', 'x'.repeat(17), null]) await assert.rejects(box.startTask(ID, bad), /bad task tag/);
  for (const bad of ['', 'mm-link-abcdef', 'mm-link-abcdef-short', 'mm-link-abcdef-' + 'a'.repeat(17), 'mm-link-abcdef-abcd1234', 'mm-link-ffff0000-' + ID + '-' + TAG, 'other-' + NAME, NAME + ';x', NAME + '\n', 'mm-link-../x-abcd1234', null]) {
    await assert.rejects(box.exec(bad, ['ls']), /bad box name/, String(bad));
    await assert.rejects(box.endTask(bad), /bad box name/, String(bad));
  }
  assert.strictEqual(box.nameOf('abcdef', 'abcd1234'), 'mm-link-' + INST + '-abcdef-abcd1234');
  assert.match(box.tagOf('tk_1'), /^[a-z0-9]{8,16}$/);
  assert.notStrictEqual(box.tagOf('tk_1'), box.tagOf('tk_2'));
});

test('limits are clamped to the host; /work is at most memory minus 512', async () => {
  const { box, calls } = setup({ getLimits: () => ({ cpus: 9999, memMb: 99999999, pids: 999999, workMb: 99999999 }) });
  await box.startTask(ID, TAG);
  const a = calls.find(c => c.args[0] === 'run').args;
  const mem = Math.floor(os.totalmem() / 1024 / 1024 / 2);
  assert.strictEqual(a[a.indexOf('--cpus') + 1], String(os.cpus().length));
  assert.strictEqual(a[a.indexOf('--memory') + 1], mem + 'm');
  assert.strictEqual(a[a.indexOf('--memory-swap') + 1], mem + 'm');
  assert.strictEqual(a[a.indexOf('--pids-limit') + 1], '4096');
  assert.ok(a.includes(`/work:rw,size=${mem - 512}m,mode=1777`));
  const d = setup();
  assert.deepStrictEqual(d.box.limitsFor(ID).pids, 256);
  assert.deepStrictEqual(d.box.limitsFor(ID).workMb, Math.min(1024, d.box.limitsFor(ID).memMb - 512));
});

test('exec argv: always /work, no cwd option', async () => {
  const { box, calls } = setup();
  await box.exec(NAME, ['cat', '--', 'a.txt'], { input: 'hi', timeoutMs: 5000, cwd: '/etc' });
  const c = calls.at(-1);
  // the command runs through the wrapper (own process group, pid file): everything after the box name is the wrapper, then argv
  assert.deepStrictEqual(c.args.slice(0, 11), ['exec', '-i', '-u', '10001:10001', '-w', '/work', NAME, 'setsid', '-w', 'bash', '-c']);
  assert.match(c.args[11], /^echo \$\$ > \/tmp\/\.hub-exec-[0-9a-f]+\.pid; .*"\$@"; rc=\$\?;/);
  assert.deepStrictEqual(c.args.slice(12), ['hub', 'cat', '--', 'a.txt']);
  assert.strictEqual(c.opts.input, 'hi');
  assert.ok(c.opts.timeout > 5000, 'the docker client outlives the command limit');
  await assert.rejects(box.exec(NAME, ['a\0b']), /bad command/);
  await assert.rejects(box.exec(NAME, [5]), /bad command/);
  await assert.rejects(box.exec(NAME, []), /bad command/);
});

test('startTask replaces an existing container of that name (rm -f, checked, then run)', async () => {
  const s = setup({ existing: [NAME] });
  await s.box.startTask(ID, TAG);
  const verbs = s.calls.map(c => c.args[0]);
  assert.ok(verbs.indexOf('rm') > -1 && verbs.indexOf('run') > verbs.indexOf('rm'));
  assert.ok(s.calls.filter(c => c.args[0] === 'inspect').length >= 2, 'checked that it was gone');
  const stuck = setup({ existing: [NAME], rmFails: true });
  await assert.rejects(stuck.box.startTask(ID, TAG), /could not remove/);
  assert.ok(!stuck.calls.some(c => c.args[0] === 'run'));
});

test('endTask runs rm -f and verifies it is gone; a failure throws', async () => {
  const s = setup();
  await s.box.startTask(ID, TAG);
  assert.deepStrictEqual(s.box.liveNames(), [NAME]);
  await s.box.endTask(NAME);
  assert.deepStrictEqual(s.calls.filter(c => c.args[0] === 'rm').at(-1).args, ['rm', '-f', NAME]);
  assert.strictEqual(s.calls.at(-1).args[0], 'inspect');
  assert.deepStrictEqual(s.box.liveNames(), []);
  const bad = setup({ existing: [NAME], rmFails: true });
  await assert.rejects(bad.box.endTask(NAME), /could not remove/);
  const still = setup({ existing: [NAME], stillThere: true });
  await assert.rejects(still.box.endTask(NAME), /still there/);
});

test('removeLink removes every container labelled for the link, each checked; a failure throws', async () => {
  const s = setup({ existing: ['aaaa1111', 'bbbb2222'] });
  await s.box.removeLink(ID);
  assert.deepStrictEqual(s.calls[0].args, ['ps', '-a', '--filter', 'label=mm.link=' + ID, '--filter', 'label=mm.install=' + INST, '-q']);
  assert.deepStrictEqual(s.calls.filter(c => c.args[0] === 'rm').map(c => c.args), [['rm', '-f', 'aaaa1111'], ['rm', '-f', 'bbbb2222']]);
  const bad = setup({ rmFails: true });
  await assert.rejects(bad.box.removeLink(ID), /could not remove/);
});

test('the startup sweep removes every container labelled mm.link', async () => {
  const s = setup({ existing: ['aaaa1111', 'bbbb2222'] });
  const r = await s.box.sweepAll();
  assert.deepStrictEqual(s.calls[0].args, ['ps', '-a', '--filter', 'label=mm.link', '--filter', 'label=mm.install=' + INST, '-q']);
  assert.deepStrictEqual(r, { removed: 2, failed: 0 });
  assert.deepStrictEqual(s.calls.filter(c => c.args[0] === 'rm').map(c => c.args[2]), ['aaaa1111', 'bbbb2222']);
  const bad = setup({ rmFails: true });
  assert.deepStrictEqual(await bad.box.sweepAll(), { removed: 0, failed: 2 });
  // the first task of a hub process sweeps leftovers first
  const calls = []; const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
  const run = async (args) => { calls.push(args); return args[0] === 'ps' ? { stdout: 'cccc3333\n', stderr: '', code: 0 } : args[0] === 'inspect' ? { stdout: '', stderr: 'Error: No such container', code: 1 } : { stdout: '', stderr: '', code: 0 }; };
  const b2 = createLinkBox({ run, image: 'i', hubHome, sweepOnFirstUse: true });
  await b2.startTask(ID, TAG);
  assert.ok(calls.findIndex(a => a[0] === 'ps') < calls.findIndex(a => a[0] === 'run'));
});

test('available() is false when docker is missing, true when present', async () => {
  const miss = setup({ dockerMissing: true });
  assert.strictEqual(await miss.box.available(), false);
  const ok = setup();
  assert.strictEqual(await ok.box.available(), true);
  assert.deepStrictEqual(ok.calls.at(-1).args, ['image', 'inspect', 'img:test']);
});

test('install-specific: the install label is on every box and every listing filters on both labels', async () => {
  const s = setup(); await s.box.startTask(ID, TAG);
  assert.ok(s.calls.find(c => c.args[0] === 'run').args.includes('mm.install=' + INST));
  await s.box.removeLink(ID); await s.box.sweepAll();
  for (const c of s.calls.filter(c => c.args[0] === 'ps')) assert.ok(c.args.includes('label=mm.install=' + INST) && c.args.some(a => a.startsWith('label=mm.link')), c.args.join(' '));
  // a box of another install is not ours: not removable by name
  await assert.rejects(s.box.endTask(`mm-link-ffff0000-${ID}-${TAG}`), /bad box name/);
  // two installs derive different tags (default tag: hash of the identity / real home) and the tag is 8 hex
  const a = createLinkBox({ run: async () => ({ stdout: '', stderr: '', code: 0 }), hubHome: fs.mkdtempSync(path.join(os.tmpdir(), 'lb1-')) });
  const b = createLinkBox({ run: async () => ({ stdout: '', stderr: '', code: 0 }), hubHome: fs.mkdtempSync(path.join(os.tmpdir(), 'lb2-')) });
  assert.match(a.installTag(), /^[0-9a-f]{8}$/); assert.notStrictEqual(a.installTag(), b.installTag());
});

test('a failed removal stays pending on disk, survives a new instance, is retried with backoff until gone', async () => {
  const s = setup({ existing: [NAME], rmFails: true });
  s.box.keepPending(NAME);
  const f = path.join(s.hubHome, 'data', 'net', 'link-box-pending.json');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).names, [NAME]);
  assert.strictEqual(s.timers.at(-1).ms, 30000);
  // a new instance over the same home loads it and schedules its own retry
  const timers2 = []; const names = new Set([NAME]); let fail = true;
  const run2 = async (args) => {
    if (args[0] === 'inspect') return names.has(args[args.length - 1]) ? { stdout: 'id', stderr: '', code: 0 } : { stdout: '', stderr: 'No such object', code: 1 };
    if (args[0] === 'rm') { if (fail) return { stdout: '', stderr: 'busy', code: 1 }; names.delete(args[2]); return { stdout: '', stderr: '', code: 0 }; }
    return { stdout: '', stderr: '', code: 0 };
  };
  const b2 = createLinkBox({ run: run2, image: 'i', hubHome: s.hubHome, installTag: INST, setTimer: (fn, ms) => { timers2.push({ fn, ms }); return { unref() {} }; } });
  assert.deepStrictEqual(b2.pendingNames(), [NAME]);
  assert.strictEqual(timers2.length, 1);
  await timers2[0].fn();                                  // still failing: stays, the delay doubles
  assert.deepStrictEqual(b2.pendingNames(), [NAME]);
  assert.deepStrictEqual(timers2.map(t => t.ms), [30000, 60000]);
  for (let i = 0; i < 8; i++) { if (timers2.length > i + 1) await timers2[i + 1].fn(); }
  assert.ok(Math.max(...timers2.map(t => t.ms)) === 600000, 'the delay stops at 10 minutes');
  fail = false;
  await timers2.at(-1).fn();                              // removed and confirmed gone
  assert.deepStrictEqual(b2.pendingNames(), []);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).names, []);
});

test('the startup sweep also removes pending names (even ones the label listing missed)', async () => {
  const s = setup({ existing: [NAME] });
  s.box.keepPending(NAME);
  s.calls.length = 0;
  // the fake ps lists other ids; the pending name is removed by name
  const r = await s.box.sweepAll();
  assert.ok(s.calls.some(c => c.args[0] === 'rm' && c.args[2] === NAME));
  assert.strictEqual(r.failed, 0);
  assert.deepStrictEqual(s.box.pendingNames(), []);
});

test('the startup sweep latch is kept only when nothing failed; otherwise startTask throws and the next call sweeps again', async () => {
  let psFail = true; const calls = [];
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
  const run = async (args) => { calls.push(args); if (args[0] === 'ps') return psFail ? { stdout: 'cccc3333\n', stderr: '', code: 0 } : { stdout: '', stderr: '', code: 0 };
    if (args[0] === 'rm') return psFail ? { stdout: '', stderr: 'busy', code: 1 } : { stdout: '', stderr: '', code: 0 };
    if (args[0] === 'inspect') return { stdout: '', stderr: 'No such object', code: 1 }; return { stdout: '', stderr: '', code: 0 }; };
  const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST, sweepOnFirstUse: true });
  await assert.rejects(b.startTask(ID, TAG), /could not be cleaned up; try again shortly\./);
  assert.ok(!calls.some(a => a[0] === 'run'));
  psFail = false;
  await b.startTask(ID, TAG);                             // swept again, now clean
  assert.ok(calls.some(a => a[0] === 'run'));
  const psCount = calls.filter(a => a[0] === 'ps').length;
  await b.startTask(ID, 'abcd1234ef57');                  // the clean sweep is kept: no third listing
  assert.strictEqual(calls.filter(a => a[0] === 'ps').length, psCount);
});

test('installTag = first 8 hex of sha256(install id + newline + realpath(hub home)); homes differ, and the tag is stable', () => {
  const crypto = require('crypto');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lbt-'));
  const b = createLinkBox({ run: async () => ({ stdout: '', stderr: '', code: 0 }), hubHome: home });
  const install = require('../lib/net/identity').createIdentity({ dataDir: path.join(home, 'data') }).current().install;
  assert.strictEqual(b.installTag(), crypto.createHash('sha256').update(install + '\n' + fs.realpathSync(home)).digest('hex').slice(0, 8));
  assert.strictEqual(b.installTag(), b.installTag());
  // the same identity file restored under another home gives another tag
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lbt-'));
  fs.mkdirSync(path.join(home2, 'data'), { recursive: true });
  fs.copyFileSync(path.join(home, 'data', 'install-id'), path.join(home2, 'data', 'install-id'));
  const b2 = createLinkBox({ run: async () => ({ stdout: '', stderr: '', code: 0 }), hubHome: home2 });
  assert.notStrictEqual(b2.installTag(), b.installTag());
});

test('no install tag can be established: sweeps and removals are deferred, nothing reaches docker, no fallback tag', async () => {
  const calls = [];
  const blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lbt-')), 'file'); fs.writeFileSync(blocker, 'x'); const gone = path.join(blocker, 'home');   // a home that does not exist (parent missing): no realpath
  const b = createLinkBox({ run: async (a) => { calls.push(a); return { stdout: '', stderr: '', code: 0 }; }, hubHome: gone });
  assert.strictEqual(b.installTag(), null);
  assert.deepStrictEqual(await b.sweepAll(), { removed: 0, failed: 1, deferred: true });
  await assert.rejects(b.removeLink(ID), (e) => e.deferred === true);
  assert.deepStrictEqual(calls, []);
});

test('ensureSwept is one shared promise, reset only after a failure', async () => {
  let psFail = true, ps = 0; const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
  const run = async (args) => { if (args[0] === 'ps') { ps++; return { stdout: psFail ? 'cccc3333\n' : '', stderr: '', code: 0 }; }
    if (args[0] === 'rm') return psFail ? { stdout: '', stderr: 'busy', code: 1 } : { stdout: '', stderr: '', code: 0 };
    return args[0] === 'inspect' ? { stdout: '', stderr: 'No such object', code: 1 } : { stdout: '', stderr: '', code: 0 }; };
  const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST, sweepOnFirstUse: true });
  const [x, y] = [b.ensureSwept(), b.ensureSwept()];
  assert.strictEqual(x, y); assert.strictEqual((await x).failed, 1); assert.strictEqual(ps, 1);
  psFail = false;
  const z = b.ensureSwept(); assert.notStrictEqual(z, x); assert.strictEqual((await z).failed, 0);
  assert.strictEqual(b.ensureSwept(), z); await b.startTask(ID, TAG); await b.startTask(ID, 'abcd1234ef57');
  assert.strictEqual(ps, 1, 'the boot listing is latched: the retry does not list again, and startTask reuses the one sweep');
});

test('isGone: only "no such object/container" counts as gone; a timeout or daemon error is unknown and stays pending', async () => {
  for (const [stderr, code, expectGone] of [['Error: No such container: x', 1, true], ['No such object', 1, true], ['', 124, false], ['Cannot connect to the Docker daemon', 1, false]]) {
    const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
    const run = async (args) => (args[0] === 'inspect' ? { stdout: '', stderr, code } : { stdout: '', stderr: '', code: 0 });
    const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST, setTimer: () => ({ unref() {} }) });
    b.keepPending(NAME);
    const r = await b.sweepAll();
    if (expectGone) { assert.deepStrictEqual(r, { removed: 0, failed: 0 }); assert.deepStrictEqual(b.pendingNames(), []); }
    else { assert.strictEqual(r.unknown, 1); assert.strictEqual(r.failed, 0); assert.deepStrictEqual(b.pendingNames(), [NAME]); }
  }
});

test('unknown names block startTask only for their own link; settles of one name run one at a time', async () => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-')); let inspects = 0; let release;
  const gate = new Promise((r) => { release = r; });
  const other = `mm-link-${INST}-peer-b-link2-${TAG}`;
  const run = async (args) => {
    if (args[0] === 'inspect') { if (args[args.length - 1] === other || args[args.length - 1] === NAME) { inspects++; await gate; return { stdout: '', stderr: 'daemon error', code: 1 }; } return { stdout: '', stderr: 'No such object', code: 1 }; }
    return { stdout: '', stderr: '', code: 0 };
  };
  const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST, sweepOnFirstUse: true, setTimer: () => ({ unref() {} }) });
  b.keepPending(other);
  const s1 = b.sweepAll(), s2 = b.sweepAll();   // the same name is in flight: the second waits for the first
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(inspects, 1);
  release(); await Promise.all([s1, s2]);
  assert.strictEqual(inspects, 1, 'one settle served both');
  await b.startTask(ID, TAG);                                     // an unknown name of another link does not block
  b.keepPending(`mm-link-${INST}-${ID}-abcd1234ef99`);
  const b2 = createLinkBox({ run, image: 'i', hubHome: fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-')), installTag: INST, sweepOnFirstUse: true, setTimer: () => ({ unref() {} }) });
  b2.keepPending(`mm-link-${INST}-${ID}-abcd1234ef99`);
  const run2 = async (args) => (args[0] === 'inspect' ? { stdout: '', stderr: 'daemon error', code: 1 } : { stdout: '', stderr: '', code: 0 });
  const b3 = createLinkBox({ run: run2, image: 'i', hubHome: b2 && fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-')), installTag: INST, sweepOnFirstUse: true, setTimer: () => ({ unref() {} }) });
  b3.keepPending(`mm-link-${INST}-${ID}-abcd1234ef99`);
  await assert.rejects(b3.startTask(ID, TAG), /could not be cleaned up/);   // an unknown name of this link blocks it
});

// ── review r4 ──
test('r4: a box of an earlier task on this link that is kept pending blocks the next startTask until its removal is confirmed', async () => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-')); const timers = []; const names = new Set(); let rmFail = false;
  const run = async (args) => {
    if (args[0] === 'ps') return { stdout: '', stderr: '', code: 0 };
    if (args[0] === 'inspect') return names.has(args[args.length - 1]) ? { stdout: 'id', stderr: '', code: 0 } : { stdout: '', stderr: 'No such object', code: 1 };
    if (args[0] === 'rm') { if (rmFail) return { stdout: '', stderr: 'busy', code: 1 }; names.delete(args[2]); return { stdout: '', stderr: '', code: 0 }; }
    if (args[0] === 'run') { names.add(args[2]); return { stdout: 'cid', stderr: '', code: 0 }; }
    return { stdout: '', stderr: '', code: 0 };
  };
  const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST, sweepOnFirstUse: true, setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } });
  const t1 = await b.startTask(ID, TAG);
  rmFail = true;
  await assert.rejects(b.endTask(t1.name)); await assert.rejects(b.endTask(t1.name));   // failed twice: kept pending
  b.keepPending(t1.name);
  await assert.rejects(b.startTask(ID, 'abcd1234ef57'), /Work boxes from an earlier task on this link are still being cleaned up; try again shortly\./);
  rmFail = false;
  await timers.at(-1).fn();                                  // the pending retry confirms it gone
  assert.deepStrictEqual(b.pendingNames(), []);
  await b.startTask(ID, 'abcd1234ef57');
});

test('r4: the boot retry runs the shared sweep again (30 s, doubling) until it is clean', async () => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-')); const timers = []; let ps = 0, psFail = true;
  const run = async (args) => {
    if (args[0] === 'ps') { ps++; return { stdout: psFail ? 'cccc3333\n' : '', stderr: '', code: 0 }; }
    if (args[0] === 'rm') return psFail ? { stdout: '', stderr: 'busy', code: 1 } : { stdout: '', stderr: '', code: 0 };
    return args[0] === 'inspect' ? { stdout: '', stderr: 'No such object', code: 1 } : { stdout: '', stderr: '', code: 0 };
  };
  const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST, sweepOnFirstUse: true, setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } });
  assert.strictEqual((await b.ensureSweptWithRetry()).failed, 1);
  assert.deepStrictEqual(timers.map(t => t.ms), [30000]);
  await timers[0].fn();                                      // still failing: another, longer retry
  assert.deepStrictEqual(timers.map(t => t.ms), [30000, 60000]);
  psFail = false;
  await timers[1].fn();                                      // clean: no further retry
  assert.strictEqual(timers.length, 2);
  assert.strictEqual(ps, 1, 'the retries act on the latched boot listing');
  await b.startTask(ID, TAG);
});

test('r5: the boot cleanup set is latched: a retry never removes a container started meanwhile by another link', async () => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-')); const timers = []; const rms = []; let rmFailA = true, ps = 0;
  const run = async (args) => {
    if (args[0] === 'ps') { ps++; return { stdout: ps === 1 ? 'aaaa1111\n' : 'aaaa1111\nbbbb2222\n', stderr: '', code: 0 }; }
    if (args[0] === 'rm') { rms.push(args[2]); return args[2] === 'aaaa1111' && rmFailA ? { stdout: '', stderr: 'busy', code: 1 } : { stdout: '', stderr: '', code: 0 }; }
    return args[0] === 'inspect' ? { stdout: '', stderr: 'No such object', code: 1 } : { stdout: '', stderr: '', code: 0 };
  };
  const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST, sweepOnFirstUse: true, setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } });
  assert.strictEqual((await b.ensureSweptWithRetry()).failed, 1);   // link A's leftover stays
  rmFailA = false; rms.length = 0;
  await timers[0].fn();                                             // the retry fires (link B's container is now listed by docker)
  assert.deepStrictEqual(rms, ['aaaa1111'], "A's leftover is retried, B's container is untouched");
  assert.strictEqual(ps, 1);
});

test('r4: rm ok but the inspect times out is not a confirmed removal', async () => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
  const run = async (args) => (args[0] === 'inspect' ? { stdout: '', stderr: '', code: 124 } : { stdout: '', stderr: '', code: 0 });
  const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST });
  await assert.rejects(b.endTask(NAME), /could not be confirmed/);
});

test('r4: an unknown-only sweep is not kept: a later clean ensureSwept unblocks startTask on the same instance', async () => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-')); let daemonDown = true;
  const run = async (args) => {
    if (args[0] === 'inspect') return daemonDown ? { stdout: '', stderr: 'daemon error', code: 1 } : { stdout: '', stderr: 'No such object', code: 1 };
    return { stdout: '', stderr: '', code: 0 };
  };
  const b = createLinkBox({ run, image: 'i', hubHome, installTag: INST, sweepOnFirstUse: true, setTimer: () => ({ unref() {} }) });
  b.keepPending(NAME);
  const x = b.ensureSwept();
  assert.strictEqual((await x).unknown, 1);
  await assert.rejects(b.startTask(ID, 'abcd1234ef57'), /could not be cleaned up/);
  daemonDown = false;
  const z = b.ensureSwept();
  assert.notStrictEqual(z, x);
  assert.ok(!(await z).unknown);
  await b.startTask(ID, 'abcd1234ef57');
});

test('B starts a work task while A\'s identity is not known yet: A never removes B\'s container', async () => {
  // two installs on ONE fake docker: one names set, one calls log, shared by both boxes
  const calls = []; const timersA = [];
  const names = new Set();       // names of containers that exist (kept in sync with the map)
  const containers = new Map();  // id -> { name, labels }  (the fake docker's registry)
  let seq = 0;
  const newId = () => ('00000000' + (++seq).toString(16)).slice(-8);
  const run = async (args) => {
    calls.push(args);
    const cmd = args[0];
    if (cmd === 'inspect') {
      const ref = args[args.length - 1];
      const there = containers.has(ref) || [...containers.values()].some((c) => c.name === ref);
      return there ? { stdout: 'id', stderr: '', code: 0 } : { stdout: '', stderr: 'No such object', code: 1 };
    }
    if (cmd === 'rm') {   // accepts a name or an id
      const ref = args[2];
      for (const [id, c] of containers) if (id === ref || c.name === ref) { containers.delete(id); names.delete(c.name); break; }
      return { stdout: '', stderr: '', code: 0 };
    }
    if (cmd === 'ps') {   // applies every --filter label=k=v (and label=k) it is given
      const filters = [];
      for (let i = 1; i < args.length; i++) if (args[i] === '--filter' && args[i + 1].startsWith('label=')) filters.push(args[i + 1].slice(6));
      const ids = [];
      for (const [id, c] of containers) {
        if (filters.every((f) => {
          const eq = f.indexOf('=');
          return eq === -1 ? Object.prototype.hasOwnProperty.call(c.labels, f) : c.labels[f.slice(0, eq)] === f.slice(eq + 1);
        })) ids.push(id);
      }
      return { stdout: ids.join('\n') + (ids.length ? '\n' : ''), stderr: '', code: 0 };
    }
    if (cmd === 'run') {   // records the container with its --name and every --label k=v
      const name = args[args.indexOf('--name') + 1];
      const labels = {};
      for (let i = 0; i < args.length; i++) if (args[i] === '--label') { const kv = args[++i]; const e = kv.indexOf('='); labels[kv.slice(0, e)] = kv.slice(e + 1); }
      const id = newId();
      containers.set(id, { name, labels });
      names.add(name);
      return { stdout: 'cid', stderr: '', code: 0 };
    }
    return { stdout: 'ok', stderr: '', code: 0 };
  };
  const B_ID = 'peer-b-link2', B_TAG = 'feed4321aa00', B_NAME = `mm-link-${INST}-${B_ID}-${B_TAG}`;
  const bHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-b-'));
  const b = createLinkBox({ run, image: 'img:test', hubHome: bHome, installTag: INST, setTimer: (fn, ms) => { timersA.push({ fn, ms }); return { unref() {} }; } });
  const aBlocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-a-')), 'file'); fs.writeFileSync(aBlocker, 'x');
  const aHome = path.join(aBlocker, 'home');   // the parent is a file: no realpath, so A's install tag can never be established
  const a = createLinkBox({ run, image: 'img:test', hubHome: aHome, setTimer: (fn, ms) => { timersA.push({ fn, ms }); return { unref() {} }; } });
  assert.strictEqual(a.installTag(), null);
  // B starts its task
  const t = await b.startTask(B_ID, B_TAG);
  assert.strictEqual(t.name, B_NAME);
  assert.ok(names.has(B_NAME));
  // A, whose identity is not known yet: sweep, boot sweep with retry, start and removeLink — all deferred, nothing reaches docker
  assert.deepStrictEqual(await a.sweepAll(), { removed: 0, failed: 1, deferred: true });
  assert.deepStrictEqual(await a.ensureSweptWithRetry(), { removed: 0, failed: 1, deferred: true });
  await assert.rejects(a.startTask(ID, TAG), /not available yet/);
  await assert.rejects(a.removeLink(ID), (e) => e.deferred === true);
  await timersA[0].fn(); await timersA[1].fn();   // the boot sweep retries fire, are still deferred and schedule the next one
  assert.strictEqual(a.installTag(), null);
  assert.deepStrictEqual(calls.filter(x => x[0] === 'ps'), [], 'A never lists containers while its identity is unknown');
  assert.deepStrictEqual(calls.filter(x => x[0] === 'rm'), [], 'A never removes while its identity is unknown');
  assert.ok(names.has(B_NAME));
  // A's identity becomes known — with a tag different from B's: a new A instance over an established home
  const aKnown = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-ak-'));
  const a2 = createLinkBox({ run, image: 'img:test', hubHome: aKnown, setTimer: (fn, ms) => { timersA.push({ fn, ms }); return { unref() {} }; } });
  const aTag = a2.installTag();
  assert.match(aTag, /^[0-9a-f]{8}$/);
  assert.notStrictEqual(aTag, INST);
  assert.deepStrictEqual(await a2.sweepAll(), { removed: 0, failed: 0 });   // its own tag: the label filters match nothing, B's container is not listed
  const r2 = await a2.ensureSweptWithRetry();                              // the latched boot listing is empty now
  assert.strictEqual(r2.failed, 0); assert.strictEqual(r2.removed, 0);
  await a2.removeLink(B_ID);                                               // the rest of A's removal machinery
  fs.mkdirSync(path.join(aKnown, 'data', 'net'), { recursive: true });
  fs.writeFileSync(path.join(aKnown, 'data', 'net', 'link-box-pending.json'), JSON.stringify({ names: [B_NAME] }));
  const a3 = createLinkBox({ run, image: 'img:test', hubHome: aKnown, setTimer: (fn, ms) => { timersA.push({ fn, ms }); return { unref() {} }; } });
  assert.deepStrictEqual(a3.pendingNames(), [], 'B\'s name is not A\'s: it never enters A\'s pending list');
  assert.deepStrictEqual(calls.filter(x => x[0] === 'rm' && x[2] === B_NAME), [], 'A never issued docker rm for B\'s container');
  assert.ok([...containers.values()].some((c) => c.name === B_NAME), 'B\'s container still exists in the fake docker');
  // sanity: B ends its own task and its removal does happen
  await b.endTask(B_NAME);
  assert.strictEqual(calls.filter(x => x[0] === 'rm' && x[2] === B_NAME).length, 1);
  assert.ok(![...containers.values()].some((c) => c.name === B_NAME), 'B ended its own task: the container is gone');
});
