'use strict';
// Agent sandboxes (lib/sandbox): mode resolution, what gets mounted, the container's hardening flags, the client
// wrapper, credential sync and command execution, all against a fake docker.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// The hub home these tests see: HUB_HOME already in the environment, otherwise a throwaway folder under the temp dir, set
// before any lib/ is required, so what the sandbox mounts never depends on where the checkout sits (an install at its real
// path has the hub's share/common beside it, and a box made there would mount it). The throwaway home has share/common in
// it, like the real hub home, so the boxes made here mount what the real ones mount.
if (!process.env.HUB_HOME) {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-hub-home-'));
  fs.mkdirSync(path.join(hubHome, 'share', 'common'), { recursive: true });
  process.env.HUB_HOME = hubHome;
  test.after(() => { fs.rmSync(hubHome, { recursive: true, force: true }); });
}
const { createSandbox } = require('../lib/sandbox');

// What a Docker stand-in must answer since boxes carry labels (whose box it is): the image's id, and a box's labels.
const IMG_ID = `sha256:${'cd'.repeat(32)}`;
const isImageId = (args) => args[0] === 'image' && args[1] === 'inspect' && args[2] === '--format' && args[3] === '{{.Id}}';
const isLabelsAsk = (args) => args[0] === 'inspect' && args[1] === '--type' && args[2] === 'container' && args[3] === '--format' && args[4] === '{{.Id}} {{json .Config.Labels}}';
const labelsIn = (args) => { const l = {}; args.forEach((x, i) => { if (args[i - 1] === '--label') { const j = String(x).indexOf('='); l[String(x).slice(0, j)] = String(x).slice(j + 1); } }); return l; };
const noBox = (name) => Object.assign(new Error(`Command failed: docker inspect ${name}`), { stderr: `Error response from daemon: No such container: ${name}` });
const dataDirOf = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-data-'));
// What a Docker stand-in must answer since homes are labelled volumes: whose a volume is (volume inspect), making one
// (volume create keeps the labels of a volume that exists, like Docker), the home a box mounts, and the throwaway
// containers that move a home. `vols`: volume -> labels object or null (made without labels).
const crypto = require('crypto');
const { homeVolumeFor } = require('../lib/sandbox');
const noVolume = (v) => Object.assign(new Error(`Command failed: docker volume inspect ${v}`), { stderr: `Error response from daemon: get ${v}: no such volume` });
// the name of this install's labelled home for an agent: <older name>-<12 hex of the install id and data folder>
const labelledHomeOf = async (sb, agent) => { const l = (await sb.labelsFor(agent)).labels; return `${homeVolumeFor(agent)}-${crypto.createHash('sha256').update(`${l['agent-hub.install']}\n${l['agent-hub.home']}`).digest('hex').slice(0, 12)}`; };
// the labels of a home volume this install made for the agent
const oursOf = async (sb, agent) => { const l = (await sb.labelsFor(agent)).labels; return { 'agent-hub': 'home', 'agent-hub.agent': agent.name, 'agent-hub.install': l['agent-hub.install'], 'agent-hub.home': l['agent-hub.home'] }; };
// labelled: async (box id or name) => the labelled home of the agent a seeded box belongs to (a box made before the test, with today's settings)
function volumeStandIn(labelled, vols = {}) {
  const v = new Map(Object.entries(vols));
  const homeOf = new Map();   // box name -> the volume its create mounted as /home/agent
  const answer = async (args) => {
    if (args[0] === 'create') { const n = args[args.indexOf('--name') + 1]; const h = args.find((x, i) => args[i - 1] === '-v' && String(x).endsWith(':/home/agent')); if (h) homeOf.set(n, h.slice(0, -':/home/agent'.length)); return undefined; }
    if (args[0] === 'volume' && args[1] === 'inspect' && args[2] === '--format' && args[3] === '{{json .Labels}}') { if (!v.has(args[4])) throw noVolume(args[4]); return { stdout: JSON.stringify(v.get(args[4])) + '\n', stderr: '' }; }
    if (args[0] === 'volume' && args[1] === 'create') { const n = args[args.length - 1]; if (!v.has(n)) v.set(n, labelsIn(args)); return { stdout: n + '\n', stderr: '' }; }
    if (args[0] === 'inspect' && args.some(x => String(x).includes('{{range .Mounts}}{{if eq .Type "volume"}}'))) { const n = args[args.length - 1]; return { stdout: `/home/agent=${homeOf.get(n) || await labelled(n)}\n`, stderr: '' }; }
    if (args[0] === 'run' && args.includes('--rm') && String(args[args.indexOf('--name') + 1]).startsWith('hub-home-move-')) return { stdout: args.some(x => String(x).startsWith('set -o pipefail; cd "$0"')) ? 'h\n1\n' : '', stderr: '' };
    return undefined;
  };
  return { vols: v, homeOf, answer };
}

function rig(o = {}) {
  const calls = [];
  let rmTried = false;                    // set once a plain rm was refused (o.rmFails)
  const states = o.states || {};          // container name -> status string ('running'|'exited'|null)
  const made = {};                        // boxes this stand-in saw created -> the labels of that create
  const vs = volumeStandIn(() => labelledHomeOf(sb, member), o.volumes);   // the home volumes (a seeded box mounts the labelled one)
  const docker = async (args) => {
    calls.push(args);
    const cmd = args[0];
    const vAnswer = await vs.answer(args); if (vAnswer) return vAnswer;
    if (cmd === 'image' && o.noImage) throw new Error('No such image');
    if (isImageId(args)) return { stdout: IMG_ID + '\n', stderr: '' };
    if (cmd === 'version' && o.noDocker) throw new Error('docker: not found');
    if (isLabelsAsk(args)) {
      const n = args[5]; if (!states[n]) throw noBox(n);
      // a box the test seeded was made before the test, with today's settings: it carries what a box made now carries
      return { stdout: n + ' ' + JSON.stringify(made[n] || (await sb.labelsFor(member)).labels) + '\n', stderr: '' };
    }
    if (cmd === 'inspect') {
      const st = states[args[args.length - 1]]; if (!st) throw new Error('No such container');
      if (rmTried && o.afterRmInspectError && args[2] === '{{.State.Status}}') throw o.afterRmInspectError;   // the follow-up status look after a failed rm
      if (args.includes('{{.HostConfig.Init}}')) {
        if (o.initError) throw new Error('context deadline exceeded');
        if (o.onInit) await o.onInit(states, args[args.length - 1]);   // a hook run while the Init answer is awaited
        return { stdout: o.init === false ? 'false\n' : (o.init === 'absent' ? '<no value>\n' : (o.init === 'nil' ? '<nil>\n' : 'true\n')), stderr: '' };
      }
      if (o.binds && String(args[2]).includes('.Mounts')) return { stdout: o.binds().map(b => `${b}\n`).join(''), stderr: '' };
      return { stdout: st + '\n', stderr: '' };
    }
    if (cmd === 'create' && o.createFails > 0) { o.createFails--; throw Object.assign(new Error('create failed'), { stderr: 'create failed' }); }
    if (cmd === 'create') { const n = args[args.indexOf('--name') + 1]; states[n] = 'created'; made[n] = labelsIn(args); return { stdout: 'id\n', stderr: '' }; }
    if (cmd === 'start') { states[args[args.length - 1]] = 'running'; return { stdout: '', stderr: '' }; }
    if (cmd === 'rm') {   // like Docker: a running or paused box is refused without -f; a removed box is gone
      const n = args[args.length - 1];
      if (args.includes('-f')) { delete states[n]; delete made[n]; return { stdout: '', stderr: '' }; }
      if (o.rmFails) { rmTried = true; throw Object.assign(new Error('removal refused'), { stderr: 'Error response from daemon: removal refused\nsecond line' }); }
      if (states[n] === 'running' || states[n] === 'paused') throw new Error('You cannot remove a running container');
      delete states[n]; delete made[n]; return { stdout: '', stderr: '' };
    }
    if (cmd === 'exec') {
      const i = args.indexOf('stat'); if (i >= 0) { if (o.credStale === false) return { stdout: String(Math.floor(Date.now() / 1000) + 100) + '\n', stderr: '' }; throw new Error('no file'); }
      if (args.includes('bash')) return o.execResult ? o.execResult(args[args.length - 1]) : { stdout: `ran: ${args[args.length - 1]}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'ps') return { stdout: 'hub-agent-boxed\tUp 2 minutes\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));
  const ws = (a) => path.join(dir, 'workspaces', a.name);
  const sb = createSandbox({
    docker, dataDir: dataDirOf(), uid: 1000, gid: 1000, image: 'agent-hub-sandbox:test', log: o.log || (() => {}),
    getSetting: (k) => (o.settings || {})[k],
    isMemberOwned: (a) => !!(a && a.owner && a.owner !== 'admin1'),
    rootsFor: o.rootsFor || ((a) => [os.tmpdir(), '/tmp', path.join(require('../lib/tool-policy').HUB_HOME, 'share'), ws(a), path.join(dir, 'users', String(a.owner || 'x')), path.join(__dirname, '..')]),
    workspaceFor: ws,
  });
  fs.mkdirSync(path.join(dir, 'users', 'member1'), { recursive: true });
  return { sb, calls, dir, ws, states, vs };
}
const member = { name: 'boxed', model: 'claude-sdk/claude-haiku-5-5', owner: 'member1' };
const adminAgent = { name: 'worker', model: 'claude-sdk/claude-sonnet-5-5', owner: 'admin1' };
const gatewayMember = { name: 'gw', model: 'openai/gpt-5.6-sol', owner: 'member1' };

test('mode: members default to container, admins to off; an agent\'s own setting wins; defaults are owner-editable', () => {
  const { sb } = rig();
  assert.equal(sb.mode(member), 'container');
  assert.equal(sb.mode(adminAgent), 'off');
  assert.equal(sb.mode({ ...adminAgent, sandbox: 'container' }), 'container');
  assert.equal(sb.mode({ ...member, sandbox: 'off' }), 'off');
  assert.equal(sb.mode(null), 'off');
  const r2 = rig({ settings: { sandboxDefaults: { member: 'off', admin: 'container' } } });
  assert.equal(r2.sb.mode(member), 'off'); assert.equal(r2.sb.mode(adminAgent), 'container');
});

test('mounts: the agent\'s workspace and owner tree, never the hub tree, the data dir, the whole share folder or /tmp', () => {
  const { sb, dir, ws } = rig();
  fs.mkdirSync(ws(member), { recursive: true });
  const m = sb.mountsFor(member);
  assert.ok(m.includes(ws(member)));
  assert.ok(m.includes(path.join(dir, 'users', 'member1')));
  for (const bad of ['/tmp', os.tmpdir(), path.join(require('../lib/tool-policy').HUB_HOME, 'share'), path.join(__dirname, '..')]) assert.ok(!m.includes(bad), `${bad} must not be mounted`);
});

test('ensure: creates a hardened container (no caps, read-only root, user, pid limit, same-path mounts), the internet (bridge) for every agent unless it is set to no network; reuses a running one', async () => {
  const { sb, calls, ws } = rig();
  fs.mkdirSync(ws(member), { recursive: true });
  await sb.ensure(member);
  const create = calls.find(a => a[0] === 'create');
  const s = create.join(' ');
  for (const flag of ['--cap-drop ALL', '--read-only', '--user 1000:1000', '--pids-limit', '--security-opt no-new-privileges', '--network bridge', '--init', `-v ${ws(member)}:${ws(member)}`, `${await labelledHomeOf(sb, member)}:/home/agent`, '--workdir ' + ws(member)]) assert.ok(s.includes(flag), flag);
  assert.ok(!s.includes('agent-hub-5.1.0/data'), 'hub data never mounted');
  calls.length = 0;
  await sb.ensure(member);
  assert.ok(!calls.some(a => a[0] === 'create'), 'running container reused');
  const g = rig(); fs.mkdirSync(g.ws(gatewayMember), { recursive: true });
  await g.sb.ensure(gatewayMember);
  assert.ok(g.calls.find(a => a[0] === 'create').join(' ').includes('--network bridge'), 'gateway agents get the internet too');
  const n = rig(); fs.mkdirSync(n.ws(gatewayMember), { recursive: true });
  await n.sb.ensure({ ...gatewayMember, boxNetwork: 'none' });
  assert.ok(n.calls.find(a => a[0] === 'create').join(' ').includes('--network none'), 'an agent set to no network gets none');
});

test('ensure: a stopped box with the right folders and an init process is started, not made again', async () => {
  const name = 'hub-agent-boxed';
  const r2 = rig({ states: { [name]: 'exited' }, init: true, binds: () => r2.sb.mountsFor(member) });
  fs.mkdirSync(r2.ws(member), { recursive: true });
  assert.strictEqual(await r2.sb.ensure(member), name);
  assert.deepStrictEqual(r2.calls.filter(a => ['rm', 'create', 'start'].includes(a[0])), [['start', name]]);
});

test('ensure: a stopped box with the right folders but made without an init process (false or absent) is made again with --init, same mounts and home volume; the log says so', async () => {
  for (const init of [false, 'absent']) {
    const name = 'hub-agent-boxed';
    const logs = [];
    const fresh = rig(); fs.mkdirSync(fresh.ws(member), { recursive: true });
    await fresh.sb.ensure(member);
    const freshCreate = fresh.calls.find(a => a[0] === 'create');
    const r = rig({ states: { [name]: 'exited' }, init, log: (m) => logs.push(m), binds: () => r.sb.mountsFor(member) });
    fs.mkdirSync(r.ws(member), { recursive: true });
    assert.strictEqual(await r.sb.ensure(member), name);
    const rm = r.calls.findIndex(a => a.join(' ') === `rm ${name}`), create = r.calls.findIndex(a => a[0] === 'create');
    assert.ok(rm >= 0 && create > rm, 'removed, then created');
    assert.ok(!r.calls.some(a => a[0] === 'rm' && a.includes('-f')), 'never rm -f');
    const args = r.calls[create];
    assert.ok(args.includes('--init'));
    const vols = (a) => a.map((x, i) => (a[i - 1] === '-v' ? x : null)).filter(Boolean);
    const home = `${await labelledHomeOf(r.sb, member)}:/home/agent`;   // the labelled home (the older hub-agent-boxed-home is not mounted any more)
    assert.deepStrictEqual(vols(args), [home, ...r.sb.mountsFor(member).map(m => `${m}:${m}`)], 'same -v mounts and home volume as a fresh box');
    assert.strictEqual(vols(args).length, vols(freshCreate).length);
    assert.ok(vols(args).includes(home));
    assert.ok(logs.includes(`${name} was made without an init process; making it again`), String(init));
  }
});

test('ensure: a running box made without an init process is never touched', async () => {
  const name = 'hub-agent-boxed';
  const r = rig({ states: { [name]: 'running' }, init: false });
  fs.mkdirSync(r.ws(member), { recursive: true });
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.ok(!r.calls.some(a => a.includes('{{.HostConfig.Init}}')), 'init not even looked at');
  assert.ok(!r.calls.some(a => ['rm', 'create', 'start'].includes(a[0])));
});

const initTest = (o, name = 'hub-agent-boxed') => {
  const logs = [];
  const r = rig({ states: { [name]: 'exited' }, log: (m) => logs.push(m), binds: () => r.sb.mountsFor(member), ...o });
  fs.mkdirSync(r.ws(member), { recursive: true });
  return { r, logs, name, did: () => r.calls.filter(a => ['rm', 'create', 'start'].includes(a[0])).map(a => a.join(' ').split(' --')[0]) };
};

test('ensure: two concurrent calls for one agent whose stopped box was made without init share one ensure: one rm, one create, one name', async () => {
  // Before the change: no per-name serialisation and rm -f, so the second caller (whose Init answer is not held) would also
  // remove and create the box: two rm and two creates.
  let release; const gate = new Promise(res => { release = res; });
  let n = 0;
  const { r, name } = initTest({ init: false, onInit: async () => { if (n++ === 0) await gate; } });
  const p1 = r.sb.ensure(member);
  await new Promise(res => setTimeout(res, 30));
  const p2 = r.sb.ensure(member);
  await new Promise(res => setTimeout(res, 30));
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.strictEqual(a, name); assert.strictEqual(b, name);
  assert.strictEqual(r.calls.filter(c => c[0] === 'rm').length, 1);
  assert.strictEqual(r.calls.filter(c => c[0] === 'create').length, 1);
  assert.ok(r.calls.find(c => c[0] === 'create').includes('--init'));
  assert.strictEqual(r.states[name], 'running');
  // the per-name entry is gone afterwards: a later ensure of the running box just returns it
  r.calls.length = 0;
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.ok(!r.calls.some(c => ['rm', 'create', 'start'].includes(c[0])));
});

test('ensure: rm refused because the box is running again (started between the Init answer and the rm): the name is returned, nothing created', async () => {
  // Before the change rm -f would have removed the running box under its users and created another.
  const { r, logs, name } = initTest({ init: false, onInit: async (states, n) => { states[n] = 'running'; } });
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.ok(r.calls.some(c => c.join(' ') === `rm ${name}`));
  assert.ok(!r.calls.some(c => c[0] === 'create'));
  assert.strictEqual(r.states[name], 'running');
  assert.ok(logs.some(l => l.includes('is running again; left as it is')), logs.join('|'));
});

test('ensure: rm refused for a paused box (a backup\'s hold): ensure throws, nothing created, the paused box is not removed', async () => {
  // Before the change rm -f removed the paused box.
  const { r, name } = initTest({ init: false, onInit: async (states, n) => { states[n] = 'paused'; } });
  await assert.rejects(() => r.sb.ensure(member), /cannot remove a running container/);
  assert.ok(!r.calls.some(c => c[0] === 'create'));
  assert.strictEqual(r.states[name], 'paused');
});

test('ensure: when the Init inspect itself errors, a stopped box with the right folders is started, not removed or made again', async () => {
  const { r, name, did } = initTest({ initError: true });
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.deepStrictEqual(did(), [`start ${name}`]);
});

test('ensure: Init "<nil>" (Docker 29 for a box made without --init) means made again', async () => {
  const { r, name, did } = initTest({ init: 'nil' });
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.deepStrictEqual(did(), [`rm ${name}`, 'create', `start ${name}`]);
});

test('ensure: other folders AND no init: made again with the "other folders" log line, not the init line', async () => {
  const { r, logs, name, did } = initTest({ init: false, binds: () => ['/somewhere/else'] });
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.deepStrictEqual(did(), [`rm ${name}`, 'create', `start ${name}`]);
  assert.ok(logs.includes(`${name} was made for other folders; making it again`), logs.join('|'));
  assert.ok(!logs.some(l => l.includes('without an init process')));
});

test('ensure: a removal asked while an ensure is in flight waits for it, and a caller arriving after the removal waits for the removal instead of sharing the in-flight ensure', async () => {
  // Before the change: B returned A's promise (no removal wait before the share) and remove() ran stop while A's start was still under way.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-order-'));
  const ws = (a) => path.join(dir, 'workspaces', a.name);
  const agent = { name: 'sam', model: 'claude-sdk/x' };
  const name = 'hub-agent-sam';
  const order = []; const states = { [name]: 'exited' };
  let releaseStart; const startGate = new Promise(res => { releaseStart = res; });
  let starts = 0, sb;
  const vs = volumeStandIn(() => labelledHomeOf(sb, agent));
  const docker = async (args) => {
    const last = args[args.length - 1];
    const vAnswer = await vs.answer(args); if (vAnswer) return vAnswer;
    if (isImageId(args)) return { stdout: IMG_ID + '\n', stderr: '' };
    if (args[0] === 'image') return { stdout: '', stderr: '' };
    if (isLabelsAsk(args)) { if (!states[name]) throw noBox(name); return { stdout: name + ' ' + JSON.stringify((await sb.labelsFor(agent)).labels), stderr: '' }; }
    if (args[0] === 'inspect') {
      if (!states[name]) throw Object.assign(new Error('No such container'), { stderr: `Error: No such container: ${name}` });
      if (args.includes('{{.HostConfig.Init}}')) return { stdout: 'true\n', stderr: '' };
      if (String(args[2]).includes('.Mounts')) return { stdout: sb.mountsFor(agent).map(b => `${b}\n`).join(''), stderr: '' };
      return { stdout: states[name] + '\n', stderr: '' };
    }
    if (args[0] === 'start') {
      order.push('start-begin');
      if (starts++ === 0) await startGate;   // caller A's start answer is held
      states[last] = 'running'; order.push('start-end'); return { stdout: '', stderr: '' };
    }
    if (args[0] === 'stop') { order.push('stop'); return { stdout: '', stderr: '' }; }
    if (args[0] === 'rm') { order.push('rm'); delete states[name]; return { stdout: '', stderr: '' }; }
    if (args[0] === 'create') { order.push('create'); states[name] = 'created'; return { stdout: 'id\n', stderr: '' }; }
    return { stdout: '', stderr: '' };
  };
  sb = createSandbox({ docker, dataDir: dataDirOf(), wrapperDir: path.join(dir, 'w'), uid: 1000, gid: 1000, image: 'agent-hub-sandbox:test', log: () => {}, workspaceFor: ws, rootsFor: () => [] });
  fs.mkdirSync(ws(agent), { recursive: true });
  const wait = (ms = 30) => new Promise(res => setTimeout(res, ms));
  const pa = sb.ensure(agent);
  await wait();
  assert.deepStrictEqual(order, ['start-begin'], 'A is in its start, held');
  const removal = sb.remove(agent);
  let bDone = false;
  const pb = sb.ensure(agent).then((n) => { order.push('B-done'); bDone = true; return n; });
  await wait();
  assert.deepStrictEqual(order, ['start-begin'], 'the removal waits for A: no stop while A\'s start is under way');
  assert.strictEqual(bDone, false);
  releaseStart();
  assert.strictEqual(await pa, name, 'A resolves with the name');
  await removal;
  assert.strictEqual(await pb, name);
  assert.deepStrictEqual(order, ['start-begin', 'start-end', 'stop', 'rm', 'create', 'start-begin', 'start-end', 'B-done'],
    'A finished, then the removal, then B made its own box; B never returned before the removal was done');
  assert.strictEqual(states[name], 'running');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ensure: a rejected ensure does not stay in the per-name map: the next ensure runs again', async () => {
  // Depends on the .finally clean-up in ensureNow: without it the rejected promise would be returned to every later caller.
  const { r, name } = initTest({ init: false, createFails: 1 });
  await assert.rejects(() => r.sb.ensure(member), /create failed/);
  assert.strictEqual(r.calls.filter(c => c[0] === 'create').length, 1);
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.strictEqual(r.calls.filter(c => c[0] === 'create').length, 2, 'a new create call, not the old rejection');
  assert.strictEqual(r.states[name], 'running');
});

test('ensure: two concurrent callers while the first ensure fails both get the rejection (one create attempt), and a later one runs afresh', async () => {
  let release; const gate = new Promise(res => { release = res; });
  let n = 0;
  const { r, name } = initTest({ init: false, createFails: 1, onInit: async () => { if (n++ === 0) await gate; } });
  const p1 = r.sb.ensure(member).then(() => null, (e) => e);
  await new Promise(res => setTimeout(res, 30));
  const p2 = r.sb.ensure(member).then(() => null, (e) => e);
  await new Promise(res => setTimeout(res, 30));
  release();
  const [e1, e2] = await Promise.all([p1, p2]);
  assert.ok(e1 && /create failed/.test(e1.message), 'first caller rejected');
  assert.ok(e2 && /create failed/.test(e2.message), 'second caller got the same rejection');
  assert.strictEqual(r.calls.filter(c => c[0] === 'create').length, 1, 'the second caller shared the first ensure');
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.strictEqual(r.calls.filter(c => c[0] === 'create').length, 2);
});

test('ensure: no init, right folders, plain rm fails and the box is still stopped: logged "could not be removed", the old box is started, nothing created', async () => {
  // Depends on the catch branch in ensureOnce that starts the old box (boxState exited and same folders).
  const { r, logs, name, did } = initTest({ init: false, rmFails: true });
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.deepStrictEqual(did(), [`rm ${name}`, `start ${name}`]);
  assert.ok(!r.calls.some(c => c[0] === 'create'));
  assert.ok(logs.some(l => l.includes('could not be removed')), logs.join('|'));
  assert.ok(logs.some(l => l.includes('removal refused')), 'the first line of the refusal is in the log');
  assert.ok(!logs.some(l => l.includes('making it again')), logs.join('|'));
});

test('ensure: no init, OTHER folders, plain rm fails and the box is still stopped: ensure throws, no start, no create', async () => {
  // Depends on the "!same" test in the catch of ensureOnce: a box for other folders must never be started as it is.
  const { r, name, did } = initTest({ init: false, rmFails: true, binds: () => ['/somewhere/else'] });
  await assert.rejects(() => r.sb.ensure(member), /removal refused/);
  assert.deepStrictEqual(did(), [`rm ${name}`]);
  assert.strictEqual(r.states[name], 'exited');
});

test('ensure: rm fails and the follow-up status inspect itself fails without "No such container" (a timeout): ensure throws, nothing started or created, right folders or not', async () => {
  // Depends on removeStopped rethrowing the rm error when the inspect error is not "no such container", and on the
  // "e.boxState === undefined" refusal in ensureOnce (without it the old box would be started on a guess).
  for (const sameFolders of [true, false]) {
    const timeout = Object.assign(new Error('Command failed: docker inspect: timed out'), { stderr: 'context deadline exceeded' });
    const { r, name, did } = initTest({ init: false, rmFails: true, afterRmInspectError: timeout, ...(sameFolders ? {} : { binds: () => ['/somewhere/else'] }) });
    await assert.rejects(() => r.sb.ensure(member), /removal refused/, `same folders: ${sameFolders}`);
    assert.deepStrictEqual(did(), [`rm ${name}`], `same folders: ${sameFolders}`);
    assert.ok(!r.calls.some(c => c[0] === 'create'));
  }
});

test('ensure: rm fails and the follow-up status inspect says "No such container": the box counts as gone and a new one is created with --init', async () => {
  // Depends on the no-such-container regex in removeStopped.
  const gone = Object.assign(new Error('Command failed'), { stderr: 'Error: No such container: hub-agent-boxed' });
  const { r, logs, name, did } = initTest({ init: false, rmFails: true, afterRmInspectError: gone });
  assert.strictEqual(await r.sb.ensure(member), name);
  assert.deepStrictEqual(did(), [`rm ${name}`, 'create', `start ${name}`]);
  assert.ok(r.calls.find(c => c[0] === 'create').includes('--init'));
  assert.ok(logs.includes(`${name} was made without an init process; making it again`), logs.join('|'));
});

test('ensure: the "made without an init process; making it again" line is written only after the rm succeeded', async () => {
  // Depends on the log call placed after the awaited rm in removeStopped (a log before the rm would also fire for a refused one).
  for (const refused of ['running', 'paused']) {
    const { r, logs, name } = initTest({ init: false, onInit: async (states, n) => { states[n] = refused; } });
    if (refused === 'running') assert.strictEqual(await r.sb.ensure(member), name);
    else await assert.rejects(() => r.sb.ensure(member), /cannot remove a running container/);
    assert.ok(r.calls.some(c => c.join(' ') === `rm ${name}`), 'rm was tried');
    assert.ok(!logs.some(l => l.includes('was made without an init process')), `${refused}: ${logs.join('|')}`);
    assert.ok(!logs.some(l => l.includes('making it again')), `${refused}: ${logs.join('|')}`);
    if (refused === 'running') assert.ok(logs.includes(`${name} is running again; left as it is`), logs.join('|'));
  }
  // and when the rm succeeds the line is there
  const ok = initTest({ init: false });
  await ok.r.sb.ensure(member);
  assert.ok(ok.logs.includes(`${ok.name} was made without an init process; making it again`));
});

// R2 (security): the wrapper and prepare tests that stood here pinned the Claude client running inside the box with a
// copy of the owner's sign-in. That code is gone (the client runs on the host; a boxed agent uses the hub's tools in
// the box). Their replacements are in test/sandbox-r2.test.js.

test('exec: shell commands run with docker exec in the agent\'s workspace; failures return the exit code instead of throwing', async () => {
  const { sb, calls, ws } = rig({ execResult: (cmd) => { if (cmd.includes('fail')) { const e = new Error('boom'); e.code = 2; e.stdout = ''; e.stderr = 'nope'; throw e; } return { stdout: 'ok\n', stderr: '' }; } });
  fs.mkdirSync(ws(member), { recursive: true });
  const ok = await sb.exec(member, 'echo hi');
  assert.deepEqual([ok.stdout, ok.code], ['ok\n', 0]);
  const ex = calls.find(a => a[0] === 'exec' && a.includes('bash'));
  assert.deepEqual(ex.slice(0, 4), ['exec', '-w', ws(member), 'hub-agent-boxed']);
  const bad = await sb.exec(member, 'fail now');
  assert.deepEqual([bad.code, bad.stderr], [2, 'nope']);
  const none = rig({ noImage: true });
  await assert.rejects(none.sb.exec(member, 'x'), /sandbox unavailable/);
});

test('status: reports Docker, image and containers; wiring exists on both dispatch paths and the routes', async () => {
  const { sb } = rig();
  const st = await sb.status();
  assert.equal(st.docker, true); assert.equal(st.imageReady, true); assert.deepEqual(st.containers, [{ agent: 'boxed', container: 'hub-agent-boxed', status: 'Up 2 minutes' }]);
  const down = rig({ noDocker: true, noImage: true }); const sd = await down.sb.status(); assert.equal(sd.docker, false); assert.match(sd.error, /Docker/);
  const sdk = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  // (R2: the SDK no longer prepares a box or launches a wrapper for the client; test/sandbox-r2.test.js pins that it never does)
  assert.ok(sdk.includes("sandboxWithheld ? ['mcp__agent-hub__*'] : ["), 'shell withheld when no box');
  // (R2: no client runs in a box, so there is no "minimal environment for a boxed client" to pin any more)
  assert.ok(sdk.includes("box = { exec: (cmd, o) => sb.exec(agent, cmd, o), mounts: sb.mountsFor(agent) }") && sdk.includes("if (hands.withheld) {"), 'gateway Bash runs in the box through the per-turn hands; withheld without one');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  for (const r of ["'/api/sandbox/status'", "'/api/sandbox/build'", "(reset|stop)"]) assert.ok(srv.includes(r), r);
  const ag = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agents.js'), 'utf8');
  assert.ok(ag.includes("'minModel', 'sandbox', 'tools', 'effort', 'tier', 'teamGuidance', 'teamRole', 'modelPinned', 'voice', 'callDisplay', 'voiceDefaults']") && ag.includes("sandbox must be inherit, off or container"));
});

test('mounts: share/common is mounted for admin-side agents when it exists, never for a member\'s agent', () => {
  const { sb, ws } = rig();
  fs.mkdirSync(ws(adminAgent), { recursive: true }); fs.mkdirSync(ws(member), { recursive: true });
  const common = path.join(require('../lib/tool-policy').HUB_HOME, 'share', 'common');
  const admin = sb.mountsFor(adminAgent), mem = sb.mountsFor(member);
  if (fs.existsSync(common)) assert.ok(admin.includes(common), 'admin-side agent sees share/common');
  assert.ok(!mem.includes(common), 'a member\'s agent does not');
  // the server rebuilds the box when folders, sandbox mode or hands change
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  // (the after-change steps live in lib/settings-apply afterAgentChange, which the PATCH route, the lead's tool and Restore all run)
  const applySrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'settings-apply.js'), 'utf8');
  assert.ok(server.includes('settingsApply.afterAgentChange(name, body') && applySrc.includes("['policy', 'sandbox', 'tools', 'isolated', 'boxNetwork'].some(k => keys.includes(k))") && applySrc.includes("require('./sandbox').getSandbox().remove(rec)"));
  const sdk = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(sdk.includes('boxFor: async (owner) => {') && sdk.includes('return { name, mounts: sb.mountsFor(agent) };'), 'jobs run inside the box');
});

test('a box a backup left paused is let go when its agent needs it; one paused by someone else is not; a test can never reach the real Docker', async () => {
  const { createSandbox, holdLaunches } = require('../lib/sandbox');
  const calls = [];
  const FULL = 'abc123def456' + '0'.repeat(52);
  let sb;
  const docker = async (args) => {
    calls.push(args.join(' '));
    if (isImageId(args)) return { stdout: IMG_ID + '\n', stderr: '' };
    if (isLabelsAsk(args)) return { stdout: args[5] + ' ' + JSON.stringify((await sb.labelsFor({ name: 'healme' })).labels), stderr: '' };   // a box made before, with today's settings
    if (args[0] === 'inspect') return { stdout: args[2] === '{{.Id}}' ? `${FULL}\n` : 'paused\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-heal-'));
  const pauseRecord = path.join(dir, 'backup-paused.json');
  sb = createSandbox({ docker, dataDir: dataDirOf(), wrapperDir: dir, log: () => {}, pauseRecord });
  // not recorded by a backup (an operator froze it): left paused, and the agent can't start
  await assert.rejects(sb.ensure({ name: 'healme' }), (e) => e.code === 'EPAUSED');
  assert.ok(!calls.some(c => c.startsWith('unpause')), 'not let go');
  fs.writeFileSync(pauseRecord, JSON.stringify({ ids: ['abc123def456'] }));
  assert.strictEqual(await sb.ensure({ name: 'healme' }), 'hub-agent-healme');
  assert.ok(calls.includes(`unpause ${FULL}`), 'a box the backup recorded: let go, by the id the record matched');
  // while a backup holds launches, nothing is let go (the start waits for the hold instead)
  calls.length = 0;
  const letGo = await holdLaunches({ timeoutMs: 60000 });
  let done = false; const p = sb.ensure({ name: 'healme' }).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(done, false);
  assert.deepStrictEqual(calls, []);
  letGo(); await p;
  // without a stand-in, the real Docker is refused inside the test runner
  const real = createSandbox({ dataDir: dataDirOf(), wrapperDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-real-')), log: () => {} });
  // (the refusal is now met first by the image-id question, which treats any failure as "Docker not answering": EBOXUNCHECKED)
  await assert.rejects(real.ensure({ name: 'anything' }), (e) => e.code === 'EBOXUNCHECKED', 'never a real call');
});


test('retire: a deleted agent\'s box and home volume go; its home folder is kept as box-home.tar, without the sign-ins', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-retire-'));
  const into = path.join(dir, 'bundle'); fs.mkdirSync(into);
  const wrappers = path.join(dir, 'wrappers');
  const rigged = (o = {}) => {
    const calls = [];
    const have = { box: o.box !== false, vol: o.vol !== false };
    const fail = (msg, code) => Object.assign(new Error(msg), { stderr: msg, ...(code ? { code } : {}) });
    let sb, seeded = false;
    const vs = volumeStandIn(() => labelledHomeOf(sb, gone));
    const docker = async (args) => {
      calls.push(args);
      const [a0, a1] = args;
      // the agent's home is the labelled volume this install made (there, or already gone)
      if (!seeded) { seeded = true; if (have.vol) vs.vols.set(await labelledHomeOf(sb, gone), await oursOf(sb, gone)); }
      const vAnswer = await vs.answer(args); if (vAnswer) return vAnswer;
      if (isImageId(args)) return { stdout: IMG_ID + '\n', stderr: '' };
      if (isLabelsAsk(args)) { if (!have.box) throw noBox(args[5]); return { stdout: args[5] + ' ' + JSON.stringify((await sb.labelsFor(gone)).labels), stderr: '' }; }
      if (a0 === 'version') { if (o.version) throw o.version; return { stdout: '27.3\n', stderr: '' }; }
      if (a0 === 'container' && a1 === 'inspect') { if (o.inspectError) throw fail(o.inspectError); if (!have.box) throw fail('Error: No such container: hub-agent-gone'); return { stdout: `${IMG}\n`, stderr: '' }; }
      if (a0 === 'rm') { have.box = false; return { stdout: '', stderr: '' }; }
      if (a0 === 'volume' && a1 === 'rm') { have.vol = false; vs.vols.delete(args[2]); return { stdout: '', stderr: '' }; }
      if (a0 === 'run') {
        const host = args.find(x => x.endsWith(':/bundle')).slice(0, -':/bundle'.length);
        fs.writeFileSync(path.join(host, path.basename(args[args.indexOf('-cf') + 1])), 'TAR');
        if (o.tarFails && o.tarFails-- > 0) throw fail('tar: ./.cache/locked: Cannot open: Permission denied');
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    sb = createSandbox({ docker, dataDir: dataDirOf(), wrapperDir: wrappers, uid: 1000, gid: 1000, image: 'agent-hub-sandbox:test', log: () => {} });
    return { sb, calls, have };
  };
  const gone = { name: 'gone', model: 'claude-sdk/x' };
  // an agent made since boxes carry an id has a box of its own; an older one keeps the name-only box
  assert.strictEqual(rigged().sb.containerName({ name: 'gone', box: '0a1b2c3d4e5f' }), 'hub-agent-gone-0a1b2c3d4e5f');
  assert.strictEqual(rigged().sb.containerName({ name: 'gone', box: '../x' }), 'hub-agent-gone', 'an id that is not one is ignored');
  const r1 = rigged();
  assert.deepStrictEqual(await r1.sb.retire(gone, into, { boxed: true }), { result: 'removed; home kept as box-home.tar' });
  assert.ok(r1.calls.some(c => c.join(' ') === 'rm -f hub-agent-gone'));
  const tar = r1.calls.find(c => c[0] === 'run');
  for (const want of ['--network none', '--read-only', '--cap-drop ALL', '--user 1000:1000', `-v ${await labelledHomeOf(r1.sb, gone)}:/box-home:ro`, `-v ${into}:/bundle`, `--entrypoint tar ${IMG} `,
    '--exclude ./.claude/.credentials.json', '--exclude ./.codex/auth.json']) assert.ok(tar.join(' ').includes(want), want);
  assert.ok(!tar.includes('--ignore-failed-read'), 'a file the copy can\'t read fails it');
  assert.deepStrictEqual(fs.readdirSync(into), ['box-home.tar'], 'kept under its own name, no temporary file left');
  const labelled = await labelledHomeOf(r1.sb, gone);   // the home is the labelled volume (the older hub-agent-gone-home was never mounted by this box)
  assert.ok(r1.calls.some(c => c.join(' ') === `volume rm ${labelled}`));
  assert.deepStrictEqual(await r1.sb.retire(gone, into, { boxed: true }), { result: 'none' }, 'again: nothing left to do');
  // A home already kept is never replaced.
  const r2 = rigged({ box: false });
  await r2.sb.retire(gone, into, {});
  assert.deepStrictEqual(fs.readdirSync(into).sort(), ['box-home-2.tar', 'box-home.tar']);
  // No Docker installed: there can be no box.
  assert.deepStrictEqual(await rigged({ version: fail0('spawn docker ENOENT', 'ENOENT') }).sb.retire(gone, into, { boxed: true }), { result: 'no Docker here' });
  // Docker not answering, or not usable by this account (that can change back): only an agent known to have had no box is done.
  for (const down of [fail0('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'), fail0('permission denied while trying to connect to the Docker daemon socket')]) {
    assert.deepStrictEqual(await rigged({ version: down }).sb.retire(gone, into, { boxed: false }), { result: 'Docker not answering; the agent had no box' });
    for (const boxed of [true, null]) await assert.rejects(rigged({ version: down }).sb.retire(gone, into, { boxed }), /^Error: Docker is not answering \((Cannot connect|permission denied)/);
  }
  // Any other failure to look is not "no box".
  await assert.rejects(rigged({ inspectError: 'context deadline exceeded' }).sb.retire(gone, into, {}), /context deadline exceeded/);
  // The copy of the home folder fails (a file it can't read): the volume stays for the next try, no part-copy is left,
  // and the next try still copies with the box's own image although the box itself is gone.
  const into3 = path.join(dir, 'bundle3'); fs.mkdirSync(into3);
  const r3 = rigged({ tarFails: 1 });
  await assert.rejects(r3.sb.retire(gone, into3, {}), /Permission denied/);
  assert.deepStrictEqual([r3.have.box, r3.have.vol], [false, true]);
  assert.deepStrictEqual(fs.readdirSync(into3), ['.box-home-volume', '.box-image']);   // the home the box used is noted too, for the next try (its box is gone)
  assert.deepStrictEqual(await r3.sb.retire(gone, into3, {}), { result: 'removed; home kept as box-home.tar' });
  assert.ok(r3.calls.filter(c => c[0] === 'run').every(c => c.includes(IMG)));
  assert.strictEqual(r3.have.vol, false);
  assert.deepStrictEqual(fs.readdirSync(into3), ['box-home.tar']);
  fs.rmSync(dir, { recursive: true, force: true });
});
const IMG = `sha256:${'ab'.repeat(32)}`;
function fail0(msg, code) { return Object.assign(new Error(msg), { stderr: msg, ...(code ? { code } : {}) }); }

test('a stopped box made for other folders is made again instead of started (a renamed agent, folders changed while a removal failed)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-remake-'));
  const ws = (a) => path.join(dir, 'workspaces', a.name);
  const boxes = {};   // name -> { status, binds }
  const calls = [];
  const madeLabels = {};   // name -> the labels of the create the stand-in saw
  const vs = volumeStandIn(() => labelledHomeOf(sb, agent));
  const docker = async (args) => {
    calls.push(args.join(' '));
    const name = args[args.length - 1];
    const vAnswer = await vs.answer(args); if (vAnswer) return vAnswer;
    if (isImageId(args)) return { stdout: IMG_ID + '\n', stderr: '' };
    if (args[0] === 'image') return { stdout: '', stderr: '' };
    if (isLabelsAsk(args)) { if (!boxes[name]) throw noBox(name); return { stdout: name + ' ' + JSON.stringify(madeLabels[name] || (await sb.labelsFor(agent)).labels), stderr: '' }; }   // a box seeded by the test was made before, with today's settings
    if (args[0] === 'inspect' && String(args[2]).includes('.Mounts')) { if (!boxes[name]) throw new Error('No such object'); return { stdout: boxes[name].binds.map(b => `${b}\n`).join(''), stderr: '' }; }
    if (args[0] === 'inspect' && args.includes('{{.HostConfig.Init}}')) { if (!boxes[name]) throw new Error('No such object'); return { stdout: `${boxes[name].init}\n`, stderr: '' }; }
    if (args[0] === 'inspect') { if (!boxes[name]) throw new Error('No such object'); return { stdout: `${boxes[name].status}\n`, stderr: '' }; }
    if (args[0] === 'rm') {
      const n = args[args.length - 1];
      if (!args.includes('-f') && boxes[n] && (boxes[n].status === 'running' || boxes[n].status === 'paused')) throw new Error('You cannot remove a running container');
      delete boxes[n]; delete madeLabels[n]; return { stdout: '', stderr: '' };
    }
    if (args[0] === 'create') { madeLabels[args[args.indexOf('--name') + 1]] = labelsIn(args); const binds = []; for (let i = 0; i < args.length; i++) if (args[i] === '-v' && args[i + 1].startsWith('/')) binds.push(args[i + 1].split(':')[0]); boxes[args[args.indexOf('--name') + 1]] = { status: 'created', binds, init: args.includes('--init') }; return { stdout: 'id\n', stderr: '' }; }
    if (args[0] === 'start') { boxes[name].status = 'running'; return { stdout: '', stderr: '' }; }
    return { stdout: '', stderr: '' };
  };
  const sb = createSandbox({ docker, dataDir: dataDirOf(), wrapperDir: path.join(dir, 'w'), uid: 1000, gid: 1000, image: 'agent-hub-sandbox:test', log: () => {}, workspaceFor: ws, rootsFor: () => [] });
  const agent = { name: 'newname', box: 'eeeeeeeeeeee', model: 'claude-sdk/x' };
  fs.mkdirSync(ws(agent), { recursive: true });
  // a stopped box of this agent made for other folders (its Files folder appeared, or a removal failed)
  boxes['hub-agent-newname-eeeeeeeeeeee'] = { status: 'exited', binds: [path.join(dir, 'workspaces', 'oldname')] };
  assert.strictEqual(await sb.ensure(agent), 'hub-agent-newname-eeeeeeeeeeee');
  assert.deepStrictEqual(boxes['hub-agent-newname-eeeeeeeeeeee'], { status: 'running', binds: sb.mountsFor(agent), init: true }, 'made again with the new folders');
  assert.ok(calls.includes('rm hub-agent-newname-eeeeeeeeeeee'));
  // stopped with the right folders: simply started again, nothing made
  boxes['hub-agent-newname-eeeeeeeeeeee'].status = 'exited';
  const before = calls.length;
  await sb.ensure(agent);
  assert.deepStrictEqual(calls.slice(before).filter(c => /^(rm|create|start) /.test(c)), ['start hub-agent-newname-eeeeeeeeeeee']);
  // stopped with the right folders but made without an init process: made again
  boxes['hub-agent-newname-eeeeeeeeeeee'] = { status: 'exited', binds: sb.mountsFor(agent), init: false };
  const b2 = calls.length;
  await sb.ensure(agent);
  const after = calls.slice(b2).filter(c => /^(rm|create|start) /.test(c)).map(c => c.split(' ').slice(0, 2).join(' '));
  assert.deepStrictEqual(after, ['rm hub-agent-newname-eeeeeeeeeeee', 'create --name', 'start hub-agent-newname-eeeeeeeeeeee']);
  assert.deepStrictEqual(boxes['hub-agent-newname-eeeeeeeeeeee'], { status: 'running', binds: sb.mountsFor(agent), init: true });
  // a running box is never made again under a turn's feet
  boxes['hub-agent-newname-eeeeeeeeeeee'] = { status: 'running', binds: ['/somewhere/else'] };
  const n = calls.length;
  await sb.ensure(agent);
  assert.ok(!calls.slice(n).some(c => /^(rm|create) /.test(c)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('retire: when the box\'s own image was pruned after it was noted, the home folder is copied with the current one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-retire2-'));
  const into = path.join(dir, 'bundle'); fs.mkdirSync(into);
  fs.writeFileSync(path.join(into, '.box-image'), IMG);   // noted by an earlier try that removed the box
  const runs = [];
  let vol = true, sb, seeded = false;
  const vs = volumeStandIn(() => labelledHomeOf(sb, { name: 'gone' }));
  const docker = async (args) => {
    if (!seeded) { seeded = true; vs.vols.set(await labelledHomeOf(sb, { name: 'gone' }), await oursOf(sb, { name: 'gone' })); }   // the agent's home: this install's labelled volume
    const vAnswer = await vs.answer(args); if (vAnswer) return vAnswer;
    if (isImageId(args)) return { stdout: IMG_ID + '\n', stderr: '' };
    if (args[0] === 'version') return { stdout: '27\n', stderr: '' };
    if (isLabelsAsk(args)) throw noBox(args[5]);
    if (args[0] === 'container') throw Object.assign(new Error('No such container'), { stderr: 'Error: No such container: hub-agent-gone' });
    if (args[0] === 'volume' && args[1] === 'rm') { vol = false; vs.vols.delete(args[2]); return { stdout: '', stderr: '' }; }
    if (args[0] === 'run') {
      const from = args[args.indexOf('--entrypoint') + 2];
      runs.push(from);
      const host = args.find(x => x.endsWith(':/bundle')).slice(0, -':/bundle'.length);
      if (from === IMG) throw Object.assign(new Error('docker: Error response from daemon: No such image: ' + IMG), { stderr: 'Unable to find image' });
      fs.writeFileSync(path.join(host, path.basename(args[args.indexOf('-cf') + 1])), 'TAR');
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  sb = createSandbox({ docker, dataDir: dataDirOf(), wrapperDir: path.join(dir, 'w'), uid: 1000, gid: 1000, image: 'agent-hub-sandbox:test', log: () => {} });
  assert.deepStrictEqual(await sb.retire({ name: 'gone' }, into, {}), { result: 'removed; home kept as box-home.tar' });
  assert.deepStrictEqual(runs, [IMG, 'agent-hub-sandbox:test']);
  assert.deepStrictEqual(fs.readdirSync(into), ['box-home.tar']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a box being removed is waited for: an agent renamed away and straight back never has its new box removed by the first clean-up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-pending-'));
  const ws = (a) => path.join(dir, 'workspaces', a.name);
  const order = [];
  let exists = true, releaseRm;
  const rmGate = new Promise(r => { releaseRm = r; });
  const vs = volumeStandIn(() => labelledHomeOf(sb, alpha));
  const docker = async (args) => {
    const name = args[args.length - 1];
    const vAnswer = await vs.answer(args); if (vAnswer) return vAnswer;
    if (isImageId(args)) return { stdout: IMG_ID + '\n', stderr: '' };
    if (args[0] === 'image') return { stdout: '', stderr: '' };
    if (isLabelsAsk(args)) { if (!exists) throw noBox(name); return { stdout: name + ' ' + JSON.stringify((await sb.labelsFor(alpha)).labels), stderr: '' }; }
    if (args[0] === 'stop') { order.push('stop'); return { stdout: '', stderr: '' }; }
    if (args[0] === 'rm') { await rmGate; exists = false; order.push('rm'); return { stdout: '', stderr: '' }; }
    if (args[0] === 'inspect') { if (!exists) throw new Error('No such object'); return { stdout: 'running\n', stderr: '' }; }
    if (args[0] === 'create') { order.push('create'); exists = true; return { stdout: 'id\n', stderr: '' }; }
    if (args[0] === 'start') { order.push('start'); return { stdout: '', stderr: '' }; }
    return { stdout: '', stderr: '' };
  };
  const sb = createSandbox({ docker, dataDir: dataDirOf(), wrapperDir: path.join(dir, 'w'), uid: 1000, gid: 1000, image: 'agent-hub-sandbox:test', log: () => {}, workspaceFor: ws, rootsFor: () => [] });
  const alpha = { name: 'alpha', box: 'f0f0f0f0f0f0', model: 'claude-sdk/x' };
  fs.mkdirSync(ws(alpha), { recursive: true });
  const removal = sb.remove(alpha);            // alpha -> beta: the old box's clean-up, still on its way
  const turn = sb.ensure(alpha);               // beta -> alpha, and a turn at once
  await new Promise(r => setTimeout(r, 20));
  assert.deepStrictEqual(order, ['stop'], 'the turn waits while the removal is under way');
  releaseRm();
  await removal;
  assert.strictEqual(await turn, 'hub-agent-alpha-f0f0f0f0f0f0');
  assert.deepStrictEqual(order, ['stop', 'rm', 'create', 'start'], 'a fresh box, made after the removal, not removed by it');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('retire: a box of the same agent under an earlier name still holding the home folder goes too; a home already copied is not copied again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-retire3-'));
  const into = path.join(dir, 'bundle'); fs.mkdirSync(into);
  const calls = [];
  let volInUse = true, failRm = 1;
  const vs = volumeStandIn(() => labelledHomeOf(sb, gone));   // the earlier-name box was made before, with today's settings: on the labelled home
  let seeded = false;
  const docker = async (args) => {
    calls.push(args.join(' '));
    if (!seeded) { seeded = true; vs.vols.set(await labelledHomeOf(sb, gone), await oursOf(sb, gone)); }   // the agent's home: this install's labelled volume
    const vAnswer = await vs.answer(args); if (vAnswer) return vAnswer;
    if (isImageId(args)) return { stdout: IMG_ID + '\n', stderr: '' };
    if (isLabelsAsk(args)) {   // only the earlier-name box exists (until it is removed): made before, with today's settings
      if (args[5] !== 'hub-agent-oldname-f1f1f1f1f1f1' || !volInUse) throw noBox(args[5]);
      return { stdout: args[5] + ' ' + JSON.stringify((await sb.labelsFor(gone)).labels), stderr: '' };
    }
    if (args[0] === 'version') return { stdout: '27\n', stderr: '' };
    if (args[0] === 'container') throw Object.assign(new Error('No such container'), { stderr: 'Error: No such container' });
    if (args[0] === 'ps') return { stdout: volInUse ? 'hub-agent-oldname-f1f1f1f1f1f1\n' : '', stderr: '' };
    if (args[0] === 'rm') { volInUse = false; return { stdout: '', stderr: '' }; }
    if (args[0] === 'volume' && args[1] === 'rm') { if (failRm-- > 0) throw Object.assign(new Error('daemon busy'), { stderr: 'Error response from daemon: try again' }); return { stdout: '', stderr: '' }; }
    if (args[0] === 'run') { const host = args.find(x => x.endsWith(':/bundle')).slice(0, -':/bundle'.length); fs.writeFileSync(path.join(host, path.basename(args[args.indexOf('-cf') + 1])), 'TAR'); return { stdout: '', stderr: '' }; }
    return { stdout: '', stderr: '' };
  };
  const sb = createSandbox({ docker, dataDir: dataDirOf(), wrapperDir: path.join(dir, 'w'), uid: 1000, gid: 1000, image: 'agent-hub-sandbox:test', log: () => {} });
  const gone = { name: 'newname', box: 'f1f1f1f1f1f1' };
  await assert.rejects(sb.retire(gone, into, {}), /daemon busy/);
  assert.ok(calls.includes('rm -f hub-agent-oldname-f1f1f1f1f1f1'), 'the earlier-name box using the volume was removed');
  assert.deepStrictEqual(fs.readdirSync(into).sort(), ['.box-home-copied', 'box-home.tar']);
  assert.deepStrictEqual(await sb.retire(gone, into, {}), { result: 'removed; home kept as box-home.tar' });
  assert.strictEqual(calls.filter(c => c.startsWith('run ')).length, 1, 'copied once');
  assert.deepStrictEqual(fs.readdirSync(into), ['box-home.tar']);
  assert.ok(calls.indexOf('rm -f hub-agent-oldname-f1f1f1f1f1f1') < calls.findIndex(c => c.startsWith('run ')), 'the earlier-name box went before the copy');
  // a marker whose tar is no longer there counts for nothing: the home is copied again before the volume goes
  const into2 = path.join(dir, 'bundle2'); fs.mkdirSync(into2);
  fs.writeFileSync(path.join(into2, '.box-home-copied'), 'box-home.tar');
  failRm = 0;
  await sb.retire(gone, into2, {});
  assert.deepStrictEqual(fs.readdirSync(into2), ['box-home.tar']);
  fs.rmSync(dir, { recursive: true, force: true });
});
