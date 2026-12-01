'use strict';
// "Keep this agent to itself" in the box (lib/sandbox): always a box, its two folders, the internet every box has, and a
// running box made again when the setting changes. A Docker stand-in; nothing
// here reaches a real Docker.
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSandbox } = require('../lib/sandbox');

const IMG1 = 'sha256:' + 'a'.repeat(64);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const noSuch = (what, name) => Object.assign(new Error('docker failed'), { stderr: `Error response from daemon: No such ${what}: ${name}`, code: 1 });
const labelsIn = (args) => { const l = {}; args.forEach((x, i) => { if (args[i - 1] === '--label') { const j = String(x).indexOf('='); l[String(x).slice(0, j)] = String(x).slice(j + 1); } }); return l; };
const IDLE_TOP = 'PID ARGS\n1 /sbin/docker-init -- sleep infinity\n7 sleep infinity\n';

function rig() {
  const dir = tmp('iso-');
  const proxyFile = path.join(dir, 'isolated-proxy.js');
  fs.writeFileSync(proxyFile, '// proxy v1\n');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const install = 'd'.repeat(32);
  fs.writeFileSync(path.join(dir, 'data', 'install-id'), install + '\n');
  const r = { dir, proxyFile, install, calls: [], logs: [], boxes: new Map(), nets: new Map(), vols: new Map(), settings: {} };
  const proxyName = `hub-isolated-proxy-${install}`, netName = `hub-isolated-${install}`;
  r.proxyName = proxyName; r.netName = netName;
  r.docker = async (args) => {
    r.calls.push(args);
    const cmd = args[0];
    if (cmd === 'image') return { stdout: args.includes('--format') ? IMG1 + '\n' : '[]', stderr: '' };
    if (cmd === 'network') {
      const sub = args[1];
      if (sub === 'inspect') { const n = args[args.length - 1]; const x = r.nets.get(n); if (!x) throw noSuch('network', n); return { stdout: `${JSON.stringify(x.labels)}|${JSON.stringify(x.options)}\n`, stderr: '' }; }
      if (sub === 'create') { const n = args[args.length - 1]; if (r.nets.has(n)) throw Object.assign(new Error('x'), { stderr: `network with name ${n} already exists` }); const options = {}; args.forEach((x, i) => { if (args[i - 1] === '-o') { const j = String(x).indexOf('='); options[x.slice(0, j)] = x.slice(j + 1); } }); r.nets.set(n, { internal: args.includes('--internal'), labels: labelsIn(args), options }); return { stdout: 'netid\n', stderr: '' }; }
      if (sub === 'connect') { const b = r.boxes.get(args[3]); if (b.nets.includes(args[2])) throw Object.assign(new Error('x'), { stderr: 'endpoint with name already exists in network' }); b.nets.push(args[2]); return { stdout: '', stderr: '' }; }
    }
    if (cmd === 'volume') {
      if (args[1] === 'inspect') { if (!r.vols.has(args[4])) throw noSuch('volume', args[4]); return { stdout: JSON.stringify(r.vols.get(args[4])) + '\n', stderr: '' }; }
      if (args[1] === 'create') { const n = args[args.length - 1]; if (!r.vols.has(n)) r.vols.set(n, labelsIn(args)); return { stdout: n + '\n', stderr: '' }; }
    }
    if (cmd === 'inspect') {
      const fmt = String(args[args.indexOf('--format') + 1]), name = args[args.length - 1];
      const b = r.boxes.get(name) || [...r.boxes.values()].find(x => x.id === name);
      if (!b) throw noSuch('container', name);
      if (fmt.includes('.Mounts') && fmt.includes('volume')) return { stdout: `/home/agent=${b.home || ''}\n`, stderr: '' };
      if (args.includes('--type')) return { stdout: `${b.id} ${fmt.includes('.State.Status') ? b.state + ' ' : ''}${JSON.stringify(b.labels)}\n`, stderr: '' };
      if (fmt.includes('.Mounts')) return { stdout: b.binds.slice().sort().map(x => `${x}\n`).join(''), stderr: '' };
      if (fmt.includes('.HostConfig.Init')) return { stdout: 'true\n', stderr: '' };
      if (fmt.includes('.State.Status')) return { stdout: b.state + '\n', stderr: '' };
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'top') return { stdout: IDLE_TOP, stderr: '' };
    if (cmd === 'run') {   // the proxy sidecar (detached)
      const name = args[args.indexOf('--name') + 1];
      r.boxes.set(name, { id: 'id-' + name, state: 'running', labels: labelsIn(args), binds: [], nets: [args[args.indexOf('--network') + 1]] });
      return { stdout: 'id\n', stderr: '' };
    }
    if (cmd === 'create') {
      const name = args[args.indexOf('--name') + 1], binds = [];
      args.forEach((x, i) => { if (args[i - 1] === '-v' && String(x).startsWith('/')) binds.push(String(x).split(':')[0]); });
      const home = args.find((x, i) => args[i - 1] === '-v' && String(x).endsWith(':/home/agent'));
      r.boxes.set(name, { id: 'id-' + name, state: 'created', labels: labelsIn(args), binds, nets: [args[args.indexOf('--network') + 1]], home: home && home.slice(0, -':/home/agent'.length), args });
      return { stdout: 'id\n', stderr: '' };
    }
    if (cmd === 'start') { const b = [...r.boxes.values()].find(x => x.id === args[args.length - 1] || r.boxes.get(args[args.length - 1]) === x); b.state = 'running'; return { stdout: '', stderr: '' }; }
    if (cmd === 'stop') { const b = [...r.boxes.values()].find(x => x.id === args[args.length - 1] || r.boxes.get(args[args.length - 1]) === x); if (b) b.state = 'exited'; return { stdout: '', stderr: '' }; }
    if (cmd === 'rm') {
      const ref = args[args.length - 1];
      const k = [...r.boxes.entries()].find(([n, x]) => n === ref || x.id === ref);
      if (!k) throw noSuch('container', ref);
      if (!args.includes('-f') && k[1].state === 'running') throw Object.assign(new Error('x'), { stderr: 'You cannot remove a running container', code: 1 });
      r.boxes.delete(k[0]);
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  r.workspaces = path.join(dir, 'workspaces');
  r.mk = (over = {}) => createSandbox({
    docker: r.docker, uid: 1000, gid: 1000, image: 'sandbox-image:test', log: (...a) => r.logs.push(a.join(' ')), now: () => 1700000000000,
    getSetting: (k) => r.settings[k], isMemberOwned: () => false, rootsFor: () => [path.join(dir, 'granted')],
    workspaceFor: (a) => path.join(r.workspaces, a.name), pauseRecord: path.join(dir, 'no-pause.json'),
    dataDir: path.join(dir, 'data'), proxyFile, ...over,
  });
  r.sb = r.mk();
  r.cmds = (c, sub) => r.calls.filter(a => a[0] === c && (!sub || a[1] === sub));
  return r;
}
const flagVals = (args, flag) => args.map((x, i) => (args[i - 1] === flag ? x : null)).filter(x => x !== null);
const envOf = (args) => Object.fromEntries(flagVals(args, '--env').map(e => { const i = e.indexOf('='); return [e.slice(0, i), e.slice(i + 1)]; }));

const iso = { name: 'iso', model: 'claude-sdk/claude-haiku-5-5', isolated: true };
const isoLocal = { ...iso, localNetwork: true };
const plain = { name: 'plain', model: 'claude-sdk/claude-haiku-5-5' };
const gw = { name: 'gw', model: 'openai/gpt', isolated: true };

test('mode: an isolated agent is always a container, whatever it or the defaults say', () => {
  const r = rig();
  const sb = r.mk({ getSetting: (k) => (k === 'sandboxDefaults' ? { member: 'off', admin: 'off' } : undefined) });
  assert.strictEqual(sb.mode({ ...iso, sandbox: 'off' }), 'container');
  assert.strictEqual(sb.isSandboxed({ ...iso, sandbox: 'off' }), true);
  assert.strictEqual(sb.mode({ ...plain, sandbox: 'off' }), 'off');
  assert.strictEqual(sb.mode(plain), 'off');
});

test('mounts: exactly the workspace and share/<name>; none of the roots, share/common or team folders', () => {
  const r = rig();
  const { HUB_HOME } = require('../lib/hub-home');
  const files = path.join(HUB_HOME, 'share', 'iso');
  const granted = path.join(r.dir, 'granted'); fs.mkdirSync(granted, { recursive: true });
  // the non-isolated agent gets the granted root; the isolated one never does
  assert.ok(r.sb.mountsFor(plain).includes(granted));
  const m = r.sb.mountsFor(iso);
  assert.ok(!m.includes(granted));
  assert.strictEqual(m[0], path.join(r.workspaces, 'iso'));
  if (fs.existsSync(files)) assert.deepStrictEqual(m, [path.join(r.workspaces, 'iso'), files]);
  else assert.deepStrictEqual(m, [path.join(r.workspaces, 'iso')]);
  assert.ok(!m.some(x => x.endsWith(path.join('share', 'common'))));
});

test('mounts: share/<name> is the second folder when it exists', () => {
  const r = rig();
  const hh = path.join(r.dir, 'hubhome');
  // a sandbox cannot be given a hub home, so check against the real one only for the name we make up
  const { HUB_HOME } = require('../lib/hub-home');
  const name = 'lathe-iso-test-' + crypto.randomBytes(3).toString('hex');
  const f = path.join(HUB_HOME, 'share', name);
  let made = false;
  try { fs.mkdirSync(f, { recursive: true }); made = true; } catch { /* a read-only install: skip */ }
  if (!made) return;
  const m = r.sb.mountsFor({ ...iso, name });
  assert.deepStrictEqual(m, [path.join(r.workspaces, name), f]);
  fs.rmdirSync(f);
  void hh;
});

test('network: an agent kept to itself is on its own network (internet and home network, boxes kept apart), made once and checked; others unchanged', async () => {
  for (const a of [iso, gw]) {
    const r = rig();
    const net = r.sb.isoNetName();
    assert.strictEqual(net, `hub-isolated-${r.install}`);
    await r.sb.ensure(a);
    const c = r.cmds('create')[0];
    assert.deepStrictEqual(flagVals(c, '--network'), [net], a.name);
    assert.ok(!('HTTP_PROXY' in envOf(c)), 'no proxy: the internet and the home network stay reachable');
    const made = r.nets.get(net);
    assert.ok(made && !made.internal, 'an ordinary bridge (it has a route out), never --internal');
    assert.strictEqual(made.options['com.docker.network.bridge.enable_icc'], 'false', 'its boxes cannot reach each other');
    assert.strictEqual(made.labels['agent-hub'], 'isolated-net');
    assert.strictEqual(made.labels['agent-hub.install'], r.install);
    assert.deepStrictEqual(c.filter((x, i) => c[i - 1] === '-v' && x.startsWith('/')).map(x => x.split(':')[0]), r.sb.mountsFor(a));
  }
  const r3 = rig();
  await r3.sb.ensure(plain);
  assert.deepStrictEqual(flagVals(r3.cmds('create')[0], '--network'), ['bridge'], 'other agents keep the default bridge');
  assert.strictEqual(r3.nets.size, 0, 'no network made for them');
  const r6 = rig();
  await r6.sb.ensure(gw, { network: 'none' });
  assert.deepStrictEqual(flagVals(r6.cmds('create')[0], '--network'), ['none'], 'an explicit network still wins');
});

test('the isolated network: one that lets boxes reach each other, or is not this install\'s, is refused and left alone', async () => {
  const r = rig();
  const net = r.sb.isoNetName();
  r.nets.set(net, { internal: false, labels: { 'agent-hub': 'isolated-net', 'agent-hub.install': r.install }, options: {} });
  await assert.rejects(() => r.sb.ensure(iso), (e) => e.code === 'EISOFOREIGN' && /reach each other/.test(e.message));
  const r2 = rig();
  r2.nets.set(r2.sb.isoNetName(), { internal: false, labels: { 'agent-hub': 'isolated-net', 'agent-hub.install': 'f'.repeat(32) }, options: { 'com.docker.network.bridge.enable_icc': 'false' } });
  await assert.rejects(() => r2.sb.ensure(iso), (e) => e.code === 'EISOFOREIGN');
  assert.strictEqual(r2.cmds('create').length, 0, 'no box made');
  const r3 = rig();
  r3.nets.set(r3.sb.isoNetName(), { internal: false, labels: { 'agent-hub': 'isolated-net', 'agent-hub.install': r3.install }, options: { 'com.docker.network.bridge.enable_icc': 'false' } });
  await r3.sb.ensure(iso);
  assert.strictEqual(r3.calls.filter((a) => a[0] === 'network' && a[1] === 'create').length, 0, 'an existing good network is used as it is');
  assert.strictEqual(r3.cmds('create').length, 1);
});

test('a running box whose agent turned "keep to itself" on or off is made again at the next turn start (its folders and network change)', async () => {
  const r = rig();
  const agent = { name: 'iso', model: 'openai/gpt' };
  await r.sb.ensure(agent);
  assert.strictEqual(r.cmds('create').length, 1);
  await r.sb.ensure(agent, { recheck: true });
  assert.strictEqual(r.cmds('create').length, 1, 'same settings: reused');
  agent.isolated = true;
  await r.sb.ensure(agent, { recheck: true });
  assert.strictEqual(r.cmds('create').length, 2);
  const c = r.cmds('create')[1];
  assert.deepStrictEqual(c.filter((x, i) => c[i - 1] === '-v' && x.startsWith('/')).map(x => x.split(':')[0]), r.sb.mountsFor(agent));
  assert.ok(r.logs.some(l => /making it again/.test(l)));
  await r.sb.ensure(agent, { recheck: true });
  assert.strictEqual(r.cmds('create').length, 2, 'unchanged: reused');
  delete agent.isolated;
  await r.sb.ensure(agent, { recheck: true });
  assert.strictEqual(r.cmds('create').length, 3, 'turned off: made again with its usual folders');
});
