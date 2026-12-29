'use strict';
// A local/<id> engine that refuses a reasoning effort level (400/422/500 naming reasoning_effort): the gateway asks again
// with a level the engine named (lib/effort learnLocal) or without any level, and remembers it for the next call.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const http = require('node:http');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('local-effort-refusal-iso-');

const TAKES = ['low', 'medium', 'high'];
const REFUSAL_TEXT = 'Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.';
const levelOf = (b) => (b && b.reasoning_effort) || (b && b.chat_template_kwargs && b.chat_template_kwargs.reasoning_effort) || null;
const hasLevel = (b) => !!(b && (('reasoning_effort' in b) || (b.chat_template_kwargs && 'reasoning_effort' in b.chat_template_kwargs)));

// A stand-in local engine. `mode(body, n)` -> undefined (answer) | { status, message }; every request body is recorded.
function standIn(mode) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      bodies.push(body);
      const m = mode(body, bodies.length);
      if (m) {
        res.writeHead(m.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: m.message } }));
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, bodies, url: `http://127.0.0.1:${server.address().port}` })));
}

// an engine naming only xhigh / medium / low: any other level is refused (it reads both places the level is set)
const refuseOthers = (body) => {
  const top = body.reasoning_effort, kw = body.chat_template_kwargs && body.chat_template_kwargs.reasoning_effort;
  const ok = (v) => v === undefined || v === 'xhigh' || v === 'medium' || v === 'low';
  return ok(top) && ok(kw) ? undefined : { status: 400, message: REFUSAL_TEXT };
};
// an engine refusing reasoning_effort outright, naming no levels
const refuseAll = (body) => (hasLevel(body) ? { status: 400, message: 'Invalid value: reasoning_effort: invalid value' } : undefined);

let gw, effort, lm, settings;
const log = console.log, warn = console.warn, error = console.error;
const warns = [];
let origBaseUrl = null;
test.before(() => {
  console.log = () => {}; console.warn = (...a) => { warns.push(a.map(String).join(' ')); }; console.error = () => {};
  gw = require(path.join(ISO.lib, 'gateway-client'));
  effort = require(path.join(ISO.lib, 'effort'));   // the instance the gateway loads
  settings = require(path.join(ISO.lib, 'settings'));
  lm = require(path.join(ISO.lib, 'local-models')).getLocalModels();
  origBaseUrl = lm.baseUrl;
});
test.after(() => { console.log = log; console.warn = warn; console.error = error; lm.baseUrl = origBaseUrl; });
test.beforeEach(() => { effort.clearLocalLearned(); warns.length = 0; });
test.afterEach(() => { lm.baseUrl = origBaseUrl; while (close.length) close.pop()(); });

const ask = (model, options = {}) => gw.chatCompletion([{ role: 'user', content: 'hi' }], { model, noRetries: true, ...options });
const stream = async (model, options = {}) => {
  const res = await gw.chatCompletionStream([{ role: 'user', content: 'hi' }], { model, noRetries: true, ...options });
  const chunks = [];
  for await (const c of gw.parseSSEStream(res, {})) chunks.push(c);
  return chunks;
};
const close = [];
const point = (s) => { lm.baseUrl = () => s.url; close.push(() => s.server.close()); };
const answered = (r, via) => (via === 'chatCompletion' ? r.choices[0].message.content === 'ok' : r.some(c => c.choices && c.choices[0] && c.choices[0].finish_reason === 'stop'));

// ── 1, 2, 3: both call paths ─────────────────────────────────────────────
for (const [via, run] of [['chatCompletion', ask], ['chatCompletionStream', (m, o) => stream(m, o)]]) {
  test(`1. ${via}: effort high is answered on the second request (medium in both places); the next call sends medium at once`, async () => {
    const s = await standIn(refuseOthers);
    point(s);
    const r = await run('local/qwen-x', { effort: 'high' });
    assert.ok(answered(r, via), `${via} was answered`);
    assert.strictEqual(s.bodies.length, 2);
    assert.strictEqual(levelOf(s.bodies[0]), 'high');
    assert.strictEqual(levelOf(s.bodies[1]), 'medium');
    assert.strictEqual(s.bodies[1].reasoning_effort, 'medium');
    assert.strictEqual(s.bodies[1].chat_template_kwargs.reasoning_effort, 'medium');
    await run('local/qwen-x', { effort: 'high' });
    assert.strictEqual(s.bodies.length, 3, 'the next call is one request');
    assert.strictEqual(levelOf(s.bodies[2]), 'medium');
  });

  test(`2. ${via}: effort xhigh and effort max on a fresh memory are answered; the second request carries xhigh in both places`, async () => {
    for (const level of ['xhigh', 'max']) {
      effort.clearLocalLearned();
      const s = await standIn(refuseOthers);
      point(s);
      const r = await run('local/qwen-x', { effort: level });
      assert.ok(answered(r, via), `${via}: ${level} was answered`);
      assert.strictEqual(s.bodies.length, 2, `${level}: two requests`);
      assert.strictEqual(levelOf(s.bodies[0]), 'high', `${level}: high first`);
      assert.strictEqual(s.bodies[1].reasoning_effort, 'xhigh', `${level}: xhigh on top`);
      assert.strictEqual(s.bodies[1].chat_template_kwargs.reasoning_effort, 'xhigh', `${level}: xhigh in the template arguments`);
    }
  });

  test(`3. ${via}: a refusal naming no levels: the second request has no level in either place; the next call with high sends medium`, async () => {
    const s = await standIn(refuseAll);
    point(s);
    const r = await run('local/qwen-x', { effort: 'high' });
    assert.ok(answered(r, via), `${via} was answered`);
    assert.strictEqual(s.bodies.length, 2);
    assert.ok(!hasLevel(s.bodies[1]), 'no level in either place');
    const next = await run('local/qwen-x', { effort: 'high' });
    assert.ok(answered(next, via), 'the next call is answered too');
    assert.strictEqual(levelOf(s.bodies[2]), 'medium', 'high is not sent again');
    for (let i = 0; i < 3; i++) await run('local/qwen-x', { effort: 'high' });
    const n = s.bodies.length;
    await run('local/qwen-x', { effort: 'high' });
    assert.strictEqual(s.bodies.length, n + 1, 'every level refused once: from then on one request');
    assert.ok(!hasLevel(s.bodies[n]), 'and no level in it');
  });
}

// ── 4. an engine taking low, medium, high ────────────────────────────────
test('4. a server taking low, medium, high: one request each, the levels unchanged, xhigh and max arrive as high, no level sends none', async () => {
  const s = await standIn(() => undefined);
  point(s);
  for (const [level, sent] of [['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'high'], ['max', 'high']]) {
    const r = await ask('local/qwen-x', { effort: level });
    assert.strictEqual(r.choices[0].message.content, 'ok');
    const b = s.bodies[s.bodies.length - 1];
    assert.strictEqual(levelOf(b), sent, `${level} arrives as ${sent}`);
  }
  assert.strictEqual(s.bodies.length, 5, 'one request each');
  await ask('local/qwen-x', { effort: 'default' });
  assert.strictEqual(s.bodies.length, 6);
  assert.ok(!hasLevel(s.bodies[5]), 'no level given: none sent');
});

// ── 5. same model, same server ───────────────────────────────────────────
test('5. every request of the refusal tests has the same model name and went to the same server', async () => {
  const s = await standIn(refuseOthers);
  point(s);
  const urls = [];
  s.server.on('request', (req) => urls.push(req.url));
  await ask('local/qwen-x', { effort: 'xhigh' });
  effort.clearLocalLearned();
  await stream('local/qwen-x', { effort: 'max' });
  effort.clearLocalLearned();
  await ask('local/qwen-x', { effort: 'high' });
  assert.ok(s.bodies.length >= 5, `at least five requests (${s.bodies.length})`);
  for (const b of s.bodies) assert.strictEqual(b.model, 'qwen-x', 'the model name never changes');
  assert.strictEqual(urls.length, s.bodies.length);
  for (const u of urls) assert.ok(u.endsWith('/chat/completions'), `every request went to the stand-in (${u})`);
});

// ── 6. a model with its own default effort ───────────────────────────────
test('6. a local model with its own default effort (effort.setLocalDefault) that is refused is answered', async () => {
  effort.setLocalDefault((m) => (/^local\/slow$/.test(m) ? 'xhigh' : ''));
  const s = await standIn(refuseOthers);
  point(s);
  try {
    const r = await ask('local/slow', { effort: 'max' });
    assert.strictEqual(r.choices[0].message.content, 'ok');
    assert.strictEqual(s.bodies.length, 2);
    assert.strictEqual(levelOf(s.bodies[0]), 'high');
    assert.strictEqual(s.bodies[1].reasoning_effort, 'xhigh');
    assert.strictEqual(s.bodies[1].chat_template_kwargs.reasoning_effort, 'xhigh');
  } finally { effort.setLocalDefault(null); }
});

// ── 7. other errors pass ─────────────────────────────────────────────────
test('7. a 400 about something else, and a refusal with "reasoning_effort conflicts with enable_thinking", are thrown after one request and nothing is learned', async () => {
  for (const message of ['context too long', 'reasoning_effort conflicts with enable_thinking']) {
    effort.clearLocalLearned();
    const s = await standIn(() => ({ status: 400, message }));
    point(s);
    await assert.rejects(() => ask('local/qwen-x', { effort: 'high' }), (e) => e.status === 400 && e.message.includes(message));
    await assert.rejects(() => stream('local/qwen-x', { effort: 'high' }), (e) => e.status === 400 && e.message.includes(message));
    assert.strictEqual(s.bodies.length, 2, 'one request each, no retry');
    for (const b of s.bodies) assert.strictEqual(levelOf(b), 'high', 'the level is unchanged');
    assert.strictEqual(effort.localLearned.size, 0, 'nothing learned');
    assert.strictEqual(effort.forModel('local/qwen-x', 'high'), 'high');
    effort.clearLocalLearned();
  }
  assert.strictEqual(gw.localEffortRefusal({ status: 400, message: REFUSAL_TEXT }), true);
  assert.strictEqual(gw.localEffortRefusal({ status: 422, message: 'bad reasoning effort' }), true);
  assert.strictEqual(gw.localEffortRefusal({ status: 500, detail: 'reasoning_effort failed' }), true);
  assert.strictEqual(gw.localEffortRefusal({ status: 400, message: 'reasoning_effort conflicts with enable_thinking' }), false);
  assert.strictEqual(gw.localEffortRefusal({ status: 409, message: REFUSAL_TEXT }), false);
  assert.strictEqual(gw.localEffortRefusal({ status: 400, message: 'context too long' }), false);
});

// ── 8. an engine refusing every level ────────────────────────────────────
test('8. a server refusing every level: answered without a level; the caller\'s body and its other chat_template_kwargs are kept', async () => {
  const s = await standIn(refuseAll);
  point(s);
  const r = await ask('local/qwen-x', { effort: 'high' });
  assert.strictEqual(r.choices[0].message.content, 'ok');
  assert.ok(warns.some(w => /reasoning effort/.test(w)), 'one short warning was made');
  const b = s.bodies[s.bodies.length - 1];
  assert.ok(!hasLevel(b), 'the last request has no level');
  // sendWithLocalEffort: the body passed in (and its chat_template_kwargs) is never changed; the other arguments are kept
  const body = { model: 'qwen-x', messages: [], reasoning_effort: 'high', temperature: 0.3, chat_template_kwargs: { reasoning_effort: 'high', top_k: 7 } };
  const snapshot = JSON.stringify(body);
  const sent = [];
  const e400 = (text) => { const e = new Error('Provider 400: ' + text); e.status = 400; try { Object.defineProperty(e, 'detail', { value: text, enumerable: false }); } catch { /* ignore */ } return e; };
  const result = await gw.sendWithLocalEffort('local/qwen-x', body, 'high', async (x) => {
    sent.push(x);
    if (sent.length === 1) throw e400('reasoning_effort is invalid; must be one of: low, medium');   // no list naming the refused level's text
    if (sent.length === 2) throw e400('Invalid value: reasoning_effort: invalid value');   // medium refused, no list named
    return 'done';
  });
  assert.strictEqual(result, 'done');
  assert.strictEqual(sent.length, 3);
  assert.ok(!hasLevel(sent[2]), 'the last body has no level');
  assert.strictEqual(sent[1].model, 'qwen-x', 'the model is never changed');
  assert.strictEqual(sent[1].reasoning_effort, 'medium', 'the next try uses the levels the engine named');
  assert.deepStrictEqual(sent[1].chat_template_kwargs, { reasoning_effort: 'medium', top_k: 7 }, 'the other template arguments are kept');
  assert.deepStrictEqual(sent[2].chat_template_kwargs, { top_k: 7 }, 'the level is gone from the copy, the other arguments kept');
  assert.strictEqual(sent[1].chat_template_kwargs === body.chat_template_kwargs, false, 'a copy, not the caller\'s object');
  assert.strictEqual(JSON.stringify(body), snapshot, 'the caller\'s body is untouched');
});

// ── 9. levelsFromRefusal and the memory ──────────────────────────────────
test('9. levelsFromRefusal: the engine\'s text, a short list, a text with no list, and the memory expires after 24 h', () => {
  assert.deepStrictEqual(effort.levelsFromRefusal(REFUSAL_TEXT, 'high'), ['low', 'medium', 'xhigh']);
  assert.deepStrictEqual(effort.levelsFromRefusal("must be one of: 'low', 'medium'", undefined), ['low', 'medium']);
  assert.strictEqual(effort.levelsFromRefusal('Invalid value: reasoning_effort: invalid value', 'high'), null);
  // the memory: learned now, used now, gone after 24 h
  const base = Date.now();
  effort.learnLocal('local/qwen-x', 'high', REFUSAL_TEXT, base);
  assert.strictEqual(effort.forModel('local/qwen-x', 'xhigh'), 'xhigh', 'the named level is used at once');
  const RealDate = Date;
  try {
    let t = base;
    class Now extends RealDate { static now() { return t; } }
    global.Date = Now;
    t = base + 23 * 60 * 60 * 1000;
    assert.strictEqual(effort.forModel('local/qwen-x', 'xhigh'), 'xhigh', 'inside 24 h');
    t = base + 24 * 60 * 60 * 1000 + 1;
    assert.strictEqual(effort.forModel('local/qwen-x', 'xhigh'), 'high', 'after 24 h: back to today\'s mapping');
    assert.strictEqual(effort.localLearned.size, 0, 'the expired entry is dropped');
  } finally { global.Date = RealDate; }
  // at most 500 entries: cleared when full
  effort.clearLocalLearned();
  for (let i = 0; i < 499; i++) effort.learnLocal(`local/m${i}`, 'high', 'reasoning effort bad', base);
  assert.strictEqual(effort.localLearned.size, 499);
  effort.learnLocal('local/m499', 'high', 'reasoning effort bad', base);
  assert.strictEqual(effort.localLearned.size, 1, 'cleared when it would be full');
});
