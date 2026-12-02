'use strict';
process.env.MMNET_ALLOW_LOOPBACK_INVITE = '1'; // these tests pair over 127.0.0.x (the product refuses loopback invites)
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
async function twoConnected(extra = {}, { evented = false } = {}) {
  const dir = freshDir();
  const keys = createKeys({ dataDir: dir });
  const ids = ['lk-aaaaaaaa', 'lk-bbbbbbbb'];
  const links = fakeLinks(ids.map((id, i) => ({ id, name: `L${i}`, kind: 'device', role: 'listener', state: 'active' })));
  if (evented) {   // a link store that announces its changes, as lib/net/links.js does
    const ee = new (require('node:events').EventEmitter)();
    links.on = (e, f) => ee.on(e, f);
    links.off = (e, f) => ee.off(e, f);
    links.removeListener = (e, f) => ee.removeListener(e, f);
    links.emit = (e, v) => ee.emit(e, v);
  }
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

for (const state of ['paused', 'needs-confirm', 'flagged', 'pairing', 'removed', 'ended-by-peer']) {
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

// ---------------- the peer removed the link while connected ----------------

const frameLib = lib('frame');
function msgFakes() {
  const calls = { stop: [], changed: [], roster: [] };
  const tasks = { init() {}, stopLink(id, why) { calls.stop.push([id, why]); return 0; } };
  const messenger = { start() {}, stop() {}, activate() {}, onLinkChanged(id, o) { calls.changed.push([id, o]); }, refreshRoster(id) { calls.roster.push(id); } };
  const linkTools = { configure() {}, bind() {}, unbind() {}, deliver: async () => ({}) };
  return { calls, extra: { tasks, createMessenger: () => messenger, linkTools, shares: {} } };
}

test('a peer CLOSE "removed" on a live link: it becomes ended-by-peer, pending work stops, the messenger is told, nothing is deleted', async () => {
  const f = msgFakes();
  const w = await twoConnected(f.extra);
  const [a, b] = w.ids;
  w.peers[a].out.sock.write(frameLib.encode(frameLib.T.CLOSE, { reason: 'removed' }));
  assert.ok(await H.until(() => w.links.get(a).state === 'ended-by-peer', 3000), 'ended-by-peer');
  assert.deepStrictEqual(f.calls.stop, [[a, 'link_removed']]);
  assert.ok(f.calls.changed.some(([id]) => id === a), 'the messenger was told');
  assert.ok(await H.until(() => w.n.connections.get(a) === null, 3000));
  assert.strictEqual(w.links.get(b).state, 'active', 'the other link is untouched');
  assert.ok(w.n.connections.get(b));
  assert.ok(w.keys.pin(a), 'the pin stays');
  assert.ok(fs.existsSync(path.join(w.dir, 'net', 'keys', a)), 'the keys stay');
  assert.ok(w.links.get(a), 'the link record stays');
  await w.n.stop();
});

test('after peerRemoved on every link nothing listens any more', async () => {
  const f = msgFakes();
  const w = await twoConnected(f.extra);
  for (const id of w.ids) w.n.connections.emit('peerRemoved', id, null);
  assert.ok(await H.until(() => w.n.status().listening.length === 0, 3000), 'the listener is stopped');
  for (const id of w.ids) assert.strictEqual(w.links.get(id).state, 'ended-by-peer');
  await w.n.stop();
});

for (const state of ['paused', 'needs-confirm', 'flagged', 'removed', 'ended-by-peer', 'pairing']) {
  test(`peerRemoved on a link that is ${state} changes nothing`, async () => {
    const f = msgFakes();
    const dir = freshDir();
    const links = fakeLinks([{ id: 'lk-statelnk', name: 'S', kind: 'device', role: 'listener', state }]);
    const updates = [];
    const upd = links.update;
    links.update = (id, p) => { updates.push([id, p]); return upd(id, p); };
    const lines = [];
    const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links, log: (m) => lines.push(String(m)), ...f.extra });
    n.connections.emit('peerRemoved', 'lk-statelnk', null);
    n.connections.emit('peerRemoved', 'lk-unknown1', null);
    assert.strictEqual(links.get('lk-statelnk').state, state);
    assert.deepStrictEqual(updates, []);
    assert.deepStrictEqual(f.calls.stop, []);
    assert.deepStrictEqual(f.calls.changed, []);
    assert.ok(lines.filter((l) => /removed by the peer/.test(l)).length >= 1, 'one line is logged');
    await n.stop();
  });
}

test('a second peerRemoved for the same link is a no-op', async () => {
  const f = msgFakes();
  const dir = freshDir();
  const links = fakeLinks([{ id: 'lk-dupelink', name: 'D', kind: 'device', role: 'listener', state: 'active' }]);
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links, ...f.extra });
  n.connections.emit('peerRemoved', 'lk-dupelink', null);
  n.connections.emit('peerRemoved', 'lk-dupelink', null);
  assert.strictEqual(links.get('lk-dupelink').state, 'ended-by-peer');
  assert.deepStrictEqual(f.calls.stop, [['lk-dupelink', 'link_removed']], 'stopLink once only');
  await n.stop();
});

test('peerRemoved: stopLink is called once even when the event comes twice', async () => {
  const f = msgFakes();
  const w = await twoConnected(f.extra);
  const [a] = w.ids;
  w.n.connections.emit('peerRemoved', a, null);
  w.n.connections.emit('peerRemoved', a, null);
  assert.deepStrictEqual(f.calls.stop, [[a, 'link_removed']]);
  assert.strictEqual(f.calls.changed.filter(([id]) => id === a).length, 1);
  await w.n.stop();
});

test('peerRemoved with a link store that cannot be written (a full disk): work stops and nothing is admitted at once; the state is saved by the retry', async () => {
  // Protects: the remover destroys its keys right after the notice, so it never comes again. Breaks if a failed write leaves the link
  // active with its work running, or if the write is never tried again.
  const f = msgFakes();
  const dir = freshDir();
  const links = fakeLinks([{ id: 'lk-throwlnk', name: 'T', kind: 'device', role: 'listener', state: 'active' }]);
  const realUpdate = links.update;
  let failing = 2;
  links.update = (id, p) => { if (p && p.state && failing > 0) { failing--; throw Object.assign(new Error('disk'), { code: 'ENOSPC' }); } return realUpdate(id, p); };
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links, endedRetryMs: 50, ...f.extra });
  let held = null;
  const origHold = n.connections.hold;
  n.connections.hold = (id) => { held = id; return origHold(id); };
  n.connections.emit('peerRemoved', 'lk-throwlnk', null);
  assert.deepStrictEqual(f.calls.stop, [['lk-throwlnk', 'link_removed']], 'work stops before the state is saved');
  assert.strictEqual(held, 'lk-throwlnk', 'nothing is admitted for the link while its state is not saved');
  assert.strictEqual(links.get('lk-throwlnk').state, 'active', 'first write failed');
  n.connections.emit('peerRemoved', 'lk-throwlnk', null);   // a duplicate while retrying changes nothing
  assert.strictEqual(f.calls.stop.length, 1);
  assert.ok(await H.until(() => links.get('lk-throwlnk').state === 'ended-by-peer', 3000), 'the retry saves ended-by-peer');
  await n.stop();
});

function liveFake(order, flushed) {
  return {
    linkId: 'lk-aaaaaaaa',
    closeFlushed: async (reason, ms) => { order.push(['closeFlushed', reason, ms]); if (flushed instanceof Error) throw flushed; return flushed; },
    close: (reason) => order.push(['close', reason]),
  };
}

for (const [name, flushed] of [['written', true], ['not written (false)', false], ['throws', new Error('boom')]]) {
  test(`removeLinkCore with a live conn: closeFlushed('removed', 2000) runs before keys.dropLink (${name}), and the keys are dropped`, async () => {
    const w = await twoConnected();
    const [a] = w.ids;
    const order = [];
    const realDrop = w.keys.dropLink.bind(w.keys);
    w.keys.dropLink = (id) => { order.push(['dropLink', id]); return realDrop(id); };
    const fake = liveFake(order, flushed);
    const realGet = w.n.connections.get;
    w.n.connections.get = (id) => (id === a ? fake : realGet(id));
    assert.strictEqual(await w.n.removeLinkCore(a), true);
    assert.deepStrictEqual(order[0], ['closeFlushed', 'removed', 2000]);
    assert.deepStrictEqual(order[order.length - 1], ['dropLink', a]);
    assert.strictEqual(w.keys.pin(a), null, 'the pin is gone');
    assert.ok(!fs.existsSync(path.join(w.dir, 'net', 'keys', a)));
    w.n.connections.get = realGet;
    await w.n.stop();
  });
}

test('removeLinkCore with no live conn sends nothing and drops the keys', async () => {
  const w = await twoConnected();
  const [a] = w.ids;
  w.n.connections.get = () => null;
  assert.strictEqual(await w.n.removeLinkCore(a), true);
  assert.strictEqual(w.keys.pin(a), null);
  await w.n.stop();
});

test('a new live connection records lastConnectedAt on its link (a number); a failing update is only logged', async () => {
  const before = Date.now();
  const w = await twoConnected();
  for (const id of w.ids) {
    const t = w.links.get(id).lastConnectedAt;
    assert.ok(Number.isFinite(t) && t >= before - 5, `lastConnectedAt ${t}`);
  }
  await w.n.stop();
  // a throwing update does not break the connection
  const lines = [];
  const dir = freshDir();
  const links = fakeLinks([{ id: 'lk-lastlink', name: 'L', kind: 'device', role: 'listener', state: 'active' }]);
  links.update = () => { throw new Error('nope'); };
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links, log: (m) => lines.push(String(m)) });
  assert.doesNotThrow(() => n.connections.emit('connection', { linkId: 'lk-lastlink', peerName: '' }));
  assert.ok(lines.some((l) => /lastConnectedAt not saved/.test(l)));
  await n.stop();
});

test('a live connection that closes records lastConnectedAt again (the last moment the link was connected): once per live connection, never for one that never went live, the other side\'s removal, or a link that is gone, removed or ended; a failing write is only logged', async () => {
  let clock = 1000;
  const lines = [];
  const links = fakeLinks([
    { id: 'lk-closeaaaa', name: 'A', kind: 'install', role: 'listener', state: 'active' },
    { id: 'lk-closebbbb', name: 'B', kind: 'install', role: 'listener', state: 'active' },
  ]);
  const writes = [];
  const realUpdate = links.update;
  links.update = (id, p) => { writes.push([id, p.lastConnectedAt]); return realUpdate(id, p); };
  const n = createNet({ dataDir: freshDir(), getSettings: () => LISTEN, isOn: () => true, links, now: () => clock, log: (m) => lines.push(String(m)) });
  const M = n.connections;
  const c1 = { linkId: 'lk-closeaaaa', peerName: '' };
  M.emit('connection', c1);
  assert.strictEqual(links.get('lk-closeaaaa').lastConnectedAt, 1000);
  clock = 5000;
  M.emit('closed', c1, 'idle');
  assert.strictEqual(links.get('lk-closeaaaa').lastConnectedAt, 5000, 'the close is the last connected moment');
  writes.length = 0;
  clock = 6000;
  M.emit('closed', c1, 'idle');
  assert.deepStrictEqual(writes, [], 'once per connection');
  M.emit('closed', { linkId: 'lk-closeaaaa' }, 'internal');
  assert.deepStrictEqual(writes, [], 'a connection that never went live writes nothing');
  // a replaced connection: each live one is stamped once when it closes
  const r1 = { linkId: 'lk-closeaaaa', peerName: '' }; const r2 = { linkId: 'lk-closeaaaa', peerName: '' };
  M.emit('connection', r1); M.emit('connection', r2);
  writes.length = 0;
  clock = 7000; M.emit('closed', r1, 'replaced');
  clock = 8000; M.emit('closed', r2, 'idle');
  assert.deepStrictEqual(writes, [['lk-closeaaaa', 7000], ['lk-closeaaaa', 8000]]);
  // the other side's removal: no write (that link turns ended-by-peer)
  const p = { linkId: 'lk-closebbbb', peerName: '' };
  M.emit('connection', p); writes.length = 0;
  M.emit('closed', p, 'removed');
  assert.deepStrictEqual(writes, []);
  // a link removed here, or ended by the other side, or gone: nothing is written or brought back
  for (const state of ['removed', 'ended-by-peer']) {
    const c = { linkId: 'lk-closebbbb', peerName: '' };
    M.emit('connection', c);
    realUpdate('lk-closebbbb', { state });
    writes.length = 0;
    M.emit('closed', c, 'link_state');
    assert.deepStrictEqual(writes, [], state);
    assert.strictEqual(links.get('lk-closebbbb').state, state);
    realUpdate('lk-closebbbb', { state: 'active' });
  }
  const g = { linkId: 'lk-closebbbb', peerName: '' };
  M.emit('connection', g);
  links.remove('lk-closebbbb'); writes.length = 0;
  M.emit('closed', g, 'link_state');
  assert.deepStrictEqual(writes, []);
  assert.strictEqual(links.get('lk-closebbbb'), null, 'not brought back');
  // a throwing write is only logged
  const t = { linkId: 'lk-closeaaaa', peerName: '' };
  M.emit('connection', t);
  links.update = () => { throw new Error('nope'); };
  assert.doesNotThrow(() => M.emit('closed', t, 'idle'));
  assert.ok(lines.some((l) => /lastConnectedAt not saved at close/.test(l)));
  await n.stop();
});

test('decision 41, the real order: the record turns removed and the change reaches the message layer first, which closes its session (link_state); the peer still reads CLOSE "removed", and the removal step waits for that write before the keys go', async () => {
  // Protects: on the real removal path (shares.removeLink announces the change before the removal steps run) the message layer closes
  // its session, and with it the core connection, with 'link_state'. Breaks if the core does not close with 'removed' first.
  const box = {};
  const messenger = {
    start() {}, stop() {}, activate() {}, refreshRoster() {},
    // as lib/net/msg/session.js close(): the session's own close reason goes to conn.close
    onLinkChanged(id) { const c = box.n && box.n.connections.get(id); if (c) c.close('link_state'); },
  };
  const tasks = { init() {}, stopLink() { return 0; } };
  const w = await twoConnected({ createMessenger: () => messenger, tasks, linkTools: { configure() {}, bind() {}, unbind() {}, deliver: async () => ({}) } }, { evented: true });
  box.n = w.n;
  try { await raceBody(w); } finally { await w.n.stop(); for (const id of w.ids) { try { w.peers[id].out.sock.destroy(); } catch { /* gone */ } } }
});
async function raceBody(w) {
  const [a, b] = w.ids;
  const got = [];
  const dec = frameLib.createDecoder((f) => { if (f.type === frameLib.T.CLOSE) got.push(f.json && f.json.reason); }, () => {});
  w.peers[a].out.sock.on('data', (d) => { try { dec.push(d); } catch { /* ignore */ } });
  w.links.update(a, { state: 'removed' });
  w.links.emit('changed', { type: 'update', id: a });
  assert.ok(await H.until(() => got.length > 0, 3000), 'the peer received a CLOSE frame');
  assert.deepStrictEqual(got, ['removed'], 'the first and only CLOSE the peer reads says removed');
  assert.strictEqual(await w.n.removeLinkCore(a), true);
  assert.strictEqual(w.keys.pin(a), null, 'the keys and pin go after the write');
  assert.ok(w.n.connections.get(b), 'the other link stays connected');
}

test('peerRemoved, every part retried until done: a work stop that fails once, a pause while the save is pending, and a stop/start of the core in between; the link still ends as ended-by-peer and stays held until then', async () => {
  // Protects: the notice never comes again (the remover's keys are gone). Breaks if a failed work stop is not retried, if a pause meanwhile
  // undoes the removal (it could then be resumed), or if a stop drops the pending removal.
  const calls = { stop: [] };
  let stopFails = 1;
  const tasks = { init() {}, stopLink(id, why) { if (stopFails > 0) { stopFails--; throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }); } calls.stop.push([id, why]); return 0; } };
  const messenger = { start() {}, stop() {}, activate() {}, onLinkChanged() {}, refreshRoster() {} };
  const dir = freshDir();
  const links = fakeLinks([{ id: 'lk-retrylnk', name: 'R', kind: 'device', role: 'listener', state: 'active' }]);
  const realUpdate = links.update;
  let writeFails = 1;
  links.update = (id, p) => { if (p && p.state === 'ended-by-peer' && writeFails > 0) { writeFails--; throw Object.assign(new Error('disk'), { code: 'ENOSPC' }); } return realUpdate(id, p); };
  const n = createNet({ dataDir: dir, getSettings: () => LISTEN, isOn: () => true, links, tasks, createMessenger: () => messenger, linkTools: { configure() {}, bind() {}, unbind() {}, deliver: async () => ({}) }, endedRetryMs: 40 });
  const released = [];
  const origRelease = n.connections.release;
  n.connections.release = (id) => { released.push(id); return origRelease(id); };
  n.connections.emit('peerRemoved', 'lk-retrylnk', null);
  assert.deepStrictEqual(calls.stop, [], 'the first work stop failed');
  assert.strictEqual(links.get('lk-retrylnk').state, 'active', 'the first write failed');
  realUpdate('lk-retrylnk', { state: 'paused' });   // the owner pauses it meanwhile
  await n.stop();
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(links.get('lk-retrylnk').state, 'paused', 'nothing runs while the core is stopped');
  assert.deepStrictEqual(released, [], 'the link stays held while its removal is pending');
  await n.start();
  assert.ok(await H.until(() => links.get('lk-retrylnk').state === 'ended-by-peer', 3000), 'the pause did not undo it; the retry after start saved it');
  assert.deepStrictEqual(calls.stop, [['lk-retrylnk', 'link_removed']], 'the work stop was retried and ran once');
  assert.deepStrictEqual(released, ['lk-retrylnk'], 'released only when done');
  await n.stop();
});

test('peerRemoved with the real link store: a links file that cannot be parsed when the notice arrives (and on the first retry) is not read as "link gone"; once readable, ended-by-peer is saved', async () => {
  // Protects: shares.getLink reads an unreadable links.json as "no such link"; a removal decision taken on that would drop the notice
  // or release the hold, and the link would come back active after the remover destroyed its keys. Breaks if index.js uses a non-strict read.
  const sharesMod = lib('shares');
  const { createLinks } = lib('links');
  const dir = freshDir();
  const netDir = path.join(dir, 'net');
  fs.mkdirSync(netDir, { recursive: true });
  sharesMod.setDirForTests(netDir);
  try {
    const links = createLinks({ dataDir: dir });
    const rec = links.create({ name: 'S', kind: 'install', role: 'listener', state: 'active' });
    const file = path.join(netDir, 'links.json');
    const good = fs.readFileSync(file, 'utf8');
    const calls = { stop: [] };
    const tasks = { init() {}, stopLink(id, why) { calls.stop.push([id, why]); return 0; } };
    const messenger = { start() {}, stop() {}, activate() {}, onLinkChanged() {}, refreshRoster() {} };
    const n = createNet({ dataDir: dir, getSettings: () => ({ net: { enabled: false } }), isOn: () => false, links, tasks, createMessenger: () => messenger, endedRetryMs: 60 });
    const released = [];
    const origRelease = n.connections.release;
    n.connections.release = (id) => { released.push(id); return origRelease(id); };
    fs.writeFileSync(file, '{ not json');
    n.connections.emit('peerRemoved', rec.id, null);
    assert.deepStrictEqual(calls.stop, [[rec.id, 'link_removed']], 'acted on, not dropped as "unknown link"');
    await new Promise((r) => setTimeout(r, 150));
    assert.deepStrictEqual(released, [], 'still held while the file cannot be read');
    fs.writeFileSync(file, good);
    assert.ok(await H.until(() => { try { return links.getStrict(rec.id).state === 'ended-by-peer'; } catch { return false; } }, 3000), 'saved once readable');
    assert.deepStrictEqual(released, [rec.id]);
    await n.stop();
  } finally { sharesMod.setDirForTests(null); }
});
