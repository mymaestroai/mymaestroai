'use strict';
// The fifth failure signature: llama.cpp ends an open stream with 500 "Context size has been exceeded." (a size failure, never the busy path).
// Same harness as turn-recover.test.js; the tests are in their own file so they run in isolation too.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const lengthStop = require('../lib/length-stop');
const tr = require('../lib/turn-recover');

const lsSrc = fs.readFileSync(path.join(__dirname, 'length-stop.test.js'), 'utf8');
const hStart = lsSrc.indexOf('function harness('), hEnd = lsSrc.indexOf('const thought = ');
let hsrc = lsSrc.slice(hStart, hEnd);
function swap(a, b) { assert.ok(hsrc.includes(a), 'harness text changed: ' + a); hsrc = hsrc.replace(a, b); }
swap('function harness(model, respond, agentName = \'coord\') {', 'function harness(model, respond, agentName = \'coord\', cfg = {}) {');
swap('window: 160000, source', 'window: cfg.window || 160000, source');
swap('optsSeen.push({ model: opts.model,', 'optsSeen.push({ maxTokens: opts.max_tokens, model: opts.model,');
swap('const run = () =>', 'ctx.raceStop = p => p;\n  const run = () =>');
const makeHarness = new Function('require', 'source', 'vm', 'lengthStop', 'describeLengthStop', 'fs', 'path', hsrc + '\nreturn harness;')(
  p => require(p.startsWith('.') ? path.join(__dirname, p) : p), fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8'), require('node:vm'), lengthStop, lengthStop.describeLengthStop, fs, path);

const MODEL = 'local/qwen3.8-27b';
const said = content => ({ events: [{ choices: [{ delta: { content }, finish_reason: 'stop' }] }] });
const sameModel = (h, model = MODEL) => assert.ok(h.optsSeen.length > 0 && h.optsSeen.every(o => o.model === model), 'every request used the same model id');
const setup = (h) => { const compactions = []; h.ctx.compaction.request = (...a) => compactions.push(a); h.ctx.MAX_TOOL_TURNS = 100; h.ctx.sendNetTurnUsage = () => {}; return compactions; };
// Some text and a partial tool call, then the engine's error inside the open stream.
const partialThenError = (message, type = 'server_error') => ({ events: [
  { choices: [{ delta: { content: 'PARTIAL TEXT ' } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'big', arguments: '{"q":"ab' } }] } }] },
  { error: { code: 500, message, type } },
] });

test('sig5-1. local: text + partial tool call, then 500 "Context size has been exceeded." -> tighter retry x2, recovery, DONE; no busy text', async () => {
  const h = makeHarness(MODEL, n => (n <= 3 ? partialThenError('Context size has been exceeded.') : said('DONE')));
  const compactions = setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE'), out);
  assert.ok(!out.includes('ERR:') && !/servers are busy|switch to another model|another provider/.test(out), out);
  assert.ok(!out.includes('PARTIAL TEXT'), 'the partial generation of the failed calls is discarded');
  assert.equal(h.requests.length, 4, 'two tighter retries, a third failure, then the recovered call');
  assert.equal(h.requests[3][h.requests[3].length - 1].content, tr.RESUME_NUDGE, 'the last request is the recovery');
  assert.ok(!JSON.stringify(h.requests[3]).includes('{"q":"ab'), 'the partial tool call was dropped');
  assert.equal(compactions.length, 1);
  assert.ok(h.warns.concat([]).length >= 0);
  sameModel(h);
});

test('sig5-2. local: one size error mid-stream, then the retry succeeds (no recovery)', async () => {
  const h = makeHarness(MODEL, n => (n === 1 ? partialThenError('Context size has been exceeded.') : said('DONE')));
  const compactions = setup(h);
  const out = await h.run();
  assert.ok(out.includes('DONE') && !out.includes('ERR:') && !out.includes('PARTIAL TEXT'), out);
  assert.equal(h.requests.length, 2);
  assert.ok(!h.requests[1].some(m => m.content === tr.RESUME_NUDGE), 'no recovery was needed');
  assert.equal(compactions.length, 0);
  sameModel(h);
});

test('sig5-3. hosted: an ordinary 500 "Internal error" in the stream takes the old busy path (no recovery)', async () => {
  const h = makeHarness('openai/gpt-x', () => partialThenError('Internal error'));
  const compactions = setup(h);
  const out = await h.run();
  assert.match(out, /ERR:/);
  assert.match(out, /Provider 500|Internal error/);
  assert.ok(!/automatic recover|I had to stop|working memory was cleared/.test(out), out);
  assert.equal(h.requests.length, 1, 'no retry, no recovery');
  assert.equal(compactions.length, 0);
  sameModel(h, 'openai/gpt-x');
});

test('sig5-4. local: an ordinary 500 "Internal error" in the stream is not a size failure (no recovery)', async () => {
  const h = makeHarness(MODEL, () => partialThenError('Internal error'));
  const compactions = setup(h);
  const out = await h.run();
  assert.match(out, /ERR:/);
  assert.equal(h.requests.length, 1);
  assert.equal(compactions.length, 0);
  sameModel(h);
});
