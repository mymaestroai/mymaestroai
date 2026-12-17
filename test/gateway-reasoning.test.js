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
  { id: 'x-ai/grok-4.7', name: 'Grok 4.7', tools: true, reasoning: true },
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
    assert.strictEqual(s.seen[2].body.reasoning_effort, undefined, 'never both: the set effort moves into thinking_config');
    assert.deepStrictEqual(s.seen[2].body.extra_body, { google: { thinking_config: { include_thoughts: true, thinking_budget: 1024 } } });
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
  // Unreleased or, once released, the newest release section
  const first = log.indexOf('## [', log.indexOf('## [Unreleased]') + 5);
  assert.ok(/billed as reply tokens/.test(log.slice(0, log.indexOf('## [', first + 5))), 'the Unreleased or newest release entry carries the cost note');
});

// ── google/: the recorded real stream, end to end (fetch stubbed) ─────────
// test/fixtures/gemini-compat-thoughts.sse is a real capture of the OpenAI-compatible endpoint with include_thoughts on:
// chunk 1 opens '<thought>' and carries extra_content.google.thought:true, later thought chunks carry the flag with NO tag,
// the chunk that ends the thoughts starts '</thought>' with the answer in the same chunk and has no flag.
const GEMINI_SSE = fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-compat-thoughts.sse'), 'utf8');
const TOOLS56 = Array.from({ length: 56 }, (_, i) => ({ type: 'function', function: { name: `tool_${i}`, description: 'x', parameters: { type: 'object', properties: { a: { type: 'string' } } } } }));

async function runStubbed(model, options, sse = GEMINI_SSE) {
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    settings.updateSettings({ providers: { google: { url: 'http://127.0.0.1:9/v1beta/openai', apiKey: 'fake-key-not-real' } } });
    const res = await gw.chatCompletionStream([{ role: 'user', content: 'hello' }], { model, noRetries: true, max_tokens: 20000, ...options });
    const chunks = [];
    for await (const c of gw.parseSSEStream(res, {})) chunks.push(c);
    const delta = (k) => chunks.map(c => c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta[k]).filter(v => typeof v === 'string').join('');
    return { sent, chunks, text: delta('content'), reasoning: delta('reasoning') };
  } finally { globalThis.fetch = realFetch; }
}

test('google real stream: gemini-4-carbon with 56 tools and the panel asks include_thoughts (no reasoning_effort) and the thoughts become reasoning, the answer stays clean', async () => {
  const r = await runStubbed('google/gemini-4-carbon', { reasoningPanel: true, tools: TOOLS56 });
  assert.strictEqual(r.sent.length, 1);
  assert.strictEqual(r.sent[0].tools.length, 56);
  assert.strictEqual(r.sent[0].extra_body.google.thinking_config.include_thoughts, true);
  assert.strictEqual(r.sent[0].reasoning_effort, undefined);
  assert.match(r.reasoning, /Deciphering the Logic/);
  assert.match(r.reasoning, /Unveiling the Strategy/);
  assert.ok(r.text.startsWith('Draw one fruit'), `answer starts wrong: ${JSON.stringify(r.text.slice(0, 60))}`);
  assert.doesNotMatch(r.text, /<\/?thought>|Deciphering|Unveiling/);
  assert.doesNotMatch(r.reasoning, /<\/?thought>|Draw one fruit/);
});

test('google real stream: the thought flag (extra_content.google.thought) classifies tagless chunks, even when the tag is split or missing', async () => {
  const c = (delta) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
  const T = { google: { thought: true } };
  const sse = c({ content: '<tho', extra_content: T }) + c({ content: 'ught>First idea.', extra_content: T }) + c({ content: ' Second idea, no tag.', extra_content: T })
    + c({ content: 'Third, flagged only.', extra_content: T }) + c({ content: '</thou' }) + c({ content: 'ght>The answer.' }) + 'data: [DONE]\n\n';
  const r = await runStubbed('google/gemini-4-carbon', { reasoningPanel: true }, sse);
  assert.strictEqual(r.reasoning, 'First idea. Second idea, no tag.Third, flagged only.');
  assert.strictEqual(r.text, 'The answer.');
  // flag only, no tags at all
  const r2 = await runStubbed('google/gemini-4-carbon', { reasoningPanel: true }, c({ content: 'Only flagged thinking.', extra_content: T }) + c({ content: 'Plain answer.' }) + 'data: [DONE]\n\n');
  assert.strictEqual(r2.reasoning, 'Only flagged thinking.');
  assert.strictEqual(r2.text, 'Plain answer.');
});

// ── google/: an agent effort level and the thoughts switch never travel together ────
test('google: with an effort level the body carries thinking_config {thinking_level, include_thoughts} and no reasoning_effort (gemini 3/4); gemini-2.5 gets thinking_budget', async () => {
  const sse = `data: ${JSON.stringify(chat({ content: 'x' }))}\n\ndata: [DONE]\n\n`;
  const want = { minimal: 'low', low: 'low', medium: 'medium', high: 'high' };
  for (const [effortIn, level] of Object.entries({ low: 'low', medium: 'medium', high: 'high' })) {
    const r = await runStubbed('google/gemini-4-carbon', { reasoningPanel: true, effort: effortIn, tools: TOOLS56 }, sse);
    assert.strictEqual(r.sent[0].reasoning_effort, undefined, effortIn);
    assert.deepStrictEqual(r.sent[0].extra_body.google.thinking_config, { include_thoughts: true, thinking_level: level }, effortIn);
  }
  assert.strictEqual(gr.googleThinkingLevel('minimal', 'gemini-4-carbon'), want.minimal);
  assert.strictEqual(gr.googleThinkingLevel('xhigh', 'gemini-4-carbon'), 'high');
  assert.strictEqual(gr.googleThinkingLevel('xhigh', 'gemini-4-neon'), 'xhigh');
  assert.strictEqual(gr.googleThinkingLevel('xhigh', 'gemini-4-hydrogen'), 'xhigh');
  const budgets = { low: 1024, medium: 8192, high: 24576 };
  for (const [effortIn, b] of Object.entries(budgets)) {
    const r = await runStubbed('google/gemini-2.5-pro', { reasoningPanel: true, effort: effortIn }, sse);
    assert.strictEqual(r.sent[0].reasoning_effort, undefined);
    assert.deepStrictEqual(r.sent[0].extra_body.google.thinking_config, { include_thoughts: true, thinking_budget: b });
  }
  const none = await runStubbed('google/gemini-4-carbon', { reasoningPanel: true }, sse);   // no level: nothing to move
  assert.deepStrictEqual(none.sent[0].extra_body.google.thinking_config, { include_thoughts: true });
  const noPanel = await runStubbed('google/gemini-4-carbon', { effort: 'high' }, sse);      // no panel: the old request, untouched
  assert.strictEqual(noPanel.sent[0].reasoning_effort, 'high');
  assert.strictEqual(noPanel.sent[0].extra_body, undefined);
});

test('google: the refusal retry is exactly the request sent before the thoughts switch (reasoning_effort back, no thinking_config)', () => {
  const before = { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }], stream: true, reasoning_effort: 'medium', tools: [{ type: 'function', function: { name: 't' } }] };
  const body = JSON.parse(JSON.stringify(before));
  assert.strictEqual(gr.google(body, 'google', 'gemini-4-carbon'), true);
  assert.strictEqual(body.reasoning_effort, undefined);
  assert.strictEqual(body.extra_body.google.thinking_config.thinking_level, 'medium');
  const copy = { ...body };   // the gateway copies the body when it drops stream_options
  assert.deepStrictEqual(JSON.parse(JSON.stringify(gr.without(copy, 'google'))), before);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(gr.without(body, 'google'))), before);
  // gemini-2.5, and a body with no effort
  const b25 = { model: 'gemini-2.5-pro', messages: [], reasoning_effort: 'high' }; const o25 = JSON.parse(JSON.stringify(b25));
  gr.google(b25, 'google', 'gemini-2.5-pro');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(gr.without(b25, 'google'))), o25);
  const bn = { model: 'gemini-4-carbon', messages: [] };
  gr.google(bn, 'google', 'gemini-4-carbon');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(gr.without(bn, 'google'))), { model: 'gemini-4-carbon', messages: [] });
});

// ── openrouter/: a recorded chat-completions stream with reasoning + reasoning_details (fetch stubbed) ──
// test/fixtures/openrouter-grok-reasoning.sse: three chunks carry delta.reasoning text (x-ai/grok-4.7) each alongside a
// reasoning_details:[{type:'reasoning.text', text:<same>}] that must NOT be counted a second time; then the answer; then
// finish_reason stop with a usage chunk; then data: [DONE].
const OPENROUTER_SSE = fs.readFileSync(path.join(__dirname, 'fixtures', 'openrouter-grok-reasoning.sse'), 'utf8');

async function runStubbedOpenRouter(model, options, sse = OPENROUTER_SSE) {
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    settings.updateSettings({ providers: { openrouter: { url: 'http://127.0.0.1:9/api/v1', apiKey: 'fake-key-not-real' } } });
    const res = await gw.chatCompletionStream([{ role: 'user', content: 'hello' }], { model, noRetries: true, max_tokens: 20000, ...options });
    const chunks = [];
    for await (const c of gw.parseSSEStream(res, {})) chunks.push(c);
    const delta = (k) => chunks.map(c => c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta[k]).filter(v => typeof v === 'string').join('');
    return { sent, chunks, text: delta('content'), reasoning: delta('reasoning') + delta('reasoning_content') };
  } finally { globalThis.fetch = realFetch; }
}

test('openrouter stand-in stream: grok-4.7 reasoning deltas reach the reasoning text, the answer stays clean', async () => {
  const r = await runStubbedOpenRouter('openrouter/x-ai/grok-4.7', { reasoningPanel: true });
  assert.strictEqual(r.sent.length, 1);
  assert.deepStrictEqual(r.sent[0].reasoning, { enabled: true }, 'reasoning.enabled true, no effort');
  assert.strictEqual(r.sent[0].reasoning.effort, undefined);
  assert.strictEqual(r.reasoning, 'Step one: list the remainders. Step two: combine them. Step three: check.', 'the deltas, not doubled by reasoning_details');
  assert.strictEqual(r.text, 'The answer is 52.');
});

test('google: an endpoint that refuses the switch is asked again with the original reasoning_effort and the model is remembered', async () => {
  const s = await standIn((b) => b.extra_body ? { status: 400, message: 'Expected one of either reasoning_effort or custom thinking_config; found both.' } : [chat({ content: 'x' }), ...CHAT_DONE]);
  point('google', s);
  try {
    const r = await run('google/gemini-4-carbon', { showReasoning: true, effort: 'medium' });
    assert.strictEqual(s.seen.length, 2);
    assert.strictEqual(s.seen[0].body.reasoning_effort, undefined);
    assert.strictEqual(s.seen[0].body.extra_body.google.thinking_config.thinking_level, 'medium');
    assert.strictEqual(s.seen[1].body.reasoning_effort, 'medium');
    assert.strictEqual(s.seen[1].body.extra_body, undefined);
    assert.strictEqual(r.text, 'x');
  } finally { s.server.close(); }
});

// ── openai /responses with an empty reasoning summary: the token count still reaches the hub's decision ─────────────────────────
// test/fixtures/openai-responses-empty-summary.sse: a reasoning item with summary [] (no summary text events), the answer, and a
// usage with output_tokens_details.reasoning_tokens 37. The page then says "reasoned (37 tokens) but not shared" (reasoning-hidden.test.js).
test('openai real stream: an empty reasoning summary gives no reasoning text, the answer stays clean, and usage carries 37 reasoning tokens to the hub\'s "not shared" decision', async () => {
  const sse = fs.readFileSync(path.join(__dirname, 'fixtures', 'openai-responses-empty-summary.sse'), 'utf8');
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }); };
  try {
    settings.updateSettings({ providers: { openai: { url: 'http://127.0.0.1:9/v1', apiKey: 'fake-key-not-real' } } });
    const res = await gw.chatCompletionStream([{ role: 'user', content: 'hello' }], { model: 'openai/gpt-5.5', noRetries: true, max_tokens: 20000, reasoningPanel: true });
    const chunks = [];
    for await (const c of gw.parseSSEStream(res, {})) chunks.push(c);
    const delta = (k) => chunks.map(c => c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta[k]).filter(v => typeof v === 'string').join('');
    assert.ok(sent[0].url.endsWith('/responses'), sent[0].url);
    assert.strictEqual(delta('reasoning'), '', 'no reasoning text came');
    assert.strictEqual(delta('content'), 'The answer is 52.');
    const usage = chunks.map(c => c.usage).filter(Boolean).pop();
    assert.strictEqual(usage.completion_tokens_details.reasoning_tokens, 37);
    const sdkChat = require(path.join(ISO.lib, 'sdk-chat'));
    assert.strictEqual(sdkChat.reasoningHiddenTokens(usage), 37, 'the place the hub reads it for the reasoning_hidden event');
  } finally { globalThis.fetch = realFetch; }
});
