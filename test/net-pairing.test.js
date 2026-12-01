'use strict';
// lib/net/pairing.js: two in-process sides (each its own data folder, keys and links), real TLS on 127.0.0.1, real openssl keys.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const lib = (n) => require(path.join(__dirname, '..', 'lib', 'net', n));
const { createPairing } = lib('pairing');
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
function makeSide(name, { limits, onActivate } = {}) {
  const dir = path.join(root, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.auth-key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  const keys = createKeys({ dataDir: dir });
  const links = fakeLinks();
  const activations = [];
  const side = { name, dir, keys, links, activations };
  side.pairing = createPairing({
    keys, links, limits, selfName: `${name} hub`,
    linkPort: () => LINK_PORT,   // the link listener's port, sent sealed in 'linked'; differs from the pairing window's port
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
  assert.strictEqual(ls.peerName, 'Laptop');
  assert.strictEqual(ds.peerName, 'listener hub');
  assert.strictEqual(ls.kind, 'device');
  assert.strictEqual(ds.kind, 'device', "the dialer uses the window's kind, not its own");
  assert.strictEqual(L.activations.length + D.activations.length, 0, 'nothing activated before the confirmations');
  nothingWritten(L); nothingWritten(D);

  const afterL = await L.pairing.confirm();
  assert.strictEqual(afterL.state, 'waiting-peer');
  assert.match(afterL.fingerprint, FP);
  assert.strictEqual(L.links.list().length, 0, 'the listener waits for the other owner');
  await assert.rejects(() => L.pairing.confirm(), (e) => e.code === 'not_ready', 'a second confirm is refused');
  await waitFor(() => D.pairing.status().peerConfirmed === true, 'the dialer sees the other owner has confirmed');
  assert.strictEqual(D.pairing.status().state, 'compare');
  await D.pairing.confirm();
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
  assert.strictEqual(lr.peerName, 'Laptop'); assert.strictEqual(dr.peerName, 'listener hub');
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
  assert.deepStrictEqual({ ...L.activations[0], recordThen: undefined }, { linkId: lid, kind: 'device', role: 'listener', peerName: 'Laptop', recordThen: undefined });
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
  await D.pairing.confirm();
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
  await L.pairing.confirm();
  await D.pairing.confirm();
  await waitFor(() => L.pairing.status().state === 'failed' && D.pairing.status().state === 'failed', 'both failed');
  assert.strictEqual(L.pairing.status().reason, 'activate_failed');
  nothingWritten(L); nothingWritten(D);
  assert.deepStrictEqual(pendingDirs(D), []); assert.deepStrictEqual(pendingDirs(L), []);
  assert.strictEqual(D.activations.length, 0);
});

test('onActivate throwing on the dialer: the listener takes its link back, nothing is left on either side', async () => {
  const L = makeSide('listener'); const D = makeSide('dialer', { onActivate: async () => { throw new Error('no room'); } });
  await toCompare(L, D);
  await L.pairing.confirm();
  await D.pairing.confirm();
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
