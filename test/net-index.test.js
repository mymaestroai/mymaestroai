'use strict';
// lib/net/index.js: nothing listens or dials unless the switch is on and there is a reason; copied keys wait for the owner.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const tls = require('node:tls');
const path = require('node:path');
const crypto = require('node:crypto');
const lib = (n) => require(path.join(__dirname, '..', 'lib', 'net', n));
const { createNet, removeLinkCore, registerCoreRemoval } = lib('index');
const H = require('./helpers/net-w4-tls');
const { createKeys } = lib('keys');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-index-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

let counter = 0;
function freshDir() {
  const dir = path.join(root, `d${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.auth-key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return dir;
}

function fakeLinks(initial = []) {
  const m = new Map(initial.map((r) => [r.id, { userId: null, created: 1, peerName: '', addresses: [], ...r }]));
  return {
    create(o) { const rec = { userId: null, created: 1, peerName: '', addresses: [], ...o, id: o.id || `lk-${crypto.randomBytes(8).toString('hex')}`, state: o.state || 'active' }; m.set(rec.id, rec); return { ...rec }; },
    get: (id) => (m.has(id) ? { ...m.get(id) } : null),
    list: () => [...m.values()].map((r) => ({ ...r })),
    update(id, p) { const r = m.get(id); if (!r) return null; Object.assign(r, p); return { ...r }; },
    remove(id) { return m.delete(id); },
    on() {}, off() {},
  };
}

/** Counts every server that starts listening and every TLS connection that is opened, while fn runs. */
async function spying(fn) {
  const seen = { listen: 0, connect: 0 };
  const origListen = net.Server.prototype.listen;
  const origConnect = tls.connect;
  net.Server.prototype.listen = function (...a) { seen.listen++; return origListen.apply(this, a); };
  tls.connect = function (...a) { seen.connect++; return origConnect.apply(this, a); };
  try { return await fn(seen); } finally { net.Server.prototype.listen = origListen; tls.connect = origConnect; }
}

const LISTEN = { net: { enabled: true, listen: ['127.0.0.1:0'] } };
const listing = (dir) => fs.readdirSync(dir).sort();

test('switch off: start() opens no port, dials nothing and creates no file under dataDir/net', async () => {
  const dir = freshDir();
  const before = listing(dir);
  const links = fakeLinks([{ id: 'lk-aaaaaa', name: 'A', kind: 'device', role: 'listener', state: 'active' }, { id: 'lk-bbbbbb', name: 'B', kind: 'device', role: 'dialer', state: 'active', addresses: ['127.0.0.1:9'] }]);
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => false, links });
  await spying(async (seen) => {
    await n.start();
    await n.applySettings();
    assert.strictEqual(seen.listen, 0);
    assert.strictEqual(seen.connect, 0);
  });
  assert.deepStrictEqual(n.status(), { on: false });
  assert.deepStrictEqual(listing(dir), before, 'nothing was added to the data folder');
  assert.ok(!fs.existsSync(path.join(dir, 'net')));
  await assert.rejects(() => n.pairing.open({ kind: 'device', name: 'x', addresses: ['127.0.0.1:0'] }), (e) => e.code === 'off');
  await assert.rejects(() => n.pairing.redeem({ invite: 'mmnet://192.0.2.7:47414/ABCD-EFGH-JKMN' }), (e) => e.code === 'off');
  await assert.rejects(() => n.confirmLive(), (e) => e.code === 'off');
  assert.strictEqual(n.pairing.status().state, 'idle');
  await n.stop();
  assert.ok(!fs.existsSync(path.join(dir, 'net')));
  assert.deepStrictEqual(listing(dir), before);
});

test('switch on, no links and no window: no port, no dial', async () => {
  const dir = freshDir();
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links: fakeLinks() });
  await spying(async (seen) => {
    await n.start();
    assert.strictEqual(seen.listen, 0);
    assert.strictEqual(seen.connect, 0);
  });
  const st = n.status();
  assert.strictEqual(st.on, true);
  assert.strictEqual(st.binding, 'none');
  assert.deepStrictEqual(st.listening, []);
  assert.deepStrictEqual(st.connections, []);
  assert.strictEqual(st.pairing.state, 'idle');
  await n.stop();
});

test('a window opens the pairing listener only; the link listener stays off', async () => {
  const dir = freshDir();
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links: fakeLinks() });
  await n.start();
  await spying(async (seen) => {
    const w = await n.pairing.open({ kind: 'device', name: 'Phone' });
    assert.strictEqual(seen.listen, 1, 'one listener: the pairing one');
    assert.match(w.invites[0], /^mmnet:\/\/127\.0\.0\.1:\d+\//);
    assert.deepStrictEqual(n.status().listening, [], 'no link listener');
    await n.pairing.cancel();
  });
  await n.stop();
});

test('binding needs-confirm: active links become needs-confirm, nothing listens or dials, pairing is refused; confirmLive restores the ones with keys', async () => {
  const dir = freshDir();
  const keys = createKeys({ dataDir: dir });
  // a link with a key (made here, bound to this install), then the binding is made to belong to another install: a copied folder
  const pend = await keys.newPending();
  keys.adoptPending(pend.pairId, 'lk-keyed1');
  keys.setPin('lk-keyed1', { peer: 'a'.repeat(64), route: `m${'b'.repeat(32)}` });
  assert.strictEqual(keys.bindingState(), 'ok');
  fs.writeFileSync(path.join(dir, 'net', 'keys', 'binding.json'), JSON.stringify({ install: 'f'.repeat(32), home: 'e'.repeat(64) }));
  assert.strictEqual(keys.bindingState(), 'needs-confirm');

  const links = fakeLinks([
    { id: 'lk-keyed1', name: 'Keyed', kind: 'device', role: 'listener', state: 'active' },
    { id: 'lk-nokeys', name: 'No keys', kind: 'device', role: 'listener', state: 'active' },
    { id: 'lk-dialer', name: 'Dialer', kind: 'install', role: 'dialer', state: 'active', addresses: ['127.0.0.1:9'] },
    { id: 'lk-paused', name: 'Paused', kind: 'device', role: 'listener', state: 'paused' },
  ]);
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links, keys });
  await spying(async (seen) => {
    await n.start();
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(seen.listen, 0, 'nothing accepts');
    assert.strictEqual(seen.connect, 0, 'nothing dials');
    for (const id of ['lk-keyed1', 'lk-nokeys', 'lk-dialer']) assert.strictEqual(links.get(id).state, 'needs-confirm', id);
    assert.strictEqual(links.get('lk-paused').state, 'paused', 'a link in another state is left alone');
    assert.strictEqual(n.status().binding, 'needs-confirm');
    assert.deepStrictEqual(n.status().listening, []);
    await assert.rejects(() => n.pairing.open({ kind: 'device', name: 'x', addresses: ['127.0.0.1:0'] }), (e) => e.code === 'needs-confirm');
    await assert.rejects(() => n.pairing.redeem({ invite: 'mmnet://192.0.2.7:47414/ABCD-EFGH-JKMN' }), (e) => e.code === 'needs-confirm');
    await n.applySettings();
    assert.strictEqual(seen.listen, 0);
    assert.strictEqual(seen.connect, 0);
  });

  const r = await n.confirmLive();
  assert.deepStrictEqual(r.restored, ['lk-keyed1']);
  assert.strictEqual(keys.bindingState(), 'ok');
  assert.strictEqual(links.get('lk-keyed1').state, 'active');
  assert.strictEqual(links.get('lk-nokeys').state, 'needs-confirm', 'no keys: it stays waiting');
  assert.strictEqual(links.get('lk-dialer').state, 'needs-confirm');
  assert.strictEqual(links.get('lk-paused').state, 'paused');
  assert.strictEqual(keys.pin('lk-keyed1').rekeyDue, true, 'the keys are replaced on the next connection');
  // the active listener link has a reason now: the link listener runs on the chosen address
  const st = n.status();
  assert.strictEqual(st.listening.length, 1);
  assert.strictEqual(st.listening[0].address, '127.0.0.1');
  await n.stop();
  assert.deepStrictEqual(n.status().listening, []);
});

test('the switch turned off later stops the listener and the dialer', async () => {
  const dir = freshDir();
  const keys = createKeys({ dataDir: dir });
  const pend = await keys.newPending();
  keys.adoptPending(pend.pairId, 'lk-keyed2');
  keys.setPin('lk-keyed2', { peer: 'a'.repeat(64), route: `m${'c'.repeat(32)}` });
  const links = fakeLinks([{ id: 'lk-keyed2', name: 'Keyed', kind: 'device', role: 'listener', state: 'active' }]);
  let on = true;
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => on, links, keys });
  await n.start();
  assert.strictEqual(n.status().listening.length, 1);
  const port = n.status().listening[0].port;
  on = false;
  await n.applySettings();
  assert.deepStrictEqual(n.status(), { on: false });
  const open = await new Promise((resolve) => { const s = net.connect({ host: '127.0.0.1', port }); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });
  assert.strictEqual(open, false, 'the port is closed');
  on = true;
  await n.applySettings();
  assert.strictEqual(n.status().listening.length, 1, 'and comes back with the switch');
  await n.stop();
});

/** A listener-role net with two active links that each have a connected peer. */
async function twoConnected(extra = {}) {
  const dir = freshDir();
  const keys = createKeys({ dataDir: dir });
  const ids = ['lk-aaaaaaaa', 'lk-bbbbbbbb'];
  const links = fakeLinks(ids.map((id, i) => ({ id, name: `L${i}`, kind: 'device', role: 'listener', state: 'active' })));
  const peers = {};
  for (const id of ids) {
    const pend = await keys.newPending();
    keys.adoptPending(pend.pairId, id);
    const ident = H.makeIdentity(H.tmpDir('mmnet-idx-'), id);
    const route = `m${crypto.randomBytes(16).toString('hex')}`;
    keys.setPin(id, { peer: ident.fp, route });
    peers[id] = { ident, route };
  }
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links, keys, ...extra });
  await n.start();
  const port = n.status().listening[0].port;
  for (const id of ids) {
    peers[id].out = await H.rawClient({ port, servername: peers[id].route, identity: peers[id].ident, keepOpen: true });
    assert.ok(await H.until(() => n.connections.get(id), 3000), `${id} is live`);
  }
  return { dir, keys, links, n, ids, peers };
}

for (const state of ['paused', 'needs-confirm', 'flagged', 'pairing', 'removed']) {
  test(`a link that becomes ${state} loses its live connection; the other link's connection stays`, async () => {
    const w = await twoConnected();
    const [a, b] = w.ids;
    assert.deepStrictEqual(w.n.connections.list().map((c) => c.linkId).sort(), [a, b]);
    w.links.update(a, { state });
    await w.n.applySettings();
    assert.ok(await H.until(() => w.peers[a].out.sock.destroyed, 3000), 'the peer of the changed link is disconnected');
    assert.strictEqual(w.n.connections.get(a), null);
    assert.deepStrictEqual(w.n.connections.list().map((c) => c.linkId), [b]);
    assert.strictEqual(w.peers[b].out.sock.destroyed, false, 'the other connection stays');
    assert.ok(w.n.connections.get(b));
    assert.strictEqual(w.n.status().listening.length, 1, 'the listener keeps running for the other link');
    await w.n.stop();
  });
}

test('a link record that is gone loses its live connection too', async () => {
  const w = await twoConnected();
  const [a, b] = w.ids;
  w.links.remove(a);
  await w.n.applySettings();
  assert.ok(await H.until(() => w.peers[a].out.sock.destroyed, 3000));
  assert.deepStrictEqual(w.n.connections.list().map((c) => c.linkId), [b]);
  await w.n.stop();
});

test('removeLinkCore closes the live connection and erases the keys and the pin; the removal registry gets the step once', async () => {
  const w = await twoConnected();
  const [a, b] = w.ids;
  const keyFile = path.join(w.dir, 'net', 'keys', a, 'pair.pem');
  assert.ok(fs.existsSync(keyFile));
  assert.ok(w.keys.pin(a));
  await removeLinkCore(a, w.n);
  assert.ok(await H.until(() => w.peers[a].out.sock.destroyed, 3000), 'the connection is closed');
  assert.strictEqual(w.n.connections.get(a), null);
  assert.ok(!fs.existsSync(path.dirname(keyFile)), 'the key files are gone');
  assert.strictEqual(w.keys.pin(a), null, 'the pin is gone');
  assert.ok(w.n.connections.get(b), 'the other link is untouched');
  assert.ok(w.keys.pin(b));
  // the registry step
  const steps = [];
  assert.strictEqual(registerCoreRemoval(w.n, { onRemove: (name, fn) => steps.push([name, fn]) }), true);
  assert.strictEqual(steps.length, 1);
  assert.strictEqual(steps[0][0], 'connection');
  await steps[0][1](b);
  assert.ok(await H.until(() => w.peers[b].out.sock.destroyed, 3000));
  assert.strictEqual(w.keys.pin(b), null);
  assert.strictEqual(registerCoreRemoval(w.n, {}), false, 'a registry without onRemove is left alone');
  await w.n.stop();
});

test('a link port still held (a closing pairing window) is retried: the listener comes up once the port is free', async () => {
  const dir = freshDir();
  const keys = createKeys({ dataDir: dir });
  const pend = await keys.newPending();
  keys.adoptPending(pend.pairId, 'lk-retry01');
  keys.setPin('lk-retry01', { peer: 'a'.repeat(64), route: `m${'d'.repeat(32)}` });
  const links = fakeLinks([{ id: 'lk-retry01', name: 'Retry', kind: 'install', role: 'listener', state: 'active' }]);
  const holder = net.createServer();
  await new Promise((r) => holder.listen(0, '127.0.0.1', r));
  const port = holder.address().port;
  const n = createNet({ dataDir: dir, getSettings: () => ({ net: { enabled: true, listen: [`127.0.0.1:${port}`] } }), isOn: () => true, links, keys });
  await n.start();
  let st = n.status();
  assert.deepStrictEqual(st.listening, [], 'not up while the port is held');
  assert.match(st.faults.join(' '), /in use/);
  await new Promise((r) => holder.close(r));
  await n.applySettings();
  st = n.status();
  assert.deepStrictEqual(st.listening.map((l) => l.port), [port], 'up on the next pass');
  assert.deepStrictEqual(st.faults, []);
  await n.stop();
});

test('two listen targets, one held by another server: the good one stays up and is never restarted while the held one is retried on every pass', async () => {
  const dir = freshDir();
  const keys = createKeys({ dataDir: dir });
  const pend = await keys.newPending();
  keys.adoptPending(pend.pairId, 'lk-retry02');
  keys.setPin('lk-retry02', { peer: 'a'.repeat(64), route: `m${'e'.repeat(32)}` });
  const links = fakeLinks([{ id: 'lk-retry02', name: 'Retry2', kind: 'install', role: 'listener', state: 'active' }]);
  const free = net.createServer();
  await new Promise((r) => free.listen(0, '127.0.0.1', r));
  const goodPort = free.address().port;
  await new Promise((r) => free.close(r));
  const holder = net.createServer();
  await new Promise((r) => holder.listen(0, '127.0.0.2', r));
  const heldPort = holder.address().port;
  const lines = [];
  const n = createNet({ dataDir: dir, getSettings: () => ({ net: { enabled: true, listen: [`127.0.0.1:${goodPort}`, `127.0.0.2:${heldPort}`] } }), isOn: () => true, links, keys, log: (m) => lines.push(String(m)) });
  let holderOpen = true;
  try {
    await n.start();
    let st = n.status();
    assert.deepStrictEqual(st.listening.map((l) => l.port), [goodPort], 'the good one is up');
    assert.match(st.faults.join(' '), /in use/);
    // it accepts a TLS handshake
    const c = await H.rawClient({ port: goodPort, servername: `m${'e'.repeat(32)}`, identity: H.makeIdentity(root, 'idx-cli'), keepOpen: true });
    assert.ok(c.connected);
    c.sock.destroy();
    await n.applySettings();
    await n.applySettings();
    st = n.status();
    assert.deepStrictEqual(st.listening.map((l) => l.port), [goodPort], 'still only the good one, still faulted');
    assert.strictEqual(st.faults.length, 1);
    await new Promise((r) => holder.close(r)); holderOpen = false;
    await n.applySettings();
    st = n.status();
    assert.deepStrictEqual(st.listening.map((l) => l.port).sort(), [goodPort, heldPort].sort(), 'the held one is bound on the next pass');
    assert.deepStrictEqual(st.faults, []);
    assert.strictEqual(lines.filter((l) => l.includes(`listening on 127.0.0.1:${goodPort}`)).length, 1, 'the first server was started once and never again');
  } finally {
    await n.stop();
    if (holderOpen) await new Promise((r) => holder.close(r));
  }
});

test('connections.get(linkId) gives the Links page openedAt, peerName and close(); applySettings closes a paused link and brings nothing back for it', async () => {
  const { links, n, ids, peers } = await twoConnected();
  links.update(ids[0], { peerName: 'Far side' });
  const c = n.connections.get(ids[0]);
  assert.strictEqual(typeof c.openedAt, 'number');
  assert.strictEqual(c.peerName, 'Far side');
  assert.strictEqual(typeof c.close, 'function');
  assert.strictEqual(n.connections.get('lk-nothere'), null);
  links.update(ids[0], { state: 'paused' });
  await n.applySettings();
  assert.ok(await H.until(() => n.connections.get(ids[0]) === null, 3000), 'the paused link has no connection');
  assert.ok(n.connections.get(ids[1]), 'the other link keeps its connection');
  for (const id of ids) { try { peers[id].out.sock.destroy(); } catch { /* gone */ } }
  await n.stop();
});
