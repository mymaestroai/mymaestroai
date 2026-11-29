'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const RN = require('../lib/ui-reason-narrate');
const { voiceSpeechText } = require('../lib/ui-voice');

const { createChunker, pickNext, loadPrefs, savePrefs, prefsKey, createNarrator, MAX_SENTENCE, MAX_LAG_MS, DEFAULT_SPEED, SPEEDS } = RN;

// ---- helpers ----
function chunkWhole(text) { const c = createChunker(); return c.push(text).concat(c.flush()); }
function chunkChars(text) { const c = createChunker(); let out = []; for (const ch of text) out = out.concat(c.push(ch)); return out.concat(c.flush()); }
const tick = () => new Promise((r) => setImmediate(r));

function memStorage(init) {
  const m = Object.assign({}, init || {});
  return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = v; }, m };
}

// Fake page: a clock you move, and speak() calls you finish by hand.
function rig(over) {
  const r = { clock: 1000, spoken: [], pending: [], stops: 0, changes: 0, logs: [], prefetched: [], watched: true, call: false, notReady: null };
  r.deps = Object.assign({
    speak(agent, sentence, opts) {
      return new Promise((resolve) => { const rec = { agent, sentence, opts, resolve }; r.spoken.push(rec); r.pending.push(rec); });
    },
    prefetch(agent, sentence, speed) { r.prefetched.push({ agent, sentence, speed }); return Promise.resolve('audio:' + sentence); },
    stopPlayback() { r.stops++; },
    clean: voiceSpeechText,
    notReady: () => r.notReady,
    inCall: () => r.call,
    isWatched: () => r.watched,
    agentOf: () => 'agent-a',
    now: () => r.clock,
    storage: memStorage(),
    who: 'owner',
    onChange: () => { r.changes++; },
    log: (e) => r.logs.push(e),
  }, over || {});
  r.n = createNarrator(r.deps);
  r.finish = (ok = true) => { const p = r.pending.shift(); p.resolve(ok); return tick(); };
  return r;
}
const sayings = (r) => r.spoken.map((s) => s.sentence);

// ---- chunker ----
test('chunker: one character at a time gives the same pieces as whole', () => {
  const text = 'First we look at it. Then we decide! Is it ready? Maybe not.\n\n## Plan\nNext, the plan.\n- one thing\n- another thing\n**Bold line**\nDone here.';
  assert.deepEqual(chunkChars(text), chunkWhole(text));
  assert.deepEqual(chunkWhole(text), ['First we look at it.', 'Then we decide!', 'Is it ready?', 'Maybe not.', '## Plan', 'Next, the plan.', '- one thing', '- another thing', '**Bold line**', 'Done here.']);
});

test('chunker: 3.14 is not split', () => {
  assert.deepEqual(chunkChars('Pi is 3.14 roughly. Next.'), ['Pi is 3.14 roughly.', 'Next.']);
});

test('chunker: e.g. and other abbreviations do not end a sentence', () => {
  assert.deepEqual(chunkChars('Use a tool, e.g. this one. Ask Dr. Sam about it, i.e. now. Done.'), ['Use a tool, e.g. this one.', 'Ask Dr. Sam about it, i.e. now.', 'Done.']);
});

test('chunker: a terminator at the end of the buffer is held until the next character', () => {
  const c = createChunker();
  assert.deepEqual(c.push('Version 3.'), []);
  assert.deepEqual(c.push('14 works.'), []);
  assert.deepEqual(c.push(' Next'), ['Version 3.14 works.']);
  assert.deepEqual(c.flush(), ['Next']);
});

test('chunker: a blank line ends a piece', () => {
  assert.deepEqual(chunkChars('no stop here\n\nnew paragraph'), ['no stop here', 'new paragraph']);
  assert.deepEqual(chunkChars('no stop here\n \t\nnew paragraph'), ['no stop here', 'new paragraph']);
});

test('chunker: a single newline is a space in plain text', () => {
  assert.deepEqual(chunkChars('one line\nsame sentence. Next'), ['one line same sentence.', 'Next']);
});

test('chunker: headings, bold-only lines and list items end at a single newline', () => {
  assert.deepEqual(chunkChars('# Title\n**Planning the change**\n- a\n* b\n+ c\n1. d\n2) e\nplain'), ['# Title', '**Planning the change**', '- a', '* b', '+ c', '1. d', '2) e', 'plain']);
});

test('chunker: a list number is not a sentence end', () => {
  assert.deepEqual(chunkChars('1. First thing. Next one'), ['1. First thing.', 'Next one']);
  assert.deepEqual(chunkChars('12. Twelfth item here'), ['12. Twelfth item here']);
});

test('chunker: fenced code becomes one "code." and its inside is never emitted', () => {
  const text = 'Look at this:\n```js\nconst a = 1.\n\nreturn a! Really?\n```\nAfter it. Done.';
  const got = chunkChars(text);
  assert.deepEqual(got, ['Look at this:', 'code.', 'After it.', 'Done.']);
  assert.deepEqual(chunkWhole(text), got);
  assert.ok(!got.join(' ').includes('const'));
});

test('chunker: the code piece waits for the closing fence line, tilde fences work', () => {
  const c = createChunker();
  assert.deepEqual(c.push('~~~\nx = 1\n~~~'), []);
  assert.deepEqual(c.push('\n'), ['code.']);
});

test('chunker: an unclosed fence at flush gives code.', () => {
  const c = createChunker();
  assert.deepEqual(c.push('Before.\n```\nlet x = 1;\n'), ['Before.']);
  assert.deepEqual(c.flush(), ['code.']);
});

test('chunker: long run-on text splits at a comma within 300 chars', () => {
  const words = []; for (let i = 0; i < 90; i++) words.push('word' + i + (i % 10 === 9 ? ',' : ''));
  const text = words.join(' ');
  const pieces = chunkWhole(text);
  assert.ok(pieces.length >= 2);
  for (const p of pieces) assert.ok(p.length <= MAX_SENTENCE, 'piece too long: ' + p.length);
  assert.ok(pieces[0].endsWith(','));
  assert.deepEqual(chunkChars(text), pieces);
  assert.equal(pieces.join(' '), text);
});

test('chunker: flush returns the tail and empties the buffer', () => {
  const c = createChunker();
  assert.deepEqual(c.push('Done. and the tail'), ['Done.']);
  assert.deepEqual(c.flush(), ['and the tail']);
  assert.deepEqual(c.flush(), []);
});

test('chunker: reset forgets the buffer', () => {
  const c = createChunker();
  c.push('half a sent');
  c.reset();
  assert.deepEqual(c.flush(), []);
});

// ---- pickNext ----
test('pickNext: empty queue gives null', () => { assert.equal(pickNext([], 10, 4000), null); });
test('pickNext: a fresh head is taken', () => {
  assert.deepEqual(pickNext([{ text: 'a', at: 1000 }, { text: 'b', at: 1500 }], 2000, 4000), { index: 0, skipped: 0 });
});
test('pickNext: a stale head jumps to the last and counts the skipped', () => {
  assert.deepEqual(pickNext([{ text: 'a', at: 0 }, { text: 'b', at: 100 }, { text: 'c', at: 200 }], 4001, 4000), { index: 2, skipped: 2 });
});
test('pickNext: Infinity never jumps', () => {
  assert.deepEqual(pickNext([{ text: 'a', at: 0 }, { text: 'b', at: 1 }], 1e12, Infinity), { index: 0, skipped: 0 });
});

// ---- prefs ----
test('prefs: defaults, key, round trip', () => {
  assert.equal(prefsKey('sam'), 'hub-narrate:sam');
  assert.equal(prefsKey(''), 'hub-narrate:me');
  assert.deepEqual(loadPrefs(memStorage(), 'sam'), { on: false, speed: DEFAULT_SPEED });
  const s = memStorage();
  savePrefs(s, 'sam', { on: true, speed: 2 });
  assert.deepEqual(loadPrefs(s, 'sam'), { on: true, speed: 2 });
});
test('prefs: a speed that is not allowed is rejected', () => {
  const s = memStorage({ 'hub-narrate:sam': JSON.stringify({ on: true, speed: 3 }) });
  assert.deepEqual(loadPrefs(s, 'sam'), { on: true, speed: DEFAULT_SPEED });
});
test('prefs: bad JSON or throwing storage gives defaults and never throws', () => {
  assert.deepEqual(loadPrefs(memStorage({ 'hub-narrate:me': '{bad' }), ''), { on: false, speed: DEFAULT_SPEED });
  const bad = { getItem() { throw new Error('no'); }, setItem() { throw new Error('no'); } };
  assert.deepEqual(loadPrefs(bad, 'sam'), { on: false, speed: DEFAULT_SPEED });
  assert.doesNotThrow(() => savePrefs(bad, 'sam', { on: true, speed: 2 }));
  assert.deepEqual(loadPrefs(null, 'sam'), { on: false, speed: DEFAULT_SPEED });
});
test('constants', () => {
  assert.equal(DEFAULT_SPEED, 1.6); assert.deepEqual(SPEEDS, [1.25, 1.6, 2]); assert.equal(MAX_LAG_MS, 4000); assert.equal(MAX_SENTENCE, 300);
});

// ---- narrator ----
test('narrator: prefs.on narrates from the start of the message on feed', async () => {
  const r = rig({ storage: memStorage({ 'hub-narrate:owner': JSON.stringify({ on: true, speed: 1.6 }) }) });
  r.n.feed('m1', { text: 'Alpha one. Beta two. Gam', total: 24, live: true, chatId: 'c1' });
  await tick();
  assert.deepEqual(sayings(r), ['Alpha one.']);
  assert.equal(r.spoken[0].agent, 'agent-a');
  assert.equal(r.n.label('m1'), 'Stop narrating');
  await r.finish();
  assert.deepEqual(sayings(r), ['Alpha one.', 'Beta two.']);
});

test('narrator: starts from the beginning even when feed only carries a tail', async () => {
  const r = rig({ storage: memStorage({ 'hub-narrate:owner': JSON.stringify({ on: true, speed: 1.6 }) }) });
  // total 30, but only the last 10 chars arrive: consumed starts at 20, so the tail alone is handled.
  r.n.feed('m1', { text: 'Tail text. ', total: 30, live: true, chatId: 'c1' });
  await tick();
  assert.deepEqual(sayings(r), ['Tail text.']);
});

test('narrator: nothing happens when prefs are off', async () => {
  const r = rig();
  r.n.feed('m1', { text: 'Alpha one. Beta two. ', total: 21, live: true, chatId: 'c1' });
  await tick();
  assert.deepEqual(r.spoken, []);
  assert.equal(r.n.label('m1'), 'Narrate');
});

test('narrator: speed passed to speak is prefs.speed (1.6 default) and follows setSpeed', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'One. Two. ', total: 10, live: true, chatId: 'c1' });
  await tick();
  assert.equal(r.spoken[0].opts.speed, 1.6);
  r.n.setSpeed(7); assert.equal(r.n.prefs().speed, 1.6);
  r.n.setSpeed(2); assert.equal(r.n.prefs().speed, 2);
  r.n.feed('m1', { text: 'Three. ', total: 17, live: true, chatId: 'c1' });
  await r.finish();
  assert.equal(r.spoken[1].opts.speed, 2);
  assert.equal(JSON.parse(r.deps.storage.m['hub-narrate:owner']).speed, 2);
});

test('narrator: toggle mid-stream starts at the newest complete sentence', async () => {
  const r = rig();
  const res = r.n.toggle('m1', { text: 'Old one. Old two. Newest here. Unfini', total: 36, live: true, chatId: 'c1' });
  assert.deepEqual(res, { on: true });
  await tick();
  assert.deepEqual(sayings(r), ['Newest here.']);
  assert.equal(r.n.prefs().on, true);
  assert.equal(r.n.label('m1'), 'Stop narrating');
});

test('narrator: toggle with no complete sentence yet speaks the first one that completes', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'Starting to thi', total: 15, live: true, chatId: 'c1' });
  await tick();
  assert.deepEqual(r.spoken, []);
  r.n.feed('m1', { text: 'nk now. More', total: 27, live: true, chatId: 'c1' });
  await tick();
  assert.deepEqual(sayings(r), ['Starting to think now.']);
});

test('narrator: a stale queue jumps to the newest and the log shows skipped', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'Second. Third. Fourth. ', total: 34, live: true, chatId: 'c1' });
  r.clock += 5000;
  await r.finish();
  assert.deepEqual(sayings(r), ['First one.', 'Fourth.']);
  const last = r.n.stats()[1];
  assert.equal(last.skipped, 2);
  assert.ok(last.lagMs >= 5000);
  assert.equal(last.chars, 7);
  assert.equal(last.behind, 0);
  assert.deepEqual(r.logs[1], last);
});

test('narrator: a fresh queue is read in order without jumping', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'Second. Third. ', total: 26, live: true, chatId: 'c1' });
  r.clock += 1000;
  await r.finish();
  await r.finish();
  assert.deepEqual(sayings(r), ['First one.', 'Second.', 'Third.']);
  assert.deepEqual(r.n.stats().map((e) => e.skipped), [0, 0, 0]);
});

test('narrator: live:false ends after the current sentence without the queued ones', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'Second. Third. ', total: 26, live: true, chatId: 'c1' });
  r.n.feed('m1', { text: '', total: 26, live: false, chatId: 'c1' });
  assert.equal(r.stops, 0);
  assert.equal(r.n.isNarrating('m1'), true);
  await r.finish();
  assert.deepEqual(sayings(r), ['First one.']);
  assert.equal(r.n.isNarrating('m1'), false);
  assert.equal(r.n.prefs().on, true);
});

test('narrator: speak resolving false ends the target but prefs.on stays true', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'Second. ', total: 19, live: true, chatId: 'c1' });
  await r.finish(false);
  assert.equal(r.n.isNarrating('m1'), false);
  assert.equal(r.n.label('m1'), 'Narrate');
  assert.equal(r.n.prefs().on, true);
  assert.deepEqual(sayings(r), ['First one.']);
});

test('narrator: toggle on the target turns prefs off and cuts the audio', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  const res = r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  assert.deepEqual(res, { on: false });
  assert.equal(r.stops, 1);
  assert.equal(r.n.prefs().on, false);
  assert.equal(JSON.parse(r.deps.storage.m['hub-narrate:owner']).on, false);
  assert.equal(r.n.label('m1'), 'Narrate');
  await r.finish(false);
  r.n.feed('m1', { text: 'More. ', total: 17, live: true, chatId: 'c1' });
  await tick();
  assert.equal(r.spoken.length, 1);
});

test('narrator: notReady blocks with its sentence and changes nothing', () => {
  const r = rig();
  r.notReady = 'Speech is not set up.';
  assert.deepEqual(r.n.toggle('m1', { text: 'A. ', total: 3, live: true, chatId: 'c1' }), { on: false, blocked: 'Speech is not set up.' });
  assert.equal(r.n.prefs().on, false);
  assert.equal(r.n.isNarrating('m1'), false);
});

test('narrator: a voice call blocks toggle', () => {
  const r = rig();
  r.call = true;
  assert.deepEqual(r.n.toggle('m1', { text: 'A. ', total: 3, live: true, chatId: 'c1' }), { on: false, blocked: 'Narration is off during a voice call.' });
  assert.equal(r.n.prefs().on, false);
});

test('narrator: a call starting ends the target; no new target starts during the call', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.call = true;
  r.n.feed('m1', { text: 'Second. ', total: 19, live: true, chatId: 'c1' });
  assert.equal(r.n.isNarrating('m1'), false);
  r.n.feed('m2', { text: 'Other. ', total: 7, live: true, chatId: 'c1' });
  await tick();
  assert.equal(r.n.isNarrating('m2'), false);
  assert.equal(r.n.prefs().on, false, "a call turns Narrate off (it does not come back by itself)");
});

test('narrator: isWatched false stops narrating but keeps prefs on', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.watched = false;
  r.n.feed('m1', { text: 'Second. ', total: 19, live: true, chatId: 'c1' });
  assert.equal(r.n.isNarrating('m1'), false);
  assert.equal(r.stops, 1);
  assert.equal(r.n.prefs().on, true);
  r.n.feed('m3', { text: 'Elsewhere. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  assert.equal(r.n.isNarrating('m3'), false);
});

test('narrator: switching to a new live message never speaks an old sentence', async () => {
  const r = rig({ storage: memStorage({ 'hub-narrate:owner': JSON.stringify({ on: true, speed: 1.6 }) }) });
  r.n.feed('m1', { text: 'Old first. Old second. Old third. ', total: 34, live: true, chatId: 'c1' });
  await tick();
  assert.deepEqual(sayings(r), ['Old first.']);
  r.n.feed('m2', { text: 'New first. New second. ', total: 23, live: true, chatId: 'c1' });
  assert.equal(r.n.isNarrating('m1'), false);
  assert.equal(r.n.isNarrating('m2'), true);
  assert.equal(r.stops, 1);
  await r.finish(false);        // the old audio ends as cut
  await tick();
  assert.equal(r.n.isNarrating('m2'), true);
  assert.deepEqual(sayings(r), ['Old first.', 'New first.']);
  await r.finish();
  assert.deepEqual(sayings(r), ['Old first.', 'New first.', 'New second.']);
});

test('narrator: a message that is not live does not start a target on feed', async () => {
  const r = rig({ storage: memStorage({ 'hub-narrate:owner': JSON.stringify({ on: true, speed: 1.6 }) }) });
  r.n.feed('m1', { text: 'Done thinking. ', total: 15, live: false, chatId: 'c1' });
  await tick();
  assert.deepEqual(r.spoken, []);
});

test('narrator: label strings are exact', () => {
  const r = rig();
  assert.equal(r.n.label('m1'), 'Narrate');
  r.n.toggle('m1', { text: 'A. ', total: 3, live: true, chatId: 'c1' });
  assert.equal(r.n.label('m1'), 'Stop narrating');
  assert.equal(r.n.label('m2'), 'Narrate');
});

test('narrator: toggling a finished reasoning reads every sentence in order with no skip, flushed tail included', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'One here. Two here. Three here, no stop', total: 39, live: false, chatId: 'c1' });
  await tick();
  r.clock += 60000;
  await r.finish();
  r.clock += 60000;
  await r.finish();
  await r.finish();
  assert.deepEqual(sayings(r), ['One here.', 'Two here.', 'Three here, no stop.']);
  assert.deepEqual(r.n.stats().map((e) => e.skipped), [0, 0, 0]);
  assert.equal(r.n.isNarrating('m1'), false);
  // a late feed for the finished message must not drop anything or restart it
  assert.equal(r.n.prefs().on, true);
});

test('narrator: feeding a finished message while narrating it keeps the queue', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'One here. Two here. ', total: 20, live: false, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'One here. Two here. ', total: 20, live: false, chatId: 'c1' });
  await r.finish();
  assert.deepEqual(sayings(r), ['One here.', 'Two here.']);
});

test('narrator: pieces that clean to nothing are skipped', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'Keep this. ```\nx\n```\n', total: 21, live: false, chatId: 'c1' });
  await tick();
  assert.equal(r.spoken[0].sentence, 'Keep this.');
  await r.finish();
  // whatever the cleaner says about "code." it is spoken only once, in order
  assert.ok(r.spoken.length <= 2);
});

test('narrator: prefetch hands its promise to speak for that same sentence only', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'Second. ', total: 19, live: true, chatId: 'c1' });
  assert.deepEqual(r.prefetched, [{ agent: 'agent-a', sentence: 'Second.', speed: 1.6 }]);
  assert.equal(r.spoken[0].opts.pre, undefined);
  await r.finish();
  assert.ok(r.spoken[1].opts.pre instanceof Promise);
  assert.equal(await r.spoken[1].opts.pre, 'audio:Second.');
});

test('narrator: a stale prefetch is not passed when a different sentence is spoken', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'Second. ', total: 19, live: true, chatId: 'c1' });
  r.n.feed('m1', { text: 'Third. Fourth. ', total: 34, live: true, chatId: 'c1' });
  r.clock += 5000;
  await r.finish();
  assert.equal(r.spoken[1].sentence, 'Fourth.');
  assert.equal(r.spoken[1].opts.pre, undefined);
});

test('narrator: a rejecting prefetch is swallowed and no prefetch dep is fine', async () => {
  const r = rig({ prefetch: () => Promise.reject(new Error('net')) });
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'Second. ', total: 19, live: true, chatId: 'c1' });
  await r.finish();
  assert.equal(r.spoken.length, 2);
  const r2 = rig({ prefetch: undefined });
  r2.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  r2.n.feed('m1', { text: 'Second. ', total: 19, live: true, chatId: 'c1' });
  await r2.finish();
  assert.equal(r2.spoken.length, 2);
});

test('narrator: stop() ends narration but leaves prefs; onChange fires on start and end', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  const before = r.changes;
  r.n.stop();
  assert.equal(r.stops, 1);
  assert.equal(r.n.isNarrating('m1'), false);
  assert.equal(r.n.prefs().on, true);
  assert.ok(r.changes > before);
});

test('narrator: throwing deps never escape feed or toggle', () => {
  const r = rig({ isWatched() { throw new Error('boom'); } });
  r.n.toggle('m1', { text: 'A. ', total: 3, live: true, chatId: 'c1' });
  assert.doesNotThrow(() => r.n.feed('m1', { text: 'B. ', total: 6, live: true, chatId: 'c1' }));
  assert.equal(r.n.isNarrating('m1'), false);
});

test('narrator: a shorter replaced text adds nothing and resets the offset', async () => {
  const r = rig();
  r.n.toggle('m1', { text: 'First one. ', total: 11, live: true, chatId: 'c1' });
  await tick();
  r.n.feed('m1', { text: 'Shrunk', total: 6, live: true, chatId: 'c1' });
  r.n.feed('m1', { text: ' And more. ', total: 17, live: true, chatId: 'c1' });
  await r.finish();
  assert.deepEqual(sayings(r), ['First one.', 'And more.']);
  assert.equal(r.n.isNarrating('m1'), true);
});

test('chunker: a plain line before a list item or heading is a piece of its own', () => {
  const c = RN.createChunker();
  const out = c.push('Some text without a stop\n- first item\n## Next part\nMore words here. ');
  assert.deepEqual(out.concat(c.flush()), ['Some text without a stop', '- first item', '## Next part', 'More words here.']);
});

test('desktop wiring: the card hands every change to Narrate, the button is painted, speech uses the one read-aloud path', () => {
  const fs = require('fs'), path = require('path');
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(app, /function rsnSchedule\(msgId\) \{\s*const st = reasonState\.get\(msgId\);\s*if \(st\) narrateFeed\(msgId, st\);/);
  assert.match(app, /narratePaint\(msgId, box\);   \/\/ the Narrate button/);
  assert.match(app, /voiceSpeakText\(agent, null, null, \{ sentences: \[text\], pre, out, speed \}\)/, 'speech goes through voiceSpeakText (the agent decides the engine)');
  assert.match(app, /voiceNarrateRate\.rate && voicePlay\.token === voiceNarrateRate\.token/, 'the rate holds only for its own playback');
  assert.match(app, /document\.addEventListener\('click', \(e\) => \{\s*const b = e\.target\.closest && e\.target\.closest\('\.rs-narrate'\);[\s\S]*?\}, true\);/, 'clicks taken in the capture phase');
  assert.ok(html.indexOf('<script src="/ui-reason-narrate.js"></script>') > 0 && html.indexOf('<script src="/ui-reason-narrate.js"></script>') < html.indexOf('<script src="app.js"></script>'), 'loaded before app.js');
  assert.match(app, /narratePaintAt\(rsnFullFor, ov\.querySelector\('\.rsn-full-head'\)/, 'the enlarged view');
  assert.match(app, /narratePaintAt\(msgId, sb, null\)/, 'Simple');
  assert.equal(require('../lib/static-files').resolve('/ui-reason-narrate.js'), fs.realpathSync(path.join(__dirname, '..', 'lib', 'ui-reason-narrate.js')));
});

function memStore() { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; }

test('prefs: the on switch lives only in the tab, the speed on the device', () => {
  const dev = memStore(), tab = memStore(), otherTab = memStore();
  RN.savePrefs(dev, 'owner', { on: true, speed: 2 }, tab);
  assert.deepEqual(RN.loadPrefs(dev, 'owner', tab), { on: true, speed: 2 });
  assert.deepEqual(RN.loadPrefs(dev, 'owner', otherTab), { on: false, speed: 2 }, 'another tab never starts by itself');
  assert.ok(!/"on"/.test(dev.getItem(RN.prefsKey('owner'))));
});

test('speeds: each voice offers only what it really does', () => {
  assert.equal(RN.maxSpeedFor('elevenlabs'), 1.2);
  assert.equal(RN.maxSpeedFor('google'), 1);
  assert.equal(RN.maxSpeedFor('nothing-known'), 2);
  assert.deepEqual(RN.speedChoices(2), [1.25, 1.6, 2]);
  assert.deepEqual(RN.speedChoices(1.2), [1.2]);
  assert.deepEqual(RN.speedChoices(1), []);
  assert.equal(RN.effectiveSpeed(1.6, 1.2), 1.2);
  assert.equal(RN.effectiveSpeed(1.6, 2), 1.6);
});

test('narrator: a call that starts while narrating turns Narrate off in the tab; the speed sent is capped by the voice', async () => {
  const dev = memStore(), tab = memStore();
  let call = false; const spoken = []; let release;
  const n = RN.createNarrator({
    speak: (a, t, o) => { spoken.push(o.speed); return new Promise((r) => { release = r; }); },
    stopPlayback: () => { if (release) release(false); }, clean: (x) => voiceSpeechText(x), notReady: () => null,
    inCall: () => call, isWatched: () => true, agentOf: () => 'agent-a', maxSpeed: () => 1.2,
    storage: dev, tabStorage: tab, who: 'owner', onChange() {},
  });
  n.toggle('m1', { text: 'One sentence here. Two is next. ', total: 32, live: true, chatId: 'c' });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(spoken, [1.2]);
  call = true;
  n.feed('m1', { text: 'One sentence here. Two is next. Three. ', total: 39, live: true, chatId: 'c' });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(n.isNarrating('m1'), false);
  assert.equal(n.prefs().on, false);
  assert.equal(tab.getItem(RN.prefsKey('owner') + ':tab'), 'off');
  call = false;
  n.feed('m2', { text: 'A new turn starts. ', total: 19, live: true, chatId: 'c' });
  assert.equal(n.isNarrating('m2'), false, 'never back by itself after the call');
});
