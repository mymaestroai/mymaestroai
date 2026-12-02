'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createTransfers } = require('../lib/net/msg/transfer');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tick = () => new Promise((r) => setImmediate(r));
const L1 = 'a'.repeat(32);
const L2 = 'b'.repeat(32);

function setup(extra) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xfer-'));
  const db = new Database(path.join(root, 'tasks.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  const dir = path.join(root, 'model-files');
  const mk = (linkId, o) => createTransfers(Object.assign({ db, dir, linkId, generation: 1, limits: { fileMax: 1000000, linkQuota: 5000000 } }, o || {}, extra || {}));
  return { root, db, dir, mk };
}

// in-process wire: sender -> receiver. Chunks and credits travel asynchronously.
function wire(sender, receiver, opts = {}) {
  const w = { maxOutstanding: 0, credits: [], chunks: [], lastNext: 0, dropCredits: false, begins: [], lastTransfer: null };
  const deliverCredit = (c) => {
    w.credits.push(c);
    if (w.dropAfter !== undefined && w.credits.length > w.dropAfter) { w.dropCredits = true; w.dropAfter = undefined; }
    if (w.dropCredits) return;
    setImmediate(() => sender.onCredit(c));
  };
  w.rpc = async (method, p) => {
    await tick();
    if (method.endsWith('begin')) {
      w.begins.push(p); w.lastTransfer = p.transfer;
      const r = receiver.begin(p);
      if (!r.error) setImmediate(() => deliverCredit(receiver.grant(p.transfer)));
      return r;
    }
    if (method.endsWith('resume')) {
      const r = receiver.resume(p);
      if (!r.error) setImmediate(() => deliverCredit(receiver.grant(p.transfer, { rewind: true })));
      return r;
    }
    if (method.endsWith('end')) return receiver.end(p);
    if (method.endsWith('abort')) return receiver.abort(p);
    throw new Error('unknown method ' + method);
  };
  w.sendChunk = (body) => {
    w.chunks.push(body.index);
    w.maxOutstanding = Math.max(w.maxOutstanding, body.index + 1 - w.lastNext);
    const b = opts.mutate ? opts.mutate(body) : body;
    setImmediate(() => {
      const r = receiver.chunk(b);
      if (!r.credit.error) w.lastNext = Math.max(w.lastNext, r.credit.next);
      deliverCredit(r.credit);
    });
    return true;
  };
  return w;
}

async function roundTrip(bytes) {
  const { mk } = setup();
  const rx = mk(L1);
  const tx = mk(L1);
  const w = wire(tx, rx);
  const reply = await tx.send({ name: 'model-request', bytes, rpc: w.rpc, sendChunk: w.sendChunk });
  assert.strictEqual(reply.size, bytes.length);
  assert.strictEqual(reply.sha256, sha(bytes));
  assert.match(reply.fileId, /^[0-9a-f]{32}$/);
  const got = rx.read(reply.fileId, reply.sha256);
  assert.ok(got && Buffer.compare(got, bytes) === 0);
  assert.ok(w.maxOutstanding <= 4, 'window ' + w.maxOutstanding);
  return { w, reply };
}

for (const n of [0, 1, 8192, 8193, 150000]) {
  test(`round trip ${n} bytes`, async () => {
    const { w } = await roundTrip(crypto.randomBytes(n));
    assert.strictEqual(w.chunks.length, Math.ceil(n / 8192));
  });
}

test('sender never exceeds the 4-chunk credit window and sends each chunk once', async () => {
  const { w } = await roundTrip(crypto.randomBytes(150000));
  assert.ok(w.maxOutstanding <= 4);
  assert.deepStrictEqual(w.chunks, [...Array(Math.ceil(150000 / 8192)).keys()]);
  for (const c of w.credits) assert.ok(c.limit >= c.next && c.limit <= c.next + 4);
});

test('files are 0600 in a 0700 directory; partials are renamed away', async () => {
  const bytes = crypto.randomBytes(20000);
  const { mk, dir } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  const r = await tx.send({ name: 'x', bytes, rpc: w.rpc, sendChunk: w.sendChunk });
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.join(dir, r.fileId)).mode & 0o777, 0o600);
  assert.deepStrictEqual(fs.readdirSync(dir), [r.fileId]);
});

test('end after success returns the identical handle', async () => {
  const bytes = crypto.randomBytes(100);
  const { mk } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  const r = await tx.send({ name: 'x', bytes, rpc: w.rpc, sendChunk: w.sendChunk });
  assert.deepStrictEqual(rx.end({ transfer: w.lastTransfer, sha256: sha(bytes) }), r);
  assert.deepStrictEqual(rx.begin(w.begins[0]).next, 1);
});

test('corrupted chunk -> integrity error, partial removed, reservation released', async () => {
  const { mk, dir, db } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx, { mutate: (b) => (b.index === 2 ? Object.assign({}, b, { data: Buffer.alloc(8192, 7).toString('base64') }) : b) });
  await assert.rejects(tx.send({ name: 'x', bytes: crypto.randomBytes(50000), rpc: w.rpc, sendChunk: w.sendChunk }), (e) => e.code === 'integrity');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  const row = db.prepare('SELECT state FROM transfers').get();
  assert.strictEqual(row.state, 'aborted');
  const bad = w.credits.find((c) => c.error);
  assert.deepStrictEqual(bad, { transfer: w.lastTransfer, next: 0, limit: 0, error: 'integrity' });
  // reservation released: the whole quota is available again
  const { mk: mk2 } = { mk };
  const r2 = mk2(L1, { limits: { fileMax: 1000000, linkQuota: 50000 } });
  assert.strictEqual(r2.begin({ transfer: 'c'.repeat(32), name: 'y', size: 50000, sha256: 'd'.repeat(64) }).next, 0);
});

test('bad index and overrun are refused', () => {
  const { mk } = setup();
  const rx = mk(L1);
  const data = Buffer.alloc(8192, 1);
  const T = '1'.repeat(32);
  rx.begin({ transfer: T, name: 'x', size: 100000, sha256: 'e'.repeat(64) });
  let r = rx.chunk({ transfer: T, index: 2, sha256: sha(data), data: data.toString('base64') });
  assert.strictEqual(r.credit.error, 'integrity');
  const T2 = '2'.repeat(32);
  rx.begin({ transfer: T2, name: 'x', size: 100000, sha256: 'e'.repeat(64) });
  r = rx.chunk({ transfer: T2, index: 9, sha256: sha(data), data: data.toString('base64') });
  assert.strictEqual(r.credit.error, 'invalid_params');
  const T3 = '3'.repeat(32);
  rx.begin({ transfer: T3, name: 'x', size: 10, sha256: 'e'.repeat(64) });
  r = rx.chunk({ transfer: T3, index: 0, sha256: sha(data), data: data.toString('base64') });
  assert.strictEqual(r.credit.error, 'invalid_params');
});

test('lost credits then resume -> completes', async () => {
  const bytes = crypto.randomBytes(100000);
  const { mk } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  const p = tx.send({ name: 'x', bytes, rpc: w.rpc, sendChunk: w.sendChunk });
  // let the first two credits through, then lose every credit until the resume
  w.dropAfter = 2;
  for (let i = 0; i < 20; i++) await tick();
  assert.ok(w.dropCredits, 'credits were dropped');
  const sentBefore = w.chunks.length;
  assert.ok(sentBefore < Math.ceil(bytes.length / 8192), 'sender stalled');
  w.dropCredits = false;
  assert.strictEqual(await tx.resumeSend(w.lastTransfer), true);
  const r = await p;
  assert.strictEqual(r.sha256, sha(bytes));
  assert.deepStrictEqual(rx.read(r.fileId, r.sha256), bytes);
});

test('resume returns the verified prefix', async () => {
  const { mk } = setup();
  const rx = mk(L1);
  const T = '4'.repeat(32);
  rx.begin({ transfer: T, name: 'x', size: 30000, sha256: 'e'.repeat(64) });
  const d = crypto.randomBytes(8192);
  const r = rx.chunk({ transfer: T, index: 0, sha256: sha(d), data: d.toString('base64') });
  assert.deepStrictEqual(r.credit, { transfer: T, next: 1, limit: 4 });
  assert.deepStrictEqual(rx.resume({ transfer: T, sha256: 'e'.repeat(64) }), { next: 1, chunkBytes: 8192 });
});

test('over fileMax -> file_too_large before any data', () => {
  const { mk, dir } = setup();
  const rx = mk(L1, { limits: { fileMax: 1000, linkQuota: 1e9 } });
  assert.deepStrictEqual(rx.begin({ transfer: '5'.repeat(32), name: 'x', size: 1001, sha256: 'e'.repeat(64) }), { error: 'file_too_large' });
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.strictEqual(rx.begin({ transfer: '5'.repeat(32), name: 'x', size: 1000, sha256: 'e'.repeat(64) }).next, 0);
});

test('quota counts partials and published files of the link', () => {
  const { mk } = setup();
  const rx = mk(L1, { limits: { fileMax: 1000, linkQuota: 1500 } });
  assert.strictEqual(rx.begin({ transfer: '6'.repeat(32), name: 'x', size: 1000, sha256: 'e'.repeat(64) }).next, 0);
  assert.deepStrictEqual(rx.begin({ transfer: '7'.repeat(32), name: 'x', size: 600, sha256: 'e'.repeat(64) }), { error: 'quota' });
  assert.deepStrictEqual(rx.abort({ transfer: '6'.repeat(32) }), { aborted: true });
  assert.strictEqual(rx.begin({ transfer: '7'.repeat(32), name: 'x', size: 600, sha256: 'e'.repeat(64) }).next, 0);
});

test('third concurrent transfer refused', () => {
  const { mk } = setup();
  const rx = mk(L1);
  const b = (c) => rx.begin({ transfer: c.repeat(32), name: 'x', size: 10, sha256: 'e'.repeat(64) });
  assert.ok(!b('1').error); assert.ok(!b('2').error);
  assert.ok(b('3').error);
  rx.abort({ transfer: '1'.repeat(32) });
  assert.ok(!b('3').error);
});

test('begin retries must agree on metadata', () => {
  const { mk } = setup();
  const rx = mk(L1);
  const p = { transfer: '8'.repeat(32), name: 'x', size: 10, sha256: 'e'.repeat(64) };
  assert.ok(!rx.begin(p).error);
  assert.ok(!rx.begin(p).error);
  assert.strictEqual(rx.begin(Object.assign({}, p, { size: 11 })).error, 'invalid_params');
});

test('expireOnBoot removes partials only', async () => {
  const bytes = crypto.randomBytes(5000);
  const { mk, dir, db } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  const done = await tx.send({ name: 'x', bytes, rpc: w.rpc, sendChunk: w.sendChunk });
  rx.begin({ transfer: '9'.repeat(32), name: 'p', size: 100, sha256: 'e'.repeat(64) });
  assert.strictEqual(fs.readdirSync(dir).length, 2);
  const rx2 = mk(L1);
  assert.strictEqual(rx2.expireOnBoot(), 1);
  assert.deepStrictEqual(fs.readdirSync(dir), [done.fileId]);
  assert.deepStrictEqual(rx2.read(done.fileId, done.sha256), bytes);
  assert.strictEqual(db.prepare("SELECT state FROM transfers WHERE transfer=?").get('9'.repeat(32)).state, 'aborted');
});

test('read with a wrong digest or from another link -> null; remove deletes', async () => {
  const bytes = crypto.randomBytes(300);
  const { mk, dir } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  const r = await tx.send({ name: 'x', bytes, rpc: w.rpc, sendChunk: w.sendChunk });
  assert.strictEqual(rx.read(r.fileId, sha(Buffer.from('nope'))), null);
  assert.strictEqual(rx.read(r.fileId, 'z'), null);
  assert.strictEqual(rx.read('../../etc/passwd', r.sha256), null);
  assert.strictEqual(mk(L2).read(r.fileId, r.sha256), null);
  assert.ok(rx.read(r.fileId, r.sha256));
  assert.strictEqual(rx.remove(r.fileId), true);
  assert.strictEqual(rx.read(r.fileId, r.sha256), null);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('bad names refused; empty file allowed', () => {
  const { mk } = setup();
  const rx = mk(L1);
  for (const name of ['.', '..', '', 'a/b', '/', 5, undefined]) {
    assert.deepStrictEqual(rx.begin({ transfer: 'f'.repeat(32), name, size: 1, sha256: 'e'.repeat(64) }), { error: 'invalid_params' }, String(name));
  }
  assert.strictEqual(rx.begin({ transfer: 'f'.repeat(32), name: 'model-request', size: 0, sha256: sha(Buffer.alloc(0)) }).next, 0);
});

test('end with wrong whole-file digest -> integrity, partial removed', () => {
  const { mk, dir } = setup();
  const rx = mk(L1);
  const d = Buffer.alloc(10, 3);
  const T = 'a1'.repeat(16);
  rx.begin({ transfer: T, name: 'x', size: 10, sha256: 'e'.repeat(64) });
  rx.chunk({ transfer: T, index: 0, sha256: sha(d), data: d.toString('base64') });
  assert.deepStrictEqual(rx.end({ transfer: T, sha256: 'e'.repeat(64) }), { error: 'integrity' });
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('sender cancel calls files.abort and rejects', async () => {
  const { mk } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  w.dropCredits = true;
  const p = tx.send({ name: 'x', bytes: crypto.randomBytes(50000), rpc: w.rpc, sendChunk: w.sendChunk });
  for (let i = 0; i < 5; i++) await tick();
  const rej = assert.rejects(p, (e) => e.code === 'canceled');
  await tx.cancel(w.lastTransfer);
  await rej;
  assert.strictEqual(rx.grant(w.lastTransfer).error, 'denied');
});

test('sender: refused begin rejects with the error code', async () => {
  const { mk } = setup();
  const rx = mk(L1, { limits: { fileMax: 10, linkQuota: 1e9 } }); const tx = mk(L1);
  const w = wire(tx, rx);
  await assert.rejects(tx.send({ name: 'x', bytes: Buffer.alloc(11), rpc: w.rpc, sendChunk: w.sendChunk }), (e) => e.code === 'file_too_large');
  assert.strictEqual(w.chunks.length, 0);
});
