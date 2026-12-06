'use strict';
// End to end: large model requests and answers travel as file transfers between two real messengers (createMessenger) joined
// over crossed in-memory streams: real sessions (real handshake), real transfer engines on temp folders, the real model-serve.
// Only the model itself is a stand-in (deps.modelDeps.chat). No network, no real data/ folder, no real model.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PassThrough, Duplex } = require('stream');
const { EventEmitter } = require('events');

const { createMessenger } = require('../lib/net/msg/index');

const LINK = 'link-e2e';
const MODEL = 'local/m';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting: ' + fn.toString().slice(0, 120));
    await sleep(5);
  }
}

function makeConn({ role, stream, exporter, onClose }) {
  const ee = new EventEmitter();
  const conn = {
    linkId: LINK, role, epoch: 1, stream, exporter, remoteAddress: '127.0.0.1', closed: null,
    close(reason) { if (conn.closed !== null) return; conn.closed = reason; try { onClose && onClose(); } catch (_) { /* ignore */ } ee.emit('close'); },
    on: (ev, fn) => ee.on(ev, fn),
  };
  return conn;
}

function makeSide(t, role, { serves, deps: extraDeps, budget } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-e2e-'));
  const manager = new EventEmitter();
  const links = {
    row: { id: LINK, kind: 'install', role, name: 'neighbour', userId: 'owner', state: 'active' },
    getLink: (id) => (id === LINK ? Object.assign({}, links.row) : null),
    saveLink: (l) => { links.row = Object.assign({}, l); },
    sharesOf: () => (serves ? { agents: [], models: [MODEL], limits: { rpm: 60, queueMax: 3 }, modelLimits: { [MODEL]: { tokensPerDay: 1000000000 } } } : { agents: [] }),
    shareFor: () => null,
  };
  const rules = { notShareable: () => false, normalizeNet: (net) => ({ ok: true, net }), checkShare: () => ({ ok: true }) };
  const side = { dataDir, manager, links, chatCalls: [], answer: 'ok', removedProbe: null };
  const modelDeps = {
    listModels: async () => [MODEL],
    localInflight: () => 0,
    ledger: { record: () => ({}) },          // never the install's own ledger (it would open data/)
    estimateCost: () => 0.000001,             // never the pricing files under data/
    budget: budget || { reserve: () => ({ ok: true, handle: { id: 'h' } }), settle() {}, release() {} },
    chat: (req) => {
      side.chatCalls.push(req);
      const text = typeof side.answer === 'function' ? side.answer(req) : side.answer;
      return (async function* () {
        for (let i = 0; i < text.length; i += 4000) yield { choices: [{ delta: { content: text.slice(i, i + 4000) } }] };
        yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 10 } };
      })();
    },
  };
  const msg = createMessenger({
    dataDir, manager, links, rules, tasks: null, isOn: () => true, autoSubscribe: false,
    deps: Object.assign({ getAgent: (n) => (typeof n === 'string' && n ? { name: n } : null), modelDeps }, extraDeps || {}),
  });
  msg.start();
  t.after(() => { try { msg.stop(); } catch (_) { /* ignore */ } });
  Object.assign(side, { msg });
  return side;
}

async function readyPair(t, optsA, optsB) {
  const exporter = crypto.randomBytes(32);
  const aToB = new PassThrough(), bToA = new PassThrough();
  const connA = makeConn({ role: 'listener', exporter, stream: Duplex.from({ readable: bToA, writable: aToB }), onClose: () => aToB.end() });
  const connB = makeConn({ role: 'dialer', exporter, stream: Duplex.from({ readable: aToB, writable: bToA }), onClose: () => bToA.end() });
  const A = makeSide(t, 'listener', Object.assign({ serves: true }, optsA));    // serving side: shares local/m
  const B = makeSide(t, 'dialer', Object.assign({ serves: false }, optsB));     // caller
  A.msg.activate({ linkId: LINK });
  B.msg.activate({ linkId: LINK });
  A.manager.emit('connection', connA);
  B.manager.emit('connection', connB);
  await waitUntil(() => A.msg.hasModels(LINK) && B.msg.hasModels(LINK));
  return { A, B, connA, connB };
}

function recordingBudget(refuse) {
  const b = { reserved: [], settled: [], released: [] };
  b.reserve = (r) => { if (refuse) return { ok: false, reason: 'bytes-per-day' }; b.reserved.push(r); return { ok: true, handle: { id: 'h' + b.reserved.length } }; };
  b.settle = (h, u) => b.settled.push([h.id, u]);
  b.release = (h) => b.released.push(h.id);
  return b;
}

const params = (messages, over = {}) => Object.assign({ model: MODEL, caller: 'bob', turn: crypto.randomBytes(16).toString('hex'), step: 0, messages, maxTokens: 100 }, over);
const user = (text) => ({ role: 'user', parts: [{ text }] });
const filesOf = (side) => { const d = path.join(side.dataDir, 'net', 'links', LINK, 'model-files'); return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => !f.endsWith('.part')) : []; };
const textOf = (r) => { const t = r && (r.task || r); const parts = (t && t.result && t.result.parts) || (t && t.artifact && t.artifact.parts) || []; return parts.map((p) => p.text || '').join(''); };

test('a small request and a small answer stay inline: no transfer, no file', async (t) => {
  const { A, B } = await readyPair(t);
  A.answer = 'short answer';
  const r = await B.msg.modelsChat(LINK, params([user('hello')]));
  assert.strictEqual(A.chatCalls.length, 1);
  assert.deepStrictEqual(A.chatCalls[0].messages.map((m) => m.content), ['hello']);
  assert.strictEqual(r.text, 'short answer');
  assert.deepStrictEqual(filesOf(A), []);
  assert.deepStrictEqual(filesOf(B), []);
});

test('a 150,000-byte request is uploaded as model-request, served with the exact messages, and the request file is removed after the task', async (t) => {
  const { A, B } = await readyPair(t);
  A.answer = 'fine';
  const big = crypto.randomBytes(75000).toString('hex');   // 150,000 characters
  assert.strictEqual(big.length, 150000);
  const messages = [user(big)];
  const r = await B.msg.modelsChat(LINK, params(messages));
  assert.strictEqual(A.chatCalls.length, 1);
  const seen = A.chatCalls[0].messages;
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].role, 'user');
  assert.strictEqual(seen[0].content, big, 'the stand-in model sees the exact text');
  assert.strictEqual(r.text, 'fine');
  // (d) the serving side removed the request file once the task ended
  await waitUntil(() => filesOf(A).length === 0);
  assert.deepStrictEqual(filesOf(A), []);
});

test('an answer of 60,000 characters returns as a model-result file and the caller gets the exact text', async (t) => {
  const { A, B } = await readyPair(t);
  const answer = Array.from({ length: 60000 }, (_, i) => String.fromCharCode(97 + (i * 7 + (i >> 5)) % 26)).join('');
  assert.strictEqual(answer.length, 60000);
  A.answer = answer;
  const r = await B.msg.modelsChat(LINK, params([user('write a lot')]));
  assert.strictEqual(r.text, answer);
  assert.strictEqual(r.text.length, 60000);
  // the result file was published on the caller's side by the transfer engine, read, and removed once the task ended (removeFile is wired now)
  await waitUntil(() => filesOf(B).length === 0);
  assert.deepStrictEqual(filesOf(B), [], 'the model-result file is removed on the caller side after use');
});

test('both directions at once: a 150,000-byte request and a 60,000-character answer', async (t) => {
  const { A, B } = await readyPair(t);
  const big = crypto.randomBytes(75000).toString('hex');
  const answer = 'z'.repeat(60000);
  A.answer = (req) => { assert.strictEqual(req.messages[0].content, big); return answer; };
  const r = await B.msg.modelsChat(LINK, params([user(big)]));
  assert.strictEqual(r.text, answer);
  await waitUntil(() => filesOf(A).length === 0);
});

test('a model-result the caller did not ask for is refused (no unfinished model task)', async (t) => {
  const { A, B } = await readyPair(t);
  await assert.rejects(() => A.msg.sendFile(LINK, { name: 'model-result', bytes: Buffer.from('x'.repeat(20000)) }));
  assert.deepStrictEqual(filesOf(B), []);
});

test('a credit that arrives before the begin reply is kept and applied when begin resolves', async (t) => {
  const Database = require('better-sqlite3');
  const { createTransfers } = require('../lib/net/msg/transfer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-e2e-early-'));
  const mk = (sub) => { const db = new Database(':memory:'); t.after(() => db.close()); return createTransfers({ db, dir: path.join(dir, sub), linkId: LINK, generation: 1, limits: { fileMax: 8000000, linkQuota: 1 << 27 } }); };
  const rx = mk('rx'), tx = mk('tx');
  const bytes = crypto.randomBytes(50000);
  const chunks = [];
  const rpc = async (method, p) => {
    if (method === 'x_maestro/files.begin') {
      const r = rx.receiver.begin(p);
      // the receiver's first credit is on the wire before the sender sees the reply
      tx.sender.onCredit(rx.receiver.grant(p.transfer));
      await sleep(30);
      assert.strictEqual(chunks.length, 0, 'nothing is sent before begin resolves');
      return r;
    }
    if (method === 'x_maestro/files.end') return rx.receiver.end(p);
    throw new Error('unexpected ' + method);
  };
  const sendChunk = (body) => {
    chunks.push(body.index);
    const r = rx.receiver.chunk(body);
    setImmediate(() => tx.sender.onCredit(r.credit));
    return true;
  };
  const sent = await tx.sender.send({ name: 'model-request', bytes, rpc, sendChunk });
  assert.strictEqual(sent.size, 50000);
  assert.deepStrictEqual(rx.receiver.read(sent.fileId, sent.sha256), bytes);
  assert.strictEqual(chunks.length, Math.ceil(50000 / 8192));
});

// ---- review round: the real engine's first grant, budget in both directions, disconnect and timers ----------------------
test('the real engine grants {next:0, limit:min(4,chunks)} right after begin', (t) => {
  const Database = require('better-sqlite3');
  const { createTransfers } = require('../lib/net/msg/transfer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-e2e-grant-'));
  const db = new Database(':memory:'); t.after(() => db.close());
  const rx = createTransfers({ db, dir, linkId: LINK, generation: 1, limits: { fileMax: 8000000, linkQuota: 1 << 27 } });
  for (const [size, limit] of [[5, 1], [20000, 3], [100000, 4]]) {
    const id = crypto.randomBytes(16).toString('hex');
    assert.strictEqual(rx.receiver.begin({ transfer: id, name: 'model-request', size, sha256: 'a'.repeat(64) }).next, 0);
    assert.deepStrictEqual(rx.receiver.grant(id), { transfer: id, next: 0, limit });
    rx.receiver.abort({ transfer: id });   // at most two active transfers
  }
});

test('budget: both directions reserve the file size at begin and settle at end; a refusal is quota and nothing is sent', async (t) => {
  const bA = recordingBudget(), bB = recordingBudget();
  const { A, B } = await readyPair(t, { budget: bA }, { budget: bB });
  const bytes = crypto.randomBytes(20000);
  const out = await B.msg.sendFile(LINK, { name: 'model-request', bytes });
  assert.strictEqual(out.size, 20000);
  assert.deepStrictEqual(bB.reserved.map((r) => [r.agent, r.estBytes]), [['_files', 20000]]);   // sender side
  assert.deepStrictEqual(bA.reserved.map((r) => [r.agent, r.estBytes]), [['_files', 20000]]);   // receiver side
  assert.deepStrictEqual(bB.settled, [['h1', { bytes: 20000 }]]);
  await waitUntil(() => bA.settled.length === 1);
  assert.deepStrictEqual(bA.settled, [['h1', { bytes: 20000 }]]);
  assert.deepStrictEqual([bA.released, bB.released], [[], []]);
  // the caller side refuses on its own budget: nothing goes out, quota
  const q = await readyPair(t, {}, { budget: recordingBudget(true) });
  await assert.rejects(() => q.B.msg.sendFile(LINK, { name: 'model-request', bytes }), (e) => e.code === 'quota');
  assert.deepStrictEqual(filesOf(q.A), []);
  // the receiving side refuses on its budget: the sender sees quota and the sender's reservation is given back
  const bS = recordingBudget();
  const r = await readyPair(t, { budget: recordingBudget(true) }, { budget: bS });
  await assert.rejects(() => r.B.msg.sendFile(LINK, { name: 'model-request', bytes }), (e) => e.code === 'quota');
  assert.deepStrictEqual(bS.released, ['h1']);
});

// the real budget (lib/net/budget.js) on a temp file, with a bytes-per-day limit
function realBudget(bytesPerDay) {
  const { createBudget } = require('../lib/net/budget');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-budget-')), 'b.db');
  return createBudget({
    file, isOn: () => true, getLinkState: () => 'active', getMonthly: () => ({ cap: null }), getReservePct: () => 20,
    getLimits: () => ({ rpm: 1000, concurrent: 1000, tokensPerDay: 1e9, costPerDay: 1e6, bytesPerDay }),
  });
}

test('budget, real: a 6 MB upload with 10 MB/day left is admitted and runs (its bytes are booked once); the large answer is charged once', async (t) => {
  const bA = realBudget(10000000);
  const { A, B } = await readyPair(t, { budget: bA });
  const answer = 'y'.repeat(60000);
  A.answer = answer;
  const messages = [user('q'.repeat(6000000))];
  const upload = Buffer.byteLength(JSON.stringify({ messages }));
  const r = await B.msg.modelsChat(LINK, params(messages));
  assert.strictEqual(A.chatCalls.length, 1, 'the task ran: ' + JSON.stringify({ state: r.state, reason: r.reason }));
  assert.strictEqual(r.text, answer);
  await waitUntil(() => bA.usage(LINK).open === 0);
  const result = Buffer.byteLength(JSON.stringify({ text: answer, calls: [] }));
  assert.strictEqual(bA.usage(LINK).bytes, upload + result, 'upload counted once at files.begin, the model admission booked none, the result once');
});

test('expiry: an abandoned upload\'s budget is released when the engine expires it after 24 h', async (t) => {
  const bA = recordingBudget();
  const { A, B } = await readyPair(t, { budget: bA });
  const bytes = crypto.randomBytes(30000);
  const transfer = crypto.randomBytes(16).toString('hex');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const wire = B.msg.transfers(LINK).wire;
  const reply = await wire.rpc('x_maestro/files.begin', { transfer, name: 'model-request', size: bytes.length, sha256: sha });
  assert.ok(reply && reply.next === 0, JSON.stringify(reply));
  assert.deepStrictEqual(bA.reserved.map((x) => x.estBytes), [30000]);
  assert.deepStrictEqual(bA.released, []);
  // nothing else arrives: 24 h and a minute later the engine's sweep expires it
  assert.strictEqual(A.msg.transfers(LINK).receiver.sweep(Date.now() + 24 * 3600 * 1000 + 60000), 1);
  assert.deepStrictEqual(bA.released, ['h1'], 'the serving layer gave the reservation back');
  assert.deepStrictEqual(bA.settled, []);
});

test('a link that closes fails its sends (failAll unavailable); each engine is started once and stopped with the messenger', async (t) => {
  const Real = require('../lib/net/msg/transfer');
  const events = [];
  const createTransfers = (o) => {
    const e = Real.createTransfers(o);
    e.start = () => events.push('start');
    e.stop = () => events.push('stop');
    e.sender.failAll = (code) => events.push('failAll:' + code);
    return e;
  };
  const { A, B, connB } = await readyPair(t, {}, { deps: { createTransfers } });
  await B.msg.sendFile(LINK, { name: 'model-request', bytes: crypto.randomBytes(9000) });
  assert.deepStrictEqual(events, ['start']);                       // created once, started once
  connB.close('transport');
  await waitUntil(() => events.includes('failAll:unavailable'));
  assert.ok(!events.includes('stop'));                             // the timer keeps running while the link may come back
  B.msg.stop();
  assert.ok(events.includes('stop'));
  assert.ok(A);
});

// the budget's link limits describe what the OTHER side may make this install do: an install that only uses a linked model has no share
// record, and sending its own request is not such use
function realBudgetWith(getLimits) {
  const { createBudget } = require('../lib/net/budget');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mmnet-budget-')), 'b.db');
  return createBudget({ file, isOn: () => true, getLinkState: () => 'active', getMonthly: () => ({ cap: null }), getReservePct: () => 20, getLimits });
}

test('sendFile: an install with no share record for the link sends without a reservation; a share whose bytes-per-day is used up still refuses', async (t) => {
  const bytes = crypto.randomBytes(20000);
  const bNone = realBudgetWith(() => null);                        // no share record: the real budget answers no-share
  const p = await readyPair(t, {}, { budget: bNone });
  const out = await p.B.msg.sendFile(LINK, { name: 'model-request', bytes });
  assert.strictEqual(out.size, 20000, 'the upload went through');
  assert.strictEqual(bNone.usage(LINK).bytes, 0, 'nothing was booked on the sender');
  const bFull = realBudgetWith(() => ({ rpm: 1000, concurrent: 1000, tokensPerDay: 1e9, costPerDay: 1e6, bytesPerDay: 100 }));
  const q = await readyPair(t, {}, { budget: bFull });
  await assert.rejects(() => q.B.msg.sendFile(LINK, { name: 'model-request', bytes }), (e) => e.code === 'quota');
  assert.deepStrictEqual(filesOf(q.A), []);
});
