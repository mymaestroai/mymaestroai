'use strict';
// A Stop pressed for one reply never ends a later one. Every browser Stop (computer, phone, Simple on both) names the EXACT turn the page
// was given (turnId from turn_start, or read from /api/agents/status when the page never saw the start); a page with no turn id sends NO
// stop: it fetches the current turn and says 'Press Stop again to stop this reply.' There is no time-based fallback. The hub
// (stopAgentTurn behind POST /api/chat/stop) stops only that exact turn; a turn that already ended or a different one answers
// { ok: true, stopped: false, reason, message }; agent-only Stop (internal callers, old cached pages) is unchanged. A page reads success
// from the BODY (stopped === true), clears its busy state only for the turn it still shows as running, and the person's OWN streaming
// reply stays attached ('Stopping…') until the hub acknowledges stopped:true for that very turn. Page functions are cut out of app.js /
// mobile.js and run with stubs.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('turn-stop-iso-');
const sdkChat = require(path.join(ISO.lib, 'sdk-chat'));
const { sendSSE, makeChunk, turnRegistry, setTestStreamer } = sdkChat.__turn;

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const mob = fs.readFileSync(path.join(ROOT, 'mobile.js'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

// the source text of one function (async or not); '' when the file has none (a page from before the change)
function fn(src, name, { optional = false } = {}) {
  let at = src.indexOf(`async function ${name}(`);
  if (at < 0) at = src.indexOf(`function ${name}(`);
  if (at < 0) { assert.ok(optional, `${name} present`); return ''; }
  let p = src.indexOf('(', at); let pd = 0;
  for (; p < src.length; p++) { if (src[p] === '(') pd++; else if (src[p] === ')' && --pd === 0) break; }
  let i = src.indexOf('{', p); let depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(at, i + 1);
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ── the hub ──
const AG = ['zz_ts_a', 'zz_ts_b'];
const convDir = path.join(ISO.data, 'conversations');
fs.mkdirSync(convDir, { recursive: true });
after(() => { setTestStreamer(null); for (const a of AG) try { fs.unlinkSync(path.join(convDir, `${a}.jsonl`)); } catch {} });
const res = () => ({ writableEnded: false, destroyed: false, on() {}, writeHead() {}, write() { return true; }, end() { this.writableEnded = true; } });
const aborted = new Map();
setTestStreamer(async ({ agent, res: r, signal }) => {
  aborted.set(agent, signal);
  sendSSE(r, makeChunk('working ', 'm'));
  await new Promise((done) => { if (signal.aborted) done(); else signal.addEventListener('abort', done, { once: true }); });
});
async function startTurn(agent) {
  const run = sdkChat.handleChatStream({ agent, message: 'go' }, res());
  await tick(20);
  return { run, id: turnRegistry.get(agent).turnId, signal: aborted.get(agent) };
}
const ENDED = { ok: true, stopped: false, reason: 'ended', message: 'That reply had already finished.' };
const OTHER = { ok: true, stopped: false, reason: 'other-turn', message: 'That reply had already finished.' };

test('hub: a Stop with a turn id stops that exact turn only and answers { ok, stopped: true, turnId }; a different or finished turn is left alone', async () => {
  const t1 = await startTurn(AG[0]);
  // a different turn id (the one the page saw is over; this one is another): nothing stopped, a plain sentence
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[0], { turnId: `${AG[0]}-old` }), OTHER);
  assert.ok(!t1.signal.aborted, 'the running turn was left alone');
  // the exact turn
  const r = sdkChat.stopAgentTurn(AG[0], { turnId: t1.id });
  assert.strictEqual(r.ok, true); assert.strictEqual(r.stopped, true); assert.strictEqual(r.turnId, t1.id);
  await t1.run;
  assert.ok(t1.signal.aborted);
  // that turn is over now: its id stops nothing, answered as finished
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[0], { turnId: t1.id }), ENDED);
  // a LATER turn of the same agent is never ended by the earlier turn's Stop (the late-press case)
  const t2 = await startTurn(AG[0]);
  assert.notStrictEqual(t2.id, t1.id);
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[0], { turnId: t1.id }), OTHER);
  assert.ok(!t2.signal.aborted, 'the later reply goes on');
  sdkChat.stopAgentTurn(AG[0], { turnId: t2.id }); await t2.run;
  // no turn at all and no guard: today's answer
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[0]), { ok: false, error: 'not running' });
});

test('hub: the reviewer\'s timeline: a Stop for turn A that arrives after turn B began (however late) never stops B; no age figure exists any more', async () => {
  const a = await startTurn(AG[1]);
  sdkChat.stopAgentTurn(AG[1], { turnId: a.id }); await a.run;
  const b = await startTurn(AG[1]);   // B begins; A's Stop is still on its way
  await tick(60);                      // it arrives 500 ms after sending in the example: B is old enough for any age guess, the id still says no
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[1], { turnId: a.id }), OTHER);
  assert.ok(!b.signal.aborted, 'B goes on');
  // an old page's { agent, minAgeMs } carries no turn id: the value is not a guard, the server does what it did for { agent } (stops the running turn)
  const r = sdkChat.stopAgentTurn(AG[1], { minAgeMs: 30000 });
  assert.strictEqual(r.stopped, true); assert.strictEqual(r.turnId, b.id);
  await b.run;
  // agent-only Stop is unchanged: nothing running -> the old answer; a turn running -> stopped
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[1]), { ok: false, error: 'not running' });
  const c = await startTurn(AG[1]);
  assert.strictEqual(sdkChat.stopAgentTurn(AG[1]).stopped, true);
  await c.run;
});

test('hub: the agent status carries the running turn\'s id (a page that missed turn_start reads it there); an idle agent has none', async () => {
  const t = await startTurn(AG[0]);
  assert.strictEqual(sdkChat.getAgentStatuses()[AG[0]].turnId, t.id);
  sdkChat.stopAgentTurn(AG[0], { turnId: t.id }); await t.run;
  assert.ok(!('turnId' in (sdkChat.getAgentStatuses()[AG[0]] || {})));
});

test('hub: POST /api/chat/stop hands only turnId to stopAgentTurn (no age figure anywhere in the code)', () => {
  const at = server.indexOf("pathname === '/api/chat/stop'");
  assert.ok(at > 0);
  const block = server.slice(at, at + 900);
  assert.match(block, /stopAgentTurn\(String\(body\?\.agent \|\| ''\), \{/);
  assert.match(block, /body\.turnId/); assert.doesNotMatch(block, /minAgeMs/);
  for (const [name, src] of [['app.js', app], ['mobile.js', mob], ['server.js', server], ['lib/sdk-chat.js', fs.readFileSync(path.join(ROOT, 'lib', 'sdk-chat.js'), 'utf8')]]) assert.doesNotMatch(src, /minAgeMs/, `${name}: the age fallback is gone`);
});

// ── the computer page ──
const okBody = (o) => ({ ok: true, json: async () => o });
const CUT = { ok: true, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } };
function desktopWorld({ stopReply, statusReply, run = { turnId: 'T1', own: false, origin: { kind: 'hand_off', from: 'sam', label: 'Hand-off from Sam: Weekly plan' } }, chat = {} } = {}) {
  const requests = []; const toasts = []; const calls = []; const texts = { 'status-text-c1': { textContent: 'Processing...' } };
  const aborts = [];
  const controller = { abort() { aborts.push('abort'); } };
  const chats = { c1: { id: 'c1', agent: 'helper', status: 'thinking', controller, ...chat } };
  const busyRun = run ? { helper: run } : {};
  let release;
  const reply = (r) => (typeof r === 'function' ? r() : r);
  const ctx = vm.createContext({ chats, busyRun, stopFetched: {}, voiceStopPlayback() {}, chatViewTaskTitle: () => 'Weekly plan', AbortSignal,
    document: { getElementById: (id) => texts[id] || null },
    fetch: async (url, opts) => {
      if (url === '/api/agents/status') { requests.push(['GET', url]); return reply(statusReply); }
      requests.push(['POST', url, JSON.parse(opts.body)]);
      return reply(stopReply);
    },
    hubToast: (t) => toasts.push(t), setStatus: (id, st) => { calls.push(['status', id, st]); }, updateThinkingPanel() {}, cleanupWorkerTabs() {}, setAgentStatus() {}, updateMessage() {}, withNotice: (a) => a,
    simpleStopAsk: () => new Promise((r) => { release = r; }) });
  vm.runInContext([fn(app, 'stopTargetFor'), fn(app, 'runningTurnIdOf', { optional: true }), fn(app, 'stopAgentTurn'), fn(app, 'stopAnswerOwnsRun'),
    fn(app, 'cancelRequest'), fn(app, 'cancelLocal'), fn(app, 'simpleStopTurn'), fn(app, 'simpleStopPress')].join('\n'), ctx);
  return { requests, toasts, calls, aborts, chats, controller, busyRun, ctx, texts,
    cancel: () => vm.runInContext('cancelRequest("c1")', ctx), press: () => vm.runInContext('simpleStopPress("c1")', ctx), answer: (v) => release(v) };
}

test('computer: every Stop request is { agent, turnId } of the turn the page was given (no age figure)', async () => {
  const w = desktopWorld({ stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const ans = await vm.runInContext('stopAgentTurn("helper")', w.ctx);
  assert.deepStrictEqual(w.requests, [['POST', '/api/chat/stop', { agent: 'helper', turnId: 'T1' }]]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ans)), { stopped: true, turnId: 'T1' });
});

test('computer: a page with no turn id sends NO stop: it reads the current turn from the status, says to press again, and the next press carries that exact id', async () => {
  const w = desktopWorld({ run: null, statusReply: okBody({ agents: { helper: { busy: true, turnId: 'T7' } } }), stopReply: okBody({ ok: true, stopped: true, turnId: 'T7' }) });
  const first = await vm.runInContext('stopAgentTurn("helper")', w.ctx);
  assert.deepStrictEqual(w.requests, [['GET', '/api/agents/status']], 'no /api/chat/stop request without an id (the old code sent { agent } and stopped whatever ran)');
  assert.strictEqual(first.stopped, false); assert.strictEqual(first.message, 'Press Stop again to stop this reply.');
  const second = await vm.runInContext('stopAgentTurn("helper")', w.ctx);
  assert.deepStrictEqual(w.requests[1], ['POST', '/api/chat/stop', { agent: 'helper', turnId: 'T7' }]);
  assert.strictEqual(second.stopped, true);
  // the id is spent by that answer: a third press reads a fresh one
  await vm.runInContext('stopAgentTurn("helper")', w.ctx);
  assert.deepStrictEqual(w.requests[2], ['GET', '/api/agents/status']);
  // nothing running / status unreadable: plain lines, still no stop request
  const idle = desktopWorld({ run: null, statusReply: okBody({ agents: { helper: { busy: false } } }) });
  assert.strictEqual((await vm.runInContext('stopAgentTurn("helper")', idle.ctx)).message, 'That reply had already finished.');
  const down = desktopWorld({ run: null, statusReply: () => { throw new Error('offline'); } });
  assert.strictEqual((await vm.runInContext('stopAgentTurn("helper")', down.ctx)).message, 'Could not stop that reply. Try again.');
  assert.ok([idle, down].every((x) => x.requests.every((r) => r[0] === 'GET')));
});

test('computer: the reviewer\'s timeline end to end: A seen, B starts, the late Stop names A and stops nothing; a page with no id stops nothing either', async () => {
  const a = await startTurn(AG[0]);
  const world = desktopWorld({ run: { turnId: a.id, own: false, origin: {} }, stopReply: null });
  // the page captured A when the person pressed; A ends and B starts before the request arrives
  const target = vm.runInContext('stopTargetFor("helper")', world.ctx);
  sdkChat.stopAgentTurn(AG[0], { turnId: a.id }); await a.run;
  const b = await startTurn(AG[0]);
  world.ctx.fetch = async (url, opts) => { const body = JSON.parse(opts.body); return okBody(sdkChat.stopAgentTurn(AG[0], { turnId: body.turnId })); };
  world.ctx.__t = target;
  const ans = await vm.runInContext('stopAgentTurn("helper", __t)', world.ctx);
  assert.strictEqual(ans.stopped, false); assert.strictEqual(ans.message, 'That reply had already finished.');
  assert.ok(!b.signal.aborted, 'B was not stopped');
  // a page with neither id nor stamp: no request reaches the hub at all
  const bare = desktopWorld({ run: null, statusReply: okBody({ agents: { helper: { busy: true, turnId: b.id } } }) });
  let hubHits = 0; bare.ctx.fetch = async (url) => { if (url === '/api/chat/stop') hubHits++; return okBody({ agents: { helper: { busy: true, turnId: b.id } } }); };
  await vm.runInContext('stopAgentTurn("helper")', bare.ctx);
  assert.strictEqual(hubHits, 0); assert.ok(!b.signal.aborted, 'B still runs');
  sdkChat.stopAgentTurn(AG[0], { turnId: b.id }); await b.run;
});

test('computer: the person\'s own reply stays attached while the stop is unanswered (Stopping…), and a failed or refused stop leaves it attached and not idle', async () => {
  const cases = [
    ['network error', () => { throw new Error('offline'); }, 'Could not stop that reply. Try again.'],
    ['non-200', { ok: false, status: 502, json: async () => ({ ok: true, stopped: true, turnId: 'T1' }) }, 'Could not stop that reply. Try again.'],
    ['cut-off body', CUT, 'Could not stop that reply. Try again.'],
    ['old hub { ok: true }', okBody({ ok: true }), 'Could not stop that reply. Try again.'],
    ['stopped:false', okBody({ ok: true, stopped: false, reason: 'ended', message: 'That reply had already finished.' }), 'That reply had already finished.'],
    ['stopped:true for another turn', okBody({ ok: true, stopped: true, turnId: 'T2' }), 'Could not stop that reply. Try again.'],
  ];
  for (const [name, reply, words] of cases) {
    const w = desktopWorld({ run: { turnId: 'T1', own: true, origin: { kind: 'user' } }, stopReply: reply });
    const ctl = w.chats.c1.controller;
    const p = w.cancel();
    assert.strictEqual(w.texts['status-text-c1'].textContent, 'Stopping…', `${name}: the wait is shown`);
    assert.deepStrictEqual(w.aborts, [], `${name}: nothing is cut while waiting`);
    await p;
    assert.deepStrictEqual(w.aborts, [], `${name}: the stream was not aborted`);
    assert.strictEqual(w.chats.c1.controller, ctl, `${name}: still attached`);
    assert.deepStrictEqual(w.calls, [], `${name}: not drawn idle`);
    assert.deepStrictEqual(w.toasts, [words], name);
    assert.strictEqual(w.texts['status-text-c1'].textContent, 'Processing...', `${name}: the working line is back`);
    assert.ok(!w.chats.c1.stopPending, `${name}: a new press is possible`);
  }
  // stopped:true for the turn that owns the stream: aborted, drawn idle, cleaned up
  const good = desktopWorld({ run: { turnId: 'T1', own: true, origin: { kind: 'user' } }, stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  await good.cancel();
  assert.deepStrictEqual(good.aborts, ['abort']); assert.strictEqual(good.chats.c1.controller, null);
  assert.deepStrictEqual(good.calls, [['status', 'c1', 'idle']]);
  // stopped:true, but the stream it belonged to was replaced meanwhile (a new send): that new stream is not cut
  const swapped = desktopWorld({ run: { turnId: 'T1', own: true, origin: { kind: 'user' } }, stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const fresh = { abort() { swapped.aborts.push('fresh'); } };
  swapped.ctx.fetch = async () => { swapped.chats.c1.controller = fresh; return okBody({ ok: true, stopped: true, turnId: 'T1' }); };
  await swapped.cancel();
  assert.deepStrictEqual(swapped.aborts, []); assert.strictEqual(swapped.chats.c1.controller, fresh);
  // a second press while the first waits does nothing
  const twice = desktopWorld({ run: { turnId: 'T1', own: true, origin: { kind: 'user' } }, stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p1 = twice.cancel(); await twice.cancel(); await p1;
  assert.strictEqual(twice.requests.filter((r) => r[0] === 'POST').length, 1);
});

test('computer: a question left open (over 24 h included) keeps the turn id it opened with', async () => {
  const w = desktopWorld({ stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }), chat: { controller: null } });
  delete w.chats.c1.controller;
  const p = w.press();
  await tick();
  w.busyRun.helper = { turnId: 'T2', own: false, origin: {} };   // the next turn arrives while the question is open
  w.answer(true);
  await p;
  assert.deepStrictEqual(w.requests, [['POST', '/api/chat/stop', { agent: 'helper', turnId: 'T1' }]], 'the turn the question was about, not the one running now');
});

test('computer: only a body with stopped === true is a stop for a hub turn; cut-off, unparsable, non-200 and stopped:false leave the busy state alone', async () => {
  const cases = [
    ['cut-off body', CUT, 'Could not stop that task.'],
    ['non-200', { ok: false, status: 502, json: async () => ({ ok: true, stopped: true, turnId: 'T1' }) }, 'Could not stop that task.'],
    ['old hub: { ok: true } only', okBody({ ok: true }), 'Could not stop that task.'],
    ['already finished', okBody(ENDED), 'That reply had already finished.'],
  ];
  for (const [name, reply, words] of cases) {
    const w = desktopWorld({ stopReply: reply, chat: { controller: null } }); delete w.chats.c1.controller;
    const p = w.press(); await tick(); w.answer(true); await p;
    assert.deepStrictEqual(w.calls, [], `${name}: nothing cleared`);
    assert.deepStrictEqual(w.toasts, [words], name);
  }
  const good = desktopWorld({ stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) }); delete good.chats.c1.controller;
  const p = good.press(); await tick(); good.answer(true); await p;
  assert.deepStrictEqual(good.calls, [['status', 'c1', 'idle']], 'a real stop of the turn still shown clears it');
});

test('computer: a late answer never clears the busy state of the next turn', async () => {
  const w = desktopWorld({ stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) }); delete w.chats.c1.controller;
  const p = w.press(); await tick();
  w.answer(true);
  w.busyRun.helper = { turnId: 'T2', own: false, origin: {} };   // the reply lands after the next turn began on this page
  await p;
  assert.deepStrictEqual(w.calls, [], 'T1\'s answer does not clear T2');
  const n = desktopWorld({ stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) }); delete n.chats.c1.controller;
  const q = n.press(); await tick(); n.answer(true); delete n.busyRun.helper; await q;
  assert.deepStrictEqual(n.calls, []);
});

// ── the phone ──
function phoneWorld({ api, status, own = null, o = { turnId: 'T1', hub: true, prog: false, origin: { kind: 'hand_off', from: 'sam', label: 'Hand-off from Sam: Weekly plan' } }, open = ['T1'] } = {}) {
  const sent = []; const toasts = []; const lives = []; const paints = []; const aborts = [];
  const turnOrigins = o ? { forge: o } : {};
  const openTurns = { forge: open };
  const streams = new Map(); const reattaches = new Map(); const stopped = [];
  const stream = { controller: { abort() { aborts.push('abort'); } } };
  if (own === 'stream') streams.set('forge', stream);
  const ra = { agent: 'forge' };
  if (own === 'reattach') reattaches.set('forge', ra);
  let release;
  const reply = (r) => (typeof r === 'function' ? r() : r);
  const ctx = vm.createContext({ current: 'forge', turnOrigins, openTurns, live: {}, stopFetched: {}, stopping: new Set(), streams, reattaches, AbortSignal, voiceStopPlayback() {},
    ownTurnFor: (a) => streams.has(a) || reattaches.has(a), isBusy: () => true, chatViewTaskTitle: () => 'Weekly plan', displayName: (n) => n,
    currentTurnOrigin: (a) => turnOrigins[a] || null, confirm: () => true, confirmCard: () => true,
    api: async (url, opts) => { if (url === '/api/agents/status') { sent.push(['GET', url]); return reply(status); } sent.push(['POST', url, JSON.parse(opts.body)]); return reply(api); },
    finishReattach: (r, text) => stopped.push(['reattach-finished', text]),
    toast: (t) => toasts.push(t), setLive: (a, patch) => lives.push([a, patch]), paintStatus: () => paints.push('s'), paintChatStatus: () => paints.push('c'),
    stopTaskAsk: () => new Promise((r) => { release = r; }) });
  vm.runInContext([fn(mob, 'stopTargetFor'), fn(mob, 'shownTurnId'), fn(mob, 'stopAnswerOwnsRun'), fn(mob, 'runningTurnIdOf', { optional: true }),
    fn(mob, 'stopTurn'), fn(mob, 'stopOwnTurn'), fn(mob, 'stopReattach'), fn(mob, 'stopRemoteRun'), fn(mob, 'stopRemoteTurn'), fn(mob, 'busyStopPress')].join('\n'), ctx);
  return { sent, toasts, lives, paints, aborts, stopped, streams, stream, turnOrigins, openTurns, ctx, press: () => vm.runInContext('busyStopPress(null)', ctx), answer: (v) => release(v) };
}

test('phone: every Stop request is { agent, turnId } (no age figure); a page with no turn id sends no stop, fetches the current turn and says to press again', async () => {
  const w = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  await vm.runInContext('stopTurn("forge")', w.ctx);
  assert.deepStrictEqual(w.sent, [['POST', '/api/chat/stop', { agent: 'forge', turnId: 'T1' }]]);
  // a turn this page opened (no origin noted): the id is the newest open turn's
  const o = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T9' }), o: null, open: ['T8', 'T9'] });
  await vm.runInContext('stopTurn("forge")', o.ctx);
  assert.deepStrictEqual(o.sent, [['POST', '/api/chat/stop', { agent: 'forge', turnId: 'T9' }]]);
  // no id at all
  const n = phoneWorld({ o: null, open: [], status: okBody({ agents: { forge: { busy: true, turnId: 'T5' } } }), api: okBody({ ok: true, stopped: true, turnId: 'T5' }) });
  const first = await vm.runInContext('stopTurn("forge")', n.ctx);
  assert.deepStrictEqual(n.sent, [['GET', '/api/agents/status']]);
  assert.strictEqual(first.message, 'Press Stop again to stop this reply.');
  await vm.runInContext('stopTurn("forge")', n.ctx);
  assert.deepStrictEqual(n.sent[1], ['POST', '/api/chat/stop', { agent: 'forge', turnId: 'T5' }]);
  const idle = phoneWorld({ o: null, open: [], status: okBody({ agents: { forge: { busy: false } } }) });
  assert.strictEqual((await vm.runInContext('stopTurn("forge")', idle.ctx)).message, 'That reply had already finished.');
});

test('phone: the person\'s own reply stays attached while the stop is unanswered (Stopping…); a failed or refused stop keeps the stream and says why; stopped:true for its turn aborts it', async () => {
  const cases = [
    ['network error', () => { throw new Error('offline'); }, 'forge could not be stopped'],
    ['non-200', { ok: false, status: 500, json: async () => ({ ok: true, stopped: true, turnId: 'T1' }) }, 'forge could not be stopped'],
    ['cut-off body', CUT, 'forge could not be stopped'],
    ['old hub { ok: true }', okBody({ ok: true }), 'forge could not be stopped'],
    ['stopped:false', okBody(ENDED), 'That reply had already finished.'],
    ['stopped:true for another turn', okBody({ ok: true, stopped: true, turnId: 'T2' }), 'forge could not be stopped'],
  ];
  for (const [name, reply, words] of cases) {
    const w = phoneWorld({ own: 'stream', api: reply });
    const p = vm.runInContext('stopOwnTurn("forge")', w.ctx);
    assert.ok(vm.runInContext('stopping.has("forge")', w.ctx), `${name}: Stopping… is on while waiting`);
    assert.deepStrictEqual(w.aborts, [], `${name}: nothing is cut while waiting`);
    await p;
    assert.deepStrictEqual(w.aborts, [], `${name}: the stream was not aborted`);
    assert.strictEqual(w.streams.get('forge'), w.stream, `${name}: still attached`);
    assert.deepStrictEqual(w.toasts, [words], name);
    assert.ok(!vm.runInContext('stopping.has("forge")', w.ctx), `${name}: a new press is possible`);
  }
  const good = phoneWorld({ own: 'stream', api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  await vm.runInContext('stopOwnTurn("forge")', good.ctx);
  assert.deepStrictEqual(good.aborts, ['abort']);
  // the stream it belonged to was replaced while waiting: the new one is not cut
  const swapped = phoneWorld({ own: 'stream', api: () => { swapped.streams.set('forge', { controller: { abort() { swapped.aborts.push('fresh'); } } }); return okBody({ ok: true, stopped: true, turnId: 'T1' }); } });
  await vm.runInContext('stopOwnTurn("forge")', swapped.ctx);
  assert.deepStrictEqual(swapped.aborts, []);
  // a re-attached reply (no stream of its own): finished only after stopped:true
  const bad = phoneWorld({ own: 'reattach', api: CUT });
  await vm.runInContext('stopOwnTurn("forge")', bad.ctx);
  assert.deepStrictEqual(bad.stopped, []);
  const ok = phoneWorld({ own: 'reattach', api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  await vm.runInContext('stopOwnTurn("forge")', ok.ctx);
  assert.strictEqual(ok.stopped.length, 1);
});

test('phone: the question opened for the turn keeps its turn id over 24 h', async () => {
  const w = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p = w.press(); await tick();
  w.turnOrigins.forge = { turnId: 'T2', hub: true, origin: {} }; w.openTurns.forge = ['T2'];   // the next turn starts meanwhile
  w.answer(true); await p;
  assert.deepStrictEqual(w.sent, [['POST', '/api/chat/stop', { agent: 'forge', turnId: 'T1' }]]);
  // the header's Stop (the in-page question, confirmCard) captures the turn as the question opens too
  const h = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  h.ctx.confirmCard = () => { h.turnOrigins.forge = { turnId: 'T2', hub: true, origin: {} }; h.openTurns.forge = ['T2']; return true; };
  await vm.runInContext('stopRemoteTurn()', h.ctx);
  assert.deepStrictEqual(h.sent, [['POST', '/api/chat/stop', { agent: 'forge', turnId: 'T1' }]]);
});

test('phone: a cut-off or unparsable reply body, a non-200 and stopped:false never read as a stop for a hub turn (busy state untouched, a plain sentence)', async () => {
  const cases = [
    ['cut-off body', CUT, 'forge could not be stopped'],
    ['non-200', { ok: false, status: 500, json: async () => ({ ok: true, stopped: true, turnId: 'T1' }) }, 'forge could not be stopped'],
    ['old hub { ok: true }', okBody({ ok: true }), 'forge could not be stopped'],
    ['network down', () => { throw new Error('offline'); }, 'forge could not be stopped'],
    ['already finished', okBody(ENDED), 'That reply had already finished.'],
  ];
  for (const [name, reply, words] of cases) {
    const w = phoneWorld({ api: reply });
    const p = w.press(); await tick(); w.answer(true); await p;
    assert.deepStrictEqual(w.lives, [], `${name}: busy state left alone`);
    assert.deepStrictEqual(w.toasts, [words], name);
  }
  const good = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p = good.press(); await tick(); good.answer(true); await p;
  assert.deepStrictEqual(good.toasts, ['forge stopped']);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(good.lives)), [['forge', { busy: false }]]);
});

test('phone: a late answer never clears the busy state of the next turn', async () => {
  const w = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p = w.press(); await tick();
  w.answer(true);
  w.turnOrigins.forge = { turnId: 'T2', hub: true, origin: {} }; w.openTurns.forge = ['T2'];   // T2 starts before the answer is read
  await p;
  assert.deepStrictEqual(w.lives, [], 'T1\'s answer does not clear T2');
  assert.deepStrictEqual(w.paints, []);
});

test('phone: the person\'s own reply ends before its stop answer arrives: the hub\'s line is kept, but no error claim (the stream is gone, nothing is aborted)', async () => {
  const w = phoneWorld({ own: 'stream', api: (url, opts) => {
    // the reply ends while the stop is in flight: the stream is torn down (streams.delete in sendMessage's finally, mobile.js ~16042)
    w.streams.delete('forge');
    return okBody(ENDED);
  } });
  await vm.runInContext('stopOwnTurn("forge")', w.ctx);
  assert.deepStrictEqual(w.aborts, [], 'nothing is aborted: the stream is already gone');
  assert.strictEqual(w.streams.get('forge'), undefined);
  assert.deepStrictEqual(w.toasts, ['That reply had already finished.'], 'the hub\'s plain line, never an error claim');
  // a real failure is still an error claim while the stream is still attached
  const f = phoneWorld({ own: 'stream', api: () => { throw new Error('offline'); } });
  await vm.runInContext('stopOwnTurn("forge")', f.ctx);
  assert.deepStrictEqual(f.aborts, []);
  assert.deepStrictEqual(f.toasts, ['forge could not be stopped'], 'a network failure while attached is still an error');
  // the reply ended AND the answer is lost: the stream is gone, nothing to stop and nothing wrong to report
  const g = phoneWorld({ own: 'stream', api: () => { g.streams.delete('forge'); throw new Error('offline'); } });
  await vm.runInContext('stopOwnTurn("forge")', g.ctx);
  assert.deepStrictEqual(g.toasts, [], 'a stream that ended before the (failed) answer is not an error');
});

test('phone: a hub turn that ends before its stop answer arrives (stopped:false, reason ended): no error claim while the page no longer shows it running; the hub\'s plain line while it still does', async () => {
  const gone = phoneWorld({ api: () => { gone.ctx.isBusy = () => false; return okBody(ENDED); } });   // the turn ends (and its end is painted) while the stop is in flight
  const p = gone.press(); await tick(); gone.answer(true); await p;
  assert.deepStrictEqual(gone.toasts, [], 'no toast: the reply had finished on its own');
  assert.deepStrictEqual(gone.lives, []);
  const still = phoneWorld({ api: okBody(ENDED) });   // the page still shows it running
  const q = still.press(); await tick(); still.answer(true); await q;
  assert.deepStrictEqual(still.toasts, ['That reply had already finished.'], 'the same plain words, not "could not be stopped"');
  const net = phoneWorld({ api: () => { throw new Error('offline'); } });   // a real failure while still shown running
  const r = net.press(); await tick(); net.answer(true); await r;
  assert.deepStrictEqual(net.toasts, ['forge could not be stopped'], 'a network failure is still an error');
});

test('Simple (computer): a hub turn that ends before its stop answer arrives is not an error; while it is still shown running the hub\'s plain line is shown; a network failure is still an error', async () => {
  const gone = desktopWorld({ stopReply: okBody(ENDED), chat: { controller: null } });   // a hub turn: no stream of this page
  const p = gone.press(); await tick(); gone.answer(true); delete gone.busyRun.helper; await p;
  assert.deepStrictEqual(gone.toasts, [], 'no toast: the reply had finished on its own');
  assert.deepStrictEqual(gone.calls, []);
  const still = desktopWorld({ stopReply: okBody(ENDED), chat: { controller: null } });
  const q = still.press(); await tick(); still.answer(true); await q;
  assert.deepStrictEqual(still.toasts, ['That reply had already finished.']);
  const net = desktopWorld({ stopReply: () => { throw new Error('offline'); }, chat: { controller: null } });
  const r = net.press(); await tick(); net.answer(true); await r;
  assert.deepStrictEqual(net.toasts, ['Could not stop that task.'], 'a network failure while shown running is still an error');
});

test('Simple\'s busy card and the header Stop go through the same helpers on both pages (one place sends /api/chat/stop each)', () => {
  assert.strictEqual((app.match(/fetch\('\/api\/chat\/stop'/g) || []).length, 1, 'one place sends it on the computer');
  assert.strictEqual((mob.match(/api\('\/api\/chat\/stop'/g) || []).length, 1, 'one place sends it on the phone');
  assert.match(fn(mob, 'stopRemoteRun'), /stopTurn\(agent, target \|\| stopTargetFor\(agent\)\)/);
  assert.match(fn(mob, 'busyStopPress'), /stopRemoteRun\(agent, target\)/);
});

// ── Pause (Escape / the Pause button) is a Stop that keeps the partial reply: it pauses only after stopped:true ──
function pauseWorld(opts) {
  const w = desktopWorld(opts);
  vm.runInContext([fn(app, 'pauseRequest'), fn(app, 'pauseLocal')].join('\n'), w.ctx);
  w.ctx.setStatus = (id, st, text) => { w.calls.push(['status', id, st, text]); w.chats.c1.status = st; };
  w.pause = () => vm.runInContext('pauseRequest("c1")', w.ctx);
  return w;
}
const OWN = { turnId: 'T1', own: true, origin: { kind: 'user' } };

test('computer: Escape / Pause with no turn id sends NO stop, keeps the stream attached, is not paused, and says to press again', async () => {
  const w = pauseWorld({ run: null, statusReply: okBody({ agents: { helper: { busy: true, turnId: 'T7' } } }), stopReply: okBody({ ok: true, stopped: true, turnId: 'T7' }) });
  const ctl = w.chats.c1.controller;
  await w.pause();
  assert.deepStrictEqual(w.requests, [['GET', '/api/agents/status']], 'no /api/chat/stop without an id');
  assert.deepStrictEqual(w.aborts, [], 'stream not aborted'); assert.strictEqual(w.chats.c1.controller, ctl);
  assert.ok(!w.chats.c1.paused, 'not paused'); assert.deepStrictEqual(w.calls, [], 'no Paused state drawn');
  assert.deepStrictEqual(w.toasts, ['Press Stop again to stop this reply.']);
  assert.strictEqual(w.texts['status-text-c1'].textContent, 'Processing...');
  // the next press carries the fetched id and pauses
  await w.pause();
  assert.deepStrictEqual(w.requests[1], ['POST', '/api/chat/stop', { agent: 'helper', turnId: 'T7' }]);
  assert.deepStrictEqual(w.aborts, ['abort'], 'the second press named T7 and the hub said stopped:true for T7: now it pauses'); assert.strictEqual(w.chats.c1.paused, true);
});

test('computer: Pause with stopped:false, a failed POST, a cut body or another turn\'s answer leaves the stream attached and the page not paused', async () => {
  const cases = [
    ['stopped:false', okBody(ENDED), 'That reply had already finished.'],
    ['network error', () => { throw new Error('offline'); }, 'Could not stop that reply. Try again.'],
    ['non-200', { ok: false, status: 502, json: async () => ({ ok: true, stopped: true, turnId: 'T1' }) }, 'Could not stop that reply. Try again.'],
    ['cut-off body', CUT, 'Could not stop that reply. Try again.'],
    ['stopped:true for another turn', okBody({ ok: true, stopped: true, turnId: 'T2' }), 'Could not stop that reply. Try again.'],
  ];
  for (const [name, reply, words] of cases) {
    const w = pauseWorld({ run: OWN, stopReply: reply });
    const ctl = w.chats.c1.controller;
    const p = w.pause();
    assert.strictEqual(w.texts['status-text-c1'].textContent, 'Stopping…', `${name}: the wait is shown`);
    await p;
    assert.deepStrictEqual(w.aborts, [], `${name}: not aborted`); assert.strictEqual(w.chats.c1.controller, ctl, `${name}: attached`);
    assert.ok(!w.chats.c1.paused, `${name}: not paused`); assert.deepStrictEqual(w.calls, [], `${name}: no Paused drawn`);
    assert.deepStrictEqual(w.toasts, [words], name);
    assert.strictEqual(w.texts['status-text-c1'].textContent, 'Processing...'); assert.ok(!w.chats.c1.stopPending);
  }
});

test('computer: Pause with stopped:true for the owning turn aborts the stream and shows Paused; a replaced stream is not cut; a second press while waiting does nothing', async () => {
  const w = pauseWorld({ run: OWN, stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  await w.pause();
  assert.deepStrictEqual(w.aborts, ['abort']); assert.strictEqual(w.chats.c1.controller, null); assert.strictEqual(w.chats.c1.paused, true);
  assert.deepStrictEqual(w.calls, [['status', 'c1', 'paused', 'Paused — type your input and press Send to continue']]);
  assert.deepStrictEqual(w.requests, [['POST', '/api/chat/stop', { agent: 'helper', turnId: 'T1' }]]);
  const swapped = pauseWorld({ run: OWN, stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const fresh = { abort() { swapped.aborts.push('fresh'); } };
  swapped.ctx.fetch = async () => { swapped.chats.c1.controller = fresh; return okBody({ ok: true, stopped: true, turnId: 'T1' }); };
  await swapped.pause();
  assert.deepStrictEqual(swapped.aborts, []); assert.strictEqual(swapped.chats.c1.controller, fresh); assert.ok(!swapped.chats.c1.paused);
  const twice = pauseWorld({ run: OWN, stopReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p1 = twice.pause(); await twice.pause(); await p1;
  assert.strictEqual(twice.requests.filter((r) => r[0] === 'POST').length, 1);
});

test('computer: group Stop sets chat.cancelled synchronously, so the group loop will not start the next agent even if A\'s stream ends before A\'s stop answer arrives', async () => {
  const toasts = []; const calls = []; const aborts = [];
  const ctlA = { abort() { aborts.push('A'); } };
  const chats = { g1: { id: 'g1', status: 'thinking', controllers: { alpha: ctlA } } };
  const ctx = vm.createContext({ chats, AbortSignal,
    document: { getElementById: () => null },
    fetch: async () => new Promise(() => {}),   // A\'s stop answer never resolves while this test runs
    hubToast: (t) => toasts.push(t), setStatus: (id, st) => { calls.push(['status', id, st]); },
    updateThinkingPanel() {}, cleanupWorkerTabs() {}, setAgentStatus() {},
    stopTargetFor: (a) => ({ turnId: `T-${a}` }), stopAgentTurn: async () => ({ ok: true, stopped: false, reason: 'ended', message: 'That reply had already finished.' }) });
  vm.runInContext([fn(app, 'cancelGroupRequest')].join('\n'), ctx);
  vm.runInContext('cancelGroupRequest("g1")', ctx);   // the stop answer never resolves while this test runs
  // the person pressed Stop: the flag is set before any await, so a loop checking chat.cancelled right now (before starting the next agent) sees true
  assert.strictEqual(chats.g1.cancelled, true, 'chat.cancelled is true immediately, before the stop answer is awaited');
  // A\'s stream ends before its stop answer: getAgentResponse deletes A\'s controller (app.js ~17611), so A\'s answer can no longer cut a stream
  delete chats.g1.controllers.alpha;
  // the group loop\'s next-step check (app.js ~17458) still sees the cancelled flag
  assert.strictEqual(vm.runInContext('chats.g1.cancelled', ctx), true, 'chat.cancelled is still true when the group loop runs its next-step check');
  assert.deepStrictEqual(aborts, [], 'A\'s stream is not aborted');
  assert.deepStrictEqual(toasts, [], 'nothing reported while the answer is pending');
});

// ── a group Stop whose reply had already finished: the hub's 'ended' answer (or a stream that ended before the answer) is
// finished, not a failure; the group is drawn idle when every agent was stopped or had already finished ──
function groupWorld({ answers = {}, preAnswer } = {}) {
  const toasts = []; const calls = []; const aborts = [];
  const ctl = (a) => ({ abort() { aborts.push(a); } });
  const chats = { g1: { id: 'g1', status: 'thinking', controllers: { alpha: ctl('alpha'), beta: ctl('beta') } } };
  const hubOf = (a) => answers[a] !== undefined ? answers[a] : okBody({ ok: true, stopped: true, turnId: `T-${a}` });
  // the page's stop helper (app.js stopAgentTurn) reads the hub's body and answers in its own shape: { stopped: true, turnId }
  // or { stopped: false, reason?, message? / failed } — `preAnswer` runs just before each answer lands, so a test can end A's
  // stream (getAgentResponse deletes its controller, app.js ~17693) while A's answer is still on its way
  const ctx = vm.createContext({ chats, AbortSignal,
    document: { getElementById: () => null },
    hubToast: (t) => toasts.push(t), setStatus: (id, st) => { calls.push(['status', id, st]); },
    updateThinkingPanel() {}, cleanupWorkerTabs() {}, setAgentStatus() {},
    stopTargetFor: (a) => ({ agent: a, turnId: `T-${a}` }),
    stopAgentTurn: async (a) => {
      if (preAnswer) preAnswer(a);
      let r; try { r = await (typeof hubOf(a) === 'function' ? hubOf(a)() : hubOf(a)); } catch { return { stopped: false, failed: true }; }
      let d = null; try { d = r && r.ok ? await r.json() : null; } catch {}
      if (d && d.stopped === true) return { stopped: true, turnId: typeof d.turnId === 'string' ? d.turnId : null };
      return { stopped: false, ...(d && typeof d.reason === 'string' && d.reason ? { reason: d.reason } : {}),
        ...(d && typeof d.message === 'string' && d.message ? { message: d.message } : { failed: true }) };
    } });
  vm.runInContext([fn(app, 'cancelGroupRequest')].join('\n'), ctx);
  return { ctx, chats, toasts, calls, aborts, run: () => vm.runInContext('cancelGroupRequest("g1")', ctx) };
}

test('computer: a group Stop whose agent had a stream that ended before its stopped:true answer arrives: no error toast, nothing aborted, and the group is drawn idle when every agent was stopped or already finished', async () => {
  // A's stream ends (getAgentResponse deletes its controller, app.js ~17693) while A's stopped:true answer is still on its way
  const w = groupWorld({ preAnswer: (a) => { if (a === 'alpha') delete w.chats.g1.controllers.alpha; } });
  await w.run();
  assert.deepStrictEqual(w.toasts, [], 'a reply that ended before its answer is not an error');
  assert.deepStrictEqual(w.aborts, ['beta'], 'only B is cut (its own stopped:true); A has no stream left to cut');
  assert.deepStrictEqual(Object.keys(w.chats.g1.controllers), [], 'both controllers are gone after the group is drawn idle');
  assert.deepStrictEqual(w.calls, [['status', 'g1', 'idle']], 'every agent was stopped or had already finished: the group is drawn idle as for a full stop');
  assert.strictEqual(w.chats.g1.cancelled, true);
});

test('computer: a group Stop answered stopped:false with reason \'ended\' (or the same words) is finished, not failed: no error toast, the group is drawn idle when every agent was stopped or already finished', async () => {
  const END_ANSWERS = [
    ['reason ended', okBody({ ok: true, stopped: false, reason: 'ended', message: 'That reply had already finished.' })],
    ['the words, no reason', okBody({ ok: true, stopped: false, message: 'That reply had already finished.' })],
  ];
  for (const [name, reply] of END_ANSWERS) {
    const w = groupWorld({ answers: { alpha: reply } });   // beta stops for real
    await w.run();
    assert.deepStrictEqual(w.toasts, [], `${name}: counted as finished`);
    assert.deepStrictEqual(w.aborts, ['beta'], 'B was stopped for real; A\'s controller was not cut by the \'ended\' answer');
    assert.deepStrictEqual(w.calls, [['status', 'g1', 'idle']], 'every agent was stopped or had already finished');
    assert.strictEqual(w.chats.g1.cancelled, true);
  }
  // a mixed group: A finished, B really refused (a different turn of B runs now) -> the one real failure is still toasted
  const mix = groupWorld({ answers: {
    alpha: okBody({ ok: true, stopped: false, reason: 'ended', message: 'That reply had already finished.' }),
    beta: okBody({ ok: true, stopped: false, reason: 'other-turn', message: 'That reply had already finished.' }) } });
  await mix.run();
  assert.deepStrictEqual(mix.toasts, ['That reply had already finished.'], 'the real refusal (a different turn of B runs now) is still reported');
  assert.deepStrictEqual(mix.aborts, [], 'nothing cut');
  assert.deepStrictEqual(mix.calls, [], 'not drawn idle while B\'s stop is refused');
});

test('computer: a group Stop with a real failure for an agent whose stream is still attached still toasts \'Could not stop that reply. Try again.\' and leaves the group not idle', async () => {
  const fail = groupWorld({ answers: { alpha: { ok: false, status: 502, json: async () => ({}) } } });
  await fail.run();
  assert.deepStrictEqual(fail.toasts, ['Could not stop that reply. Try again.'], 'a real failure (non-200) is still an error');
  assert.deepStrictEqual(fail.aborts, ['beta'], 'B was stopped; A stays attached');
  assert.ok(fail.chats.g1.controllers.alpha, 'A\'s stream is still attached');
  assert.deepStrictEqual(fail.calls, [], 'not drawn idle');
  const net = groupWorld({ answers: { alpha: () => { throw new Error('offline'); } } });
  await net.run();
  assert.deepStrictEqual(net.toasts, ['Could not stop that reply. Try again.'], 'a network failure is still an error');
  assert.deepStrictEqual(net.aborts, ['beta']);
});

test('computer: no caller of the stop helpers aborts or draws idle/paused without the stopped:true answer (source pins)', () => {
  for (const name of ['pauseRequest', 'cancelRequest', 'cancelGroupRequest']) {
    const src = fn(app, name);
    assert.match(src, /await stopAgentTurn\(|await Promise\.all\(agents\.map\(a => stopAgentTurn\(/, `${name} awaits the stop`);
    assert.ok(src.indexOf('stopAgentTurn(') < src.indexOf('.abort()') || !src.includes('.abort()'), `${name}: nothing is aborted before the answer`);
  }
  assert.doesNotMatch(fn(app, 'pauseRequest'), /^\s*stopAgentTurn\(/m, 'no fire-and-forget stop in Pause');
  assert.match(fn(app, 'stopOrchestration'), /await Promise\.all\(/);
  assert.match(app, /if \(chats\[p\]\.isGroup\) cancelGroupRequest\(p\); else cancelRequest\(p\);/);
});
