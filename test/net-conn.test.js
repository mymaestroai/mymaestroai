'use strict';
// lib/net/frame.js and lib/net/conn.js on real TLS 1.3 socket pairs (127.0.0.1, port 0).
const { test, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');

const frame = require('../lib/net/frame');
const { createConn } = require('../lib/net/conn');

const { T } = frame;
const LABEL = 'EXPORTER-MyMaestroNet-v1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-conn-test-'));
const cleanup = [];
after(() => {
  for (const fn of cleanup.splice(0)) { try { fn(); } catch { /* ignore */ } }
  fs.rmSync(tmp, { recursive: true, force: true });
});

let idCount = 0;
function makeIdentity(curve = 'prime256v1') {
  const dir = path.join(tmp, 'id' + (idCount++));
  fs.mkdirSync(dir);
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: curve });
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  execFileSync('openssl', ['req', '-new', '-x509', '-key', keyFile, '-subj', '/CN=test', '-days', '2', '-out', certFile], { stdio: 'ignore' });
  const cert = fs.readFileSync(certFile);
  const spki = new crypto.X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  return { key: fs.readFileSync(keyFile), cert, privateKey, spki };
}

const idA = makeIdentity();
const idB = makeIdentity();

// A = server side, B = client side. Resolves { a, b } sockets.
async function pair() {
  const server = tls.createServer({
    key: idA.key, cert: idA.cert, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
    requestCert: true, rejectUnauthorized: false,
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
  cleanup.push(() => { a.destroy(); b.destroy(); server.close(); });
  server.close();
  return { a, b };
}

// Key operations fake bound to an identity; records what the conn does.
function fakeOps(identity) {
  const rec = { began: 0, finished: 0, aborted: 0, offered: [], nextSpki: null };
  let next = null;
  return {
    rec,
    beginReplace() {
      rec.began++;
      next = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      rec.nextSpki = next.publicKey.export({ type: 'spki', format: 'der' });
      return { spki: rec.nextSpki };
    },
    signCurrent: (d) => crypto.sign('sha256', d, { key: identity.privateKey, dsaEncoding: 'der' }),
    signNext: (d) => crypto.sign('sha256', d, { key: next.privateKey, dsaEncoding: 'der' }),
    finishReplace() { rec.finished++; },
    abortReplace() { rec.aborted++; },
    offerPeerNext(hex) { rec.offered.push(hex); },
  };
}

function mk(socket, identity, extra = {}) {
  const ops = fakeOps(identity);
  const conn = createConn({ socket, linkId: 'lk_test', role: 'dialer', epoch: 1, exporter: socket.exportKeyingMaterial(32, LABEL, Buffer.alloc(0)), keyOps: ops, ...extra });
  conn.on('error', () => {});
  return { conn, ops };
}

// Raw side: decodes frames from a socket that has no conn on it.
function raw(socket) {
  const frames = [];
  const waiters = [];
  const dec = frame.createDecoder((f) => { frames.push(f); for (const w of waiters.splice(0)) w(); }, () => {});
  socket.on('data', (c) => dec.push(c));
  socket.on('error', () => {});
  return {
    frames,
    next(type) {
      return new Promise((resolve) => {
        const look = () => {
          const i = frames.findIndex((f) => f.type === type);
          if (i >= 0) return resolve(frames.splice(i, 1)[0]);
          waiters.push(look);
        };
        look();
      });
    },
  };
}

const sha = (b) => crypto.createHash('sha256').update(b).digest();
const hmac = (k, ...p) => { const h = crypto.createHmac('sha256', k); p.forEach((x) => h.update(x)); return h.digest(); };
const closed = (conn) => new Promise((resolve) => { if (conn.closed) resolve(conn.closeReason); else conn.once('close', resolve); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- framing ----------------

test('frame: encode and decode, split bytewise and joined', () => {
  const frames = [];
  const errs = [];
  const dec = frame.createDecoder((f) => frames.push(f), (e) => errs.push(e));
  const bufs = [
    frame.encode(T.APP, Buffer.from('hello')),
    frame.encode(T.PING, { n: 'abc' }),
    frame.encode(T.APP, Buffer.alloc(0)),
    frame.encode(T.CLOSE, { reason: 'x' }),
  ];
  const all = Buffer.concat(bufs);
  for (let i = 0; i < all.length; i++) dec.push(all.subarray(i, i + 1));
  assert.strictEqual(frames.length, 4);
  assert.strictEqual(frames[0].type, T.APP);
  assert.strictEqual(frames[0].payload.toString(), 'hello');
  assert.deepStrictEqual(frames[1].json, { n: 'abc' });
  assert.strictEqual(frames[2].payload.length, 0);
  assert.strictEqual(frames[3].json.reason, 'x');
  frames.length = 0;
  dec.push(all);                      // joined in one chunk
  assert.strictEqual(frames.length, 4);
  frames.length = 0;
  dec.push(all.subarray(0, 7));       // split inside the second header
  dec.push(all.subarray(7));
  assert.strictEqual(frames.length, 4);
  assert.strictEqual(errs.length, 0);
  assert.strictEqual(all[0], 0x01);
  assert.strictEqual(bufs[0].readUInt32BE(1), 5);
});

test('frame: a large frame in many chunks', () => {
  const big = crypto.randomBytes(frame.MAX_PAYLOAD);
  const enc = frame.encode(T.APP, big);
  const got = [];
  const dec = frame.createDecoder((f) => got.push(f), () => assert.fail('no error'));
  for (let i = 0; i < enc.length; i += 16384) dec.push(enc.subarray(i, i + 16384));
  assert.strictEqual(got.length, 1);
  assert.ok(got[0].payload.equals(big));
});

test('frame: oversize, unknown type, bad control JSON -> onError, never a throw, decoder stays dead', () => {
  const cases = {
    oversize: (() => { const h = Buffer.alloc(5); h[0] = T.APP; h.writeUInt32BE(frame.MAX_PAYLOAD + 1, 1); return h; })(),
    unknown: Buffer.from([0x55, 0, 0, 0, 0]),
    controlBig: (() => { const h = Buffer.alloc(5); h[0] = T.PING; h.writeUInt32BE(16 * 1024 + 1, 1); return h; })(),
    notJson: Buffer.concat([Buffer.from([T.PING, 0, 0, 0, 3]), Buffer.from('{x}')]),
    notObject: Buffer.concat([Buffer.from([T.PONG, 0, 0, 0, 2]), Buffer.from('[]')]),
    nullJson: Buffer.concat([Buffer.from([T.REKEY, 0, 0, 0, 4]), Buffer.from('null')]),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const errs = [];
    const frames = [];
    const dec = frame.createDecoder((f) => frames.push(f), (e) => errs.push(e));
    assert.doesNotThrow(() => dec.push(bytes), name);
    assert.strictEqual(errs.length, 1, name);
    dec.push(frame.encode(T.APP, Buffer.from('later')));
    assert.strictEqual(frames.length, 0, name);
    assert.strictEqual(errs.length, 1, name);
  }
  assert.throws(() => frame.encode(0x55, Buffer.alloc(1)));
  assert.throws(() => frame.encode(T.APP, Buffer.alloc(frame.MAX_PAYLOAD + 1)));
  assert.throws(() => frame.encode(T.PING, Buffer.alloc(16 * 1024 + 1)));
});

test('frame: a throwing onError does not escape', () => {
  const dec = frame.createDecoder(() => {}, () => { throw new Error('boom'); });
  assert.doesNotThrow(() => dec.push(Buffer.from([0x55, 0, 0, 0, 0])));
});

// ---------------- conn: APP bytes ----------------

test('conn: exporter is a 32-byte copy and there is no exporter function', async () => {
  const { a } = await pair();
  const given = a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0));
  const keep = Buffer.from(given);
  const conn = createConn({ socket: a, linkId: 'lk_test', role: 'dialer', epoch: 1, exporter: given, keyOps: fakeOps(idA) });
  conn.on('error', () => {});
  assert.ok(Buffer.isBuffer(conn.exporter) && conn.exporter.length === 32);
  assert.notStrictEqual(conn.exporter, given);
  given.fill(0);
  assert.ok(conn.exporter.equals(keep), 'a copy: changing the given buffer does not change it');
  assert.strictEqual(typeof conn.exporter, 'object');
});

test('conn: APP bytes both ways', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  const B = mk(b, idB).conn;
  assert.strictEqual(A.linkId, 'lk_test');
  assert.strictEqual(A.epoch, 1);
  assert.ok(A.openedAt > 0);
  assert.strictEqual(A.remoteAddress, '127.0.0.1');
  assert.ok(A.exporter.length === 32 && A.exporter.equals(B.exporter) && A.exporter.equals(a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0))));
  const gotB = new Promise((r) => B.stream.once('data', r));
  const gotA = new Promise((r) => A.stream.once('data', r));
  A.stream.write('to b');
  B.stream.write(Buffer.from('to a'));
  assert.strictEqual((await gotB).toString(), 'to b');
  assert.strictEqual((await gotA).toString(), 'to a');
  A.close('done');
  assert.strictEqual(await closed(B), 'done');
  assert.strictEqual(B.closed, true);
});

test('conn: 5 MB with backpressure (reader paused until it reads)', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  const B = mk(b, idB).conn;
  const data = crypto.randomBytes(5 * 1024 * 1024);
  const wrote = new Promise((r) => A.stream.write(data, r));
  await sleep(400);
  assert.strictEqual(b.isPaused(), true, 'socket is paused when the app reader is slow');
  assert.ok(B.stream.readableLength < data.length, 'not everything was pushed into the readable');
  const chunks = [];
  let total = 0;
  const done = new Promise((resolve) => {
    B.stream.on('data', (c) => { chunks.push(c); total += c.length; if (total >= data.length) resolve(); });
  });
  // The other direction at the same time.
  const back = crypto.randomBytes(100000);
  const backGot = [];
  A.stream.on('data', (c) => backGot.push(c));
  B.stream.write(back);
  await done;
  await wrote;
  assert.ok(Buffer.concat(chunks).equals(data));
  await sleep(100);
  assert.ok(Buffer.concat(backGot).equals(back));
  A.close('x');
});

test('conn: a write after close fails', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  mk(b, idB);
  A.close('x');
  await assert.rejects(new Promise((resolve, reject) => { A.stream.on('error', reject); A.stream.write('late', (e) => e && reject(e)); }));
});

// ---------------- conn: protocol errors ----------------

test('conn: protocol errors close with CLOSE {reason:"protocol"}', async () => {
  const headers = {
    oversize: (() => { const h = Buffer.alloc(5); h[0] = T.APP; h.writeUInt32BE(frame.MAX_PAYLOAD + 1, 1); return h; })(),
    unknown: Buffer.from([0x42, 0, 0, 0, 0]),
    notObject: Buffer.concat([Buffer.from([T.PING, 0, 0, 0, 2]), Buffer.from('[]')]),
  };
  for (const [name, bytes] of Object.entries(headers)) {
    const { a, b } = await pair();
    const peer = raw(a);
    const B = mk(b, idB).conn;
    a.write(bytes);
    assert.strictEqual(await closed(B), 'protocol', name);
    const f = await peer.next(T.CLOSE);
    assert.strictEqual(f.json.reason, 'protocol', name);
  }
});

// ---------------- conn: ping ----------------

test('conn: ping true on a live peer, false after close', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  const B = mk(b, idB).conn;
  assert.strictEqual(await A.ping(), true);
  assert.strictEqual(await B.ping(1000), true);
  const pending = A.ping(5000);
  A.close('x');
  assert.strictEqual(await pending, false);
  assert.strictEqual(await A.ping(), false);
});

test('conn: ping false when the peer stops reading', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  mk(b, idB);
  b.pause();                          // far side does not read, so it never answers
  const t0 = Date.now();
  assert.strictEqual(await A.ping(300), false);
  assert.ok(Date.now() - t0 < 2000);
  b.resume();
  A.close('x');
});

test('conn: PONG mac is checked; unknown nonce ignored; right mac accepted', async () => {
  const { a, b } = await pair();
  const peer = raw(a);
  const B = mk(b, idB).conn;
  const exp = a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0));
  const pong = (n, mac) => a.write(frame.encode(T.PONG, { n, mac: Buffer.from(mac).toString('base64url') }));

  // forged mac with the right nonce -> false
  let p = B.ping(3000);
  let f = await peer.next(T.PING);
  pong(f.json.n, crypto.randomBytes(32));
  assert.strictEqual(await p, false);

  // unknown nonce (even with a valid mac for that nonce) is ignored, the real one still works
  p = B.ping(3000);
  f = await peer.next(T.PING);
  pong('bm90LWEtbm9uY2U', hmac(exp, 'pong', 'bm90LWEtbm9uY2U'));
  pong(f.json.n, hmac(exp, 'pong', f.json.n));
  assert.strictEqual(await p, true);

  // wrong-length mac
  p = B.ping(3000);
  f = await peer.next(T.PING);
  pong(f.json.n, Buffer.alloc(5));
  assert.strictEqual(await p, false);

  // our own side answers a PING with the right mac
  a.write(frame.encode(T.PING, { n: 'abcd' }));
  const r = await peer.next(T.PONG);
  assert.strictEqual(r.json.n, 'abcd');
  assert.ok(Buffer.from(r.json.mac, 'base64url').equals(hmac(exp, 'pong', 'abcd')));
  B.close('x');
});

// ---------------- conn: rekey ----------------

test('conn: rekey success path records finishReplace and offerPeerNext(sha256 of the new spki)', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA, { rekeyIntervalMs: 0 }); // a second rekey on one conn inside the default 60 s is a flood
  const B = mk(b, idB, { rekeyIntervalMs: 0 });
  assert.strictEqual(await A.conn.rekey(), true);
  assert.strictEqual(A.ops.rec.began, 1);
  assert.strictEqual(A.ops.rec.finished, 1);
  assert.strictEqual(A.ops.rec.aborted, 0);
  assert.deepStrictEqual(B.ops.rec.offered, [sha(A.ops.rec.nextSpki).toString('hex')]);
  assert.strictEqual(A.conn.closed, false);
  assert.strictEqual(B.conn.closed, false);
  // the other direction, and a second rekey after the first
  assert.strictEqual(await B.conn.rekey(), true);
  assert.deepStrictEqual(A.ops.rec.offered, [sha(B.ops.rec.nextSpki).toString('hex')]);
  assert.strictEqual(await A.conn.rekey(), true);
  assert.strictEqual(A.ops.rec.finished, 2);
  A.conn.close('x');
});

test('conn: only one rekey at a time; a REKEY while ours is in flight is answered normally', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA);
  const B = mk(b, idB);
  const p1 = A.conn.rekey();
  const p2 = B.conn.rekey();           // crossing rekeys
  await assert.rejects(A.conn.rekey(), /in progress/);
  assert.strictEqual(await p1, true);
  assert.strictEqual(await p2, true);
  assert.strictEqual(A.ops.rec.finished, 1);
  assert.strictEqual(B.ops.rec.finished, 1);
  assert.strictEqual(A.ops.rec.offered.length, 1);
  assert.strictEqual(B.ops.rec.offered.length, 1);
  A.conn.close('x');
});

test('conn: rekey timeout aborts the replacement', async () => {
  const { a, b } = await pair();
  raw(a);                              // never answers
  const B = mk(b, idB);
  await assert.rejects(B.conn.rekey(200), /timeout/);
  assert.strictEqual(B.ops.rec.aborted, 1);
  assert.strictEqual(B.ops.rec.finished, 0);
  B.conn.close('x');
});

test('conn: a wrong REKEY_ACK mac rejects and aborts', async () => {
  const { a, b } = await pair();
  const peer = raw(a);
  const B = mk(b, idB);
  const p = B.conn.rekey(2000);
  await peer.next(T.REKEY);
  a.write(frame.encode(T.REKEY_ACK, { mac: crypto.randomBytes(32).toString('base64url') }));
  await assert.rejects(p, /bad rekey ack/);
  assert.strictEqual(B.ops.rec.aborted, 1);
  B.conn.close('x');
});

function forgedRekey(a, { oldKey, newKey, spkiOverride, exporter }) {
  const newSpki = spkiOverride || newKey.publicKey.export({ type: 'spki', format: 'der' });
  const data = Buffer.concat([Buffer.from('mymaestronet-rekey-v1'), exporter, newSpki]);
  const sig = (k) => crypto.sign('sha256', data, { key: k, dsaEncoding: 'der' }).toString('base64url');
  return frame.encode(T.REKEY, { spki: newSpki.toString('base64url'), sigOld: sig(oldKey), sigNew: sig(newKey.privateKey) });
}

test('conn: REKEY with a good raw message is accepted (reference for the bad cases)', async () => {
  const { a, b } = await pair();
  const peer = raw(a);
  const B = mk(b, idB);
  const newKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  a.write(forgedRekey(a, { oldKey: idA.privateKey, newKey, exporter: a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0)) }));
  const ack = await peer.next(T.REKEY_ACK);
  const spki = newKey.publicKey.export({ type: 'spki', format: 'der' });
  assert.ok(Buffer.from(ack.json.mac, 'base64url').equals(hmac(a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0)), 'rekey-ack', sha(spki))));
  assert.deepStrictEqual(B.ops.rec.offered, [sha(spki).toString('hex')]);
  B.conn.close('x');
});

test('conn: bad sigOld (signed by some other key) -> closed with bad_rekey', async () => {
  const { a, b } = await pair();
  const peer = raw(a);
  const B = mk(b, idB);
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const newKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  a.write(forgedRekey(a, { oldKey: other.privateKey, newKey, exporter: a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0)) }));
  assert.strictEqual(await closed(B.conn), 'bad_rekey');
  assert.strictEqual((await peer.next(T.CLOSE)).json.reason, 'bad_rekey');
  assert.strictEqual(B.ops.rec.offered.length, 0);
});

test('conn: bad sigNew -> closed with bad_rekey', async () => {
  const { a, b } = await pair();
  const B = mk(b, idB);
  raw(a);
  const newKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const wrongNew = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const exporter = a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0));
  const newSpki = newKey.publicKey.export({ type: 'spki', format: 'der' });
  const data = Buffer.concat([Buffer.from('mymaestronet-rekey-v1'), exporter, newSpki]);
  const sig = (k) => crypto.sign('sha256', data, { key: k, dsaEncoding: 'der' }).toString('base64url');
  a.write(frame.encode(T.REKEY, { spki: newSpki.toString('base64url'), sigOld: sig(idA.privateKey), sigNew: sig(wrongNew.privateKey) }));
  assert.strictEqual(await closed(B.conn), 'bad_rekey');
  assert.strictEqual(B.ops.rec.offered.length, 0);
});

test('conn: signatures over another session\'s exporter, a non-P-256 key and garbage -> bad_rekey', async () => {
  const variants = {
    otherExporter: () => forgedRekey(null, { oldKey: idA.privateKey, newKey: crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), exporter: crypto.randomBytes(32) }),
    p384: () => forgedRekey(null, { oldKey: idA.privateKey, newKey: crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }), exporter: null }),
    garbage: () => frame.encode(T.REKEY, { spki: 'AAAA', sigOld: 'AAAA', sigNew: 'AAAA' }),
    missing: () => frame.encode(T.REKEY, {}),
  };
  for (const [name, make] of Object.entries(variants)) {
    const { a, b } = await pair();
    const B = mk(b, idB);
    raw(a);
    const exporter = a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0));
    let bytes;
    if (name === 'p384') bytes = forgedRekey(null, { oldKey: idA.privateKey, newKey: crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }), exporter });
    else bytes = make();
    a.write(bytes);
    assert.strictEqual(await closed(B.conn), 'bad_rekey', name);
    assert.strictEqual(B.ops.rec.offered.length, 0, name);
  }
});

test('conn: close is idempotent and emits close once', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  mk(b, idB);
  let n = 0;
  A.on('close', () => n++);
  A.close('one');
  A.close('two');
  await sleep(50);
  assert.strictEqual(n, 1);
  assert.strictEqual(A.closeReason, 'one');
});

// ---------------- floods ----------------

test('conn: a peer that pauses its socket and sends PINGs never makes our write queue grow past the bound; closed backpressure', async () => {
  const { a, b } = await pair();
  const BOUND = 16 * 1024;
  const A = mk(a, idA, { controlBufferMax: BOUND, pingLimit: 1e9 }); // the ping limit is out of the way here
  b.on('error', () => {});
  b.pause(); // the peer never reads
  let max = 0;
  const w = a.write.bind(a);
  a.write = (...args) => { const r = w(...args); if (a.writableLength > max) max = a.writableLength; return r; };
  const f = frame.encode(T.PING, { n: crypto.randomBytes(16).toString('base64url') });
  const batch = Buffer.concat(new Array(200).fill(f));
  const deadline = Date.now() + 25000;
  while (!A.conn.closed && Date.now() < deadline) {
    if (b.destroyed || !b.writable) break;
    if (!b.write(batch)) await new Promise((r) => b.once('drain', r).once('close', r));
    else await new Promise((r) => setImmediate(r));
  }
  assert.strictEqual(A.conn.closeReason, 'backpressure');
  assert.ok(max <= BOUND + 256, `queue grew to ${max}`);
  assert.ok(max > 0);
});

test('conn: 11 PINGs inside a second close with ping_flood; 10 are fine', async () => {
  const p1 = await pair();
  const ok = mk(p1.b, idB);
  const peer1 = raw(p1.a);
  const ping = () => frame.encode(T.PING, { n: crypto.randomBytes(16).toString('base64url') });
  p1.a.write(Buffer.concat(new Array(10).fill(0).map(ping)));
  for (let i = 0; i < 10; i++) await peer1.next(T.PONG);
  assert.strictEqual(ok.conn.closed, false);
  ok.conn.close('x');

  const { a, b } = await pair();
  const B = mk(b, idB);
  raw(a);
  a.write(Buffer.concat(new Array(11).fill(0).map(ping)));
  assert.strictEqual(await Promise.race([closed(B.conn), sleep(3000).then(() => 'still open')]), 'ping_flood');
});

test('conn: a second REKEY inside the window closes with rekey_flood; one after the window is accepted', async () => {
  const { a, b } = await pair();
  const peer = raw(a);
  const B = mk(b, idB, { rekeyIntervalMs: 60000 });
  const exporter = a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0));
  const k1 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  a.write(forgedRekey(a, { oldKey: idA.privateKey, newKey: k1, exporter }));
  await peer.next(T.REKEY_ACK);
  const k2 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  a.write(forgedRekey(a, { oldKey: idA.privateKey, newKey: k2, exporter }));
  assert.strictEqual(await Promise.race([closed(B.conn), sleep(3000).then(() => 'still open')]), 'rekey_flood');
  assert.strictEqual(B.ops.rec.offered.length, 1);

  // with a tiny window, a second one later is fine
  const p2 = await pair();
  const peer2 = raw(p2.a);
  const B2 = mk(p2.b, idB, { rekeyIntervalMs: 30 });
  const ex2 = p2.a.exportKeyingMaterial(32, LABEL, Buffer.alloc(0));
  p2.a.write(forgedRekey(p2.a, { oldKey: idA.privateKey, newKey: k1, exporter: ex2 }));
  await peer2.next(T.REKEY_ACK);
  await sleep(60);
  p2.a.write(forgedRekey(p2.a, { oldKey: idA.privateKey, newKey: k2, exporter: ex2 }));
  await peer2.next(T.REKEY_ACK);
  assert.strictEqual(B2.conn.closed, false);
  B2.conn.close('x');
});

test('a slow but reading peer keeps the link through a multi-MiB APP transfer with pings every 200 ms (only control bytes count)', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA);
  const B = mk(b, idB);
  // B reads slowly: 64 KiB every 20 ms
  B.conn.stream.pause();
  const slow = setInterval(() => { let c; let n = 0; while (n < 65536 && (c = B.conn.stream.read()) !== null) n += c.length; }, 20);
  let received = 0;
  B.conn.stream.on('data', () => {});
  const total = 6 * 1024 * 1024;
  const done = new Promise((resolve) => { const t = setInterval(() => { if (received >= total || A.conn.closed) { clearInterval(t); resolve(); } }, 50); });
  const origRead = B.conn.stream.read.bind(B.conn.stream);
  B.conn.stream.read = (...x) => { const c = origRead(...x); if (c) received += c.length; return c; };
  const pings = setInterval(() => { A.conn.ping(5000); B.conn.ping(5000); }, 200);
  A.conn.stream.write(crypto.randomBytes(total));
  await done;
  clearInterval(pings); clearInterval(slow);
  assert.strictEqual(A.conn.closed, false, `A closed: ${A.conn.closeReason}`);
  assert.strictEqual(B.conn.closed, false, `B closed: ${B.conn.closeReason}`);
  assert.ok(received >= total, `received ${received}`);
  A.conn.close('done'); B.conn.close('done');
});

// ---------------- conn: closed by the peer, closeFlushed ----------------

test('conn: close emits fromPeer true only when the peer sent CLOSE; local close, socket end are false', async () => {
  // peer sends CLOSE 'removed'
  {
    const { a, b } = await pair();
    const A = mk(a, idA).conn;
    const B = mk(b, idB).conn;
    const got = new Promise((resolve) => A.once('close', (reason, info) => resolve({ reason, info })));
    B.close('removed');
    const r = await got;
    assert.strictEqual(r.reason, 'removed');
    assert.strictEqual(r.info.fromPeer, true);
    assert.strictEqual(A.closedByPeer, true);
    assert.strictEqual(B.closedByPeer, false);
  }
  // local close
  {
    const { a, b } = await pair();
    const A = mk(a, idA).conn;
    mk(b, idB);
    const got = new Promise((resolve) => A.once('close', (reason, info) => resolve({ reason, info })));
    A.close('removed');
    const r = await got;
    assert.strictEqual(r.info.fromPeer, false);
    assert.strictEqual(A.closedByPeer, false);
  }
  // the socket just goes away (no CLOSE frame)
  {
    const { a, b } = await pair();
    const A = mk(a, idA).conn;
    const got = new Promise((resolve) => A.once('close', (reason, info) => resolve({ reason, info })));
    b.destroy();
    const r = await got;
    assert.strictEqual(r.info.fromPeer, false);
    assert.strictEqual(A.closedByPeer, false);
  }
});

test('conn: closeFlushed resolves true when the CLOSE frame is written, and the peer sees it', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  const B = mk(b, idB).conn;
  const gotB = new Promise((resolve) => B.once('close', (reason, info) => resolve({ reason, info })));
  assert.strictEqual(await A.closeFlushed('removed', 2000), true);
  assert.strictEqual(A.closed, true);
  assert.strictEqual(A.closeReason, 'removed');
  const r = await gotB;
  assert.strictEqual(r.reason, 'removed');
  assert.strictEqual(r.info.fromPeer, true);
});

test('conn: closeFlushed is false when already closed', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  mk(b, idB);
  A.close('first');
  assert.strictEqual(await A.closeFlushed('removed', 2000), false);
  assert.strictEqual(A.closeReason, 'first');
});

test('conn: closeFlushed is false and closes when the socket is not writable', async () => {
  const { a, b } = await pair();
  const A = mk(a, idA).conn;
  mk(b, idB);
  a.destroy();
  // the conn may already have seen the socket close; either way the answer is false and it is closed
  assert.strictEqual(await A.closeFlushed('removed', 2000), false);
  assert.strictEqual(A.closed, true);
});

test('conn: closeFlushed gives up after timeoutMs when the socket never finishes, and still closes', async () => {
  const { EventEmitter } = require('node:events');
  const fake = new EventEmitter();
  Object.assign(fake, { writable: true, destroyed: false, remoteAddress: '127.0.0.1', ended: 0 });
  fake.write = () => true;
  fake.end = () => { fake.ended++; };   // never emits 'finish'
  fake.destroy = () => { if (fake.destroyed) return; fake.destroyed = true; fake.writable = false; };
  fake.pause = () => {}; fake.resume = () => {};
  const conn = createConn({ socket: fake, linkId: 'lk_test', role: 'dialer', epoch: 1, exporter: Buffer.alloc(32), keyOps: {} });
  const t0 = Date.now();
  const res = await conn.closeFlushed('removed', 150);
  const took = Date.now() - t0;
  assert.strictEqual(res, false);
  assert.ok(took >= 100 && took < 1000, `took ${took} ms`);
  assert.strictEqual(conn.closed, true);
  assert.strictEqual(conn.closeReason, 'removed');
  assert.strictEqual(fake.ended, 1);
  await sleep(700);   // close() destroys the socket after its own 500 ms guard
  assert.strictEqual(fake.destroyed, true);
});
