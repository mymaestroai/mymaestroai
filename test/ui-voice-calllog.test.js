'use strict';
// "Copy call details": the call log (voiceCallLogCreate) keeps timings and states only, never words; the controller feeds it through deps.log;
// the phone page has the button on the call panel, the "call ended" bar and the voice sheet.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
Object.assign(globalThis, require('../lib/ui-voice'));   // the call file uses these helpers as globals, like the pages
const C = require('../lib/ui-voice-call');
const { voiceCreateCall, voiceCallLogCreate, VOICE_LOG_FIRST_LINE } = C;
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const tick = async (n = 8) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
const FIRST = 'My Maestro call details. Timings and states only: no recording, no words of the call, no keys.';

function logAt(opts) { const c = { t: 1000 }; const log = voiceCallLogCreate({ now: () => c.t, ...(opts || {}) }); return { c, log }; }

test('text(): the first line is exactly the sentence, then the device lines, then one line per event', () => {
  const { c, log } = logAt();
  assert.strictEqual(VOICE_LOG_FIRST_LINE, FIRST);
  c.t = 13300; log.add('call.start', { ios: true, n: 2 });
  const lines = log.text({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari', standalone: true, version: '5.1.0', commit: 'abc1234', stt: 'local base.en', tts: 'local', origin: 'https://x.example' }).split('\n');
  assert.strictEqual(lines[0], FIRST);
  assert.strictEqual(lines[1], C.VOICE_LOG_SECOND_LINE);
  assert.strictEqual(lines[2], 'device: Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari');
  assert.strictEqual(lines[3], 'mode: home-screen app');
  assert.strictEqual(lines[4], 'app version: 5.1.0 (commit abc1234)');
  assert.strictEqual(lines[5], 'speech-to-text: local base.en');
  assert.strictEqual(lines[6], 'text-to-speech: local');
  assert.strictEqual(lines[7], 'origin: https://x.example');
  assert.strictEqual(lines[lines.length - 1], '+12.3s call.start ios=true n=2');
  assert.ok(log.text({ standalone: false }).includes('mode: browser tab'));
  assert.ok(log.text({ userAgent: 'x'.repeat(500) }).split('\n')[2].length === 'device: '.length + 200, 'the device line is cut to 200 characters');
});

test('times are seconds from creation, one decimal', () => {
  const { c, log } = logAt();
  c.t = 1000; log.add('a', {});
  c.t = 1049; log.add('b', {});
  c.t = 1050; log.add('c', {});
  c.t = 61234; log.add('d', {});
  assert.deepStrictEqual(log.events().map(e => e.t), [0, 0, 0.1, 60.2]);
  const t = log.text({}).split('\n');
  assert.deepStrictEqual(t.slice(-4), ['+0.0s a', '+0.0s b', '+0.1s c', '+60.2s d']);
});

test('a string field with spaces or over 40 characters is replaced; a sentence never appears in text()', () => {
  const { log } = logAt();
  const sentence = 'Please transfer five hundred dollars to my mother';
  log.add('x', { why: sentence, long: 'a'.repeat(41), spaced: 'two words', ok: 'echo-guard', code: 'server:409', rule: 'note.table', empty: '', url: 'https://secret.example/key', tab: 'a\tb', nl: 'a\nb' });
  const e = log.events()[0].fields;
  assert.strictEqual(e.why, '(text removed)');
  assert.strictEqual(e.long, '(text removed)');
  assert.strictEqual(e.spaced, '(text removed)');
  assert.strictEqual(e.empty, '(text removed)');
  assert.strictEqual(e.url, '(text removed)', 'an address is never kept');
  assert.strictEqual(e.tab, '(text removed)');
  assert.strictEqual(e.nl, '(text removed)');
  assert.strictEqual(e.ok, 'echo-guard');
  assert.strictEqual(e.code, 'server:409');
  assert.strictEqual(e.rule, 'note.table');
  const text = log.text({});
  assert.ok(!text.includes('transfer') && !text.includes('mother') && !text.includes('secret') && !text.includes('aaaaaaaa'));
  assert.ok(text.split('\n').pop().includes('why=(text removed)'));
  assert.strictEqual(log.text({}).split('\n').filter(l => l.startsWith('+')).length, 1, 'no event can span lines');
});

test('only numbers, booleans and short tokens survive; nested values, null, functions and bad keys are dropped', () => {
  const { log } = logAt();
  log.add('x', { n: 3.14159265, big: 1e21, nan: NaN, inf: Infinity, t: true, f: false, nul: null, und: undefined, obj: { a: 1 }, arr: [1, 2], fn: () => 1, sym: Symbol('s'), 'bad key': 1, 'k=v': 2, good_key: 7 });
  assert.deepStrictEqual(log.events()[0].fields, { n: 3.142, big: 1e21, t: true, f: false, good_key: 7 });
  assert.ok(!/NaN|Infinity|object|undefined|null/.test(log.text({}).split('\n').pop()));
  log.add('y', 'a sentence');   // fields that are not an object at all
  log.add('z', ['a', 'b']);
  assert.deepStrictEqual(log.events().slice(1).map(e => e.fields), [{}, {}]);
  // a hostile object cannot get words in or break the log
  const evil = new Proxy({}, { ownKeys() { throw new Error('no'); }, get() { throw new Error('no'); } });
  assert.doesNotThrow(() => log.add('w', evil));
  assert.strictEqual(log.events().length, 4);
});

test('kinds that are not tokens are dropped', () => {
  const { log } = logAt();
  for (const k of ['Call.start', '1abc', 'has space', '', 'a'.repeat(41), 'a=b', 'a\nb', null, undefined, 5, {}, 'tts req', 'x/y']) assert.strictEqual(log.add(k, { a: 1 }), false, String(k));
  for (const k of ['call.start', 'a', 'tts.recv', 'barge.accepted', 'a-b_c.d9', 'a'.repeat(40)]) assert.strictEqual(log.add(k, {}), true, k);
  assert.deepStrictEqual(log.events().map(e => e.kind), ['call.start', 'a', 'tts.recv', 'barge.accepted', 'a-b_c.d9', 'a'.repeat(40)]);
});

test('at most 12 fields per event', () => {
  const { log } = logAt();
  const f = {}; for (let i = 0; i < 30; i++) f['k' + i] = i;
  log.add('x', f);
  const kept = log.events()[0].fields;
  assert.strictEqual(Object.keys(kept).length, 12);
  assert.deepStrictEqual(Object.keys(kept), Array.from({ length: 12 }, (_, i) => 'k' + i));
});

test('the ring keeps at most max events and reports the dropped ones', () => {
  const { c, log } = logAt({ max: 5 });
  for (let i = 0; i < 12; i++) { c.t += 1000; log.add('e', { i }); }
  const ev = log.events();
  assert.strictEqual(ev.length, 5);
  assert.deepStrictEqual(ev.map(e => e.fields.i), [7, 8, 9, 10, 11], 'the oldest dropped');
  assert.strictEqual(log.dropped(), 7);
  const text = log.text({});
  assert.ok(/events: 5 \(the 7 earliest dropped\)/.test(text));
  assert.strictEqual(text.split('\n').filter(l => l.startsWith('+')).length, 5);
  const d = voiceCallLogCreate({ now: () => 0 });
  for (let i = 0; i < 450; i++) d.add('e', { i });
  assert.strictEqual(d.events().length, 400, 'max defaults to 400');
  assert.strictEqual(d.dropped(), 50);
});

// ---- the controller feeds d.log ----
function harness(over) {
  const h = { t: 0, timers: [], nextId: 1, states: [], spoken: [], pend: [], sent: [], logs: [], interjected: [], replies: [] };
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
  h.finish = async (ok = true) => { const r = h.pend.shift(); if (r) r(ok); await tick(); };
  h.vad = { start: async (hd) => { h.vadHandlers = hd; }, stop() {}, setPlaybackActive() {}, setMuted() {} };
  h.deps = {
    agent: 'a1', now: () => h.t, setTimer: h.setTimer, clearTimer: h.clearTimer, prefs: () => ({ continueWait: 0, thinkingSound: false }),
    vad: h.vad, stt: async (audio) => audio.text, isTurnRunning: () => h.running,
    send: async (t) => { h.sent.push(t); h.running = true; }, interject: async (t) => { h.interjected.push(t); }, stop() {},
    speak: h.speak, cancelSpeech: () => { const r = h.pend.shift(); if (r) r(false); }, answerAsk() {},
    server: { start: async () => ({ callId: 'c1', held: [] }), heartbeat: async () => ({ held: [] }), mode: async () => {}, end: async () => ({ held: [] }), decide: async () => {} },
    ui: { state: (n) => h.states.push(n), toast() {}, reply: (k) => h.replies.push(k) },
    log: (kind, fields) => h.logs.push({ kind, ...fields }),
  };
  Object.assign(h.deps, over || {});
  h.call = voiceCreateCall(h.deps);
  h.kinds = (k) => h.logs.filter(l => l.kind === k);
  return h;
}
async function replyPlaying(over) {
  const h = harness(over);
  assert.strictEqual(await h.call.start(), true);
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'hello there' }); await tick();
  h.call.onReplyText('Thanks for the correction. ', false); await tick();
  assert.deepStrictEqual(h.spoken, ['Thanks for the correction.']);
  return h;
}

test('the controller works without deps.log', async () => {
  const h = harness({ log: undefined });
  assert.strictEqual(await h.call.start(), true);
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'hi' }); await tick();
  assert.deepStrictEqual(h.sent, ['hi']);
});

test('state changes, mute and standby are logged', async () => {
  const h = harness();
  await h.call.start();
  h.vadHandlers.onSpeechStart();
  assert.ok(h.kinds('state').some(l => l.to === 'hearing'));
  h.vadHandlers.onSpeechEnd({ text: 'hello' }); await tick();
  assert.ok(h.kinds('state').some(l => l.to === 'thinking'));
  h.call.setMuted(true); h.call.setMuted(false);
  assert.deepStrictEqual(h.kinds('mute').map(l => l.on), [true, false]);
  for (const l of h.logs) assert.ok(!/hello/.test(JSON.stringify(l)), 'no words');
});

test('reply.read: sentences read, held back, the rule and whether a note is spoken', async () => {
  const h = harness();
  await h.call.start();
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'hello there' }); await tick();
  h.call.onReplyText('You have three meetings tomorrow. The first is at nine.\n\n| Time | Meeting |\n|---|---|\n| 09:00 | Standup |\n| 13:30 | Review |\n', true);
  await tick();
  const r = h.kinds('reply.read');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].sentences, 2);
  assert.ok(r[0].held >= 1, 'something is held back for the chat');
  assert.strictEqual(r[0].rule, 'note.table');
  assert.strictEqual(r[0].note, true);
  h.call.onReplyText('You have three meetings tomorrow. The first is at nine.\n\n| Time | Meeting |\n|---|---|\n| 09:00 | Standup |\n| 13:30 | Review |\n', true);
  assert.strictEqual(h.kinds('reply.read').length, 1, 'once per reply');
  // a plain reply: all read, nothing held, no note
  const g = harness();
  await g.call.start();
  g.vadHandlers.onSpeechStart(); g.vadHandlers.onSpeechEnd({ text: 'hi' }); await tick();
  g.call.onReplyText('It is sunny. Take a coat.', true); await tick();
  const p = g.kinds('reply.read')[0];
  assert.deepStrictEqual([p.sentences, p.held, p.rule, p.note], [2, 0, 'whole-reply', false]);
  for (const l of [...h.logs, ...g.logs]) assert.ok(!/meetings|sunny|coat|Standup/.test(JSON.stringify(l)), 'no words of the reply');
  // a list: another rule
  const k = harness();
  await k.call.start();
  k.vadHandlers.onSpeechStart(); k.vadHandlers.onSpeechEnd({ text: 'hi' }); await tick();
  k.call.onReplyText('Three things to check before Friday.\n\n- Invoice 2024-0815 for $1,240.50\n- Order #A77-K19 shipped 11/12\n- Renew cert at /etc/ssl/site.pem', true); await tick();
  const q = k.kinds('reply.read')[0];
  assert.strictEqual(q.rule, 'note.list'); assert.strictEqual(q.note, true); assert.ok(q.held >= 3);
});

test('barge.echo: the reply\'s own words heard over it, with the reason', async () => {
  const h = await replyPlaying({ echoGuard: true });
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: 'thanks for the correc' });
  await tick();
  const e = h.kinds('barge.echo');
  assert.strictEqual(e.length, 1);
  assert.strictEqual(e[0].reason, 'text-match');
  assert.ok(h.kinds('speech.start').some(l => l.playing === true));
  assert.ok(h.kinds('speech.end').length >= 1);
  assert.strictEqual(h.kinds('barge.accepted').length, 0);
  for (const l of h.logs) assert.ok(!/correc/.test(JSON.stringify(l)), 'no words');
});

test('barge.accepted: other words said over the reply', async () => {
  const h = await replyPlaying({ echoGuard: true });
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: 'stop please wait a moment' });
  await tick();
  const a = h.kinds('barge.accepted');
  assert.strictEqual(a.length, 1);
  assert.strictEqual(typeof a[0].chars, 'number');
  assert.ok(h.kinds('barge.cut').length >= 1, 'the reply was cut');
  assert.strictEqual(h.kinds('barge.echo').length, 0);
});

test('barge.short: a filler said over the reply', async () => {
  const h = await replyPlaying({ echoGuard: true });
  h.vadHandlers.onSpeechStart();
  h.vadHandlers.onSpeechEnd({ text: 'um' });
  await tick();
  assert.strictEqual(h.kinds('barge.short').length, 1);
  assert.strictEqual(h.kinds('barge.accepted').length, 0);
});

test('barge.ignored: speech while muted, and a misfire, with a reason', async () => {
  const h = await replyPlaying();
  h.call.setMuted(true);
  h.vadHandlers.onSpeechStart();
  assert.deepStrictEqual(h.kinds('barge.ignored').map(l => l.reason), ['muted']);
  h.call.setMuted(false);
  const g = await replyPlaying();
  g.vadHandlers.onSpeechStart();   // cuts the reply
  g.vadHandlers.onMisfire();
  assert.deepStrictEqual(g.kinds('barge.ignored').map(l => l.reason), ['misfire']);
});

test('the lib block carries the log, and every kind and field the controller writes is a token or a number', async () => {
  const h = await replyPlaying({ echoGuard: true });
  h.vadHandlers.onSpeechStart(); h.vadHandlers.onSpeechEnd({ text: 'stop please wait a moment' }); await tick();
  const log = voiceCallLogCreate({ now: () => 0 });
  for (const l of h.logs) { const { kind, ...f } = l; assert.strictEqual(log.add(kind, f), true, kind); }
  assert.ok(!log.text({}).includes('(text removed)'), 'the controller never passes a string that has to be removed');
});

// ---- the pages ----
const BEGIN = '// ── voice call (begin) ──', END = '// ── voice call (end) ──';
const block = (src) => { const a = src.indexOf(BEGIN), b = src.indexOf(END); assert.ok(a > 0 && b > a); return src.slice(a + BEGIN.length, b).split('\n').map(l => (l.startsWith('    ') && src === app ? l.slice(4) : l)).join('\n').trim(); };
const app = read('app.js'), mob = read('mobile.js'), lib = read('lib/ui-voice-call.js'), html = read('mobile.html');

test('the synced block in app.js and mobile.js equals the lib\'s, and has the log', () => {
  const l = block(lib);
  assert.ok(l.includes('function voiceCallLogCreate'));
  assert.strictEqual(block(mob), l);
  assert.strictEqual(block(app), l);
});

test('mobile.html: the Copy call details button right after #cp-help, with its status; also on the call-ended bar; own rules (Simple keeps it)', () => {
  assert.ok(html.includes('>Copy call details</button>'));
  const help = html.indexOf('<p id="cp-help">'), btn = html.indexOf('id="cp-copy"'), end = html.indexOf('</p>', help);
  assert.ok(btn > end && btn - end < 120, 'right after #cp-help');
  assert.ok(html.indexOf('id="cp-copy-status"') > btn);
  assert.ok(/id="cp-copy-text"[^>]*readonly/.test(html) && /id="cp-copy-text"[^>]*hidden/.test(html), 'a read-only box, hidden at first');
  assert.ok(html.indexOf('id="cp-copy"') > html.indexOf('id="call-panel"') && html.indexOf('id="cp-copy"') < html.indexOf('id="composer"'));
  assert.ok(!/class="cp-actions"[^]*?id="cp-copy"[^]*?<\/div>\s*<p id="cp-help"/.test(html), 'not on the main button row');
  const ceb = html.slice(html.indexOf('id="call-ended-bar"'), html.indexOf('id="call-panel"'));
  assert.ok(ceb.includes('id="ceb-copy"') && ceb.includes('>Copy call details</button>'));
  assert.ok(/compact #cp-copy-row/.test(html), 'hidden in the compact panel like #cp-help');
  const simple = html.slice(html.indexOf('html.mm-simple #voice-strip'), html.indexOf('html.mm-simple .simple-wait'));
  assert.ok(!/cp-copy|cd-row|cd-copy/.test(simple), 'Simple does not hide it');
});

test('mobile.js: the voice sheet button has the same words, the copy uses navigator.clipboard.writeText, the refusal shows the text', () => {
  assert.ok(mob.includes('<button type="button" class="vs-btn vs-copy-log">Copy call details</button>'));
  assert.ok(/navigator\.clipboard\.writeText\(text\)/.test(mob));
  assert.ok(mob.includes("'Copied'") && mob.includes('3000'));
  assert.ok(mob.includes("'Could not copy: select the text below'"));
  assert.ok(/areaEl\.value = text; areaEl\.hidden = false/.test(mob));
  assert.ok(/voiceCallLogWire\(\$\('ceb-copy'\)/.test(mob), 'the call ended bar button is wired');
  assert.ok(/let voiceLastCallLog = null/.test(mob) && /voiceLastCallLog = vc\.log/.test(mob), 'the last call\'s log is kept in memory after teardown');
  assert.ok(!/localStorage[^;\n]*voiceLastCallLog|voiceLastCallLog[^;\n]*(localStorage|fetch|api\()/.test(mob), 'never stored or sent');
});

// A small page sandbox: the copy functions run for real with a fake clipboard.
test('copy: Copied for 3 s; a refused clipboard shows the text in the read-only box', async () => {
  const a = mob.indexOf('function voiceCallLogMeta()'), b = mob.indexOf('function voiceCallLogWire(');
  const src = mob.slice(a, b);
  const timers = [];
  let clip = null, refuse = false;
  const nav = { userAgent: 'UA', clipboard: { writeText: async (t) => { if (refuse) throw new Error('NotAllowed'); clip = t; } } };
  const state = { call: null };
  const make = new Function('navigator', 'voiceStatus', 'hubVersion', 'location', 'matchMedia', 'setTimeout', 'clearTimeout', 'voiceCallLogCurrent',
    src + '\nreturn { voiceCallLogCopy, voiceCallLogText };');
  const log = voiceCallLogCreate({ now: () => 0 });
  log.add('call.start', { ios: true });
  const f = make(nav, { stt: { engine: 'local', model: 'base.en' }, tts: { engine: 'local' } }, { version: '5.1.0', commit: 'abcdef1234567890' }, { origin: 'https://m.example' }, () => ({ matches: true }),
    (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, () => {}, () => log);
  const status = { textContent: '' }, area = { hidden: true, value: '', focus() {}, select() { this.selected = true; } };
  assert.strictEqual(await f.voiceCallLogCopy(status, area), true);
  assert.ok(clip.startsWith(FIRST) && clip.includes('mode: home-screen app') && clip.includes('speech-to-text: local base.en') && clip.includes('origin: https://m.example') && clip.includes('+0.0s call.start ios=true'));
  assert.ok(clip.includes('app version: 5.1.0 (commit abcdef123456)'));
  assert.strictEqual(status.textContent, 'Copied');
  assert.strictEqual(timers[0].ms, 3000);
  timers[0].fn(); assert.strictEqual(status.textContent, '');
  refuse = true;
  assert.strictEqual(await f.voiceCallLogCopy(status, area), false);
  assert.strictEqual(status.textContent, 'Could not copy: select the text below');
  assert.strictEqual(area.hidden, false); assert.strictEqual(area.value, clip); assert.strictEqual(area.selected, true);
});

test('what ended the call: every path records call.end with its by= token before teardown', () => {
  const s = mob;
  const fn = (name) => { const i = s.indexOf('function ' + name + '('); assert.ok(i > 0, name); return s.slice(i, i + 900); };
  assert.ok(/voiceCallEndLog\(vc, typeof by === 'string' \? by : 'hangup\.tap'\)/.test(fn('voiceCallHangUp')));
  assert.ok(/voiceCallEndLog\(vc, reason === 'link' \? 'link\.giveup' : reason === 'hidden\.timeout' \|\| reason === 'resume\.failed' \? reason : 'release\.'/.test(fn('voiceCallRelease')));
  assert.ok(/voiceCallEndLog\(vc, 'teardown\.other'\)/.test(fn('voiceCallTeardown')));
  assert.ok(/voiceCallHangUp\('server\.' \+ r\.status\)/.test(s));
  assert.ok(/voiceCallHangUp\('hub\.ended'\)/.test(s));
  assert.ok(/voiceCallHangUp\('media\.' \+ a\)/.test(s));
  assert.ok(/voiceCallRelease\('stall'\)/.test(s) && /voiceCallRelease\('hidden\.timeout'\)/.test(s) && /voiceCallRelease\('resume\.failed'\)/.test(s) && /voiceLeaveApp\('pagehide'\)/.test(s) && /voiceLeaveApp\('freeze'\)/.test(s) && /voiceCallRelease\('link'\)/.test(s));
});

// ── Review fixes before publishing (privacy of the device lines, stale copy boxes, shared audio contexts, late results) ──

test('text(): engine, model, version, commit and origin are short tokens; a path or free text never gets out', () => {
  const log = voiceCallLogCreate({ now: () => 0 });
  const secrets = ['/home/sam/models/voice.onnx', 'C:\\Users\\Sam Smith\\voice.onnx', 'local /Users/patient-a/tts/m.onnx'];
  for (const model of secrets) {
    const t = log.text({ userAgent: 'UA', stt: model, tts: 'local ' + model, version: '5.1.0?user=sam', commit: 'abc def', origin: 'https://x.example/sam?q=1' });
    for (const bit of ['sam', 'Sam', 'Smith', 'patient-a', 'voice.onnx', 'm.onnx', 'user=', 'abc def', '/sam', 'q=1']) assert.ok(!t.includes(bit), bit + ' in ' + t);
    assert.ok(t.includes('speech-to-text: (text removed)'), t);
    assert.ok(t.includes('text-to-speech: (text removed)'), t);
    assert.ok(t.includes('app version: (text removed) (commit (text removed))'), t);
    assert.ok(t.includes('origin: (text removed)'), t);
  }
  const ok = log.text({ stt: 'local base.en', tts: 'openai gpt-4o-mini-tts', version: '5.12.0', commit: '3220dd49abcdef', origin: 'http://192.0.2.10:3000' });
  assert.ok(ok.includes('speech-to-text: local base.en') && ok.includes('text-to-speech: openai gpt-4o-mini-tts'), ok);
  assert.ok(ok.includes('app version: 5.12.0 (commit 3220dd49abcd)') && ok.includes('origin: http://192.0.2.10:3000'), ok);
  assert.ok(log.text({ tts: 'local ' + 'x'.repeat(41) }).includes('text-to-speech: local (text removed)'));
});

test('microphone reasons: only the fixed codes the microphone reports; anything else (a device label) is "other"', () => {
  assert.deepStrictEqual(C.VOICE_MIC_REASONS, ['ended', 'devicechange', 'bluetooth', 'manual', 'choose']);
  for (const r of C.VOICE_MIC_REASONS) assert.strictEqual(C.voiceMicReason(r), r);
  for (const r of ['AirPods Pro (Sam)', 'unknown', '', null, undefined, 42]) assert.strictEqual(C.voiceMicReason(r), 'other');
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-voice-call.js'), 'utf8');
  for (const k of ['mic.lost', 'mic.back', 'mic.changed']) assert.ok(lib.includes("log('" + k + "', { reason: voiceMicReason(ev.reason) })"), k);
  assert.ok(!/reason: typeof ev\.reason === 'string' \? ev\.reason/.test(lib));
});

function copyHarness() {
  const a = mob.indexOf('function voiceCallLogMeta()'), b = mob.indexOf('function voiceCallLogPaint(');
  const src = mob.slice(a, b);
  let current = null, pending = null, refuse = false;
  const nav = { userAgent: 'UA', clipboard: { writeText: (t) => new Promise((res, rej) => { pending = { res, rej, t }; if (refuse) { pending = null; rej(new Error('NotAllowed')); } }) } };
  const make = new Function('navigator', 'voiceStatus', 'hubVersion', 'location', 'matchMedia', 'setTimeout', 'clearTimeout', 'voiceCallLogCurrent',
    src + '\nreturn { voiceCallLogCopy, voiceCallLogWire, voiceCallLogReset };');
  const f = make(nav, {}, null, { origin: 'https://m.example' }, () => ({ matches: false }), () => 1, () => {}, () => current);
  const box = () => ({ status: { textContent: '' }, area: { hidden: true, value: '', focus() {}, select() {} } });
  const boxes = [box(), box(), box()];
  for (const x of boxes) f.voiceCallLogWire(null, x.status, x.area);
  return { f, boxes, setLog: (l) => { current = l; }, refuse: (v) => { refuse = v; }, pending: () => pending };
}

test('copy boxes: a new call clears all three, so call A\'s details never show while reporting call B', async () => {
  const h = copyHarness();
  const A = voiceCallLogCreate({ now: () => 0 }); A.add('call.start', { ios: true });
  h.setLog(A); h.refuse(true);
  for (const x of h.boxes) assert.strictEqual(await h.f.voiceCallLogCopy(x.status, x.area), false);
  assert.ok(h.boxes.every((x) => !x.area.hidden && x.area.value.includes('call.start')));
  h.f.voiceCallLogReset();   // call B starts
  assert.ok(h.boxes.every((x) => x.area.hidden && x.area.value === '' && x.status.textContent === ''));
  assert.ok(/voiceCallLogReset\(\);[^\n]*\n\s*vc\.log = typeof voiceCallLogCreate/.test(mob), 'a call start clears the boxes before its log exists');
});

test('copy boxes: a clipboard answer for call A that arrives after call B began writes nothing on screen', async () => {
  const h = copyHarness();
  const A = voiceCallLogCreate({ now: () => 0 }); A.add('call.start', {});
  h.setLog(A);
  const x = h.boxes[0];
  const done = h.f.voiceCallLogCopy(x.status, x.area);
  await Promise.resolve();
  h.f.voiceCallLogReset();   // call B starts
  h.setLog(voiceCallLogCreate({ now: () => 0 }));
  h.pending().res();
  assert.strictEqual(await done, true);
  assert.strictEqual(x.status.textContent, '', 'no "Copied" on call B\'s row');
  assert.strictEqual(x.area.hidden, true);
});

function ctxHarness() {
  const a = mob.indexOf('const voiceCtxIds = new WeakMap();'), b = mob.indexOf('function voiceCtxScan(vc) {');
  const body = 'let voiceCall = null;\n' + mob.slice(a, b) + '\nreturn { watch: voiceCtxWatch, unwatch: voiceCtxUnwatch, setCall: (v) => { voiceCall = v; } };';
  const h = new Function('voiceLogTo', body)((vc, k, f) => vc.lines.push([k, f]));
  const ctx = { state: 'running', sampleRate: 48000, ls: new Set(), addEventListener(t, fn) { if (t === 'statechange') this.ls.add(fn); }, removeEventListener(t, fn) { if (t === 'statechange') this.ls.delete(fn); },
    change(s) { this.state = s; for (const fn of [...this.ls]) fn(); } };
  return { h, ctx, call: () => ({ log: {}, lines: [] }) };
}

test('audio contexts: watched per call: two calls in a row on one shared context both log its starting state and changes; teardown removes the listener', () => {
  const { h, ctx, call } = ctxHarness();
  const A = call(); h.setCall(A); h.watch(A, ctx); h.watch(A, ctx);
  ctx.change('suspended');
  assert.deepStrictEqual(A.lines.map((l) => [l[0], l[1].to, !!l[1].initial]), [['ctx.state', 'running', true], ['ctx.state', 'suspended', false]]);
  h.unwatch(A); h.setCall(null);
  assert.strictEqual(ctx.ls.size, 0, 'call A no longer listens');
  const B = call(); h.setCall(B); h.watch(B, ctx);
  ctx.change('running');
  assert.deepStrictEqual(B.lines.map((l) => [l[0], l[1].to, !!l[1].initial]), [['ctx.state', 'suspended', true], ['ctx.state', 'running', false]]);
  assert.strictEqual(B.lines[0][1].id, A.lines[0][1].id, 'the same context keeps its number');
  assert.strictEqual(A.lines.length, 2, 'nothing more reaches call A');
  assert.ok(/voiceCtxUnwatch\(vc\);/.test(mob.slice(mob.indexOf('function voiceCallTeardown('), mob.indexOf('function voiceCallTeardown(') + 1500)));
});

test('late results: a link probe started in call A that answers after call B began writes nothing to B (or A)', async () => {
  const a = mob.indexOf('function voiceLinkProbe(opts) {'), b = mob.indexOf('// A network failure (fetch threw a TypeError');
  let answer;
  const body = 'let voiceCall = null;\n' + mob.slice(a, b) + '\nreturn { probe: voiceLinkProbe, setCall: (v) => { voiceCall = v; } };';
  const lines = [];
  const h = new Function('voiceLogTo', 'voiceUp', 'fetch', 'setTimeout', 'clearTimeout', 'AbortController', body)(
    (vc, k, f) => lines.push([vc.name, k, f]), { seq: 0, n: 0 }, () => new Promise((res) => { answer = res; }), () => 1, () => {}, undefined);
  const A = { name: 'A', log: {} }, B = { name: 'B', log: {} };
  h.setCall(A);
  const p = h.probe({});
  h.setCall(B);
  answer({ status: 200 });
  assert.strictEqual(await p, true);
  assert.deepStrictEqual(lines, []);
  h.setCall(A);
  const q = h.probe({}); answer({ status: 200 }); await q;
  assert.deepStrictEqual(lines.map((l) => [l[0], l[1], l[2].result]), [['A', 'link.probe', 'ok']], 'a probe in the same call is still logged');
  assert.ok(mob.includes("if (linkOwner && voiceCall === linkOwner) voiceLogTo(linkOwner, 'timeout', { what: 'tts-fetch' });"), 'the read-aloud fetch timeout goes to the call that asked, only while it is up');
  assert.ok(!/voiceLog\('link\.probe'|voiceLog\('timeout', \{ what: 'tts-fetch' \}/.test(mob));
});

test('text(): the second line says in plain words what else is included (the browser type and this Maestro\'s web address)', () => {
  assert.strictEqual(C.VOICE_LOG_SECOND_LINE, 'It also includes the type of browser and the web address of this Maestro.');
  const lines = voiceCallLogCreate({ now: () => 0 }).text({}).split('\n');
  assert.strictEqual(lines[0], FIRST);
  assert.strictEqual(lines[1], C.VOICE_LOG_SECOND_LINE);
  for (const f of ['app.js', 'mobile.js']) assert.ok(read(f).includes("const VOICE_LOG_SECOND_LINE = 'It also includes the type of browser and the web address of this Maestro.';"), f);
});

test('event values: a slash is never kept (no caller needs one), so a path-like value prints as removed', () => {
  const log = voiceCallLogCreate({ now: () => 0 });
  log.add('state', { to: 'a/b', was: 'home/sam', ok: 'idle' });
  const last = log.text({}).split('\n').pop();
  assert.strictEqual(last, '+0.0s state to=(text removed) was=(text removed) ok=idle');
});
