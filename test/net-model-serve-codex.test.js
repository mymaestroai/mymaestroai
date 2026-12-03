'use strict';
// codexChat (lib/net/model-serve-codex.js) with a stub app-server: no process, no model call.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { codexChat, toolOffConfig, TOOL_OFF_FEATURES, REFUSED, NOT_SIGNED_IN } = require('../lib/net/model-serve-codex');

const TOOLS = [{ name: 'note', description: 'save a note', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }];
const MSGS = [{ role: 'user', content: 'hi' }];

/** script(h): h = { note(method, params), req(method, params) -> Promise<result>, turnId }; called when turn/start arrives. */
function stub(script, { startError = null } = {}) {
  const s = { requests: [], inits: [], closed: 0, cwd: null, replies: [], exitWaiters: [] };
  const factory = (opts) => {
    s.opts = opts; s.cwd = opts.cwd;
    return {
      async initialize(v, caps) { s.inits.push(caps); },
      whenExited() { return new Promise((r) => { s.exitWaiters.push(r); }); },
      close() { s.closed++; },
      async request(method, params) {
        s.requests.push({ method, params });
        if (method === 'thread/start') { if (startError) throw new Error(startError); return { thread: { id: 'th1' } }; }
        if (method === 'turn/start') {
          setImmediate(() => script({
            turnId: 'tu1',
            exit: () => { for (const w of s.exitWaiters.splice(0)) w(new Error('codex app-server exited (code 0): no output')); },   // the process ends, code 0
            note: (m, p) => opts.onNotification(m, { threadId: 'th1', turnId: 'tu1', ...p }),
            req: async (m, p) => { const r = await opts.onServerRequest(m, { threadId: 'th1', turnId: 'tu1', ...p }); s.replies.push([m, r]); return r; },
          }));
          return { turn: { id: 'tu1' } };
        }
        if (method === 'turn/interrupt') {
          s.interrupted = true;
          setImmediate(() => opts.onNotification('turn/completed', { threadId: 'th1', turn: { id: 'tu1', status: 'interrupted' } }));
          return {};
        }
        return {};
      },
    };
  };
  return { factory, s };
}
const call = (st, extra = {}) => codexChat({ model: 'codex-cli/gpt-5.5', messages: MSGS, tools: TOOLS, system: 'be brief', appServer: st.factory, env: { HOME: '/nonexistent' }, bin: '/x/codex', ...extra });

test('thread/start: experimentalApi, read-only, never, every tool-off key, no mcp_servers, B\'s tools as dynamicTools, bare model id', async () => {
  const st = stub((h) => { h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'ok' }); h.note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }); });
  const r = await call(st);
  assert.deepStrictEqual(st.s.inits, [{ experimentalApi: true }]);
  const ts = st.s.requests.find((x) => x.method === 'thread/start').params;
  assert.strictEqual(ts.sandbox, 'read-only');
  assert.strictEqual(ts.approvalPolicy, 'never');
  assert.strictEqual(ts.model, 'gpt-5.5');
  assert.strictEqual(ts.ephemeral, true);
  assert.ok(!('mcp_servers' in ts.config) && !JSON.stringify(ts).includes('agent-hub'));
  assert.strictEqual(ts.config.web_search, 'disabled');
  for (const k of ['shell_tool', 'unified_exec', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'code_mode_host', 'code_mode', 'multi_agent', 'multi_agent_v2', 'memories', 'view_image', 'image_generation', 'plugins', 'in_app_browser']) {
    assert.strictEqual(ts.config.features[k], false, k);
  }
  assert.ok(Object.values(ts.config.features).every((v) => v === false));
  assert.deepStrictEqual(Object.keys(ts.config.features).sort(), [...TOOL_OFF_FEATURES].sort());
  assert.deepStrictEqual(toolOffConfig().features, ts.config.features);
  assert.deepStrictEqual(ts.dynamicTools, [{ type: 'function', name: 'note', description: 'save a note', inputSchema: TOOLS[0].parameters }]);
  assert.strictEqual(r.text, 'ok');
  assert.ok(st.s.opts.env && !('OPENAI_API_KEY' in st.s.opts.env));
});

test('the box uses the same full tool-off list as local mode (shell family off in the box too)', () => {
  const { boxToolConfig } = require('../lib/net/model-serve-codex');
  assert.deepStrictEqual(boxToolConfig(), toolOffConfig());
  for (const k of ['shell_tool', 'unified_exec', 'unified_exec_tty', 'shell_snapshot', 'write_stdin_approval']) assert.strictEqual(boxToolConfig().features[k], false, k);
});

test('the transcript is the one user text of the turn', async () => {
  const st = stub((h) => h.note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }));
  await call(st);
  const t = st.s.requests.find((x) => x.method === 'turn/start').params;
  assert.strictEqual(t.input.length, 1);
  assert.strictEqual(t.input[0].type, 'text');
  assert.match(t.input[0].text, /\[User\]\nhi/);
});

test('a dynamic tool call is captured, answered "Not available." (success:false) and the turn is interrupted', async () => {
  const st = stub(async (h) => {
    await h.req('item/tool/call', { callId: 'c1', tool: 'note', arguments: { text: 'hello' }, namespace: null });
  });
  const r = await call(st);
  assert.deepStrictEqual(r.calls, [{ callId: 'c1', name: 'note', args: { text: 'hello' } }]);
  assert.deepStrictEqual(st.s.replies[0], ['item/tool/call', { contentItems: [{ type: 'inputText', text: 'Not available.' }], success: false }]);
  assert.strictEqual(st.s.interrupted, true);
  assert.strictEqual(r.costUsd, null);
});

test('exec and apply_patch approval requests are denied and the call fails with the refusal', async () => {
  for (const [method, denied] of [['item/commandExecution/requestApproval', { decision: 'decline' }], ['item/fileChange/requestApproval', { decision: 'decline' }],
    ['execCommandApproval', { decision: 'denied' }], ['applyPatchApproval', { decision: 'denied' }], ['item/permissions/requestApproval', null]]) {
    const st = stub(async (h) => { await h.req(method, { command: 'touch /tmp/x' }); });
    await assert.rejects(call(st), (e) => e.message === REFUSED, method);
    assert.deepStrictEqual(st.s.replies[0], [method, denied], method);
    assert.strictEqual(st.s.interrupted, true);
    assert.strictEqual(st.s.closed, 1);
  }
});

test('a started shell / file / MCP / web-search item is a violation too', async () => {
  for (const type of ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'collabAgentToolCall']) {
    const st = stub((h) => h.note('item/started', { item: { type, id: 'i1' } }));
    await assert.rejects(call(st), (e) => e.message === REFUSED, type);
  }
});

test('a tool call for a tool B never offered is a violation', async () => {
  const st = stub(async (h) => { await h.req('item/tool/call', { callId: 'c1', tool: 'shell', arguments: {} }); });
  await assert.rejects(call(st), (e) => e.message === REFUSED);
});

test('a text-only answer: deltas through onDelta, no calls', async () => {
  const st = stub((h) => { h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'Hel' }); h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'lo' });
    h.note('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'Hello' } }); h.note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }); });
  const d = [];
  const r = await call(st, { onDelta: (t) => d.push(t) });
  assert.strictEqual(r.text, 'Hello');
  assert.deepStrictEqual(d, ['Hel', 'lo']);
  assert.deepStrictEqual(r.calls, []);
});

const DONE = { turn: { id: 'tu1', status: 'completed' } };
test('text-only answer, then the process exits (code 0) right after turn/completed: the text is the result', async () => {
  const st = stub((h) => { h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'Hel' }); h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'lo' }); h.note('turn/completed', DONE); setImmediate(h.exit); });
  const r = await call(st);
  assert.strictEqual(r.text, 'Hello');
  assert.deepStrictEqual(r.calls, []);
});

test('turn/completed and the exit in the same tick: turn/completed wins (either order)', async () => {
  const a = stub((h) => { h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'Hel' }); h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'lo' }); h.note('turn/completed', DONE); h.exit(); });
  const ra = await call(a);
  assert.strictEqual(ra.text, 'Hello'); assert.deepStrictEqual(ra.calls, []);
  const b = stub((h) => { h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'Hello' }); h.exit(); h.note('turn/completed', DONE); });
  assert.strictEqual((await call(b)).text, 'Hello');
});

test('the process exits (code 0) before any turn/completed and with no text: the call fails', async () => {
  const st = stub((h) => h.exit());
  await assert.rejects(call(st), /exited \(code 0\)/);
});

test('agentMessage text only in item/completed (no deltas) is used once', async () => {
  const st = stub((h) => { h.note('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'Hello' } }); h.note('turn/completed', DONE); h.exit(); });
  const d = [];
  const r = await call(st, { onDelta: (t) => d.push(t) });
  assert.strictEqual(r.text, 'Hello');
  assert.deepStrictEqual(d, ['Hello']);
  assert.deepStrictEqual(r.calls, []);
});

test('usage from token-usage updates reaches onUsage and the result', async () => {
  const st = stub((h) => { h.note('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 120, cachedInputTokens: 100, outputTokens: 30 }, last: {} } });
    h.note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }); });
  const seen = [];
  const r = await call(st, { onUsage: (u, c) => seen.push([u, c]) });
  assert.deepStrictEqual(r.usage, { inputTokens: 120, outputTokens: 30, cacheRead: 100, cacheWrite: 0 });
  assert.deepStrictEqual(seen, [[{ inputTokens: 120, outputTokens: 30, cacheRead: 100, cacheWrite: 0 }, null]]);
});

test('the temp folder is empty at the start and removed after: success, capture, refusal and failure', async () => {
  for (const script of [(h) => h.note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }),
    async (h) => { await h.req('item/tool/call', { callId: 'c', tool: 'note', arguments: {} }); },
    async (h) => { await h.req('execCommandApproval', {}); }]) {
    const st = stub(script);
    let cwdThen = null;
    const f = st.factory; st.factory = (o) => { cwdThen = fs.readdirSync(o.cwd); return f(o); };
    try { await call(st); } catch { /* the refusal case */ }
    assert.deepStrictEqual(cwdThen, []);
    assert.strictEqual(fs.existsSync(st.s.cwd), false);
    assert.strictEqual(st.s.closed, 1);
  }
  const bad = stub(() => {}, { startError: 'boom' });
  await assert.rejects(call(bad), /boom/);
  assert.strictEqual(fs.existsSync(bad.s.cwd), false);
  assert.strictEqual(bad.s.closed, 1);
});

test('sign-in failures become the plain sentence', async () => {
  const a = stub(() => {}, { startError: 'thread/start: not logged in, please run codex login' });
  await assert.rejects(call(a), (e) => e.message === NOT_SIGNED_IN);
  const b = stub((h) => { h.note('error', { error: { message: '401 Unauthorized' }, willRetry: false }); h.note('turn/completed', { turn: { id: 'tu1', status: 'failed', error: { message: '401 Unauthorized' } } }); });
  await assert.rejects(call(b), (e) => e.message === NOT_SIGNED_IN);
  const c = stub(async (h) => { await h.req('account/chatgptAuthTokens/refresh', {}); });
  await assert.rejects(call(c), (e) => e.message === NOT_SIGNED_IN);
});

test('a canceled call ends the turn and says canceled', async () => {
  const ac = new AbortController();
  const st = stub(() => { setImmediate(() => ac.abort()); });
  await assert.rejects(call(st, { signal: ac.signal }), /canceled/);
  assert.strictEqual(st.s.interrupted, true);
});

// ---- the owner's Codex home: MCP servers refuse, project docs off ----
const os = require('os');
const path = require('path');
const { codexHomeProblem } = require('../lib/net/model-serve-codex');
const MCP_SENTENCE = 'ChatGPT models can\'t be shared from this computer while Codex has its own MCP servers set up.';
const okScript = (h) => { h.note('item/agentMessage/delta', { itemId: 'm1', delta: 'ok' }); h.note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }); };
function fakeHome(toml) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-test-'));
  if (toml !== null) fs.writeFileSync(path.join(dir, 'config.toml'), toml);
  return dir;
}

test('a Codex home with [mcp_servers.x] refuses with the sentence and starts nothing', async () => {
  const home = fakeHome('model = "gpt-5"\n\n[mcp_servers.foo]\ncommand = "npx"\n');
  try {
    const st = stub(okScript);
    await assert.rejects(call(st, { env: { HOME: '/nonexistent', CODEX_HOME: home } }), (e) => e.message === MCP_SENTENCE);
    assert.strictEqual(st.s.opts, undefined);
    assert.strictEqual(st.s.requests.length, 0);
    assert.strictEqual(codexHomeProblem({ CODEX_HOME: home }), MCP_SENTENCE);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('inline mcp_servers = and a HOME/.codex default are checked too', () => {
  const home = fakeHome('mcp_servers = { a = { command = "x" } }\n');
  try { assert.strictEqual(codexHomeProblem({ CODEX_HOME: home }), MCP_SENTENCE); } finally { fs.rmSync(home, { recursive: true, force: true }); }
  const h2 = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-test-'));
  try {
    fs.mkdirSync(path.join(h2, '.codex'));
    fs.writeFileSync(path.join(h2, '.codex', 'config.toml'), '[mcp_servers.bar]\nurl = "http://x"\n');
    assert.strictEqual(codexHomeProblem({ HOME: h2 }), MCP_SENTENCE);
  } finally { fs.rmSync(h2, { recursive: true, force: true }); }
});

test('a config.toml without MCP servers starts', async () => {
  const home = fakeHome('model = "gpt-5"\n# [mcp_servers.commented]\n[features]\nfoo = true\n');
  try {
    const st = stub(okScript);
    const r = await call(st, { env: { HOME: '/nonexistent', CODEX_HOME: home } });
    assert.strictEqual(r.text, 'ok');
    assert.ok(st.s.opts);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('no config.toml starts', async () => {
  const home = fakeHome(null);
  try {
    const st = stub(okScript);
    const r = await call(st, { env: { HOME: '/nonexistent', CODEX_HOME: home } });
    assert.strictEqual(r.text, 'ok');
    assert.strictEqual(codexHomeProblem({ CODEX_HOME: home }), null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('thread/start overrides carry project_doc_max_bytes 0', async () => {
  const st = stub(okScript);
  await call(st);
  const ts = st.s.requests.find((x) => x.method === 'thread/start').params;
  assert.strictEqual(ts.config.project_doc_max_bytes, 0);
  assert.strictEqual(toolOffConfig().project_doc_max_bytes, 0);
});

test('the exact model id reaches thread/start; no model named -> refused before anything starts (never Codex\'s own default model)', async () => {
  const st = stub(okScript);
  await codexChat({ model: 'codex-cli/gpt-6.2-astra', messages: MSGS, tools: TOOLS, system: 'be brief', appServer: st.factory, env: { HOME: '/nonexistent' }, bin: '/x/codex' });
  assert.strictEqual(st.s.requests.find((x) => x.method === 'thread/start').params.model, 'gpt-6.2-astra');
  for (const m of ['codex-cli/', '', null]) {
    const s2 = stub(okScript);
    await assert.rejects(codexChat({ model: m, messages: MSGS, tools: TOOLS, appServer: s2.factory, env: { HOME: '/nonexistent' }, bin: '/x/codex' }), /No ChatGPT model was named/);
    assert.strictEqual(s2.s.requests.length, 0);
  }
});
