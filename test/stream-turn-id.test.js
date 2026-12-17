'use strict';
// The hub's answer to a send on POST /api/chat/stream carries the id of the turn the hub gave the message, before any reply text:
// the response header X-Turn-Id (URL-encoded) on a normal answer, one { type: 'turn_id', turnId } event on the answer of a waiting
// message that is released (its headers went out when it began to wait). A refusal (busy 409), a held message (202, restart) and an
// interjection start no turn and carry none. Everything runs in a throwaway install with a test streamer.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('stream-turn-id-');
const B = 'zz_tid_target';
const A = 'zz_tid_helper';
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: B, model: 'claude-sdk/default', display: 'Target', category: 'primary' },
]));

let server, sdkChat, T;
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const until = async (fn, what, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await tick(10); } assert.fail(`timed out: ${what}`); };
const gates = new Map();
const ids = new Map();   // message -> the turn id the registry gave it (seen by the streamer)
function gate(message) { let open; const p = new Promise(r => { open = r; }); gates.set(message, { open, p }); return { open }; }

async function boot() {
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  process.env.PORT = String(port);
  sdkChat = require(path.join(ISO.lib, 'sdk-chat'));
  T = sdkChat.__turn;
  T.setTestStreamer(async ({ agent, res, signal, message: full }) => {
    const message = full.replace(/^\[This request was sent at[^\]]*\]\n\n/, '');
    const t = T.turnRegistry.get(agent);
    ids.set(message, t && t.turnId);
    if (typeof res.writeHead === 'function' && !res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }), res.flushHeaders && res.flushHeaders();   // like every stream backend (its first write sends the headers)
    const g = gates.get(message);
    if (g) await new Promise(done => { if (signal.aborted) done(); else { signal.addEventListener('abort', done, { once: true }); g.p.then(done); } });
    try { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `reply to ${message}` } }] })}\n\n`); } catch {}
  });
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}');
      const ctx = { service: false, person: true, userId: null, admin: false };
      await sdkChat.handleChatStream(body, res, ctx);
      if (!res.writableEnded) res.end();
    });
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
}
after(() => { try { T.setTestStreamer(null); } catch {} try { require(path.join(ISO.lib, 'restart')).restartGate.open(); } catch {} try { server.close(); server.closeAllConnections && server.closeAllConnections(); } catch {} });

// One request: records the headers when the response starts (and what had arrived of the body then), and every event in order.
function client(body) {
  const c = { events: [], status: null, headers: null, bodyAtStart: null, ended: false, jsonBody: '' };
  const data = JSON.stringify(body);
  c.req = http.request({ hostname: '127.0.0.1', port: Number(process.env.PORT), path: '/api/chat/stream', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
    c.status = res.statusCode; c.headers = res.headers; c.bodyAtStart = '';
    res.on('data', (chunk) => {
      c.jsonBody += chunk.toString();
      for (const line of chunk.toString().split('\n')) if (line.startsWith('data: ')) { try { c.events.push(JSON.parse(line.slice(6))); } catch { /* [DONE] */ } }
    });
    res.on('end', () => { c.ended = true; });
    res.on('close', () => { c.ended = true; });
  });
  c.req.on('error', () => { c.ended = true; });
  c.req.end(data);
  c.header = () => (c.headers && c.headers['x-turn-id'] ? decodeURIComponent(c.headers['x-turn-id']) : null);
  return c;
}
const running = (kind) => until(() => { const t = T.turnRegistry.get(B); return t && t.origin && t.origin.kind === kind; }, `${kind} turn running`);
const idle = () => until(() => !sdkChat.isAgentActive(B), 'agent idle');

test('boot', async () => { await boot(); });

test('(1) a normal send: the response headers carry the turn id (the same the registry and the turn_start use), before any reply text', async () => {
  const g = gate('one');
  const c = client({ agent: B, message: 'one' });
  await until(() => c.status !== null, 'response started');
  assert.strictEqual(c.status, 200);
  assert.ok(c.header(), 'X-Turn-Id present');
  assert.strictEqual(c.events.length, 0, 'no reply text had arrived when the headers did');
  assert.strictEqual(c.header(), T.turnRegistry.get(B).turnId);
  g.open();
  await until(() => c.ended, 'ended');
  assert.strictEqual(c.header(), ids.get('one'));
  assert.ok(c.events.some(e => e.choices), 'the reply text came after');
  await idle();
});

test('(2) the id is URL-encoded in the header (an agent name may hold any character) and decodes to the same id', async () => {
  const c = client({ agent: B, message: 'two' });
  await until(() => c.ended, 'ended');
  assert.match(c.headers['x-turn-id'], /^[\x21-\x7e]+$/);
  assert.strictEqual(decodeURIComponent(c.headers['x-turn-id']), ids.get('two'));
  await idle();
});

test('(3) a send refused as busy (409) starts no turn and carries no id', async () => {
  const g = gate('own-3');
  const first = client({ agent: B, message: 'own-3' });
  await running('user');
  const second = client({ agent: B, message: 'second-3' });
  await until(() => second.ended, 'refused');
  assert.strictEqual(second.status, 409);
  assert.strictEqual(second.header(), null);
  assert.ok(!second.events.some(e => e.type === 'turn_id'));
  assert.ok(!ids.has('second-3'));
  g.open(); await until(() => first.ended, 'first ended'); await idle();
});

test('(4) a message that waited (queue_behind_consult) and is released: one turn_id event, before the reply text, equal to the turn that ran it', async () => {
  const g = gate('report-4');
  sdkChat.wakeAgent(B, 'report-4', null, { kind: 'hand_off_report', from: A }).catch(() => {});
  await running('hand_off_report');
  const c = client({ agent: B, message: 'owner-4', queue_behind_consult: true, client_id: 'c4' });
  await until(() => c.events.some(e => e.type === 'queued'), 'queued');
  assert.strictEqual(c.header(), null, 'its headers went out as a waiting message: no id yet');
  assert.ok(!c.events.some(e => e.type === 'turn_id'));
  g.open();
  await until(() => c.ended, 'owner response ended');
  const tid = c.events.filter(e => e.type === 'turn_id');
  assert.strictEqual(tid.length, 1);
  assert.strictEqual(tid[0].turnId, ids.get('owner-4'));
  const iTid = c.events.indexOf(tid[0]);
  assert.ok(c.events.findIndex(e => e.type === 'queued') < iTid, 'after the queued line');
  assert.ok(iTid < c.events.findIndex(e => e.choices), 'before the reply text');
  await idle();
});

test('(4b) a queued response carries X-Turn-Queued: 1 in its headers (before any event) and no X-Turn-Id / X-Turn-None; a normal send carries no X-Turn-Queued', async () => {
  const g = gate('report-4b');
  sdkChat.wakeAgent(B, 'report-4b', null, { kind: 'hand_off_report', from: A }).catch(() => {});
  await running('hand_off_report');
  const c = client({ agent: B, message: 'owner-4b', queue_behind_consult: true, client_id: 'c4b' });
  await until(() => c.events.some(e => e.type === 'queued'), 'queued');
  assert.strictEqual(c.headers['x-turn-queued'], '1');
  assert.ok(!('x-turn-id' in c.headers) && !('x-turn-none' in c.headers));
  g.open();
  await until(() => c.ended, 'owner response ended');
  await idle();
  const n = client({ agent: B, message: 'plain-4b' });
  await until(() => n.ended, 'plain ended');
  assert.ok(!('x-turn-queued' in n.headers));
  assert.ok(n.header());
  await idle();
});

test('(5) the same message again (already sent) starts no turn and carries no id', async () => {
  const c = client({ agent: B, message: 'owner-4', queue_behind_consult: true, client_id: 'c4' });
  await until(() => c.ended, 'ended');
  assert.ok(c.events.some(e => e.type === 'already_sent'));
  assert.strictEqual(c.header(), null);
  assert.ok(!c.events.some(e => e.type === 'turn_id'));
});

test('(6) a message held during a restart (202) has no turn yet: no id in its answer', async () => {
  const gate = require(path.join(ISO.lib, 'restart')).restartGate;
  gate.close();
  try {
    const c = client({ agent: B, message: 'held-6', client_id: 'c6' });
    await until(() => c.ended, 'answered');
    assert.ok([200, 202].includes(c.status));
    assert.strictEqual(c.header(), null);
    assert.ok(!c.events.some(e => e.type === 'turn_id') && !/turn_id|turnId/.test(c.jsonBody));
    assert.ok(!ids.has('held-6'));
  } finally { gate.open(); }
});

test('(7) an interjection into a running turn starts no turn: its answer names none', async () => {
  const g = gate('own-7');
  const first = client({ agent: B, message: 'own-7' });
  await running('user');
  T.activeResponses.set(B, { fullResponse: '', startTs: Date.now(), lastSavedLength: 0, ephemeral: true });
  const ok = sdkChat.handleInterjection({ agent: B, message: 'steer' }, { person: true });
  T.activeResponses.delete(B);
  assert.strictEqual(ok.success, true);
  assert.ok(!('turnId' in ok), 'no turn id');
  g.open(); await until(() => first.ended, 'ended'); await idle();
});

test('(8) every id differs per message', async () => {
  const a = client({ agent: B, message: 'p1' }); await until(() => a.ended, 'a');
  const b = client({ agent: B, message: 'p2' }); await until(() => b.ended, 'b');
  assert.notStrictEqual(a.header(), b.header());
  await idle();
});

// ---- every SUCCESSFUL answer that starts no turn says so (X-Turn-None: 1, noNewTurn: true) and never carries an id: the pages never bind a voice fragment to a turn for it ----
const none = (c) => (c.headers ? c.headers['x-turn-none'] : undefined);
const fakeRes = () => { const r = { status: null, headers: null, body: '', headersSent: false, writableEnded: false, writeHead(s, h) { r.status = s; r.headers = h; r.headersSent = true; }, write(d) { r.body += d; }, end(d) { if (typeof d === 'string') r.body += d; r.writableEnded = true; } }; return r; };
const lc = (h) => Object.fromEntries(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), v]));

test('(9) an already_sent answer on the stream route (a repeat of a message that ran) carries X-Turn-None and no id, in the header and in the event', async () => {
  const c = client({ agent: B, message: 'owner-4', queue_behind_consult: true, client_id: 'c4' });
  await until(() => c.ended, 'ended');
  const ev = c.events.find(e => e.type === 'already_sent');
  assert.ok(ev);
  assert.strictEqual(none(c), '1');   // the mark is the header (an SSE event keeps its shape)
  assert.strictEqual(c.header(), null);
  const d = client({ agent: B, message: 'owner-4', client_id: 'c4' });   // the same without queue_behind_consult: the receipt answers too
  await until(() => d.ended, 'ended');
  assert.ok(d.events.some(e => e.type === 'already_sent'));
  assert.strictEqual(none(d), '1');
  assert.strictEqual(d.header(), null);
});

test('(10) a message held during a restart (202), its repeat (already held) and a sent one: each carries X-Turn-None, noNewTurn and no id', async () => {
  const gate = require(path.join(ISO.lib, 'restart')).restartGate;
  gate.close();
  try {
    const c = client({ agent: B, message: 'held-10', client_id: 'c10' });
    await until(() => c.ended, 'answered');
    assert.strictEqual(c.status, 202);
    assert.strictEqual(none(c), '1');
    assert.strictEqual(c.header(), null);
    assert.strictEqual(JSON.parse(c.jsonBody).noNewTurn, true);
    const again = client({ agent: B, message: 'held-10', client_id: 'c10' });   // its 202 was lost: the same held item answers
    await until(() => again.ended, 'answered again');
    assert.strictEqual(again.status, 202);
    assert.strictEqual(none(again), '1');
    assert.strictEqual(again.header(), null);
    const sent = client({ agent: B, message: 'owner-4', client_id: 'c4' });   // sent before (ran): already_sent while the hub restarts
    await until(() => sent.ended, 'already sent');
    assert.ok(sent.events.some(e => e.type === 'already_sent') || sent.status === 202);
    assert.strictEqual(none(sent), '1');
    assert.strictEqual(sent.header(), null);
  } finally { gate.open(); }
});

test('(11) /api/chat/interject: a success answers 200 with X-Turn-None and noNewTurn (never an id); a refusal carries neither', () => {
  const ok = fakeRes();
  sdkChat.answerInterjection(ok, { success: true, queued: 1, transport: 'sdk', id: 'ij-1' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(lc(ok.headers)['x-turn-none'], '1');
  assert.ok(!('x-turn-id' in lc(ok.headers)));
  assert.deepStrictEqual(JSON.parse(ok.body), { success: true, queued: 1, transport: 'sdk', id: 'ij-1', noNewTurn: true });
  const no = fakeRes();
  sdkChat.answerInterjection(no, { success: false, error: 'Agent "x" is not currently processing a request' });
  assert.strictEqual(no.status, 400);
  assert.ok(!('x-turn-none' in lc(no.headers)));
  assert.ok(!/noNewTurn/.test(no.body));
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8'), /return require\('\.\/lib\/sdk-chat'\)\.answerInterjection\(res, result\);/, 'the route answers through it');
});

test('(12) the non-stream /api/chat passes a held (202) answer through with X-Turn-None and noNewTurn', async () => {
  const gate = require(path.join(ISO.lib, 'restart')).restartGate;
  gate.close();
  try {
    const res = fakeRes();
    await sdkChat.handleChat({ agent: B, message: 'held-12', client_id: 'c12' }, res, { service: false, person: true, userId: null, admin: false });
    assert.strictEqual(res.status, 202);
    assert.strictEqual(lc(res.headers)['x-turn-none'], '1');
    assert.ok(!('x-turn-id' in lc(res.headers)));
    assert.strictEqual(JSON.parse(res.body).noNewTurn, true);
  } finally { gate.open(); }
});
