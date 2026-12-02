'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createTransfers, FILE_ID, HEX64 } = require('../lib/net/msg/transfer');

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
  assert.strictEqual(r.credit.error, 'invalid_params');   // out of order (index > next) is excess credit now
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
  assert.deepStrictEqual(r.credit, { transfer: T, next: 1, limit: 4 });   // size 30000 = 4 chunks, so the limit is capped at chunkCount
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

// ---------- credit semantics, expiry, purpose, retention, sender limits ----------

const B = (i, fill) => { const d = Buffer.alloc(8192, fill === undefined ? i + 1 : fill); return { sha256: sha(d), data: d.toString('base64') }; };
const ck = (rx, T, i) => rx.chunk(Object.assign({ transfer: T, index: i }, B(i)));
const beginN = (rx, T, chunks, name) => rx.begin({ transfer: T, name: name || 'x', size: chunks * 8192, sha256: 'e'.repeat(64) });
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

test('exports FILE_ID and HEX64', () => {
  assert.ok(FILE_ID.test('a'.repeat(32)) && !FILE_ID.test('A'.repeat(32)) && !FILE_ID.test('a'.repeat(31)));
  assert.ok(HEX64.test('0'.repeat(64)) && !HEX64.test('0'.repeat(63)));
});

test('correct peer: grant {0,4}, send 0, credit {1,5}, send 1..4 all accepted', () => {
  const { mk } = setup();
  const rx = mk(L1);
  const T = 'c1'.repeat(16);
  beginN(rx, T, 10);
  assert.deepStrictEqual(rx.grant(T), { transfer: T, next: 0, limit: 4 });
  assert.deepStrictEqual(ck(rx, T, 0).credit, { transfer: T, next: 1, limit: 5 });
  for (let i = 1; i <= 4; i++) {
    const r = ck(rx, T, i);
    assert.deepStrictEqual(r.credit, { transfer: T, next: i + 1, limit: Math.min(10, i + 5) }, 'chunk ' + i);
  }
  // the limit never shrinks and never exceeds the chunk count
  for (let i = 5; i < 10; i++) assert.ok(!ck(rx, T, i).credit.error);
  assert.deepStrictEqual(rx.grant(T), { transfer: T, next: 10, limit: 10 });
});

test('rewind grant: limit = next+min(4,remaining); a stale in-flight chunk is ignored without kill or credit change', () => {
  const { mk, db } = setup();
  const rx = mk(L1);
  const T = 'c2'.repeat(16);
  beginN(rx, T, 10);
  for (let i = 0; i < 3; i++) ck(rx, T, i);
  const g = rx.grant(T, { rewind: true });
  assert.deepStrictEqual(g, { transfer: T, next: 3, limit: 7, rewind: true });
  const before = db.prepare('SELECT next, granted, state FROM transfers WHERE transfer=?').get(T);
  const r = ck(rx, T, 1);   // old chunk still in flight
  assert.ok(r.ignored && !r.credit.error);
  assert.deepStrictEqual(db.prepare('SELECT next, granted, state FROM transfers WHERE transfer=?').get(T), before);
  assert.strictEqual(before.state, 'partial');
  assert.deepStrictEqual(ck(rx, T, 3).credit, { transfer: T, next: 4, limit: 8 });
  // near the end the rewind window is the remaining chunks
  for (let i = 4; i < 9; i++) ck(rx, T, i);
  assert.deepStrictEqual(rx.grant(T, { rewind: true }), { transfer: T, next: 9, limit: 10, rewind: true });
});

test('index beyond the granted limit or ahead of next -> invalid_params, partial removed', () => {
  const { mk, db, dir } = setup();
  const rx = mk(L1);
  const T = 'c3'.repeat(16);
  beginN(rx, T, 10);
  assert.deepStrictEqual(ck(rx, T, 4).credit, { transfer: T, next: 0, limit: 0, error: 'invalid_params' });
  assert.strictEqual(db.prepare('SELECT state FROM transfers WHERE transfer=?').get(T).state, 'aborted');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  // index == next but not granted (credit withheld, e.g. driving)
  const T2 = 'c4'.repeat(16);
  beginN(rx, T2, 10);
  db.prepare('UPDATE transfers SET granted=0 WHERE transfer=?').run(T2);
  assert.strictEqual(ck(rx, T2, 0).credit.error, 'invalid_params');
});

test('granted limit is persisted with the row', () => {
  const { mk, db } = setup();
  const rx = mk(L1);
  const T = 'c5'.repeat(16);
  beginN(rx, T, 10);
  assert.strictEqual(db.prepare('SELECT granted FROM transfers WHERE transfer=?').get(T).granted, 4);
  ck(rx, T, 0);
  assert.strictEqual(db.prepare('SELECT granted FROM transfers WHERE transfer=?').get(T).granted, 5);
  assert.strictEqual(mk(L1).chunk(Object.assign({ transfer: T, index: 5 }, B(5))).credit.error, 'invalid_params');   // a restarted engine still enforces it
});

test('24 h without progress frees the slot, the file and the reservation', () => {
  let t = 1000000;
  const { mk, dir } = setup();
  const rx = mk(L1, { now: () => t, limits: { fileMax: 1000000, linkQuota: 20000 } });
  const A = 'd1'.repeat(16); const Bt = 'd2'.repeat(16); const C = 'd3'.repeat(16);
  assert.ok(!beginN(rx, A, 1).error);
  assert.ok(!beginN(rx, Bt, 1).error);
  assert.strictEqual(beginN(rx, C, 1).error, 'busy');
  t += 23 * HOUR;
  ck(rx, Bt, 0);                       // progress keeps B alive
  assert.strictEqual(beginN(rx, C, 1).error, 'busy');
  t += HOUR + 1000;                    // A: 24 h + 1 s without progress
  assert.strictEqual(rx.sweep(), 1);
  assert.strictEqual(rx.grant(A).error, 'denied');
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.includes(A)), []);
  assert.ok(!beginN(rx, C, 1).error);   // slot free
});

test('inactivity sweep runs on begin and from the start()/stop() timer', () => {
  let t = 5000000;
  let cb = null; let cleared = false;
  const timers = { setInterval: (fn) => { cb = fn; return { unref() {} }; }, clearInterval: () => { cleared = true; } };
  const { mk, db } = setup();
  const rx = mk(L1, { now: () => t, timers });
  const A = 'd4'.repeat(16);
  beginN(rx, A, 1);
  rx.start(); rx.start();
  t += 25 * HOUR;
  cb();
  assert.strictEqual(db.prepare('SELECT state FROM transfers WHERE transfer=?').get(A).state, 'aborted');
  rx.stop();
  assert.ok(cleared);
  const Cn = 'd5'.repeat(16);
  beginN(rx, Cn, 1);
  t += 25 * HOUR;
  beginN(rx, 'd6'.repeat(16), 1);      // begin sweeps
  assert.strictEqual(db.prepare('SELECT state FROM transfers WHERE transfer=?').get(Cn).state, 'aborted');
});

async function publish(rx, tx, name, bytes) {
  const w = wire(tx, rx);
  return tx.send({ name, bytes, rpc: w.rpc, sendChunk: w.sendChunk });
}

test('purpose mismatch -> read null, remove false; matching or absent purpose works', async () => {
  const { mk } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const bytes = crypto.randomBytes(500);
  const r = await publish(rx, tx, 'model-request', bytes);
  assert.strictEqual(rx.read(r.fileId, r.sha256, { purpose: 'model-result' }), null);
  assert.strictEqual(rx.remove(r.fileId, { purpose: 'model-result' }), false);
  assert.deepStrictEqual(rx.read(r.fileId, r.sha256, { purpose: 'model-request' }), bytes);
  assert.deepStrictEqual(rx.read(r.fileId, r.sha256), bytes);
  assert.strictEqual(rx.remove(r.fileId, { purpose: 'model-request' }), true);
});

test('a file from an older generation cannot be read, is removed only with anyGeneration, and still counts toward quota', async () => {
  const { mk, dir } = setup();
  const old = mk(L1, { generation: 1 });
  const r = await publish(old, mk(L1, { generation: 1 }), 'x', crypto.randomBytes(3000));
  assert.ok(old.read(r.fileId, r.sha256), 'its own generation reads it');
  const cur = mk(L1, { generation: 2, limits: { fileMax: 1000000, linkQuota: 4000 } });
  assert.strictEqual(cur.read(r.fileId, r.sha256), null, 'not consumable by the current generation');
  assert.strictEqual(cur.read(r.fileId, r.sha256, { purpose: 'x' }), null);
  assert.strictEqual(cur.begin({ transfer: 'e1'.repeat(16), name: 'y', size: 2000, sha256: 'e'.repeat(64) }).error, 'quota');
  assert.strictEqual(mk(L2, { generation: 2 }).read(r.fileId, r.sha256), null);
  assert.strictEqual(cur.remove(r.fileId), false, 'without anyGeneration remove is current-generation only');
  assert.strictEqual(cur.remove(r.fileId, { purpose: 'x' }), false);
  assert.ok(fs.readdirSync(dir).includes(r.fileId));
  assert.strictEqual(cur.remove(r.fileId, { purpose: 'other', anyGeneration: true }), false, 'the purpose still applies');
  assert.strictEqual(cur.remove(r.fileId, { purpose: 'x', anyGeneration: true }), true);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f === r.fileId), []);
  assert.ok(!cur.begin({ transfer: 'e1'.repeat(16), name: 'y', size: 2000, sha256: 'e'.repeat(64) }).error);
});

test('an older generation\'s model file is deleted by the sweep after 30 minutes; the current generation reads and removes its own', async () => {
  let t = 50000000;
  const { mk, dir } = setup();
  const o = { now: () => t };
  const old = mk(L1, Object.assign({ generation: 1 }, o));
  const r = await publish(old, mk(L1, Object.assign({ generation: 1 }, o)), 'model-result', crypto.randomBytes(500));
  const cur = mk(L1, Object.assign({ generation: 2 }, o));
  const mine = await publish(cur, mk(L1, Object.assign({ generation: 2 }, o)), 'model-result', crypto.randomBytes(400));
  assert.strictEqual(cur.read(r.fileId, r.sha256), null);
  assert.ok(cur.read(mine.fileId, mine.sha256));
  assert.strictEqual(cur.remove(mine.fileId, { purpose: 'model-result' }), true);
  t += 31 * MIN;
  assert.strictEqual(cur.sweep(), 1);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('model-* files older than 30 minutes are swept; quota is freed; other names untouched', async () => {
  let t = 9000000;
  const { mk, dir, db } = setup();
  const o = { now: () => t, limits: { fileMax: 1000000, linkQuota: 7000 } };
  const rx = mk(L1, o); const tx = mk(L1, o);
  const res = await publish(rx, tx, 'model-result', crypto.randomBytes(3000));
  const req = await publish(rx, tx, 'model-request', crypto.randomBytes(2000));
  const keep = await publish(rx, tx, 'report', crypto.randomBytes(1000));
  assert.strictEqual(rx.begin({ transfer: 'e2'.repeat(16), name: 'z', size: 2000, sha256: 'e'.repeat(64) }).error, 'quota');
  t += 29 * MIN;
  assert.strictEqual(rx.sweep(), 0);
  t += 2 * MIN;                         // 31 minutes
  assert.strictEqual(rx.sweep(), 2);
  assert.strictEqual(rx.read(res.fileId, res.sha256), null);
  assert.strictEqual(rx.read(req.fileId, req.sha256), null);
  assert.ok(rx.read(keep.fileId, keep.sha256));
  assert.deepStrictEqual(fs.readdirSync(dir), [keep.fileId]);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM transfers').get().n, 3 - 2 + 0);
  assert.ok(!rx.begin({ transfer: 'e2'.repeat(16), name: 'z', size: 2000, sha256: 'e'.repeat(64) }).error);   // quota free
});

test('expireOnBoot deletes old published model-* files and purges aborted rows', async () => {
  let t = 20000000;
  const { mk, dir, db } = setup();
  const o = { now: () => t };
  const rx = mk(L1, o); const tx = mk(L1, o);
  const res = await publish(rx, tx, 'model-result', crypto.randomBytes(100));
  const keep = await publish(rx, tx, 'other', crypto.randomBytes(100));
  rx.begin({ transfer: 'e3'.repeat(16), name: 'p', size: 10, sha256: 'e'.repeat(64) });
  rx.abort({ transfer: 'e3'.repeat(16) });
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM transfers WHERE state='aborted'").get().n, 1);
  t += 31 * MIN;
  const rx2 = mk(L1, o);
  rx2.expireOnBoot();
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM transfers WHERE state='aborted'").get().n, 0);
  assert.strictEqual(rx2.read(res.fileId, res.sha256), null);
  assert.ok(rx2.read(keep.fileId, keep.sha256));
  assert.deepStrictEqual(fs.readdirSync(dir), [keep.fileId]);
});

test('at most two active outbound sends; a third waits until one ends', async () => {
  const { mk } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  w.dropCredits = true;
  const run = () => tx.send({ name: 'x', bytes: crypto.randomBytes(20000), rpc: w.rpc, sendChunk: w.sendChunk });
  const p1 = run(); const p2 = run(); const p3 = run();
  const rej = [p1, p2].map((p) => p.catch((e) => e.code));
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(w.begins.length, 2, 'third has not begun');
  const first = w.begins[0].transfer;
  await tx.cancel(first);
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(w.begins.length, 3, 'third began once a slot freed');
  tx.failAll('closed');
  assert.strictEqual(await p3.catch((e) => e.code), 'closed');
  await Promise.all(rej);
});

test('failAll rejects every pending send (running and queued) with the code and forgets them', async () => {
  const { mk } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  w.dropCredits = true;
  const ps = [1, 2, 3].map(() => tx.send({ name: 'x', bytes: crypto.randomBytes(20000), rpc: w.rpc, sendChunk: w.sendChunk }).then(() => 'ok', (e) => e.code));
  for (let i = 0; i < 10; i++) await tick();
  tx.failAll('session_closed');
  assert.deepStrictEqual(await Promise.all(ps), ['session_closed', 'session_closed', 'session_closed']);
  assert.strictEqual(w.begins.length, 2, 'the queued send never began');
  assert.strictEqual(await tx.resumeSend(w.begins[0].transfer), false);   // forgotten
  tx.onCredit({ transfer: w.begins[0].transfer, next: 0, limit: 4 });     // no throw, no effect
});

function fakeTimers() {
  const f = { list: [], setTimeout(fn, ms) { const t = { fn, ms, off: false, unref() {} }; f.list.push(t); return t; }, clearTimeout(t) { if (t) t.off = true; } };
  // fire() runs the stall timers (30 s); fireDeadline() the overall upload deadline (600 s)
  const run = (pick) => () => { const ts = f.list.filter((t) => !t.off && pick(t)); for (const t of ts) { t.off = true; t.fn(); } f.list = f.list.filter((t) => !t.off); return ts.length; };
  f.fire = run((t) => t.ms < 600000);
  f.fireDeadline = run((t) => t.ms >= 600000);
  return f;
}

test('stall: 30 s without credit -> resumeSend once, another 30 s -> stalled + files.abort', async () => {
  const { mk } = setup();
  const rx = mk(L1);
  const ft = fakeTimers();
  const tx = mk(L1, { timers: ft });
  const w = wire(tx, rx);
  const methods = [];
  const rpc = (m, p) => { methods.push(m.split('.').pop()); return w.rpc(m, p); };
  w.dropCredits = true;
  const p = tx.send({ name: 'x', bytes: crypto.randomBytes(50000), rpc, sendChunk: w.sendChunk });
  const res = p.then(() => 'ok', (e) => e.code);
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(ft.fire(), 1);    // first 30 s
  for (let i = 0; i < 10; i++) await tick();
  assert.deepStrictEqual(methods.filter((m) => m === 'resume'), ['resume']);
  assert.ok(!methods.includes('abort'));
  assert.strictEqual(ft.fire(), 1);    // second 30 s, still no credit
  assert.strictEqual(await res, 'stalled');
  for (let i = 0; i < 10; i++) await tick();
  assert.ok(methods.includes('abort'));
  assert.strictEqual(rx.grant(w.lastTransfer).error, 'denied');
  assert.strictEqual(methods.filter((m) => m === 'resume').length, 1);
});

test('stall: credit progress restarts the clock (no stall while credits arrive)', async () => {
  const { mk } = setup();
  const rx = mk(L1);
  const ft = fakeTimers();
  const tx = mk(L1, { timers: ft });
  const w = wire(tx, rx);
  const bytes = crypto.randomBytes(100000);
  const p = tx.send({ name: 'x', bytes, rpc: w.rpc, sendChunk: w.sendChunk });
  const r = await p;
  assert.strictEqual(r.size, bytes.length);
  assert.strictEqual(ft.list.filter((t) => !t.off).length, 0, 'timer cleared when the send ends');
});

test('abort signal: running send -> files.abort and rejects aborted; queued send leaves the queue; already aborted rejects at once', async () => {
  const { mk } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  w.dropCredits = true;
  const c1 = new AbortController(); const c3 = new AbortController();
  const run = (signal) => tx.send({ name: 'x', bytes: crypto.randomBytes(20000), rpc: w.rpc, sendChunk: w.sendChunk, signal });
  const p1 = run(c1.signal).then(() => 'ok', (e) => e.code);
  const p2 = run().then(() => 'ok', (e) => e.code);
  const p3 = run(c3.signal).then(() => 'ok', (e) => e.code);
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(w.begins.length, 2);
  c3.abort();
  assert.strictEqual(await p3, 'aborted');
  c1.abort();
  assert.strictEqual(await p1, 'aborted');
  for (let i = 0; i < 10; i++) await tick();
  assert.strictEqual(rx.grant(w.begins[0].transfer).error, 'denied');
  assert.strictEqual(w.begins.length, 2, 'the aborted queued send never began');
  const pre = new AbortController(); pre.abort();
  await assert.rejects(run(pre.signal), (e) => e.code === 'aborted');
  tx.failAll('closed');
  assert.strictEqual(await p2, 'closed');
});

test('receiver.nameOf returns the stored name of a transfer of this link, any generation, else null', async () => {
  const bytes = crypto.randomBytes(100);
  const { mk } = setup();
  const rx = mk(L1); const tx = mk(L1);
  const w = wire(tx, rx);
  await tx.send({ name: 'model-request', bytes, rpc: w.rpc, sendChunk: w.sendChunk });
  assert.strictEqual(rx.receiver.nameOf(w.lastTransfer), 'model-request');
  assert.strictEqual(mk(L1, { generation: 2 }).receiver.nameOf(w.lastTransfer), 'model-request');   // another generation of the same link
  assert.strictEqual(mk(L2).receiver.nameOf(w.lastTransfer), null);   // another link
  assert.strictEqual(rx.receiver.nameOf('c'.repeat(32)), null);
  assert.strictEqual(rx.receiver.nameOf('nope'), null);
});

// ── round 2: stall credit rule, upload deadline, onExpire ─────────────────────────────────────────────────────────────────────────

/** A sender wired to a scripted peer: begin/resume answer next 0, nothing ever credits unless the test injects it. */
function scripted(tx) {
  const w = { methods: [], transfer: null };
  w.rpc = async (m, params) => {
    const k = m.split('.').pop();
    w.methods.push(k);
    if (k === 'begin') w.transfer = params.transfer;
    await tick();
    return k === 'begin' || k === 'resume' ? { next: 0 } : {};
  };
  w.sendChunk = () => true;
  w.start = (bytes) => tx.send({ name: 'x', bytes, rpc: w.rpc, sendChunk: w.sendChunk }).then(() => 'ok', (e) => e.code);
  return w;
}
const settleN = async () => { for (let i = 0; i < 10; i++) await tick(); };

test('stall: the same zero-width credit again and again does not restart the stall clock or the retry budget', async () => {
  const { mk } = setup();
  const ft = fakeTimers();
  const tx = mk(L1, { timers: ft });
  const w = scripted(tx);
  const res = w.start(crypto.randomBytes(50000));
  await settleN();
  tx.onCredit({ transfer: w.transfer, next: 0, limit: 4 });     // the first credit (no progress beyond the begin reply)
  assert.strictEqual(ft.fire(), 1);                              // 30 s: resume once
  await settleN();
  assert.strictEqual(w.methods.filter((m) => m === 'resume').length, 1);
  tx.onCredit({ transfer: w.transfer, next: 0, limit: 4 });     // the peer repeats itself: still no progress
  tx.onCredit({ transfer: w.transfer, next: 0, limit: 4 });
  assert.strictEqual(ft.fire(), 1);                              // the second 30 s: stalled, not a second resume
  assert.strictEqual(await res, 'stalled');
  await settleN();
  assert.strictEqual(w.methods.filter((m) => m === 'resume').length, 1);
  assert.ok(w.methods.includes('abort'));
});

test('stall: a credit whose next advances restarts the clock and the retry budget', async () => {
  const { mk } = setup();
  const ft = fakeTimers();
  const tx = mk(L1, { timers: ft });
  const w = scripted(tx);
  const res = w.start(crypto.randomBytes(50000));
  await settleN();
  assert.strictEqual(ft.fire(), 1);
  await settleN();
  assert.strictEqual(w.methods.filter((m) => m === 'resume').length, 1);
  tx.onCredit({ transfer: w.transfer, next: 1, limit: 5 });     // progress: the retry budget is back
  assert.strictEqual(ft.fire(), 1);
  await settleN();
  assert.strictEqual(w.methods.filter((m) => m === 'resume').length, 2, 'a second resume is allowed after progress');
  tx.onCredit({ transfer: w.transfer, next: 2, limit: 6 });
  assert.strictEqual(ft.fire(), 1);
  await settleN();
  assert.strictEqual(w.methods.filter((m) => m === 'resume').length, 3);
  tx.failAll('closed');
  assert.strictEqual(await res, 'closed');
});

test('upload deadline: 600 s per send, even while credits keep advancing: rejects stalled and aborts; no timer is left', async () => {
  const { mk } = setup();
  const ft = fakeTimers();
  const tx = mk(L1, { timers: ft });
  const w = scripted(tx);
  const res = w.start(crypto.randomBytes(100000));
  await settleN();
  for (let i = 1; i <= 5; i++) { tx.onCredit({ transfer: w.transfer, next: i, limit: i + 4 }); ft.fire(); await settleN(); }
  assert.strictEqual(ft.list.filter((t) => !t.off && t.ms >= 600000).length, 1, 'one deadline timer for this send');
  assert.strictEqual(ft.fireDeadline(), 1);
  assert.strictEqual(await res, 'stalled');
  await settleN();
  assert.ok(w.methods.includes('abort'));
  assert.strictEqual(ft.list.filter((t) => !t.off).length, 0);
  // a finished send clears its deadline: nothing to fire afterwards
  const rx = mk(L1); const ft2 = fakeTimers(); const tx2 = mk(L1, { timers: ft2 });
  const w2 = wire(tx2, rx);
  await tx2.send({ name: 'x', bytes: crypto.randomBytes(20000), rpc: w2.rpc, sendChunk: w2.sendChunk });
  assert.strictEqual(ft2.fireDeadline(), 0);
});

test('onExpire: called for a partial expired by the 24 h sweep, by boot, and for an unclaimed model file swept at 30 minutes; not for an abort', async () => {
  let t = 70000000;
  const { mk } = setup();
  const seen = [];
  const o = { now: () => t, onExpire: (transfer, name) => seen.push([transfer, name]) };
  const rx = mk(L1, o);
  const P = 'f1'.repeat(16), Q = 'f2'.repeat(16);
  assert.ok(!rx.begin({ transfer: P, name: 'model-request', size: 100, sha256: 'e'.repeat(64) }).error);
  t += 25 * HOUR;
  assert.strictEqual(rx.sweep(), 1);
  assert.deepStrictEqual(seen, [[P, 'model-request']]);
  assert.ok(!rx.begin({ transfer: Q, name: 'other', size: 100, sha256: 'e'.repeat(64) }).error);
  const rx2 = mk(L1, o);                                           // a restart
  rx2.expireOnBoot();
  assert.deepStrictEqual(seen[1], [Q, 'other']);
  const tx = mk(L1, o);
  const r = await publish(rx2, tx, 'model-result', crypto.randomBytes(300));   // a published result nobody claims
  seen.length = 0;
  t += 31 * MIN;
  rx2.sweep();
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0][1], 'model-result');
  assert.strictEqual(rx2.read(r.fileId, r.sha256), null);
  seen.length = 0;
  const R = 'f3'.repeat(16);
  rx2.begin({ transfer: R, name: 'model-request', size: 10, sha256: 'e'.repeat(64) });
  rx2.abort({ transfer: R });
  assert.deepStrictEqual(seen, [], 'a caller-driven abort is not an expiry on the engine\'s own');
});

test('onExpire that throws never breaks the sweep', async () => {
  let t = 80000000;
  const { mk } = setup();
  const rx = mk(L1, { now: () => t, onExpire: () => { throw new Error('boom'); } });
  rx.begin({ transfer: 'f4'.repeat(16), name: 'x', size: 10, sha256: 'e'.repeat(64) });
  t += 25 * HOUR;
  assert.strictEqual(rx.sweep(), 1);
});
