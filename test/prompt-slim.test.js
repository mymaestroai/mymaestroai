'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ps = require('../lib/prompt-slim');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sdk-chat.js'), 'utf8');
const LONG = 'First sentence of the tool. ' + 'More words that go on and on and on. '.repeat(20);
const PLONG = 'Short param sentence here. ' + 'Extra detail about the param. '.repeat(10);
const mk = (name) => ({ type: 'function', function: { name, description: LONG, parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'], description: PLONG }, n: { type: 'integer', description: PLONG }, list: { type: 'array', items: { type: 'object', properties: { x: { type: 'string', description: PLONG } }, required: ['x'] }, description: PLONG } }, required: ['mode'] } } });

function shape(p) {   // everything except descriptions
  if (Array.isArray(p)) return p.map(shape);
  if (!p || typeof p !== 'object') return p;
  const o = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === 'description' && typeof v === 'string') continue;
    o[k] = (k === 'properties') ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, shape(b)])) : shape(v);
  }
  return o;
}

test('slimTools keeps names, parameter shapes, enums and required; cuts descriptions', () => {
  const full = [mk('alpha'), mk('beta')];
  const slim = ps.slimTools(full, new Set());
  assert.strictEqual(slim.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.strictEqual(slim[i].function.name, full[i].function.name);
    assert.deepStrictEqual(shape(slim[i].function.parameters), shape(full[i].function.parameters));
    assert.deepStrictEqual(slim[i].function.parameters.required, ['mode']);
    assert.deepStrictEqual(slim[i].function.parameters.properties.mode.enum, ['a', 'b']);
    assert.strictEqual(slim[i].function.description, 'First sentence of the tool.');
    assert.ok(slim[i].function.description.length <= 200);
    const pr = slim[i].function.parameters.properties;
    for (const d of [pr.mode.description, pr.n.description, pr.list.description, pr.list.items.properties.x.description]) assert.ok(d.length <= 80 && d.length > 0);
  }
  assert.ok(LONG.length > 200 && full[0].function.description === LONG, 'input is not mutated');
});

test('slimTools cuts a long single sentence to 200 chars; keeps flat-shape (non-function) tools', () => {
  const t = { name: 'flat', description: 'word '.repeat(100), input_schema: { type: 'object', properties: { a: { type: 'string', description: 'w '.repeat(100) } }, required: ['a'] } };
  const [s] = ps.slimTools([t]);
  assert.ok(s.description.length <= 200);
  assert.ok(s.input_schema.properties.a.description.length <= 80);
  assert.deepStrictEqual(s.input_schema.required, ['a']);
});

test('slimTools keeps keepFull tools whole', () => {
  const full = [mk('alpha'), mk('Bash')];
  const slim = ps.slimTools(full, new Set(['Bash']));
  assert.deepStrictEqual(slim[1], full[1]);
  assert.notStrictEqual(slim[0].function.description, LONG);
});

test('keepFullSet: hub file/shell tools, recent tools, whitelisted categories', () => {
  const k = ps.keepFullSet({ names: ['slack_post', 'jira__x', 'foo'], categories: { slack: /^slack_/, jira: /^jira__/ }, whitelist: ['slack'], recent: ['foo'] });
  for (const n of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'slack_post', 'foo']) assert.ok(k.has(n), n);
  assert.ok(!k.has('jira__x'));
});

test('isSlimTurn', () => {
  assert.strictEqual(ps.isSlimTurn({ model: 'local/qwen', window: 200000, isLead: false }), true);
  assert.strictEqual(ps.isSlimTurn({ model: 'lmstudio/x', window: 0 }), true);
  assert.strictEqual(ps.isSlimTurn({ model: 'claude-sdk/sonnet', window: 65536 }), true);
  assert.strictEqual(ps.isSlimTurn({ model: 'claude-sdk/sonnet', window: 32768 }), true);
  assert.strictEqual(ps.isSlimTurn({ model: 'local/qwen', window: 65536, isLead: true }), false);
  assert.strictEqual(ps.isSlimTurn({ model: 'claude-sdk/sonnet', window: 200000 }), false);
  assert.strictEqual(ps.isSlimTurn({ model: 'local/qwen', window: 65536, isWorker: true }), false);
});

test('memoryCap follows the plan, never above 32768', () => {
  assert.strictEqual(ps.memoryCap(10000), 10000);
  assert.strictEqual(ps.memoryCap(99999), 32768);
  assert.strictEqual(ps.memoryCap(undefined), 32768);
});

test('hasSqlTool', () => {
  assert.strictEqual(ps.hasSqlTool(['Read', 'run_sql_query']), true);
  assert.strictEqual(ps.hasSqlTool(['Read', 'Write']), false);
});

function fnBody() {
  const i = SRC.indexOf('async function streamViaGateway(');
  return SRC.slice(i, i + 80000);
}

test('streamViaGateway applies the slim profile only when isSlimTurn, never for a lead', () => {
  const body = fnBody();
  assert.match(body, /slimTurn = promptSlim\.isSlimTurn\(\{ model, window: ctxPlan\.window, isLead: isLeadAgent\(agentName/);
  assert.match(body, /isWorker: temporalWorkers\.isVirtual\(agentName\)/);
  assert.match(body, /\.\.\.\(slimTurn \? \{ memoryMaxChars: promptSlim\.memoryCap\(ctxPlan\.recordsBytes\) \} : \{\}\)/);
  assert.match(body, /if \(slimTurn\) \{[^]*?slimPolicyText\(workerPolicy, gwRoster[^]*?\} else \{[^]*?teamGuidanceTextFor\(agentName\)[^]*?workPracticesTextFor\(agentName\)[^]*?projectGuidanceFor\(agentName, consultationDepth\);/);
  assert.match(body, /\(slimTurn \? '' : await hubBriefTextFor\(agentName\)\)/);
  assert.match(body, /if \(!slimTurn \|\| promptSlim\.hasSqlTool\(toolNames\)\) systemPrompt \+= `\s*\n\s*## 🔁 QUERY PERSISTENCE/);
  assert.match(body, /if \(slimTurn\) \{[^]*?promptSlim\.slimTools\(openaiTools, slimKeep\)/);
  assert.match(body, /const slimNow = t => \(slimTurn && slimKeep \? promptSlim\.slimTools\(t, slimKeep\) : t\)/);
  assert.match(body, /\[prompt-slim\] \$\{agentName\} system ~/);
});

test('real tool set: slimTools keeps every name and required list and cuts the JSON size', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-home-'));
  const code = `
    const sc = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'sdk-chat.js'))});
    const ps = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'prompt-slim.js'))});
    (async () => {
      const { openaiTools } = await sc.__moduleTurn.buildAllTools('fixture', { write() {}, writableEnded: false }, 0, false, null, null, null);
      const slim = ps.slimTools(openaiTools, new Set());
      const nm = t => t.function.name;
      const req = t => JSON.stringify(t.function.parameters.required || []);
      const props = t => JSON.stringify(Object.keys((t.function.parameters || {}).properties || {}));
      const same = openaiTools.every((t, i) => nm(t) === nm(slim[i]) && req(t) === req(slim[i]) && props(t) === props(slim[i]));
      console.log('RESULT ' + JSON.stringify({ n: openaiTools.length, before: JSON.stringify(openaiTools).length, after: JSON.stringify(slim).length, same }));
      process.exit(0);
    })().catch(e => { console.log('ERR ' + e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], { env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf8', timeout: 60000, cwd: home });
  const line = out.split('\n').find(l => l.startsWith('RESULT '));
  assert.ok(line, 'no result: ' + out.slice(-300));
  const r = JSON.parse(line.slice(7));
  assert.ok(r.n >= 20, 'tool count ' + r.n);
  assert.ok(r.same, 'names, parameter names and required lists are unchanged');
  const cut = 1 - r.after / r.before;
  // The hub's descriptions are already short: about a third of the JSON is descriptions, the rest is the schema, which stays whole.
  assert.ok(cut >= 0.30, `cut ${(cut * 100).toFixed(1)}% (${r.before} -> ${r.after})`);
});
