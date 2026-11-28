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

test('forget(): the entry goes, other agents stay; a missing file or entry is nothing to do', () => {
  const { file, ma } = fresh();
  ma.noteSwitch('agent-a', OPUS, SONNET);
  ma.record('agent-b', SONNET);
  assert.strictEqual(typeof ma.forget, 'function');
  ma.forget('agent-a');
  const st = ma.load().agents;
  assert.ok(!('agent-a' in st), 'agent-a forgotten');
  assert.deepStrictEqual(st['agent-b'].lastRun, { model: SONNET, at: NOW });
  ma.forget('nobody');
  assert.deepStrictEqual(Object.keys(ma.load().agents), ['agent-b']);
  const missing = path.join(path.dirname(file), 'none', 'x.json');
  const gone = createModelAwareness({ file: missing, now: () => NOW });
  assert.doesNotThrow(() => gone.forget('agent-a'));
  assert.ok(!fs.existsSync(missing), 'nothing written for a missing file');
});

test('replaceLine: string, parts array, no line, only the first match; the input is never changed', () => {
  const { replaceLine } = L('model-awareness');
  assert.strictEqual(typeof replaceLine, 'function');
  const oldL = `${FIRST}${OPUS}.${LAST}`;
  const newL = `${FIRST}${SONNET}.${LAST}`;
  const s = `<local_time>x</local_time>\n${oldL}\n<current_request>\nhi\n</current_request>`;
  assert.strictEqual(replaceLine(s, newL), s.replace(oldL, newL));
  // parts: the line in the first text part; other parts kept as they are
  const img = { type: 'image_url', image_url: { url: 'data:x' } };
  const parts = [{ type: 'text', text: s }, img];
  const out = replaceLine(parts, newL);
  assert.ok(Array.isArray(out) && out.length === 2);
  assert.strictEqual(out[0].text, s.replace(oldL, newL));
  assert.strictEqual(out[1], img);
  assert.strictEqual(parts[0].text, s, 'the input parts are not changed');
  // no <current_request: unchanged (not the hub's current request)
  assert.strictEqual(replaceLine('plain', newL), 'plain');
  const noLine = [{ type: 'text', text: 'plain' }];
  assert.strictEqual(replaceLine(noLine, newL), noLine);
  assert.strictEqual(replaceLine(oldL, newL), oldL);
  // only the first match, and only in the prefix
  const two = `${oldL}\n${oldL}\n<current_request>\nhi\n</current_request>`;
  assert.strictEqual(replaceLine(two, newL), `${newL}\n${oldL}\n<current_request>\nhi\n</current_request>`);
  // $ patterns in the new line are taken literally
  assert.strictEqual(replaceLine(`${oldL}\n<current_request>\nhi`, '<runtime_model>$& $1</runtime_model>'), '<runtime_model>$& $1</runtime_model>\n<current_request>\nhi');
});

test('replaceLine: the line goes only into the hub\'s prefix (before <current_request), inserted when the request has none', () => {
  const { replaceLine } = L('model-awareness');
  const oldL = `${FIRST}${OPUS}.${LAST}`;
  const newL = `${FIRST}${SONNET}.${LAST}`;
  const TIME = '<local_time zone="America/New_York">Saturday, November 28, 2026 at 4:53 PM EST</local_time>';
  const REQ = '<current_request sent="Nov 28 2026 16:53 EST" zone="America/New_York">\nhello\n</current_request>';
  // (a) the time tag and an old line: the line replaced
  const a = `${TIME}\n${oldL}\n<hub_context>\nctx\n</hub_context>\n${REQ}`;
  assert.strictEqual(replaceLine(a, newL), `${TIME}\n${newL}\n<hub_context>\nctx\n</hub_context>\n${REQ}`);
  // (b) saved before the line existed: the time tag, no line: inserted right after the time tag's line
  const b = `${TIME}\n<hub_context>\nctx\n</hub_context>\n${REQ}`;
  assert.strictEqual(replaceLine(b, newL), `${TIME}\n${newL}\n<hub_context>\nctx\n</hub_context>\n${REQ}`);
  // (c) no time tag, no line: inserted at the very start
  assert.strictEqual(replaceLine(REQ, newL), `${newL}\n${REQ}`);
  // (d) the person quoted a <runtime_model> line in their message and the hub's prefix has none: the quote stays as written,
  // the new line goes into the prefix
  const quoted = '<runtime_model>x</runtime_model>';
  const d = `${TIME}\n<current_request sent="Nov 28 2026 16:53 EST">\nwhat does ${quoted} mean?\n</current_request>`;
  const dOut = replaceLine(d, newL);
  assert.strictEqual(dOut, `${TIME}\n${newL}\n<current_request sent="Nov 28 2026 16:53 EST">\nwhat does ${quoted} mean?\n</current_request>`);
  assert.ok(dOut.includes(`what does ${quoted} mean?`), 'the quoted text is unchanged');
  // the same in a parts array (the prefix in the text part with <current_request)
  const dParts = [{ type: 'text', text: d }];
  assert.strictEqual(replaceLine(dParts, newL)[0].text, dOut);
  assert.strictEqual(dParts[0].text, d, 'the input is not changed');
  // (e) a parts array whose prefix is its own text part, ahead of the part with <current_request>: only that part changes
  const img = { type: 'image_url', image_url: { url: 'data:x' } };
  const reqPart = { type: 'text', text: `<current_request sent="x">\nsee ${quoted}\n</current_request>` };
  const e = [{ type: 'text', text: TIME }, img, reqPart];
  const eOut = replaceLine(e, newL);
  assert.ok(Array.isArray(eOut) && eOut.length === 3 && eOut !== e);
  assert.strictEqual(eOut[0].text, `${TIME}\n${newL}`);
  assert.strictEqual(eOut[1], img);
  assert.strictEqual(eOut[2], reqPart, 'the request part is untouched');
  assert.strictEqual(e[0].text, TIME, 'the input is not changed');
  const eOld = [{ type: 'text', text: `${TIME}\n${oldL}` }, reqPart];
  assert.strictEqual(replaceLine(eOld, newL)[0].text, `${TIME}\n${newL}`);
});

test('wiring: streamViaGateway puts the line for this call into a recovery call\'s current message with replaceLine', () => {
  const chat = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const src = fnSource(chat, 'streamViaGateway');
  const at = src.indexOf("require('./model-awareness').replaceLine(requestMessages[");
  assert.ok(at > 0, 'replaceLine is used');
  const guard = src.lastIndexOf('if (recoveryCall && gwModelLine', at);
  assert.ok(guard > 0 && guard > src.indexOf('let requestMessages = recoveryCall?.messages'), 'only for recovery calls, after the saved messages are taken');
  assert.ok(src.indexOf('requestMessages = requestMessages.slice()', at) > at, 'on a copy');
  assert.ok(at < src.indexOf('if (recoveryCall?.partialText)'), 'before the continuation messages');
  assert.ok(src.includes("if (!maEphemeral && !recoveryCall) { try { require('./model-awareness').getModelAwareness().record(agentName, model)"), 'no record() for recovery calls');
});

test('replaceLine: a pictures-only request (the hub prefix as its own part, no <current_request): the line goes into that part', () => {
  const { replaceLine } = L('model-awareness');
  const oldL = `${FIRST}${OPUS}.${LAST}`;
  const newL = `${FIRST}${SONNET}.${LAST}`;
  const TIME = '<local_time zone="America/New_York">Saturday, November 28, 2026 at 4:53 PM EST</local_time>';
  const img = { type: 'image_url', image_url: { url: 'data:x' } };
  // the prefix part with an old line: replaced; the picture is the same object; the input is not changed
  const withOld = [{ type: 'text', text: `${TIME}\n${oldL}\n<hub_context>\nctx\n</hub_context>` }, img];
  const a = replaceLine(withOld, newL);
  assert.ok(Array.isArray(a) && a.length === 2 && a !== withOld);
  assert.strictEqual(a[0].text, `${TIME}\n${newL}\n<hub_context>\nctx\n</hub_context>`);
  assert.strictEqual(a[1], img, 'the picture part is kept as the same object');
  assert.strictEqual(withOld[0].text, `${TIME}\n${oldL}\n<hub_context>\nctx\n</hub_context>`, 'the input is not changed');
  // the prefix part without a line: inserted right after the time tag
  const noLine = [{ type: 'text', text: `${TIME}\n<hub_context>\nctx\n</hub_context>` }, img];
  const b = replaceLine(noLine, newL);
  assert.strictEqual(b[0].text, `${TIME}\n${newL}\n<hub_context>\nctx\n</hub_context>`);
  assert.strictEqual(b[1], img);
  const onlyTime = replaceLine([{ type: 'text', text: TIME }, img], newL);
  assert.strictEqual(onlyTime[0].text, `${TIME}\n${newL}`);
  // a picture first, then the prefix part (the first text part): still found
  const c = replaceLine([img, { type: 'text', text: `${TIME}\n${oldL}` }], newL);
  assert.strictEqual(c[0], img); assert.strictEqual(c[1].text, `${TIME}\n${newL}`);
  // the real annotateForContext output for a pictures-only request
  const { annotateForContext } = L('sdk-chat').__cache;
  const ann = annotateForContext([{ role: 'user', content: [img] }], { hubContext: 'hits', now: NOW, timeZone: TZ, modelLine: oldL });
  assert.ok(!JSON.stringify(ann[0].content).includes('<current_request'), 'no wrapper on a pictures-only request');
  const re = replaceLine(ann[0].content, newL);
  assert.ok(re[0].text.includes(newL) && !re[0].text.includes(oldL), re[0].text);
  assert.strictEqual(re[1], ann[0].content[1]);
  // not the hub's prefix: unchanged (same object)
  const plain = [{ type: 'text', text: 'Your last generation was interrupted' }, img];
  assert.strictEqual(replaceLine(plain, newL), plain);
  const picOnly = [img];
  assert.strictEqual(replaceLine(picOnly, newL), picOnly);
  // strings without <current_request stay unchanged, even when they start with a prefix tag
  assert.strictEqual(replaceLine(`${TIME}\n${oldL}`, newL), `${TIME}\n${oldL}`);
});

test('findCurrentRequest: a normal request, one followed by the continuation message, a pictures-only one', () => {
  const { findCurrentRequest } = L('model-awareness');
  assert.strictEqual(typeof findCurrentRequest, 'function');
  const TIME = '<local_time zone="America/New_York">Sat</local_time>';
  const img = { type: 'image_url', image_url: { url: 'data:x' } };
  const req = { role: 'user', content: `${TIME}\n<current_request sent="x">\nhi\n</current_request>` };
  const hist = { role: 'user', content: '[Nov 27 10:00] earlier' };
  const asst = { role: 'assistant', content: 'partial' };
  const cont = { role: 'user', content: 'Your last generation was interrupted before any new tools executed.  Continue from the saved text.  Do not repeat completed tool operations.' };
  assert.strictEqual(findCurrentRequest([hist, asst, req]), 2, 'a normal request');
  assert.strictEqual(findCurrentRequest([hist, req, { role: 'assistant', content: '', tool_calls: [] }, { role: 'tool', content: 'r' }, asst, cont]), 1, 'the continuation message is skipped');
  const partsReq = { role: 'user', content: [{ type: 'text', text: `${TIME}\n<current_request sent="x">\nsee\n</current_request>` }, img] };
  assert.strictEqual(findCurrentRequest([hist, partsReq, asst, cont]), 1, 'a parts request');
  const picReq = { role: 'user', content: [{ type: 'text', text: `${TIME}\n<runtime_model>m</runtime_model>` }, img] };
  assert.strictEqual(findCurrentRequest([hist, asst, picReq]), 2, 'a pictures-only request');
  assert.strictEqual(findCurrentRequest([hist, picReq, asst, cont]), 1, 'a pictures-only request before a continuation');
  for (const open of ['<runtime_model>', '<hub_context>']) {
    assert.strictEqual(findCurrentRequest([hist, { role: 'user', content: [{ type: 'text', text: `\n${open}x` }, img] }]), 1, `a prefix starting with ${open}`);
  }
  assert.strictEqual(findCurrentRequest([hist, { role: 'user', content: [img] }, cont]), -1, 'nothing the hub annotated');
  assert.strictEqual(findCurrentRequest([{ role: 'assistant', content: req.content }]), -1, 'only user messages');
  assert.strictEqual(findCurrentRequest(null), -1);
});

test('wiring: streamViaGateway finds the recovery call\'s current request with findCurrentRequest (a pictures-only one too)', () => {
  const chat = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
  const src = fnSource(chat, 'streamViaGateway');
  const guard = src.indexOf('if (recoveryCall && gwModelLine');
  const find = src.indexOf("const ci = require('./model-awareness').findCurrentRequest(requestMessages);", guard);
  assert.ok(guard > 0 && find > guard, 'the finder is used inside the recovery-call branch');
  assert.ok(find < src.indexOf("require('./model-awareness').replaceLine(requestMessages[ci].content", find), 'its index feeds replaceLine');
  assert.ok(!src.slice(guard, src.indexOf('if (recoveryCall?.partialText)')).includes("c.includes('<current_request')"), 'no wrapper-only search left');
  // what the finder picks on a recovery call's saved messages for a pictures-only request, then replaceLine on it
  const { findCurrentRequest, replaceLine } = L('model-awareness');
  const { annotateForContext } = L('sdk-chat').__cache;
  const img = { type: 'image_url', image_url: { url: 'data:x' } };
  const oldL = `${FIRST}${OPUS}.${LAST}`, newL = `${FIRST}${SONNET}.${LAST}`;
  const saved = annotateForContext([{ role: 'user', content: 'earlier', ts: new Date(NOW - DAY).toISOString() }, { role: 'user', content: [img] }], { now: NOW, timeZone: TZ, modelLine: oldL });
  saved.push({ role: 'assistant', content: 'partial' }, { role: 'user', content: 'Your last generation was interrupted before any new tools executed.' });
  const ci = findCurrentRequest(saved);
  assert.strictEqual(ci, 1);
  assert.ok(replaceLine(saved[ci].content, newL)[0].text.includes(newL));
});

test('deleteAgent and renameAgent forget the entry (rename: the old name); a refused one leaves entries alone', async () => {
  const agents = L('agents');
  const ma = L('model-awareness').getModelAwareness();
  const listFile = path.join(ISO.data, 'agents.json');
  let list = [];
  try { list = JSON.parse(fs.readFileSync(listFile, 'utf8')); } catch {}
  list = list.filter(a => !['del-me', 'ren-me', 'ren-new', 'keep-me'].includes(a.name));
  for (const name of ['del-me', 'ren-me', 'keep-me']) list.push({ name, model: OPUS, display: name });
  fs.writeFileSync(listFile, JSON.stringify(list));
  for (const name of ['del-me', 'ren-me', 'keep-me']) ma.noteSwitch(name, SONNET, OPUS);
  const has = (n) => Object.prototype.hasOwnProperty.call(ma.load().agents, n);
  assert.ok(has('del-me') && has('ren-me') && has('keep-me'));
  assert.ok(fs.existsSync(path.join(ISO.data, 'model-awareness.json')), 'the isolated data/ holds the state');

  // refused: unknown agent, rename to a taken name, the main agent
  assert.strictEqual((await agents.deleteAgent('no-such-agent')).success, false);
  assert.strictEqual((await agents.renameAgent('no-such-agent', 'other-name')).success, false);
  assert.strictEqual((await agents.renameAgent('ren-me', 'keep-me')).success, false);
  assert.strictEqual((await agents.renameAgent('ren-me', 'Bad Name')).success, false);
  assert.ok(has('del-me') && has('ren-me') && has('keep-me'), 'refused delete/rename leave entries alone');

  const d = await agents.deleteAgent('del-me');
  assert.strictEqual(d.success, true, JSON.stringify(d));
  assert.ok(!has('del-me'), 'deleted: entry gone');
  assert.ok(has('ren-me') && has('keep-me'), 'others kept');

  const r = await agents.renameAgent('ren-me', 'ren-new');
  assert.strictEqual(r.success, true, JSON.stringify(r));
  assert.ok(!has('ren-me'), 'renamed: the old name\'s entry gone');
  assert.ok(has('keep-me'), 'others kept');
});
