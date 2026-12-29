'use strict';
// The room manager (modules/app-rooms/lib/rooms.js) against a stand-in docker runner that records argv. Never the real Docker.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createRooms, normalizeAllow, safeName } = require('../modules/app-rooms/lib/rooms.js');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
// A fixed interface list (the shape of os.networkInterfaces): a public v4 and v6 address, plus private/link-local ones that must never be listed.
const IFACES = {
  eth0: [
    { address: '93.184.216.10', family: 'IPv4', cidr: '93.184.216.10/24', netmask: '255.255.255.0' },
    { address: 'fe80::1%eth0', family: 'IPv6', cidr: 'fe80::1/64', netmask: 'fe80::/64' },
  ],
  lo: [{ address: '127.0.0.1', family: 'IPv4', cidr: '127.0.0.1/8', netmask: '255.0.0.0' }],
  'docker0': [{ address: '172.17.0.1', family: 'IPv4', cidr: '172.17.0.1/16', netmask: '255.255.0.0' }],
  'utun0': [{ address: '10.0.0.5', family: 'IPv4', cidr: '10.0.0.5/8', netmask: '255.0.0.0' }, { address: 'fd00::1', family: 'IPv6', cidr: 'fd00::1/64' }],
};
const IFACE_LIST = () => IFACES;
// The interfaces of one test: a public v4 (93.184.216.0/24), the test v6 range and the non-public ones.
const PROXY_IFACES = {
  eth0: [
    { address: '93.184.216.10', family: 'IPv4', cidr: '93.184.216.10/24', netmask: '255.255.255.0' },
    // The room network of the stand-in: a /64 the proxy is started with, and its /127 address.
    { address: '2606:4700:1:2::/64', family: 'IPv6', cidr: '2606:4700:1:2::/64', netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:0' },
    { address: '2606:4700:1:2::5', family: 'IPv6', cidr: '2606:4700:1:2::5/127', netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffe' },
    { address: 'fe80::1%eth0', family: 'IPv6', cidr: 'fe80::1/64', netmask: 'fe80::/64' },
  ],
  lo: [{ address: '127.0.0.1', family: 'IPv4', cidr: '127.0.0.1/8', netmask: '255.0.0.0' }],
  'docker0': [{ address: '172.17.0.1', family: 'IPv4', cidr: '172.17.0.1/16', netmask: '255.255.0.0' }],
  'utun0': [{ address: '10.0.0.5', family: 'IPv4', cidr: '10.0.0.5/8', netmask: '255.0.0.0' }],
};
// PROXY_NETS is the HOST_NETS value of PROXY_IFACES, sorted (what the proxy container receives and mm.roomnets hashes).
// hostNetworks() turns a /127 into its network (/127 base) and lists the address, so eth0's v6 yields ::4/127 and ::5.
const PROXY_NETS = ['2606:4700:1:2::4/127', '2606:4700:1:2::5', '93.184.216.0/24', '93.184.216.10'].sort();
const proxyIfaceGetter = () => PROXY_IFACES;
const proxyIfaceGetter2 = () => ({ eth0: [{ address: '203.0.113.9', family: 'IPv4', cidr: '203.0.113.9/24', netmask: '255.255.255.0' }] });

function makeEnv(opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-lib-'));
  const hubHome = path.join(base, 'hub'), repoDir = path.join(base, 'repo');
  fs.mkdirSync(hubHome, { mode: 0o700 });
  for (const [f, c] of [['modules/app-rooms/box/Dockerfile', 'FROM x\n'], ['modules/app-rooms/box/roomd', 'a'], ['modules/app-rooms/box/roomctl', 'b'], ['lib/browser-box/egress-proxy.js', 'c']]) {
    fs.mkdirSync(path.dirname(path.join(repoDir, f)), { recursive: true }); fs.writeFileSync(path.join(repoDir, f), c);
  }
  const st = { calls: [], images: new Set(), builds: 0, buildGate: null, buildCode: 0, nets: new Map(), ctrs: new Map(), oneShot: null, appRunning: false, netRmCode: 0, seq: 0 };
  const idOf = () => (++st.seq).toString(16).padStart(12, '0');
  const labelsOf = (args) => { const L = {}; args.forEach((a, i) => { if (a === '--label') { const [k, ...v] = args[i + 1].split('='); L[k] = v.join('='); } }); return L; };
  const envOf = (args) => args.reduce((o, a, i) => (a === '-e' ? [...o, args[i + 1]] : o), []);
  const val = (args, flag) => { const i = args.indexOf(flag); return i < 0 ? null : args[i + 1]; };
  const none = (what) => ({ code: 1, stdout: Buffer.alloc(0), stderr: `Error: No such ${what}` });
  const ok = (s = '') => ({ code: 0, stdout: Buffer.from(s), stderr: '' });
  const filters = (args) => args.reduce((o, a, i) => (a === '--filter' ? [...o, args[i + 1]] : o), []);
  const matches = (L, fl) => fl.every((f) => { const [k, ...v] = f.replace(/^label=/, '').split('='); return v.length ? L[k] === v.join('=') : k in L; });
  async function run(args, o = {}) {
    st.calls.push({ args, o });
    const [a, b] = args;
    if (st.override) { const ov = st.override(args); if (ov) return { code: 1, stdout: Buffer.alloc(0), stderr: ov }; }
    if (a === 'version') return ok('27.0');
    if (a === 'image' && b === 'inspect') return st.images.has(args[args.length - 1]) ? ok('sha256:x') : none('image');
    if (a === 'build') { st.builds++; if (st.buildGate) await st.buildGate; if (st.buildCode) return { code: st.buildCode, stdout: Buffer.alloc(0), stderr: 'boom' }; st.images.add(val(args, '-t')); return ok(); }
    if (a === 'network' && b === 'inspect') {
      const key = args[args.length - 1];
      const hit = [...st.nets].find(([name, v]) => name === key || v.id === key);
      if (!hit) return none('network: ' + key);
      const [name, n] = hit, fmt = val(args, '--format') || '';
      if (/index \.Labels/.test(fmt)) return ok(`${n.id} ${n.Labels['mm.install'] || ''} ${n.Labels['mm.roomid'] || ''}`);
      if (fmt === '{{.Id}}') return ok(n.id);
      return ok(JSON.stringify({ Id: n.id, Name: name, Internal: n.Internal, Labels: n.Labels }));
    }
    if (a === 'network' && b === 'create') { const name = args[args.length - 1]; st.nets.set(name, { id: idOf(), Internal: args.includes('--internal'), Labels: labelsOf(args) }); return ok(); }
    if (a === 'network' && b === 'rm') { if (st.netRmCode) return { code: 1, stdout: Buffer.alloc(0), stderr: 'in use' }; let hit = false; for (const [n, v] of st.nets) if (n === args[2] || v.id === args[2]) { st.nets.delete(n); hit = true; } return hit ? ok() : none('network: ' + args[2]); }
    if (a === 'network' && b === 'connect') return ok();
    if (a === 'network' && b === 'ls') { const fl = filters(args); const out = [...st.nets].filter(([, v]) => matches(v.Labels, fl)).map(([, v]) => `${v.id}\t${v.Labels['mm.roomid'] || ''}`); return ok(out.join('\n')); }
    if (a === 'inspect') {
      const key = args[args.length - 1];
      const c = st.ctrs.get(key) || [...st.ctrs.values()].find((x) => x.id === key);
      if (!c) return none('container: ' + key);
      const fmt = val(args, '--format') || '';
      if (/index \.Config\.Labels/.test(fmt)) return ok(`${c.id} ${c.labels['mm.install'] || ''} ${c.labels['mm.roomid'] || ''}`);
      if (fmt === '{{.Id}}') return ok(c.id);
      return ok(JSON.stringify({ Id: c.id, State: { Running: c.running }, Config: { Labels: c.labels, Env: c.env }, HostConfig: { NanoCpus: Math.round(Number(c.cpus) * 1e9), Memory: c.memMb * 1048576 } }));
    }
    if (a === 'run' && args.includes('--rm')) { const code = st.oneShot ? await st.oneShot(args) : 0; return { code, stdout: Buffer.alloc(0), stderr: code ? 'extract failed' : '' }; }
    if (a === 'run') { const name = val(args, '--name'); st.ctrs.set(name, { id: idOf(), name, args, labels: labelsOf(args), env: envOf(args), cpus: val(args, '--cpus'), memMb: parseInt(val(args, '--memory'), 10), running: true }); return ok('abc'); }
    if (a === 'start') { const c = st.ctrs.get(args[1]) || [...st.ctrs.values()].find((x) => x.id === args[1]); if (c) c.running = true; return ok(); }
    if (a === 'rm') { let hit = false; for (const [n, v] of st.ctrs) if (n === args[2] || v.id === args[2]) { st.ctrs.delete(n); hit = true; } return hit ? ok() : none('container: ' + args[2]); }
    if (a === 'ps') { const fl = filters(args); const names = args.join(' ').includes('.Names'); const out = [...st.ctrs.values()].filter((c) => (args.includes('-a') || c.running) && matches(c.labels, fl)).map((c) => (names ? c.name : `${c.id}\t${c.labels['mm.roomid'] || ''}`)); return ok(out.join('\n')); }
    if (a === 'exec') {
      const i = args.indexOf('roomctl'), cmd = args[i + 1];
      const target = args[i - 1];   // exec only ever goes to a container's immutable id, never to its name
      if (![...st.ctrs.values()].some((c) => c.id === target)) return none('container: ' + target);
      if (cmd === 'app-status' && st.appStatus) return st.appStatus();
      if (cmd === 'app-status') return ok(JSON.stringify({ running: st.appRunning, pid: st.appRunning ? 7 : null, windows: st.appRunning ? ['Main'] : [] }));
      if (cmd === 'size') return ok(JSON.stringify({ w: 1600, h: 1000 }));
      if (cmd === 'elements') return st.elementsAnswer ? st.elementsAnswer(args) : ok('Window "Form":\n1. Button "Save" (10,20 30x40) click 25,40\n');
      if (cmd === 'hit') return st.hitAnswer ? st.hitAnswer(args) : ok('1. Button "Save" (10,20 30x40) click 25,40\nin window "Form" [w:a1a1a1a1a1a1a1a1]\n');
      if (cmd === 'shot') return { code: 0, stdout: st.shotBytes || PNG, stderr: '' };
      if (cmd === 'input') return ok(JSON.stringify({ ok: true, done: JSON.parse(o.input).length }));
      if (cmd === 'app-start') return ok('{"ok":true,"pid":9}');
      if (cmd === 'app-stop') return ok('{"ok":true}');
    }
    return ok();
  }
  const rooms = createRooms({ hubHome, installTag: 'tag1', run, uid: 1234, gid: 4321, repoDir, setTimer: () => null, ...(opts.extra || {}) });
  const cleanup = () => {
    const open = (p) => { let st; try { st = fs.lstatSync(p); } catch { return; } if (st.isDirectory()) { fs.chmodSync(p, 0o700); for (const n of fs.readdirSync(p)) open(path.join(p, n)); } };
    open(base); fs.rmSync(base, { recursive: true, force: true });
  };
  return { base, hubHome, repoDir, st, rooms, cleanup, runs: () => st.calls.filter((c) => c.args[0] === 'run').map((c) => c.args), dirOf: (id) => path.join(hubHome, 'app-rooms', id) };
}
async function withEnv(fn, opts) { const e = makeEnv(opts); try { await fn(e); } finally { e.cleanup(); } }
const spec = (o = {}) => ({ id: 'office', name: 'Office', launch: '/room/app/run', size: { w: 1600, h: 1000 }, allow: [], ...o });

test('allow list validation: shape, port default, duplicates, limit, IP literals refused', () => {
  assert.deepEqual(normalizeAllow(['Example.com', 'api.example.com:8443', 'example.com:443']), ['api.example.com:8443', 'example.com:443']);
  assert.deepEqual(normalizeAllow(null), []);
  for (const bad of ['1.2.3.4', '10.0.0.1:80', '[::1]', '::1', '2130706433', '0x7f.0.0.1', '127.1', 'a b.com', 'exa_mple.com', '-x.com', 'x..com', 'x.com:0', 'x.com:99999', 'x.com:', '', 'http://x.com', 'x.com/path']) assert.throws(() => normalizeAllow([bad]), /./, bad);
  assert.throws(() => normalizeAllow(Array.from({ length: 11 }, (_, i) => `h${i}.com`)), /At most 10/);
  assert.equal(normalizeAllow(Array.from({ length: 10 }, (_, i) => `h${i}.com`)).length, 10);
  assert.throws(() => normalizeAllow('example.com'), /list/);
});

test('create validates ids and every field', async () => {
  await withEnv(async ({ rooms }) => {
    for (const id of ['A', 'a', '1ab', 'ab_c', 'a'.repeat(32), '../x', 'proxy-x', 'inst-x', '']) await assert.rejects(rooms.create(spec({ id })), /room id|Cannot|./, id);
    for (const bad of [{ name: '' }, { name: 'x'.repeat(61) }, { name: 'a\nb' }, { launch: 'x'.repeat(1001) }, { launch: 'a\nb' }, { size: { w: 639, h: 600 } }, { size: { w: 3841, h: 600 } }, { size: { w: 800, h: 479 } }, { size: { w: 800, h: 2161 } }, { size: { w: 800.5, h: 600 } },
      { cpus: 0.4 }, { cpus: 4.1 }, { memoryMb: 511 }, { memoryMb: 8193 }, { allow: ['1.2.3.4'] }]) await assert.rejects(rooms.create(spec({ id: 'okay', ...bad })), (e) => e.code === 'EBAD', JSON.stringify(bad));
    const r = await rooms.create(spec({ id: 'ok-1', name: 'x'.repeat(60), size: { w: 640, h: 480 }, cpus: 0.5, memoryMb: 512, allow: ['a.com'] }));
    assert.deepEqual([r.cpus, r.memoryMb, r.allow], [0.5, 512, ['a.com:443']]);
    const d = await rooms.create(spec({ id: 'defaults', allow: undefined, size: undefined }));
    assert.deepEqual([d.cpus, d.memoryMb, d.allow, d.size], [2, 4096, [], { w: 1600, h: 1000 }]);
    await assert.rejects(rooms.create(spec({ id: 'ok-1' })), (e) => e.code === 'EEXISTS');
  });
});

test('create makes the folders (0700) and the identity once; the machine id file is 0444', async () => {
  await withEnv(async ({ rooms, dirOf, hubHome }) => {
    const r = await rooms.create(spec());
    const dir = dirOf('office');
    assert.equal(fs.statSync(path.join(hubHome, 'app-rooms')).mode & 0o777, 0o700);
    for (const s of ['', 'home', 'app', 'in', 'out', 'identity']) assert.equal(fs.statSync(path.join(dir, s)).mode & 0o777, 0o700, s);
    const mid = fs.readFileSync(path.join(dir, 'identity/machine-id'), 'utf8');
    assert.match(mid, /^[0-9a-f]{32}\n$/);
    assert.equal(fs.statSync(path.join(dir, 'identity/machine-id')).mode & 0o777, 0o444);
    const d = crypto.createHash('sha256').update('tag1:office').digest();
    assert.equal(r.mac, '02:' + [...d.subarray(0, 5)].map((b) => b.toString(16).padStart(2, '0')).join(':'));
    assert.equal(r.hostname, 'room-office');
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'room.json'), 'utf8'));
    assert.deepEqual(j.identity, { machineId: mid.trim(), mac: r.mac, hostname: 'room-office' });
    assert.deepEqual((await rooms.list()).map((x) => x.id), ['office']);
    assert.equal((await rooms.get('office')).name, 'Office');
    await assert.rejects(rooms.get('nope'), (e) => e.code === 'ENOROOM');
  });
});

test('exact docker argv: container (no allow), network, image build', async () => {
  await withEnv(async ({ rooms, st, runs, dirOf, repoDir }) => {
    await rooms.create(spec());
    const res = await rooms.ensureRunning('office');
    assert.equal(res.created, true);
    const hash = rooms.imageHash(), image = 'mm-room-box:' + hash;
    assert.match(hash, /^[0-9a-f]{12}$/);
    const want = crypto.createHash('sha256');
    for (const f of ['modules/app-rooms/box/Dockerfile', 'modules/app-rooms/box/roomd', 'modules/app-rooms/box/roomctl', 'lib/browser-box/egress-proxy.js']) { want.update(f + '\n'); want.update(fs.readFileSync(path.join(repoDir, f))); want.update('\n'); }
    assert.equal(hash, want.digest('hex').slice(0, 12));
    const builds = st.calls.filter((c) => c.args[0] === 'build').map((c) => c.args);
    assert.deepEqual(builds, [['build', '-t', image, '--label', 'mm.roomimage=1', '-f', path.join(repoDir, 'modules/app-rooms/box/Dockerfile'), repoDir]]);
    const nets = st.calls.filter((c) => c.args[0] === 'network' && c.args[1] === 'create').map((c) => c.args);
    assert.deepEqual(nets, [['network', 'create', '--internal', '--label', 'mm.roomnet=1', '--label', 'mm.install=tag1', '--label', 'mm.roomid=office', 'mm-room-net-tag1-office']]);
    const j = JSON.parse(fs.readFileSync(path.join(dirOf('office'), 'room.json'), 'utf8'));
    const dir = fs.realpathSync(dirOf('office'));
    const m = (src, dst, ro) => ['--mount', `type=bind,src=${dir}/${src},dst=${dst}${ro ? ',readonly' : ''}`];
    assert.deepEqual(runs(), [['run', '-d', '--init', '--name', 'mm-room-tag1-office', '--network', 'mm-room-net-tag1-office', '--mac-address', j.identity.mac, '--hostname', 'room-office',
      '--user', '1234:4321', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=1g', '--tmpfs', '/run:size=16m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--cpus', '2', '--memory', '4096m', '--memory-swap', '4096m', '--pids-limit', '512', '--shm-size', '512m',
      '--label', 'mm.room=1', '--label', 'mm.install=tag1', '--label', 'mm.roomid=office', '--label', 'mm.roomhash=' + hash,
      '-e', 'ROOM_W=1600', '-e', 'ROOM_H=1000', '-e', 'ROOM_LAUNCH=/room/app/run', '-e', 'DISPLAY=:1', '-e', 'HOME=/home/room',
      ...m('home', '/home/room', false), ...m('app', '/room/app', true), ...m('in', '/room/in', true), ...m('out', '/room/out', false),
      ...m('identity/machine-id', '/etc/machine-id', true), ...m('identity/machine-id', '/var/lib/dbus/machine-id', true), image]]);
    // a second call changes nothing
    const again = await rooms.ensureRunning('office');
    assert.deepEqual([again.created, again.imageStale], [false, false]);
    assert.equal(runs().length, 1);
  });
});

test('exact docker argv: proxy + proxy network + proxy env on the room container', async () => {
  await withEnv(async ({ rooms, st, runs, dirOf }) => {
    await rooms.create(spec({ allow: ['b.example.com:8443', 'a.example.com'] }));
    await rooms.ensureRunning('office');
    const hash = rooms.imageHash(), image = 'mm-room-box:' + hash;
    const nets = st.calls.filter((c) => c.args[0] === 'network' && c.args[1] === 'create').map((c) => c.args);
    assert.deepEqual(nets, [
      ['network', 'create', '--internal', '--label', 'mm.roomnet=1', '--label', 'mm.install=tag1', '--label', 'mm.roomid=office', 'mm-room-net-tag1-office'],
      ['network', 'create', '--label', 'mm.roomnet=1', '--label', 'mm.install=tag1', '--label', 'mm.roomid=office', 'mm-room-out-tag1-office']]);
    const key = hex('a.example.com:443,b.example.com:8443').slice(0, 16);
    const netsKey = hex('93.184.216.0/24,93.184.216.10').slice(0, 16);
    const [proxy, room] = runs();
    assert.deepEqual(proxy, ['run', '--name', 'mm-room-proxy-tag1-office', '-d', '--init', '--network', 'mm-room-out-tag1-office', '--user', '10001:10001', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--cpus', '0.25', '--memory', '128m', '--memory-swap', '128m', '--pids-limit', '64',
      '--label', 'mm.roomproxy=1', '--label', 'mm.install=tag1', '--label', 'mm.roomid=office', '--label', 'mm.roomallow=' + key, '--label', 'mm.roomhash=' + hash, '--label', 'mm.roomnets=' + netsKey,
      '-e', 'PROXY_PORT=3128', '-e', 'PROXY_HOST=0.0.0.0', '-e', 'ALLOW_HOSTS=a.example.com:443,b.example.com:8443', '-e', 'ALLOW_PORTS=443,8443', '-e', 'HOST_NETS=93.184.216.0/24,93.184.216.10', '--entrypoint', 'node', image, '/opt/room/egress-proxy.js']);
    // the proxy is attached by the Docker ids of the (label-checked) network and proxy, never by name
    assert.deepEqual(st.calls.find((c) => c.args[0] === 'network' && c.args[1] === 'connect').args, ['network', 'connect', st.nets.get('mm-room-net-tag1-office').id, st.ctrs.get('mm-room-proxy-tag1-office').id]);
    assert.deepEqual(rooms.proxyConnectArgv('office'), ['network', 'connect', 'mm-room-net-tag1-office', 'mm-room-proxy-tag1-office']);
    const p = 'http://mm-room-proxy-tag1-office:3128', i = room.indexOf('ROOM_LAUNCH=/room/app/run');
    assert.deepEqual(room.slice(i - 1, i + 11), ['-e', 'ROOM_LAUNCH=/room/app/run', '-e', 'DISPLAY=:1', '-e', 'HOME=/home/room', '-e', 'HTTP_PROXY=' + p, '-e', 'HTTPS_PROXY=' + p, '-e', 'http_proxy=' + p]);
    assert.deepEqual(room.slice(i + 11, i + 15), ['-e', 'https_proxy=' + p, '-e', 'NO_PROXY=localhost,127.0.0.1']);
    assert.equal(room.filter((x) => x === '--mount').length, 6, 'nothing else is mounted');
    assert.equal(room.some((x) => /docker\.sock|\/tmp\/\.X11/.test(x)), false);
    assert.ok(runs().length === 2);
    assert.ok(fs.existsSync(dirOf('office')));
  }, { extra: { getInterfaces: IFACE_LIST } });
});

test('an existing network that is not internal or not ours is never used', async () => {
  await withEnv(async ({ rooms, st, runs }) => {
    await rooms.create(spec());
    st.nets.set('mm-room-net-tag1-office', { id: 'aa', Internal: false, Labels: { 'mm.roomnet': '1', 'mm.install': 'tag1', 'mm.roomid': 'office' } });
    await assert.rejects(rooms.ensureRunning('office'), /not this install's sealed network/);
    st.nets.set('mm-room-net-tag1-office', { id: 'aa', Internal: true, Labels: { 'mm.roomnet': '1', 'mm.install': 'other', 'mm.roomid': 'office' } });
    await assert.rejects(rooms.ensureRunning('office'), /not this install's sealed network/);
    assert.equal(runs().length, 0);
  }, { extra: { getInterfaces: IFACE_LIST } });
});

test('identity is stable across a recreate and a rebuild (new image hash)', async () => {
  await withEnv(async ({ rooms, st, runs, repoDir }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    const idArgs = (a) => [a[a.indexOf('--mac-address') + 1], a[a.indexOf('--hostname') + 1]];
    const first = idArgs(runs()[0]);
    const mid = fs.readFileSync(path.join(rooms.paths('office').identity, 'machine-id'), 'utf8');
    st.ctrs.get('mm-room-tag1-office').running = false;   // stopped: replaced, same identity
    await rooms.ensureRunning('office');
    fs.writeFileSync(path.join(repoDir, 'modules/app-rooms/box/roomd'), 'a2');   // rebuild: a new image hash, the app is not running
    const r = await rooms.ensureRunning('office');
    assert.equal(r.created, true);
    assert.equal(st.builds, 2);
    assert.equal(runs().length, 3);
    for (const a of runs()) assert.deepEqual(idArgs(a), first);
    assert.equal(fs.readFileSync(path.join(rooms.paths('office').identity, 'machine-id'), 'utf8'), mid);
    assert.match(runs()[2].join(' '), new RegExp('mm.roomhash=' + rooms.imageHash()));
  });
});

test('a stale container whose app is running is kept and reported as imageStale', async () => {
  await withEnv(async ({ rooms, st, runs, repoDir }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    st.appRunning = true;
    fs.writeFileSync(path.join(repoDir, 'modules/app-rooms/box/roomctl'), 'b2');
    const r = await rooms.ensureRunning('office');
    assert.deepEqual([r.created, r.imageStale], [false, true]);
    assert.equal(runs().length, 1);
    const s = await rooms.status('office');
    assert.deepEqual([s.running, s.appRunning, s.imageStale, s.windows], [true, true, true, ['Main']]);
    st.appRunning = false;
    const r2 = await rooms.ensureRunning('office');
    assert.equal(r2.created, true);
  });
});

test('an unknown program state (error, timeout, unreadable answer) is null: the container is kept, the install is refused, status says null', async () => {
  const bad = {
    error: () => ({ code: 1, stdout: Buffer.alloc(0), stderr: 'boom' }),
    timeout: () => ({ code: 124, stdout: Buffer.alloc(0), stderr: '' }),
    notJson: () => ({ code: 0, stdout: Buffer.from('<html>'), stderr: '' }),
    noField: () => ({ code: 0, stdout: Buffer.from('{"pid":3}'), stderr: '' }),
    wrongType: () => ({ code: 0, stdout: Buffer.from('{"running":"no"}'), stderr: '' }),
    array: () => ({ code: 0, stdout: Buffer.from('[]'), stderr: '' }),
  };
  for (const [what, answer] of Object.entries(bad)) {
    await withEnv(async ({ rooms, st, runs, repoDir, base }) => {
      await rooms.create(spec());
      await rooms.ensureRunning('office');
      fs.writeFileSync(path.join(repoDir, 'modules/app-rooms/box/roomctl'), 'b2');   // the container is now stale
      st.appStatus = answer;
      const rmsBefore = st.calls.filter((c) => c.args[0] === 'rm').length;
      const r = await rooms.ensureRunning('office');
      assert.deepEqual([r.created, r.imageStale], [false, true], what);
      assert.equal(runs().length, 1, `${what}: no replacement container`);
      assert.equal(st.calls.filter((c) => c.args[0] === 'rm').length, rmsBefore, `${what}: the running container was not removed`);
      const s = await rooms.status('office');
      assert.deepEqual([s.running, s.appRunning, s.imageStale], [true, null, true], what);
      assert.equal((await rooms.list())[0].appRunning, null, what);
      // install is refused with the plain sentence and nothing is extracted or replaced
      const file = path.join(base, 'Tool.AppImage'); fs.writeFileSync(file, 'x');
      await assert.rejects(rooms.install('office', { file }), (e) => e.message === 'Could not tell whether the program is running; try again when it is stopped.', what);
      assert.equal(st.calls.some((c) => c.args[0] === 'run' && c.args.includes('--rm')), false, `${what}: nothing was extracted`);
      assert.equal(st.ctrs.has('mm-room-tag1-office'), true, `${what}: the container is still there`);
      // when it is positively not running the stale container is replaced
      st.appStatus = null; st.appRunning = false;
      assert.equal((await rooms.ensureRunning('office')).created, true, what);
    });
  }
  await withEnv(async ({ rooms, st }) => {   // a room that is not running: false, not null
    await rooms.create(spec());
    const s = await rooms.status('office');
    assert.deepEqual([s.running, s.appRunning], [false, false]);
  });
});

test('links are refused right before the run: room dir, home, out, app, identity file', async () => {
  for (const what of ['', 'home', 'out', 'app', 'identity/machine-id']) {
    await withEnv(async ({ rooms, st, runs, dirOf, base }) => {
      await rooms.create(spec());
      const target = path.join(base, 'elsewhere'); fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'machine-id'), 'x'.repeat(32));
      const victim = what ? path.join(dirOf('office'), what) : dirOf('office');
      if (what === 'identity/machine-id') fs.rmSync(victim, { force: true }); else fs.renameSync(victim, victim + '.moved');
      fs.symlinkSync(what === 'identity/machine-id' ? path.join(target, 'machine-id') : target, victim);
      await assert.rejects(rooms.ensureRunning('office'), /link|not owned|plain|There is no such room|damaged|missing/i, `link at "${what}"`);
      assert.equal(runs().length, 0, `no docker run with a link at "${what}"`);
      assert.equal(st.calls.some((c) => c.args[0] === 'run'), false);
    });
  }
});

test('put and get refuse links and bad folders', async () => {
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    const real = path.join(base, 'real.txt'); fs.writeFileSync(real, 'hello');
    const link = path.join(base, 'link.txt'); fs.symlinkSync(real, link);
    await assert.rejects(rooms.put('office', link, 'x.txt'), /link|not allowed/);
    await assert.rejects(rooms.put('office', path.join(base), 'x'), /regular/);
    await assert.rejects(rooms.put('office', 'relative.txt'), /absolute/);
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'f.txt'), 'data');
    fs.symlinkSync(real, path.join(dirOf('office'), 'out', 'l.txt'));
    const dest = path.join(base, 'dest'); fs.mkdirSync(dest);
    await assert.rejects(rooms.get('office', 'l.txt', dest), /link|not allowed/);
    const destLink = path.join(base, 'destlink'); fs.symlinkSync(dest, destLink);
    await assert.rejects(rooms.get('office', 'f.txt', destLink), /link|not ours/);
    await assert.rejects(rooms.get('office', 'f.txt', 'rel'), /absolute/);
    // the out folder replaced by a link: nothing is read through it
    fs.renameSync(path.join(dirOf('office'), 'out'), path.join(dirOf('office'), 'out.moved'));
    fs.symlinkSync(path.join(base, 'dest'), path.join(dirOf('office'), 'out'));
    await assert.rejects(rooms.outList('office'), /link|plain/);
    await assert.rejects(rooms.get('office', 'f.txt', dest), /link|plain/);
  });
});

test('put: safe names, O_EXCL suffixes, size cap, in/ content', async () => {
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    const src = path.join(base, 'report.pdf'); fs.writeFileSync(src, 'one');
    assert.deepEqual(await rooms.put('office', src), { name: 'report.pdf', size: 3 });
    assert.deepEqual(await rooms.put('office', src), { name: 'report-1.pdf', size: 3 });
    assert.deepEqual(await rooms.put('office', src, 'report.pdf'), { name: 'report-2.pdf', size: 3 });
    assert.equal((await rooms.put('office', src, '../../etc/passwd')).name, 'passwd');
    assert.equal((await rooms.put('office', src, '.hidden')).name, 'hidden');
    assert.equal((await rooms.put('office', src, '..')).name, 'file');
    assert.equal((await rooms.put('office', src, 'a;b$(x)`y`.txt')).name, 'a_b__x__y_.txt');
    assert.equal((await rooms.put('office', src, 'C:\\dir\\win.txt')).name, 'win.txt');
    assert.ok((await rooms.put('office', src, 'x'.repeat(200) + '.txt')).name.length <= 120);
    assert.ok(fs.readdirSync(path.join(dirOf('office'), 'in')).every((n) => /^[A-Za-z0-9._ -]+$/.test(n) && !n.startsWith('.')));
    assert.equal(fs.readFileSync(path.join(dirOf('office'), 'in', 'report-1.pdf'), 'utf8'), 'one');
    // an existing planted link in in/ is never written through: O_EXCL fails on it, the next suffix is taken
    const victim = path.join(base, 'victim.txt'); fs.writeFileSync(victim, 'keep');
    fs.symlinkSync(victim, path.join(dirOf('office'), 'in', 'trap.txt'));
    const t = await rooms.put('office', src, 'trap.txt');
    assert.equal(t.name, 'trap-1.txt');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
    // over the cap: refused from the size, nothing is left behind
    const big = path.join(base, 'big.bin'); fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, 200 * 1024 * 1024 + 1);
    const before = fs.readdirSync(path.join(dirOf('office'), 'in')).length;
    await assert.rejects(rooms.put('office', big, 'big.bin'), /200 MB/);
    assert.equal(fs.readdirSync(path.join(dirOf('office'), 'in')).length, before);
    assert.equal(safeName('  .. x'), 'x');
  });
});

test('get: strict names, copy with O_EXCL suffix, outList lists plain files only', async () => {
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    const out = path.join(dirOf('office'), 'out');
    fs.writeFileSync(path.join(out, 'result.txt'), 'abc');
    fs.writeFileSync(path.join(out, 'bad;name.txt'), 'x');
    fs.writeFileSync(path.join(out, '.dot'), 'x');
    fs.mkdirSync(path.join(out, 'sub'));
    fs.symlinkSync('/etc/hostname', path.join(out, 'link.txt'));
    assert.deepEqual((await rooms.outList('office')).map((x) => [x.name, x.size]), [['result.txt', 3]]);
    const dest = path.join(base, 'dest'); fs.mkdirSync(dest);
    const a = await rooms.get('office', 'result.txt', dest);
    assert.deepEqual([a.name, a.size, a.path], ['result.txt', 3, path.join(dest, 'result.txt')]);
    const b = await rooms.get('office', 'result.txt', dest);
    assert.equal(b.name, 'result-1.txt');
    assert.equal(fs.readFileSync(b.path, 'utf8'), 'abc');
    for (const bad of ['../in/x', '/etc/passwd', 'a/b', '.dot', 'bad;name.txt', '', 'x'.repeat(121)]) await assert.rejects(rooms.get('office', bad, dest), (e) => e.code === 'EBAD' || /not allowed|There is no/.test(e.message), bad);
    await assert.rejects(rooms.get('office', 'sub', dest), /regular/);
    await assert.rejects(rooms.get('office', 'missing.txt', dest), /not there/);
    // a planted file in the destination is never overwritten
    fs.writeFileSync(path.join(dest, 'keep.txt'), 'mine'); fs.writeFileSync(path.join(out, 'keep.txt'), 'theirs');
    const c = await rooms.get('office', 'keep.txt', dest);
    assert.equal(c.name, 'keep-1.txt'); assert.equal(fs.readFileSync(path.join(dest, 'keep.txt'), 'utf8'), 'mine');
  });
});

test('install: refuses a link, other types and bad names; the file must be a regular file', async () => {
  await withEnv(async ({ rooms, st, base, dirOf }) => {
    await rooms.create(spec());
    const real = path.join(base, 'App.AppImage'); fs.writeFileSync(real, 'x');
    const link = path.join(base, 'Linked.AppImage'); fs.symlinkSync(real, link);
    await assert.rejects(rooms.install('office', { file: link }), /link/);
    await assert.rejects(rooms.install('office', { file: 'App.AppImage' }), /absolute/);
    await assert.rejects(rooms.install('office', { file: base }), /not a regular file|link/);
    const exe = path.join(base, 'tool.sh'); fs.writeFileSync(exe, 'x');
    await assert.rejects(rooms.install('office', { file: exe }), /Only \.AppImage and \.deb/);
    const odd = path.join(base, "a'b.AppImage"); fs.writeFileSync(odd, 'x');
    await assert.rejects(rooms.install('office', { file: odd }), /file name may only/);
    const big = path.join(base, 'big.deb'); fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, 4 * 1024 * 1024 * 1024 + 1);
    await assert.rejects(rooms.install('office', { file: big }), /4 GB/);
    // a file reached through a link folder
    const ld = path.join(base, 'ld'); fs.symlinkSync(base, ld);
    await rooms.install('office', { file: path.join(ld, 'App.AppImage') }).then(() => {}, () => {});   // resolves through the real folder: the mount source is the real folder
    assert.equal(st.calls.filter((c) => c.args[0] === 'run' && c.args.includes('--rm')).every((c) => c.args.join(' ').includes(`src=${fs.realpathSync(dirOf('office'))}/stage,dst=/src,readonly`)), true);
  });
});

test('install: an AppImage is extracted in a one-shot container and app.new replaces app only on success', async () => {
  await withEnv(async ({ rooms, st, base, dirOf }) => {
    await rooms.create(spec({ launch: undefined }));
    const file = path.join(base, 'Tool-1.0.AppImage'); fs.writeFileSync(file, 'x');
    const appDir = path.join(dirOf('office'), 'app');
    fs.mkdirSync(path.join(appDir, 'old')); fs.writeFileSync(path.join(appDir, 'old', 'f'), 'old');
    // failure: the old app stays, app.new is gone
    st.oneShot = async (args) => { const src = args.find((x) => /dst=\/room\/app$/.test(x)).match(/src=([^,]+)/)[1]; fs.mkdirSync(path.join(src, 'squashfs-root')); fs.writeFileSync(path.join(src, 'half'), 'x'); return 1; };
    await assert.rejects(rooms.install('office', { file }), /install failed/);
    assert.equal(fs.readFileSync(path.join(appDir, 'old', 'f'), 'utf8'), 'old');
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'app.new')), false);
    assert.equal((await rooms.get('office')).launch, '');
    // exit 0 but no AppRun: also a failure
    st.oneShot = async () => 0;
    await assert.rejects(rooms.install('office', { file }), /install failed/);
    assert.equal(fs.existsSync(path.join(appDir, 'old', 'f')), true);
    assert.deepEqual(fs.readdirSync(path.join(dirOf('office'), 'stage')), [], 'the staged file is removed after a failed extract too');
    // success
    let mounts = null, staged = null;
    fs.writeFileSync(path.join(base, 'sibling-secret.txt'), 'not for the program');   // beside the source file, must never be visible
    st.oneShot = async (args) => {
      mounts = args.filter((x, i) => args[i - 1] === '--mount');
      const stageSrc = mounts.find((x) => /dst=\/src,readonly$/.test(x)).match(/src=([^,]+)/)[1];
      staged = { src: stageSrc, files: fs.readdirSync(stageSrc), mode: fs.statSync(path.join(stageSrc, 'Tool-1.0.AppImage')).mode & 0o777 };
      const src = args.find((x) => /dst=\/room\/app$/.test(x)).match(/src=([^,]+)/)[1];
      fs.mkdirSync(path.join(src, 'squashfs-root'), { recursive: true }); fs.writeFileSync(path.join(src, 'squashfs-root', 'AppRun'), '#!/bin/sh\n'); fs.chmodSync(path.join(src, 'squashfs-root'), 0o500);
      return 0;
    };
    const res = await rooms.install('office', { file });
    assert.deepEqual(res, { installed: true, name: 'Tool-1.0.AppImage', type: 'appimage', launch: '/room/app/squashfs-root/AppRun' });
    assert.equal(fs.existsSync(path.join(appDir, 'old')), false, 'the old app is gone');
    assert.equal(fs.readFileSync(path.join(appDir, 'squashfs-root', 'AppRun'), 'utf8'), '#!/bin/sh\n');
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'app.new')) || fs.existsSync(path.join(dirOf('office'), 'app.old')), false);
    assert.equal((await rooms.get('office')).launch, '/room/app/squashfs-root/AppRun');
    const stageDir = path.join(fs.realpathSync(dirOf('office')), 'stage');
    assert.deepEqual(mounts, [`type=bind,src=${stageDir},dst=/src,readonly`, `type=bind,src=${fs.realpathSync(dirOf('office'))}/app.new,dst=/room/app`]);
    assert.equal(staged.src, stageDir, 'the mount source is <room>/stage');
    assert.deepEqual(staged.files, ['Tool-1.0.AppImage'], 'only the staged copy is there; the sibling file of the source is NOT');
    assert.equal(fs.existsSync(path.join(stageDir, 'sibling-secret.txt')), false);
    assert.equal(staged.mode, 0o700, 'the staged copy can run as it is');
    assert.deepEqual(fs.readdirSync(stageDir), [], 'the staged file is removed after the extract');
    assert.equal(fs.statSync(stageDir).mode & 0o777, 0o700);
    const one = st.calls.filter((c) => c.args[0] === 'run' && c.args.includes('--rm')).pop().args;
    assert.deepEqual(one.slice(0, 2), ['run', '--rm']);
    for (const f of ['--network', 'none', '--read-only', '--cap-drop', 'ALL', 'no-new-privileges', '--user', '1234:4321', '--pids-limit']) assert.ok(one.includes(f), f);
    assert.deepEqual(one.slice(-5, -3), ['--entrypoint', 'sh']);
    assert.equal(one[one.length - 2], '-c');
    assert.match(one[one.length - 1], /--appimage-extract >\/dev\/null/);
    assert.match(one[one.length - 1], /'\/src\/Tool-1\.0\.AppImage'/);
    // a launch that was set stays
    await rooms.update('office', { launch: '/room/app/custom' });
    await rooms.install('office', { file });
    assert.equal((await rooms.get('office')).launch, '/room/app/custom');
  });
});

test('install: a .deb is unpacked with dpkg-deb; a running app blocks the install', async () => {
  await withEnv(async ({ rooms, st, base }) => {
    await rooms.create(spec());
    const file = path.join(base, 'tool_1.0_amd64.deb'); fs.writeFileSync(file, 'x');
    let script = null;
    st.oneShot = async (args) => { script = args[args.length - 1]; return 0; };
    const r = await rooms.install('office', { file });
    assert.equal(script, "dpkg-deb -x '/src/tool_1.0_amd64.deb' /room/app");
    assert.deepEqual([r.type, r.launch], ['deb', '/room/app/run']);
    await rooms.ensureRunning('office');
    st.appRunning = true;
    await assert.rejects(rooms.install('office', { file }), /Stop the app/);
    st.appRunning = false;
    await rooms.install('office', { file });
    assert.equal(st.ctrs.has('mm-room-tag1-office'), false, 'the old container (old mount) was removed');
  });
});

test('sweep removes only orphans with this install\'s room labels (never browser ones)', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    const add = (name, labels, running = true) => st.ctrs.set(name, { id: crypto.randomBytes(6).toString('hex'), name, labels, env: [], cpus: '2', memMb: 1, running });
    add('mm-room-tag1-office', { 'mm.room': '1', 'mm.install': 'tag1', 'mm.roomid': 'office' });
    add('mm-room-gone', { 'mm.room': '1', 'mm.install': 'tag1', 'mm.roomid': 'gone' });
    add('mm-room-proxy-gone', { 'mm.roomproxy': '1', 'mm.install': 'tag1', 'mm.roomid': 'gone' }, false);
    add('mm-room-other', { 'mm.room': '1', 'mm.install': 'tag2', 'mm.roomid': 'other' });
    add('mm-browser-x', { 'mm.browser': '1', 'mm.install': 'tag1' });
    add('plain', { 'mm.install': 'tag1', 'mm.roomid': 'gone' });
    st.nets.set('mm-room-net-gone', { id: 'ab12cd', Internal: true, Labels: { 'mm.roomnet': '1', 'mm.install': 'tag1', 'mm.roomid': 'gone' } });
    st.nets.set('mm-room-net-tag1-office', { id: 'ab12ce', Internal: true, Labels: { 'mm.roomnet': '1', 'mm.install': 'tag1', 'mm.roomid': 'office' } });
    st.nets.set('mm-room-net-other', { id: 'ab12cf', Internal: true, Labels: { 'mm.roomnet': '1', 'mm.install': 'tag2', 'mm.roomid': 'other' } });
    st.nets.set('mm-browser-net-x', { id: 'ab12d0', Internal: true, Labels: { 'mm.browserinfra': 'tag1' } });
    const r = await rooms.sweep();
    assert.deepEqual(r, { removed: 3, failed: 0 });
    assert.deepEqual([...st.ctrs.keys()].sort(), ['mm-browser-x', 'mm-room-other', 'mm-room-tag1-office', 'plain']);
    assert.deepEqual([...st.nets.keys()].sort(), ['mm-browser-net-x', 'mm-room-net-other', 'mm-room-net-tag1-office']);
  });
});

test('a removal that Docker does not confirm is kept and retried', async () => {
  const timers = [];
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    st.netRmCode = 1;
    const r = await rooms.remove('office');
    assert.equal(r.pending, true);
    const netId = (n) => st.nets.get(n).id;
    const oldId = netId('mm-room-net-tag1-office');
    assert.deepEqual(rooms._pending(), ['network:' + oldId], 'the pending set holds the Docker id captured at the first removal, not the name');
    assert.equal(timers.length, 1);
    st.netRmCode = 0; await timers[0].fn();
    assert.deepEqual(rooms._pending(), []);
    assert.equal(st.nets.size, 0);
  }, { extra: { setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } } });
});

test('removal retries go by id: a different object that now carries the same name is never touched; a gone id ends the retry', async () => {
  const timers = [];
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    const name = 'mm-room-net-tag1-office', oldId = st.nets.get(name).id;
    st.netRmCode = 1;
    assert.equal((await rooms.remove('office')).pending, true);
    assert.deepEqual(rooms._pending(), ['network:' + oldId]);
    // the old network is really gone, and ANOTHER object (another install's) now has the same name
    st.nets.delete(name);
    st.nets.set(name, { id: 'feedfacefeed', Internal: true, Labels: { 'mm.roomnet': '1', 'mm.install': 'someoneelse', 'mm.roomid': 'office' } });
    st.netRmCode = 0;
    const before = st.calls.length;
    await timers[0].fn();
    const retry = st.calls.slice(before).filter((c) => c.args[0] === 'network' && c.args[1] === 'rm').map((c) => c.args);
    assert.deepEqual(retry, [['network', 'rm', oldId]], 'the retry names the captured id');
    assert.equal(st.nets.has(name), true, 'the other install\'s network with the same name is untouched');
    assert.deepEqual(rooms._pending(), [], '"No such network" for that id means gone');
    assert.equal(st.calls.slice(before).some((c) => c.args.includes(name)), false, 'the name is never used for a retry');
  }, { extra: { setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } } });
});

test('removal and exec refuse an object whose labels are not this install\'s and this room\'s (the name is never trusted)', async () => {
  await withEnv(async ({ rooms, st, runs }) => {
    await rooms.create(spec());
    const ctr = (labels) => st.ctrs.set('mm-room-tag1-office', { id: 'abcabcabcabc', name: 'mm-room-tag1-office', labels, env: [], cpus: '2', memMb: 4096, running: true, args: [] });
    for (const labels of [{ 'mm.room': '1', 'mm.install': 'other', 'mm.roomid': 'office' }, { 'mm.room': '1', 'mm.install': 'tag1', 'mm.roomid': 'someroom' }, {}]) {
      ctr(labels);
      await assert.rejects(rooms.remove('office'), /not this install's object/);
      await assert.rejects(rooms.shot('office'), /not this install's object/);
      await assert.rejects(rooms.input('office', [{ do: 'wait', ms: 1 }]), /not this install's object/);
      assert.equal(st.ctrs.has('mm-room-tag1-office'), true, 'not removed');
      assert.equal(st.calls.some((c) => c.args[0] === 'exec' || (c.args[0] === 'rm')), false, 'no exec and no rm reached the foreign container');
      const s = await rooms.status('office');
      assert.deepEqual([s.running, s.appRunning], [false, false], 'status does not report another install\'s container');
    }
    assert.equal(runs().length, 0);
    st.ctrs.delete('mm-room-tag1-office');
    // a foreign network of the same name is refused as well
    st.nets.set('mm-room-net-tag1-office', { id: 'ddddeeeeffff', Internal: true, Labels: { 'mm.roomnet': '1', 'mm.install': 'other', 'mm.roomid': 'office' } });
    await assert.rejects(rooms.remove('office'), /not this install's object/);
    assert.equal(st.nets.has('mm-room-net-tag1-office'), true);
  });
});

test('two installs on one Docker daemon never share a name: the install tag (first 8 characters) is part of every name', async () => {
  await withEnv(async ({ rooms }) => {
    assert.deepEqual(rooms.names('office'), { ctr: 'mm-room-tag1-office', proxy: 'mm-room-proxy-tag1-office', net: 'mm-room-net-tag1-office', out: 'mm-room-out-tag1-office' });
  });
  await withEnv(async ({ rooms }) => {
    assert.deepEqual(rooms.names('office'), { ctr: 'mm-room-abcdefgh-office', proxy: 'mm-room-proxy-abcdefgh-office', net: 'mm-room-net-abcdefgh-office', out: 'mm-room-out-abcdefgh-office' });
    assert.ok(rooms.names('a'.repeat(31)).proxy.length <= 64);
  }, { extra: { installTag: 'abcdefghijkl' } });
});

test('image build: one at a time, shared by concurrent callers, failure remembered', async () => {
  await withEnv(async ({ rooms, st, repoDir }) => {
    await rooms.create(spec()); await rooms.create(spec({ id: 'second' }));
    let release; st.buildGate = new Promise((r) => { release = r; });
    const a = rooms.ensureRunning('office'), b = rooms.ensureRunning('second'), c = rooms.ensureImage();
    await new Promise((r) => setTimeout(r, 50));
    release();
    await Promise.all([a, b, c]);
    assert.equal(st.builds, 1);
    // a failed build is remembered for 10 minutes, then tried again
    st.buildGate = null; st.buildCode = 1;
    fs.writeFileSync(path.join(repoDir, 'modules/app-rooms/box/Dockerfile'), 'FROM y\n');
    st.ctrs.clear();
    await assert.rejects(rooms.ensureRunning('office'), /could not|not available/);
    assert.equal(st.builds, 2);
    await assert.rejects(rooms.ensureRunning('office'), /failed; it is tried again later/);
    assert.equal(st.builds, 2, 'not tried again within 10 minutes');
  });
  let t = 1000;
  await withEnv(async ({ rooms, st, repoDir }) => {
    await rooms.create(spec());
    st.buildCode = 1;
    await assert.rejects(rooms.ensureRunning('office'), /not available/);
    t += 11 * 60 * 1000; st.buildCode = 0;
    await rooms.ensureRunning('office');
    assert.equal(st.builds, 2);
  }, { extra: { now: () => t } });
});

test('a docker build that exits 0 without leaving the image is a failure', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    const orig = st.images.add.bind(st.images); st.images.add = () => st.images;   // the "build" leaves nothing behind
    await assert.rejects(rooms.ensureRunning('office'), /not available/);
    st.images.add = orig;
  });
});

test('proxy: replaced when the allow list changes, removed (with its network) when it becomes empty', async () => {
  await withEnv(async ({ rooms, st, runs }) => {
    await rooms.create(spec({ allow: ['a.example.com'] }));
    await rooms.ensureRunning('office');
    assert.equal(st.ctrs.get('mm-room-proxy-tag1-office').labels['mm.roomallow'], hex('a.example.com:443').slice(0, 16));
    await rooms.ensureRunning('office');   // unchanged: nothing replaced
    assert.equal(runs().length, 2);
    await rooms.update('office', { allow: ['a.example.com', 'b.example.com:8080'] });
    const r = await rooms.ensureRunning('office');
    assert.equal(r.created, false, 'the room container keeps running: its environment does not depend on the list');
    const px = st.ctrs.get('mm-room-proxy-tag1-office');
    assert.equal(px.labels['mm.roomallow'], hex('a.example.com:443,b.example.com:8080').slice(0, 16));
    assert.ok(px.args.includes('ALLOW_HOSTS=a.example.com:443,b.example.com:8080'));
    assert.equal(runs().filter((a) => a.includes('mm-room-proxy-tag1-office') && a[0] === 'run').length, 2);
    await rooms.update('office', { allow: [] });
    const r2 = await rooms.ensureRunning('office');
    assert.equal(st.ctrs.has('mm-room-proxy-tag1-office'), false);
    assert.equal(st.nets.has('mm-room-out-tag1-office'), false);
    assert.equal(st.nets.has('mm-room-net-tag1-office'), true);
    assert.equal(r2.created, true);
    assert.equal(st.ctrs.get('mm-room-tag1-office').env.some((e) => /PROXY/.test(e)), false);
    // an invalid list is refused and the stored one is unchanged
    await assert.rejects(rooms.update('office', { allow: ['8.8.8.8'] }), /IP address/);
    assert.deepEqual((await rooms.get('office')).allow, []);
  }, { extra: { getInterfaces: IFACE_LIST } });
});

test('startApp / stopApp / status / shot / input use docker exec roomctl', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    assert.deepEqual(await rooms.stopApp('office'), { ok: true, running: false }, 'no container: nothing to stop');
    assert.deepEqual(await rooms.startApp('office'), { ok: true, pid: 9 });
    const execs = () => st.calls.filter((c) => c.args[0] === 'exec').map((c) => c.args);
    const cid = () => st.ctrs.get('mm-room-tag1-office').id;   // every exec goes to the container's immutable id
    assert.deepEqual(execs()[0], ['exec', cid(), 'roomctl', 'app-start']);
    const ei = st.calls.findIndex((c) => c.args[0] === 'exec');
    assert.deepEqual(st.calls[ei - 1].args, ['inspect', '--type', 'container', '--format', '{{.Id}} {{index .Config.Labels "mm.install"}} {{index .Config.Labels "mm.roomid"}}', 'mm-room-tag1-office'], 'the labels are looked at right before the exec');
    assert.deepEqual(await rooms.stopApp('office'), { ok: true });
    assert.deepEqual(execs().pop(), ['exec', cid(), 'roomctl', 'app-stop']);
    assert.ok(st.ctrs.has('mm-room-tag1-office'), 'stopApp only stops the app');
    const s = await rooms.status('office');
    assert.deepEqual([s.running, s.appRunning, s.size], [true, false, { w: 1600, h: 1000 }]);
    assert.deepEqual(await rooms.shot('office'), PNG);
    assert.deepEqual(execs().pop(), ['exec', cid(), 'roomctl', 'shot']);
    st.shotBytes = Buffer.from('not a png at all');
    await assert.rejects(rooms.shot('office'), /did not give a picture/);
    st.shotBytes = Buffer.concat([PNG, Buffer.alloc(20 * 1024 * 1024)]);
    await assert.rejects(rooms.shot('office'), /too large/);
    const acts = [{ do: 'click', x: 1, y: 2, button: 'left' }, { do: 'wait', ms: 10 }];
    assert.deepEqual(await rooms.input('office', acts), { ok: true, done: 2 });
    const call = st.calls.filter((c) => c.args[0] === 'exec').pop();
    assert.deepEqual(call.args, ['exec', '-i', cid(), 'roomctl', 'input']);
    assert.deepEqual(JSON.parse(call.o.input), acts);
    await assert.rejects(rooms.input('office', []), /1 to 100/);
    await assert.rejects(rooms.input('office', 'x'), /1 to 100/);
    await rooms.update('office', { launch: '' });
    await assert.rejects(rooms.startApp('office'), /no launch command/);
  });
});

test('remove keeps the room folder; wipe removes only the room\'s own folder and never follows a link', async () => {
  await withEnv(async ({ rooms, st, dirOf, base }) => {
    await rooms.create(spec({ allow: ['a.example.com'] })); await rooms.create(spec({ id: 'other' }));
    await rooms.ensureRunning('office');
    fs.writeFileSync(path.join(dirOf('office'), 'home', 'keep.txt'), 'x');
    const r = await rooms.remove('office');
    assert.deepEqual(r, { removed: true, pending: false, wiped: false });
    assert.equal(st.ctrs.size, 0); assert.equal(st.nets.size, 0);
    assert.ok(fs.existsSync(path.join(dirOf('office'), 'home', 'keep.txt')));
    const outside = path.join(base, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'precious'), 'p');
    fs.symlinkSync(outside, path.join(dirOf('office'), 'home', 'escape'));
    fs.mkdirSync(path.join(dirOf('office'), 'app', 'ro')); fs.writeFileSync(path.join(dirOf('office'), 'app', 'ro', 'f'), 'x'); fs.chmodSync(path.join(dirOf('office'), 'app', 'ro'), 0o500);
    await rooms.remove('office', { wipe: true });
    assert.equal(fs.existsSync(dirOf('office')), false);
    assert.equal(fs.readFileSync(path.join(outside, 'precious'), 'utf8'), 'p', 'a link inside the room is removed, never followed');
    assert.ok(fs.existsSync(dirOf('other')), 'another room is untouched');
    // a room folder that is a link is refused for wipe
    fs.renameSync(dirOf('other'), path.join(base, 'moved')); fs.symlinkSync(path.join(base, 'moved'), dirOf('other'));
    await assert.rejects(rooms.remove('other', { wipe: true }), /link|plain/);
    assert.ok(fs.existsSync(path.join(base, 'moved', 'room.json')));
  });
});

test('remove takes the room off the list but keeps its files; creating the same id again brings back the same identity; wipe removes the folder', async () => {
  await withEnv(async ({ rooms, dirOf }) => {
    const first = await rooms.create(spec());
    const machineId = fs.readFileSync(path.join(dirOf('office'), 'identity', 'machine-id'), 'utf8').trim();
    fs.writeFileSync(path.join(dirOf('office'), 'home', 'keep.txt'), 'x');
    await rooms.remove('office');
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'room.json')), false);
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'room.removed.json')), true);
    assert.deepEqual((await rooms.list()).map((r) => r.id), [], 'the removed room is not listed');
    await assert.rejects(rooms.get('office'), /no such room/);
    assert.ok(fs.existsSync(path.join(dirOf('office'), 'home', 'keep.txt')), 'its files stay');
    const again = await rooms.create(spec({ name: 'Back again', launch: '/bin/true', width: 1000, height: 700 }));
    assert.equal(again.name, 'Back again');
    assert.equal(again.mac, first.mac);
    assert.equal(again.hostname, first.hostname);
    assert.equal(fs.readFileSync(path.join(dirOf('office'), 'identity', 'machine-id'), 'utf8').trim(), machineId);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dirOf('office'), 'room.json'), 'utf8')).identity.machineId, machineId);
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'room.removed.json')), false);
    assert.ok(fs.existsSync(path.join(dirOf('office'), 'home', 'keep.txt')));
    assert.deepEqual((await rooms.list()).map((r) => r.id), ['office']);
    await rooms.remove('office', { wipe: true });
    assert.equal(fs.existsSync(dirOf('office')), false, 'wipe removes the folder');
    assert.deepEqual(await rooms.list(), []);
  });
});

test('gen: every create writes a fresh random generation id (32 hex), also one that brings a kept folder back; update keeps it, remove keeps it in room.removed.json; it is not the machine id and is never listed', async () => {
  await withEnv(async ({ rooms, dirOf }) => {
    const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dirOf('office'), f), 'utf8'));
    const mid = () => fs.readFileSync(path.join(dirOf('office'), 'identity', 'machine-id'), 'utf8').trim();
    const seen = [];
    const first = await rooms.create(spec({ precondition: async (s) => { seen.push(s); } }));
    assert.deepEqual(seen, [{ room: null, gen: null, kept: false, keptGen: null, program: seen[0].program }]);
    const gen1 = readJson('room.json').gen;
    assert.match(gen1, /^[0-9a-f]{32}$/);
    assert.notEqual(gen1, mid(), 'not the machine id');
    assert.equal(first.gen, gen1, 'the result carries it, but not as a listed property');
    assert.ok(!Object.keys(first).includes('gen') && !JSON.stringify(first).includes(gen1));
    const machineId = mid();
    // never shown: not in list, get or status
    assert.ok(!JSON.stringify(await rooms.list()).includes(gen1));
    assert.ok(!JSON.stringify(await rooms.get('office')).includes(gen1));
    assert.ok(!JSON.stringify(await rooms.status('office')).includes(gen1));
    assert.deepEqual(await rooms.gens('office'), { gen: gen1, keptGen: null });
    // update keeps it, and a precondition is handed it
    const upd = await rooms.update('office', { name: 'Renamed' }, { precondition: async (s) => { seen.push(s); } });
    assert.equal(readJson('room.json').gen, gen1);
    assert.equal(upd.gen, gen1);
    assert.equal(seen[1].gen, gen1);
    // an argument cannot set it
    await rooms.update('office', { gen: 'f'.repeat(32), name: 'Renamed' });
    assert.equal(readJson('room.json').gen, gen1);
    // remove keeps it in room.removed.json
    await rooms.remove('office');
    assert.equal(readJson('room.removed.json').gen, gen1);
    assert.deepEqual(await rooms.gens('office'), { gen: null, keptGen: gen1 });
    const again = [];
    const back = await rooms.create(spec({ precondition: async (s) => { again.push(s); } }));
    assert.equal(again[0].kept, true); assert.equal(again[0].keptGen, gen1); assert.equal(again[0].gen, null);
    const gen2 = readJson('room.json').gen;
    assert.match(gen2, /^[0-9a-f]{32}$/);
    assert.notEqual(gen2, gen1, 'a room brought back is a new generation');
    assert.equal(back.gen, gen2);
    assert.equal(mid(), machineId, 'the machine id (licences) stays the same');
    assert.equal(readJson('room.json').identity.machineId, machineId);
    // remove, create, remove, create: all different
    await rooms.remove('office'); await rooms.create(spec());
    const gen3 = readJson('room.json').gen;
    assert.ok(new Set([gen1, gen2, gen3]).size === 3);
    assert.equal(mid(), machineId);
    // a wiped id is new again
    await rooms.remove('office', { wipe: true });
    await rooms.create(spec());
    assert.ok(![gen1, gen2, gen3].includes(readJson('room.json').gen));
  });
});

test('gen: a room made before gen existed has none (null), is never rewritten for it, and still works through update and remove; a create gives it one', async () => {
  await withEnv(async ({ rooms, dirOf }) => {
    await rooms.create(spec());
    const file = path.join(dirOf('office'), 'room.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8')); delete j.gen;
    fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
    const raw = fs.readFileSync(file, 'utf8');
    assert.deepEqual(await rooms.gens('office'), { gen: null, keptGen: null });
    await rooms.list(); await rooms.get('office');
    assert.equal(fs.readFileSync(file, 'utf8'), raw, 'reading never rewrites it');
    const seen = [];
    await rooms.update('office', { allow: ['a.com:443'] }, { precondition: async (s) => { seen.push(s); } });
    assert.equal(seen[0].gen, null);
    assert.ok(!('gen' in JSON.parse(fs.readFileSync(file, 'utf8'))), 'update does not add one');
    await rooms.remove('office', { precondition: async (s) => { seen.push(s); } });
    assert.equal(seen[1].gen, null);
    assert.ok(!('gen' in JSON.parse(fs.readFileSync(path.join(dirOf('office'), 'room.removed.json'), 'utf8'))));
    assert.deepEqual(await rooms.gens('office'), { gen: null, keptGen: null });
    const k = [];
    await rooms.create(spec({ precondition: async (s) => { k.push(s); } }));
    assert.deepEqual([k[0].kept, k[0].keptGen], [true, null]);
    assert.match(JSON.parse(fs.readFileSync(file, 'utf8')).gen, /^[0-9a-f]{32}$/);
  });
});

test('create {fresh:true} refuses any existing room folder (kept removed room, live room, bare folder); removedIds lists kept removed rooms; a plain create still restores', async () => {
  await withEnv(async ({ rooms, dirOf }) => {
    assert.deepEqual(rooms.removedIds(), []);
    await rooms.create(spec());
    fs.writeFileSync(path.join(dirOf('office'), 'home', 'keep.txt'), 'x');
    await assert.rejects(rooms.create(spec({ fresh: true })), (e) => e.code === 'EEXISTS' && /already exists/.test(e.message), 'a live room');
    await rooms.remove('office');
    assert.deepEqual(rooms.removedIds(), ['office']);
    assert.equal(rooms.folderExists('office'), true);
    await assert.rejects(rooms.create(spec({ fresh: true })), (e) => e.code === 'EEXISTS' && e.message === 'That id belongs to a removed room whose files are kept; choose another id.');
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'room.removed.json')), true, 'still kept');
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'room.json')), false, 'not restored');
    assert.deepEqual((await rooms.list()).map((r) => r.id), []);
    // a bare folder with neither json
    fs.mkdirSync(path.join(dirOf('office'), '..', 'bare'));
    await assert.rejects(rooms.create(spec({ id: 'bare', fresh: true })), (e) => e.code === 'EEXISTS');
    // a new id works with fresh
    const n = await rooms.create(spec({ id: 'newone', fresh: true }));
    assert.equal(n.id, 'newone');
    assert.equal(rooms.folderExists('nothere'), false);
    // the owner's plain create still brings the kept room back
    const back = await rooms.create(spec());
    assert.equal(back.id, 'office');
    assert.ok(fs.existsSync(path.join(dirOf('office'), 'home', 'keep.txt')));
    assert.deepEqual(rooms.removedIds(), []);
  });
});

test('the real docker is never used under the test runner', async () => {
  const { defaultRun } = require('../modules/app-rooms/lib/rooms.js');
  const r = await defaultRun(['version']);
  assert.equal(r.code, 127);
  assert.match(r.stderr, /stand-in/);
});

test('a room never runs as root and a remote docker is refused', async () => {
  await withEnv(async ({ rooms }) => { await rooms.create(spec()); await assert.rejects(rooms.ensureRunning('office'), /never runs as root/); }, { extra: { uid: 0 } });
  await withEnv(async ({ rooms, st }) => { await rooms.create(spec()); await assert.rejects(rooms.ensureRunning('office'), /remote Docker/); assert.equal(st.calls.length, 0); }, { extra: { env: { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: 'tcp://example:2375' } } });
});

test('proxy env: ALLOW_PORTS lists only the listed ports (sorted, unique); BLOCK_PORTS only with a hubPort', async () => {
  await withEnv(async ({ rooms }) => {
    await rooms.create(spec({ allow: ['b.example.com:8443', 'a.example.com:443', 'c.example.com:443'] }));
    const a = rooms.proxyArgs('office'), env = a.filter((x, i) => a[i - 1] === '-e');
    assert.ok(env.includes('ALLOW_PORTS=443,8443'), env.join(' '));
    assert.equal(env.some((x) => x.startsWith('BLOCK_PORTS=')), false, 'no hubPort: no BLOCK_PORTS');
    assert.ok(env.includes('ALLOW_HOSTS=a.example.com:443,b.example.com:8443,c.example.com:443'));
    assert.ok(a.includes('HOST_NETS=93.184.216.0/24,93.184.216.10'));
  }, { extra: { getInterfaces: IFACE_LIST } });
  await withEnv(async ({ rooms }) => {
    await rooms.create(spec({ allow: ['a.example.com:443', 'b.example.com:8443'] }));
    const a = rooms.proxyArgs('office'), env = a.filter((x, i) => a[i - 1] === '-e');
    assert.ok(env.includes('ALLOW_PORTS=443,8443'));
    assert.ok(env.includes('BLOCK_PORTS=8080'));
    assert.equal(env.filter((x) => x.startsWith('BLOCK_PORTS=')).length, 1);
  }, { extra: { getInterfaces: IFACE_LIST, hubPort: 8080 } });
});

test('proxy HOST_NETS: only the public addresses and their prefixes; a private interface is never listed', async () => {
  // exactly the interface shape from the brief: 93.184.216.10 inside an os.networkInterfaces-like object
  await withEnv(async ({ rooms }) => {
    await rooms.create(spec({ allow: ['a.example.com'] }), { extra: { getInterfaces: () => ({ eth0: [{ address: '93.184.216.10', family: 'IPv4', cidr: '93.184.216.10/24' }] }) } });
    const a = rooms.proxyArgs('office');
    assert.ok(a.includes('HOST_NETS=93.184.216.0/24,93.184.216.10'), a.join(' '));
    assert.ok(a.includes('-e'), 'the env is passed with -e');
  }, { extra: { getInterfaces: () => ({ eth0: [{ address: '93.184.216.10', family: 'IPv4', cidr: '93.184.216.10/24' }] }) } });
  // a private 10.0.0.5/8 interface and a Docker bridge are not listed
  await withEnv(async ({ rooms }) => {
    await rooms.create(spec({ allow: ['a.example.com'] }), { extra: { getInterfaces: IFACE_LIST } });
    const a = rooms.proxyArgs('office');
    assert.ok(a.includes('HOST_NETS=93.184.216.0/24,93.184.216.10'), a.join(' '));
    assert.equal(a.some((x) => /10\.0\.0|172\.17|127\.0\.0|fd00|fe80/.test(x)), false, 'no private, loopback or link-local address leaks into the proxy env');
  }, { extra: { getInterfaces: IFACE_LIST } });
});

test('proxy: replaced when the interface list changes (mm.roomnets differs), kept when it is the same', async () => {
  let getter = proxyIfaceGetter;
  await withEnv(async ({ rooms, st, runs }) => {
    await rooms.create(spec({ allow: ['a.example.com'] }), { extra: { getInterfaces: () => getter() } });
    await rooms.ensureRunning('office');
    const first = st.ctrs.get('mm-room-proxy-tag1-office');
    assert.equal(first.labels['mm.roomnets'], hex(PROXY_NETS.join(',')).slice(0, 16), 'the label is the hash of the HOST_NETS value');
    assert.ok(first.args.includes('HOST_NETS=' + PROXY_NETS.join(',')));
    await rooms.ensureRunning('office');   // same interfaces: nothing replaced
    assert.equal(runs().filter((x) => x.includes('mm-room-proxy-tag1-office') && x[0] === 'run').length, 1);
    getter = proxyIfaceGetter2;   // a different public address: replaced even though the allow list is unchanged
    const r = await rooms.ensureRunning('office');
    assert.equal(r.created, false, 'the room container is not touched');
    const second = st.ctrs.get('mm-room-proxy-tag1-office');
    assert.notEqual(second.labels['mm.roomnets'], first.labels['mm.roomnets']);
    assert.equal(second.labels['mm.roomallow'], first.labels['mm.roomallow'], 'the allow list did not change');
    assert.ok(second.args.includes('ALLOW_HOSTS=a.example.com:443'));
    assert.equal(runs().filter((x) => x.includes('mm-room-proxy-tag1-office') && x[0] === 'run').length, 2);
    // a new fe80 link-local of a veth and a Docker bridge do not change the label (they are never listed)
    getter = () => ({ eth0: [{ address: '203.0.113.9', family: 'IPv4', cidr: '203.0.113.9/24' }], 'veth9': [{ address: 'fe80::44%veth9', family: 'IPv6', cidr: 'fe80::44/64' }], 'docker0': [{ address: '172.17.0.1', family: 'IPv4', cidr: '172.17.0.1/16' }] });
    await rooms.ensureRunning('office');
    assert.equal(runs().filter((x) => x.includes('mm-room-proxy-tag1-office') && x[0] === 'run').length, 2);
  }, { extra: { getInterfaces: () => getter() } });
});

// ── file transfer races: a folder the agent controls is swapped for a link between the check and the open (for instance while an approval card waits) ──
// The test seam beforeOpen({ stage, path }) runs right before each open of the transfer; the swap is done there, deterministically.
const { openDirPinned, HAVE_PROC_FD } = require('../modules/app-rooms/lib/rooms.js');
const PIN = { skip: !HAVE_PROC_FD && 'needs /proc/self/fd' };
const swapForLink = (dir, target) => { fs.renameSync(dir, dir + '.moved'); fs.symlinkSync(target, dir); };
function raceEnv(base) {
  const files = path.join(base, 'files'), outside = path.join(base, 'outside');
  fs.mkdirSync(files); fs.mkdirSync(outside);
  return { files, outside };
}
const names = (d) => fs.readdirSync(d).sort();

test('room_get: a destination folder swapped for a link after the check never writes outside (existing folder, parent of a new folder, and just before the file is made)', PIN, async () => {
  let hook = null;
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'r.txt'), 'RESULT');
    const { files, outside } = raceEnv(base);
    // (a) the destination exists: swapped right before it is opened -> refused
    fs.mkdirSync(path.join(files, 'inbox'));
    hook = (i) => { if (i.stage === 'dir' && i.path === path.join(files, 'inbox')) { hook = null; swapForLink(path.join(files, 'inbox'), outside); } };
    await assert.rejects(rooms.getFile('office', 'r.txt', path.join(files, 'inbox'), { root: files, parts: ['inbox'] }), /link/);
    assert.deepEqual(names(outside), [], '(a) nothing was written outside');
    // (b) the parent of a folder that is to be made is swapped after it was opened: the file lands in the real (moved) parent, not outside
    fs.mkdirSync(path.join(files, 'a'));
    hook = (i) => { if (i.stage === 'dir' && i.path === path.join(files, 'a', 'b')) { hook = null; swapForLink(path.join(files, 'a'), outside); } };
    const r = await rooms.getFile('office', 'r.txt', path.join(files, 'a', 'b'), { root: files, parts: ['a', 'b'] });
    assert.deepEqual(names(outside), [], '(b) nothing was written or made outside');
    assert.equal(fs.readFileSync(path.join(files, 'a.moved', 'b', 'r.txt'), 'utf8'), 'RESULT');
    assert.equal(r.name, 'r.txt');
    // (c) the destination is swapped after it was opened, right before the file is created: the file lands in the folder that was opened
    fs.mkdirSync(path.join(files, 'c'));
    hook = (i) => { if (i.stage === 'create' && i.path === path.join(files, 'c', 'r.txt')) { hook = null; swapForLink(path.join(files, 'c'), outside); } };
    await rooms.getFile('office', 'r.txt', path.join(files, 'c'), { root: files, parts: ['c'] });
    assert.deepEqual(names(outside), [], '(c) nothing was written outside');
    assert.equal(fs.readFileSync(path.join(files, 'c.moved', 'r.txt'), 'utf8'), 'RESULT');
    // (d) the root itself (the Files folder) swapped for a link: refused
    hook = (i) => { if (i.stage === 'root' && i.path === files) { hook = null; swapForLink(files, outside); } };
    await assert.rejects(rooms.getFile('office', 'r.txt', path.join(files, 'x'), { root: files, parts: ['x'] }), /link/);
    assert.deepEqual(names(outside), [], '(d) nothing was written outside');
  }, { extra: { beforeOpen: (i) => hook && hook(i) } });
});

test('room_put: a source folder swapped for a link after the check never reads the outside file (its marker never reaches in/)', PIN, async () => {
  let hook = null;
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    const { files, outside } = raceEnv(base);
    fs.mkdirSync(path.join(files, 'sub'));
    fs.writeFileSync(path.join(files, 'sub', 'doc.txt'), 'REAL');
    fs.writeFileSync(path.join(outside, 'doc.txt'), 'MARKER-from-outside');
    const inDir = path.join(dirOf('office'), 'in');
    const marker = () => names(inDir).some((n) => /MARKER/.test(fs.readFileSync(path.join(inDir, n), 'utf8')));
    const opt = { root: files, parts: ['sub', 'doc.txt'] }, src = path.join(files, 'sub', 'doc.txt');
    // (a) swapped right before the folder is opened -> refused, nothing copied
    hook = (i) => { if (i.stage === 'dir' && i.path === path.join(files, 'sub')) { hook = null; swapForLink(path.join(files, 'sub'), outside); } };
    await assert.rejects(rooms.put('office', src, 'doc.txt', opt), /link/);
    assert.deepEqual(names(inDir), [], '(a) nothing copied');
    fs.renameSync(path.join(files, 'sub'), path.join(files, 'swapped-link')); fs.renameSync(path.join(files, 'sub.moved'), path.join(files, 'sub'));
    // (b) swapped after the folder was opened, right before the file is opened: the file is read from the folder that was opened
    hook = (i) => { if (i.stage === 'file' && i.path === src) { hook = null; swapForLink(path.join(files, 'sub'), outside); } };
    const r = await rooms.put('office', src, 'doc.txt', opt);
    assert.equal(r.name, 'doc.txt');
    assert.equal(fs.readFileSync(path.join(inDir, 'doc.txt'), 'utf8'), 'REAL');
    assert.equal(marker(), false, '(b) the outside marker is not in in/');
    // (c) the final file swapped for a link right before it is opened: refused
    fs.unlinkSync(path.join(files, 'sub')); fs.renameSync(path.join(files, 'sub.moved'), path.join(files, 'sub'));
    hook = (i) => { if (i.stage === 'file' && i.path === src) { hook = null; fs.unlinkSync(src); fs.symlinkSync(path.join(outside, 'doc.txt'), src); } };
    await assert.rejects(rooms.put('office', src, 'other.txt', opt), /link|not allowed/);
    assert.equal(marker(), false, '(c) the outside marker is not in in/');
    // (d) the Files folder itself swapped for a link: refused
    fs.unlinkSync(src); fs.writeFileSync(src, 'REAL');
    hook = (i) => { if (i.stage === 'root' && i.path === files) { hook = null; swapForLink(files, outside); } };
    await assert.rejects(rooms.put('office', src, 'third.txt', opt), /link/);
    assert.equal(marker(), false, '(d) the outside marker is not in in/');
  }, { extra: { beforeOpen: (i) => hook && hook(i) } });
});

test('room_put: the in/ folder swapped for a link after the check is refused; nothing is written outside', PIN, async () => {
  let hook = null;
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    const { outside } = raceEnv(base);
    const src = path.join(base, 'src.txt'); fs.writeFileSync(src, 'DATA');
    const inDir = path.join(dirOf('office'), 'in');
    hook = (i) => { if (i.stage === 'dir' && i.path === inDir) { hook = null; swapForLink(inDir, outside); } };
    await assert.rejects(rooms.put('office', src, 'src.txt'), /link/);
    assert.deepEqual(names(outside), []);
  }, { extra: { beforeOpen: (i) => hook && hook(i) } });
});

test('a failed copy removes only the file it created, and only through the folder it opened: a swapped folder or a replaced file is never touched', PIN, async () => {
  let hook = null;
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    const { files, outside } = raceEnv(base);
    const src = path.join(files, 'big.txt'), inDir = path.join(dirOf('office'), 'in');
    const grow = (i) => { if (i.stage === 'copy') fs.appendFileSync(src, 'x'.repeat(100)); };   // the source grows past the cap while it is copied
    const plain = (i) => { if (i.stage === 'copy') { fs.writeFileSync(src, 'abcd'); } };
    fs.writeFileSync(src, 'abcd');
    // (a) no race: the partial file is removed
    hook = grow;
    await assert.rejects(rooms.put('office', src, 'f.txt', { root: files, parts: ['big.txt'] }), /larger than 200 MB/);
    assert.deepEqual(names(inDir), [], '(a) the partial file is gone');
    // (b) in/ is swapped for a link to a folder holding a file of the same name, right before the cleanup: that outside file survives; the partial one (in the folder that was opened) is removed
    fs.writeFileSync(src, 'abcd');
    fs.writeFileSync(path.join(outside, 'f.txt'), 'PRECIOUS');
    hook = (i) => { if (i.stage === 'copy') fs.appendFileSync(src, 'x'.repeat(100)); if (i.stage === 'cleanup') { hook = null; swapForLink(inDir, outside); } };
    await assert.rejects(rooms.put('office', src, 'f.txt', { root: files, parts: ['big.txt'] }), /larger than 200 MB/);
    assert.equal(fs.readFileSync(path.join(outside, 'f.txt'), 'utf8'), 'PRECIOUS', '(b) the outside file is intact');
    assert.deepEqual(names(inDir + '.moved'), [], '(b) the partial file was removed from the folder that was opened');
    fs.unlinkSync(inDir); fs.renameSync(inDir + '.moved', inDir);
    // (c) the name is replaced by ANOTHER file right before the cleanup (other inode): it is left alone
    fs.writeFileSync(src, 'abcd');
    hook = (i) => { if (i.stage === 'copy') fs.appendFileSync(src, 'x'.repeat(100)); if (i.stage === 'cleanup') { hook = null; fs.writeFileSync(i.path + '.new', 'SOMEONE ELSE'); fs.renameSync(i.path + '.new', i.path); } };   // (made first, then renamed over: a different inode, never a reused one)
    await assert.rejects(rooms.put('office', src, 'f.txt', { root: files, parts: ['big.txt'] }), /larger than 200 MB/);
    assert.equal(fs.readFileSync(path.join(inDir, 'f.txt'), 'utf8'), 'SOMEONE ELSE', '(c) a file that is not the one that was created is never removed');
    // (d) the destination of room_get: same rules
    fs.unlinkSync(path.join(inDir, 'f.txt'));
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'g.txt'), 'abcd');
    fs.mkdirSync(path.join(files, 'dest'));
    hook = (i) => { if (i.stage === 'copy') fs.appendFileSync(path.join(dirOf('office'), 'out', 'g.txt'), 'x'.repeat(100)); if (i.stage === 'cleanup') { hook = null; fs.writeFileSync(path.join(outside, 'g.txt'), 'PRECIOUS2'); swapForLink(path.join(files, 'dest'), outside); } };
    await assert.rejects(rooms.getFile('office', 'g.txt', path.join(files, 'dest'), { root: files, parts: ['dest'] }), /larger than 200 MB/);
    assert.equal(fs.readFileSync(path.join(outside, 'g.txt'), 'utf8'), 'PRECIOUS2', '(d) the outside file is intact');
    assert.deepEqual(names(path.join(files, 'dest.moved')), [], '(d) the partial file was removed from the folder that was opened');
    void plain;
  }, { extra: { beforeOpen: (i) => hook && hook(i), maxFile: 8 } });
});

test('install: the source is opened through its pinned folder (a link in its place is refused) and the staged copy follows the same cleanup rule', PIN, async () => {
  let hook = null;
  await withEnv(async ({ rooms, base }) => {
    await rooms.create(spec());
    const { files, outside } = raceEnv(base);
    const file = path.join(files, 'Tool.AppImage'); fs.writeFileSync(file, 'REAL');
    fs.writeFileSync(path.join(outside, 'Tool.AppImage'), 'MARKER-from-outside');
    hook = (i) => { if (i.stage === 'file' && i.path === file) { hook = null; fs.unlinkSync(file); fs.symlinkSync(path.join(outside, 'Tool.AppImage'), file); } };
    await assert.rejects(rooms.install('office', { file }), /link/);
    hook = null;
    // the folder swapped after it was opened: the file is read from the folder that was opened
    fs.unlinkSync(file); fs.writeFileSync(file, 'REAL');
    let seen = null;
    const st = rooms; void st;
    hook = (i) => { if (i.stage === 'file' && i.path === file) { hook = null; swapForLink(files, outside); } };
    await rooms.install('office', { file }).catch((e) => { seen = e.message; });
    assert.ok(seen === null || /install failed|AppRun|unpacked/.test(seen), String(seen));
  }, { extra: { beforeOpen: (i) => hook && hook(i) } });
});

test('without /proc/self/fd every file transfer is refused (no plain-path fallback): put, getFile and install source read', async () => {
  const REFUSAL = /Passing files needs a system that can open folders safely \(Linux\); this computer cannot\./;
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    const { files, outside } = raceEnv(base);
    fs.mkdirSync(path.join(files, 'sub')); fs.writeFileSync(path.join(files, 'sub', 'doc.txt'), 'REAL');
    await assert.rejects(rooms.put('office', path.join(files, 'sub', 'doc.txt'), 'doc.txt', { root: files, parts: ['sub', 'doc.txt'] }), REFUSAL);
    await assert.rejects(rooms.put('office', path.join(files, 'sub', 'doc.txt'), 'doc.txt'), REFUSAL);
    assert.deepEqual(names(path.join(dirOf('office'), 'in')), [], 'nothing was copied');
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'r.txt'), 'RESULT');
    await assert.rejects(rooms.getFile('office', 'r.txt', path.join(files, 'new', 'deeper'), { root: files, parts: ['new', 'deeper'] }), REFUSAL);
    await assert.rejects(rooms.getFile('office', 'r.txt', files), REFUSAL);
    assert.deepEqual(names(files), ['sub'], 'nothing was made in the destination');
    const app = path.join(files, 'Tool.AppImage'); fs.writeFileSync(app, 'REAL');
    await assert.rejects(rooms.install('office', { file: app }), REFUSAL);
    assert.deepEqual(names(outside), []);
  }, { extra: { procFd: false } });
});

test('openDirPinned / without a usable /proc/self/fd refuses with the plain message', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-'));
  try { assert.throws(() => openDirPinned(base, [], { proc: false }), /Passing files needs a system that can open folders safely \(Linux\); this computer cannot\./); }
  finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('a new file is never created under its final name: it is made as .mm-part-<hex>, published by link (no overwrite, -1 suffix) and the temp name removed', PIN, async () => {
  const seen = [];
  await withEnv(async ({ rooms, dirOf }) => {
    await rooms.create(spec());
    const inDir = path.join(dirOf('office'), 'in'), src = path.join(dirOf('office'), 'src.txt');
    fs.writeFileSync(src, 'NEW');
    fs.writeFileSync(path.join(inDir, 'a.txt'), 'EXISTING');
    const r = await rooms.put('office', src, 'a.txt');
    assert.equal(r.name, 'a-1.txt', 'an existing final name gets the next suffix');
    assert.equal(fs.readFileSync(path.join(inDir, 'a.txt'), 'utf8'), 'EXISTING', 'no overwrite');
    assert.equal(fs.readFileSync(path.join(inDir, 'a-1.txt'), 'utf8'), 'NEW');
    assert.equal(fs.statSync(path.join(inDir, 'a-1.txt')).mode & 0o777, 0o644, 'final mode set through the fd');
    assert.deepEqual(names(inDir), ['a-1.txt', 'a.txt'], 'no temp file is left');
    // the final name is only ever looked at by link(): the temp file exists (as .mm-part-<hex>) while the copy runs and the final name does not
    // (the temp file is in the room's private stage-out folder, never in the destination folder)
    assert.equal(seen.some((s) => s.stage === 'copy' && s.mid.length === 0 && s.staged.length === 1 && /^\.mm-part-[0-9a-f]{16}$/.test(s.staged[0]) && !s.hasFinal), true);
    assert.deepEqual(names(path.join(dirOf('office'), 'stage-out')), [], 'stage-out is empty after success');
  }, { extra: { beforeOpen: (i) => { if (i.stage === 'copy') { const inDir = path.dirname(i.path); const mid = fs.readdirSync(inDir).filter((n) => n.startsWith('.mm-part-')); const staged = fs.readdirSync(path.join(path.dirname(inDir), 'stage-out')); seen.push({ stage: i.stage, mid, staged, hasFinal: fs.existsSync(i.path) && fs.readFileSync(i.path, 'utf8') === 'NEW' }); } } } });
});

test('suffixes -1 ... -100 are tried; after that the copy fails and leaves nothing new behind', PIN, async () => {
  await withEnv(async ({ rooms, dirOf }) => {
    await rooms.create(spec());
    const inDir = path.join(dirOf('office'), 'in'), src = path.join(dirOf('office'), 'src.txt');
    fs.writeFileSync(src, 'NEW');
    fs.writeFileSync(path.join(inDir, 'a.txt'), 'E');
    for (let i = 1; i <= 99; i++) fs.writeFileSync(path.join(inDir, `a-${i}.txt`), 'E');
    assert.equal((await rooms.put('office', src, 'a.txt')).name, 'a-100.txt');
    const before = names(inDir);
    await assert.rejects(rooms.put('office', src, 'a.txt'), /Too many files/);
    assert.deepEqual(names(inDir), before, 'no temp file and no new final file');
    assert.equal(fs.readFileSync(path.join(inDir, 'a.txt'), 'utf8'), 'E');
  });
});

test('a hook that replaces the final name between steps never makes our code delete it; a failed copy leaves no temp file and no final file', PIN, async () => {
  let hook = null;
  await withEnv(async ({ rooms, dirOf }) => {
    await rooms.create(spec());
    const inDir = path.join(dirOf('office'), 'in'), src = path.join(dirOf('office'), 'src.txt');
    fs.writeFileSync(src, 'abcd');
    const swapIn = (i) => { fs.writeFileSync(i.path + '.new', 'SOMEONE ELSE'); fs.renameSync(i.path + '.new', i.path); };
    // (a) the final name appears after the copy, right before the publish: link refuses to overwrite, the next suffix is used, the other file is intact
    hook = (i) => { if (i.stage === 'publish' && i.path === path.join(inDir, 'f.txt')) { hook = null; fs.writeFileSync(i.path, 'SOMEONE ELSE'); } };
    assert.equal((await rooms.put('office', src, 'f.txt')).name, 'f-1.txt');
    assert.equal(fs.readFileSync(path.join(inDir, 'f.txt'), 'utf8'), 'SOMEONE ELSE');
    assert.deepEqual(names(inDir), ['f-1.txt', 'f.txt']);
    fs.unlinkSync(path.join(inDir, 'f.txt')); fs.unlinkSync(path.join(inDir, 'f-1.txt'));
    // (b) a failed copy (cap) with the final name replaced by someone else right before the cleanup: theirs survives, no temp file is left
    fs.writeFileSync(src, 'abcd');
    hook = (i) => { if (i.stage === 'copy') fs.appendFileSync(src, 'x'.repeat(100)); if (i.stage === 'cleanup') { hook = null; swapIn(i); } };
    await assert.rejects(rooms.put('office', src, 'f.txt'), /larger than 200 MB/);
    assert.equal(fs.readFileSync(path.join(inDir, 'f.txt'), 'utf8'), 'SOMEONE ELSE', 'a final name is never unlinked');
    fs.unlinkSync(path.join(inDir, 'f.txt'));
    // (c) a failed copy with nothing else going on: no temp file, no final file
    fs.writeFileSync(src, 'abcd');
    hook = (i) => { if (i.stage === 'copy') fs.appendFileSync(src, 'x'.repeat(100)); };
    await assert.rejects(rooms.put('office', src, 'g.txt'), /larger than 200 MB/);
    assert.deepEqual(names(inDir), [], 'no temp file and no final file');
    // (d) the in/ folder swapped for a link right before the cleanup of a failed copy: only the temp name in the opened folder is removed
    const outside = path.join(path.dirname(dirOf('office')), 'outside-x'); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'g.txt'), 'PRECIOUS');
    fs.writeFileSync(src, 'abcd');
    hook = (i) => { if (i.stage === 'copy') fs.appendFileSync(src, 'x'.repeat(100)); if (i.stage === 'cleanup') { hook = null; swapForLink(inDir, outside); } };
    await assert.rejects(rooms.put('office', src, 'g.txt'), /larger than 200 MB/);
    assert.equal(fs.readFileSync(path.join(outside, 'g.txt'), 'utf8'), 'PRECIOUS');
    assert.deepEqual(names(outside), ['g.txt']);
    assert.deepEqual(names(inDir + '.moved'), [], 'the temp file was removed from the folder that was opened');
  }, { extra: { beforeOpen: (i) => hook && hook(i), maxFile: 8 } });
});

test('room_get never overwrites: an existing file of the same name gets the -1 name and stays intact; the destination has no temp file left', PIN, async () => {
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    const { files } = raceEnv(base);
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'r.txt'), 'RESULT');
    fs.writeFileSync(path.join(files, 'r.txt'), 'MINE');
    const r = await rooms.getFile('office', 'r.txt', files, { root: files, parts: [] });
    assert.equal(r.name, 'r-1.txt');
    assert.equal(fs.readFileSync(path.join(files, 'r.txt'), 'utf8'), 'MINE');
    assert.equal(fs.readFileSync(path.join(files, 'r-1.txt'), 'utf8'), 'RESULT');
    assert.equal(fs.statSync(path.join(files, 'r-1.txt')).mode & 0o777, 0o600);
    assert.deepEqual(names(files), ['r-1.txt', 'r.txt']);
  });
});

test('a removal is cleared only on exit 0 or "No such container|network|object: <that id>"; any other "not found" or daemon error keeps it pending', async () => {
  const timers = [];
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    const name = 'mm-room-net-tag1-office', id = st.nets.get(name).id;
    st.netRmCode = 1;
    assert.equal((await rooms.remove('office')).pending, true);
    assert.deepEqual(rooms._pending(), ['network:' + id]);
    // what Docker says to `network rm <id>` and to `network inspect <id>` (null: the mock answers as usual)
    const answer = (rmErr, inspectErr) => { st.override = (args) => (args[0] === 'network' && args[1] === 'rm' ? rmErr : args[0] === 'network' && args[1] === 'inspect' ? inspectErr : null); };
    const fire = async () => { const t = timers.shift(); await t.fn(); };
    // a missing docker context: not gone
    answer('context "x" not found', 'context "x" not found');
    await fire(); assert.deepEqual(rooms._pending(), ['network:' + id], 'a missing context keeps it pending');
    // the daemon cannot be reached: not gone
    answer('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', 'Cannot connect to the Docker daemon');
    await fire(); assert.deepEqual(rooms._pending(), ['network:' + id], 'a daemon error keeps it pending');
    // "No such network" for ANOTHER id: not gone
    answer('Error: No such network: ffffffffffff', 'Error: No such network: ffffffffffff');
    await fire(); assert.deepEqual(rooms._pending(), ['network:' + id], 'a different id keeps it pending');
    // Docker says exactly that this id does not exist: gone
    answer('Error: No such network: ' + id, null);
    await fire(); assert.deepEqual(rooms._pending(), [], '"No such network: <id>" clears it');
  }, { extra: { setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } } });
});

test('the same for containers: "Error: No such container: <id>" clears the id; a daemon error or a missing context keeps it', async () => {
  const timers = [];
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    const id = [...st.ctrs.values()][0].id;
    const answer = (e) => { st.override = (args) => ((args[0] === 'rm' || args[0] === 'inspect') ? e : null); };
    answer('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
    assert.equal(await rooms._removeById('container', id), false);
    assert.deepEqual(rooms._pending(), ['container:' + id], 'a daemon error keeps it pending');
    answer('context "x" not found');
    await timers.shift().fn(); assert.deepEqual(rooms._pending(), ['container:' + id], 'a missing context keeps it pending');
    answer('Error response from daemon: not found');
    await timers.shift().fn(); assert.deepEqual(rooms._pending(), ['container:' + id], 'a bare "not found" keeps it pending');
    answer('Error: No such container: ' + id.slice(0, 12));
    await timers.shift().fn(); assert.deepEqual(rooms._pending(), [], '"No such container: <id>" clears it');
  }, { extra: { setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; } } });
});

test('openDirPinned: opens a chain, makes missing parts (0700) only with create, refuses links, files, bad parts and a foreign owner', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-'));
  try {
    const root = path.join(base, 'root'), other = path.join(base, 'other');
    fs.mkdirSync(root); fs.mkdirSync(other); fs.mkdirSync(path.join(root, 'a')); fs.writeFileSync(path.join(root, 'file'), 'x');
    const d = openDirPinned(root, ['a']); assert.equal(d.abs, path.join(root, 'a')); d.close();
    assert.throws(() => openDirPinned(root, ['missing']), /link|missing|not ours/);
    const c = openDirPinned(root, ['n1', 'n2'], { create: true }); c.close();
    assert.equal(fs.statSync(path.join(root, 'n1', 'n2')).mode & 0o777, 0o700);
    fs.symlinkSync(other, path.join(root, 'ln'));
    assert.throws(() => openDirPinned(root, ['ln']), /link/);
    assert.throws(() => openDirPinned(root, ['ln', 'x'], { create: true }), /link/);
    assert.deepEqual(fs.readdirSync(other), []);
    assert.throws(() => openDirPinned(root, ['file']), /link|not ours/);
    for (const bad of ['..', '.', '', 'a/b', 'a\0b']) assert.throws(() => openDirPinned(root, [bad]), /link|not ours/, JSON.stringify(bad));
    assert.throws(() => openDirPinned(path.join(root, 'ln'), []), /link/, 'a root that is a link');
    assert.throws(() => openDirPinned('relative', []), /link|not ours/);
    if (typeof process.getuid === 'function') assert.throws(() => openDirPinned(root, [], { uid: process.getuid() + 1 }), /not ours|link/, 'a foreign owner');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('room_get: the temporary file is staged in stage-out, never in the destination folder; names others create or replace there are never deleted or overwritten', PIN, async () => {
  const seen = [];
  let stageOutDir = null;
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    stageOutDir = path.join(dirOf('office'), 'stage-out');
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'r.txt'), 'RESULT');
    const { files } = raceEnv(base);
    const r = await rooms.getFile('office', 'r.txt', path.join(files, 'dest'), { root: files, parts: ['dest'] });
    assert.equal(r.name, 'r.txt'); assert.equal('sameFolderTemp' in r, false);
    assert.equal(fs.readFileSync(path.join(files, 'dest', 'r.txt'), 'utf8'), 'RESULT');
    assert.deepEqual(seen.map((s) => s.mid), [[]], 'no .mm-part- entry in the destination during the copy');
    assert.equal(seen[0].staged.length, 1, 'the temp entry is in stage-out');
    assert.deepEqual(names(path.join(dirOf('office'), 'stage-out')), []);
    assert.equal(fs.statSync(path.join(dirOf('office'), 'stage-out')).mode & 0o777, 0o700);
  }, { extra: { beforeOpen: (i) => { if (i.stage === 'copy') { const d = path.dirname(i.path); seen.push({ mid: fs.readdirSync(d).filter((n) => n.startsWith('.mm-part-')), staged: fs.readdirSync(stageOutDir) }); } } } });
  // others write to the destination while the copy runs: their entries stay as they are
  let hook = null;
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'r.txt'), 'RESULT');
    const { files } = raceEnv(base);
    fs.mkdirSync(path.join(files, 'dest'));
    hook = (i) => { if (i.stage === 'copy') { const d = path.dirname(i.path); fs.writeFileSync(path.join(d, '.mm-part-0123456789abcdef'), 'THEIRS'); fs.writeFileSync(path.join(d, 'r.txt'), 'SOMEONE ELSE'); } };
    const r = await rooms.getFile('office', 'r.txt', path.join(files, 'dest'), { root: files, parts: ['dest'] });
    assert.equal(r.name, 'r-1.txt');
    assert.equal(fs.readFileSync(path.join(files, 'dest', 'r.txt'), 'utf8'), 'SOMEONE ELSE');
    assert.equal(fs.readFileSync(path.join(files, 'dest', '.mm-part-0123456789abcdef'), 'utf8'), 'THEIRS');
    assert.equal(fs.readFileSync(path.join(files, 'dest', 'r-1.txt'), 'utf8'), 'RESULT');
    assert.deepEqual(names(path.join(dirOf('office'), 'stage-out')), []);
  }, { extra: { beforeOpen: (i) => { if (hook) hook(i); } } });
});

test('room_get: a failed copy leaves stage-out and the destination without a temp file', PIN, async () => {
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'big.txt'), 'x'.repeat(100));
    const { files } = raceEnv(base);
    fs.mkdirSync(path.join(files, 'dest'));
    await assert.rejects(rooms.getFile('office', 'big.txt', path.join(files, 'dest'), { root: files, parts: ['dest'] }));
    assert.deepEqual(names(path.join(dirOf('office'), 'stage-out')), []);
    assert.deepEqual(names(path.join(files, 'dest')), []);
  }, { extra: { maxFile: 10 } });
  let boom = false;
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'r.txt'), 'RESULT');
    const { files } = raceEnv(base);
    fs.mkdirSync(path.join(files, 'dest'));
    boom = true;
    await assert.rejects(rooms.getFile('office', 'r.txt', path.join(files, 'dest'), { root: files, parts: ['dest'] }), /injected/);
    assert.deepEqual(names(path.join(dirOf('office'), 'stage-out')), []);
    assert.deepEqual(names(path.join(files, 'dest')), []);
  }, { extra: { beforeOpen: (i) => { if (boom && i.stage === 'copy') throw new Error('injected'); } } });
});

test('room_get: when link() cannot cross to the destination (EXDEV) the copy is refused: nothing new in the destination folder, stage-out left empty', PIN, async () => {
  const msg = "The file could not be passed: the room's folder and the destination are on different disks, so it cannot be done safely.";
  await withEnv(async ({ rooms, dirOf, base }) => {
    await rooms.create(spec());
    fs.writeFileSync(path.join(dirOf('office'), 'out', 'r.txt'), 'RESULT');
    const { files } = raceEnv(base);
    fs.mkdirSync(path.join(files, 'dest'));
    await assert.rejects(rooms.getFile('office', 'r.txt', path.join(files, 'dest'), { root: files, parts: ['dest'] }), (e) => { assert.equal(e instanceof Error, true); assert.equal(e.message, msg); return true; });
    assert.deepEqual(names(path.join(files, 'dest')), [], 'nothing new in the destination folder');
    assert.deepEqual(names(path.join(dirOf('office'), 'stage-out')), [], 'stage-out is empty');
  }, { extra: { linkFn: (from, to) => { if (/\/stage-out$/.test(fs.readlinkSync(path.dirname(from)))) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }); return fs.linkSync(from, to); } } });
});

test('removal start: a context error at the first lookup keeps the room record and reports nothing removed; only a message naming exactly that object counts as gone', async () => {
  await withEnv(async ({ rooms, st, dirOf }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    const ctr = 'mm-room-tag1-office';
    st.override = (args) => (args[0] === 'inspect' ? 'context "x" not found' : null);
    const r = await rooms.remove('office', { wipe: true });
    assert.deepEqual([r.removed, r.pending, r.wiped], [false, true, false]);
    assert.equal(r.error, 'Docker did not answer; nothing was removed yet. Try again.');
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'room.json')), true, 'the room record is kept');
    assert.equal((await rooms.list()).some((x) => x.id === 'office'), true, 'the room stays listed');
    assert.equal(st.ctrs.has(ctr), true, 'nothing was removed');
    assert.equal(st.calls.some((c) => c.args[0] === 'rm'), false);
    // the same for a daemon that does not answer
    st.override = () => 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?';
    assert.equal((await rooms.remove('office')).removed, false);
    // a message that names the requested container: gone
    st.override = (args) => (args[0] === 'inspect' && args[args.length - 1] === ctr ? 'Error: No such container: ' + ctr : null);
    st.ctrs.delete(ctr);
    const r2 = await rooms.remove('office');
    assert.equal(r2.error, undefined);
    await rooms.create(spec());   // the removed room comes back (same id, same identity) for the rest of the checks
    // a message about ANOTHER name (a longer one) is not "gone"
    st.override = (args) => (args[0] === 'inspect' ? 'No such container: ' + ctr + '2' : null);
    const r3 = await rooms.remove('office');
    assert.deepEqual([r3.removed, r3.pending], [false, true]);
    // ensureRunning never creates a duplicate on a context error
    st.override = (args) => (args[0] === 'inspect' ? 'context "x" not found' : null);
    const runsBefore = st.calls.filter((c) => c.args[0] === 'run').length;
    await assert.rejects(rooms.ensureRunning('office'), /could not look at/);
    assert.equal(st.calls.filter((c) => c.args[0] === 'run').length, runsBefore);
  });
});

test('elements: runs roomctl elements through the label-checked exec by Id; exit 3 is the no-accessibility answer; other failures throw', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    await assert.rejects(rooms.elements('office'), /not there|running/, 'no container: a plain failure');
    await rooms.ensureRunning('office');
    const r = await rooms.elements('office');
    assert.deepEqual(r, { ok: true, text: 'Window "Form":\n1. Button "Save" (10,20 30x40) click 25,40' });
    const cid = st.ctrs.get('mm-room-tag1-office').id;
    const execs = () => st.calls.filter((c) => c.args[0] === 'exec').map((c) => c.args);
    assert.deepEqual(execs().pop(), ['exec', cid, 'roomctl', 'elements']);
    const ei = st.calls.map((c) => c.args[0]).lastIndexOf('exec');
    assert.deepEqual(st.calls[ei - 1].args.slice(0, 4), ['inspect', '--type', 'container', '--format'], 'the labels are looked at right before the exec');
    await rooms.elements('office', { max: 50 });
    assert.deepEqual(execs().pop(), ['exec', cid, 'roomctl', 'elements', '--max', '50']);
    await assert.rejects(rooms.elements('office', { max: 0 }), (e) => e.code === 'EBAD');
    await assert.rejects(rooms.elements('office', { max: 1501 }), (e) => e.code === 'EBAD');
    st.elementsAnswer = () => ({ code: 3, stdout: Buffer.from('{"error":"no-accessibility","detail":"Nothing shares its controls."}\n'), stderr: '' });
    assert.deepEqual(await rooms.elements('office'), { ok: false, reason: 'no-accessibility', detail: 'Nothing shares its controls.' });
    st.elementsAnswer = () => ({ code: 1, stdout: Buffer.from('{"error":"the bus is down"}'), stderr: '' });
    await assert.rejects(rooms.elements('office'), /the bus is down/);
    st.elementsAnswer = () => ({ code: 3, stdout: Buffer.from('not json'), stderr: 'x' });
    await assert.rejects(rooms.elements('office'), /./, 'exit 3 without the known answer is a failure, not no-accessibility');
  });
});

test('hit: runs roomctl hit X Y through the label-checked exec by Id; exit 3 JSON is a plain not-ok answer; other failures throw; bad points are refused before any exec', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    const cid = st.ctrs.get('mm-room-tag1-office').id;
    const execs = () => st.calls.filter((c) => c.args[0] === 'exec').map((c) => c.args);
    assert.deepEqual(await rooms.hit('office', 25, 40), { ok: true, line: '1. Button "Save" (10,20 30x40) click 25,40\nin window "Form" [w:a1a1a1a1a1a1a1a1]' });
    assert.deepEqual(execs().pop(), ['exec', cid, 'roomctl', 'hit', '25', '40']);
    const ei = st.calls.map((c) => c.args[0]).lastIndexOf('exec');
    assert.deepEqual(st.calls[ei - 1].args.slice(0, 4), ['inspect', '--type', 'container', '--format'], 'the labels are looked at right before the exec');
    const n = execs().length;
    await assert.rejects(rooms.hit('office', -1, 4), (e) => e.code === 'EBAD');
    await assert.rejects(rooms.hit('office', 1.5, 4), (e) => e.code === 'EBAD');
    await assert.rejects(rooms.hit('office', '5', 4), (e) => e.code === 'EBAD');
    assert.strictEqual(execs().length, n, 'nothing was run');
    for (const reason of ['unclear', 'outside-active-window', 'nothing']) {
      st.hitAnswer = () => ({ code: 3, stdout: Buffer.from(`{"error":"${reason}"}\n`), stderr: '' });
      assert.deepEqual(await rooms.hit('office', 5, 5), { ok: false, reason });
    }
    st.hitAnswer = () => ({ code: 1, stdout: Buffer.from('{"error":"the bus is down"}'), stderr: '' });
    await assert.rejects(rooms.hit('office', 5, 5), /the bus is down/);
    st.hitAnswer = () => ({ code: 3, stdout: Buffer.from('not json'), stderr: 'x' });
    await assert.rejects(rooms.hit('office', 5, 5), /./);
    st.hitAnswer = () => ({ code: 0, stdout: Buffer.from('1. A "a" (1,1 2x2)\n2. B "b" (1,1 2x2)\n'), stderr: '' });
    assert.deepEqual(await rooms.hit('office', 5, 5), { ok: false, reason: 'unclear' }, 'more than one line is not an answer');
    for (const bad of ['1. Button "Save" (10,20 30x40) click 25,40\n', '1. Button "Save" (10,20 30x40) click 25,40\nin window "Form"\n',
      '1. Button "Save" (10,20 30x40) click 25,40\nin window "Form" [w:A1A1A1A1A1A1A1A1]\n', '1. Button "Save" (10,20 30x40) click 25,40\nin window "Form" [w:a1a1]\n']) {
      st.hitAnswer = () => ({ code: 0, stdout: Buffer.from(bad), stderr: '' });
      assert.deepEqual(await rooms.hit('office', 5, 5), { ok: false, reason: 'unclear' }, 'an answer without the window id is not an answer: ' + JSON.stringify(bad));
    }
  });
});

// ── install with a confirmed fingerprint (sha256): checked on the private staged copy, before any container is started ──
const sha256Of = (s) => require('crypto').createHash('sha256').update(s).digest('hex');
test('install with sha256: a file swapped after the preview is refused; no container, old program kept, stage emptied', async () => {
  await withEnv(async ({ rooms, st, base, dirOf }) => {
    await rooms.create(spec({ launch: undefined }));
    const file = path.join(base, 'Tool-1.0.AppImage'); fs.writeFileSync(file, 'the file the owner saw');
    const confirmed = sha256Of('the file the owner saw');
    const appDir = path.join(dirOf('office'), 'app');
    fs.mkdirSync(path.join(appDir, 'old')); fs.writeFileSync(path.join(appDir, 'old', 'f'), 'old');
    fs.writeFileSync(file, 'a swapped file');   // after the preview, before the install
    let ran = 0; st.oneShot = async () => { ran++; return 0; };
    const before = st.calls.length;
    await assert.rejects(rooms.install('office', { file, sha256: confirmed }), (e) => e.message === 'The file is not the one that was confirmed, so nothing was installed.');
    assert.equal(ran, 0, 'no container ran');
    assert.equal(st.calls.slice(before).filter((c) => c.args[0] === 'run').length, 0, 'no docker run at all');
    assert.equal(fs.readFileSync(path.join(appDir, 'old', 'f'), 'utf8'), 'old', 'the old program is kept');
    assert.deepEqual(fs.readdirSync(path.join(dirOf('office'), 'stage')), [], 'the stage is emptied');
    assert.equal(fs.existsSync(path.join(dirOf('office'), 'app.new')), false);
    assert.equal((await rooms.get('office')).installed, null);
  });
});

test('install with sha256: the matching fingerprint installs; none given installs as before; a malformed one is refused before anything', async () => {
  await withEnv(async ({ rooms, st, base, dirOf }) => {
    await rooms.create(spec({ launch: undefined }));
    const file = path.join(base, 'Tool-1.0.AppImage'); fs.writeFileSync(file, 'program bytes');
    st.oneShot = async (args) => { const src = args.find((x) => /dst=\/room\/app$/.test(x)).match(/src=([^,]+)/)[1]; fs.mkdirSync(path.join(src, 'squashfs-root'), { recursive: true }); fs.writeFileSync(path.join(src, 'squashfs-root', 'AppRun'), '#!/bin/sh\n'); return 0; };
    for (const bad of ['abc', sha256Of('program bytes').toUpperCase(), 7, null, '']) { const n = st.calls.length; await assert.rejects(rooms.install('office', { file, sha256: bad }), /64 lower-case hex/); assert.equal(st.calls.length, n, 'nothing was asked of Docker'); }
    const res = await rooms.install('office', { file, sha256: sha256Of('program bytes') });
    assert.equal(res.installed, true);
    assert.equal((await rooms.get('office')).installed.name, 'Tool-1.0.AppImage');
    assert.deepEqual(fs.readdirSync(path.join(dirOf('office'), 'stage')), []);
    assert.equal((await rooms.install('office', { file })).installed, true);
  });
});

// ── preconditions: the last check is made inside the room's own lock, right before the change ──
const CHANGED_MSG = 'It changed while you were answering, so nothing was done.';

test('precondition on update: the allow list changed between the preview and the action = refused with the plain sentence, room.json untouched; a holding one changes it', async () => {
  await withEnv(async ({ rooms, dirOf }) => {
    await rooms.create(spec({ allow: ['a.example.com'] }));
    const seen = (await rooms.get('office')).allow;   // what the preview saw
    await rooms.update('office', { allow: ['other-admin.example.com'] });   // another admin, after the preview
    const file = path.join(dirOf('office'), 'room.json');
    const before = fs.readFileSync(file, 'utf8');
    await assert.rejects(rooms.update('office', { allow: ['mine.example.com'] }, { precondition: ({ room }) => JSON.stringify(room.allow) === JSON.stringify(seen) }), (e) => e.message === CHANGED_MSG && e.code === 'ECHANGED');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'nothing was written');
    const ok = await rooms.update('office', { allow: ['mine.example.com'] }, { precondition: ({ room }) => room.allow.join() === 'other-admin.example.com:443' });
    assert.deepEqual(ok.allow, ['mine.example.com:443'], 'the answer is the list as saved inside the step');
    // no precondition: as before; one that returns nothing (not false) lets it through
    assert.deepEqual((await rooms.update('office', { allow: [] })).allow, []);
    assert.deepEqual((await rooms.update('office', { allow: ['x.example.com'] }, { precondition: () => undefined })).allow, ['x.example.com:443']);
    await assert.rejects(rooms.update('office', { allow: [] }, { precondition: 'yes' }), /must be a function/);
  });
});

test('precondition on create: the room (or a removed one\'s kept files) appeared since the preview = refused before any folder is made', async () => {
  await withEnv(async ({ rooms, dirOf }) => {
    const mine = { exists: false, kept: false };
    const pre = ({ room, kept }) => room === null && kept === mine.kept;
    await rooms.create(spec({ id: 'taken' }));
    await assert.rejects(rooms.create({ ...spec({ id: 'taken' }), precondition: pre }), (e) => e.message === CHANGED_MSG);
    assert.equal((await rooms.get('taken')).name, 'Office', 'the room that was there is untouched');
    await rooms.remove('taken');   // its files are kept now: kept is true
    await assert.rejects(rooms.create({ ...spec({ id: 'taken' }), precondition: pre }), (e) => e.message === CHANGED_MSG);
    assert.equal(fs.existsSync(path.join(dirOf('taken'), 'room.json')), false, 'nothing was brought back');
    const back = await rooms.create({ ...spec({ id: 'taken', name: 'Back' }), precondition: ({ room, kept }) => room === null && kept === true });
    assert.equal(back.name, 'Back');
    const fresh = await rooms.create({ ...spec({ id: 'brand-new' }), precondition: pre });
    assert.equal(fresh.id, 'brand-new');
  });
});

test('programState: running, stopped (no container, or the program says so) and unknown (roomctl cannot say)', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    assert.equal(await rooms.programState('office'), 'stopped', 'no container');
    await rooms.ensureRunning('office');
    st.appRunning = false;
    assert.equal(await rooms.programState('office'), 'stopped');
    st.appRunning = true;
    assert.equal(await rooms.programState('office'), 'running');
    st.appStatus = () => ({ code: 1, stdout: Buffer.alloc(0), stderr: 'boom' });
    assert.equal(await rooms.programState('office'), 'unknown');
    st.appStatus = null;
    st.override = (args) => (args[0] === 'inspect' ? 'Cannot connect to the Docker daemon' : null);
    assert.equal(await rooms.programState('office'), 'unknown', 'Docker could not say');
  });
});

test('precondition on remove: a program started between the preview and the action is seen inside the lock = refused, the container is not removed, the room stays listed', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    await rooms.ensureRunning('office');
    st.appRunning = true;                        // the preview saw "stopped"; the program was started meanwhile (by anything)
    const cardSaid = 'stopped';
    const before = st.calls.length;
    await assert.rejects(rooms.remove('office', { precondition: async ({ program }) => (await program()) === cardSaid }), (e) => e.message === CHANGED_MSG);
    assert.ok(st.ctrs.has('mm-room-tag1-office'), 'the container is still there');
    assert.equal(st.calls.slice(before).filter((c) => c.args[0] === 'rm').length, 0, 'no docker rm was asked');
    assert.deepEqual((await rooms.list()).map((r) => r.id), ['office']);
    assert.equal(fs.existsSync(path.join(rooms.paths('office').dir, 'room.json')), true);
    // as an Undo the add-on's own precondition throws its sentence from inside the lock
    await assert.rejects(rooms.remove('office', { precondition: async ({ program }) => { if ((await program()) !== 'stopped') throw new Error('Its program is running, so unsaved work could be lost. Stop the program first.'); return true; } }), /Stop the program first/);
    assert.ok(st.ctrs.has('mm-room-tag1-office'));
    // stopped now: the same precondition lets it through
    st.appRunning = false;
    assert.equal((await rooms.remove('office', { precondition: async ({ program }) => (await program()) === 'stopped' })).removed, true);
    assert.equal(st.ctrs.size, 0);
  });
});

test('precondition on remove and install: the room itself (renamed since) is seen fresh from room.json; install is refused before Docker or the file is touched', async () => {
  await withEnv(async ({ rooms, st, base }) => {
    await rooms.create(spec());
    await rooms.update('office', { name: 'Renamed since' });
    await assert.rejects(rooms.remove('office', { precondition: ({ room }) => room.name === 'Office' }), (e) => e.message === CHANGED_MSG);
    assert.equal((await rooms.get('office')).name, 'Renamed since');
    const file = path.join(base, 'Tool-1.0.AppImage'); fs.writeFileSync(file, 'program bytes');
    const before = st.calls.length;
    await assert.rejects(rooms.install('office', { file, sha256: sha256Of('program bytes'), precondition: ({ room }) => room.installed === null && room.name === 'Office' }), (e) => e.message === CHANGED_MSG);
    assert.equal(st.calls.length, before, 'nothing was asked of Docker');
    assert.equal(fs.existsSync(rooms.paths('office').stage), false, 'no stage folder was even made');
    assert.equal((await rooms.get('office')).installed, null);
  });
});

test('startApp takes the room\'s lock: a start and a remove at the same time are serialised, the remove\'s check sees the program the start made, and nothing deadlocks', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    let release; st.buildGate = new Promise((r) => { release = r; });   // the first start waits inside ensureImage, holding the lock
    const start = rooms.startApp('office');
    await new Promise((r) => setTimeout(r, 20));
    let seen = null;
    const remove = rooms.remove('office', { precondition: async ({ program }) => { st.calls.push({ args: ['MARK', 'precondition'] }); seen = await program(); return true; } });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(seen, null, 'the remove has not looked yet: the start holds the lock');
    assert.ok(!st.calls.some((c) => c.args[0] === 'rm'), 'and nothing was removed');
    st.appRunning = true;   // what the start leaves behind
    release();
    assert.deepEqual(await start, { ok: true, pid: 9 });
    const r = await remove;
    assert.equal(seen, 'running', 'the check was made after the start, under the lock');
    assert.equal(r.removed, true);
    const order = st.calls.map((c) => (c.args[0] === 'exec' && c.args.includes('app-start') ? 'start' : c.args[0] === 'MARK' ? 'check' : null)).filter(Boolean);
    assert.deepEqual(order, ['start', 'check'], 'the program was started before the check, never between the check and the removal');
  });
});

test('ensureRunning and startApp still run one after the other for one room (no nested lock), and a failed start frees the lock', async () => {
  await withEnv(async ({ rooms, st }) => {
    await rooms.create(spec());
    const both = await Promise.all([rooms.ensureRunning('office'), rooms.startApp('office'), rooms.ensureRunning('office')]);
    assert.equal(both[0].running, true);
    assert.deepEqual(both[1], { ok: true, pid: 9 });
    await rooms.update('office', { launch: '' });
    await assert.rejects(rooms.startApp('office'), /no launch command/);
    assert.equal((await rooms.update('office', { name: 'Still works' })).name, 'Still works', 'the lock was released');
    assert.equal(st.ctrs.size, 1);
  });
});
