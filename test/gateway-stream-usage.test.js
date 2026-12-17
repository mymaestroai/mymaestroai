'use strict';
// Streams ask every OpenAI-compatible provider for token usage (stream_options.include_usage), local servers included.
// A server that refuses the option (400/422 naming it) is asked once more without it and remembered; any other error passes.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const http = require('node:http');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('gateway-stream-usage-iso-');

// A stand-in OpenAI-compatible server. `mode(req body, n)` returns 'ok' | 'ok-nousage' | { status, message }.
function standIn(mode) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      bodies.push(body);
      const m = mode(body, bodies.length);
      if (m && typeof m === 'object') {
        res.writeHead(m.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: m.message } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send({ choices: [{ index: 0, delta: { content: 'hi' } }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      if (m === 'ok' && body.stream_options && body.stream_options.include_usage) send({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } });
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, bodies, url: `http://127.0.0.1:${server.address().port}` })));
}

let gw;
const log = console.log, warn = console.warn, error = console.error;
test.before(() => {
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  gw = require(path.join(ISO.lib, 'gateway-client'));
});
test.after(() => { console.log = log; console.warn = warn; console.error = error; });

async function run(model) {
  const res = await gw.chatCompletionStream([{ role: 'user', content: 'hello' }], { model, noRetries: true });
  const chunks = [];
  for await (const c of gw.parseSSEStream(res, {})) chunks.push(c);
  return chunks;
}

test('(a) a local-server provider asks for stream usage and the usage chunk comes through', async () => {
  const s = await standIn(() => 'ok');
  process.env.LM_STUDIO_URL = s.url;
  try {
    const chunks = await run('lmstudio/model-a');
    assert.strictEqual(s.bodies.length, 1);
    assert.deepStrictEqual(s.bodies[0].stream_options, { include_usage: true });
    const u = chunks.find(c => c.usage);
    assert.ok(u, 'usage chunk parsed');
    assert.strictEqual(u.usage.prompt_tokens, 11);
    assert.strictEqual(u.usage.completion_tokens, 7);
  } finally { s.server.close(); }
});

test('(b) a server that ignores the option and sends no usage still streams to the end', async () => {
  const s = await standIn(() => 'ok-nousage');
  process.env.LM_STUDIO_URL = s.url;
  try {
    const chunks = await run('lmstudio/model-b');
    assert.strictEqual(s.bodies.length, 1);
    assert.ok(s.bodies[0].stream_options);
    assert.ok(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop'));
    assert.ok(!chunks.some(c => c.usage));
  } finally { s.server.close(); }
});

test('(c) a server refusing stream_options is asked again without it, and remembered', async () => {
  const s = await standIn(b => b.stream_options ? { status: 400, message: 'Unrecognized request argument: stream_options' } : 'ok-nousage');
  process.env.LM_STUDIO_URL = s.url;
  try {
    const chunks = await run('lmstudio/model-c');
    assert.strictEqual(s.bodies.length, 2);
    assert.ok(s.bodies[0].stream_options);
    assert.ok(!('stream_options' in s.bodies[1]));
    assert.ok(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop'));
    await run('lmstudio/model-c');
    assert.strictEqual(s.bodies.length, 3, 'the third call is one request');
    assert.ok(!('stream_options' in s.bodies[2]), 'remembered: not sent');
    // another model on the same provider is still asked
    await run('lmstudio/model-c2');
    assert.ok('stream_options' in s.bodies[s.bodies.length - 2] || 'stream_options' in s.bodies[s.bodies.length - 1]);
  } finally { s.server.close(); }
});

test('(c2) a 422 naming include_usage is also retried; a failing retry is the real error and is not remembered', async () => {
  const s = await standIn(b => b.stream_options ? { status: 422, message: 'unknown field include_usage' } : { status: 400, message: 'context too long' });
  process.env.OLLAMA_URL = s.url;
  try {
    await assert.rejects(() => run('ollama/model-c3'), (e) => e.status === 400 && /context too long/.test(e.message));
    assert.strictEqual(s.bodies.length, 2);
    await assert.rejects(() => run('ollama/model-c3'), (e) => e.status === 400);
    assert.ok(s.bodies[2].stream_options, 'not remembered after a failed retry');
  } finally { s.server.close(); }
});

test('(d) a 400 for another reason is thrown after exactly one request', async () => {
  const s = await standIn(() => ({ status: 400, message: 'model not loaded' }));
  process.env.LM_STUDIO_URL = s.url;
  try {
    await assert.rejects(() => run('lmstudio/model-d'), (e) => e.status === 400 && /model not loaded/.test(e.message));
    assert.strictEqual(s.bodies.length, 1);
  } finally { s.server.close(); }
});

test('(d2) a 500 naming stream_options is not retried (only 400/422 are)', async () => {
  const s = await standIn(() => ({ status: 500, message: 'stream_options crashed' }));
  process.env.LM_STUDIO_URL = s.url;
  try {
    await assert.rejects(() => run('lmstudio/model-d2'), (e) => e.status === 500);
    assert.strictEqual(s.bodies.length, 1);
  } finally { s.server.close(); }
});

test('(e) openai/google still ask; the Responses API is still excluded (source)', () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'lib', 'gateway-client.js'), 'utf8');
  assert.match(src, /transport\.api !== 'responses' && STREAM_USAGE_PROVIDERS\.has\(provider\) && !streamUsageRefusedNow\(usageKey\)/);
  // openai and google as before, plus servers on this computer; other hosted providers are not asked (decision 43)
  assert.match(src, /const STREAM_USAGE_PROVIDERS = new Set\(\['openai', 'google', 'lmstudio', 'ollama', 'omlx', 'ninfer', 'local'\]\);/);
});

test('(e2) an openai provider pointed at the stand-in still gets the option', async (t) => {
  const s = await standIn(() => 'ok');
  try {
    const settings = require(path.join(ISO.lib, 'settings'));
    settings.updateSettings({ providers: { openai: { url: s.url, key: 'sk-test' } } });
    if (settings.getProviderUrl('openai') !== s.url) return t.skip('cannot point openai at the stand-in here');
    const chunks = await run('gpt-4.1-mini');
    assert.deepStrictEqual(s.bodies[0].stream_options, { include_usage: true });
    assert.ok(chunks.find(c => c.usage));
  } finally { s.server.close(); }
});
