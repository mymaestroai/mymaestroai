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
const noTake = new Set();   // messages whose turn takes nothing from the stash (like a consulted turn)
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
    const carried = compactionTurn === true || noTake.has(message) ? [] : sdkInterject.takeUndelivered(agent);   // the same rule as the three stream paths (pinned below)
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
  forced.add(B);   // the run is under way (not waiting behind a turn), as compaction_start means when the agent was free
  try { Q.onCompactionBoundary({ type: 'compaction_start', agent: B }); } finally { forced.delete(B); }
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

// ── review round 1 additions ────────────────────────────────────────────────
test('compaction (busy at start): isRunning is false while the run waits behind a turn, true before post(), compaction_active told exactly once', async () => {
  let busy = true; let sleeps = 0;
  const events = []; const seen = []; const duringWait = [];
  const c = createCompaction({
    now: () => 1_000_000, log: () => {}, persist: false, getAgent: () => null, getSetting: () => undefined, resetSession: async () => {},
    isBusy: () => busy,
    sleep: async () => { duringWait.push(c.isRunning('agent-a')); if (++sleeps >= 3) busy = false; },
    post: async () => { seen.push(c.isRunning('agent-a')); return 'done'; },
    onEvent: (ev) => events.push({ type: ev.type, running: c.isRunning('agent-a') }),
  });
  const r = await c.run('agent-a', 'owner');
  assert.strictEqual(r.ok, true);
  assert.ok(duringWait.length >= 3 && duringWait.every(v => v === false), 'not running while it waits');
  assert.deepStrictEqual(seen, [true], 'running when post() is called');
  assert.strictEqual(events.filter(e => e.type === 'compaction_active').length, 1);
  const active = events.find(e => e.type === 'compaction_active');
  assert.strictEqual(active.running, true, 'running is already true when compaction_active is told');
  assert.strictEqual(events.find(e => e.type === 'compaction_start').running, false, 'start while waiting: not running yet');
  const order = events.map(e => e.type);
  assert.ok(order.indexOf('compaction_start') < order.indexOf('compaction_active') && order.indexOf('compaction_active') < order.indexOf('compaction_end'));
  assert.strictEqual(c.isRunning('agent-a'), false);
});

test('compaction (free at start): isRunning is true right after compaction_start and no compaction_active is emitted', async () => {
  const events = [];
  const c = createCompaction({
    now: () => 1_000_000, log: () => {}, persist: false, getAgent: () => null, getSetting: () => undefined, resetSession: async () => {},
    isBusy: () => false, sleep: async () => {}, post: async () => 'done',
    onEvent: (ev) => events.push({ type: ev.type, running: c.isRunning('agent-a') }),
  });
  const r = await c.run('agent-a', 'owner');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(events.find(e => e.type === 'compaction_start'), { type: 'compaction_start', running: true });
  assert.strictEqual(events.filter(e => e.type === 'compaction_active').length, 0);
});

test('sdk-interject store: a read that fails refuses the write (nothing overwritten); an unparsable file is kept aside, never silently replaced; a missing file is created', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cq-strict-'));
  const item = { message: 'm1', ts: '2026-11-28T10:00:00Z' };
  // a read error (here the path is a folder: EISDIR) refuses, and leaves the path as it was
  const asDir = path.join(dir, 'pending-dir.json');
  fs.mkdirSync(asDir);
  assert.throws(() => sdkInterject.stashUndelivered('agent-x', [item], asDir), /could not be read.*nothing was overwritten/);
  assert.ok(fs.statSync(asDir).isDirectory());
  const origErr = console.error; console.error = () => {};
  try { assert.deepStrictEqual(sdkInterject.takeUndelivered('agent-x', asDir), []); } finally { console.error = origErr; }
  // unparsable JSON: the old content is moved aside (kept), the new item is saved
  const file = path.join(dir, 'pending.json');
  const bad = '{"other":[{"message":"keep me"';
  fs.writeFileSync(file, bad);
  assert.strictEqual(sdkInterject.stashUndelivered('agent-x', [item], file), 1);
  const aside = fs.readdirSync(dir).filter(n => n.startsWith('pending.json.unreadable-'));
  assert.strictEqual(aside.length, 1, 'the unreadable store is kept aside');
  assert.strictEqual(fs.readFileSync(path.join(dir, aside[0]), 'utf8'), bad);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))['agent-x'].map(x => x.message), ['m1']);
  // a missing file is created
  const fresh = path.join(dir, 'sub', 'none.json');
  assert.strictEqual(sdkInterject.stashUndelivered('agent-x', [item], fresh), 1);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(fresh, 'utf8'))['agent-x'].map(x => x.message), ['m1']);
});

test('queueInterjection while compressing when the stash write throws: kept in memory, drain gives [] while compressing, compaction_end stashes it', async () => {
  clearStash(); starts.length = 0;
  const real = sdkInterject.stashUndelivered; let calls = 0;
  sdkInterject.stashUndelivered = (...a) => { if (calls++ === 0) throw new Error('disk full'); return real(...a); };
  forced.add(B);
  const origErr = console.error; console.error = () => {};
  try {
    const r = Q.queueInterjection(B, { message: 'kept-in-memory', ts: new Date().toISOString() });
    assert.ok(r.id);
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(Q.interjectionQueues.get(B).map(i => i.message), ['kept-in-memory'], 'not lost');
    assert.strictEqual(stash().length, 0);
    assert.deepStrictEqual(Q.drainInterjections(B), [], 'nothing reaches a compression turn');
    assert.strictEqual(Q.interjectionQueues.get(B).length, 1);
    forced.delete(B);
    Q.onCompactionBoundary({ type: 'compaction_end', agent: B });
    assert.strictEqual(Q.interjectionQueues.has(B), false);
    const s = stash();
    assert.deepStrictEqual(s.map(i => [i.message, i.heldFor]), [['kept-in-memory', 'compaction']]);
  } finally { console.error = origErr; sdkInterject.stashUndelivered = real; forced.delete(B); }
  await until(() => starts.some(s => s.message.startsWith(HELD)), 'delivery turn');
  assert.match(starts.find(s => s.message.startsWith(HELD)).prompt, /kept-in-memory/);
  await idle(); await tick(50);
});

test('turn-end re-check: held items left in the store are delivered by exactly one delivery turn after an ordinary turn ends; an empty store starts none', async () => {
  clearStash(); starts.length = 0;
  // an item held during a run (marks the agent in heldAgents), the run itself long over, and a turn that takes nothing from the store
  forced.add(B);
  Q.queueInterjection(B, { message: 'held-recheck', ts: new Date().toISOString() });
  forced.delete(B);
  assert.strictEqual(stash().length, 1);
  noTake.add('plain-turn-1');
  const p = person('plain-turn-1');
  await until(() => p.ended, 'ordinary turn ended');
  assert.strictEqual(starts[0].message, 'plain-turn-1');
  assert.deepStrictEqual(starts[0].carried, []);
  await until(() => starts.some(s => s.message.startsWith(HELD)), 'delivery turn after the turn end');
  await idle(); await tick(150);
  const d = starts.filter(s => s.message.startsWith(HELD));
  assert.strictEqual(d.length, 1, 'exactly one delivery turn');
  assert.match(d[0].prompt, /held-recheck/);
  assert.strictEqual(stash().length, 0, 'stash empty afterwards');
  // nothing held: a turn's end is not followed by a delivery turn
  starts.length = 0;
  const p2 = person('plain-turn-2');
  await until(() => p2.ended, 'second turn ended');
  await idle(); await tick(150);
  assert.deepStrictEqual(starts.map(s => s.message), ['plain-turn-2']);
  noTake.delete('plain-turn-1');
});

test('source pin: no mailbox replies into a compression turn; every stream path skips takeUndelivered for one', () => {
  const src = fs.readFileSync(path.join(ISO.lib, 'sdk-chat.js'), 'utf8');
  const i = src.indexOf('takeMailbox(agent)');
  assert.ok(i > 0, 'takeMailbox call found');
  const condLine = src.slice(src.lastIndexOf('\n', i - 1) + 1, i);
  const ifLine = src.slice(src.lastIndexOf('\n', src.lastIndexOf('\n', i - 1) - 1) + 1, i);
  const cond = /if \(/.test(condLine) ? condLine : ifLine;
  assert.match(cond, /!\(\s*ctx && ctx\.compactionTurn === true\s*\)/, 'takeMailbox sits under !(ctx && ctx.compactionTurn === true)');
  for (const fn of ['streamViaGateway', 'streamViaSdk', 'streamViaCodex']) {
    const a = src.search(new RegExp(`function\\s+${fn}\\s*\\(`));
    assert.ok(a >= 0, `${fn} found`);
    const t = src.indexOf('sdkInterject.takeUndelivered(', a);
    assert.ok(t > a, `${fn} has a takeUndelivered call`);
    const line = src.slice(src.lastIndexOf('\n', t) + 1, t);
    assert.match(line, /compactionTurn === true \? \[\] :/, `${fn}: takeUndelivered skipped for a compression turn`);
  }
  assert.strictEqual((src.match(/sdkInterject\.takeUndelivered\(/g) || []).length, 3, 'exactly three call sites');
  assert.strictEqual((src.match(/compactionTurn === true \? \[\] : sdkInterject\.takeUndelivered\(/g) || []).length, 3);
});

test('compaction_start while the run waits behind a turn: queued items stay in memory; compaction_active moves them to the store', async () => {
  clearStash(); starts.length = 0;
  assert.strictEqual(sdkChat.isAgentActive(B), false);
  Q.interjectionQueues.set(B, [{ message: 'during-wait', ts: new Date().toISOString(), id: 'ij-w1' }]);
  // waiting behind a turn: isRunning is false
  Q.onCompactionBoundary({ type: 'compaction_start', agent: B });
  assert.deepStrictEqual(Q.interjectionQueues.get(B).map(i => i.id), ['ij-w1'], 'still queued in memory');
  assert.strictEqual(stash().length, 0, 'not stashed');
  // the turn ended; the run is under way
  forced.add(B);
  Q.onCompactionBoundary({ type: 'compaction_active', agent: B });
  assert.strictEqual(Q.interjectionQueues.has(B), false);
  assert.deepStrictEqual(stash().map(i => [i.id, i.heldFor]), [['ij-w1', 'compaction']]);
  endRun();
  await until(() => starts.some(s => s.message.startsWith(HELD)), 'delivery turn');
  await idle(); await tick(50);
  assert.strictEqual(stash().length, 0);
});
