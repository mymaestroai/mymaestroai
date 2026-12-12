'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const tc = require('../scripts/test-copy.js');

const ID = 'tc-0123abcd';

test('parseArgs reads command, args and flags', () => {
  const r = tc.parseArgs(['start', '--minutes', '5', '--port=9650', '--keep-going', '--owner', 'x']);
  assert.strictEqual(r.cmd, 'start');
  assert.strictEqual(r.flags.minutes, '5');
  assert.strictEqual(r.flags.port, '9650');
  assert.strictEqual(r.flags['keep-going'], true);
  assert.strictEqual(r.flags.owner, 'x');
  assert.deepStrictEqual(tc.parseArgs(['stop', ID]).args, [ID]);
  assert.throws(() => tc.parseArgs(['start', '--port']), /needs a value/);
});

test('excluded ports are never picked', async () => {
  const seen = [];
  const p = await tc.pickPort({ taken: new Set([9600]), isFree: async (x) => { seen.push(x); return true; } });
  assert.strictEqual(p, 9601);
  for (const bad of [9999, 9971, 9972, 9981, 18080]) assert.ok(!seen.includes(bad));
  // everything free but 9600-9698 taken: still stays inside 9600-9699 and never an excluded one
  const q = await tc.pickPort({ taken: new Set(), isFree: async (x) => x >= 9650 });
  assert.strictEqual(q, 9650);
  await assert.rejects(tc.pickPort({ isFree: async () => false }), /no free port/);
});

test('a wanted excluded port is refused; taken and busy too', async () => {
  for (const bad of [9999, 9971, 9972, 9981, 18080]) await assert.rejects(tc.pickPort({ wanted: bad, isFree: async () => true }), /reserved/);
  await assert.rejects(tc.pickPort({ wanted: 9650, taken: new Set([9650]), isFree: async () => true }), /another test copy/);
  await assert.rejects(tc.pickPort({ wanted: 9650, isFree: async () => false }), /in use/);
  assert.strictEqual(await tc.pickPort({ wanted: '9650', isFree: async () => true }), 9650);
});

test('copyFilter excludes the listed names', () => {
  const f = tc.copyFilter('/s');
  for (const x of ['/s/data', '/s/data/agents.json', '/s/workspaces', '/s/.git', '/s/.git/HEAD', '/s/node_modules', '/s/node_modules/a', '/s/server.log', '/s/lib/x.log', '/s/.env', '/s/.env.local', '/s/.client-staging', '/s/lib/node_modules'])
    assert.strictEqual(f(x), false, x);
  for (const x of ['/s', '/s/server.js', '/s/lib/data.js', '/s/docs/data-map.md', '/s/lib/sub/data', '/s/environment.js'])
    assert.strictEqual(f(x), true, x);
});

test('limitSeconds: default 1200, max 7200, min 30', () => {
  assert.strictEqual(tc.limitSeconds({}), 1200);
  assert.strictEqual(tc.limitSeconds({ minutes: '5' }), 300);
  assert.strictEqual(tc.limitSeconds({ minutes: 120 }), 7200);
  assert.strictEqual(tc.limitSeconds({ seconds: 30 }), 30);
  assert.throws(() => tc.limitSeconds({ minutes: 121 }), /at most 120/);
  assert.throws(() => tc.limitSeconds({ minutes: 0 }), /at least 1/);
  assert.throws(() => tc.limitSeconds({ seconds: 29 }), /at least 30/);
  assert.throws(() => tc.limitSeconds({ seconds: 7201 }), /at most 120/);
});

test('ids: traversal and odd shapes refused', () => {
  assert.strictEqual(tc.checkId(ID), ID);
  for (const bad of ['tc-../x', '../../etc', 'tc-0123ABCD', 'tc-0123abc', 'tc-0123abcde', '', undefined, 'tc-0123abcd/..', '/tmp/mm-testcopy/tc-0123abcd'])
    assert.throws(() => tc.checkId(bad), /bad id/, String(bad));
  assert.strictEqual(tc.rootFor(ID), '/tmp/mm-testcopy/' + ID);
  assert.throws(() => tc.rootFor('tc-../x'));
});

test('safeRoot refuses a symlinked or missing root', () => {
  assert.strictEqual(tc.safeRoot(ID, (p) => p), '/tmp/mm-testcopy/' + ID);
  assert.throws(() => tc.safeRoot(ID, () => '/etc'), /not a plain folder/);
  assert.throws(() => tc.safeRoot(ID, () => { throw new Error('ENOENT'); }), /no test copy folder/);
});

test('launchArgs: limits, env only from the list, no caller keys', () => {
  const saved = { ...process.env };
  process.env.ANTHROPIC_API_KEY = 'sk-ant-secret'; process.env.OPENAI_API_KEY = 'sk-secret'; process.env.HOME = '/home/someone'; process.env.PATH = '/weird/bin';
  try {
    const a = tc.launchArgs({ id: ID, app: '/tmp/mm-testcopy/' + ID + '/app', root: '/tmp/mm-testcopy/' + ID, port: 9650, token: 'tok', limitSec: 300, standIn: 'http://127.0.0.1:9700/v1', execPath: '/usr/bin/node' });
    const s = a.join('\n');
    assert.ok(a.includes('-p') && a.includes('RuntimeMaxSec=300s'));
    assert.ok(a.includes('--unit=mm-testcopy-' + ID));
    const i = a.indexOf('/usr/bin/timeout');
    assert.deepStrictEqual(a.slice(i), ['/usr/bin/timeout', '-k', '10', '300', '/usr/bin/node', 'server.js']);
    assert.ok(a.includes('--setenv=PORT=9650'));
    assert.ok(a.includes('--setenv=HOME=/tmp/mm-testcopy/' + ID + '/home'));
    assert.ok(a.includes('--setenv=PATH=/usr/local/bin:/usr/bin:/bin'));
    assert.ok(a.includes('--setenv=MM_VOICE_NO_AUTO_INSTALL=1'));
    assert.ok(a.includes('--setenv=LM_STUDIO_URL=http://127.0.0.1:9700/v1'));
    assert.ok(a.includes('StandardOutput=append:/tmp/mm-testcopy/' + ID + '/server.log'));
    assert.ok(!/ANTHROPIC|OPENAI|sk-|\/home\/someone|\/weird/.test(s));
    const envs = a.filter(x => x.startsWith('--setenv=')).map(x => x.slice(9).split('=')[0]).sort();
    assert.deepStrictEqual(envs, ['HOME', 'HUB_SETUP_TOKEN', 'LM_STUDIO_URL', 'MM_VOICE_NO_AUTO_INSTALL', 'PATH', 'PORT']);
    const noStand = tc.launchArgs({ id: ID, app: '/a', root: '/r', port: 9650, token: 't', limitSec: 60, execPath: '/n' });
    assert.ok(!noStand.some(x => x.includes('LM_STUDIO_URL')));
    const env = tc.detachedEnv({ root: '/r', port: 9650, token: 't' });
    assert.deepStrictEqual(Object.keys(env).sort(), ['HOME', 'HUB_SETUP_TOKEN', 'MM_VOICE_NO_AUTO_INSTALL', 'PATH', 'PORT']);
  } finally { Object.assign(process.env, saved); delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY; if (saved.ANTHROPIC_API_KEY) process.env.ANTHROPIC_API_KEY = saved.ANTHROPIC_API_KEY; if (saved.OPENAI_API_KEY) process.env.OPENAI_API_KEY = saved.OPENAI_API_KEY; }
});

test('refuseSrc: live install and live-looking folders', () => {
  const mk = (files, real) => ({ realpathSync: () => real, statSync: (p) => { if (files.includes(p)) return {}; throw new Error('ENOENT'); } });
  assert.throws(() => tc.refuseSrc(tc.LIVE_INSTALL, mk([], tc.LIVE_INSTALL)), /live install/);
  assert.throws(() => tc.refuseSrc('/tmp/link', mk([], tc.LIVE_INSTALL)), /live install/);
  const live = mk(['/w/x/data/agents.json', '/w/x/.env'], '/w/x');
  assert.strictEqual(tc.refuseSrc('/w/x', live).liveLooking, true);
  assert.throws(() => tc.checkSrc('/w/x', { fsLike: live }), /looks like a live install/);
  assert.strictEqual(tc.checkSrc('/w/x', { fsLike: live, allowLive: true }), '/w/x');
  const clean = mk(['/w/y/server.js'], '/w/y');
  assert.strictEqual(tc.refuseSrc('/w/y', clean).liveLooking, false);
  assert.throws(() => tc.refuseSrc('/nope', { realpathSync: () => { throw new Error('x'); } }), /does not exist/);
});

test('ownsPid: cwd must equal the app folder', () => {
  assert.strictEqual(tc.ownsPid(123, '/tmp/mm-testcopy/' + ID + '/app', (f) => { assert.strictEqual(f, '/proc/123/cwd'); return '/tmp/mm-testcopy/' + ID + '/app'; }), true);
  assert.strictEqual(tc.ownsPid(123, '/tmp/mm-testcopy/' + ID + '/app', () => '/home/x'), false);
  assert.strictEqual(tc.ownsPid(123, '/a', () => { throw new Error('ESRCH'); }), false);
  assert.strictEqual(tc.ownsPid(1, '/a', () => '/a'), false);
  assert.strictEqual(tc.ownsPid(NaN, '/a', () => '/a'), false);
});

function fakeIo(manifest, extra = {}) {
  const calls = [], written = [];
  return {
    calls, written,
    readFile: () => JSON.stringify(manifest),
    writeFile: (f, d) => written.push([f, JSON.parse(d)]),
    run: (c, a) => { calls.push([c, ...a]); return { status: 0, stdout: '' }; },
    kill: (pid, sig) => calls.push(['kill', pid, sig]),
    sleep: async () => {}, ...extra,
  };
}

test('stop: systemd stops only the exact unit; wrong unit refused', async () => {
  const m = { id: ID, mode: 'systemd', unit: 'mm-testcopy-' + ID, app: '/a' };
  const io = fakeIo(m);
  await tc.stopCopy(ID, io);
  assert.deepStrictEqual(io.calls, [['systemctl', '--user', 'stop', 'mm-testcopy-' + ID + '.service']]);
  assert.strictEqual(io.written[0][1].state, 'stopped');
  const bad = fakeIo({ ...m, unit: 'sshd' });
  await assert.rejects(tc.stopCopy(ID, bad), /is not mm-testcopy-/);
  assert.deepStrictEqual(bad.calls, []);
  await assert.rejects(tc.stopCopy('tc-../x', io), /bad id/);
  await assert.rejects(tc.stopCopy(ID, fakeIo({ ...m, id: 'tc-ffffffff' })), /does not belong/);
});

test('stop: detached refuses when cwd differs, signals when it matches', async () => {
  const m = { id: ID, mode: 'detached', pid: 4242, app: '/tmp/mm-testcopy/' + ID + '/app' };
  const io = fakeIo(m, { readlink: () => '/home/other', isAlive: () => true });
  await assert.rejects(tc.stopCopy(ID, io), /no longer belongs/);
  assert.ok(!io.calls.some(c => c[0] === 'kill'));
  let alive = true;
  const ok = fakeIo(m, { readlink: () => m.app, isAlive: () => alive, kill: (pid, sig) => { ok.calls.push(['kill', pid, sig]); if (sig === 'SIGTERM') alive = false; } });
  await tc.stopCopy(ID, ok);
  assert.deepStrictEqual(ok.calls, [['kill', 4242, 'SIGTERM']]);
  // a stubborn process gets SIGKILL
  const stub = fakeIo(m, { readlink: () => m.app, isAlive: () => true });
  await tc.stopCopy(ID, stub);
  assert.deepStrictEqual(stub.calls, [['kill', 4242, 'SIGTERM'], ['kill', 4242, 'SIGKILL']]);
  // dead pid: nothing signalled
  const gone = fakeIo(m, { readlink: () => { throw new Error('ESRCH'); }, isAlive: () => false });
  await tc.stopCopy(ID, gone);
  assert.ok(!gone.calls.some(c => c[0] === 'kill'));
});

test('clean: refuses roots outside /tmp/mm-testcopy and symlinks', async () => {
  const m = { id: ID, mode: 'systemd', unit: 'mm-testcopy-' + ID, app: '/a', state: 'stopped' };
  const removed = [];
  const io = fakeIo(m, { realpath: () => '/etc', rm: (p) => removed.push(p), hasDocker: false });
  await assert.rejects(tc.cleanCopy(ID, io), /not a plain folder/);
  assert.deepStrictEqual(removed, []);
  const link = fakeIo(m, { realpath: () => '/home/x/other', rm: (p) => removed.push(p), hasDocker: false });
  await assert.rejects(tc.cleanCopy(ID, link), /not a plain folder/);
  await assert.rejects(tc.cleanCopy('../../etc', io), /bad id/);
  assert.deepStrictEqual(removed, []);
});

test('clean: stops a running copy, removes labelled containers and only the root', async () => {
  const m = { id: ID, mode: 'systemd', unit: 'mm-testcopy-' + ID, app: '/a' };
  const removed = [];
  const io = fakeIo(m, { realpath: (p) => p, rm: (p) => removed.push(p), hasDocker: true });
  io.run = (c, a) => {
    io.calls.push([c, ...a]);
    if (c === 'systemctl' && a[1] === 'is-active') return { status: 0, stdout: 'active\n' };
    if (c === 'docker' && a[0] === 'ps') return { status: 0, stdout: 'abc123def456\n' };
    return { status: 0, stdout: '' };
  };
  const r = await tc.cleanCopy(ID, io);
  assert.deepStrictEqual(removed, ['/tmp/mm-testcopy/' + ID]);
  assert.ok(io.calls.some(c => c.join(' ') === 'systemctl --user stop mm-testcopy-' + ID + '.service'));
  assert.ok(io.calls.some(c => c.join(' ') === 'docker ps -aq --filter label=mm-testcopy=' + ID));
  assert.ok(io.calls.some(c => c.join(' ') === 'docker rm -f abc123def456'));
  assert.ok(r.removed.includes('/tmp/mm-testcopy/' + ID));
});
