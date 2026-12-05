'use strict';
// lib/net/manager.js on real TLS 1.3 socket pairs (127.0.0.1, port 0), with small fakes for links and keys.
const { test, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');

const { createConn } = require('../lib/net/conn');
const { createManager, hostOf } = require('../lib/net/manager');

const LABEL = 'EXPORTER-MyMaestroNet-v1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-manager-test-'));
const cleanup = [];
after(() => {
  for (const fn of cleanup.splice(0)) { try { fn(); } catch { /* ignore */ } }
  fs.rmSync(tmp, { recursive: true, force: true });
});

let idCount = 0;
function makeIdentity() {
  const dir = path.join(tmp, 'id' + (idCount++));
  fs.mkdirSync(dir);
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  execFileSync('openssl', ['req', '-new', '-x509', '-key', keyFile, '-subj', '/CN=test', '-days', '2', '-out', certFile], { stdio: 'ignore' });
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile), privateKey };
}
const idA = makeIdentity();   // the hub under test (server side)
const idB = makeIdentity();   // the peer

// a = the socket the manager adopts (server side); b = the peer's socket.
async function pair() {
  const server = tls.createServer({
    key: idA.key, cert: idA.cert, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: false,
  });
  const gotA = new Promise((resolve) => server.once('secureConnection', resolve));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const b = tls.connect({
    host: '127.0.0.1', port: server.address().port, key: idB.key, cert: idB.cert,
    minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', rejectUnauthorized: false,
  });
  const gotB = new Promise((resolve, reject) => { b.once('secureConnect', resolve); b.once('error', reject); });
  const a = await gotA;
  await gotB;
  b.on('error', () => {});
  a.on('error', () => {});
  cleanup.push(() => { a.destroy(); b.destroy(); server.close(); });
  server.close();
  return { a, b };
}

// A pair where the peer runs a real conn (so it answers pings). Optionally pretend a different remote address.
async function peerPair({ remote, answer = true } = {}) {
  const { a, b } = await pair();
  if (remote) Object.defineProperty(a, 'remoteAddress', { value: remote, configurable: true });
  let peer = null;
  if (answer) {
    peer = createConn({ socket: b, linkId: 'lk_peer', role: 'dialer', epoch: 1, exporter: b.exportKeyingMaterial(32, LABEL, Buffer.alloc(0)), keyOps: {} });
    peer.on('error', () => {});
  }
  return { a, b, peer };
}

function fakeLinks(initial = {}) {
  const recs = new Map();
  recs.set('lk_1', { id: 'lk_1', name: 'office', state: 'active', flagged: null, ...initial });
  const updates = [];
  return {
    updates,
    recs,
    get: (id) => recs.get(id) || null,
    update(id, patch) { updates.push({ id, patch }); Object.assign(recs.get(id), patch); return recs.get(id); },
  };
}

function fakeKeys({ rekeyDue = false } = {}) {
  const k = {
    pinState: { peer: 'aa', peerNext: null, route: 'm0', rekeyDue },
    promoted: 0, begun: 0, finished: 0, aborted: 0, offered: [], signed: [],
    pin() { return k.pinState; },
    promotePeerNext() { k.promoted++; },
    beginReplace() { k.begun++; k.next = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }); return { spki: k.next.publicKey.export({ type: 'spki', format: 'der' }) }; },
    signWith(linkId, which, data) {
      k.signed.push(which);
      const key = which === 'current' ? idA.privateKey : k.next.privateKey;
      return crypto.sign('sha256', data, { key, dsaEncoding: 'der' });
    },
    finishReplace() { k.finished++; k.pinState.rekeyDue = false; },
    abortReplace() { k.aborted++; },
    offerPeerNext(linkId, hex) { k.offered.push([linkId, hex]); },
  };
  return k;
}

function setup(opts = {}) {
  const links = fakeLinks(opts.link);
  const keys = fakeKeys(opts.keys);
  const notes = [];
  const mgr = createManager({ links, keys, probeMs: opts.probeMs || 300, notify: (t) => notes.push(t), quarantineRetryMs: opts.retryMs });
  const events = [];
  mgr.on('connection', (c) => events.push(['connection', c.epoch]));
  mgr.on('flagged', (s) => events.push(['flagged', s]));
  mgr.on('closed', (c, r) => events.push(['closed', c.epoch, r]));
  cleanup.push(() => mgr.closeAll());
  return { links, keys, notes, mgr, events };
}

const once = (em, name) => new Promise((r) => em.once(name, r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 3000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) assert.fail('timeout'); await sleep(10); } };
const sha = (b) => crypto.createHash('sha256').update(b).digest();

test('hostOf: without port, IPv4-mapped equals plain', () => {
  assert.strictEqual(hostOf('::ffff:192.0.2.5'), '192.0.2.5');
  assert.strictEqual(hostOf('192.0.2.5'), '192.0.2.5');
  assert.strictEqual(hostOf('192.0.2.5:4000'), '192.0.2.5');
  assert.strictEqual(hostOf('[2001:db8::1]:4000'), '2001:db8::1');
  assert.strictEqual(hostOf('2001:DB8::1'), '2001:db8::1');
  assert.strictEqual(hostOf('[::ffff:192.0.2.5]:1'), '192.0.2.5');
  assert.strictEqual(hostOf(undefined), null);
});

test('manager: first adopt is live', async () => {
  const { mgr, events } = setup();
  assert.strictEqual(mgr.get('lk_1'), null);
  const { a } = await peerPair();
  const c = mgr.adopt(a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  assert.strictEqual(mgr.get('lk_1'), c);
  assert.strictEqual(c.epoch, 1);
  assert.strictEqual(c.role, 'listener');
  assert.deepStrictEqual(mgr.list().map((x) => [x.linkId, x.epoch]), [['lk_1', 1]]);
  assert.deepStrictEqual(events, [['connection', 1]]);
  c.close('bye');
  await waitFor(() => events.some((e) => e[0] === 'closed'));
  assert.strictEqual(mgr.get('lk_1'), null);
  assert.deepStrictEqual(events[1], ['closed', 1, 'bye']);
});

test('manager: second adopt with a dead old conn replaces without flagging', async () => {
  const { mgr, links, events, notes } = setup();
  const p1 = await peerPair();
  const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  p1.b.destroy();                       // the old peer is gone
  await waitFor(() => c1.closed);
  const p2 = await peerPair();
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  assert.strictEqual(mgr.get('lk_1'), c2);
  assert.strictEqual(c2.epoch, 2);
  assert.strictEqual(links.updates.length, 0);
  assert.strictEqual(notes.length, 0);
  assert.ok(!events.some((e) => e[0] === 'flagged'));
});

test('manager: old conn that never answers the probe is replaced without flagging', async () => {
  const { mgr, links } = setup({ probeMs: 200 });
  const p1 = await peerPair({ answer: false });   // peer without a conn: never answers PING
  const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const p2 = await peerPair({ remote: '198.51.100.9' });
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  assert.strictEqual(c1.closed, true);
  assert.strictEqual(c1.closeReason, 'replaced');
  assert.strictEqual(mgr.get('lk_1'), c2);
  assert.strictEqual(links.updates.length, 0);
});

test('manager: live old conn from the same host is replaced without flagging (also IPv4-mapped)', async () => {
  for (const second of [undefined, '::ffff:127.0.0.1']) {
    const { mgr, links, notes } = setup();
    const p1 = await peerPair();
    const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
    await once(mgr, 'connection');
    const p2 = await peerPair({ remote: second });
    const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
    await once(mgr, 'connection');
    assert.strictEqual(c1.closed, true);
    assert.strictEqual(c1.closeReason, 'replaced');
    assert.strictEqual(mgr.get('lk_1'), c2);
    assert.strictEqual(c2.epoch, 2);
    assert.strictEqual(links.updates.length, 0);
    assert.strictEqual(notes.length, 0);
    assert.strictEqual(links.get('lk_1').state, 'active');
  }
});

test('manager: live old conn on another host -> both closed, link flagged, notify, event', async () => {
  const { mgr, links, notes, events } = setup();
  const p1 = await peerPair({ remote: '192.0.2.10' });
  const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const p2 = await peerPair({ remote: '203.0.113.77' });
  const susp = once(mgr, 'flagged');
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  const s = await susp;
  assert.strictEqual(c1.closed, true);
  assert.strictEqual(c2.closed, true);
  assert.strictEqual(c1.closeReason, 'duplicate');
  assert.strictEqual(c2.closeReason, 'duplicate');
  assert.strictEqual(mgr.get('lk_1'), null);
  assert.strictEqual(links.updates.length, 1);
  assert.strictEqual(links.updates[0].patch.state, 'flagged');
  assert.deepStrictEqual(links.updates[0].patch.flagged.addresses, ['192.0.2.10', '203.0.113.77']);
  assert.ok(links.updates[0].patch.flagged.at);
  assert.deepStrictEqual(s.addresses, ['192.0.2.10', '203.0.113.77']);
  assert.strictEqual(notes.length, 1);
  assert.ok(/office/.test(notes[0]));
  assert.ok(events.some((e) => e[0] === 'flagged'));
  // an adopt on the now flagged link closes at once
  const p3 = await peerPair();
  const r = mgr.adopt(p3.a, { linkId: 'lk_1', role: 'listener' });
  assert.strictEqual(r, null);
  assert.strictEqual(p3.a.destroyed, true);
  assert.strictEqual(mgr.get('lk_1'), null);
});

test('manager: adopt on a link that is not active (or unknown) closes the socket at once', async () => {
  for (const state of ['pairing', 'paused', 'needs-confirm', 'flagged', 'removed', 'ended-by-peer']) {
    const { mgr, events } = setup({ link: { state } });
    const p = await peerPair();
    mgr.adopt(p.a, { linkId: 'lk_1', role: 'listener' });
    assert.strictEqual(p.a.destroyed, true);
    assert.strictEqual(mgr.get('lk_1'), null);
    assert.strictEqual(events.length, 0);
  }
  const { mgr } = setup();
  const p = await peerPair();
  mgr.adopt(p.a, { linkId: 'lk_nope', role: 'listener' });
  assert.strictEqual(p.a.destroyed, true);
});

test('manager: a link that stops being active while the newcomer waits refuses it in decide', async () => {
  const { mgr, links } = setup({ probeMs: 300 });
  const p1 = await peerPair({ answer: false });
  const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const p2 = await peerPair();
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  await sleep(60);   // decide has passed its first check and is probing the old conn
  assert.strictEqual(c2.closed, false);
  links.recs.get('lk_1').state = 'paused';
  await waitFor(() => c2.closed);
  assert.strictEqual(c2.closeReason, 'refused');
  assert.strictEqual(c1.closed, true);
  assert.strictEqual(mgr.get('lk_1'), null);
});

test('manager: the exporter a conn exposes is the TLS 1.3 exporter, equal on both ends, with or without the empty context', async () => {
  const { mgr } = setup();
  const p = await pair();
  const c = mgr.adopt(p.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const L = 'EXPORTER-MyMaestroNet-v1';
  const expectA = p.a.exportKeyingMaterial(32, L, Buffer.alloc(0));
  const expectB = p.b.exportKeyingMaterial(32, L, Buffer.alloc(0));
  assert.ok(Buffer.isBuffer(c.exporter));
  assert.strictEqual(c.exporter.length, 32);
  assert.ok(c.exporter.equals(expectA), 'conn exporter equals the socket exporter (empty context)');
  assert.ok(expectA.equals(expectB), 'both ends agree');
  const noCtx = p.a.exportKeyingMaterial(32, L);
  assert.ok(noCtx.equals(expectA), 'TLS 1.3: no context and an empty context give the same value');
  assert.ok(p.b.exportKeyingMaterial(32, L).equals(expectA));
});

test('manager: an exporter that fails destroys the socket and adopt returns null', async () => {
  const { mgr, events } = setup();
  for (const bad of [() => { throw new Error('no'); }, () => Buffer.alloc(16)]) {
    const p = await pair();
    p.a.exportKeyingMaterial = bad;
    assert.strictEqual(mgr.adopt(p.a, { linkId: 'lk_1', role: 'listener' }), null);
    assert.strictEqual(p.a.destroyed, true);
  }
  assert.strictEqual(events.length, 0);
});

test('manager: a third adopt waits for the probe to finish (no interleaving)', async () => {
  const { mgr, events } = setup({ probeMs: 400 });
  const p1 = await peerPair({ answer: false });    // old never answers: probe takes the full 400 ms
  const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const p2 = await peerPair();
  const p3 = await peerPair();
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  const c3 = mgr.adopt(p3.a, { linkId: 'lk_1', role: 'listener' });
  await sleep(100);
  assert.strictEqual(mgr.get('lk_1'), c1, 'old still live while probing');
  assert.strictEqual(c1.closed, false);
  await waitFor(() => c1.closed);
  await waitFor(() => c2.closed || mgr.get('lk_1') === c3);
  // c2 became live first (epoch 2), then c3 probed it (c2 has a conn on the other side that answers) and replaced it
  assert.strictEqual(mgr.get('lk_1'), c3);
  assert.strictEqual(c2.closeReason, 'replaced');
  assert.strictEqual(c3.epoch, 3);
  const conns = events.filter((e) => e[0] === 'connection').map((e) => e[1]);
  assert.deepStrictEqual(conns, [1, 2, 3]);
});

test('manager: rekeyDue triggers a rekey after adopt (finishReplace clears the flag)', async () => {
  const { mgr, keys } = setup({ keys: { rekeyDue: true } });
  const p = await peerPair({ answer: false });
  // the peer answers the REKEY with an offerPeerNext of its own
  const offered = [];
  const peerSock = p.b;
  const peerConn = createConn({
    socket: peerSock, linkId: 'lk_peer', role: 'dialer', epoch: 1, exporter: peerSock.exportKeyingMaterial(32, LABEL, Buffer.alloc(0)),
    keyOps: { offerPeerNext: (hex) => offered.push(hex) },
  });
  peerConn.on('error', () => {});
  mgr.adopt(p.a, { linkId: 'lk_1', role: 'dialer' });
  await once(mgr, 'connection');
  await waitFor(() => keys.finished === 1);
  assert.strictEqual(keys.pinState.rekeyDue, false);
  assert.strictEqual(keys.begun, 1);
  assert.strictEqual(keys.finished, 1);
  assert.deepStrictEqual(keys.signed, ['current', 'next']);
  assert.strictEqual(offered.length, 1);
  assert.strictEqual(offered[0], sha(keys.next.publicKey.export({ type: 'spki', format: 'der' })).toString('hex'));
  assert.strictEqual(mgr.get('lk_1').closed, false);
});

test('manager: no rekey when rekeyDue is false', async () => {
  const { mgr, keys } = setup();
  const p = await peerPair();
  mgr.adopt(p.a, { linkId: 'lk_1', role: 'dialer' });
  await once(mgr, 'connection');
  await sleep(50);
  assert.strictEqual(keys.begun, 0);
});

test('manager: viaNext promotes the pin; a normal adopt does not', async () => {
  const { mgr, keys } = setup();
  const p1 = await peerPair();
  mgr.adopt(p1.a, { linkId: 'lk_1', role: 'dialer' });
  await once(mgr, 'connection');
  assert.strictEqual(keys.promoted, 0);
  const p2 = await peerPair();
  mgr.adopt(p2.a, { linkId: 'lk_1', role: 'dialer', viaNext: true });
  await once(mgr, 'connection');
  assert.strictEqual(keys.promoted, 1);
});

test('manager: closeAll closes live and waiting conns; epochs keep counting', async () => {
  const { mgr, events } = setup();
  const p1 = await peerPair();
  const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  mgr.closeAll();
  assert.strictEqual(c1.closed, true);
  assert.strictEqual(mgr.list().length, 0);
  await waitFor(() => events.some((e) => e[0] === 'closed'));
  const p2 = await peerPair();
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  assert.strictEqual(c2.epoch, 2);
});

test('manager: a newcomer that dies while the old conn is probed does not replace it', async () => {
  const { mgr } = setup({ probeMs: 300 });
  const p1 = await peerPair();
  const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const p2 = await peerPair();
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  p2.b.destroy();
  await waitFor(() => c2.closed);
  await sleep(100);
  assert.strictEqual(mgr.get('lk_1'), c1);
  assert.strictEqual(c1.closed, false);
});

test('manager: when saving flagged fails, both conns are closed, the link stays quarantined in memory, and saving is retried until it works', async () => {
  const { mgr, links, notes } = setup({ retryMs: 40 });
  let failing = true;
  const realUpdate = links.update;
  let tries = 0;
  links.update = (id, patch) => { tries++; if (failing) throw new Error('disk full'); return realUpdate(id, patch); };
  const p1 = await peerPair({ remote: '192.0.2.10' });
  const c1 = mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const p2 = await peerPair({ remote: '203.0.113.77' });
  const flagged = once(mgr, 'flagged');
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  await flagged;
  assert.strictEqual(c1.closed, true);
  assert.strictEqual(c2.closed, true);
  assert.strictEqual(links.get('lk_1').state, 'active', 'the stored state could not be changed');
  assert.ok(/could not be saved yet/.test(notes[0]), notes[0]);
  // a third connection for that link is refused although the stored link is still active
  const p3 = await peerPair();
  assert.strictEqual(mgr.adopt(p3.a, { linkId: 'lk_1', role: 'listener' }), null);
  assert.strictEqual(p3.a.destroyed, true);
  assert.strictEqual(mgr.get('lk_1'), null);
  // the retry keeps failing, then works
  await waitFor(() => tries >= 3);
  assert.strictEqual(links.get('lk_1').state, 'active');
  failing = false;
  await waitFor(() => links.get('lk_1').state === 'flagged');
  assert.deepStrictEqual(links.get('lk_1').flagged.addresses, ['192.0.2.10', '203.0.113.77']);
  const done = tries;
  await sleep(150);
  assert.strictEqual(tries, done, 'no more retries once it is saved');
});

test('manager: the stored state changes to needs-confirm while saving flagged keeps failing: the retry still saves flagged and the link stays refused meanwhile', async () => {
  const { mgr, links } = setup({ retryMs: 40 });
  let failing = true;
  const realUpdate = links.update;
  links.update = (id, patch) => { if (failing) throw new Error('disk full'); return realUpdate(id, patch); };
  const p1 = await peerPair({ remote: '192.0.2.10' });
  mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const p2 = await peerPair({ remote: '203.0.113.77' });
  const flagged = once(mgr, 'flagged');
  mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  await flagged;
  // another part of the hub (copied data) moves the stored state while our save is still failing
  realUpdate('lk_1', { state: 'needs-confirm' });
  await sleep(150);   // several retries, all failing
  const p3 = await peerPair();
  assert.strictEqual(mgr.adopt(p3.a, { linkId: 'lk_1', role: 'listener' }), null, 'still refused');
  failing = false;
  await waitFor(() => links.get('lk_1').state === 'flagged');
  assert.deepStrictEqual(links.get('lk_1').flagged.addresses, ['192.0.2.10', '203.0.113.77']);
  const p4 = await peerPair();
  assert.strictEqual(mgr.adopt(p4.a, { linkId: 'lk_1', role: 'listener' }), null, 'refused after, too (state flagged)');
});

test('manager: a link removed while the flag could not be saved drops the quarantine and the retry', async () => {
  const { mgr, links } = setup({ retryMs: 30 });
  let failing = true;
  const realUpdate = links.update;
  let tries = 0;
  links.update = (id, patch) => { tries++; if (failing) throw new Error('disk full'); return realUpdate(id, patch); };
  const p1 = await peerPair({ remote: '192.0.2.10' });
  mgr.adopt(p1.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  const p2 = await peerPair({ remote: '203.0.113.77' });
  const flagged = once(mgr, 'flagged');
  mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  await flagged;
  realUpdate('lk_1', { state: 'removed' });
  await sleep(150);
  const done = tries;
  await sleep(120);
  assert.strictEqual(tries, done, 'no more retries');
  assert.strictEqual(links.get('lk_1').state, 'removed', 'never overwritten');
});

test('manager: peerRemoved is emitted for a peer CLOSE "removed" (once, with the link id and conn)', async () => {
  const { mgr } = setup();
  const seen = [];
  mgr.on('peerRemoved', (linkId, conn) => seen.push([linkId, conn]));
  const p = await peerPair();
  const c = mgr.adopt(p.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  p.peer.close('removed');
  await waitFor(() => c.closed);
  await sleep(30);
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0][0], 'lk_1');
  assert.strictEqual(seen[0][1], c);
  assert.strictEqual(mgr.get('lk_1'), null);
});

test('manager: peerRemoved is not emitted for a peer CLOSE with another reason, nor when the socket just ends', async () => {
  const { mgr } = setup();
  const seen = [];
  mgr.on('peerRemoved', (linkId) => seen.push(linkId));
  const p = await peerPair();
  const c = mgr.adopt(p.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  p.peer.close('shutdown');
  await waitFor(() => c.closed);
  const p2 = await peerPair();
  const c2 = mgr.adopt(p2.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  p2.b.destroy();
  await waitFor(() => c2.closed);
  await sleep(30);
  assert.deepStrictEqual(seen, []);
});

test('manager: peerRemoved is not emitted for a local close("removed")', async () => {
  const { mgr } = setup();
  const seen = [];
  mgr.on('peerRemoved', (linkId) => seen.push(linkId));
  const p = await peerPair();
  const c = mgr.adopt(p.a, { linkId: 'lk_1', role: 'listener' });
  await once(mgr, 'connection');
  c.close('removed');
  await waitFor(() => c.closed);
  await sleep(100);
  assert.deepStrictEqual(seen, []);
});
