'use strict';
// A person's message to an agent that is running a turn the hub started (hand-off report, job notice, schedule...) waits its turn
// (queue_behind_consult) like it does behind a consultation; a turn the person typed keeps interjection; a person's interjection into
// a hub turn is refused (the page queues instead); the takeover refuses a turn that is not a consultation; a waiting message goes
// before any hub-started turn; the status names the hub turn. Everything runs in a throwaway install with a test streamer.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('owner-queue-hub-');
const B = 'zz_oh_target';
const A = 'zz_oh_helper';   // the other agent named in origins (not in the agents list)
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([
  { name: B, model: 'claude-sdk/default', display: 'Target', category: 'primary', sharedWith: ['u1'] },
  { name: 'zz_oh_mine', model: 'claude-sdk/default', display: 'Mine', category: 'primary', owner: 'u1' },
  { name: 'zz_oh_theirs', model: 'claude-sdk/default', display: 'Theirs', category: 'primary', owner: 'u2' },
]));

let server, sdkChat, T;
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const until = async (fn, what, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await tick(10); } assert.fail(`timed out: ${what}`); };

const gates = new Map();
const starts = [];
function gate(message) { let open; const p = new Promise(r => { open = r; }); const g = { open, p, opened: false }; gates.set(message, g); const o = g.open; g.open = () => { g.opened = true; o(); }; return g; }

async function boot() {
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  process.env.PORT = String(port);
  sdkChat = require(path.join(ISO.lib, 'sdk-chat'));
  T = sdkChat.__turn;
  T.setTestStreamer(async ({ agent, signal, message: full }) => {
    const message = full.replace(/^\[Consultation from agent "[^"]*"\]\n\n/, '').replace(/^\[This request was sent at[^\]]*\]\n\n/, '');
    const t = T.turnRegistry.get(agent);
    starts.push({ agent, message, kind: t && t.origin ? t.origin.kind : null, queued: t && t.origin ? t.origin.queued : undefined });
    const g = [...gates].filter(([k]) => message.startsWith(k)).map(([, v]) => v).pop();
    if (g) await new Promise(done => { if (signal.aborted) done(); else { signal.addEventListener('abort', done, { once: true }); g.p.then(done); } });
  });
  const hubAuth = require(path.join(ISO.lib, 'auth'));
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}');
      const service = !!req.headers[hubAuth.SERVICE_HEADER];
      const token = !!req.headers['x-test-token'];
      const ctx = { service, person: !token && !service, userId: req.headers['x-test-user'] || null, admin: req.headers['x-test-admin'] === '1' };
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
const person = (agent, message, extra = {}, headers = {}) => client({ agent, message, queue_behind_consult: true, ...extra }, headers);
const startedMessages = () => starts.map(s => s.message);
const idle = async (agent) => { await until(() => !sdkChat.isAgentActive(agent), `${agent} idle`); };
const mark = (on) => { if (on) T.activeResponses.set(B, { fullResponse: '', startTs: Date.now(), lastSavedLength: 0, ephemeral: true }); else T.activeResponses.delete(B); };
const running = (kind) => until(() => { const t = T.turnRegistry.get(B); return t && t.origin && t.origin.kind === kind; }, `${kind} turn running`);

test('boot', async () => { await boot(); });

test('(1a) a person message waits behind a hand_off_report turn (wakeAgent): queued with behind {kind, from, label, pausable:false}, runs as the person\'s own turn after it', async () => {
  const g = gate('report-a'); starts.length = 0;
  const woke = sdkChat.wakeAgent(B, 'report-a', null, { kind: 'hand_off_report', from: A });
  await running('hand_off_report');
  woke.catch(() => {});
  const c = person(B, 'owner-a', { client_id: 'ha' });
  await until(() => c.queued().length >= 1, 'queued event');
  assert.strictEqual(c.status, 200);
  assert.deepStrictEqual(c.queued()[0], { type: 'queued', agent: B, behind: { kind: 'hand_off_report', from: A, label: null, pausable: false }, position: 1, client_id: 'ha' });
  assert.strictEqual(sdkChat.ownerWaitersFor(B), 1);
  await tick(150);
  assert.ok(!startedMessages().includes('owner-a'), 'not started while the hub turn runs');
  g.open();
  await until(() => c.ended, 'owner response ended');
  assert.deepStrictEqual(startedMessages(), ['report-a', 'owner-a']);
  const s = starts.find(x => x.message === 'owner-a');
  assert.strictEqual(s.kind, 'user', 'the person\'s own turn');
  assert.strictEqual(s.queued, 'ha');
  assert.strictEqual(sdkChat.ownerWaitersFor(B), 0);
  await idle(B);
});

test('(1b) the same behind a job_notice turn (startHubTurn) with a label', async () => {
  const g = gate('notice-b'); starts.length = 0;
  sdkChat.startHubTurn(B, 'notice-b', { origin: { kind: 'job_notice', label: 'nightly build' } }).catch(() => {});   // (admitted once the turn is accepted: not awaited, the turn is gated)
  await running('job_notice');
  const c = person(B, 'owner-b', { client_id: 'hb' });
  await until(() => c.queued().length >= 1, 'queued event');
  assert.deepStrictEqual(c.queued()[0].behind, { kind: 'job_notice', from: null, label: 'nightly build', pausable: false });
  g.open();
  await until(() => c.ended, 'owner response ended');
  assert.deepStrictEqual(startedMessages(), ['notice-b', 'owner-b']);
  assert.strictEqual(starts[1].kind, 'user');
  await idle(B);
});

test('(2) behind a person-typed turn a queue message is still refused as busy, and an interjection still works', async () => {
  const g = gate('own-2'); starts.length = 0;
  const first = client({ agent: B, message: 'own-2' });
  await running('user');
  const second = person(B, 'second-2', { client_id: 'h2' });
  await until(() => second.status !== null, 'second answered');
  assert.strictEqual(second.status, 409);
  assert.strictEqual(sdkChat.ownerWaitersFor(B), 0);
  mark(true);
  const ok = sdkChat.handleInterjection({ agent: B, message: 'steer' }, { person: true });
  mark(false);
  assert.strictEqual(ok.success, true); assert.ok(!ok.consultation && !ok.hubTurn);
  g.open(); await until(() => first.ended, 'own turn ended'); await idle(B);
});

test('(3) a person\'s interjection into a hub turn is refused with {hubTurn:true, kind}; a program\'s is unchanged', async () => {
  const g = gate('report-3'); starts.length = 0;
  sdkChat.wakeAgent(B, 'report-3', null, { kind: 'hand_off_report', from: A }).catch(() => {});
  await running('hand_off_report');
  mark(true);
  const refused = sdkChat.handleInterjection({ agent: B, message: 'hello' }, { person: true });
  assert.strictEqual(refused.success, false);
  assert.strictEqual(refused.hubTurn, true);
  assert.strictEqual(refused.kind, 'hand_off_report');
  assert.ok(!refused.consultation);
  assert.strictEqual(sdkChat.handleInterjection({ agent: B, message: 'from a program' }, { person: false }).success, true, 'a token is unchanged');
  assert.strictEqual(sdkChat.handleInterjection({ agent: B, message: 'no context' }).success, true, 'internal callers are unchanged');
  mark(false);
  g.open(); await idle(B);
});

test('(4) takeover on a hub turn that is not a consultation answers the refusal and stops nothing', async () => {
  const g = gate('report-4'); starts.length = 0;
  sdkChat.wakeAgent(B, 'report-4', null, { kind: 'hand_off_report', from: A }).catch(() => {});
  await running('hand_off_report');
  const c = person(B, 'owner-4', { client_id: 'h4' });
  await until(() => c.queued().length >= 1, 'owner waiting');
  mark(true);
  const r = sdkChat.takeoverConsultation(B, { clientId: 'h4' });
  mark(false);
  assert.deepStrictEqual(r, { ok: false, error: "This turn can't be paused; your message runs when it ends." });
  assert.strictEqual(T.turnRegistry.get(B).abortController.signal.aborted, false, 'nothing was stopped');
  assert.strictEqual(T.pausedForOwner.size, 0);
  g.open(); await until(() => c.ended, 'owner ran after'); await idle(B);
});

test('(5) a consultation\'s behind payload carries pausable:true (and label null)', async () => {
  const g = gate('consult-5'); starts.length = 0;
  const p = sdkChat.consultViaHub(B, 'consult-5', 'w-5', null, A, {});
  await running('consultation');
  const c = person(B, 'owner-5', { client_id: 'h5' });
  await until(() => c.queued().length >= 1, 'queued');
  assert.deepStrictEqual(c.queued()[0].behind, { kind: 'consultation', from: A, label: null, pausable: true });
  g.open(); await p; await until(() => c.ended, 'owner ran'); await idle(B);
});

test('(6) while a person\'s message waits, a hub-started turn for that agent is answered busy and the person\'s message runs first', async () => {
  starts.length = 0;
  // a waiting message with the agent free: the hub's own turn must not slip in front of it
  const fake = { agent: B, clientId: 'fake', res: { write() {}, end() {}, writableEnded: false }, dead: true };
  T.ownerWaiters.set(B, [fake]);
  try {
    await assert.rejects(sdkChat.startHubTurn(B, 'notice-6', { origin: { kind: 'job_notice' } }), (e) => e.status === 409);
    await assert.rejects(sdkChat.wakeAgent(B, 'report-6', null, { kind: 'hand_off_report', from: A }), /409/);
    assert.ok(!startedMessages().some(m => /notice-6|report-6/.test(m)), 'no hub turn started');
  } finally { T.ownerWaiters.delete(B); }
  // and for real: behind a running hub turn, the person's message goes before a second hub turn
  const g = gate('report-6b');
  sdkChat.wakeAgent(B, 'report-6b', null, { kind: 'hand_off_report', from: A }).catch(() => {});
  await running('hand_off_report');
  const c = person(B, 'owner-6', { client_id: 'h6' });
  await until(() => c.queued().length >= 1, 'queued');
  g.open();
  await until(() => c.ended, 'owner done');
  assert.deepStrictEqual(startedMessages(), ['report-6b', 'owner-6']);
  await idle(B);
  sdkChat.startHubTurn(B, 'notice-6c', { origin: { kind: 'job_notice' } }).catch(() => {});   // nobody waits any more: it starts
  await until(() => startedMessages().includes('notice-6c'), 'hub turn runs once nobody waits');
  await idle(B);
});

test('(7) the status carries hubTurn {kind, from} during a hub turn (consultedBy unchanged), and nothing for a person-typed turn', async () => {
  const g = gate('report-7');
  sdkChat.wakeAgent(B, 'report-7', null, { kind: 'hand_off_report', from: A }).catch(() => {});
  await running('hand_off_report');
  assert.deepStrictEqual(sdkChat.statusExtras(B, { turn: T.turnRegistry.get(B) }), { hubTurn: { kind: 'hand_off_report', from: A } });
  assert.deepStrictEqual(sdkChat.getAgentStatuses()[B].hubTurn, { kind: 'hand_off_report', from: A });
  assert.deepStrictEqual(sdkChat.statusExtras(B, { turn: { origin: { kind: 'consultation', from: A } } }), { consultedBy: A });
  assert.deepStrictEqual(sdkChat.statusExtras(B, { turn: { origin: { kind: 'user' } } }), {});
  g.open(); await idle(B);
});

// ── review r1: the hub-turn metadata follows the same privacy rules as consultedBy and the team turns ──
const MEMBER = { 'x-test-user': 'u1' };
const ADMIN = { 'x-test-user': 'u9', 'x-test-admin': '1' };
const MINE = 'zz_oh_mine', THEIRS = 'zz_oh_theirs';
const queuedBehind = async (headers, cid) => {
  const c = person(B, 'msg-' + cid, { client_id: cid }, headers);
  await until(() => c.queued().length >= 1, 'queued event');
  return c;
};
const viewer = (user, statuses) => {
  const access = require(path.join(ISO.lib, 'access'));
  return access.statusForViewer(user, statuses, { agents: require(path.join(ISO.lib, 'agents')).getAgentsSync() });
};

test('(r1-1) a member\'s queued behind: from only for an agent they may use, no label; an admin sees everything', async () => {
  const g = gate('report-r1a'); starts.length = 0;
  sdkChat.startHubTurn(B, 'report-r1a', { origin: { kind: 'job_notice', from: THEIRS, label: 'other person job' } }).catch(() => {});
  await running('job_notice');
  const m = await queuedBehind(MEMBER, 'm1');
  assert.deepStrictEqual(m.queued()[0].behind, { kind: 'job_notice', from: null, label: null, pausable: false });
  const a = await queuedBehind(ADMIN, 'a1');
  assert.deepStrictEqual(a.queued()[0].behind, { kind: 'job_notice', from: THEIRS, label: 'other person job', pausable: false });
  g.open(); await until(() => m.ended && a.ended, 'both ended'); await idle(B);
});

test('(r1-2) a member keeps from for an agent they may use', async () => {
  const g = gate('report-r1b'); starts.length = 0;
  sdkChat.wakeAgent(B, 'report-r1b', null, { kind: 'hand_off_report', from: MINE, label: 'topic words' }).catch(() => {});
  await running('hand_off_report');
  const m = await queuedBehind(MEMBER, 'm2');
  assert.deepStrictEqual(m.queued()[0].behind, { kind: 'hand_off_report', from: MINE, label: null, pausable: false });
  g.open(); await until(() => m.ended, 'ended'); await idle(B);
});

test('(r1-3) a member\'s refusal of an interjection and status carry the redacted values; an admin\'s the full ones; team kinds read as task', async () => {
  const g = gate('report-r1c'); starts.length = 0;
  sdkChat.wakeAgent(B, 'report-r1c', null, { kind: 'hand_off_report', from: THEIRS }).catch(() => {});
  await running('hand_off_report');
  mark(true);
  const refused = sdkChat.handleInterjection({ agent: B, message: 'hi' }, { person: true, userId: 'u1', admin: false });
  assert.deepStrictEqual([refused.hubTurn, refused.kind], [true, 'hand_off_report']);
  const statuses = sdkChat.getAgentStatuses();
  assert.deepStrictEqual(statuses[B].hubTurn, { kind: 'hand_off_report', from: THEIRS });
  assert.deepStrictEqual(viewer({ id: 'u1', role: 'member' }, statuses)[B].hubTurn, { kind: 'hand_off_report', from: null }, 'a member: the other person\'s agent is hidden');
  assert.deepStrictEqual(viewer({ id: 'u9', role: 'admin' }, statuses)[B].hubTurn, { kind: 'hand_off_report', from: THEIRS });
  mark(false);
  g.open(); await idle(B);
  // team kinds, on every shape
  const access = require(path.join(ISO.lib, 'access'));
  for (const k of ['build_team', 'team_setup', 'optimize_team']) {
    assert.deepStrictEqual(access.redactCaller({ busy: true, hubTurn: { kind: k, from: MINE } }, () => true).hubTurn, { kind: 'task', from: null }, k);
  }
  assert.deepStrictEqual(access.redactCaller({ busy: true, hubTurn: { kind: 'job_notice', from: MINE } }, () => true).hubTurn, { kind: 'job_notice', from: MINE });
});

test('(r1-4) a member\'s interjection refusal into a team turn says task; an admin\'s says the real kind', async () => {
  const g = gate('team-r1d'); starts.length = 0;
  sdkChat.startHubTurn(B, 'team-r1d', { origin: { kind: 'build_team', for: MINE } }).catch(() => {});
  await running('build_team');
  mark(true);
  assert.strictEqual(sdkChat.handleInterjection({ agent: B, message: 'hi' }, { person: true, userId: 'u1', admin: false }).kind, 'task');
  assert.strictEqual(sdkChat.handleInterjection({ agent: B, message: 'hi' }, { person: true, userId: 'u9', admin: true }).kind, 'build_team');
  const m = await queuedBehind(MEMBER, 'm4');
  assert.deepStrictEqual(m.queued()[0].behind, { kind: 'task', from: null, label: null, pausable: false });
  mark(false);
  g.open(); await until(() => m.ended, 'ended'); await idle(B);
});
