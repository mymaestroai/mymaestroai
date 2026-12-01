'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const lib = (n) => require(path.join(__dirname, '..', 'lib', 'net', n));
const { createLinkListener, createPairListener } = lib('listener');
const { createDialer, connectPair } = lib('dialer');
const { ALPN_PAIR } = lib('addr');
const H = require('./helpers/net-w4-tls');

const dir = H.tmpDir();
const ID = {};
const R = { a: `m${'a'.repeat(32)}`, b: `m${'b'.repeat(32)}` };

test.before(() => {
  for (const n of ['srv', 'cli', 'srvOther']) ID[n] = H.makeIdentity(dir, n);
});
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** A TCP server that accepts and holds every connection without answering; counts what it sees. */
async function holdServer() {
  const st = { count: 0, open: 0, maxOpen: 0, socks: new Set() };
  const server = net.createServer((s) => {
    st.count += 1; st.open += 1; st.maxOpen = Math.max(st.maxOpen, st.open); st.socks.add(s);
    s.on('error', () => {});
    s.resume();   // read and drop what arrives, so the end of the stream (a close by the client) is seen
    s.on('close', () => { st.open -= 1; st.socks.delete(s); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  st.port = server.address().port;
  st.close = async () => { for (const s of st.socks) s.destroy(); await new Promise((r) => server.close(r)); };
  return st;
}

const dialerWorld = (records, { binding = 'ok', pinPeer = ID.srv.fp } = {}) => {
  const keys = H.fakeKeys({ binding, links: {} });
  for (const r of records) keys.links[r.id] = { identity: ID.cli, route: R.a, peer: pinPeer };
  const links = H.fakeLinks(records);
  const manager = H.fakeManager();
  return { keys, links, manager };
};

test('R15: a link in any state but active is never dialed', async () => {
  const states = ['pairing', 'paused', 'needs-confirm', 'flagged', 'removed', 'ended-by-peer'];
  const servers = {};
  for (const st of [...states, 'active']) servers[st] = await holdServer();
  const w = dialerWorld([...states, 'active'].map((st) => ({ id: `lk_${st.replace('-', '_')}`, role: 'dialer', state: st, addresses: [`127.0.0.1:${servers[st].port}`] })));
  const d = createDialer({ ...w, backoff: { minMs: 20, maxMs: 40 }, connectTimeoutMs: 100, tickMs: 50 });
  try {
    d.start();
    assert.ok(await H.until(() => servers.active.count >= 1));
    await H.wait(300);
    for (const st of states) {
      assert.strictEqual(servers[st].count, 0, st);
      assert.strictEqual(await d.dialNow(`lk_${st.replace('-', '_')}`), false, st);
    }
    for (const st of states) assert.strictEqual(servers[st].count, 0, st);
  } finally {
    d.stop();
    for (const s of Object.values(servers)) await s.close();
  }
});

test('never dials: a listener-role link, a flagged or removed link, a link with a live conn, or a binding that is not ok', async () => {
  const servers = { listener: await holdServer(), flagged: await holdServer(), removed: await holdServer(), live: await holdServer(), good: await holdServer(), binding: await holdServer() };
  const mk = (id, role, state, st) => ({ id, role, state, addresses: [`127.0.0.1:${st.port}`] });
  const w = dialerWorld([
    mk('lk_l', 'listener', 'active', servers.listener), mk('lk_s', 'dialer', 'flagged', servers.flagged), mk('lk_r', 'dialer', 'removed', servers.removed),
    mk('lk_v', 'dialer', 'active', servers.live), mk('lk_g', 'dialer', 'active', servers.good),
  ]);
  w.manager.live.set('lk_v', { socket: null });
  const d = createDialer({ ...w, backoff: { minMs: 20, maxMs: 40 }, connectTimeoutMs: 100, tickMs: 50 });
  try {
    d.start();
    assert.ok(await H.until(() => servers.good.count >= 1));
    await H.wait(300);
    for (const k of ['listener', 'flagged', 'removed', 'live']) assert.strictEqual(servers[k].count, 0, k);
    assert.strictEqual(await d.dialNow('lk_l'), false);
    assert.strictEqual(await d.dialNow('lk_v'), false);
    assert.strictEqual(await d.dialNow('lk_unknown'), false);
    assert.strictEqual(servers.listener.count + servers.live.count, 0);
  } finally {
    d.stop();
    for (const s of Object.values(servers)) await s.close();
  }
  // binding state not ok: nothing is dialed at all, and a link that becomes ok later is picked up by the next tick
  const w2 = dialerWorld([mk('lk_b', 'dialer', 'active', servers.binding)], { binding: 'needs-confirm' });
  const servers2 = { binding: await holdServer() };
  w2.links.records[0].addresses = [`127.0.0.1:${servers2.binding.port}`];
  const d2 = createDialer({ ...w2, backoff: { minMs: 20, maxMs: 40 }, connectTimeoutMs: 100, tickMs: 50 });
  try {
    d2.start();
    await H.wait(250);
    assert.strictEqual(servers2.binding.count, 0);
    assert.strictEqual(await d2.dialNow('lk_b'), false);
    w2.keys.binding = 'ok';
    assert.ok(await H.until(() => servers2.binding.count >= 1), 'dialed once the binding is ok');
  } finally {
    d2.stop();
    await servers2.binding.close();
  }
});

test('one connection attempt at a time per link; the addresses are tried in turn; a busy dialNow does nothing', async () => {
  const a = await holdServer();
  const b = await holdServer();
  const w = dialerWorld([{ id: 'lk_1', role: 'dialer', state: 'active', addresses: [`127.0.0.1:${a.port}`, `127.0.0.1:${b.port}`] }]);
  const d = createDialer({ ...w, backoff: { minMs: 30, maxMs: 60 }, connectTimeoutMs: 120, tickMs: 40, random: () => 0.5 });
  try {
    d.start();
    assert.ok(await H.until(() => a.count >= 1));
    assert.strictEqual(b.count, 0, 'the second address waits for the first to fail');
    assert.strictEqual(await d.dialNow('lk_1'), false, 'busy: no second attempt');
    assert.ok(await H.until(() => b.count >= 1, 2000), 'then the second address');
    assert.ok(await H.until(() => a.count >= 2, 2000), 'then the round starts again after the backoff');
    assert.strictEqual(a.maxOpen, 1);
    assert.strictEqual(b.maxOpen, 1);
  } finally {
    d.stop();
    await a.close(); await b.close();
  }
});

test('backoff grows (doubling, capped) between failed rounds', async () => {
  const st = await holdServer();
  const times = [];
  const orig = st.socks;
  const server2 = net.createServer((s) => { times.push(Date.now()); s.on('error', () => {}); s.on('close', () => {}); s.destroy(); });
  await new Promise((r) => server2.listen(0, '127.0.0.1', r));
  const w = dialerWorld([{ id: 'lk_1', role: 'dialer', state: 'active', addresses: [`127.0.0.1:${server2.address().port}`] }]);
  const d = createDialer({ ...w, backoff: { minMs: 50, maxMs: 200 }, connectTimeoutMs: 500, tickMs: 5000, random: () => 0.5 });
  try {
    d.start();
    assert.ok(await H.until(() => times.length >= 5, 4000));
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    assert.ok(gaps[1] > gaps[0] * 1.3, `gaps ${gaps}`);
    assert.ok(gaps[3] < 200 + 150, `capped: ${gaps}`);
    assert.ok(gaps[3] >= 150, `grew to the cap: ${gaps}`);
  } finally {
    d.stop();
    await st.close(); void orig;
    await new Promise((r) => server2.close(r));
  }
});

test('redials with backoff when the live connection closes; stop() cancels timers and sockets', async () => {
  const keysL = H.fakeKeys({ links: { lk_a: { identity: ID.srv, route: R.a, peer: ID.cli.fp } } });
  const linksL = H.fakeLinks([{ id: 'lk_a', role: 'listener', state: 'active' }]);
  const mgrL = H.fakeManager();
  const listener = createLinkListener({ keys: keysL, links: linksL, manager: mgrL, getTargets: () => [{ host: '127.0.0.1', port: 0 }] });
  await listener.start();
  const port = listener.ports()[0].port;
  const w = dialerWorld([{ id: 'lk_x', role: 'dialer', state: 'active', addresses: [`127.0.0.1:${port}`] }]);
  const d = createDialer({ ...w, backoff: { minMs: 20, maxMs: 40 }, tickMs: 5000 });
  try {
    d.start();
    assert.ok(await H.until(() => w.manager.adopted.length === 1));
    assert.ok(await H.until(() => mgrL.adopted.length === 1));
    mgrL.adopted[0].socket.destroy();   // the far side drops it
    assert.ok(await H.until(() => w.manager.adopted.length === 2, 3000), 'redialed');
    assert.ok(await H.until(() => mgrL.adopted.length === 2));
    // stop: the sockets are closed and nothing dials again
    d.stop();
    assert.ok(await H.until(() => w.manager.adopted[1].socket.destroyed));
    await H.wait(200);
    assert.strictEqual(w.manager.adopted.length, 2);
    assert.strictEqual(mgrL.adopted.length, 2);
    d.start();   // can be started again
    assert.ok(await H.until(() => w.manager.adopted.length === 3, 3000));
  } finally {
    d.stop();
    for (const a of [...w.manager.adopted, ...mgrL.adopted]) a.socket.destroy();
    await listener.stop();
  }
});

test('stop() destroys an attempt in progress and cancels the timer', async () => {
  const st = await holdServer();
  const w = dialerWorld([{ id: 'lk_1', role: 'dialer', state: 'active', addresses: [`127.0.0.1:${st.port}`] }]);
  const d = createDialer({ ...w, backoff: { minMs: 20, maxMs: 40 }, connectTimeoutMs: 5000, tickMs: 5000 });
  try {
    d.start();
    assert.ok(await H.until(() => st.count === 1));
    d.stop();
    assert.ok(await H.until(() => st.open === 0), 'the half-open connection is closed');
    await H.wait(200);
    assert.strictEqual(st.count, 1, 'no new attempt after stop');
    assert.strictEqual(await d.dialNow('lk_1'), false, 'a stopped dialer dials nothing');
  } finally {
    d.stop();
    await st.close();
  }
});

test('a link that appears later (changed event) is dialed; one that turns flagged is left alone afterwards', async () => {
  const st = await holdServer();
  const w = dialerWorld([]);
  const d = createDialer({ ...w, backoff: { minMs: 20, maxMs: 40 }, connectTimeoutMs: 80, tickMs: 5000 });
  try {
    d.start();
    await H.wait(100);
    assert.strictEqual(st.count, 0);
    const rec = { id: 'lk_new', role: 'dialer', state: 'active', addresses: [`127.0.0.1:${st.port}`] };
    w.keys.links.lk_new = { identity: ID.cli, route: R.b, peer: ID.srv.fp };
    w.links.records.push(rec);
    w.links.emit('changed');
    assert.ok(await H.until(() => st.count >= 1));
    rec.state = 'flagged';
    w.links.emit('changed');
    await H.wait(150);
    const seen = st.count;
    await H.wait(300);
    assert.strictEqual(st.count, seen, 'no further dialing');
  } finally {
    d.stop();
    await st.close();
  }
});

test('connectPair: ALPN mmnet-pair/1 with the pending key as client certificate', async () => {
  const keysS = H.fakeKeys({ pending: { pS: ID.srv } });
  const got = [];
  const pl = createPairListener({ keys: keysS, pairId: 'pS', targets: [{ host: '127.0.0.1', port: 0 }], onSocket: (s, info) => got.push({ s, info }) });
  await pl.start();
  const port = pl.ports()[0].port;
  const keysC = H.fakeKeys({ pending: { pC: ID.cli } });
  let sock;
  try {
    sock = await connectPair({ host: '127.0.0.1', port, keys: keysC, pairId: 'pC' });
    assert.strictEqual(sock.getProtocol(), 'TLSv1.3');
    assert.strictEqual(sock.alpnProtocol, ALPN_PAIR);
    assert.strictEqual(sock.isSessionReused(), false);
    assert.ok(await H.until(() => got.length === 1));
    // the listener saw the dialer's pending key
    assert.strictEqual(H.sha(got[0].s.getPeerX509Certificate().publicKey.export({ type: 'spki', format: 'der' })), ID.cli.fp);
    // and the dialer saw the listener's pending key (the exchange pins it later)
    assert.strictEqual(H.sha(sock.getPeerX509Certificate().publicKey.export({ type: 'spki', format: 'der' })), ID.srv.fp);
    const echo = new Promise((r) => got[0].s.once('data', r));
    sock.write('hello');
    assert.strictEqual((await echo).toString(), 'hello');
  } finally {
    if (sock) sock.destroy();
    got.forEach((g) => g.s.destroy());
    await pl.stop();
  }
});

test('connectPair: rejects when the port is closed, when the ALPN is not served, and for a missing pending key', async () => {
  const closed = await holdServer();
  const p = closed.port;
  await closed.close();
  const keysC = H.fakeKeys({ pending: { pC: ID.cli } });
  await assert.rejects(connectPair({ host: '127.0.0.1', port: p, keys: keysC, pairId: 'pC', connectTimeoutMs: 1000 }));
  await assert.rejects(connectPair({ host: '127.0.0.1', port: p, keys: keysC, pairId: 'nope' }), /no pending key/);
  // a link listener does not serve the pairing ALPN
  const keysL = H.fakeKeys({ links: { lk_a: { identity: ID.srv, route: R.a, peer: ID.cli.fp } } });
  const linksL = H.fakeLinks([{ id: 'lk_a', role: 'listener', state: 'active' }]);
  const listener = createLinkListener({ keys: keysL, links: linksL, manager: H.fakeManager(), getTargets: () => [{ host: '127.0.0.1', port: 0 }] });
  await listener.start();
  try {
    await assert.rejects(connectPair({ host: '127.0.0.1', port: listener.ports()[0].port, keys: keysC, pairId: 'pC', connectTimeoutMs: 1000 }));
  } finally {
    await listener.stop();
  }
  // a silent server: the timeout ends it
  const quiet = await holdServer();
  try {
    await assert.rejects(connectPair({ host: '127.0.0.1', port: quiet.port, keys: keysC, pairId: 'pC', connectTimeoutMs: 150 }), { code: 'ETIMEDOUT' });
  } finally {
    await quiet.close();
  }
});
