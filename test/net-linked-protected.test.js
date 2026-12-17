'use strict';
// A model on another computer (linked/<link id>/<serving id>) is never used by a medical or legal agent, a keep-on-box agent or a
// wallet agent, nor by a temporary worker whose PARENT is one of those. These tests RUN the real code (sdk-chat.runSpawnWorkers,
// workerCatalogTextFor, agents.createAgentNow / setAgentModel, temporal-workers.createVirtual + linked-models.chat) in a throwaway
// install with a real agent list and settings file written into it. No network, no model, no real data folder: the messenger is a
// fake, the model list is a fake, and the worker runner is a spy.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeIsolatedInstall, REAL } = require('./helpers/isolated-install');
const ISO = makeIsolatedInstall('net-linked-protected-iso-');

const LK1 = 'lk-6fb9da798e24c0ae';
const M_LINKED = `linked/${LK1}/local/qwen3.8-27b`;
const M_LOCAL = 'openai/gpt-5';

// The agents and settings of the throwaway install are written BEFORE any lib/ module is loaded (they read them once).
const mk = (name, roots) => ({ name, display: name[0].toUpperCase() + name.slice(1), model: M_LOCAL, category: 'specialist', personality: 'x', skills: [], policy: { roots } });
const agentsList = [
  mk('medic', [path.join(ISO.home, 'medical')]),
  mk('lawyer', [path.join(ISO.home, 'legal')]),
  mk('boxed', []),
  mk('wally', []),
  mk('plain', []),
];
fs.writeFileSync(path.join(ISO.data, 'agents.json'), JSON.stringify(agentsList, null, 2));
fs.writeFileSync(path.join(ISO.data, 'settings.json'), JSON.stringify({ autoClassifier: { keepOnBox: ['boxed'] }, walletAgents: ['wally'] }, null, 2));

// runSpawnWorkers is a private function of lib/sdk-chat.js (it is not exported). The throwaway COPY of sdk-chat.js gets one extra
// export line appended so the real function can be called; nothing in the real lib/ is touched and the function body is unchanged.
fs.appendFileSync(path.join(ISO.lib, 'sdk-chat.js'), '\nmodule.exports.__testRunSpawnWorkers = runSpawnWorkers;\n');
const lib = (f) => require(path.join(ISO.lib, f));
const LM = lib('net/linked-models');
const agents = lib('agents');
const sdk = lib('sdk-chat');
const tw = lib('temporal-workers');
const toolPolicy = lib('tool-policy');

// protected kinds -> an agent of that kind; plain is the control
const KINDS = { medical: 'medic', legal: 'lawyer', 'keep-on-box': 'boxed', wallet: 'wally' };

// ── a fake messenger and link list (the real barredFor/refusalFor/... are used; only the outside world is faked) ────────────
const LINKS = () => [{ id: LK1, name: 'Workshop', peerName: 'Workshop Maestro', state: 'active' }];
const messenger = { sent: [], hasModels: () => true, async modelsList() { return []; }, async modelsChat(linkId, params, opts) {
  messenger.sent.push({ linkId, params, opts });
  return { text: 'Hello there', calls: [], usage: { input: 1, output: 1 }, state: 'completed' };
} };
// everything else (agents, settings, tool-policy, wallet, temporal-workers) is the real code of the throwaway install
LM._setDeps({ messenger: () => messenger, links: LINKS });
test.beforeEach(() => { messenger.sent.length = 0; });
test.after(() => LM._setDeps({ messenger: () => null, links: () => [] }));

test('setup: the throwaway install really classifies the four kinds (guards against a vacuous test)', () => {
  assert.strictEqual(toolPolicy.teamFolderOf(agentsList[0]), 'medical');
  assert.strictEqual(toolPolicy.teamFolderOf(agentsList[1]), 'legal');
  assert.strictEqual(toolPolicy.teamFolderOf(agentsList[4]), null);
  assert.strictEqual(sdk.researchKeptOnBox('boxed'), true);
  assert.strictEqual(sdk.researchKeptOnBox('plain'), false);
  for (const a of Object.values(KINDS)) assert.strictEqual(LM.barredFor(a), true, a);
  assert.strictEqual(LM.barredFor('plain'), false);
  assert.ok(!ISO.data.startsWith(REAL), 'the data folder is the throwaway one');
});

// ── 1. runSpawnWorkers ───────────────────────────────────────────────────────────────────────────────────────────────────────
// The catalogue comes from agents.getAvailableModels() (called through the module, so it can be replaced) and the runner is
// temporal-workers.runWorkers (also called through the module): both are replaced, so no model ever runs.
function withFakes(fn) {
  const origModels = agents.getAvailableModels;
  const origRun = tw.runWorkers;
  const runs = [];
  agents.getAvailableModels = async () => [M_LOCAL, 'anthropic/claude-sonnet-4-6', M_LINKED];
  tw.runWorkers = async (jobs, opts) => { runs.push({ jobs, opts }); return jobs.map((j) => ({ index: j.index, label: j.label, model: j.model, ok: true, text: 'done', secs: 0.1 })); };
  const quiet = console.log; console.log = () => {};
  return Promise.resolve().then(() => fn(runs)).finally(() => { console.log = quiet; agents.getAvailableModels = origModels; tw.runWorkers = origRun; });
}
const JOB = (model) => [{ task: 'Summarise the attached notes in three bullet points.', model, tools: 'none', label: 'sum' }];

for (const [kind, name] of Object.entries(KINDS)) {
  test(`1. runSpawnWorkers: a ${kind} agent naming a linked model gets the "Nothing was started" refusal and nothing is run`, () => withFakes(async (runs) => {
    const out = await sdk.__testRunSpawnWorkers(name, JOB(M_LINKED), null, null, null, { detached: true, raw: false });
    assert.strictEqual(out, `[spawn_workers] Nothing was started: ${LM.KEPT_MESSAGE} Pick another model for the workers.`);
    assert.strictEqual(runs.length, 0, 'runWorkers was never called');
    assert.strictEqual(messenger.sent.length, 0);
    // the same agent may still start workers on a model on this computer
    const ok = await sdk.__testRunSpawnWorkers(name, JOB(M_LOCAL), null, null, null, { detached: true, raw: true });
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].jobs[0].model, M_LOCAL);
    assert.ok(Array.isArray(ok) && ok[0].ok === true);
  }));
}
test('1. runSpawnWorkers: a normal agent naming a linked model reaches the runner (control)', () => withFakes(async (runs) => {
  const out = await sdk.__testRunSpawnWorkers('plain', JOB(M_LINKED), null, null, null, { detached: true, raw: true });
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(runs[0].jobs[0].model, M_LINKED);
  assert.strictEqual(runs[0].opts.parent, 'plain');
  assert.ok(Array.isArray(out) && out[0].ok === true);
}));

// ── 2. workerCatalogTextFor ──────────────────────────────────────────────────────────────────────────────────────────────────
function catalog() {
  const available = [M_LOCAL, 'anthropic/claude-sonnet-4-6', M_LINKED, `linked/${LK1}/ninfer/llama-8b`];
  const text = tw.describeCatalog(tw.curateCatalog(available, [], 50), available.length);
  return { text, total: available.length, at: Date.now(), available, sdkInfo: [] };
}
test('2. workerCatalogTextFor: a normal agent\'s text includes the linked ids (control, so the omission below means something)', () => {
  const t = sdk.workerCatalogTextFor('plain', catalog());
  assert.ok(t.includes(M_LINKED), t);
  assert.ok(t.includes(`linked/${LK1}/ninfer/llama-8b`));
});
for (const [kind, name] of Object.entries(KINDS)) {
  test(`2. workerCatalogTextFor: a ${kind} agent's text omits every linked/ id`, () => {
    const t = sdk.workerCatalogTextFor(name, catalog());
    assert.ok(!t.includes('linked/'), t);
    assert.ok(t.includes('gpt-5') || t.includes('claude'), 'the other models are still listed');
  });
}
test('2. workerCatalogTextFor: a temporary worker whose parent is protected is not offered linked ids either', () => {
  const v = tw.createVirtual({ parent: 'medic', model: M_LOCAL, toolScope: 'none', label: 'x' });
  try {
    assert.ok(!sdk.workerCatalogTextFor(v.id, catalog()).includes('linked/'));
  } finally { tw.releaseVirtual(v.id); }
});

// ── 3. createAgentNow / setAgentModel ────────────────────────────────────────────────────────────────────────────────────────
for (const [kind, name] of Object.entries(KINDS)) {
  test(`3. setAgentModel: a ${kind} agent is refused a linked model with KEPT_MESSAGE and keeps its model`, async () => {
    const r = await agents.setAgentModel(name, M_LINKED);
    assert.deepStrictEqual(r, { success: false, error: LM.KEPT_MESSAGE });
    assert.strictEqual(agents.getAgentsSync().find((a) => a.name === name).model, M_LOCAL);
    // a model on this computer is still fine
    assert.strictEqual((await agents.setAgentModel(name, 'anthropic/claude-sonnet-4-6')).success, true);
    assert.strictEqual((await agents.setAgentModel(name, M_LOCAL)).success, true);
  });
}
test('3. setAgentModel: a normal agent may take a linked model', async () => {
  const r = await agents.setAgentModel('plain', M_LINKED);
  assert.deepStrictEqual(r, { success: true });
  assert.strictEqual(agents.getAgentsSync().find((a) => a.name === 'plain').model, M_LINKED);
  assert.strictEqual((await agents.setAgentModel('plain', M_LOCAL)).success, true);
});
// createAgentNow: a NEW agent has no record, so barredFor() cannot find it and refuses (lib/agents.js 1023-1028 says so on purpose:
// "set the model after creating it"). So here even a normal new agent is refused a linked model; setAgentModel above is where a
// normal agent is allowed one. A name that is already in the wallet or keep-on-box setting is refused for the same reason.
test('3. createAgentNow: a protected name (wallet / keep-on-box setting) with a linked model is refused with KEPT_MESSAGE, nothing is created', async () => {
  for (const fresh of ['wally', 'boxed', 'medic', 'lawyer']) {
    const before = agents.getAgentsSync().length;
    const r = await agents.createAgent(fresh, M_LINKED, 'p', [], 'specialist');
    assert.deepStrictEqual(r, { success: false, error: LM.KEPT_MESSAGE }, fresh);
    assert.strictEqual(agents.getAgentsSync().length, before);
  }
});
test('3. createAgentNow: a brand-new agent with a linked model is refused too (no record = unknown = barred, by design), a local model is not refused by this rule', async () => {
  const r = await agents.createAgent('newbie', M_LINKED, 'p', [], 'specialist');
  assert.deepStrictEqual(r, { success: false, error: LM.KEPT_MESSAGE });
  assert.ok(!agents.getAgentsSync().some((a) => a.name === 'newbie'));
  assert.strictEqual(LM.refusalFor('newbie', M_LOCAL), null);
  assert.strictEqual(LM.refusalFor('plain', M_LINKED), null);
  assert.strictEqual(LM.refusalFor('medic', M_LINKED), LM.KEPT_MESSAGE);
});

// ── 4. a real temporary worker ──────────────────────────────────────────────────────────────────────────────────────────────
const MSGS = [{ role: 'user', content: 'private text' }];
for (const [kind, name] of Object.entries(KINDS)) {
  test(`4. a temporary worker of a ${kind} agent is refused a linked model before any messenger call (chat and chatStream)`, async () => {
    const v = tw.createVirtual({ parent: name, model: M_LOCAL, toolScope: 'none', label: 'w' });
    try {
      assert.strictEqual(tw.getVirtual(v.id).parent, name);
      assert.strictEqual(LM.barredFor(v.id), true);
      await assert.rejects(LM.chat(M_LINKED, MSGS, { agent: v.id }), { message: LM.KEPT_MESSAGE, code: 'linked_kept_on_box' });
      assert.throws(() => LM.chatStream(M_LINKED, MSGS, { agent: v.id }), { message: LM.KEPT_MESSAGE });
      assert.strictEqual(messenger.sent.length, 0, 'the messenger was never reached');
      assert.strictEqual(LM.refusalFor(v.id, M_LINKED), LM.KEPT_MESSAGE);
      assert.deepStrictEqual(LM.offerableFor(v.id, [M_LOCAL, M_LINKED]), [M_LOCAL]);
    } finally { tw.releaseVirtual(v.id); }
  });
}
test('4. a temporary worker of a normal agent reaches the fake messenger (control)', async () => {
  const v = tw.createVirtual({ parent: 'plain', model: M_LINKED, toolScope: 'none', label: 'w' });
  try {
    assert.strictEqual(LM.barredFor(v.id), false);
    const r = await LM.chat(M_LINKED, MSGS, { agent: v.id });
    assert.strictEqual(r.choices[0].message.content, 'Hello there');
    assert.strictEqual(messenger.sent.length, 1);
    assert.strictEqual(messenger.sent[0].params.caller, v.id);
    const res = LM.chatStream(M_LINKED, MSGS, { agent: v.id });
    assert.ok(/text\/event-stream/.test(res.headers.get('content-type')));
    await res.text();
    assert.strictEqual(messenger.sent.length, 2);
  } finally { tw.releaseVirtual(v.id); }
});
test('4. a temporary worker whose parent cannot be found is barred (strict)', () => {
  const v = tw.createVirtual({ parent: 'ghost-agent', model: M_LOCAL, toolScope: 'none', label: 'w' });
  try { assert.strictEqual(LM.barredFor(v.id), true); } finally { tw.releaseVirtual(v.id); }
});
