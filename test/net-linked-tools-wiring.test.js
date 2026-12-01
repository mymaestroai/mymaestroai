'use strict';
// M2 wiring of the linked-agent tools in lib/sdk-chat.js: where the tools are offered (source), and how an answer from a link is
// written into the agent's chat (appendLinkAnswer, reached through the notice writer of lib/net/link-tools, in a throwaway install).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const ISO = makeIsolatedInstall('linked-tools-wiring-iso-');
// the agents the writer may write for (an answer for any other name is 'gone': never written into another chat)
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(['zz_link_two', 'zz_link_busy', 'zz_link_lead'].map((name) => ({ name, model: 'claude-sdk/default', category: 'primary' }))));
const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');

/** The text of a top-level function in sdk-chat.js, from its header to the next line that is a bare closing brace. */
function fnBody(header) {
  const i = src.indexOf(header);
  assert.ok(i >= 0, `${header} exists`);
  const end = src.indexOf('\n}\n', i);
  assert.ok(end > i);
  return src.slice(i, end + 3);
}

test('source: both tool routes add the two tools only behind linkedToolsOffered', () => {
  const lines = src.split('\n').filter((l) => /linkedToolsLib\.TOOLS\.map/.test(l));
  assert.equal(lines.length, 2, 'one registration per route (gateway tool list and Claude client MCP server)');
  for (const l of lines) {
    assert.match(l, /if \(!linkedToolsOffered\(agentName, consultationDepth\)\) return \[\];/, 'the list is empty unless offered');
    assert.ok(l.indexOf('linkedToolsOffered(') < l.indexOf('linkedToolsLib.TOOLS.map'), 'the check comes before the tools are mapped');
    assert.match(l, /runLinkedTool\(t\.name, agentName, args, consultationDepth,/, 'every call goes through runLinkedTool');
    assert.match(l, /turnRegistry\.get\(agentName\)/, 'the turn the list was built for is kept');
  }
  assert.ok(lines.some((l) => /sdk\.tool\(t\.name/.test(l)), 'Claude client route');
  assert.ok(lines.some((l) => /handler: async/.test(l)), 'gateway route');
  assert.equal((src.match(/linkedToolsLib\.TOOLS/g) || []).length, 2, 'the tool list is read nowhere else');
});

test('source: linkedToolsOffered asks netShareOffered first, then the library gate', () => {
  const b = fnBody('function linkedToolsOffered(');
  const a = b.indexOf('netShareOffered(agentName, consultationDepth)');
  const o = b.indexOf('linkedToolsLib.offeredFor(');
  assert.ok(a >= 0 && o > a, 'netShareOffered is checked before offeredFor');
  assert.match(b, /if \(!netShareOffered\(agentName, consultationDepth\)\) return false;/);
  assert.match(b, /catch \{ return false; \}/, 'fails closed');
});

test('source: runLinkedTool checks the gate again and refuses when the registry turn is not the one the list was built for', () => {
  const b = fnBody('async function runLinkedTool(');
  assert.match(b, /!linkedToolsOffered\(agentName, consultationDepth\)/);
  assert.match(b, /signal && signal\.aborted/);
  assert.match(b, /builtTurn && turnRegistry\.get\(agentName\) !== builtTurn\) return CONNECTOR_ACCESS_NOT_OFFERED/);
  assert.match(b, /linkedToolsLib\.handle\(name, args, \{ agentName \}\)/, 'the caller is the turn\'s own agent, never tool input');
  assert.ok(b.indexOf('linkedToolsOffered(') < b.indexOf('handle('));
});

test('source: netShareOffered refuses a program token turn (viaToken === true) and a hub-started turn', () => {
  const b = fnBody('function netShareOffered(');
  assert.match(b, /t && t\.viaToken === true\) return false/);
  assert.match(b, /kind && kind !== 'user'\) return false/);
  assert.match(b, /typeof t\.personKey === 'string' && t\.personKey !== ''/);
});

test('source: the notice writer is wired and no turn starter remains', () => {
  assert.match(src, /linkedToolsLib\.setNoticeWriter\(appendLinkAnswer\)/);
  assert.doesNotMatch(src, /setTurnStarter/);
});

// ── appendLinkAnswer, through an isolated install ────────────────────────────────────────────────────
// sdk-chat does not export appendLinkAnswer: its writer is caught when sdk-chat registers it on the (isolated) link-tools module.
const lt = require(path.join(ISO.lib, 'net', 'link-tools'));
let writer = null;
const realSet = lt.setNoticeWriter;
lt.setNoticeWriter = (fn) => { writer = fn; return realSet(fn); };
try { require(path.join(ISO.lib, 'sdk-chat')); } finally { lt.setNoticeWriter = realSet; }
const notified = [];
lt.configure({ dataDir: ISO.data, log: () => {}, notify: (...a) => notified.push(a) });

const convFile = (agent) => path.join(ISO.data, 'conversations', `${agent}.jsonl`);
const readLines = (agent) => fs.readFileSync(convFile(agent), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('sdk-chat registered a notice writer inside the isolated install', () => {
  assert.equal(typeof writer, 'function');
  assert.ok(ISO.data.startsWith(ISO.root));
});

test('appendLinkAnswer: first call writes one assistant line carrying linkAnswer and returns true; the same task id again returns false and writes nothing', async () => {
  assert.ok(!fs.existsSync(convFile('zz_link_two')));
  assert.equal(await writer('zz_link_two', 'first', { taskId: 'task-bbb' }), true);
  const before = fs.readFileSync(convFile('zz_link_two'), 'utf8');
  const rows = readLines('zz_link_two');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, 'assistant');
  assert.equal(rows[0].linkAnswer, 'task-bbb');
  assert.equal(rows[0].content, 'first');
  assert.equal(await writer('zz_link_two', 'second try', { taskId: 'task-bbb' }), false);
  assert.equal(fs.readFileSync(convFile('zz_link_two'), 'utf8'), before, 'nothing written');
  assert.equal(await writer('zz_link_two', 'other task', { taskId: 'task-ccc' }), true);
  assert.equal(readLines('zz_link_two').length, 2);
  // an id that is a prefix of a written one is a different id
  assert.equal(await writer('zz_link_two', 'prefix', { taskId: 'task-bb' }), true);
  // no task id: always written
  assert.equal(await writer('zz_link_two', 'no id a', {}), true);
  assert.equal(await writer('zz_link_two', 'no id b'), true);
  assert.equal(readLines('zz_link_two').length, 5);
});

test('appendLinkAnswer (review r2): waits while the agent has a running turn (its reply would be saved over the notice), writes once the turn ended', async () => {
  const sdkChat = require(path.join(ISO.lib, 'sdk-chat'));
  const reg = sdkChat.__turn.turnRegistry;
  reg.set('zz_link_busy', { turnId: 'zz_link_busy-1', origin: { kind: 'user' } });
  let done = false;
  const p = writer('zz_link_busy', 'while busy', { taskId: 'task-busy' }).then((v) => { done = true; return v; });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(done, false, 'still waiting for the turn to end');
  assert.ok(!fs.existsSync(convFile('zz_link_busy')), 'nothing written during the turn');
  reg.delete('zz_link_busy');
  assert.equal(await p, true);
  assert.equal(readLines('zz_link_busy').length, 1);
});

test('appendLinkAnswer: a bad agent name rejects with invalid_params and writes no file', async () => {
  for (const bad of ['', '../escape', 'a b', 'x/y', 5, null, 'a'.repeat(65)]) {
    await assert.rejects(() => writer(bad, 'x', { taskId: 't' }), (e) => e && e.code === 'invalid_params', `bad name ${String(bad)}`);
  }
  assert.ok(!fs.existsSync(path.join(ISO.data, 'conversations', 'escape.jsonl')));
  assert.ok(!fs.existsSync(path.join(ISO.data, 'escape.jsonl')));
});

test('deliver through the real writer: one notice line in the chat file, a repeat is not written again, a bad agent name rejects and is not recorded', async () => {
  const res = { destination: { agent: 'zz_link_lead' }, result: { taskId: 'task-aaa', linkName: 'Home Lab', slug: 'ada', state: 'completed', text: 'It is 42.' } };
  await lt.deliver(res);
  await lt.deliver(res);
  const rows = readLines('zz_link_lead');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, 'assistant');
  assert.equal(rows[0].linkAnswer, 'task-aaa');
  assert.match(rows[0].content, /^\[Hub notice\] From the linked Maestro Home Lab, agent ada/);
  assert.match(rows[0].content, /It is 42\./);
  assert.equal(notified.length, 1, 'one phone notice');
  assert.deepEqual(notified[0], ['zz_link_lead', 'Home Lab']);
  await assert.rejects(lt.deliver({ destination: { agent: 'bad name!' }, result: { taskId: 'task-bad', text: 't' } }), (e) => e && e.code === 'invalid_params');
  const recorded = JSON.parse(fs.readFileSync(path.join(ISO.data, 'net', 'delivered-results.json'), 'utf8'));
  assert.ok(recorded.includes('task-aaa'));
  assert.ok(!recorded.includes('task-bad'));
  // a crash between the line and the record: the record is lost, the chat file still stops a second line, and no phone notice repeats
  fs.rmSync(path.join(ISO.data, 'net', 'delivered-results.json'), { force: true });
  lt.configure({ dataDir: ISO.data });   // forget the in-memory set
  await lt.deliver(res);
  assert.equal(readLines('zz_link_lead').length, 1);
  assert.equal(notified.length, 1, 'already there: no second phone notice');
});

test('an answer for an agent that no longer exists (deleted or renamed): no chat file, no phone notice, deliver resolves and the task is recorded (no retries)', async () => {
  const before = notified.length;
  assert.equal(await writer('zz_link_gone', 'x', { taskId: 'task-gone-w' }), 'gone');
  await lt.deliver({ destination: { agent: 'zz_link_gone' }, result: { taskId: 'task-gone', linkName: 'Home Lab', slug: 'ada', state: 'completed', text: 'secret' } });
  assert.ok(!fs.existsSync(convFile('zz_link_gone')), 'nothing written for a missing agent');
  assert.equal(notified.length, before, 'no phone notice');
  const recorded = JSON.parse(fs.readFileSync(path.join(ISO.data, 'net', 'delivered-results.json'), 'utf8'));
  assert.ok(recorded.includes('task-gone'), 'recorded, so the messenger does not retry');
});
