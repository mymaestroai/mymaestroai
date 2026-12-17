'use strict';
// Model sessions on the asking side (models2): B keeps ONE long-lived conversation on A and ships only the new tail.
// A fake messenger records what modelsChat is given and returns scripted results. No network.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-linked-sessions-iso-');
const LM = require(path.join(ISO.lib, 'net/linked-models'));

const LK = 'lk-6fb9da798e24c0ae';
const CLAUDE = `linked/${LK}/claude-sdk/claude-sonnet-5-5`;
const LOCAL = `linked/${LK}/local/qwen3.8-27b`;
const SID = 'c'.repeat(32);
const ALL_OK = { keptOnBox: () => false, isWallet: () => false, parentOf: () => null, teamFolderOf: () => null, getAgent: (n) => ({ name: n, policy: { roots: [] } }) };
const TOOLS = [{ type: 'function', function: { name: 'lookup', description: 'd', parameters: { type: 'object', properties: { id: { type: 'string' } } } } }];

function setup({ models2 = true, script } = {}) {
  const sent = []; const closed = [];
  let t = 5000000; let n = 0;
  const m = {
    sent, closed,
    hasModels: () => true,
    hasModels2: () => models2,
    async modelsList() { return []; },
    async modelsChat(linkId, params) {
      sent.push(JSON.parse(JSON.stringify(params)));
      const step = n++;
      if (script) return script(step, params);
      return { text: 'ok', calls: [], state: 'completed', ...(params.session && params.session.open ? { session: { id: SID } } : {}) };
    },
    async modelsSessionClose(linkId, id) { closed.push({ linkId, id }); return true; },
  };
  LM._setDeps({ messenger: () => m, links: () => [{ id: LK, name: 'W', peerName: 'W', state: 'active' }], now: () => t, ...ALL_OK });
  return { m, tick: (ms) => { t += ms; } };
}
test.afterEach(() => LM._setDeps({ messenger: () => null, links: () => [] }));

const call = (id) => ({ id, type: 'function', function: { name: 'lookup', arguments: '{"id":"1"}' } });
const U1 = { role: 'user', content: 'hi' };
const A1 = { role: 'assistant', content: null, tool_calls: [call('toolu_a')] };
const T1 = { role: 'tool', tool_call_id: 'toolu_a', content: 'result' };
const opts = (o = {}) => ({ agent: 'helper', tools: TOOLS, system: 'be brief', ...o });
// an answer with one tool call (and the session id on open)
const withCalls = (open) => ({ text: '', calls: [{ callId: 'toolu_a', name: 'lookup', args: { id: '1' } }], state: 'completed', ...(open ? { session: { id: SID } } : {}) });
const toolCallScript = (step, params) => (step === 0 ? withCalls(true) : { text: 'done', calls: [], state: 'completed', ...(params.session && params.session.open ? { session: { id: SID } } : {}) });

test('first call opens a session with the full history', async () => {
  const { m } = setup();
  await LM.chat(CLAUDE, [U1], opts());
  const p = m.sent[0];
  assert.deepStrictEqual(p.session, { open: true });
  assert.strictEqual(p.step, 0);
  assert.match(p.turn, /^[0-9a-f]{32}$/);
  assert.ok(p.tools && p.tools.length === 1);
  assert.strictEqual(p.messages.length, 1);
  assert.match(p.messages[0].parts[0].text, /^\[Instructions for this conversation\]\nbe brief/);
});

test('second call: only the tail (tool results) with the session id, step 1, no tools; a third with a user message continues', async () => {
  const { m } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts());
  await LM.chat(CLAUDE, [U1, A1, T1], opts());
  const p = m.sent[1];
  assert.deepStrictEqual(p.session, { id: SID });
  assert.strictEqual(p.turn, SID);
  assert.strictEqual(p.step, 1);
  assert.strictEqual(p.tools, undefined);
  assert.deepStrictEqual(p.messages, [{ role: 'tool', callId: 'toolu_a', parts: [{ text: 'result' }] }]);
  assert.ok(!JSON.stringify(p).includes('Instructions'));
  const A2 = { role: 'assistant', content: 'done' };
  const U2 = { role: 'user', content: 'and more' };
  await LM.chat(CLAUDE, [U1, A1, T1, A2, U2], opts());
  const q = m.sent[2];
  assert.deepStrictEqual(q.session, { id: SID });
  assert.strictEqual(q.step, 2);
  assert.deepStrictEqual(q.messages, [{ role: 'user', parts: [{ text: 'and more' }] }]);
  assert.strictEqual(m.closed.length, 0);
});

test('a stream call continues the same way', async () => {
  const { m } = setup({ script: toolCallScript });
  const r = await LM.chatStream(CLAUDE, [U1], opts()); await r.text();
  const r2 = await LM.chatStream(CLAUDE, [U1, A1, T1], opts()); await r2.text();
  assert.deepStrictEqual(m.sent[1].session, { id: SID });
});

test('edited history -> the old session is closed and a new one opened with the full history', async () => {
  const { m } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts());
  await LM.chat(CLAUDE, [{ role: 'user', content: 'hi, edited' }, A1, T1], opts());
  assert.deepStrictEqual(m.closed, [{ linkId: LK, id: SID }]);
  assert.deepStrictEqual(m.sent[1].session, { open: true });
  assert.strictEqual(m.sent[1].step, 0);
  assert.strictEqual(m.sent[1].messages.length, 3);
});

test('other tools or other system text -> close and reopen', async () => {
  const { m } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts());
  await LM.chat(CLAUDE, [U1, A1, T1], opts({ system: 'be long' }));
  assert.strictEqual(m.closed.length, 1);
  assert.deepStrictEqual(m.sent[1].session, { open: true });
  await LM.chat(CLAUDE, [U1, A1, T1], opts({ system: 'be long', tools: [] }));
  assert.strictEqual(m.closed.length, 2);
  assert.deepStrictEqual(m.sent[2].session, { open: true });
});

test('a tail that does not answer the open calls reopens instead of asking for a refusal', async () => {
  const { m } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts());
  await LM.chat(CLAUDE, [U1, A1, { role: 'tool', tool_call_id: 'other', content: 'x' }], opts());
  assert.deepStrictEqual(m.sent[1].session, { open: true });
});

test('the assistant message must be exactly what A returned: an edited argument (same id and name) reopens', async () => {
  const { m } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts());
  const edited = { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_a', type: 'function', function: { name: 'lookup', arguments: '{"id":"2"}' } }] };
  await LM.chat(CLAUDE, [U1, edited, T1], opts());
  assert.deepStrictEqual(m.closed, [{ linkId: LK, id: SID }]);
  assert.deepStrictEqual(m.sent[1].session, { open: true });
  assert.strictEqual(m.sent[1].messages.length, 3);
});

test('key order and spacing of the arguments JSON do not matter; the text must match exactly (a whitespace-only edit reopens)', async () => {
  const script = (step, params) => (step === 0
    ? { text: 'hello', calls: [{ callId: 'toolu_a', name: 'lookup', args: { id: '1', z: { b: 1, a: 2 } } }], state: 'completed', session: { id: SID } }
    : { text: 'done', calls: [], state: 'completed' });
  const { m } = setup({ script });
  await LM.chat(CLAUDE, [U1], opts());
  const same = { role: 'assistant', content: 'hello', tool_calls: [{ id: 'toolu_a', type: 'function', function: { name: 'lookup', arguments: '{ "z": {"a":2,"b":1}, "id": "1" }' } }] };
  await LM.chat(CLAUDE, [U1, same, T1], opts());
  assert.deepStrictEqual(m.sent[1].session, { id: SID });
  assert.strictEqual(m.closed.length, 0);
  // a text-only answer: trimmed / padded text reopens, identical continues
  const { m: m2 } = setup({ script: (step) => (step === 0 ? { text: 'hello ', calls: [], state: 'completed', session: { id: SID } } : { text: 'x', calls: [], state: 'completed' }) });
  await LM.chat(CLAUDE, [U1], opts());
  await LM.chat(CLAUDE, [U1, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'more' }], opts());
  assert.deepStrictEqual(m2.sent[1].session, { open: true });
  assert.deepStrictEqual(m2.closed, [{ linkId: LK, id: SID }]);
});

test('maxTokens is the session\'s own: the continue sends it; an agent that now asks for another reopens', async () => {
  const { m } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts({ max_tokens: 500 }));
  await LM.chat(CLAUDE, [U1, A1, T1], opts({ max_tokens: 500 }));
  assert.deepStrictEqual(m.sent[1].session, { id: SID });
  assert.strictEqual(m.sent[1].maxTokens, 500);
  const A2 = { role: 'assistant', content: 'done' };
  await LM.chat(CLAUDE, [U1, A1, T1, A2, { role: 'user', content: 'more' }], opts({ max_tokens: 900 }));
  assert.deepStrictEqual(m.closed, [{ linkId: LK, id: SID }]);
  assert.deepStrictEqual(m.sent[2].session, { open: true });
  assert.strictEqual(m.sent[2].maxTokens, 900);
});

test('tool results and a user message together reopen (a tail is one or the other)', async () => {
  const { m } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts());
  await LM.chat(CLAUDE, [U1, A1, T1, { role: 'user', content: 'and also' }], opts());
  assert.deepStrictEqual(m.closed, [{ linkId: LK, id: SID }]);
  assert.deepStrictEqual(m.sent[1].session, { open: true });
});

test('peer without models2: no session param, the old shape exactly', async () => {
  const { m } = setup({ models2: false });
  await LM.chat(CLAUDE, [U1], opts());
  await LM.chat(CLAUDE, [U1, A1, T1], opts());
  for (const p of m.sent) { assert.ok(!('session' in p)); assert.strictEqual(p.step, 0); assert.ok(p.tools); }
  assert.strictEqual(m.sent[1].messages.length, 3);
  assert.deepStrictEqual(Object.keys(m.sent[0]).sort(), ['caller', 'deadlineMs', 'maxTokens', 'messages', 'model', 'step', 'tools', 'turn']);
});

test('a non-claude model never gets a session', async () => {
  const { m } = setup();
  await LM.chat(LOCAL, [U1], opts());
  await LM.chat(LOCAL, [U1, A1, T1], opts());
  for (const p of m.sent) assert.ok(!('session' in p));
});

test('not_found on a continuation: one retry that opens with the full history', async () => {
  let k = 0;
  const { m } = setup({ script: (step, params) => {
    k++;
    if (k === 1) return withCalls(true);
    if (k === 2) throw Object.assign(new Error('x'), { code: 'not_found' });
    return { text: 'fresh', calls: [], state: 'completed', session: { id: 'd'.repeat(32) } };
  } });
  await LM.chat(CLAUDE, [U1], opts());
  const out = await LM.chat(CLAUDE, [U1, A1, T1], opts());
  assert.strictEqual(m.sent.length, 3);
  assert.deepStrictEqual(m.sent[1].session, { id: SID });
  assert.deepStrictEqual(m.sent[2].session, { open: true });
  assert.strictEqual(m.sent[2].messages.length, 3);
  assert.strictEqual(m.sent[2].step, 0);
  assert.notStrictEqual(m.sent[2].turn, SID);
  assert.strictEqual(out.choices[0].message.content, 'fresh');
  assert.strictEqual(m.closed.length, 0, 'the unknown session is not closed again');
});

test('not_found twice: the plain error (no endless retry)', async () => {
  let k = 0;
  const { m } = setup({ script: () => { k++; if (k === 1) return withCalls(true); throw Object.assign(new Error('x'), { code: 'not_found' }); } });
  await LM.chat(CLAUDE, [U1], opts());
  await assert.rejects(LM.chat(CLAUDE, [U1, A1, T1], opts()), (e) => e.code === 'linked_unreachable');
  assert.strictEqual(m.sent.length, 3);
});

test('another failure: plain error, and the next call opens a new session', async () => {
  let k = 0;
  const { m } = setup({ script: (s, p) => { k++; if (k === 1) return withCalls(true); if (k === 2) return { state: 'failed', reason: 'run_timeout' }; return { text: 'x', calls: [], state: 'completed', session: { id: SID } }; } });
  await LM.chat(CLAUDE, [U1], opts());
  await assert.rejects(LM.chat(CLAUDE, [U1, A1, T1], opts()), (e) => e.linkedCode === 'run_timeout');
  assert.strictEqual(m.sent.length, 2);
  await LM.chat(CLAUDE, [U1, A1, T1], opts());
  assert.deepStrictEqual(m.sent[2].session, { open: true });
});

test('outcome_unknown: the session is dropped, plain error, no automatic continuation', async () => {
  let k = 0;
  const { m } = setup({ script: () => { k++; if (k === 1) return withCalls(true); if (k === 2) return { state: 'failed', reason: 'outcome_unknown' }; return { text: 'x', calls: [], state: 'completed' }; } });
  await LM.chat(CLAUDE, [U1], opts());
  await assert.rejects(LM.chat(CLAUDE, [U1, A1, T1], opts()), (e) => e.linkedCode === 'outcome_unknown');
  assert.strictEqual(m.sent.length, 2, 'no retry');
  await LM.chat(CLAUDE, [U1, A1, T1], opts());
  assert.deepStrictEqual(m.sent[2].session, { open: true });
});

test('idle sweep closes a session unused for 5 minutes (injected clock)', async () => {
  const { m, tick } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts());
  tick(4 * 60000); LM.sweepSessions();
  assert.strictEqual(m.closed.length, 0);
  tick(61000); LM.sweepSessions();
  assert.deepStrictEqual(m.closed, [{ linkId: LK, id: SID }]);
  await LM.chat(CLAUDE, [U1, A1, T1], opts());
  assert.deepStrictEqual(m.sent[1].session, { open: true });
});

test('the link dropping closes its sessions', async () => {
  const { m } = setup({ script: toolCallScript });
  LM.noteLink(LK, { state: 'active', connected: true });
  await LM.chat(CLAUDE, [U1], opts());
  LM.noteLink(LK, { state: 'active', connected: true });
  assert.strictEqual(m.closed.length, 0);
  LM.noteLink(LK, { state: 'active', connected: false });
  assert.deepStrictEqual(m.closed, [{ linkId: LK, id: SID }]);
});

test('two different agents never share a session', async () => {
  const { m } = setup({ script: toolCallScript });
  await LM.chat(CLAUDE, [U1], opts({ agent: 'alice' }));
  await LM.chat(CLAUDE, [U1, A1, T1], opts({ agent: 'bob' }));
  assert.deepStrictEqual(m.sent[1].session, { open: true }, 'bob opens his own');
  assert.strictEqual(m.closed.length, 0, "alice's session stays");
  await LM.chat(CLAUDE, [U1, A1, T1], opts({ agent: 'alice' }));
  assert.deepStrictEqual(m.sent[2].session, { id: SID });
});
