'use strict';
// llama-swap with sendLoadingState answers a streaming request that has to load its model with HTTP 200 and "loading" frames at once.
// When the engine then refuses the request, its JSON body is appended to that open stream as a bare line. settleLocalStream
// (lib/gateway-client) turns it into the error a real error status would have been, so the handlers that judge errors see it.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const http = require('node:http');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('local-hidden-refusal-iso-');

const REFUSAL_TEXT = 'Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.';
const LOADING = (w) => `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: w } }] })}\n\n`;
const GOOD = [
  `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { content: 'héllo wörld ✓ 日本' } }] })}\n\n`,
  `data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
  'data: [DONE]\n\n',
];
const bare = (message, extra = {}) => `${JSON.stringify({ error: { message, ...extra } })}\n`;
const levelOf = (b) => (b && b.reasoning_effort) || null;

// A stand-in engine: plan(body, n) -> array of steps: a string / Buffer (written), or a number (wait ms), or 'end'.
function standIn(plan) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => { raw += d; });
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}');
      bodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let closed = false; res.on('close', () => { closed = true; });
      for (const step of plan(body, bodies.length)) {
        if (closed) return;
        if (typeof step === 'number') await new Promise(r => setTimeout(r, step));
        else res.write(step);
      }
      if (!closed) res.end();
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, bodies, url: `http://127.0.0.1:${server.address().port}` })));
}

let gw, effort, lm;
const log = console.log, warn = console.warn, error = console.error;
test.before(() => {
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  gw = require(path.join(ISO.lib, 'gateway-client'));
  effort = require(path.join(ISO.lib, 'effort'));
  lm = require(path.join(ISO.lib, 'local-models')).getLocalModels();
  gw.noteConfig.describe = async () => 'a note';
});
const origBase = () => lm.baseUrl;
const orig = (() => { try { return require(path.join(ISO.lib, 'local-models')).getLocalModels().baseUrl; } catch { return null; } })();
test.after(() => { console.log = log; console.warn = warn; console.error = error; lm.baseUrl = orig; gw.noteConfig.describe = null; });
const closers = [];
test.beforeEach(() => { effort.clearLocalLearned(); });
test.afterEach(async () => { lm.baseUrl = orig; while (closers.length) closers.pop()(); await gw.notesIdle(); });
const point = (s) => { lm.baseUrl = () => s.url; closers.push(() => s.server.close()); };
const MSG = [{ role: 'user', content: 'hi' }];
async function run(model, o = {}, messages = MSG) {
  const res = await gw.chatCompletionStream(messages, { model, noRetries: true, ...o });
  const chunks = []; const st = {};
  for await (const c of gw.parseSSEStream(res, st)) chunks.push(c);
  return { chunks, st, text: chunks.map(c => (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '').join('') };
}
const stopped = (chunks) => chunks.some(c => c.choices && c.choices[0] && c.choices[0].finish_reason === 'stop');

test('1. effort high hidden in the stream is answered with medium, as with a real 400; the next call sends medium at once', async () => {
  const s = await standIn((body, n) => (levelOf(body) === 'high' ? [LOADING('llama'), LOADING('.'), bare(REFUSAL_TEXT)] : GOOD));
  point(s);
  const r = await run('local/qwen-x', { effort: 'high' });
  assert.strictEqual(r.text, 'héllo wörld ✓ 日本');
  assert.ok(stopped(r.chunks));
  assert.strictEqual(s.bodies.length, 2);
  assert.strictEqual(levelOf(s.bodies[0]), 'high');
  assert.strictEqual(levelOf(s.bodies[1]), 'medium');
  assert.strictEqual(s.bodies[1].chat_template_kwargs.reasoning_effort, 'medium');
  await run('local/qwen-x', { effort: 'high' });
  assert.strictEqual(s.bodies.length, 3, 'the next call is one request');
  assert.strictEqual(levelOf(s.bodies[2]), 'medium');
  for (const b of s.bodies) assert.strictEqual(b.model, 'qwen-x');
});

test('2. a hidden stream_options refusal reaches its handler: asked again without it', async () => {
  const s = await standIn((body) => (body.stream_options ? [LOADING('x'), bare('unknown field: stream_options is not supported')] : GOOD));
  point(s);
  const r = await run('local/qwen-y');
  assert.ok(stopped(r.chunks));
  assert.strictEqual(s.bodies.length, 2);
  assert.ok(s.bodies[0].stream_options);
  assert.ok(!s.bodies[1].stream_options);
});

test('3. a hidden media_budget_exceeded reaches its handler: asked again with fewer pictures', async () => {
  const PIC = (n) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,AAAA${n}` } });
  const msgs = [{ role: 'user', content: 'look' }, { role: 'assistant', content: 'calling the camera tool' }, { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'ok' }, ...Array.from({ length: 10 }, (_, k) => PIC(300 + k))] }];
  const count = (b) => b.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === 'image_url').length;
  const s = await standIn((body, n) => (n === 1 ? [LOADING('a'), bare('vision raw patches exceed processor budget', { code: 'media_budget_exceeded' })] : GOOD));
  point(s);
  const r = await run('local/vision-x', {}, msgs);
  assert.ok(stopped(r.chunks));
  assert.strictEqual(s.bodies.length, 2);
  assert.strictEqual(count(s.bodies[0]), 8);
  assert.strictEqual(count(s.bodies[1]), 4);
});

test('4. an unrelated hidden error is thrown as Provider 400 with its text, not as an empty stream; code and type decide the status', async () => {
  const s = await standIn(() => [LOADING('a'), bare('context size exceeded')]);
  point(s);
  await assert.rejects(run('local/qwen-z'), (e) => e.status === 400 && /^Provider 400: /.test(e.message) && e.message.includes('context size exceeded') && e.detail.includes('context size exceeded'));
  assert.strictEqual(s.bodies.length, 1, 'no retry');
  const s2 = await standIn(() => [LOADING('a'), bare('boom', { type: 'server_error' })]);
  point(s2);
  await assert.rejects(run('local/qwen-z'), (e) => e.status === 500);
  const s3 = await standIn(() => [LOADING('a'), bare('busy', { code: 503 })]);
  point(s3);
  await assert.rejects(run('local/qwen-z'), (e) => e.status === 503);
  const s4 = await standIn(() => [LOADING('a'), bare('odd', { code: 200 })]);
  point(s4);
  await assert.rejects(run('local/qwen-z'), (e) => e.status === 400, 'a code outside 400-599 is not used');
  // the error body arriving in pieces, over several lines
  const body = JSON.stringify({ error: { message: 'in pieces' } }, null, 2);
  const s5 = await standIn(() => [LOADING('a'), body.slice(0, 10), 20, body.slice(10)]);
  point(s5);
  await assert.rejects(run('local/qwen-z'), (e) => e.status === 400 && e.message.includes('in pieces'));
});

test('5. a good stream after loading frames arrives complete, byte for byte, also when chunks split a line or a UTF-8 character', async () => {
  const all = Buffer.from([LOADING('llama'), LOADING('swap'), ...GOOD].join(''));
  // split every 3 bytes: inside lines, inside the multi-byte characters
  const pieces = []; for (let i = 0; i < all.length; i += 3) pieces.push(all.subarray(i, i + 3));
  const s = await standIn(() => pieces);
  point(s);
  const r = await run('local/qwen-ok');
  assert.strictEqual(r.text, 'héllo wörld ✓ 日本');
  assert.strictEqual(r.st.bytes, all.length, 'every byte reached parseSSEStream');
  assert.strictEqual(r.st.frames, 4);
  assert.strictEqual(r.st.sawDone, true);
  // settleLocalStream alone: the bytes out are the bytes in
  for (const size of [1, 2, 5, 64, 100000]) {
    const chunks = []; for (let i = 0; i < all.length; i += size) chunks.push(all.subarray(i, i + size));
    const src = new Response(new ReadableStream({ start(c) { for (const p of chunks) c.enqueue(p); c.close(); } }), { status: 200, headers: { 'x-a': 'b' } });
    Object.defineProperty(src, '__hubConn', { value: { id: 7 }, enumerable: false, configurable: true });
    Object.defineProperty(src, '__hubTierFallback', { value: 'fast', enumerable: false, configurable: true });
    const out = await gw.settleLocalStream(src, { stallMs: 5000 });
    assert.deepStrictEqual(out.__hubConn, { id: 7 });
    assert.strictEqual(out.__hubTierFallback, 'fast');
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.headers.get('x-a'), 'b');
    assert.ok(Buffer.from(await out.arrayBuffer()).equals(all), `size ${size}: identical`);
  }
});

test('6. no loading frames: the stream is passed on unchanged and only the first line is waited for', async () => {
  const s = await standIn(() => [...GOOD.slice(0, 1), 300, ...GOOD.slice(1)]);
  point(s);
  const res = await gw.chatCompletionStream(MSG, { model: 'local/qwen-ok', noRetries: true });   // returns after the first frame, not the end
  const t0 = Date.now();
  const it = gw.parseSSEStream(res, {});
  const first = await it.next();
  assert.ok(first.value.choices[0].delta.content.startsWith('héllo'));
  for await (const _ of it) { /* drain */ }
  assert.ok(Date.now() - t0 >= 250, 'the rest came live');
  // other first lines: comments, event: fields and [DONE] are fine too
  for (const first of [': keep-alive\n\n', 'event: message\n', 'id: 5\n', 'retry: 100\n', 'data: [DONE]\n\n']) {
    const src = new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from(first + bare('not judged'))); c.close(); } }));
    const out = await gw.settleLocalStream(src, { stallMs: 1000 });
    assert.strictEqual(await out.text(), first + bare('not judged'));
  }
  // a bare line that is not JSON with an error, or JSON without one: passed on unchanged
  for (const txt of ['hello there\n', '{"ok":true}\n']) {
    const src = new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from(LOADING('a') + txt)); c.close(); } }));
    const out = await gw.settleLocalStream(src, { stallMs: 1000 });
    assert.strictEqual(await out.text(), LOADING('a') + txt);
  }
  // loading frames only, then the end
  const only = new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from(LOADING('a') + LOADING('b'))); c.close(); } }));
  assert.strictEqual(await (await gw.settleLocalStream(only, { stallMs: 1000 })).text(), LOADING('a') + LOADING('b'));
});

test('7. abort during loading: the usual abort error, the engine connection is closed', async () => {
  let closedSeen = false;
  const s = await standIn((body) => [LOADING('a'), 5000]);
  point(s);
  s.server.on('request', (req, res) => { res.on('close', () => { closedSeen = true; }); });
  const ac = new AbortController();
  const p = run('local/qwen-ok', { signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  const t0 = Date.now();
  await assert.rejects(p, (e) => e && e.name === 'AbortError');
  assert.ok(Date.now() - t0 < 2000, 'did not hang');
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(closedSeen, true);
  // an aborted signal passed straight to settleLocalStream
  const ac2 = new AbortController(); ac2.abort();
  const src = new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from(LOADING('a'))); } }));
  await assert.rejects(gw.settleLocalStream(src, { signal: ac2.signal, stallMs: 1000 }), (e) => e.name === 'AbortError');
});

test('8. a stall while loading: what there is is passed on (no hang); cancelling the returned body cancels the original', async () => {
  let cancelled = false;
  const src = new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from(LOADING('a'))); },
    cancel() { cancelled = true; },
  }));
  const t0 = Date.now();
  const out = await gw.settleLocalStream(src, { stallMs: 80 });
  assert.ok(Date.now() - t0 < 1500);
  const reader = out.body.getReader();
  const first = await reader.read();
  assert.strictEqual(Buffer.from(first.value).toString(), LOADING('a'), 'what was read comes first');
  await reader.cancel();
  assert.strictEqual(cancelled, true);
});
