'use strict';
// A slow model test is never reported as failing because the page's request was cut off: the hub joins a test that is
// still running for the same model (lib/model-health), and the pages ask once more when the browser cut the request
// (a TypeError such as Firefox's "NetworkError when attempting to fetch resource."), before showing anything.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('model-test-rejoin-iso-');
const { createModelHealth } = require(path.join(ISO.lib, 'model-health'));

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mtr-')), 'model-health.json');
let clock = Date.parse('2026-11-28T12:00:00Z');
const now = () => clock;

const toolChunks = [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'ping', arguments: '{"x":1}' } }] }, finish_reason: 'tool_calls' }] },
];
// A stand-in gateway whose answers wait until the test lets them go.
function heldGateway() {
  const calls = [];
  return {
    calls,
    chatCompletionStream: (messages, opts) => new Promise((resolve, reject) => { calls.push({ opts, resolve, reject }); }),
    parseSSEStream: async function* (response) { for (const c of response.chunks) yield c; },
  };
}
const errorHelp = { nameOf: (id) => id.split('/').pop(), explain: (e) => ({ kind: 'error', title: 'It failed.', what: String(e && e.message), fix: 'Try again.', detail: 'x' }) };
const tick = () => new Promise((r) => setImmediate(r));
const M = 'openrouter/acme/slow-model';

test('two tests for one model at once make one request, and both get the same answer', async () => {
  const h = createModelHealth({ file: tmpFile(), now }); const gw = heldGateway();
  const a = h.test(M, { gateway: gw, errorHelp });
  const b = h.test(M, { gateway: gw, errorHelp });
  assert.strictEqual(a, b, 'the second call joins the first: the same promise');
  const c = h.test(M, { gateway: gw, errorHelp, force: true });
  assert.strictEqual(c, a, 'force joins a running test too');
  await tick();
  assert.strictEqual(gw.calls.length, 1, 'one upstream request');
  gw.calls[0].resolve({ chunks: toolChunks });
  const [ra, rb] = await Promise.all([a, b]);
  assert.strictEqual(ra, rb);
  assert.strictEqual(ra.ok, true); assert.strictEqual(ra.toolCall, true);
  // Settled: the next call is answered from the kept result (as before), and force starts a new test.
  const again = await h.test(M, { gateway: gw, errorHelp });
  assert.strictEqual(again.cached, true); assert.strictEqual(gw.calls.length, 1);
  const forced = h.test(M, { gateway: gw, errorHelp, force: true });
  assert.notStrictEqual(forced, a, 'a new test after the last one settled');
  await tick();
  assert.strictEqual(gw.calls.length, 2);
  gw.calls[1].resolve({ chunks: toolChunks });
  assert.strictEqual((await forced).ok, true);
});

test('a failing test clears the running entry: the next call starts a new test', async () => {
  const h = createModelHealth({ file: tmpFile(), now }); const gw = heldGateway();
  const a = h.test(M, { gateway: gw, errorHelp });
  const joined = h.test(M, { gateway: gw, errorHelp, force: true });
  assert.strictEqual(joined, a, 'joined while it runs');
  await tick();
  assert.strictEqual(gw.calls.length, 1);
  gw.calls[0].reject(new Error('boom'));
  const r = await a;
  assert.strictEqual(r.ok, false);
  assert.strictEqual(await joined, r, 'the joined call gets the same failure');
  const b = h.test(M, { gateway: gw, errorHelp, force: true });
  assert.notStrictEqual(b, a);
  await tick();
  assert.strictEqual(gw.calls.length, 2, 'a new request, not the failed one again');
  gw.calls[1].resolve({ chunks: toolChunks });
  assert.strictEqual((await b).ok, true);
  // A test that throws inside (the stand-in gateway itself breaks) also leaves nothing behind.
  const h2 = createModelHealth({ file: tmpFile(), now });
  const bad = { chatCompletionStream: () => { throw new Error('sync'); }, parseSSEStream: async function* () {} };
  const r2 = await h2.test(M, { gateway: bad, errorHelp });
  assert.strictEqual(r2.ok, false);
  const gw2 = heldGateway(); const p2 = h2.test(M, { gateway: gw2, errorHelp, force: true });
  await tick();
  assert.strictEqual(gw2.calls.length, 1); gw2.calls[0].resolve({ chunks: toolChunks }); await p2;
});

test('a normal call during a forced retest joins the retest, not the older stored pass', async () => {
  const h = createModelHealth({ file: tmpFile(), now }); const gw = heldGateway();
  const first = h.test(M, { gateway: gw, errorHelp });
  await tick();
  gw.calls[0].resolve({ chunks: toolChunks });
  assert.strictEqual((await first).ok, true);
  const kept = await h.test(M, { gateway: gw, errorHelp });
  assert.strictEqual(kept.cached, true, 'the pass is kept');
  assert.strictEqual(gw.calls.length, 1);
  // A forced retest starts and is still running.
  const retest = h.test(M, { gateway: gw, errorHelp, force: true });
  await tick();
  assert.strictEqual(gw.calls.length, 2, 'the retest made a request');
  // A normal call meanwhile joins it: the same promise, not the stored pass.
  const normal = h.test(M, { gateway: gw, errorHelp });
  assert.strictEqual(normal, retest, 'the normal call returns the running retest');
  gw.calls[1].reject(new Error('now refused'));
  const r = await normal;
  assert.strictEqual(r.ok, false, "the retest's failure, not the old pass");
  assert.notStrictEqual(r.cached, true);
  assert.strictEqual(r, await retest);
  assert.strictEqual(gw.calls.length, 2, 'no third request');
});

// The pages' testBeforeSwitch, run with stand-ins for the browser.
function extract(src, name) {
  const at = src.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `${name} present`);
  let p = src.indexOf('(', at); let pd = 0;
  for (; p < src.length; p++) { if (src[p] === '(') pd++; else if (src[p] === ')' && --pd === 0) break; }
  let i = src.indexOf('{', p); let depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  let s = at; if (src.slice(at - 6, at) === 'async ') s = at - 6;
  return src.slice(s, i + 1);
}
const okResp = () => ({ ok: true, status: 200, json: async () => ({ ok: true, success: true, toolCall: true, ms: 55000 }) });
const netErr = () => new TypeError('NetworkError when attempting to fetch resource.');

function desktop(answers) {
  const env = { posts: [], confirms: [], toasts: [], hidden: 0 };
  const fetch = async (url, opts) => { env.posts.push({ url, method: opts && opts.method }); const a = answers.shift(); if (a instanceof Error) throw a; return a; };
  const document = { querySelectorAll: () => [] };
  const make = new Function('fetch', 'confirmCard', 'hubToast', 'hideHubToast', 'document',
    `const modelTail = (m) => String(m || '').split('/').pop();\nlet __modelListCache = null;\n${extract(read('app.js'), 'testBeforeSwitch')}\nreturn testBeforeSwitch;`);
  env.fn = make(fetch, (m) => { env.confirms.push(m); return false; }, (t) => env.toasts.push(t), () => { env.hidden++; }, document);
  return env;
}
function phone(answers) {
  const env = { posts: [], confirms: [], toasts: [], hidden: 0 };
  const api = async (url, opts) => { env.posts.push({ url, method: opts && opts.method }); const a = answers.shift(); if (a instanceof Error) throw a; return a; };
  const $ = () => ({ classList: { remove: () => { env.hidden++; } } });
  const make = new Function('api', 'confirmCard', 'toast', '$',
    `const modelTail = (m) => String(m || '').split('/').pop();\nlet _modelListCache = null; const _modelHealth = {};\n${extract(read('mobile.js'), 'testBeforeSwitch')}\nreturn testBeforeSwitch;`);
  env.fn = make(api, (m) => { env.confirms.push(m); return false; }, (t) => env.toasts.push(t), $);
  return env;
}

for (const [label, page] of [['desktop', desktop], ['phone', phone]]) {
  test(`${label}: a test request the browser cut off is asked once more, and its answer is used`, async () => {
    const env = page([netErr(), okResp()]);
    const passed = await env.fn(M);
    assert.strictEqual(passed, true);
    assert.deepStrictEqual(env.confirms, [], 'no "Couldn\'t test" question');
    assert.deepStrictEqual(env.posts.map(p => `${p.method} ${p.url}`), ['POST /api/models/test', 'POST /api/models/test'], 'exactly two POSTs');
    assert.match(env.toasts[0], /^Testing slow-model before switching/);
    assert.strictEqual(env.hidden, 0, 'the "Testing…" toast stays up during the second try');
    assert.match(env.toasts[env.toasts.length - 1], /✓ slow-model works here \(55\.0 s\)/);
  });
  test(`${label}: cut off twice -> today's "Couldn't test" question, once`, async () => {
    const env = page([netErr(), netErr()]);
    const passed = await env.fn(M);
    assert.strictEqual(passed, false);
    assert.strictEqual(env.posts.length, 2);
    assert.strictEqual(env.confirms.length, 1);
    assert.strictEqual(env.confirms[0], "Couldn't test slow-model: NetworkError when attempting to fetch resource.\n\nSwitch anyway?");
  });
  test(`${label}: an abort the page made itself is not asked again`, async () => {
    const abort = new Error('The operation was aborted.'); abort.name = 'AbortError';
    const env = page([abort, okResp()]);
    assert.strictEqual(await env.fn(M), false);
    assert.strictEqual(env.posts.length, 1);
    assert.strictEqual(env.confirms.length, 1);
  });
  test(`${label}: headers arrive but the body read is cut off -> asked once more, and its answer is used`, async () => {
    const cutBody = { ok: true, status: 200, json: async () => { throw netErr(); } };
    const env = page([cutBody, okResp()]);
    assert.strictEqual(await env.fn(M), true);
    assert.deepStrictEqual(env.confirms, [], 'no "Couldn\'t test" question');
    assert.deepStrictEqual(env.posts.map(p => `${p.method} ${p.url}`), ['POST /api/models/test', 'POST /api/models/test'], 'exactly two POSTs');
    assert.strictEqual(env.hidden, 0);
    assert.match(env.toasts[env.toasts.length - 1], /✓ slow-model works here \(55\.0 s\)/);
  });
  test(`${label}: a body that is not JSON (SyntaxError) is not asked again`, async () => {
    const badJson = { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token < in JSON at position 0'); } };
    const env = page([badJson, okResp()]);
    assert.strictEqual(await env.fn(M), false);
    assert.strictEqual(env.posts.length, 1, 'one POST');
    assert.strictEqual(env.confirms.length, 1, 'the question is shown');
    assert.match(env.confirms[0], /^Couldn't test slow-model: HTTP 200\n\nSwitch anyway\?$/);
  });
}
