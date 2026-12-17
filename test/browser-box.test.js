'use strict';
// lib/browser-box (fake docker runner and fake child process, never the real docker or a real browser).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const bb = require('../lib/browser-box');
const { createBrowserBox, PLAYWRIGHT_VERSION, IMAGE, CLOSED } = bb;

const INST = 'abcd0123';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'browser-box-test-'));

/** A fake box directory (the hash covers what is in it). */
function boxDir(extra = '') {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'Dockerfile'), 'FROM x\n' + extra);
  fs.writeFileSync(path.join(d, 'driver.js'), '// driver\n');
  fs.writeFileSync(path.join(d, 'egress-proxy.js'), '// proxy\n');
  return d;
}

function fakeDocker(o = {}) {
  const calls = []; const labels = { ...(o.images || {}) }; const existing = new Set(o.existing || []);
  const run = async (args, opts) => {
    calls.push(args);
    const [a, b] = args;
    if (o.noDocker) return { stdout: '', stderr: 'no docker', code: 127 };
    if (a === 'version') return { stdout: '27', stderr: '', code: 0 };
    if (a === 'image' && b === 'inspect') {
      const img = args[args.length - 1];
      return img in labels ? { stdout: JSON.stringify(labels[img]), stderr: '', code: 0 } : { stdout: '', stderr: 'No such image', code: 1 };
    }
    if (a === 'build') {
      await new Promise((r) => setTimeout(r, 15));
      if (o.failBuild) return { stdout: '', stderr: 'boom', code: 1 };
      labels[args[args.indexOf('-t') + 1]] = { 'hub.dockerfile': args[args.indexOf('--label') + 1].split('=')[1] };
      return { stdout: '', stderr: '', code: 0 };
    }
    if (a === 'network' && b === 'inspect') {
      const nm = args[args.length - 1];
      if (!existing.has(nm)) return { stdout: '', stderr: 'No such network', code: 1 };
      return { stdout: JSON.stringify({ Name: nm, Internal: nm.startsWith('mm-browser-net-') && !o.netNotInternal, Labels: { 'mm.browserinfra': o.foreignNet ? 'ffffffff' : INST } }), stderr: '', code: 0 };
    }
    if (a === 'inspect') {
      if (o.proxy) return { stdout: o.proxy, stderr: '', code: 0 };
      return { stdout: '', stderr: 'No such object', code: 1 };
    }
    if (a === 'ps') return { stdout: o.leftovers || '', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 0 };
  };
  return { run, calls, labels };
}

/** A fake docker child: collects stdin lines, lets the test push stdout lines or die. */
function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
  c.written = [];
  c.stdin = { write: (s) => { c.written.push(JSON.parse(s)); return true; }, on() {} };
  c.reply = (o) => c.stdout.emit('data', JSON.stringify(o) + '\n');
  c.die = (code = 1) => c.emit('exit', code);
  return c;
}

/** A manual timer: nothing fires until tick(ms) passes its time. */
function fakeTimers() {
  let t = 0, n = 0; const list = new Map();
  return {
    setTimer: (fn, ms) => { const id = ++n; list.set(id, { at: t + ms, fn }); return id; },
    clearTimer: (id) => { list.delete(id); },
    tick(ms) { t += ms; for (const [id, x] of [...list]) if (x.at <= t && list.has(id)) { list.delete(id); x.fn(); } },
    count: () => list.size,
  };
}

function setup(o = {}) {
  const dir = o.dir || boxDir();
  const d = fakeDocker({ ...(o.docker || {}) });
  const timers = fakeTimers();
  const children = [];
  const spawnFn = (cmd, args, opts) => { const c = fakeChild(); c.cmd = cmd; c.args = args; c.opts = opts; children.push(c); return c; };
  const box = createBrowserBox({ run: d.run, spawnFn, dir, installTag: INST, env: { PATH: '/bin', HOME: '/h' }, uid: 1000, gid: 1000, hubPort: () => 8888, randomId: () => 'r4nd0m', setTimer: timers.setTimer, clearTimer: timers.clearTimer, log: () => {}, getInterfaces: FAKE_IFS, ...(o.box || {}) });
  if (o.ready !== false) d.labels[IMAGE] = { 'hub.dockerfile': box.sourceHash() };
  return { box, d, timers, children, dir };
}
const FAKE_IFS = () => ({
  eth0: [{ address: '93.184.216.10', family: 'IPv4', cidr: '93.184.216.10/24' }, { address: '2606:4700:1:2::5', family: 'IPv6', netmask: 'ffff:ffff:ffff:ffff::' }],
  lo: [{ address: '127.0.0.1', family: 'IPv4', cidr: '127.0.0.1/8', internal: true }],
});
const crypto = require('crypto');
const netsHash = (list) => crypto.createHash('sha256').update(list.join(',')).digest('hex').slice(0, 16);
const infraExisting = [`mm-browser-net-${INST}`, `mm-browser-out-${INST}`];
const proxyOk = (box) => `true ${INST} ${box.sourceHash()} 8888 ${netsHash(box.hostNetworks())}`;
const tick = () => new Promise((r) => setImmediate(r));

// ── image tag, label, build decision ──

test('the image tag carries the pinned Playwright version, exactly', () => {
  assert.match(PLAYWRIGHT_VERSION, /^\d+\.\d+\.\d+$/);
  assert.strictEqual(IMAGE, `mm-browser-box:${PLAYWRIGHT_VERSION}`);
  const df = fs.readFileSync(path.join(__dirname, '..', 'lib', 'browser-box', 'Dockerfile'), 'utf8');
  assert.ok(df.includes(`ARG PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}`), 'the Dockerfile default equals the tag');
  assert.ok(!/latest/i.test(df.replace(/^#.*$/gm, '')), 'nothing is pulled as latest');
  assert.match(df, /FROM node:22-bookworm-slim/);
  assert.match(df, /USER browser/);
});

test('build argv: tag, hash label, pinned build arg, Dockerfile and context', () => {
  const { box, dir } = setup();
  const argv = box.buildArgv();
  assert.deepStrictEqual(argv, ['build', '-t', IMAGE, '--label', `hub.dockerfile=${box.sourceHash()}`, '--build-arg', `PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}`, '-f', path.join(dir, 'Dockerfile'), dir]);
  assert.match(box.sourceHash(), /^[0-9a-f]{64}$/);
});

test('the hash covers Dockerfile, driver.js and egress-proxy.js, and tolerates a missing proxy file', () => {
  const a = boxDir(), b = boxDir();
  const ha = bb.sourceHash(a);
  assert.strictEqual(ha, bb.sourceHash(b));
  for (const f of ['Dockerfile', 'driver.js', 'egress-proxy.js']) {
    const d = boxDir(); fs.appendFileSync(path.join(d, f), '\n// changed\n');
    assert.notStrictEqual(bb.sourceHash(d), ha, f);
  }
  const c = boxDir(); fs.unlinkSync(path.join(c, 'egress-proxy.js'));
  assert.match(bb.sourceHash(c), /^[0-9a-f]{64}$/);
});

test('auto-build: image missing -> one build', async () => {
  const { box, d } = setup({ ready: false });
  assert.strictEqual(await box.available(), false);
  const r = await box.ensureImage({ reason: 'start' });
  assert.strictEqual(r.built, true);
  assert.strictEqual(d.calls.filter((c) => c[0] === 'build').length, 1);
  assert.strictEqual(await box.available(), true);
});

test('auto-build: stale image (old hash label) -> build; current -> none', async () => {
  const s = setup({ ready: false });
  s.d.labels[IMAGE] = { 'hub.dockerfile': 'old' };
  assert.strictEqual(await s.box.available(), false);
  assert.strictEqual((await s.box.ensureImage()).built, true);
  assert.strictEqual(s.d.calls.filter((c) => c[0] === 'build').length, 1);
  assert.strictEqual((await s.box.ensureImage()).built, false);
  assert.strictEqual(s.d.calls.filter((c) => c[0] === 'build').length, 1);
  const c = setup();
  assert.strictEqual(await c.box.available(), true);
  assert.strictEqual((await c.box.ensureImage()).built, false);
  assert.strictEqual(c.d.calls.filter((x) => x[0] === 'build').length, 0);
});

test('auto-build: an image without any label counts as stale', async () => {
  const s = setup({ ready: false });
  s.d.labels[IMAGE] = null;
  assert.strictEqual(await s.box.available(), false);
  assert.strictEqual((await s.box.ensureImage()).built, true);
});

test('auto-build: one build at a time for concurrent callers', async () => {
  const { box, d } = setup({ ready: false });
  const rs = await Promise.all([box.ensureImage(), box.ensureImage(), box.ensureImage()]);
  assert.strictEqual(d.calls.filter((c) => c[0] === 'build').length, 1);
  assert.ok(rs.every((r) => r.built === true));
});

test('auto-build: timeout is 30 minutes; a failed build is retried only after an hour', async () => {
  let t = 1000;
  const timeouts = [];
  const s = setup({ ready: false, docker: { failBuild: true }, box: { now: () => t } });
  const orig = s.d.run;
  const box = createBrowserBox({ run: (a, o) => { if (a[0] === 'build') timeouts.push(o.timeout); return orig(a, o); }, dir: s.dir, installTag: INST, env: {}, now: () => t, log: () => {} });
  assert.strictEqual((await box.ensureImage()).built, false);
  assert.strictEqual(timeouts[0], 30 * 60 * 1000);
  assert.match((await box.ensureImage()).why, /tried again later/);
  assert.strictEqual(timeouts.length, 1);
  t += 59 * 60 * 1000;
  await box.ensureImage(); assert.strictEqual(timeouts.length, 1);
  t += 2 * 60 * 1000;
  await box.ensureImage(); assert.strictEqual(timeouts.length, 2);
});

test('auto-build: no docker -> no build; a remote docker is refused', async () => {
  const a = setup({ ready: false, docker: { noDocker: true } });
  const r = await a.box.ensureImage();
  assert.strictEqual(r.built, false); assert.match(r.why, /Docker is not available/);
  assert.strictEqual(a.d.calls.filter((c) => c[0] === 'build').length, 0);
  const b = setup({ ready: false, box: { env: { PATH: '/bin', DOCKER_HOST: 'tcp://10.0.0.1:2375' } } });
  assert.match((await b.box.ensureImage()).why, /remote Docker/);
  assert.strictEqual(b.d.calls.length, 0);
});

test('every docker call gets the one docker env, pinned to the local socket', async () => {
  const seen = [];
  const s = setup();
  const box = createBrowserBox({ run: async (a, o) => { seen.push(o.env); return s.d.run(a, o); }, dir: s.dir, installTag: INST, env: { PATH: '/bin', HOME: '/h', SECRET: 'x' } });
  await box.available();
  assert.ok(seen.length >= 2);
  for (const e of seen) assert.deepStrictEqual(e, { PATH: '/bin', HOME: '/h', DOCKER_HOST: 'unix:///var/run/docker.sock' });
});

// ── networks and proxy ──

test('network and proxy create argv', () => {
  const { box } = setup();
  const [internal, out] = box.netArgv();
  assert.deepStrictEqual(internal, ['network', 'create', '--internal', '--label', `mm.browserinfra=${INST}`, `mm-browser-net-${INST}`]);
  assert.deepStrictEqual(out, ['network', 'create', '--label', `mm.browserinfra=${INST}`, `mm-browser-out-${INST}`]);
  const p = box.proxyArgv();
  assert.deepStrictEqual(p, ['run', '--name', `mm-browser-proxy-${INST}`, '-d', '--init', '--restart', 'unless-stopped', '--network', `mm-browser-out-${INST}`,
    '--user', '10001:10001', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--cpus', '0.5', '--memory', '256m', '--memory-swap', '256m', '--pids-limit', '128',
    '--label', `mm.browserinfra=${INST}`, '--label', `hub.dockerfile=${box.sourceHash()}`, '--label', 'mm.blockports=8888', '--label', 'mm.hostnets=' + netsHash(box.hostNetworks()),
    '-e', 'PROXY_PORT=3128', '-e', 'PROXY_HOST=0.0.0.0', '-e', 'BLOCK_PORTS=8888', '-e', 'HOST_NETS=' + box.hostNetworks().join(','),
    IMAGE, 'node', '/opt/browser-box/egress-proxy.js']);
  assert.deepStrictEqual(box.proxyConnectArgv(), ['network', 'connect', `mm-browser-net-${INST}`, `mm-browser-proxy-${INST}`]);
});

test('BLOCK_PORTS is the hub port (PORT env by default, else 8888)', () => {
  const old = process.env.PORT;
  try {
    process.env.PORT = '9123';
    const a = createBrowserBox({ run: async () => ({ code: 0 }), installTag: INST, env: {} });
    assert.ok(a.proxyArgv().includes('BLOCK_PORTS=9123'));
    delete process.env.PORT;
    const b = createBrowserBox({ run: async () => ({ code: 0 }), installTag: INST, env: {} });
    assert.ok(b.proxyArgv().includes('BLOCK_PORTS=8888'));
  } finally { if (old === undefined) delete process.env.PORT; else process.env.PORT = old; }
});

test('ensureInfra creates both networks, starts the proxy, attaches it to the internal one', async () => {
  const { box, d } = setup();
  await box.ensureInfra();
  const [internal, out] = box.netArgv();
  assert.ok(d.calls.some((c) => JSON.stringify(c) === JSON.stringify(internal)));
  assert.ok(d.calls.some((c) => JSON.stringify(c) === JSON.stringify(out)));
  assert.ok(d.calls.some((c) => JSON.stringify(c) === JSON.stringify(box.proxyArgv())));
  assert.ok(d.calls.some((c) => JSON.stringify(c) === JSON.stringify(box.proxyConnectArgv())));
});

test('ensureInfra is idempotent: existing networks and a running current proxy create nothing', async () => {
  const s = setup({ docker: { existing: infraExisting } });
  s.d.calls.length = 0;
  const d2 = setup({ docker: { existing: infraExisting } });
  d2.d.proxyOut = null;
  const box = d2.box;
  // proxy answers: running, this install, current hash
  const dd = fakeDocker({ existing: infraExisting, proxy: proxyOk(box) });
  const b2 = createBrowserBox({ run: dd.run, dir: d2.dir, installTag: INST, env: {}, hubPort: () => 8888, log: () => {}, getInterfaces: FAKE_IFS });
  await b2.ensureInfra();
  assert.strictEqual(dd.calls.filter((c) => c[0] === 'network' && c[1] === 'create').length, 0);
  assert.strictEqual(dd.calls.filter((c) => c[0] === 'run').length, 0);
});

test('ensureInfra: a stopped proxy is started; a proxy from an older image is replaced; a foreign one is refused', async () => {
  const mk = (proxy) => { const s = setup({ docker: { existing: infraExisting, proxy } }); return s; };
  const base = setup();
  const h = base.box.sourceHash();
  const a = mk(`false ${INST} ${h} 8888 ${netsHash(base.box.hostNetworks())}`);
  await a.box.ensureInfra();
  assert.ok(a.d.calls.some((c) => c[0] === 'start' && c[1] === `mm-browser-proxy-${INST}`));
  const b = mk(`true ${INST} oldhash`);
  await b.box.ensureInfra();
  assert.ok(b.d.calls.some((c) => c[0] === 'rm' && c[1] === '-f' && c[2] === `mm-browser-proxy-${INST}`));
  assert.ok(b.d.calls.some((c) => c[0] === 'run' && c.includes('--name') && c.includes(`mm-browser-proxy-${INST}`)));
  const f = mk('true ffffffff somehash');
  await assert.rejects(() => f.box.ensureInfra(), /not this install's proxy/);
});

test('hostNetworks: only the addresses and network prefixes the proxy does not refuse (public by the proxy\'s own rule)', () => {
  const l = bb.hostNetworks(() => ({
    eth0: [{ address: '93.184.216.10', family: 'IPv4', cidr: '93.184.216.10/24' }, { address: '2606:4700:1:2::5', family: 'IPv6', netmask: 'ffff:ffff:ffff:ffff::' }],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', cidr: '172.17.0.1/16', internal: true }],
    lo: [{ address: '127.0.0.1', family: 'IPv4', cidr: '127.0.0.1/8', internal: true }],
    veth0: [{ address: 'fe80::1%veth0', family: 'IPv6', cidr: 'fe80::1/64', internal: true }],
  }));
  assert.deepStrictEqual(l, ['2606:4700:1:2::/64', '2606:4700:1:2::5', '93.184.216.0/24', '93.184.216.10']);
  // the loopback, the Docker bridge and the fe80 link-local are refused by the proxy itself: they must not be listed
  const z = bb.hostNetworks(() => ({ e: [{ address: 'fe80::1%eth0', family: 'IPv6', cidr: 'fe80::1/64' }, { address: '198.51.100.7', family: 'IPv4', netmask: '255.255.255.192' }] }));
  assert.deepStrictEqual(z, []);   // 198.51.100.0/24 is documentation: the proxy refuses it too
  assert.ok(!z.some((x) => x.includes('%')));
});

test('hostNetworks: a new fe80 veth address and a new Docker bridge do not change the mm.hostnets label (no proxy replacement)', () => {
  const base = () => ({
    eth0: [{ address: '93.184.216.10', family: 'IPv4', cidr: '93.184.216.10/24' }, { address: '2606:4700:1:2::5', family: 'IPv6', netmask: 'ffff:ffff:ffff:ffff::' }],
    lo: [{ address: '127.0.0.1', family: 'IPv4', cidr: '127.0.0.1/8', internal: true }],
    veth1: [{ address: 'fe80::2%veth1', family: 'IPv6', cidr: 'fe80::2/64', internal: true }],
    br0: [{ address: '172.18.0.1', family: 'IPv4', cidr: '172.18.0.1/16', internal: true }],
  });
  const { box } = setup({ box: { getInterfaces: base } });
  const before = box.proxyArgv();
  const afterI = () => {
    const i = base();
    i.veth2 = [{ address: 'fe80::3%veth2', family: 'IPv6', cidr: 'fe80::3/64', internal: true }];
    i.br1 = [{ address: '172.18.0.1', family: 'IPv4', cidr: '172.18.0.1/16', internal: true }];
    return i;
  };
  const after = box.proxyArgv(bb.hostNetworks(afterI));
  const hostnetsLabel = (argv) => argv.find((x) => String(x).startsWith('mm.hostnets='));
  assert.strictEqual(hostnetsLabel(after), hostnetsLabel(before));
  assert.strictEqual(after.filter((x) => String(x).startsWith('HOST_NETS=')).join(''), before.filter((x) => String(x).startsWith('HOST_NETS=')).join(''));
});

test('proxyArgv carries HOST_NETS and the mm.hostnets label', () => {
  const { box } = setup();
  const p = box.proxyArgv();
  const list = box.hostNetworks();
  assert.ok(p.includes('HOST_NETS=' + list.join(',')));
  assert.ok(p.includes('mm.hostnets=' + netsHash(list)));
  assert.ok(list.includes('93.184.216.0/24'));
});

test('ensureInfra replaces the proxy when its mm.hostnets label is old, and leaves it alone when it matches', async () => {
  const base = setup();
  const h = base.box.sourceHash();
  const old = setup({ docker: { existing: infraExisting, proxy: `true ${INST} ${h} 8888 0123456789abcdef` } });
  await old.box.ensureInfra();
  assert.ok(old.d.calls.some((c) => c[0] === 'rm' && c[1] === '-f' && c[2] === `mm-browser-proxy-${INST}`));
  assert.ok(old.d.calls.some((c) => c[0] === 'run' && c.includes(`mm-browser-proxy-${INST}`)));
  const none = setup({ docker: { existing: infraExisting, proxy: `true ${INST} ${h} 8888` } });   // a proxy from before the label
  await none.box.ensureInfra();
  assert.ok(none.d.calls.some((c) => c[0] === 'rm'));
  const same = setup({ docker: { existing: infraExisting, proxy: proxyOk(base.box) } });
  await same.box.ensureInfra();
  assert.ok(!same.d.calls.some((c) => c[0] === 'rm' || c[0] === 'run'));
});

test('while a session is live the host networks are re-checked every 5 minutes; none live -> no timer; a failure is only logged', async () => {
  const ivs = []; const logs = [];
  const mkI = (fn, ms) => { const o = { fn, ms, cleared: false, unref() {} }; ivs.push(o); return o; };
  let ifs = FAKE_IFS;
  const base = setup();
  const s = setup({ docker: { existing: infraExisting, proxy: proxyOk(base.box) }, box: { getInterfaces: () => ifs(), setIntervalFn: mkI, clearIntervalFn: (t) => { t.cleared = true; }, log: (m) => logs.push(m) } });
  assert.strictEqual(ivs.length, 0);
  const sess = await s.box.session('a', { outDir: path.join(tmp(), 'browser') });
  assert.strictEqual(ivs.length, 1);
  assert.strictEqual(ivs[0].ms, 5 * 60 * 1000);
  ifs = () => ({ eth0: [{ address: '93.184.216.20', family: 'IPv4', cidr: '93.184.216.20/24' }] });   // a public address the proxy does not refuse
  s.d.calls.length = 0;
  ivs[0].fn(); await tick(); await tick(); await tick();
  assert.ok(s.d.calls.some((c) => c[0] === 'rm' && c[1] === '-f'));
  assert.ok(s.d.calls.some((c) => c[0] === 'run' && c.some((x) => String(x).startsWith('HOST_NETS=') && x.includes('93.184.216.0/24'))));
  const closing = sess.close(); s.children[0].die(0); await closing;
  assert.ok(ivs[0].cleared);
});

test('ensureInfra never reuses a foreign or non-internal network', async () => {
  await assert.rejects(() => setup({ docker: { existing: infraExisting, foreignNet: true } }).box.ensureInfra(), /not this install's sealed network/);
  await assert.rejects(() => setup({ docker: { existing: infraExisting, netNotInternal: true } }).box.ensureInfra(), /internal/);
});

// ── the session ──

const startedSession = async (o = {}) => {
  const s = setup({ ...o, docker: { existing: infraExisting, ...(o.docker || {}) } });
  const outDir = path.join(tmp(), 'agent-files', 'browser');
  const sess = await s.box.session('Rivet', { outDir });
  return { ...s, sess, outDir };
};
const lastCmd = (s, i = 0) => s.children[i].written[s.children[i].written.length - 1];

test('session docker run argv: every security flag, the one mount, the internal network only, the proxy env', async () => {
  const s = await startedSession();
  assert.strictEqual(s.children.length, 1);
  const c = s.children[0];
  assert.strictEqual(c.cmd, 'docker');
  assert.deepStrictEqual(c.args, ['run', '-i', '--rm', '--name', 'mm-browser-rivet-r4nd0m', '--network', `mm-browser-net-${INST}`,
    '--user', '1000:1000', '--read-only', '--tmpfs', '/tmp:rw,size=512m,mode=1777', '--tmpfs', '/home/browser:rw,size=512m,mode=0700,uid=1000,gid=1000',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', '1g', '--memory-swap', '1g', '--cpus', '1', '--pids-limit', '512', '--shm-size', '256m',
    '--label', 'mm.browser=1', '--label', `mm.install=${INST}`,
    '-e', `BROWSER_PROXY=http://mm-browser-proxy-${INST}:3128`, '-e', 'HOME=/home/browser',
    '--mount', `type=bind,source=${s.outDir},target=/out`,
    IMAGE, 'node', '/opt/browser-box/driver.js']);
  const a = c.args;
  assert.strictEqual(a.filter((x) => x === '--network').length, 1);
  assert.strictEqual(a.filter((x) => x === '--mount' || x === '-v' || x === '--volume').length, 1);
  assert.ok(!a.includes('--privileged') && !a.includes('--pid') && !a.includes('--ipc') && !a.includes('-p') && !a.includes('--publish'));
  assert.ok(!a.includes('--user') || !/^(0|root)(:|$)/.test(a[a.indexOf('--user') + 1]));
  assert.ok(!a.some((x) => /^--network(=|$)/.test(x) && x.includes('bridge')) && !a.includes('host'));
  assert.strictEqual(c.opts.env.DOCKER_HOST, 'unix:///var/run/docker.sock');
});

test('session creates shots/ and downloads/ in the output folder', async () => {
  const s = await startedSession();
  assert.ok(fs.statSync(path.join(s.outDir, 'shots')).isDirectory());
  assert.ok(fs.statSync(path.join(s.outDir, 'downloads')).isDirectory());
});

test('session refuses root, a relative folder, a folder with a comma; and a missing image', async () => {
  const mk = (extra) => setup({ ...extra, docker: { existing: infraExisting } });
  await assert.rejects(() => mk({ box: { uid: 0, gid: 0 } }).box.session('a', { outDir: tmp() }), /never runs as root/);
  await assert.rejects(() => mk().box.session('a', { outDir: 'rel/dir' }), /absolute/);
  await assert.rejects(() => mk().box.session('a', { outDir: '/tmp/a,b' }), /absolute/);
  await assert.rejects(() => mk({ ready: false }).box.session('a', { outDir: tmp() }), /not available/);
});

test('commands are one JSON line each and replies resolve; a screenshot becomes an absolute path under outDir', async () => {
  const s = await startedSession();
  const c = s.children[0];
  const p = s.sess.open('https://example.com');
  await tick();
  assert.deepStrictEqual(lastCmd(s), { id: 1, cmd: 'open', url: 'https://example.com' });
  c.reply({ id: 1, ok: true, url: 'https://example.com/', title: 'Example Domain', text: 'hi', screenshot: '1.png', downloads: [], error: null });
  const r = await p;
  assert.strictEqual(r.ok, true); assert.strictEqual(r.title, 'Example Domain');
  assert.strictEqual(r.screenshot, path.join(s.outDir, 'shots', '1.png'));
  const q = s.sess.click('More'); await tick(); assert.deepStrictEqual(lastCmd(s), { id: 2, cmd: 'click', target: 'More' });
  c.reply({ id: 2, ok: true, screenshot: null }); assert.strictEqual((await q).screenshot, null);
  const t = s.sess.type('q', 'cats', { submit: true }); await tick(); assert.deepStrictEqual(lastCmd(s), { id: 3, cmd: 'type', target: 'q', text: 'cats', submit: true });
  c.reply({ id: 3, ok: true }); await t;
  const sc = s.sess.scroll('up'); await tick(); assert.deepStrictEqual(lastCmd(s), { id: 4, cmd: 'scroll', direction: 'up' });
  c.reply({ id: 4, ok: true }); await sc;
  const b = s.sess.back(); await tick(); assert.deepStrictEqual(lastCmd(s), { id: 5, cmd: 'back' });
  c.reply({ id: 5, ok: true }); await b;
  const sh = s.sess.screenshot(); await tick(); assert.deepStrictEqual(lastCmd(s), { id: 6, cmd: 'screenshot' });
  c.reply({ id: 6, ok: true, screenshot: '7.png' }); assert.strictEqual((await sh).screenshot, path.join(s.outDir, 'shots', '7.png'));
});

test('a screenshot name from the driver that is not <n>.png is never turned into a path', async () => {
  const s = await startedSession();
  const p = s.sess.screenshot(); await tick();
  s.children[0].reply({ id: 1, ok: true, screenshot: '../../etc/passwd' });
  assert.strictEqual((await p).screenshot, null);
});

test('one session per agent: a second session() returns the existing one (also when called together)', async () => {
  const s = await startedSession();
  const again = await s.box.session('Rivet', { outDir: s.outDir });
  assert.strictEqual(again, s.sess);
  assert.strictEqual(s.children.length, 1);
  const [x, y] = await Promise.all([s.box.session('Other', { outDir: tmp() }), s.box.session('Other', { outDir: tmp() })]);
  assert.strictEqual(x, y);
  assert.strictEqual(s.children.length, 2);
  assert.notStrictEqual(s.children[1].args[s.children[1].args.indexOf('--name') + 1], s.children[0].args[s.children[0].args.indexOf('--name') + 1]);
});

test('idle timeout (10 minutes) closes the session; activity restarts it', async () => {
  const s = await startedSession();
  const c = s.children[0];
  s.timers.tick(9 * 60 * 1000);
  const p = s.sess.scroll('down'); await tick();
  c.reply({ id: 1, ok: true }); await p;
  s.timers.tick(9 * 60 * 1000);   // 18 min after start, 9 after the last use: still open
  assert.strictEqual(s.sess.closed, false);
  s.timers.tick(2 * 60 * 1000);   // 11 min idle
  await tick();
  assert.ok(c.written.some((w) => w.cmd === 'close'), 'the driver is asked to close');
  c.die(0); await tick();
  assert.strictEqual(s.sess.closed, true);
  assert.deepStrictEqual(await s.sess.open('https://example.com'), { ok: false, error: CLOSED });
});

test('hard cap (30 minutes) closes a busy session', async () => {
  const s = await startedSession();
  const c = s.children[0];
  for (let i = 1; i <= 5; i++) {   // use it every 8 minutes: never idle
    s.timers.tick(5 * 60 * 1000);
    const p = s.sess.scroll('down'); await tick(); c.reply({ id: i, ok: true }); await p;
  }
  assert.strictEqual(s.sess.closed, false);   // 25 minutes
  s.timers.tick(6 * 60 * 1000);
  await tick();
  assert.ok(c.written.some((w) => w.cmd === 'close'));
  c.die(0); await tick();
  assert.strictEqual(s.sess.closed, true);
});

test('close: asks the driver, and removes the container when it does not exit', async () => {
  const s = await startedSession();
  const p = s.sess.close();
  await tick();
  assert.ok(s.children[0].written.some((w) => w.cmd === 'close'));
  s.timers.tick(6000);   // the driver never exits
  await p;
  assert.ok(s.d.calls.some((c) => c[0] === 'rm' && c[1] === '-f' && c[2] === 'mm-browser-rivet-r4nd0m'));
  assert.strictEqual(s.sess.closed, true);
  await s.sess.close();   // twice is fine
});

test('a dead container: pending call and every later call get the closed message', async () => {
  const s = await startedSession();
  const p = s.sess.open('https://example.com');
  await tick();
  s.children[0].die(137);
  assert.deepStrictEqual(await p, { ok: false, error: 'The browser closed; open the page again.' });
  assert.strictEqual(s.sess.closed, true);
  assert.deepStrictEqual(await s.sess.click('x'), { ok: false, error: 'The browser closed; open the page again.' });
  assert.deepStrictEqual(await s.sess.screenshot(), { ok: false, error: CLOSED });
  // the next session() for that agent starts a fresh container
  const n = await s.box.session('Rivet', { outDir: s.outDir });
  assert.notStrictEqual(n, s.sess);
  assert.strictEqual(s.children.length, 2);
});

test('a spawn error also counts as a dead container', async () => {
  const s = await startedSession();
  s.children[0].emit('error', new Error('ENOENT'));
  assert.deepStrictEqual(await s.sess.open('https://example.com'), { ok: false, error: CLOSED });
});

test('a driver that never answers: the call ends with a plain message', async () => {
  const s = await startedSession({ box: { replyMs: 1000 } });
  const p = s.sess.open('https://example.com');
  await tick();
  s.timers.tick(1500);
  const r = await p;
  assert.strictEqual(r.ok, false); assert.match(r.error, /did not answer/);
});

test('closeFor and closeAll end sessions; the container is removed from live names', async () => {
  const s = await startedSession();
  const other = await s.box.session('Other', { outDir: tmp() });
  assert.deepStrictEqual(s.box.liveNames().sort(), ['mm-browser-other-r4nd0m', 'mm-browser-rivet-r4nd0m']);
  const p = s.box.closeFor('Rivet'); await tick();
  s.children[0].die(0);
  assert.strictEqual(await p, true);
  assert.strictEqual(s.sess.closed, true); assert.strictEqual(other.closed, false);
  assert.strictEqual(await s.box.closeFor('nobody'), false);
  const all = s.box.closeAll(); await tick();
  s.children[1].die(0); await all;
  assert.strictEqual(other.closed, true);
  assert.deepStrictEqual(s.box.liveNames(), []);
});

test('a new turn that starts while the previous session is still closing gets a fresh session, not the closing one', async () => {
  const s = await startedSession();
  const c = s.children[0];
  const closing = s.box.closeFor('Rivet');   // the container will not exit until die(): close() is still running
  const n = await s.box.session('Rivet', { outDir: s.outDir });
  assert.notStrictEqual(n, s.sess);          // a different session object
  assert.strictEqual(n.closing, false);
  assert.strictEqual(c.written.some((w) => w.cmd === 'close'), true);   // the old one was asked to close
  c.die(0); await closing;
  assert.strictEqual(s.sess.closed, true);
  assert.strictEqual(n.closed, false);
  s.children[1].die(0); await s.box.closeFor('Rivet');
});

test('the first session sweeps only this install\'s leftover session containers (by label)', async () => {
  const s = setup({ docker: { existing: infraExisting, leftovers: 'aaaa1111\nbbbb2222\n' } });
  await s.box.session('Rivet', { outDir: tmp() });
  const ps = s.d.calls.find((c) => c[0] === 'ps');
  assert.deepStrictEqual(ps, ['ps', '-a', '--filter', 'label=mm.browser=1', '--filter', `label=mm.install=${INST}`, '-q']);
  assert.deepStrictEqual(s.d.calls.filter((c) => c[0] === 'rm').map((c) => c[2]), ['aaaa1111', 'bbbb2222']);
  await s.box.session('Other', { outDir: tmp() });
  assert.strictEqual(s.d.calls.filter((c) => c[0] === 'ps').length, 1);
});

test('the agent name never reaches the container name unsafely', async () => {
  const s = setup({ docker: { existing: infraExisting } });
  await s.box.session('../Evil Agent; rm -rf /', { outDir: tmp() });
  const name = s.children[0].args[s.children[0].args.indexOf('--name') + 1];
  assert.match(name, /^mm-browser-[a-z0-9-]+-r4nd0m$/);
});

test('driver.js: only http and https addresses are opened', () => {
  const drv = require('../lib/browser-box/driver.js');
  assert.strictEqual(drv.checkUrl('https://example.com'), 'https://example.com/');
  assert.strictEqual(drv.checkUrl('http://example.com/a?b=1'), 'http://example.com/a?b=1');
  for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'ftp://x.org', 'chrome://settings', 'about:blank', '', 'not a url', null]) assert.strictEqual(drv.checkUrl(u), null, String(u));
});

// ── wiring: image override, build trigger, infra before run, hub port ──

test('HUB_BROWSER_IMAGE overrides the image name (the label check, build and run all use it)', async () => {
  const old = process.env.HUB_BROWSER_IMAGE;
  try {
    process.env.HUB_BROWSER_IMAGE = 'rivet-sb-proof:browser';
    const dir = boxDir();
    const d = fakeDocker();
    const box = createBrowserBox({ run: d.run, dir, installTag: INST, env: {}, log: () => {} });
    assert.strictEqual(box.image, 'rivet-sb-proof:browser');
    assert.strictEqual(await box.available(), false);
    const r = await box.ensureImage({ reason: 'test' });
    assert.strictEqual(r.built, true);
    assert.ok(d.calls.some((c) => c[0] === 'build' && c[c.indexOf('-t') + 1] === 'rivet-sb-proof:browser'));
    box.resetAvailable();
    assert.strictEqual(await box.available(), true);
    assert.ok(box.proxyArgv().includes('rivet-sb-proof:browser'));
    assert.ok(box.runArgs('n', '/o').includes('rivet-sb-proof:browser'));
    delete process.env.HUB_BROWSER_IMAGE;
    assert.strictEqual(createBrowserBox({ run: d.run, dir, installTag: INST, env: {} }).image, IMAGE);
  } finally { if (old === undefined) delete process.env.HUB_BROWSER_IMAGE; else process.env.HUB_BROWSER_IMAGE = old; }
});

test('ensureInfra replaces a proxy that blocks another hub port than this run\'s', async () => {
  const base = setup();
  const h = base.box.sourceHash();
  const s = setup({ docker: { existing: infraExisting, proxy: `true ${INST} ${h} 7777` } });
  await s.box.ensureInfra();
  assert.ok(s.d.calls.some((c) => c[0] === 'rm' && c[2] === `mm-browser-proxy-${INST}`));
  assert.ok(s.d.calls.some((c) => c[0] === 'run' && c.includes('BLOCK_PORTS=8888') && c.includes('mm.blockports=8888')));
});

test('session() runs ensureInfra before docker run (the first run creates the networks and the proxy)', async () => {
  const s = setup();
  const p = s.box.session('rivet', { outDir: tmp() });
  const sess = await p;
  assert.ok(sess);
  const kinds = s.d.calls.map((c) => c[0] + ' ' + (c[1] || ''));
  const iNet = kinds.indexOf('network create'), iProxy = s.d.calls.findIndex((c) => c[0] === 'run' && c.includes('--name') && c.includes(`mm-browser-proxy-${INST}`));
  assert.ok(iNet >= 0 && iProxy > iNet);
  assert.strictEqual(s.children.length, 1);   // the session child is spawned only after the infra
});

test('available() is false for a stale image (old hash), true for the current one', async () => {
  const s = setup();
  assert.strictEqual(await s.box.available(), true);
  const st = setup({ ready: false });
  st.d.labels[IMAGE] = { 'hub.dockerfile': 'old' };
  assert.strictEqual(await st.box.available(), false);
});

test('ensureForGrants: nobody has the grant -> no docker call at all', async () => {
  const s = setup({ ready: false });
  const r = await bb.ensureForGrants({ agents: [{ name: 'a' }, { name: 'b', browser: false }], box: s.box });
  assert.strictEqual(r.started, false);
  assert.strictEqual(s.d.calls.length, 0);
});

test('ensureForGrants: one agent has the grant -> the image is built, then the networks and proxy', async () => {
  const s = setup({ ready: false });
  const r = await bb.ensureForGrants({ agents: [{ name: 'a' }, { name: 'b', browser: true }], box: s.box });
  assert.deepStrictEqual(r, { started: true, built: true });
  const iBuild = s.d.calls.findIndex((c) => c[0] === 'build'), iNet = s.d.calls.findIndex((c) => c[0] === 'network' && c[1] === 'create');
  assert.ok(iBuild >= 0 && iNet > iBuild);
  assert.ok(s.d.calls.some((c) => c[0] === 'run' && c.includes(`mm-browser-proxy-${INST}`)));
  assert.strictEqual(await s.box.available(), true);
});

test('ensureForGrants: Docker not answering or a failed build -> nothing thrown, no infra', async () => {
  const a = setup({ ready: false, docker: { noDocker: true } });
  assert.strictEqual((await bb.ensureForGrants({ agents: [{ name: 'a', browser: true }], box: a.box })).started, false);
  const b = setup({ ready: false, docker: { failBuild: true } });
  assert.strictEqual((await bb.ensureForGrants({ agents: [{ name: 'a', browser: true }], box: b.box })).started, false);
  assert.ok(!b.d.calls.some((c) => c[0] === 'network'));
});

test('server.js starts the build 10 s after start (unref\'d); settings-apply kicks it when the grant is switched on', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /setTimeout\(\(\) => \{ try \{ require\('\.\/lib\/browser-box'\)\.ensureForGrants\(\{ reason: 'start' \}\); \} catch \{[^}]*\} \}, 10000\); if \(t\.unref\) t\.unref\(\)/);
  const sa = fs.readFileSync(path.join(__dirname, '..', 'lib', 'settings-apply.js'), 'utf8');
  assert.match(sa, /keys\.includes\('browser'\)[\s\S]{0,200}ensureForGrants/);
});

test('the proxy blocks the port the server really listens on (server.js PORT = process.env.PORT || 8888, the box default)', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /const PORT = parseInt\(process\.env\.PORT \|\| '8888', 10\)/);
  const old = process.env.PORT;
  try {
    process.env.PORT = '9611';
    assert.ok(createBrowserBox({ run: async () => ({ code: 0 }), installTag: INST, env: {} }).proxyArgv().includes('BLOCK_PORTS=9611'));
  } finally { if (old === undefined) delete process.env.PORT; else process.env.PORT = old; }
});

// ── the browser folder is never a link (the agent can write into its own Files folder) ──

const linkSetup = () => {
  const s = setup({ docker: { existing: infraExisting } });
  const root = fs.realpathSync(tmp());          // the agent's Files root (sam)
  const elsewhere = fs.realpathSync(tmp());     // where a link would lead
  return { ...s, root, elsewhere, outDir: path.join(root, 'browser') };
};
const refused = async (s, opts) => {
  await assert.rejects(() => s.box.session('sam', { outDir: s.outDir, root: s.root, ...(opts || {}) }), /The browser folder is a link; the browser will not start\./);
  assert.strictEqual(s.children.length, 0, 'no container was started');
  assert.ok(!s.d.calls.some((c) => c[0] === 'run' && c.includes('mm.browser=1')));
  assert.deepStrictEqual(fs.readdirSync(s.elsewhere), [], 'nothing was written through the link');
};

test('browser/ is a symlink to another folder: the session is refused and nothing is created in the target', async () => {
  const s = linkSetup();
  fs.symlinkSync(s.elsewhere, s.outDir);
  await refused(s);
});

test('browser/shots is a symlink: refused, nothing created in the target', async () => {
  const s = linkSetup();
  fs.mkdirSync(s.outDir); fs.symlinkSync(s.elsewhere, path.join(s.outDir, 'shots'));
  await refused(s);
});

test('browser/downloads is a symlink: refused, nothing created in the target', async () => {
  const s = linkSetup();
  fs.mkdirSync(s.outDir); fs.symlinkSync(s.elsewhere, path.join(s.outDir, 'downloads'));
  await refused(s);
});

test('a link in the path below the Files root is refused', async () => {
  const s = linkSetup();
  fs.symlinkSync(s.elsewhere, path.join(s.root, 'sub'));
  s.outDir = path.join(s.root, 'sub', 'browser');
  await refused(s);
});

test('browser/ that is a plain file is refused too', async () => {
  const s = linkSetup();
  fs.writeFileSync(s.outDir, 'x');
  await refused(s);
});

test('a normal folder still works: shots/ and downloads/ are made (0700) and the session starts', async () => {
  const s = linkSetup();
  const sess = await s.box.session('sam', { outDir: s.outDir, root: s.root });
  assert.ok(sess && s.children.length === 1);
  assert.ok(fs.lstatSync(path.join(s.outDir, 'shots')).isDirectory());
  assert.ok(fs.lstatSync(path.join(s.outDir, 'downloads')).isDirectory());
  assert.strictEqual(fs.lstatSync(s.outDir).mode & 0o077, 0);
  assert.strictEqual(fs.lstatSync(path.join(s.outDir, 'shots')).mode & 0o077, 0);
});

// ── a container that could not be removed is not forgotten ──

/** A docker whose `rm` fails the first n times (and `inspect` of the container says it is still there). */
function flakyRm(base, n) {
  let left = n;
  return async (args, o) => {
    if (args[0] === 'rm' && args[1] === '-f' && /^mm-browser-sam-/.test(args[2] || '')) { base.calls.push(args); if (left-- > 0) return { stdout: '', stderr: 'daemon busy', code: 1 }; return { stdout: '', stderr: '', code: 0 }; }
    if (args[0] === 'inspect' && /^mm-browser-sam-/.test(args[args.length - 1] || '')) { base.calls.push(args); return { stdout: 'x', stderr: '', code: 0 }; }
    return base.run(args, o);
  };
}
const flakySession = async (n) => {
  const base = fakeDocker({ existing: infraExisting });
  const s = setup({ box: { run: flakyRm(base, n) } });
  s.d = base; base.labels[IMAGE] = { 'hub.dockerfile': s.box.sourceHash() };
  const root = tmp();
  const sess = await s.box.session('sam', { outDir: path.join(root, 'browser'), root });
  return { ...s, sess };
};

test('close: a failed docker rm keeps the container pending, then it is retried (5 s) and gone once removed', async () => {
  const s = await flakySession(1);
  const p = s.sess.close(); await tick();
  s.timers.tick(6000); await p;   // the driver never exits -> rm -f fails
  assert.deepStrictEqual(s.box._pending(), ['mm-browser-sam-r4nd0m']);
  s.timers.tick(5000); await tick(); await tick();
  assert.deepStrictEqual(s.box._pending(), []);
  assert.strictEqual(s.d.calls.filter((c) => c[0] === 'rm' && c[2] === 'mm-browser-sam-r4nd0m').length, 2);
});

test('pending removal backs off 5 s, 15 s, 60 s, then every 5 minutes', async () => {
  const s = await flakySession(100);
  const p = s.sess.close(); await tick(); s.timers.tick(6000); await p;
  const rms = () => s.d.calls.filter((c) => c[0] === 'rm' && c[2] === 'mm-browser-sam-r4nd0m').length;
  assert.strictEqual(rms(), 1);
  for (const [wait, total] of [[5000, 2], [15000, 3], [60000, 4], [5 * 60 * 1000, 5], [5 * 60 * 1000, 6]]) {
    s.timers.tick(wait - 1); await tick(); assert.strictEqual(rms(), total - 1, 'not before ' + wait);
    s.timers.tick(1); await tick(); await tick(); assert.strictEqual(rms(), total);
  }
  assert.deepStrictEqual(s.box._pending(), ['mm-browser-sam-r4nd0m']);
});

test('pending removal ends when docker says there is no such container', async () => {
  const base = fakeDocker({ existing: infraExisting });
  let gone = false;
  const run = async (args, o) => {
    if (/^mm-browser-sam-/.test(args[args.length - 1] || '') && (args[0] === 'rm' || args[0] === 'inspect')) { base.calls.push(args); return gone ? { stdout: '', stderr: 'Error: No such container: x', code: 1 } : { stdout: '', stderr: 'busy', code: 1 }; }
    return base.run(args, o);
  };
  const s = setup({ box: { run } }); base.labels[IMAGE] = { 'hub.dockerfile': s.box.sourceHash() };
  const root = tmp();
  const sess = await s.box.session('sam', { outDir: path.join(root, 'browser'), root });
  const p = sess.close(); await tick(); s.timers.tick(6000); await p;
  assert.strictEqual(s.box._pending().length, 1);
  gone = true; s.timers.tick(5000); await tick(); await tick();
  assert.deepStrictEqual(s.box._pending(), []);
});

test('the 30-minute cap kills the session regardless: docker kill, then rm -f; a failed rm goes to pending', async () => {
  const s = await flakySession(1);
  const c = s.children[0];
  s.timers.tick(31 * 60 * 1000);   // the driver is not asked to be polite and waited for
  await tick(); await tick(); await tick();
  const ours = s.d.calls.filter((x) => x[2] === 'mm-browser-sam-r4nd0m' || x[1] === 'mm-browser-sam-r4nd0m');
  const iKill = ours.findIndex((x) => x[0] === 'kill'), iRm = ours.findIndex((x) => x[0] === 'rm' && x[1] === '-f');
  assert.ok(iKill >= 0 && iRm > iKill, 'kill then rm -f: ' + JSON.stringify(ours));
  assert.ok(c.written.some((w) => w.cmd === 'close'));
  assert.strictEqual(s.sess.closed, true);
  assert.deepStrictEqual(s.box._pending(), ['mm-browser-sam-r4nd0m']);   // the first rm failed
  s.timers.tick(5000); await tick(); await tick();
  assert.deepStrictEqual(s.box._pending(), []);
});

test('startup (ensureForGrants) removes every labelled leftover session container and never the proxy', async () => {
  const s = setup({ docker: { existing: infraExisting, leftovers: 'aaaa1111\nbbbb2222\n' } });
  const r = await bb.ensureForGrants({ agents: [{ name: 'sam', browser: true }], box: s.box });
  assert.strictEqual(r.started, true);
  const ps = s.d.calls.find((c) => c[0] === 'ps');
  assert.deepStrictEqual(ps, ['ps', '-a', '--filter', 'label=mm.browser=1', '--filter', `label=mm.install=${INST}`, '-q']);
  assert.deepStrictEqual(s.d.calls.filter((c) => c[0] === 'rm').map((c) => c.slice(1)), [['-f', 'aaaa1111'], ['-f', 'bbbb2222']]);
  assert.ok(!s.d.calls.some((c) => c[0] === 'rm' && String(c[2]).includes('proxy')));
  assert.deepStrictEqual(s.box._pending(), []);
});

test('startup sweep: a leftover that cannot be removed is kept pending and retried', async () => {
  const base = fakeDocker({ existing: infraExisting, leftovers: 'aaaa1111\n' });
  let fail = true;
  const run = async (args, o) => {
    if (args[0] === 'rm' && args[2] === 'aaaa1111') { base.calls.push(args); return fail ? { stdout: '', stderr: 'busy', code: 1 } : { stdout: '', stderr: '', code: 0 }; }
    if (args[0] === 'inspect' && args[args.length - 1] === 'aaaa1111') return { stdout: 'x', stderr: '', code: 0 };
    return base.run(args, o);
  };
  const s = setup({ box: { run } }); base.labels[IMAGE] = { 'hub.dockerfile': s.box.sourceHash() };
  await bb.ensureForGrants({ agents: [{ name: 'sam', browser: true }], box: s.box });
  assert.deepStrictEqual(s.box._pending(), ['aaaa1111']);
  fail = false; s.timers.tick(5000); await tick(); await tick();
  assert.deepStrictEqual(s.box._pending(), []);
});
