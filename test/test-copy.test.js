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

const dirStat = (o = {}) => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: process.getuid(), mode: 0o40700, ...o });

test('safeRoot refuses a symlinked, foreign or missing root (lstat checks)', () => {
  const ok = () => dirStat();
  assert.strictEqual(tc.safeRoot(ID, (p) => p, ok), '/tmp/mm-testcopy/' + ID);
  assert.throws(() => tc.safeRoot(ID, () => '/etc', ok), /not a plain folder/);
  assert.throws(() => tc.safeRoot(ID, () => { throw new Error('ENOENT'); }, ok), /no test copy folder/);
  // fix 4: new lstat checks (old safeRoot only compared realpath)
  assert.throws(() => tc.safeRoot(ID, (p) => p, () => dirStat({ isSymbolicLink: () => true })), /symlink/);
  assert.throws(() => tc.safeRoot(ID, (p) => p, () => dirStat({ uid: process.getuid() + 1 })), /not owned by you/);
});

test('ensureBase: creates 0700, refuses symlink, foreign owner; tightens group/other bits', () => {
  const made = [];
  const mk = (st, existing = true) => ({ mkdirSync: (p, o) => { if (existing) { const e = new Error('x'); e.code = 'EEXIST'; throw e; } made.push([p, o]); }, lstatSync: () => st });
  assert.strictEqual(tc.ensureBase(mk(dirStat())), '/tmp/mm-testcopy');
  tc.ensureBase(mk(dirStat(), false));
  assert.deepStrictEqual(made, [['/tmp/mm-testcopy', { mode: 0o700 }]]);
  assert.throws(() => tc.ensureBase(mk(dirStat({ isSymbolicLink: () => true }))), /symlink/);
  assert.throws(() => tc.ensureBase(mk(dirStat({ uid: process.getuid() + 1 }))), /not owned/);
  assert.throws(() => tc.ensureBase(mk(dirStat({ isDirectory: () => false }))), /not a folder/);
});

test('ensureBase: tightens an owned folder with group/other bits via chmod 0700, throws if bits remain', () => {
  const mk = (before, after, flag, chmodSync) => ({ mkdirSync: (p) => { const e = new Error('x'); e.code = 'EEXIST'; throw e; }, lstatSync: () => (flag.called ? after : before), chmodSync });
  // chmod fixes the bits: no throw, chmodSync called with (BASE, 0o700)
  let calls;
  const fixed = { called: false };
  const chmodOk = (p, m) => { fixed.called = true; calls = [p, m]; };
  assert.strictEqual(tc.ensureBase(mk(dirStat({ mode: 0o40755 }), dirStat({ mode: 0o40700 }), fixed, chmodOk)), '/tmp/mm-testcopy');
  assert.deepStrictEqual(calls, ['/tmp/mm-testcopy', 0o700]);
  // chmod leaves the bits: still throws
  const stubborn = { called: false };
  const chmodNoop = (p, m) => { stubborn.called = true; };
  assert.throws(() => tc.ensureBase(mk(dirStat({ mode: 0o40755 }), dirStat({ mode: 0o40755 }), stubborn, chmodNoop)), /chmod 700/);
});

test('launchArgs: env -i clean environment, no token anywhere, no --setenv', () => {
  const saved = { ...process.env };
  process.env.ANTHROPIC_API_KEY = 'sk-ant-secret'; process.env.OPENAI_API_KEY = 'sk-secret'; process.env.HOME = '/home/someone'; process.env.PATH = '/weird/bin';
  try {
    const root = '/tmp/mm-testcopy/' + ID;
    const a = tc.launchArgs({ id: ID, app: root + '/app', root, port: 9650, token: 'SECRETTOKEN', limitSec: 300, standIn: 'http://127.0.0.1:9700/v1', execPath: '/usr/bin/node' });
    const s = a.join('\n');
    assert.ok(a.includes('RuntimeMaxSec=300s'));
    assert.ok(a.includes('--unit=mm-testcopy-' + ID));
    const i = a.indexOf('/usr/bin/env');
    assert.deepStrictEqual(a.slice(i), ['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=' + root + '/home', 'PORT=9650', 'MM_VOICE_NO_AUTO_INSTALL=1', 'LANG=C.UTF-8', 'LM_STUDIO_URL=http://127.0.0.1:9700/v1', '/usr/bin/timeout', '-k', '10', '300', '/usr/bin/node', 'server.js']);
    assert.ok(!a.some(x => x.startsWith('--setenv')));
    assert.ok(!/SECRETTOKEN|HUB_SETUP_TOKEN/.test(s));
    assert.ok(a.includes('StandardOutput=append:' + root + '/server.log'));
    assert.ok(!/ANTHROPIC|OPENAI|sk-|\/home\/someone|\/weird/.test(s));
    const noStand = tc.launchArgs({ id: ID, app: '/a', root: '/r', port: 9650, limitSec: 60, execPath: '/n' });
    assert.ok(!noStand.some(x => x.includes('LM_STUDIO_URL')));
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

function fakeIo(manifest, extra = {}) {
  const calls = [], written = [];
  return {
    calls, written,
    readFile: () => JSON.stringify(manifest),
    writeFile: (f, d) => written.push([f, JSON.parse(d)]),
    run: (c, a) => { calls.push([c, ...a]); return { status: 0, stdout: 'inactive\n' }; },
    sleep: async () => {}, ...extra,
  };
}
const UNIT = 'mm-testcopy-' + ID + '.service';

test('stop: only systemctl stop of the unit derived from the id; manifest unit/app/pid never used', async () => {
  // old code: refused a manifest with a wrong unit, killed manifest pids in detached mode. New: manifest fields are ignored.
  const m = { id: ID, mode: 'detached', unit: 'sshd', app: '/etc', pid: 4242 };
  const io = fakeIo(m);
  await tc.stopCopy(ID, io);
  assert.deepStrictEqual(io.calls, [['systemctl', '--user', 'stop', UNIT], ['systemctl', '--user', 'is-active', UNIT]]);
  assert.strictEqual(io.written[0][1].state, 'stopped');
  assert.ok(!io.calls.some(c => c[0] === 'kill' || c.includes('sshd') || c.includes('4242')));
  await assert.rejects(tc.stopCopy('tc-../x', io), /bad id/);
  await assert.rejects(tc.stopCopy(ID, fakeIo({ ...m, id: 'tc-ffffffff' })), /does not belong/);
});

test('script has no pid signalling or detached mode', () => {
  const src = require('fs').readFileSync(require.resolve('../scripts/test-copy.js'), 'utf8');
  assert.ok(!/process\.kill|detached|ownsPid|--setenv|HUB_SETUP_TOKEN=/.test(src.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')));
  assert.strictEqual(tc.ownsPid, undefined);
  assert.strictEqual(tc.detachedEnv, undefined);
});

test('stop: waits for is-active to leave active; still running -> throws, manifest unchanged', async () => {
  const seq = ['deactivating\n', 'deactivating\n', 'inactive\n'];
  const io = fakeIo({ id: ID });
  io.run = (c, a) => { io.calls.push([c, ...a]); return { status: 0, stdout: a[1] === 'is-active' ? seq.shift() : '' }; };
  await tc.stopCopy(ID, io);
  assert.strictEqual(io.calls.filter(c => c[2] === 'is-active').length, 3);
  assert.strictEqual(io.written.length, 1);
  // old code never checked: stop exit status 1 and unit still active must fail
  const stuck = fakeIo({ id: ID });
  stuck.run = (c, a) => { stuck.calls.push([c, ...a]); return a[1] === 'stop' ? { status: 1, stdout: '' } : { status: 0, stdout: 'active\n' }; };
  await assert.rejects(tc.stopCopy(ID, stuck), /still running/);
  assert.deepStrictEqual(stuck.written, []);
  assert.strictEqual(stuck.calls.filter(c => c[2] === 'is-active').length, 20);
});

test('liveState: active/activating are running, everything else ended', () => {
  const r = (out) => () => ({ status: 0, stdout: out });
  assert.strictEqual(tc.liveState(ID, r('active\n')), 'running');
  assert.strictEqual(tc.liveState(ID, r('activating\n')), 'running');
  for (const o of ['inactive\n', 'failed\n', '', 'unknown\n']) assert.strictEqual(tc.liveState(ID, r(o)), 'ended');
  assert.strictEqual(tc.liveState(ID, () => { throw new Error('no systemctl'); }), 'ended');
  const seen = []; tc.liveState(ID, (c, a) => { seen.push([c, ...a]); return { stdout: '' }; });
  assert.deepStrictEqual(seen, [['systemctl', '--user', 'is-active', UNIT]]);
  assert.throws(() => tc.liveState('../x', r('active')), /bad id/);
});

test('takenPorts: only running copies (and fresh starting ones) hold a port', () => {
  const run = (c, a) => ({ stdout: a[2] === 'mm-testcopy-tc-00000001.service' ? 'active\n' : 'inactive\n' });
  const now = Date.parse('2026-01-01T00:10:00Z');
  const ms = [
    { id: 'tc-00000001', port: 9601, state: 'running' },
    { id: 'tc-00000002', port: 9602, state: 'running' },                                            // ended: free again
    { id: 'tc-00000003', port: 9603, state: 'starting', startedAt: '2026-01-01T00:09:00Z' },        // launching: held
    { id: 'tc-00000004', port: 9604, state: 'starting', startedAt: '2025-12-31T00:00:00Z' },        // abandoned
  ];
  assert.deepStrictEqual([...tc.takenPorts(ms, run, now)].sort(), [9601, 9603]);
});

test('port lock: atomic mkdir, waits and retries, releases in finally', async () => {
  const dirs = new Set(); let t = 0; const sleeps = [];
  const io = { mkdir: (p) => { if (dirs.has(p)) { const e = new Error('x'); e.code = 'EEXIST'; throw e; } dirs.add(p); }, rmdir: (p) => dirs.delete(p), stat: () => ({ mtimeMs: t }), sleep: async (ms) => { sleeps.push(ms); t += ms; }, now: () => t };
  assert.strictEqual(await tc.withPortLock(async () => { assert.ok(dirs.has(tc.LOCK_DIR)); return 7; }, io), 7);
  assert.strictEqual(dirs.size, 0);
  await assert.rejects(tc.withPortLock(async () => { throw new Error('boom'); }, io), /boom/);
  assert.strictEqual(dirs.size, 0);
  // held by someone else for 1 s: waits 200 ms steps then gets it
  dirs.add(tc.LOCK_DIR); sleeps.length = 0;
  let calls = 0; const io2 = { ...io, sleep: async (ms) => { sleeps.push(ms); t += ms; if (++calls === 5) dirs.delete(tc.LOCK_DIR); } };
  await tc.withPortLock(async () => 1, io2);
  assert.deepStrictEqual(sleeps, [200, 200, 200, 200, 200]);
  // held forever and fresh: gives up after 15 s
  dirs.add(tc.LOCK_DIR); t = 0; const fresh = { ...io, stat: () => ({ mtimeMs: t }) };
  await assert.rejects(tc.withPortLock(async () => 1, fresh), /holds the port lock/);
  assert.ok(t >= 15000 && t < 15400);
  // stale (older than 60 s): removed once, then taken
  dirs.add(tc.LOCK_DIR); t = 100000; const removed = [];
  const stale = { ...io, stat: () => ({ mtimeMs: 1000 }), rmdir: (p) => { removed.push(p); dirs.delete(p); } };
  assert.strictEqual(await tc.withPortLock(async () => 'got', stale), 'got');
  assert.strictEqual(removed[0], tc.LOCK_DIR);
});

test('checkListener: the listener on the port must be in this copy\'s unit cgroup', () => {
  const run = (out) => (c, a) => { assert.deepStrictEqual([c, ...a], ['ss', '-ltnpH', 'sport = :9650']); return { status: 0, stdout: out }; };
  const line = 'LISTEN 0 511 127.0.0.1:9650 0.0.0.0:* users:(("node",pid=555,fd=20))\n';
  const good = (f) => { assert.strictEqual(f, '/proc/555/cgroup'); return '0::/user.slice/user-1000.slice/user@1000.service/app.slice/' + UNIT + '\n'; };
  tc.checkListener({ id: ID, port: 9650, run: run(line), readFile: good });
  assert.throws(() => tc.checkListener({ id: ID, port: 9650, run: run(line), readFile: () => '0::/user.slice/other.service\n' }), /another program holds port 9650/);
  assert.throws(() => tc.checkListener({ id: ID, port: 9650, run: run(''), readFile: good }), /another program holds port/);
  assert.throws(() => tc.checkListener({ id: ID, port: 9650, run: run(line), readFile: () => { throw new Error('ENOENT'); } }), /another program/);
  // two listeners, one foreign: refused
  const two = line + 'LISTEN 0 1 0.0.0.0:9650 0.0.0.0:* users:(("x",pid=556,fd=3))\n';
  assert.throws(() => tc.checkListener({ id: ID, port: 9650, run: run(two), readFile: (f) => f.includes('555') ? UNIT : 'x' }), /another program/);
});

test('copyFilter refuses a symlink whose target is outside the source', () => {
  const links = { '/s/ok': '/s/lib', '/s/evil': '/etc', '/s/dangling': null };
  const fsLike = {
    realpathSync: (p) => { if (p === '/s') return '/s'; if (p in links) { if (links[p] === null) throw new Error('ENOENT'); return links[p]; } return p; },
    lstatSync: (p) => ({ isSymbolicLink: () => p in links }),
  };
  const f = tc.copyFilter('/s', fsLike);
  assert.strictEqual(f('/s/ok'), true);
  assert.strictEqual(f('/s/lib/x.js'), true);
  assert.throws(() => f('/s/evil'), /\/s\/evil.*outside the source/);
  assert.throws(() => f('/s/dangling'), /cannot be resolved/);
  assert.strictEqual(f('/s/node_modules'), false); // top-level node_modules is handled separately
});

test('nodeModulesPlan: a link into the live install is copied, anything else linked', () => {
  const none = { realpathSync: (p) => { throw new Error('x'); } };
  assert.strictEqual(tc.nodeModulesPlan(tc.LIVE_INSTALL + '/node_modules', tc.LIVE_INSTALL, none), 'copied');
  assert.strictEqual(tc.nodeModulesPlan('/w/clone/node_modules', tc.LIVE_INSTALL, none), 'linked');
  assert.strictEqual(tc.nodeModulesPlan(tc.LIVE_INSTALL + '-x/node_modules', tc.LIVE_INSTALL, none), 'linked');
  assert.strictEqual(tc.nodeModulesPlan('/real/live/node_modules', '/link/live', { realpathSync: () => '/real/live' }), 'copied');
});

test('clean: refuses roots outside /tmp/mm-testcopy and symlinks', async () => {
  const m = { id: ID, state: 'stopped' };
  const removed = [];
  const io = fakeIo(m, { realpath: () => '/etc', rm: (p) => removed.push(p), hasDocker: false });
  await assert.rejects(tc.cleanCopy(ID, io), /not a plain folder/);
  assert.deepStrictEqual(removed, []);
  const link = fakeIo(m, { realpath: (p) => p, lstat: () => dirStat({ isSymbolicLink: () => true }), rm: (p) => removed.push(p), hasDocker: false });
  await assert.rejects(tc.cleanCopy(ID, link), /symlink/);
  await assert.rejects(tc.cleanCopy('../../etc', io), /bad id/);
  assert.deepStrictEqual(removed, []);
});

function cleanIo(m, { active = 'inactive\n', ps = [''], rmStatus = 0, extra = {} } = {}) {
  const removed = [];
  const io = fakeIo(m, { realpath: (p) => p, lstat: () => dirStat(), rm: (p) => removed.push(p), hasDocker: true, ...extra });
  const psq = [...ps];
  io.removed = removed;
  io.run = (c, a) => {
    io.calls.push([c, ...a]);
    if (c === 'systemctl' && a[1] === 'is-active') return { status: 0, stdout: active };
    if (c === 'docker' && a[0] === 'ps') return { status: 0, stdout: psq.length > 1 ? psq.shift() : psq[0] };
    if (c === 'docker' && a[0] === 'rm') return { status: rmStatus, stdout: '' };
    return { status: 0, stdout: '' };
  };
  return io;
}

test('clean: stops a running copy, removes labelled containers, verifies, then only the root', async () => {
  const io = cleanIo({ id: ID }, { active: 'active\n', ps: ['abc123def456\n', ''] });
  // is-active: active first, inactive after the stop
  let n = 0; const base = io.run;
  io.run = (c, a) => (c === 'systemctl' && a[1] === 'is-active') ? (io.calls.push([c, ...a]), { status: 0, stdout: ++n === 1 ? 'active\n' : 'inactive\n' }) : base(c, a);
  const r = await tc.cleanCopy(ID, io);
  assert.deepStrictEqual(io.removed, ['/tmp/mm-testcopy/' + ID]);
  assert.ok(io.calls.some(c => c.join(' ') === 'systemctl --user stop ' + UNIT));
  assert.ok(io.calls.some(c => c.join(' ') === 'docker rm -f abc123def456'));
  assert.strictEqual(io.calls.filter(c => c[0] === 'docker' && c[1] === 'ps').length, 2); // re-listed
  assert.ok(r.removed.includes('/tmp/mm-testcopy/' + ID));
});

test('clean: keeps folder when the unit will not stop, or a container survives, or rm fails', async () => {
  // old code ignored all of these and deleted the folder
  const stuck = cleanIo({ id: ID }, { active: 'active\n' });
  await assert.rejects(tc.cleanCopy(ID, stuck), /still running/);
  assert.deepStrictEqual(stuck.removed, []);
  const left = cleanIo({ id: ID }, { ps: ['abc123def456\n'] });          // listed again after rm
  await assert.rejects(tc.cleanCopy(ID, left), /could not be removed \(abc123def456\)/);
  assert.deepStrictEqual(left.removed, []);
  const bad = cleanIo({ id: ID }, { ps: ['abc123def456\n', ''], rmStatus: 1 });
  await assert.rejects(tc.cleanCopy(ID, bad), /could not be removed/);
  assert.deepStrictEqual(bad.removed, []);
  assert.deepStrictEqual(bad.written, []);
});

test('clean --expired: cleans only ended copies, skips failures and reports each', async () => {
  const A = 'tc-0000000a', B = 'tc-0000000b', C = 'tc-0000000c', D = 'tc-0000000d';
  const manifests = [{ id: A, state: 'running' }, { id: B, state: 'stopped' }, { id: C, state: 'stopped' }, { id: D, state: 'starting', startedAt: new Date().toISOString() }];
  const removed = [];
  const io = {
    manifests: () => manifests, now: () => Date.now(),
    readFile: (f) => JSON.stringify(manifests.find(m => f.includes(m.id))),
    writeFile: () => {}, sleep: async () => {}, hasDocker: false,
    realpath: (p) => p, lstat: () => dirStat(),
    rm: (p) => { if (p.endsWith(C)) throw new Error('EBUSY'); removed.push(p); },
    run: (c, a) => ({ status: 0, stdout: a[2] === `mm-testcopy-${A}.service` ? 'active\n' : 'inactive\n' }),
  };
  // A is running (and stays running: clean --expired must not touch it); D is still starting
  const res = await tc.cleanExpired(io);
  assert.deepStrictEqual(res.map(r => [r.id, r.ok]), [[B, true], [C, false]]);
  assert.match(res[1].error, /EBUSY/);
  assert.deepStrictEqual(removed, ['/tmp/mm-testcopy/' + B]);
});

// ── new-install defaults for a copy ──
const fs = require('fs');
const os = require('os');
const REPO = path.join(__dirname, '..');
function fakeApp(parent, { selfcheck = true } = {}) {
  const app = path.join(parent, 'app');
  fs.mkdirSync(path.join(app, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(app, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(app, 'data'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'lib', 'behaviour-changes.js'), path.join(app, 'lib', 'behaviour-changes.js'));
  fs.copyFileSync(path.join(REPO, 'templates', 'behaviour-changes.json'), path.join(app, 'templates', 'behaviour-changes.json'));
  if (selfcheck) {
    fs.mkdirSync(path.join(app, 'lib', 'selfcheck'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'lib', 'selfcheck', 'new-install.js'), path.join(app, 'lib', 'selfcheck', 'new-install.js'));
  }
  return app;
}
const noAt = (s) => Object.fromEntries(Object.entries(s.entries).map(([k, v]) => [k, { ...v, at: 'x' }]));
function listAll(dir) { const o = []; for (const n of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, n.name); o.push(p); if (n.isDirectory()) o.push(...listAll(p)); } return o; }

test('default start step seeds the copy\'s state file exactly like seedNew on a temp dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-seed-'));
  try {
    const app = fakeApp(path.join(tmp, 'copy'));
    const r = tc.applyDefaults(app, false);
    assert.strictEqual(r.seeded, true);
    assert.strictEqual(r.stateFile, path.join(app, 'data', 'behaviour-reviews.json'));
    const got = JSON.parse(fs.readFileSync(r.stateFile, 'utf8'));
    const ref = path.join(tmp, 'ref', 'state.json');
    require('../lib/behaviour-changes.js').seedNew({ stateFile: ref, manifestFile: path.join(REPO, 'templates', 'behaviour-changes.json') });
    const want = JSON.parse(fs.readFileSync(ref, 'utf8'));
    assert.ok(Object.keys(want.entries).length > 0);
    assert.deepStrictEqual(noAt(got), noAt(want));
    for (const e of Object.values(got.entries)) { assert.strictEqual(e.state, 'on'); assert.strictEqual(e.by, 'new-install'); }
    // an existing state file is never overwritten
    fs.writeFileSync(r.stateFile, '{"entries":{"keep":{"state":"off"}}}');
    assert.strictEqual(tc.applyDefaults(app, false).seeded, false);
    assert.match(fs.readFileSync(r.stateFile, 'utf8'), /keep/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('--existing-install writes no state file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-seed-'));
  try {
    const app = fakeApp(tmp);
    const r = tc.applyDefaults(app, true);
    assert.strictEqual(r.seeded, false);
    assert.ok(!fs.existsSync(path.join(app, 'data', 'behaviour-reviews.json')));
    assert.deepStrictEqual(fs.readdirSync(path.join(app, 'data')), []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('seeding writes only inside the copy root (nothing else in the parent changes)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-seed-'));
  try {
    fs.mkdirSync(path.join(tmp, 'other'));
    fs.writeFileSync(path.join(tmp, 'other', 'f'), 'x');
    const app = fakeApp(path.join(tmp, 'copy'));
    const before = new Set(listAll(tmp));
    tc.applyDefaults(app, false);
    const added = listAll(tmp).filter(p => !before.has(p));
    assert.deepStrictEqual(added, [path.join(app, 'data', 'behaviour-reviews.json')]);
    // a copy whose lib/behaviour-changes.js is a link to a file outside the copy is refused
    const app2 = fakeApp(path.join(tmp, 'copy2'));
    fs.rmSync(path.join(app2, 'lib', 'behaviour-changes.js'));
    fs.symlinkSync(path.join(REPO, 'lib', 'behaviour-changes.js'), path.join(app2, 'lib', 'behaviour-changes.js'));
    assert.throws(() => tc.seedNewInstallDefaults(app2), /outside the copy/);
    assert.ok(!fs.existsSync(path.join(app2, 'data', 'behaviour-reviews.json')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('help text and parseArgs show --existing-install', () => {
  assert.match(tc.USAGE, /--existing-install/);
  assert.match(tc.USAGE, /new-install \| existing-install/);
  assert.strictEqual(tc.parseArgs(['start', '--existing-install']).flags['existing-install'], true);
});

test('the copy writes settings.json exactly once from copySettings (source level)', () => {
  const src = require('fs').readFileSync(require.resolve('../scripts/test-copy.js'), 'utf8');
  const code = src.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '');
  const lines = code.split('\n').filter(l => l.includes("'settings.json'"));
  assert.strictEqual(lines.length, 1, 'scripts/test-copy.js writes the copy settings.json exactly once');
  assert.match(lines[0], /copySettings\(app, existingInstall\)/);
  assert.ok(!/sandboxDefaults|clientUpdateRestart/.test(lines[0]), 'the keys are built inside copySettings, not in the write');
});

// ── copySettings: the self-check off, like a real new install ──
test('copySettings: a new-install copy records selfCheck off and keeps the present keys', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-settings-'));
  try {
    const app = fakeApp(path.join(tmp, 'copy'));
    const s = tc.copySettings(app, false);
    assert.deepStrictEqual(s.selfCheck, { enabled: false });
    assert.deepStrictEqual(s.sandboxDefaults, { member: 'off', admin: 'off' });
    assert.strictEqual(s.clientUpdateRestart, 'off');
    // same value the real first-run seeding produces (no second copy of the value)
    assert.deepStrictEqual(require('../lib/selfcheck/new-install.js').seedNewInstall({ getSetting: () => undefined, updateSettings: () => {} }), true);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('copySettings: --existing-install records nothing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-settings-'));
  try {
    const app = fakeApp(path.join(tmp, 'copy'));
    const s = tc.copySettings(app, true);
    assert.strictEqual(s.selfCheck, undefined);
    assert.deepStrictEqual(Object.keys(s).sort(), ['clientUpdateRestart', 'sandboxDefaults']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('copySettings: an older clone without the file works, no selfCheck and no throw', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-settings-'));
  try {
    const app = fakeApp(path.join(tmp, 'copy'), { selfcheck: false });
    const s = tc.copySettings(app, false);
    assert.strictEqual(s.selfCheck, undefined);
    assert.strictEqual(s.clientUpdateRestart, 'off');
    assert.deepStrictEqual(s.sandboxDefaults, { member: 'off', admin: 'off' });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('copySettings: a symlinked seeding file that leads outside the copy is refused', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-settings-'));
  try {
    const app = fakeApp(path.join(tmp, 'copy'));
    const target = path.join(app, 'lib', 'selfcheck', 'new-install.js');
    fs.rmSync(target);
    fs.symlinkSync(path.join(REPO, 'lib', 'selfcheck', 'new-install.js'), target);
    assert.throws(() => tc.copySettings(app, false), /outside the copy/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('lib/component-watch.js reads clientUpdateRestart and off means no restart', () => {
  const src = require('fs').readFileSync(path.join(REPO, 'lib', 'component-watch.js'), 'utf8');
  assert.ok(src.includes("getSetting('clientUpdateRestart'"), 'component-watch reads the clientUpdateRestart setting');
  assert.ok(src.includes("'off'"), 'component-watch knows the off value');
  // off only stages: nothing is applied when the setting is off
  assert.match(src, /restartSetting\(\) === 'off'.*return \{ state: 'off' \}/);
});
