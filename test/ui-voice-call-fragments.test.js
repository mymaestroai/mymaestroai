'use strict';
// A pause in the middle of a sentence no longer ends the turn in a voice call: an unfinished piece waits twice as long, and when it was sent anyway the
// next piece is joined to it (the fragment's turn is stopped, ONE message goes) instead of the fragment getting an answer of its own.
// Same harness as ui-voice-call-continue: fake clock, fake detector, send / interject / stopTurn recorded.
const { test } = require('node:test');
const assert = require('node:assert');
Object.assign(globalThis, require('../lib/ui-voice'), require('../lib/ui-voice-thinking'));   // the call file uses these helpers as globals, like the pages
const { voiceCreateCall } = require('../lib/ui-voice-call');

const tick = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

function harness(over, prefs) {
  const h = { t: 0, timers: [], nextId: 1, spoken: [], pend: [], sent: [], interjected: [], stops: 0, stopTurns: 0, stopIds: [], tokens: [], turnN: 0, running: false, heard: [], prefs: Object.assign({ continueWait: 3000 }, prefs) };
  h.setTimer = (fn, ms) => { const id = h.nextId++; h.timers.push({ id, at: h.t + ms, fn }); return id; };
  h.clearTimer = (id) => { h.timers = h.timers.filter(x => x.id !== id); };
  h.advance = async (ms) => {
    const end = h.t + ms;
    for (;;) {
      const due = h.timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      h.timers = h.timers.filter(x => x !== due); h.t = due.at; due.fn(); await tick();
    }
    h.t = end; await tick();
  };
  h.speak = (text) => new Promise((resolve) => { h.spoken.push(text); h.pend.push(resolve); });
  h.handlers = null;
  h.deps = {
    agent: 'a1', now: () => h.t, setTimer: h.setTimer, clearTimer: h.clearTimer, prefs: () => h.prefs,
    vad: { start: async (hd) => { h.handlers = hd; }, stop() {}, setPlaybackActive() {} },
    stt: async (audio) => audio.text, isTurnRunning: () => h.running,
    send: async (t, o) => { h.sent.push(t); h.tokens.push(o && o.token); h.running = true; h.call.onOwnTurn('turn-' + (++h.turnN), o && o.token); },   // the page learns the turn's id (the hub's turn_start of THIS send) and tells the controller with the send's token
    interject: async (t) => { h.interjected.push(t); },
    stop: () => { h.stops++; },
    stopTurn: async (id) => { h.stopTurns++; h.stopIds.push(id); h.running = false; return true; },
    speak: h.speak, cancelSpeech: () => { const r = h.pend.shift(); if (r) r(false); }, answerAsk() {},
    server: { start: async () => ({ callId: 'c1', held: [] }), heartbeat: async () => ({ held: [] }), mode: async () => {}, end: async () => ({ held: [] }), decide: async () => {} },
    ui: { state() {}, heard: (t) => h.heard.push(t), held() {}, toast() {}, summary() {}, level() {}, activity() {} },
  };
  Object.assign(h.deps, over || {});
  h.call = voiceCreateCall(h.deps);
  h.begin = () => h.handlers.onSpeechStart();
  h.end = async (text) => { h.handlers.onSpeechEnd({ text }); await tick(); };
  h.say = async (text) => { h.begin(); await h.end(text); };
  return h;
}
async function started(over, prefs) { const h = harness(over, prefs); assert.strictEqual(await h.call.start(), true); return h; }

const FRAGMENT = 'Hey Maestro, give me a...';
const FRAGMENT_PLAIN = 'Hey Maestro, give me a';
const LONG = 'I would like a short summary of the open tasks for this week, with the ones that are late listed first.';
const MERGED = FRAGMENT_PLAIN + ' ' + LONG;

test('real case A: a pause of 4 s after "give me a..." is waited out: ONE message, no ellipsis, no interjection', async () => {
  const h = await started();
  await h.say(FRAGMENT);
  await h.advance(4000);                          // longer than the old 3 s, shorter than the new 6 s
  assert.deepStrictEqual(h.sent, [], 'still waiting for the rest');
  await h.say(LONG);
  await h.advance(100);
  assert.deepStrictEqual(h.sent, [MERGED]);
  assert.deepStrictEqual(h.interjected, []);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.heard, [MERGED]);
});

test('real case B: the fragment was sent after the longer wait, the turn runs: it is stopped once and ONE merged message goes', async () => {
  const h = await started();
  await h.say(FRAGMENT);
  await h.advance(7000);
  assert.deepStrictEqual(h.sent, ['Hey Maestro, give me a...'], 'nothing came in 6 s: sent as it is');
  assert.strictEqual(h.running, true);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 1, 'the fragment\'s turn was stopped');
  assert.deepStrictEqual(h.sent, [FRAGMENT, MERGED]);
  assert.deepStrictEqual(h.interjected, []);
  assert.deepStrictEqual(h.spoken, [], 'nothing is said for the dropped fragment');
});

test('the merged message is the new fragment: a third piece completing it merges again', async () => {
  const h = await started();
  await h.say('Please look at the');
  await h.advance(7000);
  await h.say('report from last week and');
  await h.advance(7000);                          // the merged text still sounds unfinished: it waited, then went on its own
  assert.deepStrictEqual(h.sent, ['Please look at the', 'Please look at the report from last week and']);
  await h.say('tell me what changed.');
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 2);
  assert.deepStrictEqual(h.sent[2], 'Please look at the report from last week and tell me what changed.');
  assert.deepStrictEqual(h.interjected, []);
});

test('the agent already spoke (reply text came): today\'s interjection, no stop, no merge', async () => {
  const h = await started();
  await h.say(FRAGMENT);
  await h.advance(7000);
  h.call.onReplyText('Sure, one moment.', false);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.sent, [FRAGMENT]);
  assert.deepStrictEqual(h.interjected, [LONG]);
});

test('a finished first message ("Book the room for Tuesday.") is no fragment: today\'s interjection', async () => {
  const h = await started();
  await h.say('Book the room for Tuesday.');
  assert.deepStrictEqual(h.sent, ['Book the room for Tuesday.']);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.sent, ['Book the room for Tuesday.']);
  assert.deepStrictEqual(h.interjected, [LONG]);
});

test('a fragment older than 60 s is no fragment any more', async () => {
  const h = await started();
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.advance(60000);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.interjected, [LONG]);
});

test('the interjection finds the turn over ({ notRunning: true }): the words go as a MERGED new message, not a bare one', async () => {
  const h = await started({ stopTurn: undefined, interject: async (t) => { h.interjected.push(t); h.running = false; return { notRunning: true }; } });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.deepStrictEqual(h.interjected, [LONG], 'tried as an interjection first');
  assert.deepStrictEqual(h.sent, [FRAGMENT, MERGED]);
});

test('the interjection finds the turn over, and the earlier text was no fragment: the words go as they are', async () => {
  const h = await started({ interject: async (t) => { h.interjected.push(t); h.running = false; return { notRunning: true }; } });
  await h.say('Book the room for Tuesday.');
  await h.say(LONG);
  await h.advance(100);
  assert.deepStrictEqual(h.sent, ['Book the room for Tuesday.', LONG]);
});

test('stopTurn fails (false, or it throws): today\'s interjection, nothing is lost', async () => {
  for (const fail of [async () => false, async () => { throw new Error('no'); }, async () => ({ stopped: false })]) {
    let calls = 0;
    const h = await started({ stopTurn: async () => { calls++; return fail(); } });
    await h.say(FRAGMENT);
    await h.advance(7000);
    await h.say(LONG);
    await h.advance(100);
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(h.sent, [FRAGMENT]);
    assert.deepStrictEqual(h.interjected, [LONG], 'the words still reach the agent');
    assert.deepStrictEqual(h.heard, [FRAGMENT, LONG]);
  }
});

test('a page without stopTurn keeps today\'s behaviour', async () => {
  const h = await started({ stopTurn: undefined });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.deepStrictEqual(h.interjected, [LONG]);
  assert.deepStrictEqual(h.sent, [FRAGMENT]);
});

test('a finished piece still goes after the usual wait (3 s), not the longer one', async () => {
  const h = await started({ turnModel: async () => 0.1 });   // the end-of-turn model doubts a finished sentence: the setting waits, not twice the setting
  await h.say('Turn on the light in the kitchen.');
  await h.advance(2900);
  assert.deepStrictEqual(h.sent, []);
  await h.advance(200);
  assert.deepStrictEqual(h.sent, ['Turn on the light in the kitchen.']);
});

test('an unfinished piece waits twice the setting, at most 16 s; 0 means no waiting', async () => {
  let h = await started();
  await h.say('and then we');
  await h.advance(5900); assert.deepStrictEqual(h.sent, []);
  await h.advance(200); assert.deepStrictEqual(h.sent, ['and then we']);
  h = await started({}, { continueWait: 10000 });
  await h.say('and then we');
  await h.advance(15900); assert.deepStrictEqual(h.sent, [], 'twice 10 s is capped at 16 s');
  await h.advance(200); assert.deepStrictEqual(h.sent, ['and then we']);
  h = await started({}, { continueWait: 0 });
  await h.say('and then we');
  assert.deepStrictEqual(h.sent, ['and then we']);
});

test('a long next piece that begins late in the wait is still waited for (the hold is never shorter than the wait)', async () => {
  const h = await started({}, { continueWait: 12000 });   // twice is 16 s
  await h.say('please look at the');
  await h.advance(15000);
  h.begin();                                                // the person goes on, just before the wait ends
  await h.advance(18000);
  assert.deepStrictEqual(h.sent, [], 'the long piece has not ended yet');
  await h.end('disk usage on the backup server.');
  await h.advance(100);
  assert.deepStrictEqual(h.sent, ['please look at the disk usage on the backup server.']);
});

test('late reply text of the stopped turn is not spoken, and the merged turn\'s own reply is', async () => {
  let releaseStop;
  const h = await started({ stopTurn: () => new Promise((resolve) => { releaseStop = () => { h.running = false; resolve(true); }; }) });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.ok(releaseStop, 'the stop is waiting for the page');
  h.call.onReplyText('Here is the answer to the fragment.', false);   // the dropped turn's text comes in while it is being stopped
  h.call.onReplyText('Here is the answer to the fragment.', true);
  releaseStop();
  await h.advance(100);
  assert.deepStrictEqual(h.sent, [FRAGMENT, MERGED]);
  assert.deepStrictEqual(h.spoken, [], 'the dropped turn is not read');
  h.call.onReplyText('Here is your summary.', true);
  await h.advance(100);
  assert.deepStrictEqual(h.spoken, ['Here is your summary.']);
});

test('speech of the stopped turn that was playing or waiting is cut when the merge goes out', async () => {
  const h = await started({ speakActivity: () => true });
  await h.say(FRAGMENT);
  await h.advance(7000);
  h.call.onActivity({ kind: 'tool', status: 'running', name: 'Read', input: {} });   // a status line is playing for the fragment's turn
  await h.advance(1500);
  const before = h.spoken.length;
  assert.strictEqual(before, 1, 'the status line is playing (not finished)');
  assert.strictEqual(h.pend.length, 1);
  await h.say(LONG);
  await h.advance(100);
  assert.deepStrictEqual(h.sent, [FRAGMENT, MERGED]);
  assert.strictEqual(h.pend.length, 0, 'what was playing was cut');
  await h.advance(5000);
  assert.strictEqual(h.spoken.length, before, 'nothing more of the dropped turn is said');
});

// ---- review fixes: the fragment is bound to its turn; a pending stop keeps the dropped turn's text; hang-up and failed sends keep the words ----

test('fix 1: the automatic Stop goes to the fragment\'s own turn id, passed to stopTurn', async () => {
  const h = await started();
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.deepStrictEqual(h.stopIds, ['turn-1']);
});

test('fix 1: a fragment whose turn id was never learned is never stopped: the old interjection', async () => {
  const h = await started({ send: async (t) => { h.sent.push(t); h.running = true; } });   // no turn_start seen
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.interjected, [LONG]);
});

test('fix 1: a later turn B is running (not the fragment\'s turn A): no Stop, the old interjection', async () => {
  const h = await started();
  await h.say(FRAGMENT);
  await h.advance(7000);
  h.call.onOwnTurn('turn-B');   // another own turn began (typed elsewhere)
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.interjected, [LONG]);
  assert.deepStrictEqual(h.sent, [FRAGMENT]);
});

test('fix 3: the stop is refused while turn A\'s final reply came in: the answer is heard and the fragment counts as answered', async () => {
  let release;
  const h = await started({ stopTurn: (id) => new Promise((resolve) => { release = () => resolve(false); }) });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  h.call.onReplyText('Here is the answer.', true);   // the final reply arrives while the stop is pending
  assert.deepStrictEqual(h.spoken, [], 'not yet');
  h.running = false;
  release();
  await h.advance(200);
  assert.deepStrictEqual(h.spoken, ['Here is the answer.'], 'heard after the refused stop');
  assert.strictEqual(h.sent.length >= 1 && h.sent[0], FRAGMENT);
  assert.ok(!h.sent.includes(MERGED), 'no merge: the fragment was answered');
});

test('fix 4: hang-up while the interjection is pending and it finds the turn over: nothing is sent, the words stay in the message box', async () => {
  let finish; const kept = [];
  const h = await started({ stopTurn: undefined, keepWords: (w) => kept.push(w), interject: (t) => new Promise((resolve) => { h.interjected.push(t); finish = () => { h.running = false; resolve({ notRunning: true }); }; }) });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.ok(finish);
  await h.call.hangUp();
  finish();
  await h.advance(100);
  assert.deepStrictEqual(h.sent, [FRAGMENT], 'no new message after hang-up');
  assert.deepStrictEqual(kept, [MERGED]);
});

test('fix 5: the stop worked but the replacement send fails: the joined words become a draft, never resent', async () => {
  const kept = [];
  let n = 0;
  const h = await started({ keepWords: (w) => kept.push(w), send: async (t, o) => { h.sent.push(t); if (++n === 2) throw new Error('boom'); h.running = true; h.call.onOwnTurn('turn-' + n, o && o.token); } });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(500);
  assert.strictEqual(h.stopTurns, 1);
  assert.deepStrictEqual(h.sent, [FRAGMENT, MERGED], 'tried once');
  assert.deepStrictEqual(kept, [MERGED]);
});

test('fix 6: a reply that arrives before the send settles keeps the text answered (not a fragment again)', async () => {
  const h = await started({ send: async (t, o) => { h.sent.push(t); h.running = true; h.call.onOwnTurn('turn-1', o && o.token); h.call.onReplyText('On it.', false); await Promise.resolve(); await Promise.resolve(); } });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.interjected, [LONG]);
  assert.deepStrictEqual(h.sent, [FRAGMENT]);
});

// ---- review round 3: the fragment binds only to the turn ITS send started; a reply of another turn is never held back by a pending Stop ----

test('round 3 fix 1: a typed turn that starts while the voice send is pending (no token) never binds: no Stop, the old interjection', async () => {
  let finish;
  const h = await started({ send: (t, o) => new Promise((resolve) => { h.sent.push(t); h.tokens.push(o && o.token); finish = () => { h.running = true; resolve(); }; }) });
  await h.say(FRAGMENT);
  await h.advance(7000);
  h.running = true;
  h.call.onOwnTurn('typed-1');          // a typed message's turn_start while the voice send still awaits (no token: not this send's turn)
  finish();
  await h.advance(100);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0, 'the typed turn is never stopped');
  assert.deepStrictEqual(h.interjected, [LONG]);
});

test('round 3 fix 1: a turn reported with ANOTHER send\'s token does not bind either', async () => {
  const h = await started({ send: async (t, o) => { h.sent.push(t); h.running = true; h.call.onOwnTurn('turn-x', 'send-999'); } });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.interjected, [LONG]);
});

test('round 3 fix 1: the turn reported with the send\'s own token binds: that turn (and only it) is stopped', async () => {
  const h = await started();
  await h.say(FRAGMENT);
  await h.advance(7000);
  assert.strictEqual(h.tokens.length, 1);
  assert.ok(h.tokens[0], 'd.send got a token');
  await h.say(LONG);
  await h.advance(100);
  assert.deepStrictEqual(h.stopIds, ['turn-1']);
  assert.deepStrictEqual(h.sent, [FRAGMENT, MERGED]);
  assert.notStrictEqual(h.tokens[0], h.tokens[1], 'every send has its own token');
});

test('round 3 fix 1: a typed turn that starts AFTER the fragment\'s own turn made it no longer the latest: no Stop', async () => {
  const h = await started();
  await h.say(FRAGMENT);
  await h.advance(7000);
  h.call.onOwnTurn('typed-2');          // no token: a newer own turn
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
  assert.deepStrictEqual(h.interjected, [LONG]);
});

test('round 3 fix 1: the fragment\'s own token arriving after a typed turn does not bind (that turn is not the latest)', async () => {
  let tok;
  const h = await started({ send: async (t, o) => { h.sent.push(t); tok = o.token; } });
  await h.say(FRAGMENT);
  await h.advance(7000);
  h.running = true;
  h.call.onOwnTurn('typed-3');
  h.call.onOwnTurn('turn-late', tok);
  await h.say(LONG);
  await h.advance(100);
  assert.strictEqual(h.stopTurns, 0);
});

test('round 3 fix 3: turn B\'s reply while A\'s stop is pending is spoken at once; A\'s own text is dropped on a confirmed stop', async () => {
  let release;
  const h = await started({ stopTurn: (id) => new Promise((resolve) => { release = () => { h.running = false; resolve(true); }; }) });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  assert.ok(release, 'the stop is pending');
  h.call.onReplyText('Late words of the dropped turn.', true, 'turn-1');   // A's
  h.call.onReplyText('B is answered here.', true, 'turn-B');               // another turn's
  await h.advance(50);
  assert.deepStrictEqual(h.spoken, ['B is answered here.'], 'B is heard, A is not');
  release();
  await h.advance(200);
  assert.ok(!h.spoken.some(x => /dropped turn/.test(x)), 'A\'s late text is never spoken');
  assert.deepStrictEqual(h.sent, [FRAGMENT, MERGED]);
});

test('round 3 fix 3: A\'s reply while the stop is pending is buffered and replayed when the stop is refused', async () => {
  let release;
  const h = await started({ stopTurn: (id) => new Promise((resolve) => { release = () => resolve(false); }) });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  h.call.onReplyText('Here is A.', true, 'turn-1');
  assert.deepStrictEqual(h.spoken, [], 'held while the stop is pending');
  h.running = false;
  release();
  await h.advance(200);
  assert.deepStrictEqual(h.spoken, ['Here is A.']);
});

test('round 3 fix 3: a reply whose turn is unknown while merging counts as A\'s (buffered, dropped on a confirmed stop)', async () => {
  let release;
  const h = await started({ stopTurn: (id) => new Promise((resolve) => { release = () => { h.running = false; resolve(true); }; }) });
  await h.say(FRAGMENT);
  await h.advance(7000);
  await h.say(LONG);
  await h.advance(100);
  h.call.onReplyText('Unknown turn text.', false);
  assert.deepStrictEqual(h.spoken, []);
  release();
  await h.advance(200);
  assert.ok(!h.spoken.includes('Unknown turn text.'));
});
