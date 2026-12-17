'use strict';
process.env.MMNET_ALLOW_LOOPBACK_INVITE = '1'; // these tests pair over 127.0.0.x (the product refuses loopback invites)
// lib/net/pairing.js: two in-process sides (each its own data folder, keys and links), real TLS on 127.0.0.1, real openssl keys.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const lib = (n) => require(path.join(__dirname, '..', 'lib', 'net', n));
const { createPairing, cleanName } = lib('pairing');
const { createKeys } = lib('keys');
const { createPairListener } = lib('listener');
const { connectPair } = lib('dialer');
const addr = lib('addr');
const session = lib('pairing/session');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-pairing-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** Link records in memory, as the shares store keeps them: create takes the id when given, remove deletes. */
function fakeLinks() {
  const m = new Map();
  const self = {
    created: [],
    create(o) {
      const id = o.id || `lk-${crypto.randomBytes(8).toString('hex')}`;
      const rec = { id, name: o.name, kind: o.kind, role: o.role, state: o.state || 'active', userId: null, peerName: o.peerName || '', addresses: o.addresses || [], created: Date.now() };
      m.set(id, rec);
      self.created.push(id);
      return { ...rec };
    },
    get: (id) => (m.has(id) ? { ...m.get(id) } : null),
    list: () => [...m.values()].map((r) => ({ ...r })),
    update(id, p) { const r = m.get(id); if (!r) return null; Object.assign(r, p); return { ...r }; },
    remove(id) { return m.delete(id); },
    on() {}, off() {},
  };
  return self;
}

let counter = 0;
const LINK_PORT = 47999;
function makeSide(name, { limits, onActivate, wrapKeys, connect, getTargets, linkPort = LINK_PORT } = {}) {
  const dir = path.join(root, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.auth-key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  const keys = createKeys({ dataDir: dir });
  const links = fakeLinks();
  const activations = [];
  const side = { name, dir, keys, links, activations };
  side.pairing = createPairing({
    keys: wrapKeys ? wrapKeys(keys) : keys, links, limits, selfName: `${name} hub`, ...(connect ? { connect } : {}), ...(getTargets ? { getTargets } : {}),
    linkPort: () => linkPort,   // the link listener's port, sent sealed in 'linked'; differs from the pairing window's port
    onActivate: async (info) => {
      activations.push({ ...info, recordThen: links.get(info.linkId) });
      if (onActivate) await onActivate(info);
    },
  });
  return side;
}
const pendingDirs = (side) => { try { return fs.readdirSync(path.join(side.dir, 'net', 'keys', 'pending')); } catch { return []; } };
const pinsOf = (side) => { try { return JSON.parse(fs.readFileSync(path.join(side.dir, 'net', 'keys', 'pins.json'), 'utf8')).links; } catch { return {}; } };
const nothingWritten = (side) => {
  assert.deepStrictEqual(side.links.list(), [], `${side.name}: no link record`);
  assert.deepStrictEqual(Object.keys(pinsOf(side)), [], `${side.name}: no pin`);
  const names = fs.existsSync(path.join(side.dir, 'net', 'keys')) ? fs.readdirSync(path.join(side.dir, 'net', 'keys')).filter((n) => n !== 'pending') : [];
  assert.deepStrictEqual(names.filter((n) => n !== 'binding.json' && n !== 'pins.json'), [], `${side.name}: no link key folder`);
};
const portOpen = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port });
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});
const FP = /^([0-9A-HJKMNP-TV-Z]{4} ){6}[0-9A-HJKMNP-TV-Z]{4}$/;
const OPEN = { kind: 'device', name: 'Phone', addresses: ['127.0.0.1:0'] };

async function openWindow(L, extra = {}) {
  const w = await L.pairing.open({ ...OPEN, ...extra });
  const inv = addr.parseInvite(w.invites[0]);
  return { w, inv };
}
async function toCompare(L, D, extra) {
  const { w, inv } = await openWindow(L, extra);
  await D.pairing.redeem({ invite: w.invites[0], name: 'Laptop' });
  await waitFor(() => L.pairing.status().state === 'compare' && D.pairing.status().state === 'compare', 'both sides at compare');
  return { w, inv };
}
/** The owner's yes for the exchange and fingerprint that status() shows right now. */
async function confirmNow(side) { const st = side.pairing.status(); return side.pairing.confirm({ exchangeId: st.exchangeId, fingerprint: st.fingerprint }); }
const freePort = () => new Promise((resolve) => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); }); });
async function endAll(...sides) { for (const s of sides) await s.pairing.cancel(); }

test('full pairing: same fingerprint, both confirm, both linked with one linkId; pins cross-match; onActivate once per side before the record', async () => {
  const L = makeSide('listener');
  const D = makeSide('dialer');
  const { w, inv } = await openWindow(L);
  assert.match(w.windowId, /^[0-9a-f]{16}$/);
  assert.ok(w.expiresAt > Date.now() && w.expiresAt <= Date.now() + 10 * 60000 + 1000);
  assert.match(w.invites[0], /^mmnet:\/\/127\.0\.0\.1:\d+\/[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.strictEqual(L.pairing.status().state, 'open');
  assert.strictEqual(L.pairing.status().role, 'listener');
  assert.strictEqual(L.pairing.status().fingerprint, undefined, 'no fingerprint before the exchange');
  await assert.rejects(() => L.pairing.open(OPEN), (e) => e.code === 'busy', 'one window at a time');

  const st = await D.pairing.redeem({ invite: w.invites[0], name: 'Laptop', kind: 'install' });
  assert.ok(['exchanging', 'compare'].includes(st.state));
  await waitFor(() => L.pairing.status().state === 'compare' && D.pairing.status().state === 'compare', 'compare');
  const ls = L.pairing.status();
  const ds = D.pairing.status();
  assert.match(ls.fingerprint, FP);
  assert.strictEqual(ls.fingerprint, ds.fingerprint, 'both owners see the same fingerprint');
  assert.strictEqual(ls.peerName, 'dialer hub');
  assert.strictEqual(ds.peerName, 'listener hub');
  assert.strictEqual(ls.kind, 'device');
  assert.strictEqual(ds.kind, 'device', "the dialer uses the window's kind, not its own");
  assert.strictEqual(L.activations.length + D.activations.length, 0, 'nothing activated before the confirmations');
  nothingWritten(L); nothingWritten(D);

  const afterL = await confirmNow(L);
  assert.strictEqual(afterL.state, 'waiting-peer');
  assert.match(afterL.fingerprint, FP);
  assert.strictEqual(L.links.list().length, 0, 'the listener waits for the other owner');
  await assert.rejects(() => confirmNow(L), (e) => e.code === 'not_ready', 'a second confirm is refused');
  await waitFor(() => D.pairing.status().peerConfirmed === true, 'the dialer sees the other owner has confirmed');
  assert.strictEqual(D.pairing.status().state, 'compare');
  await confirmNow(D);
  await waitFor(() => L.pairing.status().state === 'linked' && D.pairing.status().state === 'linked', 'linked on both sides');

  const lid = L.pairing.status().linkId;
  assert.match(lid, /^lk-[0-9a-f]{16}$/);
  assert.strictEqual(D.pairing.status().linkId, lid, 'the same linkId on both sides');
  const lr = L.links.get(lid);
  const dr = D.links.get(lid);
  assert.strictEqual(lr.role, 'listener'); assert.strictEqual(dr.role, 'dialer');
  assert.strictEqual(lr.kind, 'device'); assert.strictEqual(dr.kind, 'device');
  assert.strictEqual(lr.state, 'active'); assert.strictEqual(dr.state, 'active');
  assert.strictEqual(lr.name, 'Phone'); assert.strictEqual(dr.name, 'Laptop');
  assert.strictEqual(lr.peerName, 'dialer hub'); assert.strictEqual(dr.peerName, 'listener hub');
  // the dialer dials the listener's LINK port (sent sealed in 'linked'), not the port the pairing window used
  assert.notStrictEqual(inv.port, LINK_PORT);
  assert.deepStrictEqual(dr.addresses, [`127.0.0.1:${LINK_PORT}`]);
  assert.deepStrictEqual(lr.addresses, []);
  assert.strictEqual(L.links.list().length, 1); assert.strictEqual(D.links.list().length, 1);

  // each side pins the other's key; both hold the same route
  const lpin = L.keys.pin(lid);
  const dpin = D.keys.pin(lid);
  assert.strictEqual(lpin.peer, D.keys.fp(lid).toString('hex'));
  assert.strictEqual(dpin.peer, L.keys.fp(lid).toString('hex'));
  assert.notStrictEqual(lpin.peer, dpin.peer);
  assert.match(lpin.route, /^m[0-9a-f]{32}$/);
  assert.strictEqual(lpin.route, dpin.route);
  assert.strictEqual(L.keys.linkForRoute(lpin.route), lid);

  // onActivate: once per side, with the role, before the record was saved
  assert.strictEqual(L.activations.length, 1); assert.strictEqual(D.activations.length, 1);
  assert.deepStrictEqual({ ...L.activations[0], recordThen: undefined }, { linkId: lid, kind: 'device', role: 'listener', peerName: 'dialer hub', recordThen: undefined });
  assert.deepStrictEqual({ ...D.activations[0], recordThen: undefined }, { linkId: lid, kind: 'device', role: 'dialer', peerName: 'listener hub', recordThen: undefined });
  assert.strictEqual(L.activations[0].recordThen, null, 'no listener record yet when onActivate ran');
  assert.strictEqual(D.activations[0].recordThen, null, 'no dialer record yet when onActivate ran');

  // the window is closed and nothing is left pending
  await waitFor(async () => true, 'settle');
  assert.strictEqual(await portOpen(inv.port), false, 'the pairing listener is gone');
  assert.deepStrictEqual(pendingDirs(L), []); assert.deepStrictEqual(pendingDirs(D), []);
  assert.strictEqual(L.pairing.status().fingerprint, undefined);
  // the keys are the link's now: they open
  assert.ok(L.keys.tls(lid).cert && D.keys.tls(lid).cert);
});

test('a wrong code fails the dialer and is counted; the window stays open and the right code still works', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  const { w, inv } = await openWindow(L);
  const wrong = addr.formatInvite({ host: inv.host, port: inv.port, code: `${inv.code.slice(0, 4)}-ZZZZ-ZZZZ` });
  assert.notStrictEqual(wrong.slice(-9), w.invites[0].slice(-9));
  await D.pairing.redeem({ invite: wrong });
  await waitFor(() => D.pairing.status().state === 'failed', 'dialer failed');
  assert.strictEqual(D.pairing.status().reason, 'wrong_code');
  assert.strictEqual(D.pairing.status().error, 'The code is not right.');
  await waitFor(() => L.pairing.status().failures === 1, 'the wrong code counted');
  assert.strictEqual(L.pairing.status().state, 'open', 'the window stays open');
  assert.deepStrictEqual(pendingDirs(D), []);
  nothingWritten(D);
  // the wrong pairing number is a failure too
  const wrongNumber = addr.formatInvite({ host: inv.host, port: inv.port, code: `${inv.code.slice(0, 3)}${inv.code[3] === '0' ? '1' : '0'}-${inv.code.slice(5)}` });
  await D.pairing.redeem({ invite: wrongNumber });
  await waitFor(() => D.pairing.status().state === 'failed', 'dialer failed again');
  await waitFor(() => L.pairing.status().failures === 2, 'two failures');
  // the right code works
  await D.pairing.redeem({ invite: w.invites[0], name: 'Laptop' });
  await waitFor(() => L.pairing.status().state === 'compare' && D.pairing.status().state === 'compare', 'compare');
  await endAll(L, D);
  nothingWritten(L); nothingWritten(D);
});

test('5 wrong codes in 15 minutes pause pairing: the window closes, status paused, the next open is refused', async () => {
  const L = makeSide('listener', { limits: { failGroup: 100 } }); const D = makeSide('dialer');
  const { inv } = await openWindow(L);
  const wrong = addr.formatInvite({ host: inv.host, port: inv.port, code: `${inv.code.slice(0, 4)}-ZZZZ-ZZZZ` });
  for (let i = 1; i <= 5; i++) {
    await D.pairing.redeem({ invite: wrong });
    await waitFor(() => D.pairing.status().state === 'failed', `dialer failed ${i}`);
    if (i < 5) await waitFor(() => L.pairing.status().failures === i, `failure ${i} counted`);
  }
  await waitFor(() => L.pairing.status().state === 'paused', 'paused');
  assert.ok(L.pairing.status().pausedUntil > Date.now());
  await waitFor(async () => (await portOpen(inv.port)) === false, 'closed port').catch(() => {});
  assert.strictEqual(await portOpen(inv.port), false, 'the window is closed');
  await assert.rejects(() => L.pairing.open(OPEN), (e) => e.code === 'paused');
  assert.deepStrictEqual(pendingDirs(L), []);
  nothingWritten(L);
});

test('3 wrong codes from one address group block that group for the rest of the window', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  const { w, inv } = await openWindow(L);
  const wrong = addr.formatInvite({ host: inv.host, port: inv.port, code: `${inv.code.slice(0, 4)}-ZZZZ-ZZZZ` });
  for (let i = 1; i <= 3; i++) {
    await D.pairing.redeem({ invite: wrong });
    await waitFor(() => D.pairing.status().state === 'failed', `dialer failed ${i}`);
    await waitFor(() => L.pairing.status().failures === i, `failure ${i} counted`);
  }
  // the right code from the blocked group is refused now
  await D.pairing.redeem({ invite: w.invites[0], name: 'Laptop' });
  await waitFor(() => D.pairing.status().state === 'failed', 'the blocked group is refused');
  await sleep(150);
  assert.strictEqual(L.pairing.status().state, 'open');
  assert.strictEqual(L.pairing.status().failures, 3);
  await endAll(L, D);
});

test('pairing with no window is refused: nothing listens, redeem fails and writes nothing', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  const { w, inv } = await openWindow(L);
  await L.pairing.cancel();
  assert.strictEqual(L.pairing.status().state, 'cancelled');
  assert.strictEqual(await portOpen(inv.port), false);
  await assert.rejects(() => D.pairing.redeem({ invite: w.invites[0] }), (e) => e.code === 'connect_failed');
  assert.strictEqual(D.pairing.status().state, 'failed');
  await assert.rejects(() => D.pairing.redeem({ invite: 'not an invite' }), (e) => e.code === 'bad_invite');
  assert.deepStrictEqual(pendingDirs(D), []); assert.deepStrictEqual(pendingDirs(L), []);
  nothingWritten(L); nothingWritten(D);
  // and with no window at all
  await assert.rejects(() => D.pairing.redeem({ invite: addr.formatInvite({ host: '127.0.0.1', port: inv.port, code: w.code }) }), (e) => e.code === 'connect_failed');
});

test('the window ends by itself: the pairing listener closes and the pending key goes', async () => {
  const L = makeSide('listener');
  const w = await L.pairing.open({ ...OPEN, minutes: 0.02 });
  const inv = addr.parseInvite(w.invites[0]);
  assert.strictEqual(await portOpen(inv.port), true);
  await waitFor(() => L.pairing.status().state === 'cancelled', 'the window ended', 5000);
  assert.strictEqual(L.pairing.status().reason, 'expired');
  assert.strictEqual(await portOpen(inv.port), false);
  assert.deepStrictEqual(pendingDirs(L), []);
  // a window is at most 10 minutes
  const w2 = await L.pairing.open({ ...OPEN, minutes: 600 });
  assert.ok(w2.expiresAt <= Date.now() + 10 * 60000 + 1000);
  await L.pairing.cancel();
});

test('cancel by the dialer after the comparison: nothing is written on either side', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  const { inv } = await toCompare(L, D);
  await D.pairing.cancel();
  assert.strictEqual(D.pairing.status().state, 'cancelled');
  await waitFor(() => L.pairing.status().state === 'open', 'the listener goes back to its open window');
  assert.strictEqual(L.pairing.status().reason, 'cancelled_by_peer');
  assert.strictEqual(L.pairing.status().fingerprint, undefined);
  nothingWritten(L); nothingWritten(D);
  assert.deepStrictEqual(pendingDirs(D), []);
  await L.pairing.cancel();
  assert.deepStrictEqual(pendingDirs(L), []);
  assert.strictEqual(await portOpen(inv.port), false);
  assert.strictEqual(L.activations.length + D.activations.length, 0);
});

test('cancel by the listener after one side confirmed: nothing is written on either side', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  await toCompare(L, D);
  await confirmNow(D);
  assert.strictEqual(D.pairing.status().state, 'waiting-peer');
  await L.pairing.cancel();
  assert.strictEqual(L.pairing.status().state, 'cancelled');
  await waitFor(() => D.pairing.status().state === 'cancelled', 'the dialer sees the cancel');
  nothingWritten(L); nothingWritten(D);
  assert.deepStrictEqual(pendingDirs(D), []); assert.deepStrictEqual(pendingDirs(L), []);
  assert.strictEqual(L.activations.length + D.activations.length, 0);
});

test('onActivate throwing on the listener: nothing written on either side, both failed', async () => {
  const L = makeSide('listener', { onActivate: async () => { throw new Error('no room'); } }); const D = makeSide('dialer');
  await toCompare(L, D);
  await confirmNow(L);
  await confirmNow(D);
  await waitFor(() => L.pairing.status().state === 'failed' && D.pairing.status().state === 'failed', 'both failed');
  assert.strictEqual(L.pairing.status().reason, 'activate_failed');
  nothingWritten(L); nothingWritten(D);
  assert.deepStrictEqual(pendingDirs(D), []); assert.deepStrictEqual(pendingDirs(L), []);
  assert.strictEqual(D.activations.length, 0);
});

test('onActivate throwing on the dialer: the listener takes its link back, nothing is left on either side', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer', { onActivate: async () => { throw new Error('no room'); } });
  await toCompare(L, D);
  await confirmNow(L);
  await confirmNow(D);
  await waitFor(() => D.pairing.status().state === 'failed' && L.pairing.status().state === 'failed', 'both failed');
  assert.strictEqual(D.pairing.status().reason, 'activate_failed');
  nothingWritten(L); nothingWritten(D);
  assert.deepStrictEqual(pendingDirs(D), []); assert.deepStrictEqual(pendingDirs(L), []);
});

test('a message over 16 KiB ends the attempt; the window stays open', async () => {
  const L = makeSide('listener'); const R = makeSide('raw');
  const { inv } = await openWindow(L);
  const pend = await R.keys.newPending();
  const sock = await connectPair({ host: inv.host, port: inv.port, keys: R.keys, pairId: pend.pairId });
  const closed = new Promise((r) => sock.once('close', r));
  sock.write(`${JSON.stringify({ t: 'pair_start', n: inv.code.slice(0, 4), Ya: 'A'.repeat(20000) })}\n`);
  await closed;
  await waitFor(() => L.pairing.status().failures === 1, 'counted');
  assert.strictEqual(L.pairing.status().state, 'open');
  assert.strictEqual(L.pairing.status().reason, 'too_long');
  R.keys.dropPending(pend.pairId);
  await L.pairing.cancel();
});

test('the invite line never holds a fingerprint', async () => {
  const L = makeSide('listener');
  const w = await L.pairing.open(OPEN);
  const pend = fs.readdirSync(path.join(L.dir, 'net', 'keys', 'pending'))[0];
  const spki = crypto.createPublicKey(L.keys.pendingTls(pend).cert).export({ type: 'spki', format: 'der' });
  const fp = crypto.createHash('sha256').update(spki).digest();
  const text = JSON.stringify(w);
  assert.ok(!text.includes(fp.toString('hex')) && !text.includes(fp.toString('base64')) && !text.includes(fp.toString('base64url')));
  assert.strictEqual(addr.parseInvite(w.invites[0]).code, w.code);
  assert.deepStrictEqual(Object.keys(addr.parseInvite(w.invites[0])).sort(), ['code', 'host', 'port']);
  await L.pairing.cancel();
});

test('a party in the middle that knows the code gets two different fingerprints', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer'); const M = makeSide('middle');
  const { w, inv } = await openWindow(L);
  const pend = await M.keys.newPending();
  const secret = addr.parseInvite(w.invites[0]).code.replace(/-/g, '').slice(4);
  const sha = (b) => crypto.createHash('sha256').update(b).digest();
  const spkiOf = (s) => s.getPeerX509Certificate().publicKey.export({ type: 'spki', format: 'der' });
  const lines = (sock, fn) => {
    let buf = '';
    sock.on('data', (c) => { buf += c.toString('utf8'); let i; while ((i = buf.indexOf('\n')) !== -1) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) fn(JSON.parse(l)); } });
  };
  const put = (sock, o) => sock.write(`${JSON.stringify(o)}\n`);
  const sockets = [];
  const relay = createPairListener({
    keys: M.keys, pairId: pend.pairId, targets: [{ host: '127.0.0.1', port: 0 }],
    onSocket: async (dsock, { release }) => {
      release();
      sockets.push(dsock);
      const lsock = await connectPair({ host: inv.host, port: inv.port, keys: M.keys, pairId: pend.pairId });
      sockets.push(lsock);
      const ex = (s) => s.exportKeyingMaterial(32, session.EXPORTER_LABEL);
      // towards the dialer the middle is the listener; towards the listener it is the dialer
      const toD = session.listenerSide({ listenerFp: pend.fp, dialerFp: sha(spkiOf(dsock)), exporter: ex(dsock), secret });
      const toL = session.dialerSide({ listenerFp: sha(spkiOf(lsock)), dialerFp: pend.fp, exporter: ex(lsock), secret });
      lines(dsock, (m) => {
        if (m.t === 'pair_start') {
          const a = toD.answer({ Ya: m.Ya });
          put(dsock, { t: 'pair_answer', Yb: a.Yb, tag: a.tag });
          put(lsock, { t: 'pair_start', n: m.n, Ya: toL.start().Ya });
        } else if (m.t === 'pair_confirm') {
          toD.confirm({ tag: m.tag });
          put(dsock, { t: 'names', sealed: toD.sealPayload({ name: 'Relay', kind: 'device' }) });
        }
      });
      lines(lsock, (m) => {
        if (m.t === 'pair_answer') {
          const c = toL.answer({ Yb: m.Yb, tag: m.tag });
          put(lsock, { t: 'pair_confirm', tag: c.tag });
          put(lsock, { t: 'names', sealed: toL.sealPayload({ name: 'Relay' }) });
        }
      });
    },
  });
  await relay.start();
  const relayPort = relay.ports()[0].port;
  try {
    await D.pairing.redeem({ invite: addr.formatInvite({ host: '127.0.0.1', port: relayPort, code: w.code }), name: 'Laptop' });
    await waitFor(() => L.pairing.status().state === 'compare' && D.pairing.status().state === 'compare', 'both sides at compare through the middle');
    const lf = L.pairing.status().fingerprint;
    const df = D.pairing.status().fingerprint;
    assert.match(lf, FP); assert.match(df, FP);
    assert.notStrictEqual(lf, df, 'the two owners would see different fingerprints');
    nothingWritten(L); nothingWritten(D);
  } finally {
    for (const s of sockets) s.destroy();
    await relay.stop();
    await endAll(L, D);
    M.keys.dropPending(pend.pairId);
  }
});

test('confirm is bound to the exchange and fingerprint on screen: a stale exchange id or another fingerprint is refused and the peer never hears a confirmation', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  const { w } = await toCompare(L, D);
  const a = L.pairing.status();
  assert.match(a.exchangeId, /^[0-9a-f]{16}$/);
  assert.match(D.pairing.status().exchangeId, /^[0-9a-f]{16}$/);
  // exchange A is cancelled by the dialer, exchange B opens on the same window
  await D.pairing.cancel();
  await waitFor(() => L.pairing.status().state === 'open', 'back to the window');
  assert.strictEqual(L.pairing.status().exchangeId, undefined, 'no exchange id outside compare');
  await D.pairing.redeem({ invite: w.invites[0], name: 'Laptop' });
  await waitFor(() => L.pairing.status().state === 'compare' && D.pairing.status().state === 'compare', 'exchange B');
  const b = L.pairing.status();
  assert.notStrictEqual(b.exchangeId, a.exchangeId);
  // the stale confirmation for A (its id and its fingerprint)
  await assert.rejects(() => L.pairing.confirm({ exchangeId: a.exchangeId, fingerprint: a.fingerprint }), (e) => e.code === 'stale' && e.message === 'That pairing is no longer the one on screen. Look at the fingerprint again.');
  // the right id with another fingerprint, the other fingerprint with the right id, nothing at all
  await assert.rejects(() => L.pairing.confirm({ exchangeId: b.exchangeId, fingerprint: a.fingerprint }), (e) => e.code === 'stale');
  await assert.rejects(() => L.pairing.confirm({ exchangeId: a.exchangeId, fingerprint: b.fingerprint }), (e) => e.code === 'stale');
  await assert.rejects(() => L.pairing.confirm({ exchangeId: b.exchangeId }), (e) => e.code === 'stale');
  await assert.rejects(() => L.pairing.confirm(), (e) => e.code === 'stale');
  // the page's shape (fingerprint only): the fingerprint of the older exchange never confirms the new one
  assert.notStrictEqual(a.fingerprint, b.fingerprint, 'a new exchange has a new fingerprint');
  await assert.rejects(() => L.pairing.confirm({ fingerprint: a.fingerprint }), (e) => e.code === 'stale');
  // the dialer side too
  const bd = D.pairing.status();
  await assert.rejects(() => D.pairing.confirm({ exchangeId: a.exchangeId, fingerprint: bd.fingerprint }), (e) => e.code === 'stale');
  await sleep(200);
  assert.strictEqual(L.pairing.status().state, 'compare', 'nothing changed on the listener');
  assert.strictEqual(D.pairing.status().state, 'compare');
  assert.strictEqual(D.pairing.status().peerConfirmed, undefined, 'the dialer never received a confirmed');
  assert.strictEqual(L.pairing.status().peerConfirmed, undefined);
  nothingWritten(L); nothingWritten(D);
  // the right one still works (the fingerprint may be typed without spaces)
  // fingerprint only (the Links page sends just that): accepted for the current exchange
  const ok = await L.pairing.confirm({ fingerprint: b.fingerprint.replace(/ /g, '').toLowerCase() });
  assert.strictEqual(ok.state, 'waiting-peer');
  assert.strictEqual(ok.exchangeId, b.exchangeId);
  await waitFor(() => D.pairing.status().peerConfirmed === true, 'now the dialer hears it');
  await D.pairing.confirm({ exchangeId: D.pairing.status().exchangeId, fingerprint: D.pairing.status().fingerprint });
  await waitFor(() => L.pairing.status().state === 'linked' && D.pairing.status().state === 'linked', 'linked');
});

test('stop() while open() waits for a slow pending key: after it resolves no port listens and no pending key is left', async () => {
  const P = await freePort();
  let release;
  const gate = new Promise((r) => { release = r; });
  let asked = false;
  const L = makeSide('listener', {
    getTargets: () => [{ host: '127.0.0.1', port: P }],
    wrapKeys: (k) => ({ ...k, newPending: async () => { asked = true; const p = await k.newPending(); await gate; return p; } }),
  });
  const opening = L.pairing.open({ kind: 'device', name: 'Phone', addresses: [] });
  const outcome = opening.then(() => null, (e) => e);
  await waitFor(() => asked, 'newPending asked');
  assert.strictEqual(pendingDirs(L).length, 1, 'the pending key exists while it waits');
  await L.pairing.stop();            // nothing is published yet
  release();
  const e = await outcome;
  assert.ok(e && e.code === 'cancelled', 'open() ends itself: ' + (e && e.code));
  assert.strictEqual(await portOpen(P), false, 'no port is listening');
  assert.deepStrictEqual(pendingDirs(L), [], 'no pending key');
  assert.strictEqual(L.pairing.status().state === 'open', false);
  // and the pairing works again afterwards
  const w = await L.pairing.open({ kind: 'device', name: 'Phone', addresses: [] }).catch((x) => x);
  assert.ok(w && w.windowId, 'a later open() is not blocked');
  await L.pairing.cancel();
});

test('stop() while open() waits for the pairing listener to bind: the listener is closed again', async () => {
  const P = await freePort();
  const L = makeSide('listener', { getTargets: async () => { await sleep(150); return [{ host: '127.0.0.1', port: P }]; } });
  const outcome = L.pairing.open({ kind: 'device', name: 'Phone', addresses: [] }).then(() => null, (e) => e);
  await sleep(30);
  await L.pairing.stop();
  const e = await outcome;
  assert.ok(e && e.code === 'cancelled');
  assert.strictEqual(await portOpen(P), false);
  assert.deepStrictEqual(pendingDirs(L), []);
});

test('stop() while redeem() waits for the connection: the socket is destroyed, the pending key goes, redeem ends cancelled', async () => {
  const L = makeSide('listener');
  let release;
  const gate = new Promise((r) => { release = r; });
  let sock = null;
  const D = makeSide('dialer', { connect: async (o) => { await gate; sock = await connectPair(o); return sock; } });
  const { w } = await openWindow(L);
  const outcome = D.pairing.redeem({ invite: w.invites[0], name: 'Laptop' }).then(() => null, (e) => e);
  await sleep(50);
  assert.strictEqual(pendingDirs(D).length, 1);
  await D.pairing.stop();
  release();
  const e = await outcome;
  assert.ok(e && e.code === 'cancelled', 'redeem ends itself: ' + (e && e.code));
  await waitFor(() => sock && sock.destroyed, 'the socket is destroyed');
  assert.deepStrictEqual(pendingDirs(D), []);
  assert.notStrictEqual(D.pairing.status().state, 'exchanging');
  await waitFor(() => L.pairing.status().state === 'open', 'the window is still open and unharmed');
  nothingWritten(D);
  await L.pairing.cancel();
});

test('the dialer stores the address it dialed (even a forwarder) when the window ran on the link port, else the invite host with the link port', async () => {
  const forwarder = (target) => new Promise((resolve) => {
    const srv = net.createServer((c) => { const u = net.connect(target, '127.0.0.1'); c.on('error', () => u.destroy()); u.on('error', () => c.destroy()); c.pipe(u); u.pipe(c); });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
  // 1) the window is opened on the link port; the dialer reaches it through a forwarder on another port
  const linkPort = await freePort();
  const L1 = makeSide('listener', { linkPort }); const D1 = makeSide('dialer');
  const w1 = await L1.pairing.open({ ...OPEN, addresses: [`127.0.0.1:${linkPort}`] });
  assert.strictEqual(addr.parseInvite(w1.invites[0]).port, linkPort, 'the window is on the link port');
  const fwd1 = await forwarder(linkPort);
  const dialed1 = fwd1.address().port;
  assert.notStrictEqual(dialed1, linkPort);
  try {
    await D1.pairing.redeem({ invite: addr.formatInvite({ host: '127.0.0.1', port: dialed1, code: w1.code }), name: 'Laptop' });
    await waitFor(() => L1.pairing.status().state === 'compare' && D1.pairing.status().state === 'compare', 'compare 1');
    await confirmNow(L1); await confirmNow(D1);
    await waitFor(() => D1.pairing.status().state === 'linked', 'linked 1');
    assert.deepStrictEqual(D1.links.get(D1.pairing.status().linkId).addresses, [`127.0.0.1:${dialed1}`], 'exactly the address that was dialed');
  } finally { fwd1.close(); }
  // 2) the window is NOT on the link port: the invite host with the link port
  const L2 = makeSide('listener', { linkPort: 47998 }); const D2 = makeSide('dialer');
  const w2 = await L2.pairing.open(OPEN);
  const win2 = addr.parseInvite(w2.invites[0]).port;
  assert.notStrictEqual(win2, 47998);
  const fwd2 = await forwarder(win2);
  const dialed2 = fwd2.address().port;
  try {
    await D2.pairing.redeem({ invite: addr.formatInvite({ host: '127.0.0.1', port: dialed2, code: w2.code }), name: 'Laptop' });
    await waitFor(() => L2.pairing.status().state === 'compare' && D2.pairing.status().state === 'compare', 'compare 2');
    await confirmNow(L2); await confirmNow(D2);
    await waitFor(() => D2.pairing.status().state === 'linked', 'linked 2');
    assert.deepStrictEqual(D2.links.get(D2.pairing.status().linkId).addresses, ['127.0.0.1:47998']);
  } finally { fwd2.close(); }
});

const HIDDEN = ['\u0085', '\u009f', '\u061c', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069', '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff'];

test('names: C1, bidi and zero-width characters are refused when our own owner types them and stripped from a name the peer sends', () => {
  for (const ch of HIDDEN) {
    const bad = `Lap${ch}top`;
    assert.throws(() => cleanName(bad), (e) => e.code === 'bad_name', `own name with U+${ch.codePointAt(0).toString(16)}`);
    assert.strictEqual(cleanName(bad, { strip: true }), 'Laptop', `peer name with U+${ch.codePointAt(0).toString(16)}`);
  }
  assert.strictEqual(cleanName('Laptop \u00e9'), 'Laptop \u00e9', 'ordinary text is kept');
  assert.strictEqual(cleanName('\u200b\u200b', { strip: true }), '', 'only hidden characters: empty after stripping');
  assert.throws(() => cleanName('\u200b', { required: true }) , (e) => e.code === 'bad_name');
  assert.throws(() => cleanName('a\u0007b', { strip: true }), (e) => e.code === 'bad_name', 'ASCII controls are still refused');
  assert.throws(() => cleanName('x'.repeat(81), { strip: true }), (e) => e.code === 'bad_name');
});

test('names: opening a window or redeeming an invite with a hidden character in the name is refused', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  await assert.rejects(() => L.pairing.open({ kind: 'device', name: 'Pho\u202ene', addresses: [] }), (e) => e.code === 'bad_name');
  assert.strictEqual(L.pairing.status().state, 'idle');
  const w = await L.pairing.open({ ...OPEN });
  await assert.rejects(() => D.pairing.redeem({ invite: w.invites[0], name: 'Lap\u200btop' }), (e) => e.code === 'bad_name');
  assert.strictEqual(D.pairing.status().state, 'idle');
  await endAll(L, D);
});

test('names: the owner-name check gives the same answer every time (no regex state between calls)', () => {
  for (let i = 0; i < 6; i++) {
    assert.throws(() => cleanName('abcdefgh\u202e'), (e) => e.code === 'bad_name', `call ${i}`);
    assert.throws(() => cleanName('\u202eMom'), (e) => e.code === 'bad_name', `call ${i}`);
  }
});

test('names: a label each owner types stays on its own side; each side gets the other install name', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  const { w } = await openWindow(L, { name: 'Label-from-L' });
  await D.pairing.redeem({ invite: w.invites[0], name: 'Label-from-D' });
  await waitFor(() => L.pairing.status().state === 'compare' && D.pairing.status().state === 'compare', 'both sides at compare');
  const ls = L.pairing.status();
  const ds = D.pairing.status();
  // the fingerprint depends only on the two keys and the session exporter, so both sides show the same one
  assert.match(ls.fingerprint, FP);
  assert.strictEqual(ls.fingerprint, ds.fingerprint, 'both owners see the same fingerprint');
  assert.strictEqual(ls.peerName, 'dialer hub');
  assert.strictEqual(ds.peerName, 'listener hub');
  assert.ok(!JSON.stringify(ls).includes('Label-from-D'), "the dialer's label never reaches the listener's status");
  assert.ok(!JSON.stringify(ds).includes('Label-from-L'), "the listener's label never reaches the dialer's status");
  await confirmNow(L);
  await confirmNow(D);
  await waitFor(() => L.pairing.status().state === 'linked' && D.pairing.status().state === 'linked', 'linked on both sides');
  const lid = L.pairing.status().linkId;
  const lr = L.links.get(lid);
  const dr = D.links.get(lid);
  assert.strictEqual(lr.name, 'Label-from-L');
  assert.strictEqual(lr.peerName, 'dialer hub');
  assert.strictEqual(dr.name, 'Label-from-D');
  assert.strictEqual(dr.peerName, 'listener hub');
  assert.ok(!JSON.stringify(L.links.list()).includes('Label-from-D'), "the listener's records never hold the dialer's label");
  assert.ok(!JSON.stringify(D.links.list()).includes('Label-from-L'), "the dialer's records never hold the listener's label");
  await endAll(L, D);
});

test('names: with no label typed the link is named by the other install name; the fingerprint does not depend on labels', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer');
  const openOpts = { ...OPEN }; delete openOpts.name;
  // openWindow always starts from OPEN (which carries a name); open the window without one directly
  const w = await L.pairing.open(openOpts);
  await D.pairing.redeem({ invite: w.invites[0] });
  await waitFor(() => L.pairing.status().state === 'compare' && D.pairing.status().state === 'compare', 'both sides at compare');
  assert.match(L.pairing.status().fingerprint, FP);
  assert.strictEqual(L.pairing.status().fingerprint, D.pairing.status().fingerprint, 'the fingerprint is the same with no labels typed');
  await confirmNow(L);
  await confirmNow(D);
  await waitFor(() => L.pairing.status().state === 'linked' && D.pairing.status().state === 'linked', 'linked on both sides');
  const lid = L.pairing.status().linkId;
  assert.strictEqual(L.links.get(lid).name, 'dialer hub', "no label: the listener names the link after the dialer's install");
  assert.strictEqual(D.links.get(lid).name, 'listener hub', "no label: the dialer names the link after the listener's install");
  await endAll(L, D);
});

test('a host name that resolves to loopback: redeem refuses by the address connected to (loopback_invite), the socket is destroyed, nothing is written', async () => {
  const D = makeSide('dialer', {
    connect: async () => { fakeSock = { remoteAddress: '::ffff:127.0.1.1', destroyed: false, destroy() { this.destroyed = true; }, on() {}, once() {} }; return fakeSock; },
  });
  let fakeSock = null;
  const prev = process.env.MMNET_ALLOW_LOOPBACK_INVITE;
  delete process.env.MMNET_ALLOW_LOOPBACK_INVITE;
  try {
    const invite = addr.formatInvite({ host: 'files.example.test', port: 47414, code: 'ABCD-EFGH-JKMN' });
    await assert.rejects(() => D.pairing.redeem({ invite, name: 'Laptop' }), (e) => e.code === 'loopback_invite');
    assert.ok(fakeSock && fakeSock.destroyed, 'the socket is destroyed');
    assert.deepStrictEqual(pendingDirs(D), []);
    nothingWritten(D);
  } finally {
    if (prev === undefined) delete process.env.MMNET_ALLOW_LOOPBACK_INVITE; else process.env.MMNET_ALLOW_LOOPBACK_INVITE = prev;
    process.env.MMNET_ALLOW_LOOPBACK_INVITE = '1';
  }
});
