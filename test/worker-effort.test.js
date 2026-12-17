'use strict';
// A temporary worker's own reasoning effort (spawn_workers `effort`) and a local model's default effort (the registry entry's `effort`):
// the field on every schema path, an unknown value refused before any worker starts, the level reaching each route's request, and the
// order: a worker's level, then the agent's, then the local model's default. Runs against a throwaway install copy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeIsolatedInstall } = require('./helpers/isolated-install');

const inst = makeIsolatedInstall('worker-effort-', { copy: ['templates/settings-records.json'] });
const L = (m) => require(path.join(inst.lib, m));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const log = console.log; console.log = () => {};
const gw = L('gateway-client');
const sdk = L('sdk-chat');
console.log = log;
const effort = L('effort');
const temporal = L('temporal-workers');
const lmLib = L('local-models');
const lmTool = L('local-model-tool');
const codexCli = L('codex-cli');
const WORKERS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

function fakeRes() { return { chunks: [], writableEnded: false, destroyed: false, on() {}, write() { return true; } }; }
const fakeSdk = { tool: (name, description, shape, handler, extra) => ({ name, description, shape, handler, extra }), createSdkMcpServer: (o) => o };

test('the effort field is on every spawn_workers schema path', async () => {
  // the hub's own tool loop (JSON schema; the Codex bridge lists the same tools)
  const gwTool = sdk.__forOwner.getWorkspaceTools('maestro', fakeRes(), 0, false, null).find((t) => t.name === 'spawn_workers');
  const prop = gwTool.parameters.properties.workers.items.properties.effort;
  assert.equal(prop.type, 'string');
  assert.deepEqual(prop.enum, WORKERS);
  assert.deepEqual(temporal.WORKER_EFFORTS, WORKERS);
  // the Claude client (zod)
  const hub = await sdk.__settingsTool.buildHubMcpServer('maestro', fakeRes(), fakeSdk, { consultationDepth: 0 });
  const t = hub.tools.find((x) => x.name === 'spawn_workers');
  const z = require(path.join(inst.inst, 'node_modules', 'zod'));
  const shape = z.object(t.shape);
  const ok = (e) => shape.safeParse({ workers: [{ task: 'a complete brief for the worker', ...(e === undefined ? {} : { effort: e }) }] }).success;
  assert.equal(ok(undefined), true, 'optional');
  for (const v of WORKERS) assert.equal(ok(v), true, v);
  assert.match(temporal.toolDescription('x'), /"effort" \(optional\)/);
});

test('an unknown effort refuses the call with one sentence naming the allowed values, before any worker starts', async () => {
  const bad = temporal.normalizeJobs([{ task: 'a complete brief for the worker', effort: 'turbo', model: 'local/a' }], { available: ['local/a'], callerModel: 'local/a' });
  assert.match(bad.error, /worker 1: effort must be one of default, low, medium, high, xhigh, max/);
  assert.equal(bad.jobs, undefined);
  const good = temporal.normalizeJobs([
    { task: 'a complete brief for the worker', effort: 'Medium', model: 'local/a' },
    { task: 'a complete brief for the worker', effort: 'default', model: 'local/a' },
    { task: 'a complete brief for the worker', model: 'local/a' },
  ], { available: ['local/a'], callerModel: 'local/a' });
  assert.deepEqual(good.jobs.map((j) => j.effort), ['medium', undefined, undefined], "'default' and absent add nothing");
  // the real tool: the refusal is the result, and no temporary worker was registered
  const gwTool = sdk.__forOwner.getWorkspaceTools('maestro', fakeRes(), 0, false, null).find((t) => t.name === 'spawn_workers');
  const before = temporal.listVirtual().length;
  const out = await gwTool.handler({ workers: [{ task: 'a complete brief for the worker', effort: 'turbo' }] });
  assert.match(out, /^\[spawn_workers\] Nothing was run/);
  assert.match(out, /effort must be one of default, low, medium, high, xhigh, max/);
  assert.equal(temporal.listVirtual().length, before);
  // wired: the check sits before runWorkers, and a job's level travels as the chat body's worker_effort
  const chat = read('lib/sdk-chat.js');
  assert.ok(chat.indexOf('const norm = temporalWorkers.normalizeJobs(') < chat.indexOf('results = await temporalWorkers.runWorkers('));
  assert.match(chat, /\.\.\.\(job\.effort \? \{ worker_effort: job\.effort \} : \{\}\)/);
});

test('worker level values: all five, never ultra, nothing else', () => {
  for (const v of ['low', 'medium', 'high', 'xhigh', 'max', ' High ']) assert.equal(effort.workerLevel(v), v.trim().toLowerCase());
  for (const v of ['default', 'ultra', 'turbo', '', null, undefined, 5]) assert.equal(effort.workerLevel(v), null);
});

test('local route: reasoning_effort in the request body; xhigh and max go down to high; none when nothing is asked or set', () => {
  effort.setLocalDefault(() => '');
  // both places a local engine may read it: the body and the chat template's own arguments
  const both = (v) => ({ reasoning_effort: v, chat_template_kwargs: { reasoning_effort: v } });
  assert.deepEqual(gw.applyEffort({}, 'local/qwen-x', 'medium', 'chat'), both('medium'));
  assert.deepEqual(gw.applyEffort({}, 'local/qwen-x', 'low', 'chat'), both('low'));
  assert.deepEqual(gw.applyEffort({}, 'local/qwen-x', 'xhigh', 'chat'), both('high'));
  assert.deepEqual(gw.applyEffort({}, 'local/qwen-x', 'max', 'chat'), both('high'));
  assert.deepEqual(gw.applyEffort({ chat_template_kwargs: { enable_thinking: true } }, 'local/qwen-x', 'low', 'chat'), { chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'low' }, reasoning_effort: 'low' }, 'other template arguments are kept');
  assert.deepEqual(gw.applyEffort({}, 'local/qwen-x', 'default', 'chat'), {});
  assert.deepEqual(gw.applyEffort({}, 'local/qwen-x', undefined, 'chat'), {});
  assert.equal(effort.supported('local/qwen-x'), true);
  assert.deepEqual(gw.applyEffort({}, 'ninfer/qwen-x', 'high', 'chat'), {}, 'other local servers still get nothing');
});

test('claude and codex routes: the worker level goes to the client option and to model_reasoning_effort', () => {
  assert.equal(effort.forModel('claude-sdk/claude-opus-5-5', effort.workerLevel('xhigh')), 'xhigh');
  assert.equal(effort.forModel('claude-sdk/claude-opus-5-5', effort.workerLevel('max')), 'max');
  const codexLevel = effort.forModel('codex-cli/gpt-6-astra', effort.workerLevel('xhigh'));
  assert.equal(codexLevel, 'xhigh');
  assert.ok(codexCli.buildArgs({ model: 'gpt-6-astra', cwd: '/tmp', sandbox: 'read-only', effort: codexLevel }).join(' ').includes('model_reasoning_effort="xhigh"'));
  assert.equal(effort.forModel('openai/gpt-5.5', 'max'), 'xhigh', 'the API routes keep their own mapping');
  const chat = read('lib/sdk-chat.js');
  assert.match(chat, /const sdkEffort = options && options\.workerEffort \? effortLib\.forModel\(`claude-sdk\/\$\{sdkModel\}`, options\.workerEffort\)/);
  assert.match(chat, /let codexEffort = options && options\.workerEffort \? effortLib\.forModel\(agentModel, options\.workerEffort\)/);
  assert.match(chat, /if \(options && options\.workerEffort\) turnEffort = options\.workerEffort;/);
  // each of the three turn routes is handed the level read from the body, and only for a registered worker
  assert.equal((chat.match(/workerEffort: workerEffortAsked,/g) || []).length, 3);
  assert.match(chat, /const workerEffortAsked = \(typeof temporalWorkers\.getVirtual === 'function' && temporalWorkers\.getVirtual\(body\.agent\)/);
});

test('the local model default: used with no level; an agent\'s level wins; a worker\'s level wins', () => {
  effort.setLocalDefault((m) => (/^local\/slow$/.test(m) ? 'medium' : ''));
  try {
    const both = (v) => ({ reasoning_effort: v, chat_template_kwargs: { reasoning_effort: v } });
    assert.deepEqual(gw.applyEffort({}, 'local/slow', undefined, 'chat'), both('medium'), 'no level given');
    assert.deepEqual(gw.applyEffort({}, 'local/slow', 'default', 'chat'), both('medium'), 'an agent on Default');
    assert.deepEqual(gw.applyEffort({}, 'local/slow', 'low', 'chat'), both('low'), "the agent's own level wins");
    assert.deepEqual(gw.applyEffort({}, 'local/slow', effort.workerLevel('high'), 'chat'), both('high'), "the worker's level wins");
    assert.deepEqual(gw.applyEffort({}, 'local/other', undefined, 'chat'), {}, 'a model without a default');
    assert.equal(effort.forTurn('local/slow', null, 'default'), 'medium');
    assert.equal(effort.forTurn('local/slow', 'high', 'low'), 'high', 'a person\'s pick for the turn still wins');
    // the default only ever applies to local/ models
    assert.equal(effort.forModel('openai/gpt-5.5', 'default'), null);
  } finally { effort.setLocalDefault(null); }
});

test('the registry: validateModel accepts the levels, drops default and empty, refuses the rest; effortFor reads it back', () => {
  const base = { id: 'we1', engine: 'command', cmd: 'x --port ${PORT}' };
  for (const v of lmLib.EFFORT_VALUES) assert.equal(lmLib.validateModel({ ...base, effort: v }).effort, v);
  assert.equal(lmLib.validateModel({ ...base, effort: ' HIGH ' }).effort, 'high');
  for (const v of ['', 'default', 'DEFAULT', null, undefined]) assert.ok(!('effort' in lmLib.validateModel({ ...base, effort: v })), String(v));
  for (const v of ['ultra', 'turbo', 'none']) assert.throws(() => lmLib.validateModel({ ...base, effort: v }), /effort: one of default, low, medium, high, xhigh, max/);
  const lm = lmLib.getLocalModels();
  lm.models.upsert({ ...base, id: 'we-set', effort: 'medium', aliases: ['we-alias'] });
  lm.models.upsert({ ...base, id: 'we-none' });
  assert.equal(lm.effortFor('local/we-set'), 'medium');
  assert.equal(lm.effortFor('we-set'), 'medium');
  assert.equal(lm.effortFor('local/we-alias'), 'medium');
  assert.equal(lm.effortFor('local/we-none'), '');
  assert.equal(lm.effortFor('local/missing'), '');
  // the real lookup behind forModel
  assert.equal(effort.forModel('local/we-set', 'default'), 'medium');
  assert.equal(effort.forModel('local/we-set', 'low'), 'low');
  assert.equal(effort.forModel('local/we-none', 'default'), null);
  lm.models.remove('we-set'); lm.models.remove('we-none');
});

test('local_model: effort is a field of the tool (JSON and zod) and shows on the card for add and edit', async () => {
  assert.deepEqual(lmTool.PARAMETERS.properties.model.properties.effort.enum, WORKERS);
  const z = require(path.join(inst.inst, 'node_modules', 'zod'));
  const shape = z.object(lmTool.zodShape(z));
  assert.equal(shape.safeParse({ action: 'edit', id: 'x', model: { effort: 'medium' } }).success, true);
  assert.equal(shape.safeParse({ action: 'edit', id: 'x', model: { effort: 'turbo' } }).success, false);
  const auth = L('auth').getAuth();
  const admin = auth.createUser({ login: 'owner@example.com', name: 'Owner', role: 'admin', password: 'owner-long-password-1' }).user;
  fs.writeFileSync(path.join(inst.data, 'agents.json'), JSON.stringify([{ name: 'maestro', model: 'openai/gpt-5.6', display: 'Maestro', category: 'primary', lead: true }]));
  let n = 0;
  const run = async (args) => {
    const cards = [];
    const tool = lmTool.createLocalModelTool({ rediscover: () => Promise.resolve() });
    const ctx = { agentName: 'maestro', turn: { turnId: `we-t${++n}`, origin: { kind: 'user' }, personKey: admin.id, tainted: false, typed: '', voice: false }, stillOffered: () => true, emit: () => {}, ask: async (a) => { cards.push(a); return 'Confirm'; } };
    const out = await tool.run({ ...args, reason: 'the owner asked for it' }, ctx);
    return { out, cards };
  };
  const row = (card) => card.change.details.find((d) => d.label === 'Context').value;
  const CMD = `${process.execPath} --serve --port \${PORT}`;
  const a = await run({ action: 'add', id: 'we-card', model: { engine: 'command', cmd: CMD, ctx: 8192, effort: 'medium' } });
  assert.equal(a.cards.length, 1);
  assert.match(row(a.cards[0]), /reasoning effort medium/);
  assert.equal(lmLib.getLocalModels().models.get('we-card').effort, 'medium');
  const e = await run({ action: 'edit', id: 'we-card', model: { effort: 'low' } });
  assert.match(row(e.cards[0]), /reasoning effort low/, e.out);
  assert.equal(lmLib.getLocalModels().models.get('we-card').effort, 'low');
  const c = await run({ action: 'edit', id: 'we-card', model: { effort: 'default' } });
  assert.ok(!/reasoning effort/.test(row(c.cards[0])));
  assert.ok(!('effort' in lmLib.getLocalModels().models.get('we-card')));
  // the safety nets see it
  assert.deepEqual(lmTool.unseenChanges({ id: 'a', engine: 'command', effort: 'low' }, { id: 'a', engine: 'command', effort: 'high' }), []);
  assert.deepEqual(lmTool.unseenOnAdd(lmLib.validateModel({ id: 'a', engine: 'command', cmd: CMD, effort: 'max' })), []);
  const bad = await run({ action: 'add', id: 'we-bad', model: { engine: 'command', cmd: CMD, effort: 'turbo' } });
  assert.match(bad.out, /Not changed: effort: one of default, low, medium, high, xhigh, max/);
  assert.equal(bad.cards.length, 0);
  lmLib.getLocalModels().models.remove('we-card');
});

test('the Local models page edits it, and a settings record anchors it', () => {
  const html = read('local-models.html');
  assert.match(html, /<select id="f-effort">/);
  assert.match(html, /effort: \$\('f-effort'\)\.value/);
  const recs = JSON.parse(read('templates/settings-records.json')).records;
  const r = recs.find((x) => x.storedAs === 'models[].effort');
  assert.ok(r && r.who === 'admin' && r.anchors.some((a) => a.surface === 'local-models' && a.selector === '#f-effort'));
});
