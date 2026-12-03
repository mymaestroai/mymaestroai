'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLinkBox } = require('../lib/net/link-box');

const ID = 'peer-a-link1';

function setup({ getLimits, existing = null, dockerMissing = false } = {}) {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-'));
  const calls = [];
  let t = 1000;
  const run = async (args, opts) => {
    calls.push({ args, opts });
    if (dockerMissing) return { stdout: '', stderr: 'docker: not found', code: 127 };
    if (args[0] === 'inspect') return existing ? { stdout: existing(hubHome), stderr: '', code: 0 } : { stdout: '', stderr: 'No such object', code: 1 };
    if (args[0] === 'ps') return { stdout: 'peer-a-link1\nsam-link-02\n', stderr: '', code: 0 };
    return { stdout: 'ok', stderr: '', code: 0 };
  };
  const box = createLinkBox({ run, image: 'img:test', hubHome, now: () => t, getLimits });
  return { box, calls, hubHome, tick: (ms) => { t += ms; } };
}

test('docker run flags are exact, only the two mounts', async () => {
  const { box, calls, hubHome } = setup({ getLimits: () => ({ cpus: 1, memMb: 512, pids: 64 }) });
  const kd = path.join(hubHome, 'data/net/links', ID, 'knowledge-t1');
  const r = await box.ensure(ID, { knowledgeDir: kd });
  assert.deepStrictEqual(r, { name: 'mm-link-' + ID });
  const files = path.join(hubHome, 'data/net/links', ID, 'files');
  assert.ok(fs.statSync(files).isDirectory());
  assert.strictEqual(fs.statSync(files).mode & 0o777, 0o777, 'the box user can write the files folder');
  assert.strictEqual(fs.statSync(path.dirname(files)).mode & 0o777, 0o700, 'the link folder stays private');
  const run = calls.find(c => c.args[0] === 'run').args;
  assert.deepStrictEqual(run, [
    'run', '--name', 'mm-link-' + ID, '-d', '--init', '--network', 'none',
    '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--read-only', '--tmpfs', '/tmp:rw,size=256m,mode=1777',
    '--cpus', '1', '--memory', '512m', '--pids-limit', '64',
    '-v', files + ':/work:rw', '-v', kd + ':/knowledge:ro',
    '--label', 'mm.link=' + ID, 'img:test', 'sleep', 'infinity',
  ]);
  assert.strictEqual(run.filter(a => a === '-v').length, 2);
});

test('ensure repairs old modes and refuses a symlinked link or files folder', async () => {
  const a = setup();
  const root = path.join(a.hubHome, 'data/net/links', ID);
  fs.mkdirSync(path.join(root, 'files'), { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o755); fs.chmodSync(path.join(root, 'files'), 0o700);
  await a.box.ensure(ID);
  assert.strictEqual(fs.statSync(root).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.join(root, 'files')).mode & 0o777, 0o777);
  const b = setup(); const out = fs.mkdtempSync(path.join(os.tmpdir(), 'linkbox-out-'));
  fs.mkdirSync(path.join(b.hubHome, 'data/net/links'), { recursive: true });
  fs.symlinkSync(out, path.join(b.hubHome, 'data/net/links', ID));
  await assert.rejects(b.box.ensure(ID), /refusing/);
  const c = setup(); const root2 = path.join(c.hubHome, 'data/net/links', ID);
  fs.mkdirSync(root2, { recursive: true }); fs.symlinkSync(out, path.join(root2, 'files'));
  await assert.rejects(c.box.ensure(ID), /refusing/);
  assert.ok(!c.calls.some(x => x.args[0] === 'run'));
});

test('no knowledgeDir means one mount only', async () => {
  const { box, calls } = setup();
  await box.ensure(ID);
  assert.strictEqual(calls.find(c => c.args[0] === 'run').args.filter(a => a === '-v').length, 1);
});

test('a knowledge folder outside the link folder is refused', async () => {
  const { box, calls, hubHome } = setup();
  await assert.rejects(box.ensure(ID, { knowledgeDir: '/etc' }), /knowledge/);
  await assert.rejects(box.ensure(ID, { knowledgeDir: path.join(hubHome, 'data/net/links', 'other-link-9', 'knowledge-x') }), /knowledge/);
  await assert.rejects(box.ensure(ID, { knowledgeDir: path.join(hubHome, 'data/net/links', ID, 'files') }), /knowledge/);
  await assert.rejects(box.ensure(ID, { knowledgeDir: path.join(hubHome, 'data/net/links', ID, 'knowledge-x', '..', '..') }), /knowledge/);
  assert.ok(!calls.some(c => c.args[0] === 'run'));
});

test('a bad linkId is refused', async () => {
  const { box } = setup();
  for (const bad of ['', 'ab', 'Has-Caps-1', '../../etc/passwd', 'a b c d e f', 'x'.repeat(65), null, 5]) {
    assert.throws(() => box.nameOf(bad), /bad link id/);
    await assert.rejects(box.ensure(bad), /bad link id/);
    await assert.rejects(box.exec(bad, ['ls']), /bad link id/);
    await assert.rejects(box.remove(bad), /bad link id/);
  }
  assert.strictEqual(box.nameOf('abcdef'), 'mm-link-abcdef');
});

test('limits are clamped to the host', async () => {
  const { box, calls } = setup({ getLimits: () => ({ cpus: 9999, memMb: 99999999, pids: 999999 }) });
  await box.ensure(ID);
  const a = calls.find(c => c.args[0] === 'run').args;
  assert.strictEqual(a[a.indexOf('--cpus') + 1], String(os.cpus().length));
  assert.strictEqual(a[a.indexOf('--memory') + 1], Math.floor(os.totalmem() / 1024 / 1024 / 2) + 'm');
  assert.strictEqual(a[a.indexOf('--pids-limit') + 1], '4096');
  const d = setup();
  await d.box.ensure(ID);
  const b = d.calls.find(c => c.args[0] === 'run').args;
  assert.strictEqual(b[b.indexOf('--pids-limit') + 1], '256');
});

test('exec argv', async () => {
  const { box, calls } = setup();
  await box.exec(ID, ['cat', '--', 'a.txt'], { input: 'hi', timeoutMs: 5000 });
  const c = calls.at(-1);
  assert.deepStrictEqual(c.args, ['exec', '-i', '-u', '10001:10001', '-w', '/work', 'mm-link-' + ID, 'cat', '--', 'a.txt']);
  assert.strictEqual(c.opts.input, 'hi');
  assert.strictEqual(c.opts.timeout, 5000);
  await box.exec(ID, ['ls'], { cwd: '/knowledge' });
  assert.strictEqual(calls.at(-1).args[5], '/knowledge');
  await assert.rejects(box.exec(ID, ['a\0b']), /bad command/);
});

test('an existing box with the same mounts is started or reused; different mounts are recreated', async () => {
  const again = setup({ existing: (h) => `false\n${path.join(h, 'data/net/links', ID, 'files')}>/work;` });
  await again.box.ensure(ID);
  assert.ok(again.calls.some(c => c.args[0] === 'start'));
  assert.ok(!again.calls.some(c => c.args[0] === 'run' || c.args[0] === 'rm'));

  const running = setup({ existing: (h) => `true\n${path.join(h, 'data/net/links', ID, 'files')}>/work;` });
  await running.box.ensure(ID);
  assert.ok(!running.calls.some(c => ['start', 'run', 'rm'].includes(c.args[0])));

  const d2 = setup({ existing: (h) => `true\n${path.join(h, 'data/net/links', ID, 'files')}>/work;` });
  const kd = path.join(d2.hubHome, 'data/net/links', ID, 'knowledge-t2');
  await d2.box.ensure(ID, { knowledgeDir: kd });
  const verbs = d2.calls.map(c => c.args[0]);
  assert.ok(verbs.indexOf('rm') > -1 && verbs.indexOf('run') > verbs.indexOf('rm'));
});

test('stop, remove and sweepIdle', async () => {
  const { box, calls, tick } = setup();
  await box.ensure(ID);
  await box.stop(ID);
  assert.deepStrictEqual(calls.at(-1).args, ['stop', '-t', '2', 'mm-link-' + ID]);
  await box.remove(ID);
  assert.deepStrictEqual(calls.at(-1).args, ['rm', '-f', 'mm-link-' + ID]);

  const s = setup();
  await s.box.ensure(ID);
  assert.deepStrictEqual(await s.box.sweepIdle(), []);      // recent, and the other box is only now noticed
  s.tick(11 * 60 * 1000);
  const stopped = await s.box.sweepIdle();
  assert.ok(stopped.includes(ID));
  assert.ok(s.calls.some(c => c.args[0] === 'stop' && c.args[3] === 'mm-link-' + ID));
  const keep = setup();
  await keep.box.ensure(ID);
  keep.tick(5 * 60 * 1000);
  assert.deepStrictEqual(await keep.box.sweepIdle(), []);
  void tick;
});

test('available() is false when docker is missing, true when present', async () => {
  const miss = setup({ dockerMissing: true });
  assert.strictEqual(await miss.box.available(), false);
  const ok = setup();
  assert.strictEqual(await ok.box.available(), true);
  assert.deepStrictEqual(ok.calls.at(-1).args, ['image', 'inspect', 'img:test']);
});
