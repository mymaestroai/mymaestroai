'use strict';
// Using a model on another computer over a link (lib/net/linked-models, call.modelsList/modelsChat, provider 'linked' in the
// gateway client, the privacy refusals). A fake messenger / fake session stands in for the link: no network, no model server,
// no data folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-linked-models-iso-');   // the lib/ tree is a throwaway copy: nothing here reads or writes the real data/
const lib = (f) => require(path.join(ISO.lib, f));
const LM = lib('net/linked-models');
const { createCall } = lib('net/msg/call');
const gw = lib('gateway-client');
const research = lib('research');
const billing = lib('billing');
const budget = lib('net/budget');

const LK1 = 'lk-6fb9da798e24c0ae';
const LK2 = 'lk-0123456789abcdef';
const LK3 = 'lk-aaaaaaaaaaaaaaaa';
const M1 = `linked/${LK1}/local/qwen3.8-27b`;
const TID = 'a'.repeat(32);
const CTX = 'b'.repeat(32);

const ALL_OK = {
  keptOnBox: () => false, isWallet: () => false, parentOf: () => null, teamFolderOf: () => null,
  getAgent: (n) => ({ name: n, policy: { roots: [] } }),
};

function linksOf() {
  return [
    { id: LK1, name: 'Workshop', peerName: 'Workshop Maestro', state: 'active' },
    { id: LK2, name: 'Garage link', peerName: '', state: 'active' },
    { id: LK3, name: 'Paused one', peerName: 'Old Maestro', state: 'paused' },
  ];
}

function fakeMessenger(over = {}) {
  const sent = [];
  const m = {
    sent, listCalls: 0,
    hasModels: (id) => id !== 'none',
    async modelsList(linkId) {
      m.listCalls++;
      if (linkId === LK1) return [{ id: 'local/qwen3.8-27b', contextWindow: 32768, tools: true, vision: false, loaded: true, swapMs: 0 }];
      if (linkId === LK2) return [{ id: 'ninfer/llama-8b', contextWindow: 8192, tools: false, vision: false, loaded: false, swapMs: 4000 }];
      throw Object.assign(new Error('x'), { code: 'unavailable' });
    },
    async modelsChat(linkId, params, opts) {
      sent.push({ linkId, params, opts });
      if (over.chat) return over.chat(linkId, params, opts);
      if (opts && opts.onDelta) { opts.onDelta('Hel'); opts.onDelta('lo'); }
      return { text: 'Hello there', calls: [], usage: { input: 12, output: 3 }, state: 'completed' };
    },
  };
  return m;
}

function setup(over = {}, mOver = {}) {
  const m = fakeMessenger(mOver);
  let t = 1000000;
  LM._setDeps(Object.assign({ messenger: () => m, links: linksOf, now: () => t }, ALL_OK, over));
  return { m, tick: (ms) => { t += ms; } };
}

test.afterEach(() => LM._setDeps({ messenger: () => null, links: () => [] }));   // nothing real is ever read

// ── ids ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('id format and parse', () => {
  assert.strictEqual(LM.formatId(LK1, 'local/qwen3.8-27b'), M1);
  assert.deepStrictEqual(LM.parseId(M1), { linkId: LK1, servingId: 'local/qwen3.8-27b' });
  assert.deepStrictEqual(LM.parseId(`linked/${LK1}/openrouter/x/y:free`), { linkId: LK1, servingId: 'openrouter/x/y:free' });
  for (const bad of ['local/qwen', 'linked/', `linked/${LK1}`, `linked/${LK1}/`, `linked/${LK1}/noslash`, 'linked//local/x', null, 5]) {
    assert.strictEqual(LM.parseId(bad), null, String(bad));
  }
  assert.strictEqual(LM.formatId('bad link', 'local/x'), null);
  assert.strictEqual(LM.shortName('local/qwen3.8-27b'), 'qwen3.8-27b');
});

// ── list ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('list: a shared Claude model is named plainly, then "on <peer>"; other models keep their own name', async () => {
  const { m } = setup();
  m.modelsList = async (linkId) => (linkId === LK1
    ? [{ id: 'claude-sdk/claude-opus-5-5', contextWindow: 200000 }, { id: 'claude-sdk/claude-sonnet-4-6[1m]', contextWindow: 1000000 }, { id: 'openai/gpt-6.2', contextWindow: 100000 }]
    : []);
  LM._reset && LM._reset();
  const l = await LM.list();
  assert.deepStrictEqual(l.filter((e) => e.linkId === LK1).map((e) => e.display),
    ['Opus 5.5 on Workshop Maestro', 'Sonnet 4.6 on Workshop Maestro', 'gpt-6.2 on Workshop Maestro']);
  assert.strictEqual(LM.displayOf(`linked/${LK1}/claude-sdk/claude-opus-5-5`), 'Opus 5.5 on Workshop Maestro');
});
test('list: two links, a paused link has none, cached 60 s, a failing link never throws', async () => {
  const { m, tick } = setup();
  const l = await LM.list();
  assert.deepStrictEqual(l.map((e) => e.id).sort(), [M1, `linked/${LK2}/ninfer/llama-8b`].sort());
  const e1 = l.find((e) => e.id === M1);
  assert.strictEqual(e1.display, 'qwen3.8-27b on Workshop Maestro');
  assert.strictEqual(e1.contextWindow, 32768);
  assert.strictEqual(l.find((e) => e.linkId === LK2).display, 'llama-8b on Garage link');   // no peer name: the link's name
  assert.strictEqual(m.listCalls, 2);                                                         // the paused link was never asked
  await LM.list(); tick(30000); await LM.list();
  assert.strictEqual(m.listCalls, 2);                                                         // cached
  tick(31000); await LM.list();
  assert.strictEqual(m.listCalls, 4);                                                         // 60 s passed
  assert.deepStrictEqual(LM.cachedIds().sort(), [M1, `linked/${LK2}/ninfer/llama-8b`].sort());
  assert.strictEqual(LM.displayOf(M1), 'qwen3.8-27b on Workshop Maestro');
});

test('list: a failing link has none; no messenger gives an empty list; a link without models1 is not asked', async () => {
  setup({ links: () => [{ id: LK3, name: 'x', state: 'active' }, { id: 'none', name: 'y', state: 'active' }] });
  assert.deepStrictEqual(await LM.list(), []);
  LM._setDeps(Object.assign({ messenger: () => null, links: linksOf }, ALL_OK));
  assert.deepStrictEqual(await LM.list(), []);
  LM._setDeps(Object.assign({ messenger: () => { throw new Error('boom'); }, links: () => { throw new Error('boom'); } }, ALL_OK));
  assert.deepStrictEqual(await LM.list(), []);
});

// ── chat through the 'linked' provider ─────────────────────────────────────────────────────────────────────────────
test('gateway: resolveProvider and transportFor know linked, no HTTP', () => {
  const r = gw.resolveProvider(M1);
  assert.strictEqual(r.provider, 'linked');
  assert.strictEqual(r.modelId, `${LK1}/local/qwen3.8-27b`);
  const t = gw.transportFor(M1);
  assert.strictEqual(t.api, 'linked');
  assert.strictEqual(t.url, null);
});

test('chatCompletion through linked: OpenAI shape, text and tool_calls, system as a labelled instructions part', async () => {
  const { m } = setup({}, { chat: async () => ({ text: 'Looking it up.', calls: [{ callId: 'c1', name: 'get_weather', args: { city: 'Oslo' } }], usage: { input: 50, output: 9 }, state: 'completed' }) });
  const r = await gw.chatCompletion([
    { role: 'system', content: 'You are terse.' },
    { role: 'user', content: 'Weather in Oslo?' },
    { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'call:1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } }] },
    { role: 'tool', tool_call_id: 'call:1', content: 'cold' },
  ], { model: M1, agent: 'helper', max_tokens: 500, tools: [{ type: 'function', function: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }] });
  assert.strictEqual(r.choices[0].message.content, 'Looking it up.');
  assert.deepStrictEqual(r.choices[0].message.tool_calls, [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } }]);
  assert.strictEqual(r.choices[0].finish_reason, 'tool_calls');
  assert.deepStrictEqual(r.usage, { prompt_tokens: 50, completion_tokens: 9 });
  assert.strictEqual(m.sent.length, 1);
  const s = m.sent[0];
  assert.strictEqual(s.linkId, LK1);
  assert.strictEqual(s.params.model, 'local/qwen3.8-27b');   // the SERVING side's own id
  assert.strictEqual(s.params.caller, 'helper');
  assert.strictEqual(s.params.maxTokens, 500);
  assert.match(s.params.turn, /^[0-9a-f]{32}$/);
  const ms = s.params.messages;
  assert.deepStrictEqual(ms.map((x) => x.role), ['user', 'assistant', 'tool']);
  assert.strictEqual(ms[0].parts.length, 2);                                                        // instructions part + the user's own part
  assert.match(ms[0].parts[0].text, /^\[Instructions for this conversation\]\nYou are terse\.\n\[End of instructions\]\n\n$/);   // the block ends with a blank line: text parts are joined with nothing between them
  assert.strictEqual(ms[0].parts[1].text, 'Weather in Oslo?');
  assert.deepStrictEqual(ms[1].parts[1], { data: { calls: [{ callId: 'call_1', name: 'get_weather', args: { city: 'Oslo' } }] } });
  assert.strictEqual(ms[2].callId, 'call_1');                                                       // the same wire id for call and result
  assert.deepStrictEqual(s.params.tools.map((t) => t.name), ['get_weather']);
});

test('chatCompletion: plain text answer has no tool_calls', async () => {
  setup();
  const r = await gw.chatCompletion([{ role: 'user', content: 'hi' }], { model: M1, agent: 'helper' });
  assert.strictEqual(r.choices[0].message.content, 'Hello there');
  assert.strictEqual(r.choices[0].message.tool_calls, undefined);
  assert.strictEqual(r.choices[0].finish_reason, 'stop');
});

async function readStream(resp) {
  const chunks = [];
  const out = {};
  for await (const c of gw.parseSSEStream(resp, out)) chunks.push(c);
  return { chunks, st: out };
}

async function streamedText(deltas, full) {
  setup({}, { chat: async (l, p, o) => { for (const d of deltas) o.onDelta(d); return { text: full, calls: [], state: 'completed', taskId: 't1' }; } });
  const resp = await gw.chatCompletionStream([{ role: 'user', content: 'hi' }], { model: M1, agent: 'helper' });
  const { chunks } = await readStream(resp);
  return chunks.map((c) => (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '');
}
test('chatStream: no hole means exact text and no tail chunk', async () => {
  const parts = await streamedText(['Hel', 'lo'], 'Hello');
  assert.deepStrictEqual(parts.filter(Boolean), ['Hel', 'lo']);
});
test('chatStream: a hole at the end gets the tail', async () => {
  const parts = await streamedText(['Hel'], 'Hello there');
  assert.strictEqual(parts.join(''), 'Hello there');
  assert.strictEqual(parts.filter(Boolean).pop(), 'lo there');
});
test('chatStream: a lost middle delta never gets a garbling tail', async () => {
  const warns = []; const w = console.warn; console.warn = (m) => warns.push(String(m));
  let parts;
  try { parts = await streamedText(['Hel', 'o th'], 'Hello there'); } finally { console.warn = w; }
  assert.strictEqual(parts.join(''), 'Helo th');
  assert.strictEqual(warns.length, 1);
  assert.ok(warns[0].includes('t1'));
});

test('chatCompletionStream through linked: deltas, then the rest of the final text, tool calls, usage, DONE', async () => {
  setup({}, { chat: async (l, p, o) => { o.onDelta('Hel'); o.onDelta('lo'); return { text: 'Hello there', calls: [{ callId: 'c9', name: 'f', args: { a: 1 } }], usage: { input: 5, output: 2 }, state: 'completed' }; } });
  const resp = await gw.chatCompletionStream([{ role: 'user', content: 'hi' }], { model: M1, agent: 'helper' });
  const { chunks, st } = await readStream(resp);
  const text = chunks.map((c) => (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '').join('');
  assert.strictEqual(text, 'Hello there');                                                          // deltas (Hel, lo) + the tail the deltas missed
  assert.strictEqual(chunks[0].choices[0].delta.content, 'Hel');
  const tc = chunks.find((c) => c.choices[0] && c.choices[0].delta && c.choices[0].delta.tool_calls);
  assert.deepStrictEqual(tc.choices[0].delta.tool_calls[0], { index: 0, id: 'c9', type: 'function', function: { name: 'f', arguments: '{"a":1}' } });
  assert.ok(chunks.some((c) => c.choices[0] && c.choices[0].finish_reason === 'tool_calls'));
  assert.deepStrictEqual(chunks.find((c) => c.usage).usage, { prompt_tokens: 5, completion_tokens: 2 });
  assert.strictEqual(st.sawDone, true);
});

test('chatCompletionStream: a stream with no deltas still carries the whole text', async () => {
  setup({}, { chat: async () => ({ text: 'All at once', calls: [], state: 'completed' }) });
  const { chunks } = await readStream(await gw.chatCompletionStream([{ role: 'user', content: 'x' }], { model: M1, agent: 'helper' }));
  assert.strictEqual(chunks.map((c) => (c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.content) || '').join(''), 'All at once');
});

test('chatCompletionStream: a failure during the request is an error chunk in plain words', async () => {
  setup({}, { chat: async () => ({ text: '', calls: [], state: 'rejected', reason: 'busy' }) });
  const { chunks, st } = await readStream(await gw.chatCompletionStream([{ role: 'user', content: 'x' }], { model: M1, agent: 'helper' }));
  assert.strictEqual(chunks.length, 1);
  assert.strictEqual(chunks[0].error.message, "The model qwen3.8-27b on Workshop Maestro can't be reached: it is busy, try again later.");
  assert.strictEqual(st.sawDone, true);
});

// ── errors in plain words ──────────────────────────────────────────────────────────────────────────────────────────
test('errors become plain sentences, no fallback to another model', async () => {
  const cases = [
    [{ throws: 'unavailable' }, 'the link is not connected right now.'],
    [{ throws: 'unsupported' }, "the other computer doesn't share models over this link."],
    [{ throws: 'not_found' }, 'it is no longer shared.'],
    [{ throws: 'request_too_large' }, 'the request is too large to send over a link yet.'],
    [{ throws: 'file_too_large' }, "the request is too large for this link's file limit."],
    [{ throws: 'transfer_quota' }, "the request is too large for this link's file limit."],
    [{ state: 'failed', reason: 'file_too_large' }, "the request is too large for this link's file limit."],
    [{ throws: 'result_too_large' }, 'the answer was too large to come back over the link.'],
    [{ state: 'rejected', reason: 'busy' }, 'it is busy, try again later.'],
    [{ state: 'rejected', reason: 'quota' }, "today's limit for this link is used up."],
    [{ state: 'rejected', reason: 'budget_estimate-over-limit_188_100_model' }, "One request to this model is estimated at $1.88, more than this link's daily limit of $1.00; the other install's owner can raise the limit."],
    [{ state: 'failed', reason: 'run_timeout' }, 'it took too long to answer.'],
    [{ state: 'failed' }, 'the other computer could not finish it.'],
  ];
  for (const [c, why] of cases) {
    const { m } = setup({}, { chat: async () => { if (c.throws) throw Object.assign(new Error('x'), { code: c.throws }); return { text: '', calls: [], state: c.state, reason: c.reason }; } });
    await assert.rejects(gw.chatCompletion([{ role: 'user', content: 'x' }], { model: M1, agent: 'helper' }),
      (e) => e.message === `The model qwen3.8-27b on Workshop Maestro can't be reached: ${why}`);
    assert.strictEqual(m.sent.length, 1, 'one attempt, never another model');
  }
});

test('a paused link, a removed link, a peer name fallback', async () => {
  const { m } = setup();
  await assert.rejects(gw.chatCompletion([{ role: 'user', content: 'x' }], { model: `linked/${LK3}/local/qwen3.8-27b`, agent: 'helper' }),
    { message: "The model qwen3.8-27b on Old Maestro can't be reached: the link is paused." });
  await assert.rejects(gw.chatCompletion([{ role: 'user', content: 'x' }], { model: 'linked/lk-ffffffffffffffff/local/qwen3.8-27b', agent: 'helper' }),
    { message: "The model qwen3.8-27b on another Maestro can't be reached: the link no longer exists." });
  assert.strictEqual(m.sent.length, 0);
});

test('an aborted request is an AbortError', async () => {
  setup({}, { chat: async () => { throw Object.assign(new Error('aborted'), { code: 'aborted' }); } });
  await assert.rejects(gw.chatCompletion([{ role: 'user', content: 'x' }], { model: M1, agent: 'helper' }), { name: 'AbortError' });
});

// ── the caller side: call.modelsList / modelsChat ──────────────────────────────────────────────────────────────────
function fakeSession(handlers, caps = ['models1']) {
  const calls = [];
  return {
    calls, phase: 'ready', caps,
    async request(method, params, opts) {
      calls.push({ method, params, opts });
      const h = handlers[method];
      if (!h) throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
      return typeof h === 'function' ? h(params, opts) : h;
    },
  };
}
const stubJournal = { getRoute: () => null, raiseRevision: () => false, callsFor: () => [], routesFor: () => [] };
const mkCall = (session) => { const c = createCall({ linkId: 'link-1', journal: stubJournal, retryMs: 0 }); c.attach(session); return c; };
const tick = () => new Promise((r) => setImmediate(r));
const doneTask = (extra) => Object.assign({ id: TID, contextId: CTX, status: { state: 'TASK_STATE_COMPLETED' } }, extra || {});
const statusNote = (rev, state) => ({ method: 'x_maestro/tasks.update', params: { requestId: 'r', revision: rev, event: { statusUpdate: { taskId: TID, contextId: CTX, status: { state: 'TASK_STATE_' + state } } } } });
const deltaNote = (rev, text) => ({ method: 'x_maestro/tasks.update', params: { requestId: 'r', revision: rev, event: { artifactUpdate: { taskId: TID, contextId: CTX, artifact: { artifactId: TID, parts: [{ text }] }, append: true, lastChunk: false } } } });
const chatParams = (over) => Object.assign({ model: 'local/qwen3.8-27b', caller: 'helper', turn: 'c'.repeat(32), step: 0, messages: [{ role: 'user', parts: [{ text: 'hi' }] }], maxTokens: 100 }, over || {});

test('call.modelsList pages and keeps only valid entries; needs models1', async () => {
  const pages = [
    { models: [{ id: 'local/a', contextWindow: 10, tools: true, vision: false, loaded: true, swapMs: 0 }, { id: 'BAD ID', contextWindow: 1 }], next: 'local/a' },
    { models: [{ id: 'local/b', contextWindow: 20, tools: false, vision: true, loaded: false, swapMs: 5 }] },
  ];
  let i = 0;
  const s = fakeSession({ 'x_maestro/models.list': () => pages[i++] });
  const call = mkCall(s);
  const l = await call.modelsList();
  assert.deepStrictEqual(l.map((e) => e.id), ['local/a', 'local/b']);
  assert.strictEqual(s.calls[0].opts.lane, 1);
  assert.strictEqual(s.calls[0].opts.stored, false);
  assert.deepStrictEqual(s.calls[1].params, { after: 'local/a' });
  const none = mkCall(fakeSession({}, ['agents1']));
  await assert.rejects(none.modelsList(), { code: 'unsupported' });
  await assert.rejects(none.modelsChat(chatParams()), { code: 'unsupported' });
});

test('call.modelsChat: deltas to onDelta, then GetTask gives the answer; the request is stored on lane 1', async () => {
  const s = fakeSession({
    'x_maestro/models.chat': async () => ({ task: { id: TID, contextId: CTX, status: { state: 'TASK_STATE_WORKING' } } }),
    GetTask: () => doneTask({ artifacts: [{ artifactId: TID, parts: [{ text: 'Hel' }, { text: 'lo' }, { data: { calls: [{ callId: 'k1', name: 'f', args: { a: 1 } }] } }] }], metadata: { usage: { input: 7, output: 2 } } }),
  });
  const call = mkCall(s);
  const got = [];
  const p = call.modelsChat(chatParams(), { onDelta: (t) => got.push(t) });
  await tick(); await tick();
  await call.onNotification(deltaNote(1, 'Hel'));
  await call.onNotification(deltaNote(2, 'lo'));
  await call.onNotification(statusNote(3, 'COMPLETED'));
  const r = await p;
  assert.deepStrictEqual(got, ['Hel', 'lo']);
  assert.strictEqual(r.text, 'Hello');
  assert.deepStrictEqual(r.calls, [{ callId: 'k1', name: 'f', args: { a: 1 } }]);
  assert.deepStrictEqual(r.usage, { input: 7, output: 2 });
  assert.strictEqual(r.state, 'completed');
  const chat = s.calls.find((c) => c.method === 'x_maestro/models.chat');
  assert.deepStrictEqual([chat.opts.lane, chat.opts.stored], [1, true]);
  const get = s.calls.find((c) => c.method === 'GetTask');
  assert.deepStrictEqual(get.params, { id: TID, metadata: { caller: 'helper' } });
});

test('call.modelsChat: an update that arrives before the admission reply is not lost; a task already terminal is fetched at once', async () => {
  let release;
  const s = fakeSession({
    'x_maestro/models.chat': () => new Promise((res) => { release = () => res({ task: { id: TID, contextId: CTX, status: { state: 'TASK_STATE_WORKING' } } }); }),
    GetTask: () => doneTask({ artifacts: [{ artifactId: TID, parts: [{ text: 'done' }] }] }),
  });
  const call = mkCall(s);
  const p = call.modelsChat(chatParams(), {});
  await tick();
  await call.onNotification(statusNote(1, 'COMPLETED'));   // before the reply
  release();
  assert.strictEqual((await p).text, 'done');
  const s2 = fakeSession({
    'x_maestro/models.chat': () => ({ task: { id: TID, contextId: CTX, status: { state: 'TASK_STATE_REJECTED' }, metadata: { reason: 'busy' } } }),
    GetTask: () => ({ id: TID, contextId: CTX, status: { state: 'TASK_STATE_REJECTED' }, metadata: { reason: 'busy' } }),
  });
  const r = await mkCall(s2).modelsChat(chatParams(), {});
  assert.deepStrictEqual([r.state, r.reason, r.text], ['rejected', 'busy', '']);
});

test('call.modelsChat: abort sends CancelTask', async () => {
  const s = fakeSession({
    'x_maestro/models.chat': () => ({ task: { id: TID, contextId: CTX, status: { state: 'TASK_STATE_WORKING' } } }),
    CancelTask: () => ({ id: TID, contextId: CTX, status: { state: 'TASK_STATE_CANCELED' } }),
  });
  const call = mkCall(s);
  const ac = new AbortController();
  const p = call.modelsChat(chatParams(), { signal: ac.signal });
  await tick(); await tick();
  ac.abort();
  await assert.rejects(p, { code: 'aborted' });
  const c = s.calls.find((x) => x.method === 'CancelTask');
  assert.deepStrictEqual(c.params, { id: TID, metadata: { caller: 'helper' } });
});

test('a request over 24,477 bytes is refused locally and nothing is sent', async () => {
  const s = fakeSession({ 'x_maestro/models.chat': () => { throw new Error('must not be sent'); } });
  const call = mkCall(s);
  const big = chatParams({ messages: [{ role: 'user', parts: [{ text: 'x'.repeat(16384) }] }, { role: 'user', parts: [{ text: 'y'.repeat(9000) }] }] });
  await assert.rejects(call.modelsChat(big, {}), (e) => e.code === 'invalid_params' && e.tooLarge === true);   // spec line 51: invalid_params
  assert.strictEqual(s.calls.length, 0);
  // and through the provider: the plain sentence, nothing sent
  const m = { hasModels: () => true, modelsList: async () => [], modelsChat: (id, p, o) => call.modelsChat(p, o) };
  LM._setDeps(Object.assign({ messenger: () => m, links: linksOf, now: () => 1 }, ALL_OK));
  await assert.rejects(gw.chatCompletion([{ role: 'user', content: 'z'.repeat(30000) }], { model: M1, agent: 'helper' }),
    { message: "The model qwen3.8-27b on Workshop Maestro can't be reached: the request is too large to send over a link yet." });
  assert.strictEqual(s.calls.length, 0);
  // a small one passes the size check
  const ok = fakeSession({ 'x_maestro/models.chat': () => ({ task: { id: TID, contextId: CTX, status: { state: 'TASK_STATE_REJECTED' } } }), GetTask: () => ({ id: TID, contextId: CTX, status: { state: 'TASK_STATE_REJECTED' } }) });
  await mkCall(ok).modelsChat(chatParams(), {});
  assert.strictEqual(ok.calls[0].method, 'x_maestro/models.chat');
});

// ── privacy: medical/legal, keep-on-box, wallet ────────────────────────────────────────────────────────────────────
const KINDS = {
  medic: { teamFolderOf: (r) => (r.name === 'medic' ? 'medical' : null) },
  lawyer: { teamFolderOf: (r) => (r.name === 'lawyer' ? 'legal' : null) },
  boxed: { keptOnBox: (a) => (a && a.name ? a.name : a) === 'boxed' },
  wallet: { isWallet: (n) => n === 'wally' },
};

test('policy.roots containing the medical folder makes an agent medical (the real teamFolderOf)', () => {
  const { teamFolderOf, HUB_HOME } = lib('tool-policy');
  assert.strictEqual(teamFolderOf({ policy: { roots: [path.join(HUB_HOME, 'medical')] } }), 'medical');
  setup({ getAgent: (n) => ({ name: n, policy: { roots: [path.join(HUB_HOME, 'medical')] } }), teamFolderOf });
  assert.strictEqual(LM.barredFor('doc'), true);
  setup({ getAgent: (n) => ({ name: n, policy: { roots: [] } }), teamFolderOf });
  assert.strictEqual(LM.barredFor('doc'), false);
});

test('barredFor: medical, legal, keep-on-box, wallet, unknown agent, a worker follows its parent; no agent is not barred', () => {
  setup(Object.assign({}, KINDS.medic, { getAgent: (n) => ({ name: n }) }));
  assert.strictEqual(LM.barredFor('medic'), true);
  assert.strictEqual(LM.barredFor('other'), false);
  setup(KINDS.lawyer); assert.strictEqual(LM.barredFor('lawyer'), true);
  setup(KINDS.boxed); assert.strictEqual(LM.barredFor('boxed'), true);
  setup(KINDS.wallet); assert.strictEqual(LM.barredFor('wally'), true);
  setup({ getAgent: () => null }); assert.strictEqual(LM.barredFor('ghost'), true);
  setup(Object.assign({ parentOf: (n) => (n === 'tw-1' ? 'medic' : null) }, KINDS.medic));
  assert.strictEqual(LM.barredFor('tw-1'), true);
  assert.strictEqual(LM.barredFor(''), false);
  assert.strictEqual(LM.barredFor(undefined), false);
});

for (const [kind, over, agent] of [['medical', KINDS.medic, 'medic'], ['keep-on-box', KINDS.boxed, 'boxed'], ['wallet', KINDS.wallet, 'wally']]) {
  test(`privacy: a ${kind} agent never gets a linked model (setAgentModel, catalogue, helper choice, final check)`, async () => {
    const { m } = setup(Object.assign({}, over, { getAgent: (n) => ({ name: n, policy: { roots: [] } }) }));
    // (a) the model setter
    const agents = lib('agents');
    const r = await agents.setAgentModel(agent, M1);
    assert.deepStrictEqual(r, { success: false, error: "This agent keeps its data on this computer, so it can't use a model on another computer." });
    assert.strictEqual(LM.refusalFor('someone-else', M1), null);
    assert.strictEqual(LM.refusalFor(agent, 'local/qwen3.8-27b'), null);   // only linked models are refused
    // (b) the worker catalogue
    const ids = ['local/qwen3.8-27b', M1];
    assert.deepStrictEqual(LM.offerableFor(agent, ids), ['local/qwen3.8-27b']);
    assert.deepStrictEqual(LM.offerableFor('someone-else', ids), ids);
    // (c) the helper choice
    const noteOf = () => 'fast and cheap';
    const pick = research.chooseHelperModel({ ownModel: 'local/big', allowed: [M1, 'local/big'], noteOf, noLinked: LM.barredFor(agent) });
    assert.strictEqual(pick, 'local/big');
    // (d) the last check in the provider: before anything is sent
    await assert.rejects(gw.chatCompletion([{ role: 'user', content: 'secret' }], { model: M1, agent }), { message: LM.KEPT_MESSAGE });
    await assert.rejects(gw.chatCompletionStream([{ role: 'user', content: 'secret' }], { model: M1, agent }), { message: LM.KEPT_MESSAGE });
    assert.strictEqual(m.sent.length, 0);
    // an ordinary agent passes
    assert.strictEqual((await gw.chatCompletion([{ role: 'user', content: 'ok' }], { model: M1, agent: 'someone-else' })).choices[0].message.content, 'Hello there');
  });
}

test('spawn_workers refuses a linked model for a barred caller (the check is in runSpawnWorkers)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  assert.match(src, /norm\.jobs\.some\(j => lm\.isLinked\(j\.model\)\) && lm\.barredFor\(callerName\)/);
  assert.match(src, /Nothing was started: \$\{lm\.KEPT_MESSAGE\}/);
  assert.match(src, /require\('\.\/net\/linked-models\x27\)\.offerableFor\(agentName, c\.available\)/);   // the catalogue
  assert.match(src, /noLinked = require\('\.\/net\/linked-models\x27\)\.barredFor\(agent\)/);          // the helper choice
});

test('chooseHelperModel never picks a linked model unless the agent is already on one; reviewer never', () => {
  const noteOf = () => 'fast and cheap';
  assert.strictEqual(research.chooseHelperModel({ ownModel: 'anthropic/claude-x', allowed: [M1], noteOf }), 'anthropic/claude-x');
  assert.strictEqual(research.chooseHelperModel({ ownModel: M1, allowed: [`linked/${LK2}/local/small`], noteOf }), `linked/${LK2}/local/small`);
  assert.strictEqual(research.chooseHelperModel({ ownModel: M1, allowed: [`linked/${LK2}/local/small`], noteOf, noLinked: true }), M1);
  assert.strictEqual(research.chooseReviewer({ ownModel: 'anthropic/claude-x', allowed: [M1] }).model, 'anthropic/claude-x');
});

// ── classification ─────────────────────────────────────────────────────────────────────────────────────────────────
test('vendorOf is linked, never local; billing kind linked; not paid', () => {
  assert.strictEqual(research.vendorOf(M1), 'linked');
  assert.strictEqual(research.vendorOf('local/x'), 'local');
  assert.strictEqual(billing.billingOf(M1).kind, 'linked');
  assert.strictEqual(billing.billingOf(M1).vendor, 'Linked');
  const paid = (model) => budget.estimate({ model, inputTokens: 1, maxOutputTokens: 1 }).paid;   // isPaid is budget's own test
  assert.strictEqual(paid(M1), false);
  assert.strictEqual(paid('anthropic/claude-x'), true);
  assert.strictEqual(paid('local/x'), false);
});

test('picker name: billing shows "<model> on <peer>" once the list is known', async () => {
  setup();
  await LM.list();
  assert.strictEqual(billing.billingOf(M1).name, 'qwen3.8-27b on Workshop Maestro');
  assert.strictEqual(billing.billingOf(M1).display, 'qwen3.8-27b on Workshop Maestro · Linked (another computer)');
});

// ── review fixes: unattributed calls, probes, create, protected-later, tool results, part split ────────────────────────
const U = [{ role: 'user', content: 'hi' }];

test('a linked call with no agent is refused and nothing is sent; a probe (linkedProbe) and the /v1 bridge (linkedBridge) are not', async () => {
  const { m } = setup();
  await assert.rejects(gw.chatCompletion(U, { model: M1 }), (e) => e.message === LM.KEPT_MESSAGE);
  await assert.rejects(gw.chatCompletion(U, { model: M1, agent: '' }), (e) => e.message === LM.KEPT_MESSAGE);
  assert.throws(() => LM.chatStream(M1, U, {}), (e) => e.code === 'linked_kept_on_box');
  assert.strictEqual(m.sent.length, 0);
  assert.strictEqual((await gw.chatCompletion(U, { model: M1, linkedProbe: true })).choices[0].message.content, 'Hello there');
  assert.strictEqual((await gw.chatCompletion(U, { model: M1, linkedBridge: true })).choices[0].message.content, 'Hello there');
  assert.strictEqual(m.sent.length, 2);
});

test('an agent that was on a linked model and became protected is refused at its next call', async () => {
  const state = { medical: false };
  const { m } = setup({ teamFolderOf: (r) => (state.medical && r.name === 'later' ? 'medical' : null) });
  assert.strictEqual((await gw.chatCompletion(U, { model: M1, agent: 'later' })).choices[0].message.content, 'Hello there');
  state.medical = true;   // the agent's folder grants now hold the medical folder
  await assert.rejects(gw.chatCompletion(U, { model: M1, agent: 'later' }), (e) => e.message === LM.KEPT_MESSAGE);
  assert.strictEqual(m.sent.length, 1);
});

test('createAgent refuses a linked model for an agent that cannot be shown to be unprotected; nothing is written', async () => {
  setup({ getAgent: () => null });
  const ag = lib('agents');
  const r = await ag.createAgent('zz_new_agent', M1);
  assert.strictEqual(r.success, false);
  assert.strictEqual(r.error, LM.KEPT_MESSAGE);
});

test('the agent-model callers pass the agent: autoDistill, the turn loop; the model test is a probe', () => {
  const root = path.join(__dirname, '..');
  const sdk = fs.readFileSync(path.join(root, 'lib', 'sdk-chat.js'), 'utf8');
  const at = sdk.indexOf('Auto-distilling');
  const from = sdk.indexOf('chatCompletion(', at);
  assert.match(sdk.slice(from, from + 400), /model,\s*\n\s*agent: agentName,/);
  assert.match(sdk, /chatCompletionStream\(\s*requestMessages,\s*\{ model, system: systemPrompt, tools: openaiTools, signal, max_tokens: maxTokens, noRetries: !!recoveryCall, agent: agentName/);
  assert.match(fs.readFileSync(path.join(root, 'lib', 'model-health.js'), 'utf8'), /linkedProbe: true/);
});

test('a tool result naming a medical/legal team folder or a wallet file is refused; nothing is sent', async () => {
  const { HUB_HOME } = lib('hub-home');
  const { m } = setup({ hubHome: () => HUB_HOME });
  const toolMsgs = (text) => [{ role: 'user', content: 'read it' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: text }];
  for (const text of [`opened ${path.join(HUB_HOME, 'medical', 'notes.txt')}`, `${path.join(HUB_HOME, 'legal')}`, 'see data/wallet-keystore.json']) {
    await assert.rejects(gw.chatCompletion(toolMsgs(text), { model: M1, agent: 'helper' }), (e) => e.code === 'linked_protected_content', text);
  }
  assert.strictEqual(m.sent.length, 0);
  // an ordinary path is fine
  await gw.chatCompletion(toolMsgs(`opened ${path.join(HUB_HOME, 'share', 'common', 'a.txt')}`), { model: M1, agent: 'helper' });
  assert.strictEqual(m.sent.length, 1);
});

test('credentials in user and tool text are scrubbed before sending', async () => {
  const { m } = setup();
  const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123';
  await gw.chatCompletion([{ role: 'user', content: `my key is ${key}` }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'env', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'API_TOKEN=abcdef123456 and Bearer abcdefghijklmnop12345678' }] }], { model: M1, agent: 'helper' });
  const wire = JSON.stringify(m.sent[0].params.messages);
  assert.ok(!wire.includes(key) && !wire.includes('abcdef123456') && !wire.includes('abcdefghijklmnop12345678'), wire);
  assert.ok(wire.includes('[removed]'));
  assert.ok(wire.includes('API_TOKEN='));
});

test('a 20,000-byte message goes as 3 parts of at most 8,192 bytes that join to the original; multibyte text is cut on a character boundary', () => {
  const big = 'ab'.repeat(10000);
  const msgs = LM.toModelMessages([{ role: 'user', content: big }]);
  assert.strictEqual(msgs[0].parts.length, 3);
  assert.ok(msgs[0].parts.every((p) => Buffer.byteLength(p.text) <= 8192));
  assert.strictEqual(msgs[0].parts.map((p) => p.text).join(''), big);
  const multi = 'é€😀'.repeat(4000);
  const parts = LM.splitText(multi);
  assert.ok(parts.every((p) => Buffer.byteLength(p) <= 8192 && !p.includes('�')));
  assert.strictEqual(parts.join(''), multi);
  const sys = LM.toModelMessages([{ role: 'system', content: 'S'.repeat(9000) }, { role: 'user', content: 'u' }]);
  assert.ok(sys[0].parts.every((p) => Buffer.byteLength(p.text) <= 8192));
  assert.strictEqual(sys[0].parts.map((p) => p.text).join(''), `[Instructions for this conversation]\n${'S'.repeat(9000)}\n[End of instructions]\n\nu`);   // the instructions, then the user's own 'u' as its own part
});

test('a tool description is cut to the 4,096 bytes the serving side accepts (it refused the whole request over a longer one)', () => {
  const long = 'Reads and changes things. '.repeat(300);   // ~7.8 KB
  const { tools } = LM.toTools([{ type: 'function', function: { name: 'big', description: long, parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'ü', description: 'é'.repeat(3000), parameters: { type: 'object' } } }]);
  assert.ok(Buffer.byteLength(tools[0].description) <= 4096 && Buffer.byteLength(tools[0].description) > 3000);
  assert.ok(long.startsWith(tools[0].description));
  assert.ok(Buffer.byteLength(tools[1].description) <= 4096);
});

test('a real turn: 150,033 characters, a system prompt and 96 tools make a first message of many parts, each at most 8,192 bytes', () => {
  const user = 'u'.repeat(150033);
  const msgs = LM.toModelMessages([{ role: 'user', content: user }], 'S'.repeat(12000));
  assert.ok(msgs[0].parts.length > 16);
  assert.ok(msgs[0].parts.every((p) => Buffer.byteLength(p.text) <= 8192));
  assert.ok(msgs[0].parts.map((p) => p.text).join('').endsWith(user));
});

test('an upload that failed because the link dropped is the plain sentence, not an engine code', async () => {
  setup({}, { chat: async () => { throw Object.assign(new Error('the link dropped while sending the request'), { code: 'link_dropped' }); } });
  await assert.rejects(LM.chat(M1, [{ role: 'user', content: 'hi' }], { agent: 'helper' }),
    { message: "The model qwen3.8-27b on Workshop Maestro can't be reached: the link dropped while sending the request.", code: 'linked_unreachable', linkedCode: 'link_dropped' });
});

test('a 150,000-character user text reaches the stand-in model byte-identical (parts joined with nothing between them, instructions kept apart)', () => {
  const { toOpenAIMessages } = lib('net/model-serve');
  const text = Array.from({ length: 150000 }, (_, i) => String.fromCharCode(97 + (i * 7 + (i >> 5)) % 26)).join('');
  const msgs = LM.toModelMessages([{ role: 'system', content: 'Be terse.' }, { role: 'user', content: text }]);
  assert.ok(msgs[0].parts.length > 18);
  const oa = toOpenAIMessages(msgs);
  assert.strictEqual(oa.length, 1);
  assert.strictEqual(oa[0].content, '[Instructions for this conversation]\nBe terse.\n[End of instructions]\n\n' + text);
  const plain = toOpenAIMessages(LM.toModelMessages([{ role: 'user', content: text }]));
  assert.strictEqual(plain[0].content, text);   // no blank line every 8 KB
});
