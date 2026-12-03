'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLinkBox } = require('../lib/net/link-box');

const ID = 'peer-a-link1';
const TAG = 'abcd1234ef56';
const NAME = `mm-link-${ID}-${TAG}`;

// a fake docker: `names` is the set of containers that exist; rm -f removes (unless rmFails)
function setup({ getLimits, existing = [], dockerMissing = false, rmFails = false, stillThere = false } = {}) {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
  const calls = [];
  const names = new Set(existing);
  const run = async (args, opts) => {
    calls.push({ args, opts });
    if (dockerMissing) return { stdout: '', stderr: 'docker: not found', code: 127 };
    if (args[0] === 'inspect') return names.has(args[args.length - 1]) ? { stdout: 'deadbeef01', stderr: '', code: 0 } : { stdout: '', stderr: 'No such object', code: 1 };
    if (args[0] === 'rm') { if (rmFails) return { stdout: '', stderr: 'permission denied', code: 1 }; if (!stillThere) names.delete(args[2]); return { stdout: '', stderr: '', code: 0 }; }
    if (args[0] === 'ps') return { stdout: 'aaaa1111\nbbbb2222\n', stderr: '', code: 0 };
    if (args[0] === 'run') { names.add(args[2]); return { stdout: 'cid', stderr: '', code: 0 }; }
    return { stdout: 'ok', stderr: '', code: 0 };
  };
  const box = createLinkBox({ run, image: 'img:test', hubHome, getLimits });
  return { box, calls, hubHome, names };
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
    '--label', 'mm.link=' + ID, '--label', 'mm.task=' + TAG,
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
  for (const bad of ['', 'mm-link-abcdef', 'mm-link-abcdef-short', 'mm-link-abcdef-' + 'a'.repeat(17), 'other-' + NAME, NAME + ';x', NAME + '\n', 'mm-link-../x-abcd1234', null]) {
    await assert.rejects(box.exec(bad, ['ls']), /bad box name/, String(bad));
    await assert.rejects(box.endTask(bad), /bad box name/, String(bad));
  }
  assert.strictEqual(box.nameOf('abcdef', 'abcd1234'), 'mm-link-abcdef-abcd1234');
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
  assert.deepStrictEqual(c.args, ['exec', '-i', '-u', '10001:10001', '-w', '/work', NAME, 'cat', '--', 'a.txt']);
  assert.strictEqual(c.opts.input, 'hi');
  assert.strictEqual(c.opts.timeout, 5000);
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
  assert.deepStrictEqual(s.calls[0].args, ['ps', '-a', '--filter', 'label=mm.link=' + ID, '-q']);
  assert.deepStrictEqual(s.calls.filter(c => c.args[0] === 'rm').map(c => c.args), [['rm', '-f', 'aaaa1111'], ['rm', '-f', 'bbbb2222']]);
  const bad = setup({ rmFails: true });
  await assert.rejects(bad.box.removeLink(ID), /could not remove/);
});

test('the startup sweep removes every container labelled mm.link', async () => {
  const s = setup({ existing: ['aaaa1111', 'bbbb2222'] });
  const r = await s.box.sweepAll();
  assert.deepStrictEqual(s.calls[0].args, ['ps', '-a', '--filter', 'label=mm.link', '-q']);
  assert.deepStrictEqual(r, { removed: 2, failed: 0 });
  assert.deepStrictEqual(s.calls.filter(c => c.args[0] === 'rm').map(c => c.args[2]), ['aaaa1111', 'bbbb2222']);
  const bad = setup({ rmFails: true });
  assert.deepStrictEqual(await bad.box.sweepAll(), { removed: 0, failed: 2 });
  // the first task of a hub process sweeps leftovers first
  const calls = []; const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
  const run = async (args) => { calls.push(args); return args[0] === 'ps' ? { stdout: 'cccc3333\n', stderr: '', code: 0 } : args[0] === 'inspect' ? { stdout: '', stderr: 'none', code: 1 } : { stdout: '', stderr: '', code: 0 }; };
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
