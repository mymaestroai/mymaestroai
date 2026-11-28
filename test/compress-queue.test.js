'use strict';
// Nothing interjects into an agent's context compression: during a run (compaction_start .. compaction_end, idle gaps included)
// the agent counts as busy, a person's message waits in the owner queue, program interjections are held in the next-turn store,
// and everything runs after the run. Throwaway install, test streamer, no network.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('compress-queue-');
const B = 'zz_cq_agent_a';
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: B, model: 'claude-sdk/default', display: 'Agent A', category: 'primary', sharedWith: ['u1'] },
]));

const L = (p) => require(path.join(ISO.lib, p));
const { createCompaction } = L('compaction');
let server, sdkChat, T, Q, comp, sdkInterject;
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const until = async (fn, what, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await tick(10); } assert.fail(`timed out: ${what}`); };
const starts = [];
const gates = new Map();
function gate(message) { let open; const p = new Promise(r => { open = r; }); const g = { p, open }; gates.set(message, g); return g; }
const forced = new Set();   // agents the test marks as compressing (the run's idle gap)
const PENDING = path.join(ISO.data, 'pending-interjections.json');
const stash = () => { try { return JSON.parse(fs.readFileSync(PENDING, 'utf8'))[B] || []; } catch { return []; } };
const clearStash = () => { fs.writeFileSync(PENDING, '{}'); };
const HELD = 'Messages for you arrived while you were tidying your memory.';
const idle = () => until(() => !sdkChat.isAgentActive(B), `${B} idle`);

async function boot() {
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  process.env.PORT = String(port);
  sdkChat = L('sdk-chat'); sdkInterject = L('sdk-interject');
  T = sdkChat.__turn; Q = sdkChat.__compactionQueue;
  comp = sdkChat.getCompaction();
  const realIsRunning = comp.isRunning;
  comp.isRunning = (a) => forced.has(a) || realIsRunning(a);
  T.setTestStreamer(async ({ agent, signal, message, compactionTurn }) => {
    // what a real turn does: carried interjections go in front of the message (none for a compression turn)
    const carried = Q.takeCarried(agent, { compactionTurn });
    const t = T.turnRegistry.get(agent);
    starts.push({ agent, message, prompt: sdkInterject.formatCarried(carried) + message, carried, origin: t && t.origin, compactionTurn });
    const g = [...gates].filter(([k]) => message.startsWith(k)).map(([, v]) => v).pop();
    if (g) await new Promise(done => { if (signal.aborted) done(); else { signal.addEventListener('abort', done, { once: true }); g.p.then(done); } });
  });
  const hubAuth = L('auth');
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}');
      const service = !!req.headers[hubAuth.SERVICE_HEADER];
      const ctx = { service, person: !service, userId: req.headers['x-test-user'] || null, admin: false };
      await sdkChat.handleChatStream(body, res, ctx);
      if (!res.writableEnded) res.end();
    });
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
}
after(() => { try { T.setTestStreamer(null); } catch {} try { server.close(); server.closeAllConnections && server.closeAllConnections(); } catch {} });

function client(body, headers = {}) {
  const c = { events: [], status: null, ended: false };
  const data = JSON.stringify(body);
  c.req = http.request({ hostname: '127.0.0.1', port: Number(process.env.PORT), path: '/api/chat/stream', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, (res) => {
    c.status = res.statusCode;
    res.on('data', (chunk) => { for (const line of chunk.toString().split('\n')) if (line.startsWith('data: ')) { try { c.events.push(JSON.parse(line.slice(6))); } catch { /* [DONE] */ } } });
    res.on('end', () => { c.ended = true; });
    res.on('close', () => { c.ended = true; });
  });
  c.req.on('error', () => { c.ended = true; });
  c.req.end(data);
  c.queued = () => c.events.filter(e => e.type === 'queued');
  return c;
}
const service = (body) => client(body, { [L('auth').SERVICE_HEADER]: L('auth').SERVICE_TOKEN });
const person = (message, extra = {}) => client({ agent: B, message, queue_behind_consult: true, ...extra });
const endRun = () => { forced.delete(B); Q.onCompactionBoundary({ type: 'compaction_end', agent: B }); };

// ── lib/compaction ──────────────────────────────────────────────────────────
function makeCompaction({ throwAfterPost = false } = {}) {
  let boom = false;
  const events = []; const seen = [];
  const c = createCompaction({
    now: () => { if (boom) throw new Error('clock exploded'); return 1_000_000; }, log: () => {}, persist: false,
    post: async () => { seen.push(c.isRunning('agent-a')); if (throwAfterPost) boom = true; return 'done'; },
    resetSession: async () => {},
    getAgent: () => null, getSetting: () => undefined,
    onEvent: (ev) => { events.push({ type: ev.type, running: c.isRunning('agent-a'), ok: ev.ok, error: ev.error }); },
  });
  return { c, events, seen };
}

test('compaction.isRunning is true from compaction_start to compaction_end and false after', async () => {
  const { c, events, seen } = makeCompaction();
  assert.strictEqual(c.isRunning('agent-a'), false);
  const r = await c.run('agent-a', 'owner');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(seen, [true], 'running while its turn is posted');
  assert.deepStrictEqual(events.map(e => [e.type, e.running]), [['compaction_start', true], ['compaction_end', false]]);
  assert.strictEqual(c.isRunning('agent-a'), false);
  assert.strictEqual(c.isRunning('nobody'), false);
});

test('a throw inside the run still clears running and emits compaction_end (ok false, with the error)', async () => {
  const { c, events } = makeCompaction({ throwAfterPost: true });
  const r = await c.run('agent-a', 'owner');
  assert.strictEqual(r.ok, false);
  assert.match(String(r.error), /clock exploded/);
  assert.strictEqual(c.isRunning('agent-a'), false);
  const end = events.filter(e => e.type === 'compaction_end');
  assert.strictEqual(end.length, 1);
  assert.strictEqual(end[0].ok, false); assert.match(end[0].error, /clock exploded/); assert.strictEqual(end[0].running, false);
});

// ── lib/sdk-chat ────────────────────────────────────────────────────────────
test('boot', async () => { await boot(); clearStash(); });

test('isAgentActive is true for a compressing agent with no turn running; turnActive is false', () => {
  assert.strictEqual(sdkChat.isAgentActive(B), false);
  forced.add(B);
  try {
    assert.strictEqual(sdkChat.isAgentActive(B), true);
    assert.strictEqual(sdkChat.turnActive(B), false);
  } finally { forced.delete(B); }
  assert.strictEqual(sdkChat.isAgentActive(B), false);
});

test('queueInterjection while compressing: nothing queued in memory, the item is stashed (heldFor compaction), one history line; drain returns []', () => {
  clearStash();
  forced.add(B);
  try {
    const r = Q.queueInterjection(B, { message: 'held-q1', ts: new Date().toISOString() });
    assert.deepStrictEqual([r.queued, r.transport], [1, 'after-compression']);
    assert.ok(r.id);
    assert.strictEqual(Q.interjectionQueues.has(B), false, 'nothing in the in-memory queue');
    const s = stash();
    assert.strictEqual(s.length, 1);
    assert.strictEqual(s[0].heldFor, 'compaction');
    assert.strictEqual(s[0].message, 'held-q1');
    assert.strictEqual(s[0].id, r.id);
    const lines = sdkChat.loadConversationLog(B, 200).filter(m => JSON.stringify(m).includes('held-q1'));
    assert.strictEqual(lines.length, 1, 'the one history line');
    // an item queued before the run began stays where it is: nothing is handed to a compression turn
    Q.interjectionQueues.set(B, [{ message: 'pre-run', ts: new Date().toISOString() }]);
    assert.deepStrictEqual(Q.drainInterjections(B), []);
    assert.strictEqual(Q.interjectionQueues.get(B).length, 1);
  } finally { forced.delete(B); Q.interjectionQueues.delete(B); }
  assert.strictEqual(stash().length, 1);
});

test('compaction_start moves items queued before the run into the stash (held for compaction)', () => {
  clearStash();
  Q.interjectionQueues.set(B, [{ message: 'pre-run-2', ts: new Date().toISOString(), id: 'ij-pre' }]);
  Q.onCompactionBoundary({ type: 'compaction_start', agent: B });
  assert.strictEqual(Q.interjectionQueues.has(B), false);
  assert.deepStrictEqual(stash().map(i => [i.id, i.heldFor]), [['ij-pre', 'compaction']]);
});

test('handleInterjection while compressing with no turn running: a program caller is held (success, after-compression); a person is told to send normally', () => {
  clearStash();
  forced.add(B);
  try {
    assert.strictEqual(T.activeResponses.has(B), false);
    const api = sdkChat.handleInterjection({ agent: B, message: 'from-token' }, { person: false });
    assert.strictEqual(api.success, true);
    assert.strictEqual(api.transport, 'after-compression');
    assert.strictEqual(stash().length, 1);
    const mail = sdkChat.handleInterjection({ agent: B, message: 'from-nothing' });   // no ctx at all (internal callers)
    assert.strictEqual(mail.success, true); assert.strictEqual(mail.transport, 'after-compression');
    const p = sdkChat.handleInterjection({ agent: B, message: 'from-person' }, { person: true });
    assert.strictEqual(p.success, false); assert.strictEqual(p.hubTurn, true); assert.strictEqual(p.kind, 'compaction');
    assert.match(p.error, /Agent A is tidying its memory; send your message normally and it runs next\./);
    assert.strictEqual(stash().length, 2, 'the person\'s words were not queued');
  } finally { forced.delete(B); }
  // not compressing and no turn: unchanged
  assert.strictEqual(sdkChat.handleInterjection({ agent: B, message: 'x' }, { person: false }).success, false);
});

test('a compression turn (matching token) is admitted while compressing; a forged or missing token gets 409 for a hub body and is held for a person', async () => {
  clearStash(); starts.length = 0;
  const g = gate('compress-body');
  Q.compactionTurnTokens.set(B, 'tok-secret');
  forced.add(B);
  try {
    const own = service({ agent: B, message: 'compress-body', origin: { kind: 'task', from: 'hub', label: 'context compression', compactionTurn: 'tok-secret' } });
    await until(() => starts.length === 1, 'compression turn started');
    assert.strictEqual(starts[0].compactionTurn, true);
    assert.ok(!('compactionTurn' in (starts[0].origin || {})), 'the token is not kept in the origin');
    assert.ok(!JSON.stringify(starts[0].origin).includes('tok-secret'));
    g.open(); await until(() => own.ended, 'compression turn ended');
    assert.strictEqual(own.status, 200);

    const forged = service({ agent: B, message: 'forged', origin: { kind: 'task', from: 'hub', label: 'context compression', compactionTurn: 'tok-wrong' } });
    const bare = service({ agent: B, message: 'bare', origin: { kind: 'task', from: 'hub', label: 'context compression' } });
    const consult = service({ agent: B, message: 'asking', consulted_by: 'agent-b' });
    await until(() => forged.status !== null && bare.status !== null && consult.status !== null, 'refusals');
    assert.deepStrictEqual([forged.status, bare.status, consult.status], [409, 409, 409]);
    assert.strictEqual(starts.length, 1);

    const p = person('owner-in-gap', { client_id: 'cq1' });
    await until(() => p.queued().length >= 1, 'person queued');
    assert.strictEqual(p.status, 200);
    assert.deepStrictEqual(p.queued()[0], { type: 'queued', agent: B, behind: { kind: 'compaction', from: null, label: null, pausable: false }, position: 1, client_id: 'cq1' });
    assert.strictEqual(sdkChat.ownerWaitersFor(B), 1);
    assert.deepStrictEqual(sdkChat.takeoverConsultation(B, { clientId: 'cq1' }), { ok: false, error: "This turn can't be paused; your message runs when it ends." });
    assert.deepStrictEqual(sdkChat.statusExtras(B), { hubTurn: { kind: 'compaction', from: null } });
    await tick(150);
    assert.ok(!starts.some(s => s.message === 'owner-in-gap'), 'it waits through the gap');
    endRun();
    await until(() => p.ended, 'person turn ended');
    assert.ok(starts.some(s => s.message === 'owner-in-gap'));
  } finally { forced.delete(B); Q.compactionTurnTokens.delete(B); }
  await idle();
  assert.deepStrictEqual(sdkChat.statusExtras(B), {});
});

test('a compression turn takes nothing from the stash; the delivery turn after compaction_end takes it once', async () => {
  clearStash(); starts.length = 0;
  sdkInterject.stashUndelivered(B, [{ message: 'held-for-later', ts: new Date().toISOString(), heldFor: 'compaction', id: 'ij-h1' }]);
  Q.compactionTurnTokens.set(B, 'tok-2');
  forced.add(B);
  const own = service({ agent: B, message: 'compress-2', origin: { kind: 'task', from: 'hub', label: 'context compression', compactionTurn: 'tok-2' } });
  await until(() => own.ended, 'compression turn ended');
  assert.strictEqual(starts.length, 1);
  assert.deepStrictEqual(starts[0].carried, []);
  assert.ok(!starts[0].prompt.includes('held-for-later'));
  assert.strictEqual(stash().length, 1, 'stash unchanged');
  await tick(100);
  assert.strictEqual(starts.length, 1, 'nothing runs while the run is still on');
  endRun();   // compaction_end
  await until(() => starts.some(s => s.message.startsWith(HELD)), 'delivery turn started');
  const d = starts.find(s => s.message.startsWith(HELD));
  assert.match(d.prompt, /held-for-later/);
  assert.strictEqual(d.origin.label, 'messages held during memory tidying');
  assert.strictEqual(stash().length, 0, 'drawn once');
  await idle(); await tick(100);
  assert.strictEqual(starts.filter(s => s.message.startsWith(HELD)).length, 1);
  assert.strictEqual(Q.compactionTurnTokens.has(B), false, 'the token is gone at the end of the run');
});

test('compaction_end with an owner waiter: the waiter runs first (carrying the held items) and no separate delivery turn starts', async () => {
  clearStash(); starts.length = 0;
  sdkInterject.stashUndelivered(B, [{ message: 'held-for-owner-turn', ts: new Date().toISOString(), heldFor: 'compaction', id: 'ij-h2' }]);
  const g = gate('owner-w');
  forced.add(B);
  const p = person('owner-w', { client_id: 'cq2' });
  await until(() => p.queued().length >= 1, 'person queued');
  endRun();
  await until(() => starts.some(s => s.message === 'owner-w'), 'owner turn started');
  const o = starts.find(s => s.message === 'owner-w');
  assert.match(o.prompt, /held-for-owner-turn/, 'the owner\'s turn carries the held item');
  await tick(150);
  assert.strictEqual(starts.filter(s => s.message.startsWith(HELD)).length, 0, 'no separate delivery turn');
  g.open(); await until(() => p.ended, 'owner turn ended'); await idle(); await tick(100);
  assert.strictEqual(starts.filter(s => s.message.startsWith(HELD)).length, 0);
  assert.strictEqual(stash().length, 0);
});

test('resumeHeldInterjections (start-up): a held item with no run going starts one delivery turn; never throws', async () => {
  clearStash(); starts.length = 0;
  sdkInterject.stashUndelivered(B, [{ message: 'held-across-restart', ts: new Date().toISOString(), heldFor: 'compaction', id: 'ij-h3' }]);
  let scheduled = null;
  const run = sdkChat.resumeHeldInterjections({ schedule: (fn, ms) => { scheduled = { fn, ms }; } });
  assert.ok(scheduled && scheduled.ms >= 5000 && scheduled.ms <= 15000);
  assert.deepStrictEqual(run(), [B]);
  await until(() => starts.some(s => s.message.startsWith(HELD)), 'delivery turn');
  assert.match(starts.find(s => s.message.startsWith(HELD)).prompt, /held-across-restart/);
  await idle();
  assert.deepStrictEqual(run(), [], 'nothing held any more');
  assert.doesNotThrow(() => sdkChat.resumeHeldInterjections({ schedule: () => { throw new Error('no timers'); } }));
});
