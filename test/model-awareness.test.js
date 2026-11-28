'use strict';
// Every turn tells the agent the model it actually runs on (lib/model-awareness): the <runtime_model> line, its wiring on
// the three turn paths (Claude client, Codex, gateway) and in setAgentModel, and a real Claude-path turn across switches.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// lib/ comes from a throwaway install, so nothing under the real data/ is touched.
const { makeIsolatedInstall } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('model-awareness-iso-');
// The Claude client's session files live under $HOME/.claude/projects/<install>: HOME is the throwaway home, so a resumed
// turn finds the session the stand-in client "wrote" there.
process.env.HOME = ISO.home;
const SESSION_DIR = path.join(ISO.home, '.claude/projects', '-' + path.resolve(ISO.lib, '..').replace(/\//g, '-').replace(/^-/, '').replace(/\./g, '-'));
const L = (p) => require(path.join(ISO.lib, p));
L('model-discovery').runDiscovery = async () => ({});
const loader = L('sdk-loader');
const captured = [];   // { text, resume } per turn the stand-in client was started with
loader.loadSdk = async () => ({
  query: ({ prompt, options }) => (async function* () {
    const it = prompt[Symbol.asyncIterator]();
    const first = await it.next();
    captured.push({ text: JSON.stringify(first.value), resume: options && options.resume ? options.resume : null });
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    fs.writeFileSync(path.join(SESSION_DIR, 's1.jsonl'), '');
    yield { type: 'result', subtype: 'success', session_id: 's1', usage: {} };
  })(),
  tool: (name, desc, schema, fn) => ({ name, fn }),
  createSdkMcpServer: (o) => ({ type: 'sdk', name: o.name, instance: {} }),
});
const { createModelAwareness } = L('model-awareness');

const TZ = 'America/New_York';
const NOW = Date.UTC(2026, 10, 28, 21, 0, 0);   // Nov 28, 4:00 PM EST
const DAY = 24 * 60 * 60 * 1000;
const FIRST = '<runtime_model>This turn runs on ';
const LAST = ' Trust this line over any model named earlier in this conversation, including your own earlier replies.</runtime_model>';
const OPUS = 'claude-sdk/claude-opus-5-5';
const SONNET = 'claude-sdk/claude-sonnet-5-5';
const LOCAL = 'local/model-a';

let n = 0;
function fresh(now = () => NOW) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-awareness-'));
  const file = path.join(dir, `state-${++n}.json`);
  return { file, ma: createModelAwareness({ file, now }) };
}

test('line(): plain turn gives only the first and last sentences', () => {
  const { ma } = fresh();
  assert.strictEqual(ma.line('agent-a', { model: OPUS, configured: OPUS, timeZone: TZ }), `${FIRST}${OPUS}.${LAST}`);
  assert.ok(!ma.line('agent-a', { model: OPUS }).endsWith('\n'));
});

test('line(): a configured model that differs gets the fallback sentence', () => {
  const { ma } = fresh();
  assert.strictEqual(ma.line('agent-a', { model: SONNET, configured: OPUS, timeZone: TZ }),
    `${FIRST}${SONNET}. Your set model is ${OPUS}; this turn uses ${SONNET} instead.${LAST}`);
});

test('line(): after noteSwitch, the switch sentence with the time in the given zone', () => {
  const { ma } = fresh();
  ma.noteSwitch('agent-a', OPUS, SONNET);
  assert.strictEqual(ma.line('agent-a', { model: SONNET, configured: SONNET, timeZone: TZ }),
    `${FIRST}${SONNET}. You were switched from ${OPUS} to ${SONNET} at Nov 28, 4:00 PM EST.${LAST}`);
  // configured absent: the switch counts when it went to the model this turn runs on
  assert.ok(ma.line('agent-a', { model: SONNET, timeZone: TZ }).includes(`You were switched from ${OPUS} to ${SONNET}`));
  // noteSwitch with the same model is not a switch
  const b = fresh().ma; b.noteSwitch('agent-b', OPUS, OPUS);
  assert.strictEqual(b.line('agent-b', { model: OPUS, configured: OPUS, timeZone: TZ }), `${FIRST}${OPUS}.${LAST}`);
});

test('line(): a switch older than 7 days is not shown', () => {
  let t = NOW - 8 * DAY;
  const { ma } = fresh(() => t);
  ma.noteSwitch('agent-a', OPUS, SONNET);
  t = NOW;
  assert.strictEqual(ma.line('agent-a', { model: SONNET, configured: SONNET, timeZone: TZ }), `${FIRST}${SONNET}.${LAST}`);
});

test('line(): a switch to a model that is no longer the set model is not shown', () => {
  const { ma } = fresh();
  ma.noteSwitch('agent-a', OPUS, SONNET);
  assert.strictEqual(ma.line('agent-a', { model: OPUS, configured: OPUS, timeZone: TZ }), `${FIRST}${OPUS}.${LAST}`);
});

test('line(): a previous turn on another model, with no switch, gets the previous-turn sentence', () => {
  let t = NOW - 60 * 60 * 1000;
  const { ma } = fresh(() => t);
  ma.record('agent-a', SONNET);
  t = NOW;
  assert.strictEqual(ma.line('agent-a', { model: OPUS, configured: OPUS, timeZone: TZ }),
    `${FIRST}${OPUS}. Your previous turn (at Nov 28, 3:00 PM EST) ran on ${SONNET}.${LAST}`);
  // the same model as last time: nothing to say
  assert.strictEqual(ma.line('agent-a', { model: SONNET, configured: SONNET, timeZone: TZ }), `${FIRST}${SONNET}.${LAST}`);
  // line() does not write
  ma.line('agent-a', { model: OPUS, configured: OPUS });
  assert.strictEqual(ma.load().agents['agent-a'].lastRun.model, SONNET);
});

test('line(): ephemeral gives only the first and last sentences', () => {
  const { ma } = fresh();
  ma.noteSwitch('tw-agent-a', OPUS, SONNET);
  ma.record('tw-agent-a', LOCAL);
  assert.strictEqual(ma.line('tw-agent-a', { model: SONNET, configured: OPUS, timeZone: TZ, ephemeral: true }), `${FIRST}${SONNET}.${LAST}`);
});

test('an unparsable file is empty state: no throw, plain line; record + a new instance on the same file keeps state', () => {
  const { file, ma } = fresh();
  fs.writeFileSync(file, '{not json');
  assert.strictEqual(ma.line('agent-a', { model: OPUS, configured: OPUS, timeZone: TZ }), `${FIRST}${OPUS}.${LAST}`);
  ma.record('agent-a', SONNET);
  ma.noteSwitch('agent-a', SONNET, OPUS);
  const again = createModelAwareness({ file, now: () => NOW });
  const st = again.load().agents['agent-a'];
  assert.deepStrictEqual(st.lastRun, { model: SONNET, at: NOW });
  assert.deepStrictEqual(st.lastSwitch, { from: SONNET, to: OPUS, at: NOW });
  assert.strictEqual((fs.statSync(file).mode & 0o777), 0o600);
  // a missing file is empty state too
  const gone = createModelAwareness({ file: path.join(path.dirname(file), 'nope', 'x.json'), now: () => NOW });
  assert.strictEqual(gone.line('agent-a', { model: OPUS }), `${FIRST}${OPUS}.${LAST}`);
});

test('annotateForContext: with modelLine the current message starts with the time tag, then the runtime_model line; without it, unchanged', () => {
  const { annotateForContext, stampLabel } = L('sdk-chat').__cache;
  const tz = L('timezone');
  const msgs = [{ role: 'user', content: 'earlier', ts: new Date(NOW - DAY).toISOString() }, { role: 'user', content: 'hello' }];
  const tag = tz.localTimeTag(TZ, NOW);
  const open = `<current_request sent="${stampLabel(NOW, true, TZ)}" zone="${TZ}">`;
  const oldOut = annotateForContext(msgs, { hubContext: 'hits', now: NOW, timeZone: TZ });
  assert.strictEqual(oldOut[1].content, `${tag}\n<hub_context>\nhits\n</hub_context>\n${open}\nhello\n</current_request>`, 'the old output');
  const ml = `${FIRST}${OPUS}.${LAST}`;
  const withLine = annotateForContext(msgs, { hubContext: 'hits', now: NOW, timeZone: TZ, modelLine: ml });
  assert.strictEqual(withLine[1].content, `${tag}\n${ml}\n<hub_context>\nhits\n</hub_context>\n${open}\nhello\n</current_request>`);
  assert.deepStrictEqual(withLine[0], oldOut[0], 'history untouched');
  // multipart content: the first text part carries it
  const multi = annotateForContext([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], { now: NOW, timeZone: TZ, modelLine: ml });
  assert.ok(multi[0].content[0].text.startsWith(`${tag}\n${ml}\n${open}`));
});

// Source-level wiring: each function sliced from its start to its closing brace (a top-level function ends at "\n}\n").
function fnSource(src, name) {
  const m = new RegExp(`\\n(async )?function ${name}\\(`).exec(src);
  assert.ok(m, `${name} is defined`);
  const end = src.indexOf('\n}\n', m.index);
  assert.ok(end > m.index, `${name} has a closing brace`);
  return src.slice(m.index, end + 2);
}

test('wiring: the three turn paths call line() and record(); setAgentModel calls noteSwitch', () => {
  const chat = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  for (const name of ['streamViaSdk', 'streamViaCodex', 'streamViaGateway']) {
    const src = fnSource(chat, name);
    assert.match(src, /require\('\.\/model-awareness'\)\.getModelAwareness\(\)\.line\(agentName, /, `${name} builds the line`);
    assert.match(src, /require\('\.\/model-awareness'\)\.getModelAwareness\(\)\.record\(agentName, /, `${name} records the run`);
  }
  assert.ok(fnSource(chat, 'streamViaGateway').includes('modelLine: gwModelLine'), 'the gateway hands the line to annotateForContext');
  // the line follows the time tag on the Claude path
  const sdk = fnSource(chat, 'streamViaSdk');
  const tagAt = sdk.indexOf('contextPrefix = `${timeZoneLib.localTimeTag(');
  assert.ok(tagAt > 0 && sdk.indexOf('.line(agentName, ', tagAt) > tagAt && sdk.indexOf('if (voiceNoteFor(options, ephemeral)) contextPrefix', tagAt) > sdk.indexOf('.line(agentName, ', tagAt));
  const agents = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agents.js'), 'utf8');
  assert.match(fnSource(agents, 'setAgentModel'), /getModelAwareness\(\)\.noteSwitch\(agentName, oldModel, model\)/);
});

test('a real Claude-path turn: the prompt names the model, and a resumed turn after a switch names the switch', async () => {
  const agent = 'agent-ma';
  fs.mkdirSync(path.join(ISO.data, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify([{ name: agent, model: OPUS, displayName: agent }]));
  const sdkChat = L('sdk-chat');
  const agents = L('agents');
  const res = () => ({ writableEnded: false, destroyed: false, written: [], on() {}, writeHead() {}, write() { return true; }, end() { this.writableEnded = true; } });

  // (a) one turn on opus
  await sdkChat.handleChatStream({ agent, message: 'first' }, res());
  assert.strictEqual(captured.length, 1, 'the stand-in client ran');
  assert.ok(captured[0].text.includes(`This turn runs on ${OPUS}.`), captured[0].text.slice(0, 600));
  assert.ok(!captured[0].text.includes('You were switched'));

  // (b) switched to sonnet, then a resumed turn on the same session
  assert.deepStrictEqual(await agents.setAgentModel(agent, SONNET), { success: true });
  await sdkChat.handleChatStream({ agent, message: 'second' }, res());
  assert.strictEqual(captured.length, 2);
  assert.strictEqual(captured[1].resume, 's1', 'a resumed session');
  assert.ok(captured[1].text.includes(`This turn runs on ${SONNET}.`));
  assert.ok(captured[1].text.includes(`You were switched from ${OPUS} to ${SONNET} at `), captured[1].text.slice(0, 600));
  // the time tag comes first, the runtime_model line right after it
  const t = JSON.parse(captured[1].text);
  const text = JSON.stringify(t).replace(/\\n/g, '\n');
  const tagEnd = text.indexOf('</local_time>\n');
  assert.ok(tagEnd > 0 && text.indexOf('<runtime_model>') === tagEnd + '</local_time>\n'.length, 'time tag, then the runtime_model line');

  // (c) to a local model (no Claude-path turn), then back to sonnet: the next resumed Claude turn names the switch
  await agents.setAgentModel(agent, LOCAL);
  await agents.setAgentModel(agent, SONNET);
  await sdkChat.handleChatStream({ agent, message: 'third' }, res());
  assert.strictEqual(captured.length, 3);
  assert.strictEqual(captured[2].resume, 's1', 'still the same session');
  assert.ok(captured[2].text.includes(`This turn runs on ${SONNET}.`));
  assert.ok(captured[2].text.includes(`You were switched from ${LOCAL} to ${SONNET} at `), captured[2].text.slice(0, 600));
});
