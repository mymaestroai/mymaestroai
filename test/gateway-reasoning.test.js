'use strict';
// Visible reasoning on every gateway route (the reasoning panel). Whenever the caller shows a panel (and whatever an old stored
// showReasoning says: there is no setting any more), chatCompletionStream asks each provider
// for its reasoning in the provider's own form, only for a model that takes it, never raising an effort level; the recorded
// streams in each provider's real format turn into the reasoning events the page shows (delta.reasoning / reasoning_content).
// Nothing live: lib/ runs from a throwaway install, every provider is a stand-in server on this computer with a made-up key.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('gateway-reasoning-iso-');

// OpenRouter's catalogue (the real reader, a made-up file): one model that reasons, one that does not.
fs.writeFileSync(path.join(ISO.data, 'openrouter-models.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), models: [
  { id: 'acme/think-1', name: 'Think', tools: true, reasoning: true },
  { id: 'acme/plain-1', name: 'Plain', tools: true, reasoning: false },
] }));

const log = console.log, warn = console.warn, error = console.error;
let gw, settings, gr, quirksLib;
test.before(() => {
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  gw = require(path.join(ISO.lib, 'gateway-client'));
  settings = require(path.join(ISO.lib, 'settings'));
  gr = require(path.join(ISO.lib, 'gateway-reasoning'));
  quirksLib = require(path.join(ISO.lib, 'model-quirks'));
});
test.after(() => { console.log = log; console.warn = warn; console.error = error; });
test.beforeEach(() => { gr.forget(); });

// A stand-in provider. `reply(body, url, n)` returns an array of SSE `data:` payload strings, or { status, message } for an error.
function standIn(reply) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ url: req.url, body });
      const r = reply(body, req.url, seen.length);
      if (r && !Array.isArray(r)) {
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: r.message } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const p of r) res.write(`data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`);
      res.end();
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}
function point(provider, s, path_ = '') { settings.updateSettings({ providers: { [provider]: { url: s.url + path_, apiKey: 'fake-key-not-real' } } }); }

// options.showReasoning: true / false = a chat turn (with the panel) with the old showReasoning value stored as true / false: both ask,
// absent = a caller with no panel (a health check, the OpenAI-compatible server, a Tiger Team member): nothing is asked.
async function run(model, options = {}) {
  const { showReasoning, ...rest } = options;
  settings.updateSettings({ showReasoning: showReasoning !== false });
  const res = await gw.chatCompletionStream([{ role: 'user', content: 'hello' }], { model, noRetries: true, max_tokens: 20000, ...rest, ...(showReasoning === undefined ? {} : { reasoningPanel: true }) });
  const chunks = [];
  for await (const c of gw.parseSSEStream(res, {})) chunks.push(c);
  const delta = (k) => chunks.map(c => c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta[k]).filter(v => typeof v === 'string').join('');
  return { chunks, text: delta('content'), reasoning: delta('reasoning') + delta('reasoning_content') };
}

// Recorded streams, each in the provider's real format.
const ANTHROPIC_STREAM = () => [
  { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Weighing the two options.' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'The answer.' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } },
  { type: 'message_stop' },
].map(e => `${JSON.stringify(e)}`);
const chat = (delta, extra = {}) => ({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }], ...extra });
const CHAT_DONE = [chat({}, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }), '[DONE]'];

// ── anthropic/ ───────────────────────────────────────────────────────────

const ANTH = 'anthropic/claude-sonnet-5-5';
test('anthropic: a chat turn asks thinking adaptive + summarized, no effort added, default temperature, a stored showReasoning=false changes nothing; no panel = no thinking', async () => {
  const s = await standIn(() => ANTHROPIC_STREAM());
  point('anthropic', s);
  try {
    const on = await run(ANTH, { showReasoning: true });
    const b = s.seen[0].body;
    assert.strictEqual(s.seen[0].url, '/v1/messages');
    assert.deepStrictEqual(b.thinking, { type: 'adaptive', display: 'summarized' });
    assert.strictEqual(b.output_config, undefined, 'asking for the reasoning sets no effort');
    assert.strictEqual(b.temperature, undefined);
    assert.ok(b.max_tokens >= 4096);
    assert.strictEqual(on.reasoning, 'Weighing the two options.', 'the thinking arrives as reasoning events');
    assert.strictEqual(on.text, 'The answer.', 'and never as reply text');

    await run(ANTH, { showReasoning: false });   // the old setting stored off: still asked
    await run(ANTH, {});                          // no panel (health check, compatible server, Tiger Team member): not asked
    assert.deepStrictEqual(s.seen[1].body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.strictEqual(s.seen[2].body.thinking, undefined);

    // an effort level that is set stays exactly as it was, and none is invented
    await run(ANTH, { showReasoning: true, effort: 'low' });
    assert.strictEqual(s.seen[3].body.output_config.effort, 'low');
    assert.deepStrictEqual(s.seen[3].body.thinking, { type: 'adaptive', display: 'summarized' });
  } finally { s.server.close(); }
});

test('anthropic: only models that think adaptively, only at the start of a turn, never with a set temperature or too little room', async () => {
  const s = await standIn(() => ANTHROPIC_STREAM());
  point('anthropic', s);
  try {
    await run('anthropic/claude-haiku-4-5', { showReasoning: true });                 // extended thinking only: not asked
    await run('anthropic/claude-opus-4-5', { showReasoning: true });
    await run('anthropic/claude-opus-4-6', { showReasoning: true });                  // asked
    await run(ANTH, { showReasoning: true, temperature: 0.3 });                       // the person's own sampling wins
    await run(ANTH, { showReasoning: true, max_tokens: 1000 });                       // no room for thinking and an answer
    const tool = [{ role: 'user', content: 'q' }, { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'Read', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 't1', content: 'x' }];
    settings.updateSettings({ showReasoning: true });
    const res = await gw.chatCompletionStream(tool, { model: ANTH, noRetries: true, max_tokens: 20000, reasoningPanel: true });   // a tool step: earlier thinking blocks are not kept
    for await (const c of gw.parseSSEStream(res, {})) void c;
    const asked = s.seen.map(x => !!x.body.thinking);
    assert.deepStrictEqual(asked, [false, false, true, false, false, false]);
  } finally { s.server.close(); }
});

test('anthropic: a 400 naming the thinking is asked again without it and remembered for that model', async () => {
  const s = await standIn((b) => b.thinking ? { status: 400, message: 'thinking.display: Extra inputs are not permitted' } : ANTHROPIC_STREAM());
  point('anthropic', s);
  try {
    const r = await run('anthropic/claude-fable-5-1', { showReasoning: true });
    assert.strictEqual(s.seen.length, 2);
    assert.ok(s.seen[0].body.thinking && !s.seen[1].body.thinking);
    assert.strictEqual(r.text, 'The answer.');
    await run('anthropic/claude-fable-5-1', { showReasoning: true });
    assert.strictEqual(s.seen.length, 3, 'remembered: the next turn goes straight without it');
    assert.ok(!s.seen[2].body.thinking);
  } finally { s.server.close(); }
});

test('anthropic: any other 400 passes through untouched', async () => {
  const s = await standIn(() => ({ status: 400, message: 'prompt is too long' }));
  point('anthropic', s);
  try {
    await assert.rejects(() => run(ANTH, { showReasoning: true }), /prompt is too long/);
    assert.strictEqual(s.seen.length, 1);
  } finally { s.server.close(); }
});

// ── openai/ ──────────────────────────────────────────────────────────────

const RESPONSES_STREAM = () => [
  { type: 'response.created', response: { id: 'resp_1', model: 'gpt-5.5' } },
  { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 0, delta: 'Checking the units. ' },
  { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 1, delta: 'Then the sum.' },
  { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Forty-two.' },
  { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 9 } } },
];
const respEvents = (evs) => evs.map(e => JSON.stringify(e));

test('openai: a reasoning model with no tools and no effort goes to /responses with summary auto (stored setting off too); /chat/completions with no panel', async () => {
  const s = await standIn((b, url) => url.endsWith('/responses') ? respEvents(RESPONSES_STREAM()) : [chat({ content: 'hi' }), ...CHAT_DONE]);
  point('openai', s);
  try {
    const on = await run('openai/gpt-5.5', { showReasoning: true });
    assert.ok(s.seen[0].url.endsWith('/responses'), s.seen[0].url);
    assert.deepStrictEqual(s.seen[0].body.reasoning, { summary: 'auto' }, 'a summary, no effort');
    assert.strictEqual(s.seen[0].body.reasoning_effort, undefined);
    assert.strictEqual(on.reasoning, 'Checking the units. \n\nThen the sum.');
    assert.strictEqual(on.text, 'Forty-two.');

    await run('openai/gpt-5.5', { showReasoning: false });
    assert.ok(s.seen[1].url.endsWith('/responses'), s.seen[1].url);
    assert.deepStrictEqual(s.seen[1].body.reasoning, { summary: 'auto' });
    await run('openai/gpt-5.5', {});
    assert.ok(s.seen[2].url.endsWith('/chat/completions'));
  } finally { s.server.close(); }
});

test('openai: /responses keeps the effort mapping, tools, the cache key and the service tier; the effort is never raised', async () => {
  const s = await standIn(() => respEvents(RESPONSES_STREAM()));
  point('openai', s);
  try {
    const tools = [{ type: 'function', function: { name: 'Read', description: 'd', parameters: { type: 'object', properties: {} } } }];
    await run('openai/gpt-5.5', { showReasoning: true, tools });   // tools but no effort level: /responses with a summary only
    assert.ok(s.seen[0].url.endsWith('/responses'));
    assert.deepStrictEqual(s.seen[0].body.reasoning, { summary: 'auto' });
    assert.strictEqual(s.seen[0].body.tools.length, 1);
    await run('openai/gpt-5.5', { showReasoning: true, effort: 'medium', tools, agent: 'ann', tier: 'fast' });
    const b = s.seen[1].body;
    assert.ok(s.seen[1].url.endsWith('/responses'));
    assert.deepStrictEqual(b.reasoning, { effort: 'medium', summary: 'auto' });
    assert.strictEqual(b.tools.length, 1);
    assert.strictEqual(b.service_tier, 'priority');
    assert.ok(/^hub-[0-9a-f]{24}$/.test(b.prompt_cache_key), String(b.prompt_cache_key));
    assert.strictEqual(b.stream, true);
  } finally { s.server.close(); }
});

test('openai: a model that is not a reasoning model, or is marked as refusing the field, stays on /chat/completions', async () => {
  const s = await standIn(() => [chat({ content: 'hi' }), ...CHAT_DONE]);
  point('openai', s);
  try {
    assert.strictEqual(quirksLib.quirks('o1-mini').visibleReasoning, false);
    assert.strictEqual(quirksLib.quirks('gpt-5-chat-latest').visibleReasoning, false);
    for (const m of ['gpt-4.1', 'gpt-4o', 'gpt-5-chat-latest', 'o1-mini']) await run(`openai/${m}`, { showReasoning: true });
    assert.ok(s.seen.every(x => x.url.endsWith('/chat/completions')), s.seen.map(x => x.url).join());
    gr.remember(gr.keyOf('openai', 'gpt-5.5'));   // a model remembered as refusing it
    await run('openai/gpt-5.5', { showReasoning: true });
    assert.ok(s.seen[4].url.endsWith('/chat/completions'));
  } finally { s.server.close(); }
});

test('openai: /responses refusing the turn (summaries need a verified organization) falls back to /chat/completions once and is remembered', async () => {
  const s = await standIn((b, url) => url.endsWith('/responses') ? { status: 400, message: 'Your organization must be verified to generate reasoning summaries.' } : [chat({ content: 'hi' }), ...CHAT_DONE]);
  point('openai', s);
  try {
    const r = await run('openai/o4-mini', { showReasoning: true });
    assert.deepStrictEqual(s.seen.map(x => x.url.replace(/^.*\/(responses|chat\/completions)$/, '$1')), ['responses', 'chat/completions']);
    assert.strictEqual(r.text, 'hi');
    await run('openai/o4-mini', { showReasoning: true });
    assert.ok(s.seen[2].url.endsWith('/chat/completions') && s.seen.length === 3, 'remembered');
  } finally { s.server.close(); }
});

// ── google/ ──────────────────────────────────────────────────────────────

test('google: include_thoughts in extra_body.google.thinking_config, no effort added, also with the stored setting off; no panel = nothing', async () => {
  const s = await standIn(() => [chat({ content: 'x' }), ...CHAT_DONE]);
  point('google', s);
  try {
    await run('google/gemini-2.5-pro', { showReasoning: true });
    assert.deepStrictEqual(s.seen[0].body.extra_body, { google: { thinking_config: { include_thoughts: true } } });
    assert.strictEqual(s.seen[0].body.reasoning_effort, undefined);
    await run('google/gemini-2.5-pro', { showReasoning: false });
    assert.deepStrictEqual(s.seen[1].body.extra_body, { google: { thinking_config: { include_thoughts: true } } });
    await run('google/gemini-2.5-pro', { showReasoning: true, effort: 'low' });
    assert.strictEqual(s.seen[2].body.reasoning_effort, 'low', 'the set effort is kept');
    await run('google/gemini-2.0-flash', { showReasoning: true });   // does not think
    assert.strictEqual(s.seen[3].body.extra_body, undefined);
    await run('google/gemini-2.5-pro', {});                           // no panel
    assert.strictEqual(s.seen[4].body.extra_body, undefined);
  } finally { s.server.close(); }
});

test('google: thoughts written as <thought> tags in the reply (even split across chunks) become reasoning events, never reply text', async () => {
  const pieces = ['<tho', 'ught>Look at the ', 'dates.</thought', '>\n\nIt is ', 'Tuesday.'];
  const s = await standIn(() => [...pieces.map(p => chat({ content: p })), ...CHAT_DONE]);
  point('google', s);
  try {
    const r = await run('google/gemini-3.1-pro', { showReasoning: true });
    assert.strictEqual(r.reasoning, 'Look at the dates.');
    assert.strictEqual(r.text, 'It is Tuesday.');
  } finally { s.server.close(); }
});

test('google: a model that refuses the field is asked again without it and remembered; a remembered model is never sent it', async () => {
  const s = await standIn((b) => b.extra_body ? { status: 400, message: 'Invalid JSON payload received. Unknown name "extra_body"' } : [chat({ content: 'x' }), ...CHAT_DONE]);
  point('google', s);
  try {
    const r = await run('google/gemini-2.5-flash', { showReasoning: true });
    assert.strictEqual(s.seen.length, 2);
    assert.ok(s.seen[0].body.extra_body && !s.seen[1].body.extra_body);
    assert.strictEqual(r.text, 'x');
    await run('google/gemini-2.5-flash', { showReasoning: true });
    assert.strictEqual(s.seen.length, 3);
    assert.strictEqual(s.seen[2].body.extra_body, undefined);
  } finally { s.server.close(); }
});

// ── openrouter/ ──────────────────────────────────────────────────────────

test('openrouter: a model the catalogue lists as reasoning gets reasoning:{enabled:true} (its default effort) when no level is set, even with the old setting stored off; others and no panel get nothing', async () => {
  const s = await standIn(() => [chat({ reasoning: 'Thinking it over. ' }), chat({ reasoning: 'Done.' }), chat({ content: 'Fine.' }), ...CHAT_DONE]);
  point('openrouter', s);
  try {
    const on = await run('openrouter/acme/think-1', { showReasoning: true });
    assert.deepStrictEqual(s.seen[0].body.reasoning, { enabled: true }, 'enabled, no effort field and no token budget');
    assert.strictEqual(s.seen[0].body.reasoning_effort, undefined);
    assert.strictEqual(on.reasoning, 'Thinking it over. Done.');
    assert.strictEqual(on.text, 'Fine.');
    await run('openrouter/acme/think-1', { showReasoning: false });
    assert.deepStrictEqual(s.seen[1].body.reasoning, { enabled: true }, 'the stored setting changes nothing');
    await run('openrouter/acme/plain-1', { showReasoning: true });
    assert.strictEqual(s.seen[2].body.reasoning, undefined);
    await run('openrouter/acme/unknown-9', { showReasoning: true });
    assert.strictEqual(s.seen[3].body.reasoning, undefined);
    await run('openrouter/acme/think-1', { showReasoning: true, effort: 'high' });
    assert.deepStrictEqual(s.seen[4].body.reasoning, { effort: 'high', enabled: true }, 'a level that is set is kept, never raised');
    await run('openrouter/acme/think-1', {});
    assert.strictEqual(s.seen[5].body.reasoning, undefined, 'no panel: not asked');
    assert.strictEqual(s.seen[0].body.reasoning.max_tokens, undefined);
  } finally { s.server.close(); }
});

test('openrouter: enabled:true is OpenRouter\'s documented form and requestExtras adds nothing else (lib/openrouter)', () => {
  const or = require(path.join(ISO.lib, 'openrouter')).getOpenRouter();
  const b1 = { messages: [], max_tokens: 100 };
  or.requestExtras(b1, 'acme/think-1', { showReasoning: true });
  assert.deepStrictEqual(b1.reasoning, { enabled: true });
  const b2 = { messages: [], reasoning_effort: 'low' };
  or.requestExtras(b2, 'acme/think-1', { showReasoning: true });
  assert.deepStrictEqual(b2.reasoning, { effort: 'low', enabled: true });
  const b3 = { messages: [], reasoning: { exclude: true } };
  or.requestExtras(b3, 'acme/think-1', { showReasoning: true });
  assert.deepStrictEqual(b3.reasoning, { exclude: true }, 'a model told to hide it stays hidden');
  const b4 = { messages: [] };
  or.requestExtras(b4, 'acme/think-1', {});
  assert.strictEqual(b4.reasoning, undefined);
});

test('openrouter: a 400 naming the reasoning field is asked again without it and remembered', async () => {
  const s = await standIn((b) => b.reasoning ? { status: 400, message: 'reasoning is not supported by this provider' } : [chat({ content: 'ok' }), ...CHAT_DONE]);
  point('openrouter', s);
  try {
    const r = await run('openrouter/acme/think-1', { showReasoning: true });
    assert.strictEqual(s.seen.length, 2);
    assert.ok(!s.seen[1].body.reasoning);
    assert.strictEqual(r.text, 'ok');
    await run('openrouter/acme/think-1', { showReasoning: true });
    assert.strictEqual(s.seen.length, 3);
    assert.strictEqual(s.seen[2].body.reasoning, undefined);
  } finally { s.server.close(); }
});

// ── perplexity/ and local/ ───────────────────────────────────────────────

test('perplexity: sonar-reasoning puts its thinking in <think> tags; it becomes reasoning events and nothing is asked of the model', async () => {
  const s = await standIn(() => [chat({ content: '<think>\nCompare the sources' }), chat({ content: '.\n</think>\n\nThe capital is Paris.' }), ...CHAT_DONE]);
  point('perplexity', s);
  try {
    const r = await run('perplexity/sonar-reasoning-pro', { showReasoning: true });
    assert.strictEqual(r.reasoning, '\nCompare the sources.\n');
    assert.strictEqual(r.text, 'The capital is Paris.');
    assert.deepStrictEqual(Object.keys(s.seen[0].body).filter(k => /reason|think|extra/.test(k)), []);
    const plain = await run('perplexity/sonar-pro', { showReasoning: true });   // other models: text untouched
    assert.strictEqual(plain.reasoning, '');
    assert.ok(plain.text.includes('<think>'));
  } finally { s.server.close(); }
});

test('local models: reasoning_content from the engine passes through as it did, and nothing extra is sent', async () => {
  const s = await standIn(() => [chat({ reasoning_content: 'Hmm. ' }), chat({ content: 'Yes.' }), ...CHAT_DONE]);
  process.env.LM_STUDIO_URL = s.url;
  try {
    const r = await run('lmstudio/model-a', { showReasoning: true });
    assert.strictEqual(r.reasoning, 'Hmm. ');
    assert.strictEqual(r.text, 'Yes.');
    assert.strictEqual(s.seen[0].body.reasoning, undefined);
    assert.strictEqual(s.seen[0].body.extra_body, undefined);
  } finally { s.server.close(); }
});

// ── the tag reader and the caller ────────────────────────────────────────

test('splitThinkTags: tags split anywhere, held text released at the end, text without tags untouched', () => {
  const sp = gr.splitThinkTags('think');
  const out = { c: '', r: '' };
  for (const piece of ['a <', 'thi', 'nk>b', '</thi', 'nk> c <', 'x']) { const x = sp.feed(piece); out.c += x.content; out.r += x.reasoning; }
  const x = sp.flush(); out.c += x.content; out.r += x.reasoning;
  assert.deepStrictEqual(out, { c: 'a c <x', r: 'b' });
});

test('the chat turn lets the gateway ask for reasoning (not for Tiger Team members) and the page reads reasoning events', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(/turnStartedAt: ledgerStartedAt, reasoningPanel: !tigerTeam \}/.test(src));
  assert.ok(/choice\.delta\.reasoning_content/.test(src));
});

test('no setting any more: the Claude client, Codex and the gateway ask unconditionally; the cost note is in the CHANGELOG', () => {
  const root = path.join(__dirname, '..');
  const chat = fs.readFileSync(path.join(root, 'lib', 'sdk-chat.js'), 'utf8');
  assert.ok(/\.\.\.\(adaptiveThinking\(sdkModel\) \? \{ thinking: \{ type: 'adaptive', display: 'summarized' \} \} : \{\}\),/.test(chat), 'the Claude client');
  assert.ok(!/showReasoning/.test(chat), 'sdk-chat has no setting to read');
  assert.ok(!/showReasoning/.test(fs.readFileSync(path.join(root, 'lib', 'gateway-client.js'), 'utf8')) || !/getSetting\('showReasoning'/.test(fs.readFileSync(path.join(root, 'lib', 'gateway-client.js'), 'utf8')));
  assert.ok(!/billed as reply tokens/.test(fs.readFileSync(path.join(root, 'app.js'), 'utf8')), 'no settings help text any more');
  const log = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  assert.ok(/billed as reply tokens/.test(log.slice(0, log.indexOf('## [', log.indexOf('## [Unreleased]') + 5))), 'the Unreleased entry carries the cost note');
});
