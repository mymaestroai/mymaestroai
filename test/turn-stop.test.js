'use strict';
// A Stop pressed for one reply never ends a later one. Every Stop request (computer, phone, Simple on both) names the turn the page saw
// (turnId from turn_start) and a fallback age, minAgeMs = how long that turn had run on the page's own clock when the request was SENT.
// The hub (stopAgentTurn behind POST /api/chat/stop) stops only that exact turn; a turn that already ended or a different one answers
// { ok: true, stopped: false, reason, message } and stops nothing; without an id the running turn stops only when its age on the hub when
// the request ARRIVES is at least minAgeMs. A page reads success from the BODY (stopped === true), and clears its busy state only for
// the turn it still shows as running. Page functions are cut out of app.js / mobile.js and run with stubs.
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

test('hub: without an id the running turn stops only when its age on the hub, when the request ARRIVES, is at least minAgeMs (transit only adds to it); a turn that began during transit is never stopped', async () => {
  const t = await startTurn(AG[1]);
  const started = Date.parse(turnRegistry.get(AG[1]).startedAt);
  // the page saw the turn running for 30 s when it sent; the request took 80 ms: the turn is 30.08 s old on arrival -> stopped
  const ok = sdkChat.stopAgentTurn(AG[1], { minAgeMs: 30000, now: started + 30080 });
  assert.strictEqual(ok.stopped, true); assert.strictEqual(ok.turnId, t.id);
  await t.run;
  // the same request arrives after the first turn ended and a NEW turn began 40 ms before arrival (during transit): younger than the page's 30 s -> nothing stopped
  const t2 = await startTurn(AG[1]);
  const started2 = Date.parse(turnRegistry.get(AG[1]).startedAt);
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[1], { minAgeMs: 30000, now: started2 + 40 }), OTHER);
  assert.ok(!t2.signal.aborted, 'a turn that began after the press is never stopped by it');
  // no cap on the figure: a question open for more than 24 h still guards (a turn 25 h old stops for 25 h, a younger one does not)
  const DAY = 24 * 3600 * 1000;
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[1], { minAgeMs: 25 * 3600 * 1000, now: started2 + 25 * 3600 * 1000 - 1 }), OTHER);
  assert.strictEqual(sdkChat.stopAgentTurn(AG[1], { minAgeMs: 25 * 3600 * 1000, now: started2 + 25 * 3600 * 1000 }).stopped, true, `over ${DAY} ms: still compared, never dropped`);
  await t2.run;
  // an id wins over the age; a turn that ended answers 'ended'
  assert.deepStrictEqual(sdkChat.stopAgentTurn(AG[1], { minAgeMs: 10 }), ENDED);
  // a figure that is not a number is no guard at all (today's behaviour), never a stop-by-agent hidden behind a bad value
  const t3 = await startTurn(AG[1]);
  assert.strictEqual(sdkChat.stopAgentTurn(AG[1], { minAgeMs: 'soon' }).stopped, true);
  await t3.run;
});

test('hub: POST /api/chat/stop hands turnId and minAgeMs to stopAgentTurn', () => {
  const at = server.indexOf("pathname === '/api/chat/stop'");
  assert.ok(at > 0);
  const block = server.slice(at, at + 900);
  assert.match(block, /stopAgentTurn\(String\(body\?\.agent \|\| ''\), \{/);
  assert.match(block, /body\.turnId/); assert.match(block, /body\.minAgeMs/);
});

// ── the computer page ──
function desktopWorld({ fetchReply, run = { turnId: 'T1', seenMono: 0, own: false, origin: { kind: 'hand_off', from: 'sam', label: 'Hand-off from Sam: Weekly plan' } }, seenFallback = null } = {}) {
  const clock = { t: 1000 };
  const sent = []; const toasts = []; const locals = []; const requests = [];
  const chats = { c1: { id: 'c1', agent: 'helper' } };
  const busyRun = { helper: run };
  const agentStatus = seenFallback === null ? {} : { helper: { busy: true, seenMono: seenFallback } };
  let release;
  const ctx = vm.createContext({ chats, busyRun, agentStatus, monoNow: () => clock.t, voiceStopPlayback() {}, chatViewTaskTitle: () => 'Weekly plan',
    fetch: async (url, opts) => { sent.push(JSON.parse(opts.body)); return typeof fetchReply === 'function' ? fetchReply() : fetchReply; },
    hubToast: (t) => toasts.push(t), cancelRequest: (id) => requests.push(id), cancelLocal: (id) => locals.push(id),
    simpleStopAsk: () => new Promise((r) => { release = r; }) });
  vm.runInContext([fn(app, 'stopTargetFor', { optional: true }), fn(app, 'stopRequestBody', { optional: true }), fn(app, 'stopAgentTurn'), fn(app, 'stopAnswerOwnsRun', { optional: true }),
    fn(app, 'simpleStopTurn'), fn(app, 'simpleStopPress')].join('\n'), ctx);
  return { clock, sent, toasts, locals, requests, busyRun, ctx, press: () => vm.runInContext('simpleStopPress("c1")', ctx), answer: (v) => release(v) };
}
const okBody = (o) => ({ ok: true, json: async () => o });

test('computer: every Stop request carries the turn id and minAgeMs = the turn\'s age on the page\'s clock at the moment of sending', async () => {
  const w = desktopWorld({ fetchReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  w.clock.t = 5000;
  const ans = await vm.runInContext('stopAgentTurn("helper")', w.ctx);   // the plain path (cancelRequest, Pause, the header Stop)
  assert.deepStrictEqual(w.sent, [{ agent: 'helper', turnId: 'T1', minAgeMs: 5000 }]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ans)), { stopped: true, turnId: 'T1' });
  // no turn_start seen, but the page saw the agent busy: only the age guard goes (no id)
  const u = desktopWorld({ fetchReply: okBody({ ok: true, stopped: true, turnId: 'X' }), run: null, seenFallback: 400 });
  delete u.busyRun.helper; u.clock.t = 2400;
  await vm.runInContext('stopAgentTurn("helper")', u.ctx);
  assert.deepStrictEqual(u.sent, [{ agent: 'helper', minAgeMs: 2000 }]);
  // the hub's cancel button, Pause and Stop all agents use the same function
  assert.match(fn(app, 'cancelRequest'), /stopAgentTurn\(chat\.agent\)/);
  assert.match(fn(app, 'pauseRequest'), /stopAgentTurn\(chat\.agent\)/);
});

test('computer: a question left open (over 24 h included) keeps the turn id it opened with, and minAgeMs is measured when the request is sent', async () => {
  const w = desktopWorld({ fetchReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p = w.press();
  await tick();
  w.busyRun.helper = { turnId: 'T2', seenMono: 90_000_000, own: false, origin: {} };   // the next turn arrives while the question is open
  w.clock.t = 1000 + 25 * 3600 * 1000;   // 25 h later
  w.answer(true);
  await p;
  assert.strictEqual(w.sent.length, 1);
  assert.strictEqual(w.sent[0].turnId, 'T1', 'the turn the question was about, not the one running now');
  assert.strictEqual(w.sent[0].minAgeMs, 1000 + 25 * 3600 * 1000, 'age at SEND time on the first-seen clock, no cap');
});

test('computer: only a body with stopped === true is a stop; cut-off, unparsable, non-200 and stopped:false leave the busy state alone', async () => {
  const cases = [
    ['cut-off body', { ok: true, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } }, 'Could not stop that task.'],
    ['non-200', { ok: false, status: 502, json: async () => ({ ok: true, stopped: true, turnId: 'T1' }) }, 'Could not stop that task.'],
    ['old hub: { ok: true } only', okBody({ ok: true }), 'Could not stop that task.'],
    ['already finished', okBody(ENDED), 'That reply had already finished.'],
  ];
  for (const [name, reply, words] of cases) {
    const w = desktopWorld({ fetchReply: reply });
    const p = w.press(); await tick(); w.answer(true); await p;
    assert.deepStrictEqual(w.locals, [], `${name}: nothing cleared`);
    assert.deepStrictEqual(w.toasts, [words], name);
  }
  const good = desktopWorld({ fetchReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p = good.press(); await tick(); good.answer(true); await p;
  assert.deepStrictEqual(good.locals, ['c1'], 'a real stop of the turn still shown clears it');
});

test('computer: a late answer never clears the busy state of the next turn', async () => {
  const w = desktopWorld({ fetchReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p = w.press(); await tick();
  w.answer(true);
  // the reply lands after the next turn began on this page
  w.busyRun.helper = { turnId: 'T2', seenMono: 999, own: false, origin: {} };
  await p;
  assert.deepStrictEqual(w.locals, [], 'T1\'s answer does not clear T2');
  assert.deepStrictEqual(w.requests, [], 'and a hub turn does not go through the unconditional cancelRequest');
  // the turn it names was over and this page shows none: left to turn_end
  const n = desktopWorld({ fetchReply: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const q = n.press(); await tick(); n.answer(true); delete n.busyRun.helper; await q;
  assert.deepStrictEqual(n.locals, []);
});

// ── the phone ──
function phoneWorld({ api, o = { turnId: 'T1', seenMono: 0, hub: true, prog: false, origin: { kind: 'hand_off', from: 'sam', label: 'Hand-off from Sam: Weekly plan' } }, open = ['T1'] } = {}) {
  const clock = { t: 1000 };
  const sent = []; const toasts = []; const lives = []; const paints = [];
  const turnOrigins = { forge: o };
  const openTurns = { forge: open };
  let release;
  const ctx = vm.createContext({ current: 'forge', clock, turnOrigins, openTurns, live: {}, monoNow: () => clock.t, voiceStopPlayback() {},
    ownTurnFor: () => false, stopOwnTurn() {}, isBusy: () => true, chatViewTaskTitle: () => 'Weekly plan', displayName: (n) => n,
    currentTurnOrigin: (a) => turnOrigins[a] || null, confirm: () => true,
    api: async (url, opts) => { sent.push(JSON.parse(opts.body)); return typeof api === 'function' ? api() : api; },
    toast: (t) => toasts.push(t), setLive: (a, patch) => lives.push([a, patch]), paintStatus: () => paints.push('s'), paintChatStatus: () => paints.push('c'),
    stopTaskAsk: () => new Promise((r) => { release = r; }) });
  vm.runInContext([fn(mob, 'stopTargetFor', { optional: true }), fn(mob, 'stopRequestBody', { optional: true }), fn(mob, 'shownTurnId', { optional: true }), fn(mob, 'stopAnswerOwnsRun', { optional: true }),
    fn(mob, 'stopTurn'), fn(mob, 'stopRemoteRun'), fn(mob, 'stopRemoteTurn'), fn(mob, 'busyStopPress')].join('\n'), ctx);
  return { clock, sent, toasts, lives, paints, turnOrigins, openTurns, ctx, press: () => vm.runInContext('busyStopPress(null)', ctx), answer: (v) => release(v) };
}

test('phone: every Stop request carries the turn id and minAgeMs measured when it is sent', async () => {
  const w = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  w.clock.t = 7000;
  await vm.runInContext('stopTurn("forge")', w.ctx);
  assert.deepStrictEqual(w.sent, [{ agent: 'forge', turnId: 'T1', minAgeMs: 7000 }]);
  // a turn this page opened (no origin noted): the id is the newest open turn's, no age
  const o = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T9' }), o: null, open: ['T8', 'T9'] });
  await vm.runInContext('stopTurn("forge")', o.ctx);
  assert.deepStrictEqual(o.sent, [{ agent: 'forge', turnId: 'T9' }]);
});

test('phone: the question opened for the turn keeps its turn id over 24 h; minAgeMs is computed at send time', async () => {
  const w = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  const p = w.press(); await tick();
  w.turnOrigins.forge = { turnId: 'T2', seenMono: 5, hub: true, origin: {} }; w.openTurns.forge = ['T2'];   // the next turn starts meanwhile
  w.clock.t = 1000 + 26 * 3600 * 1000;
  w.answer(true); await p;
  assert.strictEqual(w.sent.length, 1);
  assert.strictEqual(w.sent[0].turnId, 'T1');
  assert.strictEqual(w.sent[0].minAgeMs, 1000 + 26 * 3600 * 1000);
  // the header's Stop (window.confirm) captures the turn as the question opens too
  const h = phoneWorld({ api: okBody({ ok: true, stopped: true, turnId: 'T1' }) });
  h.ctx.confirm = () => { h.turnOrigins.forge = { turnId: 'T2', seenMono: 5, hub: true, origin: {} }; h.openTurns.forge = ['T2']; h.clock.t = 61000; return true; };
  await vm.runInContext('stopRemoteTurn()', h.ctx);
  assert.deepStrictEqual(h.sent, [{ agent: 'forge', turnId: 'T1', minAgeMs: 61000 }]);
});

test('phone: a cut-off or unparsable reply body, a non-200 and stopped:false never read as a stop (busy state untouched, a plain sentence)', async () => {
  const cases = [
    ['cut-off body', { ok: true, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } }, 'forge could not be stopped'],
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
  w.turnOrigins.forge = { turnId: 'T2', seenMono: 50, hub: true, origin: {} }; w.openTurns.forge = ['T2'];   // T2 starts before the answer is read
  await p;
  assert.deepStrictEqual(w.lives, [], 'T1\'s answer does not clear T2');
  assert.deepStrictEqual(w.paints, []);
});

test('Simple\'s busy card and the header Stop go through the same helpers on both pages (no direct fetch of /api/chat/stop elsewhere)', () => {
  assert.strictEqual((app.match(/\/api\/chat\/stop/g) || []).filter((_, i, a) => a.length).length >= 1, true);
  assert.strictEqual((app.match(/fetch\('\/api\/chat\/stop'/g) || []).length, 1, 'one place sends it on the computer');
  assert.strictEqual((mob.match(/api\('\/api\/chat\/stop'/g) || []).length, 1, 'one place sends it on the phone');
  assert.match(fn(mob, 'stopRemoteRun'), /stopTurn\(agent, target \|\| stopTargetFor\(agent\)\)/);
  assert.match(fn(mob, 'busyStopPress'), /stopRemoteRun\(agent, target\)/);
});
