'use strict';
// A worker-sized request (system prompt ~12 KB, 40 tools, a 100 KB user message) to a model on another computer must travel as a
// "model-request" file, which needs the production wiring of lib/net/msg/index.js (createCall with sendFile / readFile / removeFile).
// Without sendFile the same request is refused with the plain too-large sentence. A fake session stands in for the link: no network.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-linked-worker-size-iso-');
const lib = (f) => require(path.join(ISO.lib, f));
const LM = lib('net/linked-models');
const { createCall } = lib('net/msg/call');

const LK1 = 'lk-6fb9da798e24c0ae';
const M1 = `linked/${LK1}/local/qwen3.8-27b`;
const TID = 'a'.repeat(32);
const CTX = 'b'.repeat(32);
const FILE_ID = 'c'.repeat(32);
const FILE_SHA = 'd'.repeat(64);

const stubJournal = { getRoute: () => null, raiseRevision: () => false, callsFor: () => [], routesFor: () => [] };
function fakeSession() {
  const calls = [];
  return {
    calls, phase: 'ready', caps: ['agents1', 'models1'],
    async request(method, params, opts) {
      calls.push({ method, params, opts });
      if (method === 'x_maestro/models.chat') return { task: { id: TID, contextId: CTX, status: { state: 'TASK_STATE_REJECTED' } } };
      if (method === 'GetTask') return { id: TID, contextId: CTX, status: { state: 'TASK_STATE_REJECTED' } };
      throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
    },
  };
}

// the production wiring, as lib/net/msg/index.js build() passes it (the engine's sendFile/receiver replaced by fakes)
function productionWiring(session, files) {
  const sendFile = async (id, f, o) => { files.sent.push({ id, name: f.name, bytes: f.bytes, signal: f.signal, o }); return { fileId: FILE_ID, sha256: FILE_SHA, size: f.bytes.length }; };
  const call = createCall({
    linkId: LK1, journal: stubJournal, retryMs: 0,
    sendFile: (id, f, o) => sendFile(id, f, o),
    readFile: (id, fileId, sha256, opts) => { files.read.push({ id, fileId, sha256, opts }); return null; },
    removeFile: (id, fileId, opts) => { files.removed.push({ id, fileId, opts }); return true; },
  });
  call.attach(session);
  return call;
}

function messengerOf(call) {
  return { hasModels: () => true, modelsList: async () => [], modelsChat: async (linkId, params, opts) => call.modelsChat(params, opts) };
}
function setup(call) {
  LM._setDeps({
    messenger: () => messengerOf(call), links: () => [{ id: LK1, name: 'Workshop', peerName: 'Workshop Maestro', state: 'active' }], now: () => 1,
    keptOnBox: () => false, isWallet: () => false, parentOf: () => null, teamFolderOf: () => null, getAgent: (n) => ({ name: n, policy: { roots: [] } }),
  });
}
test.afterEach(() => LM._setDeps({ messenger: () => null, links: () => [] }));

// the worker-sized request
const SYSTEM = 'You are a temporary worker. ' + 'Follow the brief exactly and keep the answer short. '.repeat(240);   // ~12 KB
const TOOLS = Array.from({ length: 40 }, (_, i) => ({ type: 'function', function: { name: `tool_${i}`, description: `Tool number ${i}.`, parameters: { type: 'object', properties: { a: { type: 'string' } } } } }));
const USER = 'u'.repeat(100 * 1024);   // 100 KB
const MESSAGES = [{ role: 'user', content: USER }];
const OPTS = { agent: 'tw-sam-1-abcd', system: SYSTEM, tools: TOOLS };

test('the fixture really is worker-sized', () => {
  assert.ok(SYSTEM.length > 11000 && SYSTEM.length < 14000, String(SYSTEM.length));
  assert.strictEqual(TOOLS.length, 40);
  assert.strictEqual(USER.length, 102400);
});

test('5. production wiring: a worker-sized request travels as a model-request file; models.chat names it and carries no messages', async () => {
  const session = fakeSession();
  const files = { sent: [], read: [], removed: [] };
  setup(productionWiring(session, files));
  // the fake link rejects the task (busy): the request itself is what is checked
  await assert.rejects(LM.chat(M1, MESSAGES, OPTS), /Workshop Maestro/);
  assert.strictEqual(files.sent.length, 1, 'sendFile was called once');
  assert.strictEqual(files.sent[0].name, 'model-request');
  assert.strictEqual(files.sent[0].id, LK1);
  assert.ok(Buffer.isBuffer(files.sent[0].bytes));
  const upload = JSON.parse(files.sent[0].bytes.toString('utf8'));
  assert.ok(Array.isArray(upload.messages) && Array.isArray(upload.tools) && upload.tools.length === 40, 'the file holds the messages and all 40 tools');
  // the text travels split into parts (never cut): put them back together
  const text = upload.messages.map((m) => (m.parts || []).map((p) => p.text || '').join('')).join('\n');
  assert.strictEqual((text.match(/u/g) || []).length >= 102400, true, 'the whole 100 KB user message is in the file');
  assert.ok(text.includes(USER), 'the user message is intact');
  assert.ok(text.includes('You are a temporary worker.') && text.includes(SYSTEM.slice(-60)), 'the whole system prompt is in the file');
  assert.ok(files.sent[0].bytes.length > 100 * 1024);
  const req = session.calls.find((c) => c.method === 'x_maestro/models.chat');
  assert.ok(req, 'models.chat was sent');
  assert.deepStrictEqual(req.params.input, { fileId: FILE_ID, sha256: FILE_SHA });
  assert.strictEqual(req.params.messages, undefined, 'no inline messages');
  assert.strictEqual(req.params.tools, undefined, 'no inline tools');
  assert.strictEqual(req.params.model, 'local/qwen3.8-27b');
  assert.strictEqual(req.params.caller, 'tw-sam-1-abcd');
  assert.ok(Buffer.byteLength(JSON.stringify(req.params)) < 2000, 'the request frame itself is small');
});

test('5. production wiring: the streaming path takes the file path too', async () => {
  const session = fakeSession();
  const files = { sent: [], read: [], removed: [] };
  setup(productionWiring(session, files));
  const res = LM.chatStream(M1, MESSAGES, OPTS);
  const body = await res.text();   // the failure arrives as an error chunk (the fake link rejects the task), then [DONE]
  assert.ok(/data: \[DONE\]/.test(body));
  assert.strictEqual(files.sent.length, 1);
  assert.strictEqual(files.sent[0].name, 'model-request');
  const req = session.calls.find((c) => c.method === 'x_maestro/models.chat');
  assert.deepStrictEqual(req.params.input, { fileId: FILE_ID, sha256: FILE_SHA });
  assert.strictEqual(req.params.messages, undefined);
});

test('5. a small request stays inline even with the production wiring (no file)', async () => {
  const session = fakeSession();
  const files = { sent: [], read: [], removed: [] };
  setup(productionWiring(session, files));
  await assert.rejects(LM.chat(M1, [{ role: 'user', content: 'hi' }], { agent: 'tw-sam-1-abcd' }), /Workshop Maestro/);
  assert.strictEqual(files.sent.length, 0);
  const req = session.calls.find((c) => c.method === 'x_maestro/models.chat');
  assert.ok(Array.isArray(req.params.messages) && req.params.input === undefined);
});

test('5. the same request with no sendFile wired is refused with the plain too-large sentence and nothing is sent', async () => {
  const session = fakeSession();
  const call = createCall({ linkId: LK1, journal: stubJournal, retryMs: 0 });   // no sendFile / readFile / removeFile
  call.attach(session);
  setup(call);
  await assert.rejects(LM.chat(M1, MESSAGES, OPTS),
    { message: "The model qwen3.8-27b on Workshop Maestro can't be reached: the request is too large to send over a link yet." });
  assert.strictEqual(session.calls.length, 0, 'nothing went over the link');
  // and the call layer itself says so with the tooLarge flag
  await assert.rejects(call.modelsChat({ model: 'local/qwen3.8-27b', caller: 'tw-sam-1-abcd', turn: 'e'.repeat(32), step: 0,
    messages: [{ role: 'user', parts: [{ text: USER }] }], maxTokens: 100 }, {}), (e) => e.code === 'invalid_params' && e.tooLarge === true);
  assert.strictEqual(session.calls.length, 0);
});
