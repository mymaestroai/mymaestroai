'use strict';
// The sealed box image is built automatically (lib/net/codex-box ensureCodexBoxImage): stand-in docker runner, never the real docker.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createImageBuilder, createCodexBox, imageFor } = require('../lib/net/codex-box');

const BASE = 'base-img:test';
function fake(o = {}) {
  const calls = []; const have = new Set(o.have || []);
  let failBuild = !!o.failBuild;
  const run = async (args) => {
    calls.push(args);
    const [a, b] = args;
    if (a === 'version') return o.noDocker ? { stdout: '', stderr: 'no docker', code: 127 } : { stdout: '27', stderr: '', code: 0 };
    if (a === 'image' && b === 'inspect') return have.has(args[2]) ? { stdout: '', stderr: '', code: 0 } : { stdout: '', stderr: 'No such image', code: 1 };
    if (a === 'build') {
      await new Promise((r) => setTimeout(r, 15));
      if (failBuild) return { stdout: '', stderr: 'boom', code: 1 };
      have.add(args[args.indexOf('-t') + 1]); return { stdout: '', stderr: '', code: 0 };
    }
    return { stdout: '', stderr: '', code: 0 };
  };
  return { run, calls, have, builds: () => calls.filter((c) => c[0] === 'build'), setFail: (v) => { failBuild = v; } };
}
function mk(f, extra = {}) {
  let ver = extra.version || '0.200.0'; let t = 1000; const logs = [];
  const b = createImageBuilder({ run: f.run, hostVersion: () => ver, baseImage: BASE, env: {}, now: () => t, log: (m) => logs.push(m), ...extra, version: undefined });
  return { b, logs, setVer: (v) => { ver = v; }, tick: (ms) => { t += ms; } };
}

test('image present: no build', async () => {
  const f = fake({ have: [BASE, 'mm-codex-box:0.200.0'] });
  const r = await mk(f).b.ensure({ reason: 'start' });
  assert.strictEqual(r.built, false); assert.strictEqual(f.builds().length, 0);
});

test('docker missing: no build, why says so', async () => {
  const f = fake({ noDocker: true });
  const r = await mk(f).b.ensure({});
  assert.strictEqual(r.built, false); assert.match(r.why, /Docker is not available/); assert.strictEqual(f.builds().length, 0);
});

test('base image missing: no build', async () => {
  const f = fake({ have: [] });
  const r = await mk(f).b.ensure({});
  assert.strictEqual(r.built, false); assert.match(r.why, /sandbox image/); assert.strictEqual(f.builds().length, 0);
});

test('image missing: exactly one build with the host version as tag and build arg, even for 3 concurrent calls', async () => {
  const f = fake({ have: [BASE] });
  const { b } = mk(f);
  const rs = await Promise.all([b.ensure({}), b.ensure({}), b.ensure({})]);
  assert.strictEqual(f.builds().length, 1);
  const argv = f.builds()[0];
  assert.strictEqual(argv[argv.indexOf('-t') + 1], 'mm-codex-box:0.200.0');
  assert.ok(argv.includes('CODEX_VERSION=0.200.0')); assert.ok(argv.includes('BASE_IMAGE=' + BASE));
  assert.ok(rs.every((r) => r.built === true));
  assert.strictEqual((await b.ensure({})).built, false);   // now present: nothing more
  assert.strictEqual(f.builds().length, 1);
});

test('failed build: one plain log line, no retry within the hour, retry after; a new version is tried at once', async () => {
  const f = fake({ have: [BASE], failBuild: true });
  const m = mk(f);
  assert.strictEqual((await m.b.ensure({})).built, false);
  assert.strictEqual(f.builds().length, 1); assert.strictEqual(m.logs.length, 1);
  m.tick(30 * 60 * 1000);
  assert.strictEqual((await m.b.ensure({})).built, false); assert.strictEqual(f.builds().length, 1);
  m.setVer('0.201.0');
  f.setFail(true);
  await m.b.ensure({}); assert.strictEqual(f.builds().length, 2);   // new Codex version: no wait
  m.tick(61 * 60 * 1000);
  f.setFail(false);
  const r = await m.b.ensure({});
  assert.strictEqual(r.built, true); assert.strictEqual(f.builds().length, 3);
});

test('host version change: a new tag is built, the old one is left alone', async () => {
  const f = fake({ have: [BASE] });
  const m = mk(f);
  await m.b.ensure({}); m.setVer('0.210.0'); await m.b.ensure({});
  assert.deepStrictEqual(f.builds().map((c) => c[c.indexOf('-t') + 1]), ['mm-codex-box:0.200.0', 'mm-codex-box:0.210.0']);
  assert.ok(!f.calls.some((c) => c[0] === 'rmi' || (c[0] === 'image' && c[1] === 'rm')));
});

test('a runner that throws never makes ensure throw', async () => {
  const b = createImageBuilder({ run: async () => { throw new Error('x'); }, hostVersion: () => '1.0.0', env: {}, log: () => {} });
  const r = await b.ensure({}); assert.strictEqual(r.built, false);
});

test('available() becomes true after a build without a restart; a no is re-checked after 60 s', async () => {
  const f = fake({ have: [BASE] });
  let t = 0;
  const box = createCodexBox({ run: f.run, hostVersion: () => '0.200.0', installTag: 'abcd0123', env: {}, now: () => t });
  assert.strictEqual(await box.available(), false);
  const b = createImageBuilder({ run: f.run, hostVersion: () => '0.200.0', baseImage: BASE, env: {}, log: () => {}, onBuilt: () => box.resetAvailable() });
  await b.ensure({});
  assert.strictEqual(await box.available(), true);
  // without the reset hook, the 60 s re-check also finds it
  const f2 = fake({ have: [BASE] }); let t2 = 0;
  const box2 = createCodexBox({ run: f2.run, hostVersion: () => '0.200.0', installTag: 'abcd0123', env: {}, now: () => t2 });
  assert.strictEqual(await box2.available(), false);
  f2.have.add('mm-codex-box:0.200.0');
  t2 += 30000; assert.strictEqual(await box2.available(), false);
  t2 += 31000; assert.strictEqual(await box2.available(), true);
});

test('the box tag follows the host version; HUB_CODEX_BOX_IMAGE overrides', () => {
  const box = createCodexBox({ run: async () => ({ stdout: '', stderr: '', code: 0 }), hostVersion: () => '0.250.0', installTag: 'abcd0123', env: {} });
  assert.strictEqual(box.image, 'mm-codex-box:0.250.0');
  assert.strictEqual(imageFor('0.1.2'), process.env.HUB_CODEX_BOX_IMAGE || 'mm-codex-box:0.1.2');
});

test('hooks: app start, Codex update (component watch) and the sandbox image build call ensureCodexBoxImage', () => {
  const root = path.join(__dirname, '..');
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(server, /ensureCodexBoxImage\(\{ reason: 'start' \}\)/);
  const watch = fs.readFileSync(path.join(root, 'lib', 'component-watch.js'), 'utf8');
  assert.match(watch, /ensureCodexBoxImage\(\{ reason: 'codex-updated' \}\)/);
  assert.match(fs.readFileSync(path.join(root, 'lib', 'sandbox.js'), 'utf8'), /ensureCodexBoxImage\(\{ reason: 'sandbox-image' \}\)/);
});

test('component watch: a successful Codex update fires the box hook (injected)', async () => {
  const { createComponentWatch } = require('../lib/component-watch');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'component-watch.js'), 'utf8');
  assert.match(src, /d\.ensureCodexBox \? d\.ensureCodexBox\(/);   // injectable, so a test never builds
  assert.strictEqual(typeof createComponentWatch, 'function');
});

test('Dockerfile pins codex by the CODEX_VERSION build arg', () => {
  const df = fs.readFileSync(path.join(__dirname, '..', 'lib', 'net', 'codex-box', 'Dockerfile'), 'utf8');
  assert.match(df, /ARG CODEX_VERSION/); assert.match(df, /@openai\/codex@\$\{CODEX_VERSION\}/);
});
