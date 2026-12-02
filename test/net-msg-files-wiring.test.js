'use strict';
// File transfers in the message layer: frame validators for native credit and chunk, session routing of both (never stored),
// rpc capability rule for files.*, serve handlers over a FAKE engine. The real engine (transfer.js) is never required here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PassThrough, Duplex } = require('stream');
const { EventEmitter } = require('events');

const frame = require('../lib/net/msg/frame');
const hello = require('../lib/net/msg/hello');
const { createJournal } = require('../lib/net/msg/journal');
const { createSession } = require('../lib/net/msg/session');
const { createHandler } = require('../lib/net/msg/rpc');
const { createServe } = require('../lib/net/msg/serve');

const rid = hello.randomId;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting: ' + fn.toString().slice(0, 100));
    await sleep(5);
  }
}
const cleanups = [];
test.after(() => { for (const f of cleanups.reverse()) { try { f(); } catch (_) { /* ignore */ } } });

const H = (c) => crypto.createHash('sha256').update(c).digest('hex');
const T = () => rid();
const b64 = (n) => Buffer.alloc(n, 7).toString('base64');

// ---- frame validators ------------------------------------------------------------------------------
test('credit body: good ones accepted, bad ones refused', () => {
  const t = T();
  const good = [
    { transfer: t, next: 0, limit: 4 }, { transfer: t, next: 3, limit: 3 }, { transfer: t, next: 9, limit: 11, rewind: true },
    { transfer: t, next: 0, limit: 0, error: 'integrity' }, { transfer: t, next: 0, limit: 99, error: 'invalid_params' },
  ];
  for (const g of good) assert.ok(frame.validCredit(g), JSON.stringify(g));
  const bad = [
    {}, null, [], { transfer: t, next: 0 }, { transfer: 'x', next: 0, limit: 1 }, { transfer: t, next: 0, limit: 5 },
    { transfer: t, next: 4, limit: 3 }, { transfer: t, next: -1, limit: 1 }, { transfer: t, next: 1.5, limit: 2 },
    { transfer: t, next: 0, limit: 1, rewind: 'yes' }, { transfer: t, next: 0, limit: 1, error: 'bad error' },
    { transfer: t, next: 0, limit: 1, extra: 1 }, { transfer: t, next: Number.MAX_SAFE_INTEGER + 1, limit: 1 },
  ];
  for (const b of bad) assert.ok(!frame.validCredit(b), JSON.stringify(b));
});

test('chunk body: good ones accepted, bad ones refused', () => {
  const t = T(), sha = H('x');
  assert.ok(frame.validChunk({ transfer: t, index: 0, sha256: sha, data: b64(8192) }));
  assert.ok(frame.validChunk({ transfer: t, index: 5, sha256: sha, data: b64(1) }));
  assert.ok(frame.validChunk({ transfer: t, index: 5, sha256: sha, data: '' }));
  const bad = [
    { transfer: t, index: 0, sha256: sha, data: b64(8193) },
    { transfer: t, index: 0, sha256: sha, data: 'abc' },             // not padded
    { transfer: t, index: 0, sha256: sha, data: 'AB==' },            // non-canonical pad bits
    { transfer: t, index: 0, sha256: sha, data: 'AA AA' },
    { transfer: t, index: -1, sha256: sha, data: b64(4) },
    { transfer: t, index: 0, sha256: sha.toUpperCase(), data: b64(4) },
    { transfer: 'nope', index: 0, sha256: sha, data: b64(4) },
    { transfer: t, index: 0, sha256: sha },
    { transfer: t, index: 0, sha256: sha, data: b64(4), more: 1 },
    { transfer: t, index: 0, sha256: sha, data: 5 },
  ];
  for (const b of bad) assert.ok(!frame.validChunk(b), JSON.stringify(b).slice(0, 80));
});

test('encode/decode: a full 8192-byte chunk round-trips on lane 3 and a bad body is a bad frame', () => {
  const body = { transfer: T(), index: 2, sha256: H('x'), data: b64(8192) };
  const enc = frame.encodeFrame({ lane: 3, type: 'chunk', id: rid(), bodyObj: body });
  const d = frame.decodeFrame(enc.bytes.subarray(4));
  assert.deepStrictEqual(d.body, body);
  const credit = { transfer: T(), next: 1, limit: 3 };
  const c = frame.decodeFrame(frame.encodeFrame({ lane: 0, type: 'credit', id: rid(), bodyObj: credit }).bytes.subarray(4));
  assert.deepStrictEqual(c.body, credit);
  assert.throws(() => frame.encodeFrame({ lane: 0, type: 'credit', id: rid(), bodyObj: { transfer: T(), next: 0, limit: 9 } }), (e) => e.code === 'bad_frame');
  // a peer's bad credit: build the record by hand
  const raw = (type, lane, obj) => {
    const json = Buffer.from(JSON.stringify(obj));
    return Buffer.from(JSON.stringify({ v: 1, lane, type, id: rid(), body: json.toString('base64') }));
  };
  assert.throws(() => frame.decodeFrame(raw('credit', 0, { transfer: T(), next: 0, limit: 9 })), (e) => e.code === 'bad_frame');
  assert.throws(() => frame.decodeFrame(raw('chunk', 3, { transfer: T(), index: 0, sha256: H('x'), data: b64(8193) })), (e) => e.code === 'bad_frame');
  assert.throws(() => frame.decodeFrame(raw('chunk', 0, body)), (e) => e.code === 'bad_frame');   // chunks are lane 3 only
});

// ---- a real session pair ----------------------------------------------------------------------------
function tmpJournal(linkId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgf-'));
  const j = createJournal({ dataDir: dir });
  j.activate(linkId);
  cleanups.push(() => { try { j.close(); } catch (_) { /* ignore */ } });
  return j;
}
function makeConn(stream, exporter, onClose) {
  const ee = new EventEmitter();
  const conn = {
    stream, exporter, closed: null,
    close(reason) { if (conn.closed !== null) return; conn.closed = reason; try { onClose && onClose(); } catch (_) { /* ignore */ } ee.emit('close'); },
    on: (ev, fn) => ee.on(ev, fn),
  };
  return conn;
}
function baseHandler() {
  return {
    classify: () => null, admitStored: () => ({ decision: 'refused', reply: {} }), async dispatch() { return {}; },
    async handleUnstored(req) { return { jsonrpc: '2.0', id: req.id, result: {} }; },
    onNotification() {}, onReady() {}, onClose() {}, onReset() {},
  };
}
async function readyPair(hA, hB) {
  const linkId = 'link-' + rid();
  const exporter = crypto.randomBytes(32);
  const aToB = new PassThrough(), bToA = new PassThrough();
  const connA = makeConn(Duplex.from({ readable: bToA, writable: aToB }), exporter, () => { aToB.end(); });
  const connB = makeConn(Duplex.from({ readable: aToB, writable: bToA }), exporter, () => { bToA.end(); });
  const jA = tmpJournal(linkId), jB = tmpJournal(linkId);
  const sA = createSession({ conn: connA, linkId, kind: 'device', role: 'dialer', journal: jA, handler: hA });
  const sB = createSession({ conn: connB, linkId, kind: 'device', role: 'listener', journal: jB, handler: hB });
  cleanups.push(() => { sA.close('test_end'); sB.close('test_end'); });
  sA.start(); sB.start();
  await waitUntil(() => sA.phase === 'ready' && sB.phase === 'ready');
  return { linkId, connA, connB, jA, jB, sA, sB };
}

test('session pair: a chunk from A reaches B.onChunk, B\'s credit comes back to A.onCredit, neither is stored', async () => {
  const hA = Object.assign(baseHandler(), { credits: [], onCredit(b) { this.credits.push(b); } });
  const hB = Object.assign(baseHandler(), {
    chunks: [],
    onChunk(b) { this.chunks.push(b); return { transfer: b.transfer, next: b.index + 1, limit: b.index + 5 }; },
  });
  const p = await readyPair(hA, hB);
  const before = [p.jA.get(p.linkId).next, p.jB.get(p.linkId).next];
  const body = { transfer: T(), index: 0, sha256: H('x'), data: b64(8192) };
  assert.strictEqual(p.sA.sendChunk(body), true);
  await waitUntil(() => hB.chunks.length === 1 && hA.credits.length === 1);
  assert.deepStrictEqual(hB.chunks[0], body);
  assert.deepStrictEqual(hA.credits[0], { transfer: body.transfer, next: 1, limit: 5 });
  // explicit credit from A to B too (handler B has none: that would close), so use B -> A only
  assert.strictEqual(p.sB.sendCredit({ transfer: body.transfer, next: 1, limit: 5, rewind: true }), true);
  await waitUntil(() => hA.credits.length === 2);
  assert.strictEqual(hA.credits[1].rewind, true);
  await sleep(100);
  // never stored: no sequence consumed, no outbox row, no inbox row on either side
  assert.deepStrictEqual([p.jA.get(p.linkId).next, p.jB.get(p.linkId).next], before);
  assert.strictEqual(p.sA.phase, 'ready');
  assert.strictEqual(p.sB.phase, 'ready');
});

test('sendChunk / sendCredit refuse invalid bodies and a closed session; a handler without onChunk closes as unexpected_type', async () => {
  const hA = baseHandler(), hB = baseHandler();   // neither takes chunks
  const p = await readyPair(hA, hB);
  assert.strictEqual(p.sA.sendChunk({ transfer: 'x' }), false);
  assert.strictEqual(p.sA.sendCredit({ transfer: T(), next: 0, limit: 9 }), false);
  assert.strictEqual(p.sA.sendChunk({ transfer: T(), index: 0, sha256: H('x'), data: b64(10) }), true);
  await waitUntil(() => p.connB.closed === 'unexpected_type');
  p.sA.close('done');
  assert.strictEqual(p.sA.sendChunk({ transfer: T(), index: 0, sha256: H('x'), data: b64(10) }), false);
});

test('sendChunk returns false when too many chunks wait unwritten', async () => {
  const hA = baseHandler(), hB = Object.assign(baseHandler(), { onChunk() {} });
  const p = await readyPair(hA, hB);
  p.connA.stream.cork && p.connA.stream.cork();
  let queued = 0, refused = 0;
  for (let i = 0; i < 64; i++) { if (p.sA.sendChunk({ transfer: T(), index: i, sha256: H('x'), data: b64(8192) })) queued++; else refused++; }
  assert.ok(queued >= 1 && queued < 64 && refused > 0, `queued ${queued}`);
});

// ---- rpc + serve over a fake engine -------------------------------------------------------------------
function fakeEngine(log) {
  const eng = {
    receiver: {
      begin(p) { log.push(['begin', p]); return eng.beginReply || { transfer: p.transfer, chunkBytes: 8192, next: 0 }; },
      resume(p) { log.push(['resume', p]); return { next: 2, chunkBytes: 8192 }; },
      end(p) { log.push(['end', p]); return { fileId: 'f'.repeat(32), sha256: p.sha256, size: 5 }; },
      abort(p) { log.push(['abort', p]); return { aborted: true }; },
      chunk(b) { log.push(['chunk', b]); return { credit: { transfer: b.transfer, next: b.index + 1, limit: b.index + 5 } }; },
      grant(t) { return { transfer: t, next: 0, limit: 4 }; },
    },
    sender: { credits: [], onCredit(b) { eng.sender.credits.push(b); } },
  };
  return eng;
}
function fakeBudget(refuse) {
  const b = { reserved: [], settled: [], released: [], refuse: refuse || null };
  b.reserve = (r) => { if (b.refuse) return { ok: false, reason: b.refuse }; b.reserved.push(r); return { ok: true, handle: { id: 'h' + b.reserved.length } }; };
  b.settle = (h, u) => { b.settled.push([h.id, u]); };
  b.release = (h) => { b.released.push(h.id); };
  return b;
}
function serveSetup({ models = ['m/x'], accept, engine, caps, limits, budget, release } = {}) {
  const log = [];
  const eng = engine === undefined ? fakeEngine(log) : engine;
  const shares = { getLink: () => ({ state: 'active' }), sharesOf: () => ({ models, agents: [], limits }) };
  const bud = budget || fakeBudget();
  const serve = createServe({ linkId: 'L1', kind: 'install', shares, rules: {}, tasks: {}, journal: {}, transfers: () => eng, acceptModelResult: accept, releaseModelResult: release, budget: bud });
  const handler = createHandler({ linkId: 'L1', kind: 'install', serve, call: null });
  const credits = [];
  const session = { sendCredit(b) { credits.push(b); return true; } };
  const ctx = { linkId: 'L1', kind: 'install', caps: caps || ['models1'], session };
  let n = 0;
  const call = async (method, params, c) => {
    const req = { jsonrpc: '2.0', id: String(++n).padStart(32, '0'), method: 'x_maestro/files.' + method, params };
    const cx = c || ctx;
    const stored = handler.classify(req.method).stored;
    if (!stored) return handler.handleUnstored(req, cx);
    const a = handler.admitStored(req, cx);
    if (a.decision === 'refused') return a.reply;
    return handler.dispatch(a.intent, cx);
  };
  return { log, eng, call, credits, ctx, handler, bud, serve };
}
const beginP = (name, size = 5) => ({ transfer: T(), name, size, sha256: H('abcde') });
const errOf = (r) => r.error && r.error.message;

test('files.begin: refused without files1 and with models1 for another name; allowed for model-request when models are shared', async () => {
  const s = serveSetup();
  assert.strictEqual(errOf(await s.call('begin', beginP('notes.txt'))), 'unsupported');                 // models1, wrong name
  assert.strictEqual(errOf(await s.call('begin', beginP('notes.txt'), Object.assign({}, s.ctx, { caps: ['agents1'] }))), 'unsupported');   // no files1, no models1
  assert.strictEqual(errOf(await s.call('begin', beginP('model-request'), Object.assign({}, s.ctx, { caps: ['agents1'] }))), 'unsupported');
  assert.strictEqual(s.log.length, 0);
  const p = beginP('model-request');
  const r = await s.call('begin', p);
  assert.deepStrictEqual(r.result, { transfer: p.transfer, chunkBytes: 8192, next: 0 });
  await sleep(10);
  assert.deepStrictEqual(s.credits, [{ transfer: p.transfer, next: 0, limit: 4 }]);   // the first grant, after the reply
  // files1 takes any name
  const f = await s.call('begin', beginP('notes.txt'), Object.assign({}, s.ctx, { caps: ['files1'] }));
  assert.ok(f.result, JSON.stringify(f));
});

test('files.begin: model-request needs a shared model; model-result needs acceptModelResult to say yes', async () => {
  assert.strictEqual(errOf(await serveSetup({ models: [] }).call('begin', beginP('model-request'))), 'denied');
  assert.strictEqual(errOf(await serveSetup().call('begin', beginP('model-result'))), 'denied');                   // default hook: refuse
  assert.strictEqual(errOf(await serveSetup({ accept: () => false }).call('begin', beginP('model-result'))), 'denied');
  assert.strictEqual(errOf(await serveSetup({ accept: () => { throw new Error('x'); } }).call('begin', beginP('model-result'))), 'denied');
  const seen = [];
  const ok = serveSetup({ accept: (name, size) => { seen.push([name, size]); return true; } });
  const r = await ok.call('begin', beginP('model-result', 77));
  assert.ok(r.result, JSON.stringify(r));
  assert.deepStrictEqual(seen, [['model-result', 77]]);
});

test('files.begin: bad params, no engine, engine errors map to protocol errors', async () => {
  const s = serveSetup();
  const base = beginP('model-request');
  for (const bad of [Object.assign({}, base, { name: '..' }), Object.assign({}, base, { size: -1 }), Object.assign({}, base, { sha256: 'zz' }), Object.assign({}, base, { extra: 1 }), { transfer: base.transfer }]) {
    assert.strictEqual(errOf(await s.call('begin', bad)), 'invalid_params');
  }
  assert.strictEqual(errOf(await serveSetup({ engine: null }).call('begin', base)), 'unsupported');
  const q = serveSetup();
  q.eng.beginReply = { error: 'file_too_large' };
  assert.strictEqual(errOf(await q.call('begin', beginP('model-request'))), 'file_too_large');   // plainly, not 'quota'
  q.eng.beginReply = { error: 'quota' };
  assert.strictEqual(errOf(await q.call('begin', beginP('model-request'))), 'quota');
  q.eng.beginReply = { error: 'conflict' };
  assert.strictEqual(errOf(await q.call('begin', beginP('model-request'))), 'conflict');
  q.eng.beginReply = { error: 'weird' };
  assert.strictEqual(errOf(await q.call('begin', beginP('model-request'))), 'internal_error');
});

test('resume / end / abort under models1: only a transfer begun with a model name; files1 touches any', async () => {
  const s = serveSetup();
  const p = beginP('model-request');
  const unknown = { transfer: T(), sha256: H('abcde') };
  assert.strictEqual(errOf(await s.call('resume', unknown)), 'unsupported');
  assert.strictEqual(errOf(await s.call('end', unknown)), 'unsupported');
  assert.strictEqual(errOf(await s.call('abort', { transfer: unknown.transfer })), 'unsupported');
  await s.call('begin', p);
  await sleep(10);
  s.credits.length = 0;
  const r = await s.call('resume', { transfer: p.transfer, sha256: p.sha256 });
  assert.deepStrictEqual(r.result, { next: 2, chunkBytes: 8192 });
  await sleep(10);
  assert.strictEqual(s.credits.length, 1);   // a fresh grant after the resume reply
  const e = await s.call('end', { transfer: p.transfer, sha256: p.sha256 });
  assert.deepStrictEqual(e.result, { fileId: 'f'.repeat(32), sha256: p.sha256, size: 5 });
  assert.strictEqual(errOf(await s.call('abort', { transfer: p.transfer })), 'unsupported');   // forgotten after end
  const withFiles = Object.assign({}, s.ctx, { caps: ['files1'] });
  assert.deepStrictEqual((await s.call('abort', { transfer: unknown.transfer }, withFiles)).result, { aborted: true });
});

test('inbound chunk goes to the engine and its credit is returned; inbound credit goes to the sender', async () => {
  const s = serveSetup();
  const body = { transfer: T(), index: 3, sha256: H('x'), data: b64(10) };
  assert.deepStrictEqual(await s.handler.onChunk(body, s.ctx), { transfer: body.transfer, next: 4, limit: 8 });
  const c = { transfer: body.transfer, next: 1, limit: 3 };
  assert.strictEqual(s.handler.onCredit(c, s.ctx), undefined);
  assert.deepStrictEqual(s.eng.sender.credits, [c]);
  const off = serveSetup({ engine: null });
  assert.strictEqual(off.handler.onChunk(body, off.ctx), undefined);
});

// ---- review round: allowance bound to the transfer, limits, persisted purpose, budget, first grant ----------------------
test('model-result allowance: not asked when the receiver refuses (busy); asked once per transfer id; freed when the transfer fails or aborts', async () => {
  const asked = [], freed = [];
  const s = serveSetup({ accept: (n, z, t) => { asked.push(t); return true; }, release: (t) => freed.push(t) });
  const p1 = beginP('model-result');
  s.eng.beginReply = { error: 'busy' };
  assert.strictEqual(errOf(await s.call('begin', p1)), 'busy');
  assert.deepStrictEqual(asked, []);                                  // a busy receiver consumed nothing
  s.eng.beginReply = null;
  assert.ok((await s.call('begin', p1)).result);
  assert.deepStrictEqual(asked, [p1.transfer]);
  assert.ok((await s.call('begin', p1)).result);                      // retry of the same id: recognised, not asked again
  assert.deepStrictEqual(asked, [p1.transfer]);
  assert.strictEqual(s.bud.reserved.length, 1);                       // and not booked twice
  // an abort frees the slot (and the budget), so a new transfer id is asked
  assert.deepStrictEqual((await s.call('abort', { transfer: p1.transfer })).result, { aborted: true });
  assert.deepStrictEqual(freed, [p1.transfer]);
  assert.deepStrictEqual(s.bud.released, ['h1']);
  const p2 = beginP('model-result');
  assert.ok((await s.call('begin', p2)).result);
  assert.deepStrictEqual(asked, [p1.transfer, p2.transfer]);
  // an engine credit with an error (bad chunk: the engine dropped the partial) frees it too
  s.eng.receiver.chunk = () => ({ credit: { transfer: p2.transfer, next: 0, limit: 0, error: 'integrity' } });
  await s.handler.onChunk({ transfer: p2.transfer, index: 0, sha256: H('x'), data: b64(5) }, s.ctx);
  assert.deepStrictEqual(freed, [p1.transfer, p2.transfer]);
  // a refusal by the caller side: the transfer is aborted at the receiver and the budget given back
  const no = serveSetup({ accept: () => false });
  const p3 = beginP('model-result');
  assert.strictEqual(errOf(await no.call('begin', p3)), 'denied');
  assert.deepStrictEqual(no.log.filter((l) => l[0] === 'abort').map((l) => l[1].transfer), [p3.transfer]);
  assert.deepStrictEqual(no.bud.released, ['h1']);
  // a finished transfer keeps its allowance consumed and books its bytes
  const ok = serveSetup({ accept: () => true, release: (t) => freed.push('late' + t) });
  const p4 = beginP('model-result');
  await ok.call('begin', p4);
  await ok.call('end', { transfer: p4.transfer, sha256: p4.sha256 });
  assert.deepStrictEqual(ok.bud.settled, [['h1', { bytes: 5 }]]);
  assert.ok(!freed.some((x) => String(x).startsWith('late')));
});

test('file limits: model names 8,000,000 bytes; other names the share fileMb (default 25 MB); file_too_large is plain', async () => {
  const s = serveSetup();
  assert.strictEqual(errOf(await s.call('begin', beginP('model-request', 8000001))), 'file_too_large');
  assert.strictEqual(s.log.length, 0);                                // refused before the engine saw it
  assert.ok((await s.call('begin', beginP('model-request', 8000000))).result);
  const f = Object.assign({}, s.ctx, { caps: ['files1'] });
  assert.strictEqual(errOf(await s.call('begin', beginP('a.bin', 25000001), f)), 'file_too_large');
  assert.ok((await s.call('begin', beginP('a.bin', 25000000), f)).result);
  const small = serveSetup({ limits: { fileMb: 2 } });
  assert.strictEqual(errOf(await small.call('begin', beginP('a.bin', 2000001), f)), 'file_too_large');
  assert.ok((await small.call('begin', beginP('a.bin', 2000000), f)).result);
  const big = serveSetup({ limits: { fileMb: 100 } });
  assert.ok((await big.call('begin', beginP('a.bin', 60000000), f)).result);
  assert.strictEqual(errOf(await big.call('begin', beginP('model-request', 8000001))), 'file_too_large');   // model names stay at 8,000,000
});

test('resume / end / abort under models1: the purpose comes from the engine row (nameOf), not from memory', async () => {
  const s = serveSetup();
  const known = T(), other = T();
  s.eng.receiver.nameOf = (t) => (t === known ? 'model-result' : t === other ? 'notes.txt' : null);
  assert.ok((await s.call('resume', { transfer: known, sha256: H('abcde') })).result);   // never begun in this process
  assert.ok((await s.call('abort', { transfer: known })).result);
  assert.strictEqual(errOf(await s.call('end', { transfer: other, sha256: H('abcde') })), 'unsupported');
  assert.strictEqual(errOf(await s.call('resume', { transfer: T(), sha256: H('abcde') })), 'unsupported');
});

test('budget at begin: reserve with the size under agent _files; a refusal is quota and leaves no transfer; settled at end, released at abort', async () => {
  const s = serveSetup();
  const p = beginP('model-request', 1234);
  assert.ok((await s.call('begin', p)).result);
  assert.deepStrictEqual(s.bud.reserved.map((r) => [r.linkId, r.agent, r.estBytes]), [['L1', '_files', 1234]]);
  await s.call('end', { transfer: p.transfer, sha256: p.sha256 });
  assert.deepStrictEqual(s.bud.settled, [['h1', { bytes: 5 }]]);
  const f = Object.assign({}, s.ctx, { caps: ['files1'] });
  const q = beginP('doc.pdf', 99);
  assert.ok((await s.call('begin', q, f)).result);
  assert.strictEqual(s.bud.reserved[1].estBytes, 99);
  await s.call('abort', { transfer: q.transfer }, f);
  assert.deepStrictEqual(s.bud.released, ['h2']);
  const refused = serveSetup({ budget: fakeBudget('bytes-per-day') });
  assert.strictEqual(errOf(await refused.call('begin', beginP('model-request'))), 'quota');
  assert.deepStrictEqual(refused.log.filter((l) => l[0] === 'abort').length, 1);   // the receiver's row is aborted again
});

test('a correct peer: the first grant after begin is {next:0, limit:min(4,chunks)}', async () => {
  const log = [];
  const eng = fakeEngine(log);
  const chunks = (z) => Math.ceil(z / 8192);
  eng.receiver.begin = (p) => { eng.size = p.size; return { transfer: p.transfer, chunkBytes: 8192, next: 0 }; };
  eng.receiver.grant = (t) => ({ transfer: t, next: 0, limit: Math.min(4, chunks(eng.size)) });
  for (const [size, limit] of [[5, 1], [20000, 3], [100000, 4]]) {
    const s = serveSetup({ engine: eng });
    const p = beginP('model-request', size);
    assert.ok((await s.call('begin', p)).result);
    await sleep(10);
    assert.deepStrictEqual(s.credits, [{ transfer: p.transfer, next: 0, limit }]);
  }
});
