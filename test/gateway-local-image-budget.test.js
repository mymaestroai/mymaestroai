'use strict';
// Pictures to a LOCAL vision engine: look once, note, carry the note.
//  - A picture is sent in full only on the step it arrives (messages after the last assistant message, and everything in the
//    newest user message). A short background call to the same model describes it; the note is cached by a hash of the picture.
//  - Every older picture is replaced by a text part carrying that note (or a placeholder when there is none).
//  - The newest-N cut (limitImages) and the media_budget_exceeded retry stay as the safety net AFTER that step.
// Cloud providers always get every picture and no note calls.
//  - The conversation request goes FIRST and never waits for a note; note calls are queued after it completed (a stream: after it
//    ended), one at a time per engine, and are cancelled with the conversation. Notes are keyed by the picture BYTES + model +
//    route; pictures behind an http(s) URL are never reused. A refused single picture is not retried with zero pictures.
//    Because notes now run after the request, tests that need a note from an earlier step `await gw.notesIdle()` first.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('gateway-local-image-budget-iso-');

// GW_SRC_FILE / LM_SRC_FILE: run the same tests against another version of the two files (the fail-before proof loads HEAD's).
if (process.env.GW_SRC_FILE) fs.copyFileSync(process.env.GW_SRC_FILE, path.join(ISO.lib, 'gateway-client.js'));
if (process.env.LM_SRC_FILE) fs.copyFileSync(process.env.LM_SRC_FILE, path.join(ISO.lib, 'local-models.js'));

const BUDGET_400 = { status: 400, body: { error: { code: 'media_budget_exceeded', message: 'vision raw patches exceed processor budget' } } };
const PIC = (n) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,AAAA${n}` } });
const DROPPED = "[earlier picture not re-sent: the local model's picture limit]";
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// A stand-in OpenAI-compatible server; reply(body, n) -> undefined (answer) | { status, body }.
function standIn(reply = () => undefined) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      bodies.push(body);
      const r = reply(body, bodies.length);
      if (r) { res.writeHead(r.status, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(r.body)); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, bodies, url: `http://127.0.0.1:${server.address().port}` })));
}

// 40 older messages with a picture each (user/assistant alternating), then a user message with `extra` new pictures.
function history(extra = 1) {
  const msgs = [{ role: 'user', content: 'start' }];
  for (let i = 0; i < 40; i++) msgs.push({ role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `step ${i}` }, PIC(i)] });
  msgs.push({ role: 'user', content: [{ type: 'text', text: 'now' }, ...Array.from({ length: extra }, (_, k) => PIC(100 + k))] });
  return msgs;
}
// user, assistant tool call, tool result carrying n NEW pictures (tags 300..)
const fresh = (n) => [{ role: 'user', content: 'look' }, { role: 'assistant', content: 'calling the camera tool' }, { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'ok' }, ...Array.from({ length: n }, (_, k) => PIC(300 + k))] }];
// the history of a tool loop at step k (1-based): k tool calls, each with a tool result with its own picture (tag s)
function loopHistory(k) {
  const msgs = [{ role: 'user', content: 'check the cameras' }];
  for (let s = 0; s < k; s++) {
    msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${s}`, type: 'function', function: { name: 'snap', arguments: '{}' } }] });
    msgs.push({ role: 'tool', tool_call_id: `c${s}`, content: [{ type: 'text', text: `saved /tmp/shots/cam_${s}.jpg` }, PIC(s)] });
  }
  return msgs;
}
const parts = (body) => body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
const imgs = (body) => parts(body).filter(p => p.type === 'image_url');
const texts = (body) => parts(body).filter(p => p.type === 'text' && p.text === DROPPED);
const seen = (body) => parts(body).filter(p => p.type === 'text' && /^\[picture seen earlier/.test(p.text)).map(p => p.text);
const tag = (p) => p.image_url.url.replace(/^.*AAAA/, '');
const isNoteRequest = (b) => !!(b && b.messages && b.messages[0] && Array.isArray(b.messages[0].content) && b.messages[0].content[0] && b.messages[0].content[0].text === gw.NOTE_PROMPT);

let gw, settings, lm, telemetry;
let describeCalls = [];
const log = console.log, warn = console.warn, error = console.error;
test.before(() => {
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  gw = require(path.join(ISO.lib, 'gateway-client'));
  settings = require(path.join(ISO.lib, 'settings'));
  lm = require(path.join(ISO.lib, 'local-models')).getLocalModels();
  telemetry = require(path.join(ISO.lib, 'model-telemetry'));
});
test.after(() => { console.log = log; console.warn = warn; console.error = error; if (gw.noteConfig) gw.noteConfig.describe = null; });
// every test starts with an empty note cache and a stand-in describer that answers `note <tag>` (no network)
test.beforeEach(() => {
  describeCalls = [];
  gw.imageNoteCache.reset();
  gw.noteConfig.timeoutMs = 20000;
  gw.noteConfig.describe = async (part) => { describeCalls.push(tag(part)); return `note ${tag(part)}`; };
});

// no note call of one test runs on into the next
test.afterEach(async () => { gw.noteConfig.timeoutMs = Math.min(gw.noteConfig.timeoutMs, 300); await gw.notesIdle(); });

const ask = (model, messages) => gw.chatCompletion(messages, { model, noRetries: true });
const idle = () => gw.notesIdle();
// a picture with real, distinct bytes (the PIC(n) texts are not canonical base64)
const REAL = (name, mime = 'image/png') => ({ type: 'image_url', image_url: { url: `data:${mime};base64,${Buffer.from('bytes-of-' + name).toString('base64')}` } });
const URLPIC = (u) => ({ type: 'image_url', image_url: { url: u } });
const toolStep = (...pics) => [{ role: 'user', content: 'look' }, { role: 'assistant', content: 'calling the camera tool' }, { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'ok' }, ...pics] }];
// the step after toolStep: that picture is now older
const nextStep = (...pics) => [...toolStep(...pics), { role: 'assistant', content: 'seen' }, { role: 'user', content: 'and?' }];

// ── the note step ───────────────────────────────────────────────────────

test('40 steps of a tool loop: every picture is sent in full exactly once, later steps carry its note, exactly 40 note calls', async () => {
  gw.noteConfig.describe = async (part) => { describeCalls.push(tag(part)); await sleep(3); return `note ${tag(part)}`; };
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    for (let k = 1; k <= 40; k++) {
      const msgs = loopHistory(k);
      const before = JSON.stringify(msgs);
      await ask('lmstudio/vision', msgs);
      await idle();   // changed on purpose: a note is written AFTER the conversation request, so the next step finds it ready once the queue is idle
      assert.strictEqual(JSON.stringify(msgs), before, "the caller's messages are not changed");
      const body = s.bodies[k - 1];
      assert.deepStrictEqual(imgs(body).map(tag), [String(k - 1)], `step ${k}: only the new picture is sent in full`);
      assert.strictEqual(seen(body).length, k - 1, `step ${k}: every older picture is a note`);
      if (k > 1) {
        assert.ok(seen(body).includes(`[picture seen earlier, file /tmp/shots/cam_0.jpg: note 0]`), 'name and note are carried');
        assert.ok(seen(body).includes(`[picture seen earlier, file /tmp/shots/cam_${k - 2}.jpg: note ${k - 2}]`), 'the previous step\'s note is there (ready, the queue was idle)');
      }
    }
    assert.strictEqual(s.bodies.length, 40, 'note calls are injected here, so the server saw only the 40 main requests');
    const full = {};
    for (const b of s.bodies) for (const p of imgs(b)) full[tag(p)] = (full[tag(p)] || 0) + 1;
    assert.strictEqual(Object.keys(full).length, 40);
    assert.ok(Object.values(full).every(n => n === 1), 'each picture in full exactly once');
    assert.strictEqual(describeCalls.length, 40, 'exactly 40 note calls');
    assert.strictEqual(new Set(describeCalls).size, 40);
  } finally { s.server.close(); }
});

test('with the real note call: the server sees the note request (same model, short, temperature 0, no stream) and later requests carry its text', async () => {
  gw.noteConfig.describe = null;   // the real call
  const s = await standIn((b) => isNoteRequest(b) ? { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'a red car at a gate, 04:12' } }] } } : undefined);
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision', loopHistory(1));
    for (let i = 0; i < 100 && !s.bodies.some(isNoteRequest); i++) await sleep(10);
    const note = s.bodies.find(isNoteRequest);
    assert.ok(note, 'a note request arrived');
    assert.strictEqual(note.model, 'vision');
    assert.strictEqual(note.stream, false);
    assert.strictEqual(note.temperature, 0);
    assert.ok(note.max_tokens > 0 && note.max_tokens <= 300);
    assert.deepStrictEqual(imgs(note).map(tag), ['0'], 'just the one picture');
    assert.strictEqual(note.messages.length, 1);
    for (let i = 0; i < 100 && !gw.imageNoteCache.map.size; i++) await sleep(10);
    await ask('lmstudio/vision', loopHistory(2));
    const main = s.bodies.filter(b => !isNoteRequest(b));
    assert.deepStrictEqual(seen(main[1]), ['[picture seen earlier, file /tmp/shots/cam_0.jpg: a red car at a gate, 04:12]']);
  } finally { s.server.close(); }
});

test('a repeated identical picture: cache hit, no second note call; in-flight calls are shared', async () => {
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision', fresh(1));
    await idle();   // changed on purpose: the note is written after the request
    await ask('lmstudio/vision', [{ role: 'user', content: 'again' }, { role: 'assistant', content: 'camera again' }, { role: 'tool', tool_call_id: 'c2', content: [PIC(300)] }]);
    assert.deepStrictEqual(describeCalls, ['300'], 'one call for the same picture');
    // two requests at once with the same new picture share one call
    gw.imageNoteCache.reset(); describeCalls = [];
    gw.noteConfig.describe = async (part) => { describeCalls.push(tag(part)); await sleep(20); return 'slow note'; };
    await Promise.all([ask('lmstudio/vision', fresh(1)), ask('lmstudio/vision', fresh(1))]);
    await idle();
    assert.strictEqual(describeCalls.length, 1);
    // and the picture, now older, is noted from the cache without a call
    await ask('lmstudio/vision', [...fresh(1), { role: 'assistant', content: 'seen' }, { role: 'user', content: 'and?' }]);
    assert.strictEqual(describeCalls.length, 1);
    assert.deepStrictEqual(seen(s.bodies[s.bodies.length - 1]), ['[picture seen earlier: slow note]']);
  } finally { s.server.close(); }
});

test('the note cache keeps at most 500 entries (least recently used out)', () => {
  for (let i = 0; i < 501; i++) gw.imageNoteCache.set(`h${i}`, `n${i}`);
  assert.strictEqual(gw.imageNoteCache.map.size, 500);
  assert.strictEqual(gw.imageNoteCache.get('h0'), undefined);
  assert.strictEqual(gw.imageNoteCache.get('h500'), 'n500');
});

test('a failing note call: the main request is still sent, the older picture stays in full, nothing is cached', async () => {
  gw.noteConfig.describe = async (part) => { describeCalls.push(tag(part)); throw new Error('engine busy'); };
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    const res = await ask('lmstudio/vision', loopHistory(1));
    assert.strictEqual(res.choices[0].message.content, 'ok');
    assert.deepStrictEqual(imgs(s.bodies[0]).map(tag), ['0']);
    await idle();
    assert.strictEqual(gw.imageNoteCache.map.size, 0, 'a failure caches nothing');
    await ask('lmstudio/vision', loopHistory(2));
    await idle();
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(imgs(s.bodies[1]).map(tag), ['0', '1']);
    assert.deepStrictEqual(seen(s.bodies[1]), []);
    assert.deepStrictEqual(describeCalls, ['0', '1', '0'], 'the failed picture is tried once more later');
  } finally { s.server.close(); }
});

test('a note call that never answers is abandoned at its timeout; the conversation never waits for it and gets the picture in full meanwhile', async () => {
  // changed on purpose: the later request no longer waits (up to the timeout) for the pending note; it sends the picture in full at once
  let aborted = false;
  gw.noteConfig.timeoutMs = 60;
  gw.noteConfig.describe = (part, ctx, signal) => { describeCalls.push(tag(part)); signal.addEventListener('abort', () => { aborted = true; }); return new Promise(() => {}); };
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision', loopHistory(1));   // main request is not held up by the note
    assert.strictEqual(s.bodies.length, 1);
    await ask('lmstudio/vision', loopHistory(2));
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(seen(s.bodies[1]), []);
    assert.deepStrictEqual(imgs(s.bodies[1]).map(tag), ['0', '1']);
    await idle();
    assert.ok(aborted, 'the call was aborted at its timeout');
    assert.strictEqual(gw.imageNoteCache.map.size, 0);
  } finally { s.server.close(); }
});

test('a cache miss starts note calls for at most 3 older pictures per request, newest first; pictures without a ready note stay in full', async () => {
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    const msgs = loopHistory(8);   // 7 older pictures never seen (e.g. history from before a restart), 1 new
    await ask('lmstudio/vision', msgs);
    const body = s.bodies[0];
    // pending note: picture kept in full (ho-1813baa1): the cache misses are noted AFTER the request, so this request carried all 8 pictures in full (8 fit the budget)
    assert.deepStrictEqual(imgs(body).map(tag), ['0', '1', '2', '3', '4', '5', '6', '7']);
    assert.strictEqual(seen(body).length, 0);
    await idle();
    assert.deepStrictEqual(describeCalls, ['7', '6', '5', '4'], 'the new one, then 3 older (newest first), one after the other');
    // the next step finds the notes that were written; the pictures without a note stay in full
    await ask('lmstudio/vision', loopHistory(9));
    const sn2 = seen(s.bodies[1]);
    assert.ok(sn2.includes('[picture seen earlier, file /tmp/shots/cam_6.jpg: note 6]'));
    assert.strictEqual(sn2.length, 4, 'notes for 4..7 only');
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(imgs(s.bodies[1]).map(tag), ['0', '1', '2', '3', '8']);
  } finally { s.server.close(); }
});

test('the pictures of the newest user message are sent in full even when an assistant message comes after them, and when there are many', async () => {
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, PIC(1), PIC(2)] }, { role: 'assistant', content: 'let me think' }];
    await ask('lmstudio/vision', msgs);
    assert.deepStrictEqual(imgs(s.bodies[0]).map(tag), ['1', '2']);
    assert.strictEqual(seen(s.bodies[0]).length, 0);
    // an older user message's pictures are old; the newest user message's are new
    const mix = [{ role: 'user', content: [PIC(5)] }, { role: 'assistant', content: 'a' }, { role: 'user', content: [PIC(6)] }, { role: 'assistant', content: 'b' }];
    await ask('lmstudio/vision', mix);
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(imgs(s.bodies[1]).map(tag), ['5', '6']);
    assert.strictEqual(seen(s.bodies[1]).length, 0);
    // many: all kept, beyond the budget of 8
    const many = [{ role: 'user', content: 'x' }, { role: 'assistant', content: [PIC(1)] }, { role: 'user', content: Array.from({ length: 11 }, (_, k) => PIC(200 + k)) }];
    await ask('lmstudio/vision', many);
    const sent = imgs(s.bodies[2]);
    assert.strictEqual(sent.length, 11);
    assert.ok(sent.every(p => Number(tag(p)) >= 200));
    // PIC(1) was a new picture in the first request, so its note is ready by now: still a note (unchanged expectation)
    assert.strictEqual(seen(s.bodies[2]).length, 1, 'the one older picture is a note');
  } finally { s.server.close(); }
});

test('cloud model: no note calls, all pictures sent in full', async () => {
  const s = await standIn();
  settings.updateSettings({ providers: { openai: { url: s.url, apiKey: 'fake-key-not-real' } } });
  try {
    await ask('openai/gpt-4o', history(1));
    assert.strictEqual(s.bodies.length, 1);
    assert.strictEqual(imgs(s.bodies[0]).length, 41);
    assert.strictEqual(texts(s.bodies[0]).length, 0);
    assert.strictEqual(seen(s.bodies[0]).length, 0);
    assert.strictEqual(describeCalls.length, 0);
    assert.strictEqual(gw.imageNoteCache.map.size + gw.imageNoteCache.pending.size, 0);
  } finally { s.server.close(); }
});

test('note calls are not turns: no telemetry record, no spend gate call, no image-budget recursion', async () => {
  gw.noteConfig.describe = null;   // the real call
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  const was = telemetry.recordRequest;
  let records = 0, gates = 0;
  telemetry.recordRequest = (...a) => { records++; return was.apply(telemetry, a); };
  gw.setSpendGate(() => { gates++; return null; });
  try {
    await ask('lmstudio/vision', [{ role: 'user', content: 'no picture' }]);
    const base = { records, gates };
    await ask('lmstudio/vision', loopHistory(1));
    for (let i = 0; i < 100 && !s.bodies.some(isNoteRequest); i++) await sleep(10);
    await sleep(30);
    assert.ok(s.bodies.some(isNoteRequest), 'the note request did reach the server');
    assert.strictEqual(s.bodies.length, 3, 'two main requests and one note request');
    assert.strictEqual(records - base.records, base.records, 'one more turn recorded, not two');
    assert.strictEqual(gates - base.gates, base.gates, 'the spend gate ran once for that turn, not for the note');
    const note = s.bodies.find(isNoteRequest);
    assert.strictEqual(imgs(note).length, 1, 'the note call carries its one picture in full (never re-noted)');
  } finally { telemetry.recordRequest = was; gw.setSpendGate(null); s.server.close(); }
});

// ── the safety net after the note step (newest-N cut, 400 retry) ────────

test('older pictures of a 40-picture history without ready notes: the newest 8 in full, the rest the dropped placeholder', async () => {
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    const msgs = history(1);
    const before = JSON.stringify(msgs);
    await ask('lmstudio/vision', msgs);
    assert.strictEqual(s.bodies.length, 1);
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(imgs(s.bodies[0]).map(tag), ['33', '34', '35', '36', '37', '38', '39', '100']);
    assert.strictEqual(seen(s.bodies[0]).length, 0);
    assert.strictEqual(texts(s.bodies[0]).length, 33, 'the budget cut dropped the oldest 33');
    assert.strictEqual(JSON.stringify(msgs), before, "the caller's messages are not changed");
  } finally { s.server.close(); }
});

test('limitImages keeps the 8 newest pictures, older ones as a text part (the safety net)', () => {
  const msgs = history(1);
  const out = gw.limitImages(msgs, 8);
  const sent = out.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === 'image_url');
  assert.strictEqual(sent.length, 8);
  assert.strictEqual(tag(sent[sent.length - 1]), '100');
  assert.deepStrictEqual(sent.map(tag).slice(0, 7), ['33', '34', '35', '36', '37', '38', '39']);
  assert.strictEqual(out.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.text === DROPPED).length, 33);
});

test('the streaming path notes and limits pictures the same way (ollama)', async () => {
  const s = await standIn();
  process.env.OLLAMA_URL = s.url;
  try {
    // the stand-in answers JSON; the request body is all that is looked at
    try { await gw.chatCompletionStream(history(1), { model: 'ollama/vision', noRetries: true }); } catch { /* the reply is not a stream */ }
    assert.strictEqual(s.bodies.length, 1);
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(imgs(s.bodies[0]).map(tag), ['33', '34', '35', '36', '37', '38', '39', '100']);
    assert.strictEqual(seen(s.bodies[0]).length, 0);
    // many NEW pictures pass the budget cut
    try { await gw.chatCompletionStream(fresh(10), { model: 'ollama/vision', noRetries: true }); } catch { /* not a stream */ }
    assert.strictEqual(imgs(s.bodies[1]).length, 8);
  } finally { s.server.close(); }
});

test('more new pictures than the budget (tool result with 10): the newest 8 in full, the rest as text', async () => {
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision', fresh(10));
    const sent = imgs(s.bodies[0]);
    assert.strictEqual(sent.length, 8);
    assert.strictEqual(tag(sent[7]), '309');
    assert.strictEqual(texts(s.bodies[0]).length, 2);
  } finally { s.server.close(); }
});

test('input_image parts are limited as well', async () => {
  const msgs = [];
  for (let i = 0; i < 12; i++) msgs.push({ role: 'assistant', content: [{ type: 'input_image', image_url: `data:image/png;base64,${i}` }] });
  msgs.push({ role: 'user', content: 'look' });
  const out = gw.limitImages(msgs, 8);
  assert.strictEqual(out.filter(m => m.content[0] && m.content[0].type === 'input_image').length, 8);
  assert.strictEqual(out.filter(m => m.content[0] && m.content[0].text === DROPPED).length, 4);
  assert.strictEqual(msgs[0].content[0].type, 'input_image', 'the input is not changed');
  // and planNotes handles them: no ready note -> same array (pending note: picture kept in full (ho-1813baa1))
  const ctx = { model: 'lmstudio/x', url: 'http://x' };
  const plan = gw.planNotes(msgs, ctx);
  assert.strictEqual(plan.messages, msgs, 'nothing replaced: the same array');
  assert.strictEqual(plan.jobs.length, 3, 'note jobs are still made for the 3 newest older pictures');
  // once the notes are ready, those older ones become text, no mutation
  for (const j of plan.jobs) gw.imageNoteCache.set(j.key, 'a note');
  const noted = gw.noteImages(msgs, ctx);
  assert.strictEqual(noted.filter(m => Array.isArray(m.content) && m.content[0].type === 'text').length, 3);
  assert.strictEqual(msgs[0].content[0].type, 'input_image');
});

test('maxImages on a local-models entry changes the budget', async () => {
  const s = await standIn();
  const was = { baseUrl: lm.baseUrl, maxImagesFor: lm.maxImagesFor };
  lm.baseUrl = () => s.url;
  lm.maxImagesFor = (id) => (id === 'gemma-vl' ? 3 : 0);
  try {
    assert.strictEqual(gw.localImageBudget('local/gemma-vl'), 3);
    assert.strictEqual(gw.localImageBudget('local/other'), 8);
    assert.strictEqual(gw.localImageBudget('lmstudio/whatever'), 8);
    assert.strictEqual(gw.localImageBudget('openai/gpt-4o'), null);
    await ask('local/gemma-vl', fresh(10));
    assert.strictEqual(imgs(s.bodies[0]).length, 3);
    await ask('local/other', fresh(10));
    assert.strictEqual(imgs(s.bodies[1]).length, 8);
  } finally { Object.assign(lm, was); s.server.close(); }
});

test('validateModel keeps maxImages only when set', () => {
  const { validateModel } = require(path.join(ISO.lib, 'local-models'));
  assert.strictEqual(validateModel({ id: 'a', path: '/x.gguf', maxImages: '5' }).maxImages, 5);
  assert.ok(!('maxImages' in validateModel({ id: 'a', path: '/x.gguf' })));
});

test('400 media_budget_exceeded: exactly one retry with half the pictures; success on the retry is returned', async () => {
  const s = await standIn((b, n) => n === 1 ? BUDGET_400 : undefined);
  process.env.LM_STUDIO_URL = s.url;
  try {
    const res = await ask('lmstudio/vision', fresh(10));
    assert.strictEqual(res.choices[0].message.content, 'ok');
    assert.strictEqual(s.bodies.length, 2);
    assert.strictEqual(imgs(s.bodies[0]).length, 8);
    assert.strictEqual(imgs(s.bodies[1]).length, 4);
    assert.strictEqual(tag(imgs(s.bodies[1]).pop()), '309');
  } finally { s.server.close(); }
});

test('a second media_budget_exceeded is a plain error WITHOUT a number the engine just refused, with the provider error as its cause', async () => {
  // changed on purpose: the old text claimed "can take 4 pictures" although the engine had just refused 4
  const s = await standIn(() => BUDGET_400);
  process.env.LM_STUDIO_URL = s.url;
  try {
    await assert.rejects(() => ask('lmstudio/vision', fresh(10)), (e) => {
      assert.strictEqual(e.message, 'This local model could not take these pictures, even with fewer of them.');
      assert.doesNotMatch(e.message, /\d/, 'no count is claimed');
      assert.strictEqual(e.status, 400);
      assert.ok(e.cause && /media_budget_exceeded/.test(e.cause.message), 'cause keeps the provider error');
      return true;
    });
    assert.strictEqual(s.bodies.length, 2, 'one retry, no more');
  } finally { s.server.close(); }
});

test('one current picture the engine refuses: no retry, a plain "too large" error, exactly one request', async () => {
  const s = await standIn(() => BUDGET_400);
  process.env.LM_STUDIO_URL = s.url;
  try {
    await assert.rejects(() => ask('lmstudio/vision', fresh(1)), (e) => {
      assert.strictEqual(e.message, 'This picture is too large for this local model.');
      assert.strictEqual(e.status, 400);
      assert.ok(e.cause && /media_budget_exceeded/.test(e.cause.message));
      return true;
    });
    assert.strictEqual(s.bodies.length, 1, 'no retry (a retry would have carried no picture)');
  } finally { s.server.close(); }
});

test('the retry never sends zero pictures (2 and 3 pictures: halved to at least 1)', async () => {
  for (const n of [2, 3]) {
    const s = await standIn((b, k) => k === 1 ? BUDGET_400 : undefined);
    process.env.LM_STUDIO_URL = s.url;
    try {
      const res = await ask('lmstudio/vision', fresh(n));
      assert.strictEqual(res.choices[0].message.content, 'ok');
      assert.strictEqual(s.bodies.length, 2);
      assert.strictEqual(imgs(s.bodies[0]).length, n);
      assert.strictEqual(imgs(s.bodies[1]).length, Math.floor(n / 2));
      assert.ok(imgs(s.bodies[1]).length >= 1);
    } finally { s.server.close(); }
  }
  // the pictures of the newest user message are never dropped: nothing fewer is possible, so no retry
  const s = await standIn(() => BUDGET_400);
  process.env.LM_STUDIO_URL = s.url;
  try {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: 'what are these' }, PIC(1), PIC(2), PIC(3)] }];
    await assert.rejects(() => ask('lmstudio/vision', msgs), (e) => e.status === 400 && !/\d/.test(e.message));
    assert.strictEqual(s.bodies.length, 1);
  } finally { s.server.close(); }
});

test('a 400 that is not the media budget is not retried', async () => {
  const s = await standIn(() => ({ status: 400, body: { error: { message: 'context too long' } } }));
  process.env.LM_STUDIO_URL = s.url;
  try {
    await assert.rejects(() => ask('lmstudio/vision', fresh(10)), (e) => e.status === 400 && /context too long/.test(e.message));
    assert.strictEqual(s.bodies.length, 1);
  } finally { s.server.close(); }
});

test('a cloud model that answers media_budget_exceeded is not retried or rewritten', async () => {
  const s = await standIn(() => BUDGET_400);
  settings.updateSettings({ providers: { openai: { url: s.url, apiKey: 'fake-key-not-real' } } });
  try {
    await assert.rejects(() => ask('openai/gpt-4o', history(1)), (e) => /media_budget_exceeded/.test(e.message));
    assert.strictEqual(s.bodies.length, 1);
    assert.strictEqual(imgs(s.bodies[0]).length, 41);
  } finally { s.server.close(); }
});

// ── notes are keyed by the picture bytes + model + route ────────────────

// a describer that records (model, url, picture address) of every call
function recordingDescriber() {
  const calls = [];
  gw.noteConfig.describe = async (part, ctx) => { calls.push({ model: ctx.model, url: ctx.url, addr: part.image_url.url }); return `note ${calls.length}`; };
  return calls;
}

test('two different data: pictures on the same model are two notes; the same data: picture twice is one', async () => {
  const calls = recordingDescriber();
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision', toolStep(REAL('frame-one'), REAL('frame-two')));
    await idle();
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(gw.imageNoteCache.map.size, 2);
    await ask('lmstudio/vision', toolStep(REAL('frame-one')));
    await idle();
    assert.strictEqual(calls.length, 2, 'the same picture again: no new note call');
    // identical bytes written with another mime type or wrapped base64 are the same picture
    const b64 = Buffer.from('bytes-of-frame-one').toString('base64');
    await ask('lmstudio/vision', toolStep({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64.slice(0, 4)}\n${b64.slice(4)}` } }));
    await idle();
    assert.strictEqual(calls.length, 2, 'the notes are keyed by the bytes, not by the URL text');
  } finally { s.server.close(); }
});

test('the same data: picture under two models is two notes (a note is the serving model\'s own)', async () => {
  const calls = recordingDescriber();
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision-a', toolStep(REAL('shared')));
    await idle();
    await ask('lmstudio/vision-b', toolStep(REAL('shared')));
    await idle();
    assert.deepStrictEqual(calls.map(c => c.model), ['lmstudio/vision-a', 'lmstudio/vision-b']);
    // and each model sees only its own note afterwards
    await ask('lmstudio/vision-b', nextStep(REAL('shared')));
    assert.deepStrictEqual(seen(s.bodies[s.bodies.length - 1]), ['[picture seen earlier: note 2]']);
    await ask('lmstudio/vision-a', nextStep(REAL('shared')));
    assert.deepStrictEqual(seen(s.bodies[s.bodies.length - 1]), ['[picture seen earlier: note 1]']);
  } finally { s.server.close(); }
});

test('the same data: picture on two routes (two servers) is two notes', async () => {
  const calls = recordingDescriber();
  const s1 = await standIn(), s2 = await standIn();
  try {
    process.env.LM_STUDIO_URL = s1.url;
    await ask('lmstudio/vision', toolStep(REAL('shared')));
    await idle();
    process.env.LM_STUDIO_URL = s2.url;
    await ask('lmstudio/vision', toolStep(REAL('shared')));
    await idle();
    assert.strictEqual(calls.length, 2);
    assert.notStrictEqual(calls[0].url, calls[1].url);
  } finally { s1.server.close(); s2.server.close(); }
});

// A remote picture's bytes are unknown, so its note could never be reused: no note call is made for it at all.
test('an http(s) picture URL (a camera /latest.jpg) is never reused: no note calls, and later steps carry the picture in full', async () => {
  const calls = recordingDescriber();
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  const URL1 = 'http://cam.local/latest.jpg';
  try {
    await ask('lmstudio/vision', toolStep(URLPIC(URL1)));
    await idle();
    await ask('lmstudio/vision', toolStep(URLPIC(URL1)));
    await idle();
    assert.strictEqual(calls.length, 0, 'no note is made for a picture whose bytes the hub does not have');
    assert.strictEqual(gw.imageNoteCache.map.size, 0, 'nothing cached for a picture whose bytes the hub does not have');
    assert.strictEqual(gw.imageNoteCache.pending.size, 0);
    await ask('lmstudio/vision', nextStep(URLPIC(URL1)));
    // pending note: picture kept in full (ho-1813baa1): no key, so never a note; the picture stays (within the budget)
    assert.deepStrictEqual(seen(s.bodies[s.bodies.length - 1]), []);
    assert.strictEqual(imgs(s.bodies[s.bodies.length - 1]).length, 1);
    await idle();
    assert.strictEqual(calls.length, 0);
  } finally { s.server.close(); }
});

// ── the conversation goes first; notes run after it, one at a time ──────

test('8 fresh pictures: the server sees the conversation request BEFORE any note call', async () => {
  const events = [];
  gw.noteConfig.describe = async (part) => { events.push('note'); await sleep(2); return 'n'; };
  const s = await standIn((b) => { events.push('conversation'); });
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision', fresh(8));
    assert.strictEqual(events[0], 'conversation');
    assert.ok(!events.includes('note') || events.indexOf('note') > events.indexOf('conversation'));
    await idle();
    assert.deepStrictEqual(events, ['conversation', ...Array(8).fill('note')]);
  } finally { s.server.close(); }
});

test('the real note requests reach the server only after the conversation request, one at a time', async () => {
  gw.noteConfig.describe = null;   // the real call
  let active = 0, maxActive = 0;
  const order = [];
  const s = await standIn((b) => { order.push(isNoteRequest(b) ? 'note' : 'conversation'); });
  // count simultaneous note requests at the server
  s.server.on('request', (req, res) => { active++; maxActive = Math.max(maxActive, active); res.on('close', () => { active--; }); });
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision', fresh(4));
    await idle();
    assert.deepStrictEqual(order, ['conversation', 'note', 'note', 'note', 'note']);
    assert.strictEqual(maxActive, 1, 'never two requests at the engine at once');
  } finally { s.server.close(); }
});

test('note calls never overlap on one engine, even across concurrent conversations (max concurrency 1)', async () => {
  let active = 0, maxActive = 0;
  gw.noteConfig.describe = async (part) => { active++; maxActive = Math.max(maxActive, active); await sleep(8); active--; return 'n'; };
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    await Promise.all([ask('lmstudio/vision', fresh(8)), ask('lmstudio/vision', toolStep(REAL('x'), REAL('y'), REAL('z')))]);
    await idle();
    assert.strictEqual(maxActive, 1);
  } finally { s.server.close(); }
});

test('a pending note at the next step: the picture is sent in full at once, the conversation is not delayed (a describer that never answers)', async () => {
  const releases = [];
  gw.noteConfig.timeoutMs = 600;
  gw.noteConfig.describe = (part) => { describeCalls.push(tag(part)); return new Promise(r => releases.push(() => r('late'))); };
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    await ask('lmstudio/vision', loopHistory(1));
    const t0 = Date.now();
    await ask('lmstudio/vision', loopHistory(2));
    assert.ok(Date.now() - t0 < 250, `the foreground did not wait for the note (${Date.now() - t0} ms)`);
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(seen(s.bodies[1]), []);
    assert.deepStrictEqual(imgs(s.bodies[1]).map(tag), ['0', '1']);
    releases.forEach(f => f());
    await idle();
  } finally { s.server.close(); }
});

test('older cache misses never hold the conversation up either (describer that never answers)', async () => {
  gw.noteConfig.timeoutMs = 600;
  gw.noteConfig.describe = () => new Promise(() => {});
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    const t0 = Date.now();
    await ask('lmstudio/vision', loopHistory(6));
    assert.ok(Date.now() - t0 < 250, `no wait (${Date.now() - t0} ms)`);
    // pending note: picture kept in full (ho-1813baa1)
    assert.strictEqual(seen(s.bodies[0]).length, 0);
    assert.strictEqual(imgs(s.bodies[0]).length, 6);
    await idle();
  } finally { s.server.close(); }
});

test('cancelling the conversation cancels its note calls: the running one gets an aborted signal and no further one starts', async () => {
  const ac = new AbortController();
  const signals = [];
  gw.noteConfig.timeoutMs = 5000;
  gw.noteConfig.describe = (part, ctx, signal) => { signals.push(signal); describeCalls.push(tag(part)); return new Promise(() => {}); };
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    await gw.chatCompletion(fresh(3), { model: 'lmstudio/vision', noRetries: true, signal: ac.signal });
    for (let i = 0; i < 100 && !signals.length; i++) await sleep(5);
    assert.strictEqual(signals.length, 1, 'the first note call is running, the others wait their turn');
    assert.strictEqual(signals[0].aborted, false);
    ac.abort();
    await idle();
    assert.strictEqual(signals[0].aborted, true, 'the running note call was aborted');
    assert.strictEqual(describeCalls.length, 1, 'the queued ones never started');
    assert.strictEqual(gw.imageNoteCache.pending.size, 0);
  } finally { s.server.close(); }
});

test('streaming: the note calls start only after the stream has ended', async () => {
  const events = [];
  gw.noteConfig.describe = async (part) => { events.push('note'); return 'n'; };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'he' } }] }) + '\n\n');
      setTimeout(() => {
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'llo' }, finish_reason: 'stop' }] }) + '\n\n');
        res.end('data: [DONE]\n\n');
      }, 60);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.LM_STUDIO_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await gw.chatCompletionStream(fresh(2), { model: 'lmstudio/vision', noRetries: true });
    await sleep(20);
    assert.deepStrictEqual(events, [], 'no note call while the stream is still running');
    for await (const chunk of gw.parseSSEStream(response)) { void chunk; events.push('chunk'); }
    await idle();
    const firstNote = events.indexOf('note');
    assert.ok(firstNote > events.lastIndexOf('chunk'), 'every note call after the last chunk');
    assert.strictEqual(events.filter(e => e === 'note').length, 2);
  } finally { server.close(); }
});

// ── an older picture without a ready note is sent in full (ho-1813baa1) ─

test('3-step tool loop: picture 1 (note still pending) is sent in full at step 3, not as a placeholder', async () => {
  const releases = [];
  gw.noteConfig.timeoutMs = 5000;
  gw.noteConfig.describe = (part) => { describeCalls.push(tag(part)); return new Promise(r => releases.push(() => r('late ' + tag(part)))); };   // never answers during the loop
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    for (let k = 1; k <= 3; k++) await ask('lmstudio/vision', loopHistory(k));
    const step3 = s.bodies[2];
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(imgs(step3).map(tag), ['0', '1', '2'], 'all three pictures are image parts at step 3');
    assert.strictEqual(seen(step3).length, 0, 'no placeholder text');
    assert.strictEqual(texts(step3).length, 0);
  } finally { releases.forEach(f => f()); await idle(); s.server.close(); }
});

test('10 older pictures without notes, budget 8: the 8 newest in full, the 2 oldest the dropped placeholder', async () => {
  gw.noteConfig.timeoutMs = 600;
  gw.noteConfig.describe = () => new Promise(() => {});   // never answers
  const s = await standIn();
  process.env.LM_STUDIO_URL = s.url;
  try {
    // 10 older pictures (tags 0..9), then a text-only newest user message
    const msgs = [{ role: 'user', content: 'start' }];
    for (let k = 0; k < 10; k++) msgs.push({ role: k % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `step ${k}` }, PIC(k)] });
    msgs.push({ role: 'assistant', content: 'seen' }, { role: 'user', content: 'and?' });
    await ask('lmstudio/vision', msgs);
    const body = s.bodies[0];
    // pending note: picture kept in full (ho-1813baa1)
    assert.deepStrictEqual(imgs(body).map(tag), ['2', '3', '4', '5', '6', '7', '8', '9'], 'the 8 newest in full');
    assert.strictEqual(seen(body).length, 0);
    const dropped = parts(body).filter(p => p.type === 'text' && p.text === gw.DROPPED_IMAGE_TEXT);
    assert.strictEqual(dropped.length, 2, 'the 2 oldest are the dropped placeholder');
    assert.strictEqual(body.messages[1].content.find(p => p.type === 'text' && p.text === gw.DROPPED_IMAGE_TEXT).text, DROPPED);
  } finally { await idle(); s.server.close(); }
});
