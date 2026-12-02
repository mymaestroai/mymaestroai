'use strict';
// /v1/chat/completions books every call that reached the gateway to its caller; a token's models list limits what it may use.
// gateway-client is stubbed through require.cache; the ledger is a fake set with _setLedgerForTests.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

const gw = { calls: [], reply: null, stream: null, streamErr: null, models: ['local/a', 'local/b', 'openai/gpt-5', 'bare-model'], hold: null };
const gwId = require.resolve('../lib/gateway-client');
require.cache[gwId] = { id: gwId, filename: gwId, loaded: true, exports: {
  chatCompletion: async (messages, opts) => { gw.calls.push({ messages, opts }); if (gw.hold) await gw.hold; if (gw.reply instanceof Error) throw gw.reply; return gw.reply; },
  chatCompletionStream: async (messages, opts) => { gw.calls.push({ messages, opts }); return { fake: true }; },
  parseSSEStream: async function* () { for (const c of gw.stream) { if (typeof c === 'function') await c(); else yield c; } if (gw.streamErr) throw gw.streamErr; },
  listModels: async () => gw.models,
  // As the real one: claude* and claude-sdk/* go to the Anthropic API, a known prefix to itself, an unknown prefix falls to Anthropic whole.
  resolveProvider: (id) => {
    const i = id.indexOf('/'), pre = i > 0 ? id.slice(0, i) : '';
    if (pre === 'claude-sdk') return { provider: 'anthropic', modelId: id.slice(i + 1) };
    if (['openai', 'local', 'codex-cli', 'openrouter'].includes(pre)) return { provider: pre, modelId: id.slice(i + 1) };
    if (!pre) return { provider: id.startsWith('claude') ? 'anthropic' : 'openai', modelId: id };
    return { provider: 'anthropic', modelId: id };
  },
} };
const compat = require('../lib/openai-compat');

const rows = [];
const fakeLedger = { record: (r) => { rows.push(r); } };
let caller = { kind: 'person', id: 'u1' };
let server, base;
const quiet = { log: console.log, error: console.error };
test.before(async () => {
  console.log = () => {}; console.error = () => {};
  compat._setLedgerForTests(fakeLedger);
  server = http.createServer((req, res) => {
    if (req.url === '/v1/models') return compat.handleModels(req, res, { caller });
    compat.handleChatCompletion(req, res, { caller }).catch(() => res.destroy());
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); compat._setLedgerForTests(null); console.log = quiet.log; console.error = quiet.error; });
test.beforeEach(() => { gw.calls.length = 0; gw.reply = null; gw.stream = null; gw.streamErr = null; gw.hold = null; rows.length = 0; caller = { kind: 'person', id: 'u1' }; });

const post = (body, opts = {}) => fetch(`${base}/v1/chat/completions`, { method: 'POST', body: JSON.stringify(body), ...opts });
const msgs = [{ role: 'user', content: 'hi' }];
const settle = () => new Promise(r => setTimeout(r, 40));

test('non-stream call by a token is booked once with its caller, usage and the provider-prefixed model', async () => {
  caller = { kind: 'token', id: 'tok123', models: null };
  gw.reply = { id: 'r', choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } };
  const r = await post({ model: 'gpt-5', messages: msgs });
  assert.strictEqual(r.status, 200); await r.json();
  assert.strictEqual(rows.length, 1);
  const row = rows[0];
  assert.strictEqual(row.agent, 'openai-api'); assert.strictEqual(row.origin, 'api');
  assert.strictEqual(row.callerKind, 'token'); assert.strictEqual(row.callerId, 'tok123');
  assert.strictEqual(row.model, 'openai/gpt-5');
  assert.strictEqual(row.inputTokens, 11); assert.strictEqual(row.outputTokens, 7);
  assert.strictEqual(row.ok, true);
  assert.strictEqual(typeof row.durationMs, 'number');
});

test('a model that already has a provider prefix is booked as given; no usage -> estimated tokens (never nothing)', async () => {
  gw.reply = { ok: 1 };
  const r = await post({ model: 'local/a', messages: [{ role: 'user', content: 'x'.repeat(30) }] }); await r.json();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].model, 'local/a');
  assert.strictEqual(rows[0].inputTokens, 10); assert.strictEqual(rows[0].outputTokens, 1);
  assert.deepStrictEqual([rows[0].callerKind, rows[0].callerId], ['person', 'u1']);
});

test('stream with a usage chunk books those tokens (last usage wins); a client that drops mid-stream is booked once with ok false', async () => {
  gw.stream = [{ choices: [{ delta: { content: 'a' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }, { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } }, { choices: [{ delta: { content: 'b' }, finish_reason: 'stop' }] }];
  const r = await post({ model: 'local/a', stream: true, messages: msgs });
  await r.text(); await settle();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].inputTokens, 5); assert.strictEqual(rows[0].outputTokens, 3); assert.strictEqual(rows[0].ok, true);

  rows.length = 0;
  let release; const gate = new Promise(r2 => { release = r2; });
  gw.stream = [{ choices: [{ delta: { content: 'a' } }] }, () => gate, { choices: [{ delta: { content: 'b' } }] }];
  const ac = new AbortController();
  const p = post({ model: 'local/a', stream: true, messages: msgs }, { signal: ac.signal }).then(async (resp) => { const rd = resp.body.getReader(); await rd.read(); ac.abort(); }).catch(() => {});
  await p; await settle();
  release(); await settle();
  assert.strictEqual(rows.length, 1, 'booked exactly once');
  assert.strictEqual(rows[0].ok, false);
});

test('a call that throws inside the gateway is booked once with ok false; a monthly-cap refusal books nothing', async () => {
  gw.reply = new Error('upstream down');
  const r = await post({ model: 'local/a', messages: msgs });
  assert.strictEqual(r.status, 500); await r.json();
  assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].ok, false);

  rows.length = 0;
  gw.reply = Object.assign(new Error('monthly cap reached'), { monthlyCap: true });
  const c = await post({ model: 'local/a', messages: msgs });
  assert.strictEqual(c.status, 500); await c.json();
  assert.strictEqual(rows.length, 0);
});

test('a token with models ["local/*"]: allowed model passes; others refused with 403, no gateway call, nothing booked', async () => {
  caller = { kind: 'token', id: 't1', models: ['local/*'] };
  gw.reply = { ok: 1 };
  const ok = await post({ model: 'local/a', messages: msgs });
  assert.strictEqual(ok.status, 200); await ok.json();
  assert.strictEqual(gw.calls.length, 1); assert.strictEqual(rows.length, 1);

  gw.calls.length = 0; rows.length = 0;
  const no = await post({ model: 'openai/gpt-5', messages: msgs });
  assert.strictEqual(no.status, 403);
  assert.deepStrictEqual(await no.json(), { error: { message: 'This token may not use the model "openai/gpt-5".' } });
  const long = await post({ model: 'x'.repeat(300), messages: msgs });
  assert.strictEqual(long.status, 403);
  assert.strictEqual((await long.json()).error.message, `This token may not use the model "${'x'.repeat(200)}".`);
  const none = await post({ messages: msgs });
  assert.strictEqual(none.status, 403);
  assert.deepStrictEqual(await none.json(), { error: { message: 'This token must name a model.' } });
  assert.strictEqual(gw.calls.length, 0); assert.strictEqual(rows.length, 0);

  const m = await fetch(`${base}/v1/models`);
  assert.deepStrictEqual((await m.json()).data.map(x => x.id), ['local/a', 'local/b']);
});

test('a token without a list: same status and body as before, plus one ledger row; /v1/models unfiltered', async () => {
  caller = { kind: 'token', id: 't2', models: null };
  gw.reply = { id: 'r1', choices: [{ message: { role: 'assistant', content: 'hi' } }] };
  const r = await post({ model: 'openai/gpt-5', messages: msgs });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(await r.json(), gw.reply);
  assert.strictEqual(rows.length, 1);
  const none = await post({ messages: msgs });   // no model: defaults as today
  assert.strictEqual(none.status, 200); await none.json();
  assert.strictEqual(gw.calls[1].opts.model, 'claude-sonnet-4-6');
  assert.strictEqual(rows[1].model, 'anthropic/claude-sonnet-4-6');
  const m = await fetch(`${base}/v1/models`);
  assert.deepStrictEqual((await m.json()).data.map(x => x.id), gw.models);
});

test('without a ledger nothing is booked and nothing breaks', async () => {
  compat._setLedgerForTests(null);
  try {
    gw.reply = { ok: 1 };
    const r = await post({ model: 'local/a', messages: msgs });
    assert.strictEqual(r.status, 200); await r.json();
  } finally { compat._setLedgerForTests(fakeLedger); }
  assert.strictEqual(rows.length, 0);
});


test('booked under the provider the call really used: claude-sdk ids are API spend here, plan and local ids keep theirs', async () => {
  gw.reply = { ok: 1, usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } };   // a reported cost: no price list is read
  for (const [asked, booked] of [['claude-sdk/claude-opus-5-5', 'anthropic/claude-opus-5-5'], ['codex-cli/gpt-x', 'codex-cli/gpt-x'],
    ['local/a', 'local/a'], ['ollama/q', 'ollama/q'], ['mystery/x', 'anthropic/mystery/x'], ['openrouter/x-ai/m', 'openrouter/x-ai/m']]) {
    rows.length = 0;
    const r = await post({ model: asked, messages: msgs });
    await r.json();
    assert.strictEqual(rows[0].model, booked, asked);
  }
});

// The answers stay byte-identical to the code before booking existed; the only addition is the ledger row.
test('the response bytes equal those of the old module (non-stream and stream); one ledger row is added', async (t) => {
  const fs = require('fs');
  const path = require('path');
  const Module = require('module');
  const { execFileSync } = require('child_process');
  const root = path.join(__dirname, '..');
  let oldSrc;
  try { oldSrc = execFileSync('git', ['-C', root, 'show', 'f35a01ca:lib/openai-compat.js'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { t.skip('the commit before booking is not in this checkout'); return; }
  const oldFile = path.join(root, 'lib', 'openai-compat.before.js');   // never written: only its name, so './gateway-client' resolves to the stub
  const m = new Module(oldFile, module); m.filename = oldFile; m.paths = Module._nodeModulePaths(path.dirname(oldFile));
  m._compile(oldSrc, oldFile);
  const old = m.exports;
  assert.ok(!fs.existsSync(oldFile));
  const realNow = Date.now;
  Date.now = () => 1767225600000;   // chatcmpl-<ms> and created must match
  const run = (handler, body) => new Promise((resolve) => {
    const srv = http.createServer((req, res) => handler(req, res, { caller: { kind: 'token', id: 't9', models: null } }));
    srv.listen(0, '127.0.0.1', async () => {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/v1/chat/completions`, { method: 'POST', body: JSON.stringify(body) });
      const out = { status: r.status, type: r.headers.get('content-type'), bytes: Buffer.from(await r.arrayBuffer()).toString('hex') };
      srv.close(); resolve(out);
    });
  });
  try {
    gw.reply = { id: 'r1', choices: [{ message: { role: 'assistant', content: 'hello' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
    const a = await run(old.handleChatCompletion, { model: 'openai/gpt-5', messages: msgs });
    rows.length = 0;
    const b = await run(compat.handleChatCompletion, { model: 'openai/gpt-5', messages: msgs });
    assert.deepStrictEqual(b, a);
    assert.strictEqual(rows.length, 1);
    const chunks = () => [{ choices: [{ delta: { content: 'he' } }] }, { choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }];
    gw.stream = chunks();
    const c = await run(old.handleChatCompletion, { model: 'openai/gpt-5', messages: msgs, stream: true });
    rows.length = 0; gw.stream = chunks();
    const d = await run(compat.handleChatCompletion, { model: 'openai/gpt-5', messages: msgs, stream: true });
    assert.deepStrictEqual(d, c);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].inputTokens, 3);
  } finally { Date.now = realNow; }
});

test('the monthly cap now counts /v1 calls: a booked call shows in the month and can close the gate', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { createLedger } = require('../lib/ledger');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v1-month-'));
  const led = createLedger({ file: path.join(dir, 'ledger.db'), stateFile: null, getZone: () => 'UTC', getAgents: () => [], getCaps: () => ({ monthlyUsd: 1 }) });
  compat._setLedgerForTests(led);
  try {
    caller = { kind: 'token', id: 't3', models: null };
    gw.reply = { ok: 1, usage: { prompt_tokens: 1e6, completion_tokens: 1e5 } };   // openai/gpt-5: 1.25 + 1.00 = $2.25
    const r = await post({ model: 'openai/gpt-5', messages: msgs });
    await r.json();
    const sp = led.monthlySpend();
    assert.ok(Math.abs(sp.total - 2.25) < 1e-9, String(sp.total));
    assert.strictEqual(sp.over, true);
    const g = led.monthlyGate({ provider: 'openai', model: 'openai/gpt-5', turnStartedAt: Date.now() + 1000 });
    assert.ok(g && g.refused);
  } finally { compat._setLedgerForTests(fakeLedger); }
});

test('usage is read like the agents path: thinking tokens, cache fields, a reported cost', async () => {
  gw.reply = { ok: 1, usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40 }, cache_creation_input_tokens: 5, cost: 0.0123 } };
  const r = await post({ model: 'openrouter/x-ai/m', messages: msgs }); await r.json();
  assert.strictEqual(rows[0].inputTokens, 100); assert.strictEqual(rows[0].outputTokens, 50);
  assert.strictEqual(rows[0].cacheRead, 40); assert.strictEqual(rows[0].cacheWrite, 5); assert.strictEqual(rows[0].costUsd, 0.0123);
  rows.length = 0;
  gw.reply = { ok: 1, usage: { prompt_tokens: 100, completion_tokens: 10, cache_read_input_tokens: 7 } };
  const r2 = await post({ model: 'openai/gpt-5', messages: msgs }); await r2.json();   // a priced model: the ledger prices it
  assert.strictEqual(rows[0].outputTokens, 10); assert.strictEqual(rows[0].cacheRead, 7); assert.ok(!('costUsd' in rows[0]));
});

test('a non-stream result without usage books tokens estimated from the text (chars / 3, at least 1)', async () => {
  gw.reply = { id: 'r', choices: [{ message: { role: 'assistant', content: 'y'.repeat(31) } }] };
  const r = await post({ model: 'openai/gpt-5', messages: [{ role: 'system', content: 'a'.repeat(15) }, { role: 'user', content: 'b'.repeat(15) }] });
  await r.json();
  assert.strictEqual(rows[0].inputTokens, 10); assert.strictEqual(rows[0].outputTokens, 11);
});

test('a paid stream dropped before its usage chunk books estimated tokens and the month rises above 0', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { createLedger } = require('../lib/ledger');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v1-drop-'));
  const led = createLedger({ file: path.join(dir, 'ledger.db'), stateFile: null, getZone: () => 'UTC', getAgents: () => [] });
  const seen = [];
  compat._setLedgerForTests({ record: (r) => { seen.push(r); return led.record(r); } });
  try {
    assert.strictEqual(led.monthlySpend().total, 0);
    let release; const gate = new Promise(r2 => { release = r2; });
    gw.stream = [{ choices: [{ delta: { content: 'abcdef' } }] }, () => gate, { choices: [{ delta: { content: 'zz' } }] }];
    const ac = new AbortController();
    await post({ model: 'openai/gpt-5', stream: true, messages: [{ role: 'user', content: 'q'.repeat(300) }] }, { signal: ac.signal })
      .then(async (resp) => { await resp.body.getReader().read(); ac.abort(); }).catch(() => {});
    await settle(); release(); await settle();
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].ok, false);
    assert.strictEqual(seen[0].inputTokens, 100); assert.ok(seen[0].outputTokens >= 2);
    assert.ok(led.monthlySpend().total > 0, String(led.monthlySpend().total));
  } finally { compat._setLedgerForTests(fakeLedger); }
});

test('a client that closes right after finish_reason is booked ok true', async () => {
  let release; const gate = new Promise(r2 => { release = r2; });
  gw.stream = [{ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }, () => gate];
  const ac = new AbortController();
  await post({ model: 'local/a', stream: true, messages: msgs }, { signal: ac.signal }).then(async (resp) => {
    const rd = resp.body.getReader(); let txt = '';
    while (!txt.includes('finish_reason":"stop')) { const { value, done } = await rd.read(); if (done) break; txt += Buffer.from(value).toString(); }
    ac.abort();
  }).catch(() => {});
  await settle(); release(); await settle();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].ok, true);
});

test('the models list is checked as asked and as routed: claude-sdk/* does not cover the API key, an unconfigured prefix is refused', async () => {
  gw.reply = { ok: 1 };
  const tryModel = async (models, model) => { caller = { kind: 'token', id: 'tb5', models }; gw.calls.length = 0; rows.length = 0; const r = await post({ model, messages: msgs }); await r.json(); return r.status; };
  assert.strictEqual(await tryModel(['claude-sdk/*'], 'claude-sdk/claude-opus-5-5'), 403);
  assert.strictEqual(gw.calls.length, 0); assert.strictEqual(rows.length, 0);
  assert.strictEqual(await tryModel(['mylocal/*'], 'mylocal/x'), 403);
  assert.strictEqual(await tryModel(['local/*'], 'local/a'), 200);
  assert.strictEqual(await tryModel(['anthropic/*'], 'claude-sdk/claude-opus-5-5'), 200);
  assert.strictEqual(await tryModel(['anthropic/claude-sonnet-4-6'], 'claude-sonnet-4-6'), 200);   // a bare id is judged by where it goes
  assert.strictEqual(await tryModel(['openai/*'], 'claude-sonnet-4-6'), 403);
  gw.models = ['local/a', 'claude-sdk/claude-opus-5-5', 'mylocal/x', 'openai/gpt-5'];
  try {
    caller = { kind: 'token', id: 'tb5', models: ['claude-sdk/*', 'mylocal/*', 'local/*'] };
    const m = await fetch(`${base}/v1/models`);
    assert.deepStrictEqual((await m.json()).data.map(x => x.id), ['local/a']);
  } finally { gw.models = ['local/a', 'local/b', 'openai/gpt-5', 'bare-model']; }
});

test('booking adds no byte to the answer: the same call with and without a ledger answers the same bytes', async () => {
  const realNow = Date.now;
  Date.now = () => 1767225600000;
  const once = async (stream) => {
    gw.reply = { id: 'r2', choices: [{ message: { role: 'assistant', content: 'x' } }] };
    gw.stream = [{ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }];
    const r = await post({ model: 'local/a', messages: msgs, stream });
    return { status: r.status, bytes: Buffer.from(await r.arrayBuffer()).toString('hex') };
  };
  try {
    for (const stream of [false, true]) {
      compat._setLedgerForTests(null);
      const a = await once(stream);
      compat._setLedgerForTests(fakeLedger); rows.length = 0;
      const b = await once(stream);
      assert.deepStrictEqual(b, a);
      assert.strictEqual(rows.length, 1);
    }
  } finally { Date.now = realNow; compat._setLedgerForTests(fakeLedger); }
});

test('usage that reports only the input side books an estimate for the output, so the call is never booked as less', async () => {
  gw.stream = [{ choices: [{ delta: { content: 'x'.repeat(90) }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 50 } }];
  const r = await post({ model: 'openai/gpt-5', messages: msgs, stream: true });
  await r.text();
  await settle();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].inputTokens, 50);
  assert.strictEqual(rows[0].outputTokens, 30);
});

test('a provider error before any answer books no tokens (nothing shows it was billed); a stream cut after it began books the estimate', async () => {
  gw.reply = Object.assign(new Error('Provider 401: bad key'), { status: 401 });
  const r = await post({ model: 'openai/gpt-5', messages: [{ role: 'user', content: 'x'.repeat(3000) }] });
  await r.text();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].ok, false);
  assert.strictEqual(rows[0].inputTokens, undefined);
  assert.strictEqual(rows[0].outputTokens, undefined);
  rows.length = 0;
  gw.stream = [{ choices: [{ delta: { content: 'y'.repeat(60) } }] }];
  gw.streamErr = new Error('connection reset');
  const s = await post({ model: 'openai/gpt-5', messages: msgs, stream: true });
  await s.text();
  await settle();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].outputTokens, 20);
});

test('an early usage chunk that says 0 output, then a cut: the output is estimated from the text; negative counts are ignored', async () => {
  gw.stream = [{ choices: [], usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } }, { choices: [{ delta: { content: 'z'.repeat(300) } }] }];
  gw.streamErr = new Error('cut');
  const r = await post({ model: 'openai/gpt-5', messages: msgs, stream: true });
  await r.text();
  await settle();
  assert.strictEqual(rows[0].inputTokens, 10);
  assert.strictEqual(rows[0].outputTokens, 100);
  rows.length = 0; gw.streamErr = null;
  gw.stream = [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 10, completion_tokens: -100000 } }];
  const n = await post({ model: 'openai/gpt-5', messages: msgs, stream: true });
  await n.text();
  await settle();
  assert.ok(rows[0].outputTokens >= 1);
  assert.ok(!(rows[0].costUsd < 0));
});

test('estimated tokens on a paid model with no known price are booked at the worst price, marked worst-case', async () => {
  gw.stream = [{ choices: [{ delta: { content: 'w'.repeat(30) } }] }];
  gw.streamErr = new Error('cut');
  const r = await post({ model: 'openai/unpriced-model-x', messages: [{ role: 'user', content: 'q'.repeat(30) }], stream: true });
  await r.text();
  await settle();
  const { WORST_PRICE } = require('../lib/ledger');
  assert.strictEqual(rows[0].costSource, 'worst-case');
  assert.ok(Math.abs(rows[0].costUsd - (10 * WORST_PRICE[0] + 10 * WORST_PRICE[1]) / 1e6) < 1e-12);
  rows.length = 0;
  gw.stream = [{ choices: [{ delta: { content: 'w'.repeat(30) } }] }];
  const k = await post({ model: 'openai/gpt-5', messages: msgs, stream: true });   // a known price: the ledger prices it, no override
  await k.text();
  await settle();
  assert.strictEqual(rows[0].costUsd, undefined);
});

test('an empty model id after a provider prefix never passes a models list', async () => {
  gw.reply = { ok: 1 };
  for (const models of [['claude-sdk/*'], ['anthropic/*']]) {
    caller = { kind: 'token', id: 'te', models };
    gw.calls.length = 0;
    const r = await post({ model: 'claude-sdk/', messages: msgs });
    await r.json();
    assert.strictEqual(r.status, 403, models[0]);
    assert.strictEqual(gw.calls.length, 0);
  }
});

test('a model on another computer (linked/) is listed and allowed only for a token whose models list names that exact id', async () => {
  const LM1 = 'linked/lk-6fb9da798e24c0ae/local/qwen3.8-27b';
  gw.models = ['local/a', LM1];
  gw.reply = { choices: [{ message: { content: 'ok' } }] };
  const ids = async () => ((await (await fetch(`${base}/v1/models`)).json()).data || []).map((m) => m.id);
  caller = { kind: 'token', id: 't0', models: null };            // an open token
  assert.deepStrictEqual(await ids(), ['local/a']);
  let r = await post({ model: LM1, messages: msgs }); assert.strictEqual(r.status, 403); await r.json();
  caller = { kind: 'token', id: 't1', models: ['linked/*', 'local/a'] };   // a pattern does not name it
  assert.deepStrictEqual(await ids(), ['local/a']);
  r = await post({ model: LM1, messages: msgs }); assert.strictEqual(r.status, 403); await r.json();
  assert.strictEqual(gw.calls.length, 0);
  caller = { kind: 'token', id: 't2', models: [LM1] };           // names the exact id
  assert.deepStrictEqual(await ids(), [LM1]);
  r = await post({ model: LM1, messages: msgs }); assert.strictEqual(r.status, 200); await r.json();
  assert.strictEqual(gw.calls.length, 1);
  assert.strictEqual(gw.calls[0].opts.linkedBridge, true);
  gw.models = ['local/a', 'local/b', 'openai/gpt-5', 'bare-model'];
});
test('reported tokens on a paid model with no known price and no reported cost are booked at the worst price', async () => {
  const { WORST_PRICE } = require('../lib/ledger');
  gw.reply = { ok: 1, usage: { prompt_tokens: 1000, completion_tokens: 500 } };
  const r = await post({ model: 'openai/unpriced-model-y', messages: msgs });
  await r.json();
  assert.strictEqual(rows[0].costSource, 'worst-case');
  assert.ok(Math.abs(rows[0].costUsd - (1000 * WORST_PRICE[0] + 500 * WORST_PRICE[1]) / 1e6) < 1e-12);
  rows.length = 0;
  const k = await post({ model: 'local/a', messages: msgs });   // local: never priced
  await k.json();
  assert.strictEqual(rows[0].costUsd, undefined);
});
