'use strict';
// Drives streamViaGateway with a fake gateway (the harness of length-stop.test.js, with a settable window, tool and request log)
// to check what the model call actually carries after the turn budget's fit.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const lsSrc = fs.readFileSync(path.join(__dirname, 'length-stop.test.js'), 'utf8');
const hStart = lsSrc.indexOf('function harness('), hEnd = lsSrc.indexOf('const thought = ');
let hsrc = lsSrc.slice(hStart, hEnd);
function swap(a, b) { assert.ok(hsrc.includes(a), 'harness text changed: ' + a); hsrc = hsrc.replace(a, b); }
swap('function harness(model, respond, agentName = \'coord\') {', 'function harness(model, respond, agentName = \'coord\', cfg = {}) {');
swap('window: 160000, source', 'window: cfg.window || 160000, source');
swap('buildAllTools: async () => ({ openaiTools: [], handlers: new Map() })', 'buildAllTools: async () => ({ openaiTools: cfg.tool ? [{ type: \'function\', function: { name: \'big\', description: \'x\', parameters: { type: \'object\', properties: {} } } }] : [], handlers: new Map(cfg.tool ? [[\'big\', cfg.tool]] : []) })');
swap('optsSeen.push({ model: opts.model,', 'optsSeen.push({ maxTokens: opts.max_tokens, model: opts.model,');
swap("{ ephemeral: true })", "{ ephemeral: true })");
swap('const run = () =>', 'ctx.raceStop = p => p;\n  const run = () =>');
const makeHarness = new Function('require', 'source', 'vm', 'lengthStop', 'describeLengthStop', 'fs', 'path', hsrc + '\nreturn harness;')(
  p => require(p.startsWith('.') ? path.join(__dirname, p) : p), fs.readFileSync(path.join(__dirname, '../lib/sdk-chat.js'), 'utf8'), require('node:vm'), require('../lib/length-stop'), require('../lib/length-stop').describeLengthStop, fs, path);

const said = content => ({ events: [{ choices: [{ delta: { content }, finish_reason: 'stop' }] }] });
const toolCall = { events: [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'big', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }] };
const OVER = "This reply got too long for the model's memory. Everything so far is kept; send continue and it picks up from here.";

test('only the newest tool result is too big: the request the gateway receives carries the trimmed result', async () => {
  const h = makeHarness('local/qwen3.8-27b', n => (n === 1 ? toolCall : said('Done.')), 'coord', { window: 16000, tool: async () => 'y'.repeat(120000) });
  await h.run();
  const second = h.requests[1];
  assert.ok(second, 'the turn went on after the tool call');
  const tool = second.find(m => m.role === 'tool');
  assert.ok(tool.content.length < 120000, `the sent result was cut (${tool.content.length} chars)`);
  assert.match(tool.content, /\[result trimmed to fit the model's memory: 120000 chars/);
});

test('a request that cannot fit because of this turn\'s own earlier steps: reply sentence + compaction, no model call', async () => {
  const compactions = [];
  // the first reply is a tool call whose arguments alone are bigger than the window: nothing the fit may cut
  const hugeCall = { events: [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'big', arguments: JSON.stringify({ q: 'a'.repeat(30000) }) } }] }, finish_reason: 'tool_calls' }] }] };
  const h = makeHarness('local/qwen3.8-27b', n => (n === 1 ? hugeCall : said('never')), 'coord', { window: 8000, tool: async () => 'ok' });
  h.ctx.compaction.request = (...a) => compactions.push(a);
  h.ctx.autoRecoverSetting = false;   // pins today's overflow sentence (auto-recovery is off)
  const out = await h.run();
  assert.equal(h.requests.length, 1, 'only the first call went out; the second was not sent');
  assert.ok(out.includes(OVER), out);
  assert.equal(compactions.length, 1);
});

test('this turn\'s own message too long: the shorten sentence, no compaction request, no model call', async () => {
  const compactions = [];
  const h = makeHarness('local/qwen3.8-27b', () => said('never'), 'coord', { window: 4000 });
  h.ctx.compaction.request = (...a) => compactions.push(a);
  const out = await h.ctx.streamViaGateway('coord', 'W'.repeat(60000), [], { writeHead() {}, end() {}, writableEnded: false, destroyed: false }, { ephemeral: true });
  assert.equal(h.requests.length, 0);
  assert.ok(out.includes('This message is too long for the model\'s memory. Please shorten it or send it in parts.'), out);
  assert.ok(!out.includes(OVER));
  assert.equal(compactions.length, 0);
});

test('a hosted model: max_tokens is clamped to the room the window leaves; a big window keeps 32000', async () => {
  const small = makeHarness('openai/gpt-x', () => said('ok'), 'coord', { window: 65536 });
  small.ctx.loadAgentContext = async () => 'S'.repeat(4 * 40000);   // ~40K tokens
  await small.run();
  assert.equal(small.requests.length, 1);
  assert.ok(small.optsSeen[0].maxTokens <= 25536 && small.optsSeen[0].maxTokens >= 1024, `max_tokens ${small.optsSeen[0].maxTokens}`);
  const big = makeHarness('openai/gpt-x', () => said('ok'), 'coord', { window: 200000 });
  big.ctx.loadAgentContext = async () => 'S'.repeat(4 * 40000);
  await big.run();
  assert.equal(big.optsSeen[0].maxTokens, 32000);
});
