'use strict';
// lib/net/listener.js and the dialer end to end, with real TLS on 127.0.0.1 and fakes for keys, links and the manager.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const path = require('path');
const lib = (n) => require(path.join(__dirname, '..', 'lib', 'net', n));
const { createLinkListener, createPairListener } = lib('listener');
const { createDialer } = lib('dialer');
const { ALPN_LINK, ALPN_PAIR } = lib('addr');
const H = require('./helpers/net-w4-tls');

const dir = H.tmpDir();
const ID = {};   // identities
const route = (c) => `m${c.repeat(32)}`;
const R = { a: route('a'), b: route('b'), d: route('d'), s: route('e') };

test.before(() => {
  for (const n of ['srvA', 'srvB', 'srvD', 'srvS', 'cliA', 'cliA2', 'cliB', 'cliOther']) ID[n] = H.makeIdentity(dir, n);
  ID.cliExpired = H.makeIdentity(dir, 'cliExpired', { notBefore: '20000101000000Z', notAfter: '20010101000000Z' });
  ID.cliFuture = H.makeIdentity(dir, 'cliFuture', { notBefore: '20980101000000Z', notAfter: '20990101000000Z' });
});

test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function world({ peerA = ID.cliA.fp, peerNext = ID.cliA2.fp, listenerOpts = {} } = {}) {
  const keys = H.fakeKeys({
    links: {
      lk_a: { identity: ID.srvA, route: R.a, peer: peerA, peerNext },
      lk_b: { identity: ID.srvB, route: R.b, peer: ID.cliB.fp },
      lk_d: { identity: ID.srvD, route: R.d, peer: ID.cliA.fp },
      lk_s: { identity: ID.srvS, route: R.s, peer: ID.cliA.fp },
    },
  });
  const links = H.fakeLinks([
    { id: 'lk_a', role: 'listener', state: 'active' },
    { id: 'lk_b', role: 'listener', state: 'active' },
    { id: 'lk_d', role: 'dialer', state: 'active', addresses: [] },
    { id: 'lk_s', role: 'listener', state: 'flagged' },
  ]);
  const manager = H.fakeManager();
  const listener = createLinkListener({
    keys, links, manager, getTargets: () => [{ host: '127.0.0.1', port: 0 }],
    timeouts: { handshakeMs: 600, requestMs: 600 }, ...listenerOpts,
  });
  return { keys, links, manager, listener };
}

async function withWorld(fn, opts) {
  const w = world(opts);
  await w.listener.start();
  w.port = w.listener.ports()[0].port;
  try { await fn(w); } finally { await w.listener.stop(); }
}

const refused = (out, w) => {
  assert.strictEqual(w.manager.adopted.length, 0, 'the manager was not given the socket');
  assert.strictEqual(out.data.length, 0, 'the client saw no application data');
  assert.ok(out.closed || !out.connected, 'the connection is gone');
};

test('end to end: dialer and listener connect, the manager gets the socket on both sides', async () => {
  const w = world();
  await w.listener.start();
  const port = w.listener.ports()[0].port;
  const dKeys = H.fakeKeys({ links: { lk_x: { identity: ID.cliA, route: R.a, peer: ID.srvA.fp } } });
  const dLinks = H.fakeLinks([{ id: 'lk_x', role: 'dialer', state: 'active', addresses: [`127.0.0.1:${port}`] }]);
  const dMgr = H.fakeManager();
  const dialer = createDialer({ keys: dKeys, links: dLinks, manager: dMgr, backoff: { minMs: 20, maxMs: 80 } });
  try {
    dialer.start();
    assert.ok(await H.until(() => w.manager.adopted.length === 1 && dMgr.adopted.length === 1));
    const s = w.manager.adopted[0];
    assert.deepStrictEqual({ linkId: s.linkId, role: s.role, viaNext: s.viaNext }, { linkId: 'lk_a', role: 'listener', viaNext: false });
    const c = dMgr.adopted[0];
    assert.deepStrictEqual({ linkId: c.linkId, role: c.role, viaNext: c.viaNext }, { linkId: 'lk_x', role: 'dialer', viaNext: false });
    assert.strictEqual(s.socket.getProtocol(), 'TLSv1.3');
    assert.strictEqual(s.socket.alpnProtocol, ALPN_LINK);
    // the two ends really are connected: bytes go across
    const got = new Promise((r) => s.socket.once('data', r));
    c.socket.write('ping');
    assert.strictEqual((await got).toString(), 'ping');
    // a live conn: the dialer does not dial again
    assert.strictEqual(await dialer.dialNow('lk_x'), false);
    assert.strictEqual(w.manager.adopted.length, 1);
  } finally {
    dialer.stop();
    for (const a of [...w.manager.adopted, ...dMgr.adopted]) a.socket.destroy();
    await w.listener.stop();
  }
});

test('positive: a client with the pinned key is adopted; the peerNext key gives viaNext', async () => {
  await withWorld(async (w) => {
    const a = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, keepOpen: true });
    assert.ok(a.connected);
    assert.ok(await H.until(() => w.manager.adopted.length === 1));
    assert.strictEqual(w.manager.adopted[0].viaNext, false);
    const b = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA2, keepOpen: true });
    assert.ok(b.connected);
    assert.ok(await H.until(() => w.manager.adopted.length === 2));
    assert.deepStrictEqual(w.manager.adopted.map((x) => [x.linkId, x.viaNext]), [['lk_a', false], ['lk_a', true]]);
    a.sock.destroy(); b.sock.destroy();
  });
});

test('positive: an expired and a not-yet-valid certificate still connect when the key matches the pin', async () => {
  for (const which of ['cliExpired', 'cliFuture']) {
    await withWorld(async (w) => {
      const x509 = new (require('crypto').X509Certificate)(ID[which].cert);
      assert.ok(which === 'cliExpired' ? new Date(x509.validTo) < new Date() : new Date(x509.validFrom) > new Date(), `${which} has the wrong dates`);
      const out = await H.rawClient({ port: w.port, servername: R.a, identity: ID[which], keepOpen: true });
      assert.ok(out.connected);
      assert.ok(await H.until(() => w.manager.adopted.length === 1), which);
      assert.strictEqual(w.manager.adopted[0].linkId, 'lk_a');
      out.sock.destroy();
    }, { peerA: ID[which].fp });
  }
});

test('positive: the certificate name does not matter', async () => {
  const odd = H.makeIdentity(dir, 'oddName', { cn: 'somebody else entirely' });
  await withWorld(async (w) => {
    const out = await H.rawClient({ port: w.port, servername: R.a, identity: odd, keepOpen: true });
    assert.ok(out.connected);
    assert.ok(await H.until(() => w.manager.adopted.length === 1));
    out.sock.destroy();
  }, { peerA: odd.fp });
});

test('refused: a different key than the pin', async () => {
  await withWorld(async (w) => {
    const out = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliOther });
    await H.wait(50);
    refused(out, w);
  });
});

test('refused: no client certificate at all', async () => {
  await withWorld(async (w) => {
    const out = await H.rawClient({ port: w.port, servername: R.a });
    await H.wait(50);
    refused(out, w);
  });
});

test("refused: the valid key of ANOTHER link on this listener with this link's route", async () => {
  await withWorld(async (w) => {
    const out = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliB });   // cliB is the pin of lk_b only
    await H.wait(50);
    refused(out, w);
    // and the right one for lk_b works, to show the setup is sound
    const ok = await H.rawClient({ port: w.port, servername: R.b, identity: ID.cliB, keepOpen: true });
    assert.ok(ok.connected);
    assert.ok(await H.until(() => w.manager.adopted.length === 1));
    assert.strictEqual(w.manager.adopted[0].linkId, 'lk_b');
    ok.sock.destroy();
  });
});

test('refused: unknown route, no SNI, dialer-role link, flagged link', async () => {
  await withWorld(async (w) => {
    for (const servername of [route('9'), undefined, '', R.d, R.s, 'example.org']) {
      const out = await H.rawClient({ port: w.port, servername, identity: ID.cliA });
      await H.wait(30);
      refused(out, w);
      assert.ok(!out.connected || out.closed, `servername ${servername}`);
    }
  });
});

test('refused: a removed link; and it works again when active', async () => {
  await withWorld(async (w) => {
    w.links.records.find((r) => r.id === 'lk_a').state = 'removed';
    refused(await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA }), w);
    w.links.records.find((r) => r.id === 'lk_a').state = 'active';
    const ok = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, keepOpen: true });
    assert.ok(ok.connected);
    assert.ok(await H.until(() => w.manager.adopted.length === 1));
    ok.sock.destroy();
  });
});

test('R14: two active links; the key picks the link, the route alone does not', async () => {
  await withWorld(async (w) => {
    // A's valid key with B's route: refused, adopt never called
    refused(await H.rawClient({ port: w.port, servername: R.b, identity: ID.cliA }), w);
    // B's valid key with A's route: refused too
    refused(await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliB }), w);
    // A's key with A's route: adopted for A and never for B
    const ok = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, keepOpen: true });
    assert.ok(ok.connected);
    assert.ok(await H.until(() => w.manager.adopted.length === 1));
    await H.wait(50);
    assert.deepStrictEqual(w.manager.adopted.map((x) => x.linkId), ['lk_a']);
    assert.ok(!w.manager.adopted.some((x) => x.linkId === 'lk_b'));
    ok.sock.destroy();
  });
});

test('R15: a link in any state but active is refused by the listener', async () => {
  for (const state of ['pairing', 'paused', 'needs-confirm', 'flagged', 'removed', 'ended-by-peer']) {
    await withWorld(async (w) => {
      w.links.records.find((r) => r.id === 'lk_a').state = state;
      const out = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA });
      await H.wait(30);
      refused(out, w);
      assert.ok(!out.connected || out.closed, state);
    });
  }
});

test('refused: binding state needs-confirm (and none) refuses every route', async () => {
  for (const state of ['needs-confirm', 'none']) {
    await withWorld(async (w) => {
      w.keys.binding = state;
      const out = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA });
      await H.wait(30);
      refused(out, w);
      assert.ok(!out.connected, 'the handshake itself fails (no certificate is presented)');
    });
  }
});

test('refused: a client limited to TLS 1.2 fails the handshake', async () => {
  await withWorld(async (w) => {
    const out = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, maxVersion: 'TLSv1.2' });
    assert.strictEqual(out.connected, false);
    assert.ok(out.error);
    refused(out, w);
  });
});

test('refused: a client that offers only another ALPN fails; so does one with no ALPN', async () => {
  await withWorld(async (w) => {
    for (const alpn of [['http/1.1'], ['mmnet-pair/1']]) {
      const out = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, alpn });
      assert.strictEqual(out.connected, false, JSON.stringify(alpn));
      refused(out, w);
    }
    // no ALPN at all: TLS completes (the callback is never asked) but the listener destroys the socket at once
    const none = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, alpn: [] });
    await H.wait(50);
    refused(none, w);
  });
});

test('no session resumption: a saved session is not resumed, and the pin is still checked', async () => {
  await withWorld(async (w) => {
    // 1. a good connection; the session the client saved (if the server gave one) is offered again below
    const first = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, keepOpen: true });
    assert.ok(first.connected);
    first.sock.destroy();
    let saved = first;
    if (!saved.session) {
      // no session came from the listener at all: take one from a control server that does issue tickets (same certificate)
      const control = tls.createServer({ key: ID.srvA.key, cert: ID.srvA.cert, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: false, ALPNProtocols: [ALPN_LINK] }, (s) => { s.on('error', () => {}); s.write('x'); });
      await new Promise((r) => control.listen(0, '127.0.0.1', r));
      saved = await H.rawClient({ port: control.address().port, servername: R.a, identity: ID.cliA, keepOpen: true });
      saved.sock.destroy();
      await new Promise((r) => control.close(r));
    }
    assert.ok(saved.session, 'a saved session exists to offer');
    const before = w.manager.adopted.length;
    const again = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, session: saved.session, keepOpen: true });
    assert.ok(again.connected);
    assert.strictEqual(again.reused, false, 'client side: not reused');
    assert.ok(await H.until(() => w.manager.adopted.length === before + 1));
    assert.strictEqual(w.manager.adopted[before].socket.isSessionReused(), false, 'server side: not reused');
    again.sock.destroy();
    // with a session, a wrong key is still refused
    const bad = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliOther, session: saved.session });
    await H.wait(50);
    assert.strictEqual(w.manager.adopted.length, before + 1);
    assert.strictEqual(bad.data.length, 0);
    assert.ok(bad.closed);
  });
});

test('the dialer refuses a server whose key does not match the pin', async () => {
  const w = world();
  await w.listener.start();
  const port = w.listener.ports()[0].port;
  const dKeys = H.fakeKeys({ links: { lk_x: { identity: ID.cliA, route: R.a, peer: ID.srvB.fp } } });   // pinned to the wrong server key
  const dLinks = H.fakeLinks([{ id: 'lk_x', role: 'dialer', state: 'active', addresses: [`127.0.0.1:${port}`] }]);
  const dMgr = H.fakeManager();
  const dialer = createDialer({ keys: dKeys, links: dLinks, manager: dMgr, backoff: { minMs: 20, maxMs: 40 } });
  try {
    dialer.start();
    await H.wait(400);
    assert.strictEqual(dMgr.adopted.length, 0);
    // the listener side may adopt (TLS 1.3 finishes for the server first); what matters is that the dialer's manager got nothing
  } finally {
    dialer.stop();
    for (const a of w.manager.adopted) a.socket.destroy();
    await w.listener.stop();
  }
});

test('dialer: a pin on the NEXT server key is accepted with viaNext true; the first address may fail', async () => {
  const w = world();
  await w.listener.start();
  const port = w.listener.ports()[0].port;
  const dKeys = H.fakeKeys({ links: { lk_x: { identity: ID.cliA, route: R.a, peer: ID.srvB.fp, peerNext: ID.srvA.fp } } });
  const dLinks = H.fakeLinks([{ id: 'lk_x', role: 'dialer', state: 'active', addresses: ['127.0.0.1:1', `127.0.0.1:${port}`] }]);
  const dMgr = H.fakeManager();
  const dialer = createDialer({ keys: dKeys, links: dLinks, manager: dMgr, backoff: { minMs: 20, maxMs: 40 } });
  try {
    dialer.start();
    assert.ok(await H.until(() => dMgr.adopted.length === 1));
    assert.strictEqual(dMgr.adopted[0].viaNext, true);
  } finally {
    dialer.stop();
    for (const a of [...w.manager.adopted, ...dMgr.adopted]) a.socket.destroy();
    await w.listener.stop();
  }
});

function openRaw(port, socks = []) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.on('error', () => {});
    const rec = { s, closed: false };
    s.on('close', () => { rec.closed = true; });
    s.on('connect', () => resolve(rec));
    socks.push(rec);
  });
}

test('pre-auth limits: the 9th raw socket from one address is closed at once; places free up when sockets close', async () => {
  await withWorld(async (w) => {
    const socks = [];
    for (let i = 0; i < 8; i++) await openRaw(w.port, socks);
    assert.ok(await H.until(() => w.listener.stats().pre === 8));
    const ninth = await openRaw(w.port, socks);
    assert.ok(await H.until(() => ninth.closed, 500), 'the 9th is closed at once');
    assert.ok(socks.slice(0, 8).every((r) => !r.closed), 'the first 8 stay');
    socks[0].s.destroy();
    assert.ok(await H.until(() => w.listener.stats().pre === 7));
    const tenth = await openRaw(w.port, socks);
    await H.wait(100);
    assert.strictEqual(tenth.closed, false, 'a freed place is usable');
    for (const r of socks) r.s.destroy();
    assert.ok(await H.until(() => w.listener.stats().pre === 0));
    assert.strictEqual(w.manager.adopted.length, 0);
  }, { listenerOpts: { timeouts: { handshakeMs: 5000, requestMs: 5000 } } });
});

test('pre-auth limits: the reserve keeps places for groups an active link connected from', async () => {
  // total 3, reserve 2: only one place for an unknown group; 127.0.0.1 becomes known after one good connection
  await withWorld(async (w) => {
    const a = await openRaw(w.port);
    const b = await openRaw(w.port);
    assert.ok(await H.until(() => b.closed, 500), 'the second unknown-group socket is refused (inside the reserve)');
    assert.strictEqual(a.closed, false);
    a.s.destroy();
    assert.ok(await H.until(() => w.listener.stats().pre === 0));
    const good = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA, keepOpen: true });
    assert.ok(good.connected);
    assert.ok(await H.until(() => w.manager.adopted.length === 1));
    const c = await openRaw(w.port);
    const d = await openRaw(w.port);
    await H.wait(100);
    assert.strictEqual(c.closed || d.closed, false, 'a known group may use the reserved places');
    c.s.destroy(); d.s.destroy(); good.sock.destroy();
  }, { listenerOpts: { limits: { total: 3, reserve: 2 }, timeouts: { handshakeMs: 5000, requestMs: 5000 } } });
});

test('pre-auth limits: a socket that sends nothing is closed after the handshake timeout', async () => {
  await withWorld(async (w) => {
    const t0 = Date.now();
    const closedAt = await new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port: w.port });
      s.on('error', () => {});
      s.on('close', () => resolve(Date.now() - t0));
    });
    assert.ok(closedAt >= 400 && closedAt < 3000, `closed after ${closedAt} ms`);
    assert.ok(await H.until(() => w.listener.stats().pre === 0));
  }, { listenerOpts: { timeouts: { handshakeMs: 500, requestMs: 500 } } });
});

test('isAllowed false: the socket is closed before any handshake', async () => {
  await withWorld(async (w) => {
    const out = await H.rawClient({ port: w.port, servername: R.a, identity: ID.cliA });
    assert.strictEqual(out.connected, false);
    refused(out, w);
  }, { listenerOpts: { isAllowed: () => false } });
});

test('start twice is a no-op; stop closes everything; a busy port is a fault text', async () => {
  const w = world();
  await w.listener.start();
  await w.listener.start();
  assert.strictEqual(w.listener.ports().length, 1);
  const port = w.listener.ports()[0].port;
  const c = await H.rawClient({ port, servername: R.a, identity: ID.cliA, keepOpen: true });
  assert.ok(c.connected);
  await w.listener.stop();
  assert.deepStrictEqual(w.listener.ports(), []);
  assert.ok(await H.until(() => c.sock.destroyed));
  c.sock.destroy();
  for (const a of w.manager.adopted) a.socket.destroy();
  // busy port
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const busy = createLinkListener({ keys: w.keys, links: w.links, manager: w.manager, getTargets: () => [{ host: '127.0.0.1', port: blocker.address().port }] });
  await busy.start();
  assert.deepStrictEqual(busy.ports(), []);
  assert.match(busy.faults()[0], /^Port \d+ is in use by another program on 127\.0\.0\.1$/);
  await busy.stop();
  await new Promise((r) => blocker.close(r));
});

// ── the pairing listener ──
test('pair listener: ALPN mmnet-pair/1, pending key, client cert required, TLS 1.3, request timer and release', async () => {
  const keys = H.fakeKeys({ pending: { p1: ID.srvA } });
  const got = [];
  const pl = createPairListener({
    keys, pairId: 'p1', targets: [{ host: '127.0.0.1', port: 0 }], timeouts: { handshakeMs: 600, requestMs: 400 },
    onSocket: (s, info) => got.push({ s, info }),
  });
  await pl.start();
  const port = pl.ports()[0].port;
  try {
    const ok = await H.rawClient({ port, identity: ID.cliA, alpn: [ALPN_PAIR], keepOpen: true });
    assert.ok(ok.connected);
    assert.strictEqual(ok.alpn, ALPN_PAIR);
    assert.ok(await H.until(() => got.length === 1));
    assert.strictEqual(got[0].info.address, '127.0.0.1');
    assert.strictEqual(got[0].info.group, '127.0.0.1');
    assert.strictEqual(typeof got[0].info.release, 'function');
    // the server presented the pending key
    assert.strictEqual(H.sha(ok.sock.getPeerX509Certificate().publicKey.export({ type: 'spki', format: 'der' })), ID.srvA.fp);
    // the place is held until release(); the absolute timer then ends a socket that never completed its request
    assert.strictEqual(pl.stats().pre, 1);
    assert.ok(await H.until(() => ok.sock.destroyed, 2000), 'a socket that did not complete its request is destroyed');
    // released in time: it stays
    const kept = await H.rawClient({ port, identity: ID.cliA, alpn: [ALPN_PAIR], keepOpen: true });
    assert.ok(await H.until(() => got.length === 2));
    got[1].info.release();
    await H.wait(700);
    assert.strictEqual(kept.sock.destroyed, false);
    assert.strictEqual(pl.stats().pre, 0);
    kept.sock.destroy();
    // refusals
    const n = got.length;
    for (const o of [
      { alpn: ['mmnet/1'], identity: ID.cliA },            // the link ALPN is not served here
      { alpn: [ALPN_PAIR], identity: ID.cliA, maxVersion: 'TLSv1.2' },
      { alpn: [ALPN_PAIR] },                                // no client certificate
    ]) {
      const out = await H.rawClient({ port, ...o });
      assert.strictEqual(out.data.length, 0);
      assert.ok(!out.connected || out.closed);
    }
    assert.strictEqual(got.length, n);
  } finally {
    await pl.stop();
    for (const g of got) g.s.destroy();
  }
});

test('pair listener: limits apply too (9th socket from one address closed)', async () => {
  const keys = H.fakeKeys({ pending: { p1: ID.srvA } });
  const pl = createPairListener({ keys, pairId: 'p1', targets: [{ host: '127.0.0.1', port: 0 }], timeouts: { handshakeMs: 5000 }, onSocket: () => {} });
  await pl.start();
  const port = pl.ports()[0].port;
  const socks = [];
  try {
    for (let i = 0; i < 8; i++) await openRaw(port, socks);
    const ninth = await openRaw(port, socks);
    assert.ok(await H.until(() => ninth.closed, 500));
    assert.ok(socks.slice(0, 8).every((r) => !r.closed));
  } finally {
    for (const r of socks) r.s.destroy();
    await pl.stop();
  }
});

test('retry: one target held by another server, one free: the good one listens and accepts TLS at once; after the port frees retry binds it and the first server is never restarted', async () => {
  const w = world();
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.2', r));
  const heldPort = blocker.address().port;
  const listener = createLinkListener({
    keys: w.keys, links: w.links, manager: w.manager,
    getTargets: () => [{ host: '127.0.0.1', port: 0 }, { host: '127.0.0.2', port: heldPort }],
    timeouts: { handshakeMs: 600, requestMs: 600 },
  });
  let blockerOpen = true;
  try {
    await listener.start();
    assert.deepStrictEqual(listener.ports().map((p) => p.address), ['127.0.0.1'], 'the good target listens');
    assert.strictEqual(listener.faults().length, 1);
    assert.match(listener.faults()[0], /in use/);
    const goodPort = listener.ports()[0].port;
    const c = await H.rawClient({ port: goodPort, servername: R.a, identity: ID.cliA, keepOpen: true });
    assert.ok(c.connected, 'the good one accepts a TLS connection');
    assert.ok(await H.until(() => w.manager.adopted.length === 1));

    await listener.retry();   // still held: it keeps failing, nothing else changes
    assert.strictEqual(listener.ports().length, 1);
    assert.strictEqual(listener.faults().length, 1, 'one fault, not two');

    await new Promise((r) => blocker.close(r)); blockerOpen = false;
    await listener.retry();
    assert.deepStrictEqual(listener.ports().map((p) => [p.address, p.port]), [['127.0.0.1', goodPort], ['127.0.0.2', heldPort]]);
    assert.deepStrictEqual(listener.faults(), []);
    assert.strictEqual(c.sock.destroyed, false, 'the first server was not restarted: its live connection is still open');
    const d = await H.rawClient({ port: heldPort, host: '127.0.0.2', servername: R.a, identity: ID.cliA, keepOpen: true });
    assert.ok(d.connected, 'the late one accepts TLS too');
    await listener.retry();   // nothing missing: a no-op
    assert.strictEqual(listener.ports().length, 2);
    d.sock.destroy(); c.sock.destroy();
  } finally {
    for (const a of w.manager.adopted) a.socket.destroy();
    await listener.stop();
    if (blockerOpen) await new Promise((r) => blocker.close(r));
  }
});
