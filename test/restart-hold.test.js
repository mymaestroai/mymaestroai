'use strict';
// While the restart gate is closed, a person's or an API caller's message is HELD (202) in the next-turn store instead of refused,
// and delivered once, in one turn, after the restart. Hub-internal callers keep the 503. Throwaway install, test streamer, no network.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('restart-hold-');
const B = 'zz_rh_agent_a';
const CX = 'zz_rh_codex';   // a Codex agent: its turns run the real streamViaCodex against a stand-in `codex exec` (test D3)
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: B, model: 'claude-sdk/default', display: 'Agent A', category: 'primary', sharedWith: ['u1'] },
  { name: CX, model: 'codex-cli/gpt-test', display: 'Codex A', category: 'primary' },
]));

const L = (p) => require(path.join(ISO.lib, p));
let server, sdkChat, T, Q, sdkInterject, gate;
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const until = async (fn, what, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await tick(10); } assert.fail(`timed out: ${what}`); };
const starts = [];
const PENDING = path.join(ISO.data, 'pending-interjections.json');
const stash = () => { try { return JSON.parse(fs.readFileSync(PENDING, 'utf8'))[B] || []; } catch { return []; } };
const clearStash = () => { try { fs.rmSync(PENDING, { recursive: true, force: true }); } catch {} fs.writeFileSync(PENDING, '{}'); };
const RESTART_WORDS = 'Messages for you arrived while your Maestro restarted for an update. They are above; answer them now.';
const idle = () => until(() => !sdkChat.isAgentActive(B), `${B} idle`);

async function boot() {
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  process.env.PORT = String(port);
  sdkChat = L('sdk-chat'); sdkInterject = L('sdk-interject'); gate = L('restart').restartGate;
  T = sdkChat.__turn; Q = sdkChat.__compactionQueue;
  T.setTestStreamer(async ({ agent, message }) => {
    const carried = sdkInterject.takeUndelivered(agent);   // what a real turn does with the next-turn store
    starts.push({ agent, message, prompt: sdkInterject.formatCarried(carried) + message, carried });
  });
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}');
      // as server.js builds it: a browser person, an API token caller (token), or the hub's own service token
      const kind = req.headers['x-test-kind'] || 'person';
      const ctx = kind === 'service' ? { service: true, person: false, admin: false }
        : kind === 'token' ? { service: false, person: false, token: true, userId: null, admin: false }
        : { service: false, person: true, userId: req.headers['x-test-user'] || null, admin: req.headers['x-test-admin'] === '1' };
      await sdkChat.handleChatStream(body, res, ctx);
      if (!res.writableEnded) res.end();
    });
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
}
after(() => { try { gate.open(); } catch {} try { T.setTestStreamer(null); } catch {} try { server.close(); server.closeAllConnections && server.closeAllConnections(); } catch {} });

function post(body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port: Number(process.env.PORT), path: '/api/chat/stream', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, (res) => {
      let t = ''; res.on('data', c => { t += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(t); } catch {} resolve({ status: res.statusCode, type: res.headers['content-type'], json, text: t }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('boot', async () => { await boot(); clearStash(); });

test('(a) gate closed: a person gets 202 held:true; the item is in the store with heldFor restart, from and clientId', async () => {
  clearStash(); starts.length = 0;
  gate.close();
  try {
    const r = await post({ agent: B, message: 'please look at this', client_id: 'cid-1' }, { 'x-test-user': 'u1' });
    assert.strictEqual(r.status, 202);
    assert.match(r.type, /application\/json/);
    assert.strictEqual(r.json.held, true);
    assert.strictEqual(r.json.restarting, true);
    assert.ok(r.json.id && typeof r.json.id === 'string');
    assert.strictEqual(r.json.words, 'Your Maestro is restarting for an update. Your message will be sent as soon as it is back.');
    const items = stash();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].heldFor, 'restart');
    assert.strictEqual(items[0].message, 'please look at this');
    assert.strictEqual(items[0].id, r.json.id);
    assert.strictEqual(items[0].clientId, 'cid-1');
    assert.strictEqual(items[0].from.id, 'u1');
    assert.ok(items[0].from.name);
    assert.strictEqual(typeof items[0].ts, 'number');
    // an API caller: from 'api'
    const a = await post({ agent: B, message: 'from a script' }, { 'x-test-kind': 'token' });
    assert.strictEqual(a.status, 202);
    assert.strictEqual(stash().find(i => i.id === a.json.id).from, 'api');
    assert.strictEqual(starts.length, 0, 'no turn started');
  } finally { gate.open(); clearStash(); await tick(50); starts.length = 0; }
});

test('(b) the same client_id sent twice is stored once and answered held again with the same id', async () => {
  clearStash();
  gate.close();
  try {
    const one = await post({ agent: B, message: 'again', client_id: 'cid-dup' }, { 'x-test-user': 'u1' });
    const two = await post({ agent: B, message: 'again', client_id: 'cid-dup' }, { 'x-test-user': 'u1' });
    assert.strictEqual(one.status, 202); assert.strictEqual(two.status, 202);
    assert.strictEqual(two.json.held, true);
    assert.strictEqual(two.json.id, one.json.id);
    assert.strictEqual(stash().length, 1);
  } finally { gate.open(); clearStash(); await tick(50); starts.length = 0; }
});

test('(c) a hub-internal call (service token, or wakeAgent with a scheduled origin) still gets the 503', async () => {
  clearStash();
  gate.close();
  try {
    const svc = await post({ agent: B, message: 'service turn' }, { 'x-test-kind': 'service' });
    assert.strictEqual(svc.status, 503);
    assert.strictEqual(svc.json.restarting, true);
    // handleChatStream with no ctx at all, the way wakeAgent / a scheduled task calls it
    let status = null; let out = '';
    const fake = { headersSent: false, writableEnded: false, writeHead(s) { status = s; this.headersSent = true; }, write(c) { out += c; return true; }, end(c) { if (c) out += c; this.writableEnded = true; }, on() {}, once() {}, emit() {}, removeListener() {} };
    await sdkChat.handleChatStream({ agent: B, message: 'scheduled', origin: { kind: 'scheduled', from: 'hub' } }, fake, undefined);
    assert.strictEqual(status, 503);
    assert.strictEqual(JSON.parse(out).restarting, true);
    assert.strictEqual(stash().length, 0, 'nothing held for hub-internal callers');
    assert.strictEqual(starts.length, 0);
  } finally { gate.open(); clearStash(); await tick(50); starts.length = 0; }
});

test('(d) after start-up resumeHeldInterjections delivers the held items in ONE turn with the restart wording; the store is empty after', async () => {
  clearStash(); starts.length = 0;
  // what the previous process left behind: two held messages from different senders (a member and the owner)
  sdkInterject.stashUndelivered(B, [
    { message: 'first held', ts: Date.now(), id: 'ij-r1', heldFor: 'restart', from: { name: 'Mia Member', id: 'u2', member: true }, clientId: 'c-1' },
    { message: 'second held', ts: Date.now(), id: 'ij-r2', heldFor: 'restart', from: { name: 'Olly Owner', id: 'u1' } },
    { message: 'third held', ts: Date.now(), id: 'ij-r3', heldFor: 'restart', from: 'api' },
  ]);
  let scheduled = null;
  const run = sdkChat.resumeHeldInterjections({ schedule: (fn, ms) => { scheduled = { fn, ms }; } });
  assert.ok(scheduled && scheduled.ms >= 5000 && scheduled.ms <= 15000);
  assert.deepStrictEqual(run(), [B]);
  await until(() => starts.some(s => s.message === RESTART_WORDS), 'one delivery turn');
  await idle(); await tick(100);
  const turns = starts.filter(s => s.message === RESTART_WORDS);
  assert.strictEqual(turns.length, 1, 'delivered in one turn');
  const p = turns[0].prompt;
  for (const t of ['first held', 'second held', 'third held']) assert.match(p, new RegExp(t));
  assert.match(p, /from Mia Member \(a member, not the owner\)/);
  assert.match(p, /from Olly Owner\)/);
  assert.match(p, /from api\)/);
  assert.strictEqual(stash().length, 0, 'taken exactly once');
  assert.deepStrictEqual(run(), [], 'nothing held any more');
  const wake = starts.find(s => s.message === RESTART_WORDS);
  assert.ok(wake);
});

test('(d2) the origin label of the delivery turn names the restart', async () => {
  clearStash(); starts.length = 0;
  sdkInterject.stashUndelivered(B, [{ message: 'label check', ts: Date.now(), id: 'ij-l', heldFor: 'restart', from: 'api' }]);
  let origin = null;
  T.setTestStreamer(async ({ agent, message }) => {
    const t = T.turnRegistry.get(agent); origin = t && t.origin;
    sdkInterject.takeUndelivered(agent); starts.push({ agent, message });
  });
  try {
    sdkChat.resumeHeldInterjections({ schedule: () => {} })();
    await until(() => starts.length === 1, 'turn');
    await idle();
    assert.strictEqual(origin && origin.label, 'messages held during a restart');
  } finally {
    T.setTestStreamer(async ({ agent, message }) => { const carried = sdkInterject.takeUndelivered(agent); starts.push({ agent, message, prompt: sdkInterject.formatCarried(carried) + message, carried }); });
    clearStash(); starts.length = 0;
  }
});

test('(e) the gate reopened without a restart: delivery is scheduled for the agent with held items', async () => {
  clearStash(); starts.length = 0;
  gate.close();
  const r = await post({ agent: B, message: 'held then reopened' }, { 'x-test-user': 'u1' });
  assert.strictEqual(r.status, 202);
  await tick(150);
  assert.strictEqual(starts.length, 0, 'still held while closed');
  gate.open();   // the watchdog / the final idle check found work
  await until(() => starts.some(s => s.message === RESTART_WORDS), 'delivery after reopening');
  await idle(); await tick(50);
  assert.match(starts.find(s => s.message === RESTART_WORDS).prompt, /held then reopened/);
  assert.strictEqual(stash().length, 0);
  // opening an already open gate does nothing
  starts.length = 0; gate.open(); await tick(100);
  assert.strictEqual(starts.length, 0);
});

test('(f) a stash write failure answers the 503 as before', async () => {
  clearStash();
  fs.rmSync(PENDING, { force: true });
  fs.mkdirSync(PENDING);   // the store cannot be read or written
  gate.close();
  try {
    const r = await post({ agent: B, message: 'cannot be kept' }, { 'x-test-user': 'u1' });
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.json.restarting, true);
    assert.match(r.json.error, /restarting for an update/);
  } finally { gate.open(); fs.rmSync(PENDING, { recursive: true, force: true }); clearStash(); await tick(50); starts.length = 0; }
});

test('stashUndelivered keeps from and clientId bounded, and the file is flushed before the rename', () => {
  clearStash();
  const orig = fs.fsyncSync; let synced = 0;
  fs.fsyncSync = (fd) => { synced++; return orig(fd); };
  try {
    sdkInterject.stashUndelivered(B, [{ message: 'm', ts: 1, from: { name: 'x'.repeat(500), id: 'u9', junk: 1 }, clientId: 'c'.repeat(200) }, { message: 'n', ts: 2, from: 'y'.repeat(500), clientId: 'ok' }]);
  } finally { fs.fsyncSync = orig; }
  assert.ok(synced >= 1, 'fsync called');
  const [a, b] = stash();
  assert.strictEqual(a.from.name.length, 120); assert.strictEqual(a.from.id, 'u9'); assert.ok(!('junk' in a.from));
  assert.ok(!('clientId' in a), 'an over-long client id is not kept');
  assert.strictEqual(b.from.length, 120); assert.strictEqual(b.clientId, 'ok');
  clearStash();
});

test('POST /api/chat (handleChat, the non-streaming route programs use): an API token caller gets the 202 held answer as-is, not an empty reply', async () => {
  clearStash();
  gate.close();
  try {
    let status = null; let out = '';
    const res = { headersSent: false, writableEnded: false, writeHead(s) { status = s; this.headersSent = true; }, write(c) { out += c; return true; }, end(c) { if (c) out += c; this.writableEnded = true; } };
    await sdkChat.handleChat({ agent: B, message: 'from a program' }, res, { service: false, token: true, userId: null, admin: false, browser: false });
    assert.strictEqual(status, 202);
    const j = JSON.parse(out);
    assert.strictEqual(j.held, true);
    assert.ok(typeof j.id === 'string' && j.id, 'the held id');
    assert.strictEqual(stash().length, 1);
    assert.strictEqual(stash()[0].from, 'api');
  } finally { gate.open(); clearStash(); await tick(50); starts.length = 0; }
});

// ── Review follow-ups: receipts, expect_user, browser callers, limits, in-flight items, the Claude check ──

const inflight = () => { try { return (JSON.parse(fs.readFileSync(PENDING, 'utf8')).__inflight__ || {})[B] || []; } catch { return []; } };
const stdStreamer = async ({ agent, message }) => { const carried = sdkInterject.takeUndelivered(agent); starts.push({ agent, message, prompt: sdkInterject.formatCarried(carried) + message, carried }); };
/** A stand-in turn that, like the real ones, acknowledges the held items it carried once its reply is saved. */
const savingStreamer = async ({ agent, message }) => {
  const carried = sdkInterject.takeUndelivered(agent);
  starts.push({ agent, message, prompt: sdkInterject.formatCarried(carried) + message, carried });
  Q.carriedAcker(agent, carried)();   // the turn's reply is on disk: what saveProgressNow / the final save do
};
const sse = (r) => r.text.split('\n').filter(l => l.startsWith('data: ')).map(l => { try { return JSON.parse(l.slice(6)); } catch { return null; } }).filter(Boolean);
const deliveriesOf = (words) => starts.reduce((n, s) => n + (s.carried || []).filter(i => i && i.message === words).length, 0);

test('(R1) a held message with a client_id: a retry through the normal path is already_sent before and after delivery; delivered once', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted();
  let release; const blocked = new Promise(r => { release = r; });
  T.setTestStreamer(async (a) => { if (a.message === 'BLOCK') { starts.push({ agent: a.agent, message: a.message, carried: [] }); await blocked; return; } return savingStreamer(a); });
  try {
    // a turn is running, so the held copy cannot go out at once when the gate reopens
    const busy = post({ agent: B, message: 'BLOCK' }, { 'x-test-user': 'u1' });
    await until(() => sdkChat.isAgentActive(B), 'blocking turn');
    gate.close();
    const held = await post({ agent: B, message: 'held once', client_id: 'cid-r1', queue_behind_consult: true }, { 'x-test-user': 'u1' });
    assert.strictEqual(held.status, 202);
    // the receipt is on disk before the 202 (same key and file as a started owner-queue message)
    const receipts = JSON.parse(fs.readFileSync(path.join(ISO.data, 'owner-queue-started.json'), 'utf8'));
    assert.ok(receipts.some(e => e.key === `${B}\0u1\0cid-r1`), 'receipt recorded');
    gate.open();
    await tick(50);
    assert.strictEqual(stash().length, 1, 'not delivered yet: the agent is busy');
    // the 202 was lost; the page retries the same client_id through the normal path
    const before = await post({ agent: B, message: 'held once', client_id: 'cid-r1', queue_behind_consult: true }, { 'x-test-user': 'u1' });
    assert.ok(sse(before).some(e => e.type === 'already_sent' && e.client_id === 'cid-r1'), `already_sent before delivery: ${before.text}`);
    assert.strictEqual(stash().length, 1, 'no second copy');
    release(); await busy;
    await until(() => starts.some(s => s.message === RESTART_WORDS), 'delivery turn');
    await idle(); await tick(50);
    const after = await post({ agent: B, message: 'held once', client_id: 'cid-r1', queue_behind_consult: true }, { 'x-test-user': 'u1' });
    assert.ok(sse(after).some(e => e.type === 'already_sent'), 'already_sent after delivery');
    await idle(); await tick(50);
    assert.strictEqual(deliveriesOf('held once'), 1, 'delivered exactly once');
    assert.strictEqual(starts.filter(s => s.message === 'held once').length, 0, 'never run as a turn of its own');
    assert.strictEqual(stash().length, 0);
    assert.strictEqual(inflight().length, 0, 'acknowledged by the turn that saved it');
  } finally { release(); T.setTestStreamer(stdStreamer); gate.open(); clearStash(); await tick(50); starts.length = 0; T.resetOwnerStarted(); }
});

test('(R2) expect_user mismatch at the hold: 409 in the person format, nothing stored; two senders with the same client_id are held apart', async () => {
  clearStash(); T.resetOwnerStarted();
  gate.close();
  try {
    const r = await post({ agent: B, message: 'not mine', client_id: 'cid-x', expect_user: 'u7' }, { 'x-test-user': 'u1' });
    const ev = sse(r);
    assert.strictEqual(r.status, 200);
    assert.ok(ev.some(e => e.type === 'error' && e.status === 409 && e.error === 'Signed in as someone else: this message was not sent.'), r.text);
    assert.strictEqual(stash().length, 0, 'nothing held');
    assert.ok(!fs.existsSync(path.join(ISO.data, 'owner-queue-started.json')) || !JSON.parse(fs.readFileSync(path.join(ISO.data, 'owner-queue-started.json'), 'utf8')).some(e => e.key.endsWith('\0cid-x')), 'no receipt');
    // a matching expect_user is held
    const ok = await post({ agent: B, message: 'mine', expect_user: 'u1' }, { 'x-test-user': 'u1' });
    assert.strictEqual(ok.status, 202);
    clearStash();
    const a = await post({ agent: B, message: 'from u1', client_id: 'same-cid' }, { 'x-test-user': 'u1' });
    const b = await post({ agent: B, message: 'from u2', client_id: 'same-cid' }, { 'x-test-user': 'u2' });
    assert.strictEqual(a.status, 202); assert.strictEqual(b.status, 202);
    assert.notStrictEqual(a.json.id, b.json.id);
    assert.deepStrictEqual(stash().map(i => i.message).sort(), ['from u1', 'from u2']);
    // each sender's own retry still finds their own copy
    const a2 = await post({ agent: B, message: 'from u1', client_id: 'same-cid' }, { 'x-test-user': 'u1' });
    assert.strictEqual(a2.json.id, a.json.id);
    // an API caller with the same client_id is a third sender
    const t = await post({ agent: B, message: 'from api', client_id: 'same-cid' }, { 'x-test-kind': 'token' });
    assert.strictEqual(t.status, 202);
    assert.strictEqual(stash().length, 3);
  } finally { gate.open(); clearStash(); await tick(80); starts.length = 0; T.resetOwnerStarted(); }
});

test('(R3) a signed-in browser on /api/chat (ctx.browser, no person flag) is held, with the account as sender', async () => {
  clearStash(); T.resetOwnerStarted();
  gate.close();
  try {
    let status = null; let out = '';
    const res = { headersSent: false, writableEnded: false, writeHead(s) { status = s; this.headersSent = true; }, write(c) { out += c; return true; }, end(c) { if (c) out += c; this.writableEnded = true; } };
    await sdkChat.handleChat({ agent: B, message: 'from the browser', client_id: 'cid-b' }, res, { userId: 'u2', service: false, accounts: true, admin: false, token: false, browser: true });
    assert.strictEqual(status, 202);
    assert.strictEqual(JSON.parse(out).held, true);
    const [i] = stash();
    assert.strictEqual(i.message, 'from the browser');
    assert.strictEqual(i.from.id, 'u2'); assert.strictEqual(i.from.member, true);
    assert.ok(JSON.parse(fs.readFileSync(path.join(ISO.data, 'owner-queue-started.json'), 'utf8')).some(e => e.key === `${B}\0u2\0cid-b`), 'receipt for the browser sender');
    // the same through /api/chat with a wrong expect_user: 409 with its own words, not "agent busy"
    status = null; out = '';
    const res2 = { headersSent: false, writableEnded: false, writeHead(s) { status = s; this.headersSent = true; }, write(c) { out += c; return true; }, end(c) { if (c) out += c; this.writableEnded = true; } };
    await sdkChat.handleChat({ agent: B, message: 'x', expect_user: 'u9' }, res2, { userId: 'u2', service: false, admin: false, token: false, browser: true });
    assert.strictEqual(status, 409);
    assert.match(JSON.parse(out).error, /Signed in as someone else/);
    assert.strictEqual(stash().length, 1);
    // the hub's own service (browser false) still gets the 503
    status = null; out = '';
    const res3 = { headersSent: false, writableEnded: false, writeHead(s) { status = s; this.headersSent = true; }, write(c) { out += c; return true; }, end(c) { if (c) out += c; this.writableEnded = true; } };
    await sdkChat.handleChat({ agent: B, message: 'svc' }, res3, { service: true, browser: false, token: false });
    assert.strictEqual(status, 503);
  } finally { gate.open(); clearStash(); await tick(80); starts.length = 0; T.resetOwnerStarted(); }
});

test('(R4) an unknown agent, a halted hub, and the 51st held item: 503, nothing stored', async () => {
  clearStash();
  const halt = L('hub-halt').getHubHalt();
  gate.close();
  try {
    const u = await post({ agent: 'zz_no_such_agent', message: 'hello?' }, { 'x-test-user': 'u1' });
    assert.strictEqual(u.status, 503);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(PENDING, 'utf8')), {}, 'nothing stored for an unknown agent');
    halt.halt('test');
    try {
      const h = await post({ agent: B, message: 'while halted' }, { 'x-test-kind': 'token' });
      assert.strictEqual(h.status, 503);
      assert.strictEqual(stash().length, 0);
    } finally { halt.resume(); }
    sdkInterject.stashUndelivered(B, Array.from({ length: Q.RESTART_HELD_MAX }, (_, n) => ({ message: `m${n}`, ts: n, id: `ij-cap-${n}`, heldFor: 'restart', from: 'api' })));
    assert.strictEqual(Q.RESTART_HELD_MAX, 50);
    const over = await post({ agent: B, message: 'one too many' }, { 'x-test-user': 'u1' });
    assert.strictEqual(over.status, 503);
    assert.strictEqual(stash().length, 50);
    assert.ok(!stash().some(i => i.message === 'one too many'));
  } finally { gate.open(); clearStash(); await tick(80); starts.length = 0; }
});

test('(R5) held items a turn takes stay in flight until the turn is saved; restoreInflight puts them back; ackDelivered removes them', async () => {
  // unit: a file of its own
  const dir = fs.mkdtempSync(path.join(ISO.data, 'inflight-'));
  const F = path.join(dir, 'p.json');
  sdkInterject.stashUndelivered('ag', [
    { message: 'held', ts: 1, id: 'h1', heldFor: 'restart', from: 'api' },
    { message: 'plain', ts: 2, id: 'p1' },
    { message: 'tidy', ts: 3, id: 'h2', heldFor: 'compaction' },
  ], F);
  const took = sdkInterject.takeUndelivered('ag', F);
  assert.deepStrictEqual(took.map(i => i.id), ['h1', 'p1', 'h2']);
  let raw = JSON.parse(fs.readFileSync(F, 'utf8'));
  assert.ok(!raw.ag, 'nothing pending');
  assert.deepStrictEqual(raw.__inflight__.ag.map(i => i.id), ['h1', 'h2'], 'only held items in flight');
  assert.ok(raw.__inflight__.ag.every(i => typeof i.takenAt === 'number'));
  assert.deepStrictEqual(sdkInterject.peekUndelivered('__inflight__', F), [], 'not an agent');
  assert.deepStrictEqual(sdkInterject.takeUndelivered('__inflight__', F), []);
  assert.deepStrictEqual(sdkInterject.agentKeys(raw), [], 'readers skip the in-flight key');
  assert.strictEqual(sdkInterject.restoreInflight(F), 0, 'items of this process stay (their turn may still run)');
  assert.strictEqual(sdkInterject.restoreInflight(F, { includeThisProcess: true }), 2);
  raw = JSON.parse(fs.readFileSync(F, 'utf8'));
  assert.deepStrictEqual(raw.ag.map(i => i.id), ['h1', 'h2']);
  assert.ok(raw.ag.every(i => !('takenAt' in i) && !('boot' in i)));
  assert.ok(!raw.__inflight__);
  sdkInterject.takeUndelivered('ag', F);
  assert.strictEqual(sdkInterject.ackDelivered('ag', ['h1'], F), 1);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(F, 'utf8')).__inflight__.ag.map(i => i.id), ['h2']);
  assert.strictEqual(sdkInterject.ackDelivered('ag', [{ id: 'h2' }], F), 1);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(F, 'utf8')), {});
  fs.rmSync(dir, { recursive: true, force: true });

  // end to end: a turn that dies before its save leaves the items in flight; the next start puts them back; a saving turn acks them
  clearStash(); starts.length = 0;
  sdkInterject.stashUndelivered(B, [{ message: 'survives a crash', ts: Date.now(), id: 'ij-crash', heldFor: 'restart', from: 'api' }]);
  T.setTestStreamer(async ({ agent, message }) => { const carried = sdkInterject.takeUndelivered(agent); starts.push({ agent, message, carried }); throw new Error('process died before the save'); });
  try {
    sdkChat.resumeHeldInterjections({ schedule: () => {} })();
    await until(() => starts.length === 1, 'the failing turn'); await idle(); await tick(50);
    assert.strictEqual(stash().length, 0);
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-crash'], 'kept in flight, not lost');
    // the next process: its boot differs, so resumeHeldInterjections (start-up) puts the item back before reading the store
    const all = JSON.parse(fs.readFileSync(PENDING, 'utf8'));
    all.__inflight__[B] = all.__inflight__[B].map(i => ({ ...i, boot: 'an-earlier-process' }));
    fs.writeFileSync(PENDING, JSON.stringify(all));
    starts.length = 0;
    T.setTestStreamer(savingStreamer);
    const run = sdkChat.resumeHeldInterjections({ schedule: () => {} });
    assert.deepStrictEqual(stash().map(i => i.id), ['ij-crash'], 'back in the store at start-up');
    assert.strictEqual(inflight().length, 0);
    assert.deepStrictEqual(run(), [B], 'the in-flight key is not taken for an agent');
    await until(() => starts.some(s => s.message === RESTART_WORDS), 'delivery'); await idle(); await tick(50);
    assert.strictEqual(deliveriesOf('survives a crash'), 1);
    assert.strictEqual(stash().length, 0);
    assert.strictEqual(inflight().length, 0, 'the saving turn acknowledged it');
    assert.deepStrictEqual(sdkChat.__compactionQueue.deliverRestartHeldAfterReopen(), [], 'nothing left, and __inflight__ is no agent');
  } finally { T.setTestStreamer(stdStreamer); clearStash(); starts.length = 0; }
});

// ── S2 durability: held item before receipt, every turn settles what it took, receipts on /api/chat, the reserved name ──

const RECEIPTS = path.join(ISO.data, 'owner-queue-started.json');
const receiptKeys = () => { try { return JSON.parse(fs.readFileSync(RECEIPTS, 'utf8')).map(e => e.key); } catch { return []; } };
const browserChat = async (body, user = 'u2') => {
  let status = null; let out = '';
  const res = { headersSent: false, writableEnded: false, writeHead(s) { status = s; this.headersSent = true; }, write(c) { out += c; return true; }, end(c) { if (c) out += c; this.writableEnded = true; } };
  await sdkChat.handleChat(body, res, { userId: user, service: false, accounts: true, admin: false, token: false, browser: true });
  let json = null; try { json = JSON.parse(out); } catch {}
  return { status, json };
};

test('(S1) the held item is written before the receipt: a failed receipt write still answers 202; a retry is already_sent via the held item; the ack writes the receipt', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted();
  try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
  const TMP = RECEIPTS + '.tmp';
  let release; const blocked = new Promise(r => { release = r; });
  T.setTestStreamer(async (a) => { if (a.message === 'BLOCK') { starts.push({ agent: a.agent, message: a.message, carried: [] }); await blocked; return; } return savingStreamer(a); });
  const order = [];
  const origStash = sdkInterject.stashUndelivered;
  const origOpen = fs.openSync;
  try {
    const busy = post({ agent: B, message: 'BLOCK' }, { 'x-test-user': 'u1' });
    await until(() => sdkChat.isAgentActive(B), 'blocking turn');
    fs.mkdirSync(TMP, { recursive: true });   // the receipt write throws (EISDIR): the crash between the two writes
    sdkInterject.stashUndelivered = function (...a) { order.push('held'); return origStash.apply(this, a); };
    fs.openSync = function (p, ...r) { if (String(p) === TMP) order.push('receipt'); return origOpen.call(this, p, ...r); };
    gate.close();
    const held = await post({ agent: B, message: 'held, no receipt', client_id: 'cid-s1' }, { 'x-test-user': 'u1' });
    sdkInterject.stashUndelivered = origStash; fs.openSync = origOpen;
    assert.strictEqual(held.status, 202, held.text);
    assert.strictEqual(held.json.held, true);
    assert.deepStrictEqual(order, ['held', 'receipt'], 'the held item first, then the receipt (whose write failed)');
    assert.deepStrictEqual(stash().map(i => i.clientId), ['cid-s1'], 'kept');
    assert.ok(!receiptKeys().includes(`${B}\0u1\0cid-s1`), 'no receipt (its write failed)');
    // while the gate is closed: the same held item again
    const again = await post({ agent: B, message: 'held, no receipt', client_id: 'cid-s1' }, { 'x-test-user': 'u1' });
    assert.strictEqual(again.json.id, held.json.id);
    gate.open(); await tick(50);
    assert.strictEqual(stash().length, 1, 'not delivered yet: the agent is busy');
    // the normal path, no queue_behind_consult: already_sent by the held copy alone (the person's stream, and a browser on /api/chat)
    const retry = await post({ agent: B, message: 'held, no receipt', client_id: 'cid-s1' }, { 'x-test-user': 'u1' });
    assert.ok(sse(retry).some(e => e.type === 'already_sent' && e.client_id === 'cid-s1'), retry.text);
    const viaChat = await browserChat({ agent: B, message: 'held, no receipt', client_id: 'cid-s1' }, 'u1');
    assert.strictEqual(viaChat.status, 200);
    assert.deepStrictEqual(viaChat.json, { already_sent: true, client_id: 'cid-s1', noNewTurn: true });   // changed: + noNewTurn (the answer starts no turn: X-Turn-None too)
    assert.strictEqual(sdkChat.__compactionQueue.restartHeldCopy(B, 'u:u1', 'cid-s1'), true);
    assert.strictEqual(sdkChat.__compactionQueue.restartHeldCopy(B, 'u:u2', 'cid-s1'), false, 'another sender\'s copy is their own');
    // the receipt can be written again; the delivery turn's acknowledgement writes it before the item leaves the store
    fs.rmSync(TMP, { recursive: true, force: true });
    release(); await busy;
    await until(() => starts.some(s => s.message === RESTART_WORDS), 'delivery turn');
    await idle(); await tick(50);
    assert.strictEqual(deliveriesOf('held, no receipt'), 1);
    assert.strictEqual(stash().length, 0); assert.strictEqual(inflight().length, 0, 'acknowledged');
    assert.ok(receiptKeys().includes(`${B}\0u1\0cid-s1`), 'the receipt exists once the item has left the store');
    const after = await post({ agent: B, message: 'held, no receipt', client_id: 'cid-s1' }, { 'x-test-user': 'u1' });
    assert.ok(sse(after).some(e => e.type === 'already_sent'), 'still already_sent: now by the receipt');
    await idle(); await tick(30);
    assert.strictEqual(starts.filter(s => s.message === 'held, no receipt').length, 0, 'never run as a turn of its own');
  } finally { sdkInterject.stashUndelivered = origStash; fs.openSync = origOpen; release(); try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} T.setTestStreamer(stdStreamer); gate.open(); clearStash(); await tick(50); starts.length = 0; T.resetOwnerStarted(); }
});

test('(S1b) an acknowledgement whose receipt cannot be written leaves the item in flight; start-up writes the receipts of held items, waiting and in flight', async () => {
  clearStash(); T.resetOwnerStarted();
  try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
  const TMP = RECEIPTS + '.tmp';
  try {
    sdkInterject.stashUndelivered(B, [{ message: 'in flight', ts: 1, id: 'ij-s1b-a', heldFor: 'restart', from: { name: 'U5', id: 'u5' }, clientId: 'cid-fl' }]);
    const took = sdkInterject.takeUndelivered(B);   // a turn of this process has it: it stays in flight at start-up
    fs.mkdirSync(TMP, { recursive: true });
    assert.strictEqual(Q.ackCarriedHeld(B, took), false, 'no receipt, no acknowledgement');
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s1b-a'], 'the in-flight copy stands for the receipt');
    fs.rmSync(TMP, { recursive: true, force: true });
    sdkInterject.stashUndelivered(B, [
      { message: 'waiting', ts: 2, id: 'ij-s1b-b', heldFor: 'restart', from: { name: 'U6', id: 'u6' }, clientId: 'cid-wt' },
      { message: 'a program', ts: 3, id: 'ij-s1b-c', heldFor: 'restart', from: 'api', clientId: 'cid-api' },
    ]);
    T.resetOwnerStarted(); try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
    sdkChat.resumeHeldInterjections({ schedule: () => {} });
    const keys = receiptKeys();
    assert.ok(keys.includes(`${B}\0u5\0cid-fl`), 'in flight: receipt written at start-up');
    assert.ok(keys.includes(`${B}\0u6\0cid-wt`), 'waiting: receipt written at start-up');
    assert.ok(!keys.some(k => k.endsWith('\0cid-api')), 'a program has no receipt (its held copy answers)');
  } finally { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} clearStash(); T.resetOwnerStarted(); try { fs.rmSync(RECEIPTS, { force: true }); } catch {} }
});

test('(S2) a delivery turn that errors before any event puts the items back and schedules delivery (not stranded)', async () => {
  clearStash(); starts.length = 0; Q.heldPutBacksNow().clear();
  sdkInterject.stashUndelivered(B, [{ message: 'retry me', ts: Date.now(), id: 'ij-s2', heldFor: 'restart', from: 'api' }]);
  let n = 0;
  // stands in for a stream path: take, settle at the end with the path's "model received the prompt" signal
  T.setTestStreamer(async ({ agent, message }) => {
    const carried = sdkInterject.takeUndelivered(agent);
    const s = Q.carriedSettler(agent, carried);
    const first = n++ === 0;
    starts.push({ agent, message, carried, failed: first });
    try {
      if (first) throw new Error('the provider refused the call before any event');
      s.received = true;   // a model event came
    } catch { /* the turn's own error handling */ }
    finally { await s.settle(s.received); }
  });
  try {
    sdkChat.resumeHeldInterjections({ schedule: () => {} })();
    await until(() => starts.length >= 2, 'a second delivery turn after the put-back');
    await idle(); await tick(50);
    assert.strictEqual(starts[0].failed, true);
    assert.strictEqual(starts.filter(s => !s.failed && (s.carried || []).some(i => i.id === 'ij-s2')).length, 1, 'delivered once by the turn that reached the model');
    assert.strictEqual(stash().length, 0); assert.strictEqual(inflight().length, 0);
    assert.ok(!Q.heldPutBacksNow().has(B), 'the acknowledgement clears the back-off');
  } finally { T.setTestStreamer(stdStreamer); clearStash(); starts.length = 0; Q.heldPutBacksNow().clear(); }
});

test('(S2b) a turn that streamed an event but saved no text acknowledges what it took: no second delivery at restoreInflight', async () => {
  clearStash();
  sdkInterject.stashUndelivered(B, [{ message: 'seen, no text', ts: 1, id: 'ij-s2b', heldFor: 'restart', from: 'api' }]);
  const carried = sdkInterject.takeUndelivered(B);
  const s = Q.carriedSettler(B, carried);
  assert.strictEqual(s.acked, false);
  assert.strictEqual(await s.settle(true), 'acked');
  assert.strictEqual(inflight().length, 0);
  assert.strictEqual(sdkInterject.restoreInflight(PENDING, { includeThisProcess: true }), 0, 'nothing to put back at the next start');
  assert.strictEqual(stash().length, 0);
  assert.strictEqual(await s.settle(false), 'acked', 'settled once');
  clearStash();
});

test('(S2c) an acknowledgement write that fails leaves acked false and is tried again (3 attempts in all); still failing: left in flight', async () => {
  clearStash();
  const orig = sdkInterject.ackDelivered;
  try {
    sdkInterject.stashUndelivered(B, [{ message: 'ack fails', ts: 1, id: 'ij-s2c', heldFor: 'restart', from: 'api' }]);
    let s = Q.carriedSettler(B, sdkInterject.takeUndelivered(B), { retryMs: 1 });
    let calls = 0;
    sdkInterject.ackDelivered = () => { calls++; throw new Error('disk full'); };
    assert.strictEqual(s.ack(), false, 'a save: the write failed');
    assert.strictEqual(s.acked, false);
    sdkInterject.ackDelivered = orig;
    assert.strictEqual(s.ack(), true, 'the next save tries again');
    assert.strictEqual(s.acked, true);
    assert.strictEqual(inflight().length, 0);
    assert.strictEqual(await s.settle(true), 'acked');
    // never succeeds: three attempts in all (one at a save, two at the end), then logged and left in flight
    sdkInterject.stashUndelivered(B, [{ message: 'ack keeps failing', ts: 2, id: 'ij-s2c2', heldFor: 'restart', from: 'api' }]);
    s = Q.carriedSettler(B, sdkInterject.takeUndelivered(B), { retryMs: 1 });
    calls = 0;
    sdkInterject.ackDelivered = () => { calls++; throw new Error('disk full'); };
    s.ack();
    assert.strictEqual(await s.settle(true), 'inflight');
    assert.strictEqual(calls, Q.carriedAckAttempts()); assert.strictEqual(calls, 3);
    assert.strictEqual(s.acked, false);
    sdkInterject.ackDelivered = orig;
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s2c2'], 'left in flight (put back at the next start)');
    // the agent keeps its place in heldAgents while a turn of this process holds items in flight
    Q.heldAgentsNow().add(B);
    assert.strictEqual(Q.deliverHeldInterjections(B), false);
    assert.ok(Q.heldAgentsNow().has(B), 'not dropped while items are in flight');
    sdkInterject.restoreInflight(PENDING, { includeThisProcess: true });
    sdkInterject.takeUndelivered(B); sdkInterject.ackDelivered(B, ['ij-s2c2']);
    Q.deliverHeldInterjections(B);
    assert.ok(!Q.heldAgentsNow().has(B), 'dropped once nothing is held or in flight');
  } finally { sdkInterject.ackDelivered = orig; clearStash(); Q.heldAgentsNow().delete(B); }
});

test('(S2d) each stream path settles what it took with its own "model received the prompt" signal; the caller settles a turn that threw first', () => {
  const SRC = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  const fn = (name) => { const i = SRC.search(new RegExp(`async function ${name}\\s*\\(`)); return SRC.slice(i, SRC.indexOf('\n}\n', i)); };
  const gw = fn('streamViaGateway');
  assert.match(gw, /const carriedSettle = carriedSettler\(agentName, carriedInterjections\);/);
  assert.match(gw, /if \(chunk\.hub_event\) \{[\s\S]*?continue;\n\s+\}\n\s+carriedReceived = carriedSettle\.received = true;/, 'any model chunk (not a hub status event, not an error)');
  assert.match(gw, /await carriedSettle\.settle\(carriedReceived \|\| bridgeTurnOutcome === 'completed'\);/);
  assert.match(gw, /const ackCarried = \(\) => \{ if \(carriedAcked \|\| !carriedReceived\) return; if \(carriedSettle\.ack\(\)\) carriedAcked = true; \};/);
  const sdk = fn('streamViaSdk');
  assert.match(sdk, /const carriedSettle = carriedSettler\(agentName, carriedInterjections\);/);
  assert.match(sdk, /if \(!msg\.error && \(msg\.type === 'stream_event' \|\| msg\.type === 'assistant'[^\n]*\) carriedReceived = carriedSettle\.received = true;/);
  assert.match(sdk, /\} finally \{[\s\S]*await carriedSettle\.settle\(carriedReceived\);/);
  assert.match(sdk, /const ackCarried = \(\) => \{ if \(carriedAcked \|\| !carriedReceived\) return; if \(carriedSettle\.ack\(\)\) carriedAcked = true; \};/);
  const reserved = fn('handleChatStreamReserved');
  assert.match(reserved, /const carriedBox = \{ settler: null \};/);
  assert.strictEqual((reserved.match(/\n\s+carriedBox,\n/g) || []).length, 3, 'passed to the Codex, SDK and gateway paths');
  // in the turn's finally, after the turn's own markers are cleared (the settle may wait for its ack retries)
  assert.match(reserved, /finally \{\n[\s\S]{0,1500}?if \(ownerTurn\) ownerTurnAgents\.delete\(agent\);[\s\S]{0,800}?if \(carriedBox\.settler && !carriedBox\.settler\.settled\) \{ try \{ await carriedBox\.settler\.settle\(carriedBox\.settler\.received === true\);/);
});

test('(S3) a browser /api/chat retry with a used client_id is already_sent; a fresh client_id and no client_id run normally', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted();
  T.setTestStreamer(savingStreamer);
  try {
    gate.close();
    const held = await browserChat({ agent: B, message: 'browser held', client_id: 'cid-s3' });
    assert.strictEqual(held.status, 202);
    gate.open();
    await until(() => starts.some(s => s.message === RESTART_WORDS), 'delivery'); await idle(); await tick(50);
    starts.length = 0;
    const retry = await browserChat({ agent: B, message: 'browser held', client_id: 'cid-s3' });
    assert.strictEqual(retry.status, 200);
    assert.deepStrictEqual(retry.json, { already_sent: true, client_id: 'cid-s3', noNewTurn: true });   // changed: + noNewTurn (the answer starts no turn: X-Turn-None too)
    // the same person on the stream route, without queue_behind_consult: already_sent too
    const viaStream = await post({ agent: B, message: 'browser held', client_id: 'cid-s3' }, { 'x-test-user': 'u2' });
    assert.ok(sse(viaStream).some(e => e.type === 'already_sent' && e.client_id === 'cid-s3'), viaStream.text);
    // another account with the same client_id is a new message
    const other = await browserChat({ agent: B, message: 'from u3', client_id: 'cid-s3' }, 'u3');
    assert.ok(other.json && 'response' in other.json, JSON.stringify(other.json)); await idle();
    const fresh = await browserChat({ agent: B, message: 'fresh id', client_id: 'cid-s3-new' });
    assert.strictEqual(fresh.status, 200); assert.ok('response' in fresh.json); await idle();
    const none = await browserChat({ agent: B, message: 'no id' });
    assert.strictEqual(none.status, 200); assert.ok('response' in none.json); await idle();
    const again = await browserChat({ agent: B, message: 'fresh id', client_id: 'cid-s3-new' });
    assert.ok(again.json && 'response' in again.json, 'a normal send writes no receipt: the same id runs again'); await idle();
    assert.deepStrictEqual(starts.map(s => s.message), ['from u3', 'fresh id', 'no id', 'fresh id']);
    assert.ok(!starts.some(s => s.message === 'browser held'), 'the held message never ran twice');
  } finally { T.setTestStreamer(stdStreamer); gate.open(); clearStash(); await tick(50); starts.length = 0; T.resetOwnerStarted(); }
});

test('(S4) "__inflight__" can never be an agent name (create, rename, clone), and the store refuses it', async () => {
  const agents = L('agents');
  assert.strictEqual(agents.isValidAgentName('__inflight__'), false, 'create: names start with a lowercase letter');
  assert.strictEqual(sdkInterject.INFLIGHT_KEY, '__inflight__');
  const r = await agents.renameAgent(B, '__inflight__');
  assert.strictEqual(r.success, false); assert.match(r.error, /Invalid name/);
  const c = await agents.cloneAgent(B, '__inflight__');
  assert.strictEqual(c.success, false); assert.match(c.error, /Invalid name/);
  assert.throws(() => sdkInterject.stashUndelivered('__inflight__', [{ message: 'x', ts: 1 }], path.join(ISO.data, 'never.json')), /not an agent name/);
});

// ── S3 durable acknowledgement: strict admission read, proof of delivery in the conversation log, Codex's own "received" sign ──

const HELD_CHECK_WORDS = 'Your Maestro could not check whether this message was already sent. Send again in a few seconds.';

test('(D1) a store that cannot be read or parsed: admission answers a retryable 503 and starts no turn; a missing store (ENOENT) is a fresh install', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted();
  T.setTestStreamer(stdStreamer);
  try {
    fs.writeFileSync(PENDING, '{ "not": json');   // not JSON
    assert.deepStrictEqual(sdkInterject.listHeld(), [], 'display readers stay best-effort');
    assert.throws(() => sdkInterject.listHeld(undefined, { strict: true }), /could not be read/);
    assert.throws(() => Q.restartHeldCopy(B, 'u:u1', 'cid-d1'), /could not be read/);
    // a person on the stream route: one SSE error event, status 503, retry
    const p = await post({ agent: B, message: 'check me', client_id: 'cid-d1' }, { 'x-test-user': 'u1' });
    const err = sse(p).find(e => e.type === 'error');
    assert.ok(err, p.text);
    assert.strictEqual(err.status, 503); assert.strictEqual(err.retry, true); assert.strictEqual(err.error, HELD_CHECK_WORDS);
    // a program (API token): the 503 JSON
    const t = await post({ agent: B, message: 'check me', client_id: 'cid-d1t' }, { 'x-test-kind': 'token' });
    assert.strictEqual(t.status, 503);
    assert.deepStrictEqual(t.json, { error: HELD_CHECK_WORDS, retry: true });
    // a browser on /api/chat
    const b = await browserChat({ agent: B, message: 'check me', client_id: 'cid-d1b' }, 'u1');
    assert.strictEqual(b.status, 503); assert.deepStrictEqual(b.json, { error: HELD_CHECK_WORDS, retry: true });
    // during a restart, holdDuringRestart's duplicate check answers the same way, and nothing is held
    gate.close();
    try {
      const h = await post({ agent: B, message: 'check me', client_id: 'cid-d1h' }, { 'x-test-kind': 'token' });
      assert.strictEqual(h.status, 503); assert.deepStrictEqual(h.json, { error: HELD_CHECK_WORDS, retry: true });
    } finally { gate.open(); }
    assert.strictEqual(fs.readFileSync(PENDING, 'utf8'), '{ "not": json', 'the unreadable store is left as it was (nothing held, nothing moved)');
    // a read error that is not ENOENT (a folder where the file should be): the same 503
    fs.rmSync(PENDING, { force: true }); fs.mkdirSync(PENDING);
    const d = await post({ agent: B, message: 'check me', client_id: 'cid-d1d' }, { 'x-test-kind': 'token' });
    assert.strictEqual(d.status, 503); assert.strictEqual(d.json.retry, true);
    await tick(30);
    assert.strictEqual(starts.length, 0, 'no turn started');
    // ENOENT: a fresh install, the message runs normally
    fs.rmSync(PENDING, { recursive: true, force: true });
    assert.deepStrictEqual(sdkInterject.listHeld(undefined, { strict: true }), []);
    const ok = await post({ agent: B, message: 'fresh install', client_id: 'cid-d1e' }, { 'x-test-kind': 'token' });
    assert.notStrictEqual(ok.status, 503, ok.text);
    await idle();
    assert.deepStrictEqual(starts.map(s => s.message), ['fresh install']);
    // messages without client_id never read the store at admission
    fs.writeFileSync(PENDING, 'garbage');
    await post({ agent: B, message: 'no id' }, { 'x-test-kind': 'token' }); await idle();
    assert.deepStrictEqual(starts.map(s => s.message), ['fresh install', 'no id']);
  } finally { try { fs.rmSync(PENDING, { recursive: true, force: true }); } catch {} clearStash(); starts.length = 0; T.setTestStreamer(stdStreamer); T.resetOwnerStarted(); }
});

const CONV = (agent) => path.join(ISO.data, 'conversations', `${agent}.jsonl`);
const convEntries = (agent) => { try { return fs.readFileSync(CONV(agent), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const asEarlierProcess = (agent) => {
  const all = JSON.parse(fs.readFileSync(PENDING, 'utf8'));
  all.__inflight__[agent] = all.__inflight__[agent].map(i => ({ ...i, boot: 'an-earlier-process' }));
  fs.writeFileSync(PENDING, JSON.stringify(all));
};

test('(D2) an exit right after the reply append (the ack never written): the next start finds deliveredHeldIds in the log and does not deliver again', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted();
  try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
  const orig = sdkInterject.ackDelivered;
  try {
    fs.mkdirSync(path.dirname(CONV(B)), { recursive: true });
    sdkInterject.stashUndelivered(B, [
      { message: 'd2 answered', ts: 1, id: 'ij-d2-a', heldFor: 'restart', from: { name: 'U7', id: 'u7' }, clientId: 'cid-d2' },
      { message: 'd2 not answered', ts: 2, id: 'ij-d2-b', heldFor: 'restart', from: 'api' },
    ]);
    // turn 1 of the old process: takes ij-d2-a, its reply is appended with the proof, then the acknowledgement write fails (the exit)
    const all0 = JSON.parse(fs.readFileSync(PENDING, 'utf8'));
    const bItem = all0[B].find(i => i.id === 'ij-d2-b');
    all0[B] = all0[B].filter(i => i.id === 'ij-d2-a'); fs.writeFileSync(PENDING, JSON.stringify(all0));
    const took = sdkInterject.takeUndelivered(B);
    const s = Q.carriedSettler(B, took, { retryMs: 1 });
    assert.deepStrictEqual(s.heldIds, ['ij-d2-a']);
    assert.strictEqual(sdkChat.appendConversationLog(B, 'assistant', 'the reply to d2', false, { deliveredHeldIds: s.heldIds }), true);
    sdkInterject.ackDelivered = () => { throw new Error('the process exited here'); };
    assert.strictEqual(s.ack(), false);
    sdkInterject.ackDelivered = orig;
    // a later progress save of the same reply (replacing its line, no ids passed) keeps the proof
    assert.strictEqual(sdkChat.appendConversationLog(B, 'assistant', 'the reply to d2, longer now', true, undefined), true);
    let last = convEntries(B).pop();
    assert.strictEqual(last.content, 'the reply to d2, longer now');
    assert.deepStrictEqual(last.deliveredHeldIds, ['ij-d2-a'], 'kept on the replacement');
    // a turn of the old process took ij-d2-b too, and died before any reply
    const all1 = JSON.parse(fs.readFileSync(PENDING, 'utf8'));
    all1.__inflight__[B].push({ ...bItem, takenAt: Date.now(), boot: 'x' }); fs.writeFileSync(PENDING, JSON.stringify(all1));
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-d2-a', 'ij-d2-b']);
    asEarlierProcess(B);
    // the new boot
    T.setTestStreamer(savingStreamer);
    const writes = [];
    const origRename = fs.renameSync;
    fs.renameSync = function (a, b2, ...r) { if (String(b2) === PENDING) writes.push(a); return origRename.call(this, a, b2, ...r); };
    let run;
    try { run = sdkChat.resumeHeldInterjections({ schedule: () => {} }); } finally { fs.renameSync = origRename; }
    assert.strictEqual(writes.length, 1, 'ONE store write at start-up');
    assert.strictEqual(inflight().length, 0);
    assert.deepStrictEqual(stash().map(i => i.id), ['ij-d2-b'], 'only the item without a record goes back to pending');
    assert.ok(receiptKeys().includes(`${B}\0u7\0cid-d2`), 'the delivered item\'s receipt exists');
    run();
    await until(() => starts.some(s2 => s2.message === RESTART_WORDS), 'delivery'); await idle(); await tick(50);
    assert.strictEqual(deliveriesOf('d2 answered'), 0, 'no second delivery');
    assert.strictEqual(deliveriesOf('d2 not answered'), 1, 'the unmatched one is delivered');
    assert.strictEqual(stash().length, 0); assert.strictEqual(inflight().length, 0);
    // a retry of the delivered message stays already_sent (by its receipt)
    const r = await post({ agent: B, message: 'd2 answered', client_id: 'cid-d2' }, { 'x-test-user': 'u7' });
    assert.ok(sse(r).some(e => e.type === 'already_sent'), r.text);
  } finally { sdkInterject.ackDelivered = orig; T.setTestStreamer(stdStreamer); clearStash(); starts.length = 0; T.resetOwnerStarted(); try { fs.rmSync(RECEIPTS, { force: true }); } catch {} }
});

test('(D2b) restoreInflight unit: the log proof removes only matching items of an earlier process; a refused receipt keeps them in flight; the log module stores bounded ids on assistant lines only', () => {
  const dir = fs.mkdtempSync(path.join(ISO.data, 'proof-'));
  const F = path.join(dir, 'p.json');
  try {
    sdkInterject.stashUndelivered('ag', [{ message: 'a', ts: 1, id: 'pa', heldFor: 'restart', from: 'api' }, { message: 'b', ts: 2, id: 'pb', heldFor: 'compaction' }], F);
    sdkInterject.takeUndelivered('ag', F);
    const seen = [];
    assert.strictEqual(sdkInterject.restoreInflight(F, { deliveredIds: () => new Set(['pa']) }), 0, 'this process: untouched');
    assert.strictEqual(sdkInterject.restoreInflight(F, { includeThisProcess: true, deliveredIds: (a) => { seen.push(a); return ['pa']; }, onDelivered: () => false }), 1);
    let raw = JSON.parse(fs.readFileSync(F, 'utf8'));
    assert.deepStrictEqual(seen, ['ag']);
    assert.deepStrictEqual(raw.ag.map(i => i.id), ['pb'], 'unmatched: back to pending');
    assert.deepStrictEqual(raw.__inflight__.ag.map(i => i.id), ['pa'], 'matched but its receipt refused: stays in flight, never back to pending');
    // the log cannot be read: unknown, so nothing goes back to pending (it may have been delivered); it stays in flight
    assert.strictEqual(sdkInterject.restoreInflight(F, { includeThisProcess: true, deliveredIds: () => { throw new Error('log unreadable'); } }), 0, 'no proof readable: left in flight');
    raw = JSON.parse(fs.readFileSync(F, 'utf8'));
    assert.deepStrictEqual(raw.ag.map(i => i.id), ['pb']); assert.deepStrictEqual(raw.__inflight__.ag.map(i => i.id), ['pa']);
    assert.strictEqual(sdkInterject.restoreInflight(F, { includeThisProcess: true, deliveredIds: () => sdkInterject.DELIVERY_UNKNOWN }), 0, 'DELIVERY_UNKNOWN: the same');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(F, 'utf8')).__inflight__.ag.map(i => i.id), ['pa']);
    // none found (an empty answer, e.g. no log at all): put back
    const wantedSeen = [];
    assert.strictEqual(sdkInterject.restoreInflight(F, { includeThisProcess: true, deliveredIds: (a, w) => { wantedSeen.push(w); return new Set(); } }), 1, 'none found: put back');
    assert.deepStrictEqual(wantedSeen, [['pa']], 'the wanted ids are passed');
    raw = JSON.parse(fs.readFileSync(F, 'utf8'));
    assert.deepStrictEqual(raw.ag.map(i => i.id), ['pa', 'pb']); assert.ok(!raw.__inflight__);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const A2 = 'zz_rh_logonly';
  fs.mkdirSync(path.dirname(CONV(A2)), { recursive: true });
  sdkChat.appendConversationLog(A2, 'user', 'hello', false, { deliveredHeldIds: ['x'] });
  sdkChat.appendConversationLog(A2, 'assistant', 'hi', false, { deliveredHeldIds: ['ok-1', 'ok-1', 7, '', 'y'.repeat(201), 'ok-2'] });
  const e = convEntries(A2);
  assert.ok(!('deliveredHeldIds' in e[0]), 'never on a user line');
  assert.deepStrictEqual(e[1].deliveredHeldIds, ['ok-1', 'ok-2']);
  sdkChat.appendConversationLog(A2, 'assistant', 'hi', true, { deliveredHeldIds: ['ok-3'] });
  assert.deepStrictEqual(convEntries(A2).pop().deliveredHeldIds, ['ok-1', 'ok-2', 'ok-3'], 'same text, new ids: the line is written again with them');
});

test('(D2c) every stream path saves the carried held ids in the reply line that is followed by the acknowledgement', () => {
  const SRC = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  const fn = (name) => { const i = SRC.search(new RegExp(`async function ${name}\\s*\\(`)); return SRC.slice(i, SRC.indexOf('\n}\n', i)); };
  for (const [name, n] of [['streamViaGateway', 2], ['streamViaSdk', 2]]) {
    const saves = fn(name).match(/appendConversationLog\(agentName, 'assistant', [^\n]*withDeliveredHeld\([^\n]*carriedSettle, carriedReceived\)\)\)[\s\S]{0,200}?ackCarried\(\)/g) || [];
    assert.strictEqual(saves.length, n, `${name}: progress save and final save`);
  }
  const cx = fn('streamViaCodex');
  assert.strictEqual((cx.match(/appendConversationLog\(agentName, 'assistant', [^\n]*heldMeta\(/g) || []).length, 2, 'Codex: progress save and final save');
  assert.match(cx, /heldMeta = \(m\) => withDeliveredHeld\(m, carriedSettle, carriedHandedOver\);/);
});

// ── S4: strict reads validate the shape; recovery finds the proof anywhere in the retained log; trims keep it ──

test('(S4a) a store of the wrong shape (null, [], an agent entry that is not a list, an in-flight list that is not an object): admission answers the retryable 503 and the file is untouched', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted();
  T.setTestStreamer(stdStreamer);
  const asideCount = () => fs.readdirSync(path.dirname(PENDING)).filter(f => f.startsWith('pending-interjections.json.unreadable-')).length;
  const aside0 = asideCount();   // earlier tests may have left some
  try {
    let n = 0;
    for (const raw of ['null', '[]', JSON.stringify({ agent: 'x' }), JSON.stringify({ __inflight__: [] }), '42', '"text"', JSON.stringify({ [B]: [1] }), JSON.stringify({ __inflight__: { [B]: [null] } })]) {
      fs.writeFileSync(PENDING, raw);
      assert.deepStrictEqual(sdkInterject.listHeld(), [], `best-effort stays empty: ${raw}`);
      assert.throws(() => sdkInterject.listHeld(undefined, { strict: true }), /could not be read/, raw);
      const t = await post({ agent: B, message: 'shape check', client_id: `cid-s4a-${n++}` }, { 'x-test-kind': 'token' });
      assert.strictEqual(t.status, 503, `${raw}: ${t.text}`);
      assert.deepStrictEqual(t.json, { error: HELD_CHECK_WORDS, retry: true });
      assert.strictEqual(fs.readFileSync(PENDING, 'utf8'), raw, `the file is untouched: ${raw}`);
      assert.strictEqual(asideCount(), aside0, 'nothing moved aside');
    }
    await tick(30);
    assert.strictEqual(starts.length, 0, 'no turn started');
    // a well-shaped store still answers
    fs.writeFileSync(PENDING, JSON.stringify({ [B]: [{ message: 'm', ts: 1, id: 'ok', heldFor: 'restart' }], __inflight__: { [B]: [] } }));
    assert.strictEqual(sdkInterject.listHeld(undefined, { strict: true }).length, 1);
  } finally { clearStash(); starts.length = 0; T.setTestStreamer(stdStreamer); T.resetOwnerStarted(); }
});

const S4 = 'zz_rh_s4';
const s4Inflight = () => { try { return (JSON.parse(fs.readFileSync(PENDING, 'utf8')).__inflight__ || {})[S4] || []; } catch { return []; } };
const s4Pending = () => { try { return JSON.parse(fs.readFileSync(PENDING, 'utf8'))[S4] || []; } catch { return []; } };
const s4Earlier = (ids) => fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [S4]: ids.map((id, i) => ({ message: `m ${id}`, ts: i + 1, id, heldFor: 'compaction', takenAt: 1, boot: 'an-earlier-process' })) } }));
const s4Filler = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ ts: new Date().toISOString(), role: i % 2 ? 'assistant' : 'user', content: `filler ${i}` })).join('\n') + '\n';

test('(S4b) the proof 500 lines back in the log is found: the item is not delivered again', () => {
  try { fs.rmSync(CONV(S4), { recursive: true, force: true }); } catch {}
  fs.mkdirSync(path.dirname(CONV(S4)), { recursive: true });
  try {
    fs.writeFileSync(CONV(S4), JSON.stringify({ ts: new Date().toISOString(), role: 'assistant', content: 'the old reply', deliveredHeldIds: ['ij-s4-old'] }) + '\n' + s4Filler(500));
    assert.ok(Q.deliveredHeldIdsFor(S4, ['ij-s4-old']).has('ij-s4-old'));
    assert.strictEqual(Q.deliveredHeldIdsFor('zz_rh_no_log_at_all', ['x']).size, 0, 'no log (ENOENT): none found');
    s4Earlier(['ij-s4-old', 'ij-s4-new']);
    sdkChat.resumeHeldInterjections({ schedule: () => {} });
    assert.strictEqual(s4Inflight().length, 0);
    assert.deepStrictEqual(s4Pending().map(i => i.id), ['ij-s4-new'], 'only the unproven one goes back; the proven one is not delivered again');
  } finally { clearStash(); try { fs.rmSync(CONV(S4), { recursive: true, force: true }); } catch {} try { fs.rmSync(RECEIPTS, { force: true }); } catch {} }
});

test('(S4c) a log that cannot be read (EISDIR): unknown, the items stay in flight and do not go back to pending', () => {
  try { fs.rmSync(CONV(S4), { recursive: true, force: true }); } catch {}
  fs.mkdirSync(CONV(S4), { recursive: true });   // a folder where the log should be: reading it fails with EISDIR
  const errs = []; const origErr = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  try {
    assert.throws(() => Q.deliveredHeldIdsFor(S4, ['ij-s4-x']), (e) => e.code === 'EISDIR');
    s4Earlier(['ij-s4-x', 'ij-s4-y']);
    sdkChat.resumeHeldInterjections({ schedule: () => {} });
    assert.deepStrictEqual(s4Inflight().map(i => i.id), ['ij-s4-x', 'ij-s4-y'], 'left in flight');
    assert.deepStrictEqual(s4Pending(), [], 'not put back');
    assert.ok(errs.some(l => /left in flight/.test(l)), errs.join('\n'));
    // the next start with a readable log reconciles them
    fs.rmSync(CONV(S4), { recursive: true, force: true });
    fs.writeFileSync(CONV(S4), JSON.stringify({ ts: new Date().toISOString(), role: 'assistant', content: 'r', deliveredHeldIds: ['ij-s4-x'] }) + '\n');
    sdkChat.resumeHeldInterjections({ schedule: () => {} });
    assert.strictEqual(s4Inflight().length, 0);
    assert.deepStrictEqual(s4Pending().map(i => i.id), ['ij-s4-y']);
  } finally { console.error = origErr; clearStash(); try { fs.rmSync(CONV(S4), { recursive: true, force: true }); } catch {} try { fs.rmSync(RECEIPTS, { force: true }); } catch {} }
});

test('(S4d) the log trim keeps the proof line of an id still in flight (and drops proof lines of settled ids)', () => {
  try { fs.rmSync(CONV(S4), { recursive: true, force: true }); } catch {}
  fs.mkdirSync(path.dirname(CONV(S4)), { recursive: true });
  try {
    const proof = (id) => JSON.stringify({ ts: new Date().toISOString(), role: 'assistant', content: `reply for ${id}`, deliveredHeldIds: [id] });
    fs.writeFileSync(CONV(S4), proof('ij-s4-live') + '\n' + proof('ij-s4-settled') + '\n' + s4Filler(310));
    s4Earlier(['ij-s4-live']);
    assert.strictEqual(sdkChat.appendConversationLog(S4, 'user', 'the message that triggers the trim'), true);
    const lines = fs.readFileSync(CONV(S4), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.strictEqual(lines.length, 201, 'trimmed to the last 200, plus the kept proof line');
    assert.deepStrictEqual(lines[0].deliveredHeldIds, ['ij-s4-live'], 'the proof of the in-flight id is kept, in front');
    assert.ok(!lines.some(e => (e.deliveredHeldIds || []).includes('ij-s4-settled')), 'a settled id\'s proof is trimmed as before');
    assert.strictEqual(lines[lines.length - 1].content, 'the message that triggers the trim');
    assert.ok(Q.deliveredHeldIdsFor(S4, ['ij-s4-live']).has('ij-s4-live'), 'recovery still finds it');
    // a store that cannot be read: every proof line is kept
    fs.writeFileSync(CONV(S4), proof('ij-s4-a') + '\n' + s4Filler(310));
    fs.writeFileSync(PENDING, 'not json');
    sdkChat.appendConversationLog(S4, 'user', 'again');
    const l2 = fs.readFileSync(CONV(S4), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepStrictEqual(l2[0].deliveredHeldIds, ['ij-s4-a']);
  } finally { clearStash(); try { fs.rmSync(CONV(S4), { recursive: true, force: true }); } catch {} }
});

test('(D3) Codex: a run that fails before any event puts the items back; once Codex sent its first event they are acknowledged (with the proof in the log)', async () => {
  const fake = path.join(ISO.root, 'fake-codex');
  fs.mkdirSync(fake, { recursive: true });
  const bin = path.join(fake, 'codex');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs'); const dir = ${JSON.stringify(fake)};
let input = ''; process.stdin.on('data', c => { input += c; });
process.stdin.on('end', () => {
  const n = Number(fs.existsSync(dir + '/count') ? fs.readFileSync(dir + '/count', 'utf8') : 0) + 1;
  fs.writeFileSync(dir + '/count', String(n));
  fs.appendFileSync(dir + '/prompts.jsonl', JSON.stringify({ n, input }) + '\\n');
  const plan = JSON.parse(fs.readFileSync(dir + '/plan.json', 'utf8'));
  const step = plan[n - 1] || { code: 9, err: 'no plan' };
  for (const l of step.out || []) process.stdout.write(JSON.stringify(l) + '\\n');
  if (step.err) process.stderr.write('error: ' + step.err + '\\n');
  process.exitCode = step.code || 0;
});
`, { mode: 0o755 });
  const runs = () => Number(fs.existsSync(path.join(fake, 'count')) ? fs.readFileSync(path.join(fake, 'count'), 'utf8') : 0);
  const prompts = () => fs.readFileSync(path.join(fake, 'prompts.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  fs.writeFileSync(path.join(fake, 'plan.json'), JSON.stringify([
    { code: 1, err: 'could not reach the model' },   // 1: fails before any event
    { out: [{ type: 'thread.started', thread_id: 'th-d3' }, { type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: 'Got the held message.' } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }] },   // 2: answers
    { out: [{ type: 'turn.started' }], code: 1, err: 'cut off after it started' },   // 3: the first event, then a failure
    { code: 1, err: 'the fresh thread fails too' },   // 4: the same turn's one retry on a fresh thread (run 3 resumed th-d3, saw no output)
  ]));
  // a model list on disk, so the turn never waits for a discovery run across providers
  const DISC = path.join(ISO.data, 'discovered-models.json');
  if (!fs.existsSync(DISC)) fs.writeFileSync(DISC, JSON.stringify({ 'claude-sdk': ['default'], 'codex-cli': ['gpt-test'] }));
  const env0 = { CODEX_CLI_PATH: process.env.CODEX_CLI_PATH, HUB_CODEX_TRANSPORT: process.env.HUB_CODEX_TRANSPORT };
  process.env.CODEX_CLI_PATH = bin; process.env.HUB_CODEX_TRANSPORT = 'exec';
  const inflightCx = () => { try { return (JSON.parse(fs.readFileSync(PENDING, 'utf8')).__inflight__ || {})[CX] || []; } catch { return []; } };
  const stashCx = () => { try { return JSON.parse(fs.readFileSync(PENDING, 'utf8'))[CX] || []; } catch { return []; } };
  const idleCx = () => until(() => !sdkChat.isAgentActive(CX), `${CX} idle`, 15000);
  const putBacks = [];
  const origPutBack = sdkInterject.putBack;
  clearStash(); Q.heldPutBacksNow().clear();
  T.setTestStreamer(null);   // the real Codex path
  // the stand-in runs as a plain child (no systemd scope: the throwaway install's environment has no user manager to reach)
  const scopeWrap = L('scope-wrap');
  const origWrap = scopeWrap.wrap;
  scopeWrap.wrap = (file, args) => ({ file, args: Array.isArray(args) ? args : [] });
  sdkInterject.putBack = function (agent, items, ...r) { putBacks.push({ agent, ids: (items || []).map(i => i.id) }); return origPutBack.call(this, agent, items, ...r); };
  try {
    fs.mkdirSync(await L('agents').getAgentWorkspace(CX), { recursive: true });   // the stand-in's working folder
    sdkInterject.stashUndelivered(CX, [{ message: 'held for codex', ts: Date.now(), id: 'ij-d3-a', heldFor: 'restart', from: 'api' }]);
    Q.heldAgentsNow().add(CX);
    assert.strictEqual(Q.deliverHeldInterjections(CX), true);
    try { await until(() => runs() >= 2, 'the failed run, then the delivery turn scheduled by the put-back', 15000); }
    catch (e) { e.message += ` (runs ${runs()}; ${JSON.stringify(convEntries(CX)).slice(0, 1500)})`; throw e; }
    await idleCx(); await tick(100);
    assert.deepStrictEqual(putBacks, [{ agent: CX, ids: ['ij-d3-a'] }], 'run 1 failed before any event: the item went back');
    const p = prompts();
    assert.ok(p[0].input.includes('held for codex') && p[1].input.includes('held for codex'), 'both runs carried it');
    assert.strictEqual(runs(), 2, 'no third run');
    assert.strictEqual(stashCx().length, 0); assert.strictEqual(inflightCx().length, 0, 'run 2 (events came) acknowledged it');
    const reply = convEntries(CX).filter(e => e.role === 'assistant').pop();
    assert.ok(reply && /Got the held message/.test(reply.content), JSON.stringify(convEntries(CX)));
    assert.deepStrictEqual(reply.deliveredHeldIds, ['ij-d3-a'], 'the reply line is the proof of delivery');
    // run 3: Codex started the turn (its first event), then failed: acknowledged, not put back, not delivered again
    putBacks.length = 0;
    sdkInterject.stashUndelivered(CX, [{ message: 'second held for codex', ts: Date.now(), id: 'ij-d3-b', heldFor: 'restart', from: 'api' }]);
    Q.heldAgentsNow().add(CX);
    assert.strictEqual(Q.deliverHeldInterjections(CX), true);
    await until(() => runs() >= 4, 'run 3 and its in-turn retry (run 4)', 15000);
    await idleCx(); await tick(200);
    assert.deepStrictEqual(putBacks, [], 'received (run 3 started the model turn): never put back, though the retry failed before any event');
    assert.strictEqual(runs(), 4, 'no further turn');
    assert.strictEqual(stashCx().length, 0); assert.strictEqual(inflightCx().length, 0, 'acknowledged at the turn\'s end');
  } finally {
    sdkInterject.putBack = origPutBack; scopeWrap.wrap = origWrap;
    for (const [k, v] of Object.entries(env0)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    T.setTestStreamer(stdStreamer); clearStash(); Q.heldPutBacksNow().clear(); Q.heldAgentsNow().delete(CX); starts.length = 0;
  }
});

test('(R6) the Claude check: an API "model not found" is not "broken"; a program that cannot start still is', () => {
  const dir = fs.mkdtempSync(path.join(ISO.data, 'welcome-'));
  const s = { providers: {} };
  const settings = { get: () => s, hasAnyApiKey: () => false, getProviderKey: () => '', getProviderUrl: () => '' };
  const w = L('welcome').createWelcome({ dataDir: dir, env: {}, settings, claudeAuth: { hasSdkCredentials: () => false } });
  assert.notStrictEqual(w.classifyClaude('API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-x not found"}}').state, 'broken');
  assert.strictEqual(w.classifyClaude('model not found').state, 'error');
  assert.strictEqual(w.classifyClaude('spawn claude ENOENT').state, 'broken');
  assert.strictEqual(w.classifyClaude('Error: spawn /usr/bin/claude EACCES').state, 'broken');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── S5: a log that could not be read is tried again in this process; New Session never destroys unreconciled proof ──

const S5_OTHER = 'zz_rh_s5_other';
const earlierItem = (id, message, extra = {}) => ({ message, ts: Date.now(), id, heldFor: 'restart', from: 'api', takenAt: 1, boot: 'an-earlier-process', ...extra });

test('(S5a) one failed log read, then success in the SAME process: the retry (5 s, 10 s ... backoff) reconciles only that agent; proved: delivered zero times again, unproved: exactly once', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {}
  try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
  fs.mkdirSync(CONV(B), { recursive: true });   // a folder where the log should be: reading it fails (EISDIR)
  const errs = []; const origErr = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  const scheduled = [];
  const schedule = (fn, ms) => { scheduled.push({ fn, ms }); return null; };
  try {
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s5-p', 's5 proved'), earlierItem('ij-s5-u', 's5 unproved')] } }));
    T.setTestStreamer(savingStreamer);
    const run = sdkChat.resumeHeldInterjections({ schedule });
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s5-p', 'ij-s5-u'], 'unknown: left in flight');
    assert.deepStrictEqual(stash(), [], 'not put back');
    const retries = () => scheduled.filter(s => s.fn !== run);   // the start-up delivery check is the returned run
    assert.deepStrictEqual(retries().map(s => s.ms), [5000], 'a retry for the agent in 5 s');
    assert.ok(Q.heldReconcileRetriesNow().has(B));
    // the first retry: the log still cannot be read -> the next one in 10 s, still in flight
    retries()[0].fn();
    assert.deepStrictEqual(retries().map(s => s.ms), [5000, 10000], 'backoff doubles');
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s5-p', 'ij-s5-u']);
    // another agent's earlier-process item (no log at all: would be put back if it were looked at) is not touched by B's retry
    const all = JSON.parse(fs.readFileSync(PENDING, 'utf8'));
    all.__inflight__[S5_OTHER] = [earlierItem('ij-s5-o', 's5 other')];
    fs.writeFileSync(PENDING, JSON.stringify(all));
    // the log becomes readable, with the proof of ij-s5-p
    fs.rmSync(CONV(B), { recursive: true, force: true });
    fs.writeFileSync(CONV(B), JSON.stringify({ ts: new Date().toISOString(), role: 'assistant', content: 'the reply to s5', deliveredHeldIds: ['ij-s5-p'] }) + '\n');
    retries()[1].fn();
    assert.strictEqual(inflight().length, 0, 'reconciled: nothing of B left in flight');
    assert.ok(!Q.heldReconcileRetriesNow().has(B), 'no more retries for the agent');
    assert.strictEqual(retries().length, 2, 'none scheduled after success');
    const after1 = JSON.parse(fs.readFileSync(PENDING, 'utf8'));
    assert.deepStrictEqual((after1.__inflight__ || {})[S5_OTHER].map(i => i.id), ['ij-s5-o'], 'the other agent is left as it was');
    assert.ok(!after1[S5_OTHER], 'the other agent\'s item is not put back by B\'s retry');
    // the retry triggers the delivery itself (as start-up does)
    await until(() => starts.some(s2 => s2.message === RESTART_WORDS), 'delivery after the retry'); await idle(); await tick(50);
    run();   // the start-up check later: nothing left to deliver
    await tick(50); await idle();
    assert.strictEqual(deliveriesOf('s5 proved'), 0, 'proved: never delivered again');
    assert.strictEqual(deliveriesOf('s5 unproved'), 1, 'unproved: delivered exactly once');
    assert.strictEqual(stash().length, 0); assert.strictEqual(inflight().length, 0);
    assert.ok(errs.some(l => /left in flight/.test(l)), errs.join('\n'));
  } finally {
    console.error = origErr; T.setTestStreamer(stdStreamer); clearStash(); starts.length = 0; T.resetOwnerStarted();
    Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
    try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {} try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
  }
});

test('(S5b) reply saved (deliveredHeldIds) -> acknowledgement write fails -> New Session -> restart: zero redeliveries; the unanswered one exactly once', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear();
  try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {}
  try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
  fs.mkdirSync(path.dirname(CONV(B)), { recursive: true });
  const orig = sdkInterject.ackDelivered;
  try {
    sdkInterject.stashUndelivered(B, [
      { message: 's5b answered', ts: 1, id: 'ij-s5b-a', heldFor: 'restart', from: { name: 'U8', id: 'u8' }, clientId: 'cid-s5b' },
      { message: 's5b not answered', ts: 2, id: 'ij-s5b-n', heldFor: 'restart', from: 'api' },
    ]);
    const took = sdkInterject.takeUndelivered(B);
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s5b-a', 'ij-s5b-n']);
    // the reply answers only ij-s5b-a (its id in the reply line); the acknowledgement write fails
    const s = Q.carriedSettler(B, took.filter(i => i.id === 'ij-s5b-a'), { retryMs: 1 });
    assert.strictEqual(sdkChat.appendConversationLog(B, 'assistant', 'the reply to s5b', false, { deliveredHeldIds: s.heldIds }), true);
    sdkInterject.ackDelivered = () => { throw new Error('the ack write failed'); };
    assert.strictEqual(s.ack(), false);
    sdkInterject.ackDelivered = orig;
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s5b-a', 'ij-s5b-n'], 'still in flight: the log is the only proof');
    // New Session: the proven one is acknowledged first (with its receipt), then the log goes; the unproven one stays in flight
    sdkChat.clearConversation(B);
    assert.ok(!fs.existsSync(CONV(B)), 'the log is cleared');
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s5b-n'], 'only the unanswered one is left in flight');
    assert.ok(receiptKeys().includes(`${B}\0u8\0cid-s5b`), 'the acknowledged item\'s receipt exists');
    // the restart
    asEarlierProcess(B);
    T.setTestStreamer(savingStreamer);
    const run = sdkChat.resumeHeldInterjections({ schedule: () => {} });
    assert.deepStrictEqual(stash().map(i => i.id), ['ij-s5b-n']);
    run();
    await until(() => starts.some(s2 => s2.message === RESTART_WORDS), 'delivery'); await idle(); await tick(50);
    assert.strictEqual(deliveriesOf('s5b answered'), 0, 'zero redeliveries');
    assert.strictEqual(deliveriesOf('s5b not answered'), 1, 'the unanswered one exactly once');
    assert.strictEqual(stash().length, 0); assert.strictEqual(inflight().length, 0);
  } finally {
    sdkInterject.ackDelivered = orig; T.setTestStreamer(stdStreamer); clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear();
    try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {} try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
  }
});

test('(S5c) New Session is refused with the error (log kept) when the store or the log cannot be read, or the acknowledgement cannot be written', () => {
  clearStash();
  try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {}
  fs.mkdirSync(path.dirname(CONV(B)), { recursive: true });
  const logText = JSON.stringify({ ts: new Date().toISOString(), role: 'assistant', content: 'r', deliveredHeldIds: ['ij-s5c'] }) + '\n';
  const refused = (e) => e && e.message === Q.NEW_SESSION_BUSY_WORDS && e.status === 409 && e.code === 'new_session_busy';
  const origErr = console.error; console.error = () => {};
  const orig = sdkInterject.ackDelivered;
  try {
    assert.strictEqual(Q.NEW_SESSION_BUSY_WORDS, 'Your Maestro is still saving the last reply. Press New Session again in a few seconds.');
    // an unreadable store (not JSON, then a folder)
    fs.writeFileSync(CONV(B), logText);
    for (const bad of ['not json', 'dir']) {
      fs.rmSync(PENDING, { recursive: true, force: true });
      if (bad === 'dir') fs.mkdirSync(PENDING); else fs.writeFileSync(PENDING, bad);
      assert.throws(() => sdkChat.clearConversation(B), refused, bad);
      assert.throws(() => sdkChat.clearConversationLog(B), refused, bad);
      assert.strictEqual(fs.readFileSync(CONV(B), 'utf8'), logText, `the log is kept (${bad})`);
    }
    fs.rmSync(PENDING, { recursive: true, force: true });
    // the acknowledgement write fails: refused, log kept, item still in flight; once it works the clear goes through
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s5c', 's5c')] } }));
    sdkInterject.ackDelivered = () => { throw new Error('disk full'); };
    assert.throws(() => sdkChat.clearConversation(B), refused);
    assert.strictEqual(fs.readFileSync(CONV(B), 'utf8'), logText);
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s5c']);
    sdkInterject.ackDelivered = orig;
    // a log that cannot be read while an item is in flight: refused, nothing changed
    fs.rmSync(CONV(B), { force: true }); fs.mkdirSync(CONV(B));
    assert.throws(() => sdkChat.clearConversationLog(B), refused);
    assert.ok(fs.statSync(CONV(B)).isDirectory()); assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s5c']);
    fs.rmSync(CONV(B), { recursive: true, force: true }); fs.writeFileSync(CONV(B), logText);
    sdkChat.clearConversationLog(B);
    assert.ok(!fs.existsSync(CONV(B))); assert.strictEqual(inflight().length, 0, 'the proven item was acknowledged first');
    // no in-flight items and a readable store: cleared as before; an item without proof stays in flight
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s5c-n', 's5c n')] } }));
    fs.writeFileSync(CONV(B), JSON.stringify({ ts: new Date().toISOString(), role: 'assistant', content: 'x' }) + '\n');
    sdkChat.clearConversationLog(B);
    assert.ok(!fs.existsSync(CONV(B))); assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s5c-n'], 'no proof: left as it was');
  } finally {
    console.error = origErr; sdkInterject.ackDelivered = orig; clearStash();
    try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {}
  }
});

test('(S6) the whole store could not be read once at start-up (EMFILE): a whole-store retry in the SAME process reconciles it; the unanswered message is delivered exactly once', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {}
  const orig = sdkInterject.restoreInflight;
  const errs = []; const origErr = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  const scheduled = [];
  const schedule = (fn, ms) => { scheduled.push({ fn, ms }); return null; };
  try {
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s6-u', 's6 unanswered')] } }));
    let calls = 0;
    sdkInterject.restoreInflight = (...a) => { calls++; if (calls === 1) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); return orig(...a); };
    T.setTestStreamer(savingStreamer);
    const run = sdkChat.resumeHeldInterjections({ schedule });
    const retries = () => scheduled.filter(s => s.fn !== run);
    assert.deepStrictEqual(retries().map(s => s.ms), [5000], 'a whole-store retry in 5 s');
    assert.deepStrictEqual(inflight().map(i => i.id), ['ij-s6-u'], 'nothing changed yet');
    retries()[0].fn();
    assert.strictEqual(calls, 2);
    assert.strictEqual(inflight().length, 0, 'reconciled by the retry');
    assert.strictEqual(retries().length, 1, 'no further retry after success');
    assert.strictEqual(Q.heldReconcileRetriesNow().size, 0, 'retry state cleared');
    await until(() => starts.some(s2 => s2.message === RESTART_WORDS), 'delivery after the whole-store retry'); await idle(); await tick(50);
    run(); await tick(50); await idle();
    assert.strictEqual(deliveriesOf('s6 unanswered'), 1, 'delivered exactly once');
    assert.ok(errs.some(l => /could not put back held messages/.test(l)), errs.join('\n'));
  } finally {
    sdkInterject.restoreInflight = orig; console.error = origErr; T.setTestStreamer(stdStreamer); clearStash(); starts.length = 0; T.resetOwnerStarted();
    Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  }
});

test('(S6b) the whole-store retry reconciles, but listing the waiting messages fails once: it stays scheduled, and the next retry delivers exactly once', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {}
  const origRestore = sdkInterject.restoreInflight; const origList = sdkInterject.listHeld;
  const errs = []; const origErr = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  const scheduled = [];
  const schedule = (fn, ms) => { scheduled.push({ fn, ms }); return null; };
  try {
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s6b-u', 's6b unanswered')] } }));
    let restores = 0, strictLists = 0;
    sdkInterject.restoreInflight = (...a) => { restores++; if (restores === 1) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); return origRestore(...a); };
    sdkInterject.listHeld = (file, opts) => { if (opts && opts.strict) { strictLists++; if (strictLists === 1) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); } return origList(file, opts); };
    T.setTestStreamer(savingStreamer);
    const run = sdkChat.resumeHeldInterjections({ schedule });
    const retries = () => scheduled.filter(s => s.fn !== run);
    assert.deepStrictEqual(retries().map(s => s.ms), [5000]);
    retries()[0].fn();   // reconciles (the item goes back to pending), but the strict listing fails
    assert.strictEqual(inflight().length, 0, 'reconciled');
    assert.deepStrictEqual(stash().map(i => i.id), ['ij-s6b-u'], 'waiting in the store');
    assert.deepStrictEqual(retries().map(s => s.ms), [5000, 10000], 'the whole-store retry stays scheduled');
    assert.ok(Q.heldReconcileRetriesNow().size > 0);
    await tick(50);
    assert.strictEqual(deliveriesOf('s6b unanswered'), 0, 'not delivered yet');
    retries()[1].fn();   // the listing works now: delivery starts
    assert.strictEqual(Q.heldReconcileRetriesNow().size, 0, 'retry state cleared after the listing succeeded');
    await until(() => starts.some(s2 => s2.message === RESTART_WORDS), 'delivery after the second retry'); await idle(); await tick(50);
    run(); await tick(50); await idle();
    assert.strictEqual(deliveriesOf('s6b unanswered'), 1, 'delivered exactly once');
    assert.strictEqual(retries().length, 2, 'no further retry');
    assert.ok(errs.some(l => /could not list the held messages/.test(l)), errs.join('\n'));
  } finally {
    sdkInterject.restoreInflight = origRestore; sdkInterject.listHeld = origList; console.error = origErr; T.setTestStreamer(stdStreamer);
    clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  }
});

// ── S7: start-up repair of a store of the wrong shape (or not JSON); the retries are capped at 30 min and a day of failures shows in Health ──

const ASIDE_DIR = path.dirname(PENDING);
const asideFiles = (kind) => fs.readdirSync(ASIDE_DIR).filter(f => f.startsWith(`pending-interjections.json.${kind}-`)).sort();
const S7_NOW = Date.UTC(2026, 10, 28, 22, 15, 0);   // 20261128T221500Z

test('(S7a) at start-up a store of the wrong shape is kept aside (original bytes, 0600, never overwritten), the store is empty, one log line, and a send is held normally', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldReconcileRetriesNow().clear();
  for (const f of [...asideFiles('wrong-shape'), ...asideFiles('unreadable')]) fs.rmSync(path.join(ASIDE_DIR, f), { force: true });
  const lines = []; const origErr = console.error; const origLog = console.log;
  const capture = (...a) => { lines.push(a.join(' ')); };
  const stamp = '20261128T221500Z';
  try {
    let k = 0;
    for (const raw of ['null', '[]', JSON.stringify({ agent: 'x' }), JSON.stringify({ __inflight__: [] })]) {
      fs.rmSync(PENDING, { force: true });
      fs.writeFileSync(PENDING, raw, { mode: 0o644 }); fs.chmodSync(PENDING, 0o644);
      lines.length = 0;
      console.error = capture; console.log = capture;
      try { sdkChat.resumeHeldInterjections({ schedule: () => {}, now: () => S7_NOW }); } finally { console.error = origErr; console.log = origLog; }
      const name = `pending-interjections.json.wrong-shape-${stamp}${k ? `-${k}` : ''}`;   // the same second again: a new name, never overwritten
      const copy = path.join(ASIDE_DIR, name);
      assert.ok(fs.existsSync(copy), `${raw}: kept as ${name} (${asideFiles('wrong-shape').join(', ')})`);
      assert.strictEqual(fs.readFileSync(copy, 'utf8'), raw, `${raw}: the original bytes`);
      assert.strictEqual(fs.statSync(copy).mode & 0o777, 0o600, `${raw}: mode 0600`);
      assert.strictEqual(asideFiles('wrong-shape').length, k + 1, 'earlier copies are kept');
      assert.ok(!fs.existsSync(PENDING) || JSON.stringify(JSON.parse(fs.readFileSync(PENDING, 'utf8'))) === '{}', `${raw}: the store is empty`);
      assert.deepStrictEqual(sdkInterject.listHeld(undefined, { strict: true }), [], `${raw}: a strict read works again`);
      const repairLines = lines.filter(l => /unexpected layout/.test(l));
      assert.deepStrictEqual(repairLines, [`[interject] the saved held messages had an unexpected layout; kept a copy at ${copy} and started an empty list`], lines.join('\n'));
      assert.strictEqual(Q.heldReconcileRetriesNow().size, 0, `${raw}: no retry needed`);
      // a person's send afterwards is held normally (no 503), with no manual step
      gate.close();
      try {
        const r = await post({ agent: B, message: `after repair ${k}`, client_id: `cid-s7a-${k}` }, { 'x-test-user': 'u1' });
        assert.strictEqual(r.status, 202, `${raw}: ${r.text}`);
        assert.strictEqual(r.json.held, true);
        assert.deepStrictEqual(stash().map(i => i.message), [`after repair ${k}`]);
      } finally { gate.open(); await tick(50); await idle(); }
      k++;
    }
    // not JSON at start-up: the same, under .unreadable-
    fs.rmSync(PENDING, { force: true }); fs.writeFileSync(PENDING, '{not json');
    lines.length = 0; console.error = capture; console.log = capture;
    try { sdkChat.resumeHeldInterjections({ schedule: () => {}, now: () => S7_NOW }); } finally { console.error = origErr; console.log = origLog; }
    const un = path.join(ASIDE_DIR, `pending-interjections.json.unreadable-${stamp}`);
    assert.strictEqual(fs.readFileSync(un, 'utf8'), '{not json');
    assert.strictEqual(fs.statSync(un).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(PENDING));
    assert.strictEqual(lines.filter(l => /kept a copy at/.test(l)).length, 1, lines.join('\n'));
    // a well-formed store is untouched
    const good = JSON.stringify({ [B]: [{ message: 'kept', ts: 1, id: 'ij-s7-good', heldFor: 'restart', from: 'api' }] });
    fs.writeFileSync(PENDING, good);
    const before = [...asideFiles('wrong-shape'), ...asideFiles('unreadable')];
    console.error = capture; console.log = capture;
    try { sdkChat.resumeHeldInterjections({ schedule: () => {}, now: () => S7_NOW }); } finally { console.error = origErr; console.log = origLog; }
    assert.strictEqual(fs.readFileSync(PENDING, 'utf8'), good, 'a well-formed store is untouched');
    assert.deepStrictEqual([...asideFiles('wrong-shape'), ...asideFiles('unreadable')], before, 'nothing moved aside');
    // admission never repairs: a wrong-shape store at send time still answers the retryable 503 and stays where it is
    fs.writeFileSync(PENDING, 'null');
    const t = await post({ agent: B, message: 'at admission', client_id: 'cid-s7a-adm' }, { 'x-test-kind': 'token' });
    assert.strictEqual(t.status, 503);
    assert.strictEqual(fs.readFileSync(PENDING, 'utf8'), 'null');
  } finally {
    console.error = origErr; console.log = origLog; gate.open(); clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldReconcileRetriesNow().clear();
    for (const f of [...asideFiles('wrong-shape'), ...asideFiles('unreadable')]) fs.rmSync(path.join(ASIDE_DIR, f), { force: true });
  }
});

const SINCE = path.join(ISO.data, 'held-reconcile-since.json');
const readSince = () => { try { return JSON.parse(fs.readFileSync(SINCE, 'utf8')); } catch { return null; } };
const ALL_KEY = '\u0000all';

test('(S7b) retries back off 5 s, 10 s ... capped at 30 min; after a day of failures ONE Health item (warn, plain words); it goes when the retry succeeds', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  fs.rmSync(SINCE, { force: true });   // no first-failure history from earlier tests
  const health = L('system-health');
  const lim = Q.heldReconcileLimits();
  assert.strictEqual(lim.maxMs, 30 * 60 * 1000);
  assert.strictEqual(lim.firstMs, 5000);
  const WORDS = {
    title: 'Messages you sent during an update are still waiting',
    detail: 'Your Maestro has not been able to send them for a day. Press Restart your Maestro. If they are still waiting after that, restart the computer.',
  };
  const orig = sdkInterject.restoreInflight;
  const origErr = console.error; console.error = () => {};
  const scheduled = [];
  const schedule = (fn, ms) => { scheduled.push({ fn, ms }); return null; };
  let clock = S7_NOW;
  const now = () => clock;
  const mine = () => health.listExternalProblems().filter(i => i.id === lim.healthId);
  // a health instance as the pages read it (its own throwaway state file)
  const sh = health.createSystemHealth({ stateFile: path.join(ISO.data, 's7-health.json'), settings: () => ({}) });
  try {
    let failing = true;
    sdkInterject.restoreInflight = (...a) => { if (failing) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); return orig(...a); };
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s7b', 's7b waiting')] } }));
    T.setTestStreamer(savingStreamer);
    const run = sdkChat.resumeHeldInterjections({ schedule, now });
    const retries = () => scheduled.filter(s => s.fn !== run);
    let elapsed = 0;
    while (elapsed < lim.alertMs) {
      assert.strictEqual(mine().length, 0, `no Health item before a day (${elapsed} ms)`);
      const last = retries()[retries().length - 1];
      clock += last.ms; elapsed += last.ms;
      last.fn();
    }
    const delays = retries().map(s => s.ms);
    assert.deepStrictEqual(delays.slice(0, 5), [5000, 10000, 20000, 40000, 80000], 'doubles from 5 s');
    assert.ok(delays.every(ms => ms <= 30 * 60 * 1000), 'never more than 30 min');
    assert.strictEqual(delays[delays.length - 1], 30 * 60 * 1000, 'kept at the 30 min cap');
    assert.ok(Q.heldReconcileRetriesNow().size > 0, 'still retrying');
    // a day of failures: exactly one item with the plain words
    assert.strictEqual(mine().length, 1);
    assert.strictEqual(mine()[0].level, 'warn');
    assert.strictEqual(mine()[0].title, WORDS.title);
    assert.strictEqual(mine()[0].detail, WORDS.detail);
    let seen = sh.view().items.filter(i => i.id === lim.healthId);
    assert.strictEqual(seen.length, 1, 'the Health view shows it');
    assert.strictEqual(seen[0].title, WORDS.title);
    assert.strictEqual(mine()[0].action, 'restart', 'the item carries the restart action');
    assert.strictEqual(seen[0].action, 'restart', 'the Health view passes it to the pages');
    // For your review turns it into the "Restart your Maestro" button (the page's restartHub, which asks to confirm)
    const RV = L('ui-review.js');
    const rvItem = RV.build({ health: { items: sh.view().items } }).problems.find(p => p.id === 'health:' + lim.healthId);
    assert.ok(rvItem, 'listed under For your review');
    assert.strictEqual(rvItem.title, WORDS.title);
    assert.deepStrictEqual(rvItem.fix, { label: 'Restart your Maestro', kind: 'restart' });
    assert.strictEqual(sh.briefItems().filter(i => i.id === lim.healthId).length, 1);
    // still failing: still one item, still the cap
    for (let i = 0; i < 3; i++) { const last = retries()[retries().length - 1]; clock += last.ms; last.fn(); }
    assert.strictEqual(mine().length, 1, 'one item, not one per retry');
    assert.ok(retries().slice(-3).every(s => s.ms === 30 * 60 * 1000));
    // the retry succeeds: the item goes
    failing = false;
    const n = retries().length;
    const last = retries()[n - 1]; clock += last.ms; last.fn();
    assert.strictEqual(retries().length, n, 'no further retry after success');
    assert.strictEqual(Q.heldReconcileRetriesNow().size, 0);
    assert.strictEqual(mine().length, 0, 'the Health item is gone');
    assert.strictEqual(sh.view().items.filter(i => i.id === lim.healthId).length, 0);
    assert.strictEqual(fs.existsSync(SINCE), false, 'the first-failure file is gone with its last entry');
    await until(() => starts.some(s2 => s2.message === RESTART_WORDS), 'delivery after the retry'); await idle(); await tick(50);
    assert.strictEqual(deliveriesOf('s7b waiting'), 1, 'delivered once');
  } finally {
    sdkInterject.restoreInflight = orig; console.error = origErr; T.setTestStreamer(stdStreamer);
    try { health.clearExternalProblem(lim.healthId); } catch {}
    try { sh.stop(); } catch {}
    clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  }
});

test('(S7c) a damaged store that could not be moved aside at start-up (EACCES) is moved aside by the next whole-store retry; a send is then held (202)', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  fs.rmSync(SINCE, { force: true });
  for (const f of [...asideFiles('wrong-shape'), ...asideFiles('unreadable')]) fs.rmSync(path.join(ASIDE_DIR, f), { force: true });
  const lines = []; const origErr = console.error; const origLog = console.log;
  const origLink = fs.linkSync; const origRename = fs.renameSync;
  let blocked = true;
  const denied = (src) => blocked && path.resolve(String(src)) === path.resolve(PENDING);
  const eacces = () => Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const scheduled = [];
  const schedule = (fn, ms) => { scheduled.push({ fn, ms }); return null; };
  try {
    fs.rmSync(PENDING, { force: true }); fs.writeFileSync(PENDING, 'null');
    fs.linkSync = (src, dest) => { if (denied(src)) throw eacces(); return origLink(src, dest); };
    fs.renameSync = (src, dest) => { if (denied(src)) throw eacces(); return origRename(src, dest); };
    console.error = (...a) => { lines.push(a.join(' ')); }; console.log = console.error;
    const run = sdkChat.resumeHeldInterjections({ schedule, now: () => S7_NOW });
    const retries = () => scheduled.filter(s => s.fn !== run);
    assert.ok(lines.some(l => /could not be set aside \(EACCES\)/.test(l)), lines.join('\n'));
    assert.strictEqual(fs.readFileSync(PENDING, 'utf8'), 'null', 'still in place: the move failed');
    assert.deepStrictEqual(asideFiles('wrong-shape'), []);
    assert.deepStrictEqual(retries().map(s => s.ms), [5000], 'a whole-store retry in 5 s');
    assert.ok(Q.heldReconcileRetriesNow().has(ALL_KEY));
    // still blocked: the send is refused with the retryable 503 (the store cannot be checked)
    gate.close();
    try {
      const r = await post({ agent: B, message: 's7c before', client_id: 'cid-s7c-0' }, { 'x-test-user': 'u1' });
      const err = sse(r).find(e => e.type === 'error');
      assert.ok(err, r.text);
      assert.strictEqual(err.status, 503); assert.strictEqual(err.retry, true); assert.strictEqual(err.error, HELD_CHECK_WORDS);
      assert.strictEqual(fs.readFileSync(PENDING, 'utf8'), 'null', 'admission never repairs');
    } finally { gate.open(); }
    // the folder is writable again: the scheduled whole-store retry moves the store aside and goes through
    blocked = false; lines.length = 0;
    retries()[0].fn();
    const copy = path.join(ASIDE_DIR, 'pending-interjections.json.wrong-shape-20261128T221500Z');
    assert.deepStrictEqual(asideFiles('wrong-shape'), [path.basename(copy)]);
    assert.strictEqual(fs.readFileSync(copy, 'utf8'), 'null', 'the original bytes');
    assert.strictEqual(fs.statSync(copy).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(PENDING), 'the store starts empty');
    assert.deepStrictEqual(lines.filter(l => /unexpected layout/.test(l)), [`[interject] the saved held messages had an unexpected layout; kept a copy at ${copy} and started an empty list`], lines.join('\n'));
    assert.strictEqual(retries().length, 1, 'no further retry');
    assert.strictEqual(Q.heldReconcileRetriesNow().size, 0, 'retry state cleared');
    assert.strictEqual(fs.existsSync(SINCE), false, 'no first-failure entry left');
    console.error = origErr; console.log = origLog;
    // a person's next send is held, not refused, with no restart
    gate.close();
    try {
      const r = await post({ agent: B, message: 's7c after', client_id: 'cid-s7c-1' }, { 'x-test-user': 'u1' });
      assert.strictEqual(r.status, 202, r.text);
      assert.strictEqual(r.json.held, true);
      assert.deepStrictEqual(stash().map(i => i.message), ['s7c after']);
    } finally { gate.open(); await tick(50); await idle(); }
  } finally {
    fs.linkSync = origLink; fs.renameSync = origRename; console.error = origErr; console.log = origLog; gate.open();
    clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
    fs.rmSync(SINCE, { force: true });
    for (const f of [...asideFiles('wrong-shape'), ...asideFiles('unreadable')]) fs.rmSync(path.join(ASIDE_DIR, f), { force: true });
  }
});

test('(S7d) the first failure is kept on disk: after a restart 23 h later, still failing, the Health item appears 24 h after the FIRST failure; success removes the entry and the item', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  const health = L('system-health');
  const lim = Q.heldReconcileLimits();
  const HOUR = 60 * 60 * 1000;
  const orig = sdkInterject.restoreInflight;
  const origErr = console.error; console.error = () => {};
  const scheduled = []; const runs = new Set();
  const schedule = (fn, ms) => { scheduled.push({ fn, ms }); return null; };
  const retries = () => scheduled.filter(s => !runs.has(s.fn));
  let clock = S7_NOW;
  const now = () => clock;
  const mine = () => health.listExternalProblems().filter(i => i.id === lim.healthId);
  const tmpDir = fs.mkdtempSync(path.join(ISO.data, 's7d-'));
  try {
    let failing = true;
    sdkInterject.restoreInflight = (...a) => { if (failing) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); return orig(...a); };
    // an unreadable since-file is no history (never throws): the first failure is now
    fs.writeFileSync(SINCE, '{not json');
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s7d', 's7d waiting')] } }));
    T.setTestStreamer(savingStreamer);
    runs.add(sdkChat.resumeHeldInterjections({ schedule, now }));
    assert.deepStrictEqual(readSince(), { [ALL_KEY]: S7_NOW }, 'the first failure is saved');
    assert.strictEqual(fs.statSync(SINCE).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(ISO.data).filter(f => f.startsWith('held-reconcile-since.json.tmp')), [], 'no temp file left');
    // a few failing retries in the first process
    for (let i = 0; i < 3; i++) { const last = retries()[retries().length - 1]; clock += last.ms; last.fn(); }
    assert.deepStrictEqual(readSince(), { [ALL_KEY]: S7_NOW }, 'retries keep the first failure');
    // restart 23 h after the first failure (a new process: no in-memory retry state), still failing
    Q.heldReconcileRetriesNow().clear();
    clock = S7_NOW + 23 * HOUR;
    const restartAt = clock;
    runs.add(sdkChat.resumeHeldInterjections({ schedule, now }));
    assert.strictEqual(Q.heldReconcileRetriesNow().get(ALL_KEY).since, S7_NOW, 'the first failure survives the restart');
    assert.deepStrictEqual(readSince(), { [ALL_KEY]: S7_NOW });
    assert.strictEqual(mine().length, 0, 'no item at 23 h');
    while (clock - S7_NOW < lim.alertMs) {
      assert.strictEqual(mine().length, 0, `no item before a day since the first failure (${clock - S7_NOW} ms)`);
      const last = retries()[retries().length - 1]; clock += last.ms; last.fn();
    }
    assert.strictEqual(mine().length, 1, 'raised a day after the FIRST failure');
    assert.ok(clock - restartAt < 2 * HOUR, `raised about 1 h after the restart, not 24 h (${(clock - restartAt) / HOUR} h)`);
    // success: the entry, the file and the item go
    failing = false;
    const n = retries().length;
    const last = retries()[n - 1]; clock += last.ms; last.fn();
    assert.strictEqual(retries().length, n, 'no further retry after success');
    assert.strictEqual(Q.heldReconcileRetriesNow().size, 0);
    assert.strictEqual(mine().length, 0, 'the Health item is gone');
    assert.strictEqual(fs.existsSync(SINCE), false, 'the since-file is removed when empty');
    await until(() => starts.some(s2 => s2.message === RESTART_WORDS), 'delivery after the retry'); await idle(); await tick(50);
    assert.strictEqual(deliveriesOf('s7d waiting'), 1, 'delivered once');
    // an injected pendingFile keeps its since-file in its own folder
    failing = true; Q.heldReconcileRetriesNow().clear();
    const otherPending = path.join(tmpDir, 'pending-interjections.json');
    sdkChat.resumeHeldInterjections({ schedule: () => null, now, pendingFile: otherPending });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(tmpDir, 'held-reconcile-since.json'), 'utf8')), { [ALL_KEY]: clock });
    assert.strictEqual(fs.existsSync(SINCE), false, 'the default since-file is untouched');
    failing = false;
    sdkChat.resumeHeldInterjections({ schedule: () => null, now, pendingFile: otherPending });
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'held-reconcile-since.json')), false, 'a start-up that goes through removes the entry');
  } finally {
    sdkInterject.restoreInflight = orig; console.error = origErr; T.setTestStreamer(stdStreamer);
    try { health.clearExternalProblem(lim.healthId); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    fs.rmSync(SINCE, { force: true });
    clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  }
});

test('(S7e) a since-file save that fails once (disk full) is written by the next scheduled pass; a restart keeps the original first failure', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  fs.rmSync(SINCE, { force: true });
  const orig = sdkInterject.restoreInflight;
  const origRename = fs.renameSync;
  const lines = []; const origErr = console.error; console.error = (...a) => { lines.push(a.join(' ')); };
  const scheduled = []; const runs = new Set();
  const schedule = (fn, ms) => { scheduled.push({ fn, ms }); return null; };
  const retries = () => scheduled.filter(s => !runs.has(s.fn));
  let clock = S7_NOW;
  const now = () => clock;
  let failSave = 1;
  try {
    sdkInterject.restoreInflight = () => { throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); };
    // only the since-file's rename fails, once
    fs.renameSync = (src, dest) => {
      if (failSave > 0 && path.resolve(String(dest)) === path.resolve(SINCE)) { failSave--; throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); }
      return origRename(src, dest);
    };
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s7e', 's7e waiting')] } }));
    runs.add(sdkChat.resumeHeldInterjections({ schedule, now }));
    assert.strictEqual(failSave, 0, 'the save was tried');
    assert.ok(lines.some(l => /could not save when held-message checks first failed: ENOSPC/.test(l)), lines.join('\n'));
    assert.strictEqual(fs.existsSync(SINCE), false, 'the save failed: no file yet');
    assert.deepStrictEqual(fs.readdirSync(ISO.data).filter(f => f.startsWith('held-reconcile-since.json.tmp')), [], 'no temp file left');
    assert.strictEqual(Q.heldReconcileRetriesNow().get(ALL_KEY).since, S7_NOW);
    // the next scheduled pass (still failing) writes the file with the original first failure
    const last = retries()[retries().length - 1]; clock += last.ms; last.fn();
    assert.deepStrictEqual(readSince(), { [ALL_KEY]: S7_NOW }, 'written by the next pass');
    // a restart 5 h later, still failing: the first failure is the original one
    Q.heldReconcileRetriesNow().clear();
    clock = S7_NOW + 5 * 60 * 60 * 1000;
    runs.add(sdkChat.resumeHeldInterjections({ schedule, now }));
    assert.strictEqual(Q.heldReconcileRetriesNow().get(ALL_KEY).since, S7_NOW, 'the original first failure survives the restart');
    assert.deepStrictEqual(readSince(), { [ALL_KEY]: S7_NOW });
  } finally {
    sdkInterject.restoreInflight = orig; fs.renameSync = origRename; console.error = origErr;
    fs.rmSync(SINCE, { force: true });
    clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  }
});

test('(S7f) a saved per-agent first failure whose log became readable while stopped is removed by the start-up whole-store pass; a failing whole-store pass keeps it', async () => {
  clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {}
  try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
  const health = L('system-health');
  const lim = Q.heldReconcileLimits();
  const DAY = 24 * 60 * 60 * 1000;
  const OLD = S7_NOW - 3 * DAY;
  const orig = sdkInterject.restoreInflight;
  const origErr = console.error; console.error = () => {};
  const scheduled = []; const runs = new Set();
  const schedule = (fn, ms) => { scheduled.push({ fn, ms }); return null; };
  const retries = () => scheduled.filter(s => !runs.has(s.fn));
  let clock = S7_NOW;
  const now = () => clock;
  const mine = () => health.listExternalProblems().filter(i => i.id === lim.healthId);
  const proofLog = (id) => { try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {} fs.writeFileSync(CONV(B), JSON.stringify({ ts: new Date().toISOString(), role: 'assistant', content: 'r', deliveredHeldIds: [id] }) + '\n'); };
  try {
    // the previous process saved B's first failure 3 days ago; B's log became readable while the hub was stopped
    fs.writeFileSync(SINCE, JSON.stringify({ [B]: OLD }));
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s7f-1', 's7f one')] } }));
    proofLog('ij-s7f-1');
    runs.add(sdkChat.resumeHeldInterjections({ schedule, now }));
    assert.strictEqual(inflight().length, 0, 'B reconciled');
    assert.strictEqual(readSince(), null, 'B\'s saved first failure is gone (the file with it)');
    assert.ok(!Q.heldReconcileRetriesNow().has(B));
    assert.strictEqual(retries().length, 0, 'nothing to retry');
    // days later B's log fails again: a NEW first failure, no instant Health item
    clock = S7_NOW + 2 * DAY;
    fs.rmSync(CONV(B), { force: true }); fs.mkdirSync(CONV(B), { recursive: true });   // EISDIR
    fs.writeFileSync(PENDING, JSON.stringify({ __inflight__: { [B]: [earlierItem('ij-s7f-2', 's7f two')] } }));
    runs.add(sdkChat.resumeHeldInterjections({ schedule, now }));
    assert.strictEqual(Q.heldReconcileRetriesNow().get(B).since, clock, 'a new first failure');
    assert.deepStrictEqual(readSince(), { [B]: clock });
    assert.strictEqual(mine().length, 0, 'no Health item at once');

    // a failing whole-store pass keeps the saved per-agent key
    Q.heldReconcileRetriesNow().clear(); scheduled.length = 0;
    fs.writeFileSync(SINCE, JSON.stringify({ [B]: OLD }));
    proofLog('ij-s7f-2');
    let failing = true;
    sdkInterject.restoreInflight = (...a) => { if (failing) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); return orig(...a); };
    runs.add(sdkChat.resumeHeldInterjections({ schedule, now }));
    assert.deepStrictEqual(readSince(), { [B]: OLD, [ALL_KEY]: clock }, 'B kept; the whole-store failure added');
    assert.deepStrictEqual(retries().map(s => s.ms), [5000]);
    // a per-agent retry of B from this process (in memory) goes too when the whole-store retry goes through
    Q.heldReconcileRetriesNow().set(B, { n: 1, timer: null, since: OLD });
    failing = false;
    clock += 5000; retries()[0].fn();
    assert.strictEqual(inflight().length, 0, 'B reconciled by the whole-store retry');
    assert.strictEqual(readSince(), null, 'both keys gone');
    assert.strictEqual(Q.heldReconcileRetriesNow().size, 0, 'in-memory retries cleared');
    assert.strictEqual(mine().length, 0);
  } finally {
    sdkInterject.restoreInflight = orig; console.error = origErr;
    try { health.clearExternalProblem(lim.healthId); } catch {}
    fs.rmSync(SINCE, { force: true });
    try { fs.rmSync(CONV(B), { recursive: true, force: true }); } catch {} try { fs.rmSync(RECEIPTS, { force: true }); } catch {}
    clearStash(); starts.length = 0; T.resetOwnerStarted(); Q.heldPutBacksNow().clear(); Q.heldReconcileRetriesNow().clear();
  }
});
