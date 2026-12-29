'use strict';
// hub/agent_turn for add-on modules (manifest "agentTurns"): parameter checks, grants, limits, the restricted turn itself
// (only the module's tools, only the given system text plus the time-zone policy, nothing written under the agent's name,
// no Codex route), deltas as notifications, cancel, and a module without the field getting "Method not found" from both the
// guard and the hub. No model, no CLI and no network: the model call is a stand-in, the module's server a fake client.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('module-turn-iso-');
const L = (p) => require(path.join(ISO.lib, p));
// The install's agents: sam (on a Codex model) and kim (an ordinary gateway model).
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([{ name: 'sam', model: 'codex-cli/gpt-test', category: 'primary' }, { name: 'kim', model: 'ollama/test-model', category: 'primary' }]));

// The model: replaces the gateway call (sdk-chat takes it from gateway-client when it loads, so this comes first).
const gateway = L('gateway-client');
const modelCalls = [];
let script = [];
const sse = (...frames) => new Response(frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join(''));
const say = (text) => sse({ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]');
const callTool = (id, name, args) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }, '[DONE]');
// A script entry is a Response, or a function of the call's options that returns one (to hold a call open until it is stopped).
gateway.chatCompletionStream = async (messages, options) => {
  modelCalls.push({ messages: JSON.parse(JSON.stringify(messages)), system: options.system, tools: options.tools, model: options.model });
  const next = script.shift() || say('ok');
  return typeof next === 'function' ? next(options) : next;
};
// The hub's own port, so that runModuleTurn's loopback call (consultViaHub) reaches the chat route inside this test.
const PORT = 41000 + Math.floor(Math.random() * 18000);
process.env.PORT = String(PORT);

const modTurns = L('module-turns');
const tw = L('temporal-workers');
const sdkChat = L('sdk-chat');
const toolPolicy = L('tool-policy');
const { createConnectors } = L('connectors');
const timeZoneLib = L('timezone');
const manifestLib = L('modules/manifest');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString('base64');
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]).toString('base64');
const ALLOWED = ['lookup', 'save_note'];
const good = (extra = {}) => ({ agent: 'sam', system: 'You are the door.', message: 'Hello', turn: 't-1', ...extra });
const bad = (params, allowed = ALLOWED) => { try { modTurns.validateTurnParams(params, allowed); } catch (e) { assert.strictEqual(e.code, -32602, JSON.stringify(params).slice(0, 80)); return e.message; } assert.fail(`accepted: ${JSON.stringify(params).slice(0, 120)}`); };

// ── parameters, row by row ──

test('hub/agent_turn: a good request is accepted and normalised', () => {
  const p = modTurns.validateTurnParams(good({ history: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }], images: [{ mime: 'image/png', data: png }, { mime: 'image/jpeg', data: jpg }], tools: ['lookup'], timeoutSec: 30 }), ALLOWED);
  assert.deepStrictEqual({ ...p, images: p.images.map(i => i.mime) }, { agent: 'sam', system: 'You are the door.', message: 'Hello', history: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }], images: ['image/png', 'image/jpeg'], tools: ['lookup'], turn: 't-1', timeoutSec: 30 });
  const d = modTurns.validateTurnParams(good(), ALLOWED);
  assert.deepStrictEqual([d.timeoutSec, d.tools, d.history, d.images], [120, [], [], []], 'defaults: 120 s, no tools, no history, no images');
});

test('hub/agent_turn: every row of the parameter table is enforced', () => {
  bad(null); bad([]); bad('x');
  bad(good({ extra: 1 }));                                   // unknown parameter
  for (const v of [undefined, '', 5, 'a'.repeat(65)]) bad(good({ agent: v }));
  for (const v of [undefined, '', 5, 'a'.repeat(16385)]) bad(good({ system: v }));
  assert.ok(modTurns.validateTurnParams(good({ system: 'a'.repeat(16384) }), ALLOWED));
  for (const v of [undefined, '', 5, 'a'.repeat(8193)]) bad(good({ message: v }));
  assert.ok(modTurns.validateTurnParams(good({ message: 'a'.repeat(8192) }), ALLOWED));
  for (const v of [undefined, '', 5, 'has space', 'a/b', 'a'.repeat(65), 'é']) bad(good({ turn: v }));
  assert.ok(modTurns.validateTurnParams(good({ turn: 'A_b-9'.repeat(12) }), ALLOWED));
  // history
  bad(good({ history: 'x' }));
  bad(good({ history: Array.from({ length: 21 }, () => ({ role: 'user', text: 'a' })) }));
  assert.ok(modTurns.validateTurnParams(good({ history: Array.from({ length: 20 }, () => ({ role: 'user', text: 'a' })) }), ALLOWED));
  bad(good({ history: [{ role: 'system', text: 'a' }] }));
  bad(good({ history: [{ role: 'user', text: 5 }] }));
  bad(good({ history: [{ role: 'user', text: '' }] }));
  bad(good({ history: [{ role: 'user', text: 'a'.repeat(4097) }] }));
  bad(good({ history: [{ role: 'user', text: 'a', extra: 1 }] }));
  bad(good({ history: ['a'] }));
  assert.ok(modTurns.validateTurnParams(good({ history: [{ role: 'user', text: 'a'.repeat(4096) }] }), ALLOWED));
  // timeout
  for (const v of [9, 281, 12.5, '30', null]) bad(good({ timeoutSec: v }));
  for (const v of [10, 180, 280]) assert.strictEqual(modTurns.validateTurnParams(good({ timeoutSec: v }), ALLOWED).timeoutSec, v);
  // tools: a subset of the manifest's list
  bad(good({ tools: ['other'] })); bad(good({ tools: 'lookup' })); bad(good({ tools: [5] }));
  assert.match(bad(good({ tools: ['lookup', 'Bash'] })), /not one this module may offer/);
  assert.deepStrictEqual(modTurns.validateTurnParams(good({ tools: ['lookup', 'lookup'] }), ALLOWED).tools, ['lookup']);
  bad(good({ tools: ['lookup'] }), []);                       // a module that lists no tools may offer none
});

test('hub/agent_turn: pictures are checked by size, count, type and their own bytes', () => {
  const img = (mime, data) => ({ mime, data });
  bad(good({ images: 'x' }));
  bad(good({ images: [1] }));
  bad(good({ images: Array.from({ length: 5 }, () => img('image/png', png)) }));
  assert.ok(modTurns.validateTurnParams(good({ images: Array.from({ length: 4 }, () => img('image/png', png)) }), ALLOWED));
  bad(good({ images: [img('image/gif', png)] }));
  bad(good({ images: [img('image/webp', png)] }));
  bad(good({ images: [img('image/png', jpg)] }));             // magic bytes do not match the mime
  bad(good({ images: [img('image/jpeg', png)] }));
  bad(good({ images: [img('image/png', 'not base64!')] }));
  bad(good({ images: [img('image/png', '')] }));
  bad(good({ images: [{ mime: 'image/png', data: png, extra: 1 }] }));
  const big = (n) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(n - 8)]).toString('base64');
  assert.ok(modTurns.validateTurnParams(good({ images: [img('image/png', big(1.5 * 1024 * 1024))] }), ALLOWED), 'exactly 1.5 MB decoded is allowed');
  bad(good({ images: [img('image/png', big(1.5 * 1024 * 1024 + 3))] }));
});

// ── the manager: grants, limits, deltas, cancel, timeout ──

function manager(o = {}) {
  const notes = []; const starts = []; let t = 1_700_000_000_000; const timers = [];
  const gates = [];
  const turns = modTurns.createAgentTurns({
    runTurn: o.runTurn || (async (a) => { starts.push(a); const g = {}; g.p = new Promise(r => { g.r = r; }); gates.push(g); a.onDelta('he'); a.onDelta('llo'); await g.p; return { text: 'hello', model: 'm/x' }; }),
    notify: (id, method, params) => notes.push({ id, method, params }),
    now: () => t, setTimer: (fn, ms) => { const x = { fn, ms, cleared: false }; timers.push(x); return x; }, clearTimer: (x) => { x.cleared = true; },
  });
  const run = (params, over = {}, id = 'door') => turns.handle(id, params, { agentTurns: { tools: ALLOWED, ...(o.limits || {}) }, granted: (a) => a === 'sam' || a === 'lead', toolSpecs: async (names) => names.map(n => ({ name: `door__${n}`, handler: async () => 'x' })), ...over });
  return { turns, run, notes, starts, gates, timers, advance: (ms) => { t += ms; } };
}
const code = async (p) => { try { await p; } catch (e) { return `${e.code}:${e.message}`; } return 'ok'; };

test('hub/agent_turn: an agent not granted to the module is refused; leads count as granted; a tool outside the list is refused', async () => {
  const m = manager({ runTurn: async () => ({ text: 'hi', model: 'm' }) });
  assert.strictEqual(await code(m.run(good({ agent: 'stranger' }))), '-32000:not_granted');
  assert.strictEqual(await code(m.run(good({ agent: 'lead' }))), 'ok');
  assert.match(await code(m.run(good({ tools: ['Bash'] }))), /^-32602:/);
  assert.deepStrictEqual(await m.run(good({ turn: 'x2' })), { text: 'hi', model: 'm' });
  assert.strictEqual(m.starts.length, 0);
});

test('hub/agent_turn: the module gets only its listed tools, named for the module, each run as the turn\'s agent', async () => {
  let seen = null;
  const m = manager({ runTurn: async (a) => { seen = a; return { text: 'k', model: 'm' }; } });
  await m.run(good({ tools: ['lookup'], history: [{ role: 'user', text: 'a' }], images: [{ mime: 'image/png', data: png }] }));
  assert.deepStrictEqual(seen.tools.map(t => t.name), ['door__lookup']);
  assert.strictEqual(seen.system, 'You are the door.');
  assert.strictEqual(seen.message, 'Hello');
  assert.deepStrictEqual(seen.history, [{ role: 'user', text: 'a' }]);
  assert.strictEqual(seen.images[0].mime, 'image/png');
  assert.strictEqual(seen.agent, 'sam');
});

test('hub/agent_turn: maxConcurrent answers busy at once; perMinute answers rate_limited; both have defaults and caps', async () => {
  const m = manager();
  const a = m.run(good({ turn: 'a' })), b = m.run(good({ turn: 'b' })); await tick();
  assert.strictEqual(m.turns.runningCount('door'), 2, 'default maxConcurrent is 2');
  assert.strictEqual(await code(m.run(good({ turn: 'c' }))), '-32000:busy');
  assert.match(await code(m.run(good({ turn: 'a' }))), /^-32602:.*already running/);
  m.gates.forEach(g => g.r()); await Promise.all([a, b]);
  assert.strictEqual(m.turns.runningCount('door'), 0);
  const other = m.run(good({ turn: 'c' }), {}, 'other-module'); await tick();   // limits are per module: another module has its own room
  assert.strictEqual(m.turns.runningCount('other-module'), 1);
  m.gates[m.gates.length - 1].r(); await other;
  // the cap: a manifest asking for 9 at once gets 4; a larger perMinute is capped at 60
  assert.deepStrictEqual(modTurns.limitsOf({ tools: [], maxConcurrent: 9, perMinute: 500 }), { tools: [], maxConcurrent: 4, perMinute: 60 });
  assert.deepStrictEqual(modTurns.limitsOf({ tools: ['a'] }), { tools: ['a'], maxConcurrent: 2, perMinute: 30 });
  const m4 = manager({ limits: { maxConcurrent: 9 } });
  const runs = ['1', '2', '3', '4'].map(n => m4.run(good({ turn: `r${n}` }))); await tick();
  assert.strictEqual(m4.turns.runningCount('door'), 4);
  assert.strictEqual(await code(m4.run(good({ turn: 'r5' }))), '-32000:busy');
  m4.gates.forEach(g => g.r()); await Promise.all(runs);
  // per minute
  const q = manager({ runTurn: async () => ({ text: 'k', model: 'm' }), limits: { perMinute: 3 } });
  for (let i = 0; i < 3; i++) assert.strictEqual(await code(q.run(good({ turn: `q${i}` }))), 'ok');
  assert.strictEqual(await code(q.run(good({ turn: 'q9' }))), '-32000:rate_limited');
  q.advance(61000);
  assert.strictEqual(await code(q.run(good({ turn: 'q10' }))), 'ok', 'a minute later it runs again');
  const d = manager({ runTurn: async () => ({ text: 'k', model: 'm' }) });
  for (let i = 0; i < 30; i++) assert.strictEqual(await code(d.run(good({ turn: `d${i}` }))), 'ok');
  assert.strictEqual(await code(d.run(good({ turn: 'd30' }))), '-32000:rate_limited', 'default perMinute is 30');
});

test('hub/agent_turn: deltas reach the module as notifications carrying its own turn id', async () => {
  const m = manager();
  const r = m.run(good({ turn: 'my-turn-7' })); await tick();
  assert.deepStrictEqual(m.notes, [
    { id: 'door', method: 'notifications/hub/agent_turn_delta', params: { turn: 'my-turn-7', text: 'he' } },
    { id: 'door', method: 'notifications/hub/agent_turn_delta', params: { turn: 'my-turn-7', text: 'llo' } },
  ]);
  m.gates[0].r();
  assert.deepStrictEqual(await r, { text: 'hello', model: 'm/x' });
});

test('hub/agent_turn_cancel aborts the turn\'s signal and the module hears cancelled; others are untouched', async () => {
  let sig = null;
  const m = manager({ runTurn: async (a) => { sig = a.signal; await new Promise(r => a.signal.addEventListener('abort', r, { once: true })); throw new Error('stopped'); } });
  const r = m.run(good({ turn: 'c1' })); await tick();
  assert.strictEqual(sig.aborted, false);
  assert.deepStrictEqual(m.turns.cancel('someone-else', { turn: 'c1' }), { cancelled: false }, 'another module cannot cancel it');
  assert.deepStrictEqual(m.turns.cancel('door', { turn: 'nope' }), { cancelled: false });
  assert.deepStrictEqual(m.turns.cancel('door', { turn: 'c1' }), { cancelled: true });
  assert.strictEqual(sig.aborted, true);
  assert.strictEqual(await code(r), '-32000:cancelled');
  for (const badParams of [null, {}, { turn: 5 }, { turn: 'a b' }, { turn: 'a', extra: 1 }]) assert.throws(() => m.turns.cancel('door', badParams), (e) => e.code === -32602);
});

test('hub/agent_turn: a turn past its timeoutSec is stopped and the module hears timeout', async () => {
  const m = manager({ runTurn: async (a) => { await new Promise(r => a.signal.addEventListener('abort', r, { once: true })); return { text: 'late', model: 'm' }; } });
  const r = m.run(good({ turn: 'slow', timeoutSec: 20 })); await tick();
  assert.strictEqual(m.timers[0].ms, 20000);
  m.timers[0].fn();
  assert.strictEqual(await code(r), '-32000:timeout');
  assert.strictEqual(m.timers[0].cleared, true);
  const u = manager({ runTurn: async () => { throw Object.assign(new Error('x'), { code: 'unsupported_route' }); } });
  assert.strictEqual(await code(u.run(good())), '-32000:unsupported_route');
  const f = manager({ runTurn: async () => { throw new Error('secret detail from the provider'); } });
  assert.strictEqual(await code(f.run(good())), '-32000:The turn failed.', 'an unexpected failure is a plain message, never the raw error');
});

test('a module whose process ends loses its running turns', async () => {
  let sig = null;
  const m = manager({ runTurn: async (a) => { sig = a.signal; await new Promise(r => a.signal.addEventListener('abort', r, { once: true })); return { text: 'x', model: 'm' }; } });
  const r = m.run(good({ turn: 'gone' })); await tick();
  m.turns.dropModule('door');
  assert.strictEqual(sig.aborted, true);
  assert.strictEqual(await code(r), '-32000:cancelled');
});

// ── the hub's side of the module connection (fake server process) ──

function rig(o = {}) {
  const dir = tmp('mt-conn-');
  const all = []; const runs = [];
  class FakeClient extends EventEmitter {
    constructor(command, args, opts) { super(); this.opts = opts; this.calls = []; this.responses = []; this.errors = []; this.notes = []; all.push(this); }
    async connect() {}
    async listTools() { return [{ name: 'lookup', description: 'Look a name up', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } }, { name: 'save_note', inputSchema: { type: 'object', properties: {} } }, { name: 'open_door', inputSchema: { type: 'object', properties: {} } }, { name: 'peek', inputSchema: { type: 'object', properties: {} } }]; }
    async disconnect() {}
    async callTool(name, args) { this.calls.push({ name, args }); return { content: [{ type: 'text', text: `did ${name}` }] }; }
    respond(id, result) { this.responses.push({ id, result }); }
    respondError(id, c, message) { this.errors.push({ id, code: c, message }); }
    notify(method, params) { this.notes.push({ method, params }); }
  }
  const cx = createConnectors({
    file: path.join(dir, 'connectors.json'), keyFile: path.join(dir, '.auth-key'), McpClient: FakeClient, log: () => {}, unlockTtlMs: 0,
    baseEnv: { PATH: process.env.PATH }, leadNames: () => ['owner'],
    runModuleTurn: o.runModuleTurn || (async (a) => { runs.push(a); a.onDelta('piece'); return { text: 'done', model: 'm/x' }; }),
    getVoice: () => { throw new Error('no voice here'); }, getSetting: () => ({}),
  });
  const up = (extra = {}) => cx.upsert({ id: 'door', label: 'Door', kind: 'mcp', command: process.execPath, args: ['x'], module: 'door', enabled: true, callerIdentity: true, tools: { lookup: { cls: 'hub' }, save_note: { cls: 'hub' }, open_door: { cls: 'send' }, peek: { cls: 'read' } }, agents: ['sam'], ...extra }, { byModule: true });
  const ask = async (cl, method, params, id = cl.responses.length + cl.errors.length + 1) => { cl.emit('request', { id, method, params }); await tick(); return cl.errors.find(e => e.id === id) || cl.responses.find(x => x.id === id); };
  const start = async () => { await cx.request('door', 'ping', {}).catch(() => {}); return all[all.length - 1]; };
  return { cx, dir, all, runs, up, ask, start, done: () => { cx.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('hub: a module that declared agentTurns gets its turn run; deltas go to ITS server as notifications; limits are normalised', async () => {
  const r = rig();
  try {
    r.up({ agentTurns: { tools: ['lookup', 'save_note'], maxConcurrent: 9, perMinute: 500 } });
    const saved = JSON.parse(fs.readFileSync(path.join(r.dir, 'connectors.json'), 'utf8')).connectors.find(c => c.id === 'door');
    assert.deepStrictEqual(saved.agentTurns, { tools: ['lookup', 'save_note'], maxConcurrent: 4, perMinute: 60 }, 'asked 9 and 500: capped at 4 and 60');
    const cl = await r.start();
    const out = await r.ask(cl, 'hub/agent_turn', good({ tools: ['lookup'], turn: 'abc' }));
    assert.deepStrictEqual(out.result, { text: 'done', model: 'm/x' });
    assert.deepStrictEqual(cl.notes, [{ method: 'notifications/hub/agent_turn_delta', params: { turn: 'abc', text: 'piece' } }]);
    assert.deepStrictEqual(r.runs[0].tools.map(t => t.name), ['door__lookup']);
    assert.strictEqual(r.runs[0].tools[0].description, 'Look a name up');
    // the module's tool is called through the connector with the hub's capability and the turn's own id (__turn = the module's `turn` param)
    const text = await r.runs[0].tools[0].handler({ name: 'x' });
    assert.strictEqual(text, 'did lookup');
    assert.strictEqual(cl.calls[0].args.__turn, 'abc');
    assert.match(cl.calls[0].args.__hub, /^[0-9a-f]{64}$/, 'a hub call');
    assert.strictEqual(cl.calls[0].args.name, 'x');
    // anything the model wrote as __turn, __hub or __agent is dropped; the hub's own values stand
    await r.runs[0].tools[0].handler({ __turn: 'other-turn', __hub: 'forged', __agent: 'owner', name: 'y' });
    assert.strictEqual(cl.calls[1].args.__turn, 'abc');
    assert.notStrictEqual(cl.calls[1].args.__hub, 'forged');
    assert.match(cl.calls[1].args.__hub, /^[0-9a-f]{64}$/);
    assert.strictEqual(cl.calls[1].args.__agent, undefined);
    assert.strictEqual(cl.calls[1].args.name, 'y');
  } finally { r.done(); }
});

test('hub: a turn tool is a hub-class tool: absent from every agent\'s tool list, and a call to it by an agent never carries the capability or a turn', async () => {
  const r = rig();
  try {
    r.up({ agentTurns: { tools: ['lookup'] }, agents: ['sam', 'kim'] });
    const cl = await r.start();
    for (const agent of ['sam', 'kim']) {
      const names = (await r.cx.toolSpecsFor(agent)).map(t => t.name);
      assert.ok(names.includes('door__peek'), 'an ordinary tool is listed');
      assert.ok(!names.includes('door__lookup') && !names.includes('door__save_note'), `${agent}: hub tools are not in the list`);
    }
    // an agent's own call by name (even with a forged turn) is an agent call: no __hub, no __turn from the hub
    await r.cx.callTool('door', 'lookup', { __turn: 'abc', __hub: 'x'.repeat(64) }, { agent: 'sam' });
    assert.strictEqual(cl.calls[0].args.__turn, undefined, 'a call outside a module turn never carries __turn');
    assert.strictEqual(cl.calls[0].args.__hub, undefined);
    assert.strictEqual(cl.calls[0].args.__agent, 'sam');
    // a hub call without a turn carries none either
    await r.cx.callTool('door', 'lookup', { __turn: 'abc' }, { hub: true });
    assert.strictEqual(cl.calls[1].args.__turn, undefined);
    assert.match(cl.calls[1].args.__hub, /^[0-9a-f]{64}$/);
  } finally { r.done(); }
});

test('hub: only a hub-class tool can be offered to a turn', async () => {
  const r = rig();
  try {
    r.up({ agentTurns: { tools: ['lookup', 'peek'] } });
    const cl = await r.start();
    const e = await r.ask(cl, 'hub/agent_turn', good({ tools: ['peek'], turn: 'rd' }));
    assert.strictEqual(e.code, -32602);
    assert.match(e.message, /not offered by this module|not a hub tool/);
    assert.strictEqual(r.runs.length, 0);
  } finally { r.done(); }
});

test('hub: the turn refuses an ungranted agent, a tool outside agentTurns.tools, and a tool that is not read or write', async () => {
  const r = rig();
  try {
    r.up({ agentTurns: { tools: ['lookup', 'save_note'] } });
    const cl = await r.start();
    assert.strictEqual((await r.ask(cl, 'hub/agent_turn', good({ agent: 'mallory' }))).message, 'not_granted');
    assert.strictEqual((await r.ask(cl, 'hub/agent_turn', good({ agent: 'owner', turn: 'lead1' }))).result.text, 'done', 'a lead counts as granted');
    const e = await r.ask(cl, 'hub/agent_turn', good({ tools: ['open_door'], turn: 'x1' }));
    assert.strictEqual(e.code, -32602);
    assert.match(e.message, /not one this module may offer/);
    assert.strictEqual(r.runs.length, 1);
    // a switched-off module is not served
    r.cx.upsert({ id: 'door', enabled: false }, { byModule: true });
    assert.match((await r.ask(cl, 'hub/agent_turn', good({ turn: 'x2' }))).message, /switched off|no longer/);
  } finally { r.done(); }
});

test('hub: an agent whose access is taken away mid-turn gets no tool call from it', async () => {
  const r = rig();
  try {
    r.up({ agentTurns: { tools: ['lookup'] } });
    const cl = await r.start();
    await r.ask(cl, 'hub/agent_turn', good({ tools: ['lookup'], turn: 'p1' }));
    const t = r.runs[0].tools[0];
    r.cx.upsert({ id: 'door', agents: [] }, { byModule: true });
    assert.match(await t.handler({}), /not available/);
    assert.strictEqual(cl.calls.length, 0);
  } finally { r.done(); }
});

test('hub: a module WITHOUT agentTurns gets Method not found for hub/agent_turn and hub/agent_turn_cancel (and without voice, hub/voice)', async () => {
  const r = rig();
  try {
    r.up();
    const cl = await r.start();
    for (const m of ['hub/agent_turn', 'hub/agent_turn_cancel', 'hub/voice']) {
      const e = await r.ask(cl, m, good());
      assert.deepStrictEqual([e.code, e.message], [-32601, 'Method not found.'], m);
    }
    assert.strictEqual(r.runs.length, 0);
    // the flag is set only by the module system, never by an edit on the Connectors page
    assert.throws(() => r.cx.upsert({ id: 'door', agentTurns: { tools: [] } }), /belongs to the Door module/);
    assert.throws(() => r.cx.upsert({ id: 'door', voice: true }), /belongs to the Door module/);
    // a non-module connector cannot carry it
    r.cx.upsert({ id: 'plain', label: 'Plain', kind: 'mcp', command: 'x', agentTurns: { tools: ['a'] }, voice: true });
    const plain = JSON.parse(fs.readFileSync(path.join(r.dir, 'connectors.json'), 'utf8')).connectors.find(c => c.id === 'plain');
    assert.strictEqual(plain.agentTurns, null);
    assert.strictEqual(plain.voice, false);
  } finally { r.done(); }
});

test('hub: hub/agent_turn_cancel from the module stops its running turn; a stopped module ends its turns', async () => {
  let sig = null;
  const r = rig({ runModuleTurn: async (a) => { sig = a.signal; await new Promise(res => a.signal.addEventListener('abort', res, { once: true })); throw new Error('x'); } });
  try {
    r.up({ agentTurns: { tools: [] } });
    const cl = await r.start();
    cl.emit('request', { id: 50, method: 'hub/agent_turn', params: good({ turn: 'long' }) }); await tick();
    assert.strictEqual(sig.aborted, false);
    const c = await r.ask(cl, 'hub/agent_turn_cancel', { turn: 'long' }, 51);
    assert.deepStrictEqual(c.result, { cancelled: true });
    await tick();
    assert.strictEqual(cl.errors.find(e => e.id === 50).message, 'cancelled');
    // a second turn; stopping the connector ends it
    cl.emit('request', { id: 52, method: 'hub/agent_turn', params: good({ turn: 'again' }) }); await tick();
    r.cx.stop('door'); await tick();
    assert.strictEqual(sig.aborted, true);
  } finally { r.done(); }
});

// ── the guard (a real child process) ──

const SERVER = `
let buf = ''; const got = {};
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } });
    else if (m.method === 'tools/list') out({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }] } });
    else if (m.method === 'tools/call') {
      out({ jsonrpc: '2.0', id: 'hub-turn-1', method: 'hub/agent_turn', params: { agent: 'sam', system: 's', message: 'm', turn: 't' } });
      out({ jsonrpc: '2.0', id: 'hub-turn-2', method: 'hub/agent_turn_cancel', params: { turn: 't' } });
      out({ jsonrpc: '2.0', id: 'hub-voice-1', method: 'hub/voice', params: { op: 'speak', text: 'hi' } });
      out({ jsonrpc: '2.0', id: 'hub-other-1', method: 'hub/other', params: {} });
      setTimeout(() => out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(got) }] } }), 400);
    } else if (m.method) got.note = m.method;
    else if (m.id && String(m.id).startsWith('hub-')) got[m.id] = m.error || m.result;
  }
});
`;
async function guardRun(extra, fn, serverSource = SERVER) {
  const dir = tmp('mt-guard-'); const root = path.join(dir, 'root'); const md = path.join(root, 'door');
  fs.mkdirSync(md, { recursive: true });
  const man = { id: 'door', name: 'Door', category: 'Test', summary: 'A test module.', risk: 'read', server: { type: 'mcp-stdio', script: 'server.js' }, tools: { lookup: 'read' }, ...extra };
  assert.deepStrictEqual(manifestLib.validateManifest(man, 'door').problems, [], 'the test manifest is valid');
  fs.writeFileSync(path.join(md, 'module.json'), JSON.stringify(man));
  fs.writeFileSync(path.join(md, 'setup.json'), JSON.stringify({ steps: [{ id: 'done', type: 'finish', title: 'Finish' }] }));
  fs.writeFileSync(path.join(md, 'server.js'), serverSource);
  const g = spawn(process.execPath, [path.join(ISO.lib, 'modules', 'mcp-guard.js'), 'door', '--root', root, '--data', path.join(dir, 'modules'), '--state', path.join(dir, 'modules.json'), '--connectors', path.join(dir, 'connectors.json')],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, MYMAESTRO_HUB_SECRET: 'cd'.repeat(32) } });
  const out = []; let buf = '';
  g.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { out.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const send = (m) => g.stdin.write(JSON.stringify(m) + '\n');
  const until = async (f) => { for (let i = 0; i < 120; i++) { if (f()) return true; await new Promise(res => setTimeout(res, 50)); } return false; };
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    await fn({ out, send, until });
  } finally { g.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('guard: hub/agent_turn and hub/agent_turn_cancel go up only for a manifest with agentTurns; hub/voice only with voice:true', async () => {
  for (const [label, extra, up, voice] of [['neither', {}, false, false], ['agentTurns', { tools: { lookup: 'read', turn_only: 'hub' }, agentTurns: { tools: ['turn_only'] } }, true, false], ['voice', { voice: true }, false, true], ['both', { agentTurns: { tools: [] }, voice: true }, true, true]]) {
    await guardRun(extra, async ({ out, send, until }) => {
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lookup', arguments: {} } });
      assert.ok(await until(() => out.some(m => m.id === 2)), `finished (${label})`);
      const got = JSON.parse(out.find(m => m.id === 2).result.content[0].text);
      assert.strictEqual(out.some(m => m.id === 'hub-turn-1' && m.method === 'hub/agent_turn'), up, `${label}: agent_turn passed up`);
      assert.strictEqual(out.some(m => m.id === 'hub-turn-2' && m.method === 'hub/agent_turn_cancel'), up, `${label}: cancel passed up`);
      assert.strictEqual(out.some(m => m.id === 'hub-voice-1' && m.method === 'hub/voice'), voice, `${label}: voice passed up`);
      assert.strictEqual(out.some(m => m.id === 'hub-other-1'), false, 'anything else is never passed up');
      if (!up) assert.deepStrictEqual([got['hub-turn-1'], got['hub-turn-2']], [{ code: -32601, message: 'Method not found.' }, { code: -32601, message: 'Method not found.' }], `${label}: method not found`);
      if (!voice) assert.deepStrictEqual(got['hub-voice-1'], { code: -32601, message: 'Method not found.' });
      assert.deepStrictEqual(got['hub-other-1'], { code: -32601, message: 'Method not found.' });
    });
  }
});

// A server whose tools answer with the arguments they received.
const ECHO_SERVER = `
let buf = '';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } });
    else if (m.method === 'tools/list') out({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }, { name: 'peek', inputSchema: { type: 'object', properties: {} } }] } });
    else if (m.method === 'tools/call') out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(m.params.arguments) }] } });
  }
});
`;
test('guard: a hub tool answers only a call with the hub capability; __turn is forwarded only on such a call', async () => {
  const SECRET = 'cd'.repeat(32);
  await guardRun({ tools: { lookup: 'hub', peek: 'read' }, agentTurns: { tools: ['lookup'] } }, async ({ out, send, until }) => {
    const call = async (id, name, args) => { send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }); assert.ok(await until(() => out.some(m => m.id === id)), `answer ${id}`); return out.find(m => m.id === id).result; };
    // the hub's own call: the turn id reaches the server, the capability does not
    const ok = await call(10, 'lookup', { __hub: SECRET, __turn: 'turn-1', name: 'x' });
    assert.ok(!ok.isError);
    assert.deepStrictEqual(JSON.parse(ok.content[0].text), { name: 'x', __turn: 'turn-1' });
    // a turn id that is not a plain id is dropped
    assert.deepStrictEqual(JSON.parse((await call(11, 'lookup', { __hub: SECRET, __turn: 'a b/c' })).content[0].text), {});
    // an agent's call to the hub tool by name is refused, whatever it writes
    const refused = await call(12, 'lookup', { __turn: 'turn-1', __hub: 'ab'.repeat(32) });
    assert.strictEqual(refused.isError, true);
    assert.match(refused.content[0].text, /only for the hub's own calls/);
    // an ordinary tool never passes a model-written __turn on (nor a __turn with a wrong capability)
    assert.deepStrictEqual(JSON.parse((await call(13, 'peek', { __turn: 'turn-1', q: 1 })).content[0].text), { q: 1 });
    assert.deepStrictEqual(JSON.parse((await call(14, 'peek', { __turn: 'turn-1', __hub: 'ab'.repeat(32), q: 2 })).content[0].text), { q: 2 });
    // the list the hub receives has the hub tool in it (the hub keeps it out of every agent's list)
    send({ jsonrpc: '2.0', id: 15, method: 'tools/list', params: {} });
    assert.ok(await until(() => out.some(m => m.id === 15)));
    assert.deepStrictEqual(out.find(m => m.id === 15).result.tools.map(t => t.name).sort(), ['lookup', 'peek']);
  }, ECHO_SERVER);
});

test('guard: the hub\'s delta notification reaches the module\'s server', async () => {
  await guardRun({ agentTurns: { tools: [] } }, async ({ out, send, until }) => {
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lookup', arguments: {} } });
    send({ jsonrpc: '2.0', method: 'notifications/hub/agent_turn_delta', params: { turn: 't', text: 'hi' } });
    assert.ok(await until(() => out.some(m => m.id === 2)));
    assert.strictEqual(JSON.parse(out.find(m => m.id === 2).result.content[0].text).note, 'notifications/hub/agent_turn_delta');
  });
});

// ── the restricted turn: the generic role, the virtual, the tools, the prompt, the route ──

function newTurn(over = {}) {
  const calls = [];
  const v = tw.createVirtual({
    parent: 'sam', model: over.model || 'ollama/test-model', toolScope: 'none', kind: 'module-turn',
    moduleTurn: { moduleId: 'door', system: over.system || 'You are the door.', history: over.history || [], tools: over.tools || [{ name: 'door__lookup', description: 'Look a name up', parameters: { type: 'object', properties: { name: { type: 'string' } } }, handler: async (a) => { calls.push(a); return 'found it'; } }] },
  });
  v.moduleTurn.images = over.images || [];
  return { v, calls };
}
const fakeRes = () => { const r = { status: 0, headers: null, chunks: [], writableEnded: false, destroyed: false, writeHead(s, h) { r.status = s; r.headers = h; }, write(c) { r.chunks.push(String(c)); return true; }, end(c) { if (c) r.chunks.push(String(c)); r.writableEnded = true; }, on() {}, once() {}, removeListener() {} }; return r; };
const text = (r) => r.chunks.join('');

test('module-turn virtual: ids are mt-…, the role denies every decided class, and its tools are the only ones classified as allowed', () => {
  const { v } = newTurn();
  assert.match(v.id, /^mt-sam-/);
  assert.strictEqual(tw.isModuleTurn(v.id), true);
  assert.strictEqual(tw.isModuleTurn('tw-sam-1-abcd'), false);
  assert.strictEqual(tw.isModuleTurn('sam'), false);
  assert.strictEqual(tw.workerContext(v), 'You are the door.', 'the context is exactly the module\'s text');
  const worker = tw.createVirtual({ parent: 'sam', model: 'ollama/x' });
  assert.match(worker.id, /^tw-/);
  assert.strictEqual(worker.moduleTurn, undefined);
  assert.strictEqual(tw.isModuleTurn(worker.id), false);
  const agent = { name: v.id, category: 'worker', moduleTurn: true, lead: true, policy: { overrides: { read_outside: 'allow', web: 'allow', send: 'allow' } } };
  const pol = toolPolicy.policyFor(agent);
  assert.strictEqual(pol.role, 'module-turn');
  assert.deepStrictEqual(Object.values(pol.rules).filter(x => x !== 'deny'), [], 'every decided class is denied, whatever the record says');
  for (const [tool, input] of [['Bash', { command: 'ls' }], ['WebFetch', { url: 'https://example.com' }], ['Write', { file_path: '/etc/x' }], ['Read', { file_path: '/etc/hosts' }], ['mcp__agent-hub__consult_agent', {}]]) {
    const d = toolPolicy.decide({ agent, tool, input });
    assert.ok(d.decision === 'deny' || d.cls === 'read' || d.cls === 'delegate' || d.cls === 'write_inside', `${tool}: ${d.decision} ${d.cls}`);
  }
  assert.strictEqual(toolPolicy.decide({ agent, tool: 'Bash', input: { command: 'curl -X POST https://example.com -d x' } }).decision, 'deny');
  assert.strictEqual(toolPolicy.decide({ agent, tool: 'WebFetch', input: { url: 'https://example.com' } }).decision, 'deny');
  assert.strictEqual(toolPolicy.decide({ agent, tool: 'Read', input: { file_path: '/etc/hosts' } }).decision, 'deny');
  // the module's own tool passes; the same name for any other agent is not special; another name of the same module is not either
  assert.strictEqual(toolPolicy.decide({ agent: { ...agent, name: v.id }, tool: 'door__lookup', input: {} }).decision, 'allow');
  assert.strictEqual(toolPolicy.classifyTool({ tool: 'door__lookup', input: {}, agentName: 'sam' }).cls === 'read', false, 'for a real agent the classifier does not answer');
  assert.notStrictEqual(toolPolicy.classifyTool({ tool: 'door__other', input: {}, agentName: v.id }).cls, 'read');
  tw.releaseVirtual(v.id); tw.releaseVirtual(worker.id);
  assert.notStrictEqual(toolPolicy.classifyTool({ tool: 'door__lookup', input: {}, agentName: v.id }).cls, 'read', 'after the turn the name is not special any more');
});

test('a module turn keeps its own limits after the agent client isolation is merged in (no user settings, skills or built-ins come back)', () => {
  const iso = require('../lib/client-isolation');
  const base = { systemPrompt: { type: 'preset', preset: 'claude_code' }, tools: { type: 'preset' }, mcpServers: { 'agent-hub': 'HUB', hub: 'HANDS' }, settings: { a: 1 } };
  const args = { allow: ['door__lookup'], systemText: 'SYS' };
  for (const isolation of [iso.isolationFor({}), iso.isolationFor({ boxed: true })]) {
    const o = sdkChat.clientOptionsFor(sdkChat.moduleSdkOverrides(base, args), isolation, args);
    assert.deepStrictEqual(o.settingSources, [], 'no settings files');
    assert.deepStrictEqual(o.tools, [], 'no client built-ins');
    assert.deepStrictEqual(o.plugins, [], 'no plugins');
    assert.strictEqual(o.strictMcpConfig, true);
    assert.deepStrictEqual(Object.keys(o.mcpServers), ['agent-hub']);
    assert.deepStrictEqual(o.allowedTools, ['mcp__agent-hub__door__lookup']);
    assert.strictEqual(o.systemPrompt, 'SYS');
  }
  // an ordinary turn still gets the isolation as before
  const plain = sdkChat.clientOptionsFor(base, iso.isolationFor({}), null);
  assert.deepStrictEqual(plain.settingSources, iso.isolationFor({}).settingSources);
});

test('module turn: only the listed tools are in the tool list AND the handlers (no built-ins, hands, hub, connector or skill tools)', async () => {
  const { v, calls } = newTurn();
  const { openaiTools, handlers } = await sdkChat.__moduleTurn.buildAllTools(v.id, fakeRes(), 0, false, null, null, null);
  assert.deepStrictEqual(openaiTools.map(t => t.function.name), ['door__lookup']);
  assert.deepStrictEqual([...handlers.keys()], ['door__lookup']);
  for (const name of ['Bash', 'Read', 'Write', 'WebFetch', 'recall', 'consult_agent', 'spawn_workers', 'run_job', 'write_memory', 'request_tools', 'list_agents']) assert.ok(!handlers.has(name), name);
  assert.strictEqual(await handlers.get('door__lookup')({ name: 'x' }), 'found it');
  assert.deepStrictEqual(calls, [{ name: 'x' }]);
  v.moduleTurn.stopped = true;
  assert.match(await handlers.get('door__lookup')({}), /stopped/, 'after Stop its tools refuse');
  tw.releaseVirtual(v.id);
  // the Claude-client route gets a server with the same single tool
  const made = [];
  const sdk = { tool: (n, d, shape, fn, extra) => ({ name: n, description: d, fn, extra }), createSdkMcpServer: (o) => { made.push(o); return o; } };
  const t2 = newTurn();
  await sdkChat.__moduleTurn.buildHubMcpServer(t2.v.id, fakeRes(), sdk, {});
  assert.deepStrictEqual(made[0].tools.map(t => t.name), ['door__lookup']);
  assert.strictEqual(made[0].name, 'agent-hub');
  const o = sdkChat.moduleSdkOverrides({ systemPrompt: { type: 'preset', preset: 'claude_code', append: 'AGENT' }, tools: { type: 'preset' }, allowedTools: ['Bash(*)'], disallowedTools: ['x'], mcpServers: { 'agent-hub': 'HUB', hub: 'HANDS', other: 'O' }, hooks: { PreToolUse: [1] }, plugins: [1] }, { allow: ['door__lookup'], systemText: 'SYS' });
  assert.deepStrictEqual([o.tools, o.allowedTools, o.disallowedTools, Object.keys(o.mcpServers), o.settingSources, o.strictMcpConfig, o.plugins, o.systemPrompt], [[], ['mcp__agent-hub__door__lookup'], [], ['agent-hub'], [], true, [], 'SYS']);
  assert.deepStrictEqual(o.hooks, { PreToolUse: [1] }, 'the policy hook stays');
  assert.match(sdkChat.moduleTurnHistoryBlock({ moduleTurn: { history: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }] } }), /User: hi\nYou: yo/);
  assert.strictEqual(sdkChat.moduleTurnHistoryBlock({ moduleTurn: { history: [] } }), '');
  tw.releaseVirtual(t2.v.id);
});

test('module turn: the model sees exactly the given system text plus the time-zone policy, the history as prior turns, the tool, and nothing is written under the agent\'s name', async () => {
  const { v, calls } = newTurn({ system: 'SYSTEM TEXT ONLY', history: [{ role: 'user', text: 'earlier question' }, { role: 'assistant', text: 'earlier answer' }], images: [`data:image/png;base64,${png}`] });
  modelCalls.length = 0;
  script = [callTool('c1', 'door__lookup', { name: 'bob' }), say('final ')];
  const before = fs.existsSync(path.join(ISO.data, 'conversations')) ? fs.readdirSync(path.join(ISO.data, 'conversations')) : [];
  const res = fakeRes();
  await sdkChat.handleChatStream({ agent: v.id, message: 'Who is there?', ephemeral: true, module_token: v.token }, res, { service: true });
  assert.strictEqual(modelCalls.length, 2, 'one call, the tool, one more call');
  const first = modelCalls[0];
  assert.strictEqual(first.system, 'SYSTEM TEXT ONLY' + timeZoneLib.policyText(), 'the whole prompt: the module\'s text and the time-zone policy');
  assert.ok(!/REGULATORY|QUERY PERSISTENCE|Temporary worker|Records|memory/i.test(first.system), 'none of the hub\'s usual sections');
  assert.deepStrictEqual(first.tools.map(t => t.function.name), ['door__lookup']);
  assert.strictEqual(first.messages[0].role, 'user'); assert.match(String(first.messages[0].content), /earlier question/);
  assert.strictEqual(first.messages[1].role, 'assistant'); assert.match(String(first.messages[1].content), /earlier answer/);
  const last = first.messages[first.messages.length - 1];
  assert.strictEqual(last.role, 'user');
  assert.ok(Array.isArray(last.content) && last.content.some(p => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')), 'the picture goes to the model as image content');
  assert.ok(JSON.stringify(last.content).includes('Who is there?'));
  assert.ok(!JSON.stringify(last.content).includes('[Task from agent') && !JSON.stringify(last.content).includes('[Image:'), 'the message is used as given');
  assert.deepStrictEqual(calls, [{ name: 'bob' }], 'the tool ran through its handler');
  assert.ok(modelCalls[1].messages.some(m => m.role === 'tool' && /found it/.test(String(m.content))), 'its result went back to the model');
  assert.match(text(res), /final /);
  assert.deepStrictEqual(fs.existsSync(path.join(ISO.data, 'conversations')) ? fs.readdirSync(path.join(ISO.data, 'conversations')) : [], before, 'no chat log was written');
  assert.ok(!fs.existsSync(path.join(ISO.data, 'conversations', 'sam.jsonl')) && !fs.existsSync(path.join(ISO.data, 'conversations', `${v.id}.jsonl`)));
  assert.ok(!fs.existsSync(path.join(ISO.data, 'uploads')) || fs.readdirSync(path.join(ISO.data, 'uploads')).length === 0, 'the picture was not saved to disk');
  tw.releaseVirtual(v.id);
});

test('module turn: the chat route refuses it to every caller except the hub\'s own loopback call with the turn\'s secret', async () => {
  const { v } = newTurn();
  const attempt = async (body, ctx) => { const res = fakeRes(); await sdkChat.handleChatStream(body, res, ctx); return res; };
  modelCalls.length = 0; script = [];
  for (const [body, ctx] of [
    [{ agent: v.id, message: 'hi' }, { userId: 'u1', service: false }],                                                // a signed-in browser
    [{ agent: v.id, message: 'hi' }, { service: true }],                                                              // the hub, without the secret
    [{ agent: v.id, message: 'hi', module_token: 'nope' }, { service: true }],                                         // the wrong secret
    [{ agent: v.id, message: 'hi', module_token: v.token }, { userId: 'u1', service: false }],                        // the secret, but not the service identity
    [{ agent: v.id, message: 'hi', module_token: v.token }, undefined],
  ]) {
    const r = await attempt(body, ctx);
    assert.strictEqual(r.status, 403, JSON.stringify(ctx));
  }
  assert.strictEqual(modelCalls.length, 0, 'no model call was made');
  const pic = await attempt({ agent: v.id, message: 'hi', module_token: v.token, images: [`data:image/png;base64,${png}`] }, { service: true });
  assert.strictEqual(pic.status, 400, 'a picture in the request is refused: they come from the registry only');
  // once the turn is over its name is gone: the route no longer knows it
  tw.releaseVirtual(v.id);
  const gone = await attempt({ agent: v.id, message: 'hi', module_token: v.token }, { service: true });
  assert.strictEqual(gone.status, 404);
  assert.strictEqual(modelCalls.length, 0);
});

test('module turn: a Codex model is refused with unsupported_route (the route and runModuleTurn)', async () => {
  const { v } = newTurn({ model: 'codex-cli/gpt-test' });
  const res = fakeRes();
  await sdkChat.handleChatStream({ agent: v.id, message: 'hi', module_token: v.token }, res, { service: true });
  assert.strictEqual(res.status, 400);
  assert.match(text(res), /unsupported_route/);
  tw.releaseVirtual(v.id);
  // runModuleTurn itself: an unknown agent is not granted; a turn cancelled before it began never starts
  await assert.rejects(sdkChat.runModuleTurn({ moduleId: 'door', agent: 'nobody-here', system: 's', message: 'm', tools: [], signal: new AbortController().signal }), (e) => e.message === 'not_granted');
  const ac = new AbortController(); ac.abort();
  await assert.rejects(sdkChat.runModuleTurn({ moduleId: 'door', agent: 'kim', system: 's', message: 'm', tools: [], signal: ac.signal }), (e) => e.message === 'cancelled');
  // an agent on a Codex model: refused before anything is created or started
  const before = tw.listVirtual().length;
  await assert.rejects(sdkChat.runModuleTurn({ moduleId: 'door', agent: 'sam', system: 's', message: 'm', tools: [], signal: new AbortController().signal }), (e) => e.message === 'unsupported_route' && e.code === 'unsupported_route');
  assert.strictEqual(tw.listVirtual().length, before, 'no virtual agent was left behind');
  assert.strictEqual(modelCalls.length, 0);
});

test('module turn: Stop reaches the model turn (the same mechanism as Stop on a worker card)', async () => {
  const { v } = newTurn();
  let seenSignal = null;
  sdkChat.__turn.setTestStreamer(async ({ agent, signal }) => { seenSignal = signal; await new Promise(r => signal.addEventListener('abort', r, { once: true })); });
  try {
    const res = fakeRes();
    const run = sdkChat.handleChatStream({ agent: v.id, message: 'long', module_token: v.token, turn_link: sdkChat.__turn.createTurnLink({ workerId: v.id, parentAgent: null, parentTurnId: null }) }, res, { service: true });
    await tick(); await new Promise(r => setTimeout(r, 30));
    assert.ok(seenSignal, 'the turn started');
    assert.strictEqual(seenSignal.aborted, false);
    assert.strictEqual(sdkChat.cancelWorker(v.id, { admin: true }).success, true);
    assert.strictEqual(seenSignal.aborted, true, 'the model call is aborted');
    await run;
  } finally { sdkChat.__turn.setTestStreamer(null); tw.releaseVirtual(v.id); }
});

// ── runModuleTurn end to end: its loopback call reaches the real chat route (a stand-in listener on the hub's port) ──

const http = require('http');
const loopback = http.createServer((req, res) => {
  const svc = req.headers[L('auth').SERVICE_HEADER];
  let raw = '';
  req.on('data', d => { raw += d; });
  req.on('end', () => { sdkChat.handleChatStream(JSON.parse(raw), res, { service: svc === L('auth').SERVICE_TOKEN }).catch(() => { try { res.end(); } catch { /* gone */ } }); });
});
const listening = new Promise((resolve) => loopback.listen(PORT, '127.0.0.1', resolve));
after(() => { loopback.close(); loopback.closeAllConnections(); sdkChat.__turn.setTestStreamer(null); });

test('runModuleTurn: a whole turn through the real route: deltas, the module\'s tool as the agent, the reply and model back, nothing left behind', async () => {
  await listening;
  modelCalls.length = 0;
  script = [callTool('c1', 'door__lookup', { name: 'ann' }), say('Hello ann.')];
  const seen = []; const deltas = [];
  const before = tw.listVirtual().length;
  const out = await sdkChat.runModuleTurn({
    moduleId: 'door', agent: 'kim', system: 'You are the door.', message: 'Who is there?', history: [{ role: 'user', text: 'earlier' }], images: [{ mime: 'image/png', data: png }],
    tools: [{ name: 'door__lookup', description: 'Look up', parameters: { type: 'object', properties: {} }, handler: async (a) => { seen.push(a); return 'ann is known'; } }],
    signal: new AbortController().signal, onDelta: (t) => deltas.push(t),
  });
  assert.deepStrictEqual(out, { text: 'Hello ann.', model: 'ollama/test-model' });
  assert.deepStrictEqual(seen, [{ name: 'ann' }]);
  assert.strictEqual(deltas.join(''), 'Hello ann.');
  assert.strictEqual(modelCalls[0].system, 'You are the door.' + timeZoneLib.policyText());
  assert.deepStrictEqual(modelCalls[0].tools.map(t => t.function.name), ['door__lookup']);
  assert.ok(JSON.stringify(modelCalls[0].messages).includes('Who is there?') && !JSON.stringify(modelCalls[0].messages).includes('[Task from agent'), 'the message is used as given');
  assert.ok(JSON.stringify(modelCalls[0].messages).includes('data:image/png;base64'), 'the picture reached the model');
  assert.strictEqual(tw.listVirtual().length, before, 'the turn\'s virtual agent is gone');
  assert.ok(!fs.existsSync(path.join(ISO.data, 'conversations', 'kim.jsonl')), 'nothing under the agent\'s name');
});

test('runModuleTurn: cancelling stops the model call and rejects with cancelled; the module\'s tools refuse afterwards', async () => {
  await listening;
  let modelSignal = null;
  script = [(options) => { modelSignal = options.signal; return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'partial ' } }] }) + '\n\n')); options.signal.addEventListener('abort', () => { try { c.error(new Error('aborted')); } catch { /* closed */ } }, { once: true }); } })); }];
  const ac = new AbortController();
  const deltas = [];
  const p = sdkChat.runModuleTurn({ moduleId: 'door', agent: 'kim', system: 's', message: 'm', tools: [], signal: ac.signal, onDelta: (t) => deltas.push(t) });
  for (let i = 0; i < 100 && !deltas.length; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepStrictEqual(deltas, ['partial '], 'the first piece streamed');
  ac.abort();
  await assert.rejects(p, (e) => e.message === 'cancelled');
  assert.strictEqual(modelSignal.aborted, true, 'the model call itself was aborted');
  assert.strictEqual(tw.listVirtual({ includeModuleTurns: true }).filter(v => v.kind === 'module-turn').length, 0);   // the module turn is gone, not merely hidden
});

test('runModuleTurn: through createAgentTurns the module hears the reply and the deltas, and cancel stops the real turn', async () => {
  await listening;
  script = [say('Hi there.')];
  const notes = [];
  const turns = modTurns.createAgentTurns({ runTurn: sdkChat.runModuleTurn, notify: (id, method, params) => notes.push({ id, method, params }) });
  const out = await turns.handle('door', good({ agent: 'kim', turn: 'e2e' }), { agentTurns: { tools: [] }, granted: (a) => a === 'kim', toolSpecs: async () => [] });
  assert.deepStrictEqual(out, { text: 'Hi there.', model: 'ollama/test-model' });
  assert.deepStrictEqual(notes, [{ id: 'door', method: 'notifications/hub/agent_turn_delta', params: { turn: 'e2e', text: 'Hi there.' } }]);
  // a Codex agent is refused to the module as unsupported_route
  await assert.rejects(turns.handle('door', good({ agent: 'sam', turn: 'e2e2' }), { agentTurns: { tools: [] }, granted: () => true, toolSpecs: async () => [] }), (e) => e.code === -32000 && e.message === 'unsupported_route');
  // cancel from the module
  script = [(options) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'x' } }] }) + '\n\n')); options.signal.addEventListener('abort', () => { try { c.error(new Error('aborted')); } catch { /* closed */ } }, { once: true }); } }))];
  const run = turns.handle('door', good({ agent: 'kim', turn: 'e2e3' }), { agentTurns: { tools: [] }, granted: () => true, toolSpecs: async () => [] });
  for (let i = 0; i < 100 && turns.runningCount('door') === 0; i++) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 200));
  assert.deepStrictEqual(turns.cancel('door', { turn: 'e2e3' }), { cancelled: true });
  await assert.rejects(run, (e) => e.message === 'cancelled');
});
